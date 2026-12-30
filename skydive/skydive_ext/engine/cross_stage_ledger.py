"""Model-driven cross-stage visual and tool ledger for multi-stage assertions."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from skydive_agent.types import ScreenFrame

LedgerSource = Literal["model_visual", "tool"]
MAX_CACHED_REF_FRAMES = 8


@dataclass(frozen=True)
class CrossStageLedgerEntry:
    key: str
    value: str
    stage_index: int
    frame_path: str = ""
    source: LedgerSource = "model_visual"

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "value": self.value,
            "stageIndex": self.stage_index,
            "framePath": self.frame_path,
            "source": self.source,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CrossStageLedgerEntry | None:
        key = str(raw.get("key") or "").strip()
        val_raw = raw.get("value")
        if not key or val_raw is None or isinstance(val_raw, bool):
            return None
        val = str(val_raw).strip()
        if not val:
            return None
        rst = raw.get("stageIndex") if "stageIndex" in raw else raw.get("stage_index")
        try:
            st = int(rst) if rst is not None and not isinstance(rst, bool) else 0
        except (TypeError, ValueError):
            st = 0
        fp = str(raw.get("framePath") if "framePath" in raw else raw.get("frame_path") or "").strip()
        src: LedgerSource = "tool" if str(raw.get("source") or "model_visual").strip().lower() == "tool" else "model_visual"
        return cls(key[:80], val[:256], st, fp, src)


def parse_ledger_extracts(raw: Any, *, max_items: int = 12) -> list[dict[str, str]]:
    if not isinstance(raw, list) or max_items <= 0:
        return []
    out: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for it in raw:
        if len(out) >= max_items:
            break
        if (
            isinstance(it, dict)
            and (k := str(it.get("key") or "").strip()[:80])
            and (v := it.get("value")) is not None
            and not isinstance(v, bool)
            and (val := str(v).strip()[:256])
            and (k, val) not in seen
        ):
            seen.add((k, val))
            out.append({"key": k, "value": val})
    return out


class CrossStageLedger:
    def __init__(self, *, run_dir: str | Path | None = None) -> None:
        self._lock = threading.Lock()
        self._run_dir = Path(run_dir) if run_dir is not None else None
        self._entries: list[CrossStageLedgerEntry] = []
        self._seen: set[tuple[str, str, int, str]] = set()
        self._ref_frames: dict[str, ScreenFrame] = {}

    def set_run_dir(self, run_dir: str | Path | None) -> None:
        with self._lock:
            self._run_dir = Path(run_dir) if run_dir is not None else None

    def record(
        self,
        key: str,
        value: str,
        *,
        stage_index: int,
        frame_path: str = "",
        source: LedgerSource = "model_visual",
        frame: ScreenFrame | None = None,
    ) -> CrossStageLedgerEntry | None:
        k, v, fp = str(key or "").strip()[:80], str(value or "").strip()[:256], str(frame_path or "").strip()
        if not k or not v:
            return None
        src: LedgerSource = "tool" if source == "tool" else "model_visual"
        dkey = (k, v, int(stage_index), src)
        entry = CrossStageLedgerEntry(k, v, int(stage_index), fp, src)
        with self._lock:
            if dkey in self._seen:
                if frame is not None and fp and fp not in self._ref_frames and getattr(frame, "jpeg_bytes", None):
                    self._ref_frames[fp] = frame
                return None
            self._seen.add(dkey)
            self._entries.append(entry)
            if frame is not None and fp and getattr(frame, "jpeg_bytes", None):
                self._ref_frames[fp] = frame
                while len(self._ref_frames) > MAX_CACHED_REF_FRAMES:
                    self._ref_frames.pop(next(iter(self._ref_frames)), None)
        return entry

    def record_model_extracts(
        self,
        raw_extracts: Any,
        *,
        stage_index: int,
        frame_path: str = "",
        frame: ScreenFrame | None = None,
    ) -> list[CrossStageLedgerEntry]:
        return [
            e
            for it in parse_ledger_extracts(raw_extracts)
            if (e := self.record(it["key"], it["value"], stage_index=stage_index, frame_path=frame_path, source="model_visual", frame=frame)) is not None
        ]

    def record_tool_output(
        self,
        _tool_name: str,
        data: dict[str, Any] | None,
        *,
        stage_index: int,
        frame_path: str = "",
    ) -> list[CrossStageLedgerEntry]:
        if not isinstance(data, dict):
            return []
        added: list[CrossStageLedgerEntry] = []
        raw_list = data.get("ledger_entries") if "ledger_entries" in data else data.get("ledgerEntries")
        for it in raw_list if isinstance(raw_list, list) else ():
            if isinstance(it, dict) and (k := str(it.get("key") or "").strip()) and (v := it.get("value")) is not None and not isinstance(v, bool):
                fp = str(it.get("framePath") or it.get("frame_path") or frame_path or "").strip()
                if (e := self.record(k, str(v), stage_index=stage_index, frame_path=fp, source="tool")) is not None:
                    added.append(e)
        if isinstance(raw_map := data.get("ledger"), dict):
            for k, v in raw_map.items():
                if v is not None and not isinstance(v, bool | dict | list) and (e := self.record(str(k), str(v), stage_index=stage_index, frame_path=frame_path, source="tool")) is not None:
                    added.append(e)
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

    def format_prompt_block(self, *, before_stage: int | None = None) -> str:
        items = self.entries() if before_stage is None else self.entries_before(before_stage)
        if not items:
            return ""
        lines = [f"- [S{e.stage_index}/{e.source}] {e.key} = {e.value}" for e in items[-24:]]
        return "[Cross-Stage Ledger]\n" + "\n".join(lines)
