"""Human-readable report hygiene helpers: noise stripping, token extraction, and sub-assertion synthesis."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

_FREF = r"(?:tick|ckpt_S\d+|peak_S\d+|burst_S\d+)_[A-Za-z0-9_]+"
_CLEAN_STEPS = (
    (re.compile(r"\s*facts=.*$"), ""),
    (re.compile(rf"^(?:逐帧核对[：:\s]*|核对\s*(?:{_FREF}(?:\s*[/、,，]\s*{_FREF})*)\s*[：:\s]*)"), ""),
    (re.compile(rf"[（(]\s*(?:画面\s*)?(?:F\d+(?:\s*[-~至到/,、]\s*F?\d+)*|{_FREF}(?:\s*[/、,，]\s*{_FREF})*)(?:\s*已点?核对)?\s*[）)]"), ""),
    (re.compile(r"(终态)(?:帧)?\s*F\d+(?:\s*[-~至到/,、]\s*F?\d+)*"), r"\1"),
    (re.compile(r"[，,；;]?\s*F\d+\s*为过渡[；;，,]?"), "，过渡后"),
    (re.compile(r"(?:从\s*)?(?:截图\s*)?F\d+(?:\s*[-~至到/,、]\s*F?\d+)*\s*(?:起|中|里)?"), ""),
    (re.compile(rf"(?:tick_\d+(?:/\d+)*|{_FREF})(?:\s*[/、,，]\s*(?:tick_\d+(?:/\d+)*|{_FREF}))*"), ""),
    (re.compile(r"[（(]\s*[）)]"), ""),
    (re.compile(r"\s{2,}"), " "),
    (re.compile(r"(?<=[\u4e00-\u9fff，。；：、（）「」])\s+(?=[\u4e00-\u9fff，。；：、（）「」])"), ""),
    (re.compile(r"([；;，,：:])\s*[；;，,：:]+"), r"\1"),
    (re.compile(r"([；;，,])\s*([。；;，,])"), r"\2"),
    (re.compile(r"^[\s；;，,：:·、]+"), ""),
)
ICON_LABEL_MAP = {
    "question-circle": "问号提示图标", "info-circle": "信息提示图标", "close-circle": "清除按钮",
    "close": "关闭按钮", "search": "搜索图标", "select all": "全选", "calendar": "日期图标",
    "down": "下拉箭头", "up": "收起箭头", "left": "向左箭头", "right": "向右箭头",
}
KEY_LABEL_MAP = {
    "back": "返回键", "home": "主页键", "enter": "回车键", "return": "回车键",
    "escape": "退出键", "esc": "退出键", "tab": "Tab 键", "backspace": "退格键",
    "delete": "删除键", "space": "空格键",
}
TOOL_LABEL_MAP = {
    "open_url": "打开目标页面", "get_app_context": "读取应用上下文",
}


def build_pi_step2_action_text(
    *, rt_id: str | None, rt_steps_cnt: int, rt_wall_s: Any, rt_diag: str,
    rt_fatal: str, final_passed: bool, is_pi_inc: bool, initial_ok_val: bool,
) -> str:
    if rt_id:
        bits = [
            *([f"{rt_steps_cnt} 次操作"] if rt_steps_cnt > 0 else []),
            *([f"{float(rt_wall_s):.1f}s"] if isinstance(rt_wall_s, int | float) and rt_wall_s > 0 else []),
        ]
        sfx = f"（{' · '.join(bits)}）" if bits else ""
        if rt_fatal and rt_steps_cnt == 0 and not final_passed:
            return f"Pi 发起定向补跑但启动中断（{rt_fatal}）" + (f"；原补跑意图：{rt_diag}" if rt_diag else "")
        return f"Pi 判定为偶发执行偏差并定向补跑{sfx}：{rt_diag}" if rt_diag else f"Pi 定向补跑本阶段{sfx}"
    if final_passed:
        return "Pi 核对阶段关键帧与日志，确认结论有效并维持通过" if initial_ok_val else "Pi 核对阶段关键帧与日志，确认初审误判并直接改判通过"
    if is_pi_inc:
        return f"Pi 复核截图与日志，判定环境/前置阻塞无法判定：{rt_diag}" if rt_diag else "Pi 复核截图与日志，判定当前环境或前置条件无法判定（INCONCLUSIVE）"
    if rt_diag:
        return f"Pi 复核截图与日志，确认真实缺陷：{rt_diag}"
    return "Pi 复核关键帧，确认原弱证据通过不成立并改判失败" if initial_ok_val else "Pi 复核截图与日志，确认失败"


def clean_human_evidence(text: str) -> str:
    s = raw = str(text or "").strip()
    if not raw:
        return ""
    for pat, repl in _CLEAN_STEPS:
        s = pat.sub(repl, s)
    return s.strip() or raw


def extract_total_tokens(summary_meta: Mapping[str, Any] | None) -> int:
    if not isinstance(summary_meta, Mapping):
        return 0
    if isinstance(d := summary_meta.get("total_tokens"), int | float) and not isinstance(d, bool) and int(d) > 0:
        return int(d)
    if isinstance(u := summary_meta.get("token_usage"), Mapping):
        if isinstance(e := u.get("total") or u.get("total_tokens"), int | float) and not isinstance(e, bool) and int(e) > 0:
            return int(e)
        keys = ("input", "cached", "output", "prompt_tokens", "completion_tokens")
        return sum(int(v) for k in keys if isinstance(v := u.get(k), int | float) and not isinstance(v, bool) and v > 0)
    return 0


def normalize_assertion_updates(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes):
        return []
    out: list[dict[str, Any]] = []
    for it in raw:
        if not isinstance(it, Mapping) or (rk := it.get("kp_index", it.get("kpIndex", it.get("index")))) is None or isinstance(rk, bool):
            continue
        try:
            kp_i = int(rk)
        except (TypeError, ValueError):
            continue
        if kp_i < 1:
            continue
        v = str(it.get("verdict") or "").strip().lower()
        vr = "inconclusive" if v == "impossible" else v
        rok = it.get("ok") if "ok" in it else it.get("passed")
        if vr in ("pass", "fail", "inconclusive"):
            verdict, ok_v = vr, vr == "pass"
        elif isinstance(rok, bool):
            verdict, ok_v = ("pass" if rok else "fail"), rok
        else:
            continue
        entry: dict[str, Any] = {"kp_index": kp_i, "ok": ok_v, "verdict": verdict}
        if r := str(it.get("reason") or it.get("evidence") or "").strip():
            entry["reason"] = r
        if o := str(it.get("observed") or "").strip():
            entry["observed"] = o
        out.append(entry)
    return out


def synthesize_interrupted_sub_assertions(
    *, plan_sub_assertions: Sequence[str], stage_index: int, start_global_id: int, single_ok: bool, single_inc: bool,
    evidence: str, observed: str, frame_url: str, frame_rel: str, evidence_frames: list[dict[str, Any]],
    video_time_ms: float, fw: int, fh: int, linked_action_id: str | None, mask_fn: Any,
) -> tuple[list[dict[str, Any]], int]:
    subs = [str(s or "").strip() for s in plan_sub_assertions if str(s or "").strip()]
    if len(subs) < 2:
        return [], start_global_id
    verdict = "inconclusive" if single_inc else ("pass" if single_ok else "fail")
    cev, cobs, vms = mask_fn(clean_human_evidence(evidence)), mask_fn(clean_human_evidence(observed)), round(float(video_time_ms), 1)
    out = [
        {
            "id": f"kp_{start_global_id + i}", "global_index": start_global_id + i, "stage_index": stage_index,
            "stage_kp_index": i, "ok": single_ok, "inconclusive": single_inc, "verdict": verdict,
            "point": mask_fn(pt), "evidence": cev, "observed": cobs, "frame": frame_url, "frame_rel": frame_rel,
            "evidence_frames": list(evidence_frames), "video_time_ms": vms, "timeline_ms": vms,
            "video_source_id": "primary", "segment_index": 1, "fw": fw, "fh": fh, "linked_action_id": linked_action_id,
        }
        for i, pt in enumerate(subs, start=1)
    ]
    return out, start_global_id + len(subs)
