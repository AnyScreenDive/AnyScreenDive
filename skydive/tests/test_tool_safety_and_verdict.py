"""Pure zero-mock tests for tool safety metadata, write-action latch, alert forwarding, and three-state verdicts."""

from __future__ import annotations

import asyncio

from skydive_agent.types import ActionCommand

from skydive_ext.devices.protocol import ControlResult, DeviceFrame, SystemAlertAware
from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.engine.session_helpers import should_retry_session
from skydive_ext.engine.sidecar_auditor import validate_audit_payload
from skydive_ext.report.schema import AuditResult, RunSummary
from skydive_ext.report.verdict import compute_run_outcome, outcome_to_exit_code
from skydive_ext.tools.protocol import (
    DEFAULT_TOOL_TIMEOUT_MS,
    MAX_TOOL_TIMEOUT_MS,
    ToolResult,
    ToolSpec,
)
from skydive_ext.tools.remote_http_toolkit import (
    WriteActionLatch,
    should_retry_tool,
    tool_http_timeout_s,
)


def test_tool_spec_defaults_and_timeout_clamping() -> None:
    spec = ToolSpec.from_osp({"name": "submit_form", "description": "Submit"})
    assert spec.timeout_ms == DEFAULT_TOOL_TIMEOUT_MS
    assert spec.read_only is False
    assert spec.idempotent is False
    assert tool_http_timeout_s(spec) == 35.0
    assert should_retry_tool(spec) is False

    clamped = ToolSpec.from_osp({"name": "heavy", "timeoutMs": 999_999, "idempotent": True})
    assert clamped.timeout_ms == MAX_TOOL_TIMEOUT_MS
    assert tool_http_timeout_s(clamped) == 245.0
    assert should_retry_tool(clamped) is True

    ro = ToolSpec.from_osp({"name": "inspect", "timeoutMs": 100, "readOnly": True})
    assert ro.timeout_ms == 1_000
    assert should_retry_tool(ro) is True


def test_write_action_latch_prevents_retry_even_for_unknown_or_readonly_mix() -> None:
    latch = WriteActionLatch()
    ro = ToolSpec(name="page_diagnostics", description="", read_only=True)
    rw = ToolSpec(name="delete_item", description="", read_only=False)
    assert latch.record_attempt(ro) is False
    assert should_retry_session(has_write_action=latch.has_write_action) is True
    assert latch.record_attempt(rw) is True
    assert latch.attempted_write_tools == ("delete_item",)
    assert should_retry_session(has_write_action=latch.has_write_action) is False
    # Subsequent read-only calls never unlatch.
    assert latch.record_attempt(ro) is True


def test_three_state_verdict_inconclusive_is_never_passed() -> None:
    assert compute_run_outcome(passed_stages=2, failed_stages=0, inconclusive_stages=1, total_stages=3, explicit_ok=True) == "inconclusive"
    assert compute_run_outcome(passed_stages=1, failed_stages=1, inconclusive_stages=1, total_stages=3) == "fail"
    assert compute_run_outcome(passed_stages=2, failed_stages=0, inconclusive_stages=0, total_stages=2, explicit_ok=True) == "pass"
    assert outcome_to_exit_code("pass") == 0
    assert outcome_to_exit_code("fail") == 1
    assert outcome_to_exit_code("inconclusive") == 1

    aud = validate_audit_payload({"verdict": "impossible", "ok": True, "why": "popup blocked view"})
    assert aud["verdict"] == "inconclusive" and aud["ok"] is False

    res = AuditResult(run_id="r1", stage_index=1, ok=True, verdict="inconclusive", why="missing evidence")
    assert res.ok is False

    summary = RunSummary(
        run_id="r1",
        case_name="c1",
        platform="web",
        ok=True,
        passed=True,
        outcome="inconclusive",
        passed_stages=0,
        total_stages=1,
    )
    assert summary.outcome == "inconclusive"
    assert summary.ok is False
    assert summary.passed is False


class _PlainDevice:
    platform = "desktop"
    serial = "d1"
    active_target_generation = 2
    control_connected = True

    def __init__(self) -> None:
        self._alert = {"text": "Allow camera?", "buttons": ["Allow", "Deny"], "source": "osp"}

    def get_latest_frame(self) -> DeviceFrame | None:
        return DeviceFrame(b"\xff\xd8\xff\xd9", 100, 100, seq=1, meta={"target_generation": 2})

    def consume_observed_alert(self) -> dict[str, object] | None:
        obs, self._alert = self._alert, None
        return obs

    async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
        del nx, ny, hold_ms
        return ControlResult(True)


class _RecordingToolkit:
    app_id = "osp-remote"
    supported_packages = ("*",)
    has_write_action = False

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []

    def list_tools(self) -> list[ToolSpec]:
        return [ToolSpec(name="inspect_system_alert", description="Inspect alert", read_only=True)]

    async def call(self, tool_name: str, args: dict[str, object], device: object = None) -> ToolResult:
        del device
        self.calls.append((tool_name, args))
        return ToolResult(ok=True, summary="alert inspected")

    def prompt_instructions(self) -> str:
        return ""

    async def close(self) -> None:
        return None


def test_composite_executor_forwards_alert_tool_and_guards_generation() -> None:
    dev = _PlainDevice()
    assert not isinstance(dev, SystemAlertAware)
    tk = _RecordingToolkit()
    ex = CompositeMobileExecutor(dev, toolkit=tk, settle_after_action=False)  # type: ignore[arg-type]

    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "inspect_system_alert", "params": {}}, raw="app_tool inspect_system_alert")))
    assert res.ok is True
    assert tk.calls == [("inspect_system_alert", {})]

    stale = asyncio.run(ex.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), expected_target_generation=1))
    assert stale.ok is False and stale.error == "STALE_TARGET_GENERATION"

    ok_tap = asyncio.run(ex.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), expected_target_generation=2))
    assert ok_tap.ok is True
    assert "Allow camera?" in ex.last_action_feedback


def test_ext_runtime_uses_upstream_memory_messages_api(tmp_path: object) -> None:
    from pathlib import Path

    from skydive_agent.config import AppConfig, ContextConfig

    from skydive_ext.engine.runtime_hooks import ExtSkyDiveRuntime

    rt = ExtSkyDiveRuntime(AppConfig(context=ContextConfig(runs_dir=str(Path(str(tmp_path))))))
    rt.memory.append_user("hello", tag="u1")
    msgs = rt.memory.messages()
    assert msgs[0]["role"] == "system"
    assert msgs[1]["role"] == "user"
    assert sum(1 for m in msgs if m["role"] == "system") == 1
