"""Focused tests for event-driven settle, SCREEN_CAPTURE_EMPTY, decoder scaling, and single-decode caches."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from unittest.mock import patch

import pytest
from PIL import Image

from skydive_ext.devices.h264_decoder import (
    H264StreamDecoder,
    compute_decoder_stream_size,
    compute_patch_aligned_stream_size,
    ensure_jpeg_frame,
)
from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.devices.osp_wire import (
    FRAME_H264_CONFIG,
    FRAME_H264_DELTA,
    FRAME_H264_KEY,
    encode_osp_frame,
)
from skydive_ext.devices.protocol import DeviceFrame, ScreenCaptureEmptyError
from skydive_ext.devices.settle import (
    MotionGate,
    SettleOptions,
    frame_gray_thumb,
    frame_thumb_diff_ratio,
    get_frame_gray_thumb,
    is_blank_transition_frame,
    resolve_settle_options,
    wait_for_settled_frame,
)


def _encode_img(size: tuple[int, int], color: tuple[int, int, int], fmt: str = "JPEG") -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format=fmt)
    return buf.getvalue()


def test_wait_for_settled_frame_event_driven_and_stream_healthy_guard() -> None:
    ref = DeviceFrame(b"", 64, 128, seq=1, ts=1.0, rgb=Image.new("RGB", (64, 128), (120, 120, 120)).tobytes())
    captured = DeviceFrame(b"", 64, 128, seq=2, ts=2.0, rgb=Image.new("RGB", (64, 128), (220, 220, 220)).tobytes())

    class _PushDev:
        def __init__(self, *, connected: bool, dirty: bool) -> None:
            self._control_connected = connected
            self.uses_dirty_rect = dirty
            self.capture_calls = 0
            self.wait_timeouts: list[int] = []

        def get_latest_frame(self) -> DeviceFrame:
            return ref

        async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
            del after_seq
            self.wait_timeouts.append(timeout_ms)
            await asyncio.sleep(timeout_ms / 1000.0)
            return None

        async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> DeviceFrame:
            del seq, max_edge, quality
            self.capture_calls += 1
            return captured

    opts = SettleOptions(onset_timeout_ms=45, settle_quiet_ms=40, max_total_ms=140)
    healthy = _PushDev(connected=True, dirty=False)
    res_h = asyncio.run(wait_for_settled_frame(healthy, MotionGate(), ref, opts))
    assert healthy.capture_calls == 0
    assert res_h.fresh_frame is False
    assert healthy.wait_timeouts and healthy.wait_timeouts[0] <= 46
    assert res_h.elapsed_ms < 100.0

    dirty = _PushDev(connected=True, dirty=True)
    res_d = asyncio.run(wait_for_settled_frame(dirty, MotionGate(), ref, opts))
    assert dirty.capture_calls == 1 and res_d.fresh_frame is True

    offline = _PushDev(connected=False, dirty=False)
    res_o = asyncio.run(wait_for_settled_frame(offline, MotionGate(), ref, opts))
    assert offline.capture_calls == 1 and res_o.fresh_frame is True

    class _SingleFrameChangeDev(_PushDev):
        def __init__(self) -> None:
            super().__init__(connected=True, dirty=False)
            self._cur = ref

        def get_latest_frame(self) -> DeviceFrame:
            return self._cur

        async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
            if after_seq < captured.seq:
                await asyncio.sleep(0.015)
                self._cur = captured
                return captured
            await asyncio.sleep(timeout_ms / 1000.0)
            return None

    dyn = _SingleFrameChangeDev()
    res_dyn = asyncio.run(wait_for_settled_frame(dyn, MotionGate(), ref, SettleOptions(onset_timeout_ms=280, settle_quiet_ms=50, max_total_ms=800, min_dwell_ms=40)))
    assert res_dyn.onset_detected is True and res_dyn.frame.seq == captured.seq and res_dyn.elapsed_ms < 200.0 and dyn.capture_calls == 0

    assert resolve_settle_options("tap", platform="web").onset_timeout_ms == 140
    assert resolve_settle_options("type", platform="web").settle_quiet_ms == 45
    assert resolve_settle_options("tap", platform="android").onset_timeout_ms == 280
    assert resolve_settle_options("back", platform="android").onset_timeout_ms == 320


def test_osp_capture_screen_frame_empty_error_and_recovery() -> None:
    tiny_b64 = base64.b64encode(_encode_img((16, 16), (40, 120, 200))).decode("ascii")
    responses: list[tuple[int, dict[str, Any]]] = [
        (422, {"ok": False, "errorCode": "SCREEN_CAPTURE_EMPTY", "message": "blank frame"}),
        (200, {"ok": False, "errorCode": "SCREEN_CAPTURE_EMPTY", "message": "still empty"}),
        (200, {"ok": True, "mimeType": "image/jpeg", "width": 16, "height": 16, "dataBase64": tiny_b64}),
    ]

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_GET(self) -> None:
            code, body = responses.pop(0)
            raw = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"

    async def _run() -> None:
        dev = OspDeviceBackend(base_url=base, plugin_id="usb-android", device_id="emu-1")
        try:
            with pytest.raises(ScreenCaptureEmptyError) as exc1:
                await dev.capture_screen_frame()
            assert exc1.value.error_code == "SCREEN_CAPTURE_EMPTY"
            assert dev.last_screenshot_error == "SCREEN_CAPTURE_EMPTY" and dev.ring.seq == 0
            with pytest.raises(ScreenCaptureEmptyError):
                await dev.capture_screen_frame()
            assert dev.last_screenshot_error == "SCREEN_CAPTURE_EMPTY"
            frame = await dev.capture_screen_frame()
            assert frame.width == 16 and dev.last_screenshot_error is None
        finally:
            await dev.stop()

    try:
        asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()


def test_h264_decoder_fast_bilinear_scale_and_pipe_reduction() -> None:
    dec = H264StreamDecoder(840, 1470, ffmpeg_bin="ffmpeg")
    assert (dec.width, dec.height) == (840, 1470)
    args = dec.build_ffmpeg_args()
    assert args[args.index("-vf") + 1] == "scale=840:1470:flags=fast_bilinear"
    w_1470, h_1470 = compute_decoder_stream_size(1080, 1920, max_edge=1470)
    assert (w_1470, h_1470) == (840, 1470) and (w_1470 * h_1470) / (1080 * 1920) < 0.60
    w_1260, h_1260 = compute_patch_aligned_stream_size(1080, 1920, max_edge=1260)
    assert (w_1260 * h_1260) / (1080 * 1920) < 0.50
    w_2400, h_2400 = compute_patch_aligned_stream_size(1080, 2400, max_edge=1470)
    assert (w_2400 * h_2400) / (1080 * 2400) < 0.50
    assert compute_decoder_stream_size(640, 480, max_edge=1470) == (640, 480)
    dev = OspDeviceBackend(base_url="http://127.0.0.1:1", plugin_id="usb-android", device_id="d1")
    fed: list[tuple[bytes, bool]] = []
    dev._prefer_jpeg_tier = False
    dev._decoder = type("_Dec", (), {
        "width": 640, "height": 480, "reconfigured": [],
        "feed_config": lambda self, b: None,
        "reconfigure": lambda self, w, h, config_annexb=None: self.reconfigured.append((w, h)),
        "feed_video": lambda self, b, is_keyframe=False: fed.append((b, is_keyframe)),
        "stop": lambda self: None,
    })()
    dev._handle_binary_frame(encode_osp_frame(kind=FRAME_H264_KEY, payload=b"KEY", pts_us=0))
    dev._handle_binary_frame(encode_osp_frame(kind=FRAME_H264_DELTA, payload=b"DELTA", pts_us=1))
    dev._handle_binary_frame(encode_osp_frame(kind=FRAME_H264_CONFIG, payload=b"\x00\x00\x00\x01\x67", pts_us=2))
    assert fed == [(b"KEY", True), (b"DELTA", False)]
    asyncio.run(dev.stop())


def test_single_decode_thumbnail_cache_and_ensure_jpeg_lru() -> None:
    fa = DeviceFrame(_encode_img((160, 120), (30, 80, 160)), 160, 120, seq=11, mime_type="image/jpeg")
    fb = DeviceFrame(_encode_img((160, 120), (210, 50, 40)), 160, 120, seq=12, mime_type="image/jpeg")
    gate = MotionGate()
    with patch("PIL.Image.open", wraps=Image.open) as spy:
        assert gate.compare(fa, fb).changed_ratio > 0.9
        assert gate.chrome_band_max(fa, fb) > 0.9
        assert is_blank_transition_frame(fa, gate) is False
        assert get_frame_gray_thumb(fa, (64, 36)) is not None and frame_gray_thumb(fa) is not None
        assert frame_thumb_diff_ratio(fa, fb) > 0.9
        assert gate._to_gray(fa, (64, 36)) == get_frame_gray_thumb(fa, (64, 36))
        assert spy.call_count == 2
    src = DeviceFrame(_encode_img((1600, 1200), (25, 140, 230), fmt="PNG"), 1600, 1200, seq=13, mime_type="image/png")
    with patch("PIL.Image.open", wraps=Image.open) as spy_jpeg:
        out1 = ensure_jpeg_frame(src, max_edge=1000, quality=70)
        out2 = ensure_jpeg_frame(src, max_edge=1000, quality=70)
        assert out1.jpeg_bytes == out2.jpeg_bytes and (out1.width, out1.height) == (1000, 750)
        assert spy_jpeg.call_count == 1


def test_osp_wait_post_action_network_fast_path_skips_sleep() -> None:
    class _IdleToolkit:
        calls = 0

        async def call(self, name: str, args: dict[str, Any], device: Any) -> Any:
            del name, args, device
            self.calls += 1
            return type("_R", (), {"ok": True, "summary": "ok", "data": {
                "freshInflightCount": 0, "pendingImages": 0, "readyState": "complete",
                "bodyTextLen": 120, "interactiveElements": 5,
            }})()

    async def _run() -> None:
        dev = OspDeviceBackend(base_url="http://127.0.0.1:1", plugin_id="chrome-cdp", device_id="web-1", platform="web")
        tk = _IdleToolkit()
        dev.web_toolkit = tk
        try:
            since = time.monotonic()
            fresh = dev.ring.push(jpeg_bytes=_encode_img((16, 16), (10, 20, 30)), width=16, height=16)
            t0 = time.monotonic()
            got = await dev.wait_post_action_network(since)
            elapsed = time.monotonic() - t0
            assert got is fresh
            assert tk.calls == 1
            assert elapsed < 0.04
        finally:
            await dev.stop()

    asyncio.run(_run())
