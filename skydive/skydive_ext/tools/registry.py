"""Extensible registry mapping app IDs and package names to generic AppToolkit instances."""

from __future__ import annotations

from collections.abc import Iterable, Sequence

from skydive_ext.tools.protocol import AppToolkit, ToolSpec
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit


def _toolkit_app_ids(tk: AppToolkit) -> tuple[str, ...]:
    extra = getattr(tk, "app_ids", ()) or ()
    vals = (getattr(tk, "app_id", ""), *extra)
    return tuple(dict.fromkeys(str(v).strip().lower() for v in vals if str(v).strip()))


def _toolkit_packages(tk: AppToolkit) -> tuple[str, ...]:
    extra = getattr(tk, "packages", ()) or ()
    base = getattr(tk, "supported_packages", ()) or ()
    return tuple(dict.fromkeys(str(v).strip().lower() for v in (*base, *extra) if str(v).strip()))


def _toolkit_is_wildcard(tk: AppToolkit) -> bool:
    return "*" in _toolkit_packages(tk)


def _toolkit_declares_tool(tk: AppToolkit, tool_name: str) -> bool:
    wanted = tool_name.strip()
    if not wanted or not hasattr(tk, "list_tools"):
        return False
    return any(str(getattr(spec, "name", "")).strip() == wanted for spec in (tk.list_tools() or ()))


class AppToolkitRegistry:
    def __init__(self) -> None:
        self._toolkits: dict[str, AppToolkit] = {}

    def register(self, toolkit: AppToolkit) -> None:
        if not (key := toolkit.app_id.strip().lower()):
            raise ValueError("toolkit.app_id must be non-empty")
        self._toolkits[key] = toolkit

    def unregister(self, app_id: str) -> bool:
        return self._toolkits.pop(app_id.strip().lower(), None) is not None

    def _match_exact(self, *, app_id: str | None = None, package_name: str | None = None) -> AppToolkit | None:
        if app_id:
            aid = app_id.strip().lower()
            if (hit := self._toolkits.get(aid)) is not None:
                return hit
            for tk in reversed(self._toolkits.values()):
                if aid in _toolkit_app_ids(tk):
                    return tk
        if package_name:
            pkg = package_name.strip().lower()
            for tk in reversed(self._toolkits.values()):
                if pkg in _toolkit_packages(tk):
                    return tk
            for tk in reversed(self._toolkits.values()):
                if pkg in _toolkit_app_ids(tk):
                    return tk
        return None

    def _match_wildcard(self) -> AppToolkit | None:
        for tk in reversed(self._toolkits.values()):
            if _toolkit_is_wildcard(tk) or isinstance(tk, RemoteHttpToolkit):
                return tk
        return None

    def resolve(self, app_id: str | None = None, package_name: str | None = None) -> AppToolkit | None:
        if (exact := self._match_exact(app_id=app_id, package_name=package_name)) is not None:
            return exact
        if not (app_id or "").strip() and not (package_name or "").strip():
            return next(iter(self._toolkits.values()), None)
        return self._match_wildcard()

    def resolve_for_focus(
        self,
        *,
        explicit_app: str | None = None,
        explicit_package: str | None = None,
        foreground_package: str | None = None,
        entry_package: str | None = None,
        tool_name: str | None = None,
        fallback_toolkit: AppToolkit | None = None,
    ) -> AppToolkit | None:
        """4-level dynamic focus routing: explicit -> foreground -> wildcard/remote -> entry fallback."""
        candidates: list[AppToolkit] = []

        def _add(tk: AppToolkit | None) -> None:
            if tk is not None and all(tk is not existing for existing in candidates):
                candidates.append(tk)

        # Level 1: explicit args["app"] / args["package"]
        exp_app = str(explicit_app or "").strip()
        exp_pkg = str(explicit_package or "").strip()
        if exp_app or exp_pkg:
            _add(self._match_exact(app_id=exp_app or None, package_name=exp_pkg or None))
        # Level 2: live foreground package
        if fg_pkg := str(foreground_package or "").strip():
            _add(self._match_exact(package_name=fg_pkg))
        # Level 3: wildcard ("*") / RemoteHttpToolkit
        if fallback_toolkit is not None and (
            _toolkit_is_wildcard(fallback_toolkit) or isinstance(fallback_toolkit, RemoteHttpToolkit)
        ):
            _add(fallback_toolkit)
        for tk in reversed(self._toolkits.values()):
            if _toolkit_is_wildcard(tk) or isinstance(tk, RemoteHttpToolkit):
                _add(tk)
        # Level 4: entry_package fallback (then any explicit fallback toolkit)
        if entry_pkg := str(entry_package or "").strip():
            _add(self._match_exact(package_name=entry_pkg))
        _add(fallback_toolkit)

        if not candidates:
            return None
        wanted = str(tool_name or "").strip()
        if wanted:
            for tk in candidates:
                if _toolkit_declares_tool(tk, wanted):
                    return tk
        return candidates[0]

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

    def prompt_instructions(
        self,
        *,
        involved_apps: Sequence[str] | None = None,
        entry_package: str = "",
        foreground_package: str = "",
    ) -> str:
        if involved_apps is None:
            selected = list(self._toolkits.values())
        else:
            allowed = {
                str(item).strip().lower()
                for item in (*involved_apps, entry_package, foreground_package)
                if str(item or "").strip()
            }
            selected = [
                tk
                for tk in self._toolkits.values()
                if (
                    _toolkit_is_wildcard(tk)
                    or isinstance(tk, RemoteHttpToolkit)
                    or any(aid in allowed for aid in _toolkit_app_ids(tk))
                    or any(pkg in allowed for pkg in _toolkit_packages(tk))
                )
            ]
        return "\n".join(s for tk in selected if (s := tk.prompt_instructions().strip()))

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
