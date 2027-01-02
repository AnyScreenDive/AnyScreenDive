"""Zero-intrusion runtime hooks over upstream skydive_agent (zero edits to skydive/upstream/)."""

from __future__ import annotations

import asyncio
import contextlib
import io
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any

from PIL import Image, ImageDraw
from skydive_agent.actions.executor import ActionExecutor, _catmull_rom_smooth
from skydive_agent.agent.runtime import SkyDiveRuntime
from skydive_agent.audio.asr import FastASR
from skydive_agent.config import AppConfig
from skydive_agent.context.history_store import HistoryStore
from skydive_agent.llm.client import DualModeLLM
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame, format_ts

from skydive_ext.devices.protocol import extract_frame_target_meta

from ._runtime_alerts import (
    VisualOscillationDetector,
    assess_page_change,
    chrome_bar_diff_ratio,
    consume_pending_alert_note,
    extract_action_point,
    find_fatal_write_action,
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

_OVERLAY_VERBS = frozenset({"pen", "marker", "label", "caption", "clear"})
_EARLY_SKIP_VERBS = frozenset({"done", "unreachable", "fail", "wait", "noop", "say", "escalate"})
_POINTER_VERBS = frozenset({"click", "tap", "double_click", "right_click", "long_press", "move", "hover"})
_TEXT_KEY_VERBS = frozenset({"type", "input_text", "press", "clear_text", "paste"})
_MOBILE_PATCH_VERBS = _POINTER_VERBS | frozenset({"type", "input_text", "clear_text", "paste"})
_WEB_PATCH_VERBS = _MOBILE_PATCH_VERBS | frozenset({"press"})
_MARKER_VERBS = frozenset({"click", "double_click", "right_click", "long_press", "move", "scroll"})
_MOBILE_LOCAL_THRESHOLD = 0.002
_FULL_CHANGE_THRESHOLD = 0.004
_TEXT_BAND_HALF_HEIGHT = 48
_IN_STAGE_IMAGE_KEEP_RECENT = 7
_COMPACT_IMAGE_HIGH_WATERMARK = 24
_COMPACT_PROMPT_TOKEN_HIGH_WATERMARK = 60_000
_FAST_OUTPUT_HINT = 'Emit ONE command (or `done "<observed facts or ok>"` once done). No thinking, prose, or markdown.'


def _is_readonly_app_tool_result(result: ActionResult, executor: Any = None) -> bool:
    """Classify read-only `app_tool` calls strictly from `ToolSpec.read_only` metadata (zero name whitelist)."""
    if result.command.verb.lower() != "app_tool":
        return False
    meta = getattr(result, "meta", None)
    if isinstance(meta, Mapping) and meta.get("read_only") is True:
        return True
    tool_name = str(result.command.args.get("name") or "").strip()
    if not tool_name or executor is None:
        return False
    tk_fn = getattr(executor, "_active_toolkit", None)
    tk = tk_fn() if callable(tk_fn) else getattr(executor, "toolkit", None)
    if tk is None:
        return False
    if callable(ro_fn := getattr(tk, "is_read_only_tool", None)):
        with contextlib.suppress(Exception):
            if ro_fn(tool_name) is True:
                return True
    if callable(list_fn := getattr(tk, "list_tools", None)):
        with contextlib.suppress(Exception):
            spec = next((s for s in list_fn() if str(getattr(s, "name", "")).strip() == tool_name), None)
            if spec is not None and bool(getattr(spec, "read_only", False)):
                return True
    return False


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
        if stateful_kv is not None:
            self.stateful_kv = bool(stateful_kv)
        elif llm is not None and getattr(llm, "stateful_kv", False):
            self.stateful_kv = True
        else:
            self.stateful_kv = resolve_stateful_kv(
                explicit=None,
                base_url=base_for_kv,
                model=app_cfg.llm.model or "",
                dialect=app_cfg.llm.dialect or "",
            )
        if app_cfg.agent.max_steps_per_task == 36:
            app_cfg.agent.max_steps_per_task = DEFAULT_MAX_STEPS_PER_TASK
        if app_cfg.vad.backend == "silero":
            app_cfg.vad.backend = "energy"
        if app_cfg.asr.mode == "local":
            app_cfg.asr.mode = "mock"
        self.profile = profile or resolve_profile(app_cfg.llm.dialect, app_cfg.llm.model)
        self.platform, self.target_package = platform, target_package
        self.global_urls = dict(global_urls) if global_urls is not None else None
        self.allow_reflect_tools, self.single_action_per_turn = allow_reflect_tools, single_action_per_turn
        if app_cfg.agent.coord_space not in ("pixel", "normalized") or (
            self.profile.dialect == "qwen4" and app_cfg.agent.coord_space == "pixel"
        ):
            app_cfg.agent.coord_space = self.profile.coord_space
        if self.profile.dialect == "qwen4":
            for attr, dv, pa in (
                ("max_tokens", 131072, "context_max_tokens"), ("reserve_output_tokens", 4096, "reserve_output_tokens"),
                ("evict_high_ratio", 0.90, "evict_high_ratio"), ("image_token_estimate", 900, "image_token_estimate"),
            ):
                if getattr(app_cfg.context, attr) == dv:
                    setattr(app_cfg.context, attr, getattr(self.profile, pa))
        hist = history or RedactedHistoryStore(app_cfg.context.runs_dir, include_legacy_sessions=False, secrets=self._secrets)
        ext_factory = get_active_extension().llm_client_factory
        eff_llm = llm or (
            invoke_flexible(ext_factory, app_cfg.llm, profile=self.profile, stateful_kv=self.stateful_kv)
            if ext_factory is not None
            else None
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
        self._finalized_turn_idx, self._prior_stages_summary, self._last_stage_goal = 0, "", ""
        self._last_visual_target_gen: int | None = None
        self._last_stage_observation_note = ""
        self._stage_last_action_point: tuple[int, int] | None = None
        self._oscillation_detector = VisualOscillationDetector()

    def _store_captured_frame(self, frame: ScreenFrame, label: str) -> ScreenFrame:
        self._frame_seq += 1
        tg, tid = extract_frame_target_meta(frame)
        seq_fr = MobileScreenFrame(
            frame.jpeg_bytes, frame.width, frame.height, self._frame_seq, frame.ts, frame.mime_type,
            display_bounds=getattr(frame, "display_bounds", None), display_id=getattr(frame, "display_id", None),
            target_generation=tg, target_id=tid,
        )
        self._latest_frame = saved = self.history.save_frame(seq_fr, label=label)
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

    def _consume_pending_alert_note(self) -> str:
        return consume_pending_alert_note(self.executor)

    async def diagnose_for_replan(
        self, *, goal: str, failure_status: str, failure_error: str = "", frame: ScreenFrame | None = None
    ) -> tuple[bool, str]:
        loop_note = (
            f"Stage ended with status={failure_status} ({failure_error or 'no error'}). Inspect the live screenshot "
            "against [Original User Case] and [Execution Progress] (including any [Recovery History]). "
            "Set replan=true ONLY if there is a concrete, immediately actionable UI recovery strategy that has NOT "
            "already been tried and failed (e.g. use an alternate entry or control, undo/clear a conflicting state, "
            "or fix a missed prerequisite). Set replan=false immediately if the blocker is an "
            "objective account/permission/asset lock, requires passively waiting or repeatedly refreshing for "
            "multi-minute external/backend settlement, or if no distinct actionable UI alternative remains."
        )
        if health_note := await self._collect_page_health_note():
            loop_note = f"{loop_note}\n{health_note}"
        if alert_note := self._consume_pending_alert_note():
            loop_note = f"{loop_note}\n{alert_note}"
        if self._last_stage_observation_note:
            loop_note = f"{loop_note}\n{self._last_stage_observation_note}"
        wrapped = _wrap_mobile_frame(frame) if frame is not None else None
        report = await self.reflector.evaluate(
            goal=goal, step=0, action_results=[], memory=self.memory,
            post_action_frame=wrapped if (wrapped and wrapped.jpeg_bytes) else None,
            history_path=str(self.history.history_path), loop_note=loop_note,
            coord_space=self.cfg.agent.coord_space, allow_tools=self.allow_reflect_tools,
        )
        self._last_reflection = report.decision
        req = bool(getattr(self.reflector, "last_replan_requested", False))
        reason = str(getattr(self.reflector, "last_replan_reason", "") or report.decision.next_action_plan or "")
        return req, reason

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

    def _can_prune_images(self, min_attached: int) -> bool:
        if self._is_lan_llm() or getattr(self.llm, "_dedup_enabled", False):
            return False
        return self.memory.stats()["attached_images"] > min_attached

    def _prune_images_clean(self, keep_recent_frames: int) -> int:
        turns = getattr(self.memory, "_turns", None)
        if not isinstance(turns, list) or not turns:
            return 0
        seen, pruned, keep = 0, 0, max(0, int(keep_recent_frames))
        for turn in reversed(turns):
            frames = list(turn.all_frames()) if callable(getattr(turn, "all_frames", None)) else (
                [turn.frame] if getattr(turn, "frame", None) is not None else []
            )
            if not frames:
                continue
            if seen < keep:
                seen += len(frames)
                continue
            turn.frame = None
            if hasattr(turn, "extra_frames") and isinstance(turn.extra_frames, list):
                turn.extra_frames.clear()
            pruned += len(frames)
        if pruned and hasattr(self.memory, "_prefix_epoch"):
            self.memory._prefix_epoch += 1
        return pruned

    def _maybe_prune_images(self) -> int:
        thresh = max(_COMPACT_IMAGE_HIGH_WATERMARK, getattr(self.profile, "wan_prune_threshold", _COMPACT_IMAGE_HIGH_WATERMARK))
        return self._prune_images_clean(3) if self._can_prune_images(thresh) else 0

    def prune_stage_images(self, keep_recent_frames: int = 3) -> int:
        keep = max(1, int(keep_recent_frames))
        return self._prune_images_clean(keep) if self._can_prune_images(keep + 1) else 0

    def _memory_turns(self, start_idx: int = 0) -> list[Any]:
        turns = getattr(self.memory, "_turns", None)
        return turns[max(0, min(start_idx, len(turns))) :] if isinstance(turns, list) and turns else []

    def _redact_memory_turns(self, *, start_idx: int = 0) -> int:
        mutated = 0
        for turn in self._memory_turns(start_idx):
            if isinstance(old := getattr(turn, "text", ""), str) and old and (new := mask_secrets(old)) != old:
                turn.text, mutated = new, mutated + 1
        return mutated

    def finalize_session_memory(self) -> int:
        return self._redact_memory_turns(start_idx=0)

    def record_tool_stage(self, *, goal: str, command_raw: str, ok: bool = True, summary: str = "") -> None:
        cg, cc, cs = mask_secrets(goal.strip()), mask_secrets(command_raw.strip()) or "noop", mask_secrets(summary.strip())
        prior = f"Completed prior stages: {self._prior_stages_summary}\n" if self._prior_stages_summary else ""
        self._prior_stages_summary = ""
        st = f"OK ({cs})" if (ok and cs) else ("OK" if ok else f"ERR ({cs or 'failed'})")
        self.memory.append_user(
            f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\n{prior}Goal: {cg}\nDeterministic stage tool executed: {cc} -> {st}",
            frame=None, tag="tool_stage_prompt",
        )
        self.memory.append_assistant(cc, tag="tool_stage_reply")
        with contextlib.suppress(Exception):
            self.history.log_user_input(f"[TOOL_STAGE] {cg} -> {cc} ({st})", source="runner")

    def reset_stage_context(self, completed_summary: str = "", *, clear_turns: bool = False) -> int:
        if self._is_lan_llm():
            return 0
        turns = getattr(self.memory, "_turns", None)
        cur_len = len(turns) if isinstance(turns, list) else 0
        if clear_turns:
            self._oscillation_detector.reset()
            dropped = int(self.memory.stats().get("kept_turns", 0))
            if dropped > 0:
                self.memory.clear()
            self._finalized_turn_idx, self._last_stage_goal = 0, ""
            self._prior_stages_summary = mask_secrets(completed_summary.strip(), tuple(self._secrets))
            return dropped
        if self._finalized_turn_idx > cur_len:
            self._finalized_turn_idx = 0
        self._redact_memory_turns(start_idx=self._finalized_turn_idx)
        pruned = 0 if getattr(self.llm, "_dedup_enabled", False) else self._compact_in_stage_images(stage_start_turn=0)
        self._finalized_turn_idx = len(turns) if isinstance(turns, list) else 0
        return pruned

    _luma_diff_64x36 = staticmethod(luma_diff_64x36)
    _local_patch_diff_ratio = staticmethod(local_patch_diff_ratio)
    _visual_diff_ratio = staticmethod(visual_diff_ratio)
    _chrome_bar_diff_ratio = staticmethod(chrome_bar_diff_ratio)

    @staticmethod
    def _annotate_pointer_marker(
        frame: ScreenFrame | None, step_results: list[ActionResult], *, coord_space: str = "pixel"
    ) -> tuple[ScreenFrame | None, tuple[int, int] | None]:
        if frame is None:
            return None, None
        pt: tuple[int, int] | None = None
        for r in reversed(step_results):
            v, a = r.command.verb.lower(), r.command.args
            if v in _MARKER_VERBS and "x" in a and "y" in a:
                pt = (int(a["x"]), int(a["y"]))
                break
            if v == "drag" and "x2" in a and "y2" in a:
                pt = (int(a["x2"]), int(a["y2"]))
                break
        ink = [r.command for r in step_results if r.ok and r.command.verb.lower() in ("circle", "ellipse", "stroke")]
        if pt is None and not ink:
            return _wrap_mobile_frame(frame), None
        try:
            rgb = getattr(frame, "rgb", None)
            if rgb is not None and frame.width > 0 and frame.height > 0 and len(rgb) == int(frame.width) * int(frame.height) * 3:
                im = Image.frombytes("RGB", (int(frame.width), int(frame.height)), rgb).copy()
            else:
                with Image.open(io.BytesIO(frame.jpeg_bytes)) as raw_im:
                    im = raw_im.convert("RGB")
            w, h, draw = im.size[0], im.size[1], ImageDraw.Draw(im)

            def _map_xy(x: float, y: float) -> tuple[float, float]:
                if coord_space == "pixel":
                    return max(0.0, min(float(w - 1), float(x))), max(0.0, min(float(h - 1), float(y)))
                return max(0.0, min(1000.0, float(x))) / 1000.0 * max(1, w - 1), max(0.0, min(1000.0, float(y))) / 1000.0 * max(1, h - 1)

            for cmd in ink:
                if cmd.verb.lower() == "stroke":
                    pts = [_map_xy(float(p[0]), float(p[1])) for p in (cmd.args.get("points") or ()) if len(p) >= 2]
                    if len(smooth := _catmull_rom_smooth(pts)) >= 2:
                        draw.line(smooth, fill=(56, 189, 248), width=5)
            if pt is not None:
                mx, my = _map_xy(pt[0], pt[1])
                cx, cy, rad = int(round(mx)), int(round(my)), 15
                draw.ellipse((cx - rad - 1, cy - rad - 1, cx + rad + 1, cy + rad + 1), outline=(255, 255, 255), width=2)
                draw.ellipse((cx - rad, cy - rad, cx + rad, cy + rad), outline=(255, 32, 32), width=2)
                for seg in ((cx - rad - 8, cy, cx - rad - 1, cy), (cx + rad + 1, cy, cx + rad + 8, cy),
                            (cx, cy - rad - 8, cx, cy - rad - 1), (cx, cy + rad + 1, cx, cy + rad + 8)):
                    draw.line(seg, fill=(255, 32, 32), width=2)
                draw.ellipse((cx - 2, cy - 2, cx + 2, cy + 2), fill=(255, 32, 32))
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=70)
            tg, tid = extract_frame_target_meta(frame)
            return MobileScreenFrame(
                jpeg_bytes=buf.getvalue(), width=w, height=h, seq=frame.seq, ts=frame.ts,
                mime_type="image/jpeg", saved_path=frame.saved_path,
                display_bounds=getattr(frame, "display_bounds", None),
                display_id=getattr(frame, "display_id", None),
                target_generation=tg, target_id=tid,
            ), pt
        except Exception:
            return _wrap_mobile_frame(frame), pt

    def _res_note(self, fr: ScreenFrame | None) -> str:
        if fr is None:
            return ""
        if self.cfg.agent.coord_space == "pixel":
            return f"Screenshot resolution: {fr.width}x{fr.height} pixels (X in 0..{fr.width}, Y in 0..{fr.height}).\n"
        return "Coordinates: normalized 0..1000.\n"

    async def _ensure_server_max_model_len(self) -> None:
        if getattr(self, "_server_len_checked", False):
            return
        self._server_len_checked = True
        if not hasattr(self.llm, "detect_max_model_len"):
            return
        with contextlib.suppress(Exception):
            detected = await asyncio.wait_for(self.llm.detect_max_model_len(), timeout=3.5)  # type: ignore[attr-defined]
            if isinstance(detected, int) and detected > 0:
                if detected >= 4096 and (self.profile.dialect == "qwen4" or self._is_lan_llm()) and detected > self.memory.cfg.max_tokens:
                    self.memory.cfg.max_tokens = min(detected, 262144)
                self.memory.set_server_max_model_len(detected)

    async def _stream_fast_turn(
        self, step: int, *, turn_target_gen: int | None = None
    ) -> tuple[list[ActionCommand], list[str], ActionCommand | None, asyncio.Task[ActionResult] | None, float]:
        parser = MobileLineActionParser(
            target_package=self.target_package, global_urls=self.global_urls, max_wait_ms=self.profile.wait_clamp_ms
        )
        raw_chunks: list[str] = []
        parsed_cmds: list[ActionCommand] = []
        early_cmd: ActionCommand | None = None
        early_task: asyncio.Task[ActionResult] | None = None
        early_at, early_checked, aborted = 0.0, False, True
        try:
            async for delta in self.llm.stream_fast_action(self.memory.messages()):
                if self._cancel_event.is_set():
                    break
                raw_chunks.append(delta)
                if newly := parser.feed(delta):
                    parsed_cmds.extend(newly)
                    if self.single_action_per_turn and not early_checked:
                        early_checked = True
                        if parsed_cmds[0].verb.lower() not in _EARLY_SKIP_VERBS:
                            early_cmd, early_at = parsed_cmds[0], time.monotonic()
                            await self._emit(
                                "action.emit", step=step, raw=early_cmd.raw, verb=early_cmd.verb, args=early_cmd.args,
                                **({"frame_width": int(self._latest_frame.width), "frame_height": int(self._latest_frame.height)} if self._latest_frame is not None and getattr(self._latest_frame, "width", 0) > 0 and getattr(self._latest_frame, "height", 0) > 0 else {}),
                            )
                            early_task = asyncio.create_task(_exec_with_target_gen(self.executor, early_cmd, self._latest_frame, turn_target_gen))
            if not self._cancel_event.is_set():
                parsed_cmds.extend(parser.flush())
                aborted = False
        except Exception as exc:
            await self._emit(
                "llm_timeout" if getattr(exc, "error_code", "") == "LLM_TIMEOUT" else "llm_error",
                step=step, message=str(exc), error_code=str(getattr(exc, "error_code", "") or ""),
            )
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

    def _compact_in_stage_images(
        self, *, stage_start_turn: int = 0, keep_recent: int = _IN_STAGE_IMAGE_KEEP_RECENT, batch_size: int = 4
    ) -> int:
        """Bound in-stage image context without mutating historical turn text (preserves remote KV prefix)."""
        if self._is_lan_llm():
            return 0
        turns = getattr(self.memory, "_turns", None)
        if not isinstance(turns, list) or not turns:
            return 0
        all_img_indices = [
            idx for idx, turn in enumerate(turns)
            if (callable(af := getattr(turn, "all_frames", None)) and af())
            or getattr(turn, "frame", None) is not None
        ]
        stats = self.memory.stats() if callable(getattr(self.memory, "stats", None)) else {}
        est_tokens = 0
        if isinstance(stats, Mapping):
            raw_tok = stats.get("estimated_tokens")
            if raw_tok is None:
                raw_tok = stats.get("prompt_tokens")
            if isinstance(raw_tok, int | float) and not isinstance(raw_tok, bool):
                est_tokens = int(raw_tok)
        if len(all_img_indices) < _COMPACT_IMAGE_HIGH_WATERMARK and est_tokens <= _COMPACT_PROMPT_TOKEN_HIGH_WATERMARK:
            return 0
        start = max(0, min(int(stage_start_turn), len(turns)))
        img_indices = [idx for idx in all_img_indices if idx >= start]
        keep, batch = max(1, int(keep_recent)), max(1, int(batch_size))
        if len(img_indices) < keep + 1 + batch:
            return 0
        protected = {img_indices[0], *img_indices[-keep:]}
        pruned = 0
        for idx in img_indices:
            if idx in protected:
                continue
            turn = turns[idx]
            frames = list(turn.all_frames()) if callable(getattr(turn, "all_frames", None)) else (
                [turn.frame] if getattr(turn, "frame", None) is not None else []
            )
            if not frames:
                continue
            turn.frame = None
            if hasattr(turn, "extra_frames") and isinstance(turn.extra_frames, list):
                turn.extra_frames.clear()
            pruned += len(frames)
        if pruned and hasattr(self.memory, "_prefix_epoch"):
            self.memory._prefix_epoch += 1
        return pruned

    def _compute_page_changed(self, pre_jpg: bytes, curr_jpg: bytes, step_results: list[ActionResult]) -> bool:
        for r in step_results:
            meta = getattr(r, "meta", None)
            if isinstance(meta, Mapping) and meta.get("dom_state_changed") is True:
                return True
        dev = getattr(self.executor, "device", None)
        if step_results and all(r.command.verb.lower() == "scroll" for r in step_results) and getattr(dev, "last_scroll_moved", None) is False:
            return False
        if bool(getattr(dev, "last_input_state_changed", False)):
            return True
        has_text_key = any(r.command.verb.lower() in _TEXT_KEY_VERBS for r in step_results)
        band_hh = _TEXT_BAND_HALF_HEIGHT if has_text_key else None
        if self.platform == "web":
            prior = getattr(self, "_stage_last_action_point", None)
            anchor = extract_action_point(step_results, verbs=_WEB_PATCH_VERBS, prior_point=prior)
            if anchor is not None:
                self._stage_last_action_point = anchor[0]
            return assess_page_change(
                pre_jpg, curr_jpg, anchor[0] if anchor is not None else None,
                full_threshold=_FULL_CHANGE_THRESHOLD,
                local_threshold=_MOBILE_LOCAL_THRESHOLD,
                radius=anchor[1] if anchor is not None else 48,
                horizontal_band_half_height=band_hh,
            ).changed
        if getattr(self.executor, "last_action_is_video_feed", False):
            return self._chrome_bar_diff_ratio(pre_jpg, curr_jpg) >= 0.08
        prior = getattr(self, "_stage_last_action_point", None)
        anchor = extract_action_point(
            step_results, verbs=_MOBILE_PATCH_VERBS, include_drag_endpoint=True, prior_point=prior
        )
        if anchor is not None:
            self._stage_last_action_point = anchor[0]
        return assess_page_change(
            pre_jpg, curr_jpg, anchor[0] if anchor is not None else None,
            full_threshold=_FULL_CHANGE_THRESHOLD,
            local_threshold=_MOBILE_LOCAL_THRESHOLD,
            radius=80,
            horizontal_band_half_height=band_hh,
        ).changed

    def _remember_stage_action_point(self, step_results: list[ActionResult]) -> None:
        anchor = extract_action_point(step_results, verbs=_POINTER_VERBS)
        if anchor is not None:
            self._stage_last_action_point = anchor[0]

    async def _build_loop_note(
        self, *, premature: bool, web_zero_later: bool, gui_actions_count: int, stage_sub_count: int,
        hit_wait_cap: bool, consecutive_waits: int, cycle_len: int, recent_sigs: list[str], has_real: bool,
        page_changed: bool | None = None, unchanged_frame_count: int = 0, oscillation_alert: str = "",
    ) -> str:
        if premature:
            note = (
                "Executor emitted done immediately on step 1 with 0 GUI actions in a later stage. Verify strictly "
                "from the LIVE screenshot (not earlier stages in history) whether this stage's operational goal is "
                "ALREADY visibly satisfied; if not, set task_completed=false, should_continue=true, and specify the exact next action."
                if web_zero_later else
                f"Executor emitted done after only {gui_actions_count} GUI actions, but this stage has {stage_sub_count} "
                "sequential sub-steps. Verify from the screenshot and history whether ALL sub-steps were genuinely "
                "completed; if any sub-step was skipped, set task_completed=false, should_continue=true, and specify the exact next action."
            )
        elif hit_wait_cap:
            note = (
                f"Fast executor waited {consecutive_waits} times in a row. Check the live screenshot against the "
                "stage goal: if the stage intentionally requires continuing to wait/observe for an async update "
                "or timer, set should_continue=true with a concise wait instruction; otherwise inspect whether "
                "the page is stuck loading, blocked by a modal, or needs a different action."
            )
        elif cycle_len > 0:
            note = f"Fast executor repeated the same action pattern ({' -> '.join(recent_sigs[-cycle_len:])})."
        else:
            note = "" if has_real else "Fast executor emitted noop without completing the goal."
        if page_changed is not None:
            fact = (
                f"Last GUI action objective effect: page_changed={'true' if page_changed else 'false'}, "
                f"unchanged_frame_count={unchanged_frame_count}."
            )
            note = f"{note} {fact}".strip() if note else fact
        if health_note := await self._collect_page_health_note():
            g = (
                "Use [Browser Page Health] to distinguish slow network loading (inflight > 0 or recent responses "
                "arriving -> keep waiting without navigating away from the target URL) from a real idle error/white-screen "
                "(reload current URL or stop)."
            )
            if "[Browser Recent Clicks" in health_note:
                g += " Use [Browser Recent Clicks] exact DOM center coordinates when correcting mis-clicks on small or dense controls."
            note = f"{note}\n{g}\n{health_note}" if note else f"{g}\n{health_note}"
        if alert_note := self._consume_pending_alert_note():
            note = f"{note}\n{alert_note}" if note else alert_note
        if oscillation_alert:
            note = f"{note}\n{oscillation_alert}" if note else oscillation_alert
        return note

    @staticmethod
    def _format_observation_facts(steps: list[dict[str, Any]], *, limit: int = 8) -> str:
        lines: list[str] = []
        for rec in steps[-limit:]:
            acts = "; ".join(
                f"{a.get('raw') or a.get('verb')} -> {'OK' if a.get('ok') else 'ERR(' + str(a.get('error') or 'unknown') + ')'}"
                for a in (rec.get("actions") or ()) if isinstance(a, dict)
            )
            bits = [acts] if acts else []
            if rec.get("page_changed") is not None:
                bits.append(f"page_changed={'true' if rec.get('page_changed') else 'false'}")
            if isinstance(rec.get("unchanged_frame_count"), int):
                bits.append(f"unchanged_frame_count={rec['unchanged_frame_count']}")
            if bits:
                lines.append(f"- step {rec.get('step')}: " + " | ".join(bits))
        return "[Recent stage action observations]\n" + "\n".join(lines) if lines else ""

    async def _run_goal(
        self, goal: str, *, source: str, proactive_watch: bool = False, watch_frame: ScreenFrame | None = None,
        change_ratio: float = 0.0, early_partial: bool = False,
    ) -> dict[str, Any]:
        del proactive_watch, watch_frame, change_ratio, early_partial
        await self._ensure_server_max_model_len()
        self._tasks_processed += 1
        self._user_request_count += 1
        self._last_stage_goal = goal
        await self._emit("task.started", goal=goal, source=source)
        need_init = self._frame_provider is not None or self.cfg.agent.auto_capture_screen or self._latest_frame is None
        raw_init = await asyncio.to_thread(self._capture_if_enabled, "initial") if need_init else self._latest_frame
        initial_frame = _wrap_mobile_frame(raw_init) if raw_init is not None else None
        init_tg = initial_frame.target_generation if initial_frame is not None else None
        self._last_visual_target_gen = init_tg if init_tg is not None else getattr(getattr(self.executor, "device", None), "active_target_generation", None)
        step = action_steps = wait_steps = burst_steps = consecutive_waits = gui_actions_count = 0
        unchanged_frame_count = 0
        all_steps: list[dict[str, Any]] = []
        burst_results: list[ActionResult] = []
        recent_sigs, recent_verbs, recent_trans = [], [], []
        any_gui = from_reflect = premature_reflected = outcome_unknown_hit = False
        active_plan = pending_summary = final_error = replan_reason = ""
        final_status, pending_frame, last_dims = "max_steps", None, None
        last_clean_jpg = initial_frame.jpeg_bytes if (initial_frame and initial_frame.jpeg_bytes) else None
        self._stage_last_action_point = None
        self._oscillation_detector.reset()
        if initial_frame is not None:
            self._oscillation_detector.observe(initial_frame)
        stage_start_turn = len(self._memory_turns(0))
        stage_min_gui, stage_sub_count, override_max_steps, stage_deadline = self._next_stage_bounds
        self._next_stage_bounds = (0, 0, None, None)
        max_steps = max(1, int(override_max_steps if override_max_steps is not None else self.cfg.agent.max_steps_per_task))
        max_wait_steps, wait_reflect_thresh, burst_cap = max(12, max_steps), 4, max(1, int(self.cfg.agent.fast_burst_max_steps))

        try:
            while action_steps < max_steps and wait_steps < max_wait_steps:
                if self._cancel_event.is_set():
                    final_status = "stopped"
                    break
                if stage_deadline is not None and time.monotonic() >= stage_deadline:
                    final_status, final_error = "timeout", "wall_budget_exceeded"
                    break
                step += 1
                attach = initial_frame if step == 1 else pending_frame
                if step > 1:
                    pending_frame = None
                if step == 1:
                    if attach is not None:
                        last_dims = (attach.width, attach.height)
                    prior = f"Completed prior stages: {self._prior_stages_summary}\n" if self._prior_stages_summary else ""
                    self._prior_stages_summary = ""
                    fast_text = (
                        f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\n{prior}Goal: {goal}\n"
                        f"{self._res_note(attach)}Step: {action_steps + 1}/{max_steps}\n{_FAST_OUTPUT_HINT}"
                    )
                else:
                    res_line = ""
                    if attach is not None and (attach.width, attach.height) != last_dims:
                        last_dims, res_line = (attach.width, attach.height), self._res_note(attach)
                    if from_reflect:
                        prev_line = f"Previous action: {pending_summary}\n" if pending_summary else ""
                        fast_text = f"[MODE: FAST_ACTION]\nGoal: {goal}\n{res_line}Step: {step}/{max_steps}\n{prev_line}Execute next_action_plan: {active_plan}\n"
                    else:
                        plan_line = f"Active plan: {active_plan}\n" if active_plan else ""
                        fast_text = (
                            f"[MODE: FAST_ACTION]\nGoal: {goal}\n{res_line}Step: {action_steps + 1}/{max_steps} "
                            f"(fast {burst_steps + 1}/{burst_cap})\nPrevious action: {pending_summary}\n{plan_line}"
                        )
                pending_summary, from_reflect = "", False
                if alert_note := self._consume_pending_alert_note():
                    fast_text = f"{fast_text.rstrip()}\n{alert_note}\n"
                wrapped_attach = _wrap_mobile_frame(attach) if attach is not None else None
                if wrapped_attach is not None:
                    self._last_visual_seq_seen = wrapped_attach.seq
                    if wrapped_attach.target_generation is not None:
                        self._last_visual_target_gen = wrapped_attach.target_generation
                turn_target_gen = wrapped_attach.target_generation if (wrapped_attach is not None and wrapped_attach.target_generation is not None) else self._last_visual_target_gen
                self.memory.append_user(fast_text, frame=wrapped_attach, tag=f"fast_prompt_step_{step}")

                parsed_cmds, raw_chunks, early_cmd, early_task, early_at = await self._stream_fast_turn(step, turn_target_gen=turn_target_gen)
                if self._cancel_event.is_set():
                    final_status = "stopped"
                    break
                fast_usage, ttft_ms, step_results = dict(self.llm.last_usage), self.llm.last_ttft_ms, []
                action_started_mono = early_at if early_task is not None else time.monotonic()
                action_started_wall = time.time() - max(0.0, time.monotonic() - action_started_mono)
                for cmd in parsed_cmds:
                    if early_task is not None and cmd is early_cmd:
                        res, early_task = await early_task, None
                    else:
                        await self._emit(
                            "action.emit", step=step, raw=cmd.raw, verb=cmd.verb, args=cmd.args,
                            **({"frame_width": int(self._latest_frame.width), "frame_height": int(self._latest_frame.height)} if self._latest_frame is not None and getattr(self._latest_frame, "width", 0) > 0 and getattr(self._latest_frame, "height", 0) > 0 else {}),
                        )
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
                    await self._emit(
                        "action.result", step=step, usage=fast_usage,
                        ttft_ms=round(ttft_ms, 1) if ttft_ms is not None else None, **res.to_dict(),
                    )

                self.memory.record_usage(fast_usage)
                raw_act = "\n".join(c.raw for c in parsed_cmds).strip() or mask_secrets("".join(raw_chunks).strip()) or "noop"
                self.history.log_actions(step, raw_act, step_results, ttft_ms=ttft_ms)
                self.memory.append_assistant(raw_act, tag=f"fast_reply_step_{step}")
                step_rec: dict[str, Any] = {
                    "step": step, "fast_ttft_ms": round(ttft_ms, 1) if ttft_ms is not None else None,
                    "fast_usage": fast_usage, "actions": [r.to_dict() for r in step_results], "reflection": None,
                }
                if (term := next((r for r in step_results if r.command.verb in ("unreachable", "fail")), None)) is not None:
                    all_steps.append(step_rec)
                    final_status = "inconclusive" if term.command.verb == "unreachable" else "error"
                    final_error = str(term.error or "").strip()
                    break
                if (fw := find_fatal_write_action(step_results)) is not None:
                    all_steps.append(step_rec)
                    final_status, outcome_unknown_hit = "error", fw[1]
                    final_error = "outcome_unknown" if fw[1] else (str(fw[0].error or "").strip() or "fatal_tool_error")
                    break
                if step_results:
                    self._remember_stage_action_point(step_results)

                is_readonly_tool = bool(step_results) and all(_is_readonly_app_tool_result(r, self.executor) for r in step_results)
                had_gui = any(
                    r.command.verb not in ("say", "done", "noop", "escalate", *_OVERLAY_VERBS)
                    and not _is_readonly_app_tool_result(r, self.executor)
                    for r in step_results
                )
                is_wait = bool(step_results) and all(r.command.verb == "wait" for r in step_results)
                fast_esc = any(r.command.verb == "escalate" for r in step_results)
                fast_done = any(r.command.verb == "done" for r in step_results)
                has_real = any(r.command.verb != "noop" for r in step_results)
                if is_wait:
                    consecutive_waits, wait_steps = consecutive_waits + 1, wait_steps + 1
                else:
                    consecutive_waits, wait_reflect_thresh = 0, 4
                    burst_steps, action_steps = burst_steps + 1, action_steps + 1
                if had_gui:
                    any_gui, gui_actions_count = True, gui_actions_count + int(not is_wait)

                stale_gen = any(r.error in ("STALE_TARGET_GENERATION", "stale_target_generation") for r in step_results)
                pre_jpg, raw_post, post_frame = last_clean_jpg, None, None
                if had_gui:
                    completed_mono = float(getattr(self.executor, "last_action_completed_mono", 0.0) or 0.0)
                    completed_wall = float(getattr(self.executor, "last_action_completed_wall", 0.0) or 0.0)
                    if completed_mono <= 0.0 or completed_mono < action_started_mono:
                        completed_mono = action_started_mono
                    if completed_wall <= 0.0 or completed_wall < action_started_wall:
                        completed_wall = action_started_wall
                    sf = getattr(self.executor, "last_settled_frame", None)
                    sf_mono = float(getattr(sf, "mono_ts", 0.0) or 0.0) if sf is not None else 0.0
                    sf_ts = float(getattr(sf, "ts", 0.0) or 0.0) if sf is not None else 0.0
                    is_fresh_sf = sf is not None and (
                        (sf_mono >= completed_mono) if sf_mono > 0 else (sf_ts >= completed_wall)
                    )
                    fresh_after = (
                        0.0
                        if stale_gen
                        else (sf_ts - 1e-3 if (is_fresh_sf and sf_ts > completed_wall) else completed_wall)
                    )
                    raw_post, _ = await self._capture_post_action_frame(f"after_step_{step}", fresh_after=fresh_after)
                    if raw_post is not None and raw_post.jpeg_bytes:
                        if is_wait and pre_jpg is not None and (
                            self._visual_diff_ratio(pre_jpg, raw_post.jpeg_bytes) >= 0.05
                            or self._chrome_bar_diff_ratio(pre_jpg, raw_post.jpeg_bytes) >= 0.08
                        ):
                            consecutive_waits = 0
                        last_clean_jpg = raw_post.jpeg_bytes
                    post_frame = _wrap_mobile_frame(raw_post) if raw_post is not None else None
                    if post_frame is not None and post_frame.target_generation is not None:
                        self._last_visual_target_gen = post_frame.target_generation

                page_changed = (
                    self._compute_page_changed(pre_jpg, raw_post.jpeg_bytes, step_results)
                    if (had_gui and not is_wait and pre_jpg is not None and raw_post is not None and raw_post.jpeg_bytes)
                    else False
                )
                gui_effect = had_gui and not is_wait and not stale_gen
                if gui_effect:
                    unchanged_frame_count = 0 if page_changed else unchanged_frame_count + 1
                step_rec["page_changed"] = bool(page_changed) if gui_effect else None
                step_rec["unchanged_frame_count"] = unchanged_frame_count
                if had_gui and not is_wait:
                    await self._emit(
                        "action.effect", step=step, page_changed=bool(page_changed),
                        unchanged_frame_count=unchanged_frame_count, actions=[r.to_dict() for r in step_results],
                    )

                marker_pt: tuple[int, int] | None = None
                if post_frame is not None and had_gui and not is_wait and not stale_gen:
                    src = raw_post if raw_post is not None else post_frame
                    sf = getattr(self.executor, "last_settled_frame", None)
                    if sf is not None and getattr(sf, "rgb", None) is not None and (
                        int(getattr(sf, "seq", -1)), int(getattr(sf, "width", 0)), int(getattr(sf, "height", 0))
                    ) == (int(src.seq), int(src.width), int(src.height)):
                        src = sf
                    post_frame, marker_pt = self._annotate_pointer_marker(src, step_results, coord_space=self.cfg.agent.coord_space)
                    if post_frame is not None and raw_post is not None and not post_frame.saved_path and raw_post.saved_path:
                        ptg, ptid = extract_frame_target_meta(post_frame)
                        rtg, rtid = extract_frame_target_meta(raw_post)
                        post_frame = MobileScreenFrame(
                            jpeg_bytes=post_frame.jpeg_bytes, width=post_frame.width, height=post_frame.height,
                            seq=post_frame.seq, ts=raw_post.ts, mime_type=post_frame.mime_type, saved_path=raw_post.saved_path,
                            display_bounds=getattr(post_frame, "display_bounds", None) or getattr(raw_post, "display_bounds", None),
                            display_id=getattr(post_frame, "display_id", None) or getattr(raw_post, "display_id", None),
                            target_generation=ptg if ptg is not None else rtg, target_id=ptid or rtid,
                        )

                burst_results.extend(step_results)
                if had_gui and not is_wait and not stale_gen and (sig := "|".join(r.command.raw.strip().lower() for r in step_results)):
                    recent_sigs = [*recent_sigs, sig][-12:]
                    recent_verbs = [*recent_verbs, frozenset(r.command.verb.lower() for r in step_results)][-12:]
                    recent_trans = [*recent_trans, page_changed][-12:]
                cycle_len = _detect_mobile_cycle(recent_sigs, recent_verbs, recent_trans) if (had_gui and not is_wait and not stale_gen) else 0
                osc_alert = (self._oscillation_detector.observe(raw_post) or "") if (had_gui and not is_wait and not stale_gen and raw_post is not None) else ""
                hit_step_cap = ((action_steps >= max_steps) or (wait_steps >= max_wait_steps)) and not fast_done
                hit_burst_cap, hit_wait_cap = (burst_steps >= burst_cap) and not fast_done, consecutive_waits >= wait_reflect_thresh
                if not ((not step_results) or fast_done or fast_esc or (not had_gui and not is_readonly_tool) or cycle_len > 0 or bool(osc_alert) or hit_burst_cap or hit_wait_cap or hit_step_cap):
                    pending_frame, from_reflect = (None if is_readonly_tool else post_frame), False
                    summary = "; ".join(f"{r.command.raw} -> {'OK' if r.ok else f'ERR({r.error})'}" for r in step_results)
                    if marker_pt is not None:
                        summary += f" (red crosshair marks exact landing point {marker_pt[0]}, {marker_pt[1]})"
                    if (self.platform == "web" or is_readonly_tool) and (fb := str(getattr(self.executor, "last_action_feedback", "") or "").strip()):
                        summary += f" [{fb}]"
                    if fg_note := str(getattr(self.executor, "last_foreground_change", "") or "").strip():
                        summary += f" {fg_note}"
                    if gui_effect:
                        summary += f" | page_changed={'true' if page_changed else 'false'} unchanged_frame_count={unchanged_frame_count}"
                    pending_summary = summary
                    all_steps.append(step_rec)
                    self._compact_in_stage_images(stage_start_turn=stage_start_turn)
                    continue

                web_zero_later = (
                    self.platform in ("web", "desktop", "macos") and fast_done and step == 1 and gui_actions_count == 0
                    and len(getattr(self.memory, "_turns", ())) > 4 and not premature_reflected
                )
                premature = (fast_done and stage_min_gui >= 2 and gui_actions_count < stage_min_gui and not premature_reflected) or web_zero_later
                trouble = (
                    any(not r.ok and r.error not in ("STALE_TARGET_GENERATION", "stale_target_generation") for r in burst_results) or cycle_len > 0 or bool(osc_alert) or fast_esc or not has_real
                    or not step_results or hit_burst_cap or hit_wait_cap or premature
                )
                mode_low = self.cfg.agent.reflect_mode.lower()
                if not (trouble if mode_low == "on_trouble" else (mode_low == "always" or any_gui or trouble)):
                    all_steps.append(step_rec)
                    final_status = "max_steps" if hit_step_cap else "completed"
                    break

                premature_reflected = premature_reflected or premature
                loop_note = await self._build_loop_note(
                    premature=premature, web_zero_later=web_zero_later, gui_actions_count=gui_actions_count,
                    stage_sub_count=stage_sub_count, hit_wait_cap=hit_wait_cap, consecutive_waits=consecutive_waits,
                    cycle_len=cycle_len, recent_sigs=recent_sigs, has_real=has_real,
                    page_changed=bool(page_changed) if (had_gui and not is_wait) else None,
                    unchanged_frame_count=unchanged_frame_count, oscillation_alert=osc_alert,
                )
                await self._emit("reflection.started", step=step)
                report = await self.reflector.evaluate(
                    goal=goal, step=step, action_results=burst_results, memory=self.memory,
                    post_action_frame=post_frame, history_path=str(self.history.history_path),
                    loop_note=loop_note, coord_space=self.cfg.agent.coord_space, allow_tools=self.allow_reflect_tools,
                )
                burst_was_wait = bool(burst_results) and all(r.command.verb == "wait" for r in burst_results)
                burst_results.clear()
                burst_steps = consecutive_waits = 0
                from_reflect = True
                recent_sigs.clear()
                recent_verbs.clear()
                recent_trans.clear()
                decision = report.decision
                replan_req = bool(getattr(self.reflector, "last_replan_requested", False))
                req_reason = str(getattr(self.reflector, "last_replan_reason", "") or "")
                if hit_wait_cap and burst_was_wait and decision.should_continue and not decision.task_completed and not replan_req:
                    wait_reflect_thresh = min(24, wait_reflect_thresh * 3)
                    if stage_deadline is not None:
                        max_wait_steps = max(max_wait_steps, 40)
                self._last_reflection = decision
                self.history.log_reflection(step, decision, elapsed_ms=report.elapsed_ms, reasoning_preview=report.reasoning_content)
                ev_extra = {"replan": True, "replan_reason": req_reason} if replan_req else {}
                await self._emit(
                    "reflection.json", step=step, decision=decision.model_dump(),
                    elapsed_ms=round(report.elapsed_ms, 1), usage=report.usage, **ev_extra,
                )
                all_steps.append({**step_rec, "reflection": decision.model_dump(), "reflection_elapsed_ms": round(report.elapsed_ms, 1)})
                if replan_req:
                    final_status, replan_reason = "replan", req_reason or decision.next_action_plan
                    break
                if decision.task_completed:
                    final_status = "completed"
                    break
                if not decision.should_continue:
                    plan_txt = str(decision.next_action_plan or "").strip()
                    final_status = "inconclusive" if plan_txt.lower().startswith("unreachable") else "paused"
                    final_error = plan_txt
                    break
                active_plan, live = decision.next_action_plan, self._latest_frame
                if (
                    live is not None and post_frame is not None and live.seq > post_frame.seq
                    and live.jpeg_bytes and post_frame.jpeg_bytes
                    and self._visual_diff_ratio(post_frame.jpeg_bytes, live.jpeg_bytes) >= 0.05
                ):
                    pending_frame, last_clean_jpg = _wrap_mobile_frame(live), live.jpeg_bytes
                else:
                    pending_frame = None
                self._compact_in_stage_images(stage_start_turn=stage_start_turn)

            if final_status != "stopped":
                self._maybe_prune_images()
            self._last_stage_observation_note = self._format_observation_facts(all_steps)
            result: dict[str, Any] = {
                "status": final_status, "goal": goal, "total_steps": step,
                "history_file": str(self.history.history_path), "steps": all_steps,
                "last_reflection": self._last_reflection.model_dump() if self._last_reflection else None,
                "context": self.memory.stats(),
            }
            if final_status == "replan":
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
            err_code = str(getattr(exc, "error_code", "") or "").strip()
            err_low = f"{err_code} {exc}".lower()
            is_to = isinstance(exc, TimeoutError) or err_code in ("BUDGET_EXHAUSTED", "LLM_TIMEOUT") or "wall_budget_exceeded" in err_low
            exc_status = "timeout" if is_to else "error"
            self._last_stage_observation_note = self._format_observation_facts(all_steps)
            await self._emit("error", message=str(exc), goal=goal, step=step)
            await self._emit("task.completed", status=exc_status, goal=goal, total_steps=step)
            return {
                "status": exc_status, "goal": goal, "total_steps": step, "error": str(exc),
                **({"error_code": err_code} if err_code else {}),
                "history_file": str(self.history.history_path), "steps": all_steps, "context": self.memory.stats(),
            }
        finally:
            self.last_action_finished_at, self._state, self._current_goal = time.monotonic(), "idle", None


__all__ = [
    "ExtDualModeLLM", "ExtPostActionReflector", "ExtSkyDiveRuntime", "MobileScreenFrame",
    "RedactedHistoryStore", "_detect_mobile_cycle", "_wrap_mobile_frame",
    "install_upstream_guards", "validate_reflection_payload",
]
