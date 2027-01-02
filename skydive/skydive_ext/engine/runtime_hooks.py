"""Zero-intrusion runtime hooks over upstream skydive_agent (zero edits to skydive/upstream/)."""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from skydive_agent.actions.executor import ActionExecutor
from skydive_agent.agent.runtime import SkyDiveRuntime
from skydive_agent.audio.asr import FastASR
from skydive_agent.config import AppConfig
from skydive_agent.context.history_store import HistoryStore
from skydive_agent.llm.client import DualModeLLM
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame, format_ts

from . import runtime_loop_guard as _lg
from . import runtime_media as _rm
from ._runtime_alerts import (
    VisualOscillationDetector,
    chrome_bar_diff_ratio,
    consume_pending_alert_note,
    local_patch_diff_ratio,
    luma_diff_64x36,
    visual_diff_ratio,
)
from .credentials import DEFAULT_MAX_STEPS_PER_TASK, mask_secrets, redact_value, resolve_stateful_kv
from .llm_hooks import (
    ExtDualModeLLM,
    ExtPostActionReflector,
    MobileScreenFrame,
    RedactedHistoryStore,
    _detect_mobile_cycle,
    _exec_with_target_gen,
    _wrap_mobile_frame,
    install_upstream_guards,
    validate_reflection_payload,
)
from .parser_ext import MobileLineActionParser
from .profiles import ModelProfile, resolve_profile
from .prompts import build_mobile_system_prompt

_is_readonly_app_tool_result = _lg.is_readonly_app_tool_result


def _apply_runtime_defaults(app_cfg: AppConfig, profile: ModelProfile) -> None:
    if app_cfg.agent.max_steps_per_task == 36:
        app_cfg.agent.max_steps_per_task = DEFAULT_MAX_STEPS_PER_TASK
    if app_cfg.vad.backend == "silero":
        app_cfg.vad.backend = "energy"
    if app_cfg.asr.mode == "local":
        app_cfg.asr.mode = "mock"
    if app_cfg.agent.coord_space not in ("pixel", "normalized") or (profile.dialect == "qwen4" and app_cfg.agent.coord_space == "pixel"):
        app_cfg.agent.coord_space = profile.coord_space
    if profile.dialect == "qwen4":
        for attr, dv, pa in (("max_tokens", 131072, "context_max_tokens"), ("reserve_output_tokens", 4096, "reserve_output_tokens"), ("evict_high_ratio", 0.90, "evict_high_ratio"), ("image_token_estimate", 900, "image_token_estimate")):
            if getattr(app_cfg.context, attr) == dv:
                setattr(app_cfg.context, attr, getattr(profile, pa))


class ExtSkyDiveRuntime(SkyDiveRuntime):
    """Zero-intrusion mobile SkyDiveRuntime with on_trouble reflection, WAN prefix cache, and red crosshair."""

    def __init__(
        self, cfg: AppConfig | None = None, *, llm: DualModeLLM | None = None, asr: FastASR | None = None,
        executor: ActionExecutor | None = None, history: HistoryStore | None = None,
        frame_provider: Callable[[int], ScreenFrame] | None = None,
        fresh_frame_provider: Callable[[int], ScreenFrame | Awaitable[ScreenFrame] | None] | None = None,
        platform: str = "android", target_package: str = "", global_urls: dict[str, str] | None = None,
        toolkit_instructions: str = "", system_prompt: str | None = None, profile: ModelProfile | None = None,
        allow_reflect_tools: bool = False, single_action_per_turn: bool = True, raw_goal: str = "",
        execution_context_provider: Callable[[], str] | None = None,
        page_health_provider: Callable[[], Awaitable[str | None]] | None = None,
        supports_system_alert: bool | None = None, stateful_kv: bool | None = None, secrets: Sequence[str] = (),
    ) -> None:
        from skydive_ext.extensions import get_active_extension, invoke_flexible

        install_upstream_guards()
        self._secrets, app_cfg = [s for s in secrets if s], cfg or AppConfig()
        base_for_kv = getattr(getattr(llm, "cfg", None), "base_url", "") or app_cfg.llm.base_url or ""
        self.stateful_kv = (
            bool(stateful_kv) if stateful_kv is not None
            else True if (llm is not None and getattr(llm, "stateful_kv", False))
            else resolve_stateful_kv(explicit=None, base_url=base_for_kv, model=app_cfg.llm.model or "", dialect=app_cfg.llm.dialect or "")
        )
        self.profile = profile or resolve_profile(app_cfg.llm.dialect, app_cfg.llm.model)
        _apply_runtime_defaults(app_cfg, self.profile)
        self.platform, self.target_package = platform, target_package
        self.global_urls = dict(global_urls) if global_urls is not None else None
        self.allow_reflect_tools, self.single_action_per_turn = allow_reflect_tools, single_action_per_turn
        hist = history or RedactedHistoryStore(app_cfg.context.runs_dir, include_legacy_sessions=False, secrets=self._secrets)
        ext_factory = get_active_extension().llm_client_factory
        eff_llm = llm or (
            invoke_flexible(ext_factory, app_cfg.llm, profile=self.profile, stateful_kv=self.stateful_kv)
            if ext_factory is not None else None
        ) or ExtDualModeLLM(app_cfg.llm, profile=self.profile, stateful_kv=self.stateful_kv)
        super().__init__(
            app_cfg, llm=eff_llm, asr=asr, executor=executor, history=hist,
            frame_provider=frame_provider, fresh_frame_provider=fresh_frame_provider,
        )
        self.memory.set_system_prompt(
            system_prompt or build_mobile_system_prompt(
                platform=platform, coord_space=self.cfg.agent.coord_space,
                toolkit_instructions=toolkit_instructions, urls=self.global_urls,
                supports_system_alert=supports_system_alert,
            )
        )  # type: ignore[arg-type]
        self.reflector = ExtPostActionReflector(
            self.llm, coord_space=self.cfg.agent.coord_space, allow_tools=allow_reflect_tools,
            target_package=target_package, global_urls=self.global_urls, raw_goal=raw_goal,
            execution_context_provider=execution_context_provider,
        )
        self._page_health_provider = page_health_provider
        self._next_stage_bounds: tuple[int, int, int | None, float | None] = (0, 0, None, None)
        initial_turns = _rm.kept_memory_turns(self.memory)
        self._context_turn_count, self._last_turn_role = initial_turns, ("assistant" if initial_turns > 0 else "")
        self._finalized_turn_idx, self._prior_stages_summary, self._last_stage_goal = 0, "", ""
        self._last_visual_target_gen: int | None = None
        self._last_stage_observation_note = ""
        self._stage_last_action_point: tuple[int, int] | None = None
        self._oscillation_detector = VisualOscillationDetector()

    def _store_captured_frame(self, frame: ScreenFrame, label: str) -> ScreenFrame:
        self._frame_seq += 1
        self._latest_frame = saved = self.history.save_frame(_rm.build_captured_frame(frame, self._frame_seq), label=label)
        self._notify_frame_sync(saved, label)
        return saved

    def add_secrets(self, secrets: Sequence[str]) -> None:
        if new_items := [s for s in secrets if s and s not in self._secrets]:
            self._secrets.extend(new_items)
            if hasattr(self.history, "add_secrets"):
                self.history.add_secrets(self._secrets)  # type: ignore[attr-defined]

    async def _collect_page_health_note(self) -> str:
        if self._page_health_provider is None:
            return ""
        with contextlib.suppress(Exception):
            return str(await asyncio.wait_for(self._page_health_provider(), timeout=2.0) or "").strip()
        return ""

    async def diagnose_for_replan(
        self, *, goal: str, failure_status: str, failure_error: str = "", frame: ScreenFrame | None = None
    ) -> tuple[bool, str]:
        loop_note = _lg.build_replan_diagnosis_note(
            failure_status=failure_status, failure_error=failure_error,
            health_note=await self._collect_page_health_note(),
            alert_note=consume_pending_alert_note(self.executor), observation_note=self._last_stage_observation_note,
        )
        wrapped = _wrap_mobile_frame(frame) if frame is not None else None
        report = await self.reflector.evaluate(
            goal=goal, step=0, action_results=[], memory=self.memory,
            post_action_frame=wrapped if (wrapped and wrapped.jpeg_bytes) else None,
            history_path=str(self.history.history_path), loop_note=loop_note,
            coord_space=self.cfg.agent.coord_space, allow_tools=self.allow_reflect_tools,
        )
        self._last_reflection = report.decision
        req = bool(getattr(self.reflector, "last_replan_requested", False))
        return req, str(getattr(self.reflector, "last_replan_reason", "") or report.decision.next_action_plan or "")

    def set_next_stage_bounds(
        self, *, min_gui_actions: int = 0, sub_step_count: int = 0,
        max_steps: int | None = None, deadline_monotonic: float | None = None,
    ) -> None:
        self._next_stage_bounds = (
            max(0, int(min_gui_actions)), max(0, int(sub_step_count)),
            max(1, int(max_steps)) if max_steps is not None else None,
            float(deadline_monotonic) if deadline_monotonic is not None else None,
        )

    def _is_lan_llm(self) -> bool:
        return bool(self.stateful_kv or getattr(self.llm, "stateful_kv", False))

    def _append_user_turn(self, text: str, *, frame: ScreenFrame | None = None, tag: str = "") -> None:
        bump = 2 if getattr(self, "_last_turn_role", "") == "user" else 1
        self.memory.append_user(text, frame=frame, tag=tag)
        self._context_turn_count, self._last_turn_role = int(getattr(self, "_context_turn_count", 0)) + bump, "user"

    def _append_assistant_turn(self, text: str, *, tag: str = "") -> None:
        self.memory.append_assistant(text, tag=tag)
        self._context_turn_count, self._last_turn_role = int(getattr(self, "_context_turn_count", 0)) + 1, "assistant"

    def _prune_images_if_above(self, keep_recent_frames: int, min_attached: int) -> int:
        return _rm.prune_images_if_above(
            self.memory, keep_recent_frames=keep_recent_frames, min_attached=min_attached,
            is_lan_llm=self._is_lan_llm(), dedup_enabled=bool(getattr(self.llm, "_dedup_enabled", False)),
        )

    def prune_stage_images(self, keep_recent_frames: int = 3) -> int:
        keep = max(1, int(keep_recent_frames))
        return self._prune_images_if_above(keep, keep + 1)

    def finalize_session_memory(self) -> int:
        return _rm.redact_memory_turns(self.memory, start_idx=0)[0]

    def record_tool_stage(self, *, goal: str, command_raw: str, ok: bool = True, summary: str = "") -> None:
        cg, cc, cs = mask_secrets(goal.strip()), mask_secrets(command_raw.strip()) or "noop", mask_secrets(summary.strip())
        prior, self._prior_stages_summary = (f"Completed prior stages: {self._prior_stages_summary}\n" if self._prior_stages_summary else ""), ""
        st = f"OK ({cs})" if (ok and cs) else ("OK" if ok else f"ERR ({cs or 'failed'})")
        self._append_user_turn(f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\n{prior}Goal: {cg}\nDeterministic stage tool executed: {cc} -> {st}", frame=None, tag="tool_stage_prompt")
        self._append_assistant_turn(cc, tag="tool_stage_reply")
        with contextlib.suppress(Exception):
            self.history.log_user_input(f"[TOOL_STAGE] {cg} -> {cc} ({st})", source="runner")

    def reset_stage_context(self, completed_summary: str = "", *, clear_turns: bool = False) -> int:
        if self._is_lan_llm():
            return 0
        if clear_turns:
            self._oscillation_detector.reset()
            dropped = _rm.kept_memory_turns(self.memory, fallback=int(getattr(self, "_context_turn_count", 0)))
            if dropped > 0:
                self.memory.clear()
            self._finalized_turn_idx, self._last_stage_goal = 0, ""
            self._context_turn_count, self._last_turn_role = 0, ""
            self._prior_stages_summary = mask_secrets(completed_summary.strip(), tuple(self._secrets))
            return dropped
        _, cur_len = _rm.redact_memory_turns(self.memory, start_idx=int(getattr(self, "_finalized_turn_idx", 0)))
        pruned = 0 if getattr(self.llm, "_dedup_enabled", False) else self._compact_in_stage_images(stage_start_turn=0)
        self._finalized_turn_idx = cur_len
        return pruned

    _luma_diff_64x36 = staticmethod(luma_diff_64x36)
    _local_patch_diff_ratio = staticmethod(local_patch_diff_ratio)
    _visual_diff_ratio = staticmethod(visual_diff_ratio)
    _chrome_bar_diff_ratio = staticmethod(chrome_bar_diff_ratio)
    _annotate_pointer_marker = staticmethod(_rm.annotate_pointer_marker)
    _format_observation_facts = staticmethod(_lg.format_observation_facts)

    async def _ensure_server_max_model_len(self) -> None:
        if getattr(self, "_server_len_checked", False) or not hasattr(self.llm, "detect_max_model_len"):
            self._server_len_checked = True
            return
        self._server_len_checked = True
        with contextlib.suppress(Exception):
            detected = await asyncio.wait_for(self.llm.detect_max_model_len(), timeout=3.5)  # type: ignore[attr-defined]
            if isinstance(detected, int) and detected > 0:
                if detected >= 4096 and (self.profile.dialect == "qwen4" or self._is_lan_llm()) and detected > self.memory.cfg.max_tokens:
                    self.memory.cfg.max_tokens = min(detected, 262144)
                self.memory.set_server_max_model_len(detected)

    async def _stream_fast_turn(
        self, step: int, *, turn_target_gen: int | None = None
    ) -> tuple[list[ActionCommand], list[str], ActionCommand | None, asyncio.Task[ActionResult] | None, float]:
        parser = MobileLineActionParser(target_package=self.target_package, global_urls=self.global_urls, max_wait_ms=self.profile.wait_clamp_ms)
        raw_chunks, parsed_cmds = [], []
        early_cmd, early_task, early_at, early_checked, aborted = None, None, 0.0, False, True
        try:
            async for delta in self.llm.stream_fast_action(self.memory.messages()):
                if self._cancel_event.is_set():
                    break
                raw_chunks.append(delta)
                if newly := parser.feed(delta):
                    parsed_cmds.extend(newly)
                    if self.single_action_per_turn and not early_checked:
                        early_checked = True
                        if parsed_cmds[0].verb.lower() not in _lg.EARLY_SKIP_VERBS:
                            early_cmd, early_at = parsed_cmds[0], time.monotonic()
                            await self._emit("action.emit", step=step, raw=early_cmd.raw, verb=early_cmd.verb, args=early_cmd.args, **_rm.frame_dims_extra(self._latest_frame))
                            early_task = asyncio.create_task(_exec_with_target_gen(self.executor, early_cmd, self._latest_frame, turn_target_gen))
            if not self._cancel_event.is_set():
                parsed_cmds.extend(parser.flush())
                aborted = False
        except Exception as exc:
            await self._emit("llm_timeout" if getattr(exc, "error_code", "") == "LLM_TIMEOUT" else "llm_error", step=step, message=str(exc), error_code=str(getattr(exc, "error_code", "") or ""))
            raise
        finally:
            if aborted and early_task is not None and not early_task.done():
                early_task.cancel()
                with contextlib.suppress(BaseException):
                    await early_task
                early_task = None
        if self.single_action_per_turn and len(parsed_cmds) > 1:
            parsed_cmds = [early_cmd if early_cmd is not None else parsed_cmds[0]]
        return parsed_cmds, raw_chunks, early_cmd, early_task, early_at

    def _compact_in_stage_images(self, *, stage_start_turn: int = 0, keep_recent: int = _rm.IN_STAGE_IMAGE_KEEP_RECENT, batch_size: int = 4) -> int:
        return 0 if self._is_lan_llm() else _rm.compact_in_stage_images(self.memory, stage_start_turn=stage_start_turn, keep_recent=keep_recent, batch_size=batch_size)

    def _compute_page_changed(self, pre_jpg: bytes, curr_jpg: bytes, step_results: list[ActionResult]) -> bool:
        changed, next_pt = _lg.compute_page_changed(
            pre_jpg, curr_jpg, step_results, platform=self.platform, executor=self.executor,
            prior_action_point=getattr(self, "_stage_last_action_point", None),
        )
        if next_pt is not None:
            self._stage_last_action_point = next_pt
        return changed

    async def _build_loop_note(self, **kwargs: Any) -> str:
        return _lg.build_loop_note(**kwargs, health_note=await self._collect_page_health_note(), alert_note=consume_pending_alert_note(self.executor))

    async def _execute_step_commands(
        self, step: int, parsed_cmds: list[ActionCommand], early_cmd: ActionCommand | None,
        early_task: asyncio.Task[ActionResult] | None, turn_target_gen: int | None,
        fast_usage: dict[str, Any], ttft_ms: float | None,
    ) -> list[ActionResult]:
        step_results: list[ActionResult] = []
        for cmd in parsed_cmds:
            if early_task is not None and cmd is early_cmd:
                res, early_task = await early_task, None
            else:
                await self._emit("action.emit", step=step, raw=cmd.raw, verb=cmd.verb, args=cmd.args, **_rm.frame_dims_extra(self._latest_frame))
                if cmd.verb == "wait":
                    tw0 = time.perf_counter()
                    await asyncio.sleep(max(50, min(int(cmd.args.get("ms", 600)), 2500)) / 1000.0)
                    if hasattr(self.executor, "last_settled_frame"):
                        self.executor.last_settled_frame = None
                    res = ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - tw0) * 1000.0)
                elif cmd.verb in ("unreachable", "fail"):
                    res = ActionResult(command=cmd, ok=False, error=str(cmd.args.get("text") or cmd.verb))
                else:
                    res = await _exec_with_target_gen(self.executor, cmd, self._latest_frame, turn_target_gen)
            step_results.append(res)
            await self._emit("action.result", step=step, usage=fast_usage, ttft_ms=round(ttft_ms, 1) if ttft_ms is not None else None, **res.to_dict())
        return step_results

    async def _run_goal(
        self, goal: str, *, source: str, proactive_watch: bool = False, watch_frame: ScreenFrame | None = None,
        change_ratio: float = 0.0, early_partial: bool = False,
    ) -> dict[str, Any]:
        del proactive_watch, watch_frame, change_ratio, early_partial
        await self._ensure_server_max_model_len()
        self._tasks_processed, self._user_request_count, self._last_stage_goal = self._tasks_processed + 1, self._user_request_count + 1, goal
        await self._emit("task.started", goal=goal, source=source)
        need_init = self._frame_provider is not None or self.cfg.agent.auto_capture_screen or self._latest_frame is None
        raw_init = await asyncio.to_thread(self._capture_if_enabled, "initial") if need_init else self._latest_frame
        initial_frame, self._last_visual_target_gen = _rm.wrap_frame_with_target_gen(
            raw_init, getattr(getattr(self.executor, "device", None), "active_target_generation", None)
        )
        guard, self._next_stage_bounds = _lg.StageLoopGuard.from_bounds(self._next_stage_bounds, self.cfg.agent), (0, 0, None, None)
        all_steps, burst_results = [], []
        from_reflect = outcome_unknown_hit = False
        active_plan = pending_summary = final_error = replan_reason = ""
        final_status, pending_frame, last_dims = "max_steps", None, None
        last_clean_jpg = initial_frame.jpeg_bytes if (initial_frame and initial_frame.jpeg_bytes) else None
        self._stage_last_action_point = None
        self._oscillation_detector.reset()
        if initial_frame is not None:
            self._oscillation_detector.observe(initial_frame)
        stage_start_turn = _rm.kept_memory_turns(self.memory, fallback=int(getattr(self, "_context_turn_count", 0)))
        self._context_turn_count = max(int(getattr(self, "_context_turn_count", 0)), stage_start_turn)

        try:
            while guard.has_budget():
                if self._cancel_event.is_set():
                    final_status = "stopped"
                    break
                if guard.stage_deadline is not None and time.monotonic() >= guard.stage_deadline:
                    final_status, final_error = "timeout", "wall_budget_exceeded"
                    break
                guard.step += 1
                attach, pending_frame = (initial_frame, pending_frame) if guard.step == 1 else (pending_frame, None)
                last_dims, res_line = _rm.resolve_step_frame_note(guard.step, attach, last_dims, coord_space=self.cfg.agent.coord_space)
                prior_summary, self._prior_stages_summary = (self._prior_stages_summary, "") if guard.step == 1 else ("", self._prior_stages_summary)
                fast_text = _lg.build_fast_step_prompt(
                    guard, goal=goal, from_reflect=from_reflect, active_plan=active_plan, pending_summary=pending_summary,
                    res_line=res_line, prior_stages_summary=prior_summary, alert_note=consume_pending_alert_note(self.executor),
                )
                pending_summary, from_reflect = "", False
                wrapped_attach, self._last_visual_target_gen = _rm.wrap_frame_with_target_gen(attach, self._last_visual_target_gen)
                if wrapped_attach is not None:
                    self._last_visual_seq_seen = wrapped_attach.seq
                turn_target_gen = self._last_visual_target_gen
                self._append_user_turn(fast_text, frame=wrapped_attach, tag=f"fast_prompt_step_{guard.step}")

                parsed_cmds, raw_chunks, early_cmd, early_task, early_at = await self._stream_fast_turn(guard.step, turn_target_gen=turn_target_gen)
                if self._cancel_event.is_set():
                    final_status = "stopped"
                    break
                fast_usage, ttft_ms = dict(self.llm.last_usage), self.llm.last_ttft_ms
                started_mono = early_at if early_task is not None else time.monotonic()
                started_wall = time.time() - max(0.0, time.monotonic() - started_mono)
                step_results = await self._execute_step_commands(guard.step, parsed_cmds, early_cmd, early_task, turn_target_gen, fast_usage, ttft_ms)
                self.memory.record_usage(fast_usage)
                raw_act = "\n".join(c.raw for c in parsed_cmds).strip() or mask_secrets("".join(raw_chunks).strip()) or "noop"
                self.history.log_actions(guard.step, raw_act, step_results, ttft_ms=ttft_ms)
                self._append_assistant_turn(raw_act, tag=f"fast_reply_step_{guard.step}")
                step_rec = _lg.make_step_record(guard.step, step_results, fast_usage=fast_usage, ttft_ms=ttft_ms)
                if (term := _lg.check_terminal_step_result(step_results)) is not None:
                    all_steps.append(step_rec)
                    final_status, final_error, outcome_unknown_hit = term
                    break
                if step_results and (pt := _lg.extract_stage_action_point(step_results)) is not None:
                    self._stage_last_action_point = pt

                signals = _lg.classify_step_results(step_results, self.executor)
                guard.record_step_signals(signals)
                pre_jpg, raw_post, post_frame = last_clean_jpg, None, None
                if signals.had_gui:
                    fresh_after = _rm.compute_post_action_fresh_after(self.executor, action_started_mono=started_mono, action_started_wall=started_wall, stale_gen=signals.stale_gen)
                    raw_post, _ = await self._capture_post_action_frame(f"after_step_{guard.step}", fresh_after=fresh_after)
                    if raw_post is not None and raw_post.jpeg_bytes:
                        if signals.is_wait:
                            guard.on_wait_visual_progress(pre_jpg, raw_post.jpeg_bytes)
                        last_clean_jpg = raw_post.jpeg_bytes
                    post_frame, self._last_visual_target_gen = _rm.wrap_frame_with_target_gen(raw_post, self._last_visual_target_gen)

                page_changed = self._compute_page_changed(pre_jpg, raw_post.jpeg_bytes, step_results) if (signals.had_gui and not signals.is_wait and pre_jpg is not None and raw_post is not None and raw_post.jpeg_bytes) else False
                if signals.gui_effect:
                    guard.record_unchanged(page_changed)
                step_rec["page_changed"], step_rec["unchanged_frame_count"] = (bool(page_changed) if signals.gui_effect else None), guard.unchanged_frame_count
                if signals.had_gui and not signals.is_wait:
                    await self._emit("action.effect", step=guard.step, page_changed=bool(page_changed), unchanged_frame_count=guard.unchanged_frame_count, actions=[r.to_dict() for r in step_results])
                marker_pt: tuple[int, int] | None = None
                if post_frame is not None and signals.gui_effect:
                    post_frame, marker_pt = _rm.annotate_post_action_frame(raw_post, post_frame, getattr(self.executor, "last_settled_frame", None), step_results, coord_space=self.cfg.agent.coord_space, annotate_fn=self._annotate_pointer_marker)

                burst_results.extend(step_results)
                cycle_len, osc_alert = guard.observe_effect(step_results, gui_effect=signals.gui_effect, page_changed=page_changed, raw_post=raw_post, oscillation_detector=self._oscillation_detector)
                trigger = guard.evaluate_trigger(
                    platform=self.platform, signals=signals, step_results=step_results, burst_results=burst_results,
                    context_turn_count=self._context_turn_count, cycle_len=cycle_len, osc_alert=osc_alert, reflect_mode=self.cfg.agent.reflect_mode,
                )
                if trigger.should_continue_fast:
                    pending_frame, from_reflect = (None if signals.is_readonly_tool else post_frame), False
                    pending_summary = _lg.format_step_summary(step_results, marker_pt=marker_pt, platform=self.platform, is_readonly_tool=signals.is_readonly_tool, executor=self.executor, gui_effect=signals.gui_effect, page_changed=page_changed, unchanged_frame_count=guard.unchanged_frame_count)
                    all_steps.append(step_rec)
                    self._compact_in_stage_images(stage_start_turn=stage_start_turn)
                    continue
                if not trigger.should_reflect:
                    all_steps.append(step_rec)
                    final_status = "max_steps" if trigger.hit_step_cap else "completed"
                    break

                guard.premature_reflected = guard.premature_reflected or trigger.premature
                loop_note = await self._build_loop_note(**guard.loop_note_kwargs(trigger, signals=signals, page_changed=page_changed, cycle_len=cycle_len, osc_alert=osc_alert))
                await self._emit("reflection.started", step=guard.step)
                report = await self.reflector.evaluate(
                    goal=goal, step=guard.step, action_results=burst_results, memory=self.memory,
                    post_action_frame=post_frame, history_path=str(self.history.history_path),
                    loop_note=loop_note, coord_space=self.cfg.agent.coord_space, allow_tools=self.allow_reflect_tools,
                )
                burst_was_wait = bool(burst_results) and all(r.command.verb == "wait" for r in burst_results)
                burst_results.clear()
                from_reflect, decision = True, report.decision
                replan_req, req_reason = bool(getattr(self.reflector, "last_replan_requested", False)), str(getattr(self.reflector, "last_replan_reason", "") or "")
                guard.after_reflection(trigger=trigger, burst_was_wait=burst_was_wait, should_continue=decision.should_continue, task_completed=decision.task_completed, replan_req=replan_req)
                self._last_reflection = decision
                self.history.log_reflection(guard.step, decision, elapsed_ms=report.elapsed_ms, reasoning_preview=report.reasoning_content)
                ev_extra = {"replan": True, "replan_reason": req_reason} if replan_req else {}
                await self._emit("reflection.json", step=guard.step, decision=decision.model_dump(), elapsed_ms=round(report.elapsed_ms, 1), usage=report.usage, **ev_extra)
                all_steps.append({**step_rec, "reflection": decision.model_dump(), "reflection_elapsed_ms": round(report.elapsed_ms, 1)})
                if (outcome := _lg.resolve_reflection_outcome(decision, replan_req=replan_req, req_reason=req_reason)) is not None:
                    final_status, final_error, replan_reason = outcome
                    break
                active_plan, live = decision.next_action_plan, self._latest_frame
                pending_frame = _wrap_mobile_frame(live) if (_rm.should_attach_fresh_live_frame(post_frame, live) and live is not None) else None
                if pending_frame is not None and live is not None:
                    last_clean_jpg = live.jpeg_bytes
                self._compact_in_stage_images(stage_start_turn=stage_start_turn)

            if final_status != "stopped":
                self._prune_images_if_above(3, max(_rm.COMPACT_IMAGE_HIGH_WATERMARK, getattr(self.profile, "wan_prune_threshold", _rm.COMPACT_IMAGE_HIGH_WATERMARK)))
            self._last_stage_observation_note = self._format_observation_facts(all_steps)
            result = _lg.build_stage_result_payload(status=final_status, goal=goal, total_steps=guard.step, history_file=str(self.history.history_path), steps=all_steps, context=self.memory.stats(), last_reflection=self._last_reflection, replan_reason=replan_reason, error=final_error, outcome_unknown=outcome_unknown_hit)
            await self._emit("task.completed", status=final_status, goal=goal, total_steps=guard.step)
            return redact_value(result, tuple(self._secrets))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            exc_status, err_code = _lg.classify_runtime_exception(exc)
            self._last_stage_observation_note = self._format_observation_facts(all_steps)
            await self._emit("error", message=str(exc), goal=goal, step=guard.step)
            await self._emit("task.completed", status=exc_status, goal=goal, total_steps=guard.step)
            return _lg.build_stage_result_payload(status=exc_status, goal=goal, total_steps=guard.step, history_file=str(self.history.history_path), steps=all_steps, context=self.memory.stats(), error=str(exc), error_code=err_code)
        finally:
            self.last_action_finished_at, self._state, self._current_goal = time.monotonic(), "idle", None


__all__ = [
    "ExtDualModeLLM", "ExtPostActionReflector", "ExtSkyDiveRuntime", "MobileScreenFrame",
    "RedactedHistoryStore", "_detect_mobile_cycle", "_is_readonly_app_tool_result",
    "_wrap_mobile_frame", "install_upstream_guards", "validate_reflection_payload",
]
