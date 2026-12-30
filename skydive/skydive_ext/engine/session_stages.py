"""Stage execution and setup-tool helpers for `SessionCoordinator`."""

from __future__ import annotations

import asyncio
import contextlib
import time
from typing import Any

from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.report import schema as _rs
from skydive_ext.tools.protocol import ToolResult

from . import credentials as _cr
from . import session_helpers as _sh
from .prompts import build_step_goal_prompt
from .roi_review import capture_native_checkpoint
from .session_helpers import STATUS_MAP
from .splitter import SplitStep, bind_setup_tool_args


class SessionStageMixin:
    """Mixin implementing per-stage execution, setup tools, and telemetry emission."""

    def _on_tool_event(
        self: Any,
        *,
        toolkit: str,
        tool_name: str,
        args: dict[str, Any],
        result: ToolResult,
        elapsed_ms: float,
    ) -> None:
        self.forensics.notify_stage_mutation()
        if result.ok and hasattr(self.active_auditor, "ledger"):
            _sh._safe_call(
                self.active_auditor.ledger,
                "record_tool_output",
                tool_name,
                result.data,
                stage_index=self.current_stage_idx,
            )
        if getattr(self.executor, "has_write_action", False) or getattr(self.primary_toolkit, "has_write_action", False):
            self.run_has_write_action = True
        ev = _rs.ToolEvent(
            run_id=self.run_id,
            stage_index=self.current_stage_idx,
            ts_ms=_sh._now_ms(),
            elapsed_ms=round(elapsed_ms, 1),
            toolkit=toolkit,
            tool_name=tool_name,
            args=_cr.mask_secret_args(args),
            ok=result.ok,
            fatal=result.fatal,
            summary=result.summary,
            error=result.error or None,
            data=_cr.mask_secret_args(result.data),
        )
        _sh._emit_to_reporter(self.active_reporter, ev)

    async def _run_setup_tools(self: Any) -> None:
        if not self.plan.setup_tools:
            return
        for st in self.plan.setup_tools:
            if self.stop_event.is_set():
                return
            t0 = time.perf_counter()
            hit = self.registry.find_tool(st.tool) if self.registry is not None else None
            if hit is None:
                self.executed_setup_tools.append({"tool": st.tool, "args": st.args, "ok": False, "error": "UNKNOWN_TOOL"})
                continue
            tk, spec = hit
            args = bind_setup_tool_args(spec, st.args, self.plan.meta)
            if not spec.read_only:
                self.run_has_write_action = True
            res = await tk.call(spec.name, args, self.device)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.executed_setup_tools.append({"tool": spec.name, "args": _cr.mask_secret_args(args), "ok": res.ok, "summary": res.summary})
            self._on_tool_event(toolkit=tk.app_id, tool_name=spec.name, args=args, result=res, elapsed_ms=elapsed_ms)
            if not res.ok and res.fatal:
                self.fatal_error = res.error or res.summary or f"setup tool {spec.name} failed"
                return

    async def _run_single_stage(self: Any, step: SplitStep, total_steps: int, deadline_mono: float) -> _rs.StageOutcome:
        self.current_stage_idx = step.index
        self.executor.reset_stage_state()
        t0 = time.monotonic()
        rem_s = max(1.0, deadline_mono - t0)
        if hasattr(self.runtime, "set_stage_bounds"):
            self.runtime.set_stage_bounds(max_steps=self.cfg.max_steps_per_stage, deadline_monotonic=deadline_mono)
        goal = build_step_goal_prompt(
            step.index,
            total_steps,
            step.action,
            platform=self.device.platform,
            coord_space=self.profile.coord_space,
            urls=self.plan.meta.urls or None,
            sub_actions=step.sub_actions or None,
        )
        res = await self.runtime.run_task(goal)
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        status_raw = str(res.get("status") or "error").lower()
        status = STATUS_MAP.get(status_raw, "fail")
        steps_n = int(res.get("total_steps") or 0)
        self.total_steps_count += steps_n
        if getattr(self.executor, "has_write_action", False) or getattr(self.primary_toolkit, "has_write_action", False):
            self.run_has_write_action = True

        latest = self.device.get_latest_frame()
        if latest is None:
            with contextlib.suppress(Exception):
                latest = await asyncio.wait_for(self.device.capture_screen_frame(), timeout=min(5.0, rem_s))
        ckpt_frame, ckpt_path = capture_native_checkpoint(latest, reporter=self.active_reporter, stage_index=step.index, device=self.device)
        if ckpt_frame is not None and not ckpt_frame.jpeg_bytes:
            ckpt_frame = ensure_jpeg_frame(ckpt_frame)
        ckpts: list[_rs.CheckpointEvent] = []
        if ckpt_path:
            ck = _rs.CheckpointEvent(run_id=self.run_id, stage_index=step.index, label="stage_end", ts_ms=_sh._now_ms(), frame_path=ckpt_path)
            ckpts.append(ck)
            _sh._emit_to_reporter(self.active_reporter, ck)

        self.forensics.freeze_stage_boundary(step.index, self.device)
        if self.cfg.enable_audit and step.assert_spec.strip() and self.active_auditor is not None and not self.stop_event.is_set():
            self.audit_tasks[step.index] = self.active_auditor.submit(
                stage_index=step.index,
                assert_spec=step.assert_spec,
                settled_frame=ckpt_frame,
                frame_paths=[ckpt_path] if ckpt_path else [],
                depends_on_prior_stage=step.depends_on_prior_stage,
            )

        err = str(res.get("error") or "") or None
        meta: dict[str, Any] = {}
        if res.get("outcome_unknown"):
            meta["outcome_unknown"] = True
        return _rs.StageOutcome(
            run_id=self.run_id,
            stage_index=step.index,
            stage_name=f"S{step.index}",
            goal=step.action,
            status=status,
            steps=steps_n,
            elapsed_ms=round(elapsed_ms, 1),
            error=err,
            checkpoints=ckpts,
            meta=meta,
        )
