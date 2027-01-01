"""Pure tests for EventReporter, run-card contract, secret masking, and truncated JSONL recovery."""

from __future__ import annotations

import asyncio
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
    assert resolve_failure_kind(outcome="fail", fatal_error="wall_budget_exceeded") == "timeout"
    assert resolve_failure_kind(outcome="fail", stages=[{"status": "fail", "audit": {"verdict": "fail", "ok": False}}]) == "assertion_failed"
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
