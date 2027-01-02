"""Async `run` orchestration, device/toolkit bootstrap, and startup/splitter overlap helpers."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
import re
import sys
import time
import uuid
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from skydive_ext.devices.cdp_web import CdpWebDeviceBackend
from skydive_ext.devices.local_adb import LocalAdbDeviceBackend
from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.extensions import (
    SkydiveExtensionPack,
    get_active_extension,
    invoke_flexible,
    maybe_await,
)
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.schema import CheckpointEvent
from skydive_ext.report.verdict import outcome_to_exit_code
from skydive_ext.tools.protocol import AppToolkit
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

from . import _url_tools
from . import case_loader as _cl
from . import credentials as _cr
from . import session_helpers as _sh
from . import session_runner as _sr
from . import splitter as _sp
from .watchdog import RunInterruptGuard

_PLATFORMS = ("android", "ios", "harmony", "macos", "desktop", "web")
_try_skip_same_url_prenav = _url_tools.try_skip_same_url_prenav


def _resolve_arg_or_env(args: argparse.Namespace, arg: str, env_arg: str, default_env: str) -> str:
    if val := str(getattr(args, arg, "") or "").strip():
        return val
    if (env_name := str(getattr(args, env_arg, "") or "").strip()) and (ev := os.environ.get(env_name, "").strip()):
        return ev
    return os.environ.get(default_env, "").strip()


def _resolve_core_token(args: argparse.Namespace) -> str:
    return _resolve_arg_or_env(args, "core_token", "core_token_env", "ANYSCREENDIVE_CORE_TOKEN")


def _resolve_core_ca_cert(args: argparse.Namespace) -> str | None:
    return str(getattr(args, "core_ca_cert", "") or "").strip() or os.environ.get("ANYSCREENDIVE_CORE_CA_CERT", "").strip() or None


def _resolve_llm_api_key(args: argparse.Namespace) -> str | None:
    return _resolve_arg_or_env(args, "api_key", "api_key_env", "ANYSCREENDIVE_LLM_API_KEY") or None


async def _cancel_tasks(*tasks: asyncio.Task[Any]) -> None:
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def _await_startup_and_split(
    ready_coro: Coroutine[Any, Any, tuple[str, int | None]],
    split_coro: Coroutine[Any, Any, _sp.SplitPlan],
    *,
    device_start_task: asyncio.Task[Any],
) -> tuple[tuple[str, int | None], _sp.SplitPlan | None]:
    ready_task = asyncio.create_task(ready_coro, name="skydive-device-ready")
    split_task = asyncio.create_task(split_coro, name="skydive-splitter")
    try:
        done, pending = await asyncio.wait({ready_task, split_task}, return_when=asyncio.FIRST_COMPLETED)
        if ready_task in done:
            if (ready_exc := ready_task.exception()) is not None:
                await _cancel_tasks(split_task, device_start_task)
                raise ready_exc
            ready_res = ready_task.result()
            if ready_res[1] is not None:
                await _cancel_tasks(split_task, device_start_task)
                return ready_res, None
            return ready_res, (await split_task if pending else split_task.result())
        if (split_exc := split_task.exception()) is not None:
            await _cancel_tasks(ready_task, device_start_task)
            raise split_exc
        plan = split_task.result()
        ready_res = await ready_task
        return ready_res, (None if ready_res[1] is not None else plan)
    except BaseException:
        await _cancel_tasks(ready_task, split_task, device_start_task)
        raise


@dataclass
class _RunInputs:
    case_name: str
    goal: str
    has_write: bool
    target_url: str
    cookies_file: str = ""
    headers_file: str = ""
    headers: list[str] = field(default_factory=list)
    http_mocks: list[str] = field(default_factory=list)
    previous_summary: dict[str, Any] = field(default_factory=dict)
    previous_events: list[dict[str, Any]] = field(default_factory=list)


def _err(msg: str, code: int = 2) -> int:
    print(f"Error: {msg}", file=sys.stderr)
    return code


def _clean_list(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [s for x in raw if (s := str(x).strip())]
    return [raw.strip()] if isinstance(raw, str) and raw.strip() else []


def _load_run_inputs(args: argparse.Namespace, runs_dir: str) -> tuple[_RunInputs | None, int]:
    case_name, goal = args.case_name or "adhoc", (args.goal or "").strip()
    if not goal and args.goal_file:
        try:
            goal = Path(args.goal_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            return None, _err(f"failed to read --goal-file {args.goal_file}: {exc}")
    has_write, target_url = bool(args.has_write_action), (args.url or "").strip()
    ex_cookies = ex_headers_file = ""
    ex_headers: list[str] = []
    ex_mocks: list[str] = []
    if args.case:
        entries = _cl.load_cases_file(args.case)
        if not entries:
            return None, _err("no case entries found")
        entry = entries[0]
        case_name, goal = args.case_name or entry.id, goal or entry.raw_goal
        has_write = has_write or entry.has_write_action
        target_url = target_url or str(entry.extra.get("url") or entry.extra.get("target_url") or "")
        ex_cookies, ex_headers_file = str(entry.extra.get("cookies_file") or "").strip(), str(entry.extra.get("headers_file") or "").strip()
        ex_headers = _clean_list(entry.extra.get("headers")) if isinstance(entry.extra.get("headers"), list) else []
        ex_mocks = _clean_list(entry.extra.get("http_mock_files") or entry.extra.get("http_mock"))
    if not goal and not args.hold_for_watchdog:
        return None, _err("provide --goal, --goal-file, or --case")
    prev_summary, prev_events = {}, []
    if args.retry_of_run_id:
        from skydive_ext.report.run_loader import load_summary_and_events

        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", args.retry_of_run_id):
            return None, _err("invalid retry run ID")
        prev_dir = Path(runs_dir) / args.retry_of_run_id
        if prev_dir.is_symlink() or not (prev_dir / "summary.json").is_file():
            return None, _err("previous run was not found")
        prev_summary, prev_events = load_summary_and_events(prev_dir)
        if not args.allow_write_retry and (prev_summary.get("has_write_action") or prev_summary.get("hasWriteAction")):
            return None, _err("retrying a run with write actions requires --allow-write-retry")
    return _RunInputs(
        case_name=case_name, goal=goal, has_write=has_write, target_url=target_url,
        cookies_file=str(getattr(args, "cookies_file", "") or "").strip() or ex_cookies,
        headers_file=str(getattr(args, "headers_file", "") or "").strip() or ex_headers_file,
        headers=[*ex_headers, *_clean_list(list(getattr(args, "headers", None) or ()))],
        http_mocks=[*ex_mocks, *_clean_list(list(getattr(args, "http_mock", None) or ()))],
        previous_summary=prev_summary, previous_events=prev_events,
    ), 0


async def _bootstrap_device_and_toolkit(
    args: argparse.Namespace, *, ext: SkydiveExtensionPack, platform: str,
    target_url: str, core_token: str, core_ca_cert: str | None,
) -> tuple[DeviceBackend | None, AppToolkit | None, Callable[[], Any] | None, str, int]:
    raw_backend = str(getattr(args, "backend", "") or "").strip().lower()
    eff = raw_backend or ("osp" if (args.osp_url and args.plugin_id and args.device_id) else ("cdp" if args.cdp_url else "adb"))
    if eff in ext.backend_factories:
        created = await maybe_await(invoke_flexible(ext.backend_factories[eff], args))
        if isinstance(created, tuple):
            return created[0], (created[1] if len(created) >= 2 else None), (created[2] if len(created) >= 3 else None), eff, 0
        return created, None, None, eff, 0
    if eff == "osp":
        if not (args.osp_url and args.plugin_id and args.device_id):
            return None, None, None, eff, _err("--backend osp requires --osp-url, --plugin-id, and --device-id")
        osp_kw: dict[str, Any] = dict(
            base_url=args.osp_url, plugin_id=args.plugin_id, device_id=args.device_id,
            auth_token=core_token, core_ca_cert=core_ca_cert,
        )
        dev = OspDeviceBackend(
            **osp_kw, platform=platform if platform in _PLATFORMS else None,
            initial_target_generation=int(getattr(args, "target_generation", 0) or 0),
        )
        return dev, RemoteHttpToolkit(**osp_kw), None, eff, 0
    if eff == "cdp":
        if not args.cdp_url:
            return None, None, None, eff, _err("--backend cdp requires --cdp-url")
        return CdpWebDeviceBackend(args.cdp_url, initial_url=target_url), None, None, eff, 0
    if eff == "adb":
        return LocalAdbDeviceBackend(serial=args.serial or ""), None, None, eff, 0
    return None, None, None, eff, _err(f"unknown --backend {eff!r}")


def _build_retry_plan(args: argparse.Namespace, inp: _RunInputs, meta: _sp.SplitMeta) -> tuple[_sp.SplitPlan | None, int]:
    from skydive_ext.report.run_loader import collect_run_state

    previous, steps = collect_run_state(inp.previous_summary, inp.previous_events), []
    for index in dict.fromkeys(args.retry_stage):
        if (item := previous["plan_stages"].get(index)) is None:
            return None, _err(f"previous run has no stage {index}")
        steps.append(_sp.SplitStep(
            index=index, action=item["action"], assert_spec=item.get("assert") or "",
            sub_actions=item.get("sub_actions") or [], sub_assertions=item.get("sub_assertions") or [],
            sub_assertion_anchors=item.get("sub_assertion_anchors") or [], tool_call=item.get("tool_call"),
        ))
    meta.urls = {**((previous["plan"] or {}).get("urls") or {}), **meta.urls}
    if steps:
        steps[0].action = f"{steps[0].action}\n\nAdditional context for this retry:\n{inp.goal}"
    return _sp.SplitPlan(meta=meta, steps=steps, raw_goal=inp.goal), 0


def _collect_web_forensics_sync(dev: DeviceBackend | None) -> dict[str, Any] | None:
    if dev is None or getattr(dev, "platform", "") != "web":
        return None
    with contextlib.suppress(Exception):
        mt = getattr(dev, "mock_tracker", None)
        return {
            "current_url": str(getattr(dev, "current_url", "") or ""),
            "console_errors": list(getattr(dev, "console_errors", ()) or ())[-20:],
            "http_errors": list(getattr(dev, "http_errors", ()) or ())[-20:],
            "failed_requests": list(getattr(dev, "failed_requests", ()) or ())[-20:],
            "mock_summary": mt.summary() if mt is not None and callable(getattr(mt, "summary", None)) else {},
        }
    return None


def _record_uncaught_interrupted(
    reporter: EventReporter, exc: Exception, *, inp: _RunInputs, platform: str,
    serial: str, token_tracker: Any, split_meta: dict[str, Any] | None,
) -> None:
    err_code = str(getattr(exc, "error_code", "") or "").strip() or None
    retryable, phase, elapsed_ms = getattr(exc, "retryable", None), str(getattr(exc, "phase", "") or "").strip() or None, getattr(exc, "elapsed_ms", None)
    raw_reason = f"{err_code}: {exc}" if err_code else f"{type(exc).__name__}: {exc}"
    err_low = f"{err_code or ''} {exc}".lower()
    fk = (
        "wall_budget_exceeded" if ("budget_exhausted" in err_low or "wall_budget_exceeded" in err_low)
        else ("timeout" if ("timeout" in (err_code or "").lower() or isinstance(exc, (TimeoutError, httpx.TimeoutException))) else "execution_error")
    )
    with contextlib.suppress(Exception):
        reporter.write_interrupted(
            case_name=inp.case_name, platform=platform, serial=serial, reason=reporter.redact(raw_reason),
            error_code=err_code, retryable=retryable if isinstance(retryable, bool) else None, phase=phase,
            elapsed_ms=float(elapsed_ms) if isinstance(elapsed_ms, int | float) else None, failure_kind=fk,
            has_write_action=inp.has_write, token_usage=token_tracker.to_dict() if token_tracker.has_usage else None,
            extra_meta=({"splitter": split_meta} if split_meta else None),
        )


async def _run_async(args: argparse.Namespace) -> int:
    _cr.sanitize_no_proxy()
    run_started_mono = time.monotonic()
    run_id = args.run_id or f"run_{uuid.uuid4().hex[:10]}"
    runs_dir = args.runs_dir or str(Path.cwd() / "runs")
    run_dir = _sh.make_run_dir(runs_dir, run_id)
    inp, inp_rc = _load_run_inputs(args, runs_dir)
    if inp is None:
        return inp_rc

    platform = args.platform
    reporter = EventReporter(run_id, run_dir, stream_to_stderr=not args.quiet)
    from .token_tracker import ACTIVE_TOKEN_TRACKER, TokenUsageAccumulator

    token_tracker, stop_event = TokenUsageAccumulator(), asyncio.Event()
    capture_ref: list[_sh.StartupCaptureHandle | None] = [None]
    device_ref: list[DeviceBackend | None] = [None]
    split_meta_ref: list[dict[str, Any] | None] = [None]

    def _on_flush_interrupted(reason: str) -> None:
        rec_rel = _sh.resolve_recording_rel(run_dir, capture_ref[0].stop_sync(timeout_s=2.5)) if capture_ref[0] is not None else None
        if (dev := device_ref[0]) is not None and callable(fast_stop := getattr(dev, "stop_fast_sync", None)):
            with contextlib.suppress(Exception):
                fast_stop()
        with contextlib.suppress(Exception):
            reporter.write_interrupted(
                case_name=inp.case_name, platform=platform, serial=args.device_id or args.serial or "",
                reason=reason, recording_path=rec_rel, web_forensics=_collect_web_forensics_sync(device_ref[0]),
                has_write_action=inp.has_write,
                token_usage=token_tracker.to_dict() if token_tracker.has_usage else None,
                extra_meta=({"splitter": split_meta_ref[0]} if split_meta_ref[0] else None),
            )

    guard = RunInterruptGuard(loop=asyncio.get_running_loop(), stop_event=stop_event, on_flush=_on_flush_interrupted)
    guard.start()

    ext, llm_provider = get_active_extension(), _cr.resolve_llm_provider(getattr(args, "provider", None))
    core_token, core_ca_cert, llm_api_key = _resolve_core_token(args), _resolve_core_ca_cert(args), _resolve_llm_api_key(args)
    reporter.add_secrets([s for s in (core_token, llm_api_key) if s])
    device: DeviceBackend | None = None
    toolkit: AppToolkit | None = None
    release_cb: Callable[[], Any] | None = None
    device_start_task: asyncio.Task[Any] | None = None

    try:
        device, toolkit, release_cb, eff_backend, boot_rc = await _bootstrap_device_and_toolkit(
            args, ext=ext, platform=platform, target_url=inp.target_url, core_token=core_token, core_ca_cert=core_ca_cert
        )
        if device is None:
            return boot_rc
        device_ref[0] = device
        has_web_fixtures, pre_navigated_url = bool(inp.cookies_file or inp.headers_file or inp.headers or inp.http_mocks or args.viewport), ""
        if stop_event.is_set() or guard.interrupted.is_set():
            return 1
        if args.hold_for_watchdog:
            if args.save_video and ((args.osp_url and args.plugin_id and args.device_id) or args.cdp_url):
                await device.start()
                capture_ref[0] = await _sr.begin_startup_capture(device, out_mp4=str(run_dir / "recording.mp4"))
            await stop_event.wait()
            return 1 if guard.interrupted.is_set() else 0

        device_start_task = asyncio.create_task(device.start(), name="skydive-device-start")
        if isinstance(toolkit, RemoteHttpToolkit):
            try:
                await toolkit.fetch_manifest()
            except httpx.HTTPStatusError as exc:
                if (code := exc.response.status_code) in (401, 403):
                    return _err(f"unauthorized fetching tool manifest (HTTP {code}): {exc}", 1)
                print(f"Warning: failed to fetch tool manifest (HTTP {code}): {exc}", file=sys.stderr)
            except Exception as exc:
                print(f"Warning: failed to fetch tool manifest: {exc}", file=sys.stderr)
        completed_setup = {t.strip().lower() for t in (getattr(args, "completed_setup_tool", None) or ()) if t.strip()}
        eff_nav_url = "" if (args.retry_stage or args.retry_of_run_id or ({"navigate", "open_url"} & completed_setup)) else inp.target_url
        goal_mentions_url = bool(inp.target_url and (inp.target_url in inp.goal or "URL1" in inp.goal))

        async def _prepare_device_and_fixtures() -> tuple[str, int | None]:
            assert device is not None and device_start_task is not None
            await device_start_task
            if isinstance(device, OspDeviceBackend):
                device.web_toolkit = toolkit
                device.set_app_toolkit(toolkit)
            if device.platform == "web" and eff_nav_url and not has_web_fixtures and await _try_skip_same_url_prenav(device, eff_nav_url):
                return eff_nav_url, None
            need_direct_prenav = bool(device.platform == "web" and args.direct and eff_nav_url and not has_web_fixtures and not goal_mentions_url)
            if eff_backend == "osp" and toolkit is not None and (
                has_web_fixtures or (device.platform == "web" and (need_direct_prenav or (eff_nav_url and not args.direct)))
            ):
                from skydive_ext.devices.osp_fixtures import apply_osp_web_fixtures
                from skydive_ext.report.schema import RunSummary

                try:
                    applied = await apply_osp_web_fixtures(
                        toolkit, device=device, default_url=inp.target_url, cookies_file=inp.cookies_file,
                        headers_file=inp.headers_file, headers=inp.headers, http_mock_files=inp.http_mocks,
                        navigate_url=eff_nav_url, viewport=args.viewport,
                    )
                except (RuntimeError, OSError, ValueError, httpx.HTTPError) as exc:
                    err_msg = reporter.redact(f"Failed to apply web fixtures: {exc}")
                    print(f"Error: {err_msg}", file=sys.stderr)
                    plat_lit = device.platform if device.platform in _PLATFORMS else "web"
                    reporter.write_final(RunSummary(
                        run_id=run_id, case_name=inp.case_name, platform=plat_lit, serial=device.serial,  # type: ignore[arg-type]
                        ok=False, passed=False, outcome="fail", wall_ms=reporter.exec_wall_ms(),
                        has_write_action=inp.has_write, meta={"fatal_error": err_msg, "error": err_msg, "status": "failed"},
                    ))
                    return "", 1
                return applied.navigated_url, None
            return "", None

        overlap_split = bool(
            not (args.retry_stage and args.retry_of_run_id) and not args.direct
            and not ext.toolkit_factories and bool(str(getattr(device, "platform", "") or "").strip())
        )
        if not overlap_split:
            pre_navigated_url, ready_rc = await _prepare_device_and_fixtures()
            if ready_rc is not None:
                return ready_rc

        from skydive_ext.tools.registry import AppToolkitRegistry

        registry = AppToolkitRegistry()
        if toolkit is not None:
            registry.register(toolkit)
        for factory in ext.toolkit_factories:
            for tk_item in (await maybe_await(invoke_flexible(factory, args=args, device=device))) or ():
                if tk_item is not None:
                    registry.register(tk_item)
        stateful_kv = _cr.resolve_stateful_kv(
            explicit=True if args.stateful_kv else None,
            base_url=args.base_url or "", model=args.model or "", dialect=args.dialect or "",
        )
        cache_dir_raw = str(getattr(args, "splitter_cache_dir", "") or "").strip() or os.environ.get("ANYSCREENDIVE_SPLITTER_CACHE_DIR", "").strip()
        splitter_cache_dir = Path(cache_dir_raw) if cache_dir_raw else (ext.default_split_cache_dir or _sp.DEFAULT_SPLIT_CACHE_DIR)
        meta, split_meta = _sp.SplitMeta(urls={"URL1": inp.target_url} if inp.target_url else {}), None

        async def _run_split() -> _sp.SplitPlan:
            assert device is not None
            sb, sk, sm, sd = _cr.resolve_strong_endpoint_args(base_url=args.base_url, api_key=llm_api_key, model=args.model, dialect=args.dialect)
            tok_ctx, split_events, split_t0 = ACTIVE_TOKEN_TRACKER.set(token_tracker), [], time.perf_counter()

            def _on_split_progress(ev_data: dict[str, Any]) -> None:
                ts_now = int(time.time() * 1000)
                split_events.append((ts_now, dict(ev_data)))
                with contextlib.suppress(Exception):
                    reporter.emit_checkpoint(CheckpointEvent(run_id=run_id, stage_index=0, label="splitter_progress", ts_ms=ts_now, data=dict(ev_data)))

            run_dl = _sh.wall_deadline_monotonic(run_started_mono, float(args.max_wall_sec))
            rem_wall = _sh.remaining_budget_s(run_dl)
            split_cap = _sh.splitter_budget_cap_s(float(args.max_wall_sec), rem_wall if rem_wall is not None else float(args.max_wall_sec))
            split_dl, split_err = (min(run_dl, time.monotonic() + split_cap) if run_dl is not None else None), None
            try:
                return await _sp.split_case_intent(
                    inp.goal, base_url=sb, api_key=sk, model=sm, dialect=sd, provider=llm_provider,
                    stateful_kv=stateful_kv, chunk_steps=not bool(getattr(args, "no_chunk_steps", False)),
                    cache_dir=splitter_cache_dir, platform=device.platform, package_name=args.package,
                    app_mode=args.app_mode, splitter_hints=registry.splitter_hints(), setup_tools=registry.setup_tools(),
                    declared_tools=[sp for specs in registry.list_all_tools().values() for sp in specs],
                    default_meta=meta, on_prompt=lambda name, content: reporter.record_prompt(name, content),
                    on_progress=_on_split_progress, wall_timeout_s=split_cap, deadline_monotonic=split_dl,
                )
            except Exception as exc:
                split_err = reporter.redact(f"{type(exc).__name__}: {exc}")
                raise
            finally:
                ACTIVE_TOKEN_TRACKER.reset(tok_ctx)
                split_meta_ref[0] = _sh.summarize_split_progress(split_events, elapsed_ms=round((time.perf_counter() - split_t0) * 1000.0, 1), error=split_err)

        if args.retry_stage and args.retry_of_run_id:
            retry_plan, retry_rc = _build_retry_plan(args, inp, meta)
            if retry_plan is None:
                return retry_rc
            plan = retry_plan
        elif args.direct:
            direct_meta = _sp.SplitMeta() if (pre_navigated_url and pre_navigated_url == inp.target_url and not goal_mentions_url) else meta
            plan = _sp.make_direct_plan(inp.goal, meta=direct_meta)
        elif overlap_split:
            (pre_navigated_url, ready_rc), maybe_plan = await _await_startup_and_split(_prepare_device_and_fixtures(), _run_split(), device_start_task=device_start_task)
            split_meta = split_meta_ref[0]
            if ready_rc is not None:
                return ready_rc
            assert maybe_plan is not None
            plan = maybe_plan
        else:
            plan, split_meta = await _run_split(), split_meta_ref[0]

        if args.retry_stage:
            wanted = set(args.retry_stage)
            selected = [step for step in plan.steps if step.index in wanted]
            if {step.index for step in selected} != wanted:
                return _err("retry stage indices do not match the generated plan")
            plan.steps = selected
        if pre_navigated_url:
            from skydive_ext.devices.osp_fixtures import strip_redundant_prenav

            strip_redundant_prenav(plan, pre_navigated_url)
        if not plan.steps and not plan.setup_tools:
            return _err("resolved plan has no executable steps or setup tools")
        if args.save_video and capture_ref[0] is None:
            capture_ref[0] = await _sr.begin_startup_capture(device, out_mp4=str(run_dir / "recording.mp4"))

        cfg = _sh.SessionConfig(
            case_name=inp.case_name, target_package=args.package or "", app_mode=args.app_mode, run_id=run_id, runs_dir=runs_dir,
            skip_setup_tools=frozenset(args.completed_setup_tool), max_wall_sec=args.max_wall_sec, max_steps_per_stage=args.max_steps,
            dialect=args.dialect, provider=llm_provider, base_url=args.base_url, api_key=llm_api_key, model=args.model,
            stateful_kv=stateful_kv, save_video=bool(args.save_video), enable_audit=not args.no_audit,
            chunk_steps=not bool(getattr(args, "no_chunk_steps", False)), pre_open_app=bool(getattr(args, "pre_open_app", True)),
            involved_apps=_sh.parse_involved_apps(getattr(args, "involved_apps", None)), has_write_action=inp.has_write,
            meta=({"splitter": split_meta} if split_meta else {}),
        )
        if stop_event.is_set() or guard.interrupted.is_set():
            return 1
        summary = await _sr.run_session(
            device=device, plan=plan, cfg=cfg, registry=registry, toolkit=toolkit, reporter=reporter,
            stop_event=stop_event, startup_capture=capture_ref[0], token_tracker=token_tracker, run_started_mono=run_started_mono,
        )
        return 1 if guard.interrupted.is_set() else outcome_to_exit_code(summary.outcome)
    except Exception as exc:
        if not guard.interrupted.is_set() and not (run_dir / "summary.json").is_file():
            _record_uncaught_interrupted(
                reporter, exc, inp=inp, platform=platform, serial=args.device_id or args.serial or "",
                token_tracker=token_tracker, split_meta=split_meta_ref[0],
            )
        raise
    finally:
        guard.close()
        if (cap := capture_ref[0]) is not None:
            with contextlib.suppress(Exception):
                await cap.stop(timeout_s=3.5)
        if device_start_task is not None:
            await _cancel_tasks(device_start_task)
        for fn in (device.stop if device is not None else None, toolkit.close if toolkit is not None else None, release_cb):
            if fn is not None:
                with contextlib.suppress(Exception):
                    await maybe_await(fn())


_cmd_run = _run_async
__all__ = [
    "_await_startup_and_split", "_cmd_run", "_resolve_core_ca_cert", "_resolve_core_token",
    "_resolve_llm_api_key", "_run_async", "_try_skip_same_url_prenav",
]
