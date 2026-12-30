"""Pure zero-mock tests for splitter cache hash folding plugin hints and setupTools."""

from __future__ import annotations

from skydive_ext.engine.splitter import SplitMeta, bind_setup_tool_args, compute_split_cache_key
from skydive_ext.tools.protocol import ToolSpec


def test_cache_key_folds_splitter_hints_and_setup_tools_order_independently() -> None:
    nav_a = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "target_url"})
    nav_b = ToolSpec(name="set_headers", description="Inject headers", is_setup_tool=True)

    k1 = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_a, nav_b])
    k2 = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h2", "h1"], setup_tools=[nav_b, nav_a])
    k_hint_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h3"], setup_tools=[nav_a, nav_b])
    k_tool_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_a])
    nav_rebound = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "other_url"})
    k_bind_diff = compute_split_cache_key("Open example", "deepseek-chat", splitter_hints=["h1", "h2"], setup_tools=[nav_rebound, nav_b])

    assert k1 == k2
    assert k1 != k_hint_diff
    assert k1 != k_tool_diff
    assert k1 != k_bind_diff


def test_bind_setup_tool_args_resolves_target_url() -> None:
    import asyncio
    from types import SimpleNamespace

    from skydive_ext.engine.session_stages import SessionStageMixin
    from skydive_ext.engine.splitter import SplitPlan
    from skydive_ext.tools.protocol import ToolResult

    nav = ToolSpec(name="navigate", description="Open URL", is_setup_tool=True, meta_arg_bindings={"url": "target_url"})
    custom = ToolSpec(name="goto_page", description="Open page", is_setup_tool=True, meta_arg_bindings={"dest": "target_url"})
    plain_nav = ToolSpec(name="open_entry", description="Open entry", is_setup_tool=True)
    meta = SplitMeta(urls={"URL1": "https://example.org/"})
    assert bind_setup_tool_args(nav, {}, meta) == {"url": "https://example.org/"}
    assert bind_setup_tool_args(nav, {"url": "URL1"}, meta) == {"url": "https://example.org/"}
    assert bind_setup_tool_args(nav, {"url": "https://override.example/"}, meta) == {"url": "https://override.example/"}

    calls: list[tuple[str, dict[str, object]]] = []

    class _Exec:
        async def call_app_tool(self, name: str, args: dict[str, object]) -> ToolResult:
            calls.append((name, dict(args)))
            return ToolResult(ok=True, summary="ok")

    class _Toolkit:
        def list_tools(self) -> list[ToolSpec]:
            return [custom, plain_nav]

    class _Host(SessionStageMixin):
        def __init__(self) -> None:
            self.executor = _Exec()
            self.active_tk = _Toolkit()
            self.cfg = SimpleNamespace(skip_setup_tools=())
            self.plan = SplitPlan(meta=meta)
            self.executed_setup_tools: list[dict[str, object]] = []
            self.had_mutating_setup = False
            self.forensics = SimpleNamespace(notify_stage_mutation=lambda: None)
            self.base_run_meta: dict[str, object] = {}

    host = _Host()
    err = asyncio.run(host._run_setup_tools([
        {"tool": "goto_page", "args": {"dest": "URL1"}},
        {"tool": "open_entry", "args": {"url": "URL1"}},
    ]))
    assert err is None
    assert calls == [
        ("goto_page", {"dest": "https://example.org/"}),
        ("open_entry", {"url": "https://example.org/"}),
    ]
