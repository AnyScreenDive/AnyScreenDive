"""Zero-intrusion runtime hooks over upstream skydive_agent (zero edits to skydive/upstream/)."""

from __future__ import annotations

import asyncio
import io
import time
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

from PIL import Image, ImageDraw
from skydive_agent.actions.executor import ActionExecutor
from skydive_agent.agent.runtime import SkyDiveRuntime
from skydive_agent.audio.asr import FastASR
from skydive_agent.config import AppConfig
from skydive_agent.context.history_store import HistoryStore
from skydive_agent.llm.client import DualModeLLM
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame, format_ts

from skydive_ext.devices.protocol import extract_frame_target_meta

from ._runtime_alerts import (
    consume_pending_alert_note,
    find_fatal_write_action,
    visual_diff_ratio,
)
from .credentials import DEFAULT_MAX_STEPS_PER_TASK, mask_secrets, redact_value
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

_MARKER_VERBS = frozenset({"click", "tap", "double_click", "right_click", "long_press", "move", "scroll"})


class ExtSkyDiveRuntime(SkyDiveRuntime):
    """App-agnostic S1 fast-action + S2 reflection runtime with explicit stateful_kv gating."""

    def __init__(
        self,
        cfg: AppConfig | None = None,
        *,
        llm: DualModeLLM | None = None,
        asr: FastASR | None = None,
        executor: ActionExecutor | None = None,
        history: HistoryStore | None = None,
        frame_provider: Callable[[int], ScreenFrame] | None = None,
        fresh_frame_provider: Callable[[int], ScreenFrame | Awaitable[ScreenFrame] | None] | None = None,
        platform: str = "desktop",
        target_package: str = "",
        global_urls: dict[str, str] | None = None,
        toolkit_instructions: str = "",
        system_prompt: str | None = None,
        profile: ModelProfile | None = None,
        stateful_kv: bool = False,
        supports_system_alert: bool | None = None,
        secrets: Sequence[str] = (),
    ) -> None:
        install_upstream_guards()
        self._secrets = [s for s in secrets if s]
        self.stateful_kv = bool(stateful_kv)
        app_cfg = cfg or AppConfig()
        if app_cfg.agent.max_steps_per_task == 36:
            app_cfg.agent.max_steps_per_task = DEFAULT_MAX_STEPS_PER_TASK
        if app_cfg.vad.backend == "silero":
            app_cfg.vad.backend = "energy"
        if app_cfg.asr.mode == "local":
            app_cfg.asr.mode = "mock"
        self.profile = profile or resolve_profile(app_cfg.llm.dialect, app_cfg.llm.model)
        self.platform = platform
        self.target_package = target_package
        self.global_urls = dict(global_urls) if global_urls is not None else None
        if app_cfg.agent.coord_space not in ("pixel", "normalized"):
            app_cfg.agent.coord_space = self.profile.coord_space
        hist = history or RedactedHistoryStore(app_cfg.context.runs_dir, include_legacy_sessions=False, secrets=self._secrets)
        eff_llm = llm or ExtDualModeLLM(app_cfg.llm, profile=self.profile, stateful_kv=self.stateful_kv)
        super().__init__(app_cfg, llm=eff_llm, asr=asr, executor=executor, history=hist)
        self.reflector = ExtPostActionReflector(eff_llm)
        self._frame_provider = frame_provider
        self._fresh_frame_provider = fresh_frame_provider
        self._sys_prompt = system_prompt or build_mobile_system_prompt(
            platform=platform,  # type: ignore[arg-type]
            coord_space=app_cfg.agent.coord_space,
            urls=self.global_urls,
            toolkit_instructions=toolkit_instructions,
            supports_system_alert=supports_system_alert,
        )
        self.memory.set_system_prompt(self._sys_prompt)
        self._stage_bounds: tuple[int | None, float | None] = (None, None)

    def set_stage_bounds(self, *, max_steps: int | None = None, deadline_monotonic: float | None = None) -> None:
        self._stage_bounds = (
            max(1, int(max_steps)) if max_steps is not None else None,
            float(deadline_monotonic) if deadline_monotonic is not None else None,
        )

    def _can_prune_images(self, min_attached: int) -> bool:
        if self.stateful_kv:
            return False
        return self.memory.stats()["attached_images"] > min_attached

    def prune_stage_images(self, keep_recent_frames: int = 3) -> int:
        keep = max(1, int(keep_recent_frames))
        return self.memory.prune_old_images(keep_recent_frames=keep) if self._can_prune_images(keep + 1) else 0

    def reset_stage_context(self, completed_summary: str = "", *, clear_turns: bool = False) -> int:
        del completed_summary
        if self.stateful_kv:
            return 0
        if clear_turns:
            dropped = int(self.memory.stats().get("kept_turns", 0))
            if dropped > 0:
                self.memory.clear()
            return dropped
        return self.memory.prune_old_images(keep_recent_frames=0)

    def record_tool_stage(self, *, goal: str, command_raw: str, ok: bool = True, summary: str = "") -> None:
        st = f"OK ({mask_secrets(summary.strip())})" if (ok and summary.strip()) else ("OK" if ok else f"ERR ({mask_secrets(summary.strip()) or 'failed'})")
        self.memory.append_user(
            f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\nGoal: {mask_secrets(goal.strip())}\nExecuted tool: {mask_secrets(command_raw.strip())} -> {st}",
            frame=None,
            tag="tool_stage_prompt",
        )
        self.memory.append_assistant(mask_secrets(command_raw.strip()) or "noop", tag="tool_stage_reply")

    @staticmethod
    def _annotate_pointer_marker(
        frame: ScreenFrame | None,
        step_results: list[ActionResult],
        *,
        coord_space: str = "pixel",
    ) -> tuple[ScreenFrame | None, tuple[int, int] | None]:
        if frame is None or not frame.jpeg_bytes:
            return frame, None
        pt: tuple[int, int] | None = None
        for r in reversed(step_results):
            if r.command.verb.lower() in _MARKER_VERBS and "x" in r.command.args and "y" in r.command.args:
                rx, ry = float(r.command.args["x"]), float(r.command.args["y"])
                if coord_space == "normalized":
                    pt = (int(round(rx * frame.width / 1000.0)), int(round(ry * frame.height / 1000.0)))
                else:
                    pt = (int(round(rx)), int(round(ry)))
                break
        if pt is None:
            return frame, None
        try:
            with Image.open(io.BytesIO(frame.jpeg_bytes)) as im:
                rgb = im.convert("RGB")
                draw = ImageDraw.Draw(rgb)
                x, y = pt
                r = 12
                draw.ellipse((x - r, y - r, x + r, y + r), outline=(239, 68, 68), width=3)
                draw.line((x - r - 6, y, x + r + 6, y), fill=(239, 68, 68), width=2)
                draw.line((x, y - r - 6, x, y + r + 6), fill=(239, 68, 68), width=2)
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=80)
                jpg = buf.getvalue()
            tg, tid = extract_frame_target_meta(frame)
            return (
                MobileScreenFrame(
                    jpeg_bytes=jpg,
                    width=frame.width,
                    height=frame.height,
                    seq=frame.seq,
                    ts=frame.ts,
                    mime_type="image/jpeg",
                    saved_path=frame.saved_path,
                    display_bounds=frame.display_bounds,
                    display_id=frame.display_id,
                    target_generation=tg,
                    target_id=tid,
                ),
                pt,
            )
        except Exception:
            return frame, pt

    async def _capture_current_frame(self, max_edge: int) -> ScreenFrame | None:
        if self._fresh_frame_provider is not None:
            fr = self._fresh_frame_provider(max_edge)
            if asyncio.iscoroutine(fr) or hasattr(fr, "__await__"):
                fr = await fr  # type: ignore[misc]
            if fr is not None:
                return _wrap_mobile_frame(fr)  # type: ignore[arg-type]
        if self._frame_provider is not None:
            fr = self._frame_provider(max_edge)
            if fr is not None:
                return _wrap_mobile_frame(fr)
        return None

    async def run_task(self, goal: str, *, initial_frame: ScreenFrame | None = None) -> dict[str, Any]:
        step = 0
        all_steps: list[dict[str, Any]] = []
        sigs: list[str] = []
        verbs_hist: list[frozenset[str]] = []
        trans_hist: list[bool] = []
        max_steps_bound, deadline_mono = self._stage_bounds
        max_steps = max_steps_bound or self.cfg.agent.max_steps_per_task
        parser = MobileLineActionParser(
            target_package=self.target_package,
            global_urls=self.global_urls,
            max_wait_ms=self.profile.wait_clamp_ms,
        )
        pending_frame = _wrap_mobile_frame(initial_frame) if initial_frame is not None else None
        final_status = "max_steps"
        final_error = ""
        outcome_unknown_hit = False
        replan_reason = ""
        last_alert = ""

        try:
            await self._emit("task.started", goal=goal)
            while step < max_steps:
                if deadline_mono is not None and time.monotonic() >= deadline_mono:
                    final_status = "wall_budget"
                    break
                frame = pending_frame or await self._capture_current_frame(self.profile.watch_max_edge)
                if frame is None:
                    final_status, final_error = "error", "No frame available"
                    break
                step += 1
                alert_prefix = f"{last_alert}\n" if last_alert else ""
                last_alert = ""
                prompt = (
                    f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\n"
                    f"Screen: {frame.width}x{frame.height}\n{alert_prefix}Goal: {goal}"
                )
                self.memory.set_system_prompt(self._sys_prompt)
                self.memory.append_user(prompt, frame=frame, tag=f"step_{step}")
                messages = self.memory.messages()
                chunks: list[str] = []
                async for tok in self.llm.stream_fast_action(messages):
                    chunks.append(tok)
                raw_reply = "".join(chunks).strip()
                self.memory.append_assistant(raw_reply, tag=f"reply_{step}")
                cmds = [*parser.feed(raw_reply), *parser.flush()]
                if not cmds:
                    continue
                cmd = cmds[0]
                if cmd.verb == "done":
                    final_status = "completed"
                    break
                if cmd.verb in ("unreachable", "fail"):
                    final_status = "impossible" if cmd.verb == "unreachable" else "error"
                    final_error = str(cmd.args.get("text") or cmd.verb)
                    break

                prev_jpg = frame.jpeg_bytes
                tg, _ = extract_frame_target_meta(frame)
                res = await _exec_with_target_gen(self.executor, cmd, frame, tg)
                step_results = [res]
                all_steps.append({"step": step, "command": cmd.raw, "ok": res.ok, "error": res.error})
                await self._emit("action.result", step=step, result=res.to_dict())
                last_alert = consume_pending_alert_note(self.executor)
                if (fatal_hit := find_fatal_write_action(step_results)) is not None:
                    f_res, is_unk = fatal_hit
                    outcome_unknown_hit = is_unk
                    final_status = "error"
                    final_error = "outcome_unknown" if is_unk else str(f_res.error or "fatal_tool_error")
                    break

                post_raw = await self._capture_current_frame(self.profile.watch_max_edge)
                transitioned = bool(post_raw and visual_diff_ratio(prev_jpg, post_raw.jpeg_bytes) >= 0.03)
                sigs.append(cmd.raw.strip().lower())
                verbs_hist.append(frozenset({cmd.verb.lower()}))
                trans_hist.append(transitioned)
                cycle = _detect_mobile_cycle(sigs, verbs_hist, trans_hist)
                if cycle > 0 or not res.ok:
                    report = await self.reflector.evaluate(
                        goal=goal,
                        step=step,
                        action_results=step_results,
                        memory=self.memory,
                        post_action_frame=post_raw,
                        loop_note=f"Loop detected (period={cycle})." if cycle > 0 else "",
                    )
                    if getattr(self.reflector, "last_replan_requested", False):
                        final_status = "replan"
                        replan_reason = str(getattr(self.reflector, "last_replan_reason", "") or "")
                        break
                    if report.decision.task_completed:
                        final_status = "completed"
                        break
                    if not report.decision.should_continue:
                        plan_txt = report.decision.next_action_plan.strip()
                        final_status = "impossible" if plan_txt.lower().startswith("unreachable") else "paused"
                        final_error = plan_txt
                        break
                pending_frame, _ = self._annotate_pointer_marker(post_raw, step_results, coord_space=self.cfg.agent.coord_space)

            result: dict[str, Any] = {
                "status": final_status,
                "goal": goal,
                "total_steps": step,
                "steps": all_steps,
                "context": self.memory.stats(),
            }
            if replan_reason:
                result["replan_reason"] = replan_reason
            if final_error:
                result["error"] = final_error
            if outcome_unknown_hit:
                result["outcome_unknown"] = True
            await self._emit("task.completed", status=final_status, goal=goal, total_steps=step)
            return redact_value(result, tuple(self._secrets))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self._emit("error", message=str(exc), goal=goal, step=step)
            return {"status": "error", "goal": goal, "total_steps": step, "error": str(exc), "steps": all_steps}


__all__ = [
    "ActionCommand",
    "ExtDualModeLLM",
    "ExtPostActionReflector",
    "ExtSkyDiveRuntime",
    "MobileScreenFrame",
    "RedactedHistoryStore",
    "_detect_mobile_cycle",
    "_wrap_mobile_frame",
    "install_upstream_guards",
    "validate_reflection_payload",
]
