"""Lightweight standalone CLI fallback DeviceBackend connecting directly to a Chrome CDP endpoint."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import time
from typing import Any

import httpx
import websockets

from skydive_ext.devices._dispatch import dispatch_mobile_action
from skydive_ext.devices.h264_decoder import FrameRingBuffer, parse_jpeg_dimensions
from skydive_ext.devices.protocol import (
    ControlResult,
    DeviceCapabilities,
    DeviceFrame,
    DevicePlatform,
)
from skydive_ext.engine.credentials import is_loopback_url, resolve_http_proxy, sanitize_no_proxy


class CdpWebDeviceBackend:
    """Minimal standalone CDP backend for CLI usage when running without Core."""

    def __init__(
        self,
        cdp_url: str,
        *,
        initial_url: str = "",
        coord_space: str = "pixel",
        jpeg_quality: int = 80,
    ) -> None:
        sanitize_no_proxy()
        self.platform: DevicePlatform = "web"
        self.cdp_url = cdp_url.rstrip("/")
        self.serial = self.cdp_url
        self.initial_url = initial_url
        self.coord_space = coord_space
        self.jpeg_quality = max(20, min(95, int(jpeg_quality)))
        self.ring = FrameRingBuffer(max_frames=16)
        self._ws: Any = None
        self._reader_task: asyncio.Task[None] | None = None
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._next_id = 0
        self._generation = 0
        self._target_id = ""
        self._current_url = initial_url
        self._control_connected = False
        self.capabilities = DeviceCapabilities(
            platform="web",
            codecs=("jpeg",),
            inputs=("mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard"),
            supports_schema_open=True,
            supports_clipboard_text=True,
        )

    @property
    def control_connected(self) -> bool:
        return self._control_connected

    @property
    def active_target_generation(self) -> int:
        return self._generation

    @property
    def active_target_id(self) -> str:
        return self._target_id

    @property
    def current_url(self) -> str:
        return self._current_url

    async def _resolve_ws_url(self) -> str:
        if self.cdp_url.startswith(("ws://", "wss://")):
            return self.cdp_url
        async with httpx.AsyncClient(trust_env=False, proxy=resolve_http_proxy(self.cdp_url), timeout=5.0) as client:
            resp = await client.get(f"{self.cdp_url}/json/list")
            resp.raise_for_status()
            targets = resp.json()
        pages = [t for t in targets if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
        if not pages:
            raise RuntimeError(f"No attachable CDP page target found at {self.cdp_url}")
        target = pages[0]
        self._target_id = str(target.get("id") or "")
        self._current_url = str(target.get("url") or self._current_url)
        return str(target["webSocketDebuggerUrl"])

    async def _send(self, method: str, params: dict[str, Any] | None = None, *, timeout_s: float = 8.0) -> dict[str, Any]:
        if self._ws is None:
            raise RuntimeError("CDP WebSocket is not connected")
        self._next_id += 1
        cid = self._next_id
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[cid] = fut
        await self._ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s)
        finally:
            self._pending.pop(cid, None)

    async def _read_loop(self) -> None:
        assert self._ws is not None
        try:
            async for raw in self._ws:
                msg = json.loads(raw) if isinstance(raw, str) else None
                if not isinstance(msg, dict):
                    continue
                if "id" in msg and (fut := self._pending.get(int(msg["id"]))) is not None and not fut.done():
                    if "error" in msg:
                        fut.set_exception(RuntimeError(str(msg["error"])))
                    else:
                        fut.set_result(msg.get("result") or {})
                    continue
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "Page.frameNavigated" and isinstance(params.get("frame"), dict) and not params["frame"].get("parentId"):
                    self._current_url = str(params["frame"].get("url") or self._current_url)
                    self._generation += 1
        except asyncio.CancelledError:
            return
        except Exception:
            self._control_connected = False

    async def start(self) -> None:
        ws_url = await self._resolve_ws_url()
        kw: dict[str, Any] = {"max_size": 16 * 1024 * 1024, "ping_interval": 15, "ping_timeout": 15}
        if is_loopback_url(ws_url):
            kw["proxy"] = None
        self._ws = await websockets.connect(ws_url, **kw)
        self._reader_task = asyncio.create_task(self._read_loop(), name="cdp-web-reader")
        self._control_connected = True
        await self._send("Page.enable")
        if self.initial_url:
            await self.open_app("web", schema=self.initial_url)
        await self.capture_screen_frame(seq=0, quality=self.jpeg_quality)

    async def stop(self) -> None:
        self._control_connected = False
        if self._reader_task is not None and not self._reader_task.done():
            self._reader_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reader_task
        self._reader_task = None
        if self._ws is not None:
            with contextlib.suppress(Exception):
                await self._ws.close()
            self._ws = None
        self.ring.close()

    def get_latest_frame(self) -> DeviceFrame | None:
        return self.ring.get_latest()

    def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
        return self.ring.get_frame_ago(delta_ms)

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        await self.capture_screen_frame(seq=after_seq + 1, quality=self.jpeg_quality)
        return self.get_latest_frame()

    async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> DeviceFrame:
        del seq, max_edge
        res = await self._send("Page.captureScreenshot", {"format": "jpeg", "quality": max(20, min(95, int(quality or self.jpeg_quality)))})
        data = base64.b64decode(str(res.get("data") or ""))
        dims = parse_jpeg_dimensions(data) or (1280, 720)
        meta = {"target_generation": self._generation, "target_id": self._target_id, "currentUrl": self._current_url}
        return self.ring.push(jpeg_bytes=data, width=dims[0], height=dims[1], source="cdp-screenshot", meta=meta)

    def _px(self, nx: float, ny: float) -> tuple[float, float]:
        fr = self.get_latest_frame()
        w = fr.width if (fr and fr.width > 0) else 1280
        h = fr.height if (fr and fr.height > 0) else 720
        return max(0.0, min(1.0, float(nx))) * w, max(0.0, min(1.0, float(ny))) * h

    async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
        t0 = time.perf_counter()
        x, y = self._px(nx, ny)
        btn = "right" if hold_ms >= 500 else "left"
        await self._send("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y, "button": btn, "clickCount": 1})
        await self._send("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y, "button": btn, "clickCount": 1})
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
        del duration_ms
        t0 = time.perf_counter()
        x1, y1 = self._px(nx1, ny1)
        x2, y2 = self._px(nx2, ny2)
        await self._send("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x1, "y": y1, "button": "left", "clickCount": 1})
        await self._send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x2, "y": y2, "button": "left"})
        await self._send("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x2, "y": y2, "button": "left", "clickCount": 1})
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def back(self) -> ControlResult:
        t0 = time.perf_counter()
        await self._send("Runtime.evaluate", {"expression": "history.back()"})
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def home(self) -> ControlResult:
        return ControlResult(False, "home is not supported on web")

    async def press_enter(self) -> ControlResult:
        return await self.press_key("Enter")

    async def press_key(self, key: str) -> ControlResult:
        t0 = time.perf_counter()
        await self._send("Input.dispatchKeyEvent", {"type": "keyDown", "key": key})
        await self._send("Input.dispatchKeyEvent", {"type": "keyUp", "key": key})
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def type_text(self, text: str) -> ControlResult:
        t0 = time.perf_counter()
        await self._send("Input.insertText", {"text": str(text)})
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def clear_text(self, count: int = 20) -> ControlResult:
        t0 = time.perf_counter()
        for _ in range(max(1, min(64, int(count)))):
            await self.press_key("Backspace")
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
        del package_name, restart
        t0 = time.perf_counter()
        if not schema:
            return ControlResult(False, "Missing target URL")
        await self._send("Page.navigate", {"url": schema})
        self._current_url = schema
        self._generation += 1
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def execute(self, cmd: Any, frame: Any = None) -> Any:
        return await dispatch_mobile_action(self, cmd, frame or self.get_latest_frame(), coord_space=self.coord_space)

    async def start_recording(self, output_path: str) -> bool:
        del output_path
        return False

    async def stop_recording(self) -> str | None:
        return None
