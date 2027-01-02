"""Stage execution, setup tools, runtime event recording, and timeline helpers for `SessionCoordinator`."""

from __future__ import annotations

import contextlib
import hashlib
import time
from collections.abc import Mapping, Sequence
from typing import Any

from skydive_agent.types import ActionCommand, EngineEvent, ScreenFrame

from skydive_ext.devices import settle as _st
from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.report import schema as _rs
from skydive_ext.tools.protocol import ToolResult, validate_tool_args

from . import _url_tools
from . import credentials as _cr
from . import replan_policy as _rp
from . import session_helpers as _sh
from . import temporal_audit as _ta
from .credentials import mask_secrets
from .prompts import build_step_goal_prompt
from .roi_review import capture_native_checkpoint
from .session_helpers import DEFAULT_RECOVERY_STAGE_MAX_STEPS, STATUS_MAP, _enrich_tool_args
from .splitter import SplitStep

EXEC_OBSERVATION_MAX_CHARS = 800
_TRIVIAL_EXEC_OBSERVATIONS = frozenset({
    "ok", "okay", "done", "completed", "complete", "success", "succeeded", "finished", "pass", "passed",
    "完成", "已完成", "成功", "已成功", "好的", "好了",
})
_OBS_STRIP_PUNCT = ".,!?;:。，！？；：'\"`()（）[]【】"


def _unquote_raw_arg(raw_arg: str) -> str:
    t = raw_arg.strip()
    if len(t) >= 2 and t[0] == t[-1] and t[0] in ('"', "'"):
        t = t[1:-1].replace('\\"', '"').replace("\\'", "'").replace("\\n", "\n").replace("\\t", "\t").replace("\\\\", "\\")
    return t


def _is_trivial_exec_observation(text: str) -> bool:
    norm = " ".join(text.strip().strip(_OBS_STRIP_PUNCT).split()).lower()
    return not norm or norm in _TRIVIAL_EXEC_OBSERVATIONS


def extract_exec_observation(ev_data: Mapping[str, Any], *, secrets: Sequence[str] = ()) -> str:
    """Extract a masked, non-trivial objective observation from a `done` or `say` action result."""
    if str(ev_data.get("verb") or "").strip().lower() not in ("done", "say") or not bool(ev_data.get("ok", True)):
        return ""
    cand = ""
    if isinstance(args := ev_data.get("args"), Mapping):
        for key in ("text", "reason", "message"):
            if isinstance(val := args.get(key), str) and val.strip():
                cand = val
                break
    if not cand and isinstance(raw := ev_data.get("raw"), str):
        parts = raw.strip().split(None, 1)
        if len(parts) == 2:
            cand = _unquote_raw_arg(parts[1])
    cleaned = " ".join(cand.split()).strip()
    if not cleaned or _is_trivial_exec_observation(cleaned):
        return ""
    sec = tuple(s for s in secrets if s)
    return mask_secrets(cleaned, sec) if sec else mask_secrets(cleaned)


def format_exec_observations(
    items: Sequence[str], *, max_chars: int = EXEC_OBSERVATION_MAX_CHARS, secrets: Sequence[str] = ()
) -> str | None:
    """Mask, deduplicate, and bound stage executor observations without blurring audit fields."""
    sec = tuple(s for s in secrets if s)
    deduped: list[str] = []
    seen: set[str] = set()
    for raw in items:
        cleaned = " ".join(str(raw or "").split()).strip()
        if not cleaned or _is_trivial_exec_observation(cleaned):
            continue
        masked = mask_secrets(cleaned, sec) if sec else mask_secrets(cleaned)
        if masked and masked not in seen:
            seen.add(masked)
            deduped.append(masked)
    if not deduped:
        return None
    joined = " | ".join(deduped)
    return joined if len(joined) <= max_chars else joined[: max(1, max_chars - 1)].rstrip() + "…"


class SessionStageMixin:
    """Mixin implementing per-stage execution, setup tools, and event/timeline recording."""

    def _exec_obs_secrets(self: Any) -> tuple[str, ...]:
        found: list[str] = []
        for holder in (getattr(self, "runtime", None), getattr(self, "active_reporter", None)):
            for sec in getattr(holder, "_secrets", ()) or ():
                if isinstance(sec, str) and sec and sec not in found:
                    found.append(sec)
        return tuple(found)

    async def _emit_progress_hook(self: Any, phase: str, **fields: Any) -> None:
        from skydive_ext.extensions import get_active_extension, maybe_await

        ch = get_active_extension().coordinator_hooks
        if ch is None or ch.on_progress_event is None:
            return
        payload = {
            "phase": phase,
            "stage": getattr(self, "current_stage_idx", 0),
            "total_stages": getattr(self, "current_total_stages", 0),
            "ts_ms": _sh._now_ms(),
            **fields,
        }
        with contextlib.suppress(Exception):
            await maybe_await(ch.on_progress_event(self, phase, payload))

    def _on_tool_event(
        self: Any, *, toolkit: str, tool_name: str, args: dict[str, Any], result: ToolResult, elapsed_ms: float
    ) -> None:
        self.forensics.notify_stage_mutation()
        auditor = getattr(self, "active_auditor", None)
        if result.ok and auditor is not None and hasattr(auditor, "ledger"):
            _sh._safe_call(
                auditor.ledger, "record_tool_output", tool_name, result.data, stage_index=self.current_stage_idx
            )
        stage_idx = int(getattr(self, "current_stage_idx", 0) or 0)
        ev = _rs.ToolEvent(
            run_id=str(getattr(self, "run_id", "run")), stage_index=stage_idx, ts_ms=_sh._now_ms(), elapsed_ms=round(elapsed_ms, 1),
            toolkit=toolkit, tool_name=tool_name, args=_cr.mask_secret_args(args), ok=result.ok, fatal=result.fatal,
            summary=result.summary, error=result.error or None, data=_cr.mask_secret_args(result.data),
        )
        _sh._emit_to_reporter(getattr(self, "active_reporter", None), ev)

    def _build_execution_context(self: Any, extra_note: str = "") -> str:
        lines = [rb] if (rb := self.recovery.format_context_block()) else []
        if obs := self.recovery.format_observations_block():
            lines.append(obs)
        if self.executed_setup_tools:
            lines.append("Executed setup_tools:")
            for it in self.executed_setup_tools:
                if it.get("ok"):
                    if it.get("skipped_already_at_url"):
                        st = "OK (skipped, already at URL)"
                    elif it.get("skipped_by_caller"):
                        st = "OK (skipped by caller)"
                    else:
                        st = "OK"
                else:
                    st = f"ERR({it.get('error') or it.get('summary') or 'failed'})"
                lines.append(f"- {it.get('tool')}({it.get('args')}) -> {st}")
        else:
            lines.append("Executed setup_tools: (none)")
        if self.plan.meta.phone and not self.ran_login:
            lines.append("NOTE: Account credentials are present in metadata, but login setup_tool has NOT been executed yet.")
        if self.stage_outcomes:
            lines.append("Completed / attempted stages:")
            for o in self.stage_outcomes[-12:]:
                parts = [f"S{o.stage_index} [{o.status}] {o.goal}"]
                if o.error:
                    parts.append(f"error={o.error}")
                if o.audit is not None and o.audit.verdict != "skipped":
                    parts.append(f"audit={o.audit.verdict}({o.audit.why or ''})")
                lines.append("- " + " | ".join(parts))
        if self.pending_steps:
            lines.extend(["Remaining planned steps:", *(f"- S{st.index}: {st.action}" for st in self.pending_steps[:8])])
        if (dev := getattr(self, "device", None)) is not None:
            if cur_fg := str(getattr(self, "foreground_package", "") or "").strip():
                lines.append(f"Foreground package: {cur_fg}")
            if (transitions := list(getattr(self, "app_transitions", ()) or ())) and len(transitions) >= 2:
                lines.append("App transitions: " + " -> ".join(transitions[-8:]))
            if fg_evs := list(getattr(self, "foreground_events", ()) or ())[-5:]:
                lines.extend(fg_evs)
            if cur_u := str(getattr(dev, "current_url", "") or "").strip():
                lines.append(f"Current URL: {cur_u}")
            if (visited := list(getattr(self, "stage_visited_urls", ()) or ())) and len(visited) >= 2:
                lines.append("Visited URLs: " + " -> ".join(visited[-6:]))
            if http_errs := list(getattr(dev, "http_errors", ()) or ())[-5:]:
                parts = [
                    f"{e.get('status') or e.get('statusCode') or 'ERR'} {str(e.get('url') or '')[:120]}"
                    if isinstance(e, dict) else str(e)[:120]
                    for e in http_errs
                ]
                lines.append("Recent HTTP errors: " + "; ".join(parts))
            if failed_reqs := list(getattr(dev, "failed_requests", ()) or ())[-4:]:
                parts = [
                    f"{str(e.get('errorText') or e.get('error') or 'failed')} {str(e.get('url') or '')[:100]}"
                    if isinstance(e, dict) else str(e)[:120]
                    for e in failed_reqs
                ]
                lines.append("Failed network requests: " + "; ".join(parts))
            if console_errs := list(getattr(dev, "console_errors", ()) or ())[-3:]:
                lines.append(f"Console errors ({len(console_errs)} recent): " + "; ".join(str(x)[:100] for x in console_errs))
        if extra_note.strip():
            lines.append(extra_note.strip())
        return "\n".join(lines)

    def _track_stage_url(self: Any) -> None:
        u = str(getattr(self.device, "current_url", "") or "").strip()
        if u and (not self.stage_visited_urls or self.stage_visited_urls[-1] != u):
            self.stage_visited_urls.append(u)

    def _record_timeline_frame(
        self: Any, frame_obj: ScreenFrame | None, frame_path: str | None, video_time_ms: float | None,
        *, action: str = "", is_peak: bool = False, peak_score: float | None = None,
        ts: float | None = None, offset_ms: float | None = None, url: str | None = None,
    ) -> bool:
        self._track_stage_url()
        if frame_obj is None:
            return False
        needs_enc = not getattr(frame_obj, "jpeg_bytes", None) and _ta._has_encodable_image(frame_obj)
        ready = self._enc(frame_obj) if needs_enc else frame_obj
        if not (jpeg := getattr(ready, "jpeg_bytes", None)):
            return False
        sig = hashlib.sha1(jpeg).hexdigest()
        page_url = str(url if url is not None else getattr(self.device, "current_url", "") or "").strip()
        if sig in self.stage_seen_sigs:
            existing = next((ex for ex in self.stage_timeline if ex.get("_sig") == sig), None)
            if existing is not None and page_url and existing.get("url") != page_url:
                urls = existing.setdefault("urls", [existing["url"]] if existing.get("url") else [])
                if page_url not in urls:
                    urls.append(page_url)
            if is_peak and existing is not None:
                existing["is_peak"] = True
                if peak_score is not None:
                    existing["peak_score"] = max(float(existing.get("peak_score") or 0.0), float(peak_score))
                return False
            if action == "stage_settled" and existing is not None:
                if frame_path:
                    existing["frame_path"] = frame_path
                existing["action"] = "stage_settled"
                if video_time_ms is not None:
                    existing["video_time_ms"] = video_time_ms
                return False
            return False
        self.stage_seen_sigs.add(sig)
        entry: dict[str, Any] = {
            "frame": ready, "frame_path": frame_path, "video_time_ms": video_time_ms, "action": action,
            "_sig": sig, "_ts": float(ts) if ts is not None else float(getattr(ready, "ts", 0.0) or time.time()),
        }
        if page_url:
            entry["url"] = page_url
        if is_peak:
            entry["is_peak"] = True
        if peak_score is not None:
            entry["peak_score"] = float(peak_score)
        if offset_ms is not None:
            entry["offset_ms"] = round(float(offset_ms), 1)
        self.stage_timeline.append(entry)
        return True

    async def _on_runtime_event(self: Any, ev: EngineEvent) -> None:
        if ev.type == "action.emit":
            self.forensics.notify_stage_mutation()
            self.last_action_emit_vid_ms = self._video_offset_ms()
            verb_raw = str(ev.data.get("verb") or "")
            verb = verb_raw.strip().lower()
            ar = ev.data.get("args") if isinstance(ev.data.get("args"), dict) else {}
            raw_masked = mask_secrets(str(ev.data.get("raw") or verb_raw))
            sum_masked = mask_secrets(str(ar.get("text") or ar.get("tool_name") or raw_masked or verb_raw))
            await self._emit_progress_hook("action_emit", verb=verb_raw, raw=raw_masked, summary=sum_masked)
            if verb in ("tap", "click", "double_click", "right_click", "long_press", "swipe", "drag") and self.active_reporter is not None:
                cue_meta: dict[str, Any] = {"coord_space": self.app_cfg.agent.coord_space}
                fw, fh = ev.data.get("frame_width"), ev.data.get("frame_height")
                if isinstance(fw, int) and isinstance(fh, int) and fw > 0 and fh > 0:
                    cue_meta["frame_width"], cue_meta["frame_height"] = fw, fh
                self.active_reporter.emit_ephemeral_event({
                    "event_type": "action_cue",
                    "run_id": self.run_id,
                    "stage_index": self.current_stage_idx,
                    "ts_ms": _sh._now_ms(),
                    "action_raw": str(ev.data.get("raw") or ""),
                    "action_verb": verb,
                    "action_args": _cr.mask_secret_args(dict(ev.data.get("args") or {})),
                    "meta": cue_meta,
                })
            return
        if ev.type == "reflection.started":
            await self._emit_progress_hook("reflection_start", verb="reflect")
            return
        if ev.type == "action.effect":
            obs = {
                "step": ev.data.get("step"),
                "page_changed": bool(ev.data.get("page_changed")),
                "unchanged_frame_count": int(ev.data.get("unchanged_frame_count") or 0),
                "actions": list(ev.data.get("actions") or []),
            }
            if self.active_reporter is not None and hasattr(self.active_reporter, "emit_ephemeral_event"):
                with contextlib.suppress(Exception):
                    self.active_reporter.emit_ephemeral_event({
                        "event_type": "action_effect", "run_id": self.run_id,
                        "stage_index": self.current_stage_idx, "ts_ms": _sh._now_ms(), **obs,
                    })
            return
        if ev.type not in ("action.result", "reflection.json"):
            return
        if ev.type == "reflection.json":
            dec_ev = dict(ev.data.get("decision") or {})
            cands = (ev.data.get("replan_reason"), *(dec_ev.get(k) for k in ("next_action_plan", "diagnosis", "reason", "analysis", "summary")))
            refl_txt = mask_secrets(next((t for c in cands if (t := str(c or "").strip())), ""))
            if bounded := _sh.bound_reflection_summary(dec_ev):
                self._stage_last_reflection = mask_secrets(bounded)
            await self._emit_progress_hook("reflection_done", verb="reflect", reflection_text=refl_txt[:240], summary=refl_txt[:240])
        assert self.executor is not None
        self.stage_tick_counter += 1
        self.global_tick_counter += 1
        cur_frame = _sh._pick_freshest_frame(self.device, self.executor)
        ready_cur = self._enc(cur_frame)
        fp = self._save_frame(ready_cur, "tick", stage_index=self.current_stage_idx, tick_index=self.global_tick_counter)
        meta: dict[str, Any] = {"coord_space": self.app_cfg.agent.coord_space}
        if ready_cur is not None and ready_cur.width > 0 and ready_cur.height > 0:
            meta["frame_width"], meta["frame_height"] = ready_cur.width, ready_cur.height
        if isinstance(u := ev.data.get("usage"), dict) and u:
            meta["usage"] = dict(u)
        elapsed_ms = float(ev.data.get("elapsed_ms") or 0.0)
        llm_ms, total_ms = 0.0, round(elapsed_ms, 1)
        if ev.type == "action.result":
            if isinstance(ttft := ev.data.get("ttft_ms"), (int, float)):
                llm_ms = round(float(ttft), 1)
                meta["ttft_ms"] = llm_ms
            meta["llm_ms"] = llm_ms
            total_ms = round(elapsed_ms + llm_ms, 1)
            meta["total_ms"] = total_ms
            if isinstance(ev_meta := ev.data.get("meta"), dict) and isinstance(ev_meta.get("error_details"), dict):
                meta["error_details"] = dict(ev_meta["error_details"])
            if fb := str(getattr(self.executor, "last_action_feedback", "") or "").strip():
                meta["feedback"] = fb[:160]
            if fg_note := str(getattr(self.executor, "last_foreground_change", "") or "").strip():
                meta["foreground_changed"] = fg_note
            elif hasattr(self, "_sync_foreground_state"):
                await self._sync_foreground_state(refresh=False)
            res_vid = self._video_offset_ms()
            if self.last_action_emit_vid_ms is not None:
                vid_ms, self.last_action_emit_vid_ms = self.last_action_emit_vid_ms, None
            else:
                vid_ms = round(max(0.0, res_vid - elapsed_ms), 1) if res_vid is not None else None
            if res_vid is not None:
                meta["result_video_time_ms"] = res_vid
            verb = str(ev.data.get("verb") or "")
            if verb.strip().lower() in ("done", "say") and (
                obs_txt := extract_exec_observation(ev.data, secrets=self._exec_obs_secrets())
            ):
                obs_list = getattr(self, "_stage_exec_observations", None)
                if not isinstance(obs_list, list):
                    obs_list = []
                    self._stage_exec_observations = obs_list
                if obs_txt not in obs_list:
                    obs_list.append(obs_txt)
            if verb not in ("say", "noop", "escalate"):
                act_lbl = " ".join(str(ev.data.get("raw") or verb).split())[:48]
                self._record_timeline_frame(ready_cur, fp, res_vid, action=act_lbl)
            if verb not in ("say", "noop", "escalate", "done", "pen", "marker", "label", "caption", "clear"):
                act_log = getattr(self, "_stage_action_log", None)
                if isinstance(act_log, list):
                    raw_s = mask_secrets(" ".join(str(ev.data.get("raw") or verb).split())[:120])
                    st_s = "OK" if bool(ev.data.get("ok", True)) else f"ERR({mask_secrets(str(ev.data.get('error') or 'err'))[:48]})"
                    fb_s = mask_secrets(str(getattr(self.executor, "last_action_feedback", "") or "")[:80])
                    act_log.append(f"{raw_s} -> {st_s}" + (f" [{fb_s}]" if fb_s else ""))
            if self.peak_monitor is not None and cur_frame is not None and verb not in ("wait", "say", "noop", "escalate", "done"):
                self.peak_monitor.set_baseline(cur_frame)
            tk_kw: dict[str, Any] = {
                "ts_ms": _sh._now_ms(), "video_time_ms": vid_ms, "action_raw": str(ev.data.get("raw") or ""),
                "action_verb": verb, "action_args": _cr.mask_secret_args(dict(ev.data.get("args") or {})),
                "action_ok": bool(ev.data.get("ok", True)),
                "action_error": str(ev.data["error"]) if ev.data.get("error") else None, "reflection": None,
            }
        else:
            dec = dict(d) if isinstance(d := ev.data.get("decision"), dict) else {}
            plan_txt = mask_secrets(str(dec.get("next_action_plan") or "").strip())
            if "next_action_plan" in dec:
                dec["next_action_plan"] = plan_txt
            meta.update({"mode": "S2", "step": ev.data.get("step")})
            action_raw = "reflect: done" if dec.get("task_completed") else (f"reflect: {plan_txt}" if plan_txt else "reflect")
            ts_ms, vid_ms = _sh._now_ms(), self._video_offset_ms()
            self._record_timeline_frame(ready_cur, fp, vid_ms, action=action_raw[:48])
            tk_kw = {
                "ts_ms": ts_ms, "video_time_ms": vid_ms, "action_raw": action_raw, "action_verb": "reflect",
                "action_args": {}, "action_ok": bool(dec.get("task_completed") or dec.get("should_continue")),
                "action_error": None, "reflection": dec or None,
            }
        tick = _rs.TickEvent(
            run_id=self.run_id, stage_index=self.current_stage_idx, tick_index=self.stage_tick_counter,
            elapsed_ms=elapsed_ms, llm_ms=llm_ms, total_ms=total_ms,
            frame_path=fp, model=self.model, meta=meta, **tk_kw,
        )
        _sh._emit_to_reporter(self.active_reporter, tick)

    async def _run_setup_tools(self: Any, tools: list[dict[str, Any]]) -> str | None:
        from skydive_ext.extensions import get_active_extension, maybe_await

        assert self.executor is not None
        ch = get_active_extension().coordinator_hooks
        err_msg = None
        skip_set = frozenset(x.strip().lower() for x in self.cfg.skip_setup_tools if x.strip())
        declared_specs: dict[str, Any] | None = None
        if self.active_tk is not None and hasattr(self.active_tk, "list_tools"):
            with contextlib.suppress(Exception):
                declared_specs = {
                    s: sp for sp in self.active_tk.list_tools() if (s := str(getattr(sp, "name", "")).strip().lower())
                }
        url_tool_target = (
            _url_tools.resolve_target_url_tool_spec(declared_specs.values())
            if declared_specs is not None else None
        )
        url_tool_norm = _url_tools.normalize_tool_name(url_tool_target[0]) if url_tool_target else ""
        url_arg_name = url_tool_target[1] if url_tool_target else "url"
        for st_tool in tools:
            if not (tname := str(st_tool.get("tool") or "").strip()):
                continue
            tkey = tname.lower()
            if tkey in skip_set or (declared_specs is not None and tkey not in declared_specs):
                msg = "skipped (completed by caller)" if tkey in skip_set else f"skipped (not exposed by toolkit: {tname})"
                self.executed_setup_tools.append({"tool": tname, "args": {}, "ok": True, "skipped_by_caller": True, "summary": msg})
                continue
            raw_args = dict(st_tool.get("args") or {})
            targs = _enrich_tool_args(tname, raw_args, self.plan, toolkit=self.active_tk)
            if isinstance(raw_u := targs.get("url"), str) and raw_u in self.plan.meta.urls:
                targs["url"] = self.plan.meta.urls[raw_u]
            if url_arg_name != "url" and isinstance(raw_ua := targs.get(url_arg_name), str) and raw_ua in self.plan.meta.urls:
                targs[url_arg_name] = self.plan.meta.urls[raw_ua]
            is_url_nav = tkey in _url_tools.URL_TOOL_ALIASES or (
                bool(url_tool_norm) and _url_tools.normalize_tool_name(tname) == url_tool_norm
            )
            if is_url_nav and not (raw_args.get("reload") or targs.get("reload")):
                target_url = str(targs.get(url_arg_name) or targs.get("url") or "").strip()
                dev = getattr(self, "device", None) or getattr(self.executor, "device", None)
                cur_url = str(getattr(dev, "current_url", "") or "").strip() if dev is not None else ""
                if not cur_url and dev is not None and callable(get_fr := getattr(dev, "get_latest_frame", None)):
                    latest_fr = get_fr()
                    fmeta = getattr(latest_fr, "meta", None) if latest_fr is not None else None
                    if isinstance(fmeta, Mapping):
                        cur_url = str(fmeta.get("currentUrl") or fmeta.get("current_url") or "").strip()
                norm_target = _url_tools.normalize_url_for_compare(target_url)
                norm_cur = _url_tools.normalize_url_for_compare(cur_url)
                if norm_target and norm_cur and norm_target == norm_cur:
                    msg = f"skipped (already at {mask_secrets(target_url)})"
                    skip_tr = ToolResult(
                        ok=True, summary=msg,
                        data={"url": target_url, "currentUrl": cur_url, "skipped_already_at_url": True},
                    )
                    tk_id = str(getattr(self.active_tk, "app_id", "") or "setup")
                    self._on_tool_event(toolkit=tk_id, tool_name=tname, args=targs, result=skip_tr, elapsed_ms=0.0)
                    self.executed_setup_tools.append({
                        "tool": tname, "args": _cr.mask_secret_args(targs), "ok": True,
                        "skipped_already_at_url": True, "summary": msg, "error": None,
                    })
                    continue
            spec = declared_specs.get(tkey) if declared_specs is not None else None
            await self._emit_progress_hook("tool_start", stage=0, verb="app_tool", raw=tname, summary=tname)
            self.forensics.notify_stage_mutation()
            issues = validate_tool_args(spec, targs) if spec is not None else []
            if issues:
                tr = ToolResult(
                    ok=False, summary=f"Invalid {tname} arguments: {'; '.join(issues)}",
                    error="invalid_arguments", data={"issues": issues, "expected_params": spec.params if spec is not None else {}},
                )
                self._on_tool_event(toolkit="validation", tool_name=tname, args=targs, result=tr, elapsed_ms=0.0)
            else:
                tr = await self.executor.call_app_tool(tname, targs)
            hook_fatal = False
            if ch is not None and ch.on_setup_tool_result is not None:
                hook_res = await maybe_await(ch.on_setup_tool_result(self, tname, targs, tr))
                hook_fatal = bool(hook_res)
            is_unknown = tr.error == "outcome_unknown" or (isinstance(tr.data, dict) and tr.data.get("status") == "outcome_unknown")
            is_write = bool(spec.is_write_action) if spec is not None else True
            if is_write and (tr.ok or is_unknown):
                self.had_mutating_setup = True
            self.executed_setup_tools.append({
                "tool": tname, "args": _cr.mask_secret_args(targs), "ok": tr.ok,
                "summary": mask_secrets(tr.summary), "error": mask_secrets(tr.error) if tr.error else None,
            })
            if not tr.ok:
                failure = {
                    "tool": tname, "args": _cr.mask_secret_args(targs), "error": mask_secrets(tr.error) if tr.error else None,
                    "summary": mask_secrets(tr.summary), "fatal": bool(tr.fatal or hook_fatal), "outcome_unknown": bool(is_unknown),
                }
                self.base_run_meta.setdefault("setup_tool_failures", []).append(failure)
                await self._emit_progress_hook(
                    "setup_tool_failed", stage=0, verb="app_tool", raw=tname, summary=failure["summary"],
                    tool=tname, error=failure["error"] or "", fatal=failure["fatal"], outcome_unknown=is_unknown,
                )
                _sh._safe_call(self, "_emit_checkpoint", 0, "setup_tool_failed", data=failure)
            if not tr.ok and (tr.fatal or is_unknown or hook_fatal):
                if is_unknown:
                    self.base_run_meta["outcome_unknown"] = True
                err_msg = f"setup_tool {tname} failed: {tr.error or tr.summary}"
                break
        if ch is not None and ch.after_setup_tools is not None:
            await maybe_await(ch.after_setup_tools(self, err_msg))
        return err_msg

    async def _run_vlm_goal(
        self: Any, step: SplitStep, action_text: str, *, sub_actions: list[str] | None = None, min_gui: int = 0,
        sub_step_count: int = 0, max_steps: int | None = None, deadline_monotonic: float | None = None,
    ) -> tuple[int, _rs.StageStatus, str | None, str]:
        gp = build_step_goal_prompt(
            step.index, self.current_total_stages, action_text, platform=self.device.platform,
            coord_space=self.runtime.cfg.agent.coord_space, urls=self.plan.meta.urls, sub_actions=sub_actions,
        )
        _sh._safe_call(
            self.runtime, "set_next_stage_bounds", min_gui_actions=min_gui, sub_step_count=sub_step_count,
            max_steps=max_steps, deadline_monotonic=deadline_monotonic,
        )
        _sh._safe_call(self.active_reporter, "record_prompt", f"stage_{step.index}_goal", gp, stage_index=step.index)
        rt = await self.runtime.submit_text(gp, source="runner", wait=True)
        if isinstance(rt.get("steps"), list) and self.recovery is not None:
            self.recovery.record_action_observations(rt["steps"])
        steps_added, st = int(rt.get("total_steps") or 0), str(rt.get("status") or "error").strip().lower()
        err_code = str(rt.get("error_code") or "").strip().upper()
        err_txt = str(rt["error"]) if rt.get("error") else None
        if rt.get("outcome_unknown") or str(err_txt or "").strip().lower() == "outcome_unknown":
            return steps_added, "error", "outcome_unknown", ""
        if st == "replan":
            reason = str(rt.get("replan_reason") or "replan requested").strip()
            return steps_added, "fail", reason, reason
        if err_code in ("BUDGET_EXHAUSTED", "LLM_TIMEOUT") or any(
            tok in str(err_txt or "").lower() for tok in ("wall_budget_exceeded", "budget_exhausted", "llm_timeout")
        ):
            return steps_added, "timeout", err_txt or err_code.lower(), ""
        return steps_added, STATUS_MAP.get(st, "fail"), err_txt, ""

    async def _execute_stage(
        self: Any, step: SplitStep, *, deadline_monotonic: float | None, is_recovery: bool,
        startup_peaks: Sequence[_st.PeakSample],
    ) -> tuple[_rs.StageOutcome, str, ScreenFrame | None]:
        from skydive_ext.extensions import get_active_extension

        await self._emit_progress_hook("stage_start", stage=step.index, stage_goal=step.action)
        ch = get_active_extension().coordinator_hooks
        cleanup_fn = None
        if ch is not None and ch.prepare_stage_step is not None:
            step, cleanup_fn = ch.prepare_stage_step(self, step)
        try:
            return await self._execute_stage_inner(
                step, deadline_monotonic=deadline_monotonic, is_recovery=is_recovery, startup_peaks=startup_peaks
            )
        finally:
            if cleanup_fn is not None:
                cleanup_fn()

    async def _execute_stage_inner(
        self: Any, step: SplitStep, *, deadline_monotonic: float | None, is_recovery: bool,
        startup_peaks: Sequence[_st.PeakSample],
    ) -> tuple[_rs.StageOutcome, str, ScreenFrame | None]:
        assert self.executor is not None
        self.forensics.notify_stage_mutation()
        self._stage_last_reflection = None
        self._stage_exec_observations: list[str] = []
        stage_t0, stage_start_ms, video_start_ms = time.perf_counter(), _sh._now_ms(), self._video_offset_ms()
        self.executor.reset_stage_state()
        self._stage_action_log: list[str] = []
        self._stage_foreground_events = []
        if hasattr(self, "_sync_foreground_state"):
            await self._sync_foreground_state(refresh=False)
        checkpoints: list[_rs.CheckpointEvent] = []
        steps_taken, stage_status, stage_error, replan_reason = 0, "pass", None, ""
        max_edge, quality = self.runtime.cfg.agent.watch_max_edge, self.runtime.cfg.agent.jpeg_quality
        raw_pre = self.device.get_latest_frame()
        act_gen = getattr(self.device, "active_target_generation", None)
        pre_gen = (raw_pre.meta or {}).get("target_generation") if raw_pre is not None and isinstance(getattr(raw_pre, "meta", None), dict) else None
        gen_ok = raw_pre is not None and (act_gen is None or pre_gen is None or int(pre_gen) == int(act_gen))
        if gen_ok and not _sh.is_frame_stale(raw_pre):
            pre_frame = self._enc(raw_pre, max_edge=max_edge, quality=quality)
        else:
            fresh = await _sh._capture_current_frame(
                self.device, step.index * 100, max_edge=max_edge, quality=quality, force_fresh=True
            )
            pre_frame = fresh if fresh is not None else (self._enc(raw_pre, max_edge=max_edge, quality=quality) if gen_ok else None)
            if isinstance(fresh, DeviceFrame):
                raw_pre = fresh
        ctx_frames = [pre_frame] if pre_frame is not None else []
        if self.peak_monitor is not None:
            base_fr = raw_pre if isinstance(raw_pre, DeviceFrame) else (pre_frame if isinstance(pre_frame, DeviceFrame) else None)
            self.peak_monitor.reset(base_fr)
        has_assert = bool(step.assert_spec or step.sub_assertions)
        if pre_frame is not None and has_assert:
            pre_path = self._save_frame(pre_frame, "checkpoint", stage_index=step.index, suffix="start", max_edge=max_edge, quality=quality) or pre_frame.saved_path
            self._record_timeline_frame(pre_frame, pre_path, video_start_ms, action="stage_start")
            if pre_path:
                checkpoints.append(self._emit_checkpoint(
                    step.index, "stage_start", ts_ms=stage_start_ms, video_time_ms=video_start_ms,
                    frame_seq=pre_frame.seq, frame_path=pre_path, data={"phase": "start"},
                ))

        url_tool_target = None
        if self.active_tk is not None and hasattr(self.active_tk, "list_tools"):
            with contextlib.suppress(Exception):
                url_tool_target = _url_tools.resolve_target_url_tool_spec(self.active_tk.list_tools())
        url_tool_norm = _url_tools.normalize_tool_name(url_tool_target[0]) if url_tool_target else ""
        url_arg_name = url_tool_target[1] if url_tool_target else "url"
        run_vlm, tool_cmd_raw, tool_summary, is_outcome_unknown = True, "", "", False
        if step.tool_call and isinstance(step.tool_call, dict) and not step.conditional:
            tname, raw_args = str(step.tool_call.get("tool") or "").strip(), dict(step.tool_call.get("args") or {})
            is_url_nav = tname == "open_url" or (bool(url_tool_norm) and _url_tools.normalize_tool_name(tname) == url_tool_norm)
            if tname:
                lbl_raw = str(raw_args.get(url_arg_name) or raw_args.get("url") or "URL") if is_url_nav else tname
                await self._emit_progress_hook(
                    "tool_start",
                    stage=step.index,
                    verb="open_url" if is_url_nav else tname,
                    raw=f"open_url {lbl_raw}" if is_url_nav else tname,
                    summary=lbl_raw,
                )
            targs = _enrich_tool_args(tname, raw_args, self.plan, toolkit=self.active_tk)
            if is_url_nav:
                lbl = str(raw_args.get(url_arg_name) or raw_args.get("url") or "URL")
                raw_url = str(targs.get(url_arg_name) or targs.get("url") or "")
                run_vlm, tool_cmd_raw = False, f"open_url {lbl}"
                cmd = ActionCommand(verb="open_url", args={"text": raw_url}, raw=f"open_url {raw_url}")
                res = await self.executor.execute(cmd, pre_frame if pre_frame is not None else raw_pre)
                steps_taken += 1
                if not res.ok:
                    is_outcome_unknown = res.error == "outcome_unknown" or bool(getattr(res, "outcome_unknown", False))
                    stage_status = "error" if is_outcome_unknown else "fail"
                    stage_error = tool_summary = "outcome_unknown" if is_outcome_unknown else (res.error or "open_url_failed")
                elif step.assert_spec or step.action:
                    tool_cmd_raw = ""
                    rec_max = min(self.cfg.max_steps_per_stage, DEFAULT_RECOVERY_STAGE_MAX_STEPS) if is_recovery else None
                    handoff = _rp.build_deeplink_handoff_action(step.action)
                    added, stage_status, stage_error, replan_reason = await self._run_vlm_goal(
                        step, handoff, max_steps=rec_max, deadline_monotonic=deadline_monotonic
                    )
                    is_outcome_unknown = stage_error == "outcome_unknown"
                    steps_taken += added
            else:
                call_args = targs
                tr = await self.executor.call_app_tool(tname, call_args)
                fallthrough = not tr.ok and tr.error in ("unknown_tool", f"no_toolkit_for:{tname}")
                if getattr(self.executor, "has_write_action", False):
                    self.run_has_write_action = True
                if not fallthrough:
                    safe = _cr.mask_secret_args({k: v for k, v in targs.items() if not k.startswith("_")})
                    safe_kv = " ".join(f"{k}={v}" for k, v in safe.items())
                    run_vlm, steps_taken = False, steps_taken + 1
                    tool_cmd_raw = f"app_tool {tname}" + (f" {safe_kv}" if safe_kv else "")
                    if tr.ok:
                        tool_summary = tr.summary
                    else:
                        is_outcome_unknown = tr.error == "outcome_unknown" or (isinstance(tr.data, dict) and tr.data.get("status") == "outcome_unknown")
                        stage_status = "error" if is_outcome_unknown else "fail"
                        stage_error = tool_summary = "outcome_unknown" if is_outcome_unknown else (tr.error or tr.summary)
        if not run_vlm and tool_cmd_raw:
            self._stage_action_log.append(
                f"{mask_secrets(tool_cmd_raw[:120])} -> {'OK' if stage_status == 'pass' else f'ERR({stage_error or stage_status})'}"
                + (f" [{mask_secrets(tool_summary[:80])}]" if tool_summary else "")
            )
            _sh._safe_call(
                self.runtime, "record_tool_stage",
                goal=f"Step {step.index}/{self.current_total_stages}: {step.action.strip() or tool_cmd_raw}",
                command_raw=tool_cmd_raw, ok=(stage_status == "pass"), summary=tool_summary,
            )
        if run_vlm:
            n_sub = len(step.sub_actions) if len(step.sub_actions) >= 2 else 0
            st_max = max(self.cfg.max_steps_per_stage, n_sub * 5 + 4) if n_sub else self.cfg.max_steps_per_stage
            min_gui = (2 if n_sub == 2 else max(2, n_sub - 1)) if n_sub else 0
            added, stage_status, stage_error, replan_reason = await self._run_vlm_goal(
                step, step.action, sub_actions=step.sub_actions, min_gui=min_gui, sub_step_count=n_sub,
                max_steps=min(st_max, DEFAULT_RECOVERY_STAGE_MAX_STEPS) if is_recovery else st_max,
                deadline_monotonic=deadline_monotonic,
            )
            is_outcome_unknown = stage_error == "outcome_unknown"
            steps_taken += added

        gate = g if isinstance(g := getattr(self.executor, "_motion", None), _st.MotionGate) else _st.MotionGate()
        settled: ScreenFrame | None = None
        if has_assert and stage_status == "pass":
            cand = _sh._pick_freshest_frame(self.device, self.executor)
            if (
                cand is not None
                and not bool(getattr(self.device, "uses_dirty_rect", False))
                and bool(getattr(self.device, "_control_connected", False))
                and _sh.is_frame_newer_than_stage(cand, raw_pre if raw_pre is not None else pre_frame, self.executor)
                and not _st.is_blank_transition_frame(cand, gate)
            ):
                settled = cand
            else:
                settled = await _sh._capture_current_frame(
                    self.device, step.index * 100 + 1, max_edge=max_edge, quality=quality, force_fresh=True
                )
        if settled is None:
            settled = _sh._pick_freshest_frame(self.device, self.executor) or await _sh._capture_current_frame(
                self.device, step.index * 100 + 1, max_edge=max_edge, quality=quality
            )
        if _st.is_blank_transition_frame(settled, gate):
            with contextlib.suppress(Exception):
                opts = _st.SettleOptions(onset_timeout_ms=1100, settle_quiet_ms=120, max_total_ms=1400, onset_ratio=0.04, min_dwell_ms=0, is_video_feed=False)
                if (sr := await _st.wait_for_settled_frame(self.device, gate, settled, opts)).frame is not None and not _st.is_blank_transition_frame(sr.frame, gate):
                    settled = sr.frame
            if _st.is_blank_transition_frame(settled, gate):
                with contextlib.suppress(Exception):
                    fresh = await _sh._capture_current_frame(
                        self.device, step.index * 100 + 2, max_edge=max_edge, quality=quality, force_fresh=True
                    )
                    if fresh is not None and not _st.is_blank_transition_frame(fresh, gate):
                        settled = fresh
            if _st.is_blank_transition_frame(settled, gate):
                fallback = _st.pick_recent_non_blank_frame(
                    [e.get("frame") for e in self.stage_timeline if isinstance(e, dict)], gate=gate
                )
                if fallback is not None:
                    settled = fallback
                elif pre_frame is not None and not _st.is_blank_transition_frame(pre_frame, gate):
                    settled = pre_frame
        native_frame, native_path = (
            capture_native_checkpoint(settled, reporter=self.active_reporter, stage_index=step.index, device=self.device)
            if (has_assert and stage_status == "pass" and settled is not None) else (None, None)
        )
        settled = self._enc(settled, max_edge=max_edge, quality=quality)
        saved_ckpt = self._save_frame(settled, "checkpoint", stage_index=step.index, suffix="settled", max_edge=max_edge, quality=quality)
        if settled is not None and saved_ckpt and not settled.saved_path:
            with contextlib.suppress(Exception):
                settled.saved_path = saved_ckpt

        cp_ts_ms, cp_vid_ms, live_url = _sh._now_ms(), self._video_offset_ms(), ""
        if callable(get_url := getattr(self.device, "get_current_url", None)):
            with contextlib.suppress(Exception):
                live_url = str(await get_url() or "").strip()
        elif getattr(self.device, "current_url", ""):
            live_url = str(getattr(self.device, "current_url", "") or "").strip()
        visited = list(self.stage_visited_urls)
        if live_url and (not visited or visited[-1] != live_url):
            visited.append(live_url)
        settled_sig = None
        if settled is not None:
            if sj := getattr(settled, "jpeg_bytes", None):
                settled_sig = hashlib.sha1(sj).hexdigest()
            elif (sq := int(getattr(settled, "seq", 0) or 0)) > 0:
                settled_sig = f"seq:{sq}"
        checkpoints.extend(_ta.collect_stage_temporal_checkpoints(
            run_id=self.run_id, stage_index=step.index, startup_peaks=startup_peaks, peak_monitor=self.peak_monitor,
            settled_sig=settled_sig, reporter=self.active_reporter, max_edge=max_edge, quality=quality,
            record_timeline_frame=self._record_timeline_frame,
            emit_checkpoint_fn=lambda ev: _sh._emit_to_reporter(self.active_reporter, ev),
            save_frame_fn=_sh._save_frame_via_reporter,
        ))
        ckpt_fp = saved_ckpt or (settled.saved_path if settled is not None else None)
        cp_data: dict[str, Any] = {"status": stage_status}
        if live_url:
            cp_data["current_url"] = live_url
        if len(visited) >= 2:
            cp_data["visited_urls"] = visited[-6:]
        checkpoints.append(self._emit_checkpoint(
            step.index, "stage_settled", ts_ms=cp_ts_ms, video_time_ms=cp_vid_ms,
            frame_seq=settled.seq if settled is not None else 0, frame_path=ckpt_fp, data=cp_data,
        ))
        if has_assert and stage_status == "pass":
            self._record_timeline_frame(settled, ckpt_fp, cp_vid_ms, action="stage_settled")
            if hasattr(self, "_sync_foreground_state"):
                await self._sync_foreground_state(refresh=True)
            tl_list = _sh._sort_stage_timeline(list(self.stage_timeline))
            all_paths = list(dict.fromkeys([*(e["frame_path"] for e in tl_list if e.get("frame_path")), *([ckpt_fp] if ckpt_fp else [])]))
            extra_facts: dict[str, str] = {}
            if live_url:
                extra_facts["current_url"] = live_url
            if len(visited) >= 2:
                extra_facts["visited_urls"] = " -> ".join(visited[-6:])
            transitions = list(getattr(self, "app_transitions", ()) or ())
            fg_pkg = str(getattr(self, "foreground_package", "") or "").strip()
            entry_pkg = str(getattr(self, "entry_package", "") or "").strip()
            if len(transitions) >= 2 or (fg_pkg and entry_pkg and fg_pkg != entry_pkg):
                extra_facts["app_transitions"] = " -> ".join(transitions[-8:])
                if fg_pkg:
                    extra_facts["foreground_package"] = fg_pkg
            if stage_fg := list(getattr(self, "_stage_foreground_events", ()) or ()):
                extra_facts["foreground_changes"] = "; ".join(stage_fg[-6:])
            if pre_frame is not None:
                extra_facts["has_pre_stage_baseline"] = "true"
            if self._stage_action_log:
                extra_facts["executed_actions"] = "\n".join(f"- {item}" for item in self._stage_action_log[-12:])[:900]
            self.active_auditor.enqueue(
                stage_index=step.index, action=step.action, assert_spec=step.assert_spec, frame=settled,
                context_frames=ctx_frames, frame_paths=all_paths, extra_facts=extra_facts,
                sub_assertions=step.sub_assertions, sub_actions=step.sub_actions,
                sub_assertion_anchors=step.sub_assertion_anchors, timeline_frames=tl_list,
                native_frame=native_frame, native_frame_path=native_path,
                wait_for_prior=bool(getattr(step, "depends_on_prior_stage", False)),
            )
        tl_sorted = _sh._sort_stage_timeline(list(self.stage_timeline))
        tick_frames = _rs.select_representative_stage_frames(
            [*(str(e["frame_path"]) for e in tl_sorted if e.get("frame_path")), *([ckpt_fp] if ckpt_fp else [])],
            limit=4,
        )
        outcome = _rs.StageOutcome(
            run_id=self.run_id, stage_index=step.index, stage_name=f"S{step.index}", goal=step.action,
            status=stage_status, steps=steps_taken, elapsed_ms=round((time.perf_counter() - stage_t0) * 1000.0, 1),
            video_start_ms=video_start_ms, video_end_ms=self._video_offset_ms(), error=stage_error,
            final_reflection=getattr(self, "_stage_last_reflection", None) or None,
            exec_observation=format_exec_observations(
                getattr(self, "_stage_exec_observations", ()) or (),
                secrets=self._exec_obs_secrets(),
            ),
            checkpoints=checkpoints, tick_frames=tick_frames,
            meta=({"outcome_unknown": True} if is_outcome_unknown else {}),
        )
        if self.cfg.capture_failure_forensics:
            await _sh._refresh_osp_web_forensics(self.device)
            if hasattr(self, "_sync_foreground_state"):
                await self._sync_foreground_state(refresh=True)
            self.forensics.freeze_stage_boundary(step.index, self.device, run_context=self.run_context, current_url=live_url)
            self.forensics.start_out_of_band_supplement(step.index, self.device)
        return outcome, replan_reason, settled
