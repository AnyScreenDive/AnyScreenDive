"""Cohesive runtime helpers and dataclasses backing `session_runner.py`."""

from __future__ import annotations

import asyncio
import contextlib
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.report.schema import StageStatus
from skydive_ext.tools.protocol import AppToolkit

from .credentials import DEFAULT_MAX_STEPS_PER_TASK, DEFAULT_TOOL_TIMEOUT_S, redact_value
from .splitter import SplitPlan

DEFAULT_SHUTDOWN_TIMEOUT_S = 5.0
DEFAULT_RECOVERY_STAGE_MAX_STEPS = 16
STATUS_MAP: dict[str, StageStatus] = {
    "completed": "pass",
    "impossible": "inconclusive",
    "inconclusive": "inconclusive",
    "max_steps": "max_steps",
    "timeout": "timeout",
    "wall_budget": "timeout",
    "error": "error",
    "stopped": "interrupted",
    "paused": "fail",
}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _redact_report_model(model: Any, secrets: tuple[str, ...] = ()) -> Any:
    return type(model).model_validate(redact_value(model.model_dump(mode="json"), secrets))


def _emit_to_reporter(reporter: Any, event: Any) -> None:
    if reporter is None:
        return
    with contextlib.suppress(Exception):
        if callable(fn := getattr(reporter, "emit_event", None)):
            fn(event)


def _safe_call(obj: Any, method: str, *args: Any, **kwargs: Any) -> Any:
    if obj is None or not callable(fn := getattr(obj, method, None)):
        return None
    with contextlib.suppress(Exception):
        return fn(*args, **kwargs)
    return None


@dataclass
class _RecoveryState:
    max_consecutive_attempts: int = 2
    consecutive_attempts: int = 0
    original_blocker: str = ""
    attempted_strategies: list[str] = field(default_factory=list)
    active_recovery_stage_index: int | None = None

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

    def format_context_block(self) -> str:
        if not self.original_blocker and not self.attempted_strategies:
            return ""
        rem = max(0, self.max_consecutive_attempts - self.consecutive_attempts)
        lines = [f"[Recovery History] ({self.consecutive_attempts}/{self.max_consecutive_attempts}, remaining: {rem})"]
        if self.original_blocker:
            lines.append(f"- Original blocker: {self.original_blocker[:200]}")
        lines.extend(f"- Attempt #{i}: {s[:240]}" for i, s in enumerate(self.attempted_strategies, start=1))
        return "\n".join(lines)


@dataclass
class SessionConfig:
    case_name: str
    target_package: str = ""
    run_id: str = ""
    runs_dir: str = ""
    max_wall_sec: int = 120
    max_steps_per_stage: int = DEFAULT_MAX_STEPS_PER_TASK
    dialect: str = "deepseek"
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None
    strong_base_url: str | None = None
    strong_api_key: str | None = None
    strong_model: str | None = None
    stateful_kv: bool = False
    thinking_level: str | None = None
    enable_audit: bool = True
    audit_concurrency: int = 4
    save_video: bool = False
    stream_digest: bool = True
    tool_timeout_s: float = DEFAULT_TOOL_TIMEOUT_S
    shutdown_timeout_s: float = DEFAULT_SHUTDOWN_TIMEOUT_S
    has_write_action: bool = False
    meta: dict[str, Any] = field(default_factory=dict)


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


@dataclass
class StartupCaptureHandle:
    recorder: Any | None = None
    recording_path: str | None = None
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


def make_run_dir(runs_dir: str | Path, run_id: str) -> Path:
    d = Path(runs_dir) / run_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def should_retry_session(*, has_write_action: bool, toolkit: AppToolkit | None = None, executor: Any | None = None) -> bool:
    """Never auto-retry a session once any write action has been declared or attempted."""
    if has_write_action:
        return False
    if toolkit is not None and bool(getattr(toolkit, "has_write_action", False)):
        return False
    return not (executor is not None and bool(getattr(executor, "has_write_action", False)))


def bind_device_ledger_hook(device: DeviceBackend, toolkit: Any | None, auditor: Any | None, stage_getter: Any) -> None:
    """Wire optional ledger callback from RemoteHttpToolkit straight into auditor.ledger."""
    if toolkit is None or auditor is None or not hasattr(auditor, "ledger"):
        return
    del device
    if hasattr(toolkit, "_on_ledger_entries"):
        toolkit._on_ledger_entries = lambda tool_name, entries: auditor.ledger.record_tool_output(
            tool_name, {"ledger_entries": entries}, stage_index=int(stage_getter())
        )


def serialize_split_plan(plan: SplitPlan) -> list[dict[str, Any]]:
    return [
        {
            "index": st.index,
            "action": st.action,
            "assert": st.assert_spec,
            "conditional": st.conditional,
            "depends_on_prior_stage": st.depends_on_prior_stage,
        }
        for st in plan.steps
    ]
