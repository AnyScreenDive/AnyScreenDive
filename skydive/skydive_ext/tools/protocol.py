"""Frozen toolkit contracts for OSP v1 remote and generic runtime tools."""

from __future__ import annotations

import inspect
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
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
    write_action: bool | None = None
    accepts_screen_size: bool | None = None
    diagnostic_role: str = ""
    web_fixture_role: str = ""

    def __post_init__(self) -> None:
        object.__setattr__(self, "timeout_ms", clamp_tool_timeout_ms(self.timeout_ms))
        object.__setattr__(self, "read_only", bool(self.read_only))
        object.__setattr__(self, "idempotent", bool(self.idempotent))
        object.__setattr__(self, "is_setup_tool", bool(self.is_setup_tool))
        if self.write_action is not None:
            object.__setattr__(self, "write_action", bool(self.write_action))
        if self.accepts_screen_size is not None:
            object.__setattr__(self, "accepts_screen_size", bool(self.accepts_screen_size))
        object.__setattr__(self, "diagnostic_role", str(self.diagnostic_role or "").strip().lower())
        object.__setattr__(self, "web_fixture_role", str(self.web_fixture_role or "").strip().lower())

    @property
    def is_write_action(self) -> bool:
        """True when this tool mutates data/external state (explicit ``writeAction`` wins, else ``not readOnly``)."""
        return self.write_action if self.write_action is not None else (not self.read_only)

    @classmethod
    def from_osp(cls, raw: dict[str, Any], *, toolkit_id: str = "") -> ToolSpec:
        params_raw = raw.get("params") or raw.get("parameters") or {}
        bindings_raw = raw.get("metaArgBindings") or raw.get("meta_arg_bindings") or {}
        write_raw = raw.get("writeAction", raw.get("write_action"))
        write_action = bool(write_raw) if isinstance(write_raw, bool) else None
        ss_raw = raw.get("acceptsScreenSize", raw.get("accepts_screen_size"))
        accepts_screen_size = bool(ss_raw) if isinstance(ss_raw, bool) else None
        diag_role = str(raw.get("diagnosticRole") or raw.get("diagnostic_role") or "").strip().lower()
        fixture_role = str(raw.get("webFixtureRole") or raw.get("web_fixture_role") or "").strip().lower()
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
            write_action=write_action,
            accepts_screen_size=accepts_screen_size,
            diagnostic_role=diag_role,
            web_fixture_role=fixture_role,
        )


DIAGNOSTIC_ROLE_FALLBACKS: dict[str, tuple[str, ...]] = {
    "dom_locate": ("locate_elements",),
    "device_info": ("adb_shell_info",),
    "foreground_app": ("get_foreground_app",),
    "page_diagnostics": ("page_diagnostics",),
}
WEB_FIXTURE_ROLE_FALLBACKS: dict[str, tuple[str, ...]] = {
    "cookies": ("set_cookies",),
    "storage": ("seed_storage", "set_storage", "set_local_storage"),
    "headers": ("set_headers",),
    "http_mock": ("set_http_mock",),
}
_SCREEN_SIZE_FALLBACK_TOOLS = frozenset({"locate_elements"})


def resolve_tool_by_role(
    specs: Sequence[ToolSpec],
    *,
    diagnostic_role: str = "",
    web_fixture_role: str = "",
) -> ToolSpec | None:
    """Resolve a declared tool by explicit OSP capability role, falling back to legacy names when undeclared."""
    if d_role := diagnostic_role.strip().lower():
        for spec in specs:
            if spec.diagnostic_role == d_role:
                return spec
        for fallback_name in DIAGNOSTIC_ROLE_FALLBACKS.get(d_role, ()):
            for spec in specs:
                if spec.name == fallback_name:
                    return spec
    if w_role := web_fixture_role.strip().lower():
        for spec in specs:
            if spec.web_fixture_role == w_role:
                return spec
        for fallback_name in WEB_FIXTURE_ROLE_FALLBACKS.get(w_role, ()):
            for spec in specs:
                if spec.name == fallback_name:
                    return spec
    return None


def tool_accepts_screen_size(spec: ToolSpec | None, fallback_name: str = "") -> bool:
    """Return True when a tool accepts OSP ``screenSize`` coordinates (explicit metadata wins over legacy fallback)."""
    if spec is not None:
        if spec.accepts_screen_size is not None:
            return bool(spec.accepts_screen_size)
        if spec.diagnostic_role == "dom_locate":
            return True
        return spec.name in _SCREEN_SIZE_FALLBACK_TOOLS
    return fallback_name.strip() in _SCREEN_SIZE_FALLBACK_TOOLS


def validate_tool_args(spec: ToolSpec, args: dict[str, Any]) -> list[str]:
    """Validate declared required fields / primitive types from ``ToolSpec.params`` (returns issue strings)."""
    params = spec.params if isinstance(spec.params, dict) else {}
    props = params.get("properties") if isinstance(params.get("properties"), dict) else {}
    required = params.get("required") if isinstance(params.get("required"), list) else []
    issues: list[str] = []
    for req in required:
        key = str(req)
        if key not in args or args[key] is None or args[key] == "":
            issues.append(f"missing required field '{key}'")
    for key, val in args.items():
        prop = props.get(key) if isinstance(props, dict) else None
        if not isinstance(prop, dict):
            continue
        typ = prop.get("type")
        if typ == "string" and not isinstance(val, str):
            issues.append(f"field '{key}' must be a string")
        elif typ == "integer" and (not isinstance(val, int) or isinstance(val, bool)):
            issues.append(f"field '{key}' must be an integer")
        elif typ == "number" and (not isinstance(val, int | float) or isinstance(val, bool)):
            issues.append(f"field '{key}' must be a number")
        elif typ == "boolean" and not isinstance(val, bool):
            issues.append(f"field '{key}' must be a boolean")
        elif typ == "array" and not isinstance(val, list):
            issues.append(f"field '{key}' must be an array")
        elif typ == "object" and not isinstance(val, dict):
            issues.append(f"field '{key}' must be an object")
    return issues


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
    hint: str | None = None


@runtime_checkable
class AppToolkit(Protocol):
    app_id: str
    supported_packages: tuple[str, ...]

    def list_tools(self) -> list[ToolSpec]: ...
    async def call(self, tool_name: str, args: dict[str, Any], device: DeviceBackend | None = None) -> ToolResult: ...
    def prompt_instructions(self) -> str: ...
    async def close(self) -> None: ...


@runtime_checkable
class CapabilityPlugin(Protocol):
    """App-scoped or cross-app capability plugin declaring ``app_ids`` and ``packages``."""

    app_id: str
    app_ids: tuple[str, ...]
    packages: tuple[str, ...]

    def supports(self, *, app_id: str | None = None, package_name: str | None = None) -> bool: ...
    def list_tools(self) -> list[ToolSpec]: ...
    async def call(self, tool_name: str, args: dict[str, Any], device: DeviceBackend | None = None) -> ToolResult: ...
    def prompt_instructions(self) -> str: ...
    async def close(self) -> None: ...


def tool_spec(
    name: str,
    description: str = "",
    *,
    params: dict[str, Any] | None = None,
    timeout_ms: int = DEFAULT_TOOL_TIMEOUT_MS,
    read_only: bool = False,
    idempotent: bool = False,
    is_setup_tool: bool = False,
    write_action: bool | None = None,
    meta_arg_bindings: dict[str, str] | None = None,
    accepts_screen_size: bool | None = None,
    diagnostic_role: str = "",
    web_fixture_role: str = "",
) -> Callable[[Any], Any]:
    """Attach declarative ``ToolSpec`` metadata to a toolkit handler method."""
    spec = ToolSpec(
        name=name,
        description=description,
        params=dict(params or {}),
        timeout_ms=timeout_ms,
        read_only=read_only,
        idempotent=idempotent,
        is_setup_tool=is_setup_tool,
        write_action=write_action,
        meta_arg_bindings=dict(meta_arg_bindings or {}),
        accepts_screen_size=accepts_screen_size,
        diagnostic_role=diagnostic_role,
        web_fixture_role=web_fixture_role,
    )

    def _decorator(fn: Any) -> Any:
        fn._declarative_tool_spec = spec
        return fn

    return _decorator


class DeclarativeToolkitMixin:
    """Lightweight mixin binding declared ``ToolSpec`` metadata on methods or ``TOOL_SPECS``."""

    app_id: str = ""
    app_ids: tuple[str, ...] = ()
    packages: tuple[str, ...] = ()
    supported_packages: tuple[str, ...] = ()
    TOOL_SPECS: tuple[ToolSpec, ...] = ()
    _instructions: str = ""

    def _declared_app_ids(self) -> tuple[str, ...]:
        vals = (*(self.app_ids or ()), *((self.app_id,) if self.app_id else ()))
        return tuple(dict.fromkeys(str(v).strip().lower() for v in vals if str(v).strip()))

    def _declared_packages(self) -> tuple[str, ...]:
        vals = (*(self.packages or ()), *(self.supported_packages or ()))
        return tuple(dict.fromkeys(str(v).strip().lower() for v in vals if str(v).strip()))

    def supports(self, *, app_id: str | None = None, package_name: str | None = None) -> bool:
        if app_id and app_id.strip().lower() in self._declared_app_ids():
            return True
        if package_name:
            pkg = package_name.strip().lower()
            pkgs = self._declared_packages()
            if pkg in pkgs or "*" in pkgs:
                return True
        return False

    def _declared_tool_map(self) -> dict[str, tuple[ToolSpec, Any]]:
        mapping: dict[str, tuple[ToolSpec, Any]] = {}
        for cls in reversed(type(self).__mro__):
            for attr_name, raw in vars(cls).items():
                if attr_name.startswith("__"):
                    continue
                spec = getattr(raw, "_declarative_tool_spec", None)
                if isinstance(spec, ToolSpec) and spec.name:
                    tk_id = spec.toolkit_id or self.app_id
                    bound_spec = spec if spec.toolkit_id == tk_id else replace(spec, toolkit_id=tk_id)
                    mapping[bound_spec.name] = (bound_spec, getattr(self, attr_name))
        for spec in getattr(self, "TOOL_SPECS", ()) or ():
            if isinstance(spec, ToolSpec) and spec.name and spec.name not in mapping:
                target = getattr(self, spec.name, None)
                if callable(target):
                    tk_id = spec.toolkit_id or self.app_id
                    bound_spec = spec if spec.toolkit_id == tk_id else replace(spec, toolkit_id=tk_id)
                    mapping[bound_spec.name] = (bound_spec, target)
        return mapping

    def list_tools(self) -> list[ToolSpec]:
        return [spec for spec, _ in self._declared_tool_map().values()]

    def get_tool_spec(self, tool_name: str) -> ToolSpec | None:
        hit = self._declared_tool_map().get(tool_name.strip())
        return hit[0] if hit is not None else None

    async def call(self, tool_name: str, args: dict[str, Any], device: DeviceBackend | None = None) -> ToolResult:
        hit = self._declared_tool_map().get(tool_name.strip())
        if hit is None:
            return ToolResult(ok=False, summary=f"Unknown tool: {tool_name}", error="UNKNOWN_TOOL")
        _, handler = hit
        res = handler(args, device)
        if inspect.isawaitable(res):
            res = await res
        return res

    def prompt_instructions(self) -> str:
        if self._instructions.strip():
            return self._instructions.strip()
        return "\n".join(
            f"- {spec.name}{' [read-only]' if spec.read_only else ''}"
            + (f": {spec.description}" if spec.description else "")
            for spec in self.list_tools()
        )

    async def close(self) -> None:
        return None
