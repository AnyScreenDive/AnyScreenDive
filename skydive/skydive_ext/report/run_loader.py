"""Artifact loader, atomic writer, and canonical `run-card.json` builder."""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from skydive_ext.report.schema import RunCardModel, RunCardStatus
from skydive_ext.report.verdict import (
    effective_stage_outcome,
    resolve_summary_outcome,
    stage_outcome_class,
)

RUN_CARD_FILENAME = "run-card.json"


def atomic_write_text(path: Path | str, content: str, *, encoding: str = "utf-8") -> Path:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding=encoding) as fp:
            fp.write(content)
            fp.flush()
            with contextlib.suppress(OSError):
                os.fsync(fp.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    return target


def read_json_object(path: Path | str) -> dict[str, Any] | None:
    p = Path(path)
    if not p.is_file():
        return None
    with contextlib.suppress(OSError, ValueError):
        parsed = json.loads(p.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    return None


def read_jsonl_events(path: Path | str) -> list[dict[str, Any]]:
    """Read JSONL events tolerating a truncated trailing line after crash."""
    p = Path(path)
    if not p.is_file():
        return []
    events: list[dict[str, Any]] = []
    with contextlib.suppress(OSError):
        for raw_line in p.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            if isinstance(parsed, dict):
                events.append(parsed)
    return events


def load_run_artifacts(run_dir: Path | str) -> dict[str, Any]:
    out = Path(run_dir)
    events = read_jsonl_events(out / "events.jsonl")
    plan: dict[str, Any] | None = None
    summary = read_json_object(out / "summary.json")
    ticks: dict[int, list[dict[str, Any]]] = {}
    tools: list[dict[str, Any]] = []
    checkpoints: dict[int, list[dict[str, Any]]] = {}
    audits: dict[int, dict[str, Any]] = {}
    outcomes: dict[int, dict[str, Any]] = {}
    for ev in events:
        et = str(ev.get("event_type") or "")
        si = int(ev.get("stage_index") or 0)
        if et == "run_plan":
            plan = ev
        elif et == "tick":
            ticks.setdefault(si, []).append(ev)
        elif et == "tool":
            tools.append(ev)
        elif et == "checkpoint":
            checkpoints.setdefault(si, []).append(ev)
        elif et == "audit_result":
            audits[si] = ev
        elif et == "stage_outcome":
            outcomes[si] = ev
        elif et == "run_summary" and summary is None:
            summary = ev
    review = read_json_object(out / "review.json") or read_json_object(out / "pi-review.json")
    return {
        "run_dir": out,
        "events": events,
        "plan": plan,
        "summary": summary,
        "ticks": ticks,
        "tools": tools,
        "checkpoints": checkpoints,
        "audits": audits,
        "outcomes": outcomes,
        "review": review,
    }


def stage_ckpt_frame(
    stage_index: int,
    checkpoints: Mapping[int, list[dict[str, Any]]],
    outcomes: Mapping[int, dict[str, Any]],
    ticks: Mapping[int, list[dict[str, Any]]],
) -> str:
    cks = checkpoints.get(stage_index) or []
    for ck in reversed(cks):
        if fp := str(ck.get("frame_path") or "").strip():
            return fp
    out = outcomes.get(stage_index) or {}
    if isinstance(out.get("checkpoints"), list):
        for ck in reversed(out["checkpoints"]):
            if isinstance(ck, dict) and (fp := str(ck.get("frame_path") or "").strip()):
                return fp
    st_ticks = ticks.get(stage_index) or []
    for tk in reversed(st_ticks):
        if fp := str(tk.get("frame_path") or "").strip():
            return fp
    return ""


def build_run_card(run_dir: Path | str, *, status_override: RunCardStatus | None = None) -> RunCardModel:
    art = load_run_artifacts(run_dir)
    out_dir = Path(run_dir)
    plan = art["plan"] or {}
    summary = art["summary"] or {}
    review = art["review"]
    outcomes: dict[int, dict[str, Any]] = art["outcomes"]
    audits: dict[int, dict[str, Any]] = art["audits"]
    meta = dict(summary.get("meta") or plan.get("meta") or {})
    run_id = str(summary.get("run_id") or plan.get("run_id") or out_dir.name)
    case_name = str(summary.get("case_name") or plan.get("case_name") or run_id)
    plat_raw = str(summary.get("platform") or plan.get("platform") or "desktop").lower()
    platform = plat_raw if plat_raw in ("android", "ios", "harmony", "macos", "desktop", "web") else "desktop"
    has_write = bool(summary.get("has_write_action") or plan.get("has_write_action") or meta.get("has_write_action"))

    status: RunCardStatus
    outcome_val = None
    passed_flag = False
    inc_count = 0
    if status_override is not None:
        status = status_override
        outcome_val = "fail" if status_override in ("interrupted", "stopped", "failed") else None
    elif meta.get("interrupted"):
        status = "interrupted"
        outcome_val = "fail"
    elif summary:
        outcome_val, inc_count = resolve_summary_outcome(summary, review)
        if outcome_val == "pass":
            status, passed_flag = "passed", True
        elif outcome_val == "inconclusive":
            status, passed_flag = "inconclusive", False
        else:
            status, passed_flag = "failed", False
    elif outcomes or art["ticks"]:
        status = "running"
    else:
        status = "compiling"

    passed_stages = int(summary.get("passed_stages") or 0)
    failed_stages = int(summary.get("failed_stages") or 0)
    total_stages = int(summary.get("total_stages") or len(plan.get("stages") or ()))
    if not summary and outcomes:
        classes = [effective_stage_outcome(o, audits.get(si)) for si, o in outcomes.items() if o.get("status") != "skipped"]
        passed_stages = sum(1 for c in classes if c == "pass")
        failed_stages = sum(1 for c in classes if c == "fail")
        inc_count = sum(1 for c in classes if c == "inconclusive")

    failure_reason = str(meta.get("fatal_error") or "")
    if not failure_reason and not passed_flag:
        for si, out in sorted(outcomes.items()):
            cls = stage_outcome_class(out.get("status"), audits.get(si))
            if cls in ("fail", "inconclusive"):
                failure_reason = str(out.get("error") or (audits.get(si) or {}).get("why") or f"S{si}:{cls}")
                break

    rec_candidate = str(summary.get("recording_path") or "").strip()
    if rec_candidate:
        rec_file = Path(rec_candidate) if Path(rec_candidate).is_absolute() else (out_dir / rec_candidate)
        rec_path: str | None = rec_candidate if (rec_file.is_file() and rec_file.stat().st_size > 0) else None
    else:
        fallback = out_dir / "recording.mp4"
        rec_path = "recording.mp4" if (fallback.is_file() and fallback.stat().st_size > 0) else None

    return RunCardModel(
        run_id=run_id,
        case_name=case_name,
        platform=platform,  # type: ignore[arg-type]
        status=status,
        outcome=outcome_val,
        passed=passed_flag,
        passed_stages=passed_stages,
        failed_stages=failed_stages,
        inconclusive_count=inc_count,
        total_stages=total_stages,
        total_steps=int(summary.get("total_steps") or sum(len(v) for v in art["ticks"].values())),
        wall_ms=float(summary.get("wall_ms") or 0.0),
        has_write_action=has_write,
        has_video=bool(rec_path),
        recording_path=rec_path,
        report_path="report.html" if (out_dir / "report.html").is_file() else summary.get("report_path"),
        digest_path="digest.txt" if (out_dir / "digest.txt").is_file() else None,
        failure_reason=failure_reason,
        meta=meta,
    )


def write_run_card(run_dir: Path | str, *, status_override: RunCardStatus | None = None) -> Path:
    out_dir = Path(run_dir)
    card = build_run_card(out_dir, status_override=status_override)
    return atomic_write_text(out_dir / RUN_CARD_FILENAME, card.model_dump_json(indent=2) + "\n")
