"""Pure-Python H.264 SPS dimension parser, thread/async FrameRingBuffer, and ffmpeg decoder."""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import hashlib
import io
import logging
import shutil
import subprocess
import threading
import time
from collections import OrderedDict, deque
from collections.abc import Callable
from typing import Any

from PIL import Image
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.protocol import DeviceFrame, frame_ago
from skydive_ext.devices.video_recorder import stop_subprocess

_log = logging.getLogger(__name__)

PROBE_SIZE_BYTES = 32_768
PRIME_TARGET_BYTES = 36_864
DEEPSEEK_VISION_PATCH_STRIDE = 42
_HIGH_PROFILES = frozenset({100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135})
_JPEG_CACHE: OrderedDict[tuple[Any, ...], tuple[bytes | None, bytes, int, int]] = OrderedDict()
_JPEG_LOCK = threading.Lock()
_FFMPEG_FPS_CACHE: dict[str, bool] = {}


class _BitReader:
    def __init__(self, data: bytes) -> None:
        self._d, self._p = data, 0

    def bits(self, n: int) -> int:
        val = 0
        for _ in range(n):
            if (bi := self._p >> 3) >= len(self._d):
                raise ValueError("SPS EOF")
            val = (val << 1) | ((self._d[bi] >> (7 - (self._p & 7))) & 1)
            self._p += 1
        return val

    def ue(self) -> int:
        z = 0
        while self.bits(1) == 0:
            if (z := z + 1) > 32:
                raise ValueError("Invalid Exp-Golomb")
        return 0 if z == 0 else ((1 << z) - 1 + self.bits(z))

    def se(self) -> int:
        k = self.ue()
        return ((k + 1) >> 1) if (k & 1) else -((k + 1) >> 1)


def _parse_single_sps(nalu_body: bytes) -> tuple[int, int] | None:
    out, zeros = bytearray(), 0
    for b in nalu_body:
        if zeros == 2 and b == 0x03:
            zeros = 0
            continue
        out.append(b)
        zeros = zeros + 1 if b == 0 else 0
    br = _BitReader(bytes(out))
    prof, chroma, sep = br.bits(8), 1, 0
    br.bits(16)
    br.ue()
    if prof in _HIGH_PROFILES:
        chroma = br.ue()
        sep = br.bits(1) if chroma == 3 else 0
        br.ue()
        br.ue()
        if br.bits(2) & 1:
            for j in range(12 if chroma == 3 else 8):
                if br.bits(1):
                    ls = ns = 8
                    for _ in range(16 if j < 6 else 64):
                        ns = (ls + br.se() + 256) % 256 if ns != 0 else 0
                        ls = ls if ns == 0 else ns
    br.ue()
    if (poc := br.ue()) == 0:
        br.ue()
    elif poc == 1:
        br.bits(1)
        br.se()
        br.se()
        for _ in range(br.ue()):
            br.se()
    br.ue()
    br.bits(1)
    pw_m1, ph_m1, fmbs = br.ue(), br.ue(), br.bits(1)
    br.bits(1 if fmbs else 2)
    cl, cr, ct, cb = (br.ue(), br.ue(), br.ue(), br.ue()) if br.bits(1) else (0, 0, 0, 0)
    ux = 2 if (chroma in (1, 2) and not sep) else 1
    uy = (2 if (chroma == 1 and not sep) else 1) * (2 - fmbs)
    w, h = (pw_m1 + 1) * 16 - (cl + cr) * ux, (2 - fmbs) * (ph_m1 + 1) * 16 - (ct + cb) * uy
    return (w, h) if w > 0 and h > 0 else None


def parse_h264_sps_dimensions(annexb: bytes) -> tuple[int, int] | None:
    """Extract native ``(width, height)`` from Annex-B H.264 SPS NAL units."""
    starts, pos = [], 0
    while (idx := annexb.find(b"\x00\x00\x01", pos)) != -1:
        starts.append((idx - 1 if (idx > 0 and annexb[idx - 1] == 0) else idx, idx + 3))
        pos = idx + 3
    for i, (_, s) in enumerate(starts):
        e = starts[i + 1][0] if i + 1 < len(starts) else len(annexb)
        if e - s >= 2 and (annexb[s] & 0x1F) == 7:
            with contextlib.suppress(ValueError):
                if (dims := _parse_single_sps(annexb[s + 1 : e])) is not None:
                    return dims
    return None


def compute_prime_repeat(unit_len: int) -> int:
    return max(3, min(96, PRIME_TARGET_BYTES // max(1, unit_len) + 1))


def compute_patch_aligned_stream_size(
    native_w: int,
    native_h: int,
    *,
    max_edge: int = 1470,
    patch_stride: int = DEEPSEEK_VISION_PATCH_STRIDE,
) -> tuple[int, int]:
    if native_w <= 0 or native_h <= 0:
        return (672, 1470)
    st = max(2, int(patch_stride))
    st += st & 1
    le = max(st * 2, (max(st * 2, int(max_edge)) // st) * st)
    se = max(st * 2, min(le, int(round(le * min(native_w, native_h) / float(max(native_w, native_h)) / st)) * st))
    tw, th = (se, le) if native_h >= native_w else (le, se)
    return (max(2, tw & ~1), max(2, th & ~1))


def compute_decoder_stream_size(native_w: int, native_h: int, *, max_edge: int = 1470) -> tuple[int, int]:
    """Scale oversized H.264 streams down to patch-aligned bounds without upscaling smaller streams."""
    if native_w <= 0 or native_h <= 0:
        return (672, 1470)
    if max_edge > 0 and max(native_w, native_h) > max_edge:
        return compute_patch_aligned_stream_size(native_w, native_h, max_edge=max_edge)
    return (max(2, int(native_w) & ~1), max(2, int(native_h) & ~1))


def parse_jpeg_dimensions(jpeg_bytes: bytes) -> tuple[int, int] | None:
    """Return ``(width, height)`` for JPEG (or any Pillow-supported image buffer) without pixel decode."""
    if not jpeg_bytes:
        return None
    with contextlib.suppress(Exception), Image.open(io.BytesIO(jpeg_bytes)) as img:
        w, h = img.size
        return (int(w), int(h)) if w > 0 and h > 0 else None
    return None


def compute_frame_hash(rgb: bytes) -> str:
    return hashlib.blake2b(rgb, digest_size=8).hexdigest()


def encode_rgb_to_jpeg(
    rgb: bytes, width: int, height: int, *, max_edge: int = 1470, quality: int = 65
) -> tuple[bytes, int, int]:
    img, ow, oh = Image.frombytes("RGB", (width, height), rgb), width, height
    if max_edge > 0 and (longest := max(width, height)) > max_edge:
        s = max_edge / float(longest)
        ow, oh = max(2, int(round(width * s))), max(2, int(round(height * s)))
        img = img.resize((ow, oh), Image.Resampling.BILINEAR)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=max(20, min(95, int(quality))))
    return buf.getvalue(), ow, oh


def _jpeg_cache_get(key: tuple[Any, ...]) -> tuple[bytes | None, bytes, int, int] | None:
    with _JPEG_LOCK:
        cached = _JPEG_CACHE.get(key)
        if cached is not None:
            _JPEG_CACHE.move_to_end(key)
        return cached


def _jpeg_cache_put(key: tuple[Any, ...], pin: bytes | None, jpg: bytes, ow: int, oh: int) -> None:
    with _JPEG_LOCK:
        _JPEG_CACHE[key] = (pin, jpg, ow, oh)
        _JPEG_CACHE.move_to_end(key)
        while len(_JPEG_CACHE) > 16:
            _JPEG_CACHE.popitem(last=False)


def ensure_jpeg_frame(frame: ScreenFrame, *, max_edge: int = 1470, quality: int = 65) -> ScreenFrame:
    if frame.jpeg_bytes:
        raw_bytes = frame.jpeg_bytes
        mime_l = str(getattr(frame, "mime_type", "image/jpeg") or "image/jpeg").lower()
        is_jpeg = raw_bytes[:2] == b"\xff\xd8" and mime_l in ("image/jpeg", "image/jpg")
        act = parse_jpeg_dimensions(raw_bytes) if is_jpeg else None
        if not is_jpeg or (act is not None and max_edge > 0 and max(act) > max_edge):
            key: tuple[Any, ...] = (
                "j",
                hashlib.blake2b(raw_bytes, digest_size=8).hexdigest(),
                len(raw_bytes),
                mime_l,
                int(max_edge),
                int(quality),
            )
            if (cached := _jpeg_cache_get(key)) is not None:
                _, jpg, ow, oh = cached
                extra = (
                    {"rgb": frame.rgb if (isinstance(frame, DeviceFrame) and frame.rgb is not None and len(frame.rgb) == ow * oh * 3) else None, "meta": dict(frame.meta)}
                    if isinstance(frame, DeviceFrame)
                    else {}
                )
                return dataclasses.replace(frame, jpeg_bytes=jpg, width=ow, height=oh, mime_type="image/jpeg", **extra)
            with contextlib.suppress(Exception), Image.open(io.BytesIO(raw_bytes)) as opened:
                img = opened.convert("RGB")
                ow, oh = img.size
                if max_edge > 0 and (longest := max(ow, oh)) > max_edge:
                    scale = max_edge / float(longest)
                    ow, oh = max(2, int(round(ow * scale))), max(2, int(round(oh * scale)))
                    img = img.resize((ow, oh), Image.Resampling.BILINEAR)
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=max(20, min(95, int(quality))))
                jpg = buf.getvalue()
                _jpeg_cache_put(key, None, jpg, ow, oh)
                extra = (
                    {"rgb": frame.rgb if (isinstance(frame, DeviceFrame) and frame.rgb is not None and len(frame.rgb) == ow * oh * 3) else None, "meta": dict(frame.meta)}
                    if isinstance(frame, DeviceFrame)
                    else {}
                )
                return dataclasses.replace(frame, jpeg_bytes=jpg, width=ow, height=oh, mime_type="image/jpeg", **extra)
        if act is not None and act != (int(frame.width), int(frame.height)):
            jw, jh = act
            ok_rgb = isinstance(frame, DeviceFrame) and frame.rgb is not None and len(frame.rgb) == jw * jh * 3
            extra = {"rgb": frame.rgb if ok_rgb else None, "meta": dict(frame.meta)} if isinstance(frame, DeviceFrame) else {}
            return dataclasses.replace(frame, width=jw, height=jh, **extra)
        return frame
    rgb = getattr(frame, "rgb", None)
    if not rgb or frame.width <= 0 or frame.height <= 0:
        return frame
    fh = str(getattr(frame, "frame_hash", "") or "")
    dq = (int(frame.width), int(frame.height), int(max_edge), int(quality))
    key = ("h", fh, *dq) if fh else ("id", id(rgb), len(rgb), *dq)
    pin = None if fh else (rgb if isinstance(rgb, bytes) else None)
    cached = _jpeg_cache_get(key)
    if cached is not None and (pin is None or cached[0] is pin):
        _, jpg, ow, oh = cached
    else:
        jpg, ow, oh = encode_rgb_to_jpeg(bytes(rgb), int(frame.width), int(frame.height), max_edge=max_edge, quality=quality)
        _jpeg_cache_put(key, pin, jpg, ow, oh)
    extra = (
        {"rgb": frame.rgb if (ow, oh) == (frame.width, frame.height) else None, "meta": dict(frame.meta)}
        if isinstance(frame, DeviceFrame)
        else {}
    )
    return dataclasses.replace(frame, jpeg_bytes=jpg, width=ow, height=oh, mime_type="image/jpeg", **extra)


class FrameRingBuffer:
    """Thread-safe and asyncio-safe rolling ring buffer of decoded ``DeviceFrame`` objects."""

    def __init__(self, max_frames: int = 16) -> None:
        self._lock = threading.Lock()
        self._latest: DeviceFrame | None = None
        self._seq = 0
        self._closed = False
        self._recent: deque[DeviceFrame] = deque(maxlen=max(2, max_frames))
        self._waiters: list[tuple[int, asyncio.AbstractEventLoop, asyncio.Future[DeviceFrame | None]]] = []

    @property
    def seq(self) -> int:
        with self._lock:
            return self._seq

    def get_latest(self) -> DeviceFrame | None:
        with self._lock:
            return self._latest

    def get_frame_ago(self, delta_ms: float = 120.0) -> DeviceFrame | None:
        with self._lock:
            return frame_ago(self._recent, delta_ms) if self._latest is not None else None

    def push(
        self,
        width: int = 0,
        height: int = 0,
        rgb: bytes | None = None,
        pts_us: int = 0,
        *,
        jpeg_bytes: bytes = b"",
        mime_type: str = "image/jpeg",
        source: str = "stream",
        ts: float | None = None,
        frame_hash: str | None = None,
        meta: dict[str, Any] | None = None,
    ) -> DeviceFrame:
        merged_meta: dict[str, Any] = {"pts_us": pts_us, **(meta or {})}
        with self._lock:
            self._seq += 1
            fr = DeviceFrame(
                jpeg_bytes,
                width,
                height,
                self._seq,
                time.time() if ts is None else ts,
                mime_type=mime_type,
                rgb=rgb,
                frame_hash=frame_hash,
                source=source,
                meta=merged_meta,
                mono_ts=time.monotonic(),
            )
            self._latest = fr
            self._recent.append(fr)
            ready = [w for w in self._waiters if fr.seq > w[0]]
            self._waiters = [w for w in self._waiters if fr.seq <= w[0]]
        for _, loop, fut in ready:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda f=fut, item=fr: f.set_result(item) if not f.done() else None)
        return fr

    async def wait_after(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._latest is not None and self._latest.seq > after_seq:
                return self._latest
            if self._closed:
                return None
            waiter = (after_seq, loop, loop.create_future())
            self._waiters.append(waiter)
        try:
            return await asyncio.wait_for(waiter[2], timeout=max(0.01, timeout_ms / 1000.0))
        except TimeoutError:
            with self._lock:
                self._waiters = [w for w in self._waiters if w is not waiter]
                return self._latest if (self._latest is not None and self._latest.seq > after_seq) else None

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        return await self.wait_after(after_seq, timeout_ms=timeout_ms)

    def close(self) -> None:
        with self._lock:
            self._closed, waiters, self._waiters = True, self._waiters, []
        for _, loop, fut in waiters:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda f=fut: f.set_result(None) if not f.done() else None)


class H264StreamDecoder:
    """Persistent low-latency ``ffmpeg`` H.264 -> RGB24 decoder writing to callback or ring buffer."""

    def __init__(
        self,
        out_w: int,
        out_h: int,
        ring: FrameRingBuffer | None = None,
        *,
        on_frame: Callable[[bytes, int, int], None] | None = None,
        ffmpeg_bin: str = "ffmpeg",
    ) -> None:
        self.out_w = out_w
        self.out_h = out_h
        self.ring = ring
        self._on_frame = on_frame
        self.ffmpeg_bin = ffmpeg_bin
        self._proc: subprocess.Popen[bytes] | None = None
        self._lock = threading.Lock()
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._last_pts_us = 0
        self._primed = False
        self._last_config = b""
        self.last_error = ""

    @property
    def width(self) -> int:
        return self.out_w

    @property
    def height(self) -> int:
        return self.out_h

    def build_ffmpeg_args(self) -> list[str]:
        if (uses_fps := _FFMPEG_FPS_CACHE.get(self.ffmpeg_bin)) is None:
            uses_fps = True
            with contextlib.suppress(Exception):
                p = subprocess.run(
                    [self.ffmpeg_bin, "-hide_banner", "-h", "long"],
                    capture_output=True,
                    text=True,
                    timeout=3.0,
                    check=False,
                )
                txt = f"{p.stdout or ''}\n{p.stderr or ''}"
                uses_fps = "-fps_mode" in txt or "-vsync" not in txt
            _FFMPEG_FPS_CACHE[self.ffmpeg_bin] = uses_fps
        return [
            self.ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-threads", "1",
            "-probesize", str(PROBE_SIZE_BYTES), "-analyzeduration", "0", "-f", "h264", "-i", "pipe:0",
            "-vf", f"scale={self.out_w}:{self.out_h}:flags=fast_bilinear",
            "-fps_mode" if uses_fps else "-vsync", "passthrough",
            "-pix_fmt", "rgb24", "-flush_packets", "1", "-f", "rawvideo", "pipe:1",
        ]

    def start(self) -> bool:
        self.stop()
        if shutil.which(self.ffmpeg_bin) is None:
            self.last_error = f"ffmpeg not found: {self.ffmpeg_bin}"
            _log.warning("H264StreamDecoder unavailable because %s is not installed", self.ffmpeg_bin)
            return False
        proc = subprocess.Popen(
            self.build_ffmpeg_args(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        rt = threading.Thread(
            target=self._read_stdout,
            args=(proc, self.out_w, self.out_h),
            name="skydive-h264-stdout",
            daemon=True,
        )
        et = threading.Thread(
            target=self._read_stderr,
            args=(proc,),
            name="skydive-h264-stderr",
            daemon=True,
        )
        with self._lock:
            self._proc, self._primed, self._reader_thread, self._stderr_thread = proc, False, rt, et
        rt.start()
        et.start()
        return True

    def _read_stdout(self, proc: subprocess.Popen[bytes], out_w: int, out_h: int) -> None:
        if proc.stdout is None:
            return
        fb, buf = out_w * out_h * 3, bytearray()
        with contextlib.suppress(Exception):
            while chunk := proc.stdout.read(min(65536, fb - len(buf))):
                buf.extend(chunk)
                if len(buf) == fb:
                    rgb = bytes(buf)
                    buf.clear()
                    if self._on_frame is not None:
                        self._on_frame(rgb, out_w, out_h)
                    elif self.ring is not None:
                        self.ring.push(out_w, out_h, rgb, self._last_pts_us, frame_hash=compute_frame_hash(rgb))

    def _read_stderr(self, proc: subprocess.Popen[bytes]) -> None:
        if proc.stderr is None:
            return
        chunks: list[bytes] = []
        with contextlib.suppress(Exception):
            for line in proc.stderr:
                chunks.append(line)
                if len(chunks) > 30:
                    chunks.pop(0)
        if chunks:
            self.last_error = b"".join(chunks).decode("utf-8", errors="replace").strip()[-400:]

    def feed_config(self, config_annexb: bytes) -> bool:
        """Cache Annex-B SPS/PPS config bytes for prepending on initial or keyframe video units."""
        if not config_annexb:
            return False
        with self._lock:
            self._last_config = bytes(config_annexb)
        return True

    def feed_video(self, annexb: bytes, pts_us: int = 0, *, is_keyframe: bool = False) -> bool:
        """Feed an Annex-B video frame, automatically prepending cached config when unprimed or on keyframes."""
        if not annexb:
            return False
        with self._lock:
            cfg, primed = self._last_config, self._primed
        chunk = (cfg + annexb) if (cfg and (is_keyframe or not primed) and not annexb.startswith(cfg)) else annexb
        return self.feed(chunk, pts_us=pts_us)

    def reconfigure(
        self,
        out_w: int,
        out_h: int,
        *,
        restart: bool = True,
        config_annexb: bytes | None = None,
    ) -> bool:
        """Update output dimensions (and optional SPS/PPS config), restarting ffmpeg if currently running."""
        w, h = int(out_w), int(out_h)
        if w <= 0 or h <= 0:
            raise ValueError(f"Decoder dimensions must be positive (got {w}x{h})")
        with self._lock:
            was_running = self._proc is not None and self._proc.poll() is None
            same_dims = (self.out_w, self.out_h) == (w, h)
            self.out_w, self.out_h = w, h
            if config_annexb is not None:
                self._last_config = bytes(config_annexb)
            if same_dims and was_running and config_annexb is None:
                return True
            self._primed = False
        if restart and was_running:
            return self.start()
        return True

    def feed(self, annexb: bytes, pts_us: int = 0) -> bool:
        if not annexb:
            return False
        with self._lock:
            proc = self._proc
            if proc is None or proc.stdin is None or proc.poll() is not None:
                return False
            self._last_pts_us = pts_us
            payload = annexb
            if not self._primed:
                self._primed = True
                if len(annexb) < PRIME_TARGET_BYTES:
                    payload = annexb * compute_prime_repeat(len(annexb))
        try:
            proc.stdin.write(payload)
            proc.stdin.flush()
            return True
        except (BrokenPipeError, OSError, ValueError):
            return False

    def stop(self, timeout_s: float = 4.0) -> None:
        with self._lock:
            proc, self._proc = self._proc, None
            rt, self._reader_thread = self._reader_thread, None
            et, self._stderr_thread = self._stderr_thread, None
        stop_subprocess(proc, (et, 1.0), timeout_s=timeout_s)
        if rt is not None:
            rt.join(timeout=1.0)


H264FfmpegDecoder = H264StreamDecoder
