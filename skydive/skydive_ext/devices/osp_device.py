"""OSP v1 loopback DeviceBackend using 2-segment routes, 12B/53-bit framing, and generation guard."""

from __future__ import annotations

import contextlib
import inspect
import time
from collections.abc import Callable
from typing import Any

import httpx

from skydive_ext.devices import osp_diagnostics as _diag
from skydive_ext.devices._dispatch import dispatch_mobile_action
from skydive_ext.devices._feedback import (
    OspMockTracker,
    build_core_ssl_context,
    build_device_http_url,
    build_device_ws_url,
    compute_input_timeout_s,
    norm_platform,
)
from skydive_ext.devices.h264_decoder import H264StreamDecoder
from skydive_ext.devices.keys import build_clear_text_events, build_key_events, format_input_error
from skydive_ext.devices.osp_stream import (
    OSP_DIRTY_MIN_INTERVAL_S,
    OSP_DIRTY_POLL_IDLE_S,
    OSP_LEASE_TTL_SECONDS,
    OSP_SCREENSHOT_TIMEOUT_S,
    OspStreamSession,
)
from skydive_ext.devices.osp_wire import (
    DIRTY_BATCH_END,
    DIRTY_CODEC_COPY_RECT,
    DIRTY_CODEC_JPEG,
    DIRTY_CODEC_PNG,
    DIRTY_CODEC_RAW_RGBA,
    DIRTY_REFRESH,
    FRAME_DIRTY_RECT,
    FRAME_H264_CONFIG,
    FRAME_H264_DELTA,
    FRAME_H264_KEY,
    FRAME_HEADER_BYTES,
    FRAME_JPEG,
    FRAME_SESSION,
    MAX_FRAME_PAYLOAD,
    PTS53_MAX,
    SESSION_CLIENT_RESIZE,
    DirtyRectPayload,
    OspFrame,
    decode_dirty_rect_payload,
    decode_osp_frame,
    encode_osp_frame,
    peek_dirty_rect_flags,
)
from skydive_ext.devices.protocol import (
    ControlResult,
    DeviceCapabilities,
    DeviceFrame,
    DevicePlatform,
    ScreenCaptureEmptyError,
    normalize_foreground_state,
)
from skydive_ext.engine.credentials import is_loopback_url, resolve_http_proxy, sanitize_no_proxy

_norm_platform = norm_platform

__all__ = [
    "DIRTY_BATCH_END", "DIRTY_CODEC_COPY_RECT", "DIRTY_CODEC_JPEG", "DIRTY_CODEC_PNG", "DIRTY_CODEC_RAW_RGBA",
    "DIRTY_REFRESH", "FRAME_DIRTY_RECT", "FRAME_H264_CONFIG", "FRAME_H264_DELTA", "FRAME_H264_KEY",
    "FRAME_HEADER_BYTES", "FRAME_JPEG", "FRAME_SESSION", "MAX_FRAME_PAYLOAD",
    "OSP_DIRTY_MIN_INTERVAL_S", "OSP_DIRTY_POLL_IDLE_S", "OSP_LEASE_TTL_SECONDS", "OSP_SCREENSHOT_TIMEOUT_S",
    "PTS53_MAX", "SESSION_CLIENT_RESIZE", "DirtyRectPayload", "OspDeviceBackend", "OspFrame",
    "OspMockTracker", "ScreenCaptureEmptyError", "build_core_ssl_context", "build_device_http_url",
    "build_device_ws_url", "compute_input_timeout_s", "decode_dirty_rect_payload", "decode_osp_frame",
    "encode_osp_frame", "peek_dirty_rect_flags",
]


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


class OspDeviceBackend:
    """Primary OSP v1 DeviceBackend delegating stream/capture to `OspStreamSession` and diagnostics to `osp_diagnostics`."""

    def __init__(
        self, *, base_url: str, plugin_id: str, device_id: str, auth_token: str = "",
        core_ca_cert: str | None = None, platform: DevicePlatform | None = None,
        coord_space: str = "pixel", max_edge: int = 1470, jpeg_quality: int = 65,
        acquire_lease: bool | None = None, initial_target_generation: int = 0,
        on_device_meta: Callable[[dict[str, Any], int | None], None] | None = None,
        app_toolkit: Any | None = None, open_app_tool: str = "open_app",
        recording_delegate: Any | None = None,
    ) -> None:
        sanitize_no_proxy()
        self.base_url = base_url.rstrip("/")
        self.plugin_id, self.device_id = plugin_id, device_id
        self.serial = f"{plugin_id}:{device_id}"
        self._auth_token = auth_token.strip()
        self._ssl_ctx = build_core_ssl_context(self.base_url, core_ca_cert)
        self.platform: DevicePlatform = platform or "desktop"
        self.coord_space, self.max_edge, self.jpeg_quality = coord_space, max_edge, jpeg_quality
        self._is_loopback = is_loopback_url(self.base_url)
        self._acquire_lease = (not self._is_loopback) if acquire_lease is None else bool(acquire_lease)
        self.capabilities = DeviceCapabilities(platform=self.platform)
        self._generation = max(0, int(initial_target_generation))
        self._target_id, self._current_url = device_id, ""
        self.web_toolkit: Any = None
        self.on_device_meta = on_device_meta
        self.app_toolkit, self.open_app_tool = app_toolkit, open_app_tool
        self.recording_delegate = recording_delegate
        self._pending_alert: dict[str, Any] | None = None
        self._deadline_monotonic: float | None = None
        self._control_connected = False
        self.last_screenshot_error: str | None = None
        _diag.init_diagnostics_state(self)
        self._client = httpx.AsyncClient(
            trust_env=False,
            proxy=resolve_http_proxy(self.base_url),
            timeout=httpx.Timeout(10.0, connect=5.0),
            verify=self._ssl_ctx if self._ssl_ctx is not None else True,
        )
        self._stream = OspStreamSession(self, max_frames=16)
        self.ring = self._stream.ring

    def _headers(self) -> dict[str, str]:
        hdrs = {"Content-Type": "application/json"}
        if self._auth_token:
            hdrs["Authorization"] = f"Bearer {self._auth_token}"
        return hdrs

    def _frame_meta(self) -> dict[str, Any]:
        meta: dict[str, Any] = {"target_generation": self._generation, "target_id": self._target_id}
        if self._current_url:
            meta["currentUrl"] = self._current_url
        return meta

    @property
    def _stopping(self) -> bool:
        return self._stream.is_stopping

    @property
    def _stopped(self) -> bool:
        return self._stream.is_stopping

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

    @property
    def package_name(self) -> str:
        return str(self._last_foreground["packageName"]) if self._last_foreground else ""

    @property
    def uses_dirty_rect(self) -> bool:
        return bool(self.capabilities.codecs and self.capabilities.codecs[0] == "dirty-rect")

    @property
    def has_screenshot_poll(self) -> bool:
        return self._stream.has_screenshot_poll

    @property
    def _decoder(self) -> H264StreamDecoder | None:
        return self._stream.decoder

    @_decoder.setter
    def _decoder(self, value: H264StreamDecoder | None) -> None:
        self._stream.decoder = value

    @property
    def _prefer_jpeg_tier(self) -> bool:
        return self._stream.prefer_jpeg_tier

    @_prefer_jpeg_tier.setter
    def _prefer_jpeg_tier(self, value: bool) -> None:
        self._stream.prefer_jpeg_tier = bool(value)

    def _record_foreground(self, raw: Any) -> dict[str, Any] | None:
        if (fg := normalize_foreground_state(raw)) is not None:
            self._last_foreground = fg
        return fg

    async def refresh_foreground_app(self) -> dict[str, Any] | None:
        return await _diag.refresh_foreground_app(self)

    def get_foreground_app(self) -> dict[str, Any] | None:
        return _diag.get_foreground_app(self)

    def consume_observed_alert(self) -> dict[str, Any] | None:
        obs, self._pending_alert = self._pending_alert, None
        return obs

    def _record_observed_alert(self, raw_alert: Any) -> None:
        if isinstance(raw_alert, dict):
            self._pending_alert = dict(raw_alert)
        elif isinstance(raw_alert, str) and raw_alert.strip():
            self._pending_alert = {"text": raw_alert.strip(), "buttons": [], "source": f"osp:{self.plugin_id}"}

    def set_app_toolkit(self, toolkit: Any | None) -> None:
        self.app_toolkit = toolkit

    def _apply_meta(self, meta: Any, generation: Any = None) -> None:
        if isinstance(generation, int) and not isinstance(generation, bool) and generation >= 0:
            self._generation = generation
        if not isinstance(meta, dict):
            return
        if isinstance(tid := meta.get("activeTargetId") or meta.get("targetId"), str) and tid:
            self._target_id = tid
        if url := str(meta.get("currentUrl") or meta.get("current_url") or "").strip():
            self._current_url = url
        if "observedAlert" in meta:
            self._record_observed_alert(meta.get("observedAlert"))
        if "foreground" in meta:
            self._record_foreground(meta.get("foreground"))
        if self.on_device_meta is not None:
            self.on_device_meta(meta, generation if isinstance(generation, int) and not isinstance(generation, bool) else None)

    def _handle_binary_frame(self, raw: bytes) -> None:
        self._stream.handle_binary_frame(raw)

    def _handle_text_message(self, text: str) -> None:
        self._stream.handle_text_message(text)

    async def start(self) -> None:
        await self._stream.start()

    def stop_fast_sync(self) -> None:
        """Best-effort synchronous cleanup invoked by the stdin-EOF watchdog before ``os._exit``."""
        self._stream.stop_fast_sync()
        if callable(delegate_stop := getattr(self.recording_delegate, "stop_fast_sync", None)):
            with contextlib.suppress(Exception):
                delegate_stop()

    async def stop(self) -> None:
        await self._stream.stop()
        await self._client.aclose()

    def get_latest_frame(self) -> DeviceFrame | None:
        return self.ring.get_latest()

    def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
        return self.ring.get_frame_ago(delta_ms)

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        return await self._stream.wait_for_frame(after_seq, timeout_ms=timeout_ms)

    async def capture_screen_frame(
        self, seq: int = 0, max_edge: int = 1470, quality: int = 65, *, timeout_s: float | None = None
    ) -> DeviceFrame:
        return await self._stream.capture_screen_frame(seq=seq, max_edge=max_edge, quality=quality, timeout_s=timeout_s)

    async def send_input(self, events: list[dict[str, Any]], *, expected_generation: int | None = None) -> ControlResult:
        t0 = time.perf_counter()
        self.last_scroll_feedback, self.last_scroll_moved = "", True
        url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/input")
        body: dict[str, Any] = {"events": events}
        eff_gen = self._generation if expected_generation is None else expected_generation
        if isinstance(eff_gen, int) and not isinstance(eff_gen, bool) and eff_gen >= 1:
            body["expectedGeneration"] = eff_gen
        try:
            resp = await self._client.post(url, headers=self._headers(), json=body, timeout=compute_input_timeout_s(events))
        except httpx.TimeoutException:
            return ControlResult(
                False, "PLUGIN_TIMEOUT", elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                raw={"errorCode": "PLUGIN_TIMEOUT", "outcome_unknown": True},
            )
        except httpx.HTTPError as exc:
            return ControlResult(False, str(exc), elapsed_ms=(time.perf_counter() - t0) * 1000.0)

        try:
            parsed = resp.json()
        except ValueError:
            parsed = {}
        data = parsed if isinstance(parsed, dict) else {}
        elapsed = (time.perf_counter() - t0) * 1000.0
        if resp.status_code == 409 or data.get("errorCode") == "STALE_TARGET_GENERATION":
            if isinstance(data.get("generation"), int):
                self._generation = int(data["generation"])
            return ControlResult(False, "STALE_TARGET_GENERATION", elapsed_ms=elapsed, raw=data)
        if resp.status_code == 504 or data.get("outcomeUnknown") is True:
            err_text, details = format_input_error(resp.status_code, data)
            err = err_text if details.get("errorCode") != f"HTTP_{int(resp.status_code)}" else str(data.get("errorCode") or "PLUGIN_TIMEOUT")
            return ControlResult(False, err, elapsed_ms=elapsed, raw={**data, **details, "error_details": details, "outcome_unknown": True})
        self._apply_meta(data.get("meta"), data.get("generation"))
        if isinstance(sf := data.get("scrollFeedback"), str) and sf:
            self.last_scroll_feedback = sf
        if isinstance(sm := data.get("scrollMoved"), bool):
            self.last_scroll_moved = sm
        if "observedAlert" in data:
            self._record_observed_alert(data.get("observedAlert"))
        if "foreground" in data:
            self._record_foreground(data.get("foreground"))
        if not bool(data.get("ok", 200 <= resp.status_code < 300)):
            err_text, details = format_input_error(resp.status_code, data)
            return ControlResult(False, err_text, elapsed_ms=elapsed, raw={**data, **details, "error_details": details})
        return ControlResult(True, None, elapsed_ms=elapsed, raw=data)

    async def _inspect_click_target(
        self, nx: float, ny: float, *, intent: str = "click", timeout: float = 0.35
    ) -> tuple[Any, ...] | None:
        return await _diag.inspect_click_target(self, nx, ny, intent=intent, timeout=timeout)

    async def _inspect_focused_after_input(self, intent: str) -> None:
        await _diag.inspect_focused_after_input(self, intent)

    def format_recent_click_diagnostics(self, *, limit: int = 4) -> str:
        return _diag.format_device_recent_click_diagnostics(self, limit=limit)

    async def tap(self, nx: float, ny: float, hold_ms: int = 80, *, button: str = "left") -> ControlResult:
        cx, cy = _clamp01(nx), _clamp01(ny)
        eff_btn = button if button in ("left", "right", "middle") else "left"
        self.last_input_state_changed = False
        if self.platform == "web":
            await self._inspect_click_target(cx, cy, intent="right_click" if eff_btn == "right" else "click")
        clamped_hold = max(0, min(10_000, int(hold_ms)))
        events: list[dict[str, Any]] = [{"type": "pointer", "action": "down", "x": cx, "y": cy, "button": eff_btn}]
        if self.platform == "web":
            events.insert(0, {"type": "pointer", "action": "move", "x": cx, "y": cy})
        if clamped_hold > (120 if self.platform == "web" else 0):
            events.append({"type": "wait", "durationMs": clamped_hold})
        events.append({"type": "pointer", "action": "up", "x": cx, "y": cy, "button": eff_btn})
        return await self.send_input(events)

    async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
        x1, y1, x2, y2 = _clamp01(nx1), _clamp01(ny1), _clamp01(nx2), _clamp01(ny2)
        if self.platform == "web":
            fr = self.get_latest_frame()
            vw = float(self.capabilities.native_width or (fr.width if fr and getattr(fr, "width", 0) > 0 else 1600))
            vh = float(self.capabilities.native_height or (fr.height if fr and getattr(fr, "height", 0) > 0 else 960))
            return await self.scroll((x1 + x2) / 2.0, (y1 + y2) / 2.0, (x1 - x2) * vw * 1.1, (y1 - y2) * vh * 1.1)
        steps = 6
        base_wait, rem = divmod(max(0, min(10_000, int(duration_ms))), steps)
        events: list[dict[str, Any]] = [{"type": "pointer", "action": "down", "x": x1, "y": y1, "button": "left"}]
        for i in range(1, steps):
            if (w_ms := base_wait + (1 if i - 1 < rem else 0)) > 0:
                events.append({"type": "wait", "durationMs": w_ms})
            t = i / float(steps)
            events.append({"type": "pointer", "action": "move", "x": x1 + (x2 - x1) * t, "y": y1 + (y2 - y1) * t, "button": "left"})
        if (w_ms := base_wait + (1 if steps - 1 < rem else 0)) > 0:
            events.append({"type": "wait", "durationMs": w_ms})
        events.append({"type": "pointer", "action": "up", "x": x2, "y": y2, "button": "left"})
        return await self.send_input(events)

    async def drag(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
        x1, y1, x2, y2 = _clamp01(nx1), _clamp01(ny1), _clamp01(nx2), _clamp01(ny2)
        steps = max(4, min(14, max(0, int(duration_ms)) // 25))
        step_ms = max(10, max(0, int(duration_ms)) // steps)
        events: list[dict[str, Any]] = [
            {"type": "pointer", "action": "move", "x": x1, "y": y1},
            {"type": "pointer", "action": "down", "x": x1, "y": y1, "button": "left"},
        ]
        for i in range(1, steps + 1):
            t = i / float(steps)
            events.append({"type": "wait", "durationMs": step_ms})
            events.append({"type": "pointer", "action": "move", "x": x1 + (x2 - x1) * t, "y": y1 + (y2 - y1) * t, "button": "left"})
        events.append({"type": "pointer", "action": "up", "x": x2, "y": y2, "button": "left"})
        return await self.send_input(events)

    async def hover(self, nx: float, ny: float) -> ControlResult:
        cx, cy = _clamp01(nx), _clamp01(ny)
        if self.platform == "web":
            await self._inspect_click_target(cx, cy, intent="hover")
        return await self.send_input([{"type": "pointer", "action": "hover", "x": cx, "y": cy}])

    async def scroll(self, nx: float, ny: float, delta_x: float, delta_y: float) -> ControlResult:
        return await self.send_input([{
            "type": "scroll", "x": _clamp01(nx), "y": _clamp01(ny), "deltaX": float(delta_x), "deltaY": float(delta_y),
        }])

    async def back(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "back"}])

    async def home(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "home"}])

    async def press_enter(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "enter"}])

    async def press_key(self, key: str) -> ControlResult:
        events = build_key_events(key, platform=self.platform) or [{"type": "key", "key": str(key), "action": "press"}]
        res = await self.send_input(events)
        if res.ok and self.platform == "web":
            await self._inspect_focused_after_input("press")
        return res

    async def type_text(self, text: str) -> ControlResult:
        res = await self.send_input([{"type": "text", "text": str(text)}])
        if res.ok and self.platform == "web":
            await self._inspect_focused_after_input("type")
        return res

    async def clear_text(self, count: int = 20) -> ControlResult:
        res = await self.send_input(build_clear_text_events(self.platform, count))
        if res.ok and self.platform == "web":
            await self._inspect_focused_after_input("clear_text")
        return res

    async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
        if self.app_toolkit is None:
            return ControlResult(False, "Use RemoteHttpToolkit tools (open_app/open_url/navigate) for OSP devices")
        t0 = time.perf_counter()
        args: dict[str, Any] = {"packageName": package_name, "restart": bool(restart)}
        if schema:
            args["schema"] = schema
        try:
            # Prefer explicit remote HTTP RPC so an app toolkit cannot recurse through device.open_app().
            call_remote = getattr(self.app_toolkit, "call_remote", None)
            result = await (call_remote(self.open_app_tool, args, self) if callable(call_remote) else self.app_toolkit.call(self.open_app_tool, args, self))
        except Exception as exc:
            return ControlResult(False, str(exc), elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        ok = bool(getattr(result, "ok", False))
        error = None if ok else (getattr(result, "error", None) or getattr(result, "summary", None))
        data = getattr(result, "data", None)
        raw = data if isinstance(data, dict) else ({} if data is None else {"raw": data})
        return ControlResult(ok, error, elapsed_ms=(time.perf_counter() - t0) * 1000.0, raw=raw)

    async def execute(self, cmd: Any, frame: Any = None, *, expected_target_generation: int | None = None) -> Any:
        if expected_target_generation is not None and expected_target_generation != self._generation:
            from skydive_agent.types import ActionResult

            return ActionResult(cmd, False, "STALE_TARGET_GENERATION", 0.0)
        return await dispatch_mobile_action(self, cmd, frame or self.get_latest_frame(), coord_space=self.coord_space)

    async def diagnose_page_health(self, timeout: float = 1.0, *, since_ms: int | None = None) -> dict[str, Any] | None:
        return await _diag.diagnose_page_health(self, timeout=timeout, since_ms=since_ms)

    async def wait_post_action_network(
        self, since_mono: float, *, max_wait_s: float = 2.5, image_max_wait_s: float = 4.0
    ) -> DeviceFrame | None:
        return await _diag.wait_web_post_action(self, since_mono, max_wait_s=max_wait_s, image_max_wait_s=image_max_wait_s)

    async def wait_initial_ready(
        self, timeout_s: float = 12.0, quiet_s: float = 0.8, max_inflight: int = 2, blank_idle_bailout_s: float = 5.0
    ) -> None:
        await _diag.wait_initial_ready(
            self, timeout_s=timeout_s, quiet_s=quiet_s, max_inflight=max_inflight, blank_idle_bailout_s=blank_idle_bailout_s
        )

    async def apply_web_fixtures(
        self, toolkit: Any, *, default_url: str = "", cookies_file: str = "",
        headers_file: str = "", headers: tuple[str, ...] | list[str] = (),
        http_mock_files: tuple[str, ...] | list[str] = (), navigate_url: str = "", viewport: str = "",
    ) -> Any:
        from skydive_ext.devices.osp_fixtures import apply_osp_web_fixtures

        self.web_toolkit = toolkit
        applied = await apply_osp_web_fixtures(
            toolkit, device=self, default_url=default_url, cookies_file=cookies_file,
            headers_file=headers_file, headers=headers, http_mock_files=http_mock_files,
            navigate_url=navigate_url, viewport=viewport,
        )
        if self.platform == "web" and getattr(applied, "navigated_url", ""):
            await self.wait_initial_ready()
        return applied

    async def start_recording(self, output_path: str) -> bool:
        if callable(fn := getattr(self.recording_delegate, "start_recording", None)):
            res = fn(output_path)
            return bool(await res if inspect.isawaitable(res) else res)
        return False

    async def stop_recording(self) -> str | None:
        if callable(fn := getattr(self.recording_delegate, "stop_recording", None)):
            res = fn()
            return await res if inspect.isawaitable(res) else res
        return None
