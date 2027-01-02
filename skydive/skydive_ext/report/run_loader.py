"""Shared Pydantic-backed run artifact loader, metrics resolver, and canonical `run-card.json` writer."""

from __future__ import annotations

import contextlib
import json
import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from skydive_ext.report.media import probe_video_duration_ms
from skydive_ext.report.schema import CanonicalRunModel, select_representative_stage_frames
from skydive_ext.report.verdict import (
    FAIL_DISPOSITIONS,
    FAILURE_KINDS,
    RunOutcome,
    StageOutcomeClass,
    collect_inconclusive_entries,
    compute_run_outcome,
    effective_stage_outcome,
    normalize_has_write_action,
    outcome_to_digest_verdict,
    pi_stage_outcome_class,
    resolve_failure_kind,
    resolve_summary_outcome,
    resolve_verification_state,
    stage_outcome_class,
)

PI_REVIEW_FILENAME = "pi-review.json"
RUN_SEGMENTS_FILENAME = "run-segments.json"
STRONG_REVIEW_FILENAME = "strong-review.json"
RUN_CARD_FILENAME = "run-card.json"
MERGED_INTO_MARKER = ".merged_into.json"
_STATUS_LABELS = {
    "compiling": "正在拆解任务…", "running": "执行中…", "passed": "已完成",
    "failed": "未通过", "inconclusive": "无法判定", "stopped": "已停止", "interrupted": "已中断",
}
_TIMEOUT_ERROR_TOKENS = ("llm_timeout", "budget_exhausted", "wall_budget_exceeded", "timed out", "timeout")
_MANUAL_REASON_TOKENS = (
    "manual", "takeover", "user_cancel", "user cancel", "user_abort", "user abort",
    "user_stop", "user stop", "user_interrupt", "user interrupt", "手动", "接管",
)


def _is_timeout_or_budget_failure(failure_kind: str | None, fatal_error: str, meta: Mapping[str, Any]) -> bool:
    if str(failure_kind or "").strip().lower() in ("timeout", "wall_budget_exceeded"):
        return True
    if str(meta.get("failure_kind") or "").strip().lower() in ("timeout", "wall_budget_exceeded"):
        return True
    if str(meta.get("error_code") or "").strip().upper() in ("LLM_TIMEOUT", "BUDGET_EXHAUSTED"):
        return True
    blob = " ".join(
        str(x or "") for x in (fatal_error, meta.get("interrupt_reason"), meta.get("fatal_error"), meta.get("error"))
    ).lower()
    return any(tok in blob for tok in _TIMEOUT_ERROR_TOKENS)


def _is_manual_takeover(meta: Mapping[str, Any], fatal_error: str, *, failure_kind: str | None = None) -> bool:
    if meta.get("interrupted") is not True or _is_timeout_or_budget_failure(failure_kind, fatal_error, meta):
        return False
    if meta.get("manual_takeover") is True:
        return True
    if str(meta.get("interrupt_source") or "").strip().lower() in ("user", "manual"):
        return True
    reason = str(meta.get("interrupt_reason") or "").strip().lower()
    return any(tok in reason for tok in _MANUAL_REASON_TOKENS)
_V_ALIASES = {
    "impossible": "inconclusive", "inconclusive": "inconclusive", "pass": "pass", "passed": "pass",
    "fail": "fail", "failed": "fail", "timeout": "fail", "max_steps": "fail", "error": "fail", "skipped": "skipped",
}
_STAGE_STATUS_ALIASES = {
    **_V_ALIASES,
    "timeout": "timeout", "max_steps": "max_steps", "error": "error", "interrupted": "interrupted",
}
_MISSING_SUMMARY_FATAL = "missing summary.json (crashed or in-progress run)"


def compact_text(value: Any, max_len: int = 120) -> str:
    if value is None:
        return ""
    s = " ".join(str(value).split())
    return s if len(s) <= max_len else s[: max(1, max_len - 3)].rstrip() + "..."


def _is_superseded_outcome(out: Mapping[str, Any] | None) -> bool:
    if not isinstance(out, Mapping):
        return False
    meta = out.get("meta") if isinstance(out.get("meta"), Mapping) else {}
    return bool(
        str(out.get("status") or "").strip().lower() == "skipped"
        or out.get("superseded") is True
        or out.get("isSuperseded") is True
        or out.get("superseded_by_replan") is not None
        or meta.get("superseded_by_replan")
    )


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    try:
        tmp.write_text(text, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


def atomic_write_json(path: Path, data: Any) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def read_json_dict(path: Path | None) -> dict[str, Any] | None:
    if path is None or not path.is_file():
        return None
    with contextlib.suppress(Exception):
        if isinstance(loaded := json.loads(path.read_text(encoding="utf-8", errors="replace")), dict):
            return loaded
    return None


def read_events_jsonl(events_path: Path) -> list[dict[str, Any]]:
    if not events_path.is_file():
        return []
    out: list[dict[str, Any]] = []
    for raw in events_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line := raw.strip():
            with contextlib.suppress(Exception):
                if isinstance(obj := json.loads(line), dict):
                    out.append(obj)
    return out


def prefix_rel_path(path: Any, rel_prefix: str) -> str | None:
    if not isinstance(path, str):
        return None
    s = path.strip()
    while s.startswith("./"):
        s = s[2:]
    s = s.lstrip("/")
    if not s or s == "-":
        return None
    p = rel_prefix.strip("/")
    return s if (not p or s == p or s.startswith(f"{p}/")) else f"{p}/{s}"


def normalize_run_relative_path(raw: Any, run_dir: Path) -> str | None:
    if not isinstance(raw, str) or not (text := raw.strip()):
        return None
    root = run_dir.resolve()
    try:
        cand = Path(text).expanduser()
        if cand.is_absolute():
            res = cand.resolve()
        else:
            norm = text
            while norm.startswith("./"):
                norm = norm[2:]
            res = (root / norm).resolve()
        rel = res.relative_to(root).as_posix() if res.is_relative_to(root) else ""
    except (OSError, ValueError):
        return None
    return None if (not rel or rel == "." or rel.startswith("..")) else rel


def load_pi_review(run_dir: Path | None) -> dict[str, Any] | None:
    return read_json_dict(run_dir / PI_REVIEW_FILENAME) if run_dir is not None else None


def load_strong_review(run_dir: Path | None) -> dict[str, Any] | None:
    return read_json_dict(run_dir / STRONG_REVIEW_FILENAME) if run_dir is not None else None


def load_run_segments(run_dir: Path | None) -> list[dict[str, Any]]:
    data = read_json_dict(run_dir / RUN_SEGMENTS_FILENAME) if run_dir is not None else None
    if not data or not isinstance(data.get("segments"), list):
        return []
    out = []
    for raw in data["segments"]:
        if not isinstance(raw, dict):
            continue
        seg = dict(raw)
        if not seg.get("fatal_error") and run_dir is not None:
            rp = str(seg.get("rel_prefix") or (f"segments/{seg['segment_run_id']}" if seg.get("segment_run_id") else "")).strip("/")
            cs = read_json_dict(run_dir / rp / "summary.json") if rp else None
            if cs and isinstance(cs.get("meta"), dict) and (fe := str(cs["meta"].get("fatal_error") or cs["meta"].get("error") or "").strip()):
                seg["fatal_error"] = fe
        out.append(seg)
    return out


def load_summary_and_events(run_dir: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    summary, events = read_json_dict(run_dir / "summary.json") or {}, read_events_jsonl(run_dir / "events.jsonl")
    return (summary or next((ev for ev in reversed(events) if ev.get("event_type") == "run_summary"), {})), events


def pi_review_stage_map(pi_data: Mapping[str, Any] | None) -> dict[int, dict[str, Any]]:
    if not isinstance(pi_data, Mapping):
        return {}
    return {int(st["stage_index"]): dict(st) for st in (pi_data.get("stages") or ()) if isinstance(st, Mapping) and st.get("stage_index") is not None}


def collect_roi_crops(summary: Mapping[str, Any] | None, audits: Mapping[int, Mapping[str, Any]]) -> list[dict[str, Any]]:
    from skydive_ext.engine.roi_review import merge_roi_crops

    merged = merge_roi_crops([], (summary or {}).get("roi_crops"))
    for si in sorted(audits):
        if isinstance(audits[si].get("roi_crops"), list):
            merged = merge_roi_crops(merged, audits[si]["roi_crops"])
    return merged


def extract_setup_exec(summary: Mapping[str, Any] | None, events: Sequence[Mapping[str, Any]]) -> tuple[float | None, float]:
    meta = summary.get("meta") if (summary and isinstance(summary.get("meta"), Mapping)) else {}
    rs = (summary.get("setup_sec") if summary.get("setup_sec") is not None else meta.get("setup_sec")) if summary else None
    setup_sec = float(rs) if isinstance(rs, int | float) else None
    exec_start, last_ts, tick_ms, stage_ms = None, 0, 0.0, 0.0
    for ev in events:
        if isinstance(ts := ev.get("ts_ms") or ev.get("finished_at_ms") or ev.get("started_at_ms") or 0, int | float) and ts > last_ts:
            last_ts = int(ts)
        et = str(ev.get("event_type") or "").lower()
        if et == "checkpoint" and ev.get("label") == "exec_timer_start":
            d = ev.get("data") if isinstance(ev.get("data"), Mapping) else {}
            if setup_sec is None and isinstance(d.get("setup_sec"), int | float):
                setup_sec = float(d["setup_sec"])
            exec_start = int(d["exec_start_ms"]) if isinstance(d.get("exec_start_ms"), int | float) else (int(ev["ts_ms"]) if isinstance(ev.get("ts_ms"), int | float) and ev["ts_ms"] > 0 else exec_start)
        elif et == "tick" and isinstance(ev.get("elapsed_ms"), int | float):
            tick_ms += float(ev["elapsed_ms"])
        elif et == "stage_outcome" and isinstance(ev.get("elapsed_ms"), int | float):
            stage_ms += float(ev["elapsed_ms"])
    if summary:
        has_segs = int(meta.get("segment_count") or 1) > 1 or bool(meta.get("appended_segment_run_ids"))
        wm = float(summary["wall_ms"]) / 1000.0 if isinstance(summary.get("wall_ms"), int | float) and float(summary["wall_ms"]) > 0 else None
        exec_sec = next((float(c) for c in (summary.get("exec_wall_sec"), meta.get("exec_wall_sec"), summary.get("wall_sec"), wm) if isinstance(c, int | float)), 0.0)
        if has_segs and wm is not None and wm > exec_sec + 0.5:
            exec_sec = wm
    else:
        exec_sec = (last_ts - exec_start) / 1000.0 if (exec_start and last_ts >= exec_start) else (stage_ms / 1000.0 if stage_ms > 0 else tick_ms / 1000.0)
    return setup_sec, max(0.0, exec_sec)


def stage_ckpt_frame(
    s_idx: int, ckpts_by_stage: Mapping[int, Sequence[Mapping[str, Any]]],
    outcomes_by_stage: Mapping[int, Mapping[str, Any]], ticks_by_stage: Mapping[int, Sequence[Mapping[str, Any]]],
) -> str:
    out_cks = outcomes_by_stage.get(s_idx, {}).get("checkpoints")
    for seq in (ckpts_by_stage.get(s_idx, ()), out_cks if isinstance(out_cks, list) else (), ticks_by_stage.get(s_idx, ())):
        if fp := next((str(x["frame_path"]) for x in reversed(seq) if isinstance(x, Mapping) and x.get("frame_path")), ""):
            return fp
    return ""


def _merge_fatal(err: str | None, fatal: str) -> str | None:
    if not fatal or fatal in (err or ""):
        return err
    return f"{err}；中断原因：{fatal}" if err else fatal


def collect_run_state(
    summary: dict[str, Any] | None, events: Sequence[dict[str, Any]], *,
    segments: Sequence[dict[str, Any]] | None = None, recover_stranded: bool = True,
) -> dict[str, Any]:
    plan, ev_sum = None, None
    plan_st, outcomes, audits, ticks, ckpts, ckpts_all, seg_by_st = {}, {}, {}, {}, {}, {}, {}
    tools: list[dict[str, Any]] = []
    for ev in events:
        et = str(ev.get("event_type") or "").lower()
        if et == "run_plan":
            plan = dict(ev) if plan is None else {**plan, **{k: v for k, v in ev.items() if k != "stages" and v not in (None, "", [])}}
            for pos, st in enumerate(ev.get("stages") or ()):
                if isinstance(st, dict):
                    si = int(st.get("stage_index", st.get("index", pos)))
                    plan_st[si] = {**plan_st.get(si, {}), **{sk: sv for sk, sv in st.items() if sv not in (None, "", [])}}
        elif et == "run_summary":
            ev_sum = ev
        elif et == "stage_outcome":
            si = int(ev.get("stage_index", 0))
            outcomes[si] = dict(ev)
            if isinstance(ev.get("audit"), dict):
                audits[si] = ev["audit"]
        elif et in ("audit_result", "audit"):
            audits[int(ev.get("stage_index", 0))] = ev
        elif et == "tick":
            ticks.setdefault(int(ev.get("stage_index", 0)), []).append(ev)
        elif et == "checkpoint":
            si = int(ev.get("stage_index", -1))
            ckpts_all.setdefault(si, []).append(ev)
            if ev.get("label") not in ("exec_timer_start", "splitter_progress") and si > 0:
                ckpts.setdefault(si, []).append(ev)
        elif et == "tool":
            tools.append(ev)

    eff_sum = summary if summary else ev_sum
    for st in (eff_sum or {}).get("stages") or ():
        if isinstance(st, dict):
            si = int(st.get("stage_index", 0))
            outcomes[si] = dict(st)
            if isinstance(st.get("audit"), dict):
                audits[si] = st["audit"]
    if plan is not None and plan_st:
        plan["stages"] = [plan_st[k] for k in sorted(plan_st)]

    pm = eff_sum.get("meta") if (eff_sum and isinstance(eff_sum.get("meta"), dict)) else {}
    p_fatal = str(pm.get("fatal_error") or pm.get("error") or "").strip()
    p_iok = bool(pm["initial_ok"]) if "initial_ok" in pm else (bool(eff_sum.get("ok")) if eff_sum is not None else None)
    ns = [si for si, o in outcomes.items() if not _is_superseded_outcome(o)]
    has_ns, max_ns = bool(ns), max(ns, default=0)
    if recover_stranded:
        for si in sorted(outcomes):
            o = outcomes[si]
            if str(o.get("status") or "").strip().lower() == "skipped" and (not has_ns or (bool(p_fatal) and si > max_ns)):
                outcomes[si] = {**o, "status": "fail", "error": _merge_fatal(str(o.get("error") or "").strip() or None, p_fatal)}
        for si in sorted(plan_st):
            if si not in outcomes and not ticks.get(si) and ((not has_ns and (bool(p_fatal) or p_iok is False)) or (bool(p_fatal) and si > max_ns)):
                ps = plan_st[si]
                outcomes[si] = {
                    "stage_index": si, "stage_name": f"S{si}", "status": "fail", "steps": 0, "elapsed_ms": 0.0,
                    "goal": str(ps.get("action") or ps.get("action_goal") or ps.get("goal") or ps.get("name") or f"Stage {si}"),
                    "error": p_fatal or "启动中断（未执行）",
                }
    p_act = [si for si in sorted(set(outcomes) | set(ticks)) if (si in outcomes and not _is_superseded_outcome(outcomes[si])) or (si not in outcomes and bool(ticks.get(si)))]

    for seg in segments or ():
        if not isinstance(seg, dict):
            continue
        si_g, sid, slbl = int(seg.get("segment_index") or 2), str(seg.get("segment_run_id") or ""), str(seg.get("segment_label") or f"续段 {int(seg.get('segment_index') or 2)}")
        sf = str(seg.get("fatal_error") or "").strip()
        sst = [s for s in (seg.get("stages") or ()) if isinstance(s, dict) and s.get("stage_index") is not None]
        sns = [int(s["stage_index"]) for s in sst if not _is_superseded_outcome(s)]
        for pos, st in enumerate(sst):
            si, raw_st = int(st["stage_index"]), str(st.get("status") or ("pass" if st.get("ok") else "fail")).strip().lower()
            orph = raw_st == "skipped" and (not sns or (bool(sf) and si > max(sns, default=0)))
            eff_st = "fail" if orph else raw_st
            err = _merge_fatal(str(st.get("error") or "").strip() or None, sf) if orph else (str(st.get("error") or "").strip() or None)
            plan_st[si] = {"stage_index": si, "action": st.get("goal") or "", "assert": st.get("assert_spec") or ""}
            outcomes[si] = {
                "stage_index": si, "stage_name": f"S{si}", "goal": st.get("goal") or f"Stage {si}",
                "status": eff_st, "steps": int(st.get("steps") or 0), "elapsed_ms": float(st.get("elapsed_ms") or 0.0),
                "error": err, "checkpoints": [{"frame_path": st["frame_path"]}] if st.get("frame_path") else [],
            }
            if isinstance(st.get("audit"), dict):
                audits[si] = st["audit"]
            elif eff_st != "skipped" and (st.get("audit_reason") or st.get("needs_review") or st.get("ok") is not None or orph):
                eok = False if orph else bool(st.get("ok"))
                audits[si] = {
                    "stage_index": si, "ok": eok, "verdict": "pass" if eok else "fail", "why": str(st.get("audit_reason") or err or ""),
                    "tier": int(st["audit_tier"]) if str(st.get("audit_tier") or "").isdigit() else 1,
                    "frame_paths": list(st.get("frame_paths") or []), "key_points_checked": list(st.get("key_points") or []),
                    "meta": {"needs_review": bool(st.get("needs_review")) and eok, "review_reason": str(st.get("review_reason") or "")},
                }
            seg_by_st[si] = {"segment_index": si_g, "segment_run_id": sid, "segment_label": slbl, "wall_sec": seg.get("wall_sec"), "fatal_error": sf or None, "is_segment_start": pos == 0}

    return {
        "plan": plan, "summary": eff_sum, "plan_stages": plan_st, "outcomes_by_stage": outcomes,
        "audits_by_stage": audits, "ticks_by_stage": ticks, "ckpts_by_stage": ckpts, "ckpts_all": ckpts_all,
        "tools": tools, "segment_by_stage": seg_by_st,
        "stage_indices": sorted(i for i in (set(plan_st) | set(outcomes) | set(audits) | set(ticks) | set(ckpts)) if i > 0),
        "primary_fatal": p_fatal, "primary_initial_ok": p_iok, "primary_active_indices": p_act,
    }


def unresolved_scope_blockers(
    summary: dict[str, Any], events: list[dict[str, Any]], segments: Sequence[dict[str, Any]],
    init_st: Mapping[int, StageOutcomeClass], eff_st: Mapping[int, StageOutcomeClass], pi_map: Mapping[int, Mapping[str, Any]],
) -> list[str]:
    blockers: list[str] = []
    pst = collect_run_state(summary or None, events, segments=None, recover_stranded=True)
    p_init = {si: stage_outcome_class(o.get("status"), pst["audits_by_stage"].get(si)) for si, o in pst["outcomes_by_stage"].items() if not _is_superseded_outcome(o)}
    pf, piok = pst["primary_fatal"], pst["primary_initial_ok"]
    if not p_init and (pf or piok is False):
        blockers.append(f"primary failed with 0 stages: {pf or 'setup/run aborted'}")
    elif p_init and pf and (any(eff_st.get(si) != "pass" for si in p_init) or all(v == "pass" for v in p_init.values()) or not any(si in pi_map and bool(pi_map[si].get("final_passed")) for si in p_init)):
        blockers.append(f"primary fatal error: {pf}")
    for seg in segments:
        if not isinstance(seg, dict):
            continue
        si_g, sid, sf = int(seg.get("segment_index") or 2), str(seg.get("segment_run_id") or f"seg_{int(seg.get('segment_index') or 2)}"), str(seg.get("fatal_error") or "").strip()
        sis = [int(st["stage_index"]) for st in (seg.get("stages") or ()) if isinstance(st, dict) and st.get("stage_index") is not None and int(st["stage_index"]) in init_st] or [int(si) for si in (seg.get("stage_indices") or ()) if isinstance(si, int | float) and int(si) in init_st]
        if not sis and (seg.get("passed") is False or bool(sf)):
            blockers.append(f"segment {si_g} ({sid}) failed with 0 stages: {sf or 'segment aborted'}")
        elif sis and (seg.get("passed") is False or bool(sf)):
            hfail = any(eff_st.get(si) == "fail" for si in sis)
            hinc = (not hfail) and any(eff_st.get(si) == "inconclusive" for si in sis)
            if hfail or (bool(sf) and hinc) or (not hinc and (all(init_st.get(si) == "pass" for si in sis) or not any(si in pi_map and bool(pi_map[si].get("final_passed")) for si in sis))):
                blockers.append(f"segment {si_g} ({sid}) unresolved failure: {sf or 'segment failed'}")
    return blockers


def _collect_failures_and_reviews(
    stage_indices: Sequence[int], outcomes: Mapping[int, Mapping[str, Any]],
    audits: Mapping[int, Mapping[str, Any]], pi_map: Mapping[int, Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    fails, reviews = [], []
    for si in stage_indices:
        out = outcomes.get(si) or {}
        if _is_superseded_outcome(out):
            continue
        aud = audits.get(si) or (out.get("audit") if isinstance(out.get("audit"), Mapping) else None)
        am = aud.get("meta") if isinstance(aud, Mapping) and isinstance(aud.get("meta"), Mapping) else {}
        if si not in pi_map and isinstance(aud, Mapping) and aud.get("ok") is True and str(aud.get("verdict") or "").lower() == "pass" and am.get("needs_review") is True:
            fps = [str(p).strip() for p in (aud.get("frame_paths") or ()) if isinstance(p, str) and p.strip()]
            reviews.append({
                "stage_index": int(si), "goal": compact_text(out.get("goal") or out.get("stage_name") or f"Stage {si}", 160),
                "review_reason": compact_text(am.get("review_reason") or "弱证据通过，建议看帧复核", 200),
                "why": compact_text(aud.get("why") or "", 240), "observed": compact_text(am.get("observed") or "", 200),
                "frame_path": fps[-1] if fps else None, "frame_paths": fps,
                "flagged_key_points": [
                    {"kp_index": i, "point": compact_text(kp.get("point") or "", 200), "review_reason": compact_text(kp.get("review_reason") or "", 160), "frame_path": str(kp.get("frame_path") or "").strip() or None}
                    for i, kp in enumerate(aud.get("key_points_checked") or (), start=1) if isinstance(kp, Mapping) and kp.get("needs_review") is True
                ],
            })
        if stage_outcome_class(out.get("status"), aud) == "inconclusive":
            continue
        kps = aud.get("key_points_checked") if isinstance(aud, Mapping) and isinstance(aud.get("key_points_checked"), list) else ()
        kp_f = [
            {
                "stage_index": int(si), "kp_index": i, "point": compact_text(kp.get("point") or "", 240),
                "evidence": compact_text(kp.get("evidence") or "", 300), "observed": compact_text(kp.get("observed") or "", 240),
                "frame_path": str(kp.get("frame_path") or "") or None,
                "video_time_ms": float(kp["video_time_ms"]) if isinstance(kp.get("video_time_ms"), int | float) else None,
            }
            for i, kp in enumerate(kps, start=1) if isinstance(kp, Mapping) and kp.get("ok") is False
        ]
        fails.extend(kp_f)
        st_s = str(out.get("status") or "").lower()
        if not kp_f and (st_s in {"fail", "error", "timeout", "max_steps", "impossible"} or (isinstance(aud, Mapping) and (aud.get("ok") is False or str(aud.get("verdict") or "").lower() == "fail"))):
            fps = aud.get("frame_paths") if isinstance(aud, Mapping) else None
            fails.append({
                "stage_index": int(si), "kp_index": 0, "point": compact_text(out.get("goal") or out.get("stage_name") or f"Stage {si}", 240),
                "evidence": compact_text((aud or {}).get("why") or out.get("error") or st_s or "stage failed", 300),
                "observed": compact_text(am.get("observed") or "", 240),
                "frame_path": str(fps[-1] or "") or None if isinstance(fps, list) and fps else None, "video_time_ms": None,
            })
    if pi_map:
        fails = [fl for fl in fails if not (int(fl["stage_index"]) in pi_map and pi_stage_outcome_class(pi_map[int(fl["stage_index"])]) != "fail")]
        seen = {int(fl["stage_index"]) for fl in fails}
        for si, rev in sorted(pi_map.items()):
            if pi_stage_outcome_class(rev) == "fail" and si not in seen:
                out, ef = outcomes.get(si) or {}, rev.get("evidence_frames") if isinstance(rev.get("evidence_frames"), list) else []
                fails.append({
                    "stage_index": int(si), "kp_index": 0, "point": compact_text(out.get("goal") or out.get("stage_name") or f"Stage {si}", 240),
                    "evidence": compact_text(rev.get("reason") or rev.get("root_cause") or "Pi 复核确认失败", 300),
                    "observed": compact_text(rev.get("observed") or "", 240), "frame_path": str(ef[-1]) if ef else None, "video_time_ms": None,
                })
    return fails, reviews


@dataclass(slots=True)
class ResolvedRunMetrics:
    run_id: str
    case_name: str
    platform: str
    serial: str = "-"
    model: str = "-"
    incomplete: bool = False
    ok: bool = False
    outcome: RunOutcome = "fail"
    verdict: str = "FAIL"
    fatal_error: str = ""
    active_stage_indices: list[int] = field(default_factory=list)
    passed_stages: int = 0
    total_stages: int = 0
    inconclusive_count: int = 0
    inconclusive_stages: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, Any]] = field(default_factory=list)
    review_stages: list[dict[str, Any]] = field(default_factory=list)
    total_steps: int = 0
    setup_sec: float | None = None
    exec_sec: float = 0.0
    total_wall_sec: float | None = None
    failure_kind: str | None = None
    attempted_write_tools: list[str] = field(default_factory=list)
    audit_passed: int = 0
    audit_total: int = 0
    has_write_action: bool = False


def resolve_run_metrics(
    state: Mapping[str, Any], events: Sequence[Mapping[str, Any]], *, pi_data: Mapping[str, Any] | None = None,
    segments: Sequence[Mapping[str, Any]] = (), run_path: Path | None = None, default_platform: str = "unknown", prefer_active_total: bool = False,
) -> ResolvedRunMetrics:
    plan, eff_sum = state.get("plan") or {}, state.get("summary")
    outcomes, audits, ticks, ckpts, st_ids = state["outcomes_by_stage"], state["audits_by_stage"], state["ticks_by_stage"], state["ckpts_by_stage"], state["stage_indices"]
    run_id = str((eff_sum or {}).get("run_id") or plan.get("run_id") or (run_path.name if run_path else "unknown"))
    meta = eff_sum.get("meta") if (eff_sum and isinstance(eff_sum.get("meta"), Mapping)) else {}
    fatal, incomplete = str(meta.get("fatal_error") or meta.get("error") or ""), eff_sum is None
    if incomplete and not fatal:
        fatal = _MISSING_SUMMARY_FATAL
    active = [i for i in st_ids if (i in outcomes and not _is_superseded_outcome(outcomes[i])) or (i not in outcomes and bool(ticks.get(i)))]
    pi_map = pi_review_stage_map(pi_data)
    tot_st = len(active) if active and (prefer_active_total or segments) else int((eff_sum or {}).get("total_stages") or len(active) or len(st_ids))
    a_cls = [effective_stage_outcome(outcomes.get(i), audits.get(i), pi_map.get(i)) for i in active]
    has_sc = eff_sum is not None and (eff_sum.get("passed_stages") or eff_sum.get("failed_stages") or eff_sum.get("impossible_stages"))
    pass_st = sum(c == "pass" for c in a_cls) if (active and (segments or pi_map)) or not has_sc else int(eff_sum.get("passed_stages") or 0)
    inc_entries = collect_inconclusive_entries(active or st_ids, outcomes, audits, pi_map, lambda si: stage_ckpt_frame(si, ckpts, outcomes, ticks))
    pi_ov = isinstance(pi_data, Mapping) and str(pi_data.get("verdict") or "").strip().lower() == "override_pass" and pi_data.get("overall_passed") is True
    stageless = []
    if not pi_ov and not state["primary_active_indices"] and (state["primary_fatal"] or state["primary_initial_ok"] is False):
        stageless.append({"stage_index": 0, "kp_index": 0, "point": "主段执行", "evidence": compact_text(state["primary_fatal"] or "主段启动中断（0 阶段）", 300), "observed": "", "frame_path": None, "video_time_ms": None})
    for seg in segments:
        si_s, sfe = int(seg.get("segment_index") or 2), str(seg.get("fatal_error") or "").strip()
        s_act = [int(st["stage_index"]) for st in (seg.get("stages") or ()) if isinstance(st, Mapping) and st.get("stage_index") is not None and int(st["stage_index"]) in active]
        if not pi_ov and not s_act and (seg.get("passed") is False or bool(sfe)):
            if sfe and sfe not in fatal:
                fatal = f"{fatal}；续段 {si_s}：{sfe}" if fatal else f"续段 {si_s}：{sfe}"
            stageless.append({"stage_index": 0, "kp_index": 0, "point": compact_text(f"续段 {si_s} ({seg.get('segment_label') or f'续段 {si_s}'})", 240), "evidence": compact_text(sfe or "续段启动中断（0 阶段）", 300), "observed": "", "frame_path": None, "video_time_ms": None})
    sum_out, sum_inc = resolve_summary_outcome(eff_sum, pi_review=pi_data)
    inc_cnt = len(inc_entries) if active else sum_inc
    if incomplete or stageless:
        outcome: RunOutcome = "fail"
    elif active:
        outcome = compute_run_outcome(passed_stages=pass_st, failed_stages=sum(c == "fail" for c in a_cls), inconclusive_stages=inc_cnt, total_stages=len(active), has_fatal_error=bool(fatal) and not pi_ov, explicit_ok=(sum_out == "pass" and pass_st >= len(active)))
        if sum_out == "inconclusive" and outcome == "pass":
            outcome, inc_cnt = "inconclusive", max(inc_cnt, sum_inc, 1)
    else:
        outcome = sum_out
    tot_ticks = sum(
        1 for v in ticks.values() for t in v if str(t.get("action_verb") or "").strip().lower() != "reflect"
    )
    setup_s, exec_s = extract_setup_exec(eff_sum, events)
    ns_aud = [si for si, a in audits.items() if str(a.get("verdict") or "").lower() != "skipped" and (si in active or not active)]
    fails, reviews = _collect_failures_and_reviews(st_ids, outcomes, audits, pi_map)
    raw_wall = meta.get("total_wall_sec") if isinstance(meta.get("total_wall_sec"), int | float) else (eff_sum or {}).get("total_wall_sec")
    total_wall_sec = float(raw_wall) if isinstance(raw_wall, int | float) else None
    raw_tools = meta.get("attempted_write_tools") if isinstance(meta.get("attempted_write_tools"), list) else (eff_sum or {}).get("attempted_write_tools")
    attempted_tools = [str(x) for x in raw_tools if str(x).strip()] if isinstance(raw_tools, list) else []
    fk_raw = meta.get("failure_kind") if isinstance(meta.get("failure_kind"), str) else (eff_sum or {}).get("failure_kind")
    is_timeout_meta = _is_timeout_or_budget_failure(str(fk_raw) if fk_raw in FAILURE_KINDS else None, fatal, meta)
    derived_fk = None if incomplete else resolve_failure_kind(
        outcome=outcome, fatal_error=fatal, interrupted=bool(meta.get("interrupted")) and not is_timeout_meta,
        stages=[
            {"status": outcomes.get(i, {}).get("status"), "error": outcomes.get(i, {}).get("error"), "audit": audits.get(i)}
            for i in (active or st_ids)
        ],
    )
    if outcome in ("pass", "inconclusive"):
        failure_kind: str | None = None
    elif fk_raw in FAILURE_KINDS:
        failure_kind = str(fk_raw)
        if failure_kind in ("assertion_failed", "timeout") and derived_fk in ("max_steps", "wall_budget_exceeded"):
            failure_kind = derived_fk
        elif failure_kind == "assertion_failed" and (derived_fk == "interrupted" or (bool(meta.get("interrupted")) and not is_timeout_meta)):
            failure_kind = "interrupted"
    elif incomplete:
        failure_kind = None
    else:
        failure_kind = derived_fk
    return ResolvedRunMetrics(
        run_id=run_id, case_name=str((eff_sum or {}).get("case_name") or plan.get("case_name") or run_id),
        platform=str((eff_sum or {}).get("platform") or plan.get("platform") or default_platform),
        serial=str((eff_sum or {}).get("serial") or plan.get("serial") or "-"), model=str(plan.get("model") or "-"),
        incomplete=incomplete, ok=(not incomplete) and (outcome == "pass"), outcome=outcome,
        verdict=outcome_to_digest_verdict(outcome, incomplete=incomplete), fatal_error=fatal, active_stage_indices=active,
        passed_stages=pass_st, total_stages=tot_st, inconclusive_count=inc_cnt, inconclusive_stages=inc_entries,
        failures=fails + stageless, review_stages=reviews,
        total_steps=int((eff_sum or {}).get("total_steps") or 0) or (sum(int(o.get("steps") or 0) for o in outcomes.values()) or tot_ticks),
        setup_sec=setup_s, exec_sec=exec_s, total_wall_sec=total_wall_sec, failure_kind=failure_kind,
        attempted_write_tools=attempted_tools,
        audit_passed=sum((pi_stage_outcome_class(pi_map[si]) == "pass" if si in pi_map else str(audits[si].get("verdict") or "").lower() == "pass") for si in ns_aud),
        audit_total=len(ns_aud), has_write_action=normalize_has_write_action(meta, explicit=(eff_sum or {}).get("has_write_action") if eff_sum else plan.get("has_write_action")),
    )


def _ms_sec(ms: Any) -> float | None:
    return round(float(ms) / 1000.0, 3) if isinstance(ms, int | float) and ms >= 0 else None


def build_canonical_run_card(run_dir: str | Path, *, status_override: str | None = None) -> CanonicalRunModel:
    """Build a `@anyscreendive/protocol` `RunCardSchema` snapshot directly from `<run_dir>` artifacts."""
    from skydive_ext.engine.cross_stage_ledger import collect_ledger_entries_from_run

    out_dir = Path(run_dir).expanduser().resolve()
    rp = lambda raw: normalize_run_relative_path(raw, out_dir)  # noqa: E731
    summary, events = load_summary_and_events(out_dir)
    segs_raw, pi_raw, strong_raw = load_run_segments(out_dir), load_pi_review(out_dir), load_strong_review(out_dir)
    state = collect_run_state(summary or None, events, segments=segs_raw)
    m = resolve_run_metrics(state, events, pi_data=pi_raw, segments=segs_raw, run_path=out_dir, prefer_active_total=True)
    eff_sum, plan, outs, auds = state["summary"], state["plan"] or {}, state["outcomes_by_stage"], state["audits_by_stage"]
    ticks_m, ckpts_m, seg_st = state["ticks_by_stage"], state["ckpts_by_stage"], state["segment_by_stage"]
    pi_map, is_term = pi_review_stage_map(pi_raw), eff_sum is not None or isinstance(pi_raw, Mapping)
    eff_meta = (eff_sum or {}).get("meta") if isinstance((eff_sum or {}).get("meta"), Mapping) else {}
    is_timeout = _is_timeout_or_budget_failure(m.failure_kind, m.fatal_error, eff_meta)
    if status_override is not None and status_override in _STATUS_LABELS:
        status = status_override
        is_term = status in ("passed", "failed", "inconclusive", "stopped", "interrupted")
    elif is_timeout and is_term and m.outcome == "fail":
        status = "failed"
    elif eff_meta.get("interrupted") is True and not is_timeout:
        status = "interrupted"
    else:
        status = ("passed" if m.outcome == "pass" else ("inconclusive" if m.outcome == "inconclusive" else "failed")) if is_term else "running"
    if status in ("failed", "interrupted") and is_timeout:
        status_label = "执行超时"
    elif status == "interrupted":
        status_label = "已手动接管" if _is_manual_takeover(eff_meta, m.fatal_error, failure_kind=m.failure_kind) else "已中断"
    else:
        status_label = _STATUS_LABELS[status]

    def _norm_roi(items: Sequence[Any] | None, stage_idx: int | None = None) -> list[dict[str, Any]]:
        out = []
        for r in items or ():
            if isinstance(r, Mapping) and (cp := rp(r.get("cropPath") or r.get("crop_path"))):
                fp, box = rp(r.get("framePath") or r.get("frame_path")), [float(x) for x in (r.get("boxNorm") or r.get("box_norm") or ()) if isinstance(x, int | float)]
                si_v = r["stageIndex"] if r.get("stageIndex") is not None else r.get("stage_index", stage_idx)
                out.append({"framePath": fp, "frameUrl": fp, "cropPath": cp, "cropUrl": cp, "boxNorm": box if len(box) == 4 else [], "scale": float(r.get("scale") or 1.0), "purpose": str(r.get("purpose") or ""), "stageIndex": int(si_v) if si_v is not None else None})
        return out

    stages_p: list[dict[str, Any]] = []
    for si in state["stage_indices"]:
        ps, out, aud, rev, sg = state["plan_stages"].get(si, {}), outs.get(si) or {}, auds.get(si) or {}, pi_map.get(si), seg_st.get(si)
        raw_st = str(out.get("status") or "").strip().lower()
        out_meta = out.get("meta") if isinstance(out.get("meta"), Mapping) else {}
        sup_val = out.get("superseded_by_replan") if out.get("superseded_by_replan") is not None else out_meta.get("superseded_by_replan")
        sup_marked = _is_superseded_outcome(out)
        is_sup, eff_cls = sup_marked and rev is None, effective_stage_outcome(out, aud, rev) if (out or aud or rev) else None
        has_aud = bool(aud) and str(aud.get("verdict") or "").strip().lower() not in ("", "skipped")
        if is_sup and not has_aud:
            aud_v, aud_ok = "skipped", None
        else:
            aud_v = eff_cls if rev else _V_ALIASES.get(str(aud.get("verdict") or "").strip().lower())
            aud_ok = eff_cls == "pass" if rev else (False if aud_v == "inconclusive" else (bool(aud["ok"]) if isinstance(aud.get("ok"), bool) else (eff_cls == "pass" if eff_cls in ("pass", "fail") else None)))
        am = aud.get("meta") if isinstance(aud.get("meta"), Mapping) else {}
        nr = bool(am.get("needs_review") is True and aud_ok is True and rev is None)
        fps = [p for raw in (aud.get("frame_paths") or ()) if (p := rp(raw))]
        if not fps:
            fallback_raw: list[Any] = list(out.get("tick_frames") or ())
            if not fallback_raw:
                ck_items = [
                    *[c for c in ckpts_m.get(si, ()) if isinstance(c, Mapping) and c.get("frame_path")],
                    *[
                        c
                        for c in (out.get("checkpoints") if isinstance(out.get("checkpoints"), list) else ())
                        if isinstance(c, Mapping) and c.get("frame_path")
                    ],
                ]
                start_fps = [str(c["frame_path"]) for c in ck_items if str(c.get("label") or "") == "stage_start"]
                tick_fps = [
                    str(t["frame_path"])
                    for t in ticks_m.get(si, ())
                    if isinstance(t, Mapping) and t.get("frame_path")
                ]
                end_fps = [str(c["frame_path"]) for c in ck_items if str(c.get("label") or "") != "stage_start"]
                fallback_raw = [*start_fps, *tick_fps, *end_fps]
            fps = select_representative_stage_frames([p for raw in fallback_raw if (p := rp(raw))], limit=4)
        ckpt = rp(stage_ckpt_frame(si, ckpts_m, outs, ticks_m)) or (fps[-1] if fps else None)
        ckpt_ms = next((c["video_time_ms"] for c in reversed(ckpts_m.get(si, ())) if isinstance(c.get("video_time_ms"), int | float)), None)
        kps = []
        for i, kp in enumerate(aud.get("key_points_checked") or (), start=1):
            if not isinstance(kp, Mapping):
                continue
            kp_ok = bool(kp.get("ok", aud_ok is True))
            kv = _V_ALIASES.get(str(kp.get("verdict") or "").strip().lower()) or ("inconclusive" if (not kp_ok and aud_v == "inconclusive") else ("pass" if kp_ok else "fail"))
            kfp = rp(kp.get("frame_path"))
            kps.append({"index": i, "stageIndex": si, "point": str(kp.get("point") or ""), "ok": False if kv == "inconclusive" else kp_ok, "verdict": kv, "inconclusive": True if kv == "inconclusive" else None, "evidence": str(kp.get("evidence") or ""), "observed": str(kp["observed"]) if kp.get("observed") else None, "framePath": kfp, "frameURLString": kfp, "videoTimeSec": _ms_sec(kp.get("video_time_ms"))})
        vs = None
        if not is_sup or has_aud:
            if rev is not None:
                vs = resolve_verification_state(eff_cls, audit_ok=(eff_cls == "pass"), has_audit=True)
            else:
                vs = str(out.get("verification_state") or "").strip() or resolve_verification_state(
                    aud.get("verdict"), audit_ok=aud.get("ok") if isinstance(aud.get("ok"), bool) else None,
                    has_audit=has_aud,
                )
        obs = str(am.get("observed") or out.get("audit_observed") or "").strip() or None
        stage_status = "skipped" if (is_sup and not has_aud) else (eff_cls if rev else _STAGE_STATUS_ALIASES.get(raw_st, raw_st or None))
        final_reflection = str(out.get("final_reflection") or out.get("finalReflection") or "").strip() or None
        exec_observation = str(out.get("exec_observation") or out.get("execObservation") or "").strip() or None
        stage_doc: dict[str, Any] = {
            "index": si, "mode": str(ps.get("mode") or "vision"), "act": str(out.get("goal") or ps.get("action") or ps.get("goal") or f"Stage {si}"),
            "assertText": str(ps.get("assert") or ps.get("assert_spec") or "") or None, "execDone": bool(out) or bool(rev),
            "stageStatus": stage_status, "isSuperseded": is_sup,
            **({"supersededByReplan": int(sup_val)} if is_sup and isinstance(sup_val, int | float) and not isinstance(sup_val, bool) else {}),
            "auditPassed": aud_ok, "auditVerdict": aud_v, "auditTier": str(aud["tier"]) if aud.get("tier") is not None else None,
            "auditReason": str((rev or {}).get("reason") or aud.get("why") or out.get("error") or "") or None,
            "auditObserved": obs,
            **({"verificationState": vs} if vs else {}),
            **({"finalReflection": final_reflection} if final_reflection else {}),
            **({"execObservation": exec_observation} if exec_observation else {}),
            "auditNeedsReview": nr, "auditReviewReason": str(am.get("review_reason") or "") or None if nr else None,
            "frameRelativePath": ckpt, "frameURLString": ckpt, "framePaths": fps,
            "subActions": [str(s) for s in (ps.get("sub_actions") or ()) if str(s).strip()], "keyPoints": kps, "roiCrops": _norm_roi(aud.get("roi_crops"), si),
            "tStartSec": _ms_sec(out.get("video_start_ms")), "ckptTimeSec": _ms_sec(ckpt_ms if ckpt_ms is not None else out.get("video_end_ms")),
            "tEndSec": _ms_sec(out.get("video_end_ms")), "segmentIndex": int(sg["segment_index"]) if sg else None, "segmentLabel": str(sg["segment_label"]) if sg else None,
        }
        stages_p.append(stage_doc)

    ticks_p = []
    for si in sorted(ticks_m):
        for i, t in enumerate(ticks_m[si], start=1):
            elapsed = float(t.get("elapsed_ms") or 0.0)
            tmeta = t.get("meta") if isinstance(t.get("meta"), Mapping) else {}
            llm_ms = float(t.get("llm_ms") or 0.0) or (float(tmeta.get("ttft_ms") or 0.0) if isinstance(tmeta.get("ttft_ms"), int | float) else 0.0)
            total_ms = float(t.get("total_ms") or 0.0) or round(elapsed + llm_ms, 1)
            ticks_p.append({
                "id": f"S{si}.T{int(t.get('tick_index') or i)}", "tick": int(t.get("tick_index") or i), "stage": si,
                "mode": str(tmeta.get("mode") or ("s2" if t.get("reflection") else "s1")),
                "verb": str(t.get("action_verb") or ""),
                "actionSummary": compact_text(t.get("action_raw") or t.get("action_verb") or "", 140),
                "reasonNote": compact_text(t.get("thought") or t.get("action_error") or "", 180) or None,
                "durationMs": elapsed, "totalMs": total_ms, "llmMs": llm_ms,
                "isSkip": str(t.get("action_verb") or "").lower() == "done",
                "frameRelativePath": rp(t.get("frame_path")),
            })
    setup_tools_events = [t for t in state["tools"] if int(t.get("stage_index") or 0) <= 0]
    setup_p = [{"id": f"tool_{i}", "tool": str(t.get("tool_name") or ""), "label": str(t.get("tool_name") or ""), "status": "done" if t.get("ok", True) else "error", "detail": compact_text(t.get("summary") or t.get("error") or "", 160) or None, "durationMs": float(t.get("elapsed_ms") or 0.0)} for i, t in enumerate(setup_tools_events, start=1)]
    vid_rel, rep_rel = rp((eff_sum or {}).get("recording_path") or "recording.mp4"), rp((eff_sum or {}).get("report_path") or "report.html")
    vid_file_exists = bool(vid_rel and (out_dir / vid_rel).is_file() and (out_dir / vid_rel).stat().st_size > 0)
    vid_dur = probe_video_duration_ms(out_dir / vid_rel) if (vid_file_exists and vid_rel) else None
    has_vid = bool(vid_dur is not None and vid_dur > 0)
    has_rep = bool(rep_rel and (out_dir / rep_rel).is_file())
    poster = next((c for c in ("frames/ckpt_S01_settled.jpg", "frames/ckpt_S01.jpg", *(s["frameRelativePath"] for s in stages_p if s["frameRelativePath"]), *(t["frameRelativePath"] for t in ticks_p if t["frameRelativePath"]), "frames/tick_001.jpg") if c and (out_dir / c).is_file()), None)
    max_ev_ms = max((float(ev[k]) for ev in events for k in ("video_time_ms", "video_end_ms") if isinstance(ev.get(k), int | float)), default=0.0)
    tl_ms = max(max_ev_ms, float(vid_dur or 0.0)) + sum(float(s.get("video_duration_ms") or s.get("wall_ms") or 0.0) for s in segs_raw)
    tu = ((eff_sum or {}).get("meta") or {}).get("token_usage") if isinstance((eff_sum or {}).get("meta"), Mapping) else None
    tu_dict = {k: int(tu[k]) for k in ("input", "output", "cached") if isinstance(tu.get(k), int | float)} if isinstance(tu, Mapping) else {}
    pi_card = None
    if isinstance(pi_raw, Mapping):
        pi_card = {
            "verdict": pi_raw.get("verdict"), "overallPassed": bool(pi_raw.get("overall_passed")), "outcome": pi_raw.get("outcome") or ("pass" if pi_raw.get("overall_passed") else "fail"),
            "inconclusiveCount": int(pi_raw.get("inconclusive_count") or 0), "summary": str(pi_raw.get("summary") or ""), "rootCause": pi_raw.get("root_cause"), "model": pi_raw.get("model"), "reviewedAtMs": pi_raw.get("reviewed_at_ms"),
            "stages": [{"stageIndex": int(st["stage_index"]), "originalPassed": st.get("original_passed"), "finalPassed": bool(st.get("final_passed")), "finalVerdict": st.get("final_outcome") or ("pass" if st.get("final_passed") else "fail"), "disposition": st.get("disposition"), "reason": str(st.get("reason") or ""), "initialReason": st.get("initial_reason"), "observed": st.get("observed"), "rootCause": st.get("root_cause"), "evidenceFrames": [p for f in (st.get("evidence_frames") or ()) if (p := rp(f))], "retryRunId": st.get("retry_run_id"), "retryVideoPath": rp(st.get("retry_video_path"))} for st in (pi_raw.get("stages") or ()) if isinstance(st, Mapping) and st.get("stage_index") is not None],
            "retries": [{"retryRunId": str(rt["retry_run_id"]), "stageIndices": list(rt.get("stage_indices") or []), "passed": bool(rt.get("passed")), "retryOutcome": rt.get("retry_outcome") or ("pass" if rt.get("passed") else "fail"), "retryStages": list(rt.get("retry_stages") or []), "retryWallSec": rt.get("retry_wall_sec", rt.get("wall_sec")), "wallSec": rt.get("wall_sec"), "videoPath": rp(rt.get("video_path")), "summary": str(rt.get("summary") or "")} for rt in (pi_raw.get("retries") or ()) if isinstance(rt, Mapping) and rt.get("retry_run_id")],
        }
    segs_card = [{"segmentIndex": int(s.get("segment_index") or 2), "segmentRunId": str(s.get("segment_run_id") or ""), "segmentLabel": str(s.get("segment_label") or ""), "stageIndices": list(s.get("stage_indices") or []), "passed": bool(s.get("passed")), "wallSec": s.get("wall_sec"), "fatalError": s.get("fatal_error"), "videoPath": rp(s.get("video_path")), "videoDurationMs": s.get("video_duration_ms"), "videoDurationSec": _ms_sec(s.get("video_duration_ms")) if isinstance(s.get("video_duration_ms"), int | float) and float(s["video_duration_ms"]) > 0 else None} for s in segs_raw]
    ledger_p = [{"key": k, "value": str(r.get("value") or ""), "stageIndex": int(r.get("stageIndex") or r.get("stage_index") or 0), "framePath": (fp := rp(r.get("framePath") or r.get("frame_path"))), "frameUrl": fp, "source": str(r.get("source") or "visual"), "verified": bool(r.get("verified"))} for r in collect_ledger_entries_from_run(eff_sum, auds) if isinstance(r, Mapping) and (k := str(r.get("key") or "").strip())]
    pi_fail = isinstance(pi_raw, Mapping) and (pi_raw.get("overall_passed") is False or str(pi_raw.get("verdict") or "").strip().lower() in FAIL_DISPOSITIONS)
    pi_err_src = (
        pi_raw.get("root_cause") if isinstance(pi_raw, Mapping) and pi_raw.get("retries") else
        (pi_raw.get("root_cause") or pi_raw.get("summary") if isinstance(pi_raw, Mapping) else "")
    )
    pi_err = (str(pi_err_src or "").strip() or None) if pi_fail else None
    err_text = (("" if (m.fatal_error == _MISSING_SUMMARY_FATAL and pi_err) else m.fatal_error) or pi_err or None) if is_term else None
    raw_transitions = eff_meta.get("app_transitions") if isinstance(eff_meta.get("app_transitions"), list) else (eff_sum or {}).get("app_transitions")
    app_transitions = [t for x in (raw_transitions if isinstance(raw_transitions, list) else ()) if (t := str(x or "").strip())]
    raw_rec_err = eff_meta.get("recording_error") if eff_meta.get("recording_error") is not None else (eff_sum or {}).get("recording_error")
    recording_error = (str(raw_rec_err).strip() or None) if raw_rec_err is not None else None
    return CanonicalRunModel(
        runId=m.run_id, status=status, statusLabel=status_label, outcome=m.outcome if is_term else None,
        failureKind=m.failure_kind if is_term else None,
        inconclusiveCount=m.inconclusive_count, hasWriteAction=m.has_write_action,
        attemptedWriteTools=list(m.attempted_write_tools), isTerminal=is_term, stages=stages_p,
        ticks=ticks_p, wallSec=round(m.exec_sec, 3) if (is_term or m.exec_sec > 0) else None,
        totalWallSec=m.total_wall_sec, hasVideo=has_vid,
        has_video=has_vid, recording_path=vid_rel if has_vid else None,
        errorText=err_text, stagesPassed=m.passed_stages, totalStages=m.total_stages,
        reportURLString=rep_rel if has_rep else None, videoURLString=vid_rel if has_vid else None, posterURLString=poster,
        runDirectoryPath=str(out_dir), hasReportFile=has_rep, totalTimelineSec=round(tl_ms / 1000.0, 3) if tl_ms > 0 else (round(m.exec_sec, 3) if m.exec_sec > 0 else None),
        strongReview=strong_raw, piReview=pi_card, segments=segs_card, setupSteps=setup_p, roiCrops=_norm_roi(collect_roi_crops(eff_sum, auds)),
        crossStageLedger=ledger_p, appTransitions=app_transitions, recordingError=recording_error,
        startedAtMs=int(plan.get("started_at_ms") or (eff_sum or {}).get("started_at_ms") or 0) or None, tokenUsage=tu_dict or None,
    )


build_run_card = build_canonical_run_card
read_jsonl_events = read_events_jsonl


def write_run_card(run_dir: str | Path, *, status_override: str | None = None) -> Path:
    out_dir = Path(run_dir)
    path = out_dir / RUN_CARD_FILENAME
    atomic_write_text(path, build_canonical_run_card(out_dir, status_override=status_override).model_dump_json(indent=2) + "\n")
    return path
