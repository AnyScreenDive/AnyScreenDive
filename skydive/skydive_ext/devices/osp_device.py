"""OSP v1 loopback DeviceBackend using 2-segment routes, 12B/53-bit framing, and generation guard."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import inspect
import json
import logging
import shutil
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import httpx
import websockets

from skydive_ext.devices._dispatch import dispatch_mobile_action
from skydive_ext.devices._feedback import (
    OspMockTracker,
    build_core_ssl_context,
    build_device_http_url,
    build_device_ws_url,
    build_page_diagnostics_result,
    compute_input_timeout_s,
    extract_dom_state_signature,
    extract_page_readiness_sig,
    fetch_foreground_sync,
    format_dom_element_feedback,
    format_recent_click_diagnostics,
    frame_strictly_after_mono,
    norm_platform,
    wait_initial_web_ready,
)
from skydive_ext.devices.h264_decoder import (
    FrameRingBuffer,
    H264StreamDecoder,
    compute_decoder_stream_size,
    parse_h264_sps_dimensions,
    parse_jpeg_dimensions,
)
from skydive_ext.devices.keys import (
    build_clear_text_events,
    build_key_events,
    format_input_error,
    frame_after_mono,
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

_log = logging.getLogger(__name__)
OSP_LEASE_TTL_SECONDS = 120
OSP_SCREENSHOT_TIMEOUT_S = 16.0
OSP_DIRTY_POLL_IDLE_S = 3.0
OSP_DIRTY_MIN_INTERVAL_S = 0.04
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


class OspDeviceBackend:
    """Primary OSP v1 DeviceBackend talking 2-segment HTTP/WS endpoints on Core."""

    def __init__(
        self,
        *,
        base_url: str,
        plugin_id: str,
        device_id: str,
        auth_token: str = "",
        core_ca_cert: str | None = None,
        platform: DevicePlatform | None = None,
        coord_space: str = "pixel",
        max_edge: int = 1470,
        jpeg_quality: int = 65,
        acquire_lease: bool | None = None,
        initial_target_generation: int = 0,
        on_device_meta: Callable[[dict[str, Any], int | None], None] | None = None,
        app_toolkit: Any | None = None,
        open_app_tool: str = "open_app",
        recording_delegate: Any | None = None,
    ) -> None:
        sanitize_no_proxy()
        self.base_url = base_url.rstrip("/")
        self.plugin_id = plugin_id
        self.device_id = device_id
        self.serial = f"{plugin_id}:{device_id}"
        self._auth_token = auth_token.strip()
        self._ssl_ctx = build_core_ssl_context(self.base_url, core_ca_cert)
        self.platform: DevicePlatform = platform or "desktop"
        self.coord_space = coord_space
        self.max_edge = max_edge
        self.jpeg_quality = jpeg_quality
        self._is_loopback = is_loopback_url(self.base_url)
        self._acquire_lease = (not self._is_loopback) if acquire_lease is None else bool(acquire_lease)
        self.ring = FrameRingBuffer(max_frames=16)
        self.capabilities = DeviceCapabilities(platform=self.platform)
        self._generation = max(0, int(initial_target_generation))
        self._target_id = device_id
        self._dirty_wake = asyncio.Event()
        self._last_poll_capture_mono: float = 0.0
        self._current_url = ""
        self.cookie_warnings: list[str] = []
        self.console_errors: list[Any] = []
        self.http_errors: list[dict[str, Any]] = []
        self.failed_requests: list[dict[str, Any]] = []
        self._uncaught_exceptions: list[Any] = []
        self._inflight_requests: list[Any] = []
        self.mock_tracker = OspMockTracker()
        self.web_toolkit: Any = None
        self.on_device_meta = on_device_meta
        self.app_toolkit = app_toolkit
        self.open_app_tool = open_app_tool
        self.recording_delegate = recording_delegate
        self.last_click_feedback = ""
        self.last_scroll_feedback = ""
        self.last_scroll_moved = True
        self.last_input_state_changed = False
        self._last_pointer_xy: tuple[float, float] | None = None
        self._last_focused_state: tuple[Any, ...] | None = None
        self._recent_click_targets: list[dict[str, Any]] = []
        self._pending_alert: dict[str, Any] | None = None
        self._last_foreground: dict[str, Any] | None = None
        self._deadline_monotonic: float | None = None
        self._lease_id: str | None = None
        self._control_connected = False
        self._stopping = False
        self._h264_config = b""
        self._stream_size: tuple[int, int] = (0, 0)
        self._has_ffmpeg = shutil.which("ffmpeg") is not None
        self._prefer_jpeg_tier = not self._has_ffmpeg
        self.last_screenshot_error: str | None = None
        self._decoder: H264StreamDecoder | None = None
        self._stream_task: asyncio.Task[None] | None = None
        self._poll_task: asyncio.Task[None] | None = None
        self._lease_task: asyncio.Task[None] | None = None
        self._client = httpx.AsyncClient(
            trust_env=False,
            proxy=resolve_http_proxy(self.base_url),
            timeout=httpx.Timeout(10.0, connect=5.0),
            verify=self._ssl_ctx if self._ssl_ctx is not None else True,
        )

    def _headers(self) -> dict[str, str]:
        hdrs = {"Content-Type": "application/json"}
        if self._auth_token:
            hdrs["Authorization"] = f"Bearer {self._auth_token}"
        return hdrs

    @property
    def _stopped(self) -> bool:
        return self._stopping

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

    def _record_foreground(self, raw: Any) -> dict[str, Any] | None:
        if (fg := normalize_foreground_state(raw)) is not None:
            self._last_foreground = fg
        return fg

    def _has_foreground_tool(self) -> bool:
        tk = self.app_toolkit
        if tk is None or not hasattr(tk, "list_tools"):
            return False
        with contextlib.suppress(Exception):
            return any(getattr(s, "name", "") == "get_foreground_app" for s in (tk.list_tools() or ()))
        return False

    async def refresh_foreground_app(self) -> dict[str, Any] | None:
        if not self._has_foreground_tool():
            return dict(self._last_foreground) if self._last_foreground else None
        tk = self.app_toolkit
        try:
            call_remote = getattr(tk, "call_remote", None)
            res = await (call_remote("get_foreground_app", {}, self) if callable(call_remote) else tk.call("get_foreground_app", {}, self))
        except Exception:
            return dict(self._last_foreground) if self._last_foreground else None
        if getattr(res, "ok", False) and (fg := self._record_foreground(getattr(res, "data", None))) is not None:
            return dict(fg)
        return dict(self._last_foreground) if self._last_foreground else None

    def get_foreground_app(self) -> dict[str, Any] | None:
        if self._last_foreground is not None:
            return dict(self._last_foreground)
        if not self._has_foreground_tool():
            return None
        return dict(fg) if (fg := self._record_foreground(fetch_foreground_sync(self))) is not None else None

    @property
    def uses_dirty_rect(self) -> bool:
        return bool(self.capabilities.codecs and self.capabilities.codecs[0] == "dirty-rect")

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

    async def _probe_device_meta(self) -> None:
        list_url = f"{self.base_url}/api/v1/devices?pluginId={quote(self.plugin_id, safe='')}"
        try:
            resp = await self._client.get(list_url, headers=self._headers(), timeout=3.0)
        except httpx.HTTPError as exc:
            _log.warning("Failed to probe device metadata for %s: %s", self.serial, exc)
            return
        if resp.status_code in (401, 403, 404):
            resp.raise_for_status()
        if resp.status_code != 200:
            _log.warning("Device metadata probe returned HTTP %s for %s", resp.status_code, self.serial)
            return
        try:
            payload = resp.json()
        except ValueError as exc:
            _log.warning("Invalid JSON from device metadata probe for %s: %s", self.serial, exc)
            return
        dev: dict[str, Any] | None = None
        if isinstance(payload, dict) and isinstance(payload.get("devices"), list):
            for item in payload["devices"]:
                if isinstance(item, dict) and str(item.get("id") or "") == self.device_id:
                    dev = item
                    break
        elif isinstance(payload, dict) and isinstance(payload.get("device"), dict):
            dev = payload["device"]
        if dev is not None:
            self.platform = _norm_platform(dev.get("platform") or self.platform)
            caps = dev.get("capabilities") if isinstance(dev.get("capabilities"), dict) else {}
            codecs = tuple(str(c).strip().lower() for c in (caps.get("codecs") or ("jpeg",)) if str(c).strip())
            inputs = tuple(str(i).strip().lower() for i in (caps.get("inputs") or ()) if str(i).strip())
            self.capabilities = DeviceCapabilities(
                platform=_norm_platform(caps.get("platform") or self.platform),
                codecs=codecs or ("jpeg",),
                inputs=inputs or ("touch", "mouse", "keyboard", "system_keys"),
                supports_clipboard_text="clipboard" in inputs,
                supports_hardware_back="system_keys" in inputs,
                native_width=int(caps.get("nativeWidth") or 0),
                native_height=int(caps.get("nativeHeight") or 0),
            )
            self._apply_meta(dev.get("meta"), dev.get("generation"))

    async def _acquire_or_renew_lease(self) -> None:
        url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/lease")
        resp = await self._client.post(url, headers=self._headers(), json={"ttlSeconds": OSP_LEASE_TTL_SECONDS}, timeout=5.0)
        if resp.status_code < 400:
            data = resp.json()
            if isinstance(data, dict) and data.get("leaseId"):
                self._lease_id = str(data["leaseId"])

    async def _lease_loop(self) -> None:
        interval_s = OSP_LEASE_TTL_SECONDS / 2.0
        while not self._stopping:
            await asyncio.sleep(interval_s)
            if self._stopping:
                break
            with contextlib.suppress(Exception):
                await self._acquire_or_renew_lease()

    @property
    def has_screenshot_poll(self) -> bool:
        return self._poll_task is not None and not self._poll_task.done()

    async def _screenshot_poll_loop(self, interval_s: float | None = None) -> None:
        idle_s = (OSP_DIRTY_POLL_IDLE_S if self.uses_dirty_rect else 0.5) if interval_s is None else interval_s
        while not self._stopping:
            if self.uses_dirty_rect:
                woke = False
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._dirty_wake.wait(), timeout=idle_s)
                    woke = True
                self._dirty_wake.clear()
                if self._stopping:
                    break
                if woke and (gap := OSP_DIRTY_MIN_INTERVAL_S - (time.monotonic() - self._last_poll_capture_mono)) > 0.0:
                    await asyncio.sleep(gap)
                    self._dirty_wake.clear()
            else:
                await asyncio.sleep(idle_s)
            if self._stopping:
                break
            self._last_poll_capture_mono = time.monotonic()
            with contextlib.suppress(Exception):
                await self.capture_screen_frame(seq=0, max_edge=self.max_edge, quality=self.jpeg_quality)

    def _ensure_screenshot_poll(self) -> None:
        if not self._stopping and (self._poll_task is None or self._poll_task.done()):
            self._poll_task = asyncio.create_task(self._screenshot_poll_loop(), name=f"osp-poll-{self.plugin_id}")

    async def start(self) -> None:
        self._stopping = False
        await self._probe_device_meta()
        if self._acquire_lease:
            with contextlib.suppress(Exception):
                await self._acquire_or_renew_lease()
            self._lease_task = asyncio.create_task(self._lease_loop(), name=f"osp-lease-{self.plugin_id}")
        self._control_connected = True
        self._stream_task = asyncio.create_task(self._stream_loop(), name=f"osp-stream-{self.plugin_id}")
        if self.uses_dirty_rect or self._prefer_jpeg_tier:
            self._ensure_screenshot_poll()
        # HarmonyOS H.264 cold start (5-15s) exceeds the 5s OSP screenshot budget; frames arrive via /ws/stream.
        if self.platform != "harmony":
            with contextlib.suppress(Exception):
                await self.capture_screen_frame(seq=0, max_edge=self.max_edge, quality=self.jpeg_quality)

    def stop_fast_sync(self) -> None:
        """Best-effort synchronous cleanup invoked by the stdin-EOF watchdog before ``os._exit``."""
        self._stopping = True
        self._control_connected = False
        self.ring.close()
        if self._decoder is not None:
            with contextlib.suppress(Exception):
                self._decoder.stop(timeout_s=1.0)
            self._decoder = None
        if self._acquire_lease:
            url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/lease")
            with contextlib.suppress(Exception), httpx.Client(
                trust_env=False,
                proxy=resolve_http_proxy(self.base_url),
                timeout=1.0,
                verify=self._ssl_ctx if self._ssl_ctx is not None else True,
            ) as sync_client:
                sync_client.delete(url, headers=self._headers())
        delegate_stop = getattr(self.recording_delegate, "stop_fast_sync", None)
        if callable(delegate_stop):
            with contextlib.suppress(Exception):
                delegate_stop()

    async def stop(self) -> None:
        self._stopping = True
        self._dirty_wake.set()
        self._control_connected = False
        self.ring.close()
        for task in (self._stream_task, self._poll_task, self._lease_task):
            if task is not None and not task.done():
                task.cancel()
        for task in (self._stream_task, self._poll_task, self._lease_task):
            if task is not None:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        self._stream_task = self._poll_task = self._lease_task = None
        if self._decoder is not None:
            self._decoder.stop()
            self._decoder = None
        if self._acquire_lease:
            url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/lease")
            with contextlib.suppress(Exception):
                await self._client.delete(url, headers=self._headers(), timeout=3.0)
        await self._client.aclose()

    def _on_decoded_rgb(self, rgb: bytes, width: int, height: int) -> None:
        meta = {"target_generation": self._generation, "target_id": self._target_id}
        if self._current_url:
            meta["currentUrl"] = self._current_url
        self.ring.push(rgb=rgb, width=width, height=height, jpeg_bytes=b"", source="osp-h264", meta=meta)

    def _handle_binary_frame(self, raw: bytes) -> None:
        if (dirty_flags := peek_dirty_rect_flags(raw)) is not None:
            if dirty_flags & (DIRTY_BATCH_END | DIRTY_REFRESH):
                self._dirty_wake.set()
            return
        fr = decode_osp_frame(raw)
        if fr is None:
            return
        if fr.kind == FRAME_SESSION:
            self._stream_size = (fr.width, fr.height)
            if self._decoder is not None:
                self._decoder.stop()
                self._decoder = None
            return
        if fr.kind == FRAME_JPEG and fr.payload:
            dims = parse_jpeg_dimensions(fr.payload) or self._stream_size
            w, h = dims if (dims[0] > 0 and dims[1] > 0) else (self.capabilities.native_width, self.capabilities.native_height)
            meta = {"target_generation": self._generation, "target_id": self._target_id}
            if self._current_url:
                meta["currentUrl"] = self._current_url
            self.ring.push(jpeg_bytes=fr.payload, width=w, height=h, source="osp-jpeg", meta=meta)
            return
        if fr.kind == FRAME_H264_CONFIG and fr.payload:
            self._h264_config = fr.payload
            if dims := parse_h264_sps_dimensions(fr.payload):
                self._stream_size = dims
                out_w, out_h = compute_decoder_stream_size(*dims, max_edge=self.max_edge)
                if self._decoder is not None:
                    self._decoder.reconfigure(out_w, out_h, config_annexb=fr.payload) if (self._decoder.width, self._decoder.height) != (out_w, out_h) else self._decoder.feed_config(fr.payload)
            return
        if fr.kind not in (FRAME_H264_KEY, FRAME_H264_DELTA) or not fr.payload or self._prefer_jpeg_tier:
            return
        if self._decoder is None and self._stream_size[0] > 0 and self._stream_size[1] > 0:
            dec = H264StreamDecoder(*compute_decoder_stream_size(*self._stream_size, max_edge=self.max_edge), on_frame=self._on_decoded_rgb)
            if self._h264_config:
                dec.feed_config(self._h264_config)
            if not dec.start():
                self._prefer_jpeg_tier = True
                self._ensure_screenshot_poll()
                return
            self._decoder = dec
        if self._decoder is not None:
            self._decoder.feed_video(fr.payload, is_keyframe=(fr.kind == FRAME_H264_KEY))

    def _handle_text_message(self, text: str) -> None:
        with contextlib.suppress(ValueError):
            msg = json.loads(text)
            if isinstance(msg, dict) and msg.get("type") == "generation":
                self._apply_meta(msg, msg.get("generation"))

    async def _stream_loop(self) -> None:
        hdrs = {"Authorization": f"Bearer {self._auth_token}"} if self._auth_token else None
        backoff = 0.75
        while not self._stopping:
            ws_url = build_device_ws_url(self.base_url, self.plugin_id, self.device_id)
            try:
                connect_kw: dict[str, Any] = {"max_size": MAX_FRAME_PAYLOAD + 64, "ping_interval": 15, "ping_timeout": 15}
                if hdrs:
                    connect_kw["additional_headers"] = hdrs
                if self._is_loopback:
                    connect_kw["proxy"] = None
                if ws_url.startswith("wss://") and self._ssl_ctx is not None:
                    connect_kw["ssl"] = self._ssl_ctx
                async with websockets.connect(ws_url, **connect_kw) as ws:
                    backoff = 0.75
                    self._control_connected = True
                    async for msg in ws:
                        if self._stopping:
                            return
                        if isinstance(msg, bytes):
                            self._handle_binary_frame(msg)
                        elif isinstance(msg, str):
                            self._handle_text_message(msg)
            except asyncio.CancelledError:
                return
            except Exception as exc:
                if self._stopping:
                    return
                status = getattr(getattr(exc, "response", None), "status_code", None) or getattr(exc, "status_code", None)
                if status in (401, 403, 404):
                    _log.warning("Stopping OSP stream loop for %s due to fatal HTTP %s", self.serial, status)
                    self._control_connected = False
                    return
                _log.warning("OSP stream disconnected for %s (%s); retrying in %.2fs", self.serial, exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(4.0, backoff * 1.6)

    def get_latest_frame(self) -> DeviceFrame | None:
        return self.ring.get_latest()

    def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
        return self.ring.get_frame_ago(delta_ms)

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        if self.uses_dirty_rect:
            await self.capture_screen_frame(seq=after_seq + 1, max_edge=self.max_edge, quality=self.jpeg_quality)
            return self.get_latest_frame()
        return await self.ring.wait_for_frame(after_seq, timeout_ms=timeout_ms)

    async def capture_screen_frame(
        self, seq: int = 0, max_edge: int = 1470, quality: int = 65, *, timeout_s: float | None = None
    ) -> DeviceFrame:
        del seq
        url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/screenshot")
        params: dict[str, int] = {}
        if max_edge > 0:
            params["maxEdge"] = int(max_edge)
        if quality > 0:
            params["quality"] = int(quality)
        eff_timeout = OSP_SCREENSHOT_TIMEOUT_S if timeout_s is None else max(0.5, float(timeout_s))
        if self._deadline_monotonic is not None:
            rem = max(0.0, self._deadline_monotonic - time.monotonic())
            if rem > 0.0:
                eff_timeout = max(0.5, min(eff_timeout, rem))
        resp = await self._client.get(url, headers=self._headers(), params=params or None, timeout=eff_timeout)
        def _empty(msg: str) -> ScreenCaptureEmptyError:
            self.last_screenshot_error = "SCREEN_CAPTURE_EMPTY"
            return ScreenCaptureEmptyError(msg)

        if resp.status_code >= 400:
            err_body: Any = None
            with contextlib.suppress(ValueError):
                err_body = resp.json()
            err_d = err_body if isinstance(err_body, dict) else {}
            if resp.status_code == 422 or err_d.get("errorCode") == "SCREEN_CAPTURE_EMPTY":
                raise _empty(str(err_d.get("message") or err_d.get("error") or "SCREEN_CAPTURE_EMPTY"))
        resp.raise_for_status()
        payload = resp.json()
        if isinstance(payload, dict) and payload.get("errorCode") == "SCREEN_CAPTURE_EMPTY":
            raise _empty(str(payload.get("message") or payload.get("error") or "SCREEN_CAPTURE_EMPTY"))
        raw_b64 = str(payload.get("dataBase64") or "")
        img_bytes = base64.b64decode(raw_b64) if raw_b64 else b""
        if not img_bytes:
            raise _empty("empty screenshot payload")
        dims = parse_jpeg_dimensions(img_bytes)
        if dims is None or (img_bytes[:2] == b"\xff\xd8" and img_bytes[-2:] != b"\xff\xd9"):
            raise ValueError("OSP screenshot returned empty or corrupt image frame")
        self.last_screenshot_error = None
        w = int(payload.get("width") or dims[0])
        h = int(payload.get("height") or dims[1])
        self._apply_meta(payload.get("meta"), payload.get("generation"))
        meta: dict[str, Any] = {"target_generation": self._generation, "target_id": self._target_id}
        if self._current_url:
            meta["currentUrl"] = self._current_url
        mime = str(payload.get("mimeType") or "image/jpeg")
        return self.ring.push(jpeg_bytes=img_bytes, width=w, height=h, mime_type=mime, source="osp-screenshot", meta=meta)

    async def send_input(
        self,
        events: list[dict[str, Any]],
        *,
        expected_generation: int | None = None,
    ) -> ControlResult:
        t0 = time.perf_counter()
        self.last_scroll_feedback = ""
        self.last_scroll_moved = True
        url = build_device_http_url(self.base_url, self.plugin_id, self.device_id, "/input")
        body: dict[str, Any] = {"events": events}
        eff_gen = self._generation if expected_generation is None else expected_generation
        if isinstance(eff_gen, int) and not isinstance(eff_gen, bool) and eff_gen >= 1:
            body["expectedGeneration"] = eff_gen
        timeout_s = compute_input_timeout_s(events)
        try:
            resp = await self._client.post(url, headers=self._headers(), json=body, timeout=timeout_s)
        except httpx.TimeoutException:
            return ControlResult(
                False,
                "PLUGIN_TIMEOUT",
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                raw={"errorCode": "PLUGIN_TIMEOUT", "outcome_unknown": True},
            )
        except httpx.HTTPError as exc:
            return ControlResult(False, str(exc), elapsed_ms=(time.perf_counter() - t0) * 1000.0)

        try:
            data = resp.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}
        if resp.status_code == 409 or data.get("errorCode") == "STALE_TARGET_GENERATION":
            if isinstance(data.get("generation"), int):
                self._generation = int(data["generation"])
            return ControlResult(
                False,
                "STALE_TARGET_GENERATION",
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                raw=data,
            )
        if resp.status_code == 504 or data.get("outcomeUnknown") is True:
            err_text, details = format_input_error(resp.status_code, data)
            return ControlResult(
                False,
                err_text if details.get("errorCode") != f"HTTP_{int(resp.status_code)}" else str(data.get("errorCode") or "PLUGIN_TIMEOUT"),
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                raw={**data, **details, "error_details": details, "outcome_unknown": True},
            )
        self._apply_meta(data.get("meta"), data.get("generation"))
        if isinstance(sf := data.get("scrollFeedback"), str) and sf:
            self.last_scroll_feedback = sf
        if isinstance(sm := data.get("scrollMoved"), bool):
            self.last_scroll_moved = sm
        if "observedAlert" in data:
            self._record_observed_alert(data.get("observedAlert"))
        if "foreground" in data:
            self._record_foreground(data.get("foreground"))
        ok = bool(data.get("ok", 200 <= resp.status_code < 300))
        if not ok:
            err_text, details = format_input_error(resp.status_code, data)
            return ControlResult(
                False,
                err_text,
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                raw={**data, **details, "error_details": details},
            )
        return ControlResult(True, None, elapsed_ms=(time.perf_counter() - t0) * 1000.0, raw=data)

    async def _inspect_click_target(
        self, nx: float, ny: float, *, intent: str = "click", timeout: float = 0.35
    ) -> tuple[Any, ...] | None:
        self.last_click_feedback = ""
        if self.platform != "web" or self.web_toolkit is None:
            return None
        fr = self.get_latest_frame()
        raw_w = int(fr.width) if fr and getattr(fr, "width", 0) > 0 else (self.capabilities.native_width or 1470)
        raw_h = int(fr.height) if fr and getattr(fr, "height", 0) > 0 else (self.capabilities.native_height or 882)
        scale = min(1.0, float(self.max_edge) / float(max(raw_w, raw_h))) if self.max_edge > 0 and max(raw_w, raw_h) > 0 else 1.0
        fw, fh = max(1, round(raw_w * scale)), max(1, round(raw_h * scale))
        px, py = round(nx * fw), round(ny * fh)
        try:
            async with asyncio.timeout(timeout):
                args = {"x": nx, "y": ny, "radius": 48, "limit": 6, "coordSpace": "normalized"}
                try:
                    res = await self.web_toolkit.call("locate_elements", args, self, screen_size=(fw, fh))
                except TypeError:
                    res = await self.web_toolkit.call("locate_elements", args, self)
        except Exception:
            return None
        els = (res.data or {}).get("elements") if res.ok and isinstance(res.data, dict) else None
        if not isinstance(els, list) or not els:
            return None
        data_dict = res.data if isinstance(res.data, dict) else {}
        vw = float(data_dict.get("viewportWidth") or self.capabilities.native_width or fw or 1)
        vh = float(data_dict.get("viewportHeight") or self.capabilities.native_height or fh or 1)

        def _frame_xy(item: dict[str, Any], fx_def: int, fy_def: int) -> tuple[int, int]:
            if isinstance(item.get("nx"), (int, float)) and isinstance(item.get("ny"), (int, float)):
                return round(float(item["nx"]) * fw), round(float(item["ny"]) * fh)
            if isinstance(item.get("fx"), (int, float)) and isinstance(item.get("fy"), (int, float)):
                return int(round(float(item["fx"]))), int(round(float(item["fy"])))
            if isinstance(item.get("cx"), (int, float)) and isinstance(item.get("cy"), (int, float)) and vw > 0 and vh > 0:
                return round(float(item["cx"]) * fw / vw), round(float(item["cy"]) * fh / vh)
            return fx_def, fy_def

        feedback, record = format_dom_element_feedback(els, px, py, _frame_xy, intent=intent)
        if not feedback or record is None:
            return None
        sig = extract_dom_state_signature(els[0] if isinstance(els[0], dict) else None)
        self.last_click_feedback = feedback
        if intent in ("click", "hover"):
            self._last_pointer_xy = (nx, ny)
            self._last_focused_state = sig
            self._recent_click_targets.append(record)
            if len(self._recent_click_targets) > 8:
                self._recent_click_targets = self._recent_click_targets[-8:]
        return sig

    async def _inspect_focused_after_input(self, intent: str) -> None:
        self.last_input_state_changed = False
        if self.platform != "web" or self.web_toolkit is None or self._last_pointer_xy is None:
            return
        before = self._last_focused_state
        after = await self._inspect_click_target(*self._last_pointer_xy, intent=intent)
        if after is not None:
            self._last_focused_state = after
            if before is not None and after != before:
                self.last_input_state_changed = True

    def format_recent_click_diagnostics(self, *, limit: int = 4) -> str:
        return format_recent_click_diagnostics(self.last_scroll_feedback, self._recent_click_targets, limit=limit)

    async def tap(self, nx: float, ny: float, hold_ms: int = 80, *, button: str = "left") -> ControlResult:
        cx, cy = max(0.0, min(1.0, float(nx))), max(0.0, min(1.0, float(ny)))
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
        x1, y1 = max(0.0, min(1.0, float(nx1))), max(0.0, min(1.0, float(ny1)))
        x2, y2 = max(0.0, min(1.0, float(nx2))), max(0.0, min(1.0, float(ny2)))
        if self.platform == "web":
            fr = self.get_latest_frame()
            vw = float(self.capabilities.native_width or (fr.width if fr and getattr(fr, "width", 0) > 0 else 1600))
            vh = float(self.capabilities.native_height or (fr.height if fr and getattr(fr, "height", 0) > 0 else 960))
            return await self.scroll((x1 + x2) / 2.0, (y1 + y2) / 2.0, (x1 - x2) * vw * 1.1, (y1 - y2) * vh * 1.1)
        clamped_dur = max(0, min(10_000, int(duration_ms)))
        steps = 6
        base_wait, rem = divmod(clamped_dur, steps)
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
        x1, y1 = max(0.0, min(1.0, float(nx1))), max(0.0, min(1.0, float(ny1)))
        x2, y2 = max(0.0, min(1.0, float(nx2))), max(0.0, min(1.0, float(ny2)))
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
        cx, cy = max(0.0, min(1.0, float(nx))), max(0.0, min(1.0, float(ny)))
        if self.platform == "web":
            await self._inspect_click_target(cx, cy, intent="hover")
        return await self.send_input([{"type": "pointer", "action": "hover", "x": cx, "y": cy}])

    async def scroll(self, nx: float, ny: float, delta_x: float, delta_y: float) -> ControlResult:
        return await self.send_input([{
            "type": "scroll",
            "x": max(0.0, min(1.0, float(nx))),
            "y": max(0.0, min(1.0, float(ny))),
            "deltaX": float(delta_x),
            "deltaY": float(delta_y),
        }])

    async def back(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "back"}])

    async def home(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "home"}])

    async def press_enter(self) -> ControlResult:
        return await self.send_input([{"type": "system_key", "key": "enter"}])

    async def press_key(self, key: str) -> ControlResult:
        events = build_key_events(key, platform=self.platform)
        if not events:
            events = [{"type": "key", "key": str(key), "action": "press"}]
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
            if callable(call_remote):
                result = await call_remote(self.open_app_tool, args, self)
            else:
                result = await self.app_toolkit.call(self.open_app_tool, args, self)
        except Exception as exc:
            return ControlResult(False, str(exc), elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        ok = bool(getattr(result, "ok", False))
        error = None if ok else (getattr(result, "error", None) or getattr(result, "summary", None))
        data = getattr(result, "data", None)
        raw = data if isinstance(data, dict) else ({} if data is None else {"raw": data})
        return ControlResult(ok, error, elapsed_ms=(time.perf_counter() - t0) * 1000.0, raw=raw)

    async def execute(
        self,
        cmd: Any,
        frame: Any = None,
        *,
        expected_target_generation: int | None = None,
    ) -> Any:
        prev_gen = self._generation
        if expected_target_generation is not None and expected_target_generation != prev_gen:
            from skydive_agent.types import ActionResult

            return ActionResult(cmd, False, "STALE_TARGET_GENERATION", 0.0)
        return await dispatch_mobile_action(self, cmd, frame or self.get_latest_frame(), coord_space=self.coord_space)

    async def diagnose_page_health(self, timeout: float = 1.0, *, since_ms: int | None = None) -> dict[str, Any] | None:
        if self.platform != "web" or self.web_toolkit is None:
            return None
        args = {"sinceMs": int(since_ms)} if since_ms is not None else {}
        async with asyncio.timeout(timeout):
            result = await self.web_toolkit.call("page_diagnostics", args, self)
        if not result.ok or not isinstance(result.data, dict):
            return None
        data = result.data
        self._apply_meta(data, data.get("generation"))
        def entries(key: str) -> list[Any]:
            raw = data.get(key)
            return raw[-20:] if isinstance(raw, list) else []

        self.console_errors = entries("consoleErrors")
        self.http_errors = entries("httpErrors")
        self.failed_requests = entries("failedRequests")
        self._uncaught_exceptions = entries("uncaughtExceptions")
        self._inflight_requests = entries("inflightSample")
        self.mock_tracker.update(data.get("mockSummary"))
        return build_page_diagnostics_result(data, result.summary)

    async def _capture_fresh_frame_after(self, since_mono: float) -> DeviceFrame | None:
        for attempt in range(2):
            try:
                fr = await self.capture_screen_frame(seq=0, max_edge=self.max_edge, quality=self.jpeg_quality)
            except Exception:
                fr = None
            if fr is not None and frame_after_mono(fr, since_mono):
                return fr
            if attempt == 0:
                await asyncio.sleep(0.05)
        latest = self.get_latest_frame()
        return latest if frame_after_mono(latest, since_mono) else None

    async def wait_post_action_network(
        self, since_mono: float, *, max_wait_s: float = 2.5, image_max_wait_s: float = 4.0
    ) -> DeviceFrame | None:
        if self.platform != "web" or self.web_toolkit is None:
            return None
        wall_since = time.time() - max(0.0, time.monotonic() - since_mono)
        since_ms = int(wall_since * 1000) - 50

        async def _probe() -> tuple[int, int, tuple[str, int, int, int]]:
            with contextlib.suppress(Exception):
                diag = await self.diagnose_page_health(timeout=1.2, since_ms=since_ms)
                if isinstance(diag, dict):
                    return (
                        max(0, int(diag.get("fresh_inflight_count") or 0)),
                        max(0, int(diag.get("pending_images") or 0)),
                        extract_page_readiness_sig(diag),
                    )
            return 0, 0, ("", 0, 0, 0)

        def _reuse_fresh() -> DeviceFrame | None:
            latest = self.get_latest_frame()
            return latest if frame_strictly_after_mono(latest, since_mono, wall_since) else None

        fi, pi, last_sig = await _probe()
        if fi == 0 and pi == 0 and (fresh := _reuse_fresh()) is not None:
            return fresh
        if fi == 0 and pi == 0 and (time.monotonic() - since_mono) < 0.25:
            await asyncio.sleep(0.06)
            fi, pi, last_sig = await _probe()
        if fi == 0 and pi == 0:
            # Reuse an already-captured post-action settled frame instead of issuing a second GET /screenshot.
            return _reuse_fresh() or await self._capture_fresh_frame_after(since_mono)
        t0 = time.monotonic()
        api_dl, img_dl = t0 + max(0.2, float(max_wait_s)), t0 + max(float(max_wait_s), float(image_max_wait_s))
        stable_since: float | None = None
        while (fi > 0 or pi > 0) and time.monotonic() < (img_dl if pi > 0 else api_dl):
            await asyncio.sleep(0.15)
            fi, pi, cur_sig = await _probe()
            now = time.monotonic()
            ready, tlen, links, _ = cur_sig
            # Ignore long-lived analytics/beacon requests once the DOM is complete and unchanged.
            if pi == 0 and ready == "complete" and (tlen >= 40 or links >= 3) and cur_sig == last_sig:
                stable_since = now if stable_since is None else stable_since
                if (now - stable_since) >= 0.45 and (now - t0) >= 0.9:
                    break
            else:
                stable_since = None
                last_sig = cur_sig
        await asyncio.sleep(0.12)
        return _reuse_fresh() or await self._capture_fresh_frame_after(since_mono)

    async def wait_initial_ready(
        self, timeout_s: float = 12.0, quiet_s: float = 0.8, max_inflight: int = 2, blank_idle_bailout_s: float = 5.0
    ) -> None:
        await wait_initial_web_ready(
            self, timeout_s=timeout_s, quiet_s=quiet_s, max_inflight=max_inflight,
            blank_idle_bailout_s=blank_idle_bailout_s,
        )

    async def apply_web_fixtures(
        self,
        toolkit: Any,
        *,
        default_url: str = "",
        cookies_file: str = "",
        headers_file: str = "",
        headers: tuple[str, ...] | list[str] = (),
        http_mock_files: tuple[str, ...] | list[str] = (),
        navigate_url: str = "",
        viewport: str = "",
    ) -> Any:
        from skydive_ext.devices.osp_fixtures import apply_osp_web_fixtures

        self.web_toolkit = toolkit
        applied = await apply_osp_web_fixtures(
            toolkit,
            device=self,
            default_url=default_url,
            cookies_file=cookies_file,
            headers_file=headers_file,
            headers=headers,
            http_mock_files=http_mock_files,
            navigate_url=navigate_url,
            viewport=viewport,
        )
        if self.platform == "web" and getattr(applied, "navigated_url", ""):
            await self.wait_initial_ready()
        return applied

    async def start_recording(self, output_path: str) -> bool:
        delegate_start = getattr(self.recording_delegate, "start_recording", None)
        if callable(delegate_start):
            result = delegate_start(output_path)
            if inspect.isawaitable(result):
                result = await result
            return bool(result)
        return False

    async def stop_recording(self) -> str | None:
        delegate_stop = getattr(self.recording_delegate, "stop_recording", None)
        if callable(delegate_stop):
            result = delegate_stop()
            if inspect.isawaitable(result):
                result = await result
            return result
        return None
