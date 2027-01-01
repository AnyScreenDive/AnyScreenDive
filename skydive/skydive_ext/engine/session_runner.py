"""Session orchestrator tying DeviceBackend, AppToolkit, SplitPlan, ExtSkyDiveRuntime, SidecarAuditor, and reporting."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
import os
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any

from skydive_agent.config import AppConfig
from skydive_agent.types import ScreenFrame

from skydive_ext.devices import settle as _st
from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.report import schema as _rs
from skydive_ext.report import verdict as _vd
from skydive_ext.report.forensics import StageForensicsManager
from skydive_ext.report.recorder import EventReporter
from skydive_ext.tools.protocol import AppToolkit

from . import credentials as _cr
from . import replan_policy as _rp
from . import runtime_hooks as _rh
from . import session_helpers as _sh
from ._runtime_alerts import supports_device_system_alert
from .composite_executor import CompositeMobileExecutor
from .credentials import resolve_llm_credentials
from .profiles import resolve_profile
from .runtime_hooks import ExtSkyDiveRuntime
from .session_helpers import (
    DEFAULT_RECOVERY_STAGE_MAX_STEPS,
    DEFAULT_SHUTDOWN_TIMEOUT_S,
    SessionConfig,
    _enrich_tool_args,
    _RecoveryState,
    _safe_shutdown,
)
from .session_stages import SessionStageMixin
from .sidecar_auditor import SidecarAuditor
from .splitter import SplitMeta, SplitPlan, SplitStep, replan_case_intent, split_case_intent
from .temporal_audit import StartupCaptureHandle, _StagePeakMonitor, begin_startup_capture

_log = logging.getLogger(__name__)
__all__ = [
    "DEFAULT_RECOVERY_STAGE_MAX_STEPS", "DEFAULT_SHUTDOWN_TIMEOUT_S", "SessionConfig",
    "SessionCoordinator", "StartupCaptureHandle", "_StagePeakMonitor", "_enrich_tool_args",
    "_safe_shutdown", "begin_startup_capture", "run_session",
]


class SessionCoordinator(SessionStageMixin):
    """Cohesive session orchestrator managing setup tools, VLM stages, auditing, replanning, and teardown."""

    def __init__(
        self, *, device: DeviceBackend, cfg: SessionConfig, plan: SplitPlan | Awaitable[SplitPlan] | None = None,
        registry: Any | None = None, toolkit: AppToolkit | None = None, llm: Any | None = None,
        auditor: SidecarAuditor | None = None, reporter: Any | None = None, recorder: Any | None = None,
        on_close_callbacks: list[Any] | None = None, replan_fn: Any | None = None, raw_goal: str | None = None,
        default_meta: SplitMeta | None = None, split_fn: Callable[..., Awaitable[SplitPlan]] | None = None,
        split_kwargs: dict[str, Any] | None = None, startup_capture: StartupCaptureHandle | None = None,
        stop_event: asyncio.Event | None = None, token_tracker: Any | None = None,
        run_started_mono: float | None = None,
    ) -> None:
        self._plan_input, self.device, self.cfg = plan, device, cfg
        self._registry, self._toolkit, self._provided_llm = registry, toolkit, llm
        self._provided_auditor, self._provided_reporter, self._recorder = auditor, reporter, recorder
        self._on_close_callbacks, self._replan_fn = list(on_close_callbacks or ()), replan_fn
        self._raw_goal, self._default_meta = raw_goal, default_meta
        self._split_fn, self._split_kwargs, self._startup_capture = split_fn, split_kwargs, startup_capture
        self._stop_event = stop_event
        self._provided_token_tracker = token_tracker
        self._run_started_mono = float(run_started_mono) if run_started_mono is not None else time.monotonic()
        self._early_prompts: list[tuple[str, str]] = []
        self._early_split_progress: list[tuple[int, dict[str, Any]]] = []
        self._splitter_elapsed_ms: float | None = None
        self._recording_finalized = False
        self.run_id = cfg.run_id or f"{cfg.case_name}_{uuid.uuid4().hex[:8]}"
        self.started_at_ms, self.run_dir = _sh._now_ms(), Path(cfg.runs_dir) / self.run_id
        self.bridge_url = str(getattr(device, "host_bridge_url", "") or getattr(device, "base_url", "") or "").strip()
        self.recording_path: str | None = None
        self.recording_started_at_ms: int | None = None
        self.device_recording_started, self.owns_llm, self.owns_auditor = False, llm is None, auditor is None
        self.active_llm = self.active_auditor = self.active_reporter = self.runtime = None
        self.peak_monitor: _StagePeakMonitor | None = None
        self.executor: CompositeMobileExecutor | None = None
        self.active_tk: AppToolkit | None = None
        self.history: _rh.RedactedHistoryStore | None = None
        self.plan, self.app_cfg = SplitPlan(), AppConfig()
        self.profile = resolve_profile(cfg.dialect, cfg.model or "")
        self.base_url = self.api_key = self.model = ""
        self.run_context: dict[str, Any] = {}
        self.run_has_write_action = _vd.normalize_has_write_action(
            cfg.meta, explicit=True if cfg.has_write_action else None
        )
        self.base_run_meta: dict[str, Any] = {**cfg.meta, "has_write_action": self.run_has_write_action}
        self.stage_outcomes: list[_rs.StageOutcome] = []
        self.executed_setup_tools: list[dict[str, Any]] = []
        self.pending_steps: list[SplitStep] = []
        self.next_stage_index, self.current_stage_idx, self.current_total_stages = 1, 0, 0
        self.stage_tick_counter = self.global_tick_counter = self.frame_seq = 0
        self.total_steps_count = self.replan_count = 0
        self.ran_login = self.ran_disable_interference = self.had_mutating_setup = self.entry_retry_used = False
        self.last_action_emit_vid_ms: float | None = None
        self.post_login_t0: float | None = None
        self.fatal_error: str | None = None
        self.stage_timeline: list[dict[str, Any]] = []
        self.stage_seen_sigs: set[str] = set()
        self.stage_visited_urls: list[str] = []
        self._stage_last_reflection: str | None = None
        self.step_meta_by_index: dict[int, dict[str, Any]] = {}
        self.stage_has_assert: dict[int, bool] = {}
        self.superseded_stage_indices: set[int] = set()
        self.forensics_captured_stages: set[int] = set()
        self.forensics = StageForensicsManager(run_id=self.run_id, platform=self.device.platform, serial=str(self.device.serial or ""))
        self.setup_forensics: dict[str, Any] | None = None
        self.recovery = _RecoveryState(max_consecutive_attempts=min(2, max(1, int(cfg.max_replans))))

    def _enc(self, fr: ScreenFrame | None, *, max_edge: int | None = None, quality: int | None = None) -> ScreenFrame | None:
        if fr is None:
            return None
        return ensure_jpeg_frame(fr, max_edge=max_edge or self.profile.watch_max_edge, quality=quality or self.profile.jpeg_quality)

    def _save_frame(
        self, fr: ScreenFrame | None, kind: str, *, stage_index: int = 0, tick_index: int = 0,
        suffix: str = "", max_edge: int | None = None, quality: int | None = None,
    ) -> str | None:
        return _sh._save_frame_via_reporter(
            self.active_reporter, fr, kind=kind, stage_index=stage_index, tick_index=tick_index, suffix=suffix,
            max_edge=max_edge or self.profile.watch_max_edge, quality=quality or self.profile.jpeg_quality,
        )

    def _strong_endpoint(self, *, use_resolved: bool = True) -> tuple[str | None, str | None, str | None, str]:
        c = self.cfg
        return _cr.resolve_strong_endpoint_args(
            base_url=(self.base_url or c.base_url) if use_resolved else c.base_url,
            api_key=(self.api_key or c.api_key) if use_resolved else c.api_key,
            model=(self.model or c.model) if use_resolved else c.model, dialect=c.dialect,
            strong_base_url=c.strong_base_url, strong_api_key=c.strong_api_key, strong_model=c.strong_model,
        )

    def _video_offset_ms(self, now_ms: int | None = None) -> float | None:
        if self.recording_started_at_ms is None:
            return None
        if now_ms is None:
            rec = self._recorder if self._recorder is not None else getattr(self.device, "_recorder", None)
            if callable(getattr(rec, "current_video_time_ms", None)):
                with contextlib.suppress(Exception):
                    if (rec_ms := rec.current_video_time_ms()) is not None:
                        return round(max(0.0, float(rec_ms)), 1)
        ref = _sh._now_ms() if now_ms is None else now_ms
        return round(max(0.0, float(ref - self.recording_started_at_ms)), 1)

    def _register_steps(self, steps: Sequence[SplitStep]) -> None:
        for st in steps:
            self.step_meta_by_index[st.index] = _rp.record_step_metadata(st)
            self.stage_has_assert[st.index] = bool(st.assert_spec or st.sub_assertions)

    def _sync_auditor_ctx(self, *, with_outline: bool = False) -> None:
        kw: dict[str, Any] = {"run_context": dict(self.run_context)}
        if with_outline:
            done_items = [
                {
                    "index": o.stage_index, "action": o.goal,
                    "has_assert": self.stage_has_assert.get(
                        o.stage_index, bool(o.audit is not None and o.audit.verdict != "skipped")
                    ),
                }
                for o in self.stage_outcomes if o.stage_index not in self.superseded_stage_indices
            ]
            pend_items = [
                {"index": st.index, "action": st.action, "has_assert": bool(st.assert_spec or st.sub_assertions)}
                for st in self.pending_steps
            ]
            kw["raw_goal"], kw["stage_outline"] = self.plan.raw_goal, done_items + pend_items
        _sh._safe_call(self.active_auditor, "set_run_context", **kw)

    def _wall_deadline(self) -> float | None:
        return _sh.wall_deadline_monotonic(self._run_started_mono, self.cfg.max_wall_sec)

    def _emit_plan(self, stages: Sequence[SplitStep], *, replan_attempt: int | None = None) -> None:
        meta = {**self.base_run_meta, **({"replan_attempt": replan_attempt} if replan_attempt is not None else {})}
        ev = _rs.RunPlanEvent(
            run_id=self.run_id, case_name=self.cfg.case_name, platform=self.device.platform, serial=self.device.serial,
            package_name=self.cfg.target_package, model=self.model, stages=_rp.serialize_plan_stages(stages),
            urls=dict(self.plan.meta.urls), started_at_ms=self.started_at_ms,
            has_write_action=self.run_has_write_action, meta=meta,
        )
        _sh._emit_to_reporter(self.active_reporter, ev)

    def _emit_checkpoint(
        self, stage_index: int, label: str, *, ts_ms: int | None = None, video_time_ms: float | None = None,
        frame_seq: int = 0, frame_path: str | None = None, data: dict[str, Any] | None = None,
    ) -> _rs.CheckpointEvent:
        ts = _sh._now_ms() if ts_ms is None else ts_ms
        vts = self._video_offset_ms(ts) if video_time_ms is None else video_time_ms
        cp = _rs.CheckpointEvent(
            run_id=self.run_id, stage_index=stage_index, label=label, ts_ms=ts,
            video_time_ms=vts, frame_seq=frame_seq, frame_path=frame_path, data=data or {},
        )
        _sh._emit_to_reporter(self.active_reporter, cp)
        return cp

    def _apply_replan_steps(
        self, new_steps: list[SplitStep], superseded: set[int], *, reason: str, summary_brief: str,
        mark_active_recovery: bool = False, sync_auditor: bool = False,
    ) -> None:
        if superseded:
            marked = _rp.apply_superseded_stages(
                self.stage_outcomes, superseded, replan_count=self.replan_count, replan_reason=reason
            )
            self.superseded_stage_indices.update(marked)
            cancel_targets = {
                o.stage_index for o in self.stage_outcomes if o.stage_index in marked and o.status == "skipped"
            }
            if cancel_targets:
                _sh._safe_call(self.active_auditor, "cancel_stages", cancel_targets)
            for out in self.stage_outcomes:
                if out.stage_index in marked:
                    _sh._emit_to_reporter(
                        self.active_reporter, _sh.finalize_stage_outcome(out, superseded_indices=self.superseded_stage_indices)
                    )
        self.pending_steps = new_steps
        self.next_stage_index += len(self.pending_steps)
        self._register_steps(self.pending_steps)
        if mark_active_recovery:
            self.recovery.active_recovery_stage_index = self.pending_steps[0].index if self.pending_steps else None
        if sync_auditor:
            if self.plan.meta.env:
                self.run_context["env"] = self.plan.meta.env
            if self.plan.meta.swimlane:
                self.run_context["swimlane"] = self.plan.meta.swimlane
            self._sync_auditor_ctx(with_outline=True)
        self.current_total_stages = len(self.stage_outcomes) + len(self.pending_steps)
        _sh._safe_call(self.runtime, "reset_stage_context", summary_brief, clear_turns=True)
        self._emit_plan(self.pending_steps, replan_attempt=self.replan_count)

    async def _start_capture_and_resolve_plan(self) -> None:
        cap = self._startup_capture
        if cap is not None and cap.device is self.device:
            cap.adopted = True
            self.peak_monitor = cap.peak_monitor
            self.peak_monitor._video_offset_fn = self._video_offset_ms
            if self._recorder is None and cap.recorder is not None:
                self._recorder = cap.recorder
            if cap.recording_path is not None:
                self.recording_path = cap.recording_path
                self.recording_started_at_ms = cap.recording_started_at_ms
                self.device_recording_started = cap.device_recording_started
        if self.cfg.save_video and self.recording_path is None:
            out_mp4 = str(self.run_dir / "recording.mp4")
            with contextlib.suppress(Exception):
                if self._recorder is not None:
                    running = bool(getattr(self._recorder, "is_running", False))
                    if running or bool(await _sh._call_recorder(self._recorder, "start", out_mp4)):
                        self.recording_path, self.recording_started_at_ms = "recording.mp4", _sh._now_ms()
                else:
                    cap = await begin_startup_capture(self.device, out_mp4=out_mp4)
                    self._startup_capture = cap
                    cap.adopted = True
                    self.peak_monitor = cap.peak_monitor
                    self.peak_monitor._video_offset_fn = self._video_offset_ms
                    if cap.recorder is not None:
                        self._recorder = cap.recorder
                    if cap.recording_path is not None:
                        self.recording_path = cap.recording_path
                        self.recording_started_at_ms = cap.recording_started_at_ms
                        self.device_recording_started = cap.device_recording_started
        if self.peak_monitor is None:
            rec = self._recorder if self._recorder is not None else getattr(self.device, "_recorder", None)
            self.peak_monitor = _StagePeakMonitor(self.device, video_offset_fn=self._video_offset_ms)
            self.peak_monitor.start(active_recorder=rec)
        if inspect.isawaitable(self._plan_input):
            self.plan = await self._plan_input
        elif self._plan_input is None:
            if not (goal_txt := str(self._raw_goal or "").strip()):
                raise ValueError("run_session requires either plan or non-empty raw_goal")
            sb, sk, sm, sd = self._strong_endpoint(use_resolved=False)
            skw: dict[str, Any] = {
                "default_meta": self._default_meta, "base_url": sb, "api_key": sk, "model": sm, "dialect": sd,
                "provider": self.cfg.provider,
                "platform": self.device.platform, "package_name": self.cfg.target_package, "app_mode": self.cfg.app_mode,
                "slot_id": self.cfg.slot_id, "chunk_steps": self.cfg.chunk_steps, "stateful_kv": self.cfg.stateful_kv,
                **({"thinking_level": self.cfg.thinking_level} if self.cfg.thinking_level else {}),
                **(
                    {
                        "on_prompt": lambda name, content: self._early_prompts.append((name, content)),
                        "on_progress": lambda ev_data: self._early_split_progress.append((_sh._now_ms(), dict(ev_data))),
                    }
                    if self._split_fn is None else {}
                ),
                **(self._split_kwargs or {}),
            }
            if self._split_fn is None and (dl := self._wall_deadline()) is not None:
                skw["deadline_monotonic"] = dl
                if (rem := _sh.remaining_budget_s(dl)) is not None:
                    skw["wall_timeout_s"] = max(0.5, rem)
            split_t0 = time.perf_counter()
            self.plan = await _sh.await_with_deadline(
                (self._split_fn or split_case_intent)(goal_txt, **skw), self._wall_deadline()
            )
            self._splitter_elapsed_ms = round((time.perf_counter() - split_t0) * 1000.0, 1)
        else:
            self.plan = self._plan_input
        if self._provided_llm is None:
            self.base_url, self.api_key, self.model = resolve_llm_credentials(
                api_key=self.cfg.api_key, base_url=self.cfg.base_url, model=self.cfg.model,
                dialect=self.cfg.dialect, provider=self.cfg.provider,
            )
        else:
            lc = getattr(self._provided_llm, "cfg", None)
            self.base_url = self.cfg.base_url or getattr(lc, "base_url", "")
            self.api_key = self.cfg.api_key or ""
            self.model = self.cfg.model or getattr(lc, "model", "mock")

    def _init_components(self) -> None:
        from skydive_ext.extensions import get_active_extension, invoke_flexible

        ext = get_active_extension()
        cfg = self.cfg
        if not cfg.stateful_kv and ext.runtime_kv_policy is not None:
            cfg.stateful_kv = _cr.resolve_stateful_kv(
                explicit=None,
                base_url=self.base_url or cfg.base_url or "",
                model=self.model or cfg.model or "",
                dialect=cfg.dialect,
            )
        p = self.profile = resolve_profile(cfg.dialect, self.model)
        self.app_cfg = _sh._build_app_config(
            cfg, p, base_url=self.base_url, api_key=self.api_key, model=self.model, run_dir=self.run_dir
        )
        if hasattr(self.device, "coord_space"):
            with contextlib.suppress(Exception):
                self.device.coord_space = p.coord_space  # type: ignore[attr-defined]
        stream_stderr = cfg.stream_digest and os.environ.get("SKYDIVE_STREAM_DIGEST", "1") != "0"
        self.active_reporter = (
            self._provided_reporter if self._provided_reporter is not None
            else EventReporter(
                run_id=self.run_id, output_dir=self.run_dir, secrets=(),
                stream_to_stderr=stream_stderr, stream_prefix=cfg.case_name,
            )
        )
        for pname, pcontent in self._early_prompts:
            _sh._safe_call(self.active_reporter, "record_prompt", pname, pcontent)
        self._early_prompts.clear()
        if self._early_split_progress:
            for ts_sp, sp_ev in self._early_split_progress:
                self._emit_checkpoint(0, "splitter_progress", ts_ms=ts_sp, data=sp_ev)
            self.base_run_meta.setdefault(
                "splitter", _sh.summarize_split_progress(self._early_split_progress, elapsed_ms=self._splitter_elapsed_ms)
            )
            self._early_split_progress.clear()
        ext_llm = (
            invoke_flexible(
                ext.llm_client_factory,
                self.app_cfg.llm,
                profile=p,
                session_id=self.run_id,
                slot_id=cfg.slot_id,
                stateful_kv=cfg.stateful_kv,
                provider=cfg.provider,
            )
            if (self._provided_llm is None and ext.llm_client_factory is not None)
            else None
        )
        self.active_llm = self._provided_llm or ext_llm or _rh.ExtDualModeLLM(
            self.app_cfg.llm, profile=p, session_id=self.run_id, slot_id=cfg.slot_id,
            stateful_kv=cfg.stateful_kv, provider=cfg.provider, deadline_monotonic=self._wall_deadline(),
        )
        self.run_context = {"platform": self.device.platform, "env": self.plan.meta.env, "swimlane": self.plan.meta.swimlane}
        self.pending_steps = list(self.plan.steps)
        self.next_stage_index = max((s.index for s in self.plan.steps), default=0) + 1
        self.current_total_stages = len(self.pending_steps)
        self._register_steps(self.plan.steps)
        if self._provided_auditor is not None:
            self.active_auditor = self._provided_auditor
            self._sync_auditor_ctx(with_outline=True)
        else:
            ab, ak, am, ad = self._strong_endpoint()
            res_ab, _, _ = resolve_llm_credentials(api_key=ak, base_url=ab, model=am, dialect=ad, require_key=False)
            norm_a, norm_b = self.base_url.strip().rstrip("/"), res_ab.strip().rstrip("/")
            same_stateful = bool(norm_a) and cfg.stateful_kv and norm_b == norm_a
            outline = [
                {"index": st.index, "action": st.action, "has_assert": bool(st.assert_spec or st.sub_assertions)}
                for st in self.plan.steps
            ]
            self.active_auditor = SidecarAuditor(
                run_id=self.run_id, base_url=ab, api_key=ak, model=am, dialect=ad, provider=cfg.provider, slot_id=cfg.slot_id,
                concurrency=1 if same_stateful else cfg.audit_concurrency, enabled=cfg.enable_audit,
                max_edge=p.watch_max_edge, quality=p.jpeg_quality, defer_until_drain=same_stateful,
                stateful_kv=cfg.stateful_kv,
                on_result=lambda res: _sh._emit_to_reporter(self.active_reporter, res),
                raw_goal=self.plan.raw_goal, run_context=self.run_context, stage_outline=outline,
                thinking_level=cfg.thinking_level, reporter=self.active_reporter, run_dir=self.run_dir,
                deadline_monotonic=self._wall_deadline(),
            )
        self.executor = CompositeMobileExecutor(
            self.device, registry=self._registry, toolkit=self._toolkit, target_package=cfg.target_package,
            coord_space=self.app_cfg.agent.coord_space, global_urls=self.plan.meta.urls,
            tool_timeout_s=cfg.tool_timeout_s, on_tool_event=self._on_tool_event,
            has_write_action=self.run_has_write_action,
            tool_arg_enricher=lambda name, args: _enrich_tool_args(
                name, args, self.plan, toolkit=self.active_tk or (self.executor._active_toolkit() if self.executor else None)
            ),
        )
        self.active_tk = self.executor._active_toolkit()
        tk_instr = self.active_tk.prompt_instructions() if self.active_tk is not None else ""
        self.history = _rh.RedactedHistoryStore(
            str(self.run_dir / "_runtime_history"), session_id="runtime", include_legacy_sessions=False
        )
        has_diag = callable(getattr(self.device, "diagnose_page_health", None))
        self.runtime = ExtSkyDiveRuntime(
            self.app_cfg, llm=self.active_llm, executor=self.executor, history=self.history,
            frame_provider=self._sync_frame_provider, fresh_frame_provider=self._fresh_frame_provider,
            platform=self.device.platform, target_package=cfg.target_package, global_urls=self.plan.meta.urls,
            toolkit_instructions=tk_instr, allow_reflect_tools=False, single_action_per_turn=True,
            raw_goal=self.plan.raw_goal, execution_context_provider=self._build_execution_context,
            page_health_provider=self._page_health_provider if has_diag else None,
            supports_system_alert=supports_device_system_alert(self.device),
            stateful_kv=cfg.stateful_kv,
        )
        self.runtime.on_event(self._on_runtime_event)
        if callable(set_sw_rep := getattr(self.device, "set_target_switch_reporter", None)):
            def _on_sw_ev(kind: str, data: dict[str, Any]) -> None:
                self._emit_checkpoint(self.current_stage_idx, kind, data=dict(data))
                if kind == "abort_step" and self.runtime is not None:
                    self.runtime._cancel_event.set()
            set_sw_rep(_on_sw_ev)
        if sp := getattr(self.runtime.memory, "system_prompt", ""):
            _sh._safe_call(self.active_reporter, "record_prompt", "system", str(sp))
        if ext.coordinator_hooks is not None and ext.coordinator_hooks.on_init_components is not None:
            ext.coordinator_hooks.on_init_components(self)

    async def _fresh_frame_provider(self, next_seq: int) -> ScreenFrame | None:
        from skydive_ext.extensions import get_active_extension

        assert self.executor is not None
        self.frame_seq = max(self.frame_seq, next_seq)
        fr = _sh._pick_freshest_frame(self.device, self.executor)
        if fr is None:
            ch = get_active_extension().coordinator_hooks
            retry_s = float(ch.fresh_frame_retry_timeout_s) if ch is not None else 0.0
            if retry_s > 0.0:
                reconnected = False
                cold_start = getattr(self, "_last_valid_frame", None) is None
                platform = str(getattr(self.device, "platform", "") or "").lower()
                harmony = platform == "harmony"
                cold_min_s = 30.0 if harmony else 10.0
                wait_s = max(retry_s, cold_min_s) if cold_start else retry_s
                t_start = time.monotonic()
                dl = t_start + (0.2 if getattr(self.device, "_stopped", False) else wait_s)
                while fr is None and (rem := dl - time.monotonic()) > 0:
                    t0 = time.monotonic()
                    with contextlib.suppress(Exception):
                        fr = await self.device.wait_for_frame(after_seq=0, timeout_ms=min(1500, max(200, int(rem * 1000))))
                    if fr is None and not harmony and callable(cap := getattr(self.device, "capture_screen_frame", None)):
                        with contextlib.suppress(Exception):
                            fr = await cap(seq=self.frame_seq, max_edge=self.profile.watch_max_edge, quality=self.profile.jpeg_quality)
                    if fr is not None or getattr(self.device, "_stopped", False):
                        break
                    if not reconnected and not harmony and (time.monotonic() - t_start) >= 3.0:
                        reconnected = True
                        tk = self.active_tk or (self.executor._active_toolkit() if self.executor else None)
                        if tk is not None and any(getattr(s, "name", "") == "reconnect" for s in tk.specs()):
                            with contextlib.suppress(Exception):
                                await tk.call("reconnect", {}, self.device)
                    elif not cold_start and (time.monotonic() - t0) < 0.05:
                        break
                    if (rem2 := dl - time.monotonic()) > 0:
                        await asyncio.sleep(min(0.15, rem2))
            else:
                reconnected = False
                t_start = time.monotonic()
                platform = str(getattr(self.device, "platform", "") or "").lower()
                harmony = platform == "harmony"
                wait_s = 30.0 if harmony else 6.0
                dl = t_start + (0.2 if getattr(self.device, "_stopped", False) else wait_s)
                while fr is None and (rem := dl - time.monotonic()) > 0:
                    with contextlib.suppress(Exception):
                        fr = await self.device.wait_for_frame(after_seq=0, timeout_ms=min(1500, max(200, int(rem * 1000))))
                    if fr is None and not harmony and callable(cap := getattr(self.device, "capture_screen_frame", None)):
                        with contextlib.suppress(Exception):
                            fr = await cap(seq=self.frame_seq, max_edge=self.profile.watch_max_edge, quality=self.profile.jpeg_quality)
                    if fr is not None or getattr(self.device, "_stopped", False):
                        break
                    if not reconnected and not harmony and (time.monotonic() - t_start) >= 1.8:
                        reconnected = True
                        tk = self.active_tk or (self.executor._active_toolkit() if self.executor else None)
                        if tk is not None and any(getattr(s, "name", "") == "reconnect" for s in tk.specs()):
                            with contextlib.suppress(Exception):
                                await tk.call("reconnect", {}, self.device)
                    if (rem2 := dl - time.monotonic()) > 0:
                        await asyncio.sleep(min(0.2, rem2))
        enc = self._enc(fr)
        if enc is not None:
            self._last_valid_frame = enc
        return enc

    def _sync_frame_provider(self, next_seq: int) -> ScreenFrame:
        assert self.executor is not None
        self.frame_seq = max(self.frame_seq, next_seq)
        fr = self._enc(_sh._pick_freshest_frame(self.device, self.executor))
        if fr is None and not getattr(self.device, "_stopped", False):
            platform = str(getattr(self.device, "platform", "") or "").lower()
            dl = time.monotonic() + (30.0 if platform == "harmony" else 5.0)
            while fr is None and time.monotonic() < dl and not getattr(self.device, "_stopped", False):
                time.sleep(0.15)
                fr = self._enc(_sh._pick_freshest_frame(self.device, self.executor))
        if fr is not None:
            self._last_valid_frame = fr
            return fr
        if (cached := getattr(self, "_last_valid_frame", None)) is not None:
            return cached
        raise RuntimeError("No frame available from device backend")

    async def _page_health_provider(self) -> str | None:
        if not callable(diag_fn := getattr(self.device, "diagnose_page_health", None)):
            return None
        diag = await diag_fn(timeout=1.5)
        parts = [s] if isinstance(diag, dict) and (s := str(diag.get("summary") or "").strip()) else []
        if callable(click_fn := getattr(self.device, "format_recent_click_diagnostics", None)):
            with contextlib.suppress(Exception):
                if c := str(click_fn() or "").strip():
                    parts.append(c)
        return "\n".join(parts) if parts else None

    async def _with_forensics(self, outcome: _rs.StageOutcome) -> _rs.StageOutcome:
        si = outcome.stage_index
        if not self.cfg.capture_failure_forensics or si in self.forensics_captured_stages:
            return outcome
        await self._emit_progress_hook("forensics_start", verb="reflect", summary="capturing failure forensics")
        self.forensics_captured_stages.add(si)
        if not self.forensics.has_snapshot(si):
            await _sh._refresh_osp_web_forensics(self.device)
            self.forensics.freeze_stage_boundary(si, self.device, run_context=self.run_context)
            self.forensics.start_out_of_band_supplement(si, self.device)
        data = await self.forensics.promote_stage_forensics(si, self.run_dir)
        if not data:
            return outcome
        return outcome.model_copy(update={"forensics_path": str(data.get("path") or f"forensics/stage_{si}.json"), "forensics_summary": data})

    def _attach_audits(self, audits: list[_rs.AuditResult]) -> None:
        if not audits:
            return
        by_st = {ar.stage_index: ar for ar in audits}
        for i, out in enumerate(self.stage_outcomes):
            if (ar := by_st.get(out.stage_index)) is None:
                continue
            if out.stage_index in self.superseded_stage_indices and out.status == "skipped":
                continue
            ns: _rs.StageStatus = out.status
            if out.status == "pass" and ar.verdict != "skipped" and not ar.ok:
                ns = "impossible" if ar.verdict == "impossible" else "fail"
            self.stage_outcomes[i] = updated = out.model_copy(update={"audit": ar, "status": ns})
            _sh._emit_to_reporter(
                self.active_reporter, _sh.finalize_stage_outcome(updated, superseded_indices=self.superseded_stage_indices)
            )

    def _sync_completed_audits(self) -> None:
        if hasattr(self.active_auditor, "completed_results"):
            self._attach_audits(self.active_auditor.completed_results())

    def _schedule_entry_retry(self, dec: Any) -> None:
        self.entry_retry_used, self.replan_count = True, self.replan_count + 1
        new_q = _rp.build_entry_retry_queue(dec.retry_step, self.pending_steps, start_index=self.next_stage_index)
        self._apply_replan_steps(new_q, {dec.failed_stage_index}, reason=dec.reason, summary_brief=f"entry_retry:{dec.reason[:120]}")

    async def _handle_replan(
        self, step: SplitStep, outcome: _rs.StageOutcome, replan_reason: str, settled_frame: ScreenFrame | None
    ) -> str:
        await self._emit_progress_hook("reflection_start", verb="reflect", summary="replanning recovery steps")
        self._sync_completed_audits()
        deadline = self._wall_deadline()
        rem = _sh.remaining_budget_s(deadline)
        if rem is not None and rem <= 0.0:
            return "none"
        self.replan_count += 1
        self.recovery.record_attempt(replan_reason)
        rb, rk, rm, rd = self._strong_endpoint()
        extra_note = f"Triggering stage S{step.index}: status={outcome.status}, error={outcome.error or ''}"
        rkw: dict[str, Any] = {
            "raw_goal": self.plan.raw_goal, "replan_reason": replan_reason,
            "execution_context": self._build_execution_context(extra_note=extra_note),
            "default_meta": self.plan.meta,
            "base_url": rb, "api_key": rk, "model": rm, "dialect": rd, "provider": self.cfg.provider, "slot_id": self.cfg.slot_id,
            "stateful_kv": self.cfg.stateful_kv,
            **({"chunk_steps": True} if self.cfg.chunk_steps else {}),
        }
        if self._registry is not None:
            if callable(hints_fn := getattr(self._registry, "splitter_hints", None)):
                rkw["splitter_hints"] = hints_fn()
            if callable(setup_fn := getattr(self._registry, "setup_tools", None)):
                rkw["setup_tools"] = setup_fn()
            if callable(all_fn := getattr(self._registry, "list_all_tools", None)):
                rkw["declared_tools"] = [sp for specs in all_fn().values() for sp in specs]
        elif self.active_tk is not None:
            if callable(hints_fn := getattr(self.active_tk, "splitter_hints", None)):
                rkw["splitter_hints"] = hints_fn()
            tools = list(self.active_tk.list_tools())
            rkw["setup_tools"] = [sp for sp in tools if sp.is_setup_tool]
            rkw["declared_tools"] = tools
        if self._replan_fn is None:
            rkw.update({
                "platform": self.device.platform, "package_name": self.cfg.target_package,
                "app_mode": self.cfg.app_mode, "on_progress": _sh.make_replan_progress_callback(self, step.index),
                "on_prompt": lambda name, content: _sh._safe_call(self.active_reporter, "record_prompt", name, content),
            })
            if self.cfg.thinking_level:
                rkw["thinking_level"] = self.cfg.thinking_level
            if rem is not None:
                rkw.update({"timeout_s": max(1.0, min(45.0, rem)), "wall_timeout_s": max(0.5, rem), "deadline_monotonic": deadline})
        new_plan, fseq = None, (settled_frame.seq if settled_frame is not None else 0)
        try:
            new_plan = await _sh.await_with_deadline((self._replan_fn or replan_case_intent)(**rkw), deadline)
        except Exception as exc:
            _log.warning("Replan attempt %d failed at stage S%d: %s", self.replan_count, step.index, exc, exc_info=True)
            err_data = {"attempt": self.replan_count, "reason": replan_reason, "error": str(exc), "error_type": type(exc).__name__}
            self._emit_checkpoint(step.index, "replan_failed", frame_seq=fseq, data=err_data)
        if new_plan is None or not (new_plan.steps or new_plan.setup_tools):
            return "none"
        _rp.merge_replan_plan_meta(self.plan, new_plan)
        if new_plan.meta.urls:
            self.plan.meta.urls.update(new_plan.meta.urls)
            for tgt in (self.runtime, getattr(self.runtime, "reflector", None), self.executor):
                if tgt is not None and hasattr(tgt, "global_urls"):
                    tgt.global_urls = dict(self.plan.meta.urls)
        cp_data = {
            "attempt": self.replan_count, "reason": replan_reason,
            "setup_tools": [str(t.get("tool") or "") for t in new_plan.setup_tools], "new_steps": len(new_plan.steps),
        }
        self._emit_checkpoint(step.index, "replan", frame_seq=fseq, data=cp_data)
        if new_plan.setup_tools:
            self.current_stage_idx = 0
            self.fatal_error = await self._run_setup_tools(new_plan.setup_tools)
            if self.fatal_error is not None:
                return "break"
        sup = (
            _rp.detect_superseded_stage_indices(
                self.stage_outcomes, triggering_stage_index=step.index, new_plan_steps=new_plan.steps,
                step_meta_by_index=self.step_meta_by_index, explicit_superseded=getattr(new_plan, "superseded_stages", None),
            )
            if new_plan.steps else set()
        )
        passed_brief = "; ".join(f"S{o.stage_index}:{o.goal[:20]}" for o in self.stage_outcomes if o.status == "pass")
        brief = f"{passed_brief}; replan:{replan_reason[:80]}" if passed_brief else f"replan:{replan_reason[:80]}"
        self._apply_replan_steps(
            _rp.renumber_steps(new_plan.steps, self.next_stage_index), sup, reason=replan_reason,
            summary_brief=brief[-220:], mark_active_recovery=True, sync_auditor=True,
        )
        return "continue"

    def _append_synthetic(self, step: SplitStep, status: _rs.StageStatus, error: str) -> None:
        vid = self._video_offset_ms()
        out = _rs.StageOutcome(
            run_id=self.run_id, stage_index=step.index, stage_name=f"S{step.index}", goal=step.action,
            status=status, steps=0, elapsed_ms=0.0, video_start_ms=vid, video_end_ms=vid, error=error,
        )
        self.stage_outcomes.append(out)
        _sh._emit_to_reporter(
            self.active_reporter, _sh.finalize_stage_outcome(out, superseded_indices=self.superseded_stage_indices)
        )

    async def _run_stages(self, startup_peaks: list[_st.PeakSample]) -> None:
        upstream_primary_failed = first_stage_dispatched = False
        assert self.post_login_t0 is not None
        while self.pending_steps:
            if self._stop_event is not None and self._stop_event.is_set():
                break
            self._sync_completed_audits()
            prior_dec = _rp.evaluate_prior_audit_early_stop(
                self.stage_outcomes, superseded_stage_indices=self.superseded_stage_indices,
                step_meta_by_index=self.step_meta_by_index, entry_retry_used=self.entry_retry_used,
            )
            if prior_dec is not None:
                if prior_dec.action == "retry_entry" and prior_dec.retry_step is not None:
                    self._schedule_entry_retry(prior_dec)
                else:
                    break
            step = self.pending_steps.pop(0)
            if upstream_primary_failed and step.conditional and (
                not (step.assert_spec or step.sub_assertions) or all(r.conditional for r in self.pending_steps)
            ):
                self._append_synthetic(step, "skipped", "skipped: upstream primary stage failed")
                continue
            self.current_stage_idx, self.stage_tick_counter, self.last_action_emit_vid_ms = step.index, 0, None
            self.stage_timeline.clear()
            self.stage_seen_sigs.clear()
            self.stage_visited_urls.clear()
            self._track_stage_url()
            if self.cfg.max_wall_sec > 0 and (time.monotonic() - self._run_started_mono) >= self.cfg.max_wall_sec:
                self._append_synthetic(step, "timeout", "wall_budget_exceeded")
                break
            is_recovery = self.recovery.active_recovery_stage_index == step.index
            deadline = self._wall_deadline()
            outcome, s2_reason, settled = await self._execute_stage(
                step, deadline_monotonic=deadline, is_recovery=is_recovery,
                startup_peaks=[] if first_stage_dispatched else startup_peaks,
            )
            first_stage_dispatched = True
            if outcome.status == "pass":
                if is_recovery:
                    self.recovery.record_success()
            else:
                if is_recovery:
                    self.recovery.mark_active_failed(outcome.error or outcome.status)
                elif not self.recovery.original_blocker:
                    self.recovery.original_blocker = str(outcome.error or outcome.status or "").strip()
                outcome = await self._with_forensics(outcome)
            self.stage_outcomes.append(outcome)
            self.total_steps_count += outcome.steps
            _sh._emit_to_reporter(
                self.active_reporter, _sh.finalize_stage_outcome(outcome, superseded_indices=self.superseded_stage_indices)
            )
            is_unknown = bool(outcome.meta.get("outcome_unknown") or outcome.error == "outcome_unknown")
            direct = None if is_unknown else _rp.check_entry_stage_direct_retry(
                outcome, stage_outcomes=self.stage_outcomes, superseded_stage_indices=self.superseded_stage_indices,
                step_meta_by_index=self.step_meta_by_index, entry_retry_used=self.entry_retry_used,
            )
            if direct is not None and direct.retry_step is not None:
                self._schedule_entry_retry(direct)
                continue
            wants_replan, r_reason = bool(s2_reason), s2_reason
            within_wall = self.cfg.max_wall_sec <= 0 or (time.monotonic() - self._run_started_mono) < self.cfg.max_wall_sec
            can_replan = (
                not is_unknown and self.replan_count < max(0, int(self.cfg.max_replans))
                and self.recovery.consecutive_attempts < self.recovery.max_consecutive_attempts
                and bool(self.plan.raw_goal.strip()) and outcome.status != "timeout" and within_wall
            )
            if not wants_replan and can_replan and outcome.status in ("impossible", "fail", "max_steps"):
                self._sync_completed_audits()
                with contextlib.suppress(Exception):
                    wants_replan, r_reason = await self.runtime.diagnose_for_replan(
                        goal=step.action, failure_status=outcome.status, failure_error=outcome.error or "", frame=settled
                    )
            if wants_replan and can_replan:
                if (res_act := await self._handle_replan(step, outcome, r_reason, settled)) == "continue":
                    upstream_primary_failed = False
                    continue
                if res_act == "break":
                    break
            if not step.conditional and outcome.status != "pass":
                upstream_primary_failed = True
            if outcome.status in ("impossible", "timeout") or is_unknown or (is_recovery and outcome.status != "pass"):
                if is_recovery and outcome.status != "pass" and not is_unknown:
                    final_st: _rs.StageStatus = "impossible" if outcome.status != "timeout" else "timeout"
                    err_sum = self.recovery.format_terminal_summary(outcome.error)
                    self.stage_outcomes[-1] = self.stage_outcomes[-1].model_copy(update={"status": final_st, "error": err_sum})
                break
            if self.pending_steps:
                _sh._safe_call(self.runtime, "reset_stage_context")
            else:
                _sh._safe_call(self.runtime, "prune_stage_images", keep_recent_frames=2)
        _sh._safe_call(self.runtime, "finalize_session_memory")

    async def _finalize_recording(self) -> None:
        if self._recording_finalized:
            return
        self._recording_finalized = True
        raw_path: str | None = None
        if self._startup_capture is not None:
            with contextlib.suppress(Exception):
                raw_path = await self._startup_capture.stop(timeout_s=self.cfg.shutdown_timeout_s)
        elif self._recorder is not None and self.recording_path is not None:
            with contextlib.suppress(Exception):
                raw_path = await _sh._call_recorder(self._recorder, "stop")
        elif self.device_recording_started and hasattr(self.device, "stop_recording"):
            self.device_recording_started = False
            with contextlib.suppress(Exception):
                raw_path = await self.device.stop_recording()  # type: ignore[attr-defined]
        if resolved := _sh.resolve_recording_rel(self.run_dir, raw_path or self.recording_path):
            self.recording_path = resolved
        elif not _sh.resolve_recording_rel(self.run_dir, self.recording_path):
            self.recording_path = None

    async def run(self) -> _rs.RunSummary:
        _rh.install_upstream_guards()
        from .token_tracker import ACTIVE_TOKEN_TRACKER, TokenUsageAccumulator

        token_tracker = self._provided_token_tracker or TokenUsageAccumulator()
        token_ctx = ACTIVE_TOKEN_TRACKER.set(token_tracker)
        self.run_dir.mkdir(parents=True, exist_ok=True)
        try:
            await self._start_capture_and_resolve_plan()
            self._init_components()
            self._emit_plan(self.plan.steps)
            if self.cfg.target_package and self.cfg.pre_open_app:
                with contextlib.suppress(Exception):
                    await self.device.open_app(self.cfg.target_package, restart=False, schema=None)
                if not self.plan.setup_tools and self.cfg.pre_setup_settle_s > 0:
                    await asyncio.sleep(min(self.cfg.pre_setup_settle_s, 0.4))
            self.current_stage_idx = 0
            self.fatal_error = await self._run_setup_tools(self.plan.setup_tools)
            if self.fatal_error is not None and self.cfg.capture_failure_forensics:
                await self._emit_progress_hook("forensics_start", verb="reflect", summary="capturing setup forensics")
                await _sh._refresh_osp_web_forensics(self.device)
                self.forensics.freeze_stage_boundary(0, self.device, run_context=self.run_context)
                self.forensics.start_out_of_band_supplement(0, self.device)
                self.setup_forensics = await self.forensics.promote_stage_forensics(0, self.run_dir)
            startup_peaks: list[_st.PeakSample] = []
            if self.peak_monitor is not None:
                if self.had_mutating_setup:
                    self.peak_monitor.reset(self.device.get_latest_frame())
                else:
                    startup_peaks = self.peak_monitor.drain_peaks()
            self.post_login_t0 = time.monotonic()
            _sh._safe_call(self.active_reporter, "mark_exec_timer_start", "post_login")
            if self.fatal_error is None:
                await self._run_stages(startup_peaks)
            if self.executor is not None and getattr(self.executor, "has_write_action", False):
                self.run_has_write_action = True
            write_tools: list[str] = []
            for src in (self.executor, self.active_tk, self._toolkit):
                if src is None:
                    continue
                if getattr(src, "has_write_action", False):
                    self.run_has_write_action = True
                for name in getattr(src, "attempted_write_tools", ()) or ():
                    clean = str(name).strip()
                    if clean and clean not in write_tools:
                        write_tools.append(clean)
            pending_audits = list(getattr(self.active_auditor, "pending_stage_indices", []) or [])
            await self._emit_progress_hook("audit_drain", verb="audit", pending_stages=pending_audits)
            self._attach_audits(await _sh.drain_auditor(self.active_auditor, timeout_s=_sh.remaining_budget_s(self._wall_deadline())))
            # Tightened post-drain re-audit: ONLY when an earlier read-only/locate stage exited with steps == 0
            # (premature zero-action done) and the immediately following stage interacted on the same page
            # (no navigation/open_url) and passed. Always records the actual re-audited frame path.
            active_outcomes = [o for o in self.stage_outcomes if o.stage_index not in self.superseded_stage_indices and o.status != "skipped"]
            if len(active_outcomes) >= 2 and self.active_auditor is not None and hasattr(self.active_auditor, "enqueue"):
                reaudit_pairs: list[tuple[_rs.StageOutcome, _rs.StageOutcome, dict[str, Any]]] = []
                for prev_o, next_o in zip(active_outcomes, active_outcomes[1:], strict=False):
                    next_meta = self.step_meta_by_index.get(next_o.stage_index) or {}
                    prev_meta = self.step_meta_by_index.get(prev_o.stage_index) or {}
                    if (
                        prev_o.steps == 0
                        and prev_o.audit is not None
                        and prev_o.audit.verdict != "skipped"
                        and not prev_o.audit.ok
                        and next_o.status == "pass"
                        and next_o.steps >= 1
                        and not next_meta.get("open_url")
                        and (step_obj := prev_meta.get("step")) is not None
                    ):
                        reaudit_pairs.append((prev_o, next_o, {"step": step_obj}))
                final_frame = self._enc(
                    _sh._pick_freshest_frame(self.device, self.executor) if self.executor is not None else self.device.get_latest_frame()
                )
                if reaudit_pairs and final_frame is not None:
                    enqueued_meta: dict[int, tuple[int, list[str]]] = {}
                    for prev_o, next_o, meta_d in reaudit_pairs:
                        step_obj = meta_d["step"]
                        final_fp = (
                            self._save_frame(final_frame, "checkpoint", stage_index=prev_o.stage_index, suffix="reaudit")
                            or next((c.frame_path for c in reversed(next_o.checkpoints) if c.frame_path), None)
                            or (next_o.audit.frame_paths[-1] if (next_o.audit and next_o.audit.frame_paths) else None)
                        )
                        re_paths = [final_fp] if final_fp else list(prev_o.audit.frame_paths if prev_o.audit else ())
                        enqueued_meta[prev_o.stage_index] = (next_o.stage_index, re_paths)
                        self.active_auditor.enqueue(
                            stage_index=prev_o.stage_index, action=step_obj.action, assert_spec=step_obj.assert_spec,
                            frame=final_frame, context_frames=[], frame_paths=re_paths,
                            extra_facts={"reaudit": f"same_page_frame_after_S{next_o.stage_index}_from_zero_action_S{prev_o.stage_index}"},
                            sub_assertions=step_obj.sub_assertions, sub_actions=step_obj.sub_actions,
                            sub_assertion_anchors=step_obj.sub_assertion_anchors, wait_for_prior=False,
                        )
                    re_results = await _sh.drain_auditor(
                        self.active_auditor, timeout_s=_sh.remaining_budget_s(self._wall_deadline())
                    )
                    re_by_st = {ar.stage_index: ar for ar in re_results if ar.ok and ar.verdict == "pass"}
                    for i, out in enumerate(self.stage_outcomes):
                        if (ar := re_by_st.get(out.stage_index)) is not None and (info := enqueued_meta.get(out.stage_index)):
                            next_si, re_paths = info
                            updated_meta = {**dict(ar.meta or {}), "reaudited_from_stage": next_si, "reaudited_zero_action": True}
                            why = f"[re-audited on final settled frame after zero-action S{out.stage_index} (post-S{next_si})] {ar.why}"
                            updated_ar = ar.model_copy(update={"frame_paths": re_paths, "why": why, "meta": updated_meta})
                            self.stage_outcomes[i] = out.model_copy(update={"audit": updated_ar, "status": "pass"})
            for i, out in enumerate(self.stage_outcomes):
                if out.stage_index not in self.superseded_stage_indices and out.status not in ("pass", "skipped") and not out.forensics_path:
                    self.stage_outcomes[i] = await self._with_forensics(out)
            self.stage_outcomes = [
                _sh._redact_report_model(_sh.finalize_stage_outcome(o, superseded_indices=self.superseded_stage_indices))
                for o in self.stage_outcomes
            ]
            for out in self.stage_outcomes:
                _sh._emit_to_reporter(self.active_reporter, out)
            active_done, expected = _rp.compute_active_stage_totals(self.stage_outcomes, self.pending_steps)
            classes = [
                "skipped" if _rp.is_superseded_stage(o) else _vd.stage_outcome_class(
                    o.status, o.audit.model_dump() if o.audit is not None else None
                )
                for o in self.stage_outcomes
            ]
            passed = sum(1 for c in classes if c == "pass")
            impossible = sum(1 for c in classes if c == "inconclusive")
            raw_failed = sum(1 for c in classes if c == "fail")
            failed = max(1, raw_failed) if self.fatal_error is not None else raw_failed
            run_outcome = _vd.compute_run_outcome(
                passed_stages=passed, failed_stages=failed, inconclusive_stages=impossible, total_stages=expected,
                has_fatal_error=self.fatal_error is not None, explicit_ok=(active_done == expected and failed == 0 and impossible == 0),
            )
            run_ok = run_outcome == "pass"
            await _sh._refresh_osp_web_forensics(self.device)
            failure_kind = _vd.resolve_failure_kind(
                outcome=run_outcome, fatal_error=self.fatal_error or "",
                stages=[o.model_dump() for o in self.stage_outcomes],
            )
            total_wall = (
                float(self.active_reporter.total_wall_sec())
                if callable(getattr(self.active_reporter, "total_wall_sec", None))
                else round(time.monotonic() - self._run_started_mono, 3)
            )
            meta = {
                **self.base_run_meta,
                **({"fatal_error": self.fatal_error} if self.fatal_error else {}),
                **({"setup_forensics": self.setup_forensics} if self.setup_forensics else {}),
                **({"replan_count": self.replan_count} if self.replan_count > 0 else {}),
                "total_wall_sec": total_wall,
                "planned_stage_count": expected,
                "pending_stage_count": len(self.pending_steps),
                "superseded_stage_count": len(self.superseded_stage_indices),
                **({"failure_kind": failure_kind} if failure_kind else {}),
                **({"attempted_write_tools": write_tools} if write_tools else {}),
                **({"token_usage": token_tracker.to_dict(), "total_tokens": token_tracker.total_tokens} if token_tracker.has_usage else {}),
            }
            if self.device.platform == "web":
                from skydive_ext.report.forensics import _freeze_web_state

                web_state = _freeze_web_state(self.device)
                ms = web_state.get("mock_summary")
                if any(web_state.get(k) for k in ("cookie_warnings", "console_errors", "http_errors", "failed_requests")) or (
                    isinstance(ms, dict) and (ms.get("total_rules") or ms.get("total_hits"))
                ):
                    meta["web_forensics"] = web_state
            ledger_list = self.active_auditor.ledger.to_list() if hasattr(self.active_auditor, "ledger") else []
            # Stop recording before write_final so recording.mp4 is flushed and linked into digest/report.html.
            await self._finalize_recording()
            summary = _rs.RunSummary(
                run_id=self.run_id, case_name=self.cfg.case_name, platform=self.device.platform, serial=self.device.serial,
                ok=run_ok, passed=run_ok, outcome=run_outcome, passed_stages=passed, failed_stages=failed,
                impossible_stages=impossible, inconclusive_count=impossible, total_stages=active_done,
                total_steps=self.total_steps_count, wall_ms=round((time.monotonic() - (self.post_login_t0 or time.monotonic())) * 1000.0, 1),
                total_wall_sec=total_wall, failure_kind=failure_kind, attempted_write_tools=write_tools,
                recording_path=self.recording_path, stages=self.stage_outcomes, started_at_ms=self.started_at_ms,
                finished_at_ms=_sh._now_ms(), has_write_action=self.run_has_write_action, cross_stage_ledger=ledger_list, meta=meta,
            )
            if hasattr(self.active_reporter, "write_final"):
                wrote = False
                write_err: str | None = None
                try:
                    wrote = self.active_reporter.write_final(summary) is not None or (self.run_dir / "report.html").exists()
                except Exception as exc:
                    write_err = str(exc)
                    _log.exception("Failed to write final report artifacts for %s", self.run_id)
                if wrote:
                    if not summary.report_path:
                        summary = summary.model_copy(update={"report_path": "report.html"})
                    if (self.run_dir / "summary.json").exists():
                        with contextlib.suppress(Exception):
                            summary = _rs.RunSummary.model_validate_json((self.run_dir / "summary.json").read_text(encoding="utf-8"))
                else:
                    err_meta = dict(summary.meta)
                    err_meta["report_write_error"] = write_err or "write_final returned None without creating report.html"
                    summary = summary.model_copy(update={"report_path": None, "meta": err_meta})
                    with contextlib.suppress(OSError):
                        (self.run_dir / "summary.json").write_text(
                            summary.model_dump_json(indent=2), encoding="utf-8"
                        )
            else:
                _sh._emit_to_reporter(self.active_reporter, summary)
            return _sh._redact_report_model(summary)
        finally:
            ACTIVE_TOKEN_TRACKER.reset(token_ctx)
            if callable(set_sw_rep := getattr(self.device, "set_target_switch_reporter", None)):
                set_sw_rep(None)
            coros = [
                self.forensics.aclose(),
                self.peak_monitor.stop() if self.peak_monitor is not None else None,
                self._finalize_recording(),
                self.active_auditor.aclose() if (self.owns_auditor and self.active_auditor is not None) else None,
                self.active_llm.aclose() if (self.owns_llm and self.active_llm is not None) else None,
                *self._on_close_callbacks,
            ]
            await _safe_shutdown(coros, timeout_s=self.cfg.shutdown_timeout_s)


async def run_session(**kwargs: Any) -> _rs.RunSummary:
    return await SessionCoordinator(**kwargs).run()
