"""Page-change detection, loop/oscillation guards, reflection trigger rules, and observation formatting."""

from __future__ import annotations

import contextlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from skydive_agent.types import ActionResult, format_ts

from ._runtime_alerts import (
    VisualOscillationDetector,
    assess_page_change,
    chrome_bar_diff_ratio,
    extract_action_point,
    find_fatal_write_action,
    visual_diff_ratio,
)
from .llm_hooks import _detect_mobile_cycle

OVERLAY_VERBS = frozenset({"pen", "marker", "label", "caption", "clear"})
EARLY_SKIP_VERBS = frozenset({"done", "unreachable", "fail", "wait", "noop", "say", "escalate"})
POINTER_VERBS = frozenset({"click", "tap", "double_click", "right_click", "long_press", "move", "hover"})
TEXT_KEY_VERBS = frozenset({"type", "input_text", "press", "clear_text", "paste"})
MOBILE_PATCH_VERBS = POINTER_VERBS | frozenset({"type", "input_text", "clear_text", "paste"})
WEB_PATCH_VERBS = MOBILE_PATCH_VERBS | frozenset({"press"})
STALE_TARGET_ERRORS = frozenset({"STALE_TARGET_GENERATION", "stale_target_generation"})
MOBILE_LOCAL_THRESHOLD = 0.002
FULL_CHANGE_THRESHOLD = 0.004
TEXT_BAND_HALF_HEIGHT = 48
FAST_OUTPUT_HINT = 'Emit ONE command (or `done "<observed facts or ok>"` once done). No thinking, prose, or markdown.'


def is_readonly_app_tool_result(result: ActionResult, executor: Any = None) -> bool:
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
            return spec is not None and bool(getattr(spec, "read_only", False))
    return False


@dataclass(frozen=True)
class StepSignals:
    """Normalized execution flags derived from one fast-turn action result batch."""

    is_readonly_tool: bool
    had_gui: bool
    is_wait: bool
    fast_esc: bool
    fast_done: bool
    has_real: bool
    stale_gen: bool

    @property
    def gui_effect(self) -> bool:
        return self.had_gui and not self.is_wait and not self.stale_gen


def classify_step_results(step_results: Sequence[ActionResult], executor: Any = None) -> StepSignals:
    """Classify a step's action results into orthogonal fast-loop control signals."""
    return StepSignals(
        is_readonly_tool=bool(step_results) and all(is_readonly_app_tool_result(r, executor) for r in step_results),
        had_gui=any(
            r.command.verb not in ("say", "done", "noop", "escalate", *OVERLAY_VERBS)
            and not is_readonly_app_tool_result(r, executor)
            for r in step_results
        ),
        is_wait=bool(step_results) and all(r.command.verb == "wait" for r in step_results),
        fast_esc=any(r.command.verb == "escalate" for r in step_results),
        fast_done=any(r.command.verb == "done" for r in step_results),
        has_real=any(r.command.verb != "noop" for r in step_results),
        stale_gen=any(r.error in STALE_TARGET_ERRORS for r in step_results),
    )


def check_terminal_step_result(step_results: Sequence[ActionResult]) -> tuple[str, str, bool] | None:
    """Check whether `step_results` contains an explicit terminal verb or fatal write failure."""
    if (term := next((r for r in step_results if r.command.verb in ("unreachable", "fail")), None)) is not None:
        return ("inconclusive" if term.command.verb == "unreachable" else "error"), str(term.error or "").strip(), False
    if (fw := find_fatal_write_action(step_results)) is not None:
        return "error", ("outcome_unknown" if fw[1] else (str(fw[0].error or "").strip() or "fatal_tool_error")), fw[1]
    return None


def make_step_record(
    step: int, step_results: Sequence[ActionResult], *, fast_usage: Mapping[str, Any], ttft_ms: float | None
) -> dict[str, Any]:
    """Create the base per-step record dictionary."""
    return {
        "step": step, "fast_ttft_ms": round(ttft_ms, 1) if ttft_ms is not None else None,
        "fast_usage": dict(fast_usage), "actions": [r.to_dict() for r in step_results], "reflection": None,
    }


def extract_stage_action_point(step_results: Sequence[ActionResult]) -> tuple[int, int] | None:
    """Return the last pointer coordinate in `step_results` to anchor subsequent text/key edits."""
    anchor = extract_action_point(step_results, verbs=POINTER_VERBS)
    return anchor[0] if anchor is not None else None


def compute_page_changed(
    pre_jpg: bytes, curr_jpg: bytes, step_results: Sequence[ActionResult],
    *, platform: str, executor: Any, prior_action_point: tuple[int, int] | None = None,
) -> tuple[bool, tuple[int, int] | None]:
    """Assess whether the post-action frame reflects a real UI change; returns `(changed, next_anchor)`."""
    if any(isinstance(m := getattr(r, "meta", None), Mapping) and m.get("dom_state_changed") is True for r in step_results):
        return True, None
    dev = getattr(executor, "device", None)
    if step_results and all(r.command.verb.lower() == "scroll" for r in step_results) and getattr(dev, "last_scroll_moved", None) is False:
        return False, None
    if bool(getattr(dev, "last_input_state_changed", False)):
        return True, None
    if platform != "web" and getattr(executor, "last_action_is_video_feed", False):
        return chrome_bar_diff_ratio(pre_jpg, curr_jpg) >= 0.08, None
    band_hh = TEXT_BAND_HALF_HEIGHT if any(r.command.verb.lower() in TEXT_KEY_VERBS for r in step_results) else None
    is_web = platform == "web"
    anchor = extract_action_point(
        step_results, verbs=WEB_PATCH_VERBS if is_web else MOBILE_PATCH_VERBS,
        include_drag_endpoint=not is_web, prior_point=prior_action_point,
    )
    next_pt = anchor[0] if anchor is not None else None
    radius = (anchor[1] if anchor is not None else 48) if is_web else 80
    changed = assess_page_change(
        pre_jpg, curr_jpg, next_pt, full_threshold=FULL_CHANGE_THRESHOLD,
        local_threshold=MOBILE_LOCAL_THRESHOLD, radius=radius, horizontal_band_half_height=band_hh,
    ).changed
    return changed, next_pt


def has_wait_visual_progress(pre_jpg: bytes | None, curr_jpg: bytes) -> bool:
    """Return True when a wait step observed significant visual progress on screen or chrome bar."""
    return pre_jpg is not None and (visual_diff_ratio(pre_jpg, curr_jpg) >= 0.05 or chrome_bar_diff_ratio(pre_jpg, curr_jpg) >= 0.08)


@dataclass(frozen=True)
class ReflectionTrigger:
    """Pure decision snapshot for fast-loop continuation vs slow reflection."""

    should_continue_fast: bool
    should_reflect: bool
    web_zero_later: bool
    premature: bool
    hit_step_cap: bool
    hit_burst_cap: bool
    hit_wait_cap: bool


@dataclass
class StageLoopGuard:
    """Per-stage loop budget, unchanged-frame, repeating-action cycle, and reflection trigger state."""

    max_steps: int
    max_wait_steps: int
    burst_cap: int
    stage_min_gui: int = 0
    stage_sub_count: int = 0
    stage_deadline: float | None = None
    step: int = 0
    action_steps: int = 0
    wait_steps: int = 0
    burst_steps: int = 0
    consecutive_waits: int = 0
    wait_reflect_thresh: int = 4
    gui_actions_count: int = 0
    any_gui: bool = False
    premature_reflected: bool = False
    unchanged_frame_count: int = 0
    recent_sigs: list[str] = field(default_factory=list)
    recent_verbs: list[frozenset[str]] = field(default_factory=list)
    recent_trans: list[bool] = field(default_factory=list)

    @classmethod
    def from_bounds(cls, bounds: tuple[int, int, int | None, float | None], agent_cfg: Any) -> StageLoopGuard:
        min_gui, sub_count, override_max, deadline = bounds
        max_steps = max(1, int(override_max if override_max is not None else agent_cfg.max_steps_per_task))
        return cls(
            max_steps=max_steps, max_wait_steps=max(12, max_steps), burst_cap=max(1, int(agent_cfg.fast_burst_max_steps)),
            stage_min_gui=min_gui, stage_sub_count=sub_count, stage_deadline=deadline,
        )

    def has_budget(self) -> bool:
        return self.action_steps < self.max_steps and self.wait_steps < self.max_wait_steps

    def record_step_signals(self, signals: StepSignals) -> None:
        if signals.is_wait:
            self.consecutive_waits, self.wait_steps = self.consecutive_waits + 1, self.wait_steps + 1
        else:
            self.consecutive_waits, self.wait_reflect_thresh = 0, 4
            self.burst_steps, self.action_steps = self.burst_steps + 1, self.action_steps + 1
        if signals.had_gui:
            self.any_gui, self.gui_actions_count = True, self.gui_actions_count + int(not signals.is_wait)

    def on_wait_visual_progress(self, pre_jpg: bytes | None, curr_jpg: bytes) -> None:
        if has_wait_visual_progress(pre_jpg, curr_jpg):
            self.consecutive_waits = 0

    def record_unchanged(self, page_changed: bool) -> int:
        self.unchanged_frame_count = 0 if page_changed else self.unchanged_frame_count + 1
        return self.unchanged_frame_count

    def observe_effect(
        self, step_results: Sequence[ActionResult], *, gui_effect: bool, page_changed: bool,
        raw_post: Any, oscillation_detector: VisualOscillationDetector,
    ) -> tuple[int, str]:
        if not gui_effect:
            return 0, ""
        if sig := "|".join(r.command.raw.strip().lower() for r in step_results):
            self.recent_sigs = [*self.recent_sigs, sig][-12:]
            self.recent_verbs = [*self.recent_verbs, frozenset(r.command.verb.lower() for r in step_results)][-12:]
            self.recent_trans = [*self.recent_trans, page_changed][-12:]
        cycle_len = _detect_mobile_cycle(self.recent_sigs, self.recent_verbs, self.recent_trans)
        return cycle_len, ((oscillation_detector.observe(raw_post) or "") if raw_post is not None else "")

    def evaluate_trigger(
        self, *, platform: str, signals: StepSignals, step_results: Sequence[ActionResult],
        burst_results: Sequence[ActionResult], context_turn_count: int,
        cycle_len: int, osc_alert: str, reflect_mode: str,
    ) -> ReflectionTrigger:
        hit_step_cap = ((self.action_steps >= self.max_steps) or (self.wait_steps >= self.max_wait_steps)) and not signals.fast_done
        hit_burst_cap = (self.burst_steps >= self.burst_cap) and not signals.fast_done
        hit_wait_cap = self.consecutive_waits >= self.wait_reflect_thresh
        should_continue_fast = not (
            (not step_results) or signals.fast_done or signals.fast_esc
            or (not signals.had_gui and not signals.is_readonly_tool)
            or cycle_len > 0 or bool(osc_alert) or hit_burst_cap or hit_wait_cap or hit_step_cap
        )
        web_zero_later = (
            platform in ("web", "desktop", "macos") and signals.fast_done and self.step == 1
            and self.gui_actions_count == 0 and context_turn_count > 4 and not self.premature_reflected
        )
        premature = (
            signals.fast_done and self.stage_min_gui >= 2 and self.gui_actions_count < self.stage_min_gui
            and not self.premature_reflected
        ) or web_zero_later
        trouble = (
            any(not r.ok and r.error not in STALE_TARGET_ERRORS for r in burst_results)
            or cycle_len > 0 or bool(osc_alert) or signals.fast_esc or not signals.has_real
            or not step_results or hit_burst_cap or hit_wait_cap or premature
        )
        mode_low = reflect_mode.lower()
        should_reflect = trouble if mode_low == "on_trouble" else (mode_low == "always" or self.any_gui or trouble)
        return ReflectionTrigger(should_continue_fast, should_reflect, web_zero_later, premature, hit_step_cap, hit_burst_cap, hit_wait_cap)

    def after_reflection(
        self, *, trigger: ReflectionTrigger, burst_was_wait: bool,
        should_continue: bool, task_completed: bool, replan_req: bool,
    ) -> None:
        self.burst_steps = self.consecutive_waits = 0
        self.recent_sigs.clear()
        self.recent_verbs.clear()
        self.recent_trans.clear()
        if trigger.hit_wait_cap and burst_was_wait and should_continue and not task_completed and not replan_req:
            self.wait_reflect_thresh = min(24, self.wait_reflect_thresh * 3)
            if self.stage_deadline is not None:
                self.max_wait_steps = max(self.max_wait_steps, 40)

    def loop_note_kwargs(
        self, trigger: ReflectionTrigger, *, signals: StepSignals, page_changed: bool, cycle_len: int, osc_alert: str
    ) -> dict[str, Any]:
        return {
            "premature": trigger.premature, "web_zero_later": trigger.web_zero_later,
            "gui_actions_count": self.gui_actions_count, "stage_sub_count": self.stage_sub_count,
            "hit_wait_cap": trigger.hit_wait_cap, "consecutive_waits": self.consecutive_waits,
            "cycle_len": cycle_len, "recent_sigs": self.recent_sigs, "has_real": signals.has_real,
            "page_changed": bool(page_changed) if (signals.had_gui and not signals.is_wait) else None,
            "unchanged_frame_count": self.unchanged_frame_count, "oscillation_alert": osc_alert,
        }


def resolve_reflection_outcome(decision: Any, *, replan_req: bool, req_reason: str) -> tuple[str, str, str] | None:
    """Return `(final_status, final_error, replan_reason)` when reflection ends the stage, else `None`."""
    if replan_req:
        return "replan", "", req_reason or decision.next_action_plan
    if decision.task_completed:
        return "completed", "", ""
    if not decision.should_continue:
        plan_txt = str(decision.next_action_plan or "").strip()
        return ("inconclusive" if plan_txt.lower().startswith("unreachable") else "paused"), plan_txt, ""
    return None


def classify_runtime_exception(exc: Exception) -> tuple[str, str]:
    """Map an uncaught stage exception into `(status, error_code)`."""
    err_code = str(getattr(exc, "error_code", "") or "").strip()
    err_low = f"{err_code} {exc}".lower()
    is_to = isinstance(exc, TimeoutError) or err_code in ("BUDGET_EXHAUSTED", "LLM_TIMEOUT") or "wall_budget_exceeded" in err_low
    return ("timeout" if is_to else "error"), err_code


def build_stage_result_payload(
    *, status: str, goal: str, total_steps: int, history_file: str, steps: list[dict[str, Any]],
    context: dict[str, Any], last_reflection: Any = None, replan_reason: str = "",
    error: str = "", error_code: str = "", outcome_unknown: bool = False,
) -> dict[str, Any]:
    """Build the standardized stage result dictionary returned by `_run_goal`."""
    out: dict[str, Any] = {
        "status": status, "goal": goal, "total_steps": total_steps,
        "history_file": history_file, "steps": steps, "context": context,
    }
    if last_reflection is not None or status not in ("error", "timeout") or not error:
        out["last_reflection"] = last_reflection.model_dump() if last_reflection else None
    if status == "replan":
        out["replan_reason"] = replan_reason
    if error:
        out["error"] = error
    if error_code:
        out["error_code"] = error_code
    if outcome_unknown:
        out["outcome_unknown"] = True
    return out


def build_replan_diagnosis_note(
    *, failure_status: str, failure_error: str = "", health_note: str = "", alert_note: str = "", observation_note: str = ""
) -> str:
    """Build the diagnostic note passed to the reflector when evaluating a stage replan."""
    parts = [
        f"Stage ended with status={failure_status} ({failure_error or 'no error'}). Inspect the live screenshot "
        "against [Original User Case] and [Execution Progress] (including any [Recovery History]). "
        "Set replan=true ONLY if there is a concrete, immediately actionable UI recovery strategy that has NOT "
        "already been tried and failed (e.g. use an alternate entry or control, undo/clear a conflicting state, "
        "or fix a missed prerequisite). Set replan=false immediately if the blocker is an "
        "objective account/permission/asset lock, requires passively waiting or repeatedly refreshing for "
        "multi-minute external/backend settlement, or if no distinct actionable UI alternative remains."
    ]
    parts.extend(x for x in (health_note, alert_note, observation_note) if x)
    return "\n".join(parts)


def build_loop_note(
    *, premature: bool, web_zero_later: bool, gui_actions_count: int, stage_sub_count: int,
    hit_wait_cap: bool, consecutive_waits: int, cycle_len: int, recent_sigs: Sequence[str], has_real: bool,
    page_changed: bool | None = None, unchanged_frame_count: int = 0,
    health_note: str = "", alert_note: str = "", oscillation_alert: str = "",
) -> str:
    """Build structured reflection warning notes covering premature completion, wait caps, loops, and oscillation."""
    if premature:
        note = (
            "Executor emitted done immediately on step 1 with 0 GUI actions in a later stage. Verify strictly "
            "from the LIVE screenshot (not earlier stages in history) whether this stage's operational goal is "
            "ALREADY visibly satisfied; if not, set task_completed=false, should_continue=true, and specify the exact next action."
            if web_zero_later
            else f"Executor emitted done after only {gui_actions_count} GUI actions, but this stage has {stage_sub_count} "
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
        fact = f"Last GUI action objective effect: page_changed={'true' if page_changed else 'false'}, unchanged_frame_count={unchanged_frame_count}."
        note = f"{note} {fact}".strip() if note else fact
    if health_note:
        guidance = (
            "Use [Browser Page Health] to distinguish slow network loading (inflight > 0 or recent responses "
            "arriving -> keep waiting without navigating away from the target URL) from a real idle error/white-screen "
            "(reload current URL or stop)."
        )
        if "[Browser Recent Clicks" in health_note:
            guidance += " Use [Browser Recent Clicks] exact DOM center coordinates when correcting mis-clicks on small or dense controls."
        note = f"{note}\n{guidance}\n{health_note}" if note else f"{guidance}\n{health_note}"
    return "\n".join(x for x in (note, alert_note, oscillation_alert) if x)


def format_step_summary(
    step_results: Sequence[ActionResult], *, marker_pt: tuple[int, int] | None, platform: str,
    is_readonly_tool: bool, executor: Any, gui_effect: bool, page_changed: bool, unchanged_frame_count: int,
) -> str:
    """Format the concise objective summary passed into the next fast-loop user turn."""
    summary = "; ".join(f"{r.command.raw} -> {'OK' if r.ok else f'ERR({r.error})'}" for r in step_results)
    if marker_pt is not None:
        summary += f" (red crosshair marks exact landing point {marker_pt[0]}, {marker_pt[1]})"
    if (platform == "web" or is_readonly_tool) and (fb := str(getattr(executor, "last_action_feedback", "") or "").strip()):
        summary += f" [{fb}]"
    if fg_note := str(getattr(executor, "last_foreground_change", "") or "").strip():
        summary += f" {fg_note}"
    if gui_effect:
        summary += f" | page_changed={'true' if page_changed else 'false'} unchanged_frame_count={unchanged_frame_count}"
    return summary


def format_observation_facts(steps: Sequence[Mapping[str, Any]], *, limit: int = 8) -> str:
    """Format recent step action results and objective frame-change facts for replan diagnosis."""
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


def build_fast_step_prompt(
    guard: StageLoopGuard, *, goal: str, from_reflect: bool, active_plan: str,
    pending_summary: str, res_line: str, prior_stages_summary: str = "", alert_note: str = "",
) -> str:
    """Build the user message for one fast-action step."""
    if guard.step == 1:
        prior = f"Completed prior stages: {prior_stages_summary}\n" if prior_stages_summary else ""
        fast_text = f"[MODE: FAST_ACTION]\nTimestamp: {format_ts()}\n{prior}Goal: {goal}\n{res_line}Step: {guard.action_steps + 1}/{guard.max_steps}\n{FAST_OUTPUT_HINT}"
    elif from_reflect:
        prev_line = f"Previous action: {pending_summary}\n" if pending_summary else ""
        fast_text = f"[MODE: FAST_ACTION]\nGoal: {goal}\n{res_line}Step: {guard.step}/{guard.max_steps}\n{prev_line}Execute next_action_plan: {active_plan}\n"
    else:
        plan_line = f"Active plan: {active_plan}\n" if active_plan else ""
        fast_text = (
            f"[MODE: FAST_ACTION]\nGoal: {goal}\n{res_line}Step: {guard.action_steps + 1}/{guard.max_steps} "
            f"(fast {guard.burst_steps + 1}/{guard.burst_cap})\nPrevious action: {pending_summary}\n{plan_line}"
        )
    return f"{fast_text.rstrip()}\n{alert_note}\n" if alert_note else fast_text
