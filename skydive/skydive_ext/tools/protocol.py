"""Frozen toolkit contracts for OSP v1 remote and generic runtime tools."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

from skydive_ext.devices.protocol import DeviceBackend

DEFAULT_TOOL_TIMEOUT_MS = 30_000
MAX_TOOL_TIMEOUT_MS = 240_000
MIN_TOOL_TIMEOUT_MS = 1_000


def clamp_tool_timeout_ms(raw: Any, default: int = DEFAULT_TOOL_TIMEOUT_MS) -> int:
    """Normalize a tool timeout in milliseconds to ``[1000, 240000]``."""
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        return default
    val = int(raw)
    if val <= 0:
        return default
    return max(MIN_TOOL_TIMEOUT_MS, min(MAX_TOOL_TIMEOUT_MS, val))


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    params: dict[str, Any] = field(default_factory=dict)
    timeout_ms: int = DEFAULT_TOOL_TIMEOUT_MS
    read_only: bool = False
    idempotent: bool = False
    is_setup_tool: bool = False
    meta_arg_bindings: dict[str, str] = field(default_factory=dict)
    toolkit_id: str = ""

    def __post_init__(self) -> None:
        object.__setattr__(self, "timeout_ms", clamp_tool_timeout_ms(self.timeout_ms))
        object.__setattr__(self, "read_only", bool(self.read_only))
        object.__setattr__(self, "idempotent", bool(self.idempotent))
        object.__setattr__(self, "is_setup_tool", bool(self.is_setup_tool))

    @classmethod
    def from_osp(cls, raw: dict[str, Any], *, toolkit_id: str = "") -> ToolSpec:
        params_raw = raw.get("params") or raw.get("parameters") or {}
        bindings_raw = raw.get("metaArgBindings") or raw.get("meta_arg_bindings") or {}
        return cls(
            name=str(raw.get("name") or "").strip(),
            description=str(raw.get("description") or "").strip(),
            params=dict(params_raw) if isinstance(params_raw, dict) else {},
            timeout_ms=clamp_tool_timeout_ms(raw.get("timeoutMs", raw.get("timeout_ms"))),
            read_only=bool(raw.get("readOnly", raw.get("read_only", False))),
            idempotent=bool(raw.get("idempotent", False)),
            is_setup_tool=bool(raw.get("isSetupTool", raw.get("is_setup_tool", False))),
            meta_arg_bindings=(
                {str(k): str(v) for k, v in bindings_raw.items()}
                if isinstance(bindings_raw, dict)
                else {}
            ),
            toolkit_id=toolkit_id or str(raw.get("toolkitId") or "").strip(),
        )


@dataclass(frozen=True)
class ToolkitSpec:
    toolkit_id: str
    tools: tuple[ToolSpec, ...] = ()
    prompt_instructions: str = ""
    splitter_hints: tuple[str, ...] = ()

    @classmethod
    def from_osp(cls, raw: dict[str, Any]) -> ToolkitSpec:
        tk_id = str(raw.get("toolkitId") or raw.get("toolkit_id") or "").strip()
        hints = raw.get("splitterHints") or raw.get("splitter_hints") or ()
        tools_raw = raw.get("tools") or ()
        tools = tuple(
            ToolSpec.from_osp(t, toolkit_id=tk_id)
            for t in tools_raw
            if isinstance(t, dict) and str(t.get("name") or "").strip()
        )
        return cls(
            toolkit_id=tk_id,
            tools=tools,
            prompt_instructions=str(raw.get("promptInstructions") or raw.get("prompt_instructions") or "").strip(),
            splitter_hints=tuple(str(h).strip() for h in hints if str(h).strip()),
        )


@dataclass(frozen=True)
class ToolResult:
    ok: bool
    summary: str
    data: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    fatal: bool = False
    outcome_unknown: bool = False


@runtime_checkable
class AppToolkit(Protocol):
    app_id: str
    supported_packages: tuple[str, ...]

    def list_tools(self) -> list[ToolSpec]: ...
    async def call(self, tool_name: str, args: dict[str, Any], device: DeviceBackend | None = None) -> ToolResult: ...
    def prompt_instructions(self) -> str: ...
    async def close(self) -> None: ...
