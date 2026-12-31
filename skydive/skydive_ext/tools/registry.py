"""Extensible registry mapping app IDs and package names to generic AppToolkit instances."""

from __future__ import annotations

from collections.abc import Iterable

from skydive_ext.tools.protocol import AppToolkit, ToolSpec


class AppToolkitRegistry:
    def __init__(self) -> None:
        self._toolkits: dict[str, AppToolkit] = {}

    def register(self, toolkit: AppToolkit) -> None:
        if not (key := toolkit.app_id.strip().lower()):
            raise ValueError("toolkit.app_id must be non-empty")
        self._toolkits[key] = toolkit

    def unregister(self, app_id: str) -> bool:
        return self._toolkits.pop(app_id.strip().lower(), None) is not None

    def resolve(self, app_id: str | None = None, package_name: str | None = None) -> AppToolkit | None:
        if app_id and (hit := self._toolkits.get(app_id.strip().lower())) is not None:
            return hit
        if not (pkg := (package_name or "").strip().lower()):
            return next(iter(self._toolkits.values()), None)
        for tk in reversed(self._toolkits.values()):
            if any(p.strip().lower() in ("*", pkg) for p in tk.supported_packages):
                return tk
        return None

    def find_tool(self, tool_name: str) -> tuple[AppToolkit, ToolSpec] | None:
        wanted = tool_name.strip()
        for tk in reversed(self._toolkits.values()):
            for spec in tk.list_tools():
                if spec.name == wanted:
                    return tk, spec
        return None

    def list_toolkits(self) -> list[AppToolkit]:
        return list(self._toolkits.values())

    def list_all_tools(self) -> dict[str, list[ToolSpec]]:
        return {tk.app_id: tk.list_tools() for tk in self._toolkits.values()}

    def splitter_hints(self) -> list[str]:
        hints: list[str] = []
        for tk in self._toolkits.values():
            fn = getattr(tk, "splitter_hints", None)
            if callable(fn):
                hints.extend(str(h).strip() for h in fn() if str(h).strip())
        return list(dict.fromkeys(hints))

    def setup_tools(self) -> list[ToolSpec]:
        out: list[ToolSpec] = []
        for tk in self._toolkits.values():
            for spec in tk.list_tools():
                if spec.is_setup_tool:
                    out.append(spec)
        return out

    def prompt_instructions(self) -> str:
        return "\n".join(s for tk in self._toolkits.values() if (s := tk.prompt_instructions().strip()))

    @property
    def has_write_action(self) -> bool:
        return any(bool(getattr(tk, "has_write_action", False)) for tk in self._toolkits.values())

    async def close_all(self) -> None:
        for tk in list(self._toolkits.values()):
            await tk.close()


def create_default_registry(
    extra_toolkits: Iterable[AppToolkit] | None = None,
    *,
    args: object | None = None,
    device: object | None = None,
) -> AppToolkitRegistry:
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    reg = AppToolkitRegistry()
    ext = get_active_extension()
    for factory in ext.toolkit_factories:
        produced = invoke_flexible(factory, args=args, device=device)
        if isinstance(produced, Iterable):
            for tk in produced:
                if tk is not None:
                    reg.register(tk)
    for tk in extra_toolkits or ():
        reg.register(tk)
    return reg
