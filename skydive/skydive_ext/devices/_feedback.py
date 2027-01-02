"""Pure URL, TLS, mock-tracker, and DOM control feedback helpers backing `osp_device.py`."""

from __future__ import annotations

import os
import ssl
from collections.abc import Callable, Mapping, Sequence
from typing import Any
from urllib.parse import quote, urlparse, urlunparse

from skydive_ext.devices.protocol import DevicePlatform, normalize_foreground_state

_VALID_PLATFORMS = frozenset({"android", "ios", "harmony", "macos", "desktop", "web"})
_MAX_OPTIONS_IN_FEEDBACK = 12
_MAX_OPTION_LABEL_CHARS = 36


def compute_input_timeout_s(events: list[dict[str, Any]]) -> float:
    """Match OSP v1 input timeout formula plus 2s client margin (scroll >= 8s, text + clipboard + wait)."""
    text_len = sum(len(str(ev.get("text") or "")) for ev in events if ev.get("type") in ("text", "clipboard"))
    wait_ms = sum(max(0, int(ev.get("durationMs") or 0)) for ev in events if ev.get("type") == "wait")
    has_scroll = any(ev.get("type") == "scroll" for ev in events)
    base_s = min(15.0, 2.5 + 1.0 + 0.02 * text_len)
    if has_scroll:
        base_s = max(base_s, 8.0)
    return min(120.0, base_s + (wait_ms / 1000.0) + 2.0)


def build_device_http_url(base_url: str, plugin_id: str, device_id: str, suffix: str = "") -> str:
    root = base_url.rstrip("/")
    path = f"{root}/api/v1/devices/{quote(plugin_id, safe='')}/{quote(device_id, safe='')}"
    return f"{path}{suffix}" if suffix else path


def build_device_ws_url(base_url: str, plugin_id: str, device_id: str, *, tier: str = "") -> str:
    parsed = urlparse(base_url)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    path = f"/ws/stream/{quote(plugin_id, safe='')}/{quote(device_id, safe='')}"
    query = f"tier={quote(tier, safe='')}" if tier else ""
    return urlunparse((scheme, parsed.netloc, path, "", query, ""))


def norm_platform(raw: Any) -> DevicePlatform:
    val = str(raw or "desktop").strip().lower()
    return val if val in _VALID_PLATFORMS else "desktop"  # type: ignore[return-value]


def build_core_ssl_context(base_url: str, core_ca_cert: str | None = None) -> ssl.SSLContext | None:
    """Build a scoped TLS context for Core https/wss endpoints without mutating process env."""
    if not base_url.strip().lower().startswith(("https://", "wss://")):
        return None
    ca_path = (
        core_ca_cert if core_ca_cert is not None else os.environ.get("ANYSCREENDIVE_CORE_CA_CERT", "")
    ).strip()
    if not ca_path:
        return None
    return ssl.create_default_context(cafile=ca_path)


class OspMockTracker:
    def __init__(self) -> None:
        self.total_rules = 0
        self.total_hits = 0
        self.rules: list[dict[str, Any]] = []

    @property
    def unmet_rules(self) -> list[dict[str, Any]]:
        return [rule for rule in self.rules if rule.get("satisfied") is False]

    def update(self, raw: Any) -> None:
        data = raw if isinstance(raw, dict) else {}
        self.rules = [rule for rule in (data.get("rules") or []) if isinstance(rule, dict)]
        self.total_rules = data.get("totalRules", len(self.rules))
        self.total_hits = data.get("totalHits", 0)

    def summary(self) -> dict[str, Any]:
        return {
            "total_rules": self.total_rules, "total_hits": self.total_hits,
            "unmet_rules": self.unmet_rules, "rules": self.rules,
        }


def _compact_options(raw_options: Any) -> list[str]:
    if not isinstance(raw_options, list) or not raw_options:
        return []
    out: list[str] = []
    for opt in raw_options[:_MAX_OPTIONS_IN_FEEDBACK]:
        if isinstance(opt, Mapping):
            lbl = str(opt.get("text") or opt.get("label") or opt.get("value") or "").strip()
            sel = "*" if opt.get("selected") is True else ""
            if lbl:
                out.append(f"{lbl[:_MAX_OPTION_LABEL_CHARS]}{sel}")
        elif opt is not None and str(opt).strip():
            out.append(str(opt).strip()[:_MAX_OPTION_LABEL_CHARS])
    return out


def format_dom_control_attrs(el: Mapping[str, Any]) -> str:
    """Format objective control state fields (`value`, `selectedText`, `checked`, `selected`, `options`)."""
    attrs: list[str] = []
    if isinstance(val := el.get("value"), str) and val != "":
        attrs.append(f'value="{val[:80]}"')
    elif val is not None and not isinstance(val, (bool, dict, list)) and str(val).strip():
        attrs.append(f'value="{str(val).strip()[:80]}"')
    if isinstance(st := el.get("selectedText"), str) and st.strip():
        attrs.append(f'selectedText="{st.strip()[:80]}"')
    if isinstance(el.get("checked"), bool):
        attrs.append(f"checked={'true' if el['checked'] else 'false'}")
    if isinstance(el.get("selected"), bool):
        attrs.append(f"selected={'true' if el['selected'] else 'false'}")
    if opts := _compact_options(el.get("options")):
        suffix = f",+{len(el['options']) - len(opts)}" if isinstance(el.get("options"), list) and len(el["options"]) > len(opts) else ""
        attrs.append(f"options=[{', '.join(opts)}{suffix}]")
    return " ".join(attrs)


def extract_dom_state_signature(el: Mapping[str, Any] | None) -> tuple[Any, ...] | None:
    """Extract an immutable state signature for detecting objective input/select value changes."""
    if not isinstance(el, Mapping):
        return None
    return (
        str(el.get("tag") or "").strip().lower(),
        el.get("value") if isinstance(el.get("value"), (str, int, float)) else None,
        str(el.get("selectedText") or "").strip() if el.get("selectedText") is not None else None,
        el.get("checked") if isinstance(el.get("checked"), bool) else None,
        el.get("selected") if isinstance(el.get("selected"), bool) else None,
    )


def resolve_dom_element_xy(
    item: Mapping[str, Any],
    fx_def: int,
    fy_def: int,
    *,
    cw: int,
    ch: int,
    fw: int,
    fh: int,
    vw: float,
    vh: float,
    rescale_fx: bool = False,
) -> tuple[int, int]:
    """Map located DOM element coordinates into the active model coordinate space (`0..1000` or frame pixels)."""
    if isinstance(item.get("nx"), (int, float)) and isinstance(item.get("ny"), (int, float)):
        return round(float(item["nx"]) * cw), round(float(item["ny"]) * ch)
    if isinstance(item.get("fx"), (int, float)) and isinstance(item.get("fy"), (int, float)):
        sx, sy = (cw / fw, ch / fh) if (rescale_fx and fw > 0 and fh > 0) else (1.0, 1.0)
        return round(float(item["fx"]) * sx), round(float(item["fy"]) * sy)
    if isinstance(item.get("cx"), (int, float)) and isinstance(item.get("cy"), (int, float)) and vw > 0 and vh > 0:
        return round(float(item["cx"]) * cw / vw), round(float(item["cy"]) * ch / vh)
    return fx_def, fy_def


def format_dom_element_feedback(
    els: Sequence[Any],
    px: int,
    py: int,
    frame_xy: Callable[[dict[str, Any], int, int], tuple[int, int]],
    *,
    intent: str = "click",
) -> tuple[str, dict[str, Any] | None]:
    """Build concise DOM hit feedback ALWAYS preserving `<tag>` plus control state attributes."""
    if not els or not isinstance(top := els[0], dict):
        return "", None
    cx, cy = frame_xy(top, px, py)
    txt = str(top.get("text") or "").strip()
    tag = str(top.get("tag") or "node").strip()
    attrs = format_dom_control_attrs(top)
    head = f'<{tag}> "{txt}"@({cx},{cy})' if txt else f"<{tag}>@({cx},{cy})"
    if attrs:
        head = f"{head} ({attrs})"
    near: list[str] = []
    for e in els[1:5]:
        if isinstance(e, dict) and e.get("text"):
            ex, ey = frame_xy(e, px, py)
            near.append(f'"{str(e.get("text") or "").strip()}"@({ex},{ey})')
    prefix = "DOM focus" if intent in ("type", "clear_text", "press", "paste") else "DOM hit"
    feedback = f"{prefix}: {head}" + (f" [near {', '.join(near)}]" if near else "")
    record = {
        "intent": intent,
        "click": [px, py],
        "text": txt,
        "tag": tag,
        "cx": cx,
        "cy": cy,
        "attrs": attrs,
        "peers": list(els[1:6]),
    }
    return feedback, record


def format_recent_click_diagnostics(
    last_scroll_feedback: str,
    recent_clicks: Sequence[Mapping[str, Any]],
    *,
    limit: int = 4,
) -> str:
    items = list(recent_clicks[-max(1, int(limit)) :])
    lines: list[str] = []
    if last_scroll_feedback:
        lines.append(f"[Browser Last Scroll] {last_scroll_feedback}")
    if items:
        lines.append("[Browser Recent Clicks (DOM)]")
        for r in items:
            cxy = r.get("click") or [r.get("cx", 0), r.get("cy", 0)]
            txt, tag = str(r.get("text") or "").strip(), str(r.get("tag") or "node").strip()
            attrs = str(r.get("attrs") or "").strip()
            hit = f'<{tag}> "{txt}"@({int(r["cx"])},{int(r["cy"])})' if txt else f"<{tag}>@({int(r['cx'])},{int(r['cy'])})"
            if attrs:
                hit = f"{hit} ({attrs})"
            lines.append(f"- {r.get('intent', 'click')}({int(cxy[0])},{int(cxy[1])}) -> hit {hit}")
    return "\n".join(lines)


def build_page_diagnostics_result(data: Mapping[str, Any], summary: str) -> dict[str, Any]:
    """Normalize OSP `page_diagnostics` payload into snake_case keys used by device readiness/settle checks."""
    return {
        **data, "summary": summary, "ready_state": data.get("readyState"),
        "body_text_len": data.get("bodyTextLen"), "interactive_elements": data.get("interactiveElements"),
        "inflight_count": data.get("inflightCount"),
        "fresh_inflight_count": data.get("freshInflightCount"),
        "pending_images": data.get("pendingImages"),
    }


def extract_page_readiness_sig(diag: Mapping[str, Any]) -> tuple[str, int, int, int]:
    return (
        str(diag.get("ready_state") or ""),
        int(diag.get("body_text_len") or 0),
        int(diag.get("interactive_elements") or 0),
        int(diag.get("totalResponses") or 0),
    )


def frame_strictly_after_mono(frame: Any, since_mono: float, wall_since: float) -> bool:
    """Return True only when ``frame`` strictly postdates ``since_mono`` (never reusing stale pre-action frames)."""
    if frame is None:
        return False
    ts = float(getattr(frame, "ts", 0.0) or 0.0)
    mono = float(getattr(frame, "mono_ts", 0.0) or 0.0)
    if mono > 0.0 and mono <= since_mono:
        return False
    if ts > 0.0 and ts < wall_since - 0.5:
        return False
    return mono > since_mono or ts > wall_since


async def wait_initial_web_ready(
    device: Any, *, timeout_s: float = 12.0, quiet_s: float = 0.8, max_inflight: int = 2,
    blank_idle_bailout_s: float = 5.0,
) -> None:
    import asyncio
    import contextlib
    import time

    if device.platform != "web" or device.web_toolkit is None:
        return
    dl, quiet_since, blank_since, last_sig = time.monotonic() + timeout_s, None, None, None
    await asyncio.sleep(0.4)
    while time.monotonic() < dl:
        diag = None
        with contextlib.suppress(Exception):
            diag = await device.diagnose_page_health(timeout=2.0)
        if not isinstance(diag, dict):
            await asyncio.sleep(0.25)
            continue
        ready, tlen, links, total_resp = extract_page_readiness_sig(diag)
        inflight = int(diag.get("inflight_count") or 0)
        now, sig = time.monotonic(), (tlen, links, total_resp)
        loaded = ready == "complete" and (tlen >= 40 or links >= 3)
        if loaded and inflight <= max_inflight:
            blank_since = None
            if last_sig != sig or quiet_since is None:
                last_sig, quiet_since = sig, now
            elif (now - quiet_since) >= quiet_s:
                await asyncio.sleep(0.2)
                return
        else:
            quiet_since = None
            if ready == "complete" and inflight == 0 and last_sig == sig:
                blank_since = now if blank_since is None else blank_since
                if (now - blank_since) >= blank_idle_bailout_s:
                    return
            else:
                blank_since = None
            last_sig = sig
        await asyncio.sleep(0.25)


def fetch_foreground_sync(device: Any) -> dict[str, Any] | None:
    """Best-effort sync fallback to OSP ``get_foreground_app`` outside a running event loop."""
    import asyncio
    import contextlib

    import httpx

    from skydive_ext.engine.credentials import resolve_http_proxy

    try:
        asyncio.get_running_loop()
        return None
    except RuntimeError:
        pass
    tk = getattr(device, "app_toolkit", None)
    tools_map = getattr(tk, "_tools_by_name", None)
    hit = tools_map.get("get_foreground_app") if isinstance(tools_map, Mapping) else None
    if hit is None:
        return None
    toolkit_id = str(getattr(hit[0], "toolkit_id", "") or "").strip()
    if not toolkit_id:
        return None
    url = build_device_http_url(
        device.base_url,
        device.plugin_id,
        device.device_id,
        f"/tools/{quote(toolkit_id, safe='')}/get_foreground_app",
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

