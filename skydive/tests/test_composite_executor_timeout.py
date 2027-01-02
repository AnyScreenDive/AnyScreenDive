"""Regression tests for CompositeMobileExecutor tool timeout handling when timeout_ms is None."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from skydive_agent.types import ActionCommand

from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.tools.protocol import ToolResult


@dataclass
class _NullableTimeoutSpec:
    name: str
    read_only: bool = True
    idempotent: bool = True
    timeout_ms: int | None = None


class _DummyToolkit:
    app_id = "dummy"
    supported_packages = ("dummy",)

    def list_tools(self) -> list[Any]:
        return [_NullableTimeoutSpec(name="ping", timeout_ms=None)]

    async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
        return ToolResult(ok=True, summary=f"pong:{tool_name}", data={"pong": True, "args": args})

    def prompt_instructions(self) -> str:
        return ""

    async def close(self) -> None:
        return None


class _DummyDevice:
    platform = "web"

    def get_latest_frame(self) -> None:
        return None


def test_composite_mobile_executor_handles_none_timeout_ms() -> None:
    ex = CompositeMobileExecutor(
        device=_DummyDevice(),  # type: ignore[arg-type]
        toolkit=_DummyToolkit(),  # type: ignore[arg-type]
        settle_after_action=False,
    )
    cmd = ActionCommand(verb="app_tool", args={"name": "ping", "params": {}}, raw="app_tool ping")
    res = asyncio.run(ex.execute(cmd, frame=None))
    assert res.ok is True, f"Expected ok=True when spec.timeout_ms is None, got {res}"


def test_app_tool_feedback_surfaces_bounded_structured_data() -> None:
    from skydive_ext.engine._runtime_alerts import format_app_tool_observation

    obs = format_app_tool_observation(
        "Found 1 visible element(s)",
        {"count": 1, "elements": [{"tag": "select", "text": "Empty Rows", "fx": 465, "fy": 483, "value": "0", "selectedText": "No", "cx": 1, "cy": 2}]},
    )
    assert "Found 1 visible element(s)" in obs and '"selectedText":"No"' in obs and '"value":"0"' in obs
    assert "cx" not in obs  # noisy coordinates are dropped from the structured preview
    big = format_app_tool_observation("x" * 900, {"text": "y" * 5000})
    assert len(big) <= 1200 and big.endswith("…")

    class _ObservationToolkit(_DummyToolkit):
        def list_tools(self) -> list[Any]:
            return [
                _NullableTimeoutSpec(name="locate_elements", timeout_ms=5000),
                _NullableTimeoutSpec(name="get_page_text", timeout_ms=5000),
            ]

        async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
            del args, device
            if tool_name == "locate_elements":
                return ToolResult(
                    ok=True, summary="Found 1 visible element(s)",
                    data={"count": 1, "elements": [{"tag": "select", "text": "Empty Rows", "fx": 465, "fy": 483, "value": "0", "selectedText": "No"}]},
                )
            return ToolResult(
                ok=True, summary="20 char(s), 1 control(s)",
                data={"text": "Orders Report page body", "controls": [{"tag": "select", "id": "status", "value": "specified", "selectedText": "Specified"}]},
            )

    ex = CompositeMobileExecutor(
        device=_DummyDevice(),  # type: ignore[arg-type]
        toolkit=_ObservationToolkit(),  # type: ignore[arg-type]
        settle_after_action=False,
    )
    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "locate_elements", "params": {}}, raw="app_tool locate_elements"), frame=None))
    assert res.ok is True
    assert "Empty Rows" in ex.last_action_feedback and "selectedText" in ex.last_action_feedback and "No" in ex.last_action_feedback
    res2 = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "get_page_text", "params": {}}, raw="app_tool get_page_text"), frame=None))
    assert res2.ok is True
    assert "Orders Report page body" in ex.last_action_feedback and "Specified" in ex.last_action_feedback
    assert len(ex.last_action_feedback) <= 1200


def test_android_relaunch_package_inference_and_open_app_latch() -> None:
    from skydive_ext.devices.protocol import ControlResult
    from skydive_ext.engine.session_helpers import SessionConfig, extract_resumable_android_package
    from skydive_ext.engine.session_runner import SessionCoordinator

    assert extract_resumable_android_package({"packageName": "com.example.demo_app"}) == "com.example.demo_app"
    assert extract_resumable_android_package({"focus": "com.example.demo_app/.MainActivity"}) == "com.example.demo_app"
    assert extract_resumable_android_package({"packageName": "com.android.launcher3"}) == ""
    assert extract_resumable_android_package({"packageName": "com.android.systemui"}) == ""
    assert extract_resumable_android_package({}) == ""

    opened: list[tuple[str, bool]] = []

    class _AndroidDev:
        platform = "android"
        serial = "emu-1"
        control_connected = True

        def get_latest_frame(self) -> None:
            return None

        async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
            del schema
            opened.append((package_name, restart))
            return ControlResult(True)

    class _AndroidTk(_DummyToolkit):
        def list_tools(self) -> list[Any]:
            return [
                _NullableTimeoutSpec(name="adb_shell_info", read_only=True, timeout_ms=5000),
                _NullableTimeoutSpec(name="open_app", read_only=False, timeout_ms=5000),
            ]

        async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
            del device
            if tool_name == "adb_shell_info":
                return ToolResult(ok=True, summary="ok", data={"packageName": "com.example.shop_sim"})
            return ToolResult(ok=True, summary=f"opened:{args.get('packageName')}", data={"ok": True})

    dev = _AndroidDev()
    tk = _AndroidTk()
    coord = SessionCoordinator(device=dev, cfg=SessionConfig(case_name="infer-pkg"), toolkit=tk)  # type: ignore[arg-type]
    asyncio.run(coord._infer_initial_android_package())
    assert coord.cfg.target_package == "com.example.shop_sim"
    assert coord._target_package_inferred is True

    ex = CompositeMobileExecutor(device=dev, toolkit=tk, settle_after_action=False)  # type: ignore[arg-type]
    assert ex.target_package == ""
    res_open = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "open_app", "params": {"packageName": "com.example.notes_sim"}}, raw="app_tool open_app"), frame=None))
    assert res_open.ok is True and ex.target_package == "com.example.notes_sim"
    res_relaunch = asyncio.run(ex.execute(ActionCommand(verb="relaunch", args={}, raw="relaunch"), frame=None))
    assert res_relaunch.ok is True
    assert opened == [("com.example.notes_sim", True)]


def test_tool_result_hint_and_declarative_capability_plugin() -> None:
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from skydive_ext.tools.protocol import (
        AppToolkit,
        CapabilityPlugin,
        DeclarativeToolkitMixin,
        ToolkitSpec,
        ToolSpec,
        tool_spec,
    )
    from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

    class _DeclPlugin(DeclarativeToolkitMixin):
        app_id = "notes"
        app_ids = ("notes", "memo-alias")
        packages = ("com.example.notes",)
        supported_packages = ("com.example.notes",)
        TOOL_SPECS = (ToolSpec(name="list_items", description="list note items", read_only=True),)

        @tool_spec("save_note", "save a note", read_only=False)
        async def _save_note(self, args: dict[str, Any], _device: Any = None) -> ToolResult:
            return ToolResult(ok=True, summary=f"saved:{args.get('title', '')}", hint="Refresh list to confirm")

        def list_items(self, _args: dict[str, Any], _device: Any = None) -> ToolResult:
            return ToolResult(ok=True, summary="listed", data={"items": [1]})

    plugin = _DeclPlugin()
    assert isinstance(plugin, AppToolkit) and isinstance(plugin, CapabilityPlugin)
    assert plugin.supports(app_id="memo-alias") is True
    assert plugin.supports(package_name="com.example.notes") is True
    assert plugin.supports(package_name="com.example.other") is False
    assert {s.name for s in plugin.list_tools()} == {"save_note", "list_items"}
    assert plugin.get_tool_spec("save_note") is not None
    assert plugin.get_tool_spec("save_note").toolkit_id == "notes"  # type: ignore[union-attr]
    assert asyncio.run(plugin.call("list_items", {})).ok is True
    assert asyncio.run(plugin.call("missing", {})).error == "UNKNOWN_TOOL"
    assert "save_note" in plugin.prompt_instructions() and "list_items" in plugin.prompt_instructions()

    class _HintHandler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

        def do_POST(self) -> None:  # noqa: N802
            if self.path.endswith("/timeout_op"):
                status, payload = 504, {
                    "ok": False, "errorCode": "TOOL_TIMEOUT", "outcomeUnknown": True,
                    "hint": "Check screen state before retrying",
                }
            else:
                status, payload = 200, {
                    "ok": True, "summary": "done", "data": {"n": 1}, "hint": "Use read tool next",
                }
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _HintHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        base_url = f"http://127.0.0.1:{srv.server_port}"
        rtk = RemoteHttpToolkit(
            base_url=base_url,
            plugin_id="p1",
            device_id="d1",
            toolkits=(ToolkitSpec(toolkit_id="ops", tools=(
                ToolSpec(name="ok_op", description="ok", read_only=True),
                ToolSpec(name="timeout_op", description="slow", read_only=False),
            )),),
        )
        r_ok = asyncio.run(rtk.call("ok_op", {}))
        assert r_ok.ok is True and r_ok.hint == "Use read tool next"
        r_to = asyncio.run(rtk.call("timeout_op", {}))
        assert r_to.ok is False and r_to.outcome_unknown is True and r_to.hint == "Check screen state before retrying"
        asyncio.run(rtk.close())
    finally:
        srv.shutdown()
        srv.server_close()

    ex = CompositeMobileExecutor(device=_DummyDevice(), toolkit=plugin, settle_after_action=False)  # type: ignore[arg-type]
    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "save_note", "params": {"title": "t1"}}, raw="app_tool save_note"), frame=None))
    assert res.ok is True and "hint: Refresh list to confirm" in ex.last_action_feedback


def test_four_level_dynamic_focus_routing_and_involved_apps_pruning() -> None:
    from skydive_ext.tools.protocol import ToolSpec
    from skydive_ext.tools.registry import AppToolkitRegistry

    class _NamedTk:
        def __init__(self, app_id: str, pkgs: tuple[str, ...], tools: tuple[str, ...], instr: str) -> None:
            self.app_id = app_id
            self.supported_packages = pkgs
            self._tools = tools
            self._instr = instr

        def list_tools(self) -> list[ToolSpec]:
            return [ToolSpec(name=t, description=t, read_only=True) for t in self._tools]

        async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
            del args, device
            return ToolResult(ok=True, summary=f"{self.app_id}:{tool_name}", data={"toolkit": self.app_id})

        def prompt_instructions(self) -> str:
            return self._instr

        async def close(self) -> None:
            return None

    class _FgDev:
        platform = "android"
        serial = "emu-2"
        fg: str = ""

        def get_latest_frame(self) -> None:
            return None

        def get_foreground_app(self) -> dict[str, Any] | None:
            return {"packageName": self.fg} if self.fg else None

    reg = AppToolkitRegistry()
    tk_entry = _NamedTk("entry_app", ("com.example.entry",), ("shared", "entry_only"), "INSTR_ENTRY")
    tk_a = _NamedTk("app_a", ("com.example.a",), ("shared",), "INSTR_A")
    tk_b = _NamedTk("app_b", ("com.example.b",), ("shared",), "INSTR_B")
    tk_wild = _NamedTk("wild", ("*",), ("shared", "device_op"), "INSTR_WILD")
    tk_other = _NamedTk("unrelated", ("com.example.unrelated",), ("other_op",), "INSTR_OTHER")
    for tk in (tk_entry, tk_a, tk_b, tk_wild, tk_other):
        reg.register(tk)

    dev = _FgDev()
    ex = CompositeMobileExecutor(dev, registry=reg, target_package="com.example.entry", involved_apps=("com.example.a",), settle_after_action=False)  # type: ignore[arg-type]

    # 1. Explicit args["app"] / args["package"] beats live foreground, wildcard, and entry.
    dev.fg = "com.example.b"
    assert asyncio.run(ex.call_app_tool("shared", {"app": "app_a"})).data["toolkit"] == "app_a"
    assert asyncio.run(ex.call_app_tool("shared", {"package": "com.example.a"})).data["toolkit"] == "app_a"
    # 2. Live foreground beats wildcard and entry.
    assert asyncio.run(ex.call_app_tool("shared", {})).data["toolkit"] == "app_b"
    # 3. Wildcard beats entry when foreground is empty or unregistered.
    dev.fg = "com.example.unknown"
    assert asyncio.run(ex.call_app_tool("shared", {})).data["toolkit"] == "wild"
    # 4. Entry fallback when wildcard does not declare the requested tool.
    assert asyncio.run(ex.call_app_tool("entry_only", {})).data["toolkit"] == "entry_app"

    # involved_apps=None keeps all toolkits; involved_apps filters out unrelated apps while keeping wild/entry/fg.
    all_instr = reg.prompt_instructions()
    assert "INSTR_OTHER" in all_instr and "INSTR_A" in all_instr and "INSTR_WILD" in all_instr
    dev.fg = "com.example.b"
    pruned = ex.prompt_instructions()
    assert "INSTR_WILD" in pruned and "INSTR_ENTRY" in pruned and "INSTR_A" in pruned and "INSTR_B" in pruned
    assert "INSTR_OTHER" not in pruned

    # Without wildcard, entry_package serves as level-4 fallback.
    reg_no_wild = AppToolkitRegistry()
    reg_no_wild.register(tk_entry)
    reg_no_wild.register(tk_a)
    dev2 = _FgDev()
    ex2 = CompositeMobileExecutor(dev2, registry=reg_no_wild, target_package="com.example.entry", settle_after_action=False)  # type: ignore[arg-type]
    assert asyncio.run(ex2.call_app_tool("shared", {})).data["toolkit"] == "entry_app"


def test_anti_yank_back_guard_and_multi_app_session_lifecycle(tmp_path: Any) -> None:
    from skydive_ext.devices.protocol import ControlResult
    from skydive_ext.engine._audit_helpers import build_global_context_block
    from skydive_ext.engine.cli import _build_parser
    from skydive_ext.engine.replan_policy import is_launcher_package, should_block_implicit_relaunch
    from skydive_ext.engine.session_helpers import SessionConfig, parse_involved_apps
    from skydive_ext.engine.session_runner import SessionCoordinator

    assert is_launcher_package("com.android.launcher3") is True
    assert is_launcher_package("com.miui.home") is True
    assert is_launcher_package("com.android.settings") is False
    assert is_launcher_package("com.example.messaging") is False
    assert should_block_implicit_relaunch("com.example.entry", "com.android.settings", explicit_package=False) is True
    assert should_block_implicit_relaunch("com.example.entry", "com.android.launcher3", explicit_package=False) is False
    assert should_block_implicit_relaunch("com.example.entry", "com.example.entry", explicit_package=False) is False
    assert should_block_implicit_relaunch("com.example.entry", "com.android.settings", explicit_package=True) is False
    assert should_block_implicit_relaunch("com.example.entry", "", explicit_package=False) is False

    opened: list[tuple[str, bool]] = []

    class _MultiAppDev:
        platform = "android"
        serial = "emu-multi"
        control_connected = True
        fg = "com.example.entry"

        def get_latest_frame(self) -> None:
            return None

        def get_foreground_app(self) -> dict[str, Any] | None:
            return {"packageName": self.fg} if self.fg else None

        async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
            del schema
            opened.append((package_name, restart))
            self.fg = package_name
            return ControlResult(True)

    dev = _MultiAppDev()
    ex = CompositeMobileExecutor(dev, target_package="com.example.entry", settle_after_action=False)  # type: ignore[arg-type]
    # Collaborating app in foreground: bare relaunch (as produced by parser_ext) must NOT yank back entry_package.
    dev.fg = "com.android.settings"
    blocked = asyncio.run(ex.execute(ActionCommand(verb="relaunch", args={"package": "com.example.entry"}, raw="relaunch"), frame=None))
    assert blocked.ok is False and "anti_yank_back" in str(blocked.error) and opened == []
    # Launcher/home crash surface: implicit relaunch is allowed.
    dev.fg = "com.android.launcher3"
    allowed_home = asyncio.run(ex.execute(ActionCommand(verb="relaunch", args={"package": "com.example.entry"}, raw="relaunch"), frame=None))
    assert allowed_home.ok is True and opened == [("com.example.entry", True)]
    # Explicit package relaunch is allowed even from collaborating app.
    dev.fg = "com.example.chat"
    allowed_exp = asyncio.run(ex.execute(ActionCommand(verb="relaunch", args={"package": "com.example.entry"}, raw='relaunch "com.example.entry"'), frame=None))
    assert allowed_exp.ok is True and opened == [("com.example.entry", True), ("com.example.entry", True)]

    # SessionCoordinator tracks transitions, injects [Foreground changed: A -> B] into forensics/context/audit.
    dev_s = _MultiAppDev()
    dev_s.fg = "com.example.entry"
    coord = SessionCoordinator(
        device=dev_s,  # type: ignore[arg-type]
        cfg=SessionConfig(case_name="multi-app", target_package="", runs_dir=str(tmp_path), pre_open_app=False, involved_apps=("com.example.entry", "com.example.chat")),
    )
    assert coord.entry_package == "" and coord.cfg.pre_open_app is False
    asyncio.run(coord._sync_foreground_state())
    assert coord.app_transitions == ["com.example.entry"] and coord.foreground_events == []
    dev_s.fg = "com.example.chat"
    asyncio.run(coord._sync_foreground_state())
    assert coord.app_transitions == ["com.example.entry", "com.example.chat"]
    assert coord.foreground_events == ["[Foreground changed: com.example.entry -> com.example.chat]"]
    snap = coord.forensics.freeze_stage_boundary(1, dev_s, run_context=coord.run_context)
    assert snap.mobile["run_context"]["foreground_events"] == ["[Foreground changed: com.example.entry -> com.example.chat]"]
    ctx = coord._build_execution_context()
    assert "Foreground package: com.example.chat" in ctx
    assert "App transitions: com.example.entry -> com.example.chat" in ctx
    assert "[Foreground changed: com.example.entry -> com.example.chat]" in ctx
    gblk = build_global_context_block(run_context=coord.run_context, raw_goal="g", stage_outline=[], current_stage_index=1, english=True)
    assert "app_transitions=com.example.entry -> com.example.chat" in gblk

    from skydive_ext.engine._session_ops import build_and_write_run_summary
    from skydive_ext.engine.token_tracker import TokenUsageAccumulator

    coord.run_dir.mkdir(parents=True, exist_ok=True)
    summary = asyncio.run(build_and_write_run_summary(coord, token_tracker=TokenUsageAccumulator(), write_tools=[]))
    assert summary.meta["app_transitions"] == ["com.example.entry", "com.example.chat"]
    assert summary.meta["foreground_package"] == "com.example.chat"
    assert summary.meta["involved_apps"] == ["com.example.entry", "com.example.chat"]
    assert "entry_package" not in summary.meta

    # CLI flags: backward-compatible defaults, --no-pre-open-app, and comma/repeated --involved-apps.
    parser = _build_parser()
    a_def = parser.parse_args(["run", "--goal", "hi"])
    assert a_def.pre_open_app is True and parse_involved_apps(a_def.involved_apps) is None
    a_multi = parser.parse_args(["run", "--goal", "hi", "--no-pre-open-app", "--involved-apps", "com.a, com.b", "--involved-apps", "com.b,com.c"])
    assert a_multi.pre_open_app is False
    assert parse_involved_apps(a_multi.involved_apps) == ("com.a", "com.b", "com.c")
