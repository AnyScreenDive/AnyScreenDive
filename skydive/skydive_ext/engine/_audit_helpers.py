"""Pure image encoding, dedup, ledger-matching, and prompt-labeling helpers backing `SidecarAuditor`."""

from __future__ import annotations

import base64
import contextlib
import hashlib
import re
from collections.abc import Mapping, Sequence
from typing import Any

from skydive_agent.types import ScreenFrame

from skydive_ext.devices import settle as _st
from skydive_ext.devices.h264_decoder import ensure_jpeg_frame

_LONG_DIGITS_RE = re.compile(r"(?<!\d)\d{10,36}(?!\d)")
_MONEY_RE = re.compile(r"(?:¥\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*元)")


def extract_facts(text: str) -> list[str]:
    return list(dict.fromkeys([*_LONG_DIGITS_RE.findall(text), *(m.replace(" ", "") for m in _MONEY_RE.findall(text))]))


def normalize_fact_text(text: Any) -> str:
    return "".join(ch for ch in str(text or "").lower() if ch.isalnum())


def fact_verified_by_key_points(
    extract: Mapping[str, Any], kps: Sequence[Mapping[str, Any]] | None, *, stage_verified: bool = False
) -> bool:
    """Decide one ledger fact's verification independently from the whole-stage verdict."""
    if stage_verified:
        return True
    value = normalize_fact_text(extract.get("value"))
    if not value:
        return False
    for kp in kps or ():
        if kp.get("ok") is not True:
            continue
        hay = normalize_fact_text(" ".join(str(kp.get(k) or "") for k in ("point", "observed", "evidence")))
        if value.isdigit():
            if re.search(rf"(?<!\d){re.escape(value)}(?!\d)", hay):
                return True
        elif value in hay:
            return True
    return False


def is_blank_observed_frame(frame: ScreenFrame | None) -> bool:
    if frame is None:
        return True
    with contextlib.suppress(Exception):
        gate = _st.MotionGate()
        return bool(gate.is_interior_blank_screen(frame) or gate.is_visual_blank_screen(frame))
    return False


def pick_ledger_frame_path(
    usable_frames: Sequence[tuple[int, str, ScreenFrame | None]],
    kps: Sequence[Mapping[str, Any]] | None,
    frame_index: int | None,
    fallback: str,
) -> tuple[str, ScreenFrame | None]:
    if isinstance(frame_index, int) and not isinstance(frame_index, bool):
        for idx, fp, fr in usable_frames:
            if idx == frame_index and fp:
                return fp, fr
    for kp in reversed(list(kps or ())):
        fp = str(kp.get("frame_path") or "").strip()
        if not fp:
            continue
        for _, path, fr in usable_frames:
            if path == fp:
                return fp, fr
    if usable_frames:
        _, fp, fr = usable_frames[-1]
        return fp, fr
    return str(fallback or "").strip(), None


def is_valid_image_bytes(data: bytes | None) -> bool:
    return bool(
        data and len(data) >= 4 and (
            (data[:2] == b"\xff\xd8" and data[-2:] == b"\xff\xd9")
            or data[:8] == b"\x89PNG\r\n\x1a\n"
            or (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP")
        )
    )


def frame_to_data_url(frame: ScreenFrame, *, max_edge: int = 1470, quality: int = 65) -> str:
    ready = ensure_jpeg_frame(frame, max_edge=max_edge, quality=quality)
    return f"data:{ready.mime_type or 'image/jpeg'};base64,{base64.b64encode(ready.jpeg_bytes).decode('ascii')}"


def frame_content_sha1(frame: ScreenFrame, *, max_edge: int = 1470, quality: int = 65) -> str:
    ready = ensure_jpeg_frame(frame, max_edge=max_edge, quality=quality)
    return hashlib.sha1(getattr(ready, "jpeg_bytes", b"") or b"").hexdigest()


def dedup_frames_by_sha1(
    frames: list[ScreenFrame], labels: list[str] | None, *, max_edge: int = 1470, quality: int = 65,
    drop_hash: str | None = None,
) -> tuple[list[ScreenFrame], list[str] | None]:
    """Drop duplicate image payloads by content SHA1 while keeping the LAST occurrence (final frame wins)."""
    has_labels = labels is not None and len(labels) == len(frames)
    items: list[tuple[ScreenFrame, str | None, str]] = []
    for i, fr in enumerate(frames):
        h = frame_content_sha1(fr, max_edge=max_edge, quality=quality)
        if drop_hash and h == drop_hash:
            continue
        items = [it for it in items if it[2] != h]
        items.append((fr, labels[i] if has_labels else None, h))
    kept = [it[0] for it in items]
    return (kept, [str(it[1] or "") for it in items]) if has_labels else (kept, None)


def accumulate_usage(
    sink: dict[str, Any] | None, usage: dict[str, Any] | None, elapsed_ms: float, model: str = ""
) -> None:
    if sink is None:
        return
    totals = sink.setdefault("usage", {})
    for key, val in (usage or {}).items():
        if isinstance(val, int | float) and not isinstance(val, bool):
            totals[key] = totals.get(key, 0) + val
    sink["elapsed_ms"] = round(float(sink.get("elapsed_ms") or 0.0) + float(elapsed_ms or 0.0), 1)
    sink["calls"] = int(sink.get("calls") or 0) + 1
    if model:
        sink["model"] = model


def format_frame_label_items(selected_timeline: list[dict[str, Any]], *, english: bool = False) -> list[str]:
    """Format timeline frame labels explicitly marking pre-stage `BEFORE` and settled `AFTER` baselines."""
    out: list[str] = []
    for i, e in enumerate(selected_timeline):
        bits: list[str] = []
        act = str(e.get("action") or "").strip()
        if act == "stage_start":
            bits.append("BEFORE · pre-stage initial state" if english else "BEFORE·操作前初态")
        elif act == "stage_settled":
            bits.append("AFTER · settled final state" if english else "AFTER·终态")
        if isinstance(off_ms := e.get("offset_ms"), (int, float)):
            bits.append(f"+{max(0.0, float(off_ms)) / 1000.0:.1f}s")
        else:
            if isinstance(vts := e.get("video_time_ms"), (int, float)):
                bits.append(f"t={vts / 1000.0:.1f}s")
            if act and act not in ("stage_start", "stage_settled"):
                bits.append(act)
        if url := str(e.get("url") or "").strip():
            bits.append(url if len(url) <= 40 else "…" + url[-39:])
        out.append(f"F{i + 1}({' · '.join(bits)})" if bits else f"F{i + 1}")
    return out


def build_global_context_block(
    *, run_context: Mapping[str, Any], raw_goal: str, stage_outline: Sequence[Mapping[str, Any]],
    current_stage_index: int, english: bool,
) -> str:
    sections: list[str] = []
    if run_context:
        parts = [str(run_context.get("platform") or "").strip()]
        parts.extend(f"{k}={v}" for k in ("env", "swimlane") if (v := str(run_context.get(k) or "").strip()))
        raw_tr = run_context.get("app_transitions")
        if isinstance(raw_tr, Sequence) and not isinstance(raw_tr, (str, bytes)):
            clean_tr = [str(x).strip() for x in raw_tr if str(x).strip()]
            if len(clean_tr) >= 2:
                parts.append("app_transitions=" + " -> ".join(clean_tr[-8:]))
        if clean := [p for p in parts if p]:
            sections.append(("Environment: " if english else "运行环境：") + " · ".join(clean))
    if raw_goal:
        g = raw_goal.strip()
        sections.append(f"{'Original goal: ' if english else '原始用例：'}{g[:600].rstrip() + '…' if len(g) > 600 else g}")
    if stage_outline:
        lines = [
            f"- S{it.get('index')} {('[assert]' if english else '[含断言]') if it.get('has_assert') else ('[action]' if english else '[操作]')} "
            f"{str(it.get('action') or '').strip()}{(' <- current' if english else ' ← 当前') if it.get('index') == current_stage_index else ''}"
            for it in stage_outline
        ]
        sections.append(("Stage outline:\n" if english else "全局阶段概览：\n") + "\n".join(lines))
    return "\n".join(sections)


def enrich_kps_with_timeline(kps: list[dict[str, Any]], selected_timeline: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not selected_timeline:
        return kps
    n, enriched = len(selected_timeline), []
    for idx, kp in enumerate(kps):
        item = dict(kp)
        raw_list = item.get("frame_indices") if isinstance(item.get("frame_indices"), list) else ()
        fidxs = list(dict.fromkeys(max(1, min(n, fi)) for fi in raw_list if isinstance(fi, int) and not isinstance(fi, bool)))
        raw_fi = item.get("frame_index")
        clamped = (
            max(1, min(n, raw_fi)) if (isinstance(raw_fi, int) and not isinstance(raw_fi, bool))
            else (fidxs[-1] if fidxs else min(n, idx + 1))
        )
        entry = selected_timeline[clamped - 1]
        item["frame_index"] = clamped
        if fidxs:
            item["frame_indices"] = fidxs
        for k in ("frame_path", "video_time_ms"):
            if entry.get(k) is not None and entry.get(k) != "":
                item[k] = entry[k]
        enriched.append(item)
    return enriched


def format_stage_actions_and_facts(
    verified_facts: Mapping[str, str], extra_facts: Mapping[str, str], *, english: bool
) -> tuple[str, str]:
    """Split executed stage actions from generic prior facts so BEFORE/AFTER mutations stay explicit."""
    exec_actions = str(extra_facts.get("executed_actions") or "").strip()
    has_base = str(extra_facts.get("has_pre_stage_baseline") or "").strip().lower() == "true"
    same_frame = str(extra_facts.get("before_after_identical") or "").strip().lower() == "true"
    act_lines: list[str] = []
    if exec_actions:
        hdr = "Executed actions in this stage:" if english else "本阶段实际执行动作："
        act_lines.append(f"{hdr}\n{exec_actions}")
    if same_frame:
        act_lines.append(
            "Note: pre-stage BEFORE frame and post-stage AFTER frame are byte-identical (no visual diff)."
            if english else "提示：本阶段 BEFORE 初态帧与 AFTER 终态帧字节完全一致（画面无可见变化）。"
        )
    elif has_base and exec_actions:
        act_lines.append(
            "Compare BEFORE (initial pre-stage state) vs AFTER (settled state) when verifying relative changes."
            if english else "核验相对变更时请严格对照 BEFORE（操作前初态帧）与 AFTER（终态帧）。"
        )
    actions_block = ("\n" + "\n".join(act_lines)) if act_lines else ""
    filtered_extra = {
        k: v for k, v in extra_facts.items()
        if k not in ("executed_actions", "has_pre_stage_baseline", "before_after_identical")
    }
    facts = {**verified_facts, **filtered_extra}
    facts_block = (
        (f"\n{'Prior recorded facts (for cross-step matching):' if english else '前序已记录事实（供跨步数值/单号对照）：'}\n" + "\n".join(f"- {k}: {v}" for k, v in list(facts.items())[-12:]))
        if facts else ""
    )
    return actions_block, facts_block


def build_stage_audit_prompt(
    *, stage_index: int, action: str, assert_spec: str, clean_subs: list[str], sub_acts: list[str],
    sub_assertion_anchors: list[int] | None, selected_tl: list[dict[str, Any]], stage_labels: list[str] | None,
    eff_ctx_len: int, n_ref_kept: int, global_prefix: str, actions_block: str, facts_block: str,
    ledger_block: str, is_multi: bool, en: bool,
) -> tuple[str, int, bool, int | None, int | None, bool, list[int]]:
    """Build multi-assert or single-assert prompt text and Tier-1/2 token budget parameters."""
    def _anchor_tag(anc: int) -> str:
        if anc <= 0:
            return ""
        sa = f" ({sub_acts[anc - 1][:24]})" if (en and 1 <= anc <= len(sub_acts)) else (f"（{sub_acts[anc - 1][:24]}）" if 1 <= anc <= len(sub_acts) else "")
        return f" [after sub-step {anc}{sa}]" if en else f" [对应子步 {anc}{sa}]"

    anchors_valid = (
        list(sub_assertion_anchors) if (is_multi and sub_assertion_anchors and len(sub_assertion_anchors) == len(clean_subs)) else []
    )
    sub_acts_block = (
        (f"{'Sub-action order:' if en else '本阶段子步骤顺序：'}\n" + "\n".join(f"{i + 1}. {sa}" for i, sa in enumerate(sub_acts)) + "\n")
        if (sub_acts if is_multi else len(sub_acts) >= 2) else ""
    )
    if is_multi:
        ref_note = (
            (f" (first {n_ref_kept} `[Frame REF_S...]` are prior ledger refs; stage frames stay `F1..F{len(selected_tl)}`)" if en else f"（前 {n_ref_kept} 张 `[截图 REF_S...]` 为前序阶段账本参考帧，本阶段帧号仍以 `F1..F{len(selected_tl)}` 为准）")
            if n_ref_kept else ""
        )
        assert_lines = "\n".join(
            f"A{i + 1}{_anchor_tag(anchors_valid[i] if i < len(anchors_valid) else 0)}: {a}"
            for i, a in enumerate(clean_subs)
        )
        base_prompt = (
            f"{global_prefix}Stage S{stage_index}\nSummary: {action}\n{sub_acts_block}"
            f"Keyframes ({len(selected_tl)} chronological frames{ref_note}): "
            f"{', '.join(stage_labels or ())}\nAssertions ({len(clean_subs)} items):\n{assert_lines}{actions_block}{facts_block}{ledger_block}"
            if en else
            f"{global_prefix}长任务阶段 S{stage_index}\n阶段概要：{action}\n{sub_acts_block}"
            f"关键帧序列（按时间顺序共 {len(selected_tl)} 张，每张图上方均已标明 `[截图 Fi(...)]`{ref_note}）："
            f"{', '.join(stage_labels or ())}\n待核验断言清单（共 {len(clean_subs)} 条）：\n{assert_lines}{actions_block}{facts_block}{ledger_block}"
        )
        t1_tok: int | None = min(6144, max(4096, 1536 + 260 * len(clean_subs)))
        t2_tok: int | None = min(8192, max(6144, 2048 + 320 * len(clean_subs)))
        return base_prompt, len(clean_subs), True, t1_tok, t2_tok, True, anchors_valid
    frames_line = (
        (f"Keyframes ({len(selected_tl)} chronological frames; last is settled final frame): {', '.join(stage_labels or ())}" if en else f"关键帧序列（按时间顺序共 {len(selected_tl)} 张，最后一张为本步稳定后终态帧）：{', '.join(stage_labels or ())}")
        if selected_tl else (f"{eff_ctx_len + 1} screenshot(s) attached; last is settled final frame." if en else f"共附 {eff_ctx_len + 1} 张截图，最后一张为本步稳定后终态帧。")
    )
    sa_sec = f"\n{sub_acts_block.rstrip()}" if sub_acts_block else ""
    anc0 = sub_assertion_anchors[0] if sub_assertion_anchors else 0
    base_prompt = (
        f"{global_prefix}Stage S{stage_index}\nAction: {action}{sa_sec}\nAssertion{_anchor_tag(anc0)}: {assert_spec}{actions_block}{facts_block}{ledger_block}\n{frames_line}"
        if en else
        f"{global_prefix}步骤 S{stage_index}\n操作动作：{action}{sa_sec}\n断言要求{_anchor_tag(anc0)}：{assert_spec}{actions_block}{facts_block}{ledger_block}\n{frames_line}"
    )
    return base_prompt, 0, False, None, None, (eff_ctx_len + 1) >= 4, anchors_valid


def record_audit_ledger_extracts(
    ledger: Any,
    raw_ext: Any,
    *,
    stage_index: int,
    observed_frames: Sequence[tuple[int, str, ScreenFrame | None]],
    out_kps: Sequence[Mapping[str, Any]],
    frame_paths: Sequence[str],
    settled_frame: ScreenFrame,
    stage_verified: bool,
) -> None:
    """Resolve non-blank frame references and persist model-extracted ledger entries."""
    from . import cross_stage_ledger as _csl

    usable_frames: list[tuple[int, str, ScreenFrame | None]] = []
    for idx, fp, fr in observed_frames:
        path = str(fp or "").strip()
        if path and (fr is None or not is_blank_observed_frame(fr)):
            usable_frames.append((int(idx), path, fr))
    fallback_fp = frame_paths[-1] if frame_paths else (settled_frame.saved_path or f"frames/ckpt_S{stage_index:02d}.jpg")
    default_fp, default_fr = pick_ledger_frame_path(usable_frames, out_kps, None, fallback_fp)
    default_fp, default_fr = (default_fp or fallback_fp), (default_fr if default_fr is not None else settled_frame)
    for it in _csl.parse_ledger_extracts(raw_ext):
        raw_fi = it.get("frame_index")
        fi = raw_fi if isinstance(raw_fi, int) and not isinstance(raw_fi, bool) else None
        fp, fr = pick_ledger_frame_path(usable_frames, out_kps, fi, default_fp) if fi is not None else (default_fp, default_fr)
        ledger.record(
            it["key"], it["value"], stage_index=stage_index, frame_path=fp or default_fp,
            source="model_visual", frame=fr if fr is not None else default_fr,
            verified=fact_verified_by_key_points(it, out_kps, stage_verified=stage_verified),
        )

