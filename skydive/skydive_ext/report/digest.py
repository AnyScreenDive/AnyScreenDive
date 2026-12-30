"""Plain-text event digest, run digest, batch digest, and agent manifest generator."""

from __future__ import annotations

import json
import statistics
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from skydive_ext.engine.credentials import mask_secrets
from skydive_ext.report.run_loader import atomic_write_text, load_run_artifacts, stage_ckpt_frame
from skydive_ext.report.schema import (
    AuditResult,
    CheckpointEvent,
    RunPlanEvent,
    RunSummary,
    StageOutcome,
    TickEvent,
    ToolEvent,
)
from skydive_ext.report.verdict import (
    effective_stage_outcome,
    outcome_to_digest_verdict,
    resolve_summary_outcome,
)


def _ct(val: Any, limit: int = 80) -> str:
    txt = " ".join(str(val or "").split())
    return txt if len(txt) <= limit else (txt[: max(1, limit - 1)].rstrip() + "…")


def _vtag(val: Any) -> str:
    low = str(val or "").strip().lower()
    if low in ("impossible", "inconclusive"):
        return "INCONCLUSIVE"
    if low == "pass":
        return "PASS"
    if low == "skipped":
        return "SKIPPED"
    return "FAIL"


def format_event_line(event: Any, *, secrets: Sequence[str] = ()) -> str:
    sec = tuple(secrets)
    if isinstance(event, RunPlanEvent):
        line = f"PLAN case={event.case_name} plat={event.platform} stages={len(event.stages)} write={event.has_write_action}"
    elif isinstance(event, TickEvent):
        st = "OK" if event.action_ok else f"ERR({event.action_error or 'fail'})"
        line = f"S{event.stage_index}.T{event.tick_index} {event.action_raw or event.action_verb} -> {st}"
    elif isinstance(event, ToolEvent):
        st = "OK" if event.ok else f"ERR({event.error or 'fail'})"
        line = f"S{event.stage_index} TOOL {event.tool_name} -> {st} ({_ct(event.summary, 60)})"
    elif isinstance(event, CheckpointEvent):
        line = f"S{event.stage_index} CKPT {event.label} frame={event.frame_path or '-'}"
    elif isinstance(event, AuditResult):
        line = f"S{event.stage_index} AUDIT {_vtag(event.verdict)}(T{event.tier}) {_ct(event.why, 100)}"
    elif isinstance(event, StageOutcome):
        line = f"S{event.stage_index} {event.status.upper()} steps={event.steps} {event.elapsed_ms / 1000.0:.1f}s"
    elif isinstance(event, RunSummary):
        line = (
            f"SUMMARY {outcome_to_digest_verdict(event.outcome)} "
            f"stages={event.passed_stages}/{event.total_stages} steps={event.total_steps} wall={event.wall_ms / 1000.0:.1f}s"
        )
    else:
        line = f"EVENT {_ct(event, 120)}"
    return mask_secrets(line, sec)


def write_run_digest(run_dir: Path | str, *, secrets: Sequence[str] = ()) -> Path:
    art = load_run_artifacts(run_dir)
    out_dir = Path(run_dir)
    plan = art["plan"] or {}
    summary = art["summary"] or {}
    review = art["review"]
    outcomes: dict[int, dict[str, Any]] = art["outcomes"]
    audits: dict[int, dict[str, Any]] = art["audits"]
    ticks: dict[int, list[dict[str, Any]]] = art["ticks"]
    checkpoints: dict[int, list[dict[str, Any]]] = art["checkpoints"]
    meta = dict(summary.get("meta") or plan.get("meta") or {})
    outcome, inc = resolve_summary_outcome(summary, review) if summary else ("fail", 0)
    verdict = outcome_to_digest_verdict(outcome, incomplete=not bool(summary))
    case_name = str(summary.get("case_name") or plan.get("case_name") or out_dir.name)
    run_id = str(summary.get("run_id") or plan.get("run_id") or out_dir.name)
    platform = str(summary.get("platform") or plan.get("platform") or "desktop")
    serial = str(summary.get("serial") or plan.get("serial") or "")
    lines = [
        "[SUMMARY]",
        f"case={_ct(case_name, 64)} | run_id={_ct(run_id, 64)} | {platform} {serial}",
        (
            f"verdict={verdict} | stages={int(summary.get('passed_stages') or 0)}/{int(summary.get('total_stages') or 0)} "
            f"| steps={int(summary.get('total_steps') or 0)} | exec={float(summary.get('wall_ms') or 0.0) / 1000.0:.1f}s "
            f"| outcome={outcome}"
            + (f" | inconclusive={inc}" if inc > 0 else "")
            + (f" | video={rec}" if (rec := str(summary.get("recording_path") or "").strip()) else "")
        ),
    ]
    if fatal := str(meta.get("fatal_error") or "").strip():
        lines.append(f"fatal={_ct(fatal, 200)}")
    lines.extend(["", "[STAGES]"])
    plan_stages = {int(s.get("index") or i): s for i, s in enumerate(plan.get("stages") or (), start=1) if isinstance(s, dict)}
    stage_ids = sorted(set(plan_stages) | set(outcomes) | set(audits) | set(ticks))
    if not stage_ids:
        lines.append("(no stages recorded)")
    for si in stage_ids:
        ps = plan_stages.get(si, {})
        out = outcomes.get(si)
        aud = audits.get(si)
        cls = effective_stage_outcome(out, aud) if out else "fail"
        st_lbl = str(out.get("status") or cls).upper() if out else "INCOMPLETE"
        if cls == "inconclusive":
            st_lbl = "INCONCLUSIVE"
        steps = int((out or {}).get("steps") or len(ticks.get(si, ())))
        sec_s = float((out or {}).get("elapsed_ms") or 0.0) / 1000.0
        ckpt = stage_ckpt_frame(si, checkpoints, outcomes, ticks) or "-"
        goal = _ct((out or {}).get("goal") or ps.get("action") or f"Stage {si}", 72)
        aud_s = f"audit={_vtag(aud.get('verdict'))}(T{int(aud.get('tier') or 0)})" if aud else "audit=-"
        lines.append(f"S{si} | {st_lbl} | {steps} steps | {sec_s:.1f}s | {aud_s} | ckpt={ckpt} | {goal}")
    path = out_dir / "digest.txt"
    atomic_write_text(path, mask_secrets("\n".join(lines) + "\n", tuple(secrets)))
    return path


def write_agent_manifest(run_dir: Path | str) -> Path:
    out_dir = Path(run_dir)
    art = load_run_artifacts(out_dir)
    summary = art["summary"] or {}
    outcome, inc = resolve_summary_outcome(summary, art["review"]) if summary else ("fail", 0)
    manifest = {
        "schemaVersion": "1",
        "runId": str(summary.get("run_id") or out_dir.name),
        "caseName": str(summary.get("case_name") or out_dir.name),
        "platform": str(summary.get("platform") or "desktop"),
        "outcome": outcome,
        "passed": outcome == "pass",
        "inconclusiveCount": inc,
        "artifacts": {
            "summary": "summary.json" if (out_dir / "summary.json").is_file() else None,
            "events": "events.jsonl" if (out_dir / "events.jsonl").is_file() else None,
            "digest": "digest.txt" if (out_dir / "digest.txt").is_file() else None,
            "report": "report.html" if (out_dir / "report.html").is_file() else None,
            "runCard": "run-card.json" if (out_dir / "run-card.json").is_file() else None,
            "recording": "recording.mp4" if (out_dir / "recording.mp4").is_file() else None,
        },
    }
    path = out_dir / "agent-manifest.json"
    atomic_write_text(path, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    return path


def normalize_batch_record(
    rec: dict[str, Any],
    *,
    out_dir: Path | None = None,
    secrets: Sequence[str] = (),
) -> dict[str, Any]:
    del out_dir, secrets
    meta = rec.get("meta") if isinstance(rec.get("meta"), dict) else {}
    outcome, inc = resolve_summary_outcome(rec)
    ok = outcome == "pass" and bool(rec.get("ok", True))
    rid = str(rec.get("run_id") or rec.get("case_name") or "run")
    wall = round(float(rec.get("wall_sec") or (float(rec.get("wall_ms") or 0.0) / 1000.0)), 3)
    raw_s = rec.get("setup_sec", meta.get("setup_sec"))
    ticks = int(rec.get("total_steps", rec.get("total_ticks", 0)) or 0)
    rr = str(rec.get("report_rel") or rec.get("report_path") or f"{rid}/report.html")
    fs = str(rec.get("failed_stage") or ("" if ok else "RUN"))
    rsn = "" if ok else str(rec.get("failure_reason") or rec.get("error") or meta.get("fatal_error") or "unknown_fail")
    return {
        "run_id": rid,
        "case_name": str(rec.get("case_name") or rid),
        "platform": str(rec.get("platform") or "desktop"),
        "ok": ok,
        "outcome": "fail" if (not ok and outcome == "pass") else outcome,
        "inconclusive_count": inc,
        "passed_stages": int(rec.get("passed_stages") or 0),
        "total_stages": int(rec.get("total_stages") or 0),
        "total_steps": ticks,
        "total_ticks": ticks,
        "setup_sec": float(raw_s) if isinstance(raw_s, int | float) else None,
        "exec_wall_sec": wall,
        "wall_sec": wall,
        "recording_path": str(rec.get("recording_path") or ""),
        "report_rel": rr,
        "digest_path": str(rec.get("digest_path") or ""),
        "audit_passed": int(rec.get("audit_passed") or 0),
        "audit_total": int(rec.get("audit_total") or 0),
        "failed_stage": fs,
        "failure_reason": rsn,
        "meta": meta,
    }


def collect_batch_records(
    runs_dir: Path | str,
    *,
    secrets: Sequence[str] = (),
    ensure_digest: bool = False,
) -> list[dict[str, Any]]:
    root = Path(runs_dir)
    if not root.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for child in sorted(root.iterdir()):
        if not child.is_dir() or not (child / "summary.json").is_file():
            continue
        try:
            summary = json.loads((child / "summary.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(summary, dict):
            if ensure_digest and not (child / "digest.txt").is_file():
                write_run_digest(child, secrets=secrets)
            out.append(normalize_batch_record(summary, out_dir=root, secrets=secrets))
    return out


def write_batch_digest(
    runs_dir: str | Path,
    records: Sequence[dict[str, Any]] | None = None,
    *,
    secrets: Sequence[str] = (),
) -> Path:
    out_dir = Path(runs_dir)
    norm = (
        collect_batch_records(out_dir, secrets=secrets, ensure_digest=True)
        if records is None
        else [normalize_batch_record(r, out_dir=out_dir, secrets=secrets) for r in records]
    )
    total, passed = len(norm), sum(r["ok"] for r in norm)
    ev = [float(r["exec_wall_sec"]) for r in norm]
    kpi = f"avg={sum(ev) / len(ev):.1f}s median={statistics.median(ev):.1f}s max={max(ev):.1f}s" if ev else "avg=- median=- max=-"
    case_rows = [
        (
            f"{i} | {_ct(r['case_name'], 48)} | {r['platform']} | "
            f"{outcome_to_digest_verdict(r.get('outcome') or ('pass' if r['ok'] else 'fail'))} | "
            f"{r['passed_stages']}/{r['total_stages']} | {r['total_steps']} | "
            f"{float(r['exec_wall_sec']):.1f}s | {'-' if r['ok'] else _ct(r.get('failure_reason') or 'unknown_fail', 100)}"
        )
        for i, r in enumerate(norm, start=1)
    ]
    lines = [
        "[BATCH_SUMMARY]",
        f"passed={passed}/{total} ({(passed / total * 100.0) if total else 0.0:.1f}%) | failed={total - passed} | steps={sum(int(r['total_steps']) for r in norm)}",
        f"exec_wall_sec: {kpi}",
        "",
        "[CASES]",
        "# | case_id | plat | outcome | stages | steps | exec_s | notes",
        *case_rows,
    ]
    path = out_dir / "batch_digest.txt"
    atomic_write_text(path, mask_secrets("\n".join(lines) + "\n", tuple(secrets)))
    return path
