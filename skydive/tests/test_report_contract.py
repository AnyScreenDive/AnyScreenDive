"""Pure tests for EventReporter, run-card contract, secret masking, and truncated JSONL recovery."""

from __future__ import annotations

import json
from pathlib import Path

from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.run_loader import build_run_card, read_jsonl_events
from skydive_ext.report.schema import AuditResult, RunSummary, StageOutcome, ToolEvent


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
