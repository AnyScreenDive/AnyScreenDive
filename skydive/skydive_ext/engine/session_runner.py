"""SessionCoordinator executing S1+S2 loops with monotonic budgets and dynamic write-action latch."""

from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from skydive_agent.config import AppConfig, ContextConfig, LLMConfig

from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.devices.video_recorder import StreamVideoRecorder
from skydive_ext.report import forensics as _fr
from skydive_ext.report import schema as _rs
from skydive_ext.report import verdict as _vd
from skydive_ext.report.recorder import EventReporter
from skydive_ext.tools.protocol import AppToolkit

from . import credentials as _cr
from . import replan_policy as _rp
from . import session_helpers as _sh
from .composite_executor import CompositeMobileExecutor
from .profiles import ModelProfile, resolve_profile
from .runtime_hooks import ExtDualModeLLM, ExtSkyDiveRuntime
from .session_helpers import (
    SessionConfig,
    StartupCaptureHandle,
    make_run_dir,
    resolve_recording_rel,
)
from .session_stages import SessionStageMixin
from .sidecar_auditor import SidecarAuditor
from .splitter import SplitPlan
from .token_tracker import ACTIVE_TOKEN_TRACKER, TokenUsageAccumulator


async def begin_startup_capture(
    device: DeviceBackend,
    *,
    out_mp4: str | None = None,
    fps: int = 8,
    dirty_rect_poll_s: float = 0.5,
) -> StartupCaptureHandle:
    if not out_mp4:
        return StartupCaptureHandle()
    rec = StreamVideoRecorder(device.get_latest_frame, out_mp4, fps=fps)
    poll_task: asyncio.Task[None] | None = None
    stop_poll: asyncio.Event | None = None
    try:
        rec.start()
        if bool(getattr(device, "uses_dirty_rect", False)):
            stop_poll = asyncio.Event()

            async def _poll_dirty_rect() -> None:
                assert stop_poll is not None
                while not stop_poll.is_set():
                    with contextlib.suppress(Exception):
                        await asyncio.wait_for(device.capture_screen_frame(), timeout=3.0)
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(stop_poll.wait(), timeout=dirty_rect_poll_s)

            poll_task = asyncio.create_task(_poll_dirty_rect(), name="skydive-dirty-rect-rec-poll")
        return StartupCaptureHandle(
            recorder=rec,
            recording_path=out_mp4,
            poll_task=poll_task,
            stop_poll=stop_poll,
        )
    except Exception:
        return StartupCaptureHandle()


async def _safe_shutdown(coros: Sequence[Any], *, timeout_s: float = 5.0) -> None:
    tasks = [asyncio.create_task(c) for c in coros if c is not None]
    if not tasks:
        return
    with contextlib.suppress(TimeoutError, Exception):
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=timeout_s)


class SessionCoordinator(SessionStageMixin):
    """Coordinates device execution, toolkit safety latch, async auditing, and report archival."""

    def __init__(
        self,
        *,
        device: DeviceBackend,
        plan: SplitPlan,
        cfg: SessionConfig,
        registry: Any | None = None,
        toolkit: AppToolkit | None = None,
        reporter: EventReporter | None = None,
        auditor: SidecarAuditor | None = None,
        llm: ExtDualModeLLM | None = None,
        stop_event: asyncio.Event | None = None,
        startup_capture: StartupCaptureHandle | None = None,
    ) -> None:
        self.device = device
        self.plan = plan
        self.cfg = cfg
        self.registry = registry
        self.primary_toolkit = toolkit
        self.run_id = cfg.run_id or f"run_{uuid.uuid4().hex[:10]}"
        runs_root = cfg.runs_dir or str(Path.cwd() / "runs")
        self.run_dir = make_run_dir(runs_root, self.run_id)
        self.active_reporter = reporter or EventReporter(self.run_id, self.run_dir, stream_to_stderr=cfg.stream_digest)
        self.profile: ModelProfile = resolve_profile(cfg.dialect, cfg.model or "")
        self.stop_event = stop_event or asyncio.Event()
        self.started_at_ms = _sh._now_ms()
        self.post_login_t0: float | None = None
        self.current_stage_idx = 0
        self.total_steps_count = 0
        self.fatal_error: str | None = None
        self.run_has_write_action = bool(cfg.has_write_action or (toolkit is not None and getattr(toolkit, "has_write_action", False)))
        self.executed_setup_tools: list[dict[str, Any]] = []
        self.stage_outcomes: list[_rs.StageOutcome] = []
        self.superseded_stage_indices: set[int] = set()
        self.pending_steps = list(plan.steps)
        self.audit_tasks: dict[int, asyncio.Task[_rs.AuditResult]] = {}
        self.recording_path = resolve_recording_rel(self.run_dir, startup_capture.recording_path) if startup_capture else None
        self._startup_capture = startup_capture
        self._owns_capture = False
        self.forensics = _fr.StageForensicsManager(run_id=self.run_id, platform=device.platform, serial=device.serial)
        self.base_run_meta = dict(cfg.meta or {})
        self.owns_llm = llm is None
        self.owns_auditor = auditor is None

        rb, rk, rm = _cr.resolve_llm_credentials(
            api_key=cfg.api_key,
            base_url=cfg.base_url,
            model=cfg.model,
            dialect=cfg.dialect,
            require_key=llm is None,
        )
        llm_cfg = LLMConfig(base_url=rb, api_key_value=rk, model=rm, dialect=self.profile.dialect)
        sb, sk, sm, sd = _cr.resolve_strong_endpoint_args(
            base_url=rb,
            api_key=rk,
            model=rm,
            dialect=self.profile.dialect,
            strong_base_url=cfg.strong_base_url,
            strong_api_key=cfg.strong_api_key,
            strong_model=cfg.strong_model,
        )
        self.active_llm = llm or ExtDualModeLLM(llm_cfg, profile=self.profile, stateful_kv=cfg.stateful_kv)
        self.active_auditor = auditor or SidecarAuditor(
            run_id=self.run_id,
            base_url=sb,
            api_key=sk,
            model=sm,
            dialect=sd,
            stateful_kv=cfg.stateful_kv,
            max_concurrency=cfg.audit_concurrency,
            run_dir=self.run_dir,
        )
        _sh.bind_device_ledger_hook(device, toolkit, self.active_auditor, lambda: self.current_stage_idx)
        self.executor = CompositeMobileExecutor(
            device,
            registry=registry,
            toolkit=toolkit,
            target_package=cfg.target_package,
            coord_space=self.profile.coord_space,
            global_urls=plan.meta.urls,
            tool_timeout_s=cfg.tool_timeout_s,
            on_tool_event=self._on_tool_event,
        )
        app_cfg = AppConfig(
            llm=llm_cfg,
            context=ContextConfig(runs_dir=str(self.run_dir)),
        )
        app_cfg.agent.coord_space = self.profile.coord_space
        app_cfg.agent.max_steps_per_task = cfg.max_steps_per_stage
        tk_instr = (registry.prompt_instructions() if (registry is not None and hasattr(registry, "prompt_instructions")) else "") or (
            toolkit.prompt_instructions() if toolkit is not None else ""
        )
        self.runtime = ExtSkyDiveRuntime(
            app_cfg,
            llm=self.active_llm,
            executor=self.executor,
            fresh_frame_provider=lambda _me: self.device.capture_screen_frame(),
            platform=device.platform,
            target_package=cfg.target_package,
            global_urls=plan.meta.urls,
            toolkit_instructions=tk_instr,
            profile=self.profile,
            stateful_kv=cfg.stateful_kv,
        )

    def _attach_audits(self, audits: Sequence[_rs.AuditResult]) -> None:
        by_stage = {a.stage_index: a for a in audits}
        for i, out in enumerate(self.stage_outcomes):
            if (aud := by_stage.get(out.stage_index)) is not None:
                self.stage_outcomes[i] = out.model_copy(update={"audit": aud})
                _sh._emit_to_reporter(self.active_reporter, aud)

    async def _with_forensics(self, out: _rs.StageOutcome) -> _rs.StageOutcome:
        if not self.forensics.has_snapshot(out.stage_index):
            return out
        with contextlib.suppress(Exception):
            summary = await self.forensics.promote_stage_forensics(out.stage_index, self.run_dir)
            if isinstance(summary, dict):
                return out.model_copy(update={"forensics_path": summary.get("path"), "forensics_summary": summary})
        return out

    async def run(self) -> _rs.RunSummary:
        token_tracker = TokenUsageAccumulator()
        token_ctx = ACTIVE_TOKEN_TRACKER.set(token_tracker)
        deadline_mono = time.monotonic() + max(5.0, float(self.cfg.max_wall_sec))
        self.post_login_t0 = time.monotonic()
        try:
            plan_ev = _rs.RunPlanEvent(
                run_id=self.run_id,
                case_name=self.cfg.case_name,
                platform=self.device.platform,
                serial=self.device.serial,
                package_name=self.cfg.target_package,
                model=self.cfg.model or "",
                stages=_sh.serialize_split_plan(self.plan),
                urls=dict(self.plan.meta.urls),
                started_at_ms=self.started_at_ms,
                has_write_action=self.run_has_write_action,
                meta=self.base_run_meta,
            )
            _sh._emit_to_reporter(self.active_reporter, plan_ev)
            if self.cfg.save_video and self._startup_capture is None:
                self._startup_capture = await begin_startup_capture(
                    self.device,
                    out_mp4=str(self.run_dir / "recording.mp4"),
                )
                self._owns_capture = True
            await self._run_setup_tools()
            total_steps = len(self.pending_steps)
            while self.pending_steps and not self.fatal_error and not self.stop_event.is_set():
                if time.monotonic() >= deadline_mono:
                    self.fatal_error = "wall_budget_exceeded"
                    break
                step = self.pending_steps.pop(0)
                outcome = await self._run_single_stage(step, total_steps, deadline_mono)
                self.stage_outcomes.append(outcome)
                if outcome.meta.get("outcome_unknown"):
                    self.run_has_write_action = True
                    self.fatal_error = "outcome_unknown"
                    break
                if outcome.status in ("error", "timeout", "interrupted"):
                    break

            audits = await self.active_auditor.drain()
            self._attach_audits(audits)
            for i, out in enumerate(self.stage_outcomes):
                if out.stage_index not in self.superseded_stage_indices and out.status not in ("pass", "skipped") and not out.forensics_path:
                    self.stage_outcomes[i] = await self._with_forensics(out)
            for out in self.stage_outcomes:
                _sh._emit_to_reporter(self.active_reporter, out)

            active_done, expected = _rp.compute_active_stage_totals(self.stage_outcomes, self.pending_steps)
            classes = [
                _vd.stage_outcome_class(o.status, o.audit.model_dump() if o.audit is not None else None)
                for o in self.stage_outcomes
            ]
            passed = sum(1 for c in classes if c == "pass")
            inconclusive = sum(1 for c in classes if c == "inconclusive")
            raw_failed = sum(1 for c in classes if c == "fail")
            interrupted = self.stop_event.is_set()
            failed = max(1, raw_failed) if (self.fatal_error is not None or interrupted) else raw_failed
            run_outcome = _vd.compute_run_outcome(
                passed_stages=passed,
                failed_stages=failed,
                inconclusive_stages=inconclusive,
                total_stages=expected,
                has_fatal_error=(self.fatal_error is not None or interrupted),
                explicit_ok=(active_done == expected and failed == 0 and inconclusive == 0 and not interrupted),
            )
            run_ok = run_outcome == "pass"
            if self._startup_capture is not None:
                stopped_path = await self._startup_capture.stop(timeout_s=3.5)
                self.recording_path = resolve_recording_rel(self.run_dir, stopped_path)
            else:
                self.recording_path = resolve_recording_rel(self.run_dir, self.recording_path)
            meta: dict[str, Any] = {
                **self.base_run_meta,
                **({"fatal_error": self.fatal_error} if self.fatal_error else {}),
                **({"interrupted": True, "status": "interrupted"} if interrupted else {}),
                **({"token_usage": token_tracker.to_dict(), "total_tokens": token_tracker.total_tokens} if token_tracker.has_usage else {}),
            }
            summary = _rs.RunSummary(
                run_id=self.run_id,
                case_name=self.cfg.case_name,
                platform=self.device.platform,
                serial=self.device.serial,
                ok=run_ok,
                passed=run_ok,
                outcome=run_outcome,
                passed_stages=passed,
                failed_stages=failed,
                impossible_stages=inconclusive,
                inconclusive_count=inconclusive,
                total_stages=expected,
                total_steps=self.total_steps_count,
                wall_ms=round((time.monotonic() - (self.post_login_t0 or time.monotonic())) * 1000.0, 1),
                recording_path=self.recording_path,
                stages=self.stage_outcomes,
                started_at_ms=self.started_at_ms,
                finished_at_ms=_sh._now_ms(),
                has_write_action=self.run_has_write_action or getattr(self.executor, "has_write_action", False),
                cross_stage_ledger=self.active_auditor.ledger.to_list(),
                meta=meta,
            )
            self.active_reporter.write_final(summary)
            return summary
        finally:
            ACTIVE_TOKEN_TRACKER.reset(token_ctx)
            coros = [
                self.forensics.aclose(),
                self._startup_capture.stop() if self._startup_capture is not None else None,
                self.active_auditor.aclose() if self.owns_auditor else None,
                self.active_llm.aclose() if self.owns_llm else None,
            ]
            await _safe_shutdown(coros, timeout_s=self.cfg.shutdown_timeout_s)


async def run_session(**kwargs: Any) -> _rs.RunSummary:
    return await SessionCoordinator(**kwargs).run()
