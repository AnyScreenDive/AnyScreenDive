"""Cohesive post-drain re-audit, replan arg building, and summary helpers backing `SessionCoordinator`."""

from __future__ import annotations

import contextlib
import time
from typing import Any

from skydive_ext.report import schema as _rs
from skydive_ext.report import verdict as _vd

from . import replan_policy as _rp
from . import session_helpers as _sh
from .splitter import DEFAULT_SPLITTER_TIMEOUT_S

MIN_REPLAN_BUDGET_S = 20.0


def build_replan_kwargs(coord: Any, step: Any, outcome: _rs.StageOutcome, replan_reason: str) -> tuple[dict[str, Any], float | None]:
    """Assemble kwargs and deadline for `replan_case_intent` including declared tools and failed URL context."""
    deadline = coord._wall_deadline()
    rem = _sh.remaining_budget_s(deadline)
    rb, rk, rm, rd = coord._strong_endpoint()
    extra_note = f"Triggering stage S{step.index}: status={outcome.status}, error={outcome.error or ''}"
    rkw: dict[str, Any] = {
        "raw_goal": coord.plan.raw_goal,
        "replan_reason": replan_reason,
        "execution_context": coord._build_execution_context(extra_note=extra_note),
        "default_meta": coord.plan.meta,
        "base_url": rb, "api_key": rk, "model": rm, "dialect": rd,
        "provider": coord.cfg.provider, "slot_id": coord.cfg.slot_id,
        "stateful_kv": coord.cfg.stateful_kv,
        **({"chunk_steps": True} if coord.cfg.chunk_steps else {}),
    }
    if coord._registry is not None:
        if callable(hints_fn := getattr(coord._registry, "splitter_hints", None)):
            rkw["splitter_hints"] = hints_fn()
        if callable(setup_fn := getattr(coord._registry, "setup_tools", None)):
            rkw["setup_tools"] = setup_fn()
        if callable(all_fn := getattr(coord._registry, "list_all_tools", None)):
            rkw["declared_tools"] = [sp for specs in all_fn().values() for sp in specs]
    elif coord.active_tk is not None:
        if callable(hints_fn := getattr(coord.active_tk, "splitter_hints", None)):
            rkw["splitter_hints"] = hints_fn()
        tools = list(coord.active_tk.list_tools())
        rkw["setup_tools"] = [sp for sp in tools if sp.is_setup_tool]
        rkw["declared_tools"] = tools
    if coord._replan_fn is None:
        rkw.update({
            "platform": coord.device.platform, "package_name": coord.cfg.target_package,
            "app_mode": coord.cfg.app_mode, "on_progress": _sh.make_replan_progress_callback(coord, step.index),
            "on_prompt": lambda name, content: _sh._safe_call(coord.active_reporter, "record_prompt", name, content),
        })
        if coord.cfg.thinking_level:
            rkw["thinking_level"] = coord.cfg.thinking_level
        if rem is not None:
            rkw.update({
                "timeout_s": max(1.0, min(DEFAULT_SPLITTER_TIMEOUT_S, rem)),
                "wall_timeout_s": max(0.5, rem),
                "deadline_monotonic": deadline,
            })
    return rkw, deadline


async def maybe_reaudit_zero_action_stages(coord: Any) -> None:
    """Re-audit earlier zero-action stages when the immediate same-page follow-up stage interacted and passed."""
    active_outcomes = [
        o for o in coord.stage_outcomes
        if o.stage_index not in coord.superseded_stage_indices and o.status != "skipped"
    ]
    if len(active_outcomes) < 2 or coord.active_auditor is None or not hasattr(coord.active_auditor, "enqueue"):
        return
    reaudit_pairs: list[tuple[_rs.StageOutcome, _rs.StageOutcome, dict[str, Any]]] = []
    for prev_o, next_o in zip(active_outcomes, active_outcomes[1:], strict=False):
        next_meta = coord.step_meta_by_index.get(next_o.stage_index) or {}
        prev_meta = coord.step_meta_by_index.get(prev_o.stage_index) or {}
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
    if not reaudit_pairs:
        return
    final_frame = coord._enc(
        _sh._pick_freshest_frame(coord.device, coord.executor) if coord.executor is not None else coord.device.get_latest_frame()
    )
    if final_frame is None:
        return
    enqueued_meta: dict[int, tuple[int, list[str]]] = {}
    for prev_o, next_o, meta_d in reaudit_pairs:
        step_obj = meta_d["step"]
        final_fp = (
            coord._save_frame(final_frame, "checkpoint", stage_index=prev_o.stage_index, suffix="reaudit")
            or next((c.frame_path for c in reversed(next_o.checkpoints) if c.frame_path), None)
            or (next_o.audit.frame_paths[-1] if (next_o.audit and next_o.audit.frame_paths) else None)
        )
        re_paths = [final_fp] if final_fp else list(prev_o.audit.frame_paths if prev_o.audit else ())
        enqueued_meta[prev_o.stage_index] = (next_o.stage_index, re_paths)
        coord.active_auditor.enqueue(
            stage_index=prev_o.stage_index, action=step_obj.action, assert_spec=step_obj.assert_spec,
            frame=final_frame, context_frames=[], frame_paths=re_paths,
            extra_facts={"reaudit": f"same_page_frame_after_S{next_o.stage_index}_from_zero_action_S{prev_o.stage_index}"},
            sub_assertions=step_obj.sub_assertions, sub_actions=step_obj.sub_actions,
            sub_assertion_anchors=step_obj.sub_assertion_anchors, wait_for_prior=False,
        )
    re_results = await _sh.drain_auditor(
        coord.active_auditor, timeout_s=_sh.remaining_budget_s(coord._wall_deadline())
    )
    re_by_st = {ar.stage_index: ar for ar in re_results if ar.ok and ar.verdict == "pass"}
    for i, out in enumerate(coord.stage_outcomes):
        if (ar := re_by_st.get(out.stage_index)) is not None and (info := enqueued_meta.get(out.stage_index)):
            next_si, re_paths = info
            updated_meta = {**dict(ar.meta or {}), "reaudited_from_stage": next_si, "reaudited_zero_action": True}
            why = f"[re-audited on final settled frame after zero-action S{out.stage_index} (post-S{next_si})] {ar.why}"
            updated_ar = ar.model_copy(update={"frame_paths": re_paths, "why": why, "meta": updated_meta})
            coord.stage_outcomes[i] = out.model_copy(update={"audit": updated_ar, "status": "pass"})


def collect_write_tools(coord: Any) -> list[str]:
    write_tools: list[str] = []
    for src in (coord.executor, coord.active_tk, coord._toolkit):
        if src is None:
            continue
        if getattr(src, "has_write_action", False):
            coord.run_has_write_action = True
        for name in getattr(src, "attempted_write_tools", ()) or ():
            clean = str(name).strip()
            if clean and clean not in write_tools:
                write_tools.append(clean)
    return write_tools


async def build_and_write_run_summary(coord: Any, *, token_tracker: Any, write_tools: list[str]) -> _rs.RunSummary:
    """Finalize stage outcomes, compute three-state run summary, stop recording, and persist reports."""
    active_done, expected = _rp.compute_active_stage_totals(coord.stage_outcomes, coord.pending_steps)
    classes = [
        "skipped" if _rp.is_superseded_stage(o) else _vd.stage_outcome_class(
            o.status, o.audit.model_dump() if o.audit is not None else None
        )
        for o in coord.stage_outcomes
    ]
    passed = sum(1 for c in classes if c == "pass")
    inconclusive = sum(1 for c in classes if c == "inconclusive")
    raw_failed = sum(1 for c in classes if c == "fail")
    active_stages = [o for o in coord.stage_outcomes if not _rp.is_superseded_stage(o) and o.status != "skipped"]
    v_states = [
        _vd.resolve_verification_state(
            o.audit.verdict if o.audit is not None else None,
            audit_ok=o.audit.ok if o.audit is not None else None,
            has_audit=o.audit is not None,
        )
        for o in active_stages
    ]
    verified_count = sum(1 for vs in v_states if vs == "audited_pass")
    audit_total = sum(1 for vs in v_states if vs != "executed_unverified")
    unverified_count = sum(1 for vs in v_states if vs == "executed_unverified")
    unverified_notes = [
        f"S{o.stage_index}: {note}"
        for o, vs in zip(active_stages, v_states, strict=True)
        if vs == "executed_unverified"
        and (note := str(o.exec_observation or o.final_reflection or o.error or "").strip())
    ]
    capture_empty = any(
        str(o.error or "").strip().upper() == "SCREEN_CAPTURE_EMPTY"
        or (isinstance(o.meta, dict) and str(o.meta.get("error_code") or "").upper() == "SCREEN_CAPTURE_EMPTY")
        for o in active_stages
    )
    if capture_empty and raw_failed == 0:
        raw_failed = 1
    failed = max(1, raw_failed) if coord.fatal_error is not None else raw_failed
    run_outcome = _vd.compute_run_outcome(
        passed_stages=passed, failed_stages=failed, inconclusive_stages=inconclusive, total_stages=expected,
        has_fatal_error=coord.fatal_error is not None, explicit_ok=(active_done == expected and failed == 0 and inconclusive == 0),
    )
    run_ok = run_outcome == "pass"
    await _sh._refresh_osp_web_forensics(coord.device)
    failure_kind = _vd.resolve_failure_kind(
        outcome=run_outcome, fatal_error=coord.fatal_error or "",
        stages=[o.model_dump() for o in coord.stage_outcomes],
    )
    total_wall = (
        float(coord.active_reporter.total_wall_sec())
        if callable(getattr(coord.active_reporter, "total_wall_sec", None))
        else round(time.monotonic() - coord._run_started_mono, 3)
    )
    meta = {
        **coord.base_run_meta,
        **({"fatal_error": coord.fatal_error} if coord.fatal_error else {}),
        **({"setup_forensics": coord.setup_forensics} if coord.setup_forensics else {}),
        **({"recording_error": rec_err} if (rec_err := str(getattr(coord, "recording_error", "") or "").strip()) else {}),
        **({"setup_band_end_ms": round(float(sbe), 1)} if (sbe := getattr(coord, "setup_band_end_ms", None)) is not None else {}),
        **({"audit_total": audit_total, "verified_stage_count": verified_count, "executed_unverified_count": unverified_count} if active_stages else {}),
        **({"unverified_stage_notes": unverified_notes} if (audit_total == 0 and unverified_notes) else {}),
        **({"replan_count": coord.replan_count} if coord.replan_count > 0 else {}),
        **({"entry_package": ep} if (ep := str(getattr(coord, "entry_package", "") or "").strip()) else {}),
        **({"foreground_package": fp} if (fp := str(getattr(coord, "foreground_package", "") or "").strip()) else {}),
        **({"app_transitions": tr} if (tr := list(getattr(coord, "app_transitions", ()) or ())) else {}),
        **({"involved_apps": ia} if (ia := list(getattr(coord, "involved_apps", ()) or ())) else {}),
        "total_wall_sec": total_wall,
        "planned_stage_count": expected,
        "pending_stage_count": len(coord.pending_steps),
        "superseded_stage_count": len(coord.superseded_stage_indices),
        **({"failure_kind": failure_kind} if failure_kind else {}),
        **({"attempted_write_tools": write_tools} if write_tools else {}),
        **({"token_usage": token_tracker.to_dict(), "total_tokens": token_tracker.total_tokens} if token_tracker.has_usage else {}),
    }
    if coord.device.platform == "web":
        from skydive_ext.report.forensics import _freeze_web_state

        web_state = _freeze_web_state(coord.device)
        ms = web_state.get("mock_summary")
        if any(web_state.get(k) for k in ("cookie_warnings", "console_errors", "http_errors", "failed_requests")) or (
            isinstance(ms, dict) and (ms.get("total_rules") or ms.get("total_hits"))
        ):
            meta["web_forensics"] = web_state
    ledger_list = coord.active_auditor.ledger.to_list() if hasattr(coord.active_auditor, "ledger") else []
    await coord._finalize_recording()
    summary = _rs.RunSummary(
        run_id=coord.run_id, case_name=coord.cfg.case_name, platform=coord.device.platform, serial=coord.device.serial,
        ok=run_ok, passed=run_ok, outcome=run_outcome, passed_stages=passed, failed_stages=failed,
        impossible_stages=inconclusive, inconclusive_count=inconclusive, total_stages=active_done,
        total_steps=coord.total_steps_count, wall_ms=round((time.monotonic() - (coord.post_login_t0 or time.monotonic())) * 1000.0, 1),
        total_wall_sec=total_wall, failure_kind=failure_kind, attempted_write_tools=write_tools,
        recording_path=coord.recording_path, stages=coord.stage_outcomes, started_at_ms=coord.started_at_ms,
        finished_at_ms=_sh._now_ms(), has_write_action=coord.run_has_write_action, cross_stage_ledger=ledger_list, meta=meta,
    )
    if hasattr(coord.active_reporter, "write_final"):
        wrote, write_err = False, None
        try:
            wrote = coord.active_reporter.write_final(summary) is not None or (coord.run_dir / "report.html").exists()
        except Exception as exc:
            write_err = str(exc)
        if wrote:
            if not summary.report_path:
                summary = summary.model_copy(update={"report_path": "report.html"})
            if (coord.run_dir / "summary.json").exists():
                with contextlib.suppress(Exception):
                    summary = _rs.RunSummary.model_validate_json((coord.run_dir / "summary.json").read_text(encoding="utf-8"))
        else:
            err_meta = dict(summary.meta)
            err_meta["report_write_error"] = write_err or "write_final returned None without creating report.html"
            summary = summary.model_copy(update={"report_path": None, "meta": err_meta})
            with contextlib.suppress(OSError):
                (coord.run_dir / "summary.json").write_text(summary.model_dump_json(indent=2), encoding="utf-8")
    else:
        _sh._emit_to_reporter(coord.active_reporter, summary)
    return _sh._redact_report_model(summary)


async def fetch_fresh_frame_with_retry(coord: Any, next_seq: int) -> Any:
    """Fetch the freshest frame from device/executor, retrying with optional reconnect on cold/empty streams."""
    import asyncio

    from skydive_ext.extensions import get_active_extension

    assert coord.executor is not None
    coord.frame_seq = max(coord.frame_seq, next_seq)
    fr = _sh._pick_freshest_frame(coord.device, coord.executor)
    if fr is None:
        ch = get_active_extension().coordinator_hooks
        retry_s = float(ch.fresh_frame_retry_timeout_s) if ch is not None else 0.0
        has_hook = retry_s > 0.0
        cold_start = getattr(coord, "_last_valid_frame", None) is None
        platform = str(getattr(coord.device, "platform", "") or "").lower()
        harmony = platform == "harmony"
        wait_s = (max(retry_s, 30.0 if harmony else 10.0) if cold_start else retry_s) if has_hook else (30.0 if harmony else 6.0)
        reconnect_after_s = 3.0 if has_hook else 1.8
        sleep_cap_s = 0.15 if has_hook else 0.2
        t_start = time.monotonic()
        dl = t_start + (0.2 if getattr(coord.device, "_stopped", False) else wait_s)
        reconnected = False
        while fr is None and (rem := dl - time.monotonic()) > 0:
            t0 = time.monotonic()
            with contextlib.suppress(Exception):
                fr = await coord.device.wait_for_frame(after_seq=0, timeout_ms=min(1500, max(200, int(rem * 1000))))
            if fr is None and not harmony and callable(cap := getattr(coord.device, "capture_screen_frame", None)):
                with contextlib.suppress(Exception):
                    fr = await cap(seq=coord.frame_seq, max_edge=coord.profile.watch_max_edge, quality=coord.profile.jpeg_quality)
            if fr is not None or getattr(coord.device, "_stopped", False):
                break
            if not reconnected and not harmony and (time.monotonic() - t_start) >= reconnect_after_s:
                reconnected = True
                tk = coord.active_tk or (coord.executor._active_toolkit() if coord.executor else None)
                if tk is not None and any(getattr(s, "name", "") == "reconnect" for s in tk.specs()):
                    with contextlib.suppress(Exception):
                        await tk.call("reconnect", {}, coord.device)
            elif has_hook and not cold_start and (time.monotonic() - t0) < 0.05:
                break
            if (rem2 := dl - time.monotonic()) > 0:
                await asyncio.sleep(min(sleep_cap_s, rem2))
    enc = coord._enc(fr)
    if enc is not None:
        coord._last_valid_frame = enc
    return enc

