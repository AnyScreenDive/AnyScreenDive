"""Pi review write-back, targeted retry merge, and continuation segment append."""

from __future__ import annotations

import contextlib
import json
import re
import shutil
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from skydive_ext.report.digest import write_agent_manifest, write_run_digest
from skydive_ext.report.html_report import write_html_report
from skydive_ext.report.media import probe_video_duration_ms as _probe_video_duration_ms
from skydive_ext.report.report_hygiene import normalize_assertion_updates
from skydive_ext.report.run_loader import (
    MERGED_INTO_MARKER,
    PI_REVIEW_FILENAME,
    RUN_SEGMENTS_FILENAME,
    atomic_write_json,
    collect_run_state,
    load_pi_review,
    load_run_segments,
    load_summary_and_events,
    normalize_run_relative_path,
    pi_review_stage_map,
    prefix_rel_path,
    read_events_jsonl,
    unresolved_scope_blockers,
    write_run_card,
)
from skydive_ext.report.verdict import (
    INCONCLUSIVE_DISPOSITIONS,
    PASS_DISPOSITIONS,
    StageOutcomeClass,
    compute_run_outcome,
    has_explicit_stage_evidence,
    is_explicit_stage_pass,
    pi_stage_outcome_class,
    resolve_pi_stage_disposition,
    stage_outcome_class,
)
from skydive_ext.report.verdict import VALID_PI_VERDICTS as _VALID_VERDICTS

_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SEG_KEYS = ("segment_index", "segment_run_id", "segment_label", "stage_indices", "passed", "fatal_error", "wall_sec", "video_path", "video_duration_ms")


def _archive_pair(
    primary_run_dir: str | Path, child_run_dir: str | Path, *, child_label: str,
    bucket: str, raw_id: str, fallback: str, filenames: tuple[str, ...],
) -> tuple[Path, Path, str, str, Path]:
    p_dir, c_dir = Path(primary_run_dir).expanduser().resolve(), Path(child_run_dir).expanduser().resolve()
    if not p_dir.is_dir():
        raise FileNotFoundError(f"Primary run directory does not exist: {p_dir}")
    if not c_dir.is_dir():
        raise FileNotFoundError(f"{child_label} run directory does not exist: {c_dir}")
    if p_dir == c_dir:
        raise ValueError(f"Primary run directory and {child_label.lower()} run directory must be different")
    cid = _SAFE_ID_RE.sub("_", (raw_id or "").strip()).strip("._") or fallback
    root, dst = (p_dir / bucket).resolve(), (p_dir / bucket / cid).resolve()
    if not dst.is_relative_to(root) or dst == root:
        raise ValueError(f"Unsafe {bucket} id: {raw_id!r}")
    (dst / "frames").mkdir(parents=True, exist_ok=True)
    for fn in filenames:
        if (src := c_dir / fn).is_file():
            shutil.copy2(src, dst / fn)
    if (fsrc := c_dir / "frames").is_dir():
        for ff in fsrc.iterdir():
            if ff.is_file():
                shutil.copy2(ff, dst / "frames" / ff.name)
    return p_dir, c_dir, cid, f"{bucket}/{cid}", dst


def _regenerate_artifacts(target_dir: Path, *, regenerate_report: bool) -> list[str]:
    if not regenerate_report:
        with contextlib.suppress(Exception):
            write_run_card(target_dir)
        return []
    warnings: list[str] = []
    for lbl, fn in (("report.html", write_html_report), ("digest.txt", write_run_digest), ("agent-manifest.json", write_agent_manifest), ("run-card.json", write_run_card)):
        try:
            fn(target_dir)
        except Exception as exc:
            warnings.append(f"{lbl}: {exc}")
    return warnings


def _collect_all_stage_state(run_dir: Path, summary: dict[str, Any], events: list[dict[str, Any]]) -> tuple[dict[int, StageOutcomeClass], dict[int, str], set[int]]:
    segments = load_run_segments(run_dir)
    st = collect_run_state(summary or None, events, segments=segments, recover_stranded=True)
    state, needs_rev, skipped = {}, {}, set()
    for si, o in sorted(st["outcomes_by_stage"].items()):
        if str(o.get("status") or "").strip().lower() == "skipped":
            skipped.add(si)
            continue
        aud = st["audits_by_stage"].get(si) or (o.get("audit") if isinstance(o.get("audit"), dict) else None)
        cls = stage_outcome_class(o.get("status"), aud if isinstance(aud, dict) else None)
        state[si] = cls
        if cls == "pass" and isinstance(aud, dict) and isinstance(am := aud.get("meta"), dict) and am.get("needs_review") is True:
            needs_rev[si] = str(am.get("review_reason") or "").strip()
    for seg in segments:
        if not (seg.get("stages") or ()) and (seg.get("passed") is False or bool(str(seg.get("fatal_error") or "").strip())):
            rp, soff = str(seg.get("rel_prefix") or (f"segments/{seg['segment_run_id']}" if seg.get("segment_run_id") else "")).strip("/"), int(seg.get("stage_offset") or 0)
            for cev in read_events_jsonl(run_dir / rp / "events.jsonl") if rp else ():
                if str(cev.get("event_type") or "").lower() == "run_plan":
                    for pos, ps in enumerate(cev.get("stages") or (), start=1):
                        if isinstance(ps, dict):
                            state[soff + int(ps.get("stage_index", ps.get("index", pos)))] = "fail"
    return state, needs_rev, skipped


def _extract_retry_bundle(retry_dir: Path, retry_id: str, rel_prefix: str) -> dict[str, Any]:
    from skydive_ext.report.unified_html_report import build_unified_report_data

    summary, _ = load_summary_and_events(retry_dir)
    sm = summary.get("meta") if isinstance(summary.get("meta"), dict) else {}
    fatal, run_ok = str(sm.get("fatal_error") or sm.get("error") or "").strip(), bool(summary.get("ok", False))
    ss, wm = (float(sm["setup_sec"]) if isinstance(sm.get("setup_sec"), int | float) else 0.0), summary.get("wall_ms")
    wall_s = (round(ss, 2) if (float(wm) / 1000.0 < 0.05 and ss > 0.0) else round(float(wm) / 1000.0, 2)) if isinstance(wm, int | float) else (round(ss, 2) if ss > 0.0 else None)
    vsrc = retry_dir / "recording.mp4"
    vrel, vdur = (f"{rel_prefix}/recording.mp4" if vsrc.is_file() else None), (_probe_video_duration_ms(vsrc) if vsrc.is_file() else None)
    rep = build_unified_report_data(retry_dir, asset_prefix=rel_prefix)
    meta, stages = rep.get("meta") or {}, rep.get("stages") or []
    vdur = float(meta["duration_ms"]) if (vdur is None and isinstance(meta.get("duration_ms"), int | float)) else vdur
    reasons, fails, obs, ev_f, film, seen_f = [], [], [], [], [], set()
    skips = {int(st["index"]) for st in stages if isinstance(st, dict) and st.get("skipped") and st.get("index") is not None}

    def _add(fp: str | None) -> None:
        if fp and fp not in ev_f:
            ev_f.append(fp)

    assertions = []
    for a in rep.get("all_assertions") or ():
        if not isinstance(a, dict) or (ast := int(a.get("stage_index") or 1)) in skips:
            continue
        fp, efs = str(a.get("frame") or "").strip() or None, []
        _add(fp)
        for ef in a.get("evidence_frames") or ():
            if isinstance(ef, dict) and (efu := str(ef.get("url") or "").strip()):
                efr = prefix_rel_path(ef.get("rel"), rel_prefix) or efu
                _add(efr)
                efs.append({"url": efu, "rel": efr, "index": int(ef.get("index") or len(efs) + 1), "is_primary": bool(ef.get("is_primary"))})
        et, ob = str(a.get("evidence") or "").strip(), str(a.get("observed") or "").strip()
        if et and et not in reasons:
            reasons.append(et)
        if not a.get("ok", True) and et and et not in fails:
            fails.append(et)
        if ob and ob not in obs:
            obs.append(ob)
        assertions.append({"text": str(a.get("point") or "").strip(), "ok": bool(a.get("ok", True)), "evidence": et, "observed": ob, "frame_path": prefix_rel_path(a.get("frame_rel"), rel_prefix) or fp, "evidence_frames": efs, "video_ms": a.get("video_time_ms"), "video_source": vrel, "stage_index": ast})

    actions = []
    for idx, act in enumerate(rep.get("all_actions") or (), start=1):
        if not isinstance(act, dict):
            continue
        pr, por = prefix_rel_path(act.get("pre_frame_rel"), rel_prefix) or str(act.get("pre_frame") or "").strip() or None, prefix_rel_path(act.get("post_frame_rel"), rel_prefix) or str(act.get("post_frame") or "").strip() or None
        _add(por or pr)
        actions.append({**{k: act.get(k) for k in ("error", "annotation", "badge", "title", "note", "mode", "is_reflect", "dom_hit", "ok", "elapsed_ms", "video_start_ms", "video_time_ms", "pre_is_fallback")}, "step_index": idx, "retry_stage_index": int(act.get("stage_index") or 1), "pre_frame_rel": pr, "post_frame_rel": por, "video_source": vrel, "fw": int(act.get("fw") or meta.get("fw") or 672), "fh": int(act.get("fh") or meta.get("fh") or 1470)})
    for st in stages:
        if isinstance(st, dict) and not st.get("skipped"):
            if (ssum := str(st.get("summary") or "").strip()) and ssum not in reasons:
                reasons.append(ssum)
            if not st.get("ok") and ssum and ssum not in fails:
                fails.append(ssum)
            for f in st.get("filmstrip") or ():
                if isinstance(f, dict) and (fr := prefix_rel_path(f.get("rel"), rel_prefix) or str(f.get("url") or "").strip()) and fr not in seen_f:
                    seen_f.add(fr)
                    _add(fr)
                    film.append({"index": len(film) + 1, "rel": fr, "label": str(f.get("label") or f"补跑帧 #{len(film) + 1}"), "video_time_ms": f.get("video_time_ms")})
    if fatal:
        reasons.append(fatal)
        if not run_ok:
            fails.append(fatal)
    act_st = [st for st in stages if isinstance(st, dict) and not st.get("skipped")]
    retry_stages = [
        {
            "stage_index": int(st.get("index") or i),
            "status": str(st.get("status") or ("pass" if st.get("ok") else "fail")),
            "ok": bool(st.get("ok")),
            "skipped": bool(st.get("skipped")),
            "steps": int(st.get("action_count") or st.get("steps") or 0),
            "elapsed_ms": round(float(st.get("elapsed_ms") or 0.0), 1),
            "summary": str(st.get("summary") or "").strip(),
        }
        for i, st in enumerate(stages, start=1) if isinstance(st, dict)
    ]
    raw_out = str(summary.get("outcome") or "").strip().lower()
    if run_ok:
        retry_outcome = "pass"
    elif raw_out == "inconclusive" or (
        raw_out not in ("pass", "fail")
        and int(summary.get("inconclusive_count") or 0) + int(summary.get("impossible_stages") or 0) > 0
        and not int(summary.get("failed_stages") or 0)
    ):
        retry_outcome = "inconclusive"
    else:
        retry_outcome = "fail"
    return {
        "retry_run_id": retry_id, "passed": run_ok, "outcome": retry_outcome,
        "total_steps": len(actions), "wall_sec": wall_s,
        "passed_stages": int(meta.get("passed_stages") or sum(bool(st.get("ok")) for st in act_st)),
        "total_stages": int(meta.get("total_stages") or len(act_st)), "fatal_error": fatal or None,
        "stages": retry_stages,
        "video_path": vrel, "video_duration_ms": vdur, "assertions": assertions, "actions": actions,
        "filmstrip": film, "evidence_frames": ev_f[:16], "auto_observed": obs[-1] if obs else "",
        "auto_reason": (fails[-1] if fails else (reasons[-1] if reasons else "")) if not run_ok else (reasons[-1] if reasons else ""),
    }


def _preserve_initial_meta(summary: dict[str, Any]) -> dict[str, Any]:
    meta = dict(summary.get("meta") or {}) if isinstance(summary.get("meta"), dict) else {}
    if "initial_ok" not in meta:
        meta.update({"initial_ok": bool(summary.get("ok", False)), "initial_outcome": str(summary.get("outcome") or ("pass" if summary.get("ok") else "fail")), "initial_passed_stages": int(summary.get("passed_stages") or 0), "initial_failed_stages": int(summary.get("failed_stages") or 0), "initial_impossible_stages": int(summary.get("impossible_stages") or 0)})
    return meta


def _clear_failure_kind_on_non_fail(summary: dict[str, Any], meta: dict[str, Any], *, outcome: str) -> None:
    if outcome not in ("pass", "inconclusive"):
        return
    prior_fk = str(summary.get("failure_kind") or meta.get("failure_kind") or "").strip()
    if prior_fk:
        meta.setdefault("initial_failure_kind", prior_fk)
    meta.pop("failure_kind", None)
    summary["failure_kind"] = None


def _sync_summary_stages(summary: dict[str, Any], merged: dict[int, dict[str, Any]]) -> None:
    """Synchronize persisted stage status/audit/verification_state with Pi review/retry resolutions."""
    from skydive_ext.report.verdict import pi_stage_outcome_class, resolve_verification_state

    stages = summary.get("stages")
    if not isinstance(stages, list) or not merged:
        return
    for st in stages:
        if not isinstance(st, dict) or st.get("stage_index") is None:
            continue
        si = int(st["stage_index"])
        rev = merged.get(si)
        if rev is None:
            continue
        cls = pi_stage_outcome_class(rev)
        aud = dict(st["audit"]) if isinstance(st.get("audit"), dict) else {"stage_index": si}
        why = str(rev.get("reason") or rev.get("root_cause") or aud.get("why") or "").strip()
        if cls == "pass":
            aud.update({"verdict": "pass", "ok": True})
            st["status"] = "pass"
            st["error"] = None
        elif cls == "inconclusive":
            aud.update({"verdict": "inconclusive", "ok": False})
            st["status"] = "inconclusive"
        else:
            aud.update({"verdict": "fail", "ok": False})
            st["status"] = "fail"
        if why:
            aud["why"] = why
        st["audit"] = aud
        st["verification_state"] = resolve_verification_state(aud["verdict"], audit_ok=aud["ok"], has_audit=True)


def apply_pi_review(run_dir: str | Path, payload: dict[str, Any], *, regenerate_report: bool = True) -> dict[str, Any]:
    """Persist Pi's review verdict into `pi-review.json`, update `summary.json`, `run-card.json`, and reports."""
    target_dir = Path(run_dir).expanduser().resolve()
    if not target_dir.is_dir():
        raise FileNotFoundError(f"Run directory does not exist: {target_dir}")
    summary, events = load_summary_and_events(target_dir)
    segments = load_run_segments(target_dir)
    init_st, needs_rev, skipped_ids = _collect_all_stage_state(target_dir, summary, events)
    existing = load_pi_review(target_dir) or {}
    raw_v = str(payload.get("verdict") or existing.get("verdict") or "confirm_fail").strip().lower()
    if raw_v not in _VALID_VERDICTS:
        raise ValueError(f"Invalid verdict '{raw_v}'; expected one of {sorted(_VALID_VERDICTS)}")
    ex_map = pi_review_stage_map(existing)
    ex_st = {si: pi_stage_outcome_class(st) for si, st in ex_map.items()}
    if raw_v == "confirm_pass":
        if unres := [si for si, c in sorted(init_st.items()) if c != "pass" and ex_st.get(si) != "pass"]:
            raise ValueError(f"verdict='confirm_pass' cannot be used because stage(s) {', '.join(f'S{s}' for s in unres)} did not pass initially; use verdict='override_pass', 'confirm_inconclusive', or 'confirm_fail'.")
        if pb := unresolved_scope_blockers(summary, events, segments, init_st, {**init_st, **{si: c for si, c in ex_st.items() if si in init_st or not init_st}}, ex_map):
            raise ValueError(f"verdict='confirm_pass' cannot be used because of unresolved failure(s) ({'; '.join(pb)}); use verdict='override_pass' to overturn a failure or 'confirm_fail' to confirm failure.")
        sm = summary.get("meta") if isinstance(summary.get("meta"), dict) else {}
        if not init_st and (bool(sm["initial_ok"]) if "initial_ok" in sm else (bool(summary.get("ok")) if summary else None)) is False:
            raise ValueError("verdict='confirm_pass' cannot be used on a failed run; use verdict='override_pass', 'confirm_inconclusive', or 'confirm_fail'.")

    sum_txt = str(payload.get("summary") or existing.get("summary") or "").strip()
    rc = str(payload.get("root_cause") or payload.get("rootCause") or existing.get("root_cause") or "").strip() or None
    model = str(payload.get("model") or existing.get("model") or "").strip() or None
    merged = {si: dict(st) for si, st in ex_map.items()}
    explicit_stage_ids: set[int] = {si for si, st in ex_map.items() if has_explicit_stage_evidence(st)}
    incoming = payload.get("stages") or payload.get("stageUpdates") or payload.get("stage_updates") or []

    for raw in incoming:
        if not isinstance(raw, dict) or (ri := raw.get("stage_index", raw.get("stageIndex"))) is None or (int(ri) in skipped_ids and init_st):
            continue
        si, prev = int(ri), merged.get(int(ri), {})
        o_st: StageOutcomeClass | None = raw.get("original_outcome") or prev.get("original_outcome") or init_st.get(si)
        o_ok = raw["original_passed"] if raw.get("original_passed") is not None else (prev["original_passed"] if prev.get("original_passed") is not None else (o_st == "pass" if o_st is not None else None))
        f_ok, disp, f_out = resolve_pi_stage_disposition(raw_stage=raw, prev_stage=prev, top_verdict=raw_v, orig_state=o_st)
        rf = raw.get("evidence_frames") if "evidence_frames" in raw else raw.get("evidenceFrames")
        norm_ef = list(dict.fromkeys(nf for f in rf if (nf := normalize_run_relative_path(f, target_dir)))) if isinstance(rf, list) else list(prev.get("evidence_frames") or [])
        raw_au = raw.get("assertion_updates") if "assertion_updates" in raw else raw.get("assertionUpdates")
        norm_au = normalize_assertion_updates(raw_au) if raw_au is not None else list(prev.get("assertion_updates") or [])
        raw_rsn, raw_obs = str(raw.get("reason") or "").strip(), str(raw.get("observed") or "").strip()
        raw_ev = {"reason": raw_rsn, "observed": raw_obs, "evidence": raw.get("evidence"), "evidence_frames": norm_ef if isinstance(rf, list) else [], "assertion_updates": norm_au if raw_au is not None else []}
        was_inc = o_st == "inconclusive" or init_st.get(si) == "inconclusive" or (bool(prev) and pi_stage_outcome_class(prev) == "inconclusive")
        prev_pass_ev = bool(prev) and pi_stage_outcome_class(prev) == "pass" and has_explicit_stage_evidence(prev)
        has_inc_pass_ev = has_explicit_stage_evidence(raw_ev) or prev_pass_ev
        if was_inc and f_out == "pass" and not has_inc_pass_ev:
            f_ok, disp, f_out = False, "confirm_inconclusive", "inconclusive"
        if raw_v == "confirm_pass":
            if f_out != "pass":
                raise ValueError(f"verdict='confirm_pass' requires stage S{si} to have final_passed=true; use verdict='confirm_fail' or 'confirm_inconclusive' otherwise.")
            if o_st is not None and o_st != "pass" and ex_st.get(si) != "pass":
                raise ValueError(f"verdict='confirm_pass' cannot confirm stage S{si} which did not pass initially; use verdict='override_pass' to overturn.")
        ir = str((raw.get("initial_reason") if "initial_reason" in raw else raw.get("initialReason")) or prev.get("initial_reason") or "").strip() or None
        if ir is None and o_ok is True and si in needs_rev:
            ir = f"初审通过（待复核：{needs_rev[si]}）" if needs_rev[si] else "初审通过（弱证据待复核）"
        rtv = raw.get("retry_video_path") or prev.get("retry_video_path")
        prev_rsn = str(prev.get("reason") or "").strip()
        eff_rsn = raw_rsn or (prev_rsn if (not was_inc or f_out != "pass" or prev_pass_ev) else "") or ("" if (was_inc and raw_v == "override_pass") else sum_txt)
        merged[si] = {
            "stage_index": si, "original_passed": o_ok, "original_outcome": o_st, "final_passed": f_ok, "final_outcome": f_out,
            "disposition": disp, "reason": eff_rsn, "initial_reason": ir,
            "observed": str(raw_obs or prev.get("observed") or "").strip() or None,
            "root_cause": str(raw.get("root_cause") or raw.get("rootCause") or prev.get("root_cause") or ("" if f_ok else (rc or ""))).strip() or None,
            "evidence_frames": norm_ef,
            "retry_run_id": raw.get("retry_run_id") or prev.get("retry_run_id"), "retry_video_path": normalize_run_relative_path(rtv, target_dir) if rtv else None,
            **({"assertion_updates": norm_au} if norm_au else {}),
        }
        if has_explicit_stage_evidence(merged[si]):
            explicit_stage_ids.add(si)
    if not incoming:
        if raw_v == "confirm_pass":
            for si, rsn in needs_rev.items():
                merged.setdefault(si, {"stage_index": si, "original_passed": True, "original_outcome": "pass", "final_passed": True, "final_outcome": "pass", "disposition": "confirm_pass", "reason": sum_txt or "Pi 复核关键帧确认已满足断言", "initial_reason": f"初审通过（待复核：{rsn}）" if rsn else "初审通过（弱证据待复核）", "observed": None, "root_cause": None, "evidence_frames": [], "retry_run_id": None, "retry_video_path": None})
        elif raw_v == "confirm_inconclusive":
            for si, ic in init_st.items():
                if ic != "pass":
                    merged.setdefault(si, {"stage_index": si, "original_passed": False, "original_outcome": ic, "final_passed": False, "final_outcome": "inconclusive", "disposition": raw_v, "reason": sum_txt or "Pi 复核确认环境/前置不可判定", "observed": None, "root_cause": rc, "evidence_frames": [], "retry_run_id": None, "retry_video_path": None})
        elif raw_v == "override_pass" and not unresolved_scope_blockers(summary, events, segments, init_st, init_st, ex_map):
            for si, ic in init_st.items():
                if ic == "fail":
                    merged.setdefault(si, {"stage_index": si, "original_passed": False, "original_outcome": ic, "final_passed": True, "final_outcome": "pass", "disposition": raw_v, "reason": sum_txt or "Pi 复核截图确认已满足断言", "observed": None, "root_cause": None, "evidence_frames": [], "retry_run_id": None, "retry_video_path": None})

    retries = {str(rt["retry_run_id"]): dict(rt) for src in (existing.get("retries") or (), payload.get("retries") or ()) for rt in src if isinstance(rt, dict) and rt.get("retry_run_id")}
    eff_st = {**init_st, **{si: pi_stage_outcome_class(st) for si, st in merged.items() if si in init_st or not init_st}}
    tot_s, p_s, i_s, f_s = (len(eff_st) if eff_st else int(summary.get("total_stages") or 0)), sum(v == "pass" for v in eff_st.values()), sum(v == "inconclusive" for v in eff_st.values()), sum(v == "fail" for v in eff_st.values())
    if raw_v == "confirm_pass" and (f_s > 0 or i_s > 0):
        raise ValueError(f"verdict='confirm_pass' requires all non-skipped stages to pass, but {', '.join(f'S{s}' for s, c in sorted(eff_st.items()) if c != 'pass')} did not pass.")
    explicit_map = {si: merged[si] for si in explicit_stage_ids if si in merged}
    blockers = unresolved_scope_blockers(summary, events, segments, init_st, eff_st, explicit_map)
    has_explicit_pass = any(is_explicit_stage_pass(st) for st in explicit_map.values())
    has_passing_retry = any(bool(rt.get("passed")) for rt in retries.values())
    ov_clr = raw_v == "override_pass" and has_explicit_pass and f_s == 0 and i_s == 0
    sum_was_inc = (not eff_st) and (
        str(summary.get("outcome") or "").strip().lower() == "inconclusive"
        or int(summary.get("inconclusive_count") or 0) > 0
        or int(summary.get("impossible_stages") or 0) > 0
    )
    if raw_v == "confirm_fail" or f_s > 0 or (blockers and not ov_clr and not (raw_v == "retry_passed" and has_passing_retry) and raw_v != "retry_inconclusive"):
        run_out = "fail"
    elif i_s > 0 or raw_v in INCONCLUSIVE_DISPOSITIONS or (sum_was_inc and not has_explicit_pass and not (raw_v == "retry_passed" and has_passing_retry)):
        run_out = "inconclusive"
    else:
        run_out = "pass" if (raw_v in PASS_DISPOSITIONS or (bool(eff_st) and bool(summary.get("ok")))) else "fail"
    ov_p, inc_cnt = run_out == "pass", (i_s if i_s > 0 else (1 if run_out == "inconclusive" else 0))
    doc = {"version": 1, "reviewed_at_ms": int(time.time() * 1000), "reviewer": "pi", "model": model, "verdict": raw_v, "outcome": run_out, "overall_passed": ov_p, "inconclusive_count": inc_cnt, "summary": sum_txt, "root_cause": rc, "stages": [merged[i] for i in sorted(merged)], "retries": list(retries.values())}
    atomic_write_json(target_dir / PI_REVIEW_FILENAME, doc)
    if summary:
        meta = _preserve_initial_meta(summary)
        meta.update({"pi_review_verdict": raw_v, "pi_review_outcome": run_out, "pi_review_overall_passed": ov_p, "pi_review_inconclusive_count": inc_cnt, **({"pi_review_summary": sum_txt} if sum_txt else {}), **({"pi_review_root_cause": rc} if rc else {}), **({"merged_retry_run_ids": list(retries)} if retries else {})})
        has_write = bool(summary.get("has_write_action") or summary.get("hasWriteAction") or payload.get("has_write_action"))
        _sync_summary_stages(summary, merged)
        _clear_failure_kind_on_non_fail(summary, meta, outcome=run_out)
        summary.update({"ok": ov_p, "passed": ov_p, "outcome": run_out, "inconclusive_count": inc_cnt, "impossible_stages": i_s, "has_write_action": has_write, "meta": meta, **({"passed_stages": p_s, "failed_stages": f_s, "total_stages": tot_s} if eff_st else {})})
        atomic_write_json(target_dir / "summary.json", summary)
    warnings = _regenerate_artifacts(target_dir, regenerate_report=regenerate_report)
    return {"ok": True, "run_id": str(summary.get("run_id") or target_dir.name), "run_dir": str(target_dir), "verdict": raw_v, "outcome": run_out, "passed": ov_p, "overall_passed": ov_p, "passed_stages": p_s, "failed_stages": f_s, "inconclusive_stages": i_s, "inconclusive_count": inc_cnt, "total_stages": tot_s, "summary": sum_txt, "root_cause": rc, "report_path": str(target_dir / "report.html"), "pi_review": doc, **({"warnings": warnings} if warnings else {})}


def merge_retry_run(
    primary_run_dir: str | Path, retry_run_dir: str | Path, *, target_stage_indices: Sequence[int] | None = None,
    summary: str = "", root_cause: str = "", model: str = "", regenerate_report: bool = True,
) -> dict[str, Any]:
    """Archive a targeted retry run into `<primary_run_dir>/retries/<retry_run_id>/` and merge reports."""
    r_dir_p = Path(retry_run_dir).expanduser().resolve()
    r_sum, _ = load_summary_and_events(r_dir_p) if r_dir_p.is_dir() else ({}, [])
    p_dir, r_dir, rt_id, rp, _ = _archive_pair(primary_run_dir, retry_run_dir, child_label="Retry", bucket="retries", raw_id=str(r_sum.get("run_id") or r_dir_p.name), fallback=f"retry_{int(time.time())}", filenames=("recording.mp4", "summary.json", "events.jsonl", "digest.txt"))
    p_sum, p_evs = load_summary_and_events(p_dir)
    bundle, (init_st, _, _) = _extract_retry_bundle(r_dir, rt_id, rp), _collect_all_stage_state(p_dir, p_sum, p_evs)
    targets = [i for i in sorted({int(x) for x in (target_stage_indices or ()) if int(x) > 0}) if not init_st or i in init_st] or [i for i, c in sorted(init_st.items()) if c != "pass"] or ([max(init_st)] if init_st else [])
    rt_outcome = str(bundle.get("outcome") or ("pass" if bundle["passed"] else "fail"))
    rt_ok = rt_outcome == "pass"
    disp = {"pass": "retry_passed", "inconclusive": "retry_inconclusive"}.get(rt_outcome, "retry_failed")
    lbl, diag, bf = ("、".join(f"S{i}" for i in targets) if targets else "失败阶段"), summary.strip() or root_cause.strip(), str(bundle.get("fatal_error") or "").strip()
    abort = (not rt_ok) and bool(bf) and int(bundle.get("total_steps") or 0) == 0
    retry_root = root_cause.strip() or (bf if abort else "") or str(bundle.get("auto_reason") or "").strip()
    if not retry_root and not rt_ok:
        retry_root = "retry_inconclusive" if rt_outcome == "inconclusive" else "retry_failed"
    if abort:
        eff_sum, eff_rsn = f"定向补跑 {lbl} 启动失败（{bf}），已记录到初次报告。", f"补跑启动失败：{bf}"
    elif rt_outcome == "inconclusive":
        eff_sum = f"定向补跑 {lbl} 结论为无法判定（inconclusive，{bundle['passed_stages']}/{bundle['total_stages']} 步），已记录到初次报告。"
        eff_rsn = bundle["auto_reason"] or eff_sum
    else:
        eff_sum = (f"Pi 复核诊断（{lbl}）：{diag}；定向补跑（{bundle['passed_stages']}/{bundle['total_stages']} 步 · {bundle['wall_sec'] or 0:.1f}s）已通过并合并入报告。" if (diag and rt_ok) else (f"定向补跑 {lbl} 已通过（{bundle['passed_stages']}/{bundle['total_stages']} 步），结果已合并到初次报告。" if rt_ok else f"定向补跑 {lbl} 仍未通过（{bundle['auto_reason'] or '断言未满足'}），已记录到初次报告。"))
        eff_rsn = bundle["auto_reason"] or eff_sum
    stages_in = [{"stage_index": si, "original_passed": init_st.get(si) == "pass", "original_outcome": init_st.get(si), "final_passed": rt_ok, "final_outcome": {"pass": "pass", "inconclusive": "inconclusive"}.get(rt_outcome, "fail"), "disposition": disp, "reason": eff_rsn, "observed": bundle["auto_observed"] or None, "root_cause": retry_root or None, "evidence_frames": bundle["evidence_frames"], "retry_run_id": rt_id, "retry_video_path": bundle["video_path"]} for si in targets]
    retry_rec = {**{k: bundle.get(k) for k in ("passed_stages", "total_stages", "wall_sec", "video_path", "video_duration_ms", "assertions", "actions", "evidence_frames")}, "retry_run_id": rt_id, "retry_outcome": rt_outcome, "retry_stages": bundle.get("stages") or [], "retry_wall_sec": bundle.get("wall_sec"), "stage_indices": targets, "passed": rt_ok, "total_steps": bundle.get("total_steps", len(bundle["actions"])), "fatal_error": bf or None, "diagnosis": diag, "summary": eff_sum, "filmstrip": bundle.get("filmstrip") or []}
    child_has_write = bool(r_sum.get("has_write_action") or r_sum.get("hasWriteAction"))
    res = apply_pi_review(p_dir, {"verdict": disp, "summary": eff_sum, "root_cause": retry_root or None, "model": model.strip() or None, "has_write_action": child_has_write, "stages": stages_in, "retries": [retry_rec]}, regenerate_report=regenerate_report)
    atomic_write_json(r_dir / MERGED_INTO_MARKER, {"kind": "retry", "primary_run_id": str(p_sum.get("run_id") or p_dir.name), "primary_run_dir": str(p_dir), "retry_run_id": rt_id, "merged_at_ms": int(time.time() * 1000)})
    return res


def _mark_orphaned(rec: dict[str, Any], sf: str | None) -> None:
    rec.update({"orphaned_replan": True, "status": "fail", "ok": False})
    pe = str(rec.get("error") or "").strip()
    if sf and sf not in pe:
        rec["error"] = f"{pe}；中断原因：{sf}" if pe else sf
    rec["audit_reason"] = str(rec.get("audit_reason") or "").strip() or str(rec.get("error") or sf or "重规划中断")
    for kp in rec.get("key_points") or ():
        if isinstance(kp, dict):
            kp["ok"] = False
            ev = str(kp.get("evidence") or "").strip()
            kp["evidence"] = (f"{ev}；中断原因：{sf}" if ev else str(rec["audit_reason"])) if (sf and sf not in ev) else (ev or str(rec["audit_reason"]))


def append_segment_run(
    primary_run_dir: str | Path, segment_run_dir: str | Path, *, segment_label: str = "", model: str = "", regenerate_report: bool = True,
) -> dict[str, Any]:
    """Archive a same-task continuation segment into `<primary>/segments/<seg_id>/` and merge reports."""
    from skydive_ext.engine.cross_stage_ledger import (
        merge_segment_evidence_into_summary,
        remap_ledger_entries,
    )
    from skydive_ext.engine.roi_review import remap_roi_crops
    from skydive_ext.report.unified_html_report import build_unified_report_data

    p_dir_p, s_dir_p = Path(primary_run_dir).expanduser().resolve(), Path(segment_run_dir).expanduser().resolve()
    if p_dir_p.is_dir() and (p_dir_p / MERGED_INTO_MARKER).is_file():
        raise ValueError("Primary run directory is itself a merged child run; append continuation segments to the root primary run.")
    p_sum, p_evs = load_summary_and_events(p_dir_p) if p_dir_p.is_dir() else ({}, [])
    s_sum, s_evs = load_summary_and_events(s_dir_p) if s_dir_p.is_dir() else ({}, [])
    p_id, raw_sid = str(p_sum.get("run_id") or p_dir_p.name), str(s_sum.get("run_id") or s_dir_p.name)
    if s_dir_p.is_dir() and (mp := s_dir_p / MERGED_INTO_MARKER).is_file():
        with contextlib.suppress(Exception):
            if isinstance(mk := json.loads(mp.read_text(encoding="utf-8", errors="replace")), dict) and (pp := str(mk.get("primary_run_id") or "").strip()) and pp != p_id:
                raise ValueError(f"Segment run '{raw_sid}' was already merged into '{pp}'.")
    if (pp := str(p_sum.get("platform") or "").strip().lower()) and (sp := str(s_sum.get("platform") or "").strip().lower()) and pp != sp:
        raise ValueError(f"Cannot append {sp} segment '{raw_sid}' into {pp} primary run '{p_id}'.")

    p_dir, s_dir, seg_id, rp, arch_dir = _archive_pair(primary_run_dir, segment_run_dir, child_label="Segment", bucket="segments", raw_id=raw_sid, fallback=f"seg_{int(time.time())}", filenames=("recording.mp4", "summary.json", "events.jsonl", "digest.txt", "goal.txt", "prompts.json"))
    existing = load_run_segments(p_dir)
    ex_pos = next((i for i, s in enumerate(existing) if str(s.get("segment_run_id") or "") == seg_id), None)
    if ex_pos is not None:
        s_off, seg_idx = int(existing[ex_pos].get("stage_offset") or 0), int(existing[ex_pos].get("segment_index") or (ex_pos + 2))
    else:
        pst = collect_run_state(p_sum or None, p_evs, segments=None, recover_stranded=False)
        s_off = max([*pst["stage_indices"], *(int(si) for seg in existing for si in (seg.get("stage_indices") or ()) if isinstance(si, int | float))], default=0)
        seg_idx = len(existing) + 2

    lbl = segment_label.strip() or f"续段 {seg_idx}"
    s_rep = build_unified_report_data(arch_dir, asset_prefix=rp, include_segments=False)
    s_meta, s_rep_st, sst = s_rep.get("meta") or {}, s_rep.get("stages") or [], collect_run_state(s_sum or None, s_evs, segments=None, recover_stranded=False)
    s_plans, s_outs, s_auds = sst["plan_stages"], sst["outcomes_by_stage"], sst["audits_by_stage"]
    vsrc = arch_dir / "recording.mp4"
    vrel, vdur = (f"{rp}/recording.mp4" if vsrc.is_file() else None), (_probe_video_duration_ms(vsrc) if vsrc.is_file() else None)
    if vsrc.is_file() and vdur is None and isinstance(s_meta.get("duration_ms"), int | float):
        vdur = float(s_meta["duration_ms"])
    s_wall, s_steps = float(s_sum.get("wall_ms") or s_meta.get("wall_ms") or vdur or 0.0), int(s_sum.get("total_steps") or s_meta.get("total_actions") or 0)
    s_sm = s_sum.get("meta") if isinstance(s_sum.get("meta"), dict) else {}
    s_fatal = str(s_sm.get("fatal_error") or s_sm.get("error") or "").strip() or None
    raw_ns = [int(st["index"]) for st in s_rep_st if isinstance(st, dict) and st.get("index") is not None and str((s_outs.get(int(st["index"])) or {}).get("status") or st.get("status") or "").strip().lower() != "skipped"]

    seg_recs, g_ids, seg_rev = [], [], []
    for st in s_rep_st:
        if not isinstance(st, dict) or st.get("index") is None:
            continue
        li, gi = int(st["index"]), s_off + int(st["index"])
        g_ids.append(gi)
        ro, pl = s_outs.get(li) or {}, s_plans.get(li) or {}
        raw_aud = s_auds.get(li) or (ro.get("audit") if isinstance(ro.get("audit"), dict) else None)
        rw_aud = None
        if isinstance(raw_aud, dict):
            rw_aud = {**raw_aud, "stage_index": gi}
            if isinstance(raw_aud.get("frame_paths"), list):
                rw_aud["frame_paths"] = [x for p in raw_aud["frame_paths"] if (x := prefix_rel_path(p, rp)) is not None]
            if isinstance(raw_aud.get("key_points_checked"), list):
                rw_aud["key_points_checked"] = [{**kp, **({"frame_path": prefix_rel_path(kp["frame_path"], rp)} if kp.get("frame_path") else {})} for kp in raw_aud["key_points_checked"] if isinstance(kp, dict)]
            if isinstance(raw_aud.get("roi_crops"), list):
                rw_aud["roi_crops"] = remap_roi_crops(raw_aud["roi_crops"], rel_prefix=rp, stage_offset=s_off, default_stage_index=gi)
            if isinstance(raw_aud.get("cross_stage_ledger"), list):
                rw_aud["cross_stage_ledger"] = remap_ledger_entries(raw_aud["cross_stage_ledger"], rel_prefix=rp, stage_offset=s_off)
        ro_st, rep_st = str(ro.get("status") or "").strip().lower(), str(st.get("status") or ("pass" if st.get("ok") else "fail")).strip().lower()
        st_status, st_ok = ("fail" if (ro_st == "skipped" and not st.get("skipped") and rep_st == "fail") else (ro_st or rep_st)), bool(st.get("ok"))
        st_goal, st_assert = str(ro.get("goal") or st.get("goal") or pl.get("action") or f"阶段 {gi}").strip(), str(st.get("assert_spec") or pl.get("assert") or pl.get("assert_spec") or "").strip()
        st_nr = bool(st.get("needs_review")) and st_ok and st_status != "skipped"
        st_rr = str(st.get("review_reason") or "").strip() if st_nr else ""
        fps = list(dict.fromkeys([fp for fp in ((rw_aud or {}).get("frame_paths") or ()) if isinstance(fp, str) and fp] + [fr for fi in (st.get("filmstrip") or ()) if isinstance(fi, dict) and (fr := prefix_rel_path(fi.get("rel"), rp))]))
        kps = [{"index": i, "stage_index": gi, "point": str(a.get("point") or "").strip(), "ok": bool(a.get("ok", st_ok)), "evidence": str(a.get("evidence") or "").strip(), "observed": str(a.get("observed") or "").strip() or None, "frame_path": prefix_rel_path(a.get("frame_rel"), rp), "video_time_ms": a.get("video_time_ms")} for i, a in enumerate(st.get("assertions") or (), start=1) if isinstance(a, dict)]
        rec = {"stage_index": gi, "local_stage_index": li, "segment_index": seg_idx, "segment_run_id": seg_id, "segment_label": lbl, "status": st_status, "ok": st_ok, "steps": int(ro.get("steps") or st.get("action_count") or 0), "elapsed_ms": round(float(ro.get("elapsed_ms") or st.get("elapsed_ms") or 0.0), 1), "goal": st_goal, "assert_spec": st_assert, "error": str(ro.get("error") or "").strip() or None, "audit_tier": str((rw_aud or {}).get("tier") or st.get("audit_tier") or "1"), "audit_reason": str((rw_aud or {}).get("why") or st.get("summary") or "").strip(), "needs_review": st_nr, "review_reason": st_rr or None, "frame_paths": fps, "frame_path": fps[-1] if fps else None, "video_start_ms": st.get("video_start_ms"), "video_end_ms": st.get("video_end_ms"), "key_points": kps, "audit": rw_aud}
        if (st_status == "skipped" and (not raw_ns or (bool(s_fatal) and li > max(raw_ns, default=0)))) or (ro_st == "skipped" and st_status == "fail") or (not ro_st and st_status == "fail" and bool(s_fatal)):
            _mark_orphaned(rec, s_fatal)
        seg_recs.append(rec)
        if st_nr:
            seg_rev.append({"stage_index": gi, "name": st_goal, "assert_text": st_assert, "audit_reason": rec["audit_reason"], "review_reason": st_rr or "弱证据通过，建议看帧复核", "frame_paths": [str((p_dir / fp).resolve()) for fp in fps]})

    act_s = [s for s in seg_recs if s["status"] != "skipped"]
    if not act_s and seg_recs:
        for r in seg_recs:
            _mark_orphaned(r, s_fatal)
        seg_ok = False
    else:
        seg_ok = (bool(s_sum.get("ok")) if "ok" in s_sum else (bool(act_s) and all(s["ok"] for s in act_s))) and bool(act_s) and all(s["ok"] for s in act_s) and not bool(s_fatal)
    entry = {"segment_index": seg_idx, "segment_run_id": seg_id, "segment_label": lbl, "rel_prefix": rp, "stage_offset": s_off, "stage_indices": g_ids, "appended_at_ms": int(time.time() * 1000), "model": model.strip() or None, "passed": seg_ok, "fatal_error": s_fatal, "wall_ms": round(s_wall, 1), "wall_sec": round(s_wall / 1000.0, 2), "total_steps": s_steps, "video_path": vrel, "video_duration_ms": vdur, "stages": seg_recs}
    updated = [*existing[:ex_pos], entry, *existing[ex_pos + 1 :]] if ex_pos is not None else [*existing, entry]
    atomic_write_json(p_dir / RUN_SEGMENTS_FILENAME, {"version": 1, "segments": updated})

    all_init, all_nr, _ = _collect_all_stage_state(p_dir, p_sum, p_evs)
    ex_pi = load_pi_review(p_dir)
    pi_map = pi_review_stage_map(ex_pi)
    eff_st = {**all_init, **{si: pi_stage_outcome_class(st) for si, st in pi_map.items() if si in all_init or not all_init}}
    tot_s, p_s, i_s, f_s = len(eff_st), sum(v == "pass" for v in eff_st.values()), sum(v == "inconclusive" for v in eff_st.values()), sum(v == "fail" for v in eff_st.values())
    pi_v = str((ex_pi or {}).get("verdict") or "").lower()
    seg_out = compute_run_outcome(passed_stages=p_s, failed_stages=f_s, inconclusive_stages=i_s, total_stages=tot_s, has_fatal_error=bool(unresolved_scope_blockers(p_sum, p_evs, updated, all_init, eff_st, pi_map)) or pi_v == "confirm_fail", explicit_ok=(seg_ok and (tot_s > 0 or bool(p_sum.get("ok")))))
    seg_out = "inconclusive" if (pi_v == "confirm_inconclusive" and seg_out == "pass") else seg_out
    eff_p = seg_out == "pass"
    if isinstance(ex_pi, dict) and (ex_pi.get("overall_passed") != eff_p or ex_pi.get("outcome") != seg_out):
        atomic_write_json(p_dir / PI_REVIEW_FILENAME, {**ex_pi, "overall_passed": eff_p, "outcome": seg_out, "inconclusive_count": i_s})

    if p_sum:
        meta = _preserve_initial_meta(p_sum)
        meta.setdefault("initial_total_stages", int(p_sum.get("total_stages") or 0))
        meta.setdefault("initial_wall_ms", float(p_sum.get("wall_ms") or 0.0))
        meta.setdefault("initial_total_steps", int(p_sum.get("total_steps") or 0))
        if "initial_exec_wall_sec" not in meta and isinstance(meta.get("exec_wall_sec"), int | float):
            meta["initial_exec_wall_sec"] = float(meta["exec_wall_sec"])
        tot_wall = float(meta["initial_wall_ms"]) + sum(float(s.get("wall_ms") or 0.0) for s in updated)
        tot_wall_sec = round(tot_wall / 1000.0, 2)
        tot_steps = int(meta["initial_total_steps"]) + sum(int(s.get("total_steps") or 0) for s in updated)
        meta.update({"appended_segment_run_ids": [str(s["segment_run_id"]) for s in updated], "segment_count": 1 + len(updated), "total_wall_sec": tot_wall_sec})
        has_write = bool(p_sum.get("has_write_action") or p_sum.get("hasWriteAction") or s_sum.get("has_write_action") or s_sum.get("hasWriteAction"))
        _clear_failure_kind_on_non_fail(p_sum, meta, outcome=seg_out)
        p_sum.update({"ok": eff_p, "passed": eff_p, "outcome": seg_out, "inconclusive_count": i_s, "impossible_stages": i_s, "has_write_action": has_write, "total_steps": tot_steps, "wall_ms": round(tot_wall, 1), "total_wall_sec": tot_wall_sec, "meta": meta, **({"passed_stages": p_s, "failed_stages": f_s, "total_stages": tot_s} if tot_s > 0 else {})})
        merge_segment_evidence_into_summary(p_sum, s_sum, seg_recs, rel_prefix=rp, stage_offset=s_off)
        atomic_write_json(p_dir / "summary.json", p_sum)
    else:
        tot_wall, tot_steps = sum(float(s.get("wall_ms") or 0.0) for s in updated), sum(int(s.get("total_steps") or 0) for s in updated)

    warnings = _regenerate_artifacts(p_dir, regenerate_report=regenerate_report)
    atomic_write_json(s_dir / MERGED_INTO_MARKER, {"kind": "segment", "primary_run_id": p_id, "primary_run_dir": str(p_dir), "segment_run_id": seg_id, "segment_index": seg_idx, "segment_label": lbl, "stage_indices": g_ids, "merged_at_ms": int(time.time() * 1000)})
    return {"ok": True, "run_id": p_id, "run_dir": str(p_dir), "segment_run_id": seg_id, "segment_index": seg_idx, "segment_label": lbl, "stage_offset": s_off, "segment_stage_indices": g_ids, "segment_passed": seg_ok, "segment_fatal_error": s_fatal, "video_duration_ms": vdur, "overall_passed": eff_p, "passed_stages": p_s, "failed_stages": f_s, "total_stages": tot_s, "total_steps": tot_steps, "wall_sec": round(tot_wall / 1000.0, 2), "needs_review_stages": len([si for si in all_nr if si not in pi_map]), "segment_review_stages": seg_rev, "segment_stages": seg_recs, "segments": [{k: s.get(k) for k in _SEG_KEYS} for s in updated], "report_path": str(p_dir / "report.html"), **({"warnings": warnings} if warnings else {})}
