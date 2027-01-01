"""Generic resolution of plugin URL navigation tools from declared ``ToolSpec`` metadata."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from skydive_ext.tools.protocol import ToolSpec

URL_TOOL_ALIASES = frozenset({"open_url", "navigate"})


def normalize_tool_name(name: Any) -> str:
    return str(name or "").strip().lower().replace("-", "_").replace(" ", "_")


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


__all__ = ["URL_TOOL_ALIASES", "normalize_tool_name", "resolve_target_url_tool_spec"]
