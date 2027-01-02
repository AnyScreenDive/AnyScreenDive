"""Generic resolution of plugin URL navigation tools and shared URL comparison helpers."""

from __future__ import annotations

import contextlib
from collections.abc import Iterable, Mapping
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from skydive_ext.tools.protocol import ToolSpec

URL_TOOL_ALIASES = frozenset({"open_url", "navigate", "goto"})


def normalize_tool_name(name: Any) -> str:
    return str(name or "").strip().lower().replace("-", "_").replace(" ", "_")


def normalize_url_for_compare(raw_url: Any) -> str:
    """Normalize a URL for idempotent navigation skip checks; return '' for blank or ``about:`` URLs."""
    raw = str(raw_url or "").strip()
    if not raw or raw.lower().startswith("about:"):
        return ""
    parsed = urlsplit(raw)
    scheme = parsed.scheme.lower()
    if not scheme:
        return ""
    host = (parsed.hostname or "").lower()
    if not host:
        return ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parsed.port
    except ValueError:
        return ""
    default_port = 80 if scheme == "http" else (443 if scheme == "https" else None)
    netloc = f"{host}:{port}" if (port is not None and port != default_port) else host
    if parsed.username is not None:
        auth = f"{parsed.username}:{parsed.password}" if parsed.password is not None else parsed.username
        netloc = f"{auth}@{netloc}"
    path = parsed.path[:-1] if parsed.path.endswith("/") else parsed.path
    return urlunsplit((scheme, netloc, path, parsed.query, parsed.fragment))


def read_device_current_url(device: Any) -> str:
    """Read the device's current URL from ``device.current_url`` or latest frame metadata."""
    if device is None:
        return ""
    cur = str(getattr(device, "current_url", "") or "").strip()
    if not cur and callable(get_fr := getattr(device, "get_latest_frame", None)):
        latest = get_fr()
        fmeta = getattr(latest, "meta", None) if latest is not None else None
        if isinstance(fmeta, Mapping):
            cur = str(fmeta.get("currentUrl") or fmeta.get("current_url") or "").strip()
    return cur


def is_device_at_url(device: Any, target_url: Any, *, current_url: str | None = None) -> bool:
    """Return True when ``device`` is already at ``target_url`` after URL normalization."""
    norm_target = normalize_url_for_compare(target_url)
    if not norm_target:
        return False
    cur = read_device_current_url(device) if current_url is None else current_url
    norm_cur = normalize_url_for_compare(cur)
    return bool(norm_cur and norm_cur == norm_target)


async def try_skip_same_url_prenav(device: Any, eff_nav_url: str) -> bool:
    """Return True if web ``device`` is already at ``eff_nav_url`` without reloading, ensuring a valid initial frame."""
    if not normalize_url_for_compare(eff_nav_url):
        return False
    cur_url = read_device_current_url(device)
    if not cur_url and callable(diag_fn := getattr(device, "diagnose_page_health", None)):
        with contextlib.suppress(Exception):
            diag = await diag_fn(timeout=1.5)
            if isinstance(diag, Mapping):
                cur_url = (
                    str(diag.get("currentUrl") or diag.get("current_url") or diag.get("url") or "").strip()
                    or read_device_current_url(device)
                )
    if not cur_url and callable(cap_fn := getattr(device, "capture_screen_frame", None)):
        with contextlib.suppress(Exception):
            await cap_fn(seq=0)
            cur_url = read_device_current_url(device)
    if not is_device_at_url(device, eff_nav_url, current_url=cur_url):
        return False
    if (
        callable(get_fr := getattr(device, "get_latest_frame", None))
        and get_fr() is None
        and callable(cap_fn := getattr(device, "capture_screen_frame", None))
    ):
        with contextlib.suppress(Exception):
            await cap_fn(seq=0)
    return True


def resolve_target_url_tool_spec(specs: Iterable[ToolSpec]) -> tuple[str, str] | None:
    """Resolve the declared tool bound to ``target_url`` (fallback: declared ``open_url``/``navigate``)."""
    tools = list(specs)
    for spec in tools:
        for arg_name, meta_key in (getattr(spec, "meta_arg_bindings", None) or {}).items():
            if meta_key == "target_url":
                return spec.name, arg_name
    by_name = {normalize_tool_name(spec.name): spec for spec in tools}
    if (spec := by_name.get("open_url")) is not None:
        return spec.name, "url"
    if (spec := by_name.get("navigate")) is not None:
        return spec.name, "url"
    return None


__all__ = [
    "URL_TOOL_ALIASES",
    "is_device_at_url",
    "normalize_tool_name",
    "normalize_url_for_compare",
    "read_device_current_url",
    "resolve_target_url_tool_spec",
    "try_skip_same_url_prenav",
]
