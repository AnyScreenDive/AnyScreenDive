"""Concurrent batch runner with swimlane affinity and try/finally lease cleanup."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from skydive_ext.devices.protocol import DeviceBackend, DevicePlatform
from skydive_ext.report.schema import RunSummary

from .case_loader import CaseEntry
from .credentials import resolve_strong_endpoint_args
from .session_runner import SessionConfig, run_session
from .splitter import SplitMeta, split_case_intent


@dataclass
class BatchConfig:
    cases: list[CaseEntry]
    platforms: tuple[DevicePlatform, ...] = ("web",)
    android_concurrency: int = 2
    ios_concurrency: int = 1
    harmony_concurrency: int = 1
    desktop_concurrency: int = 1
    web_concurrency: int = 2
    runs_dir: str = field(default_factory=lambda: str(Path(tempfile.gettempdir()) / "anyscreendive-skydive-runs" / "batch"))
    target_package: str = ""
    save_video: bool = False
    enable_audit: bool = True
    chunk_steps: bool = True
    stateful_kv: bool = False
    dialect: str = "deepseek"
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None
    strong_base_url: str | None = None
    strong_api_key: str | None = None
    strong_model: str | None = None
    thinking_level: str | None = None
    slot_id: int | None = None
    meta: dict[str, Any] = field(default_factory=dict)


DeviceFactory = Callable[[DevicePlatform, CaseEntry], Awaitable[tuple[DeviceBackend, Callable[..., Awaitable[None]]]]]
RegistryFactory = Callable[[DevicePlatform, DeviceBackend, CaseEntry], Any]
PackageResolver = Callable[[DevicePlatform, CaseEntry], str]
RunIdFn = Callable[[DevicePlatform, CaseEntry, int], str]


def _entry_to_split_meta(entry: CaseEntry) -> SplitMeta:
    return SplitMeta(
        phone=entry.phone,
        password=entry.password,
        code=entry.code,
        payment_password=entry.payment_password,
        swimlane=entry.swimlane,
        env=entry.env,
        domain=entry.domain,
    )


def order_by_swimlane_affinity(cases: list[CaseEntry]) -> list[CaseEntry]:
    return sorted(cases, key=lambda c: (c.env, c.swimlane, c.domain, c.id))


async def _invoke_release(release_cb: Callable[..., Awaitable[None]], *, unhealthy: bool) -> None:
    params = list(inspect.signature(release_cb).parameters.values())
    if any(
        p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.VAR_POSITIONAL)
        for p in params
    ):
        await release_cb(unhealthy)
    elif "unhealthy" in {p.name for p in params}:
        await release_cb(unhealthy=unhealthy)
    else:
        await release_cb()


async def run_batch(
    cfg: BatchConfig,
    *,
    device_factory: DeviceFactory,
    registry: Any | None = None,
    registry_factory: RegistryFactory | None = None,
    llm_factory: Callable[[], Any] | None = None,
    splitter_fn: Callable[[CaseEntry], Awaitable[Any]] | None = None,
    package_resolver: PackageResolver | None = None,
    run_id_fn: RunIdFn | None = None,
    on_case_done: Callable[[RunSummary], None] | None = None,
) -> list[RunSummary]:
    Path(cfg.runs_dir).mkdir(parents=True, exist_ok=True)
    ordered, results, results_lock = order_by_swimlane_affinity(cfg.cases), [], asyncio.Lock()

    async def _run_one(platform: DevicePlatform, case: CaseEntry, *, slot_id: int) -> RunSummary:
        device = release_cb = job_registry = None
        owns_registry = unhealthy = False
        started_ms = int(time.time() * 1000)
        run_started_mono = time.monotonic()
        run_id = run_id_fn(platform, case, started_ms) if run_id_fn is not None else f"{case.id}_{platform}_{started_ms}"
        try:
            device, release_cb = await device_factory(platform, case)
            await device.start()
            job_registry = registry_factory(platform, device, case) if registry_factory is not None else registry
            owns_registry = registry_factory is not None
            target_pkg = cfg.target_package if package_resolver is None else (package_resolver(platform, case) or "")
            if splitter_fn is not None:
                plan = await splitter_fn(case)
            else:
                sb, sk, sm, sd = resolve_strong_endpoint_args(
                    base_url=cfg.base_url,
                    api_key=cfg.api_key,
                    model=cfg.model,
                    dialect=cfg.dialect,
                    strong_base_url=cfg.strong_base_url,
                    strong_api_key=cfg.strong_api_key,
                    strong_model=cfg.strong_model,
                )
                plan = await split_case_intent(
                    case.raw_goal,
                    default_meta=_entry_to_split_meta(case),
                    base_url=sb,
                    api_key=sk,
                    model=sm,
                    dialect=sd,
                    platform=platform,
                    slot_id=slot_id,
                    chunk_steps=cfg.chunk_steps,
                    stateful_kv=cfg.stateful_kv,
                    **({"thinking_level": cfg.thinking_level} if cfg.thinking_level else {}),
                )
            sess_cfg = SessionConfig(
                case_name=case.id,
                target_package=target_pkg,
                run_id=run_id,
                runs_dir=cfg.runs_dir,
                max_wall_sec=case.max_wall_sec,
                dialect=cfg.dialect,
                base_url=cfg.base_url,
                api_key=cfg.api_key,
                model=cfg.model,
                strong_base_url=cfg.strong_base_url,
                strong_api_key=cfg.strong_api_key,
                strong_model=cfg.strong_model,
                stateful_kv=cfg.stateful_kv,
                thinking_level=cfg.thinking_level,
                slot_id=slot_id,
                enable_audit=cfg.enable_audit,
                save_video=cfg.save_video,
                pre_open_app=(platform != "web"),
                chunk_steps=cfg.chunk_steps,
                has_write_action=bool(case.has_write_action),
                meta={
                    **cfg.meta,
                    "domain": case.domain,
                    "env": case.env,
                    "swimlane": case.swimlane,
                    "has_write_action": bool(case.has_write_action),
                },
            )
            llm_inst = llm_factory() if llm_factory is not None else None
            summary = await run_session(
                plan=plan, device=device, cfg=sess_cfg, registry=job_registry, llm=llm_inst,
                run_started_mono=run_started_mono,
            )
            unhealthy = bool((summary.meta or {}).get("device_unhealthy") or (summary.meta or {}).get("fatal_error"))
        except Exception as exc:
            unhealthy = True
            now_ms = int(time.time() * 1000)
            summary = RunSummary(
                run_id=run_id,
                case_name=case.id,
                platform=platform,
                serial=device.serial if device is not None else "",
                ok=False,
                passed_stages=0,
                failed_stages=1,
                total_stages=1,
                wall_ms=float(now_ms - started_ms),
                started_at_ms=started_ms,
                finished_at_ms=now_ms,
                has_write_action=bool(case.has_write_action),
                meta={"error": str(exc), "has_write_action": bool(case.has_write_action)},
            )
        finally:
            if owns_registry and job_registry is not None and hasattr(job_registry, "close_all"):
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(job_registry.close_all(), timeout=5.0)
            if device is not None:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(device.stop(), timeout=5.0)
            if release_cb is not None:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(_invoke_release(release_cb, unhealthy=unhealthy), timeout=5.0)
        async with results_lock:
            results.append(summary)
        if on_case_done is not None:
            on_case_done(summary)
        return summary

    next_slot = 0

    async def _run_platform(platform: DevicePlatform, concurrency: int) -> None:
        nonlocal next_slot
        if not (plat_cases := [c for c in ordered if platform in c.platforms]):
            return
        q: asyncio.Queue[CaseEntry] = asyncio.Queue()
        for c in plat_cases:
            q.put_nowait(c)
        n = min(max(1, concurrency), len(plat_cases))
        slots = [cfg.slot_id] * n if cfg.slot_id is not None else list(range(next_slot, (next_slot := next_slot + n)))

        async def _worker(s: int) -> None:
            while not q.empty():
                with contextlib.suppress(asyncio.QueueEmpty):
                    await _run_one(platform, q.get_nowait(), slot_id=s)

        await asyncio.gather(*(_worker(s) for s in slots))

    conc: dict[DevicePlatform, int] = {
        "android": cfg.android_concurrency,
        "ios": cfg.ios_concurrency,
        "harmony": cfg.harmony_concurrency,
        "desktop": cfg.desktop_concurrency,
        "macos": 1,
        "web": cfg.web_concurrency,
    }
    await asyncio.gather(*(_run_platform(p, conc[p]) for p in conc if p in cfg.platforms))
    with contextlib.suppress(Exception):
        from skydive_ext.report import write_batch_report

        write_batch_report(Path(cfg.runs_dir), [r.model_dump() for r in results])
    return results
