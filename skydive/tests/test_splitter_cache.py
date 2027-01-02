"""Pure zero-mock tests for splitter cache hash folding plugin hints and setupTools."""

from __future__ import annotations

import asyncio
import contextlib
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any

import pytest

from skydive_ext.engine import structured_llm as _sllm
from skydive_ext.engine.session_stages import SessionStageMixin
from skydive_ext.engine.splitter import (
    SplitMeta,
    SplitPlan,
    _format_plugin_splitter_context,
    _normalize_plan,
    bind_setup_tool_args,
    compute_split_cache_key,
)
from skydive_ext.tools.protocol import ToolResult, ToolSpec, validate_tool_args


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


def test_cache_key_folds_default_urls_and_cache_hit_overrides_stale_urls(tmp_path: object) -> None:
    from pathlib import Path

    from skydive_ext.engine.splitter import (
        SPLITTER_SYSTEM_PROMPT,
        _build_splitter_system_prompt,
        _cache_path,
        split_case_intent,
    )

    meta_a = SplitMeta(urls={"URL1": "https://example.org/a", "URL2": "https://example.org/b"})
    meta_b = SplitMeta(urls={"URL1": "https://example.org/new"})
    meta_a_ws = SplitMeta(urls={"URL2": "  https://example.org/b ", "URL1": "https://example.org/a  "})
    k_a = compute_split_cache_key("Check screen", "m", default_meta=meta_a)
    k_b = compute_split_cache_key("Check screen", "m", default_meta=meta_b)
    k_ws = compute_split_cache_key("Check screen", "m", default_meta=meta_a_ws)
    k_none = compute_split_cache_key("Check screen", "m")
    assert k_a != k_b and k_a == k_ws and k_a != k_none

    cached = {
        "meta": {"urls": {"URL1": "https://example.org/old", "URL2": "https://example.org/keep"}},
        "steps": [{"index": 1, "action": "Check screen"}],
    }
    plan = _normalize_plan(cached, meta_b)
    assert plan.meta.urls == {"URL1": "https://example.org/new", "URL2": "https://example.org/keep"}

    cdir = Path(str(tmp_path)) / "split_cache"
    cdir.mkdir(parents=True)
    sys_prompt = _build_splitter_system_prompt(base_prompt=SPLITTER_SYSTEM_PROMPT, platform="", package_name="", app_mode="auto")
    cpath = _cache_path(cdir, "Check screen", "m", system_prompt=sys_prompt, default_meta=meta_b)
    cpath.write_text(json.dumps(cached), encoding="utf-8")
    hit = asyncio.run(
        split_case_intent(
            "Check screen", default_meta=meta_b, base_url="http://127.0.0.1:9/v1", api_key="k", model="m",
            cache_dir=cdir, use_cache=True,
        )
    )
    assert hit.meta.urls == {"URL1": "https://example.org/new", "URL2": "https://example.org/keep"}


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
            {"index": 1, "action": "run custom", "tool_call": {"tool": "switch_env", "args": {"env": "staging"}}},
            {"index": 2, "action": "scroll widget", "tool_call": {"tool": "scroll", "args": {"id": "main"}}},
            {"index": 3, "action": "bad gui", "tool_call": {"tool": "click", "args": {}}},
        ]
    }
    plan = _normalize_plan(raw, None, declared_tools=frozenset({"switch_env", "scroll"}))
    assert plan.steps[0].tool_call == {"tool": "switch_env", "args": {"env": "staging"}}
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


def test_superseded_stages_accepts_int_and_string_identifiers() -> None:
    plan = SplitPlan.model_validate({"superseded_stages": ["S1", 2, "stage 3", "4,5"], "steps": []})
    assert plan.superseded_stages == [1, 2, 3, 4, 5]
    plan2 = _normalize_plan({"superseded_stages": ["2"], "steps": [{"index": 1, "action": "Do"}]}, None)
    assert plan2.superseded_stages == [2]


def test_setup_tools_context_injects_params_and_cache_key_folds_params() -> None:
    spec = ToolSpec(
        name="open_app", description="Open app", is_setup_tool=True,
        params={"type": "object", "properties": {"packageName": {"type": "string"}}, "required": ["packageName"]},
    )
    ctx = _format_plugin_splitter_context(setup_tools=[spec])
    assert "params=" in ctx and "packageName" in ctx and "required" in ctx
    spec2 = ToolSpec(
        name="open_app", description="Open app", is_setup_tool=True,
        params={"type": "object", "properties": {"pkg": {"type": "string"}}, "required": ["pkg"]},
    )
    assert compute_split_cache_key("goal", "m", setup_tools=[spec]) != compute_split_cache_key("goal", "m", setup_tools=[spec2])

    assert validate_tool_args(spec, {}) == ["missing required field 'packageName'"]
    assert validate_tool_args(spec, {"packageName": 123}) == ["field 'packageName' must be a string"]
    assert validate_tool_args(spec, {"packageName": "com.example.app"}) == []


def test_setup_tool_invalid_args_emits_explicit_nonfatal_event() -> None:
    open_spec = ToolSpec(
        name="open_app", description="Open app", is_setup_tool=True,
        params={"type": "object", "properties": {"packageName": {"type": "string"}}, "required": ["packageName"]},
    )
    nav_spec = ToolSpec(name="navigate", description="Nav", is_setup_tool=True, read_only=False, write_action=False)
    calls: list[tuple[str, dict[str, Any]]] = []

    class _Exec:
        async def call_app_tool(self, name: str, args: dict[str, Any]) -> ToolResult:
            calls.append((name, dict(args)))
            return ToolResult(ok=True, summary="ok")

    class _Toolkit:
        def __init__(self, specs: list[ToolSpec]) -> None:
            self.specs = specs

        def list_tools(self) -> list[ToolSpec]:
            return list(self.specs)

    class _Host(SessionStageMixin):
        def __init__(self, specs: list[ToolSpec]) -> None:
            self.executor = _Exec()
            self.active_tk = _Toolkit(specs)
            self.cfg = SimpleNamespace(skip_setup_tools=())
            self.plan = SplitPlan()
            self.executed_setup_tools: list[dict[str, Any]] = []
            self.had_mutating_setup = False
            self.forensics = SimpleNamespace(notify_stage_mutation=lambda: None)
            self.base_run_meta: dict[str, Any] = {}
            self.active_auditor = None
            self.active_reporter = None
            self.run_id = "r_test"
            self.current_stage_idx = 0
            self.checkpoints: list[tuple[str, dict[str, Any]]] = []

        def _emit_checkpoint(self, stage_index: int, label: str, **kw: Any) -> None:
            del stage_index
            self.checkpoints.append((label, dict(kw.get("data") or {})))

    host = _Host([open_spec, nav_spec])
    err = asyncio.run(host._run_setup_tools([{"tool": "open_app", "args": {"package": "com.example.app"}}]))
    assert err is None and calls == []
    assert host.had_mutating_setup is False
    assert host.executed_setup_tools[0]["ok"] is False and host.executed_setup_tools[0]["error"] == "invalid_arguments"
    assert host.base_run_meta["setup_tool_failures"][0]["tool"] == "open_app"
    assert any(label == "setup_tool_failed" for label, _ in host.checkpoints)

    host2 = _Host([nav_spec])
    err2 = asyncio.run(host2._run_setup_tools([{"tool": "navigate", "args": {}}]))
    assert err2 is None and host2.had_mutating_setup is False and calls == [("navigate", {})]


def test_structured_llm_transient_retry_and_structured_error_metadata() -> None:
    state = {"mode": "retry_once", "hits": 0, "sleep": 0.0}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            if state["sleep"] > 0:
                time.sleep(state["sleep"])
            if state["mode"] == "retry_once" and state["hits"] == 1:
                raw = b'{"error":"temporary"}'
                self.send_response(503)
            elif state["mode"] == "always_503":
                raw = b'{"error":"unavailable"}'
                self.send_response(503)
            else:
                raw = json.dumps({
                    "choices": [{"message": {"content": '{"ok": true}'}}],
                    "usage": {"prompt_tokens": 4, "completion_tokens": 2},
                }).encode()
                self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    try:
        res = asyncio.run(_sllm.call_structured_json_with_repair(
            base_messages=[{"role": "user", "content": "Return JSON"}],
            validator=lambda obj: obj, base_url=base, api_key="k", model="m",
            max_repair_rounds=0, timeout_s=5.0,
        ))
        assert res.value == {"ok": True} and state["hits"] == 2

        state.update({"mode": "always_503", "hits": 0})
        with pytest.raises(_sllm.StructuredLLMError) as exc_info:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}],
                validator=lambda obj: obj, base_url=base, api_key="k", model="m",
                max_repair_rounds=0, timeout_s=5.0, http_transient_retries=2,
            ))
        err = exc_info.value
        assert err.error_code == "LLM_HTTP_503" and err.retryable is True and err.attempts == 3
        assert err.elapsed_ms > 0 and err.to_meta()["error_code"] == "LLM_HTTP_503"

        state.update({"mode": "ok", "hits": 0, "sleep": 0.6})
        t0 = time.monotonic()
        with pytest.raises(_sllm.StructuredLLMError) as exc_wall:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}],
                validator=lambda obj: obj, base_url=base, api_key="k", model="m",
                max_repair_rounds=0, timeout_s=5.0, wall_timeout_s=0.15, http_transient_retries=2,
            ))
        assert exc_wall.value.error_code == "LLM_TIMEOUT" and exc_wall.value.retryable is True
        assert (time.monotonic() - t0) < 1.5
    finally:
        srv.shutdown()
        srv.server_close()


def test_wall_budget_helpers_clamp_to_remaining_deadline() -> None:
    from skydive_ext.engine import _wall_budget as _wb

    now = 100.0
    assert _wb.remaining_wall_s(None, now=now) is None
    assert _wb.remaining_wall_s(now + 5.0, now=now) == 5.0
    assert _wb.resolve_call_timeout(45.0, now + 10.0, now=now) == 10.0
    assert _wb.resolve_call_timeout(45.0, now + 0.8, now=now) == pytest.approx(0.8)
    assert _wb.resolve_call_timeout(45.0, now + 0.6, now=now) == pytest.approx(0.6)
    assert _wb.resolve_call_timeout(0.2, now + 10.0, now=now) == 0.2
    assert _wb.resolve_call_timeout(45.0, now + 0.4, now=now) is None
    assert _wb.budget_exhausted(now + 0.5, now=now) is True
    assert _wb.budget_exhausted(now + 1.0, now=now) is False


def test_normalize_plan_resolves_declared_url_tool_aliases() -> None:
    nav = ToolSpec(name="navigate", description="Navigate", is_setup_tool=True, meta_arg_bindings={"url": "target_url"})
    raw = {
        "meta": {"urls": {"URL1": "https://example.org/"}},
        "setup_tools": [{"tool": "open_url", "args": {"url": "URL1"}}],
        "steps": [{"index": 1, "action": "Open page", "tool_call": {"tool": "open_url", "args": {"url": "URL1"}}}],
    }
    plan = _normalize_plan(
        raw, None, allowed_setup_tools=frozenset({"navigate"}), declared_tools=frozenset({"navigate"}),
        setup_tool_specs=[nav], declared_tool_specs=[nav],
    )
    assert plan.setup_tools == [{"tool": "navigate", "args": {"url": "URL1"}}]
    assert plan.steps[0].tool_call == {"tool": "navigate", "args": {"url": "URL1"}}

    goto = ToolSpec(name="goto_page", description="Go", is_setup_tool=True, meta_arg_bindings={"dest": "target_url"})
    plan2 = _normalize_plan(
        {
            "setup_tools": [{"tool": "open_url", "args": {"url": "URL1"}}],
            "steps": [{"index": 1, "action": "Go", "tool_call": {"tool": "open_url", "args": {"url": "URL1"}}}],
        },
        None, allowed_setup_tools=frozenset({"goto_page"}), declared_tools=frozenset({"goto_page"}),
        setup_tool_specs=[goto], declared_tool_specs=[goto],
    )
    assert plan2.setup_tools == [{"tool": "goto_page", "args": {"dest": "URL1"}}]
    assert plan2.steps[0].tool_call == {"tool": "goto_page", "args": {"dest": "URL1"}}

    open_spec = ToolSpec(name="open_url", description="Open", is_setup_tool=True)
    plan3 = _normalize_plan(
        {
            "setup_tools": [{"tool": "navigate", "args": {"url": "URL1"}}],
            "steps": [{"index": 1, "action": "Open", "tool_call": {"tool": "navigate", "args": {"url": "URL1"}}}],
        },
        None, allowed_setup_tools=frozenset({"open_url"}), declared_tools=frozenset({"open_url"}),
        setup_tool_specs=[open_spec], declared_tool_specs=[open_spec],
    )
    assert plan3.setup_tools == [{"tool": "open_url", "args": {"url": "URL1"}}]
    assert plan3.steps[0].tool_call == {"tool": "open_url", "args": {"url": "URL1"}}


def test_structured_llm_shared_deadline_clamps_repairs_and_tags_budget_exhausted() -> None:
    state = {"hits": 0, "sleep": 0.0, "body": '{"bad": true}'}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            if state["sleep"] > 0:
                time.sleep(state["sleep"])
            raw = json.dumps({"choices": [{"message": {"content": state["body"]}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    def _validator(obj: dict[str, Any]) -> dict[str, Any]:
        if obj.get("ok") is not True:
            raise ValueError("missing ok")
        return obj

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    try:
        # Repair rounds share ONE deadline: after the first slow invalid attempt the next round is aborted.
        state.update({"hits": 0, "sleep": 0.5, "body": '{"bad": true}'})
        t0 = time.monotonic()
        with pytest.raises(_sllm.StructuredLLMError) as exc_repair:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}], validator=_validator,
                base_url=base, api_key="k", model="m", max_repair_rounds=5, timeout_s=5.0,
                deadline_monotonic=time.monotonic() + 0.9, http_transient_retries=0,
            ))
        assert exc_repair.value.error_code == _sllm.BUDGET_EXHAUSTED and exc_repair.value.retryable is False
        assert state["hits"] == 1 and (time.monotonic() - t0) < 1.2

        # Remaining <= 0.5s aborts before starting a doomed call.
        state.update({"hits": 0, "sleep": 0.0, "body": '{"ok": true}'})
        with pytest.raises(_sllm.StructuredLLMError) as exc_immediate:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}], validator=_validator,
                base_url=base, api_key="k", model="m", max_repair_rounds=0, timeout_s=5.0,
                deadline_monotonic=time.monotonic() + 0.2, http_transient_retries=0,
            ))
        assert exc_immediate.value.error_code == _sllm.BUDGET_EXHAUSTED and state["hits"] == 0

        # Per-attempt timeout is clamped to remaining budget (not the configured 5s).
        state.update({"hits": 0, "sleep": 1.5, "body": '{"ok": true}'})
        t0 = time.monotonic()
        with pytest.raises(_sllm.StructuredLLMError) as exc_clamp:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}], validator=_validator,
                base_url=base, api_key="k", model="m", max_repair_rounds=0, timeout_s=5.0,
                deadline_monotonic=time.monotonic() + 0.7, http_transient_retries=0,
            ))
        assert exc_clamp.value.error_code == _sllm.BUDGET_EXHAUSTED and exc_clamp.value.retryable is False
        assert state["hits"] == 1 and (time.monotonic() - t0) < 1.3

        # Without a shared run deadline, legacy wall_timeout_s still reports upstream LLM_TIMEOUT (retryable).
        state.update({"hits": 0, "sleep": 0.4, "body": '{"ok": true}'})
        with pytest.raises(_sllm.StructuredLLMError) as exc_legacy:
            asyncio.run(_sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}], validator=_validator,
                base_url=base, api_key="k", model="m", max_repair_rounds=0, timeout_s=5.0,
                wall_timeout_s=0.15, http_transient_retries=0,
            ))
        assert exc_legacy.value.error_code == "LLM_TIMEOUT" and exc_legacy.value.retryable is True
    finally:
        srv.shutdown()
        srv.server_close()


def test_initial_splitter_emits_progress_and_summary_metadata() -> None:
    from skydive_ext.engine.session_helpers import summarize_split_progress
    from skydive_ext.engine.splitter import split_case_intent

    state = {"hits": 0}

    class _RepairHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            if state["hits"] == 1:
                content = '{"steps": []}'
            else:
                content = json.dumps({"steps": [{"index": 1, "action": "Open home", "assert": ""}]})
            raw = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _RepairHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    events: list[tuple[int, dict[str, Any]]] = []
    try:
        plan = asyncio.run(split_case_intent(
            "Open home screen", base_url=base, api_key="k", model="m-split", use_cache=False,
            on_progress=lambda ev: events.append((1, dict(ev))),
        ))
    finally:
        srv.shutdown()
        srv.server_close()

    assert len(plan.steps) == 1 and state["hits"] == 2
    kinds = [ev["kind"] for _, ev in events]
    assert kinds == ["attempt_start", "repair_retry", "attempt_start", "succeeded"]
    assert events[1][1].get("error")
    summary = summarize_split_progress(events)
    assert summary["attempts"] == 2 and summary["repairs"] == 1
    assert summary["model"] == "m-split" and summary["stages"] == 1
    assert summary["elapsed_ms"] >= 0.0 and summary.get("error")


def test_splitter_no_keyword_gate_defaults_thinking_none_and_replan_strips_meta() -> None:
    from skydive_ext.engine.plan_validation import plan_hint, validate_plan_structure
    from skydive_ext.engine.session_runner import SessionConfig, SessionCoordinator
    from skydive_ext.engine.splitter import SplitStep, split_case_intent

    long_goal = "若弹窗出现则点击确认并填写金额 123.45 元，" + "完成后续界面核验。" * 25
    assert len(long_goal) >= 180
    assert plan_hint(long_goal) == ""
    assert validate_plan_structure(SplitPlan(steps=[])) != []
    assert validate_plan_structure(SplitPlan(steps=[SplitStep(index=1, action="Tap")])) == []

    captured: list[dict[str, Any]] = []

    class _SplitHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            ln = int(self.headers.get("Content-Length") or "0")
            captured.append(json.loads(self.rfile.read(ln).decode("utf-8")))
            raw = json.dumps({"choices": [{"message": {"content": json.dumps({"steps": [{"index": 1, "action": "Proceed", "assert_spec": ""}]})}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SplitHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        plan = asyncio.run(split_case_intent(
            long_goal, base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1",
            api_key="k", model="deepseek-chat", dialect="deepseek", chunk_steps=True, use_cache=False,
        ))
    finally:
        srv.shutdown()
        srv.server_close()
    assert len(captured) == 1 and len(plan.steps) == 1
    assert captured[0].get("reasoning_effort") in (None, "none")

    emitted: list[Any] = []
    coord = SessionCoordinator.__new__(SessionCoordinator)
    coord.run_id, coord.model, coord.started_at_ms = "r1", "m1", 1
    coord.run_has_write_action = False
    coord.cfg = SessionConfig(case_name="c")
    coord.device = type("D", (), {"platform": "web", "serial": "s"})()
    coord.plan = SplitPlan()
    coord.base_run_meta = {"splitter": {"elapsed_ms": 1234.0}, "env": "t"}
    coord.active_reporter = type("R", (), {"emit_event": lambda _self, ev: emitted.append(ev)})()
    coord._emit_plan([SplitStep(index=1, action="init")])
    coord._emit_plan([SplitStep(index=2, action="retry")], replan_attempt=1)
    assert "splitter" in emitted[0].meta and "splitter" not in emitted[1].meta and emitted[1].meta["replan_attempt"] == 1


def test_splitter_22s_default_and_bounded_timeout_retry_with_deadline_clipping() -> None:
    import inspect

    from skydive_ext.engine import session_helpers as _sh
    from skydive_ext.engine._session_ops import build_replan_kwargs
    from skydive_ext.engine.splitter import (
        DEFAULT_SPLITTER_HTTP_TRANSIENT_RETRIES,
        DEFAULT_SPLITTER_TIMEOUT_S,
        SplitStep,
        _call_splitter_with_repair,
        _normalize_plan,
        replan_case_intent,
        split_case_intent,
    )
    from skydive_ext.report.schema import StageOutcome

    assert DEFAULT_SPLITTER_TIMEOUT_S == 22.0 and DEFAULT_SPLITTER_HTTP_TRANSIENT_RETRIES == 2
    assert _sh.SPLITTER_MAX_WALL_CAP_S == 78.0 and _sh.splitter_budget_cap_s(240.0, 240.0) == 78.0 and _sh.splitter_budget_cap_s(120.0, 120.0) == 42.0
    assert _sh.splitter_budget_cap_s(35.0, 35.0) == 12.25 and _sh.splitter_budget_cap_s(35.0, 10.0) == 10.0 and _sh.splitter_budget_cap_s(20.0, 20.0) == 7.0
    for fn in (split_case_intent, replan_case_intent, _call_splitter_with_repair):
        sig = inspect.signature(fn)
        assert sig.parameters["timeout_s"].default == 22.0
        assert sig.parameters["http_transient_retries"].default == 2

    clean_meta = _normalize_plan(
        {"meta": {"urls": {"": 0, "u0": None, "u1": False, "u2": "", "URL1": " https://a.example/x "}}, "steps": [{"index": 1, "action": "Open"}]},
        None,
    )
    assert clean_meta.meta.urls == {"URL1": "https://a.example/x"}
    with pytest.raises(ValueError, match="urls"):
        _normalize_plan({"meta": {"urls": ["bad"]}, "steps": [{"index": 1, "action": "Open"}]}, None)

    coord_stub = SimpleNamespace(
        _wall_deadline=lambda: time.monotonic() + 120.0,
        _strong_endpoint=lambda: ("http://127.0.0.1:9/v1", "k", "m", "deepseek"),
        plan=SplitPlan(raw_goal="Check page"),
        _build_execution_context=lambda extra_note="": extra_note,
        cfg=SimpleNamespace(provider="", slot_id=None, stateful_kv=False, chunk_steps=False, target_package="", app_mode="auto", thinking_level=None),
        _registry=None, active_tk=None, _replan_fn=None, active_reporter=None,
        device=SimpleNamespace(platform="web"),
    )
    rkw, _ = build_replan_kwargs(
        coord_stub, SplitStep(index=1, action="Check"),
        StageOutcome(run_id="r", stage_index=1, goal="Check", status="fail", steps=1), "retry",
    )
    assert rkw["timeout_s"] == 22.0

    state: dict[str, Any] = {"hits": 0, "hang_hits": {1}, "http503_hits": set(), "sleep": 0.45, "bodies": [], "raw_content": None}

    class _TimeoutRetryHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            raw_req = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["bodies"].append(json.loads(raw_req.decode("utf-8")))
            state["hits"] += 1
            if state["hits"] in state["http503_hits"]:
                raw = b'{"error":"busy"}'
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            if state["hits"] in state["hang_hits"]:
                time.sleep(state["sleep"])
            content = state["raw_content"] if state["raw_content"] is not None else json.dumps(
                {"steps": [{"index": 1, "action": "Open home", "assert_spec": ""}]}
            )
            raw = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _TimeoutRetryHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    try:
        # Non-thinking split/replan tighten max_tokens to 2560 (4096 chunked); HTTP 503 emits transient_retry event.
        progress_503: list[tuple[int, dict[str, Any]]] = []
        state.update({"hits": 0, "hang_hits": set(), "http503_hits": {1}, "sleep": 0.0, "bodies": [], "raw_content": None})
        asyncio.run(split_case_intent(
            "Open home", base_url=base, api_key="k", model="m", use_cache=False,
            on_progress=lambda ev: progress_503.append((1, ev)),
        ))
        assert state["bodies"][0]["max_tokens"] == 2560 and state["hits"] == 2
        tr_503 = [ev for _, ev in progress_503 if ev["kind"] == "transient_retry"]
        assert len(tr_503) == 1 and tr_503[0]["attempt"] == 1 and "503" in tr_503[0]["error"]
        assert _sh.summarize_split_progress(progress_503)["transient_retries"] == 1

        state.update({"hits": 0, "hang_hits": set(), "http503_hits": set(), "bodies": []})
        asyncio.run(replan_case_intent(
            "Open home", replan_reason="stuck", base_url=base, api_key="k", model="m", chunk_steps=True,
        ))
        assert state["bodies"][0]["max_tokens"] == 4096

        # Attempt 1 times out at timeout_s=0.18 with high reasoning; retry #2 downgrades to low, emits transient_retry, and recovers.
        progress_to_ok: list[dict[str, Any]] = []
        state.update({"hits": 0, "hang_hits": {1}, "http503_hits": set(), "sleep": 0.45, "bodies": [], "raw_content": None})
        plan = asyncio.run(split_case_intent(
            "Open home", base_url=base, api_key="k", model="gemini-2.5-pro", use_cache=False,
            timeout_s=0.18, max_repair_rounds=0, thinking_level="high", on_progress=progress_to_ok.append,
        ))
        assert len(plan.steps) == 1 and state["hits"] == 2
        assert state["bodies"][0]["reasoning_effort"] == "high" and state["bodies"][0]["max_tokens"] == 16384
        assert state["bodies"][1]["reasoning_effort"] == "low"
        assert any(e["kind"] == "transient_retry" and e["elapsed_ms"] > 0 for e in progress_to_ok)

        # Pure payload downgrade covers OpenAI/DeepSeek/Anthropic/Qwen4 thinking extensions.
        assert _sllm.downgrade_payload_reasoning({"reasoning_effort": "xhigh", "thinking": {"type": "enabled", "budget_tokens": 2048}}) == {
            "reasoning_effort": "low", "temperature": 0.0,
        }
        assert _sllm.downgrade_payload_reasoning({"chat_template_kwargs": {"enable_thinking": True}})["chat_template_kwargs"]["enable_thinking"] is False

        # Round-0 HTTP timeout reports first-round failure (never fake "已自修复 5 次"); real repair failure reports actual rounds.
        progress_timeout: list[dict[str, Any]] = []
        state.update({"hits": 0, "hang_hits": {1, 2, 3}, "http503_hits": set(), "sleep": 0.45, "bodies": [], "raw_content": None})
        with pytest.raises(_sllm.StructuredLLMError) as exc_both:
            asyncio.run(split_case_intent(
                "Open home", base_url=base, api_key="k", model="m", use_cache=False,
                timeout_s=0.18, max_repair_rounds=5, on_progress=progress_timeout.append,
            ))
        assert exc_both.value.error_code == "LLM_TIMEOUT" and exc_both.value.attempts == 3 and state["hits"] == 3
        failed_to = [e for e in progress_timeout if e["kind"] == "failed"]
        assert failed_to and "首轮拆解任务请求失败" in failed_to[-1]["message"] and "第 3 次尝试" in failed_to[-1]["message"] and "已自修复 5 次" not in failed_to[-1]["message"]
        assert len([e for e in progress_timeout if e["kind"] == "transient_retry"]) == 2

        progress_repair: list[dict[str, Any]] = []
        state.update({"hits": 0, "hang_hits": set(), "http503_hits": set(), "sleep": 0.0, "bodies": [], "raw_content": "not json"})
        with pytest.raises(ValueError):
            asyncio.run(split_case_intent(
                "Open home", base_url=base, api_key="k", model="m", use_cache=False,
                timeout_s=1.0, max_repair_rounds=1, on_progress=progress_repair.append,
            ))
        failed_rep = [e for e in progress_repair if e["kind"] == "failed"]
        assert failed_rep and "已格式自修复 1 次" in failed_rep[-1]["message"]
        state["raw_content"] = None

        # With shared deadline leaving ample room, transient timeout still retries and recovers.
        state.update({"hits": 0, "hang_hits": {1}, "sleep": 0.45})
        plan_dl = asyncio.run(split_case_intent(
            "Open home", base_url=base, api_key="k", model="m", use_cache=False,
            timeout_s=0.18, max_repair_rounds=0, deadline_monotonic=time.monotonic() + 2.5,
        ))
        assert len(plan_dl.steps) == 1 and state["hits"] == 2

        # Tight shared deadline: after attempt 1 times out, remaining <= 0.5s stops retry with BUDGET_EXHAUSTED.
        state.update({"hits": 0, "hang_hits": {1, 2}, "sleep": 0.6})
        t0 = time.monotonic()
        with pytest.raises(_sllm.StructuredLLMError) as exc_clip:
            asyncio.run(split_case_intent(
                "Open home", base_url=base, api_key="k", model="m", use_cache=False,
                timeout_s=0.25, max_repair_rounds=0, deadline_monotonic=time.monotonic() + 0.65,
            ))
        assert exc_clip.value.error_code == _sllm.BUDGET_EXHAUSTED and exc_clip.value.retryable is False
        assert state["hits"] == 1 and (time.monotonic() - t0) < 0.8
    finally:
        srv.shutdown()
        srv.server_close()


def test_plan_schema_subfields_short_chunking_and_atomic_cache(tmp_path: Any) -> None:
    from skydive_ext.engine.splitter import (
        _PLAN_JSON_SCHEMA,
        SPLITTER_CHUNK_ADDENDUM,
        split_case_intent,
    )

    for field in ("sub_actions", "sub_assertions", "sub_assertion_anchors"):
        assert f'"{field}"' in _PLAN_JSON_SCHEMA
    captured_sys: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or "0")).decode())
            captured_sys.append(str(body["messages"][0]["content"]))
            raw = json.dumps({"choices": [{"message": {"content": json.dumps({
                "steps": [{"index": 1, "action": "Check table", "sub_actions": ["Open"], "sub_assertions": ["Visible"], "sub_assertion_anchors": [1]}]
            })}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    cdir = tmp_path / "atomic_cache"
    try:
        plan = asyncio.run(split_case_intent(
            "Open table and check", base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1",
            api_key="k", model="m", chunk_steps=True, use_cache=True, cache_dir=cdir,
        ))
    finally:
        srv.shutdown()
        srv.server_close()
    assert SPLITTER_CHUNK_ADDENDUM.strip() in captured_sys[0]
    assert plan.steps[0].sub_actions == ["Open"] and plan.steps[0].sub_assertion_anchors == [1]
    files = list(cdir.iterdir())
    assert len(files) == 1 and files[0].suffix == ".json" and json.loads(files[0].read_text(encoding="utf-8"))["steps"]

    from skydive_ext.engine.plan_validation import validate_plan_structure
    from skydive_ext.engine.profiles.deepseek import DEEPSEEK_PROFILE
    from skydive_ext.engine.splitter import _normalize_plan

    assert '"sub_assertion_anchors": [1]' in _PLAN_JSON_SCHEMA
    clean = _normalize_plan(
        {"steps": [{
            "index": 1, "action": "Check table",
            "sub_actions": ["Open"], "sub_assertions": ["Visible"],
            "sub_assertion_anchors": ["Visible"],
        }]},
        None,
    )
    assert clean.steps[0].sub_assertions == ["Visible"] and clean.steps[0].sub_assertion_anchors == []
    clean_no_sub = _normalize_plan({"steps": [{"index": 1, "action": "Tap", "sub_assertion_anchors": ["bad"]}]}, None)
    assert clean_no_sub.steps[0].sub_assertion_anchors == []
    clean_no_sub.steps[0].sub_assertion_anchors = ["bad"]  # type: ignore[list-item]
    assert validate_plan_structure(clean_no_sub) == [] and clean_no_sub.steps[0].sub_assertion_anchors == []
    assert DEEPSEEK_PROFILE.build_reflect_extras() == DEEPSEEK_PROFILE.build_fast_extras()
