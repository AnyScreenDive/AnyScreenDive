"""Stage-boundary forensics fence: synchronous memory freeze, cancellable supplement, failure-only promotion."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

_MAX_ERR_ITEMS = 20
_SUMMARY_ERR_ITEMS = 10


def _now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _copy_json_safe(val: Any) -> Any:
    try:
        return copy.deepcopy(val)
    except Exception:
        return json.loads(json.dumps(val, default=str))


def _superseded() -> dict[str, Any]:
    return {"status": "partial", "reason": "superseded_by_next_stage", "sampled_at": _now_iso()}


def _freeze_web_state(device: Any) -> dict[str, Any]:
    cookie_warnings = [str(w)[:240] for w in list(getattr(device, "cookie_warnings", ()) or ())[-_MAX_ERR_ITEMS:]]
    console_errors = [str(e)[:240] for e in list(getattr(device, "console_errors", ()) or ())[-_MAX_ERR_ITEMS:]]
    uncaught_src = getattr(device, "_uncaught_exceptions", None) or getattr(device, "uncaught_exceptions", ()) or ()
    uncaught = [str(e)[:240] for e in list(uncaught_src)[-_MAX_ERR_ITEMS:]]
    failed_src = getattr(device, "_failed_requests", None) or getattr(device, "failed_requests", ()) or ()
    failed_requests = [
        _copy_json_safe(dict(x)) if isinstance(x, Mapping) else {"error": str(x)[:200]}
        for x in list(failed_src)[-_MAX_ERR_ITEMS:]
    ]
    mock_summary: dict[str, Any] = {}
    if (mt := getattr(device, "mock_tracker", None)) is not None and callable(getattr(mt, "summary", None)):
        with contextlib.suppress(Exception):
            if isinstance(raw_ms := mt.summary(), Mapping):
                mock_summary = _copy_json_safe(dict(raw_ms))
    http_errors: list[dict[str, Any]] = []
    if isinstance(raw_he := getattr(device, "http_errors", None), list):
        http_errors = [_copy_json_safe(x) for x in raw_he[-_MAX_ERR_ITEMS:]]
    return {
        "cookie_warnings": cookie_warnings,
        "mock_summary": mock_summary,
        "console_errors": console_errors,
        "http_errors": http_errors,
        "failed_requests": failed_requests,
        "uncaught_exceptions": uncaught,
    }


def _freeze_device_state(device: Any, run_context: Mapping[str, Any] | None) -> dict[str, Any]:
    ctx = _copy_json_safe(dict(run_context or {}))
    out: dict[str, Any] = {"run_context": ctx}
    if pkg := str(getattr(device, "package_name", "") or "").strip():
        out["package_name"] = pkg
    return out


@dataclass
class FrozenStageSnapshot:
    run_id: str
    stage_index: int
    target_id: str
    target_generation: int
    captured_at: str
    mutation_seq_at_freeze: int
    platform: str
    serial: str
    current_url: str = ""
    web: dict[str, Any] = field(default_factory=dict)
    mobile: dict[str, Any] = field(default_factory=dict)
    supplement: dict[str, Any] | None = None

    def to_payload(self) -> dict[str, Any]:
        return {
            "run_id": self.run_id,
            "stage_index": self.stage_index,
            "target_id": self.target_id,
            "target_generation": self.target_generation,
            "captured_at": self.captured_at,
            "mutation_seq_at_freeze": self.mutation_seq_at_freeze,
            "platform": self.platform,
            "serial": self.serial,
            "current_url": self.current_url,
            "web": self.web,
            "mobile": self.mobile,
            "supplement": self.supplement,
        }

    def to_summary(self, rel_path: str) -> dict[str, Any]:
        supp = self.supplement if isinstance(self.supplement, Mapping) else {}
        summary: dict[str, Any] = {
            "path": rel_path,
            "stage_index": self.stage_index,
            "target_id": self.target_id,
            "target_generation": self.target_generation,
            "captured_at": self.captured_at,
            "platform": self.platform,
            "current_url": self.current_url[:240],
            "cookie_warnings": list(self.web.get("cookie_warnings") or ())[:_SUMMARY_ERR_ITEMS],
            "mock_summary": _copy_json_safe(self.web.get("mock_summary") or {}),
            "console_errors": list(self.web.get("console_errors") or ())[:_SUMMARY_ERR_ITEMS],
            "http_errors": list(self.web.get("http_errors") or ())[:_SUMMARY_ERR_ITEMS],
            "supplement_status": str(supp.get("status") or "none"),
        }
        if reason := str(supp.get("reason") or "").strip():
            summary["supplement_reason"] = reason
        return summary


class StageForensicsManager:
    """Manages synchronous boundary snapshots, cancellable supplements, and failure-only disk promotion."""

    def __init__(self, *, run_id: str, platform: str, serial: str = "") -> None:
        self.run_id = run_id
        self.platform = platform
        self.serial = serial
        self.stage_mutation_seq: int = 0
        self._snapshots: dict[int, FrozenStageSnapshot] = {}
        self._supplement_tasks: dict[int, asyncio.Task[None]] = {}
        self._supplement_budgets: dict[int, float] = {}

    def has_snapshot(self, stage_index: int) -> bool:
        return int(stage_index) in self._snapshots

    def get_snapshot(self, stage_index: int) -> FrozenStageSnapshot | None:
        return self._snapshots.get(int(stage_index))

    def notify_stage_mutation(self) -> int:
        self.stage_mutation_seq += 1
        for si, task in list(self._supplement_tasks.items()):
            if not task.done():
                snap = self._snapshots.get(si)
                if snap is not None and snap.supplement is None:
                    snap.supplement = _superseded()
                task.cancel()
        return self.stage_mutation_seq

    def freeze_stage_boundary(
        self,
        stage_index: int,
        device: Any,
        *,
        run_context: Mapping[str, Any] | None = None,
        current_url: str = "",
    ) -> FrozenStageSnapshot:
        si = int(stage_index)
        snap = FrozenStageSnapshot(
            run_id=self.run_id,
            stage_index=si,
            target_id=str(getattr(device, "active_target_id", "") or ""),
            target_generation=int(getattr(device, "active_target_generation", 0) or 0),
            captured_at=_now_iso(),
            mutation_seq_at_freeze=self.stage_mutation_seq,
            platform=self.platform,
            serial=self.serial,
            current_url=str(current_url or getattr(device, "current_url", "") or "").strip(),
            web=_freeze_web_state(device) if self.platform == "web" else {},
            mobile={} if self.platform == "web" else _freeze_device_state(device, run_context),
        )
        self._snapshots[si] = snap
        return snap

    def start_out_of_band_supplement(
        self,
        stage_index: int,
        device: Any,
        *,
        budget_s: float = 1.2,
    ) -> asyncio.Task[None] | None:
        si = int(stage_index)
        if (snap := self._snapshots.get(si)) is None:
            return None
        diag_fn = getattr(device, "diagnose_page_health", None)
        if not callable(diag_fn):
            snap.supplement = {"status": "skipped", "reason": "not_applicable", "sampled_at": _now_iso()}
            return None
        if (old := self._supplement_tasks.pop(si, None)) is not None and not old.done():
            old.cancel()
        self._supplement_budgets[si] = float(budget_s)
        seq_before = self.stage_mutation_seq

        async def _collect() -> None:
            try:
                res = await asyncio.wait_for(diag_fn(), timeout=budget_s)
                snap.supplement = _superseded() if self.stage_mutation_seq != seq_before else {
                    "status": "ok",
                    "data": _copy_json_safe(res),
                    "sampled_at": _now_iso(),
                }
            except asyncio.CancelledError:
                if snap.supplement is None:
                    snap.supplement = _superseded()
            except Exception as exc:
                snap.supplement = _superseded() if self.stage_mutation_seq != seq_before else {
                    "status": "partial",
                    "reason": str(exc)[:160] or "supplement_error",
                    "sampled_at": _now_iso(),
                }
            finally:
                if self._supplement_tasks.get(si) is asyncio.current_task():
                    self._supplement_tasks.pop(si, None)

        task = asyncio.create_task(_collect(), name=f"skydive-forensics-supp-s{si}")
        self._supplement_tasks[si] = task
        return task

    async def promote_stage_forensics(self, stage_index: int, out_dir: Path | str) -> dict[str, Any] | None:
        si = int(stage_index)
        if (snap := self._snapshots.get(si)) is None:
            return None
        task = self._supplement_tasks.get(si)
        if task is not None and not task.done():
            if self.stage_mutation_seq == snap.mutation_seq_at_freeze:
                with contextlib.suppress(TimeoutError, asyncio.CancelledError, Exception):
                    await asyncio.wait_for(task, timeout=self._supplement_budgets.get(si, 1.2) + 0.25)
            else:
                if snap.supplement is None:
                    snap.supplement = _superseded()
                task.cancel()
        rel = "forensics/setup.json" if si == 0 else f"forensics/stage_{si}.json"
        target = Path(out_dir) / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(snap.to_payload(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return snap.to_summary(rel)

    async def aclose(self) -> None:
        tasks = list(self._supplement_tasks.values())
        self._supplement_tasks.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            with contextlib.suppress(Exception):
                await asyncio.gather(*tasks, return_exceptions=True)
