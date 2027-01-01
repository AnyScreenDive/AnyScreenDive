"""Zero-mock tests for the generic OSP v1 wire codec and OspDeviceBackend open_app hook."""

from __future__ import annotations

import asyncio

from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.devices.osp_wire import (
    FRAME_H264_KEY,
    FRAME_SESSION,
    decode_osp_frame,
    encode_osp_frame,
)
from skydive_ext.tools.protocol import ToolResult


def test_osp_wire_roundtrips_session_and_h264_frames() -> None:
    session = decode_osp_frame(encode_osp_frame(kind=FRAME_SESSION, width=1080, height=2400))
    assert session is not None
    assert (session.kind, session.width, session.height) == (FRAME_SESSION, 1080, 2400)

    payload = b"\x00\x00\x00\x01\x65\x88\x84"
    frame = decode_osp_frame(encode_osp_frame(kind=FRAME_H264_KEY, payload=payload, pts_us=123_456))
    assert frame is not None
    assert (frame.kind, frame.pts_us, frame.payload) == (FRAME_H264_KEY, 123_456, payload)
    assert decode_osp_frame(b"\x00" * 11) is None


def test_osp_device_open_app_prefers_remote_call_and_passes_raw_through() -> None:
    class _RemoteToolkit:
        def __init__(self, data: object) -> None:
            self.data = data
            self.remote_calls: list[tuple[str, dict[str, object]]] = []
            self.local_calls = 0

        async def call_remote(self, name: str, args: dict[str, object], device: object = None) -> ToolResult:
            del device
            self.remote_calls.append((name, dict(args)))
            return ToolResult(ok=True, summary="ok", data=self.data)

        async def call(self, name: str, args: dict[str, object], device: object = None) -> ToolResult:
            del name, args, device
            self.local_calls += 1
            return ToolResult(ok=True, summary="local", data={})

    async def _exercise() -> None:
        toolkit = _RemoteToolkit({"status": "opened"})
        device = OspDeviceBackend(
            base_url="http://127.0.0.1:1",
            plugin_id="fixture",
            device_id="dev-1",
            platform="android",
            acquire_lease=False,
            app_toolkit=toolkit,
        )
        try:
            result = await device.open_app("com.example.app", restart=True)
            assert result.ok is True
            assert result.raw == {"status": "opened"}
            assert toolkit.local_calls == 0
            assert toolkit.remote_calls == [("open_app", {"packageName": "com.example.app", "restart": True})]

            toolkit.data = ["non-dict"]
            wrapped = await device.open_app("com.example.app")
            assert wrapped.raw == {"raw": ["non-dict"]}
        finally:
            await device._client.aclose()

    asyncio.run(_exercise())
