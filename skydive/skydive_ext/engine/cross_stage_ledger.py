"""Model-extracted `CrossStageLedger` for cross-page numeric/ID reconciliation (zero regex)."""

from __future__ import annotations

import contextlib
import html
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from skydive_agent.types import ScreenFrame

from skydive_ext.devices.h264_decoder import parse_jpeg_dimensions

from .roi_review import (
    _merge_evidence_items,
    _prefix_rel_evidence_path,
    merge_roi_crops,
    remap_roi_crops,
)

LedgerSource = Literal["model_visual", "tool"]
MAX_PRIOR_REF_FRAMES, MAX_CACHED_REF_FRAMES = 2, 16


@dataclass(frozen=True)
class CrossStageLedgerEntry:
    key: str
    value: str
    stage_index: int
    frame_path: str = ""
    source: LedgerSource = "model_visual"
    verified: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key, "value": self.value, "stageIndex": int(self.stage_index),
            "framePath": self.frame_path, "source": self.source, "verified": bool(self.verified),
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CrossStageLedgerEntry | None:
        if not isinstance(raw, dict):
            return None
        key, vr = str(raw.get("key") or "").strip(), raw.get("value")
        if not key or vr is None or isinstance(vr, bool) or not (val := str(vr).strip()):
            return None
        rst = raw.get("stageIndex") if "stageIndex" in raw else raw.get("stage_index")
        try:
            st = int(rst) if rst is not None and not isinstance(rst, bool) else 0
        except (TypeError, ValueError):
            st = 0
        fp = str(raw.get("framePath") if "framePath" in raw else raw.get("frame_path") or "").strip()
        src: LedgerSource = "tool" if str(raw.get("source") or "model_visual").strip().lower() == "tool" else "model_visual"
        verified = bool(raw.get("verified")) if "verified" in raw else False
        return cls(key[:80], val[:256], st, fp, src, verified)


def parse_ledger_extracts(raw: Any, *, max_items: int = 12) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or max_items <= 0:
        return []
    out, seen = [], set()
    for it in raw:
        if len(out) >= max_items:
            break
        if isinstance(it, dict) and (k := str(it.get("key") or "").strip()[:80]) and (v := it.get("value")) is not None and not isinstance(v, bool) and (val := str(v).strip()[:256]) and (k, val) not in seen:
            seen.add((k, val))
            item: dict[str, Any] = {"key": k, "value": val}
            raw_fi = it.get("frame_index") if "frame_index" in it else it.get("frameIndex")
            if isinstance(raw_fi, int) and not isinstance(raw_fi, bool):
                item["frame_index"] = raw_fi
            elif isinstance(fis := it.get("frame_indices") if "frame_indices" in it else it.get("frameIndices"), list):
                ints = [x for x in fis if isinstance(x, int) and not isinstance(x, bool)]
                if ints:
                    item["frame_index"] = ints[-1]
            out.append(item)
    return out


class CrossStageLedger:
    def __init__(self, *, run_dir: str | Path | None = None) -> None:
        self._lock, self._run_dir = threading.Lock(), Path(run_dir) if run_dir is not None else None
        self._entries: list[CrossStageLedgerEntry] = []
        self._seen: set[tuple[str, str, int, str]] = set()
        self._ref_frames: dict[str, ScreenFrame] = {}

    def set_run_dir(self, run_dir: str | Path | None) -> None:
        with self._lock:
            self._run_dir = Path(run_dir) if run_dir is not None else None

    def record(
        self, key: str, value: str, *, stage_index: int, frame_path: str = "",
        source: LedgerSource = "model_visual", frame: ScreenFrame | None = None, verified: bool = False,
    ) -> CrossStageLedgerEntry | None:
        k, v, fp = str(key or "").strip()[:80], str(value or "").strip()[:256], str(frame_path or "").strip()
        if not k or not v:
            return None
        src: LedgerSource = "tool" if source == "tool" else "model_visual"
        dkey, entry = (k, v, int(stage_index), src), CrossStageLedgerEntry(k, v, int(stage_index), fp, src, bool(verified))
        with self._lock:
            if dkey in self._seen:
                if frame is not None and fp and fp not in self._ref_frames and getattr(frame, "jpeg_bytes", None):
                    self._ref_frames[fp] = frame
                if verified:
                    for i, prev in enumerate(self._entries):
                        if (prev.key, prev.value, prev.stage_index, prev.source) == dkey and not prev.verified:
                            self._entries[i] = CrossStageLedgerEntry(
                                prev.key, prev.value, prev.stage_index, prev.frame_path or fp, prev.source, True
                            )
                            return self._entries[i]
                return None
            self._seen.add(dkey)
            self._entries.append(entry)
            if frame is not None and fp and getattr(frame, "jpeg_bytes", None):
                self._ref_frames[fp] = frame
                while len(self._ref_frames) > MAX_CACHED_REF_FRAMES:
                    self._ref_frames.pop(next(iter(self._ref_frames)), None)
        return entry

    def mark_stage_verification(self, stage_index: int, verified: bool) -> None:
        with self._lock:
            for i, prev in enumerate(self._entries):
                if prev.stage_index == int(stage_index) and prev.verified != bool(verified):
                    self._entries[i] = CrossStageLedgerEntry(
                        prev.key, prev.value, prev.stage_index, prev.frame_path, prev.source, bool(verified)
                    )

    def record_model_extracts(
        self, raw_extracts: Any, *, stage_index: int, frame_path: str = "", frame: ScreenFrame | None = None,
        verified: bool = False,
    ) -> list[CrossStageLedgerEntry]:
        return [
            e for it in parse_ledger_extracts(raw_extracts)
            if (e := self.record(
                it["key"], it["value"], stage_index=stage_index, frame_path=frame_path,
                source="model_visual", frame=frame, verified=verified,
            )) is not None
        ]

    def record_tool_output(
        self, _tool_name: str, data: dict[str, Any] | None, *, stage_index: int, frame_path: str = "",
        verified: bool = False,
    ) -> list[CrossStageLedgerEntry]:
        if not isinstance(data, dict):
            return []
        added: list[CrossStageLedgerEntry] = []
        raw_list = data.get("ledger_entries") if "ledger_entries" in data else data.get("ledgerEntries")
        for it in raw_list if isinstance(raw_list, list) else ():
            if isinstance(it, dict) and (k := str(it.get("key") or "").strip()) and (v := it.get("value")) is not None and not isinstance(v, bool):
                fp = str(it.get("framePath") or it.get("frame_path") or frame_path or "").strip()
                if (e := self.record(k, str(v), stage_index=stage_index, frame_path=fp, source="tool", verified=verified)) is not None:
                    added.append(e)
        if isinstance(raw_map := data.get("ledger"), dict):
            added.extend(
                e for k, v in raw_map.items()
                if v is not None and not isinstance(v, (bool, dict, list))
                and (e := self.record(str(k), str(v), stage_index=stage_index, frame_path=frame_path, source="tool", verified=verified)) is not None
            )
        return added

    def entries(self) -> list[CrossStageLedgerEntry]:
        with self._lock:
            return list(self._entries)

    def entries_before(self, stage_index: int) -> list[CrossStageLedgerEntry]:
        return [e for e in self.entries() if e.stage_index < stage_index]

    def entries_for_stage(self, stage_index: int) -> list[CrossStageLedgerEntry]:
        return [e for e in self.entries() if e.stage_index == stage_index]

    def to_list(self) -> list[dict[str, Any]]:
        return [e.to_dict() for e in self.entries()]

    def select_reference_frames(self, stage_index: int, *, max_frames: int = MAX_PRIOR_REF_FRAMES, english: bool = False) -> list[tuple[str, ScreenFrame, str]]:
        if max_frames <= 0 or not (prior := self.entries_before(stage_index)):
            return []
        grouped: dict[str, tuple[int, list[str]]] = {}
        for e in prior:
            if e.frame_path and e.key not in (keys := grouped.setdefault(e.frame_path, (e.stage_index, []))[1]):
                keys.append(e.key)
        selected: list[tuple[str, ScreenFrame, str]] = []
        for fp in reversed(list(grouped)):
            if len(selected) >= max_frames:
                break
            with self._lock:
                frame = self._ref_frames.get(fp)
            if frame is None and self._run_dir is not None and (cand := self._run_dir / fp).is_file():
                with contextlib.suppress(Exception):
                    if (raw := cand.read_bytes()) and (dims := parse_jpeg_dimensions(raw)) is not None:
                        frame = ScreenFrame(jpeg_bytes=raw, width=dims[0], height=dims[1], seq=0, ts=time.time(), mime_type="image/jpeg", saved_path=fp)
            if frame is not None:
                lbl = "prior ref" if english else "前序参考帧"
                selected.append((fp, frame, f"REF_S{grouped[fp][0]:02d} ({lbl} · {', '.join(grouped[fp][1][:3])})"))
        selected.reverse()
        return selected

    def format_prompt_block(self, stage_index: int, *, max_entries: int = 20, english: bool = False) -> str:
        prior = self.entries_before(stage_index)[-max_entries:]
        if english:
            lines = [
                "Prior CrossStageLedger entries (for exact cross-page ID/amount matching):",
                *(f"- [S{e.stage_index:02d} · {e.source}{' · ' + e.frame_path if e.frame_path else ''}] {e.key} = {e.value}" for e in prior),
            ] if prior else []
            lines.append('Ledger hint: if this stage asks to record/note a value or displays key order IDs, codes, amounts, balances, or limits needed later, you MUST include `"ledger_extracts": [{"key": "field_name", "value": "exact_value"}]` in JSON.')
            return "\n" + "\n".join(lines)
        lines = [
            "前序跨页账本（CrossStageLedger，供跨页单号/金额/限额精确核对）：",
            *(f"- [S{e.stage_index:02d} · {e.source}{' · ' + e.frame_path if e.frame_path else ''}] {e.key} = {e.value}" for e in prior),
        ] if prior else []
        lines.append('跨页账本摘录提示：若本阶段要求记录/记住某个数值，或画面包含可供后续页面对账的关键订单号、编号、精确金额、余额或限额，必须在 JSON 中附带 `"ledger_extracts": [{"key": "字段名", "value": "原始完整值"}]`。')
        return "\n" + "\n".join(lines)


def prepare_ledger_prompt_and_refs(
    ledger: CrossStageLedger | None, stage_index: int, *, max_ref_frames: int = MAX_PRIOR_REF_FRAMES, english: bool = False
) -> tuple[str, list[ScreenFrame], list[str]]:
    if ledger is None:
        return "", [], []
    refs = ledger.select_reference_frames(stage_index, max_frames=max_ref_frames, english=english)
    return ledger.format_prompt_block(stage_index, english=english), [r[1] for r in refs], [r[2] for r in refs]


def collect_ledger_entries_from_run(run_summary: dict[str, Any] | None, audits_by_stage: dict[int, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    merged = merge_ledger_entries([], run_summary.get("cross_stage_ledger")) if isinstance(run_summary, dict) else []
    for s in sorted(audits_by_stage or ()):
        if isinstance(aud := (audits_by_stage or {})[s], dict):
            merged = merge_ledger_entries(merged, aud.get("cross_stage_ledger"))
    return merged


def format_ledger_digest_lines(entries: Sequence[dict[str, Any]], *, max_items: int = 16) -> list[str]:
    return [
        f"L{i} | S{p.stage_index:02d} | {p.source} | {p.key}={p.value}{f' | frame={p.frame_path}' if p.frame_path else ''}"
        for i, raw in enumerate(entries[:max_items], start=1)
        if isinstance(raw, dict) and (p := CrossStageLedgerEntry.from_dict(raw)) is not None
    ]


def render_ledger_html(entries: Sequence[dict[str, Any]], *, asset_prefix: str = ".") -> str:
    items = [e for raw in entries if isinstance(raw, dict) and (e := CrossStageLedgerEntry.from_dict(raw)) is not None]
    if not items:
        return ""
    pref, rows = asset_prefix.rstrip("/"), []
    for it in items:
        rel = it.frame_path.lstrip("/")
        low = "".join(ch for ch in rel if ord(ch) > 0x20).lower()
        safe_rel = "" if low.startswith(("javascript:", "data:", "vbscript:")) else rel
        url = f"{pref}/{safe_rel}" if pref and pref != "." else f"./{safe_rel}"
        fcell = f'<a href="{html.escape(url, quote=True)}" target="_blank" rel="noopener">{html.escape(safe_rel, quote=True)}</a>' if safe_rel else "—"
        rows.append(
            f'<tr><td class="tnum">S{it.stage_index:02d}</td><td><b>{html.escape(it.key, quote=True)}</b></td>'
            f'<td class="tnum" style="font-family:ui-monospace,monospace;">{html.escape(it.value, quote=True)}</td>'
            f'<td>{"模型视觉" if it.source == "model_visual" else "工具输出"}</td><td>{fcell}</td></tr>'
        )
    return (
        f'<details class="forensics-box ledger-panel" style="margin:8px 16px 0;border-radius:10px;padding:6px 10px;">'
        f'<summary style="cursor:pointer;font-size:12px;font-weight:650;">跨页账本核对（{len(items)} 条记录）</summary>'
        '<div style="overflow-x:auto;padding-top:6px;"><table style="width:100%;border-collapse:collapse;font-size:12px;text-align:left;">'
        f'<thead><tr><th>阶段</th><th>字段</th><th>记录值</th><th>来源</th><th>参考帧</th></tr></thead><tbody>{"".join(rows)}</tbody></table></div></details>'
    )


def merge_ledger_entries(existing: Any, incoming: Any) -> list[dict[str, Any]]:
    return _merge_evidence_items(
        existing, incoming,
        lambda raw: (((d["stageIndex"], d["key"], d["value"], d["source"]), d) if (p := CrossStageLedgerEntry.from_dict(raw)) is not None and (d := p.to_dict()) else None),
        ("framePath", "verified"),
    )


def remap_ledger_entries(raw_items: Any, *, rel_prefix: str = "", stage_offset: int = 0) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    return merge_ledger_entries([], [
        CrossStageLedgerEntry(
            p.key, p.value, (p.stage_index + int(stage_offset)) if p.stage_index > 0 else 0,
            _prefix_rel_evidence_path(p.frame_path, rel_prefix), p.source, p.verified,
        ).to_dict()
        for raw in raw_items if isinstance(raw, dict) and (p := CrossStageLedgerEntry.from_dict(raw)) is not None
    ])


def merge_segment_evidence_into_summary(
    primary_summary: dict[str, Any], seg_summary: dict[str, Any] | None, segment_stage_records: Sequence[dict[str, Any]],
    *, rel_prefix: str, stage_offset: int,
) -> None:
    m_roi = merge_roi_crops([], primary_summary.get("roi_crops"))
    m_led = merge_ledger_entries([], primary_summary.get("cross_stage_ledger"))
    sources = [(primary_summary, "", 0), *([(seg_summary, rel_prefix, stage_offset)] if isinstance(seg_summary, dict) else [])]
    for src, rp, off in sources:
        if rp or off:
            m_roi = merge_roi_crops(m_roi, remap_roi_crops(src.get("roi_crops"), rel_prefix=rp, stage_offset=off))
            m_led = merge_ledger_entries(m_led, remap_ledger_entries(src.get("cross_stage_ledger"), rel_prefix=rp, stage_offset=off))
        for st in src.get("stages") or ():
            if isinstance(st, dict) and isinstance(aud := st.get("audit"), dict):
                si = st.get("stage_index") if isinstance(st.get("stage_index"), int) else None
                gi = (si + off) if (si and si > 0) else None
                m_roi = merge_roi_crops(m_roi, remap_roi_crops(aud.get("roi_crops"), rel_prefix=rp, stage_offset=off, default_stage_index=gi))
                m_led = merge_ledger_entries(m_led, remap_ledger_entries(aud.get("cross_stage_ledger"), rel_prefix=rp, stage_offset=off) if (rp or off) else aud.get("cross_stage_ledger"))
    for rec in segment_stage_records:
        if isinstance(rec, dict) and isinstance(aud := rec.get("audit"), dict):
            m_roi = merge_roi_crops(m_roi, aud.get("roi_crops"))
            m_led = merge_ledger_entries(m_led, aud.get("cross_stage_ledger"))
    if m_roi:
        primary_summary["roi_crops"] = m_roi
    if m_led:
        primary_summary["cross_stage_ledger"] = m_led
