"""Stage-boundary forensics fence: <=50ms synchronous memory freeze, cancellable supplement, failure-only promotion."""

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

from skydive_ext.engine.credentials import redact_value

_MAX_ERR_ITEMS = 20
_SUMMARY_ERR_ITEMS = 10


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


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
    failed_requests = [_copy_json_safe(dict(x)) if isinstance(x, Mapping) else {"error": str(x)[:200]} for x in list(failed_src)[-_MAX_ERR_ITEMS:]]
    mock_summary: dict[str, Any] = {}
    if (mt := getattr(device, "mock_tracker", None)) is not None and callable(getattr(mt, "summary", None)):
        with contextlib.suppress(Exception):
            if isinstance(raw_ms := mt.summary(), Mapping):
                mock_summary = _copy_json_safe(dict(raw_ms))
    http_errors: list[dict[str, Any]] = []
    if (nl := getattr(device, "network_log", None)) is not None and callable(getattr(nl, "query", None)):
        with contextlib.suppress(Exception):
            recs = [r for r in nl.query() if int(getattr(r, "status", 0) or 0) >= 400][-_MAX_ERR_ITEMS:]
            http_errors = [
                {"status": int(getattr(r, "status", 0) or 0), "method": str(getattr(r, "method", "") or ""), "resource_type": str(getattr(r, "resource_type", "") or ""), "url": str(getattr(r, "url", "") or "")[:160], "mocked": bool(getattr(r, "mocked", False))}
                for r in recs
            ]
    elif isinstance(raw_he := getattr(device, "http_errors", None), list):
        http_errors = [_copy_json_safe(x) for x in raw_he[-_MAX_ERR_ITEMS:]]
    inflight_count = len(getattr(device, "_inflight_requests", ()) or ())
    if callable(act_fn := getattr(device, "_active_inflight", None)):
        with contextlib.suppress(Exception):
            inflight_count = len(act_fn())
    return {
        "cookie_warnings": cookie_warnings, "mock_summary": mock_summary, "console_errors": console_errors,
        "http_errors": http_errors, "failed_requests": failed_requests, "uncaught_exceptions": uncaught,
        "inflight_count": int(inflight_count),
    }


def _freeze_mobile_state(device: Any, run_context: Mapping[str, Any] | None) -> dict[str, Any]:
    ctx = _copy_json_safe(dict(run_context or {}))
    out: dict[str, Any] = {
        "env": str(ctx.get("env") or ""), "swimlane": str(ctx.get("swimlane") or ""),
        "route": str(ctx.get("route") or getattr(device, "current_route", "") or ""), "run_context": ctx,
    }
    if pkg := str(getattr(device, "package_name", "") or "").strip():
        out["package_name"] = pkg
    return out


@dataclass
class FrozenStageSnapshot:
    """Immutable-after-freeze stage boundary telemetry with optional verified supplement."""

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
            "run_id": self.run_id, "stage_index": self.stage_index, "target_id": self.target_id,
            "target_generation": self.target_generation, "captured_at": self.captured_at,
            "mutation_seq_at_freeze": self.mutation_seq_at_freeze, "platform": self.platform,
            "serial": self.serial, "current_url": self.current_url, "web": self.web,
            "mobile": self.mobile, "supplement": self.supplement,
        }

    def to_summary(self, rel_path: str) -> dict[str, Any]:
        supp = self.supplement if isinstance(self.supplement, Mapping) else {}
        summary: dict[str, Any] = {
            "path": rel_path, "stage_index": self.stage_index, "target_id": self.target_id,
            "target_generation": self.target_generation, "captured_at": self.captured_at,
            "platform": self.platform, "current_url": self.current_url[:240],
            "cookie_warnings": list(self.web.get("cookie_warnings") or ())[:_SUMMARY_ERR_ITEMS],
            "mock_summary": _copy_json_safe(self.web.get("mock_summary") or {}),
            "console_errors": list(self.web.get("console_errors") or ())[:_SUMMARY_ERR_ITEMS],
            "http_errors": list(self.web.get("http_errors") or ())[:_SUMMARY_ERR_ITEMS],
            "failed_requests": list(self.web.get("failed_requests") or ())[:_SUMMARY_ERR_ITEMS],
            "supplement_status": str(supp.get("status") or "none"),
        }
        if reason := str(supp.get("reason") or "").strip():
            summary["supplement_reason"] = reason
        return summary


class StageForensicsManager:
    """Manages <=50ms synchronous boundary snapshots, cancellable supplements, and failure-only disk promotion."""

    def __init__(self, *, run_id: str, platform: str, serial: str = "") -> None:
        self.run_id, self.platform, self.serial = run_id, platform, serial
        self.stage_mutation_seq: int = 0
        self._snapshots: dict[int, FrozenStageSnapshot] = {}
        self._supplement_tasks: dict[int, asyncio.Task[None]] = {}
        self._supplement_budgets: dict[int, float] = {}

    def has_snapshot(self, stage_index: int) -> bool:
        return int(stage_index) in self._snapshots

    def get_snapshot(self, stage_index: int) -> FrozenStageSnapshot | None:
        return self._snapshots.get(int(stage_index))

    def notify_stage_mutation(self) -> int:
        """Advance mutation fence and immediately cancel all in-flight prior-stage supplement tasks."""
        self.stage_mutation_seq += 1
        for si, task in list(self._supplement_tasks.items()):
            if not task.done():
                snap = self._snapshots.get(si)
                if snap is not None and snap.supplement is None:
                    snap.supplement = _superseded()
                task.cancel()
        return self.stage_mutation_seq

    def freeze_stage_boundary(
        self, stage_index: int, device: Any, *, run_context: Mapping[str, Any] | None = None, current_url: str = ""
    ) -> FrozenStageSnapshot:
        """Synchronously freeze in-memory stage telemetry (<=50ms, zero awaits or subprocesses)."""
        si = int(stage_index)
        snap = FrozenStageSnapshot(
            run_id=self.run_id, stage_index=si, target_id=str(getattr(device, "active_target_id", "") or ""),
            target_generation=int(getattr(device, "active_target_generation", 0) or 0), captured_at=_now_iso(),
            mutation_seq_at_freeze=self.stage_mutation_seq, platform=self.platform, serial=self.serial,
            current_url=str(current_url or getattr(device, "current_url", "") or "").strip(),
            web=_freeze_web_state(device) if self.platform == "web" else {},
            mobile={} if self.platform == "web" else _freeze_mobile_state(device, run_context),
        )
        self._snapshots[si] = snap
        return snap

    def start_out_of_band_supplement(
        self, stage_index: int, device: Any, *, budget_s: float = 1.2
    ) -> asyncio.Task[None] | None:
        """Launch bounded async DOM/health supplement cancelled immediately on next-stage mutation."""
        si = int(stage_index)
        if (snap := self._snapshots.get(si)) is None:
            return None
        diag_fn = getattr(device, "diagnose_page_health", None)
        if self.platform != "web" or not callable(diag_fn):
            snap.supplement = {"status": "skipped", "reason": "not_applicable", "sampled_at": _now_iso()}
            return None
        if (old := self._supplement_tasks.pop(si, None)) is not None and not old.done():
            old.cancel()
        seq_before, tid_before, tgen_before = self.stage_mutation_seq, snap.target_id, snap.target_generation
        eff_budget = max(0.05, float(budget_s))
        self._supplement_budgets[si] = eff_budget

        async def _collect() -> None:
            try:
                async with asyncio.timeout(eff_budget):
                    data = await diag_fn(timeout=min(1.0, eff_budget))
                cur_tid = str(getattr(device, "active_target_id", "") or "")
                cur_gen = int(getattr(device, "active_target_generation", 0) or 0)
                sampled_gen = data.get("generation") if isinstance(data, Mapping) else None
                sampled_tid = str(data.get("activeTargetId") or "").strip() if isinstance(data, Mapping) else ""
                if (
                    self.stage_mutation_seq != seq_before
                    or cur_tid != tid_before
                    or cur_gen != tgen_before
                    or (tgen_before > 0 and isinstance(sampled_gen, int) and sampled_gen != tgen_before)
                    or (tid_before and sampled_tid and sampled_tid != tid_before)
                ):
                    snap.supplement = _superseded()
                    return
                if isinstance(data, Mapping):
                    snap.web = _freeze_web_state(device)
                    snap.supplement = {
                        "status": "ok", "sampled_at": _now_iso(),
                        "page_health": {
                            "status": data.get("status"), "url": str(data.get("url") or "")[:240],
                            "ready_state": data.get("ready_state"), "body_text_len": data.get("body_text_len"),
                            "interactive_elements": data.get("interactive_elements"), "inflight_count": data.get("inflight_count"),
                            "summary": str(data.get("summary") or "")[:1200],
                        },
                    }
                else:
                    snap.supplement = {"status": "ok", "sampled_at": _now_iso()}
            except asyncio.CancelledError:
                snap.supplement = _superseded()
            except TimeoutError:
                snap.supplement = _superseded() if self.stage_mutation_seq != seq_before else {"status": "timeout", "reason": "budget_exceeded", "sampled_at": _now_iso()}
            except Exception as exc:
                snap.supplement = _superseded() if self.stage_mutation_seq != seq_before else {"status": "partial", "reason": str(exc)[:160] or "supplement_error", "sampled_at": _now_iso()}
            finally:
                if self._supplement_tasks.get(si) is asyncio.current_task():
                    self._supplement_tasks.pop(si, None)

        task = asyncio.create_task(_collect(), name=f"skydive-forensics-supp-s{si}")
        self._supplement_tasks[si] = task
        return task

    async def promote_stage_forensics(self, stage_index: int, out_dir: Path | str) -> dict[str, Any] | None:
        """Promote ONLY the verified frozen snapshot for ``stage_index`` to disk on failure/audit flip."""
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
        target.write_text(json.dumps(redact_value(snap.to_payload()), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return redact_value(snap.to_summary(rel))

    async def aclose(self) -> None:
        tasks = list(self._supplement_tasks.values())
        self._supplement_tasks.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            with contextlib.suppress(Exception):
                await asyncio.gather(*tasks, return_exceptions=True)
