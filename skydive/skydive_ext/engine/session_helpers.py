"""Cohesive runtime helpers and dataclasses backing `session_runner.py`."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import re
import tempfile
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from skydive_agent.config import AppConfig
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.report.schema import StageStatus
from skydive_ext.tools.protocol import AppToolkit

from .composite_executor import CompositeMobileExecutor
from .credentials import DEFAULT_MAX_STEPS_PER_TASK, DEFAULT_TOOL_TIMEOUT_S, redact_value
from .profiles import ModelProfile
from .splitter import SplitPlan, bind_setup_tool_args

DEFAULT_SHUTDOWN_TIMEOUT_S = 5.0
DEFAULT_RECOVERY_STAGE_MAX_STEPS = 16
STATUS_MAP: dict[str, StageStatus] = {
    "completed": "pass",
    "impossible": "inconclusive",
    "inconclusive": "inconclusive",
    "max_steps": "max_steps",
    "timeout": "timeout",
    "wall_budget": "timeout",
    "budget_exhausted": "timeout",
    "llm_timeout": "timeout",
    "error": "error",
    "stopped": "fail",
    "paused": "fail",
}
SPLITTER_MAX_WALL_SHARE = 0.35
SPLITTER_MAX_WALL_CAP_S = 78.0
AUDIT_DRAIN_RESERVE_SHARE = 0.15
AUDIT_DRAIN_RESERVE_MAX_S = 25.0
AUDIT_DRAIN_RESERVE_MIN_S = 5.0


@dataclass
class _RecoveryState:
    max_consecutive_attempts: int = 2
    consecutive_attempts: int = 0
    original_blocker: str = ""
    attempted_strategies: list[str] = field(default_factory=list)
    active_recovery_stage_index: int | None = None
    action_observations: list[dict[str, Any]] = field(default_factory=list)

    def record_attempt(self, strategy: str) -> None:
        self.consecutive_attempts += 1
        self.attempted_strategies.append(str(strategy or "").strip() or f"recovery #{self.consecutive_attempts}")

    def mark_active_failed(self, note: str) -> None:
        self.active_recovery_stage_index = None
        if self.attempted_strategies:
            tag = (str(note or "").strip() or "failed")[:120]
            self.attempted_strategies[-1] += f" -> FAILED({tag})"

    def record_success(self) -> None:
        self.consecutive_attempts = 0
        self.original_blocker = ""
        self.active_recovery_stage_index = None
        self.attempted_strategies.clear()
        self.action_observations.clear()

    def record_action_observations(self, steps: Sequence[Any]) -> None:
        compact = summarize_action_steps(steps)
        if compact:
            self.action_observations.extend(compact)
            self.action_observations = self.action_observations[-24:]

    def format_observations_block(self, limit: int = 10) -> str:
        items = self.action_observations[-max(1, int(limit)) :]
        if not items:
            return ""
        lines = ["[Recent action observations] (objective per-step facts)"]
        for it in items:
            acts = "; ".join(
                f"{a.get('raw') or a.get('verb')} -> {'OK' if a.get('ok') else 'ERR(' + str(a.get('error') or 'unknown') + ')'}"
                for a in it.get("actions", [])
            ) or "(no actions)"
            bits = [acts]
            if it.get("page_changed") is not None:
                bits.append(f"page_changed={str(bool(it['page_changed'])).lower()}")
            if isinstance(it.get("unchanged_frame_count"), int):
                bits.append(f"unchanged_frame_count={it['unchanged_frame_count']}")
            lines.append(f"- step {it.get('step')}: " + " | ".join(bits))
        return "\n".join(lines)

    def format_context_block(self) -> str:
        if not self.original_blocker and not self.attempted_strategies:
            return ""
        rem = max(0, self.max_consecutive_attempts - self.consecutive_attempts)
        lines = [
            f"[Recovery History] (consecutive attempts for current blocker: "
            f"{self.consecutive_attempts}/{self.max_consecutive_attempts}, remaining: {rem})"
        ]
        if self.original_blocker:
            lines.append(f"- Original blocker: {self.original_blocker[:200]}")
        lines.extend(f"- Attempt #{i}: {s[:240]}" for i, s in enumerate(self.attempted_strategies, start=1))
        if rem > 0 and self.attempted_strategies:
            lines.append(
                "- Rule: Any further recovery MUST use a strictly distinct, immediately actionable "
                "UI path (NO passive waiting or pull-to-refresh loops); otherwise stop with replan=false."
            )
        return "\n".join(lines)

    def format_terminal_summary(self, latest_error: str | None) -> str:
        parts = [f"原始阻断：{self.original_blocker[:180]}"] if self.original_blocker else []
        if self.attempted_strategies:
            tried = "；".join(f"尝试{i}：{s[:120]}" for i, s in enumerate(self.attempted_strategies, start=1))
            parts.append(f"已尝试恢复（{len(self.attempted_strategies)}次均未解除）：{tried}")
        elif latest_error:
            parts.append(str(latest_error)[:200])
        return " | ".join(parts) if parts else (latest_error or "recovery_exhausted")


async def _refresh_osp_web_forensics(device: Any, timeout_s: float = 0.8) -> None:
    """Refresh live OSP web diagnostics before freezing forensics so mock hits and errors are captured."""
    from skydive_ext.devices.osp_device import OspDeviceBackend

    if isinstance(device, OspDeviceBackend) and device.platform == "web" and device.web_toolkit is not None:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(device.diagnose_page_health(timeout=timeout_s), timeout=timeout_s)


_ANDROID_PACKAGE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$")
_NON_APP_ANDROID_PACKAGES = frozenset({
    "android",
    "com.android.systemui",
    "com.android.settings",
    "com.android.packageinstaller",
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
    "com.google.android.packageinstaller",
    "com.android.documentsui",
    "com.miui.home",
    "com.huawei.android.launcher",
    "com.sec.android.app.launcher",
})


def extract_resumable_android_package(payload: Any) -> str:
    """Extract a launchable foreground Android package name, excluding system/launcher surfaces."""
    raw = ""
    if isinstance(payload, dict):
        raw = str(payload.get("packageName") or payload.get("package") or "").strip()
        if not raw and (focus := str(payload.get("focus") or "").strip()):
            raw = focus.split("/", 1)[0].strip()
    elif isinstance(payload, str):
        raw = payload.strip().split("/", 1)[0].strip()
    if not raw or not _ANDROID_PACKAGE_RE.fullmatch(raw):
        return ""
    low = raw.lower()
    if low in _NON_APP_ANDROID_PACKAGES or ".launcher" in low or low.endswith("launcher"):
        return ""
    return raw


def _default_session_target_package() -> str:
    from skydive_ext.extensions import get_active_extension

    ch = get_active_extension().coordinator_hooks
    return ch.default_target_package if (ch and ch.default_target_package) else ""


def _default_session_runs_dir() -> str:
    from skydive_ext.extensions import get_active_extension

    ch = get_active_extension().coordinator_hooks
    if ch and ch.default_runs_dir:
        return ch.default_runs_dir
    return str(Path(tempfile.gettempdir()) / "anyscreendive-skydive-runs")


def parse_involved_apps(raw: Sequence[str] | str | None) -> tuple[str, ...] | None:
    """Parse comma-separated or repeated ``--involved-apps`` values into deduplicated order."""
    if raw is None:
        return None
    items = (raw,) if isinstance(raw, str) else raw
    out: list[str] = []
    for entry in items:
        for part in str(entry or "").split(","):
            if (clean := part.strip()) and clean not in out:
                out.append(clean)
    return tuple(out) if out else None


@dataclass
class SessionConfig:
    case_name: str
    target_package: str = field(default_factory=_default_session_target_package)
    app_mode: str = "auto"
    run_id: str = ""
    runs_dir: str = field(default_factory=_default_session_runs_dir)
    max_wall_sec: int = 120
    max_steps_per_stage: int = DEFAULT_MAX_STEPS_PER_TASK
    reflect_mode: str = "on_trouble"
    dialect: str = "deepseek"
    provider: str = ""
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None
    strong_base_url: str | None = None
    strong_api_key: str | None = None
    strong_model: str | None = None
    stateful_kv: bool = False
    thinking_level: str | None = None
    slot_id: int | None = None
    enable_audit: bool = True
    audit_concurrency: int = 4
    save_video: bool = False
    stream_digest: bool = True
    tool_timeout_s: float = DEFAULT_TOOL_TIMEOUT_S
    shutdown_timeout_s: float = DEFAULT_SHUTDOWN_TIMEOUT_S
    pre_setup_settle_s: float = 1.0
    pre_open_app: bool = True
    involved_apps: tuple[str, ...] | None = None
    capture_failure_forensics: bool = True
    max_replans: int = 2
    chunk_steps: bool = True
    skip_setup_tools: frozenset[str] = field(default_factory=frozenset)
    has_write_action: bool = False
    meta: dict[str, Any] = field(default_factory=dict)


def _now_ms() -> int:
    return int(time.time() * 1000)


def wall_deadline_monotonic(run_started_mono: float | None, max_wall_sec: float) -> float | None:
    """Return the absolute wall deadline covering setup, replan, and audit drain."""
    if run_started_mono is None or max_wall_sec <= 0:
        return None
    return float(run_started_mono) + float(max_wall_sec)


def splitter_budget_cap_s(max_wall_sec: float, remaining_s: float) -> float:
    """Cap splitter's wall-clock share so it never consumes the full run budget."""
    rem = max(0.5, float(remaining_s))
    if max_wall_sec <= 0:
        return rem
    wall = float(max_wall_sec)
    floor_s = 20.0 if wall >= 28.0 else 1.0
    share_cap = min(SPLITTER_MAX_WALL_CAP_S, max(floor_s, wall * SPLITTER_MAX_WALL_SHARE))
    return min(rem, share_cap)


def audit_drain_reserve_s(max_wall_sec: float, *, enable_audit: bool) -> float:
    """Return the bounded tail time slice reserved for `drain_auditor()`."""
    if not enable_audit or max_wall_sec <= 0:
        return 0.0
    total = float(max_wall_sec)
    if total <= 20.0:
        return min(AUDIT_DRAIN_RESERVE_MAX_S, total * 0.25)
    return min(AUDIT_DRAIN_RESERVE_MAX_S, max(AUDIT_DRAIN_RESERVE_MIN_S, total * AUDIT_DRAIN_RESERVE_SHARE))


def exec_deadline_monotonic(
    run_started_mono: float | None, max_wall_sec: float, *, enable_audit: bool
) -> float | None:
    """Return the stage execution deadline leaving a reserved tail slice for audit draining."""
    wall_dl = wall_deadline_monotonic(run_started_mono, max_wall_sec)
    if wall_dl is None:
        return None
    return wall_dl - audit_drain_reserve_s(max_wall_sec, enable_audit=enable_audit)


def remaining_budget_s(deadline: float | None) -> float | None:
    return None if deadline is None else max(0.0, float(deadline) - time.monotonic())


async def await_with_deadline(coro: Any, deadline: float | None) -> Any:
    if deadline is None:
        return await coro
    rem = remaining_budget_s(deadline)
    if rem is not None and rem <= 0.0:
        if inspect.iscoroutine(coro):
            coro.close()
        raise TimeoutError("wall_budget_exceeded")
    return await asyncio.wait_for(coro, timeout=rem)


async def drain_auditor(auditor: Any, *, timeout_s: float | None) -> list[Any]:
    fn = auditor.drain
    if timeout_s is not None:
        with contextlib.suppress(ValueError, TypeError):
            if "timeout_s" in inspect.signature(fn).parameters:
                return await fn(timeout_s=timeout_s)
    return await fn()


def finalize_stage_outcome(outcome: Any, *, superseded_indices: set[int]) -> Any:
    from skydive_ext.report import verdict as _vd

    upd: dict[str, Any] = {}
    has_audit = outcome.audit is not None and str(outcome.audit.verdict or "").strip().lower() not in ("", "skipped")
    if (outcome.stage_index not in superseded_indices and outcome.status != "skipped") or has_audit:
        upd["verification_state"] = _vd.resolve_verification_state(
            outcome.audit.verdict if outcome.audit is not None else None,
            audit_ok=outcome.audit.ok if outcome.audit is not None else None,
            has_audit=outcome.audit is not None,
        )
        if outcome.audit is not None and isinstance(outcome.audit.meta, dict) and outcome.audit.meta.get("observed"):
            upd["audit_observed"] = str(outcome.audit.meta["observed"])
    return outcome.model_copy(update=upd) if upd else outcome


def _safe_call(obj: Any, method: str, *args: Any, **kwargs: Any) -> Any:
    if obj is not None and hasattr(obj, method):
        with contextlib.suppress(Exception):
            return getattr(obj, method)(*args, **kwargs)
    return None


def _build_app_config(
    cfg: SessionConfig, p: ModelProfile, *, base_url: str, api_key: str, model: str, run_dir: Path
) -> AppConfig:
    app_cfg = AppConfig()
    updates = (
        (app_cfg.llm, {"dialect": cfg.dialect, "base_url": base_url, "model": model}),
        (app_cfg.agent, {
            "coord_space": p.coord_space, "watch_max_edge": p.watch_max_edge, "jpeg_quality": p.jpeg_quality,
            "max_steps_per_task": cfg.max_steps_per_stage, "reflect_mode": cfg.reflect_mode,
            "allow_slow_bash": False, "dry_run": False,
        }),
        (app_cfg.context, {
            "max_tokens": p.context_max_tokens, "reserve_output_tokens": p.reserve_output_tokens,
            "evict_high_ratio": p.evict_high_ratio, "image_token_estimate": p.image_token_estimate,
            "runs_dir": str(run_dir), "persistent_desktop_memory": False, "restore_recent_memory": False,
        }),
    )
    for obj, upd in updates:
        for k, v in upd.items():
            setattr(obj, k, v)
    if api_key:
        app_cfg.llm.api_key_value = api_key
    return app_cfg


def _redact_report_model(event: Any, secrets: Sequence[str] = ()) -> Any:
    if hasattr(event, "model_dump") and hasattr(type(event), "model_validate"):
        return type(event).model_validate(redact_value(event.model_dump(mode="json"), secrets))
    return event


def _emit_to_reporter(reporter: Any | None, event: Any, *, secrets: Sequence[str] = ()) -> None:
    if reporter is None:
        return
    with contextlib.suppress(Exception):
        if (fn := getattr(reporter, "emit_event", None) or getattr(reporter, "emit", None)) is not None:
            fn(_redact_report_model(event, secrets))


def _save_frame_via_reporter(
    reporter: Any | None, frame: ScreenFrame | None, *, kind: str, stage_index: int = 0,
    tick_index: int = 0, suffix: str = "", max_edge: int = 1470, quality: int = 65,
) -> str | None:
    if reporter is None or frame is None:
        return None
    ready = ensure_jpeg_frame(frame, max_edge=max_edge, quality=quality)
    if not (jpeg := getattr(ready, "jpeg_bytes", None)):
        return getattr(ready, "saved_path", None)
    with contextlib.suppress(Exception):
        if kind == "tick" and hasattr(reporter, "save_tick_frame"):
            return str(reporter.save_tick_frame(tick_index, jpeg))
        if kind == "checkpoint" and hasattr(reporter, "save_checkpoint_frame"):
            return str(reporter.save_checkpoint_frame(stage_index, jpeg, suffix=suffix))
        if hasattr(reporter, "save_frame"):
            if kind == "peak":
                tag = f"_{suffix}" if suffix else ""
                name = f"peak_S{stage_index:02d}{tag}_{tick_index:03d}.jpg"
            else:
                name = f"tick_{tick_index:03d}.jpg" if kind == "tick" else f"ckpt_S{stage_index:02d}.jpg"
            return str(reporter.save_frame(jpeg, name))
    return getattr(ready, "saved_path", None)


async def _call_recorder(recorder: Any, method: str, *args: Any) -> Any:
    fn, use_args = getattr(recorder, method), False
    if args:
        with contextlib.suppress(ValueError, TypeError):
            kinds = (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
            use_args = any(p.kind in kinds for p in inspect.signature(fn).parameters.values())
    res = fn(*args) if use_args else fn()
    return await res if inspect.isawaitable(res) else res


async def _safe_shutdown(coros: list[Any], timeout_s: float = DEFAULT_SHUTDOWN_TIMEOUT_S) -> None:
    async def _one(item: Any) -> None:
        if callable(item) and not inspect.isawaitable(item):
            with contextlib.suppress(Exception):
                item = item()
        if inspect.isawaitable(item):
            with contextlib.suppress(Exception):
                await asyncio.wait_for(item, timeout=timeout_s)

    if coros:
        await asyncio.gather(*(_one(c) for c in coros if c is not None), return_exceptions=True)


_SAFE_RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def make_run_dir(runs_dir: str | Path, run_id: str) -> Path:
    rid = str(run_id or "").strip()
    if not rid or rid in (".", "..") or "/" in rid or "\\" in rid or "\x00" in rid or not _SAFE_RUN_ID_RE.match(rid):
        raise ValueError(f"Invalid run_id: {run_id!r}")
    root = Path(runs_dir).resolve()
    d = (root / rid).resolve()
    if not d.is_relative_to(root) or d == root:
        raise ValueError(f"run_id escapes runs_dir: {run_id!r}")
    d.mkdir(parents=True, exist_ok=True)
    return d


def resolve_recording_rel(run_dir: Path | str, raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    p = Path(raw_path)
    target = p if p.is_absolute() else (Path(run_dir) / p)
    if target.is_file() and target.stat().st_size > 0:
        try:
            return str(target.resolve().relative_to(Path(run_dir).resolve()))
        except ValueError:
            return target.name
    return None


def should_retry_session(*, has_write_action: bool, toolkit: AppToolkit | None = None, executor: Any | None = None) -> bool:
    """Never auto-retry a session once any write action has been declared or attempted."""
    if has_write_action:
        return False
    if toolkit is not None and bool(getattr(toolkit, "has_write_action", False)):
        return False
    return not (executor is not None and bool(getattr(executor, "has_write_action", False)))


@dataclass
class StartupCaptureHandle:
    recorder: Any | None = None
    recording_path: str | None = None
    recording_error: str | None = None
    poll_task: asyncio.Task[None] | None = None
    stop_poll: asyncio.Event | None = None
    _stopped: bool = False
    _result_path: str | None = None

    def stop_sync(self, timeout_s: float = 3.0) -> str | None:
        if self._stopped:
            return self._result_path
        self._stopped = True
        if self.stop_poll is not None:
            self.stop_poll.set()
        if self.poll_task is not None and not self.poll_task.done():
            self.poll_task.cancel()
        if self.recorder is not None:
            with contextlib.suppress(Exception):
                self._result_path = self.recorder.stop(timeout_s=timeout_s)
        return self._result_path

    async def stop(self, timeout_s: float = 3.5) -> str | None:
        if self._stopped:
            return self._result_path
        self._stopped = True
        if self.stop_poll is not None:
            self.stop_poll.set()
        if self.poll_task is not None and not self.poll_task.done():
            self.poll_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self.poll_task
        if self.recorder is not None:
            with contextlib.suppress(Exception):
                self._result_path = await asyncio.to_thread(self.recorder.stop, timeout_s)
        return self._result_path


def _enrich_tool_args(
    tool_name: str, args: dict[str, Any], plan: SplitPlan, *, toolkit: AppToolkit | None = None
) -> dict[str, Any]:
    out = dict(args)
    if toolkit is not None and hasattr(toolkit, "list_tools"):
        with contextlib.suppress(Exception):
            wanted = tool_name.strip().lower()
            spec = next((s for s in toolkit.list_tools() if str(getattr(s, "name", "")).strip().lower() == wanted), None)
            if spec is not None:
                out = bind_setup_tool_args(spec, out, plan.meta)
    if tool_name.strip().lower() == "open_url" and (raw_url := str(out.get("url") or "")) in plan.meta.urls:
        out["url"] = plan.meta.urls[raw_url]
    from skydive_ext.extensions import get_active_extension, invoke_flexible

    ch = get_active_extension().coordinator_hooks
    if ch is not None and ch.enrich_tool_args is not None:
        out = invoke_flexible(ch.enrich_tool_args, tool_name, out, plan, toolkit=toolkit)
    return out


STAGE_START_FRAME_MAX_AGE_S = 1.0
FINAL_REFLECTION_MAX_CHARS = 400


def bound_reflection_summary(decision: Any, *, max_chars: int = FINAL_REFLECTION_MAX_CHARS) -> str:
    """Extract a bounded final reflection summary from a runtime reflection decision payload."""
    if not isinstance(decision, Mapping):
        return ""
    for key in ("next_action_plan", "summary", "diagnosis", "reason", "analysis"):
        raw = str(decision.get(key) or "").strip()
        if raw:
            cleaned = " ".join(raw.split())
            return cleaned if len(cleaned) <= max_chars else cleaned[: max_chars - 1].rstrip() + "…"
    return ""


def summarize_action_steps(steps: Any, *, limit: int = 12) -> list[dict[str, Any]]:
    """Extract objective per-step action outcomes/effects from runtime ``steps`` records."""
    if not isinstance(steps, Sequence) or isinstance(steps, str | bytes):
        return []
    out: list[dict[str, Any]] = []
    for raw in list(steps)[-max(1, int(limit)) :]:
        if not isinstance(raw, dict):
            continue
        acts: list[dict[str, Any]] = []
        for item in raw.get("actions") or ():
            if isinstance(item, dict):
                acts.append({
                    "raw": str(item.get("raw") or item.get("verb") or ""),
                    "verb": str(item.get("verb") or ""),
                    "ok": bool(item.get("ok", True)),
                    "error": item.get("error"),
                })
        rec: dict[str, Any] = {"step": raw.get("step"), "actions": acts}
        if "page_changed" in raw and raw.get("page_changed") is not None:
            rec["page_changed"] = bool(raw.get("page_changed"))
        if isinstance(raw.get("unchanged_frame_count"), int) and not isinstance(raw.get("unchanged_frame_count"), bool):
            rec["unchanged_frame_count"] = int(raw["unchanged_frame_count"])
        if raw.get("reflection") is not None:
            rec["reflected"] = True
        out.append(rec)
    return out


def frame_age_s(frame: Any, *, now: float | None = None) -> float | None:
    ts = float(getattr(frame, "ts", 0.0) or 0.0)
    if ts <= 0.0:
        return None
    return max(0.0, (time.time() if now is None else float(now)) - ts)


def is_frame_stale(frame: Any, *, max_age_s: float = STAGE_START_FRAME_MAX_AGE_S, now: float | None = None) -> bool:
    if frame is None:
        return True
    age = frame_age_s(frame, now=now)
    return age is None or age > max_age_s


async def _capture_current_frame(
    device: DeviceBackend, seq: int, *, max_edge: int = 1470, quality: int = 65, force_fresh: bool = False
) -> ScreenFrame | None:
    latest = device.get_latest_frame()
    if latest is not None and not force_fresh:
        return ensure_jpeg_frame(latest, max_edge=max_edge, quality=quality)
    if callable(capture := getattr(device, "capture_screen_frame", None)):
        with contextlib.suppress(Exception):
            if (fr := await capture(seq=seq, max_edge=max_edge, quality=quality)) is not None:
                return ensure_jpeg_frame(fr, max_edge=max_edge, quality=quality)
    if latest is not None:
        return ensure_jpeg_frame(latest, max_edge=max_edge, quality=quality)
    return None


def is_frame_newer_than_stage(cand: Any, pre_frame: Any, executor: Any) -> bool:
    """Return True when ``cand`` post-dates both the stage baseline frame and last completed action."""
    if cand is None:
        return False
    c_seq = int(getattr(cand, "seq", 0) or 0)
    c_ts = float(getattr(cand, "ts", 0.0) or 0.0)
    c_mono = float(getattr(cand, "mono_ts", 0.0) or 0.0)
    if pre_frame is not None:
        p_seq = int(getattr(pre_frame, "seq", 0) or 0)
        p_ts = float(getattr(pre_frame, "ts", 0.0) or 0.0)
        newer_pre = (c_seq > p_seq) if (c_seq > 0 and p_seq > 0) else (c_ts > p_ts)
        if not newer_pre:
            return False
    act_mono = float(getattr(executor, "last_action_completed_mono", 0.0) or 0.0)
    act_wall = float(getattr(executor, "last_action_completed_wall", 0.0) or 0.0)
    if act_mono <= 0.0 and act_wall <= 0.0:
        return True
    if c_mono > 0.0 and act_mono > 0.0:
        return c_mono >= act_mono
    return c_ts >= act_wall


def _pick_freshest_frame(device: DeviceBackend, executor: CompositeMobileExecutor) -> ScreenFrame | None:
    latest, settled = device.get_latest_frame(), executor.last_settled_frame
    if latest is None or settled is None:
        return latest or settled
    l_seq, s_seq = int(getattr(latest, "seq", 0) or 0), int(getattr(settled, "seq", 0) or 0)
    l_ts, s_ts = float(getattr(latest, "ts", 0.0) or 0.0), float(getattr(settled, "ts", 0.0) or 0.0)
    if l_seq == 0 and s_seq == 0:
        return latest if l_ts >= s_ts else settled
    return latest if (l_seq >= s_seq or (l_seq == 0 and l_ts >= s_ts)) else settled


def summarize_split_progress(
    events: Sequence[tuple[int, dict[str, Any]]], *, elapsed_ms: float | None = None, error: str | None = None
) -> dict[str, Any]:
    """Summarize splitter progress events into compact run-level observability metadata."""
    attempts = repairs = transient_retries = stages = 0
    model = ""
    cache_hit = False
    last_elapsed = 0.0
    last_error = ""
    for _, ev in events:
        if not isinstance(ev, Mapping):
            continue
        kind = str(ev.get("kind") or "").strip().lower()
        if kind == "attempt_start":
            attempts += 1
        elif kind == "repair_retry":
            repairs += 1
        elif kind == "transient_retry":
            transient_retries += 1
        elif kind == "cache_hit":
            cache_hit = True
        if isinstance(st := ev.get("stages"), int) and not isinstance(st, bool):
            stages = st
        if m := str(ev.get("model") or "").strip():
            model = m
        if isinstance(ems := ev.get("elapsed_ms"), int | float) and not isinstance(ems, bool):
            last_elapsed = max(last_elapsed, float(ems))
        if err := str(ev.get("error") or (ev.get("detail") if kind == "failed" else "") or "").strip():
            last_error = err[:240]
    if attempts == 0 and cache_hit:
        attempts = 1
    out: dict[str, Any] = {
        "attempts": attempts,
        "repairs": repairs,
        "elapsed_ms": round(float(elapsed_ms) if elapsed_ms is not None else last_elapsed, 1),
    }
    if model:
        out["model"] = model
    if cache_hit:
        out["cache_hit"] = True
    if stages > 0:
        out["stages"] = stages
    if transient_retries > 0:
        out["transient_retries"] = transient_retries
    if err_txt := str(error or last_error or "").strip():
        out["error"] = err_txt[:240]
    return out


def make_replan_progress_callback(coord: Any, stage_index: int) -> Any:
    """Create the `on_progress` callback emitting `replan_progress` checkpoints and hook events."""

    async def _on_prog(ev_data: dict[str, Any]) -> None:
        ts_now = _now_ms()
        coord._emit_checkpoint(stage_index, "replan_progress", ts_ms=ts_now, data=dict(ev_data))
        await coord._emit_progress_hook(
            "split_progress",
            stage=int(ev_data.get("attempt") or 1),
            total_stages=int(ev_data.get("total_attempts") or 1),
            verb=str(ev_data.get("kind") or "attempt_start"),
            raw=str(ev_data.get("reasoning_effort") or ""),
            summary=str(ev_data.get("message") or ""),
            stage_goal=str(ev_data.get("detail") or ""),
            ts_ms=ts_now,
        )

    return _on_prog


def _sort_stage_timeline(raw_tl: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if len(raw_tl) < 3:
        return raw_tl
    head = [raw_tl[0]] if raw_tl[0].get("action") == "stage_start" else []
    tail = [raw_tl[-1]] if raw_tl[-1].get("action") == "stage_settled" else []
    mid = sorted(
        enumerate(raw_tl[len(head) : len(raw_tl) - len(tail)]),
        key=lambda p: (
            0 if str(p[1].get("action") or "").startswith("startup_peak") else 1,
            float(p[1].get("_ts") or 0.0),
            p[0],
        ),
    )
    return [*head, *(item for _, item in mid), *tail]
