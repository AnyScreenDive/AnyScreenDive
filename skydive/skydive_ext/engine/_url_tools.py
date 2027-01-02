"""Generic resolution of plugin URL navigation tools from declared ``ToolSpec`` metadata."""

from __future__ import annotations

from collections.abc import Iterable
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


__all__ = ["URL_TOOL_ALIASES", "normalize_tool_name", "normalize_url_for_compare", "resolve_target_url_tool_spec"]
