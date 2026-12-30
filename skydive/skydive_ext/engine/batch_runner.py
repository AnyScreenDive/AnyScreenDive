"""App-agnostic batch case runner backed by SessionCoordinator."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from skydive_ext.report.html_report import write_batch_report
from skydive_ext.report.schema import RunSummary

from .case_loader import CaseEntry
from .session_helpers import SessionConfig
from .session_runner import run_session
from .splitter import SplitPlan, make_direct_plan


@dataclass(frozen=True)
class BatchConfig:
    runs_dir: str
    max_concurrency: int = 1
    max_wall_sec: int = 120
    max_steps_per_stage: int = 20
    enable_audit: bool = True
    stateful_kv: bool = False


async def run_batch(
    entries: Sequence[CaseEntry],
    *,
    batch_cfg: BatchConfig,
    device_factory: Callable[[CaseEntry], Any],
    plan_factory: Callable[[CaseEntry], SplitPlan] | None = None,
) -> list[RunSummary]:
    sem = asyncio.Semaphore(max(1, int(batch_cfg.max_concurrency)))
    results: list[RunSummary] = []

    async def _run_one(entry: CaseEntry) -> RunSummary:
        async with sem:
            device, toolkit, cleanup = await device_factory(entry)
            try:
                plan = plan_factory(entry) if plan_factory is not None else make_direct_plan(entry.raw_goal)
                cfg = SessionConfig(
                    case_name=entry.id,
                    target_package=entry.package_name,
                    runs_dir=batch_cfg.runs_dir,
                    max_wall_sec=entry.max_wall_sec or batch_cfg.max_wall_sec,
                    max_steps_per_stage=min(entry.max_ticks, batch_cfg.max_steps_per_stage),
                    enable_audit=batch_cfg.enable_audit,
                    stateful_kv=batch_cfg.stateful_kv,
                    has_write_action=entry.has_write_action,
                )
                return await run_session(device=device, plan=plan, cfg=cfg, toolkit=toolkit)
            finally:
                if cleanup is not None:
                    await cleanup()

    for res in await asyncio.gather(*(_run_one(e) for e in entries)):
        results.append(res)
    write_batch_report(Path(batch_cfg.runs_dir), [r.model_dump(mode="json") for r in results])
    return results
