"""Pure zero-mock tests for OSP v1 12B/53-bit framing, SPS parsing, NO_PROXY, stateful_kv, and display metadata."""

from __future__ import annotations

import os
import struct

import pytest
from skydive_agent.config import LLMConfig
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.h264_decoder import parse_h264_sps_dimensions
from skydive_ext.devices.osp_device import (
    DIRTY_BATCH_END,
    DIRTY_CODEC_COPY_RECT,
    DIRTY_CODEC_JPEG,
    DIRTY_REFRESH,
    FRAME_DIRTY_RECT,
    FRAME_H264_CONFIG,
    FRAME_H264_DELTA,
    FRAME_H264_KEY,
    FRAME_JPEG,
    FRAME_SESSION,
    PTS53_MAX,
    SESSION_CLIENT_RESIZE,
    build_device_http_url,
    build_device_ws_url,
    compute_input_timeout_s,
    decode_osp_frame,
    encode_osp_frame,
)
from skydive_ext.engine.credentials import is_loopback_url, resolve_stateful_kv, sanitize_no_proxy
from skydive_ext.engine.llm_hooks import ExtDualModeLLM, _wrap_mobile_frame


def test_session_frame_roundtrip_and_resize_flag() -> None:
    raw = encode_osp_frame(kind=FRAME_SESSION, flags=SESSION_CLIENT_RESIZE, width=1920, height=1080)
    assert len(raw) == 12
    fr = decode_osp_frame(raw)
    assert fr is not None
    assert fr.kind == FRAME_SESSION
    assert fr.width == 1920
    assert fr.height == 1080
    assert fr.is_client_resize is True


def test_dirty_rect_0x30_never_misclassified_as_0x20_keyframe() -> None:
    payload = struct.pack(">HHHHB", 10, 20, 64, 32, DIRTY_CODEC_JPEG) + b"\xff\xd8\xff\xd9"
    raw = encode_osp_frame(kind=FRAME_DIRTY_RECT, flags=DIRTY_REFRESH | DIRTY_BATCH_END, pts_us=123456, payload=payload)
    fr = decode_osp_frame(raw)
    assert fr is not None
    assert fr.kind == FRAME_DIRTY_RECT
    assert fr.kind != FRAME_H264_KEY
    assert fr.dirty_refresh is True
    assert fr.dirty_batch_end is True
    assert fr.pts_us == 123456
    assert fr.dirty_rect is not None
    assert (fr.dirty_rect.x, fr.dirty_rect.y, fr.dirty_rect.width, fr.dirty_rect.height) == (10, 20, 64, 32)
    assert fr.dirty_rect.codec == DIRTY_CODEC_JPEG


def test_dirty_rect_copy_rect_codec_and_all_frame_kinds() -> None:
    copy_payload = struct.pack(">HHHHBHH", 50, 60, 100, 80, DIRTY_CODEC_COPY_RECT, 5, 15)
    raw_copy = encode_osp_frame(kind=FRAME_DIRTY_RECT, pts_us=77, payload=copy_payload)
    fr = decode_osp_frame(raw_copy)
    assert fr is not None and fr.dirty_rect is not None
    assert fr.dirty_rect.codec == DIRTY_CODEC_COPY_RECT
    assert (fr.dirty_rect.src_x, fr.dirty_rect.src_y) == (5, 15)

    for kind in (FRAME_H264_DELTA, FRAME_JPEG, FRAME_H264_KEY, FRAME_H264_CONFIG):
        enc = encode_osp_frame(kind=kind, pts_us=42, payload=b"abc")
        dec = decode_osp_frame(enc)
        assert dec is not None and dec.kind == kind and dec.pts_us == 42 and dec.payload == b"abc"


def test_pts_53bit_bounds() -> None:
    enc = encode_osp_frame(kind=FRAME_JPEG, pts_us=PTS53_MAX, payload=b"x")
    dec = decode_osp_frame(enc)
    assert dec is not None and dec.pts_us == PTS53_MAX
    with pytest.raises(ValueError):
        encode_osp_frame(kind=FRAME_JPEG, pts_us=PTS53_MAX + 1, payload=b"x")
    with pytest.raises(ValueError):
        encode_osp_frame(kind=FRAME_JPEG, pts_us=-1, payload=b"x")


def test_two_segment_urls_encode_colons_and_input_timeout() -> None:
    http_url = build_device_http_url("http://127.0.0.1:19627/", "usb-android", "192.0.2.5:5555", "/input")
    ws_url = build_device_ws_url("https://example.org", "usb-android", "192.0.2.5:5555")
    assert http_url == "http://127.0.0.1:19627/api/v1/devices/usb-android/192.0.2.5%3A5555/input"
    assert ws_url == "wss://example.org/ws/stream/usb-android/192.0.2.5%3A5555"
    assert compute_input_timeout_s([{"type": "text", "text": "hello"}]) == pytest.approx(5.6)
    assert compute_input_timeout_s([{"type": "clipboard", "text": "world"}, {"type": "text", "text": "hello"}]) == pytest.approx(5.7)
    assert compute_input_timeout_s([{"type": "scroll", "deltaY": 120}]) == pytest.approx(10.0)
    assert compute_input_timeout_s([{"type": "wait", "durationMs": 700}]) == pytest.approx(6.2)
    assert compute_input_timeout_s([{"type": "text", "text": "a" * 2000}]) == 17.0


def test_sps_dimension_parsing() -> None:
    # Minimal Baseline profile 320x240 SPS NAL unit (Annex-B).
    sps = bytes.fromhex("000000016742001e9a740a0f8b")
    dims = parse_h264_sps_dimensions(sps)
    assert dims is not None and dims[0] == 320 and dims[1] == 240


def test_sanitize_no_proxy_normalizes_bare_ipv6_loopback() -> None:
    env = {"NO_PROXY": "127.0.0.1,::1,localhost", "no_proxy": "::1,example.org,[::1]"}
    sanitize_no_proxy(env)
    assert env["NO_PROXY"] == "127.0.0.1,[::1],localhost"
    assert env["no_proxy"] == "[::1],example.org"
    sanitize_no_proxy(env)
    assert env["NO_PROXY"] == "127.0.0.1,[::1],localhost"
    assert env["no_proxy"] == "[::1],example.org"
    assert is_loopback_url("http://127.0.0.1:19627") is True
    assert is_loopback_url("http://[::1]:19627") is True
    assert is_loopback_url("https://example.org") is False


def test_no_proxy_interop_with_upstream_ensure_loopback_never_double_brackets(monkeypatch: pytest.MonkeyPatch) -> None:
    from skydive_agent.config import ensure_loopback_no_proxy

    for initial in ("::1,example.org", "[::1],example.org", "[::1]:8080,example.org"):
        monkeypatch.delenv("no_proxy", raising=False)
        monkeypatch.setenv("NO_PROXY", initial)
        ensure_loopback_no_proxy()
        sanitize_no_proxy()
        items = os.environ["NO_PROXY"].split(",")
        assert "::1" not in items and "[::1]" in items
        assert all("[[" not in item and "]]" not in item for item in items)
        if "[::1]:8080" in initial:
            assert "all://[::1]:8080" in items

        monkeypatch.setenv("NO_PROXY", initial)
        sanitize_no_proxy()
        ensure_loopback_no_proxy()
        sanitize_no_proxy()
        items = os.environ["NO_PROXY"].split(",")
        assert "::1" not in items and "[::1]" in items
        assert all("[[" not in item and "]]" not in item for item in items)


def test_stateful_kv_never_inferred_from_loopback_ip() -> None:
    assert resolve_stateful_kv(file_cfg={}) is False
    assert resolve_stateful_kv(file_cfg={"statefulKvCache": True}) is True
    llm_default = ExtDualModeLLM(
        LLMConfig(base_url="http://127.0.0.1:8080/v1", api_key_value="", model="deepseek-chat", dialect="deepseek"),
        stateful_kv=False,
    )
    assert llm_default._supports_template_kwargs() is False
    llm_explicit = ExtDualModeLLM(
        LLMConfig(base_url="http://127.0.0.1:8080/v1", api_key_value="", model="deepseek-chat", dialect="deepseek"),
        stateful_kv=True,
    )
    assert llm_explicit._supports_template_kwargs() is True
    llm_qwen = ExtDualModeLLM(
        LLMConfig(base_url="https://api.example.org/v1", api_key_value="k", model="qwen4", dialect="qwen4"),
        stateful_kv=False,
    )
    assert llm_qwen._supports_template_kwargs() is True


def test_wrap_mobile_frame_forwards_display_bounds_and_display_id() -> None:
    src = ScreenFrame(
        jpeg_bytes=b"\xff\xd8\xff\xd9",
        width=1280,
        height=720,
        seq=3,
        display_bounds=(100, 200, 1280, 720),
        display_id="display-2",
    )
    wrapped = _wrap_mobile_frame(src)
    assert wrapped.display_bounds == (100, 200, 1280, 720)
    assert wrapped.display_id == "display-2"


def test_strong_endpoint_env_vars_applied_to_session_auditor(monkeypatch: pytest.MonkeyPatch, tmp_path: object) -> None:
    from pathlib import Path

    from skydive_ext.devices.protocol import DeviceCapabilities, DeviceFrame
    from skydive_ext.engine.session_helpers import SessionConfig
    from skydive_ext.engine.session_runner import SessionCoordinator
    from skydive_ext.engine.splitter import make_direct_plan

    class _DummyDev:
        platform = "web"
        serial = "d1"
        control_connected = True
        capabilities = DeviceCapabilities(platform="web")

        def get_latest_frame(self) -> DeviceFrame | None:
            return None

    monkeypatch.setenv("SKYDIVE_STRONG_BASE_URL", "https://strong.example.org/v1")
    monkeypatch.setenv("SKYDIVE_STRONG_MODEL", "strong-vision-model")
    monkeypatch.setenv("SKYDIVE_STRONG_API_KEY", "strong-key-123")
    coord = SessionCoordinator(
        device=_DummyDev(),  # type: ignore[arg-type]
        plan=make_direct_plan("Open page"),
        cfg=SessionConfig(
            case_name="env_check",
            runs_dir=str(Path(str(tmp_path))),
            base_url="https://fast.example.org/v1",
            api_key="fast-key",
            model="fast-model",
        ),
    )
    coord.plan = make_direct_plan("Open page")
    coord.base_url = "https://fast.example.org/v1"
    coord.api_key = "fast-key"
    coord.model = "fast-model"
    coord._init_components()
    assert coord.active_auditor is not None
    assert coord.active_auditor._base_url == "https://strong.example.org/v1"
    assert coord.active_auditor._model == "strong-vision-model"
    assert coord.active_auditor._api_key == "strong-key-123"


def test_ensure_jpeg_frame_converts_png_and_downscales_to_max_edge() -> None:
    import io

    from PIL import Image

    from skydive_ext.devices.h264_decoder import ensure_jpeg_frame, parse_jpeg_dimensions
    from skydive_ext.devices.protocol import DeviceFrame

    buf = io.BytesIO()
    Image.new("RGB", (2000, 1000), (20, 120, 220)).save(buf, format="PNG")
    src = DeviceFrame(buf.getvalue(), 2000, 1000, seq=1, mime_type="image/png")
    out = ensure_jpeg_frame(src, max_edge=1470, quality=75)
    assert out.mime_type == "image/jpeg"
    assert out.jpeg_bytes.startswith(b"\xff\xd8")
    dims = parse_jpeg_dimensions(out.jpeg_bytes)
    assert dims is not None and max(dims) == 1470
    assert (out.width, out.height) == dims


def test_llm_headers_env_and_osp_loopback_default_lease(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    from skydive_ext.devices.osp_device import OspDeviceBackend
    from skydive_ext.engine.credentials import build_llm_headers

    monkeypatch.setenv(
        "ANYSCREENDIVE_LLM_HEADERS_JSON",
        '{"X-Custom": "abc", "Authorization": "Bearer wrong", "X-Num": 42}',
    )
    hdrs = build_llm_headers("https://api.example.org/v1", "real-key", extra={"X-Extra": "1"})
    assert hdrs["X-Custom"] == "abc"
    assert hdrs["X-Num"] == "42"
    assert hdrs["X-Extra"] == "1"
    assert hdrs["Authorization"] == "Bearer real-key"

    monkeypatch.setenv("ANYSCREENDIVE_LLM_HEADERS_JSON", "{not-json")
    assert build_llm_headers("https://api.example.org/v1", "k")["Authorization"] == "Bearer k"

    async def _check_lease_defaults() -> None:
        local_dev = OspDeviceBackend(base_url="http://127.0.0.1:19627", plugin_id="p", device_id="d")
        remote_dev = OspDeviceBackend(base_url="https://core.example.org", plugin_id="p", device_id="d")
        assert local_dev._acquire_lease is False
        assert remote_dev._acquire_lease is True
        await local_dev.stop()
        await remote_dev.stop()

    asyncio.run(_check_lease_defaults())


def test_anyscreendive_llm_api_key_and_cli_api_key_env(monkeypatch: pytest.MonkeyPatch) -> None:
    from skydive_ext.engine.cli import _build_parser, _resolve_llm_api_key
    from skydive_ext.engine.credentials import build_llm_headers, resolve_llm_credentials

    for name in (
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "ANTHROPIC_API_KEY",
        "SKYDIVE_STRONG_API_KEY",
        "SKYDIVE_LLM_API_KEY",
        "SKYDIVE_API_TOKEN",
        "ANYSCREENDIVE_LLM_API_KEY",
    ):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("ANYSCREENDIVE_LLM_API_KEY", "asd-live-token-xyz")
    base, key, model = resolve_llm_credentials(base_url="http://127.0.0.1:19999/v1", model="demo-model")
    assert (base, key, model) == ("http://127.0.0.1:19999/v1", "asd-live-token-xyz", "demo-model")
    assert build_llm_headers(base, key)["Authorization"] == "Bearer asd-live-token-xyz"

    parser = _build_parser()
    assert _resolve_llm_api_key(parser.parse_args(["run", "--goal", "demo"])) == "asd-live-token-xyz"
    monkeypatch.setenv("CUSTOM_KEY_ENV", "custom-env-key")
    assert _resolve_llm_api_key(parser.parse_args(["run", "--goal", "demo", "--api-key-env", "CUSTOM_KEY_ENV"])) == "custom-env-key"
    assert _resolve_llm_api_key(parser.parse_args(["run", "--goal", "demo", "--api-key", "direct-key"])) == "direct-key"
