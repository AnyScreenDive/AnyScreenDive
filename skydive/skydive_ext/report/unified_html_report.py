"""Production Unified Cinema HTML report builder & shared `report-viewer` asset inliner."""

from __future__ import annotations

import contextlib
import html
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from skydive_ext.engine.credentials import mask_secrets
from skydive_ext.report.media import probe_video_duration_ms as _probe_video_duration_ms
from skydive_ext.report.report_hygiene import (
    ICON_LABEL_MAP,
    KEY_LABEL_MAP,
    TOOL_LABEL_MAP,
    build_pi_step2_action_text,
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
from skydive_ext.report.verdict import (
    build_pi_reviewed_assertions,
    compute_run_outcome,
    format_report_verdict_pill,
    normalize_has_write_action,
    pi_stage_outcome_class,
)

_DOM_QUOTED_RE = re.compile(r'^DOM hit:\s*"([^"]+)"@\(([\d.]+),\s*([\d.]+)\)(?:\s*\[([^\]]+)\])?')
_DOM_TAG_RE = re.compile(r"^DOM hit:\s*<[^>]+>@\(([\d.]+),\s*([\d.]+)\)")
_STATUS_ZH = {"pass": "通过", "fail": "失败", "impossible": "无法判定", "inconclusive": "无法判定", "skipped": "已重规划", "timeout": "超时", "max_steps": "达步数上限", "error": "异常"}
_PLAT_ZH = {"web": "Web Browser", "android": "Android", "ios": "iOS", "harmony": "HarmonyOS", "desktop": "Desktop"}
_SWIPE_ZH = {"up": "向上滑动", "down": "向下滑动", "left": "向左滑动", "right": "向右滑动"}
_CLICK_ZH = {"double_click": "双击", "right_click": "右键", "long_press": "长按"}


_UNSAFE_SCHEME_RE = re.compile(r"^\s*(?:javascript|data|vbscript)\s*:", re.IGNORECASE)


def _safe_href(url: str | None) -> str:
    s = str(url or "").strip()
    compact = re.sub(r"[\x00-\x20]+", "", s)
    return "" if (not s or _UNSAFE_SCHEME_RE.match(compact)) else s


def _safe_embed_json(obj: Any) -> str:
    return (
        json.dumps(obj, ensure_ascii=False)
        .replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _url(prefix: str, rel: str | None) -> str | None:
    if not rel:
        return None
    if not (safe := _safe_href(rel)):
        return None
    p, r = prefix.rstrip("/"), safe.lstrip("/")
    return f"{p}/{r}" if p and p != "." else r


def _f1(val: Any, default: float = 0.0) -> float:
    return round(float(val if val is not None else default), 1)


def _pt(args: dict[str, Any], meta: dict[str, Any], fw: int, fh: int) -> tuple[float, float] | None:
    rx, ry = args.get("x", meta.get("x")), args.get("y", meta.get("y"))
    if (rx is None or ry is None) and isinstance(xy := args.get("xy") or meta.get("xy"), list | tuple) and len(xy) >= 2:
        rx, ry = xy[0], xy[1]
    if rx is None or ry is None:
        return None
    try:
        x, y = float(rx), float(ry)
    except (TypeError, ValueError):
        return None
    cs = str(args.get("coord_space") or meta.get("coord_space") or "").lower()
    if 0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 and cs != "pixel":
        return (round(x * fw, 1), round(y * fh, 1))
    if (cs in {"normalized", "norm"} or x > fw or y > fh) and cs != "pixel" and 0.0 <= x <= 1000.0 and 0.0 <= y <= 1000.0:
        return (round((x / 1000.0) * fw, 1), round((y / 1000.0) * fh, 1))
    return (round(max(0.0, min(float(fw), x)) if cs == "pixel" else x, 1), round(max(0.0, min(float(fh), y)) if cs == "pixel" else y, 1))


def _sem_action(tick: dict[str, Any], fw: int, fh: int) -> dict[str, Any]:
    verb = (tick.get("action_verb") or "").lower().strip()
    args, meta = (tick.get("action_args") if isinstance(tick.get("action_args"), dict) else {}), (tick.get("meta") if isinstance(tick.get("meta"), dict) else {})
    fb, raw = str(meta.get("feedback") or "").strip(), str(tick.get("action_raw") or "").strip()
    if verb in ("click", "tap", "double_click", "right_click", "long_press", "move", "hover", "xy"):
        m = _DOM_QUOTED_RE.match(fb)
        lbl = ICON_LABEL_MAP.get(m.group(1).strip().lower(), m.group(1).strip()) if m else ("__svg_icon__" if _DOM_TAG_RE.match(fb) else None)
        st, pt = ((m.group(4) or "").strip().lower() or None if m else None), _pt(args, meta, fw, fh)
        cs = f"({int(round(pt[0]))}, {int(round(pt[1]))})" if pt else ""
        if verb in ("move", "hover"):
            t = f"悬停「{lbl}」" if (lbl and lbl != "__svg_icon__") else f"悬停目标 {cs}".strip()
            return {"kind": "hover", "badge": "悬停", "title": t, "target_label": lbl if (lbl and lbl != "__svg_icon__") else t, "dom_hit": bool(lbl), "pt": pt}
        kl = _CLICK_ZH.get(verb, "点击")
        if lbl == "__svg_icon__":
            t = bt = f"{kl}图标控件"
        elif lbl:
            t, bt = (f"点击输入框「{lbl}」", f"点击「{lbl}」") if lbl.startswith("请输入") else ((f"{'勾选' if st == 'unchecked' else ('取消勾选' if st == 'checked' else kl)}「{lbl}」",) * 2)
        else:
            t, bt = f"{kl}屏幕 {cs}".strip(), f"{kl} {cs}".strip()
        return {"kind": "click", "badge": kl, "title": t, "target_label": bt, "dom_hit": bool(lbl), "pt": pt}
    if verb == "scroll":
        dx, dy = float(args.get("dx") or 0), float(args.get("dy") or 0)
        if dx == 0 and dy == 0 and (mf := re.search(r"delta=\(([+-]?\d+),([+-]?\d+)\)", fb)):
            dx, dy = float(mf.group(1)), float(mf.group(2))
        t = (f"{'向右滚动' if dx > 0 else '向左滚动'} {'+' if dx > 0 else ''}{int(dx)}px" if abs(dx) >= abs(dy) and dx != 0 else (f"{'向下滚动' if dy > 0 else '向上滚动'} {'+' if dy > 0 else ''}{int(dy)}px" if dy != 0 else "滚动页面"))
        return {"kind": "scroll", "badge": "滚动", "title": t, "target_label": t, "dom_hit": False, "pt": _pt(args, meta, fw, fh)}
    if verb == "swipe":
        t = _SWIPE_ZH.get(str(args.get("direction") or "").lower(), "滑动屏幕")
        return {"kind": "swipe", "badge": "滑动", "title": t, "target_label": t, "dom_hit": False, "pt": _pt(args, meta, fw, fh)}
    if verb in ("type", "input", "fill"):
        t = f"输入「{tx}」" if (tx := str(args.get("text") or "")) else "输入文本"
        return {"kind": "type", "badge": "输入", "title": t, "target_label": t, "dom_hit": False, "pt": None}
    if verb in ("press", "key", "hotkey"):
        keys = args.get("keys") or ([args["key"]] if args.get("key") else ())
        t = f"按下{' + '.join(KEY_LABEL_MAP.get(str(k).lower(), str(k)) for k in keys) or '按键'}"
        return {"kind": "press", "badge": "按键", "title": t, "target_label": t, "dom_hit": False, "pt": None}
    if verb == "wait":
        sec = float(args.get("ms") or 1000) / 1000.0
        ss = f"{sec:.1f}".rstrip("0").rstrip(".") if sec >= 1 else f"{sec:.1f}"
        return {"kind": "wait", "badge": "等待", "title": f"等待页面稳定 ({ss}s)", "target_label": f"等待 {ss}s", "dom_hit": False, "pt": None}
    if verb == "reflect" or tick.get("reflection"):
        note = raw[8:].strip() if raw.lower().startswith("reflect:") else raw
        if isinstance(rf := tick.get("reflection"), dict) and (ex := str(rf.get("next_action_plan") or rf.get("reason") or rf.get("summary") or "").strip()) and ex not in note:
            note = f"{note} · {ex}".strip(" ·")
        return {"kind": "reflect", "badge": "调整", "title": "调整操作路径", "target_label": "调整路径", "note": note, "dom_hit": False, "pt": None}
    return {"kind": "done", "badge": "完成", "title": "本阶段操作完成", "target_label": "阶段完成", "dom_hit": False, "pt": None} if verb == "done" else {"kind": "other", "badge": "操作", "title": raw or "执行操作", "target_label": raw or "执行操作", "dom_hit": False, "pt": None}


def _forensics_html(os_: dict[str, Any], ok: bool, roi: list[dict[str, Any]], ap: str) -> str:
    out = ""
    if not ok and (os_.get("forensics_summary") or os_.get("forensics_path")):
        fs = os_.get("forensics_summary") if isinstance(os_.get("forensics_summary"), dict) else {}
        fp = str(os_.get("forensics_path") or fs.get("path") or "").strip()
        safe_fp = _safe_href(fp)
        ep = html.escape(safe_fp, quote=True)
        bits = [f"{k}: {html.escape(v, quote=True)}" for k, rk in (("client", "client_id"), ("session", "session_id")) if (v := str(fs.get(rk) or "").strip())]
        errs = "\n".join(str(e) for e in (fs.get("console_errors") or ())) if isinstance(fs.get("console_errors"), list) else ""
        pres = "".join(f"<pre>{html.escape(mask_secrets(p), quote=True)}</pre>" for p in (str(fs.get("snapshot_excerpt") or "").strip(), errs, str(fs.get("init_data_excerpt") or "").strip()) if p)
        lsfx, mdiv = (f' · <a href="{ep}">{ep}</a>' if safe_fp else ""), (f'<div class="forensics-meta">{" · ".join(bits)}</div>' if bits else "")
        out = f'<details class="forensics-box"><summary>DevTool 失败取证{lsfx}</summary><div class="forensics-body">{mdiv}{pres}</div></details>'
    if roi:
        from skydive_ext.engine.roi_review import render_roi_crops_html

        out += render_roi_crops_html(roi, asset_prefix=ap)
    return out


def _make_assertion(
    gid: int, si: int, kpi: int, ok: bool, point: str, evidence: str, observed: str,
    frame_rel: str | None, ev_frames: list[dict[str, Any]], vms: float, fw: int, fh: int,
    ap: str, linked: str | None, *, inc: bool = False, vid_src: str = "primary", seg_idx: int = 1,
    tl_ms: float | None = None, extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": f"kp_{gid}", "global_index": gid, "stage_index": si, "stage_kp_index": kpi, "ok": ok, "inconclusive": inc,
        "verdict": "inconclusive" if inc else ("pass" if ok else "fail"), "point": mask_secrets(point),
        "evidence": mask_secrets(clean_human_evidence(evidence)), "observed": mask_secrets(clean_human_evidence(observed)),
        "frame": _url(ap, frame_rel), "frame_rel": frame_rel, "evidence_frames": ev_frames, "video_time_ms": _f1(vms),
        "timeline_ms": _f1(tl_ms if tl_ms is not None else vms), "video_source_id": vid_src, "segment_index": seg_idx,
        "fw": fw, "fh": fh, "linked_action_id": linked, **(extra or {}),
    }


def _apply_segments_and_pi(
    run_dir: Path, segs: list[dict[str, Any]], pi: dict[str, Any] | None, ap: str,
    stages: list[dict[str, Any]], acts: list[dict[str, Any]], asserts: list[dict[str, Any]],
    pdur: float, g_act: int, g_aid: int, dfw: int, dfh: int,
):
    from skydive_ext.engine.roi_review import remap_roi_crops

    cum, svids, smeta, stools, sgoals, sfatals = float(pdur), [], [], [], [], []
    for seg in segs:
        sid = str(seg.get("segment_run_id") or "").strip()
        raw_rp = str(seg.get("rel_prefix") or (f"segments/{sid}" if sid else "")).strip("/")
        rp = normalize_run_relative_path(raw_rp, run_dir) if raw_rp else None
        if not sid or not rp or not (sdir := run_dir / rp).is_dir():
            continue
        sidx, slbl = int(seg.get("segment_index") or (len(smeta) + 2)), mask_secrets(str(seg.get("segment_label") or f"续段 {int(seg.get('segment_index') or (len(smeta) + 2))}").strip())
        soff = int(seg.get("stage_offset") or max((int(s["index"]) for s in stages), default=0))
        sd = build_unified_report_data(sdir, asset_prefix=_url(ap, rp) or rp, include_segments=False)
        sm, sst = sd["meta"], sd["stages"]
        vrel = normalize_run_relative_path(str(seg.get("video_path") or f"{rp}/recording.mp4").strip(), run_dir)
        hvid = bool(vrel and (run_dir / vrel).is_file())
        base_dur = float((_probe_video_duration_ms(run_dir / vrel) if hvid else None) or seg.get("video_duration_ms") or sm.get("duration_ms") or 1000.0)
        sdur = max(base_dur, max((float(c.get("video_end_ms") or 0.0) for c in sst), default=0.0) + (200.0 if sst else 0.0))
        off_ms, gids = cum, []
        if sf := mask_secrets(str(seg.get("fatal_error") or sm.get("fatal_error") or "").strip()):
            sfatals.append(f"续段 {sidx}（{slbl}）：{sf}")
        if sg := str(sm.get("goal") or "").strip():
            sgoals.append((sidx, slbl, sg))
        stools.extend({**t, "tool": f"续段 {sidx} · {t.get('tool') or ''}".strip(" ·")} for t in (sm.get("tools") or ()) if isinstance(t, dict))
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
            stages.append({**ch, "index": gi, "segment_index": sidx, "segment_run_id": sid, "segment_label": slbl, "is_segment_start": pos == 0, "video_source_id": vid, "local_video_start_ms": _f1(ls), "local_video_end_ms": _f1(le), "video_start_ms": _f1(off_ms + ls), "video_end_ms": _f1(off_ms + le), "actions": r_acts, "action_count": len(r_acts), "assertions": r_as, "filmstrip": [{**fi, "rel": prefix_rel_path(fi.get("rel"), rp) or fi.get("rel"), "video_source_id": vid} for fi in (ch.get("filmstrip") or ()) if isinstance(fi, dict)], **({"roi_crops": remap_roi_crops(ch["roi_crops"], rel_prefix=rp, stage_offset=soff, default_stage_index=gi)} if ch.get("roi_crops") else {})})
        if hvid:
            svids.append({"id": sid, "label": f"续段 {sidx} · {slbl}" if slbl != f"续段 {sidx}" else f"续段 {sidx}", "url": _url(ap, vrel), "duration_ms": _f1(sdur), "timeline_offset_ms": _f1(off_ms), "stage_indices": gids, "is_segment": True})
        smeta.append({"segment_index": sidx, "segment_run_id": sid, "segment_label": slbl, "stage_indices": gids, "passed": bool(seg.get("passed")), "fatal_error": sf or None, "wall_sec": seg.get("wall_sec"), "timeline_offset_ms": _f1(off_ms), "duration_ms": _f1(sdur)})
        cum += sdur

    pi_map = pi_review_stage_map(pi)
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
        fp_ok, is_inc, rt_id = pcls == "pass", pcls == "inconclusive", str(pst.get("retry_run_id") or "").strip() or None
        rt_b = pi_rets.get(rt_id) if rt_id else None
        rt_vr = normalize_run_relative_path(str(pst.get("retry_video_path") or (rt_b or {}).get("video_path") or "").strip(), run_dir)
        rt_vu = _url(ap, rt_vr) if rt_vr and (run_dir / rt_vr).is_file() else None
        ev_u = [{"rel": f, "url": _url(ap, f)} for f in (pst.get("evidence_frames") or ()) if isinstance(f, str) and f.strip()]
        iok, iinc, ilbl, isum, irv = bool(st["ok"]), bool(st.get("inconclusive")), str(st["status_label"] or ("通过" if st["ok"] else "失败")), str(st["summary"] or ""), str(st.get("review_reason") or "").strip()
        bvid = str(st["video_source_id"]) if st.get("video_source_id") is not None else "primary"
        st.update({"needs_review": False, "review_reason": ""})
        ias, iacts, ifilm = (
            [{**x, "round_id": "initial", "video_source_id": x["video_source_id"] if x.get("video_source_id") is not None else bvid} for x in st[k]]
            for k in ("assertions", "actions", "filmstrip")
        )
        if not iok:
            st["initial_failure"] = {"status_label": ilbl, "summary": isum, "assertions": [{k: a.get(k) or "" for k in ("point", "evidence", "observed", "frame")} | {"video_time_ms": a.get("video_time_ms") or 0.0} for a in ias if not a["ok"]]}
        rt_acts, rt_film = [], []
        if isinstance(rt_b, dict) and rt_id:
            for ra in rt_b.get("actions") or ():
                if isinstance(ra, dict):
                    nact += 1
                    pr, por = str(ra.get("pre_frame_rel") or "").strip(), str(ra.get("post_frame_rel") or "").strip()
                    e = {**ra, "id": f"act_r_{nact}", "global_step": nact, "stage_index": si, "step_index": int(ra.get("step_index") or len(rt_acts) + 1), "badge": str(ra.get("badge") or "补跑操作"), "title": mask_secrets(str(ra.get("title") or "操作")), "note": mask_secrets(str(ra.get("note") or "")), "mode": str(ra.get("mode") or "S1"), "ok": bool(ra.get("ok", True)), "elapsed_ms": _f1(ra.get("elapsed_ms")), "video_start_ms": _f1(ra.get("video_start_ms")), "video_time_ms": _f1(ra.get("video_time_ms")), "pre_frame": _url(ap, pr) if pr else "", "post_frame": _url(ap, por) if por else "", "pre_frame_rel": pr, "post_frame_rel": por, "fw": int(ra.get("fw") or dfw), "fh": int(ra.get("fh") or dfh), "video_source_id": rt_id, "segment_index": int(st.get("segment_index") or 1), "round_id": "review", "from_retry": True}
                    rt_acts.append(e)
                    r_acts.append(e)
            seen_rf: set[str] = set()
            for fi in (rt_b.get("filmstrip") or ()) or ev_u:
                if isinstance(fi, dict) and (fr := str(fi.get("rel") or "").strip()) and fr not in seen_rf:
                    seen_rf.add(fr)
                    rt_film.append({"index": len(rt_film) + 1, "rel": fr, "url": _url(ap, fr), "label": mask_secrets(str(fi.get("label") or f"补跑帧 #{len(rt_film) + 1}")), "video_time_ms": fi.get("video_time_ms") or 0.0, "video_source_id": rt_id, "round_id": "review"})
        rt_w, rt_st, rt_d = (rt_b or {}).get("wall_sec"), len(rt_acts) or int((rt_b or {}).get("total_steps") or 0), str((rt_b or {}).get("diagnosis") or pst.get("root_cause") or "").strip()
        rt_f = str((rt_b or {}).get("fatal_error") or "").strip() or (str((rs.get("meta") or {}).get("fatal_error") or "").strip() if (rt_id and isinstance(rs := read_json_dict(run_dir / "retries" / rt_id / "summary.json"), dict)) else "")
        s1 = (f"初审通过（待复核：{irv}）" if irv else (isum or "初审通过（弱证据待复核）")) if iok else (next((a["evidence"] for a in ias if not a["ok"] and a.get("evidence")), None) or isum or "初审未通过")
        s2 = build_pi_step2_action_text(rt_id=rt_id, rt_steps_cnt=rt_st, rt_wall_s=rt_w, rt_diag=rt_d, rt_fatal=rt_f, final_passed=fp_ok, is_pi_inc=is_inc, initial_ok_val=iok)
        s3 = mask_secrets(clean_human_evidence(str(pst.get("reason") or ("补跑通过" if fp_ok else ("无法判定" if is_inc else "确认失败")))))
        st["pi_review"] = {"disposition": disp, "final_passed": fp_ok, "reason": s3, "observed": mask_secrets(clean_human_evidence(str(pst.get("observed") or ""))), "root_cause": mask_secrets(clean_human_evidence(str(pst.get("root_cause") or rt_d))), "step1_initial": mask_secrets(clean_human_evidence(s1)), "step2_action": mask_secrets(clean_human_evidence(s2)), "step3_result": s3, "retry_run_id": rt_id, "retry_video_url": rt_vu, "retry_wall_sec": rt_w, "retry_action_count": rt_st, "evidence_frames": ev_u}
        if rt_id and isinstance(rt_b, dict):
            rev_as, raw_ras = [], [x for x in (rt_b.get("assertions") or ()) if isinstance(x, dict)] or [{"ok": fp_ok, "text": st["assert_spec"] or st["title"], "evidence": s3, "observed": str(pst.get("observed") or ""), "frame_path": ev_u[-1]["rel"] if ev_u else "", "video_ms": 0.0}]
            for kpi, ra in enumerate(raw_ras, start=1):
                naid += 1
                rfp = str(ra.get("frame_path") or "").strip() or (ev_u[-1]["rel"] if ev_u else "")
                if isinstance(ra.get("evidence_frames"), list) and ra["evidence_frames"]:
                    rev_f = [{"url": _url(ap, str(ef.get("rel") or "")) or str(ef.get("url") or ""), "rel": str(ef.get("rel") or ""), "index": int(ef.get("index") or ie + 1), "is_primary": bool(ef.get("is_primary"))} for ie, ef in enumerate(ra["evidence_frames"]) if isinstance(ef, dict) and (ef.get("rel") or ef.get("url"))]
                elif ev_u:
                    rev_f = [{"url": ef["url"], "rel": ef["rel"], "index": ie + 1, "is_primary": ef["rel"] == rfp} for ie, ef in enumerate(ev_u)]
                else:
                    rev_f = [{"url": _url(ap, rfp), "rel": rfp, "index": 1, "is_primary": True}] if rfp else []
                fb_used = False
                if not rfp:
                    fba = ias[kpi - 1] if 0 < kpi <= len(ias) else (ias[0] if ias else None)
                    if fba and fba.get("frame_rel"):
                        rfp, fb_used = str(fba["frame_rel"]), True
                        rev_f = list(fba.get("evidence_frames") or []) or [{"url": _url(ap, rfp), "rel": rfp, "index": 1, "is_primary": True}]
                    elif ifilm:
                        rfp, fb_used = str(ifilm[-1]["rel"]), True
                        rev_f = [{"url": ifilm[-1]["url"], "rel": rfp, "index": 1, "is_primary": True}]
                ra_ev = clean_human_evidence(str(ra.get("evidence") or s3))
                if rt_f and rt_st == 0 and rt_f not in ra_ev:
                    ra_ev = f"补跑启动中断（{rt_f}）；{ra_ev}" if ra_ev else f"补跑启动中断：{rt_f}"
                if fb_used and rt_st == 0 and "初次" not in ra_ev:
                    ra_ev = f"{ra_ev}（补跑未捕获新帧，展示初次阶段画面）"
                ra_vms = float(ias[0].get("video_time_ms") or st.get("local_video_end_ms") or 0.0) if (fb_used and not rt_vu and ias) else float(ra.get("video_ms") or 0.0)
                lnk = next((a["id"] for a in reversed(rt_acts) if rfp and a["post_frame_rel"] == rfp), rt_acts[-1]["id"] if rt_acts else None)
                rev_as.append(_make_assertion(naid, si, kpi, bool(ra.get("ok", fp_ok)), str(ra.get("text") or st["assert_spec"] or st["title"]), ra_ev, str(ra.get("observed") or ""), rfp, rev_f, ra_vms, dfw, dfh, ap, lnk, vid_src=rt_id if rt_vu else bvid, seg_idx=int(st.get("segment_index") or 1), tl_ms=float(st["video_end_ms"]), extra={"round_id": "review", "from_retry": True}))
        else:
            rev_as, naid = build_pi_reviewed_assertions(ias, next_global_aid=naid, final_passed=fp_ok, is_inconclusive=is_inc, step3_result=s3, observed_override=mask_secrets(clean_human_evidence(str(pst["observed"]))) if pst.get("observed") else None, original_stage_passed=iok, assertion_updates=pst.get("assertion_updates"))
        r_as.extend(ias)
        rlbl = "第 2 次 · 补跑通过" if disp == "retry_passed" else ("第 2 次 · 补跑未通过" if disp == "retry_failed" else ("Pi 复核（无法判定）" if is_inc else (("Pi 复核（确认通过）" if iok else "Pi 复核改判（通过）") if fp_ok else ("Pi 复核改判（失败）" if iok else "Pi 复核（确认失败）"))))
        st["rounds"] = [
            {"id": "review", "label": rlbl, "ok": fp_ok, "inconclusive": is_inc, "video_source_id": rt_id if (rt_id and rt_vu) else bvid, "assertions": rev_as, "actions": rt_acts if rt_id else iacts, "filmstrip": rt_film if (rt_id and rt_film) else ifilm},
            {"id": "initial", "label": f"第 1 次 · 初次{ilbl}", "ok": iok, "inconclusive": iinc, "video_source_id": bvid, "assertions": ias, "actions": iacts, "filmstrip": ifilm},
        ]
        st.update({"skipped": False, "assertions": rev_as, "passed_assertions": sum(a["ok"] for a in rev_as), "failed_assertions": sum(not a["ok"] and not a.get("inconclusive") for a in rev_as), "total_assertions": len(rev_as), **({"filmstrip": rt_film} if rt_id and rt_film else {})})
        if fp_ok:
            st.update({"ok": True, "inconclusive": False, "status": "pass", "summary": s3, "status_label": "补跑通过" if disp == "retry_passed" else ("复核确认通过" if (disp == "confirm_pass" or iok) else "复核通过")})
            ret_p, conf_p, ov_p = (ret_p + 1, conf_p, ov_p) if disp == "retry_passed" else ((ret_p, conf_p + 1, ov_p) if (disp == "confirm_pass" or iok) else (ret_p, conf_p, ov_p + 1))
        elif is_inc:
            st.update({"ok": False, "inconclusive": True, "status": "inconclusive", "status_label": "无法判定", "summary": s3})
        else:
            st.update({"ok": False, "inconclusive": False, "status": "fail", "status_label": "补跑未通过" if disp == "retry_failed" else "复核确认失败"})
        rebuilt.extend(rev_as)
    return cum, svids, smeta, stools, sgoals, sfatals, rebuilt, r_as, r_acts, ret_p, ov_p, conf_p


@dataclass(frozen=True)
class ReportBrandTheme:
    """Optional branding and theme overrides for unified HTML reports."""

    report_title_suffix: str = "Skydive Report"
    default_report_title: str = "AnyScreenDive Automation Report"
    default_theme: Literal["light", "dark"] = "light"
    extra_css: str = ""
    brand_label: str = ""


_DEFAULT_BRAND_THEME = ReportBrandTheme()
_REGISTERED_BRAND_THEME: ReportBrandTheme | None = None


def register_report_brand_theme(theme: ReportBrandTheme | None) -> ReportBrandTheme:
    """Register (or clear when ``None``) the process-wide default report brand/theme."""
    global _REGISTERED_BRAND_THEME
    _REGISTERED_BRAND_THEME = theme
    return _REGISTERED_BRAND_THEME or _DEFAULT_BRAND_THEME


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

    r_sum, evs = load_summary_and_events(run_dir)
    st = collect_run_state(r_sum or None, evs, segments=None, recover_stranded=False)
    r_plan, pmap, outs, auds, tmap, ckall, tools_l = st["plan"] or {}, st["plan_stages"], st["outcomes_by_stage"], st["audits_by_stage"], st["ticks_by_stage"], st["ckpts_all"], st["tools"]
    sr, pi, segs = load_strong_review(run_dir), load_pi_review(run_dir), (load_run_segments(run_dir) if include_segments else [])
    plat = str(r_plan.get("platform") or r_sum.get("platform") or "android").lower()
    is_mob = plat in ("android", "ios", "harmony")
    dfw, dfh = next(((int(t["meta"]["frame_width"]), int(t["meta"]["frame_height"])) for tl in tmap.values() for t in tl if isinstance(t.get("meta"), dict) and t["meta"].get("frame_width") and t["meta"].get("frame_height")), (672, 1470) if is_mob else (1470, 882))
    goal_t = mask_secrets((run_dir / "goal.txt").read_text(encoding="utf-8", errors="replace").strip()) if (run_dir / "goal.txt").is_file() else ""
    prompts: list[dict[str, Any]] = []
    if (pf := run_dir / "prompts.json").is_file():
        with contextlib.suppress(Exception):
            rp = json.loads(pf.read_text(encoding="utf-8", errors="replace"))
            prompts = [{"name": mask_secrets(str(p.get("name") or p.get("role") or "Prompt")), "content": mask_secrets(str(p.get("content") or p.get("text") or ""))} for p in rp if isinstance(p, dict)] if isinstance(rp, list) else ([{"name": mask_secrets(str(k)), "content": mask_secrets(v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, indent=2))} for k, v in rp.items()] if isinstance(rp, dict) else [])

    sm, vrel = (r_sum.get("meta") if isinstance(r_sum.get("meta"), dict) else {}), normalize_run_relative_path(str(r_sum.get("recording_path") or "recording.mp4"), run_dir)
    hvid = bool(vrel and (run_dir / vrel).is_file())
    dur = _probe_video_duration_ms(run_dir / vrel) if hvid else None
    max_vms = max((float(ev[k]) for ev in evs for k in ("video_time_ms", "video_end_ms") if isinstance(ev.get(k), int | float)), default=0.0)
    iw = float(sm["initial_wall_ms"]) if isinstance(sm.get("initial_wall_ms"), int | float) and float(sm["initial_wall_ms"]) > 0 else float(r_sum.get("wall_ms") or 1000.0)
    dur = max(max_vms + 500.0, iw) if not dur else (max_vms + 200.0 if dur < max_vms else float(dur))

    stages_out, all_acts, all_as, prev_f, g_act, g_aid = [], [], [], None, 0, 0
    for si in sorted(set(pmap) | set(outs) | set(tmap)):
        ps, os_ = pmap.get(si, {}), outs.get(si, {})
        as_ = as_r if isinstance(as_r := os_.get("audit") or auds.get(si), dict) else {}
        scks, stks = ckall.get(si, []), sorted(tmap.get(si, []), key=lambda t: int(t.get("tick_index", 0)))
        sck, eck = next((c for c in scks if c.get("label") == "stage_start" and c.get("frame_path")), None), next((c for c in scks if c.get("label") == "stage_settled" and c.get("frame_path")), None)
        vs = os_.get("video_start_ms") if os_.get("video_start_ms") is not None else (float(sck["video_time_ms"]) if (sck and sck.get("video_time_ms") is not None) else (max(0.0, float(stks[0]["video_time_ms"]) - 1500.0) if stks and stks[0].get("video_time_ms") is not None else 0.0))
        ve = os_.get("video_end_ms") if os_.get("video_end_ms") is not None else (float(eck["video_time_ms"]) if (eck and eck.get("video_time_ms") is not None) else (float(stks[-1]["video_time_ms"]) if stks and stks[-1].get("video_time_ms") is not None else float(vs) + 1000.0))
        fm_map = {sck["frame_path"]: {"label": "阶段起始", "video_time_ms": _f1(sck.get("video_time_ms") or vs)}} if (sck and sck.get("frame_path")) else {}
        st_acts, dfold, vis, last_xy = [], 0, 0, None
        cur_f, cur_ms = (sck["frame_path"] if (sck and sck.get("frame_path")) else prev_f), float(sck["video_time_ms"] if (sck and sck.get("video_time_ms") is not None) else vs)
        for tk in stks:
            vb, por, vms = (tk.get("action_verb") or "").lower().strip(), tk.get("frame_path"), float(tk["video_time_ms"] if tk.get("video_time_ms") is not None else cur_ms)
            tm, ta = (tk.get("meta") if isinstance(tk.get("meta"), dict) else {}), (tk.get("action_args") if isinstance(tk.get("action_args"), dict) else {})
            fw, fh = int(tm.get("frame_width") or dfw), int(tm.get("frame_height") or dfh)
            if vb == "done":
                dfold += 1
                if por:
                    fm_map.setdefault(por, {"label": "阶段结束", "video_time_ms": _f1(vms)})
                    cur_f = por
                cur_ms = vms
                continue
            vis, g_act, sem = vis + 1, g_act + 1, _sem_action(tk, fw, fh)
            if por:
                fm_map[por] = {"label": sem["title"], "video_time_ms": _f1(vms)}
            anno, pt = {"kind": sem["kind"], "label": sem["target_label"]}, sem.get("pt")
            if sem["kind"] in ("click", "hover") and pt is not None:
                anno.update({"x": pt[0], "y": pt[1]})
                last_xy = pt if sem["kind"] == "click" else last_xy
            elif sem["kind"] == "scroll":
                anno.update({"x": pt[0] if pt else fw * 0.5, "y": pt[1] if pt else fh * 0.5, "dx": float(ta.get("dx") or 0), "dy": float(ta.get("dy") or 0)})
            elif sem["kind"] == "swipe":
                c = (float(ta.get("nx1", 0.5)) * fw, float(ta.get("ny1", 0.7)) * fh, float(ta.get("nx2", 0.5)) * fw, float(ta.get("ny2", 0.3)) * fh) if ta.get("normalized") else (float(ta.get("x1", fw * 0.5)), float(ta.get("y1", fh * 0.7)), float(ta.get("x2", fw * 0.5)), float(ta.get("y2", fh * 0.3)))
                anno.update({"x1": _f1(c[0]), "y1": _f1(c[1]), "x2": _f1(c[2]), "y2": _f1(c[3])})
            elif sem["kind"] == "type":
                anno.update({"text": mask_secrets(str(ta.get("text") or "")), **({"x": last_xy[0], "y": last_xy[1]} if last_xy else {})})
            elif sem["kind"] == "press":
                anno["keys"] = ta.get("keys") or []
            elif sem["kind"] == "wait":
                anno["ms"] = float(ta.get("ms") or 1000)
            elif sem["kind"] == "reflect":
                anno["note"] = mask_secrets(str(sem.get("note") or ""))
            pr = cur_f or por
            st_acts.append({"id": f"act_{g_act}", "global_index": g_act, "stage_index": si, "step_index": vis, "tick_index": int(tk.get("tick_index", vis)), "kind": sem["kind"], "badge": sem["badge"], "title": mask_secrets(sem["title"]), "note": mask_secrets(str(sem.get("note") or "")), "mode": str(tm.get("mode") or ("S2" if tk.get("reflection") else "S1")), "is_reflect": bool(tk.get("reflection") or sem["kind"] == "reflect"), "dom_hit": bool(sem.get("dom_hit")), "ok": bool(tk.get("action_ok", True)), "error": mask_secrets(str(tk["action_error"])) if tk.get("action_error") else None, "elapsed_ms": _f1(tk.get("elapsed_ms")), "video_start_ms": _f1(cur_ms), "video_time_ms": _f1(vms), "timeline_ms": _f1(vms), "video_source_id": "primary", "segment_index": 1, "pre_frame": _url(asset_prefix, pr), "post_frame": _url(asset_prefix, por), "pre_frame_rel": pr, "post_frame_rel": por, "pre_is_fallback": cur_f is None, "fw": fw, "fh": fh, "annotation": anno})
            cur_f, cur_ms = por or cur_f, vms
        all_acts.extend(st_acts)
        if eck and eck.get("frame_path"):
            fm_map.setdefault(eck["frame_path"], {"label": "终态画面", "video_time_ms": _f1(eck.get("video_time_ms") or ve)})
            prev_f = eck["frame_path"]
        elif cur_f:
            prev_f = cur_f
        afps, seen_f = list(as_.get("frame_paths") or ()), set()
        film = [{"index": i, "rel": fp, "url": _url(asset_prefix, fp), "label": mask_secrets(str(fm_map.get(fp, {}).get("label") or f"过程帧 #{i}")), "video_time_ms": fm_map.get(fp, {}).get("video_time_ms"), "is_burst": Path(fp).name.lower().startswith(("burst_", "peak_")) and fp not in fm_map} for i, fp in enumerate(afps, start=1) if fp and not (fp in seen_f or seen_f.add(fp))]
        am = as_.get("meta") if isinstance(as_.get("meta"), dict) else {}
        a_obs, av_low = mask_secrets(str(am.get("observed") or "").strip()), str(as_.get("verdict") or "").strip().lower()
        has_a, st_as = bool(as_) and av_low != "skipped", []
        for kpi, kp in enumerate(as_.get("key_points_checked") or (), start=1):
            if not isinstance(kp, dict):
                continue
            g_aid += 1
            fpr, sf_k = kp.get("frame_path"), set()
            efs = [{"url": _url(asset_prefix, afps[fi - 1]), "rel": afps[fi - 1], "index": fi, "is_primary": afps[fi - 1] == fpr} for fi in (kp.get("frame_indices") or ([kp["frame_index"]] if kp.get("frame_index") else ())) if isinstance(fi, int) and 1 <= fi <= len(afps) and afps[fi - 1] and not (afps[fi - 1] in sf_k or sf_k.add(afps[fi - 1]))]
            if fpr and fpr not in sf_k:
                efs.insert(0, {"url": _url(asset_prefix, fpr), "rel": fpr, "index": 0, "is_primary": True})
            vms, kok = float(kp["video_time_ms"] if kp.get("video_time_ms") is not None else ve), bool(kp.get("ok", True))
            kinc = (not kok) and (str(kp.get("verdict") or "").strip().lower() in ("impossible", "inconclusive") or av_low in ("impossible", "inconclusive"))
            st_as.append(_make_assertion(g_aid, si, kpi, kok, str(kp.get("point") or "").strip(), str(kp.get("evidence") or ""), str(kp.get("observed") or "").strip(), fpr, efs, vms, dfw, dfh, asset_prefix, next((a["id"] for a in st_acts if fpr and a["post_frame_rel"] == fpr), None), inc=kinc))
        spec = str(ps.get("assert") or ps.get("assert_spec") or "").strip()
        if not st_as and (spec or has_a):
            g_aid += 1
            pr = next((r for r in reversed(afps) if r), "") or str((eck or {}).get("frame_path") or "") or str((st_acts[-1].get("post_frame_rel") if st_acts else "") or "") or str((film[-1]["rel"] if film else "") or "")
            evs_s = [{"url": _url(asset_prefix, pr), "rel": pr, "index": 1, "is_primary": True}] if pr else []
            if pr and not any(f["rel"] == pr for f in film):
                film.append({"index": len(film) + 1, "rel": pr, "url": _url(asset_prefix, pr), "label": "终态画面", "video_time_ms": _f1(ve)})
            lnk = next((a["id"] for a in reversed(st_acts) if pr and a["post_frame_rel"] == pr), st_acts[-1]["id"] if st_acts else None)
            rst_o = str(os_.get("status") or "").strip().lower()
            unex, est = not rst_o and not has_a and not st_acts, ("skipped" if (not rst_o and not has_a and not st_acts) else (rst_o or "fail"))
            sok = bool(as_.get("ok")) if has_a and as_.get("ok") is not None else (est == "pass")
            sinc = (not sok) and (av_low in ("impossible", "inconclusive") or est in ("impossible", "inconclusive"))
            sev = str(as_.get("why") or os_.get("error") or ("断言通过" if sok else ("未执行" if unex else _STATUS_ZH.get(est, est))))
            vms, subs = float((eck or {}).get("video_time_ms") or ve), (ps.get("sub_assertions") if isinstance(ps.get("sub_assertions"), list) else [])
            split, g_aid = synthesize_interrupted_sub_assertions(plan_sub_assertions=subs, stage_index=si, start_global_id=g_aid - 1, single_ok=sok, single_inc=sinc, evidence=sev, observed=a_obs, frame_url=_url(asset_prefix, pr), frame_rel=pr, evidence_frames=evs_s, video_time_ms=vms, fw=dfw, fh=dfh, linked_action_id=lnk, mask_fn=mask_secrets) if (not has_a and len(subs) >= 2) else ([], g_aid)
            st_as.extend(split or [_make_assertion(g_aid, si, 1, sok, spec or str(os_.get("goal") or ps.get("action") or f"阶段 {si} 验收"), sev, a_obs, pr, evs_s, vms, dfw, dfh, asset_prefix, lnk, inc=sinc)])
        all_as.extend(st_as)
        pkp, fkp = sum(k["ok"] for k in st_as), sum(not k["ok"] for k in st_as)
        rst = str(os_.get("status") or "").strip().lower() or ("skipped" if (not has_a and not st_acts) else ("fail" if fkp > 0 else "pass"))
        skp, inc = rst == "skipped", (rst != "skipped") and (rst in ("impossible", "inconclusive") or (av_low in ("impossible", "inconclusive") and rst != "pass"))
        rst, sok, roi_c = ("inconclusive" if inc else rst), (not skp) and ("inconclusive" if inc else rst) == "pass" and fkp == 0, list(as_.get("roi_crops") or ())
        gfull, fh_str, nrev = mask_secrets(str(os_.get("goal") or ps.get("action") or ps.get("name") or "")), _forensics_html(os_, sok, roi_c, asset_prefix), bool(am.get("needs_review") is True) and sok
        stages_out.append({"index": si, "title": re.sub(r"\s+", " ", gfull).strip() or f"阶段 {si}", "goal": gfull, "assert_spec": mask_secrets(spec), "ok": sok, "inconclusive": inc, "skipped": skp, "status": rst, "status_label": _STATUS_ZH.get(rst, rst or "未知"), "forensics_path": str(os_.get("forensics_path") or "") if not sok else "", "has_forensics": bool(fh_str), "elapsed_ms": _f1(os_.get("elapsed_ms") or max(0.0, float(ve) - float(vs))), "video_start_ms": _f1(vs), "video_end_ms": _f1(ve), "local_video_start_ms": _f1(vs), "local_video_end_ms": _f1(ve), "video_source_id": "primary", "segment_index": 1, "segment_run_id": None, "segment_label": "", "is_segment_start": False, "summary": mask_secrets(clean_human_evidence(str(as_.get("why") or ""))), "audit_observed": a_obs, "audit_model": mask_secrets(str(am.get("audit_model") or "").strip()), "audit_tier": int(as_.get("tier") or 0), "needs_review": nrev, "review_reason": mask_secrets(str(am.get("review_reason") or "").strip()) if nrev else "", "passed_assertions": pkp, "failed_assertions": fkp, "total_assertions": len(st_as), "assertions": sorted(st_as, key=lambda k: k["stage_kp_index"]), "actions": st_acts, "action_count": len(st_acts), "done_folded": dfold, "filmstrip": film, "roi_crops": roi_c, "_forensics_html": fh_str})

    sfat, siok = mask_secrets(str(sm.get("fatal_error") or sm.get("error") or "").strip()), (bool(sm["initial_ok"]) if "initial_ok" in sm else (bool(r_sum.get("ok")) if r_sum else None))
    ns_ids = [int(s["index"]) for s in stages_out if not s.get("skipped")]
    all_rec = bool(stages_out and not ns_ids and (any(int(s["index"]) in outs or int(s.get("action_count") or 0) > 0 for s in stages_out) or sfat or siok is False))
    for s in stages_out:
        if s.get("skipped") and (all_rec or (bool(sfat) and int(s["index"]) > max(ns_ids, default=0))):
            oe, rs = str((outs.get(int(s["index"])) or {}).get("error") or "").strip(), str(s.get("summary") or "").strip()
            comb = mask_secrets("；".join([*([oe or rs] if (oe or rs) else []), *([f"中断原因：{sfat}" if (oe or rs) else sfat] if sfat and sfat not in (oe or rs) else [])]) or "阶段执行中断")
            slbl = "重规划中断" if ("replanned(" in oe.lower() or "replanned(" in rs.lower()) else ("启动中断" if (int(s["index"]) not in outs and int(s.get("action_count") or 0) == 0 and bool(sfat)) else "执行中断")
            s.update({"skipped": False, "ok": False, "status": "fail", "status_label": slbl, "summary": comb})
            for a in s["assertions"]:
                a["ok"] = False
                pe = "" if (ev := str(a.get("evidence") or "").strip()) == "未执行" else ev
                a["evidence"] = mask_secrets(f"{pe}；中断原因：{sfat}" if pe else comb) if (sfat and sfat not in pe) else (pe or comb)
            s["passed_assertions"], s["failed_assertions"] = sum(a["ok"] for a in s["assertions"]), sum(not a["ok"] for a in s["assertions"])

    pdur = float(dur)
    cum, svids, smeta, stools, sgoals, sfatals, all_as, r_as, r_acts, ret_p, ov_p, conf_p = _apply_segments_and_pi(run_dir, segs, pi, asset_prefix, stages_out, all_acts, all_as, pdur, g_act, g_aid, dfw, dfh)
    dur, pi_smap = max(dur, cum), pi_review_stage_map(pi)
    v_srcs = [*([{"id": "primary", "label": "第 1 段 · 主录屏" if svids else "初次录屏", "url": _url(asset_prefix, vrel), "duration_ms": _f1(pdur), "timeline_offset_ms": 0.0, "stage_indices": [int(s["index"]) for s in stages_out if int(s.get("segment_index") or 1) == 1], "is_segment": bool(svids)}] if hvid else []), *svids]
    for rt in (pi or {}).get("retries") or ():
        if isinstance(rt, dict) and (rid := str(rt.get("retry_run_id") or "")) and (vp := normalize_run_relative_path(str(rt.get("video_path") or "").strip(), run_dir)) and (run_dir / vp).is_file():
            rl = "、".join(f"S{i}" for i in (rt.get("stage_indices") or ()))
            v_srcs.append({"id": rid, "label": f"{rl} 补跑录屏" if rl else "补跑录屏", "url": _url(asset_prefix, vp), "duration_ms": _f1(_probe_video_duration_ms(run_dir / vp) or rt.get("video_duration_ms") or 1000.0), "stage_indices": list(rt.get("stage_indices") or []), "is_retry": True})

    inc_as, fail_as = [k for k in all_as if not k["ok"] and k.get("inconclusive")], [k for k in all_as if not k["ok"] and not k.get("inconclusive")]
    spool = [s for s in stages_out if not s.get("skipped")] or stages_out
    p_st, i_st, f_st = sum(s["ok"] for s in spool), sum(not s["ok"] and s.get("inconclusive") for s in spool), sum(not s["ok"] and not s.get("inconclusive") for s in spool)
    pi_ov = isinstance(pi, dict) and str(pi.get("verdict") or "").strip().lower() == "override_pass" and pi.get("overall_passed") is True and f_st == 0 and not fail_as
    unres_s = (not pi_ov) and any(((m.get("passed") is False) or bool(m.get("fatal_error"))) and (not (so := [s for s in spool if int(s["index"]) in {int(x) for x in (m.get("stage_indices") or ())}]) or not all(s["ok"] for s in so) or not any(int(s["index"]) in pi_smap and bool(pi_smap[int(s["index"])].get("final_passed")) for s in so)) for m in smeta)
    pobjs = [s for s in spool if int(s.get("segment_index") or 1) == 1]
    unres_p = (not pi_ov) and ((not pobjs and (bool(sfat) or siok is False)) or (bool(sfat) and (not all(s["ok"] for s in pobjs) or not any(int(s["index"]) in pi_smap and bool(pi_smap[int(s["index"])].get("final_passed")) for s in pobjs))))
    all_ok, pi_vl = (not fail_as and not inc_as and f_st == 0 and i_st == 0 and bool(spool) and not unres_s and not unres_p), str((pi or {}).get("verdict") or "").strip().lower()
    hfail = f_st > 0 or bool(fail_as) or unres_s or unres_p or pi_vl == "confirm_fail"
    inc_arg = max(i_st, len(inc_as)) or (1 if (pi_vl == "confirm_inconclusive" or str(r_sum.get("outcome") or "").lower() == "inconclusive") else 0)
    exp_ok = bool(pi["overall_passed"]) and all_ok if isinstance(pi, dict) and pi.get("overall_passed") is not None else (bool(r_sum.get("ok", all_ok)) and all_ok if r_sum else all_ok)
    run_out = compute_run_outcome(passed_stages=p_st, failed_stages=1 if hfail else 0, inconclusive_stages=inc_arg, total_stages=len(spool), has_fatal_error=hfail, explicit_ok=exp_ok)
    init_a = fail_as[0] if fail_as else (inc_as[0] if inc_as else (all_as[0] if all_as else None))
    init_si = init_a["stage_index"] if init_a else next((s["index"] for s in spool if not s["ok"]), spool[0]["index"] if spool else 1)
    from skydive_ext.extensions import get_active_extension

    rb = get_active_extension().report_branding
    eff_tool_map = {**TOOL_LABEL_MAP, **(rb.tool_labels if rb else {})}
    eff_plat_map = {**_PLAT_ZH, **(rb.platform_labels if rb else {})}
    tools_sum = [{"tool": eff_tool_map.get(str(t.get("tool_name") or ""), str(t.get("tool_name") or "")), "raw_tool": str(t.get("tool_name") or ""), "ok": bool(t.get("ok", True)), "summary": mask_secrets(str(t.get("summary") or "")), "elapsed_ms": _f1(t.get("elapsed_ms"))} for t in tools_l] + stools
    run_id, case_name = str(r_plan.get("run_id") or r_sum.get("run_id") or run_dir.name), str(r_sum.get("case_name") or r_plan.get("case_name") or r_plan.get("run_id") or r_sum.get("run_id") or run_dir.name)
    if sgoals:
        goal_t = "\n\n".join([*([f"[第 1 段]\n{goal_t}"] if goal_t else []), *(f"[续段 {gi} · {gl}]\n{gt}" for gi, gl, gt in sgoals)])
    if isinstance(pi, dict):
        pi = {**pi, **({"summary": mask_secrets(clean_human_evidence(str(pi["summary"])))} if pi.get("summary") else {}), **({"root_cause": mask_secrets(clean_human_evidence(str(pi["root_cause"])))} if pi.get("root_cause") else {})}
    p_stgs = [pmap[k] for k in sorted(pmap)]
    ext_def_title = (rb.default_report_title if (rb and rb.default_report_title) else "") or _DEFAULT_BRAND_THEME.default_report_title
    if raw_t := (title or "").strip():
        resolved_t = raw_t
    elif case_name.strip().lower() not in {"", "goal", "raw_task", run_id.lower()}:
        resolved_t = case_name.strip()
    elif plat == "web":
        m_a = re.search(r"「([^」]{2,14})」", str(p_stgs[0].get("assert") or p_stgs[0].get("assert_spec") or "")) if p_stgs else None
        resolved_t = f"Web 验收 · {m_a.group(1)}" if m_a else "Web 端自动化验收"
    else:
        resolved_t = (default_title or ext_def_title).strip() or ext_def_title
    fs_ms = stages_out[0]["video_start_ms"] if stages_out else 0.0
    out_data = {
        "meta": {
            "run_id": mask_secrets(run_id), "case_name": mask_secrets(case_name), "title": mask_secrets(resolved_t), "platform": plat,
            "platform_label": eff_plat_map.get(plat, plat.upper()), "is_mobile": is_mob, "model": mask_secrets(str(r_plan.get("model") or "")),
            "serial": mask_secrets(str(r_plan.get("serial") or r_sum.get("serial") or "")), "ok": run_out == "pass", "outcome": run_out,
            "inconclusive_count": i_st if i_st > 0 else (1 if run_out == "inconclusive" else 0), "inconclusive_stages": i_st,
            "inconclusive_assertions": len(inc_as), "has_write_action": normalize_has_write_action(sm, explicit=r_sum.get("has_write_action")),
            "retried_passed_count": ret_p, "overridden_count": ov_p, "confirmed_pass_count": conf_p,
            "needs_review_stages": sum(bool(s.get("needs_review")) for s in spool), "fatal_error": "；".join([*([sfat] if sfat else []), *sfatals]),
            "total_tokens": extract_total_tokens(sm), "wall_ms": _f1(r_sum.get("wall_ms") or dur), "duration_ms": _f1(dur),
            "setup_band_end_ms": _f1(fs_ms) if (fs_ms > 1500.0 and tools_sum) else 0.0, "fw": dfw, "fh": dfh,
            "video_url": _url(asset_prefix, vrel) if hvid else None, "video_sources": v_srcs, "segments": smeta, "has_video": hvid or bool(v_srcs),
            "total_stages": len(spool), "passed_stages": p_st, "failed_stages": f_st, "total_assertions": len(all_as),
            "passed_assertions": len(all_as) - len(fail_as) - len(inc_as), "failed_assertions": len(fail_as), "total_actions": len(all_acts),
            "initial_stage_index": init_si, "initial_assertion_id": init_a["id"] if init_a else None, "goal": goal_t,
            "tools": tools_sum, "prompts": prompts, "cross_stage_ledger": collect_ledger_entries_from_run(r_sum, auds),
            "has_strong_review": bool(sr or (run_dir / "strong-review.json").is_file()),
        },
        "stages": stages_out, "all_actions": all_acts, "all_assertions": all_as, "round_assertions": r_as, "round_actions": r_acts, "pi_review": pi, "strong_review": sr,
    }
    if include_segments and rb is not None and rb.transform_report_data is not None:
        out_data = rb.transform_report_data(out_data, Path(run_dir))
    return out_data


def _load_report_viewer_assets() -> tuple[str, str]:
    from skydive_ext.extensions import get_active_extension

    rb = get_active_extension().report_branding
    ext_dirs = [Path(p) for p in (rb.asset_dirs if rb else ()) if str(p).strip()]
    here = Path(__file__).resolve()
    res_dir = Path(r) if (r := os.environ.get("ANYSCREENDIVE_RESOURCES_DIR", "").strip()) else None
    cands = [
        *([Path(d)] if (d := os.environ.get("SKYDIVE_REPORT_VIEWER_DIR", "").strip()) else []),
        *ext_dirs,
        *([res_dir, res_dir / "web" / "workbench", res_dir / "web" / "workbench" / "dist", res_dir / "web-workbench"] if res_dir else []),
        *([here.parents[3] / "web" / "workbench" / "dist"] if len(here.parents) > 3 else []),
        *(p for a in here.parents for p in (a / "Resources" / "web" / "workbench", a / "Resources" / "web-workbench")),
        here.parent / "assets",
    ]
    for d in cands:
        if (jp := d / "report-viewer.js").is_file() and (cp := d / "report-viewer.css").is_file():
            with contextlib.suppress(OSError):
                return cp.read_text(encoding="utf-8"), jp.read_text(encoding="utf-8")
    return _FALLBACK_CSS, _FALLBACK_JS


_SHELL_HTML = (
    '<!DOCTYPE html>\n<html lang="__HTML_LANG__" data-theme="__DEFAULT_THEME__">\n<head>\n<meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />\n'
    '<meta name="anyscreendive-agent-entry" content="./agent-manifest.json" /><meta name="anyscreendive-agent-digest" content="./digest.txt" />\n'
    '<link rel="alternate" type="application/json" title="Agent Manifest" href="./agent-manifest.json" /><link rel="alternate" type="text/plain" title="Agent Digest" href="./digest.txt" />'
    '<link rel="alternate" type="application/json" title="Run Summary" href="./summary.json" /><link rel="alternate" type="application/json" title="Run Card" href="./run-card.json" />'
    '<link rel="alternate" type="application/x-ndjson" title="Run Events" href="./events.jsonl" />__OPTIONAL_ALT_LINKS__\n'
    "<title>__PAGE_TITLE__</title>\n<style>__VIEWER_CSS__</style>\n</head>\n<body>\n"
    "<!-- ANYSCREENDIVE_AGENT_DATA: Read ./agent-manifest.json, ./digest.txt, or ./run-card.json directly. -->\n"
    '<div class="app" data-layout="unified-cinema" data-platform="__PLATFORM__" data-outcome="__OUTCOME__">'
    '<header class="topbar"><div class="top-left">__BRAND_BADGE__<span class="platform-pill" id="platformPill"></span><h1 class="run-title" id="runTitle"></h1><span class="verdict-pill __VERDICT_CLS__" id="verdictPill">__VERDICT_TEXT__</span><span class="top-stats tnum" id="topStats"></span></div>'
    '<div class="top-right"><button type="button" class="fail-jumper press hidden" id="failJumper"></button><button type="button" class="top-btn icon-only press" id="themeBtn">☾</button><button type="button" class="top-btn press is-active" id="drawerToggleBtn">详情侧栏</button><button type="button" class="top-btn press" id="metaBtn">元信息</button></div></header>'
    '<div id="fatalBannerSlot"></div><div id="strongReviewSlot"></div><div id="ledgerSlot">__LEDGER_HTML__</div>'
    '<main class="workspace"><section class="cinema"><div class="canvas-stage" id="canvasStage"></div><div class="context-bar" id="contextBar"></div>'
    '<div class="filmstrip-wrap hidden" id="filmstripWrap"><div class="filmstrip-label">关键画面<span id="filmstripCount" class="tnum"></span></div><div class="filmstrip-scroll" id="filmstripScroll"></div></div>'
    '<div class="dock" id="dock"><div class="dock-sources hidden" id="dockSources"></div><div class="timeline-box" id="timelineBox"><div class="pins-layer" id="pinsLayer"></div><div class="track-hit" id="trackHit"><div class="playhead" id="playhead" style="left:0%"></div></div><div class="chapter-labels" id="chapterLabels"></div></div>'
    '<div class="transport"><div class="transport-left"><button type="button" class="play-btn" id="playBtn">▶</button><div class="time-readout tnum" id="timeReadout">00:00.0 <span>/ 00:00.0</span></div><div class="speed-seg" id="speedSeg"><button type="button" data-speed="0.5">0.5×</button><button type="button" data-speed="1" class="is-active">1×</button><button type="button" data-speed="1.5">1.5×</button><button type="button" data-speed="2">2×</button></div></div>'
    '<div class="transport-mid"><button type="button" class="nav-pill press" id="prevAssertBtn">← 上一断言</button><button type="button" class="nav-pill press" id="nextAssertBtn">下一断言 →</button><button type="button" class="nav-pill press" id="prevActionBtn">‹ 上一步</button><button type="button" class="nav-pill press" id="nextActionBtn">下一步 ›</button></div>'
    '<div class="transport-right"><div class="mode-seg" id="modeSeg"><button type="button" data-mode="video">同步回放</button><button type="button" data-mode="action">落点标注</button><button type="button" data-mode="compare">前后对比</button><button type="button" data-mode="assert" class="is-active">断言帧</button></div></div></div></div></section>'
    '<aside class="drawer" id="drawer"><div class="drawer-top"><div class="stage-pills" id="stagePills"></div><div class="stage-headline"><div class="stage-headline-txt" id="stageHeadlineTxt"></div><div class="stage-headline-meta tnum" id="stageHeadlineMeta"></div></div>'
    '<div class="drawer-tabs"><button type="button" class="drawer-tab is-active" data-tab="assertions" id="tabAssertions">断言核验 <span class="tab-badge" id="assertTabBadge"></span></button><button type="button" class="drawer-tab" data-tab="actions" id="tabActions">AI 动作 <span class="tab-badge is-muted" id="actionTabBadge"></span></button></div>'
    '<div class="sub-filters" id="assertFilters"><button type="button" class="sub-filter is-active" data-filter="stage" id="fStage"></button><button type="button" class="sub-filter" data-filter="fail" id="fFail"></button><button type="button" class="sub-filter" data-filter="all" id="fAll"></button></div></div><div class="drawer-scroll" id="drawerScroll"></div></aside></main></div>\n'
    '<div class="pin-popover hidden" id="pinPopover"></div><div class="cluster-menu hidden" id="clusterMenu"></div><dialog class="lightbox" id="lightbox"></dialog><dialog class="modal-scrim" id="metaModal"></dialog>\n'
    '__VIDEO_PRELOAD_SLOT__<div id="forensicsStore" class="hidden">__FORENSICS_HTML__</div>\n'
    '<script id="anyscreendive-report-data" type="application/json">__REPORT_JSON__</script>\n'
    '__STRONG_REVIEW_DATA__<script data-asd-viewer="1">'
    "window.__SKYDIVE_REPORT_DATA__ = JSON.parse(document.getElementById('anyscreendive-report-data').textContent || '{}');\n"
    '__STRONG_REVIEW_BOOTSTRAP__\n__VIEWER_JS__</script>\n</body>\n</html>\n'
)
_FALLBACK_CSS = (
    ":root{color-scheme:light;--bg:#f3f4f7;--surface:#fff;--border:rgba(0,0,0,.09);--text:#1c1c1e;--accent:#0071e3;--pass-fg:#15803d;--pass-bg:rgba(22,163,74,.1);--fail-fg:#be123c;--fail-bg:rgba(225,29,72,.08);--warn-fg:#b45309;--warn-bg:rgba(217,119,6,.1)}\n"
    "[data-theme=\"dark\"]{color-scheme:dark;--bg:#0b0c10;--surface:#15171c;--border:rgba(255,255,255,.1);--text:#f5f5f7;--accent:#2997ff;--warn-fg:#fbbf24}\n"
    "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13px/1.45 -apple-system,sans-serif}.hidden{display:none!important}.app{min-height:100vh;display:flex;flex-direction:column}\n"
    ".topbar{display:flex;justify-content:space-between;align-items:center;padding:8px 14px;background:var(--surface);border-bottom:1px solid var(--border);gap:10px}\n"
    ".top-left,.top-right,.stage-pills,.dock-sources,.transport,.drawer-tabs,.sub-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.workspace{flex:1;display:flex;gap:12px;padding:12px}\n"
    ".cinema{flex:1;display:flex;flex-direction:column;gap:8px;min-width:0}.drawer{width:368px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px;display:flex;flex-direction:column;gap:8px}\n"
    ".verdict-pill{padding:2px 9px;border-radius:999px;font-size:12px;font-weight:650}.verdict-pill.is-pass{color:var(--pass-fg);background:var(--pass-bg)}.verdict-pill.is-fail{color:var(--fail-fg);background:var(--fail-bg)}.verdict-pill.is-inconclusive{color:var(--warn-fg);background:var(--warn-bg)}\n"
    ".stage-headline-txt { white-space: normal; overflow: visible; text-overflow: clip; word-break: break-word; font-weight: 600; }\n"
    ".media-frame{position:relative;border-radius:10px;overflow:hidden;background:#000;max-height:66vh}.media-frame.is-mobile{max-width:380px;margin:0 auto}.media-frame img,.media-frame video{display:block;width:100%;height:auto}\n"
    ".dock{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:8px 10px}.track-hit{position:relative;height:20px;cursor:pointer}.track-hit::before{content:'';position:absolute;left:0;right:0;top:8px;height:4px;border-radius:99px;background:var(--border)}\n"
    ".playhead{position:absolute;top:3px;width:12px;height:12px;border-radius:50%;background:var(--accent);transform:translateX(-50%)}.seg-boundary-mark{position: absolute;\n  top: 0;\n  bottom: 0;width:2px;background:var(--warn-fg)}\n"
    ".stage-pill,.dock-src,.round-btn,.assert-card,.action-card{border:1px solid var(--border);background:var(--surface);border-radius:8px;padding:5px 8px;cursor:pointer}.is-active{border-color:var(--accent);color:var(--accent)}.mode-s2{color:var(--warn-fg)}.stage-rev-kp{border-left:2px solid var(--warn-fg);padding-left:6px;margin-top:4px}"
)
_FALLBACK_JS = r"""(function () {
  const REPORT = window.__SKYDIVE_REPORT_DATA__ || JSON.parse(document.getElementById('anyscreendive-report-data').textContent || '{}');
  const M = REPORT.meta || {}, STAGES = REPORT.stages || [], ACTIVE_STAGES = STAGES.filter((s) => !s.skipped), SKIPPED_STAGES = STAGES.filter((s) => s.skipped);
  const ALL_ASSERTIONS = REPORT.all_assertions || [], ALL_ACTIONS = REPORT.all_actions || [], DURATION = Math.max(1000, M.duration_ms || 1000);
  const VIDEO_SOURCES = Array.isArray(M.video_sources) && M.video_sources.length ? M.video_sources : (M.has_video && M.video_url ? [{ id: 'primary', label: '初次录屏', url: M.video_url, duration_ms: DURATION, stage_indices: [] }] : []);
  const segSources = VIDEO_SOURCES.filter((v) => v && v.is_segment);
  const stageByIdx = new Map(STAGES.map((s) => [s.index, s])), assertById = new Map([...(REPORT.round_assertions || []), ...ALL_ASSERTIONS].map((a) => [a.id, a])), actionById = new Map([...(REPORT.round_actions || []), ...ALL_ACTIONS].map((a) => [a.id, a]));
  const $ = (id) => document.getElementById(id), esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const PI_LABELS = { confirm_pass: 'Pi 复核（确认通过）', override_pass: 'Pi 复核改判通过', confirm_fail: 'Pi 复核确认失败', confirm_inconclusive: 'Pi 复核无法判定' };
  const state = { theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', showSuperseded: false, stageRoundByIdx: {}, stageIndex: M.initial_stage_index || (ACTIVE_STAGES[0]?.index ?? STAGES[0]?.index ?? 1), drawerTab: 'assertions', canvasMode: 'assert', activeAssertionId: M.initial_assertion_id || ALL_ASSERTIONS[0]?.id || null, activeActionId: ALL_ACTIONS[0]?.id || null, activeVideoSourceId: VIDEO_SOURCES[0]?.id || 'primary', currentMs: 0 };
  const videoEl = $('run-video') || document.createElement('video'), videoBlobCache = new Map();
  let isScrubbing = false, lastLiveHudKey = null, currentRawVideoUrl = VIDEO_SOURCES[0]?.url || M.video_url || '';
  if (M.has_video && currentRawVideoUrl && videoEl.getAttribute('src') !== currentRawVideoUrl) videoEl.src = currentRawVideoUrl;
  const activeSrc = () => VIDEO_SOURCES.find((v) => v.id === state.activeVideoSourceId) || VIDEO_SOURCES[0] || null;
  const isVideoSeekableTo = (sec) => { const sk = videoEl.seekable; for (let i = 0; i < (sk?.length || 0); i++) if (sec >= sk.start(i) && sec <= sk.end(i) + 0.1) return true; return false; };
  async function upgradeVideoToBlob(url) { if (!url || videoBlobCache.has(url) || window.location.protocol === 'file:') return; const res = await fetch(url, { credentials: 'same-origin' }); if (res.ok) videoBlobCache.set(url, URL.createObjectURL(await res.blob())); }
  async function probeVideoSeekability(url) { if (!url || window.location.protocol === 'file:') return; try { const rangeResp = await fetch(url, { headers: { Range: 'bytes=0-1' }, credentials: 'same-origin' }); if (rangeResp.status === 206) return; await upgradeVideoToBlob(url); } catch {} }
  function seekVideo(ms) { state.currentMs = Math.max(0, ms || 0); if (!M.has_video || !videoEl.src) return; const cap = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : state.currentMs / 1000, sec = Math.min(state.currentMs / 1000, cap); if (isVideoSeekableTo(sec) || videoEl.readyState >= 1) videoEl.currentTime = sec; }
  function ensureVideoSource(id, ms) { if (!id) return; const t = VIDEO_SOURCES.find((v) => v.id === id); if (!t) return; state.activeVideoSourceId = t.id; currentRawVideoUrl = t.url || ''; if (videoEl.src !== currentRawVideoUrl) { videoEl.src = currentRawVideoUrl; videoEl.load(); } if (ms !== undefined) seekVideo(ms); }
  const buildAnnotationSvg = (act) => (act?.annotation?.x != null && act?.annotation?.y != null) ? `<svg class="anno-svg" viewBox="0 0 ${act.fw || 1470} ${act.fh || 882}"><circle cx="${act.annotation.x}" cy="${act.annotation.y}" r="14" fill="none" stroke="#e11d48" stroke-width="3"/></svg>` : '';
  const effView = (st) => { const rs = Array.isArray(st?.rounds) && st.rounds.length ? st.rounds : null, r = rs ? (rs.find((x) => x.id === state.stageRoundByIdx[st.index]) || rs[0]) : null; return { round: r, rounds: rs, assertions: r ? r.assertions : (st?.assertions || []), actions: r ? r.actions : (st?.actions || []), video_source_id: r ? r.video_source_id : st?.video_source_id }; };
  function syncLiveHud() { if (!isScrubbing && !videoEl.paused) { const ms = (videoEl.currentTime || 0) * 1000, cur = ALL_ACTIONS.find((a) => ms >= a.video_time_ms - 650 && ms <= a.video_time_ms + 220), k = cur ? cur.id : 'none'; if (k !== lastLiveHudKey) { lastLiveHudKey = k; const t = $('liveHudStageTag'); if (t && cur) t.textContent = `S${cur.stage_index}`; } requestAnimationFrame(syncLiveHud); } }
  function renderAll() {
    $('platformPill').textContent = M.platform_label || M.platform || ''; $('runTitle').textContent = M.title || '';
    const st = stageByIdx.get(state.stageIndex) || STAGES[0], v = effView(st), frameCls = M.is_mobile ? 'media-frame is-mobile' : 'media-frame';
    $('stageHeadlineTxt').textContent = st ? (st.goal || st.title) : '';
    const vis = (state.showSuperseded || !ACTIVE_STAGES.length) ? STAGES : ACTIVE_STAGES;
    $('stagePills').innerHTML = vis.map((s) => `<button type="button" class="stage-pill${s.index === state.stageIndex ? ' is-active' : ''}" data-sidx="${s.index}">S${s.index}</button>`).join('') + (SKIPPED_STAGES.length ? `<button type="button" id="toggleSupersededBtn">已重规划 (${SKIPPED_STAGES.length})</button>` : '');
    $('stagePills').querySelectorAll('.stage-pill').forEach((b) => b.addEventListener('click', () => { const idx = Number(b.dataset.sidx), ns = stageByIdx.get(idx); if (!ns) return; state.stageIndex = idx; const nv = effView(ns); if (nv.video_source_id) ensureVideoSource(nv.video_source_id, nv.assertions[0]?.video_time_ms ?? nv.actions[0]?.video_time_ms ?? ns.local_video_start_ms ?? 0); renderAll(); }));
    $('dockSources').classList.toggle('hidden', VIDEO_SOURCES.length <= 1);
    $('dockSources').innerHTML = VIDEO_SOURCES.map((s) => `<button type="button" class="dock-src${s.id === state.activeVideoSourceId ? ' is-active' : ''}" data-dock-src="${esc(s.id)}">${esc(s.label)}</button>`).join('');
    $('dockSources').querySelectorAll('[data-dock-src]').forEach((b) => b.addEventListener('click', () => { if (b.dataset.dockSrc === 'primary') for (const s of STAGES) if (Array.isArray(s.rounds) && Number(s.segment_index || 1) === 1) state.stageRoundByIdx[s.index] = 'initial'; ensureVideoSource(b.dataset.dockSrc, 0); renderAll(); }));
    $('pinsLayer').innerHTML = segSources.filter((s) => (s.timeline_offset_ms || 0) > 0).map((s) => `<div class="seg-boundary-mark" style="left:${Math.min(100, (s.timeline_offset_ms / DURATION) * 100)}%"></div>`).join('');
    const existingHost = $('canvasStage'), curAct = actionById.get(state.activeActionId) || v.actions[0], curAs = assertById.get(state.activeAssertionId) || v.assertions[0];
    if (state.canvasMode === 'video' && M.has_video) { if (!existingHost.contains(videoEl)) { existingHost.innerHTML = `<div class="${frameCls}"><span id="liveHudStageTag">S${state.stageIndex}</span></div>`; existingHost.querySelector('.media-frame')?.appendChild(videoEl); } }
    else { const u = (state.canvasMode === 'action' ? curAct?.post_frame : curAs?.frame) || curAs?.frame || curAct?.post_frame || ''; existingHost.innerHTML = u ? `<div class="${frameCls}"><img src="${esc(u)}" alt=""/>${state.canvasMode === 'action' ? buildAnnotationSvg(curAct) : ''}</div>` : `<div class="empty">${M.has_video ? '' : 'No recording.mp4 attached'}</div>`; }
    const rnds = v.rounds ? `<div class="round-tabs">${v.rounds.map((r) => `<button type="button" class="${r.id === v.round?.id ? 'is-active' : ''} round-btn" data-round-id="${esc(r.id)}">${esc(r.label)}</button>`).join('')}</div>` : '', piLbl = PI_LABELS[REPORT.pi_review?.verdict] || '';
    const cards = state.drawerTab === 'actions' ? v.actions.map((a) => `<div class="action-card${a.mode === 'S2' ? ' mode-s2' : ''}" data-actid="${esc(a.id)}">${esc(a.title)}</div>`).join('') : v.assertions.map((a) => `<div class="assert-card" data-aid="${esc(a.id)}"><strong>${esc(a.point)}</strong><div>${esc(a.evidence)}</div><div class="stage-rev-kp">${esc(piLbl)}</div></div>`).join('');
    $('drawerScroll').innerHTML = `${rnds}${cards}<button type="button" id="toggleBurstBtn" class="hidden">过程帧</button>`;
    $('drawerScroll').querySelectorAll('[data-round-id]').forEach((b) => b.addEventListener('click', () => { state.stageRoundByIdx[state.stageIndex] = b.dataset.roundId; renderAll(); }));
  }
  const scrub = (e) => { const rect = $('trackHit').getBoundingClientRect(), f = Math.max(0, Math.min(1, ((e.clientX || 0) - rect.left) / Math.max(1, rect.width))), src = activeSrc(); if (src?.is_retry) { seekVideo(f * Math.max(1000, src.duration_ms || DURATION)); return; } const g = f * DURATION, hit = segSources.find((s) => g >= (s.timeline_offset_ms || 0) && g <= (s.timeline_offset_ms || 0) + (s.duration_ms || 0)); if (hit) ensureVideoSource(hit.id, g - (hit.timeline_offset_ms || 0)); else seekVideo(g); };
  $('trackHit').addEventListener('pointerdown', (e) => { isScrubbing = true; scrub(e); }); $('trackHit').addEventListener('pointermove', (e) => { if (isScrubbing) scrub(e); }); $('trackHit').addEventListener('pointerup', () => { isScrubbing = false; });
  $('themeBtn').addEventListener('click', () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = state.theme; });
  renderAll(); if (M.has_video && currentRawVideoUrl) probeVideoSeekability(currentRawVideoUrl);
  if (M.has_strong_review && !REPORT.strong_review && !window.__STRONG_REVIEW__ && window.location.protocol !== 'file:') fetch('./strong-review.json', { credentials: 'same-origin' }).catch(() => {});
})();"""


def render_unified_html_report(
    run_dir: Path | str,
    *,
    title: str | None = None,
    asset_prefix: str = ".",
    brand_theme: ReportBrandTheme | None = None,
) -> str:
    from skydive_ext.engine.credentials import has_cjk
    from skydive_ext.engine.cross_stage_ledger import render_ledger_html
    from skydive_ext.extensions import get_active_extension

    ext = get_active_extension()
    rb = ext.report_branding
    ext_theme = (
        ReportBrandTheme(
            report_title_suffix=rb.report_title_suffix or _DEFAULT_BRAND_THEME.report_title_suffix,
            default_report_title=rb.default_report_title or _DEFAULT_BRAND_THEME.default_report_title,
            default_theme=rb.default_theme,
            extra_css=rb.extra_css,
            brand_label=rb.brand_label,
        )
        if rb is not None
        else None
    )
    theme = brand_theme or _REGISTERED_BRAND_THEME or ext_theme or _DEFAULT_BRAND_THEME
    run_path = Path(run_dir)
    data = build_unified_report_data(
        run_path,
        title=title,
        asset_prefix=asset_prefix,
        default_title=theme.default_report_title,
    )
    forensics = "".join(f'<div data-forensics-stage="{int(s["index"])}">{b}</div>' for s in data["stages"] if (b := s.pop("_forensics_html", "")))
    vid_url = _safe_href(data["meta"]["video_url"])
    vid_slot = f'<div class="hidden"><video id="run-video" preload="metadata" playsinline muted src="{html.escape(vid_url, quote=True)}"></video></div>' if (data["meta"]["has_video"] and vid_url) else ""
    vcls, vtxt = format_report_verdict_pill(data["meta"])
    sr = data.get("strong_review")
    sr_json = _safe_embed_json(sr) if isinstance(sr, dict) and sr else ""
    sr_data_tag = (
        f'<script id="anyscreendive-strong-review-data" type="application/json">{sr_json}</script>\n'
        if sr_json else ""
    )
    sr_bootstrap = (
        "window.__STRONG_REVIEW__ = JSON.parse(document.getElementById('anyscreendive-strong-review-data').textContent || 'null');\n"
        if sr_json else ""
    )
    alt_links = (
        ('<link rel="alternate" type="application/json" title="Pi Review" href="./pi-review.json" />' if (run_path / "pi-review.json").is_file() else "")
        + ('<link rel="alternate" type="application/json" title="Strong Review" href="./strong-review.json" />' if (run_path / "strong-review.json").is_file() else "")
    )
    html_lang = "zh-CN" if has_cjk(str(data["meta"].get("goal") or data["meta"].get("title") or "")) else "en"
    vcss, vjs = _load_report_viewer_assets()
    if theme.extra_css.strip():
        vcss = f"{vcss}\n{re.sub(r'</style', r'<\\/style', theme.extra_css, flags=re.IGNORECASE)}"
    suffix = theme.report_title_suffix.strip()
    page_title = f"{data['meta']['title']} · {suffix}" if suffix else str(data["meta"]["title"])
    default_theme = "dark" if theme.default_theme == "dark" else "light"
    brand_badge = f'<span class="brand-badge">{html.escape(theme.brand_label.strip(), quote=True)}</span>' if theme.brand_label.strip() else ""
    tokens = {
        "__HTML_LANG__": html_lang,
        "__DEFAULT_THEME__": default_theme,
        "__BRAND_BADGE__": brand_badge,
        "__PAGE_TITLE__": html.escape(page_title, quote=True),
        "__OPTIONAL_ALT_LINKS__": alt_links,
        "__VIEWER_CSS__": vcss,
        "__PLATFORM__": html.escape(str(data["meta"]["platform"] or "unknown"), quote=True),
        "__OUTCOME__": html.escape(str(data["meta"].get("outcome") or "fail"), quote=True),
        "__VERDICT_CLS__": vcls,
        "__VERDICT_TEXT__": html.escape(vtxt, quote=True),
        "__VIDEO_PRELOAD_SLOT__": vid_slot,
        "__FORENSICS_HTML__": forensics,
        "__LEDGER_HTML__": render_ledger_html(data["meta"].get("cross_stage_ledger") or [], asset_prefix=asset_prefix),
        "__REPORT_JSON__": _safe_embed_json(data),
        "__STRONG_REVIEW_DATA__": sr_data_tag,
        "__STRONG_REVIEW_BOOTSTRAP__": sr_bootstrap,
        "__VIEWER_JS__": vjs,
    }
    doc = re.sub(r"__[A-Z0-9_]+__", lambda m: tokens.get(m.group(0), m.group(0)), _SHELL_HTML)
    if rb is not None and rb.transform_report_html is not None:
        doc = rb.transform_report_html(doc, data, run_path)
    return doc
