"""Production Unified Cinema HTML report builder & shared `report-viewer` asset inliner."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from skydive_ext.engine.credentials import has_cjk, mask_secrets
from skydive_ext.report import unified_report_assets as _assets
from skydive_ext.report import unified_report_i18n as _i18n
from skydive_ext.report.media import probe_video_duration_ms as _probe_video_duration_ms
from skydive_ext.report.report_hygiene import (
    TOOL_LABEL_MAP,
    clean_human_evidence,
    extract_total_tokens,
    synthesize_interrupted_sub_assertions,
)
from skydive_ext.report.run_loader import (
    collect_run_state,
    load_pi_review,
    load_run_segments,
    load_strong_review,
    load_summary_and_events,
    normalize_run_relative_path,
    pi_review_stage_map,
    prefix_rel_path,
    read_json_dict,
)
from skydive_ext.report.unified_report_assets import (
    _FALLBACK_CSS,
    _FALLBACK_JS,
    _SHELL_HTML,
    ReportBrandTheme,
    _forensics_html,
    _load_report_viewer_assets,
    _safe_embed_json,
    _safe_href,
    register_report_brand_theme,
)
from skydive_ext.report.unified_report_i18n import _f1, _sem_action
from skydive_ext.report.verdict import (
    build_pi_reviewed_assertions,
    compute_run_outcome,
    has_explicit_stage_evidence,
    is_explicit_stage_pass,
    normalize_has_write_action,
    pi_stage_outcome_class,
)

__all__ = [
    "_FALLBACK_CSS", "_FALLBACK_JS", "_SHELL_HTML", "ReportBrandTheme",
    "_forensics_html", "_load_report_viewer_assets", "_safe_embed_json", "_safe_href",
    "_sem_action", "build_unified_report_data", "register_report_brand_theme", "render_unified_html_report",
]


def _norm_app_transitions(raw: Any) -> list[str]:
    items = raw.split("->") if isinstance(raw, str) else (raw if isinstance(raw, list | tuple) else ())
    out: list[str] = []
    for x in items:
        if (s := mask_secrets(str(x or "").strip())) and (not out or out[-1] != s):
            out.append(s)
    return out


def _make_assertion(
    gid: int, si: int, kpi: int, ok: bool, point: str, evidence: str, observed: str,
    frame_rel: str | None, ev_frames: list[dict[str, Any]], vms: float, fw: int, fh: int,
    ap: str, linked: str | None, *, inc: bool = False, vid_src: str = "primary", seg_idx: int = 1,
    tl_ms: float | None = None, extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    verdict = "inconclusive" if inc else ("pass" if ok else "fail")
    c_ev = mask_secrets(clean_human_evidence(evidence))
    return {
        "id": f"kp_{gid}", "global_index": gid, "stage_index": si, "stage_kp_index": kpi, "ok": ok, "inconclusive": inc,
        "verdict": verdict, "verdictLabelEn": _i18n._STATUS_EN[verdict], "point": mask_secrets(point),
        "evidence": c_ev, "evidenceEn": _i18n._ev_en(c_ev), "observed": mask_secrets(clean_human_evidence(observed)),
        "frame": _assets._url(ap, frame_rel), "frame_rel": frame_rel, "evidence_frames": ev_frames, "video_time_ms": _f1(vms),
        "timeline_ms": _f1(tl_ms if tl_ms is not None else vms), "video_source_id": vid_src, "segment_index": seg_idx,
        "fw": fw, "fh": fh, "linked_action_id": linked, **(extra or {}),
    }


def _rescue_from_retry(
    run_dir: Path, pi: dict[str, Any] | None, ap: str, sfat: str, dfw: int, dfh: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], float, dict[str, Any] | None] | None:
    if not isinstance(pi, dict):
        return None
    rt = next((dict(x) for x in reversed(pi.get("retries") or ()) if isinstance(x, dict) and x.get("retry_run_id") and x.get("passed") is True and (str(pi.get("verdict") or "").strip().lower() == "retry_passed" or str(x.get("retry_outcome") or "").strip().lower() == "pass")), None)
    if not rt:
        return None
    rid = str(rt["retry_run_id"]).strip()
    rp = normalize_run_relative_path(f"retries/{rid}", run_dir)
    rvr = normalize_run_relative_path(str(rt.get("video_path") or f"retries/{rid}/recording.mp4").strip(), run_dir)
    hvid = bool(rvr and (run_dir / rvr).is_file())
    rvu, rdur = (_assets._url(ap, rvr) if hvid else None), float((_probe_video_duration_ms(run_dir / rvr) if hvid else None) or rt.get("video_duration_ms") or 0.0)
    rsn = mask_secrets(clean_human_evidence(str(rt.get("summary") or pi.get("summary") or "定向补跑已通过")))
    rsn_en = mask_secrets(clean_human_evidence(str(rt.get("summary") or pi.get("summary") or "Targeted retry passed")))
    pi_blk = {"disposition": "retry_passed", "verdictLabelEn": "Retry passed", "final_passed": True, "reason": rsn, "observed": "", "root_cause": mask_secrets(str(pi.get("root_cause") or sfat or "")), "step1_initial": mask_secrets(sfat or "初次未执行"), "step1InitialEn": mask_secrets(sfat or "Initial run did not execute"), "step2_action": mask_secrets(f"定向补跑 {rid}"), "step2ActionEn": mask_secrets(f"Targeted retry {rid}"), "step3_result": rsn, "step3ResultEn": rsn_en, "retry_run_id": rid, "retry_video_url": rvu, "retry_wall_sec": rt.get("wall_sec"), "retry_action_count": int(rt.get("total_steps") or 0), "evidence_frames": []}
    if rp and (rdir := run_dir / rp).is_dir() and ((rdir / "summary.json").is_file() or (rdir / "events.jsonl").is_file()):
        rd = build_unified_report_data(rdir, asset_prefix=_assets._url(ap, rp) or rp, include_segments=False)
        rst = [s for s in rd["stages"] if not s.get("skipped")] or list(rd["stages"])
        if rst and all(bool(s.get("ok")) for s in rst):
            m_st, m_ac, m_as = [], [], []
            for s in rst:
                r_ac = [{**a, "video_source_id": rid if hvid else "primary", "pre_frame_rel": prefix_rel_path(a.get("pre_frame_rel"), rp), "post_frame_rel": prefix_rel_path(a.get("post_frame_rel"), rp)} for a in s.get("actions") or ()]
                r_as = [{**a, "video_source_id": rid if hvid else "primary", "frame_rel": prefix_rel_path(a.get("frame_rel"), rp), "evidence_frames": [{**ef, "rel": prefix_rel_path(ef.get("rel"), rp) or ef.get("rel")} for ef in (a.get("evidence_frames") or ()) if isinstance(ef, dict)]} for a in s.get("assertions") or ()]
                r_fl = [{**fi, "rel": prefix_rel_path(fi.get("rel"), rp) or fi.get("rel"), "video_source_id": rid if hvid else "primary"} for fi in (s.get("filmstrip") or ()) if isinstance(fi, dict)]
                m_ac.extend(r_ac)
                m_as.extend(r_as)
                m_st.append({**s, "ok": True, "inconclusive": False, "skipped": False, "status": "pass", "status_label": "补跑通过", "statusLabelEn": "Retry passed", "video_source_id": rid if hvid else "primary", "actions": r_ac, "action_count": len(r_ac), "assertions": r_as, "filmstrip": r_fl, "pi_review": pi_blk})
            return m_st, m_ac, m_as, max(rdur, float(rd["meta"].get("duration_ms") or 0.0)), rt
    raw_sts = [s for s in (rt.get("retry_stages") or rt.get("stages") or ()) if isinstance(s, dict) and not s.get("skipped")]
    if not raw_sts:
        sids = [int(x) for x in (rt.get("stage_indices") or ()) if isinstance(x, int | float) and int(x) > 0] or list(range(1, int(rt.get("passed_stages") or 0) + 1))
        raw_sts = [{"stage_index": i, "ok": True, "status": "pass", "summary": rsn} for i in sids]
    if not raw_sts or not all(bool(s.get("ok", str(s.get("status") or "").lower() == "pass")) for s in raw_sts):
        return None
    m_st, m_ac, m_as, aid, act_i = [], [], [], 0, 0
    for pos, rs in enumerate(raw_sts, start=1):
        si = int(rs.get("stage_index") or pos)
        st_ac = []
        for ra in (rt.get("actions") or ()):
            if isinstance(ra, dict) and int(ra.get("retry_stage_index") or ra.get("stage_index") or si) == si:
                act_i += 1
                st_ac.append({**ra, "id": f"act_r_{act_i}", "global_index": act_i, "stage_index": si, "video_source_id": rid if hvid else "primary", "fw": int(ra.get("fw") or dfw), "fh": int(ra.get("fh") or dfh)})
        raw_as = [a for a in (rt.get("assertions") or ()) if isinstance(a, dict) and int(a.get("stage_index") or si) == si] or [{"ok": True, "text": str(rs.get("goal") or f"Stage {si}"), "evidence": str(rs.get("summary") or rsn)}]
        st_as = []
        for kpi, ra in enumerate(raw_as, start=1):
            aid += 1
            st_as.append(_make_assertion(aid, si, kpi, True, str(ra.get("text") or f"Stage {si}"), str(ra.get("evidence") or rsn), str(ra.get("observed") or ""), str(ra.get("frame_path") or "") or None, list(ra.get("evidence_frames") or []), float(ra.get("video_ms") or 0.0), dfw, dfh, ap, st_ac[-1]["id"] if st_ac else None, vid_src=rid if hvid else "primary", extra={"from_retry": True, "evidenceEn": rsn_en}))
        m_ac.extend(st_ac)
        m_as.extend(st_as)
        gt = mask_secrets(str(rs.get("goal") or rs.get("summary") or f"阶段 {si}"))
        m_st.append({"index": si, "title": gt, "titleEn": mask_secrets(str(rs.get("goal") or rs.get("summary") or f"Stage {si}")), "goal": gt, "assert_spec": "", "ok": True, "inconclusive": False, "skipped": False, "status": "pass", "status_label": "补跑通过", "statusLabelEn": "Retry passed", "forensics_path": "", "has_forensics": False, "elapsed_ms": _f1(rs.get("elapsed_ms")), "video_start_ms": 0.0, "video_end_ms": _f1(rdur or 1000.0), "local_video_start_ms": 0.0, "local_video_end_ms": _f1(rdur or 1000.0), "video_source_id": rid if hvid else "primary", "segment_index": 1, "segment_run_id": None, "segment_label": "", "segmentLabelEn": "", "is_segment_start": False, "summary": str(rs.get("summary") or rsn), "summaryEn": str(rs.get("summary") or rsn_en), "audit_observed": "", "audit_model": "", "audit_tier": 1, "needs_review": False, "review_reason": "", "passed_assertions": len(st_as), "failed_assertions": 0, "total_assertions": len(st_as), "assertions": st_as, "actions": st_ac, "action_count": len(st_ac), "done_folded": 0, "filmstrip": [], "roi_crops": [], "pi_review": pi_blk})
    return m_st, m_ac, m_as, rdur, rt


def _apply_segments_and_pi(
    run_dir: Path, segs: list[dict[str, Any]], pi: dict[str, Any] | None, ap: str,
    stages: list[dict[str, Any]], acts: list[dict[str, Any]], asserts: list[dict[str, Any]],
    pdur: float, g_act: int, g_aid: int, dfw: int, dfh: int, *, primary_fatal: str = "",
):
    from skydive_ext.engine.roi_review import remap_roi_crops

    cum, svids, smeta, stools, sgoals, sfatals = float(pdur), [], [], [], [], []
    for seg in segs:
        sid = str(seg.get("segment_run_id") or "").strip()
        raw_rp = str(seg.get("rel_prefix") or (f"segments/{sid}" if sid else "")).strip("/")
        rp = normalize_run_relative_path(raw_rp, run_dir) if raw_rp else None
        if not sid or not rp or not (sdir := run_dir / rp).is_dir():
            continue
        sidx = int(seg.get("segment_index") or (len(smeta) + 2))
        raw_slbl = str(seg.get("segment_label") or "").strip()
        slbl, slbl_en = mask_secrets(raw_slbl or f"续段 {sidx}"), mask_secrets(raw_slbl or f"Segment {sidx}")
        soff = int(seg.get("stage_offset") or max((int(s["index"]) for s in stages), default=0))
        sd = build_unified_report_data(sdir, asset_prefix=_assets._url(ap, rp) or rp, include_segments=False)
        sm, sst = sd["meta"], sd["stages"]
        vrel = normalize_run_relative_path(str(seg.get("video_path") or f"{rp}/recording.mp4").strip(), run_dir)
        hvid = bool(vrel and (run_dir / vrel).is_file())
        base_dur = float((_probe_video_duration_ms(run_dir / vrel) if hvid else None) or seg.get("video_duration_ms") or sm.get("duration_ms") or 1000.0)
        sdur = max(base_dur, max((float(c.get("video_end_ms") or 0.0) for c in sst), default=0.0) + (200.0 if sst else 0.0))
        off_ms, gids = cum, []
        if sf := mask_secrets(str(seg.get("fatal_error") or sm.get("fatal_error") or "").strip()):
            sfatals.append((f"续段 {sidx}（{slbl}）：{sf}", f"Seg {sidx} ({slbl_en}): {sf}"))
        if sg := str(sm.get("goal") or "").strip():
            sgoals.append((sidx, slbl, slbl_en, sg))
        stools.extend({**t, "tool": f"续段 {sidx} · {t.get('tool') or ''}".strip(" ·"), "toolEn": f"Seg {sidx} · {t.get('toolEn') or t.get('tool') or ''}".strip(" ·")} for t in (sm.get("tools") or ()) if isinstance(t, dict))
        for pos, ch in enumerate(sst):
            if ch.get("index") is None:
                continue
            gi, ls, le, vid = soff + int(ch["index"]), float(ch.get("video_start_ms") or 0.0), float(ch.get("video_end_ms") or 500.0), (sid if hvid else "")
            gids.append(gi)
            amap, r_acts, r_as = {}, [], []
            for a in ch.get("actions") or ():
                g_act += 1
                nid = f"act_{g_act}"
                if a.get("id"):
                    amap[str(a["id"])] = nid
                ac = {**a, "id": nid, "global_index": g_act, "stage_index": gi, "video_source_id": vid, "segment_index": sidx, "timeline_ms": _f1(off_ms + float(a.get("video_time_ms") or 0.0)), "pre_frame_rel": prefix_rel_path(a.get("pre_frame_rel"), rp), "post_frame_rel": prefix_rel_path(a.get("post_frame_rel"), rp)}
                r_acts.append(ac)
                acts.append(ac)
            for a in ch.get("assertions") or ():
                g_aid += 1
                aa = {**a, "id": f"kp_{g_aid}", "global_index": g_aid, "stage_index": gi, "video_source_id": vid, "segment_index": sidx, "timeline_ms": _f1(off_ms + float(a.get("video_time_ms") or le)), "frame_rel": prefix_rel_path(a.get("frame_rel"), rp), "linked_action_id": amap.get(str(a["linked_action_id"])) if a.get("linked_action_id") else None, "evidence_frames": [{**ef, "rel": prefix_rel_path(ef.get("rel"), rp) or ef.get("rel")} for ef in (a.get("evidence_frames") or ()) if isinstance(ef, dict)]}
                r_as.append(aa)
                asserts.append(aa)
            stages.append({**ch, "index": gi, "segment_index": sidx, "segment_run_id": sid, "segment_label": slbl, "segmentLabelEn": slbl_en, "is_segment_start": pos == 0, "video_source_id": vid, "local_video_start_ms": _f1(ls), "local_video_end_ms": _f1(le), "video_start_ms": _f1(off_ms + ls), "video_end_ms": _f1(off_ms + le), "actions": r_acts, "action_count": len(r_acts), "assertions": r_as, "filmstrip": [{**fi, "rel": prefix_rel_path(fi.get("rel"), rp) or fi.get("rel"), "video_source_id": vid} for fi in (ch.get("filmstrip") or ()) if isinstance(fi, dict)], **({"roi_crops": remap_roi_crops(ch["roi_crops"], rel_prefix=rp, stage_offset=soff, default_stage_index=gi)} if ch.get("roi_crops") else {})})
        if hvid:
            svids.append({"id": sid, "label": f"续段 {sidx} · {slbl}" if slbl != f"续段 {sidx}" else f"续段 {sidx}", "labelEn": f"Seg {sidx} · {slbl_en}" if slbl_en != f"Segment {sidx}" else f"Segment {sidx}", "url": _assets._url(ap, vrel), "duration_ms": _f1(sdur), "timeline_offset_ms": _f1(off_ms), "stage_indices": gids, "is_segment": True})
        smeta.append({"segment_index": sidx, "segment_run_id": sid, "segment_label": slbl, "labelEn": slbl_en, "stage_indices": gids, "passed": bool(seg.get("passed")), "fatal_error": sf or None, "wall_sec": seg.get("wall_sec"), "timeline_offset_ms": _f1(off_ms), "duration_ms": _f1(sdur)})
        cum += sdur

    pi_map = pi_review_stage_map(pi)
    has_scope_blockers = bool(primary_fatal) or bool(sfatals) or any((m.get("passed") is False) or bool(m.get("fatal_error")) for m in smeta)
    if (
        not pi_map
        and not has_scope_blockers
        and isinstance(pi, dict)
        and str(pi.get("verdict") or "").strip().lower() == "override_pass"
        and pi.get("overall_passed") is True
    ):
        ov_rsn = str(pi.get("summary") or "Pi review override pass").strip()
        pi_map = {int(s["index"]): {"stage_index": int(s["index"]), "original_passed": False, "final_passed": True, "final_outcome": "pass", "disposition": "override_pass", "reason": ov_rsn} for s in stages if not s.get("skipped") and not s.get("ok") and not s.get("inconclusive")}
    pi_rets = {str(rt["retry_run_id"]): dict(rt) for rt in ((pi or {}).get("retries") or ()) if isinstance(rt, dict) and rt.get("retry_run_id")}
    r_as, r_acts, active_as, ret_p, ov_p, conf_p = [], [], [], 0, 0, 0
    for st in stages:
        (r_as if (st.get("skipped") and int(st["index"]) not in pi_map) else active_as if not st.get("skipped") else []).extend(st["assertions"])
    if not pi_map:
        return cum, svids, smeta, stools, sgoals, sfatals, active_as, r_as, r_acts, 0, 0, 0

    rebuilt, naid, nact = [], max((int(a.get("global_index") or 0) for a in (*active_as, *r_as)), default=0), max((int(a.get("global_step") or 0) for a in acts), default=0)
    for st in stages:
        si, pst = int(st["index"]), pi_map.get(int(st["index"]))
        if pst is None:
            if not st.get("skipped"):
                rebuilt.extend(st["assertions"])
            continue
        disp, pcls = str(pst.get("disposition") or pst.get("verdict") or "").lower(), pi_stage_outcome_class(pst)
        if bool(st.get("inconclusive")) and pcls == "pass" and not has_explicit_stage_evidence(pst):
            disp, pcls = "confirm_inconclusive", "inconclusive"
        fp_ok, is_inc, rt_id = pcls == "pass", pcls == "inconclusive", str(pst.get("retry_run_id") or "").strip() or None
        rt_b = pi_rets.get(rt_id) if rt_id else None
        rt_vr = normalize_run_relative_path(str(pst.get("retry_video_path") or (rt_b or {}).get("video_path") or "").strip(), run_dir)
        rt_vu = _assets._url(ap, rt_vr) if rt_vr and (run_dir / rt_vr).is_file() else None
        ev_u = [{"rel": f, "url": _assets._url(ap, f)} for f in (pst.get("evidence_frames") or ()) if isinstance(f, str) and f.strip()]
        iok, iinc, ilbl, isum, irv = bool(st["ok"]), bool(st.get("inconclusive")), str(st["status_label"] or ("通过" if st["ok"] else "失败")), str(st["summary"] or ""), str(st.get("review_reason") or "").strip()
        bvid = str(st["video_source_id"]) if st.get("video_source_id") is not None else "primary"
        st.update({"needs_review": False, "review_reason": ""})
        ias, iacts, ifilm = (
            [{**x, "round_id": "initial", "video_source_id": x["video_source_id"] if x.get("video_source_id") is not None else bvid} for x in st[k]]
            for k in ("assertions", "actions", "filmstrip")
        )
        if not iok:
            st["initial_failure"] = {"status_label": ilbl, "statusLabelEn": _i18n._LABEL_ZH_EN.get(ilbl, _i18n._STATUS_EN.get(str(st.get("status") or ""), ilbl)), "summary": isum, "assertions": [{k: a.get(k) or "" for k in ("point", "evidence", "observed", "frame")} | {"video_time_ms": a.get("video_time_ms") or 0.0} for a in ias if not a["ok"]]}
        rt_acts, rt_film = [], []
        if isinstance(rt_b, dict) and rt_id:
            for ra in rt_b.get("actions") or ():
                if isinstance(ra, dict):
                    nact += 1
                    pr, por = str(ra.get("pre_frame_rel") or "").strip(), str(ra.get("post_frame_rel") or "").strip()
                    rt_t, rt_ten = mask_secrets(str(ra.get("title") or "操作")), mask_secrets(str(ra.get("actionTitleEn") or ra.get("titleEn") or ra.get("title") or "Action"))
                    e = {**ra, "id": f"act_r_{nact}", "global_step": nact, "stage_index": si, "step_index": int(ra.get("step_index") or len(rt_acts) + 1), "badge": str(ra.get("badge") or "补跑操作"), "badgeEn": str(ra.get("badgeEn") or "Retry action"), "title": rt_t, "titleEn": rt_ten, "actionTitleEn": rt_ten, "note": mask_secrets(str(ra.get("note") or "")), "mode": str(ra.get("mode") or "S1"), "ok": bool(ra.get("ok", True)), "elapsed_ms": _f1(ra.get("elapsed_ms")), "video_start_ms": _f1(ra.get("video_start_ms")), "video_time_ms": _f1(ra.get("video_time_ms")), "pre_frame": _assets._url(ap, pr) if pr else "", "post_frame": _assets._url(ap, por) if por else "", "pre_frame_rel": pr, "post_frame_rel": por, "fw": int(ra.get("fw") or dfw), "fh": int(ra.get("fh") or dfh), "video_source_id": rt_id, "segment_index": int(st.get("segment_index") or 1), "round_id": "review", "from_retry": True}
                    rt_acts.append(e)
                    r_acts.append(e)
            seen_rf: set[str] = set()
            for fi in (rt_b.get("filmstrip") or ()) or ev_u:
                if isinstance(fi, dict) and (fr := str(fi.get("rel") or "").strip()) and fr not in seen_rf:
                    seen_rf.add(fr)
                    rfn = len(rt_film) + 1
                    rt_film.append({"index": rfn, "rel": fr, "url": _assets._url(ap, fr), "label": mask_secrets(str(fi.get("label") or f"补跑帧 #{rfn}")), "labelEn": mask_secrets(str(fi.get("labelEn") or fi.get("label") or f"Retry frame #{rfn}")), "video_time_ms": fi.get("video_time_ms") or 0.0, "video_source_id": rt_id, "round_id": "review"})
        rt_w, rt_st, rt_d = (rt_b or {}).get("wall_sec"), len(rt_acts) or int((rt_b or {}).get("total_steps") or 0), str((rt_b or {}).get("diagnosis") or pst.get("root_cause") or "").strip()
        rt_f = str((rt_b or {}).get("fatal_error") or "").strip() or (str((rs.get("meta") or {}).get("fatal_error") or "").strip() if (rt_id and isinstance(rs := read_json_dict(run_dir / "retries" / rt_id / "summary.json"), dict)) else "")
        st["pi_review"], s3, s3_en = _i18n.build_pi_review_block(disp=disp, fp_ok=fp_ok, is_inc=is_inc, iok=iok, irv=irv, isum=isum, ias=ias, pst=pst, rt_id=rt_id, rt_st=rt_st, rt_w=rt_w, rt_d=rt_d, rt_f=rt_f, rt_vu=rt_vu, ev_u=ev_u)
        if rt_id and isinstance(rt_b, dict):
            rev_as, raw_ras = [], [x for x in (rt_b.get("assertions") or ()) if isinstance(x, dict)] or [{"ok": fp_ok, "text": st["assert_spec"] or st["title"], "evidence": s3, "observed": str(pst.get("observed") or ""), "frame_path": ev_u[-1]["rel"] if ev_u else "", "video_ms": 0.0}]
            for kpi, ra in enumerate(raw_ras, start=1):
                naid += 1
                rfp = str(ra.get("frame_path") or "").strip() or (ev_u[-1]["rel"] if ev_u else "")
                if isinstance(ra.get("evidence_frames"), list) and ra["evidence_frames"]:
                    rev_f = [{"url": _assets._url(ap, str(ef.get("rel") or "")) or str(ef.get("url") or ""), "rel": str(ef.get("rel") or ""), "index": int(ef.get("index") or ie + 1), "is_primary": bool(ef.get("is_primary"))} for ie, ef in enumerate(ra["evidence_frames"]) if isinstance(ef, dict) and (ef.get("rel") or ef.get("url"))]
                elif ev_u:
                    rev_f = [{"url": ef["url"], "rel": ef["rel"], "index": ie + 1, "is_primary": ef["rel"] == rfp} for ie, ef in enumerate(ev_u)]
                else:
                    rev_f = [{"url": _assets._url(ap, rfp), "rel": rfp, "index": 1, "is_primary": True}] if rfp else []
                fb_used = False
                if not rfp:
                    fba = ias[kpi - 1] if 0 < kpi <= len(ias) else (ias[0] if ias else None)
                    if fba and fba.get("frame_rel"):
                        rfp, fb_used = str(fba["frame_rel"]), True
                        rev_f = list(fba.get("evidence_frames") or []) or [{"url": _assets._url(ap, rfp), "rel": rfp, "index": 1, "is_primary": True}]
                    elif ifilm:
                        rfp, fb_used = str(ifilm[-1]["rel"]), True
                        rev_f = [{"url": ifilm[-1]["url"], "rel": rfp, "index": 1, "is_primary": True}]
                ra_ev, ra_ev_en = _i18n.format_retry_evidence_texts(ra.get("evidence"), s3=s3, s3_en=s3_en, rt_f=rt_f, rt_st=rt_st, fb_used=fb_used)
                ra_vms = float(ias[0].get("video_time_ms") or st.get("local_video_end_ms") or 0.0) if (fb_used and not rt_vu and ias) else float(ra.get("video_ms") or 0.0)
                lnk = next((a["id"] for a in reversed(rt_acts) if rfp and a["post_frame_rel"] == rfp), rt_acts[-1]["id"] if rt_acts else None)
                rev_as.append(_make_assertion(naid, si, kpi, bool(ra.get("ok", fp_ok)), str(ra.get("text") or st["assert_spec"] or st["title"]), ra_ev, str(ra.get("observed") or ""), rfp, rev_f, ra_vms, dfw, dfh, ap, lnk, vid_src=rt_id if rt_vu else bvid, seg_idx=int(st.get("segment_index") or 1), tl_ms=float(st["video_end_ms"]), extra={"round_id": "review", "from_retry": True, "evidenceEn": mask_secrets(ra_ev_en)}))
        else:
            rev_as, naid = build_pi_reviewed_assertions(ias, next_global_aid=naid, final_passed=fp_ok, is_inconclusive=is_inc, step3_result=s3, observed_override=mask_secrets(clean_human_evidence(str(pst["observed"]))) if pst.get("observed") else None, original_stage_passed=iok, assertion_updates=pst.get("assertion_updates"))
            for u in rev_as:
                uv = "inconclusive" if u.get("inconclusive") else ("pass" if u.get("ok") else "fail")
                u.setdefault("verdictLabelEn", _i18n._STATUS_EN[uv])
                u["evidenceEn"] = _i18n._ev_en(str(u.get("evidence") or ""))
        if fp_ok and any(not a["ok"] for a in rev_as):
            r_as.extend({**a, "round_id": a.get("round_id") or "review_superseded"} for a in rev_as if not a["ok"] and not any(x.get("id") == a.get("id") for x in ias))
            rev_as = [({**a, "ok": True, "inconclusive": False, "verdict": "pass", "verdictLabelEn": "Pass", "pi_overridden": True, "initial_evidence": a.get("initial_evidence") or a.get("evidence") or "", "evidence": f"复核改判通过：{s3}", "evidenceEn": f"Override pass: {s3_en}"} if not a["ok"] else a) for a in rev_as]
        r_as.extend(ias)
        rlbl, rlbl_en, ilbl_en = _i18n.pi_round_labels(disp, fp_ok=fp_ok, is_inc=is_inc, iok=iok, ilbl=ilbl, status=str(st.get("status") or ""))
        st["rounds"] = [
            {"id": "review", "label": rlbl, "labelEn": rlbl_en, "ok": fp_ok, "inconclusive": is_inc, "video_source_id": rt_id if (rt_id and rt_vu) else bvid, "assertions": rev_as, "actions": rt_acts if rt_id else iacts, "filmstrip": rt_film if (rt_id and rt_film) else ifilm},
            {"id": "initial", "label": f"第 1 次 · 初次{ilbl}", "labelEn": f"Attempt 1 · Initial {ilbl_en}", "ok": iok, "inconclusive": iinc, "video_source_id": bvid, "assertions": ias, "actions": iacts, "filmstrip": ifilm},
        ]
        st.update({"skipped": False, "assertions": rev_as, "passed_assertions": sum(a["ok"] for a in rev_as), "failed_assertions": sum(not a["ok"] and not a.get("inconclusive") for a in rev_as), "total_assertions": len(rev_as), **({"filmstrip": rt_film} if rt_id and rt_film else {})})
        ret_p, ov_p, conf_p = _i18n.apply_pi_stage_outcome(st, disp=disp, fp_ok=fp_ok, is_inc=is_inc, iok=iok, s3=s3, s3_en=s3_en, ret_p=ret_p, ov_p=ov_p, conf_p=conf_p)
        rebuilt.extend(rev_as)
    return cum, svids, smeta, stools, sgoals, sfatals, rebuilt, r_as, r_acts, ret_p, ov_p, conf_p


def build_unified_report_data(
    run_dir: Path,
    *,
    title: str | None = None,
    asset_prefix: str = ".",
    include_segments: bool = True,
    default_title: str | None = None,
) -> dict[str, Any]:
    """Load run directory artifacts into the unified cinema report payload."""
    from skydive_ext.engine.cross_stage_ledger import collect_ledger_entries_from_run
    from skydive_ext.extensions import get_active_extension

    r_sum, evs = load_summary_and_events(run_dir)
    st = collect_run_state(r_sum or None, evs, segments=None, recover_stranded=False)
    r_plan, pmap, outs, auds, tmap, ckall, tools_l = st["plan"] or {}, st["plan_stages"], st["outcomes_by_stage"], st["audits_by_stage"], st["ticks_by_stage"], st["ckpts_all"], st["tools"]
    sr, pi, segs = load_strong_review(run_dir), load_pi_review(run_dir), (load_run_segments(run_dir) if include_segments else [])
    plat = str(r_plan.get("platform") or r_sum.get("platform") or "android").lower()
    is_mob = plat in ("android", "ios", "harmony")
    dfw, dfh = next(((int(t["meta"]["frame_width"]), int(t["meta"]["frame_height"])) for tl in tmap.values() for t in tl if isinstance(t.get("meta"), dict) and t["meta"].get("frame_width") and t["meta"].get("frame_height")), (672, 1470) if is_mob else (1470, 882))
    goal_t, prompts = _assets.load_run_goal_and_prompts(run_dir)

    sm, vrel = (r_sum.get("meta") if isinstance(r_sum.get("meta"), dict) else {}), normalize_run_relative_path(str(r_sum.get("recording_path") or "recording.mp4"), run_dir)
    hvid = bool(vrel and (run_dir / vrel).is_file())
    dur = _probe_video_duration_ms(run_dir / vrel) if hvid else None
    max_vms = max((float(ev[k]) for ev in evs for k in ("video_time_ms", "video_end_ms") if isinstance(ev.get(k), int | float)), default=0.0)
    iw = float(sm["initial_wall_ms"]) if isinstance(sm.get("initial_wall_ms"), int | float) and float(sm["initial_wall_ms"]) > 0 else float(r_sum.get("wall_ms") or 1000.0)
    dur = max(max_vms + 500.0, iw) if not dur else (max_vms + 200.0 if dur < max_vms else float(dur))

    exp_lang = str(r_sum.get("lang") or sm.get("lang") or r_plan.get("lang") or "").strip().lower()
    init_en = (not exp_lang.startswith("zh")) if exp_lang else (not has_cjk(goal_t)) if goal_t else True
    stages_out, all_acts, all_as, prev_f, g_act, g_aid, cum_no_vid_ms = [], [], [], None, 0, 0, 0.0
    for si in sorted(set(pmap) | set(outs) | set(tmap)):
        ps, os_ = pmap.get(si, {}), outs.get(si, {})
        as_ = as_r if isinstance(as_r := os_.get("audit") or auds.get(si), dict) else {}
        scks, stks = ckall.get(si, []), sorted(tmap.get(si, []), key=lambda t: int(t.get("tick_index", 0)))
        sck, eck = next((c for c in scks if c.get("label") == "stage_start" and c.get("frame_path")), None), next((c for c in scks if c.get("label") == "stage_settled" and c.get("frame_path")), None)
        vs = float(os_["video_start_ms"]) if os_.get("video_start_ms") is not None else (float(sck["video_time_ms"]) if (sck and sck.get("video_time_ms") is not None) else (max(0.0, float(stks[0]["video_time_ms"]) - 1500.0) if (stks and stks[0].get("video_time_ms") is not None) else cum_no_vid_ms))
        ve = float(os_["video_end_ms"]) if os_.get("video_end_ms") is not None else (float(eck["video_time_ms"]) if (eck and eck.get("video_time_ms") is not None) else (float(stks[-1]["video_time_ms"]) if (stks and stks[-1].get("video_time_ms") is not None) else float(vs) + max(100.0, float(os_.get("elapsed_ms") or sum(float(tk.get("elapsed_ms") or 0.0) for tk in stks) or 1000.0))))
        cum_no_vid_ms = max(cum_no_vid_ms, float(ve))
        fm_map = {sck["frame_path"]: {"label": "阶段起始", "labelEn": "Stage start", "video_time_ms": _f1(sck.get("video_time_ms") or vs)}} if (sck and sck.get("frame_path")) else {}
        st_acts, dfold, vis, last_xy = [], 0, 0, None
        cur_f, cur_ms = (sck["frame_path"] if (sck and sck.get("frame_path")) else prev_f), float(sck["video_time_ms"] if (sck and sck.get("video_time_ms") is not None) else vs)
        for tk in stks:
            vb, por, vms = (tk.get("action_verb") or "").lower().strip(), tk.get("frame_path"), float(tk["video_time_ms"] if tk.get("video_time_ms") is not None else cur_ms)
            tm, ta = (tk.get("meta") if isinstance(tk.get("meta"), dict) else {}), (tk.get("action_args") if isinstance(tk.get("action_args"), dict) else {})
            fw, fh = int(tm.get("frame_width") or dfw), int(tm.get("frame_height") or dfh)
            if vb == "done":
                dfold += 1
                if por:
                    fm_map.setdefault(por, {"label": "阶段结束", "labelEn": "Stage end", "video_time_ms": _f1(vms)})
                    cur_f = por
                cur_ms = vms
                continue
            vis, g_act, sem = vis + 1, g_act + 1, _sem_action(tk, fw, fh)
            if por:
                fm_map[por] = {"label": sem["title"], "labelEn": sem["title_en"], "video_time_ms": _f1(vms)}
            anno, last_xy = _i18n.build_action_annotation(sem, ta, fw, fh, last_xy)
            pr, title_en = cur_f or por, mask_secrets(sem["title_en"])
            st_acts.append({"id": f"act_{g_act}", "global_index": g_act, "stage_index": si, "step_index": vis, "tick_index": int(tk.get("tick_index", vis)), "kind": sem["kind"], "badge": sem["badge"], "badgeEn": sem["badge_en"], "title": mask_secrets(sem["title"]), "titleEn": title_en, "actionTitleEn": title_en, "note": mask_secrets(str(sem.get("note") or "")), "mode": str(tm.get("mode") or ("S2" if tk.get("reflection") else "S1")), "is_reflect": bool(tk.get("reflection") or sem["kind"] == "reflect"), "dom_hit": bool(sem.get("dom_hit")), "ok": bool(tk.get("action_ok", True)), "error": mask_secrets(str(tk["action_error"])) if tk.get("action_error") else None, "elapsed_ms": _f1(tk.get("elapsed_ms")), "video_start_ms": _f1(cur_ms), "video_time_ms": _f1(vms), "timeline_ms": _f1(vms), "video_source_id": "primary", "segment_index": 1, "pre_frame": _assets._url(asset_prefix, pr), "post_frame": _assets._url(asset_prefix, por), "pre_frame_rel": pr, "post_frame_rel": por, "pre_is_fallback": cur_f is None, "fw": fw, "fh": fh, "annotation": anno})
            cur_f, cur_ms = por or cur_f, vms
        all_acts.extend(st_acts)
        if eck and eck.get("frame_path"):
            fm_map.setdefault(eck["frame_path"], {"label": "终态画面", "labelEn": "Settled frame", "video_time_ms": _f1(eck.get("video_time_ms") or ve)})
            prev_f = eck["frame_path"]
        elif cur_f:
            prev_f = cur_f
        afps, seen_f = list(as_.get("frame_paths") or ()), set()
        film = [{"index": i, "rel": fp, "url": _assets._url(asset_prefix, fp), "label": mask_secrets(str(fm_map.get(fp, {}).get("label") or f"过程帧 #{i}")), "labelEn": mask_secrets(str(fm_map.get(fp, {}).get("labelEn") or fm_map.get(fp, {}).get("label") or f"Process frame #{i}")), "video_time_ms": fm_map.get(fp, {}).get("video_time_ms"), "is_burst": Path(fp).name.lower().startswith(("burst_", "peak_")) and fp not in fm_map} for i, fp in enumerate(afps, start=1) if fp and not (fp in seen_f or seen_f.add(fp))]
        am = as_.get("meta") if isinstance(as_.get("meta"), dict) else {}
        a_obs, av_low = mask_secrets(str(am.get("observed") or "").strip()), str(as_.get("verdict") or "").strip().lower()
        has_a, st_as = bool(as_) and av_low != "skipped", []
        for kpi, kp in enumerate(as_.get("key_points_checked") or (), start=1):
            if not isinstance(kp, dict):
                continue
            g_aid += 1
            fpr, sf_k = kp.get("frame_path"), set()
            efs = [{"url": _assets._url(asset_prefix, afps[fi - 1]), "rel": afps[fi - 1], "index": fi, "is_primary": afps[fi - 1] == fpr} for fi in (kp.get("frame_indices") or ([kp["frame_index"]] if kp.get("frame_index") else ())) if isinstance(fi, int) and 1 <= fi <= len(afps) and afps[fi - 1] and not (afps[fi - 1] in sf_k or sf_k.add(afps[fi - 1]))]
            if fpr and fpr not in sf_k:
                efs.insert(0, {"url": _assets._url(asset_prefix, fpr), "rel": fpr, "index": 0, "is_primary": True})
            vms, kok = float(kp["video_time_ms"] if kp.get("video_time_ms") is not None else ve), bool(kp.get("ok", True))
            kinc = (not kok) and (str(kp.get("verdict") or "").strip().lower() in ("impossible", "inconclusive") or av_low in ("impossible", "inconclusive"))
            st_as.append(_make_assertion(g_aid, si, kpi, kok, str(kp.get("point") or "").strip(), str(kp.get("evidence") or ""), str(kp.get("observed") or "").strip(), fpr, efs, vms, dfw, dfh, asset_prefix, next((a["id"] for a in st_acts if fpr and a["post_frame_rel"] == fpr), None), inc=kinc))
        spec = str(ps.get("assert") or ps.get("assert_spec") or "").strip()
        if not st_as and (spec or has_a):
            g_aid += 1
            pr = next((r for r in reversed(afps) if r), "") or str((eck or {}).get("frame_path") or "") or str((st_acts[-1].get("post_frame_rel") if st_acts else "") or "") or str((film[-1]["rel"] if film else "") or "")
            evs_s = [{"url": _assets._url(asset_prefix, pr), "rel": pr, "index": 1, "is_primary": True}] if pr else []
            if pr and not any(f["rel"] == pr for f in film):
                film.append({"index": len(film) + 1, "rel": pr, "url": _assets._url(asset_prefix, pr), "label": "终态画面", "labelEn": "Settled frame", "video_time_ms": _f1(ve)})
            lnk = next((a["id"] for a in reversed(st_acts) if pr and a["post_frame_rel"] == pr), st_acts[-1]["id"] if st_acts else None)
            rst_o = str(os_.get("status") or "").strip().lower()
            unex, est = not rst_o and not has_a and not st_acts, ("skipped" if (not rst_o and not has_a and not st_acts) else (rst_o or "fail"))
            sok = bool(as_.get("ok")) if has_a and as_.get("ok") is not None else (est == "pass")
            sinc = (not sok) and (av_low in ("impossible", "inconclusive") or est in ("impossible", "inconclusive"))
            sev = str(as_.get("why") or os_.get("error") or ("断言通过" if sok else ("未执行" if unex else _i18n._STATUS_ZH.get(est, est))))
            sev_en = str(as_.get("why") or os_.get("error") or ("Assertion passed" if sok else ("Not executed" if unex else _i18n._STATUS_EN.get(est, est))))
            vms, subs = float((eck or {}).get("video_time_ms") or ve), (ps.get("sub_assertions") if isinstance(ps.get("sub_assertions"), list) else [])
            split, g_aid = synthesize_interrupted_sub_assertions(plan_sub_assertions=subs, stage_index=si, start_global_id=g_aid - 1, single_ok=sok, single_inc=sinc, evidence=sev, observed=a_obs, frame_url=_assets._url(asset_prefix, pr), frame_rel=pr, evidence_frames=evs_s, video_time_ms=vms, fw=dfw, fh=dfh, linked_action_id=lnk, mask_fn=mask_secrets) if (not has_a and len(subs) >= 2) else ([], g_aid)
            for sa in split:
                sa["verdictLabelEn"], sa["evidenceEn"] = _i18n._STATUS_EN.get(str(sa.get("verdict") or ""), "Fail"), mask_secrets(clean_human_evidence(sev_en))
            pt_raw = spec or str(os_.get("goal") or ps.get("action") or "")
            st_as.extend(split or [_make_assertion(g_aid, si, 1, sok, pt_raw or f"阶段 {si} 验收", sev, a_obs, pr, evs_s, vms, dfw, dfh, asset_prefix, lnk, inc=sinc, extra={"pointEn": mask_secrets(pt_raw or f"Stage {si} assertion"), "evidenceEn": mask_secrets(clean_human_evidence(sev_en))})])
        all_as.extend(st_as)
        pkp, fkp = sum(k["ok"] for k in st_as), sum(not k["ok"] for k in st_as)
        rst = str(os_.get("status") or "").strip().lower() or ("skipped" if (not has_a and not st_acts) else ("fail" if fkp > 0 else "pass"))
        skp, inc = rst == "skipped", (rst != "skipped") and (rst in ("impossible", "inconclusive") or (av_low in ("impossible", "inconclusive") and rst != "pass"))
        rst, sok, roi_c = ("inconclusive" if inc else rst), (not skp) and ("inconclusive" if inc else rst) == "pass" and fkp == 0, list(as_.get("roi_crops") or ())
        gfull, fh_str, nrev = mask_secrets(str(os_.get("goal") or ps.get("action") or ps.get("name") or "")), _forensics_html(os_, sok, roi_c, asset_prefix, is_en=init_en), bool(am.get("needs_review") is True) and sok
        st_title, st_sum = re.sub(r"\s+", " ", gfull).strip(), mask_secrets(clean_human_evidence(str(as_.get("why") or "")))
        stages_out.append({"index": si, "title": st_title or f"阶段 {si}", "titleEn": st_title or f"Stage {si}", "goal": gfull, "assert_spec": mask_secrets(spec), "ok": sok, "inconclusive": inc, "skipped": skp, "status": rst, "status_label": _i18n._STATUS_ZH.get(rst, rst or "未知"), "statusLabelEn": _i18n._STATUS_EN.get(rst, rst or "Unknown"), "forensics_path": str(os_.get("forensics_path") or "") if not sok else "", "has_forensics": bool(fh_str), "elapsed_ms": _f1(os_.get("elapsed_ms") or max(0.0, float(ve) - float(vs))), "video_start_ms": _f1(vs), "video_end_ms": _f1(ve), "local_video_start_ms": _f1(vs), "local_video_end_ms": _f1(ve), "video_source_id": "primary", "segment_index": 1, "segment_run_id": None, "segment_label": "", "segmentLabelEn": "", "is_segment_start": False, "summary": st_sum, "summaryEn": st_sum, "audit_observed": a_obs, "audit_model": mask_secrets(str(am.get("audit_model") or "").strip()), "audit_tier": int(as_.get("tier") or 0), "needs_review": nrev, "review_reason": mask_secrets(str(am.get("review_reason") or "").strip()) if nrev else "", "passed_assertions": pkp, "failed_assertions": fkp, "total_assertions": len(st_as), "assertions": sorted(st_as, key=lambda k: k["stage_kp_index"]), "actions": st_acts, "action_count": len(st_acts), "done_folded": dfold, "filmstrip": film, "roi_crops": roi_c, "_forensics_html": fh_str})

    sfat, siok = mask_secrets(str(sm.get("fatal_error") or sm.get("error") or "").strip()), (bool(sm["initial_ok"]) if "initial_ok" in sm else (bool(r_sum.get("ok")) if r_sum else None))
    ns_ids = [int(s["index"]) for s in stages_out if not s.get("skipped")]
    all_rec = bool(stages_out and not ns_ids and (any(int(s["index"]) in outs or int(s.get("action_count") or 0) > 0 for s in stages_out) or sfat or siok is False))
    for s in stages_out:
        if s.get("skipped") and (all_rec or (bool(sfat) and int(s["index"]) > max(ns_ids, default=0))):
            oe, rs = str((outs.get(int(s["index"])) or {}).get("error") or "").strip(), str(s.get("summary") or "").strip()
            comb, comb_en, slbl = _i18n.format_interrupted_stage_texts(oe, rs, sfat, in_outs=int(s["index"]) in outs, act_cnt=int(s.get("action_count") or 0))
            s.update({"skipped": False, "ok": False, "status": "fail", "status_label": slbl, "statusLabelEn": _i18n._LABEL_ZH_EN[slbl], "summary": comb, "summaryEn": comb_en})
            for a in s["assertions"]:
                a["ok"], a["verdict"], a["verdictLabelEn"] = False, "fail", "Fail"
                pe = "" if (ev := str(a.get("evidence") or "").strip()) == "未执行" else ev
                a["evidence"] = mask_secrets(f"{pe}；中断原因：{sfat}" if pe else comb) if (sfat and sfat not in pe) else (pe or comb)
                a["evidenceEn"] = mask_secrets(f"{pe}; Interrupted: {sfat}" if pe else comb_en) if (sfat and sfat not in pe) else (pe or comb_en)
            s["passed_assertions"], s["failed_assertions"] = sum(a["ok"] for a in s["assertions"]), sum(not a["ok"] for a in s["assertions"])

    if not hvid:
        dur = max(dur, cum_no_vid_ms)
    pdur = float(dur)
    cum, svids, smeta, stools, sgoals, sfatals, all_as, r_as, r_acts, ret_p, ov_p, conf_p = _apply_segments_and_pi(run_dir, segs, pi, asset_prefix, stages_out, all_acts, all_as, pdur, g_act, g_aid, dfw, dfh, primary_fatal=sfat)
    rescued_rt = None
    act_now = [s for s in stages_out if not s.get("skipped")]
    if ((not act_now) or (all(int(s.get("action_count") or 0) == 0 for s in act_now) and bool(sfat))) and (res := _rescue_from_retry(run_dir, pi, asset_prefix, sfat, dfw, dfh)):
        m_st, m_ac, m_as, m_dur, rescued_rt = res
        r_as.extend(a for s in stages_out for a in s.get("assertions") or () if not a.get("ok"))
        stages_out, all_acts, all_as, ret_p, cum = m_st, m_ac, m_as, len(m_st), max(cum, m_dur)
    dur, pi_smap = max(dur, cum), pi_review_stage_map(pi)
    v_srcs = _assets.collect_video_sources(run_dir, asset_prefix=asset_prefix, hvid=hvid, vrel=vrel, pdur=pdur, svids=svids, stages_out=stages_out, pi=pi, rescued_rt=rescued_rt)

    inc_as, fail_as = [k for k in all_as if not k["ok"] and k.get("inconclusive")], [k for k in all_as if not k["ok"] and not k.get("inconclusive")]
    spool = [s for s in stages_out if not s.get("skipped")] or stages_out
    p_st, i_st, f_st = sum(s["ok"] for s in spool), sum(not s["ok"] and s.get("inconclusive") for s in spool), sum(not s["ok"] and not s.get("inconclusive") for s in spool)
    pi_vl = str((pi or {}).get("verdict") or "").strip().lower()
    has_exp_pi_pass = any(is_explicit_stage_pass(st_rev) for st_rev in pi_smap.values())
    pi_ov = isinstance(pi, dict) and pi_vl == "override_pass" and pi.get("overall_passed") is True and has_exp_pi_pass and f_st == 0 and not fail_as and i_st == 0 and not inc_as
    rescued = rescued_rt is not None and f_st == 0 and not fail_as and not inc_as and bool(spool)
    unres_s = (not pi_ov) and any(((m.get("passed") is False) or bool(m.get("fatal_error"))) and (not (so := [s for s in spool if int(s["index"]) in {int(x) for x in (m.get("stage_indices") or ())}]) or not all(s["ok"] for s in so) or not any(is_explicit_stage_pass(pi_smap.get(int(s["index"]))) for s in so)) for m in smeta)
    pobjs = [s for s in spool if int(s.get("segment_index") or 1) == 1]
    unres_p = (not pi_ov and not rescued) and ((not pobjs and (bool(sfat) or siok is False)) or (bool(sfat) and (not all(s["ok"] for s in pobjs) or not any(is_explicit_stage_pass(pi_smap.get(int(s["index"]))) for s in pobjs))))
    all_ok = not fail_as and not inc_as and f_st == 0 and i_st == 0 and bool(spool) and not unres_s and not unres_p
    hfail = f_st > 0 or bool(fail_as) or unres_s or unres_p or pi_vl == "confirm_fail"
    sum_inc_unresolved = str(r_sum.get("outcome") or "").lower() == "inconclusive" and not (has_exp_pi_pass and bool(spool) and i_st == 0 and not inc_as and pi_vl in ("override_pass", "retry_passed") and bool((pi or {}).get("overall_passed")))
    inc_arg = max(i_st, len(inc_as)) or (1 if (pi_vl == "confirm_inconclusive" or sum_inc_unresolved) else 0)
    exp_ok = True if (rescued and all_ok) else (bool(pi["overall_passed"]) and all_ok if isinstance(pi, dict) and pi.get("overall_passed") is not None else (bool(r_sum.get("ok", all_ok)) and all_ok if r_sum else all_ok))
    run_out = compute_run_outcome(passed_stages=p_st, failed_stages=1 if hfail else 0, inconclusive_stages=inc_arg, total_stages=len(spool), has_fatal_error=hfail, explicit_ok=exp_ok)
    init_a = fail_as[0] if fail_as else (inc_as[0] if inc_as else (all_as[0] if all_as else None))
    init_si = init_a["stage_index"] if init_a else next((s["index"] for s in spool if not s["ok"]), spool[0]["index"] if spool else 1)

    rb = get_active_extension().report_branding
    eff_tool_map, eff_plat_map = {**TOOL_LABEL_MAP, **(rb.tool_labels if rb else {})}, {**_i18n._PLAT_ZH, **(rb.platform_labels if rb else {})}
    tools_sum = [{"tool": eff_tool_map.get(str(t.get("tool_name") or ""), str(t.get("tool_name") or "")), "toolEn": _i18n._TOOL_EN.get(str(t.get("tool_name") or ""), str(t.get("tool_name") or "")), "raw_tool": str(t.get("tool_name") or ""), "ok": bool(t.get("ok", True)), "summary": mask_secrets(str(t.get("summary") or "")), "elapsed_ms": _f1(t.get("elapsed_ms"))} for t in tools_l] + stools
    run_id, case_name = str(r_plan.get("run_id") or r_sum.get("run_id") or run_dir.name), str(r_sum.get("case_name") or r_plan.get("case_name") or r_plan.get("run_id") or r_sum.get("run_id") or run_dir.name)
    goal_t, goal_en = _i18n.format_segment_goals(goal_t, sgoals)
    if isinstance(pi, dict):
        pi = {**pi, **({"summary": mask_secrets(clean_human_evidence(str(pi["summary"])))} if pi.get("summary") else {}), **({"root_cause": mask_secrets(clean_human_evidence(str(pi["root_cause"])))} if pi.get("root_cause") else {})}
    ext_def_title = (rb.default_report_title if (rb and rb.default_report_title) else "") or _assets._DEFAULT_BRAND_THEME.default_report_title
    resolved_t, resolved_t_en, default_lang = _i18n.resolve_report_titles_and_lang(title=title, case_name=case_name, run_id=run_id, plat=plat, p_stgs=[pmap[k] for k in sorted(pmap)], default_title=default_title, ext_def_title=ext_def_title, r_sum=r_sum, sm=sm, r_plan=r_plan, goal_t=goal_t)
    fs_ms = stages_out[0]["video_start_ms"] if stages_out else 0.0
    _w = lambda s_k, ms_k: float(r_sum.get(ms_k) or sm.get(ms_k) or (float(r_sum[s_k]) * 1000.0 if isinstance(r_sum.get(s_k), int | float) else 0.0) or (float(sm[s_k]) * 1000.0 if isinstance(sm.get(s_k), int | float) else 0.0) or 0.0)  # noqa: E731
    exec_wall_ms = _w("exec_wall_sec", "exec_wall_ms") or float(r_sum.get("wall_ms") or (float(r_sum["wall_sec"]) * 1000.0 if isinstance(r_sum.get("wall_sec"), int | float) else 0.0) or dur)
    setup_wall_ms, raw_tot_wall = _w("setup_wall_sec", "setup_wall_ms"), _w("total_wall_sec", "total_wall_ms")
    total_wall_ms = raw_tot_wall if raw_tot_wall > 0 else max(exec_wall_ms + setup_wall_ms, exec_wall_ms)
    setup_wall_ms = (total_wall_ms - exec_wall_ms) if (setup_wall_ms <= 0.0 and total_wall_ms > exec_wall_ms + 500.0) else setup_wall_ms
    meta_d: dict[str, Any] = {
        "run_id": mask_secrets(run_id), "case_name": mask_secrets(case_name), "title": mask_secrets(resolved_t), "titleEn": mask_secrets(resolved_t_en),
        "defaultLang": default_lang, "platform": plat, "platform_label": eff_plat_map.get(plat, plat.upper()), "platformLabelEn": eff_plat_map.get(plat, plat.upper()),
        "is_mobile": is_mob, "model": mask_secrets(str(r_plan.get("model") or "")), "serial": mask_secrets(str(r_plan.get("serial") or r_sum.get("serial") or "")),
        "ok": run_out == "pass", "outcome": run_out, "inconclusive_count": i_st if i_st > 0 else (1 if run_out == "inconclusive" else 0),
        "inconclusive_stages": i_st, "inconclusive_assertions": len(inc_as), "has_write_action": normalize_has_write_action(sm, explicit=r_sum.get("has_write_action")),
        "retried_passed_count": ret_p, "overridden_count": ov_p, "confirmed_pass_count": conf_p, "needs_review_stages": sum(bool(s.get("needs_review")) for s in spool),
        "fatal_error": "" if rescued else "；".join([*([sfat] if sfat else []), *(z for z, _ in sfatals)]), "fatalErrorEn": "" if rescued else "; ".join([*([sfat] if sfat else []), *(e for _, e in sfatals)]),
        **({"initial_fatal_error": sfat} if rescued and sfat else {}), "app_transitions": _norm_app_transitions(r_sum.get("app_transitions") or sm.get("app_transitions")),
        "total_tokens": extract_total_tokens(sm), "wall_ms": _f1(exec_wall_ms), "exec_wall_ms": _f1(exec_wall_ms), "setup_wall_ms": _f1(setup_wall_ms),
        "total_wall_ms": _f1(total_wall_ms), "total_wall_sec": round(total_wall_ms / 1000.0, 2), "duration_ms": _f1(dur),
        "setup_band_end_ms": _f1(fs_ms) if (fs_ms > 1500.0 and tools_sum) else 0.0, "fw": dfw, "fh": dfh,
        "video_url": _assets._url(asset_prefix, vrel) if hvid else None, "video_sources": v_srcs, "segments": smeta, "has_video": hvid or bool(v_srcs),
        "total_stages": len(spool), "passed_stages": p_st, "failed_stages": f_st, "total_assertions": len(all_as),
        "passed_assertions": len(all_as) - len(fail_as) - len(inc_as), "failed_assertions": len(fail_as), "total_actions": len(all_acts),
        "initial_stage_index": init_si, "initial_assertion_id": init_a["id"] if init_a else None, "goal": goal_t, "goalEn": goal_en,
        "tools": tools_sum, "prompts": prompts, "cross_stage_ledger": collect_ledger_entries_from_run(r_sum, auds),
        "has_strong_review": bool(sr or (run_dir / "strong-review.json").is_file()),
    }
    meta_d["verdictLabelEn"] = _i18n._verdict_en(meta_d)
    out_data = {"meta": meta_d, "stages": stages_out, "all_actions": all_acts, "all_assertions": all_as, "round_assertions": r_as, "round_actions": r_acts, "pi_review": pi, "strong_review": sr}
    if include_segments and rb is not None and rb.transform_report_data is not None:
        out_data = rb.transform_report_data(out_data, Path(run_dir))
    return out_data


def render_unified_html_report(
    run_dir: Path | str,
    *,
    title: str | None = None,
    asset_prefix: str = ".",
    brand_theme: ReportBrandTheme | None = None,
) -> str:
    theme, rb = _assets.resolve_report_brand_theme(brand_theme)
    run_path = Path(run_dir)
    data = build_unified_report_data(run_path, title=title, asset_prefix=asset_prefix, default_title=theme.default_report_title)
    return _assets.render_unified_html_document(data, run_path, asset_prefix=asset_prefix, theme=theme, rb=rb)
