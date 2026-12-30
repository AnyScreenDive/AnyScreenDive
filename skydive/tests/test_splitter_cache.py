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


def test_normalize_plan_preserves_declared_tools_and_runtime_meta_bindings() -> None:
    import asyncio

    from skydive_agent.types import ActionCommand

    from skydive_ext.devices.protocol import DeviceFrame
    from skydive_ext.engine.composite_executor import CompositeMobileExecutor
    from skydive_ext.engine.session_helpers import _enrich_tool_args
    from skydive_ext.engine.splitter import SplitPlan, _normalize_plan
    from skydive_ext.tools.protocol import ToolResult

    raw = {
        "steps": [
            {"index": 1, "action": "run custom", "tool_call": {"tool": "switch_swimlane", "args": {"env": "ppe"}}},
            {"index": 2, "action": "scroll widget", "tool_call": {"tool": "scroll", "args": {"id": "main"}}},
            {"index": 3, "action": "bad gui", "tool_call": {"tool": "click", "args": {}}},
        ]
    }
    plan = _normalize_plan(raw, None, declared_tools=frozenset({"switch_swimlane", "scroll"}))
    assert plan.steps[0].tool_call == {"tool": "switch_swimlane", "args": {"env": "ppe"}}
    assert plan.steps[1].tool_call == {"tool": "scroll", "args": {"id": "main"}}
    assert plan.steps[2].tool_call is None

    pay_spec = ToolSpec(
        name="enter_pin",
        description="Enter payment password",
        meta_arg_bindings={"pin": "payment_password"},
    )
    seen: list[tuple[str, dict[str, object]]] = []

    class _Dev:
        platform = "desktop"
        serial = "d1"
        active_target_generation = 1
        control_connected = True

        def get_latest_frame(self) -> DeviceFrame | None:
            return DeviceFrame(b"\xff\xd8\xff\xd9", 100, 100, seq=1)

    class _Tk:
        app_id = "pay"
        supported_packages = ("*",)
        has_write_action = False

        def list_tools(self) -> list[ToolSpec]:
            return [pay_spec]

        async def call(self, tool_name: str, args: dict[str, object], device: object = None) -> ToolResult:
            del device
            seen.append((tool_name, dict(args)))
            return ToolResult(ok=True, summary="ok")

        def prompt_instructions(self) -> str:
            return ""

        async def close(self) -> None:
            return None

    tk = _Tk()
    run_plan = SplitPlan(meta=SplitMeta(payment_password="246810"))
    ex = CompositeMobileExecutor(
        _Dev(),  # type: ignore[arg-type]
        toolkit=tk,
        settle_after_action=False,
        tool_arg_enricher=lambda name, args: _enrich_tool_args(name, args, run_plan, toolkit=tk),
    )
    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "enter_pin", "params": {}}, raw="app_tool enter_pin")))
    assert res.ok is True
    assert seen == [("enter_pin", {"pin": "246810"})]
