"""Non-blocking pipe-fed MP4 video recorders backed by ffmpeg libx264."""

from __future__ import annotations

import contextlib
import hashlib
import io
import logging
import os
import shutil
import struct
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path

from PIL import Image

from skydive_ext.devices.protocol import DeviceFrame

_log = logging.getLogger(__name__)

DEFAULT_VIDEO_PRESET = "fast"
DEFAULT_VIDEO_CRF = 26
DEFAULT_VIDEO_MAX_WIDTH = 864
DEFAULT_VIDEO_GOP = 24
DEFAULT_FRAG_MOVFLAGS = "+frag_keyframe+empty_moov+default_base_moof"
FASTSTART_REMUX_TIMEOUT_S = 1.5


def mp4_has_moov_in_head(path: Path | str, head_bytes: int = 65_536) -> bool:
    """Return True if a valid top-level ISO BMFF ``moov`` box header lies within ``head_bytes``."""
    if head_bytes < 8:
        return False
    try:
        with Path(path).open("rb") as fh:
            fsize = os.fstat(fh.fileno()).st_size
            head = fh.read(head_bytes)
    except OSError:
        return False
    n, pos = len(head), 0
    while pos + 8 <= n:
        size, btype = struct.unpack_from(">I4s", head, pos)
        hlen = 8
        if size == 1:
            if pos + 16 > n:
                return False
            size, hlen = struct.unpack_from(">Q", head, pos + 8)[0], 16
        elif size == 0:
            size = fsize - pos
        if size < hlen or pos + size > fsize:
            return False
        if btype == b"moov":
            return True
        pos += size
    return False


def stop_subprocess(
    proc: subprocess.Popen[bytes] | None,
    stderr_info: tuple[threading.Thread | None, float] = (None, 0.8),
    *,
    timeout_s: float = 4.5,
) -> int | None:
    rc: int | None = None
    if proc is not None:
        if proc.stdin is not None:
            with contextlib.suppress(Exception):
                proc.stdin.flush()
            with contextlib.suppress(Exception):
                proc.stdin.close()
        try:
            proc.wait(timeout=max(0.5, min(4.5, timeout_s)))
        except subprocess.TimeoutExpired:
            with contextlib.suppress(Exception):
                proc.terminate()
            try:
                proc.wait(timeout=0.7)
            except subprocess.TimeoutExpired:
                with contextlib.suppress(Exception):
                    proc.kill()
                    proc.wait(timeout=0.3)
        rc = proc.returncode
        if proc.stderr is not None:
            with contextlib.suppress(Exception):
                proc.stderr.close()
    st, join_t = stderr_info
    if st is not None:
        st.join(timeout=min(0.8, max(0.1, join_t)))
    return rc


def _drain_stderr_pipe(proc: subprocess.Popen[bytes], on_error: Callable[[str], None]) -> None:
    if proc.stderr is None:
        return
    chunks: list[bytes] = []
    with contextlib.suppress(Exception):
        for line in proc.stderr:
            chunks.append(line)
            if len(chunks) > 40:
                chunks.pop(0)
    if chunks:
        on_error(b"".join(chunks).decode("utf-8", errors="replace").strip()[-400:])


def _letterbox_rgb(rgb: bytes, sw: int, sh: int, dw: int, dh: int) -> bytes | None:
    if sw <= 0 or sh <= 0 or dw <= 0 or dh <= 0 or len(rgb) != sw * sh * 3:
        return None
    s = min(dw / float(sw), dh / float(sh))
    nw, nh = max(1, min(dw, int(round(sw * s)))), max(1, min(dh, int(round(sh * s))))
    canvas = Image.new("RGB", (dw, dh), (0, 0, 0))
    canvas.paste(
        Image.frombytes("RGB", (sw, sh), rgb).resize((nw, nh), Image.Resampling.BILINEAR),
        ((dw - nw) // 2, (dh - nh) // 2),
    )
    return canvas.tobytes()


def build_compact_video_args(
    *,
    preset: str = DEFAULT_VIDEO_PRESET,
    crf: int = DEFAULT_VIDEO_CRF,
    max_width: int = DEFAULT_VIDEO_MAX_WIDTH,
    tune: str | None = None,
    fragmented: bool = True,
    gop_size: int | None = None,
) -> list[str]:
    vf = (
        f"scale=trunc(min({int(max_width)}\\,iw)/2)*2:-2:flags=lanczos"
        if max_width > 0
        else "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos"
    )
    clean_tune = tune.strip() if tune else ""
    extra = ["-tune", clean_tune] if clean_tune else (["-tune", "zerolatency"] if fragmented else [])
    eff_gop = gop_size if (gop_size is not None and gop_size > 0) else (DEFAULT_VIDEO_GOP if fragmented else None)
    gop_args = ["-g", str(int(eff_gop))] if eff_gop is not None else []
    movflags = DEFAULT_FRAG_MOVFLAGS if fragmented else "+faststart"
    return [
        "-vf", vf,
        "-c:v", "libx264",
        "-preset", preset,
        *extra,
        *gop_args,
        "-crf", str(crf),
        "-pix_fmt", "yuv420p",
        "-movflags", movflags,
    ]


class _BasePipeVideoRecorder:
    _THREAD_NAME = "skydive-video-recorder"
    _STDERR_THREAD_NAME = "skydive-video-recorder-stderr"
    _DEFAULT_CRF = DEFAULT_VIDEO_CRF
    _DEFAULT_MAX_WIDTH = DEFAULT_VIDEO_MAX_WIDTH

    def __init__(
        self,
        get_frame: Callable[[], DeviceFrame | None],
        output_path: str,
        *,
        fps: int = 12,
        preset: str = DEFAULT_VIDEO_PRESET,
        crf: int | None = None,
        max_width: int | None = None,
        tune: str | None = None,
        ffmpeg_bin: str = "ffmpeg",
        on_frame: Callable[[DeviceFrame, float | None], None] | None = None,
    ) -> None:
        self._get_frame = get_frame
        self.output_path = output_path
        self.fps = max(1, int(fps))
        self.preset = preset
        self.crf = self._DEFAULT_CRF if crf is None else crf
        self.max_width = self._DEFAULT_MAX_WIDTH if max_width is None else max_width
        self.tune = tune
        self.ffmpeg_bin = ffmpeg_bin
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._proc: subprocess.Popen[bytes] | None = None
        self._stream_start_mono: float | None = None
        self._payload: bytes | None = None
        self._on_frame = on_frame
        self._last_observed_seq = -1
        self.frames_written = 0
        self.last_error = ""
        self.remux_skipped = False

    @property
    def is_running(self) -> bool:
        with self._lock:
            return self._thread is not None and self._thread.is_alive()

    def set_frame_observer(self, callback: Callable[[DeviceFrame, float | None], None] | None) -> None:
        with self._lock:
            self._on_frame, self._last_observed_seq = callback, -1

    def current_video_time_ms(self) -> float | None:
        with self._lock:
            active = self._thread is not None or self.frames_written > 0
            frames = self.frames_written
        return round(frames * 1000.0 / float(self.fps), 1) if active else None

    def start(self) -> bool:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return True
            if shutil.which(self.ffmpeg_bin) is None:
                self.last_error = f"ffmpeg not found: {self.ffmpeg_bin}"
                _log.warning("Skipping video recording because %s is not installed", self.ffmpeg_bin)
                return False
            Path(self.output_path).parent.mkdir(parents=True, exist_ok=True)
            self._stop_event.clear()
            self._stream_start_mono, self.frames_written, self.remux_skipped = None, 0, False
            self._thread = threading.Thread(target=self._run_loop, name=self._THREAD_NAME, daemon=True)
            self._thread.start()
            return True

    def _spawn_pipe(self, input_args: list[str]) -> subprocess.Popen[bytes] | None:
        args = [
            self.ffmpeg_bin, "-y", "-loglevel", "error", *input_args, "-i", "pipe:0",
            *build_compact_video_args(
                preset=self.preset,
                crf=self.crf,
                max_width=self.max_width,
                tune=self.tune,
                fragmented=True,
                gop_size=max(1, self.fps),
            ),
            self.output_path,
        ]
        try:
            proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        except OSError as exc:
            self.last_error = f"failed to start {self.ffmpeg_bin}: {exc}"
            _log.warning("Failed to start video recorder %s: %s", self.ffmpeg_bin, exc)
            self._stop_event.set()
            return None
        st = threading.Thread(
            target=_drain_stderr_pipe,
            args=(proc, lambda m: setattr(self, "last_error", m)),
            name=self._STDERR_THREAD_NAME,
            daemon=True,
        )
        with self._lock:
            self._proc, self._stderr_thread = proc, st
        st.start()
        return proc

    def _ingest_frame(self, frame: DeviceFrame | None) -> None:
        raise NotImplementedError

    def _write_current_payload(self) -> bool:
        if (proc := self._proc) is None or proc.stdin is None or self._payload is None:
            return False
        if (rc := proc.poll()) is not None:
            if not self.last_error:
                self.last_error = f"ffmpeg exited with code {rc}"
            return False
        try:
            proc.stdin.write(self._payload)
            self._stream_start_mono = self._stream_start_mono or time.monotonic()
            self.frames_written += 1
            return True
        except (BrokenPipeError, OSError, ValueError) as exc:
            if not self.last_error:
                self.last_error = f"video pipe write failed: {exc}"
            return False

    def _notify_observer(self, frame: DeviceFrame | None) -> None:
        if frame is None:
            return
        with self._lock:
            if (cb := self._on_frame) is None:
                return
            if (seq := int(getattr(frame, "seq", 0) or 0)) > 0:
                if seq == self._last_observed_seq:
                    return
                self._last_observed_seq = seq
        with contextlib.suppress(Exception):
            cb(frame, self.current_video_time_ms())

    def _tick(self) -> None:
        frame = self._get_frame()
        self._ingest_frame(frame)
        self._write_current_payload()
        self._notify_observer(frame)

    def _run_loop(self) -> None:
        period_s = max(0.033, 1.0 / float(self.fps))
        while not self._stop_event.is_set():
            try:
                self._tick()
                if (t0 := self._stream_start_mono) is not None:
                    target = min(int((time.monotonic() - t0) * float(self.fps)) + 1, self.frames_written + self.fps)
                    while self.frames_written < target and not self._stop_event.is_set() and self._write_current_payload():
                        pass
                    sleep_s = max(0.005, t0 + self.frames_written * period_s - time.monotonic())
                else:
                    sleep_s = period_s
            except OSError:
                break
            self._stop_event.wait(sleep_s)

    def _remux_faststart(self, out: Path) -> None:
        from skydive_ext.report.media import probe_video_duration_ms

        tmp = out.with_name(f".{out.stem}.faststart.{os.getpid()}.mp4")
        try:
            res = subprocess.run(
                [
                    self.ffmpeg_bin, "-y", "-loglevel", "error", "-i", str(out),
                    "-c", "copy", "-movflags", "+faststart", str(tmp),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=FASTSTART_REMUX_TIMEOUT_S,
                check=False,
            )
            if res.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
                dur = probe_video_duration_ms(tmp)
                if dur is not None and dur > 0:
                    os.replace(tmp, out)
        except (OSError, subprocess.SubprocessError) as exc:
            _log.debug("Skipping faststart remux for %s: %s", out, exc)
        finally:
            if tmp.exists():
                with contextlib.suppress(OSError):
                    tmp.unlink()

    def stop(self, timeout_s: float = 4.5) -> str | None:
        self._stop_event.set()
        if (thread := self._thread) is not None:
            self._thread = None
            thread.join(timeout=min(0.8, timeout_s))
        with self._lock:
            proc, self._proc, st, self._stderr_thread = self._proc, None, self._stderr_thread, None
        rc = stop_subprocess(proc, (st, min(0.8, max(0.1, timeout_s))), timeout_s=timeout_s)
        if rc not in (None, 0):
            if self.last_error:
                if f"code {rc}" not in self.last_error:
                    self.last_error = f"ffmpeg exited with code {rc}: {self.last_error}"
            else:
                self.last_error = f"ffmpeg exited with code {rc}"
        out = Path(self.output_path)
        valid = self.frames_written > 0 and out.is_file() and out.stat().st_size > 0
        self.remux_skipped = False
        if valid and rc == 0:
            if mp4_has_moov_in_head(out):
                self.remux_skipped = True
            else:
                self._remux_faststart(out)
        return self.output_path if (valid and out.is_file() and out.stat().st_size > 0) else None


def _frame_dedup_key(frame: DeviceFrame, payload: bytes) -> tuple[int, bytes]:
    seq = int(getattr(frame, "seq", 0) or 0)
    if seq > 0:
        return (seq, b"")
    return (0, hashlib.blake2b(payload, digest_size=8).digest())


class StreamVideoRecorder(_BasePipeVideoRecorder):
    """Zero-blocking periodic RGB24/JPEG frame recorder downscaled once before piping to ``ffmpeg``."""

    def __init__(self, get_frame: Callable[[], DeviceFrame | None], output_path: str, **kwargs: object) -> None:
        super().__init__(get_frame, output_path, **kwargs)  # type: ignore[arg-type]
        self._out_size: tuple[int, int] | None = None
        self._last_key: tuple[int, bytes] | None = None

    def _extract_rgb(self, frame: DeviceFrame) -> tuple[bytes, int, int] | None:
        if frame.rgb is not None and frame.width > 0 and frame.height > 0 and len(frame.rgb) == frame.width * frame.height * 3:
            return frame.rgb, frame.width, frame.height
        if frame.jpeg_bytes:
            with contextlib.suppress(Exception), Image.open(io.BytesIO(frame.jpeg_bytes)) as im:
                rgb_im = im.convert("RGB")
                w, h = rgb_im.size
                if w > 0 and h > 0:
                    return rgb_im.tobytes(), w, h
        return None

    def _target_dims(self, sw: int, sh: int) -> tuple[int, int]:
        if self.max_width > 0 and sw > self.max_width:
            scale = self.max_width / float(sw)
            return max(2, int(round(sw * scale)) & ~1), max(2, int(round(sh * scale)) & ~1)
        return max(2, sw & ~1), max(2, sh & ~1)

    def _ingest_frame(self, frame: DeviceFrame | None) -> None:
        if frame is None:
            return
        src_bytes = frame.rgb if (frame.rgb is not None and frame.width > 0 and frame.height > 0) else frame.jpeg_bytes
        if not src_bytes:
            return
        key = _frame_dedup_key(frame, src_bytes)
        if self._out_size is not None and key == self._last_key:
            return
        extracted = self._extract_rgb(frame)
        if extracted is None:
            return
        rgb, sw, sh = extracted
        if self._proc is None:
            ow, oh = self._target_dims(sw, sh)
            if self._spawn_pipe(["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{ow}x{oh}", "-r", str(self.fps)]) is None:
                return
            with self._lock:
                self._out_size = (ow, oh)
        if self._out_size is not None:
            ow, oh = self._out_size
            if (sw, sh) == (ow, oh) and len(rgb) == ow * oh * 3:
                self._payload = rgb
            elif (fitted := _letterbox_rgb(rgb, sw, sh, ow, oh)) is not None:
                self._payload = fitted
            self._last_key = key


class MjpegPipeVideoRecorder(_BasePipeVideoRecorder):
    """Zero-decode periodic MJPEG-pipe MP4 recorder backed by ``ffmpeg libx264``."""

    _THREAD_NAME = "skydive-mjpeg-video-recorder"
    _STDERR_THREAD_NAME = "skydive-mjpeg-recorder-stderr"
    _DEFAULT_CRF = 24
    _DEFAULT_MAX_WIDTH = 1080

    def __init__(self, get_frame: Callable[[], DeviceFrame | None], output_path: str, **kwargs: object) -> None:
        super().__init__(get_frame, output_path, **kwargs)  # type: ignore[arg-type]
        self._last_key: tuple[int, bytes] | None = None

    def _ingest_frame(self, frame: DeviceFrame | None) -> None:
        if frame is not None and frame.jpeg_bytes and frame.jpeg_bytes[:2] == b"\xff\xd8":
            key = _frame_dedup_key(frame, frame.jpeg_bytes)
            if self._proc is not None and key == self._last_key:
                return
            self._payload = frame.jpeg_bytes
            self._last_key = key
            if self._proc is None and self._spawn_pipe(["-f", "image2pipe", "-vcodec", "mjpeg", "-framerate", str(self.fps)]) is None:
                return
