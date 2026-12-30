"""Real ffmpeg/ffprobe tests for StreamVideoRecorder and `--save-video` artifact wiring."""

from __future__ import annotations

import base64
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.devices.video_recorder import StreamVideoRecorder
from skydive_ext.engine.cli import _build_parser
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.run_loader import build_run_card


def _make_jpeg_bytes(color: tuple[int, int, int], size: tuple[int, int] = (160, 120)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG", quality=85)
    return buf.getvalue()


def _ffprobe_video_stream(path: Path) -> dict[str, Any]:
    raw = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height:format=duration",
            "-of",
            "json",
            str(path),
        ],
        text=True,
        timeout=10,
    )
    return json.loads(raw)


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe required")
def test_stream_video_recorder_encodes_mixed_rgb_and_jpeg_mp4(tmp_path: Path) -> None:
    rgb_bytes = Image.new("RGB", (160, 120), (30, 120, 220)).tobytes()
    jpg_bytes = _make_jpeg_bytes((220, 80, 40), (160, 120))
    frames = [
        DeviceFrame(b"", 160, 120, seq=1, rgb=rgb_bytes),
        DeviceFrame(jpg_bytes, 160, 120, seq=2),
    ]
    idx = [0]

    def _get() -> DeviceFrame:
        cur = frames[min(idx[0], len(frames) - 1)]
        idx[0] += 1
        return cur

    mp4 = tmp_path / "recording.mp4"
    rec = StreamVideoRecorder(_get, str(mp4), fps=8)
    assert rec.start() is True
    time.sleep(0.6)
    out = rec.stop(timeout_s=5.0)
    assert out == str(mp4)
    assert mp4.is_file() and mp4.stat().st_size > 0
    probe = _ffprobe_video_stream(mp4)
    assert probe["streams"][0]["codec_name"] == "h264"
    assert probe["streams"][0]["width"] == 160
    assert probe["streams"][0]["height"] == 120
    assert float(probe["format"]["duration"]) > 0.0

    # Artifact metadata contract: non-empty recording sets has_video=True; absent sets False.
    rep = EventReporter("vid_run", tmp_path)
    rep.write_interrupted(case_name="vid_case", platform="desktop", recording_path="recording.mp4")
    card = build_run_card(tmp_path)
    assert card.has_video is True and card.recording_path == "recording.mp4"
    assert "video=recording.mp4" in (tmp_path / "digest.txt").read_text(encoding="utf-8")
    assert "recording.mp4" in (tmp_path / "report.html").read_text(encoding="utf-8")
    mp4.unlink()
    assert build_run_card(tmp_path).has_video is False


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe required")
def test_cli_save_video_dirty_rect_watchdog_flushes_playable_mp4(tmp_path: Path) -> None:
    parsed = _build_parser().parse_args(["run", "--save-video", "--goal", "demo"])
    assert parsed.save_video is True
    jpg_b64 = base64.b64encode(_make_jpeg_bytes((40, 180, 90), (160, 120))).decode("ascii")

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def _json(self, code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/api/v1/devices?pluginId=vnc-desktop":
                return self._json(200, {
                    "ok": True,
                    "devices": [{
                        "id": "ubuntu-1",
                        "platform": "desktop",
                        "generation": 1,
                        "capabilities": {"platform": "desktop", "codecs": ["dirty-rect"], "inputs": ["mouse"], "nativeWidth": 160, "nativeHeight": 120},
                    }],
                })
            if self.path.split("?", 1)[0].endswith("/screenshot"):
                return self._json(200, {
                    "ok": True,
                    "mimeType": "image/jpeg",
                    "width": 160,
                    "height": 120,
                    "generation": 1,
                    "dataBase64": jpg_b64,
                })
            return self._json(404, {"ok": False})

        def do_POST(self) -> None:
            return self._json(200, {"ok": True, "leaseId": "l1"})

        def do_DELETE(self) -> None:
            return self._json(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        base_url = f"http://127.0.0.1:{srv.server_address[1]}"
        proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "skydive_ext",
                "run",
                "--save-video",
                "--hold-for-watchdog",
                "--osp-url",
                base_url,
                "--plugin-id",
                "vnc-desktop",
                "--device-id",
                "ubuntu-1",
                "--platform",
                "desktop",
                "--run-id",
                "rec_wd",
                "--runs-dir",
                str(tmp_path),
                "--quiet",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ, "ANYSCREENDIVE_PARENT_WATCHDOG": "1"},
        )
        run_dir = tmp_path / "rec_wd"
        mp4 = run_dir / "recording.mp4"
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not (mp4.is_file() and mp4.stat().st_size > 0):
            time.sleep(0.1)
        time.sleep(0.4)
        assert proc.poll() is None
        t0 = time.monotonic()
        assert proc.stdin is not None
        proc.stdin.close()
        rc = proc.wait(timeout=5.0)
        elapsed = time.monotonic() - t0
        assert rc != 0 and elapsed < 5.0
        assert mp4.is_file() and mp4.stat().st_size > 0
        probe = _ffprobe_video_stream(mp4)
        assert probe["streams"][0]["codec_name"] == "h264"
        assert float(probe["format"]["duration"]) > 0.0
        summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
        card = json.loads((run_dir / "run-card.json").read_text(encoding="utf-8"))
        assert summary["recording_path"] == "recording.mp4"
        assert card["recording_path"] == "recording.mp4"
        assert card["has_video"] is True
        assert card["status"] == "interrupted"
        assert "video=recording.mp4" in (run_dir / "digest.txt").read_text(encoding="utf-8")
        assert "recording.mp4" in (run_dir / "report.html").read_text(encoding="utf-8")
    finally:
        srv.shutdown()
        srv.server_close()


def test_stream_video_recorder_dedups_by_hash_and_downscales_once(tmp_path: Path) -> None:
    from skydive_ext.devices.video_recorder import _frame_dedup_key

    # Identical bytes in distinct objects produce the same dedup key even with seq=0.
    raw_a = bytes([10, 20, 30]) * (1920 * 1080)
    raw_b = bytearray(raw_a)
    f1 = DeviceFrame(b"", 1920, 1080, seq=0, rgb=raw_a)
    f2 = DeviceFrame(b"", 1920, 1080, seq=0, rgb=bytes(raw_b))
    assert f1.rgb is not f2.rgb
    assert _frame_dedup_key(f1, f1.rgb or b"") == _frame_dedup_key(f2, f2.rgb or b"")

    rec = StreamVideoRecorder(lambda: None, str(tmp_path / "scaled.mp4"), fps=4, max_width=864)
    assert rec._target_dims(1920, 1080) == (864, 486)
    rec._out_size = (864, 486)
    rec._proc = None
    # Verify _ingest_frame dedups identical frames without invoking ffmpeg resize twice.
    if shutil.which("ffmpeg"):
        rec._ingest_frame(f1)
        first_payload = rec._payload
        assert first_payload is not None and len(first_payload) == 864 * 486 * 3
        rec._payload = None
        rec._ingest_frame(f2)
        assert rec._payload is None
        rec.stop(timeout_s=2.5)
