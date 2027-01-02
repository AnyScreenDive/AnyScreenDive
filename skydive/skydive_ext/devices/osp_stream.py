"""OSP v1 WebSocket stream, binary frame decoding, H.264/dirty-rect polling, capture, and lease session."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import shutil
import ssl
import time
from enum import Enum
from typing import Any, Protocol
from urllib.parse import quote

import httpx
import websockets

from skydive_ext.devices._feedback import build_device_http_url, build_device_ws_url, norm_platform
from skydive_ext.devices.h264_decoder import (
    FrameRingBuffer,
    H264StreamDecoder,
    compute_decoder_stream_size,
    parse_h264_sps_dimensions,
    parse_jpeg_dimensions,
)
from skydive_ext.devices.osp_wire import (
    DIRTY_BATCH_END,
    DIRTY_REFRESH,
    FRAME_H264_CONFIG,
    FRAME_H264_DELTA,
    FRAME_H264_KEY,
    FRAME_JPEG,
    FRAME_SESSION,
    MAX_FRAME_PAYLOAD,
    decode_osp_frame,
    peek_dirty_rect_flags,
)
from skydive_ext.devices.protocol import (
    DeviceCapabilities,
    DeviceFrame,
    DevicePlatform,
    ScreenCaptureEmptyError,
)
from skydive_ext.engine.credentials import resolve_http_proxy

_log = logging.getLogger(__name__)
OSP_LEASE_TTL_SECONDS = 120
OSP_SCREENSHOT_TIMEOUT_S = 16.0
OSP_DIRTY_POLL_IDLE_S = 3.0
OSP_DIRTY_MIN_INTERVAL_S = 0.04


class StreamPhase(Enum):
    IDLE = "idle"
    RUNNING = "running"
    STOPPING = "stopping"


class _OspStreamHost(Protocol):
    base_url: str
    plugin_id: str
    device_id: str
    serial: str
    platform: DevicePlatform
    max_edge: int
    jpeg_quality: int
    capabilities: DeviceCapabilities
    last_screenshot_error: str | None
    _auth_token: str
    _ssl_ctx: ssl.SSLContext | None
    _is_loopback: bool
    _acquire_lease: bool
    _deadline_monotonic: float | None
    _control_connected: bool
    _client: httpx.AsyncClient

    @property
    def uses_dirty_rect(self) -> bool: ...
    def _headers(self) -> dict[str, str]: ...
    def _apply_meta(self, meta: Any, generation: Any = None) -> None: ...
    def _frame_meta(self) -> dict[str, Any]: ...


class OspStreamSession:
    """Owns OSP v1 WS streaming, frame decoding, dirty-rect wakeup polling, screenshot capture, and lease lifecycle."""

    def __init__(self, host: _OspStreamHost, *, max_frames: int = 16) -> None:
        self._host = host
        self.ring = FrameRingBuffer(max_frames=max_frames)
        self.phase = StreamPhase.IDLE
        self._dirty_wake = asyncio.Event()
        self._last_poll_capture_mono: float = 0.0
        self._h264_config = b""
        self._stream_size: tuple[int, int] = (0, 0)
        self._has_ffmpeg = shutil.which("ffmpeg") is not None
        self.prefer_jpeg_tier = not self._has_ffmpeg
        self.decoder: H264StreamDecoder | None = None
        self._lease_id: str | None = None
        self._stream_task: asyncio.Task[None] | None = None
        self._poll_task: asyncio.Task[None] | None = None
        self._lease_task: asyncio.Task[None] | None = None

    @property
    def is_stopping(self) -> bool:
        return self.phase is StreamPhase.STOPPING

    @property
    def has_screenshot_poll(self) -> bool:
        return self._poll_task is not None and not self._poll_task.done()

    async def probe_device_meta(self) -> None:
        host = self._host
        list_url = f"{host.base_url}/api/v1/devices?pluginId={quote(host.plugin_id, safe='')}"
        try:
            resp = await host._client.get(list_url, headers=host._headers(), timeout=3.0)
        except httpx.HTTPError as exc:
            _log.warning("Failed to probe device metadata for %s: %s", host.serial, exc)
            return
        if resp.status_code in (401, 403, 404):
            resp.raise_for_status()
        if resp.status_code != 200:
            _log.warning("Device metadata probe returned HTTP %s for %s", resp.status_code, host.serial)
            return
        try:
            payload = resp.json()
        except ValueError as exc:
            _log.warning("Invalid JSON from device metadata probe for %s: %s", host.serial, exc)
            return
        dev: dict[str, Any] | None = None
        if isinstance(payload, dict) and isinstance(payload.get("devices"), list):
            for item in payload["devices"]:
                if isinstance(item, dict) and str(item.get("id") or "") == host.device_id:
                    dev = item
                    break
        elif isinstance(payload, dict) and isinstance(payload.get("device"), dict):
            dev = payload["device"]
        if dev is not None:
            host.platform = norm_platform(dev.get("platform") or host.platform)
            caps = dev.get("capabilities") if isinstance(dev.get("capabilities"), dict) else {}
            codecs = tuple(str(c).strip().lower() for c in (caps.get("codecs") or ("jpeg",)) if str(c).strip())
            inputs = tuple(str(i).strip().lower() for i in (caps.get("inputs") or ()) if str(i).strip())
            host.capabilities = DeviceCapabilities(
                platform=norm_platform(caps.get("platform") or host.platform),
                codecs=codecs or ("jpeg",),
                inputs=inputs or ("touch", "mouse", "keyboard", "system_keys"),
                supports_clipboard_text="clipboard" in inputs,
                supports_hardware_back="system_keys" in inputs,
                native_width=int(caps.get("nativeWidth") or 0),
                native_height=int(caps.get("nativeHeight") or 0),
            )
            host._apply_meta(dev.get("meta"), dev.get("generation"))

    async def acquire_or_renew_lease(self) -> None:
        host = self._host
        url = build_device_http_url(host.base_url, host.plugin_id, host.device_id, "/lease")
        resp = await host._client.post(
            url, headers=host._headers(), json={"ttlSeconds": OSP_LEASE_TTL_SECONDS}, timeout=5.0
        )
        if resp.status_code < 400:
            data = resp.json()
            if isinstance(data, dict) and data.get("leaseId"):
                self._lease_id = str(data["leaseId"])

    async def _lease_loop(self) -> None:
        interval_s = OSP_LEASE_TTL_SECONDS / 2.0
        while not self.is_stopping:
            await asyncio.sleep(interval_s)
            if self.is_stopping:
                break
            with contextlib.suppress(Exception):
                await self.acquire_or_renew_lease()

    async def _screenshot_poll_loop(self, interval_s: float | None = None) -> None:
        host = self._host
        idle_s = (OSP_DIRTY_POLL_IDLE_S if host.uses_dirty_rect else 0.5) if interval_s is None else interval_s
        while not self.is_stopping:
            if host.uses_dirty_rect:
                woke = False
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._dirty_wake.wait(), timeout=idle_s)
                    woke = True
                self._dirty_wake.clear()
                if self.is_stopping:
                    break
                if woke and (gap := OSP_DIRTY_MIN_INTERVAL_S - (time.monotonic() - self._last_poll_capture_mono)) > 0.0:
                    await asyncio.sleep(gap)
                    self._dirty_wake.clear()
            else:
                await asyncio.sleep(idle_s)
            if self.is_stopping:
                break
            self._last_poll_capture_mono = time.monotonic()
            with contextlib.suppress(Exception):
                await self.capture_screen_frame(seq=0, max_edge=host.max_edge, quality=host.jpeg_quality)

    def ensure_screenshot_poll(self) -> None:
        if not self.is_stopping and (self._poll_task is None or self._poll_task.done()):
            self._poll_task = asyncio.create_task(
                self._screenshot_poll_loop(), name=f"osp-poll-{self._host.plugin_id}"
            )

    async def start(self) -> None:
        host = self._host
        self.phase = StreamPhase.RUNNING
        await self.probe_device_meta()
        if host._acquire_lease:
            with contextlib.suppress(Exception):
                await self.acquire_or_renew_lease()
            self._lease_task = asyncio.create_task(self._lease_loop(), name=f"osp-lease-{host.plugin_id}")
        host._control_connected = True
        self._stream_task = asyncio.create_task(self._stream_loop(), name=f"osp-stream-{host.plugin_id}")
        if host.uses_dirty_rect or self.prefer_jpeg_tier:
            self.ensure_screenshot_poll()
        # HarmonyOS H.264 cold start (5-15s) exceeds the 5s OSP screenshot budget; frames arrive via /ws/stream.
        if host.platform != "harmony":
            with contextlib.suppress(Exception):
                await self.capture_screen_frame(seq=0, max_edge=host.max_edge, quality=host.jpeg_quality)

    def stop_fast_sync(self) -> None:
        host = self._host
        self.phase = StreamPhase.STOPPING
        host._control_connected = False
        self.ring.close()
        if self.decoder is not None:
            with contextlib.suppress(Exception):
                self.decoder.stop(timeout_s=1.0)
            self.decoder = None
        if host._acquire_lease:
            url = build_device_http_url(host.base_url, host.plugin_id, host.device_id, "/lease")
            with contextlib.suppress(Exception), httpx.Client(
                trust_env=False,
                proxy=resolve_http_proxy(host.base_url),
                timeout=1.0,
                verify=host._ssl_ctx if host._ssl_ctx is not None else True,
            ) as sync_client:
                sync_client.delete(url, headers=host._headers())

    async def stop(self) -> None:
        host = self._host
        self.phase = StreamPhase.STOPPING
        self._dirty_wake.set()
        host._control_connected = False
        self.ring.close()
        for task in (self._stream_task, self._poll_task, self._lease_task):
            if task is not None and not task.done():
                task.cancel()
        for task in (self._stream_task, self._poll_task, self._lease_task):
            if task is not None:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        self._stream_task = self._poll_task = self._lease_task = None
        if self.decoder is not None:
            self.decoder.stop()
            self.decoder = None
        if host._acquire_lease:
            url = build_device_http_url(host.base_url, host.plugin_id, host.device_id, "/lease")
            with contextlib.suppress(Exception):
                await host._client.delete(url, headers=host._headers(), timeout=3.0)

    def _on_decoded_rgb(self, rgb: bytes, width: int, height: int) -> None:
        self.ring.push(rgb=rgb, width=width, height=height, jpeg_bytes=b"", source="osp-h264", meta=self._host._frame_meta())

    def handle_binary_frame(self, raw: bytes) -> None:
        if (dirty_flags := peek_dirty_rect_flags(raw)) is not None:
            if dirty_flags & (DIRTY_BATCH_END | DIRTY_REFRESH):
                self._dirty_wake.set()
            return
        fr = decode_osp_frame(raw)
        if fr is None:
            return
        if fr.kind == FRAME_SESSION:
            self._stream_size = (fr.width, fr.height)
            if self.decoder is not None:
                self.decoder.stop()
                self.decoder = None
            return
        host = self._host
        if fr.kind == FRAME_JPEG and fr.payload:
            dims = parse_jpeg_dimensions(fr.payload) or self._stream_size
            w, h = dims if (dims[0] > 0 and dims[1] > 0) else (host.capabilities.native_width, host.capabilities.native_height)
            self.ring.push(jpeg_bytes=fr.payload, width=w, height=h, source="osp-jpeg", meta=host._frame_meta())
            return
        if fr.kind == FRAME_H264_CONFIG and fr.payload:
            self._h264_config = fr.payload
            if dims := parse_h264_sps_dimensions(fr.payload):
                self._stream_size = dims
                out_w, out_h = compute_decoder_stream_size(*dims, max_edge=host.max_edge)
                if self.decoder is not None:
                    if (self.decoder.width, self.decoder.height) != (out_w, out_h):
                        self.decoder.reconfigure(out_w, out_h, config_annexb=fr.payload)
                    else:
                        self.decoder.feed_config(fr.payload)
            return
        if fr.kind not in (FRAME_H264_KEY, FRAME_H264_DELTA) or not fr.payload or self.prefer_jpeg_tier:
            return
        if self.decoder is None and self._stream_size[0] > 0 and self._stream_size[1] > 0:
            dec = H264StreamDecoder(
                *compute_decoder_stream_size(*self._stream_size, max_edge=host.max_edge),
                on_frame=self._on_decoded_rgb,
            )
            if self._h264_config:
                dec.feed_config(self._h264_config)
            if not dec.start():
                self.prefer_jpeg_tier = True
                self.ensure_screenshot_poll()
                return
            self.decoder = dec
        if self.decoder is not None:
            self.decoder.feed_video(fr.payload, is_keyframe=(fr.kind == FRAME_H264_KEY))

    def handle_text_message(self, text: str) -> None:
        with contextlib.suppress(ValueError):
            msg = json.loads(text)
            if isinstance(msg, dict) and msg.get("type") == "generation":
                self._host._apply_meta(msg, msg.get("generation"))

    async def _stream_loop(self) -> None:
        host = self._host
        hdrs = {"Authorization": f"Bearer {host._auth_token}"} if host._auth_token else None
        backoff = 0.75
        while not self.is_stopping:
            ws_url = build_device_ws_url(host.base_url, host.plugin_id, host.device_id)
            try:
                connect_kw: dict[str, Any] = {"max_size": MAX_FRAME_PAYLOAD + 64, "ping_interval": 15, "ping_timeout": 15}
                if hdrs:
                    connect_kw["additional_headers"] = hdrs
                if host._is_loopback:
                    connect_kw["proxy"] = None
                if ws_url.startswith("wss://") and host._ssl_ctx is not None:
                    connect_kw["ssl"] = host._ssl_ctx
                async with websockets.connect(ws_url, **connect_kw) as ws:
                    backoff = 0.75
                    host._control_connected = True
                    async for msg in ws:
                        if self.is_stopping:
                            return
                        if isinstance(msg, bytes):
                            self.handle_binary_frame(msg)
                        elif isinstance(msg, str):
                            self.handle_text_message(msg)
            except asyncio.CancelledError:
                return
            except Exception as exc:
                if self.is_stopping:
                    return
                status = getattr(getattr(exc, "response", None), "status_code", None) or getattr(exc, "status_code", None)
                if status in (401, 403, 404):
                    _log.warning("Stopping OSP stream loop for %s due to fatal HTTP %s", host.serial, status)
                    host._control_connected = False
                    return
                _log.warning("OSP stream disconnected for %s (%s); retrying in %.2fs", host.serial, exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(4.0, backoff * 1.6)

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        host = self._host
        if host.uses_dirty_rect:
            await self.capture_screen_frame(seq=after_seq + 1, max_edge=host.max_edge, quality=host.jpeg_quality)
            return self.ring.get_latest()
        return await self.ring.wait_for_frame(after_seq, timeout_ms=timeout_ms)

    async def capture_screen_frame(
        self, seq: int = 0, max_edge: int = 1470, quality: int = 65, *, timeout_s: float | None = None
    ) -> DeviceFrame:
        del seq
        host = self._host
        url = build_device_http_url(host.base_url, host.plugin_id, host.device_id, "/screenshot")
        params: dict[str, int] = {}
        if max_edge > 0:
            params["maxEdge"] = int(max_edge)
        if quality > 0:
            params["quality"] = int(quality)
        eff_timeout = OSP_SCREENSHOT_TIMEOUT_S if timeout_s is None else max(0.5, float(timeout_s))
        if host._deadline_monotonic is not None and (rem := max(0.0, host._deadline_monotonic - time.monotonic())) > 0.0:
            eff_timeout = max(0.5, min(eff_timeout, rem))
        resp = await host._client.get(url, headers=host._headers(), params=params or None, timeout=eff_timeout)

        def _empty(msg: str) -> ScreenCaptureEmptyError:
            host.last_screenshot_error = "SCREEN_CAPTURE_EMPTY"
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
        host.last_screenshot_error = None
        w = int(payload.get("width") or dims[0])
        h = int(payload.get("height") or dims[1])
        host._apply_meta(payload.get("meta"), payload.get("generation"))
        mime = str(payload.get("mimeType") or "image/jpeg")
        return self.ring.push(
            jpeg_bytes=img_bytes, width=w, height=h, mime_type=mime, source="osp-screenshot", meta=host._frame_meta()
        )


__all__ = [
    "OSP_DIRTY_MIN_INTERVAL_S",
    "OSP_DIRTY_POLL_IDLE_S",
    "OSP_LEASE_TTL_SECONDS",
    "OSP_SCREENSHOT_TIMEOUT_S",
    "OspStreamSession",
    "StreamPhase",
]
