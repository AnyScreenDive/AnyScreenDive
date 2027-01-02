"""Capability-routed OSP v1 DOM inspection, page diagnostics, foreground lookup, and web settle helpers."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Mapping
from typing import Any
from urllib.parse import quote

import httpx

from skydive_ext.devices._feedback import (
    OspMockTracker,
    build_device_http_url,
    build_page_diagnostics_result,
    extract_dom_state_signature,
    extract_page_readiness_sig,
    format_dom_element_feedback,
    format_recent_click_diagnostics,
    frame_strictly_after_mono,
    resolve_dom_element_xy,
    wait_initial_web_ready,
)
from skydive_ext.devices.keys import frame_after_mono
from skydive_ext.devices.protocol import DeviceFrame, normalize_foreground_state
from skydive_ext.engine.credentials import resolve_http_proxy
from skydive_ext.tools.protocol import resolve_tool_by_role, tool_accepts_screen_size


def init_diagnostics_state(device: Any) -> None:
    """Initialize web forensics, DOM click feedback, and foreground tracking attributes on `device`."""
    device.cookie_warnings = []
    device.console_errors = []
    device.http_errors = []
    device.failed_requests = []
    device._uncaught_exceptions = []
    device._inflight_requests = []
    device.mock_tracker = OspMockTracker()
    device.last_click_feedback = ""
    device.last_scroll_feedback = ""
    device.last_scroll_moved = True
    device.last_input_state_changed = False
    device._last_pointer_xy = None
    device._last_focused_state = None
    device._recent_click_targets = []
    device._last_foreground = None


def resolve_diagnostic_tool(
    toolkit: Any,
    role: str,
    *,
    fallback: str = "",
    require_declared: bool = False,
) -> str | None:
    """Resolve a diagnostic tool name via OSP capability metadata with backward-compatible fallback."""
    if toolkit is None:
        return None
    specs: list[Any] = []
    if callable(getattr(toolkit, "list_tools", None)):
        with contextlib.suppress(Exception):
            specs = list(toolkit.list_tools() or ())
    if specs:
        spec = resolve_tool_by_role(specs, diagnostic_role=role)
        if spec is not None:
            return spec.name
        return None if require_declared else (fallback or None)
    if callable(resolver := getattr(toolkit, "resolve_diagnostic_tool", None)):
        with contextlib.suppress(Exception):
            if name := resolver(role):
                return str(name)
    return None if require_declared else (fallback or None)


def _tool_wants_screen_size(toolkit: Any, tool_name: str) -> bool:
    if callable(fn := getattr(toolkit, "accepts_screen_size", None)):
        with contextlib.suppress(Exception):
            return bool(fn(tool_name))
    if callable(get_spec := getattr(toolkit, "get_tool_spec", None)):
        with contextlib.suppress(Exception):
            return tool_accepts_screen_size(get_spec(tool_name), fallback_name=tool_name)
    return True


def has_foreground_tool(device: Any) -> bool:
    return resolve_diagnostic_tool(device.app_toolkit, "foreground_app", require_declared=True) is not None


def fetch_foreground_sync_for_tool(device: Any, tool_name: str) -> dict[str, Any] | None:
    """Best-effort sync fallback to a declared OSP foreground tool outside a running event loop."""
    try:
        asyncio.get_running_loop()
        return None
    except RuntimeError:
        pass
    tk = getattr(device, "app_toolkit", None)
    tools_map = getattr(tk, "_tools_by_name", None)
    hit = tools_map.get(tool_name) if isinstance(tools_map, Mapping) else None
    if hit is None:
        return None
    toolkit_id = str(getattr(hit[0], "toolkit_id", "") or "").strip()
    if not toolkit_id:
        return None
    url = build_device_http_url(
        device.base_url,
        device.plugin_id,
        device.device_id,
        f"/tools/{quote(toolkit_id, safe='')}/{quote(tool_name, safe='')}",
    )
    with contextlib.suppress(Exception), httpx.Client(
        trust_env=False,
        proxy=resolve_http_proxy(device.base_url),
        timeout=2.0,
        verify=device._ssl_ctx if device._ssl_ctx is not None else True,
    ) as client:
        resp = client.post(url, headers=device._headers(), json={"args": {}})
        if resp.status_code == 200 and isinstance(body := resp.json(), dict) and body.get("ok"):
            return normalize_foreground_state(body.get("data"))
    return None


async def refresh_foreground_app(device: Any) -> dict[str, Any] | None:
    tool_name = resolve_diagnostic_tool(device.app_toolkit, "foreground_app", require_declared=True)
    if tool_name is None:
        return dict(device._last_foreground) if device._last_foreground else None
    tk = device.app_toolkit
    try:
        call_remote = getattr(tk, "call_remote", None)
        res = await (call_remote(tool_name, {}, device) if callable(call_remote) else tk.call(tool_name, {}, device))
    except Exception:
        return dict(device._last_foreground) if device._last_foreground else None
    if getattr(res, "ok", False) and (fg := device._record_foreground(getattr(res, "data", None))) is not None:
        return dict(fg)
    return dict(device._last_foreground) if device._last_foreground else None


def get_foreground_app(device: Any) -> dict[str, Any] | None:
    if device._last_foreground is not None:
        return dict(device._last_foreground)
    tool_name = resolve_diagnostic_tool(device.app_toolkit, "foreground_app", require_declared=True)
    if tool_name is None:
        return None
    raw = fetch_foreground_sync_for_tool(device, tool_name)
    return dict(fg) if (fg := device._record_foreground(raw)) is not None else None


async def inspect_click_target(
    device: Any, nx: float, ny: float, *, intent: str = "click", timeout: float = 0.35
) -> tuple[Any, ...] | None:
    device.last_click_feedback = ""
    if device.platform != "web" or device.web_toolkit is None:
        return None
    tool_name = resolve_diagnostic_tool(device.web_toolkit, "dom_locate", fallback="locate_elements")
    if tool_name is None:
        return None
    fr = device.get_latest_frame()
    raw_w = int(fr.width) if fr and getattr(fr, "width", 0) > 0 else (device.capabilities.native_width or 1470)
    raw_h = int(fr.height) if fr and getattr(fr, "height", 0) > 0 else (device.capabilities.native_height or 882)
    scale = min(1.0, float(device.max_edge) / float(max(raw_w, raw_h))) if device.max_edge > 0 and max(raw_w, raw_h) > 0 else 1.0
    fw, fh = max(1, round(raw_w * scale)), max(1, round(raw_h * scale))
    is_norm = str(getattr(device, "coord_space", "") or "").strip().lower() == "normalized"
    cw, ch = (1000, 1000) if is_norm else (fw, fh)
    px, py = round(nx * cw), round(ny * ch)
    wants_sz = _tool_wants_screen_size(device.web_toolkit, tool_name)
    passed_sz = wants_sz
    try:
        async with asyncio.timeout(timeout):
            args = {"x": nx, "y": ny, "radius": 48, "limit": 6, "coordSpace": "normalized"}
            if wants_sz:
                try:
                    res = await device.web_toolkit.call(tool_name, args, device, screen_size=(cw, ch))
                except TypeError:
                    passed_sz = False
                    res = await device.web_toolkit.call(tool_name, args, device)
            else:
                res = await device.web_toolkit.call(tool_name, args, device)
    except Exception:
        return None
    els = (res.data or {}).get("elements") if res.ok and isinstance(res.data, dict) else None
    if not isinstance(els, list) or not els:
        return None
    data_dict = res.data if isinstance(res.data, dict) else {}
    vw = float(data_dict.get("viewportWidth") or device.capabilities.native_width or fw or 1)
    vh = float(data_dict.get("viewportHeight") or device.capabilities.native_height or fh or 1)
    feedback, record = format_dom_element_feedback(
        els,
        px,
        py,
        lambda item, dx, dy: resolve_dom_element_xy(
            item, dx, dy, cw=cw, ch=ch, fw=fw, fh=fh, vw=vw, vh=vh, rescale_fx=is_norm and not passed_sz,
        ),
        intent=intent,
    )
    if not feedback or record is None:
        return None
    sig = extract_dom_state_signature(els[0] if isinstance(els[0], dict) else None)
    device.last_click_feedback = feedback
    if intent in ("click", "hover"):
        device._last_pointer_xy = (nx, ny)
        device._last_focused_state = sig
        device._recent_click_targets.append(record)
        if len(device._recent_click_targets) > 8:
            device._recent_click_targets = device._recent_click_targets[-8:]
    return sig


async def inspect_focused_after_input(device: Any, intent: str) -> None:
    device.last_input_state_changed = False
    if device.platform != "web" or device.web_toolkit is None or device._last_pointer_xy is None:
        return
    before = device._last_focused_state
    after = await device._inspect_click_target(*device._last_pointer_xy, intent=intent)
    if after is not None:
        device._last_focused_state = after
        if before is not None and after != before:
            device.last_input_state_changed = True


def format_device_recent_click_diagnostics(device: Any, *, limit: int = 4) -> str:
    return format_recent_click_diagnostics(device.last_scroll_feedback, device._recent_click_targets, limit=limit)


async def diagnose_page_health(device: Any, timeout: float = 1.0, *, since_ms: int | None = None) -> dict[str, Any] | None:
    if device.platform != "web" or device.web_toolkit is None:
        return None
    tool_name = resolve_diagnostic_tool(device.web_toolkit, "page_diagnostics", fallback="page_diagnostics")
    if tool_name is None:
        return None
    args = {"sinceMs": int(since_ms)} if since_ms is not None else {}
    async with asyncio.timeout(timeout):
        result = await device.web_toolkit.call(tool_name, args, device)
    if not result.ok or not isinstance(result.data, dict):
        return None
    data = result.data
    device._apply_meta(data, data.get("generation"))

    def entries(key: str) -> list[Any]:
        raw = data.get(key)
        return raw[-20:] if isinstance(raw, list) else []

    device.console_errors = entries("consoleErrors")
    device.http_errors = entries("httpErrors")
    device.failed_requests = entries("failedRequests")
    device._uncaught_exceptions = entries("uncaughtExceptions")
    device._inflight_requests = entries("inflightSample")
    device.mock_tracker.update(data.get("mockSummary"))
    return build_page_diagnostics_result(data, result.summary)


async def capture_fresh_frame_after(device: Any, since_mono: float) -> DeviceFrame | None:
    for attempt in range(2):
        try:
            fr = await device.capture_screen_frame(seq=0, max_edge=device.max_edge, quality=device.jpeg_quality)
        except Exception:
            fr = None
        if fr is not None and frame_after_mono(fr, since_mono):
            return fr
        if attempt == 0:
            await asyncio.sleep(0.05)
    latest = device.get_latest_frame()
    return latest if frame_after_mono(latest, since_mono) else None


async def wait_web_post_action(
    device: Any, since_mono: float, *, max_wait_s: float = 2.5, image_max_wait_s: float = 4.0
) -> DeviceFrame | None:
    if device.platform != "web" or device.web_toolkit is None:
        return None
    wall_since = time.time() - max(0.0, time.monotonic() - since_mono)
    since_ms = int(wall_since * 1000) - 50

    async def _probe() -> tuple[int, int, tuple[str, int, int, int]]:
        with contextlib.suppress(Exception):
            diag = await device.diagnose_page_health(timeout=1.2, since_ms=since_ms)
            if isinstance(diag, dict):
                return (
                    max(0, int(diag.get("fresh_inflight_count") or 0)),
                    max(0, int(diag.get("pending_images") or 0)),
                    extract_page_readiness_sig(diag),
                )
        return 0, 0, ("", 0, 0, 0)

    def _reuse_fresh() -> DeviceFrame | None:
        latest = device.get_latest_frame()
        return latest if frame_strictly_after_mono(latest, since_mono, wall_since) else None

    fi, pi, last_sig = await _probe()
    if fi == 0 and pi == 0 and (fresh := _reuse_fresh()) is not None:
        return fresh
    if fi == 0 and pi == 0 and (time.monotonic() - since_mono) < 0.25:
        await asyncio.sleep(0.06)
        fi, pi, last_sig = await _probe()
    if fi == 0 and pi == 0:
        # Reuse an already-captured post-action settled frame instead of issuing a second GET /screenshot.
        return _reuse_fresh() or await capture_fresh_frame_after(device, since_mono)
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
    return _reuse_fresh() or await capture_fresh_frame_after(device, since_mono)


async def wait_initial_ready(
    device: Any,
    timeout_s: float = 12.0,
    quiet_s: float = 0.8,
    max_inflight: int = 2,
    blank_idle_bailout_s: float = 5.0,
) -> None:
    await wait_initial_web_ready(
        device,
        timeout_s=timeout_s,
        quiet_s=quiet_s,
        max_inflight=max_inflight,
        blank_idle_bailout_s=blank_idle_bailout_s,
    )


__all__ = [
    "capture_fresh_frame_after",
    "diagnose_page_health",
    "fetch_foreground_sync_for_tool",
    "format_device_recent_click_diagnostics",
    "get_foreground_app",
    "has_foreground_tool",
    "init_diagnostics_state",
    "inspect_click_target",
    "inspect_focused_after_input",
    "refresh_foreground_app",
    "resolve_diagnostic_tool",
    "wait_initial_ready",
    "wait_web_post_action",
]
