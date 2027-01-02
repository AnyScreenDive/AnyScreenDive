"""Pure tests for EventReporter, run-card contract, secret masking, and truncated JSONL recovery."""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from PIL import Image
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.engine.cross_stage_ledger import CrossStageLedger
from skydive_ext.engine.session_stages import SessionStageMixin
from skydive_ext.engine.sidecar_auditor import SidecarAuditor, dedup_frames_by_sha1
from skydive_ext.engine.splitter import split_case_intent
from skydive_ext.engine.temporal_audit import sample_timeline_frames
from skydive_ext.engine.token_tracker import ACTIVE_TOKEN_TRACKER, TokenUsageAccumulator
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.run_loader import build_run_card, read_jsonl_events
from skydive_ext.report.schema import AuditResult, RunSummary, StageOutcome, TickEvent, ToolEvent
from skydive_ext.report.verdict import resolve_failure_kind, resolve_verification_state


def _jpeg_bytes(color: tuple[int, int, int] = (20, 120, 200), size: tuple[int, int] = (16, 16)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="JPEG")
    return buf.getvalue()


def test_report_artifacts_inconclusive_contract_and_secret_masking(tmp_path: Path) -> None:
    rep = EventReporter("run_test", tmp_path)
    rep.emit_tool(ToolEvent(
        run_id="run_test",
        stage_index=1,
        tool_name="login",
        args={"password": "super-secret-password", "note": "Bearer abcdefghijklmnop"},
        summary="done",
    ))
    aud = AuditResult(run_id="run_test", stage_index=1, ok=False, verdict="inconclusive", why="view obscured")
    st = StageOutcome(run_id="run_test", stage_index=1, goal="Check page", status="pass", steps=2, audit=aud)
    summary = RunSummary(
        run_id="run_test",
        case_name="example_case",
        platform="web",
        ok=True,
        passed_stages=1,
        total_stages=1,
        total_steps=2,
        stages=[st],
        meta={
            "token_usage": {"input": 100, "output": 20, "cached": 10, "calls": 2},
            "total_tokens": 130,
            "cookie_warnings": ["SameSite omitted"],
            "api_key": "must-be-masked",
        },
    )
    rep.write_final(summary)

    persisted_summary = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert persisted_summary["meta"]["token_usage"] == {"input": 100, "output": 20, "cached": 10, "calls": 2}
    assert persisted_summary["meta"]["total_tokens"] == 130
    assert persisted_summary["meta"]["cookie_warnings"] == ["SameSite omitted"]
    assert persisted_summary["meta"]["api_key"] == "***"
    assert "must-be-masked" not in (tmp_path / "summary.json").read_text(encoding="utf-8")

    raw_events = (tmp_path / "events.jsonl").read_text(encoding="utf-8")
    assert "super-secret-password" not in raw_events
    assert "abcdefghijklmnop" not in raw_events
    assert (tmp_path / "digest.txt").is_file()
    assert (tmp_path / "report.html").is_file()
    assert (tmp_path / "agent-manifest.json").is_file()

    card = build_run_card(tmp_path)
    assert card.status == "inconclusive"
    assert card.outcome == "inconclusive"
    assert card.passed is False
    html_text = (tmp_path / "report.html").read_text(encoding="utf-8")
    assert "skydive report" in html_text.lower()
    assert "anyscreendive-agent-entry" in html_text


def test_read_jsonl_tolerates_truncated_tail(tmp_path: Path) -> None:
    p = tmp_path / "events.jsonl"
    p.write_text(json.dumps({"event_type": "tick", "stage_index": 1}) + '\n{"event_type":"trun', encoding="utf-8")
    rows = read_jsonl_events(p)
    assert len(rows) == 1 and rows[0]["event_type"] == "tick"


def test_timeline_url_recording_sha1_dedup_and_url_aware_sampling() -> None:
    class _Host(SessionStageMixin):
        def __init__(self) -> None:
            self.device = SimpleNamespace(current_url="https://example.org/a")
            self.stage_timeline: list[dict[str, Any]] = []
            self.stage_seen_sigs: set[str] = set()
            self.stage_visited_urls: list[str] = []

        def _enc(self, frame: Any, **_: Any) -> Any:
            return frame

    host = _Host()
    j1, j2 = _jpeg_bytes((10, 20, 30)), _jpeg_bytes((200, 30, 40))
    f1 = ScreenFrame(j1, 16, 16, seq=1, ts=1.0, mime_type="image/jpeg")
    f2 = ScreenFrame(j1, 16, 16, seq=2, ts=2.0, mime_type="image/jpeg")
    f3 = ScreenFrame(j2, 16, 16, seq=3, ts=3.0, mime_type="image/jpeg")
    assert host._record_timeline_frame(f1, "frames/a1.jpg", 100.0, action="click") is True
    host.device.current_url = "https://example.org/b"
    assert host._record_timeline_frame(f2, "frames/b1.jpg", 200.0, action="click") is False
    assert host.stage_timeline[0]["url"] == "https://example.org/a"
    assert host.stage_timeline[0]["urls"] == ["https://example.org/a", "https://example.org/b"]
    assert host._record_timeline_frame(f3, "frames/b2.jpg", 300.0, action="click") is True
    assert host._record_timeline_frame(f3, "frames/ckpt_settled.jpg", 400.0, action="stage_settled") is False
    assert len(host.stage_timeline) == 2
    assert host.stage_timeline[-1]["frame_path"] == "frames/ckpt_settled.jpg"
    assert host.stage_timeline[-1]["action"] == "stage_settled"

    fa = ScreenFrame(_jpeg_bytes((1, 1, 1)), 16, 16, seq=1, ts=1.0, mime_type="image/jpeg")
    fb = ScreenFrame(_jpeg_bytes((2, 2, 2)), 16, 16, seq=2, ts=2.0, mime_type="image/jpeg")
    fa2 = ScreenFrame(_jpeg_bytes((1, 1, 1)), 16, 16, seq=3, ts=3.0, mime_type="image/jpeg")
    kept, labels = dedup_frames_by_sha1([fa, fb, fa2], ["A1", "B", "A2"])
    assert [f.seq for f in kept] == [2, 3] and labels == ["B", "A2"]
    kept_only, labels_none = dedup_frames_by_sha1([fa, fb, fa2], None)
    assert [f.seq for f in kept_only] == [2, 3] and labels_none is None

    colors = [(20, 20, 20), (220, 20, 20), (20, 220, 20), (20, 20, 220),
              (220, 220, 20), (220, 20, 220), (20, 220, 220), (200, 200, 200)]
    urls = ["A", "A", "B", "B", "C", "C", "D", "D"]
    tl = []
    for i, (col, url) in enumerate(zip(colors, urls, strict=False)):
        fr = DeviceFrame(_jpeg_bytes(col), 16, 16, seq=i + 1, ts=float(i + 1))
        tl.append({"frame": fr, "url": url, "action": "click"})
    selected = sample_timeline_frames(tl, max_frames=4)
    assert {e["url"] for e in selected} == {"A", "B", "C", "D"}


def test_audit_and_splitter_llm_calls_record_usage_prompts_and_dedup_frames(tmp_path: Path) -> None:
    state = {"audit_bodies": []}

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode())
            sys_msg = str((body.get("messages") or [{}])[0].get("content") or "")
            if "动作/断言分离器" in sys_msg or "Splitter" in sys_msg:
                content = json.dumps({"meta": {}, "setup_tools": [], "steps": [{"index": 1, "action": "Check", "assert_spec": "ok"}]})
            else:
                state["audit_bodies"].append(body)
                content = json.dumps({"ok": True, "verdict": "pass", "why": "visible ok", "observed": "screen shows ok"})
            raw = json.dumps({
                "choices": [{"message": {"content": content}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "cached_tokens": 2},
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _run() -> None:
        tracker = TokenUsageAccumulator()
        prompts_seen: list[str] = []
        tok = ACTIVE_TOKEN_TRACKER.set(tracker)
        try:
            plan = await split_case_intent(
                "Check screen", base_url=base, api_key="k", model="m", use_cache=False,
                on_prompt=lambda name, content: prompts_seen.append(name),
            )
            assert plan.steps[0].action == "Check"
            assert "splitter_system" in prompts_seen and "splitter_user" in prompts_seen
            assert tracker.calls == 1 and tracker.input_tokens == 8 and tracker.cached_tokens == 2
        finally:
            ACTIVE_TOKEN_TRACKER.reset(tok)

        run_dir = tmp_path / "run_audit"
        rep = EventReporter("run_audit", run_dir)
        auditor = SidecarAuditor(
            base_url=base, api_key="k", model="m", reporter=rep, run_dir=run_dir, transient_retries=0,
        )
        frame = ScreenFrame(_jpeg_bytes(), 16, 16, seq=1, ts=time.time(), mime_type="image/jpeg")
        audit_tracker = TokenUsageAccumulator()
        tok2 = ACTIVE_TOKEN_TRACKER.set(audit_tracker)
        try:
            auditor.enqueue(
                stage_index=1, action="Check", assert_spec="Screen shows ok", frame=frame,
                context_frames=[frame], frame_paths=["frames/a.jpg"],
            )
            results = await auditor.drain()
        finally:
            ACTIVE_TOKEN_TRACKER.reset(tok2)
            await auditor.aclose()
        assert len(results) == 1 and results[0].verdict == "pass"
        usage = results[0].meta["usage"]
        assert usage["calls"] == 1 and usage["usage"]["prompt_tokens"] == 10
        assert audit_tracker.calls == 1 and audit_tracker.input_tokens == 8
        prompts = json.loads((run_dir / "prompts.json").read_text(encoding="utf-8"))
        names = {p["name"] for p in prompts}
        assert "audit_S1_tier1_prompt" in names and "audit_S1_tier1_system" in names
        audit_content = state["audit_bodies"][-1]["messages"][1]["content"]
        assert sum(1 for block in audit_content if isinstance(block, dict) and block.get("type") == "image_url") == 1

    try:
        asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()


def test_ledger_fact_verified_and_observed_frame_paths() -> None:
    from PIL import ImageDraw

    from skydive_ext.engine.cross_stage_ledger import parse_ledger_extracts

    def _frame(color: tuple[int, int, int], *, damaged: bool, seq: int) -> ScreenFrame:
        im = Image.new("RGB", (662, 400), color)
        draw = ImageDraw.Draw(im)
        if damaged:
            draw.rectangle((30, 360, 630, 390), fill=(30, 30, 30))
        else:
            for y in range(40, 350, 50):
                draw.rectangle((30, y, 620, y + 14), fill=(40, 40, 40))
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=70)
        return ScreenFrame(buf.getvalue(), im.width, im.height, seq=seq, ts=time.time(), mime_type="image/jpeg")

    good = _frame((245, 245, 245), damaged=False, seq=1)
    blank = _frame((245, 245, 245), damaged=True, seq=2)
    kps = [
        {
            "point": "friend total is 101", "ok": True, "evidence": "bottom shows 101 friends",
            "observed": "101 friends", "frame_index": 1, "frame_path": "frames/good.jpg",
        },
        {
            "point": "friend total is 19", "ok": False, "evidence": "19 is wrong; actual is 101",
            "observed": "101 friends", "frame_index": 2, "frame_path": "frames/blank.jpg",
        },
    ]
    parsed = {
        "ok": False, "verdict": "fail", "why": "101 correct; 19 wrong", "observed": "101 friends",
        "key_points_checked": kps,
        "ledger_extracts": [
            {"key": "friend_total", "value": "101", "frame_index": 1},
            {"key": "claimed_total", "value": "19", "frame_index": 2},
        ],
    }
    assert parse_ledger_extracts(parsed["ledger_extracts"])[0]["frame_index"] == 1
    assert parse_ledger_extracts(parsed["ledger_extracts"])[1]["frame_index"] == 2

    auditor = SidecarAuditor(run_id="r_ledger", base_url="http://127.0.0.1:1/v1", api_key="k", model="m")
    try:
        auditor._finalize_audit_result(
            stage_index=1, parsed=parsed, raw_fallback="", tier=1, used_model="m", t0=time.perf_counter(),
            frame_paths=["frames/good.jpg", "frames/blank.jpg"], settled_frame=blank, kps=kps, multi_assert=True,
            observed_frames=[(1, "frames/good.jpg", good), (2, "frames/blank.jpg", blank)],
        )
        entries = {e.value: e for e in auditor.ledger.entries_for_stage(1)}
        assert entries["101"].verified is True
        assert entries["101"].frame_path == "frames/good.jpg"
        assert entries["19"].verified is False
        assert entries["19"].frame_path == "frames/good.jpg"
    finally:
        asyncio.run(auditor.aclose())


def test_replan_preserves_audited_stage_and_canonical_card_fields(tmp_path: Path) -> None:
    from skydive_ext.engine.replan_policy import (
        apply_superseded_stages,
        compute_active_stage_totals,
        detect_superseded_stage_indices,
        is_superseded_stage,
    )
    from skydive_ext.engine.session_helpers import bound_reflection_summary
    from skydive_ext.engine.splitter import SplitStep

    assert bound_reflection_summary({"next_action_plan": "  hello   world  "}) == "hello world"
    long_note = bound_reflection_summary({"next_action_plan": "x" * 500})
    assert len(long_note) == 400 and long_note.endswith("…")

    aud = AuditResult(
        run_id="r_replan", stage_index=1, ok=False, verdict="fail", why="101 ok, 19 wrong",
        key_points_checked=[
            {"point": "101", "ok": True, "evidence": "bottom shows 101"},
            {"point": "19", "ok": False, "evidence": "19 wrong"},
        ],
        frame_paths=["frames/good.jpg"],
    )
    s1 = StageOutcome(run_id="r_replan", stage_index=1, goal="Count friends", status="fail", steps=5, audit=aud)
    s2 = StageOutcome(run_id="r_replan", stage_index=2, goal="Open feed", status="impossible", steps=2, error="blocked")
    s3 = StageOutcome(
        run_id="r_replan", stage_index=3, goal="Recover", status="pass", steps=3, final_reflection="Final conclusion"
    )
    outcomes = [s1, s2, s3]
    sup = detect_superseded_stage_indices(
        outcomes[:2], triggering_stage_index=2,
        new_plan_steps=[SplitStep(index=4, action="Different recovery", assert_spec="different assertion")],
        step_meta_by_index={
            1: {"assertions": {"friends total is 101"}, "goal": "Count friends"},
            2: {"assertions": {"open feed"}, "goal": "Open feed"},
        },
    )
    assert 1 in sup and 2 in sup
    apply_superseded_stages(outcomes, sup, replan_count=1, replan_reason="feed blocked")
    s1, s2, s3 = outcomes
    assert is_superseded_stage(s1) and s1.status == "fail"
    assert s1.audit is not None and s1.audit.verdict == "fail" and len(s1.audit.key_points_checked) == 2
    assert s1.superseded is True and s1.superseded_by_replan == 1 and s1.meta["superseded_by_replan"] == 1
    assert s2.status == "skipped" and s2.superseded is True and s2.superseded_by_replan == 1
    assert compute_active_stage_totals(outcomes, []) == (1, 1)

    summary = RunSummary(
        run_id="r_replan", case_name="case", platform="android", ok=True, passed=True, outcome="pass",
        passed_stages=1, failed_stages=0, total_stages=1, total_steps=8, stages=outcomes,
    )
    (tmp_path / "summary.json").write_text(summary.model_dump_json(), encoding="utf-8")
    card = build_run_card(tmp_path)
    by_idx = {s["index"]: s for s in card.stages}
    assert by_idx[1]["isSuperseded"] is True
    assert by_idx[1]["stageStatus"] == "fail"
    assert by_idx[1]["auditVerdict"] == "fail"
    assert len(by_idx[1]["keyPoints"]) == 2
    assert by_idx[1]["verificationState"] == "audited_fail"
    assert by_idx[1]["supersededByReplan"] == 1
    assert by_idx[2]["isSuperseded"] is True and by_idx[2]["stageStatus"] == "skipped"
    assert by_idx[3]["finalReflection"] == "Final conclusion"
    persisted = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert persisted["stages"][2]["final_reflection"] == "Final conclusion"


def test_failure_kind_preserves_max_steps_and_wall_budget_exceeded(tmp_path: Path) -> None:
    s_max = StageOutcome(run_id="r_max", stage_index=1, goal="Filter", status="max_steps", steps=30)
    summary_max = RunSummary(
        run_id="r_max", case_name="c", platform="web", ok=False, outcome="fail",
        failed_stages=1, total_stages=1, failure_kind="max_steps", stages=[s_max],
    )
    d_max = tmp_path / "r_max"
    d_max.mkdir()
    (d_max / "summary.json").write_text(summary_max.model_dump_json(), encoding="utf-8")
    assert json.loads((d_max / "summary.json").read_text(encoding="utf-8"))["failure_kind"] == "max_steps"
    card_max = build_run_card(d_max)
    assert card_max.failureKind == "max_steps"
    assert card_max.stages[0]["stageStatus"] == "max_steps"

    d_legacy_max = tmp_path / "r_legacy_max"
    d_legacy_max.mkdir()
    (d_legacy_max / "summary.json").write_text(json.dumps({
        "run_id": "r_legacy_max", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
        "failed_stages": 1, "total_stages": 1, "failure_kind": "assertion_failed",
        "stages": [{"event_type": "stage_outcome", "run_id": "r_legacy_max", "stage_index": 1, "goal": "Filter", "status": "max_steps", "steps": 30}],
    }), encoding="utf-8")
    card_legacy_max = build_run_card(d_legacy_max)
    assert card_legacy_max.failureKind == "max_steps"
    assert card_legacy_max.stages[0]["stageStatus"] == "max_steps"

    d_wall = tmp_path / "r_wall"
    d_wall.mkdir()
    (d_wall / "summary.json").write_text(json.dumps({
        "run_id": "r_wall", "case_name": "c", "platform": "android", "ok": False, "outcome": "fail",
        "failed_stages": 1, "total_stages": 1, "failure_kind": "timeout",
        "stages": [{
            "event_type": "stage_outcome", "run_id": "r_wall", "stage_index": 1, "goal": "Run",
            "status": "timeout", "steps": 4, "error": "FAILED(wall_budget_exceeded)",
        }],
    }), encoding="utf-8")
    card_wall = build_run_card(d_wall)
    assert card_wall.failureKind == "wall_budget_exceeded"
    assert card_wall.stages[0]["stageStatus"] == "timeout"


def test_unified_summary_and_run_card_telemetry(tmp_path: Path) -> None:
    rep = EventReporter("run_telemetry", tmp_path)
    rep.emit_event(ToolEvent(run_id="run_telemetry", stage_index=0, tool_name="navigate", ok=True, summary="ok"))
    rep.emit_event(ToolEvent(run_id="run_telemetry", stage_index=1, tool_name="locate_elements", ok=True, summary="ok"))
    rep.emit_event(TickEvent(
        run_id="run_telemetry", stage_index=1, tick_index=1, elapsed_ms=100.0, llm_ms=25.0, total_ms=125.0,
        action_raw="click 1 1", action_verb="click",
    ))
    aud = AuditResult(
        run_id="run_telemetry", stage_index=1, ok=True, verdict="pass", why="visible ok",
        meta={"observed": "Orders grid shows 308 records", "facts": []},
    )
    s1 = StageOutcome(
        run_id="run_telemetry", stage_index=1, goal="Check orders", status="pass", steps=1, audit=aud,
        audit_observed="Orders grid shows 308 records", verification_state="audited_pass",
    )
    s2 = StageOutcome(run_id="run_telemetry", stage_index=2, goal="Fail check", status="fail", steps=1)
    summary = RunSummary(
        run_id="run_telemetry", case_name="c", platform="web", ok=False, outcome="fail",
        passed_stages=1, failed_stages=1, total_stages=2, total_steps=2, wall_ms=5000.0,
        total_wall_sec=12.3, failure_kind="assertion_failed", attempted_write_tools=["click", "submit"],
        stages=[s1, s2],
        cross_stage_ledger=[{"key": "order_id", "value": "308", "stageIndex": 1, "source": "model_visual", "verified": True}],
        meta={
            "total_wall_sec": 12.3, "failure_kind": "assertion_failed",
            "attempted_write_tools": ["click", "submit"],
            "token_usage": {"input": 10, "output": 5, "cached": 2, "calls": 1},
        },
    )
    rep.write_final(summary)

    persisted = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert persisted["total_wall_sec"] == 12.3 and persisted["failure_kind"] == "assertion_failed"
    assert persisted["attempted_write_tools"] == ["click", "submit"]
    assert persisted["stages"][0]["verification_state"] == "audited_pass"
    assert persisted["stages"][0]["audit_observed"] == "Orders grid shows 308 records"

    card = build_run_card(tmp_path)
    assert card.failureKind == "assertion_failed"
    assert card.attemptedWriteTools == ["click", "submit"]
    assert card.totalWallSec == 12.3
    assert card.stages[0]["verificationState"] == "audited_pass"
    assert card.stages[0]["auditObserved"] == "Orders grid shows 308 records"
    assert card.stages[1]["verificationState"] == "executed_unverified"
    assert card.ticks[0]["durationMs"] == 100.0 and card.ticks[0]["totalMs"] == 125.0 and card.ticks[0]["llmMs"] == 25.0
    assert [s["tool"] for s in card.setupSteps] == ["navigate"]
    assert card.crossStageLedger[0]["verified"] is True

    assert resolve_verification_state("pass", audit_ok=True, has_audit=True) == "audited_pass"
    assert resolve_verification_state("fail", audit_ok=False, has_audit=True) == "audited_fail"
    assert resolve_verification_state("inconclusive", audit_ok=False, has_audit=True) == "audited_inconclusive"
    assert resolve_verification_state(None, has_audit=False) == "executed_unverified"
    assert resolve_failure_kind(outcome="pass") is None
    assert resolve_failure_kind(outcome="fail", fatal_error="boom") == "execution_error"
    assert resolve_failure_kind(outcome="fail", fatal_error="wall_budget_exceeded") == "wall_budget_exceeded"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "fail", "audit": {"verdict": "fail", "ok": False}}]) == "assertion_failed"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "max_steps"}]) == "max_steps"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "max_steps", "audit": {"verdict": "fail", "ok": False}}]) == "assertion_failed"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "timeout", "error": "FAILED(wall_budget_exceeded)"}]) == "wall_budget_exceeded"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "timeout", "error": "FAILED(wall_budget_exceeded)", "audit": {"verdict": "fail", "ok": False}}]) == "wall_budget_exceeded"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "timeout", "error": "deadline"}]) == "timeout"
    assert resolve_failure_kind(outcome="fail", interrupted=True) == "interrupted"

    ledger = CrossStageLedger()
    ledger.record_tool_output("t", {"ledger_entries": [{"key": "k", "value": "v"}]}, stage_index=1)
    assert ledger.to_list()[0]["verified"] is False
    ledger.mark_stage_verification(1, True)
    assert ledger.to_list()[0]["verified"] is True
    ledger.record_model_extracts([{"key": "k2", "value": "v2"}], stage_index=2, verified=False)
    assert ledger.entries_for_stage(2)[0].verified is False
    ledger.record_model_extracts([{"key": "k2", "value": "v2"}], stage_index=2, verified=True)
    assert ledger.entries_for_stage(2)[0].verified is True


def test_write_interrupted_preserves_stages_writes_excludes_reflect_and_blocks_final_clobber(tmp_path: Path) -> None:
    from skydive_ext.report.schema import RunPlanEvent

    rep = EventReporter("run_int", tmp_path)
    rep.emit_event(RunPlanEvent(
        run_id="run_int", case_name="c", platform="web", has_write_action=True,
        stages=[{"stage_index": 1, "action": "do"}, {"stage_index": 2, "action": "verify"}],
    ))
    rep.emit_event(TickEvent(run_id="run_int", stage_index=1, tick_index=1, action_verb="click", action_raw="click 10 10"))
    rep.emit_event(TickEvent(run_id="run_int", stage_index=1, tick_index=2, action_verb="reflect", action_raw="reflect: next"))
    rep.emit_event(TickEvent(run_id="run_int", stage_index=1, tick_index=3, action_verb="type", action_raw="type 5/1/2022"))
    rep.emit_event(StageOutcome(run_id="run_int", stage_index=1, goal="do", status="pass", steps=2))
    rep.emit_event(AuditResult(run_id="run_int", stage_index=1, ok=True, verdict="pass", why="visible ok"))
    rep.write_interrupted(case_name="c", platform="web", reason="parent_stdin_eof", has_write_action=True)

    summary = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert summary["meta"]["interrupted"] is True
    assert summary["meta"]["failure_kind"] == "interrupted" and summary["failure_kind"] == "interrupted"
    assert summary["has_write_action"] is True
    assert set(summary["attempted_write_tools"]) >= {"click", "type"}
    assert summary["total_steps"] == 2  # reflect tick excluded
    assert summary["total_stages"] == 2 and len(summary["stages"]) == 1
    st = summary["stages"][0]
    assert st["stage_index"] == 1 and st["audit"]["verdict"] == "pass"
    assert st["verification_state"] == "audited_pass"
    assert summary["report_path"] == "report.html"

    rep.write_final(RunSummary(
        run_id="run_int", case_name="c", platform="web", ok=True, passed=True, outcome="pass",
        passed_stages=1, total_stages=2, stages=[],
    ))
    persisted = json.loads((tmp_path / "summary.json").read_text(encoding="utf-8"))
    assert persisted["meta"]["interrupted"] is True and persisted["outcome"] == "fail"
    card = build_run_card(tmp_path)
    assert card.status == "interrupted" and card.failureKind == "interrupted"
    assert card.stages[0]["verificationState"] == "audited_pass"
    assert card.hasWriteAction is True


def test_run_loader_keeps_interrupted_and_wall_budget_out_of_assertion_failed(tmp_path: Path) -> None:
    assert resolve_failure_kind(outcome="fail", fatal_error="parent_stdin_eof") == "interrupted"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "fail", "error": "parent_stdin_eof"}]) == "interrupted"
    assert resolve_failure_kind(
        outcome="fail",
        stages=[{"status": "pass", "audit": {"verdict": "inconclusive", "ok": False, "why": "audit wall-budget timeout before completion", "meta": {"audit_timeout": True}}}],
    ) == "wall_budget_exceeded"
    cases = {
        "legacy_interrupt": ({
            "run_id": "r_int", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
            "failure_kind": "assertion_failed", "meta": {"interrupted": True, "failure_kind": "assertion_failed"},
            "stages": [{"stage_index": 1, "status": "fail", "error": "parent_stdin_eof"}],
        }, "interrupted"),
        "parent_fatal": ({
            "run_id": "r_fatal", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
            "failure_kind": "assertion_failed", "meta": {"fatal_error": "parent_stdin_eof"},
            "stages": [{"stage_index": 1, "status": "fail", "error": "parent_stdin_eof"}],
        }, "interrupted"),
        "wall_budget": ({
            "run_id": "r_wall", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
            "failure_kind": "assertion_failed", "meta": {"fatal_error": "wall_budget_exceeded"},
            "stages": [{"stage_index": 1, "status": "timeout", "error": "wall_budget_exceeded", "audit": {"verdict": "fail", "ok": False}}],
        }, "wall_budget_exceeded"),
    }
    for name, (summary_doc, expected) in cases.items():
        d = tmp_path / name
        d.mkdir()
        (d / "summary.json").write_text(json.dumps(summary_doc), encoding="utf-8")
        assert build_run_card(d).failureKind == expected, name


def test_merge_retry_run_preserves_retry_fidelity_and_inconclusive_outcome(tmp_path: Path) -> None:
    from skydive_ext.report.pi_review import merge_retry_run

    primary = tmp_path / "primary"
    primary.mkdir()
    (primary / "summary.json").write_text(RunSummary(
        run_id="primary", case_name="c", platform="web", ok=False, outcome="fail",
        passed_stages=0, failed_stages=1, total_stages=1, total_steps=3, wall_ms=77237.0,
        failure_kind="execution_error",
        stages=[StageOutcome(run_id="primary", stage_index=1, goal="do work", status="error", steps=3, error="Fast action LLM timed out")],
    ).model_dump_json(), encoding="utf-8")

    retry = tmp_path / "retry"
    retry.mkdir()
    r_stages = [
        StageOutcome(run_id="retry", stage_index=i, goal=f"step {i}", status="pass", steps=5, elapsed_ms=1000.0)
        for i in (1, 2, 3)
    ] + [StageOutcome(
        run_id="retry", stage_index=4, goal="verify", status="impossible", steps=6, elapsed_ms=1200.0,
        audit=AuditResult(run_id="retry", stage_index=4, ok=False, verdict="inconclusive", why="view obscured"),
    )]
    (retry / "summary.json").write_text(RunSummary(
        run_id="retry", case_name="c", platform="web", ok=False, outcome="inconclusive",
        passed_stages=3, failed_stages=0, impossible_stages=1, inconclusive_count=1,
        total_stages=4, total_steps=21, wall_ms=52932.0, stages=r_stages,
    ).model_dump_json(), encoding="utf-8")
    retry_reason = "上一轮因 fast action LLM 请求超时失败，重试执行。"
    res = merge_retry_run(primary, retry, summary=retry_reason, regenerate_report=False)
    assert res["verdict"] == "retry_inconclusive" and res["outcome"] == "inconclusive"
    pi = json.loads((primary / "pi-review.json").read_text(encoding="utf-8"))
    assert pi["root_cause"] != retry_reason and retry_reason not in (pi["root_cause"] or "")
    rec = pi["retries"][0]
    assert rec["retry_run_id"] == "retry" and rec["retry_outcome"] == "inconclusive"
    assert len(rec["retry_stages"]) == 4 and rec["retry_wall_sec"] == 52.93
    summary = json.loads((primary / "summary.json").read_text(encoding="utf-8"))
    assert summary["outcome"] == "inconclusive" and summary["ok"] is False
    card = build_run_card(primary)
    assert card.outcome == "inconclusive"
    rc = card.piReview["retries"][0]
    assert rc["retryRunId"] == "retry" and rc["retryOutcome"] == "inconclusive"
    assert len(rc["retryStages"]) == 4 and rc["retryWallSec"] == 52.93
    assert card.errorText is None or retry_reason not in card.errorText


def test_sidecar_auditor_drain_timeout_marks_inconclusive_without_hanging(tmp_path: Path) -> None:
    class _SlowHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            time.sleep(0.6)
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "late"}'}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _run() -> tuple[list[AuditResult], float]:
        auditor = SidecarAuditor(base_url=base, api_key="k", model="m", transient_retries=0, timeout_s=5.0)
        frame = ScreenFrame(_jpeg_bytes(), 16, 16, seq=1, ts=time.time(), mime_type="image/jpeg")
        auditor.enqueue(stage_index=1, action="Check", assert_spec="Screen shows ok", frame=frame, frame_paths=["frames/a.jpg"])
        t0 = time.monotonic()
        results = await auditor.drain(timeout_s=0.1)
        elapsed = time.monotonic() - t0
        await auditor.aclose()
        return results, elapsed

    try:
        results, elapsed = asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()
    assert elapsed < 0.5
    assert len(results) == 1 and results[0].ok is False and results[0].verdict == "inconclusive"
    assert results[0].meta.get("audit_timeout") is True and "wall-budget timeout" in results[0].why


def test_stage_outcome_emitted_incrementally_before_run_finalization(tmp_path: Path) -> None:
    from skydive_ext.engine.session_helpers import SessionConfig, _RecoveryState
    from skydive_ext.engine.session_runner import SessionCoordinator
    from skydive_ext.engine.splitter import SplitPlan, SplitStep

    rep = EventReporter("run_inc", tmp_path)
    coord = SessionCoordinator.__new__(SessionCoordinator)
    coord._stop_event = None
    coord.pending_steps = [SplitStep(index=1, action="Do work")]
    coord.stage_outcomes = []
    coord.superseded_stage_indices = set()
    coord.step_meta_by_index = {}
    coord.entry_retry_used = False
    coord.current_stage_idx = 0
    coord.stage_tick_counter = 0
    coord.last_action_emit_vid_ms = None
    coord.stage_timeline = []
    coord.stage_seen_sigs = set()
    coord.stage_visited_urls = []
    coord.device = SimpleNamespace(current_url="")
    coord.plan = SplitPlan()
    coord.cfg = SessionConfig(case_name="c", max_wall_sec=0, enable_audit=False)
    coord._run_started_mono = time.monotonic()
    coord.post_login_t0 = time.monotonic()
    coord.recovery = _RecoveryState()
    coord.replan_count = 0
    coord.total_steps_count = 0
    coord.runtime = SimpleNamespace()
    coord.active_reporter = rep
    coord._sync_completed_audits = lambda: None

    async def _execute_stage(step: Any, *, deadline_monotonic: Any, is_recovery: bool, startup_peaks: Any) -> tuple[Any, str, Any]:
        del deadline_monotonic, is_recovery, startup_peaks
        return StageOutcome(run_id="run_inc", stage_index=step.index, goal=step.action, status="pass", steps=2), "", None

    coord._execute_stage = _execute_stage
    asyncio.run(coord._run_stages([]))
    outcomes = [e for e in read_jsonl_events(tmp_path / "events.jsonl") if e.get("event_type") == "stage_outcome"]
    assert len(outcomes) == 1 and outcomes[0]["stage_index"] == 1 and outcomes[0]["status"] == "pass"
    assert not (tmp_path / "summary.json").exists()


def test_sidecar_auditor_deadline_monotonic_stops_with_budget_exhausted() -> None:
    state = {"hits": 0}

    class _SlowHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            time.sleep(1.0)
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "late"}'}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _run() -> tuple[list[AuditResult], float]:
        auditor = SidecarAuditor(
            base_url=base, api_key="k", model="m", transient_retries=2, timeout_s=5.0,
            deadline_monotonic=time.monotonic() + 0.6,
        )
        frame = ScreenFrame(_jpeg_bytes(), 16, 16, seq=1, ts=time.time(), mime_type="image/jpeg")
        auditor.enqueue(stage_index=1, action="Check", assert_spec="Screen shows ok", frame=frame, frame_paths=["frames/a.jpg"])
        t0 = time.monotonic()
        results = await auditor.drain(timeout_s=5.0)
        elapsed = time.monotonic() - t0
        await auditor.aclose()
        return results, elapsed

    try:
        results, elapsed = asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()
    assert elapsed < 1.2 and state["hits"] == 1
    assert len(results) == 1 and results[0].ok is False and results[0].verdict == "inconclusive"
    assert results[0].meta.get("error_code") == "BUDGET_EXHAUSTED" and results[0].meta.get("audit_timeout") is True
    assert results[0].elapsed_ms > 0


def test_sidecar_auditor_drain_timeout_records_real_elapsed_ms() -> None:
    class _SlowHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            time.sleep(0.8)
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "late"}'}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _run() -> tuple[list[AuditResult], float]:
        auditor = SidecarAuditor(base_url=base, api_key="k", model="m", transient_retries=0, timeout_s=5.0)
        frame = ScreenFrame(_jpeg_bytes(), 16, 16, seq=1, ts=time.time(), mime_type="image/jpeg")
        auditor.enqueue(stage_index=1, action="Check", assert_spec="Screen shows ok", frame=frame, frame_paths=["frames/a.jpg"])
        t0 = time.monotonic()
        results = await auditor.drain(timeout_s=0.25)
        elapsed = time.monotonic() - t0
        await auditor.aclose()
        return results, elapsed

    try:
        results, elapsed = asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()
    assert elapsed < 0.6
    assert len(results) == 1 and results[0].verdict == "inconclusive"
    assert results[0].meta.get("audit_timeout") is True
    assert results[0].elapsed_ms >= 150.0


def test_merge_retry_run_syncs_stage_status_audit_and_verification_state(tmp_path: Path) -> None:
    from skydive_ext.report.pi_review import merge_retry_run

    cases = {
        "audited_fail": StageOutcome(
            run_id="primary", stage_index=2, goal="verify", status="fail", steps=2, error="assertion failed",
            audit=AuditResult(run_id="primary", stage_index=2, ok=False, verdict="fail", why="bad"),
            verification_state="audited_fail",
        ),
        "unverified": StageOutcome(
            run_id="primary", stage_index=2, goal="verify", status="impossible", steps=2,
            verification_state="executed_unverified",
        ),
    }
    for name, failed_stage in cases.items():
        primary = tmp_path / f"primary_{name}"
        primary.mkdir()
        (primary / "summary.json").write_text(RunSummary(
            run_id=f"primary_{name}", case_name="c", platform="web", ok=False, outcome="fail",
            passed_stages=1, failed_stages=1, total_stages=2, total_steps=4, wall_ms=1000.0,
            stages=[
                StageOutcome(
                    run_id="primary", stage_index=1, goal="open", status="pass", steps=1,
                    audit=AuditResult(run_id="primary", stage_index=1, ok=True, verdict="pass", why="ok"),
                    verification_state="audited_pass",
                ),
                failed_stage,
            ],
        ).model_dump_json(), encoding="utf-8")
        retry = tmp_path / f"retry_{name}"
        retry.mkdir()
        (retry / "summary.json").write_text(RunSummary(
            run_id=f"retry_{name}", case_name="c", platform="web", ok=True, passed=True, outcome="pass",
            passed_stages=2, failed_stages=0, total_stages=2, total_steps=4, wall_ms=500.0,
            stages=[
                StageOutcome(
                    run_id="retry", stage_index=1, goal="open", status="pass", steps=1,
                    audit=AuditResult(run_id="retry", stage_index=1, ok=True, verdict="pass", why="ok"),
                    verification_state="audited_pass",
                ),
                StageOutcome(
                    run_id="retry", stage_index=2, goal="verify", status="pass", steps=2,
                    audit=AuditResult(run_id="retry", stage_index=2, ok=True, verdict="pass", why="ok"),
                    verification_state="audited_pass",
                ),
            ],
        ).model_dump_json(), encoding="utf-8")
        res = merge_retry_run(primary, retry, summary="targeted retry passed", regenerate_report=False)
        assert res["outcome"] == "pass" and res["passed_stages"] == 2 and res["total_stages"] == 2, name
        summary = json.loads((primary / "summary.json").read_text(encoding="utf-8"))
        assert summary["outcome"] == "pass" and summary["passed_stages"] == 2 and summary["failed_stages"] == 0
        by_idx = {int(st["stage_index"]): st for st in summary["stages"]}
        for i in (1, 2):
            assert by_idx[i]["status"] == "pass" and by_idx[i]["audit"]["verdict"] == "pass"
            assert by_idx[i]["audit"]["ok"] is True and by_idx[i]["verification_state"] == "audited_pass"
        card = build_run_card(primary)
        assert card.outcome == "pass" and card.stagesPassed == 2 and card.totalStages == 2, name
        assert all(
            st["stageStatus"] == "pass" and st["auditVerdict"] == "pass" and st["verificationState"] == "audited_pass"
            for st in card.stages
        )


def test_apply_pi_review_override_pass_syncs_stage_and_card_counts(tmp_path: Path) -> None:
    from skydive_ext.report.pi_review import apply_pi_review

    run_dir = tmp_path / "run_override"
    run_dir.mkdir()
    (run_dir / "summary.json").write_text(RunSummary(
        run_id="r_override", case_name="c", platform="android", ok=False, outcome="fail",
        passed_stages=0, failed_stages=1, total_stages=1, total_steps=2, wall_ms=1000.0,
        stages=[StageOutcome(
            run_id="r_override", stage_index=1, goal="check", status="fail", steps=2, error="assertion failed",
            audit=AuditResult(run_id="r_override", stage_index=1, ok=False, verdict="fail", why="bad"),
            verification_state="audited_fail",
        )],
    ).model_dump_json(), encoding="utf-8")
    res = apply_pi_review(run_dir, {
        "verdict": "override_pass", "summary": "Pi reviewed frame and confirmed",
        "stages": [{
            "stage_index": 1, "final_passed": True, "final_outcome": "pass",
            "disposition": "override_pass", "reason": "frame shows expected state",
        }],
    }, regenerate_report=False)
    assert res["outcome"] == "pass"
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    st = summary["stages"][0]
    assert st["status"] == "pass" and st["audit"]["verdict"] == "pass" and st["audit"]["ok"] is True
    assert st["verification_state"] == "audited_pass"
    card = build_run_card(run_dir)
    assert card.outcome == "pass" and card.stagesPassed == 1 and card.totalStages == 1
    assert card.stages[0]["stageStatus"] == "pass" and card.stages[0]["auditVerdict"] == "pass"
    assert card.stages[0]["verificationState"] == "audited_pass"


def test_run_loader_pi_review_override_ignores_stale_verification_state(tmp_path: Path) -> None:
    run_dir = tmp_path / "stale"
    run_dir.mkdir()
    (run_dir / "summary.json").write_text(json.dumps({
        "run_id": "r_stale", "case_name": "c", "platform": "web", "ok": True, "outcome": "pass",
        "passed_stages": 2, "failed_stages": 0, "total_stages": 2,
        "stages": [
            {"stage_index": 1, "status": "pass", "verification_state": "audited_pass", "audit": {"verdict": "pass", "ok": True}},
            {"stage_index": 2, "status": "fail", "verification_state": "audited_fail", "audit": {"verdict": "fail", "ok": False}},
        ],
    }), encoding="utf-8")
    (run_dir / "pi-review.json").write_text(json.dumps({
        "version": 1, "verdict": "retry_passed", "outcome": "pass", "overall_passed": True, "inconclusive_count": 0,
        "stages": [{
            "stage_index": 2, "original_passed": False, "final_passed": True, "final_outcome": "pass",
            "disposition": "retry_passed", "reason": "retry ok",
        }],
    }), encoding="utf-8")
    card = build_run_card(run_dir)
    assert card.outcome == "pass" and card.stagesPassed == 2 and card.totalStages == 2
    assert card.stages[1]["stageStatus"] == "pass" and card.stages[1]["auditVerdict"] == "pass"
    assert card.stages[1]["verificationState"] == "audited_pass"


def test_stage_tick_frames_and_run_loader_fallback_for_unaudited_and_cancelled_stages(tmp_path: Path) -> None:
    from skydive_ext.report.schema import select_representative_stage_frames

    assert select_representative_stage_frames([]) == []
    assert select_representative_stage_frames(["a.jpg", "b.jpg", "a.jpg", "c.jpg"]) == ["a.jpg", "b.jpg", "c.jpg"]
    assert select_representative_stage_frames(["f1", "f2", "f3", "f4", "f5", "f6"], limit=4) == ["f1", "f4", "f5", "f6"]

    run_dir = tmp_path / "b1_frames"
    run_dir.mkdir()
    (run_dir / "summary.json").write_text(json.dumps({
        "run_id": "r_b1", "case_name": "c", "platform": "android", "ok": False, "outcome": "inconclusive",
        "passed_stages": 1, "failed_stages": 1, "inconclusive_count": 1, "total_stages": 3,
        "stages": [
            {
                "stage_index": 1, "status": "error", "error": "timeout",
                "tick_frames": ["frames/tick_001.jpg", "frames/tick_005.jpg", "frames/tick_006.jpg", "frames/ckpt_S01_settled.jpg"],
            },
            {
                "stage_index": 2, "status": "pass",
                "audit": {"verdict": "inconclusive", "ok": False, "why": "drain timeout", "frame_paths": []},
            },
            {
                "stage_index": 3, "status": "pass",
                "tick_frames": ["frames/tick_010.jpg"],
                "audit": {"verdict": "pass", "ok": True, "why": "ok", "frame_paths": ["frames/aud_s3.jpg"]},
            },
        ],
    }), encoding="utf-8")
    events = [
        {"event_type": "checkpoint", "run_id": "r_b1", "stage_index": 2, "label": "stage_start", "frame_path": "frames/ckpt_S02_start.jpg"},
        *[{"event_type": "tick", "run_id": "r_b1", "stage_index": 2, "tick_index": i, "frame_path": f"frames/tick_s2_{i}.jpg"} for i in range(1, 6)],
        {"event_type": "checkpoint", "run_id": "r_b1", "stage_index": 2, "label": "stage_settled", "frame_path": "frames/ckpt_S02_settled.jpg"},
    ]
    (run_dir / "events.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")

    card = build_run_card(run_dir)
    assert card.stages[0]["framePaths"] == [
        "frames/tick_001.jpg", "frames/tick_005.jpg", "frames/tick_006.jpg", "frames/ckpt_S01_settled.jpg",
    ]
    assert card.stages[1]["framePaths"] == [
        "frames/ckpt_S02_start.jpg", "frames/tick_s2_4.jpg", "frames/tick_s2_5.jpg", "frames/ckpt_S02_settled.jpg",
    ]
    assert card.stages[2]["framePaths"] == ["frames/aud_s3.jpg"]


def test_build_run_card_excludes_stage_zero_splitter_progress_checkpoints(tmp_path: Path) -> None:
    run_dir = tmp_path / "stage_zero"
    run_dir.mkdir()
    (run_dir / "summary.json").write_text(json.dumps({
        "run_id": "r_s0", "case_name": "adhoc", "platform": "web", "ok": True, "outcome": "pass",
        "passed_stages": 1, "total_stages": 1,
        "stages": [{"stage_index": 1, "goal": "Open home", "status": "pass", "audit": {"verdict": "pass", "ok": True}}],
    }), encoding="utf-8")
    events = [
        {"event_type": "checkpoint", "run_id": "r_s0", "stage_index": 0, "label": "splitter_progress", "data": {"phase": "split"}},
        {"event_type": "checkpoint", "run_id": "r_s0", "stage_index": 1, "label": "stage_settled", "frame_path": "frames/ckpt_S01.jpg"},
    ]
    (run_dir / "events.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    card = build_run_card(run_dir)
    assert [s["index"] for s in card.stages] == [1]


def test_write_interrupted_tolerates_corrupt_tail_and_merges_token_usage(tmp_path: Path) -> None:
    rep = EventReporter(run_id="r_tail", output_dir=tmp_path / "tail")
    rep.events_path.write_text(
        json.dumps({"event_type": "run_plan", "run_id": "r_tail", "stages": [{"index": 1, "action": "a"}], "has_write_action": True}) + "\n"
        + json.dumps({"event_type": "tick", "run_id": "r_tail", "stage_index": 1, "action_verb": "click", "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}}) + "\n"
        + '{"event_type":"tick","truncated":',
        encoding="utf-8",
    )
    sp = rep.write_interrupted(
        case_name="c", platform="web", reason="sigkill",
        token_usage={"prompt_tokens": 150, "completion_tokens": 30, "cached_tokens": 60, "total_tokens": 180},
    )
    data = json.loads(sp.read_text(encoding="utf-8"))
    assert data["total_stages"] == 1 and data["total_steps"] == 1
    tu = data["meta"]["token_usage"]
    assert tu["cached_tokens"] == 60 and tu["prompt_tokens"] == 150 and tu["total_tokens"] == 180


def test_exec_observation_capture_filtering_masking_and_audit_isolation(tmp_path: Path) -> None:
    from skydive_agent.types import EngineEvent

    from skydive_ext.engine.session_helpers import finalize_stage_outcome
    from skydive_ext.engine.session_stages import (
        EXEC_OBSERVATION_MAX_CHARS,
        extract_exec_observation,
        format_exec_observations,
    )

    for trivial in ("", "ok", "OK.", "done", "completed", "success", "finished", "完成", "已完成。"):
        assert extract_exec_observation({"verb": "done", "args": {"text": trivial}, "ok": True}) == ""
    assert extract_exec_observation({"verb": "click", "args": {"text": "ignored"}, "ok": True}) == ""
    assert extract_exec_observation({"verb": "done", "args": {}, "raw": 'done "Count: 7 items"', "ok": True}) == "Count: 7 items"
    assert extract_exec_observation({"verb": "say", "args": {"message": "Bearer tok_secret_99999"}, "ok": True}) == "Bearer ***"
    capped = format_exec_observations(["A" * 600, "B" * 600])
    assert capped is not None and len(capped) <= EXEC_OBSERVATION_MAX_CHARS and capped.endswith("…")

    rep = EventReporter("run_obs", tmp_path, secrets=("secret-pass-42",))

    class _Host(SessionStageMixin):
        run_id, current_stage_idx, model, stage_tick_counter, global_tick_counter = "run_obs", 1, "m", 0, 0
        last_action_emit_vid_ms, peak_monitor, active_reporter = None, None, rep
        app_cfg = SimpleNamespace(agent=SimpleNamespace(coord_space="pixel"))
        device = SimpleNamespace(get_latest_frame=lambda: None, current_url="")
        executor = SimpleNamespace(last_settled_frame=None, last_action_feedback="")
        runtime = SimpleNamespace(_secrets=["secret-pass-42"])
        _enc = _save_frame = _video_offset_ms = lambda self, *a, **kw: None

    host = _Host()
    host._stage_exec_observations, host.stage_timeline, host.stage_seen_sigs, host.stage_visited_urls = [], [], set(), []
    for ev_data in (
        {"verb": "say", "args": {"text": "Page 1: Alpha=10, secret-pass-42"}, "raw": 'say "Page 1"', "ok": True},
        {"verb": "say", "args": {"text": "Page 1: Alpha=10, secret-pass-42"}, "raw": 'say "Page 1"', "ok": True},
        {"verb": "done", "args": {"text": "Page 2: Beta=20, Bearer abcd1234efgh"}, "raw": 'done "Page 2"', "ok": True},
    ):
        asyncio.run(host._on_runtime_event(EngineEvent(type="action.result", data=ev_data)))
    obs_s1 = format_exec_observations(host._stage_exec_observations, secrets=host._exec_obs_secrets())
    assert obs_s1 == "Page 1: Alpha=10, *** | Page 2: Beta=20, Bearer ***"

    s1 = finalize_stage_outcome(
        StageOutcome(run_id="run_obs", stage_index=1, goal="Scroll list", status="pass", steps=3, exec_observation=obs_s1),
        superseded_indices=set(),
    )
    s2 = finalize_stage_outcome(
        StageOutcome(run_id="run_obs", stage_index=2, goal="Tap next", status="pass", steps=1, exec_observation=format_exec_observations(["ok"])),
        superseded_indices=set(),
    )
    assert s1.verification_state == "executed_unverified" and s1.audit_observed is None and s2.exec_observation is None
    rep.write_final(RunSummary(
        run_id="run_obs", case_name="c", platform="web", ok=True, passed_stages=2, total_stages=2, total_steps=4, stages=[s1, s2],
    ))
    raw_sum = (tmp_path / "summary.json").read_text(encoding="utf-8")
    persisted = json.loads(raw_sum)
    assert persisted["stages"][0]["exec_observation"] == obs_s1 and "secret-pass-42" not in raw_sum
    assert persisted["stages"][0]["audit_observed"] is None and persisted["stages"][0]["verification_state"] == "executed_unverified"
    card = build_run_card(tmp_path)
    assert card.stages[0]["execObservation"] == obs_s1 and card.stages[0]["auditObserved"] is None
    assert card.stages[0]["verificationState"] == "executed_unverified" and "execObservation" not in card.stages[1]
