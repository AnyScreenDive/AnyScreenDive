"""AI-friendly compact streaming digest, agent manifest, and multi-shard batch forensics."""

from __future__ import annotations

import json
import statistics
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from skydive_ext.engine.credentials import mask_secrets, redact_value
from skydive_ext.report.run_loader import (
    MERGED_INTO_MARKER,
    RUN_CARD_FILENAME,
    atomic_write_text,
    collect_roi_crops,
    collect_run_state,
    load_pi_review,
    load_run_segments,
    load_strong_review,
    pi_review_stage_map,
    prefix_rel_path,
    read_events_jsonl,
    read_json_dict,
    resolve_run_metrics,
    stage_ckpt_frame,
)
from skydive_ext.report.run_loader import compact_text as _ct
from skydive_ext.report.schema import ReportEvent, RunSummary
from skydive_ext.report.verdict import (
    count_effective_assertions,
    effective_stage_outcome,
    outcome_to_digest_verdict,
    resolve_summary_outcome,
)

_collect_run_state = collect_run_state
_TIMELINE_TYPES = frozenset({"run_plan", "tool", "tick", "checkpoint", "audit_result", "audit", "stage_outcome", "run_summary"})
_SEG_KEYS = ("segment_index", "segment_run_id", "segment_label", "stage_indices", "passed", "fatal_error", "wall_sec", "video_path", "video_duration_ms")


def _fmt_ms(ms: Any) -> str:
    try:
        return f"{int(round(max(0.0, float(ms or 0.0))))}ms"
    except (TypeError, ValueError):
        return "0ms"


def _to_dict(ev: ReportEvent | dict[str, Any] | BaseModel) -> dict[str, Any]:
    return ev.model_dump(mode="json") if isinstance(ev, BaseModel) else (dict(ev) if isinstance(ev, dict) else {"event_type": "unknown", "value": str(ev)})


def _vtag(raw: Any) -> str:
    low = str(raw or "fail").strip().lower()
    return "INCONCLUSIVE" if low in ("impossible", "inconclusive") else low.upper()


def format_event_line(event: ReportEvent | dict[str, Any], *, prefix: str = "", secrets: Sequence[str] = ()) -> str:
    d = _to_dict(event)
    et = str(d.get("event_type") or "").strip().lower()
    if et == "run_plan":
        line = f"PLAN  {_ct(d.get('case_name') or d.get('run_id') or '-', 60)} | {_ct(d.get('platform') or '-', 16)} {_ct(d.get('serial') or '-', 48)} | model={_ct(d.get('model') or '-', 48)} | stages={len(d.get('stages') or [])} | urls={len(d.get('urls') or {})}"
    elif et == "tool":
        ok, st, er = bool(d.get("ok", True)), _ct(d.get("summary") or "", 100), _ct(d.get("error") or "", 100)
        tail = (er if (not st or st == er) else f"{st} ({er})") if (not ok and er) else (st or er or ("ok" if ok else "error"))
        a_str = _ct(",".join(f"{k}={_ct(json.dumps(v, ensure_ascii=False, separators=(',', ':')) if isinstance(v, dict | list) else v, 40)}" for k, v in redact_value(d["args"], secrets).items()), 100) if isinstance(d.get("args"), dict) and d["args"] else "{}"
        line = f"TOOL  S{d.get('stage_index', 0)} {_ct(d.get('tool_name') or '-', 40)} {'OK' if ok else 'FAIL'} {_fmt_ms(d.get('elapsed_ms'))} {a_str} -> {tail}"
    elif et == "tick":
        parts = [
            f"TICK  S{d.get('stage_index', 0)}.T{int(d.get('tick_index') or 0):02d} {'OK' if d.get('action_ok', True) else 'FAIL'} {_fmt_ms(d.get('elapsed_ms'))} {_ct(d.get('action_raw') or d.get('action_verb') or '-', 120)}",
            *([f"t={float(d['video_time_ms']) / 1000.0:.1f}s"] if isinstance(d.get("video_time_ms"), int | float) and d["video_time_ms"] >= 0 else []),
            *([f"frame={_ct(d['frame_path'], 240)}"] if d.get("frame_path") else []),
            *([f"err={_ct(d['action_error'], 120)}"] if d.get("action_error") else []),
        ]
        line = " ".join(parts)
    elif et == "checkpoint":
        lbl, data = _ct(d.get("label") or "-", 48), (d.get("data") if isinstance(d.get("data"), dict) else {})
        parts = [
            f"CKPT  S{d.get('stage_index', 0)} {lbl}",
            *([f"seq={d['frame_seq']}"] if isinstance(d.get("frame_seq"), int) and d["frame_seq"] > 0 else []),
            *([f"frame={_ct(d['frame_path'], 240)}"] if d.get("frame_path") else []),
            *([f"setup={float(data['setup_sec']):.1f}s"] if lbl == "exec_timer_start" and isinstance(data.get("setup_sec"), int | float) else []),
        ]
        line = " ".join(parts)
    elif et in ("audit_result", "audit"):
        rf = (d.get("meta") if isinstance(d.get("meta"), dict) else {}).get("facts") or d.get("facts")
        fs = ",".join(_ct(f, 40) for f in rf[:6] if str(f).strip()) if isinstance(rf, list | tuple) and rf else (_ct(rf, 120) if isinstance(rf, str) and rf.strip() else "")
        why = _ct(d.get("why") or "-", 160)
        tail = (f"{why} facts={fs}" if fs else why) + (f" | roi={len(d['roi_crops'])}" if isinstance(d.get("roi_crops"), list) and d["roi_crops"] else "")
        line = f"AUDIT S{d.get('stage_index', 0)} {_vtag(d.get('verdict') or ('pass' if d.get('ok') else 'fail'))} T{int(d.get('tier') or 0)} {_fmt_ms(d.get('elapsed_ms'))} | {tail}"
    elif et == "stage_outcome":
        aud = d.get("audit") if isinstance(d.get("audit"), dict) else {}
        av = str(aud.get("verdict") or "").strip()
        head = [f"STAGE S{d.get('stage_index', 0)} {_vtag(d.get('status'))} steps={int(d.get('steps') or 0)} {float(d.get('elapsed_ms') or 0.0) / 1000.0:.1f}s", *([f"audit={_vtag(av)}"] if av else []), *([f"err={_ct(d['error'], 120)}"] if d.get("error") else [])]
        line = f"{' '.join(head)} | {_ct(d.get('goal') or d.get('stage_name') or '-', 80)}"
    elif et == "run_summary":
        outcome, inc_cnt = resolve_summary_outcome(d)
        total = int(d.get("total_stages") or 0)
        if isinstance(rst := d.get("stages"), list) and (ns := [s for s in rst if isinstance(s, dict) and str(s.get("status") or "").lower() != "skipped"]) and total > len(ns):
            total = len(ns)
        meta = d.get("meta") if isinstance(d.get("meta"), dict) else {}
        setup_s = float(meta["setup_sec"]) if isinstance(meta.get("setup_sec"), int | float) else 0.0
        exec_s = float(meta["exec_wall_sec"]) if isinstance(meta.get("exec_wall_sec"), int | float) else float(d.get("wall_ms") or 0.0) / 1000.0
        inc_seg = f" | inconclusive={inc_cnt}" if (inc_cnt > 0 or outcome == "inconclusive") else ""
        fatal_sfx = f" fatal={_ct(f, 140)}" if (f := meta.get("fatal_error") or meta.get("error")) else ""
        line = f"DONE  {outcome_to_digest_verdict(outcome)} {int(d.get('passed_stages') or 0)}/{total} stages{inc_seg} | steps={int(d.get('total_steps') or 0)} | setup={setup_s:.1f}s exec={exec_s:.1f}s | mp4={_ct(d.get('recording_path') or '-', 120)} html={_ct(d.get('report_path') or '-', 120)}{fatal_sfx}"
    else:
        line = f"EVENT {et or 'unknown'} {_ct(json.dumps(redact_value(d, secrets), ensure_ascii=False), 160)}"
    return mask_secrets(" ".join((f"[{_ct(prefix, 48)}] {line}" if prefix else line).splitlines()).strip(), secrets)


def render_run_digest(
    summary: RunSummary | dict[str, Any] | None, events: Sequence[dict[str, Any] | ReportEvent], *, secrets: Sequence[str] = (), run_dir: str | Path | None = None,
) -> str:
    from skydive_ext.engine.cross_stage_ledger import (
        collect_ledger_entries_from_run,
        format_ledger_digest_lines,
    )

    norm_evs, run_path = [_to_dict(ev) for ev in events], Path(run_dir) if run_dir is not None else None
    segments, pi_data, sr_data = load_run_segments(run_path), load_pi_review(run_path), load_strong_review(run_path)
    state = collect_run_state(_to_dict(summary) if summary is not None else None, norm_evs, segments=segments)
    pi_st, m = pi_review_stage_map(pi_data), resolve_run_metrics(state, norm_evs, pi_data=pi_data, segments=segments, run_path=run_path)
    eff_sum, plan_st, outs, auds, ticks, ckpts, seg_st, st_ids = state["summary"], state["plan_stages"], state["outcomes_by_stage"], state["audits_by_stage"], state["ticks_by_stage"], state["ckpts_by_stage"], state["segment_by_stage"], state["stage_indices"]

    mp4 = str((eff_sum or {}).get("recording_path") or "") or ("recording.mp4" if (run_path and (run_path / "recording.mp4").is_file()) else "")
    hp = str((eff_sum or {}).get("report_path") or "") or ("report.html" if (run_path and (run_path / "report.html").is_file()) else "")
    arts = [f"mp4={mp4 or '-'}", *([f"video={mp4}"] if mp4 else []), f"html={hp or '-'}", "events=events.jsonl", "summary=summary.json", "manifest=agent-manifest.json", *(["pi_review=pi-review.json"] if pi_data is not None else []), *(["segments=run-segments.json"] if segments else []), *(["strong_review=strong-review.json"] if sr_data is not None else []), "frames=frames/"]
    inc_sfx = f" | inconclusive={m.inconclusive_count}" if (m.inconclusive_count > 0 or m.outcome == "inconclusive") else ""
    seg_sfx = f" | segments={1 + len(segments)}" if segments else ""
    lines = [
        "[SUMMARY]", f"case={_ct(m.case_name, 64)} | run_id={_ct(m.run_id, 64)} | {m.platform} {m.serial} | model={m.model}",
        f"verdict={m.verdict} | stages={m.passed_stages}/{m.total_stages} | steps={m.total_steps} | setup={f'{m.setup_sec:.1f}s' if m.setup_sec is not None else '-'} | exec={m.exec_sec:.1f}s | audit={m.audit_passed}/{m.audit_total} | outcome={m.outcome}{inc_sfx}{seg_sfx}",
        f"artifacts: {' | '.join(arts)}", *([f"fatal={_ct(m.fatal_error, 200)}"] if m.fatal_error else []), "", "[STAGES]", *(["(no stages recorded)"] if not st_ids else []),
    ]
    for si in st_ids:
        if (sinf := seg_st.get(si)) and sinf.get("is_segment_start"):
            sw = f" ({float(sinf['wall_sec']):.1f}s)" if isinstance(sinf.get("wall_sec"), int | float) else ""
            lines.append(f"--- 续段 {sinf['segment_index']} ({sinf['segment_run_id']}) · {_ct(sinf['segment_label'], 80)}{sw} ---")
        ps, out, aud, st_t, rev = plan_st.get(si, {}), outs.get(si), auds.get(si), ticks.get(si, []), pi_st.get(si)
        eff_cls = effective_stage_outcome(out, aud, rev) if (out or rev) else None
        if out:
            rs = str(out.get("status") or "fail").strip().lower()
            st_st = "SKIPPED" if (rs == "skipped" and not rev) else ("INCONCLUSIVE" if eff_cls == "inconclusive" else (("PASS" if eff_cls == "pass" else "FAIL") if rev is not None else rs.upper()))
            st_steps, st_sec = int(out.get("steps") or 0), float(out.get("elapsed_ms") or 0.0) / 1000.0
        elif st_t:
            st_st, st_steps, st_sec = "INCOMPLETE", len(st_t), sum(float(t.get("elapsed_ms") or 0.0) for t in st_t) / 1000.0
        else:
            st_st, st_steps, st_sec = ("PENDING" if m.incomplete else "SKIPPED"), 0, 0.0
        aud_col = "audit=-"
        if aud:
            av = _vtag(aud.get("verdict") or ("pass" if aud.get("ok") else "fail"))
            rv_s = ",review" if (av == "PASS" and isinstance(aud.get("meta"), dict) and aud["meta"].get("needs_review") is True and si not in pi_st) else ""
            aud_col = f"audit={av}(T{int(aud.get('tier') or 0)}{rv_s})"
        err_c = _ct(out["error"], 100) if (out and out.get("error")) else ""
        rsns = [*([f"err={err_c}"] if err_c else [])]
        if pw := (_ct((rev or {}).get("reason") or "", 100) if eff_cls == "inconclusive" else ""):
            rsns.append(f"why={pw}")
        elif aud and aud.get("why") and str(aud.get("verdict") or "").lower() != "skipped" and (wc := _ct(aud["why"], 100)) != err_c:
            rsns.append(f"why={wc}" if eff_cls == "inconclusive" else wc)
        goal = _ct((out or {}).get("goal") or ps.get("action") or ps.get("goal") or (out or {}).get("stage_name") or f"Stage {si}", 72)
        row = f"S{si} | {st_st} | {st_steps} steps | {st_sec:.1f}s | {aud_col} | ckpt={stage_ckpt_frame(si, ckpts, outs, ticks) or '-'} | {goal}"
        lines.append(f"{row} | {'; '.join(rsns)}" if rsns else row)

    if m.failures:
        lines.extend(["", "[FAILURES]"])
        for i, f in enumerate(m.failures, start=1):
            lbl = f"S{f['stage_index']}.KP{f['kp_index']}" if f["stage_index"] > 0 and f["kp_index"] > 0 else (f"S{f['stage_index']}" if f["stage_index"] > 0 else "SETUP")
            t_s, obs = (f"{float(f['video_time_ms']) / 1000.0:.1f}s" if isinstance(f.get("video_time_ms"), int | float) else "-"), str(f.get("observed") or "").strip()
            parts = [f"F{i}", lbl, "FAIL", f"frame={f['frame_path'] or '-'}", f"t={t_s}", f"expect={f['point']}", f"actual={f['evidence']}", *([f"observed={obs}"] if obs and obs != str(f.get("evidence") or "").strip() else [])]
            lines.append(" | ".join(parts))
    if m.inconclusive_stages:
        lines.extend(["", "[INCONCLUSIVE]", *(f"I{i} | S{x['stage_index']} | INCONCLUSIVE | frame={x['frame_path'] or '-'} | why={x['why']}" for i, x in enumerate(m.inconclusive_stages, start=1))])
    if m.review_stages:
        lines.extend(["", "[NEEDS_REVIEW]", *(f"R{i} | S{x['stage_index']} | PASS_REVIEW | frame={x['frame_path'] or '-'} | reason={x['review_reason']} | why={x['why'] or '-'}" for i, x in enumerate(m.review_stages, start=1))])
    if segments:
        lines.extend(["", "[SEGMENTS]"])
        for s in segments:
            si_s, sis = int(s.get("segment_index") or 2), [int(i) for i in (s.get("stage_indices") or ()) if isinstance(i, int | float)]
            rng = f"S{sis[0]}..S{sis[-1]}" if len(sis) > 1 else (f"S{sis[0]}" if sis else "-")
            sw, fe = (f"{float(s['wall_sec']):.1f}s" if isinstance(s.get("wall_sec"), int | float) else "-"), (f" | fatal={_ct(s['fatal_error'], 140)}" if str(s.get("fatal_error") or "").strip() else "")
            lines.append(f"SEG{si_s} | {s.get('segment_run_id') or '-'} | {'PASS' if s.get('passed') else 'FAIL'} | stages={rng} | wall={sw} | {_ct(s.get('segment_label') or f'续段 {si_s}', 80)}{fe}")
    if pi_data is not None:
        lines.extend(["", "[PI_REVIEW]", f"verdict={pi_data.get('verdict') or '-'} | overall_passed={pi_data.get('overall_passed')}" + (f" | summary={_ct(pi_data['summary'], 240)}" if pi_data.get("summary") else "")])
        if rc := _ct(pi_data.get("root_cause") or "", 200):
            lines.append(f"root_cause={rc}")
        for st in pi_data.get("stages") or ():
            if isinstance(st, dict):
                lines.append(f"S{st.get('stage_index')} | {st.get('disposition') or '-'} | final_passed={st.get('final_passed')}" + (f" | retry={st['retry_run_id']}" if st.get("retry_run_id") else "") + (f" | {_ct(st['reason'], 200)}" if st.get("reason") else ""))
    if ll := format_ledger_digest_lines(collect_ledger_entries_from_run(eff_sum, auds)):
        lines.extend(["", "[LEDGER]", *ll])
    if sr_data is not None and (sr_st := str(sr_data.get("status") or "").strip().lower()) and sr_st != "reviewing":
        el = f"{float(sr_data['elapsedSec']):.1f}s" if isinstance(sr_data.get("elapsedSec"), int | float) else "-"
        sr_l = [f"status={sr_st} | model={sr_data.get('model') or '-'} | elapsed={el}" + (f" | summary={_ct(sr_data['summary'], 240)}" if sr_data.get("summary") else "")]
        for it in sr_data.get("items") or ():
            if isinstance(it, dict) and (it.get("agrees") is False or it.get("reviewedPassed") is False):
                sr_l.append(f"S{it.get('stageIndex')} | agrees={it.get('agrees')} | reviewedPassed={it.get('reviewedPassed')}" + (f" | {_ct(it['reason'], 220)}" if it.get("reason") else ""))
                for kr in it.get("keyPointReviews") or ():
                    if isinstance(kr, dict) and (kr.get("agrees") is False or kr.get("reviewedPassed") is False):
                        krs = _ct(kr.get("reason") or kr.get("observed") or "", 180)
                        sr_l.append(f"  S{it.get('stageIndex')}.KP{kr.get('index')} | agrees={kr.get('agrees')} | reviewedPassed={kr.get('reviewedPassed')} | {_ct(kr.get('point') or '', 120)}" + (f" | {krs}" if krs else ""))
        lines.extend(["", "[STRONG_REVIEW]", *sr_l])

    lines.extend(["", "[TIMELINE]"])
    has_sum = False
    for ev in norm_evs:
        et = str(ev.get("event_type") or "").lower()
        has_sum = has_sum or et == "run_summary"
        if et in _TIMELINE_TYPES:
            lines.append(format_event_line(ev, secrets=secrets))
    if eff_sum is not None and not has_sum:
        lines.append(format_event_line({**eff_sum, "event_type": "run_summary"}, secrets=secrets))
    if segments and run_path is not None:
        for seg in segments:
            s_i, s_id = int(seg.get("segment_index") or 2), str(seg.get("segment_run_id") or "").strip()
            rp = str(seg.get("rel_prefix") or (f"segments/{s_id}" if s_id else "")).strip("/")
            if not rp or not (sevs := read_events_jsonl(run_path / rp / "events.jsonl")):
                continue
            s_off = int(seg.get("stage_offset") or 0)
            lines.append(f"--- SEG{s_i} ({s_id}) · {_ct(seg.get('segment_label') or f'续段 {s_i}', 80)} ---")
            for sev in sevs:
                if (et := str(sev.get("event_type") or "").lower()) not in _TIMELINE_TYPES:
                    continue
                sc = dict(sev)
                if isinstance(sc.get("stage_index"), int) and sc["stage_index"] > 0:
                    sc["stage_index"] = s_off + sc["stage_index"]
                if sc.get("frame_path"):
                    sc["frame_path"] = prefix_rel_path(sc["frame_path"], rp) or sc["frame_path"]
                if et == "run_summary" and sc.get("recording_path"):
                    sc["recording_path"] = prefix_rel_path(sc["recording_path"], rp) or sc["recording_path"]
                lines.append(format_event_line(sc, secrets=secrets))
    if lines[-1] == "[TIMELINE]":
        lines.append("(no timeline events)")
    return mask_secrets("\n".join(lines) + "\n", secrets)


def build_agent_manifest(run_dir: str | Path, *, report_file: str = "report.html", secrets: Sequence[str] = ()) -> dict[str, Any]:
    from skydive_ext.engine.cross_stage_ledger import collect_ledger_entries_from_run

    out_dir = Path(run_dir)
    evs, summary, segs = read_events_jsonl(out_dir / "events.jsonl"), read_json_dict(out_dir / "summary.json"), load_run_segments(out_dir)
    state, pi_data, sr_data = collect_run_state(summary, evs, segments=segs), load_pi_review(out_dir), load_strong_review(out_dir)
    m = resolve_run_metrics(state, evs, pi_data=pi_data, segments=segs, run_path=out_dir, prefer_active_total=True)
    eff_sum, auds = state["summary"], state["audits_by_stage"]
    tot_a, pass_a, fail_a, _ = count_effective_assertions(m.active_stage_indices, state["outcomes_by_stage"], auds, pi_review_stage_map(pi_data), plan_stages=state["plan_stages"])
    files = {k: fn for k, fn in (("digest", "digest.txt"), ("summary", "summary.json"), ("run_card", RUN_CARD_FILENAME), ("events", "events.jsonl"), ("prompts", "prompts.json"), ("pi_review", "pi-review.json"), ("segments", "run-segments.json"), ("strong_review", "strong-review.json"), ("video", "recording.mp4"), ("runtime_events", "runtime/events.jsonl"), ("runtime_history", "runtime/history.txt")) if (out_dir / fn).is_file()}
    if rep := next((c for c in (report_file, "report.html", "index.html") if (out_dir / c).is_file()), None):
        files["report"] = rep
    if (out_dir / "frames").is_dir():
        files["frames_dir"] = "frames/"
    manifest: dict[str, Any] = {
        "schema_version": "1.0", "run_id": mask_secrets(m.run_id, secrets), "case_name": mask_secrets(m.case_name, secrets),
        "platform": m.platform.lower(), "ok": m.ok, "outcome": m.outcome, "verdict": m.verdict, "inconclusive_count": m.inconclusive_count,
        "has_write_action": m.has_write_action, "recommended_read_order": [n for n in ("digest.txt", "pi-review.json", "strong-review.json", "summary.json", "events.jsonl") if (out_dir / n).is_file()],
        "summary_stats": {"passed_stages": m.passed_stages, "inconclusive_stages": m.inconclusive_count, "total_stages": m.total_stages, "passed_assertions": pass_a, "failed_assertions": fail_a, "total_assertions": tot_a, "needs_review_stages": len(m.review_stages), "total_steps": m.total_steps, "wall_sec": round(float(m.exec_sec), 1)},
        "files": files, "failures": m.failures, "inconclusive_stages": m.inconclusive_stages, "review_stages": m.review_stages,
    }
    if lg := collect_ledger_entries_from_run(eff_sum, auds):
        manifest["cross_stage_ledger"] = lg
    if roi := collect_roi_crops(eff_sum, auds):
        manifest["roi_crops"] = roi
    if segs:
        manifest["segments_summary"] = [{k: s.get(k) for k in _SEG_KEYS} for s in segs]
    if pi_data is not None:
        manifest["pi_review_summary"] = {**{k: pi_data.get(k) for k in ("verdict", "overall_passed", "summary", "root_cause", "model")}, "retries_count": len(pi_data.get("retries") or [])}
    if sr_data is not None and str(sr_data.get("status") or "").lower() != "reviewing":
        items = sr_data.get("items") if isinstance(sr_data.get("items"), list) else []
        manifest["strong_review_summary"] = {**{k: sr_data.get(k) for k in ("status", "model", "summary", "overallCorrect", "elapsedSec")}, "discrepantCount": sum(isinstance(it, dict) and it.get("agrees") is False for it in items)}
    return manifest


def write_agent_manifest(run_dir: str | Path, *, report_file: str = "report.html", secrets: Sequence[str] = ()) -> Path:
    out_dir, path = Path(run_dir), Path(run_dir) / "agent-manifest.json"
    atomic_write_text(path, mask_secrets(json.dumps(build_agent_manifest(out_dir, report_file=report_file, secrets=secrets), ensure_ascii=False, indent=2) + "\n", secrets))
    return path


def write_run_digest(run_dir: str | Path, *, secrets: Sequence[str] = ()) -> Path:
    out_dir, path = Path(run_dir), Path(run_dir) / "digest.txt"
    atomic_write_text(path, render_run_digest(read_json_dict(out_dir / "summary.json"), read_events_jsonl(out_dir / "events.jsonl"), secrets=secrets, run_dir=out_dir))
    return path


def discover_run_dirs(runs_dir: str | Path) -> list[Path]:
    root = Path(runs_dir)
    if not root.is_dir():
        return []
    return sorted({p.parent for fn in ("summary.json", "events.jsonl") for p in root.rglob(fn) if p.parent != root and not (p.parent / MERGED_INTO_MARKER).is_file() and not any(part in ("_runtime_history", "retries", "segments") or part.startswith(".") for part in p.parent.relative_to(root).parts)}, key=lambda p: str(p.relative_to(root)))


def _rel_str(path: Path, base: Path) -> str:
    try:
        return str(path.relative_to(base))
    except ValueError:
        return str(path)


def _extract_run_record_from_dir(run_dir: Path, base_dir: Path, *, secrets: Sequence[str] = (), ensure_digest: bool = True) -> dict[str, Any]:
    evs, summary, dp = read_events_jsonl(run_dir / "events.jsonl"), read_json_dict(run_dir / "summary.json"), run_dir / "digest.txt"
    if ensure_digest and (run_dir / "events.jsonl").is_file():
        write_run_digest(run_dir, secrets=secrets)
    segs = load_run_segments(run_dir)
    state = collect_run_state(summary, evs, segments=segs)
    m = resolve_run_metrics(state, evs, pi_data=load_pi_review(run_dir), segments=segs, run_path=run_dir, default_platform="android")
    eff_sum, outs, auds, ticks, ckpts, st_ids = state["summary"], state["outcomes_by_stage"], state["audits_by_stage"], state["ticks_by_stage"], state["ckpts_by_stage"], state["stage_indices"]
    meta = dict(eff_sum.get("meta") or {}) if eff_sum and isinstance(eff_sum.get("meta"), dict) else {}
    raw_mp4 = str((eff_sum or {}).get("recording_path") or "")
    mp4_rel = _rel_str(run_dir / raw_mp4, base_dir) if (raw_mp4 and (run_dir / raw_mp4).is_file()) else (_rel_str(run_dir / "recording.mp4", base_dir) if (run_dir / "recording.mp4").is_file() else raw_mp4)
    fs = fr = lck = ""
    if not m.ok:
        if fatal := str(meta.get("fatal_error") or meta.get("error") or ""):
            fs, fr = "SETUP", fatal
        else:
            for si in st_ids:
                if (out := outs.get(si)) and (st_s := str(out.get("status") or "").lower()) not in ("pass", "skipped"):
                    aud = auds.get(si)
                    fs = f"S{si} ({st_s.upper()})"
                    fr = "; ".join([*([str(out["error"])] if out.get("error") else []), *([f"audit={str(aud.get('verdict', 'fail')).upper()}: {aud['why']}"] if aud and aud.get("why") and str(aud.get("verdict") or "").lower() != "pass" else [])]) or f"stage_{st_s}"
                    lck = _rel_str(run_dir / fl, base_dir) if (fl := stage_ckpt_frame(si, ckpts, outs, ticks)) else ""
                    break
            if not fs:
                fs, fr = (f"S{st_ids[-1] if st_ids else 0} (INCOMPLETE)", "incomplete run (missing summary.json)") if eff_sum is None else ("RUN", "unknown_fail")
        lck = lck or next((_rel_str(run_dir / fl, base_dir) for si in reversed(st_ids) if (fl := stage_ckpt_frame(si, ckpts, outs, ticks))), "")
    rep_rel = _rel_str(run_dir / "report.html", base_dir)
    return {"run_id": m.run_id, "case_name": m.case_name, "platform": m.platform, "ok": m.ok, "outcome": m.outcome, "inconclusive_count": m.inconclusive_count, "passed_stages": m.passed_stages, "total_stages": m.total_stages, "total_steps": m.total_steps, "total_ticks": m.total_steps, "setup_sec": m.setup_sec, "exec_wall_sec": m.exec_sec, "wall_sec": m.exec_sec, "wall_ms": round(m.exec_sec * 1000.0, 1), "recording_path": mp4_rel, "report_path": rep_rel, "report_rel": rep_rel, "digest_path": _rel_str(dp, base_dir) if dp.is_file() else "", "run_dir": _rel_str(run_dir, base_dir), "audit_passed": m.audit_passed, "audit_total": m.audit_total, "failed_stage": fs, "failure_reason": fr, "last_ckpt_frame": lck, "meta": meta}


def collect_batch_records(runs_dir: str | Path, *, secrets: Sequence[str] = (), ensure_digest: bool = True) -> list[dict[str, Any]]:
    root = Path(runs_dir)
    return [_extract_run_record_from_dir(rd, root, secrets=secrets, ensure_digest=ensure_digest) for rd in discover_run_dirs(root)]


def normalize_batch_record(rec: dict[str, Any], *, out_dir: Path | None = None, secrets: Sequence[str] = ()) -> dict[str, Any]:
    rr = str(rec.get("report_rel") or rec.get("report_path") or "")
    if out_dir is not None:
        cands: list[Path] = []
        if rec.get("run_dir"):
            cands.append(rd if (rd := Path(str(rec["run_dir"]))).is_absolute() else out_dir / rd)
        if rid := str(rec.get("run_id") or rec.get("id") or ""):
            cands.extend([out_dir / rid, out_dir / "runs" / rid])
        if rr and rr != "report.html":
            cands.append((p if (p := Path(rr)).is_absolute() else out_dir / p).parent)
        if dd := next((c for c in cands if c != out_dir and ((c / "events.jsonl").is_file() or (c / "summary.json").is_file())), None):
            dr = _extract_run_record_from_dir(dd, out_dir, secrets=secrets, ensure_digest=True)
            if rec.get("failure_reason") and not dr.get("failure_reason"):
                dr["failure_reason"] = str(rec["failure_reason"])
            return dr
    meta, rid, ok = (rec.get("meta") if isinstance(rec.get("meta"), dict) else {}), str(rec.get("run_id") or rec.get("id") or "unknown"), bool(rec.get("ok", False))
    raw_s = rec.get("setup_sec") if rec.get("setup_sec") is not None else meta.get("setup_sec")
    wall = next((float(v) for v in (rec.get("exec_wall_sec"), meta.get("exec_wall_sec"), rec.get("wall_sec")) if isinstance(v, int | float)), float(rec["wall_ms"]) / 1000.0 if isinstance(rec.get("wall_ms"), int | float) else 0.0)
    stages, ap, at = (rec.get("stages") if isinstance(rec.get("stages"), list) else []), rec.get("audit_passed"), rec.get("audit_total")
    if ap is None or at is None:
        ns = [st["audit"] for st in stages if isinstance(st, dict) and isinstance(st.get("audit"), dict) and str(st["audit"].get("verdict") or "").lower() != "skipped"]
        ap, at = (sum(str(a.get("verdict") or "").lower() == "pass" for a in ns) if ap is None else int(ap)), (len(ns) if at is None else int(at))
    fs, lck, rsn = str(rec.get("failed_stage") or ""), str(rec.get("last_ckpt_frame") or ""), str(rec.get("failure_reason") or rec.get("error") or meta.get("fatal_error") or meta.get("error") or "")
    if not ok:
        if not fs:
            if meta.get("fatal_error"):
                fs = "SETUP"
            else:
                for st in stages:
                    if isinstance(st, dict) and str(st.get("status") or "").lower() not in ("pass", "skipped"):
                        fs = f"S{st.get('stage_index', 0)} ({str(st.get('status') or 'fail').upper()})"
                        aud = st.get("audit") if isinstance(st.get("audit"), dict) else None
                        rsn = rsn or "; ".join(str(x) for x in (st.get("error"), aud.get("why") if aud else None) if x)
                        if not lck and isinstance(st.get("checkpoints"), list):
                            lck = next((str(ck["frame_path"]) for ck in reversed(st["checkpoints"]) if isinstance(ck, dict) and ck.get("frame_path")), "")
                        break
        fs, rsn = fs or "RUN", rsn or "unknown_fail"
    out_v, inc, ticks = *resolve_summary_outcome(rec), int(rec.get("total_steps", rec.get("total_ticks", 0)) or 0)
    dp_fb = str(Path(rr).with_name("digest.txt")) if rr.endswith("report.html") and "/" in rr else ""
    return {"run_id": rid, "case_name": str(rec.get("case_name") or rec.get("case") or rid), "platform": str(rec.get("platform") or "android"), "ok": ok, "outcome": "fail" if (not ok and out_v == "pass") else out_v, "inconclusive_count": inc, "passed_stages": int(rec.get("passed_stages") or 0), "total_stages": int(rec.get("total_stages") or 0), "total_steps": ticks, "total_ticks": ticks, "setup_sec": float(raw_s) if isinstance(raw_s, int | float) else None, "exec_wall_sec": wall, "wall_sec": wall, "recording_path": str(rec.get("recording_path") or ""), "report_rel": rr or f"runs/{rid}/report.html", "digest_path": str(rec.get("digest_path") or "") or dp_fb, "run_dir": str(rec.get("run_dir") or ""), "audit_passed": int(ap), "audit_total": int(at), "failed_stage": fs, "failure_reason": rsn if not ok else "", "last_ckpt_frame": lck, "meta": meta, **({"stages": stages} if stages else {})}


def write_batch_digest(runs_dir: str | Path, records: Sequence[dict[str, Any]] | None = None, *, secrets: Sequence[str] = ()) -> Path:
    out_dir = Path(runs_dir)
    norm = collect_batch_records(out_dir, secrets=secrets, ensure_digest=True) if records is None else [normalize_batch_record(r, out_dir=out_dir, secrets=secrets) for r in records]
    total, passed = len(norm), sum(r["ok"] for r in norm)
    ev, sv = [float(r["exec_wall_sec"]) for r in norm], [float(r["setup_sec"]) for r in norm if isinstance(r.get("setup_sec"), int | float)]
    kpi = f"avg={sum(ev) / len(ev):.1f}s median={statistics.median(ev):.1f}s max={max(ev):.1f}s" if ev else "avg=- median=- max=-"
    case_rows = [f"{i} | {_ct(r['case_name'], 48)} | {r['platform']} | {outcome_to_digest_verdict(r.get('outcome') or ('pass' if r['ok'] else 'fail'))} | {r['passed_stages']}/{r['total_stages']} | {r['total_steps']} | {f'{float(r['setup_sec']):.1f}s' if isinstance(r.get('setup_sec'), int | float) else '-'} | {float(r['exec_wall_sec']):.1f}s | {_ct(r.get('recording_path') or '-', 80)} | {'-' if r['ok'] else _ct(r.get('failure_reason') or 'unknown_fail', 100)}" for i, r in enumerate(norm, start=1)]
    fail_rows = [f"- {_ct(r['case_name'], 48)} ({r['platform']}) | stage={_ct(r.get('failed_stage') or 'RUN', 32)} | reason={_ct(r.get('failure_reason') or 'unknown_fail', 140)} | frame={_ct(r.get('last_ckpt_frame') or '-', 100)} | digest={_ct(r.get('digest_path') or '-', 100)}" for r in norm if not r["ok"]]
    lines = ["[BATCH_SUMMARY]", f"passed={passed}/{total} ({(passed / total * 100.0) if total else 0.0:.1f}%) | failed={total - passed} | steps={sum(int(r['total_steps']) for r in norm)} | audit_pass={sum(int(r.get('audit_passed') or 0) for r in norm)}/{sum(int(r.get('audit_total') or 0) for r in norm)}", f"exec_wall_sec: {kpi} | avg_setup_sec={f'{sum(sv) / len(sv):.1f}s' if sv else '-'}", "", "[CASES]", "# | case_id | plat | ok | stages | steps | setup_s | exec_s | mp4 | cause/notes", *case_rows, "", "[FAILURES]", *(fail_rows or ["(none)"])]
    path = out_dir / "batch_digest.txt"
    atomic_write_text(path, mask_secrets("\n".join(lines) + "\n", secrets))
    return path
