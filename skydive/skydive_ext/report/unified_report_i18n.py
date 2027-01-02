"""Bilingual (zh/en) vocabulary tables and semantic action formatting helpers for unified HTML reports."""

from __future__ import annotations

import re
from typing import Any

from skydive_ext.engine.credentials import has_cjk, mask_secrets
from skydive_ext.report.report_hygiene import (
    ICON_LABEL_MAP,
    KEY_LABEL_MAP,
    build_pi_step2_action_text,
    clean_human_evidence,
)

_DOM_QUOTED_RE = re.compile(r'^DOM hit:\s*(?:<[^>]+>\s*)?"([^"]+)"@\(([\d.]+),\s*([\d.]+)\)(?:\s*\[([^\]]+)\])?')
_DOM_TAG_RE = re.compile(r"^DOM hit:\s*<[^>]+>@\(([\d.]+),\s*([\d.]+)\)")
_STATUS_ZH = {"pass": "通过", "fail": "失败", "impossible": "无法判定", "inconclusive": "无法判定", "skipped": "已重规划", "timeout": "超时", "max_steps": "达步数上限", "error": "异常"}
_STATUS_EN = {"pass": "Pass", "fail": "Fail", "impossible": "Inconclusive", "inconclusive": "Inconclusive", "skipped": "Replanned", "timeout": "Timeout", "max_steps": "Max steps", "error": "Error"}
_PLAT_ZH = {"web": "Web Browser", "android": "Android", "ios": "iOS", "harmony": "HarmonyOS", "desktop": "Desktop"}
_SWIPE_ZH = {"up": "向上滑动", "down": "向下滑动", "left": "向左滑动", "right": "向右滑动"}
_SWIPE_EN = {"up": "Swipe up", "down": "Swipe down", "left": "Swipe left", "right": "Swipe right"}
_CLICK_ZH = {"double_click": "双击", "right_click": "右键", "long_press": "长按"}
_CLICK_EN = {"double_click": "Double-click", "right_click": "Right-click", "long_press": "Long-press"}
_KEY_EN = {"back": "Back", "home": "Home", "enter": "Enter", "return": "Enter", "escape": "Esc", "esc": "Esc", "tab": "Tab", "backspace": "Backspace", "delete": "Delete", "space": "Space"}
_ICON_EN = {"question-circle": "Help icon", "info-circle": "Info icon", "close-circle": "Clear button", "close": "Close button", "search": "Search icon", "select all": "Select all", "calendar": "Calendar icon", "down": "Expand arrow", "up": "Collapse arrow", "left": "Left arrow", "right": "Right arrow"}
_TOOL_EN = {"open_url": "Open target URL", "get_app_context": "Read app context"}
_LABEL_ZH_EN = {"通过": "Pass", "失败": "Fail", "无法判定": "Inconclusive", "已重规划": "Replanned", "超时": "Timeout", "达步数上限": "Max steps", "异常": "Error", "补跑通过": "Retry passed", "复核确认通过": "Confirmed pass", "复核通过": "Reviewed pass", "补跑未通过": "Retry failed", "复核确认失败": "Confirmed fail", "重规划中断": "Replanned interrupt", "启动中断": "Startup interrupt", "执行中断": "Interrupted"}
_PI_DISP_EN = {"confirm_pass": "Confirmed pass", "override_pass": "Override pass", "retry_passed": "Retry passed", "confirm_fail": "Confirmed fail", "confirm_inconclusive": "Inconclusive", "retry_failed": "Retry failed"}


def _f1(val: Any, default: float = 0.0) -> float:
    return round(float(val if val is not None else default), 1)


def _verdict_en(meta: dict[str, Any]) -> str:
    out = str(meta.get("outcome") or ("pass" if meta.get("ok") else "fail")).strip().lower()
    if out == "inconclusive":
        n = int(meta.get("inconclusive_count") or meta.get("inconclusive_stages") or 0)
        return f"? Inconclusive ({n})" if n > 0 else "? Inconclusive"
    if (fa := int(meta.get("failed_assertions") or 0)) > 0 or not meta.get("ok"):
        return f"✕ Failed · {fa}" if fa > 0 else "✕ Failed"
    if (rp := int(meta.get("retried_passed_count") or 0)) > 0:
        return f"✓ All passed ({rp} retried)"
    if int(meta.get("overridden_count") or 0) > 0:
        return "✓ All passed (override)"
    return "✓ All passed (confirmed)" if int(meta.get("confirmed_pass_count") or 0) > 0 else "✓ All passed"


def _pi_step2_en(*, rt_id: str | None, rt_steps_cnt: int, rt_wall_s: Any, rt_diag: str, rt_fatal: str, final_passed: bool, is_pi_inc: bool, initial_ok_val: bool) -> str:
    if rt_id:
        bits = [*([f"{rt_steps_cnt} actions"] if rt_steps_cnt > 0 else []), *([f"{float(rt_wall_s):.1f}s"] if isinstance(rt_wall_s, int | float) and rt_wall_s > 0 else [])]
        sfx = f" ({' · '.join(bits)})" if bits else ""
        if rt_fatal and rt_steps_cnt == 0 and not final_passed:
            return f"Targeted retry interrupted at startup ({rt_fatal})" + (f"; intent: {rt_diag}" if rt_diag else "")
        return f"Targeted retry after transient issue{sfx}: {rt_diag}" if rt_diag else f"Targeted retry for this stage{sfx}"
    if final_passed:
        return "Reviewed keyframes & logs; confirmed pass" if initial_ok_val else "Reviewed keyframes & logs; overrode false fail to pass"
    if is_pi_inc:
        return f"Reviewed evidence; inconclusive due to blocker: {rt_diag}" if rt_diag else "Reviewed evidence; environment or precondition inconclusive"
    return f"Reviewed evidence; confirmed defect: {rt_diag}" if rt_diag else ("Reviewed keyframes; overrode weak pass to fail" if initial_ok_val else "Reviewed evidence; confirmed failure")


def _ev_en(text: str) -> str:
    s = str(text or "").strip()
    if s.startswith("复核改判通过："):
        return f"Override pass: {s[7:]}"
    if s.startswith("复核改判失败："):
        return f"Override fail: {s[7:]}"
    return {"断言通过": "Assertion passed", "未执行": "Not executed", "补跑通过": "Retry passed", "无法判定": "Inconclusive", "确认失败": "Confirmed fail"}.get(s, s)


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
        raw_lbl = m.group(1).strip() if m else None
        lbl = ICON_LABEL_MAP.get(raw_lbl.lower(), raw_lbl) if raw_lbl else ("__svg_icon__" if _DOM_TAG_RE.match(fb) else None)
        lbl_en = _ICON_EN.get(raw_lbl.lower(), raw_lbl) if raw_lbl else lbl
        st, pt = ((m.group(4) or "").strip().lower() or None if m else None), _pt(args, meta, fw, fh)
        cs = f"({int(round(pt[0]))}, {int(round(pt[1]))})" if pt else ""
        if verb in ("move", "hover"):
            t = f"悬停「{lbl}」" if (lbl and lbl != "__svg_icon__") else f"悬停目标 {cs}".strip()
            t_en = f'Hover "{lbl_en}"' if (lbl_en and lbl_en != "__svg_icon__") else f"Hover target {cs}".strip()
            return {"kind": "hover", "badge": "悬停", "badge_en": "Hover", "title": t, "title_en": t_en, "target_label": lbl if (lbl and lbl != "__svg_icon__") else t, "target_label_en": lbl_en if (lbl_en and lbl_en != "__svg_icon__") else t_en, "dom_hit": bool(lbl), "pt": pt}
        kl, kl_en = _CLICK_ZH.get(verb, "点击"), _CLICK_EN.get(verb, "Click")
        if lbl == "__svg_icon__":
            t, bt, t_en, bt_en = f"{kl}图标控件", f"{kl}图标控件", f"{kl_en} icon control", f"{kl_en} icon control"
        elif lbl:
            if lbl.startswith("请输入"):
                t, bt, t_en, bt_en = f"点击输入框「{lbl}」", f"点击「{lbl}」", f'Click input "{lbl_en}"', f'Click "{lbl_en}"'
            else:
                v_zh, v_en = ("勾选", "Check") if st == "unchecked" else (("取消勾选", "Uncheck") if st == "checked" else (kl, kl_en))
                t = bt = f"{v_zh}「{lbl}」"
                t_en = bt_en = f'{v_en} "{lbl_en}"'
        else:
            t, bt, t_en, bt_en = f"{kl}屏幕 {cs}".strip(), f"{kl} {cs}".strip(), f"{kl_en} screen {cs}".strip(), f"{kl_en} {cs}".strip()
        return {"kind": "click", "badge": kl, "badge_en": kl_en, "title": t, "title_en": t_en, "target_label": bt, "target_label_en": bt_en, "dom_hit": bool(lbl), "pt": pt}
    if verb == "scroll":
        dx, dy = float(args.get("dx") or 0), float(args.get("dy") or 0)
        if dx == 0 and dy == 0 and (mf := re.search(r"delta=\(([+-]?\d+),([+-]?\d+)\)", fb)):
            dx, dy = float(mf.group(1)), float(mf.group(2))
        if abs(dx) >= abs(dy) and dx != 0:
            t, t_en = f"{'向右滚动' if dx > 0 else '向左滚动'} {'+' if dx > 0 else ''}{int(dx)}px", f"Scroll {'right' if dx > 0 else 'left'} {'+' if dx > 0 else ''}{int(dx)}px"
        elif dy != 0:
            t, t_en = f"{'向下滚动' if dy > 0 else '向上滚动'} {'+' if dy > 0 else ''}{int(dy)}px", f"Scroll {'down' if dy > 0 else 'up'} {'+' if dy > 0 else ''}{int(dy)}px"
        else:
            t, t_en = "滚动页面", "Scroll page"
        return {"kind": "scroll", "badge": "滚动", "badge_en": "Scroll", "title": t, "title_en": t_en, "target_label": t, "target_label_en": t_en, "dom_hit": False, "pt": _pt(args, meta, fw, fh)}
    if verb == "swipe":
        d_key = str(args.get("direction") or "").lower()
        t, t_en = _SWIPE_ZH.get(d_key, "滑动屏幕"), _SWIPE_EN.get(d_key, "Swipe screen")
        return {"kind": "swipe", "badge": "滑动", "badge_en": "Swipe", "title": t, "title_en": t_en, "target_label": t, "target_label_en": t_en, "dom_hit": False, "pt": _pt(args, meta, fw, fh)}
    if verb in ("type", "input", "fill"):
        tx = str(args.get("text") or "")
        t, t_en = (f"输入「{tx}」", f'Type "{tx}"') if tx else ("输入文本", "Type text")
        return {"kind": "type", "badge": "输入", "badge_en": "Type", "title": t, "title_en": t_en, "target_label": t, "target_label_en": t_en, "dom_hit": False, "pt": None}
    if verb in ("press", "key", "hotkey"):
        keys = args.get("keys") or ([args["key"]] if args.get("key") else ())
        t = f"按下{' + '.join(KEY_LABEL_MAP.get(str(k).lower(), str(k)) for k in keys) or '按键'}"
        t_en = f"Press {' + '.join(_KEY_EN.get(str(k).lower(), str(k)) for k in keys) or 'key'}"
        return {"kind": "press", "badge": "按键", "badge_en": "Key", "title": t, "title_en": t_en, "target_label": t, "target_label_en": t_en, "dom_hit": False, "pt": None}
    if verb == "wait":
        sec = float(args.get("ms") or 1000) / 1000.0
        ss = f"{sec:.1f}".rstrip("0").rstrip(".") if sec >= 1 else f"{sec:.1f}"
        return {"kind": "wait", "badge": "等待", "badge_en": "Wait", "title": f"等待页面稳定 ({ss}s)", "title_en": f"Wait for page settle ({ss}s)", "target_label": f"等待 {ss}s", "target_label_en": f"Wait {ss}s", "dom_hit": False, "pt": None}
    if verb == "reflect" or tick.get("reflection"):
        note = raw[8:].strip() if raw.lower().startswith("reflect:") else raw
        if isinstance(rf := tick.get("reflection"), dict) and (ex := str(rf.get("next_action_plan") or rf.get("reason") or rf.get("summary") or "").strip()) and ex not in note:
            note = f"{note} · {ex}".strip(" ·")
        return {"kind": "reflect", "badge": "调整", "badge_en": "Adjust", "title": "调整操作路径", "title_en": "Adjust action path", "target_label": "调整路径", "target_label_en": "Adjust path", "note": note, "dom_hit": False, "pt": None}
    return {"kind": "done", "badge": "完成", "badge_en": "Done", "title": "本阶段操作完成", "title_en": "Stage actions complete", "target_label": "阶段完成", "target_label_en": "Stage complete", "dom_hit": False, "pt": None} if verb == "done" else {"kind": "other", "badge": "操作", "badge_en": "Action", "title": raw or "执行操作", "title_en": raw or "Execute action", "target_label": raw or "执行操作", "target_label_en": raw or "Execute action", "dom_hit": False, "pt": None}


def build_action_annotation(
    sem: dict[str, Any], ta: dict[str, Any], fw: int, fh: int, last_xy: tuple[float, float] | None
) -> tuple[dict[str, Any], tuple[float, float] | None]:
    """Build viewer canvas annotation payload from semantic action info and update last click anchor."""
    anno: dict[str, Any] = {"kind": sem["kind"], "label": sem["target_label"], "labelEn": mask_secrets(sem["target_label_en"])}
    pt = sem.get("pt")
    if sem["kind"] in ("click", "hover") and pt is not None:
        anno.update({"x": pt[0], "y": pt[1]})
        if sem["kind"] == "click":
            last_xy = pt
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
    return anno, last_xy


def format_interrupted_stage_texts(oe: str, rs: str, sfat: str, *, in_outs: bool, act_cnt: int) -> tuple[str, str, str]:
    """Return `(zh_summary, en_summary, status_label_zh)` for a stranded/interrupted stage."""
    comb = mask_secrets("；".join([*([oe or rs] if (oe or rs) else []), *([f"中断原因：{sfat}" if (oe or rs) else sfat] if sfat and sfat not in (oe or rs) else [])]) or "阶段执行中断")
    comb_en = mask_secrets("; ".join([*([oe or rs] if (oe or rs) else []), *([f"Interrupted: {sfat}" if (oe or rs) else sfat] if sfat and sfat not in (oe or rs) else [])]) or "Stage execution interrupted")
    slbl = "重规划中断" if ("replanned(" in oe.lower() or "replanned(" in rs.lower()) else ("启动中断" if (not in_outs and act_cnt == 0 and bool(sfat)) else "执行中断")
    return comb, comb_en, slbl


def pi_round_labels(disp: str, *, fp_ok: bool, is_inc: bool, iok: bool, ilbl: str, status: str) -> tuple[str, str, str]:
    """Return `(review_label_zh, review_label_en, initial_label_en)` for a reviewed stage."""
    rlbl = "第 2 次 · 补跑通过" if disp == "retry_passed" else ("第 2 次 · 补跑未通过" if disp == "retry_failed" else ("Pi 复核（无法判定）" if is_inc else (("Pi 复核（确认通过）" if iok else "Pi 复核改判（通过）") if fp_ok else ("Pi 复核改判（失败）" if iok else "Pi 复核（确认失败）"))))
    rlbl_en = "Attempt 2 · Retry passed" if disp == "retry_passed" else ("Attempt 2 · Retry failed" if disp == "retry_failed" else ("Review (Inconclusive)" if is_inc else (("Review (Confirmed pass)" if iok else "Review override (Pass)") if fp_ok else ("Review override (Fail)" if iok else "Review (Confirmed fail)"))))
    ilbl_en = _LABEL_ZH_EN.get(ilbl, _STATUS_EN.get(status, ilbl))
    return rlbl, rlbl_en, ilbl_en


def build_pi_review_block(
    *, disp: str, fp_ok: bool, is_inc: bool, iok: bool, irv: str, isum: str, ias: list[dict[str, Any]],
    pst: dict[str, Any], rt_id: str | None, rt_st: int, rt_w: Any, rt_d: str, rt_f: str,
    rt_vu: str | None, ev_u: list[dict[str, Any]],
) -> tuple[dict[str, Any], str, str]:
    """Build bilingual `pi_review` stage summary payload and `(step3_zh, step3_en)`."""
    s1 = (f"初审通过（待复核：{irv}）" if irv else (isum or "初审通过（弱证据待复核）")) if iok else (next((a["evidence"] for a in ias if not a["ok"] and a.get("evidence")), None) or isum or "初审未通过")
    s1_en = (f"Initial pass (pending review: {irv})" if irv else (isum or "Initial pass (weak evidence pending review)")) if iok else (next((a["evidenceEn"] for a in ias if not a["ok"] and a.get("evidenceEn")), None) or isum or "Failed initial audit")
    s2 = build_pi_step2_action_text(rt_id=rt_id, rt_steps_cnt=rt_st, rt_wall_s=rt_w, rt_diag=rt_d, rt_fatal=rt_f, final_passed=fp_ok, is_pi_inc=is_inc, initial_ok_val=iok)
    s2_en = _pi_step2_en(rt_id=rt_id, rt_steps_cnt=rt_st, rt_wall_s=rt_w, rt_diag=rt_d, rt_fatal=rt_f, final_passed=fp_ok, is_pi_inc=is_inc, initial_ok_val=iok)
    s3 = mask_secrets(clean_human_evidence(str(pst.get("reason") or ("补跑通过" if fp_ok else ("无法判定" if is_inc else "确认失败")))))
    s3_en = mask_secrets(clean_human_evidence(str(pst.get("reason") or ("Retry passed" if fp_ok else ("Inconclusive" if is_inc else "Confirmed fail")))))
    blk = {
        "disposition": disp, "verdictLabelEn": _PI_DISP_EN.get(disp, "Inconclusive" if is_inc else ("Confirmed pass" if fp_ok else "Confirmed fail")),
        "final_passed": fp_ok, "reason": s3, "observed": mask_secrets(clean_human_evidence(str(pst.get("observed") or ""))),
        "root_cause": mask_secrets(clean_human_evidence(str(pst.get("root_cause") or rt_d))),
        "step1_initial": mask_secrets(clean_human_evidence(s1)), "step1InitialEn": mask_secrets(clean_human_evidence(s1_en)),
        "step2_action": mask_secrets(clean_human_evidence(s2)), "step2ActionEn": mask_secrets(clean_human_evidence(s2_en)),
        "step3_result": s3, "step3ResultEn": s3_en, "retry_run_id": rt_id, "retry_video_url": rt_vu,
        "retry_wall_sec": rt_w, "retry_action_count": rt_st, "evidence_frames": ev_u,
    }
    return blk, s3, s3_en


def format_retry_evidence_texts(raw_ev: Any, *, s3: str, s3_en: str, rt_f: str, rt_st: int, fb_used: bool) -> tuple[str, str]:
    """Format bilingual evidence strings for a retry assertion including startup-interrupt / fallback notes."""
    ra_ev, ra_ev_en = clean_human_evidence(str(raw_ev or s3)), clean_human_evidence(str(raw_ev or s3_en))
    if rt_f and rt_st == 0 and rt_f not in ra_ev:
        ra_ev = f"补跑启动中断（{rt_f}）；{ra_ev}" if ra_ev else f"补跑启动中断：{rt_f}"
        ra_ev_en = f"Retry startup interrupted ({rt_f}); {ra_ev_en}" if ra_ev_en else f"Retry startup interrupted: {rt_f}"
    if fb_used and rt_st == 0 and "初次" not in ra_ev:
        ra_ev = f"{ra_ev}（补跑未捕获新帧，展示初次阶段画面）"
        ra_ev_en = f"{ra_ev_en} (no new retry frame captured; showing initial frame)"
    return ra_ev, ra_ev_en


def apply_pi_stage_outcome(
    st: dict[str, Any], *, disp: str, fp_ok: bool, is_inc: bool, iok: bool, s3: str, s3_en: str,
    ret_p: int, ov_p: int, conf_p: int,
) -> tuple[int, int, int]:
    """Update stage verdict/status labels after Pi review and return updated `(ret_p, ov_p, conf_p)`."""
    if fp_ok:
        new_lbl = "补跑通过" if disp == "retry_passed" else ("复核确认通过" if (disp == "confirm_pass" or iok) else "复核通过")
        st.update({"ok": True, "inconclusive": False, "status": "pass", "summary": s3, "summaryEn": s3_en, "status_label": new_lbl, "statusLabelEn": _LABEL_ZH_EN[new_lbl]})
        return (ret_p + 1, ov_p, conf_p) if disp == "retry_passed" else ((ret_p, ov_p, conf_p + 1) if (disp == "confirm_pass" or iok) else (ret_p, ov_p + 1, conf_p))
    if is_inc:
        st.update({"ok": False, "inconclusive": True, "status": "inconclusive", "status_label": "无法判定", "statusLabelEn": "Inconclusive", "summary": s3, "summaryEn": s3_en})
        return ret_p, ov_p, conf_p
    new_lbl = "补跑未通过" if disp == "retry_failed" else "复核确认失败"
    st.update({"ok": False, "inconclusive": False, "status": "fail", "status_label": new_lbl, "statusLabelEn": _LABEL_ZH_EN[new_lbl]})
    return ret_p, ov_p, conf_p


def format_segment_goals(goal_t: str, sgoals: list[tuple[int, str, str, str]]) -> tuple[str, str]:
    """Combine primary and continuation-segment goals in both Chinese and English."""
    if not sgoals:
        return goal_t, goal_t
    goal_en = "\n\n".join([*([f"[Segment 1]\n{goal_t}"] if goal_t else []), *(f"[Segment {gi} · {gle}]\n{gt}" for gi, _, gle, gt in sgoals)])
    goal_zh = "\n\n".join([*([f"[第 1 段]\n{goal_t}"] if goal_t else []), *(f"[续段 {gi} · {gl}]\n{gt}" for gi, gl, _, gt in sgoals)])
    return goal_zh, goal_en


def resolve_report_titles_and_lang(
    *, title: str | None, case_name: str, run_id: str, plat: str, p_stgs: list[dict[str, Any]],
    default_title: str | None, ext_def_title: str, r_sum: dict[str, Any], sm: dict[str, Any],
    r_plan: dict[str, Any], goal_t: str,
) -> tuple[str, str, str]:
    """Resolve `(title_zh, title_en, default_lang)` for unified report metadata."""
    if raw_t := (title or "").strip():
        resolved_t = resolved_t_en = raw_t
    elif case_name.strip().lower() not in {"", "goal", "raw_task", run_id.lower()}:
        resolved_t = resolved_t_en = case_name.strip()
    elif plat == "web":
        m_a = re.search(r"「([^」]{2,14})」", str(p_stgs[0].get("assert") or p_stgs[0].get("assert_spec") or "")) if p_stgs else None
        resolved_t, resolved_t_en = (f"Web 验收 · {m_a.group(1)}", f"Web acceptance · {m_a.group(1)}") if m_a else ("Web 端自动化验收", "Web automated acceptance")
    else:
        resolved_t = resolved_t_en = (default_title or ext_def_title).strip() or ext_def_title
    exp_lang = str(r_sum.get("lang") or sm.get("lang") or r_plan.get("lang") or "").strip().lower()
    default_lang = "zh-CN" if exp_lang.startswith("zh") else ("en" if exp_lang.startswith("en") else ("zh-CN" if has_cjk(str(goal_t or resolved_t or "")) else "en"))
    return resolved_t, resolved_t_en, default_lang
