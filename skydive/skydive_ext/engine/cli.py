"""CLI entrypoints for `python -m skydive_ext` with single stdin reader-thread parent watchdog."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import math
import os
import queue
import re
import signal
import sys
import threading
import time
import uuid
from collections.abc import Callable, Coroutine, Mapping, Sequence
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
    run_cli,
    use_extension,
)
from skydive_ext.report.digest import write_run_digest
from skydive_ext.report.html_report import write_html_report
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.schema import CheckpointEvent
from skydive_ext.report.verdict import outcome_to_exit_code
from skydive_ext.tools.protocol import AppToolkit
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

from . import case_loader as _cl
from . import credentials as _cr
from .session_helpers import (
    SessionConfig,
    StartupCaptureHandle,
    make_run_dir,
    resolve_recording_rel,
    summarize_split_progress,
)
from .session_runner import begin_startup_capture, run_session
from .splitter import (
    DEFAULT_SPLIT_CACHE_DIR,
    SplitMeta,
    SplitPlan,
    SplitStep,
    make_direct_plan,
    split_case_intent,
)


class ParentStdinWatchdog:
    """Single dedicated ``stdin`` reader thread handling NDJSON commands and EOF self-termination.

    Activated ONLY when ``ANYSCREENDIVE_PARENT_WATCHDOG=1`` so standalone CLI runs never touch stdin.
    """

    def __init__(
        self,
        *,
        on_eof: Callable[[], None],
        on_command: Callable[[dict[str, Any]], None] | None = None,
        hard_exit_grace_s: float = 4.5,
    ) -> None:
        self._on_eof = on_eof
        self._on_command = on_command
        self._hard_exit_grace_s = max(0.5, min(5.0, float(hard_exit_grace_s)))
        self.commands: queue.Queue[dict[str, Any]] = queue.Queue()
        self.eof_event = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._flushed = threading.Event()

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="skydive-parent-stdin-watchdog", daemon=True)
        self._thread.start()

    def mark_flushed(self) -> None:
        self._flushed.set()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                line = sys.stdin.readline()
            except Exception:
                line = ""
            if line == "":
                self.eof_event.set()
                # Guarantee bounded exit within <= 5s even if an async I/O task is wedged.
                def _force_exit() -> None:
                    if not self._flushed.wait(self._hard_exit_grace_s):
                        os._exit(1)

                threading.Thread(target=_force_exit, name="skydive-watchdog-deadline", daemon=True).start()
                with contextlib.suppress(Exception):
                    self._on_eof()
                return
            raw = line.strip()
            if not raw:
                continue
            with contextlib.suppress(ValueError):
                obj = json.loads(raw)
                if isinstance(obj, dict):
                    self.commands.put(obj)
                    if self._on_command is not None:
                        with contextlib.suppress(Exception):
                            self._on_command(obj)


def _should_enable_watchdog() -> bool:
    return os.environ.get("ANYSCREENDIVE_PARENT_WATCHDOG") == "1"


def _resolve_core_token(args: argparse.Namespace) -> str:
    if tok := str(getattr(args, "core_token", "") or "").strip():
        return tok
    if env_name := str(getattr(args, "core_token_env", "") or "").strip():
        return os.environ.get(env_name, "").strip()
    return os.environ.get("ANYSCREENDIVE_CORE_TOKEN", "").strip()


def _resolve_core_ca_cert(args: argparse.Namespace) -> str | None:
    return (
        str(getattr(args, "core_ca_cert", "") or "").strip()
        or os.environ.get("ANYSCREENDIVE_CORE_CA_CERT", "").strip()
        or None
    )


def _resolve_llm_api_key(args: argparse.Namespace) -> str | None:
    if key := str(getattr(args, "api_key", "") or "").strip():
        return key
    if (env_name := str(getattr(args, "api_key_env", "") or "").strip()) and (
        val := os.environ.get(env_name, "").strip()
    ):
        return val
    return os.environ.get("ANYSCREENDIVE_LLM_API_KEY", "").strip() or None


def _positive_int_seconds(value: str) -> int:
    """Parse positive seconds from int/float strings, flooring to a positive integer."""
    try:
        seconds = float(str(value).strip())
    except (TypeError, ValueError) as exc:
        raise argparse.ArgumentTypeError(f"invalid positive seconds value: {value!r}") from exc
    if not math.isfinite(seconds) or seconds < 0:
        raise argparse.ArgumentTypeError(f"invalid positive seconds value: {value!r}")
    return max(1, int(seconds))


async def _cancel_tasks(*tasks: asyncio.Task[Any]) -> None:
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def _await_startup_and_split(
    ready_coro: Coroutine[Any, Any, tuple[str, int | None]],
    split_coro: Coroutine[Any, Any, SplitPlan],
    *,
    device_start_task: asyncio.Task[Any],
) -> tuple[tuple[str, int | None], SplitPlan | None]:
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


async def _cmd_run(args: argparse.Namespace) -> int:
    _cr.sanitize_no_proxy()
    run_started_mono = time.monotonic()
    run_id = args.run_id or f"run_{uuid.uuid4().hex[:10]}"
    runs_dir = args.runs_dir or str(Path.cwd() / "runs")
    run_dir = make_run_dir(runs_dir, run_id)
    case_name = args.case_name or "adhoc"
    goal = (args.goal or "").strip()
    if not goal and args.goal_file:
        try:
            goal = Path(args.goal_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            print(f"Error: failed to read --goal-file {args.goal_file}: {exc}", file=sys.stderr)
            return 2
    has_write = bool(args.has_write_action)
    target_url = (args.url or "").strip()
    extra_cookies_file = ""
    extra_headers_file = ""
    extra_headers: list[str] = []
    extra_http_mocks: list[str] = []
    if args.case:
        entries = _cl.load_cases_file(args.case)
        if not entries:
            print("Error: no case entries found", file=sys.stderr)
            return 2
        entry = entries[0]
        case_name = args.case_name or entry.id
        goal = goal or entry.raw_goal
        has_write = has_write or entry.has_write_action
        target_url = target_url or str(entry.extra.get("url") or entry.extra.get("target_url") or "")
        extra_cookies_file = str(entry.extra.get("cookies_file") or "").strip()
        extra_headers_file = str(entry.extra.get("headers_file") or "").strip()
        if isinstance(eh := entry.extra.get("headers"), list):
            extra_headers = [str(x).strip() for x in eh if str(x).strip()]
        raw_em = entry.extra.get("http_mock_files") or entry.extra.get("http_mock")
        if isinstance(raw_em, list):
            extra_http_mocks = [str(x).strip() for x in raw_em if str(x).strip()]
        elif isinstance(raw_em, str) and raw_em.strip():
            extra_http_mocks = [raw_em.strip()]
    if not goal and not args.hold_for_watchdog:
        print("Error: provide --goal, --goal-file, or --case", file=sys.stderr)
        return 2
    previous_summary: dict[str, Any] = {}
    previous_events: list[dict[str, Any]] = []
    if args.retry_of_run_id:
        from skydive_ext.report.run_loader import load_summary_and_events

        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", args.retry_of_run_id):
            print("Error: invalid retry run ID", file=sys.stderr)
            return 2
        previous_dir = Path(runs_dir) / args.retry_of_run_id
        if previous_dir.is_symlink() or not (previous_dir / "summary.json").is_file():
            print("Error: previous run was not found", file=sys.stderr)
            return 2
        previous_summary, previous_events = load_summary_and_events(previous_dir)
        if not args.allow_write_retry and (
            previous_summary.get("has_write_action") or previous_summary.get("hasWriteAction")
        ):
            print("Error: retrying a run with write actions requires --allow-write-retry", file=sys.stderr)
            return 2

    platform = args.platform
    reporter = EventReporter(run_id, run_dir, stream_to_stderr=not args.quiet)
    from .token_tracker import ACTIVE_TOKEN_TRACKER, TokenUsageAccumulator

    token_tracker = TokenUsageAccumulator()
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()
    interrupted_flag = threading.Event()
    flush_done = threading.Event()
    watchdog: ParentStdinWatchdog | None = None
    capture_ref: list[StartupCaptureHandle | None] = [None]
    device_ref: list[DeviceBackend | None] = [None]

    def _flush_interrupted(reason: str) -> None:
        if interrupted_flag.is_set():
            return
        interrupted_flag.set()
        try:
            rec_rel: str | None = None
            if (cap := capture_ref[0]) is not None:
                rec_rel = resolve_recording_rel(run_dir, cap.stop_sync(timeout_s=2.5))
            if (dev := device_ref[0]) is not None and callable(fast_stop := getattr(dev, "stop_fast_sync", None)):
                with contextlib.suppress(Exception):
                    fast_stop()
            web_forensics: dict[str, Any] | None = None
            if (dev := device_ref[0]) is not None and getattr(dev, "platform", "") == "web":
                with contextlib.suppress(Exception):
                    mt = getattr(dev, "mock_tracker", None)
                    web_forensics = {
                        "current_url": str(getattr(dev, "current_url", "") or ""),
                        "console_errors": list(getattr(dev, "console_errors", ()) or ())[-20:],
                        "http_errors": list(getattr(dev, "http_errors", ()) or ())[-20:],
                        "failed_requests": list(getattr(dev, "failed_requests", ()) or ())[-20:],
                        "mock_summary": mt.summary() if mt is not None and callable(getattr(mt, "summary", None)) else {},
                    }
            with contextlib.suppress(Exception):
                reporter.write_interrupted(
                    case_name=case_name,
                    platform=platform,
                    serial=args.device_id or args.serial or "",
                    reason=reason,
                    recording_path=rec_rel,
                    web_forensics=web_forensics,
                    has_write_action=has_write,
                    token_usage=token_tracker.to_dict() if token_tracker.has_usage else None,
                    extra_meta=({"splitter": split_meta_ref[0]} if split_meta_ref[0] else None),
                )
        finally:
            flush_done.set()
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(stop_event.set)
            if watchdog is not None:
                watchdog.mark_flushed()

    def _on_parent_eof() -> None:
        _flush_interrupted("parent_stdin_eof")

    def _on_cmd(cmd: dict[str, Any]) -> None:
        if str(cmd.get("type") or cmd.get("cmd") or "").lower() in ("stop", "abort", "cancel"):
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(stop_event.set)

    split_meta_ref: list[dict[str, Any] | None] = [None]
    prev_sig_handlers: dict[int, Any] = {}
    if threading.current_thread() is threading.main_thread():
        def _on_signal(signum: int, _frame: Any) -> None:
            sig_name = signal.Signals(signum).name.lower() if signum in signal.Signals._value2member_map_ else f"sig{signum}"
            if not interrupted_flag.is_set():
                threading.Thread(
                    target=_flush_interrupted, args=(f"signal_{sig_name}",), name=f"skydive-{sig_name}-flush", daemon=True
                ).start()
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(stop_event.set)

        for sig in (signal.SIGTERM, signal.SIGINT):
            with contextlib.suppress(ValueError, OSError):
                prev_sig_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _on_signal)

    if _should_enable_watchdog():
        watchdog = ParentStdinWatchdog(on_eof=_on_parent_eof, on_command=_on_cmd)
        watchdog.start()

    ext = get_active_extension()
    device: DeviceBackend
    toolkit: AppToolkit | None = None
    release_cb: Callable[[], Any] | None = None
    core_token = _resolve_core_token(args)
    core_ca_cert = _resolve_core_ca_cert(args)
    llm_api_key = _resolve_llm_api_key(args)
    llm_provider = _cr.resolve_llm_provider(getattr(args, "provider", None))
    reporter.add_secrets([s for s in (core_token, llm_api_key) if s])
    raw_backend = str(getattr(args, "backend", "") or "").strip().lower()
    if raw_backend:
        eff_backend = raw_backend
    elif args.osp_url and args.plugin_id and args.device_id:
        eff_backend = "osp"
    elif args.cdp_url:
        eff_backend = "cdp"
    else:
        eff_backend = "adb"

    if eff_backend in ext.backend_factories:
        created = await maybe_await(invoke_flexible(ext.backend_factories[eff_backend], args))
        if isinstance(created, tuple):
            device = created[0]
            toolkit = created[1] if len(created) >= 2 else None
            release_cb = created[2] if len(created) >= 3 else None
        else:
            device = created
    elif eff_backend == "osp":
        if not (args.osp_url and args.plugin_id and args.device_id):
            print("Error: --backend osp requires --osp-url, --plugin-id, and --device-id", file=sys.stderr)
            return 2
        device = OspDeviceBackend(
            base_url=args.osp_url,
            plugin_id=args.plugin_id,
            device_id=args.device_id,
            auth_token=core_token,
            core_ca_cert=core_ca_cert,
            platform=platform if platform in ("android", "ios", "harmony", "macos", "desktop", "web") else None,
            initial_target_generation=int(getattr(args, "target_generation", 0) or 0),
        )
        toolkit = RemoteHttpToolkit(
            base_url=args.osp_url,
            plugin_id=args.plugin_id,
            device_id=args.device_id,
            auth_token=core_token,
            core_ca_cert=core_ca_cert,
        )
    elif eff_backend == "cdp":
        if not args.cdp_url:
            print("Error: --backend cdp requires --cdp-url", file=sys.stderr)
            return 2
        device = CdpWebDeviceBackend(args.cdp_url, initial_url=target_url)
    elif eff_backend == "adb":
        device = LocalAdbDeviceBackend(serial=args.serial or "")
    else:
        print(f"Error: unknown --backend {eff_backend!r}", file=sys.stderr)
        return 2
    device_ref[0] = device

    eff_cookies_file = str(getattr(args, "cookies_file", "") or "").strip() or extra_cookies_file
    eff_headers_file = str(getattr(args, "headers_file", "") or "").strip() or extra_headers_file
    eff_headers = [*extra_headers, *(str(h).strip() for h in (getattr(args, "headers", None) or ()) if str(h).strip())]
    eff_http_mocks = [*extra_http_mocks, *(str(m).strip() for m in (getattr(args, "http_mock", None) or ()) if str(m).strip())]
    has_web_fixtures = bool(eff_cookies_file or eff_headers_file or eff_headers or eff_http_mocks or args.viewport)
    pre_navigated_url = ""
    device_start_task: asyncio.Task[Any] | None = None

    try:
        if stop_event.is_set() or interrupted_flag.is_set():
            return 1
        if args.hold_for_watchdog:
            if args.save_video and ((args.osp_url and args.plugin_id and args.device_id) or args.cdp_url):
                await device.start()
                capture_ref[0] = await begin_startup_capture(device, out_mp4=str(run_dir / "recording.mp4"))
            # Wait strictly until parent stdin EOF / stop command.
            await stop_event.wait()
            if interrupted_flag.is_set():
                return 1
            return 0

        device_start_task = asyncio.create_task(device.start(), name="skydive-device-start")
        if isinstance(toolkit, RemoteHttpToolkit):
            try:
                await toolkit.fetch_manifest()
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                if code in (401, 403):
                    print(f"Error: unauthorized fetching tool manifest (HTTP {code}): {exc}", file=sys.stderr)
                    return 1
                print(f"Warning: failed to fetch tool manifest (HTTP {code}): {exc}", file=sys.stderr)
            except Exception as exc:
                print(f"Warning: failed to fetch tool manifest: {exc}", file=sys.stderr)
        completed_setup = {t.strip().lower() for t in (getattr(args, "completed_setup_tool", None) or ()) if t.strip()}
        is_mid_flow = bool(args.retry_stage or args.retry_of_run_id or ({"navigate", "open_url"} & completed_setup))
        eff_nav_url = "" if is_mid_flow else target_url
        goal_mentions_url = bool(target_url and (target_url in goal or "URL1" in goal))

        async def _prepare_device_and_fixtures() -> tuple[str, int | None]:
            await device_start_task
            if isinstance(device, OspDeviceBackend):
                device.web_toolkit = toolkit
                device.set_app_toolkit(toolkit)
            if device.platform == "web" and eff_nav_url and not has_web_fixtures and await _try_skip_same_url_prenav(device, eff_nav_url):
                return eff_nav_url, None
            need_direct_prenav = bool(
                device.platform == "web" and args.direct and eff_nav_url and not has_web_fixtures and not goal_mentions_url
            )
            if eff_backend == "osp" and toolkit is not None and (has_web_fixtures or (device.platform == "web" and (need_direct_prenav or (eff_nav_url and not args.direct)))):
                from skydive_ext.devices.osp_fixtures import apply_osp_web_fixtures
                from skydive_ext.report.schema import RunSummary

                try:
                    applied = await apply_osp_web_fixtures(
                        toolkit,
                        device=device,
                        default_url=target_url,
                        cookies_file=eff_cookies_file,
                        headers_file=eff_headers_file,
                        headers=eff_headers,
                        http_mock_files=eff_http_mocks,
                        navigate_url=eff_nav_url,
                        viewport=args.viewport,
                    )
                except (RuntimeError, OSError, ValueError, httpx.HTTPError) as exc:
                    err_msg = reporter.redact(f"Failed to apply web fixtures: {exc}")
                    print(f"Error: {err_msg}", file=sys.stderr)
                    plat_lit = (
                        device.platform
                        if device.platform in ("android", "ios", "harmony", "macos", "desktop", "web")
                        else "web"
                    )
                    reporter.write_final(
                        RunSummary(
                            run_id=run_id,
                            case_name=case_name,
                            platform=plat_lit,  # type: ignore[arg-type]
                            serial=device.serial,
                            ok=False,
                            passed=False,
                            outcome="fail",
                            wall_ms=reporter.exec_wall_ms(),
                            has_write_action=has_write,
                            meta={"fatal_error": err_msg, "error": err_msg, "status": "failed"},
                        )
                    )
                    return "", 1
                return applied.navigated_url, None
            return "", None

        known_platform = bool(str(getattr(device, "platform", "") or "").strip())
        overlap_split = bool(
            not (args.retry_stage and args.retry_of_run_id)
            and not args.direct
            and not ext.toolkit_factories
            and known_platform
        )
        if not overlap_split:
            pre_navigated_url, ready_rc = await _prepare_device_and_fixtures()
            if ready_rc is not None:
                return ready_rc

        extra_tks: list[AppToolkit] = [toolkit] if toolkit is not None else []
        for factory in ext.toolkit_factories:
            produced = await maybe_await(invoke_flexible(factory, args=args, device=device))
            if produced:
                extra_tks.extend(tk for tk in produced if tk is not None)
        # create_default_registry also runs sync toolkit_factories when extra_toolkits only; avoid double-registering by creating an AppToolkitRegistry directly here.
        from skydive_ext.tools.registry import AppToolkitRegistry

        registry = AppToolkitRegistry()
        for tk_item in extra_tks:
            registry.register(tk_item)
        stateful_kv = _cr.resolve_stateful_kv(
            explicit=True if args.stateful_kv else None,
            base_url=args.base_url or "",
            model=args.model or "",
            dialect=args.dialect or "",
        )
        cache_dir_raw = str(getattr(args, "splitter_cache_dir", "") or "").strip() or os.environ.get("ANYSCREENDIVE_SPLITTER_CACHE_DIR", "").strip()
        default_split_dir = ext.default_split_cache_dir or DEFAULT_SPLIT_CACHE_DIR
        splitter_cache_dir = Path(cache_dir_raw) if cache_dir_raw else default_split_dir
        meta = SplitMeta(urls={"URL1": target_url} if target_url else {})
        split_meta: dict[str, Any] | None = None

        async def _run_split() -> SplitPlan:
            sb, sk, sm, sd = _cr.resolve_strong_endpoint_args(
                base_url=args.base_url,
                api_key=llm_api_key,
                model=args.model,
                dialect=args.dialect,
            )
            tok_ctx = ACTIVE_TOKEN_TRACKER.set(token_tracker)
            split_events: list[tuple[int, dict[str, Any]]] = []
            split_t0 = time.perf_counter()

            def _on_split_progress(ev_data: dict[str, Any]) -> None:
                ts_now = int(time.time() * 1000)
                split_events.append((ts_now, dict(ev_data)))
                with contextlib.suppress(Exception):
                    reporter.emit_checkpoint(CheckpointEvent(
                        run_id=run_id, stage_index=0, label="splitter_progress", ts_ms=ts_now, data=dict(ev_data),
                    ))

            from . import session_helpers as _sh

            run_dl = _sh.wall_deadline_monotonic(run_started_mono, float(args.max_wall_sec))
            rem_wall = _sh.remaining_budget_s(run_dl)
            split_cap = _sh.splitter_budget_cap_s(float(args.max_wall_sec), rem_wall if rem_wall is not None else float(args.max_wall_sec))
            split_dl = min(run_dl, time.monotonic() + split_cap) if run_dl is not None else None
            split_err: str | None = None
            try:
                return await split_case_intent(
                    goal,
                    base_url=sb,
                    api_key=sk,
                    model=sm,
                    dialect=sd,
                    provider=llm_provider,
                    stateful_kv=stateful_kv,
                    chunk_steps=not bool(getattr(args, "no_chunk_steps", False)),
                    cache_dir=splitter_cache_dir,
                    platform=device.platform,
                    package_name=args.package,
                    app_mode=args.app_mode,
                    splitter_hints=registry.splitter_hints(),
                    setup_tools=registry.setup_tools(),
                    declared_tools=[sp for specs in registry.list_all_tools().values() for sp in specs],
                    default_meta=meta,
                    on_prompt=lambda name, content: reporter.record_prompt(name, content),
                    on_progress=_on_split_progress,
                    wall_timeout_s=split_cap,
                    deadline_monotonic=split_dl,
                )
            except Exception as exc:
                split_err = reporter.redact(f"{type(exc).__name__}: {exc}")
                raise
            finally:
                ACTIVE_TOKEN_TRACKER.reset(tok_ctx)
                split_meta_ref[0] = summarize_split_progress(
                    split_events,
                    elapsed_ms=round((time.perf_counter() - split_t0) * 1000.0, 1),
                    error=split_err,
                )

        if args.retry_stage and args.retry_of_run_id:
            from skydive_ext.report.run_loader import collect_run_state

            previous = collect_run_state(previous_summary, previous_events)
            steps = []
            for index in dict.fromkeys(args.retry_stage):
                item = previous["plan_stages"].get(index)
                if item is None:
                    print(f"Error: previous run has no stage {index}", file=sys.stderr)
                    return 2
                steps.append(SplitStep(
                    index=index, action=item["action"], assert_spec=item.get("assert") or "",
                    sub_actions=item.get("sub_actions") or [], sub_assertions=item.get("sub_assertions") or [],
                    sub_assertion_anchors=item.get("sub_assertion_anchors") or [], tool_call=item.get("tool_call"),
                ))
            meta.urls = {**((previous["plan"] or {}).get("urls") or {}), **meta.urls}
            if steps:
                steps[0].action = f"{steps[0].action}\n\nAdditional context for this retry:\n{goal}"
            plan = SplitPlan(meta=meta, steps=steps, raw_goal=goal)
        elif args.direct:
            direct_meta = SplitMeta() if (pre_navigated_url and pre_navigated_url == target_url and not goal_mentions_url) else meta
            plan = make_direct_plan(goal, meta=direct_meta)
        elif overlap_split:
            (pre_navigated_url, ready_rc), maybe_plan = await _await_startup_and_split(
                _prepare_device_and_fixtures(), _run_split(), device_start_task=device_start_task,
            )
            split_meta = split_meta_ref[0]
            if ready_rc is not None:
                return ready_rc
            assert maybe_plan is not None
            plan = maybe_plan
        else:
            plan = await _run_split()
            split_meta = split_meta_ref[0]
        skip_setup = frozenset(args.completed_setup_tool)
        if args.retry_stage:
            wanted = set(args.retry_stage)
            selected = [step for step in plan.steps if step.index in wanted]
            if {step.index for step in selected} != wanted:
                print("Error: retry stage indices do not match the generated plan", file=sys.stderr)
                return 2
            plan.steps = selected
        if pre_navigated_url:
            from skydive_ext.devices.osp_fixtures import strip_redundant_prenav

            strip_redundant_prenav(plan, pre_navigated_url)
        if not plan.steps and not plan.setup_tools:
            print("Error: resolved plan has no executable steps or setup tools", file=sys.stderr)
            return 2
        if args.save_video and capture_ref[0] is None:
            capture_ref[0] = await begin_startup_capture(device, out_mp4=str(run_dir / "recording.mp4"))
        from . import session_helpers as _sh

        cfg = SessionConfig(
            case_name=case_name,
            target_package=args.package or "",
            app_mode=args.app_mode,
            run_id=run_id,
            runs_dir=runs_dir,
            skip_setup_tools=skip_setup,
            max_wall_sec=args.max_wall_sec,
            max_steps_per_stage=args.max_steps,
            dialect=args.dialect,
            provider=llm_provider,
            base_url=args.base_url,
            api_key=llm_api_key,
            model=args.model,
            stateful_kv=stateful_kv,
            save_video=bool(args.save_video),
            enable_audit=not args.no_audit,
            chunk_steps=not bool(getattr(args, "no_chunk_steps", False)),
            pre_open_app=bool(getattr(args, "pre_open_app", True)),
            involved_apps=_sh.parse_involved_apps(getattr(args, "involved_apps", None)),
            has_write_action=has_write,
            meta=({"splitter": split_meta} if split_meta else {}),
        )
        if stop_event.is_set() or interrupted_flag.is_set():
            return 1
        summary = await run_session(
            device=device,
            plan=plan,
            cfg=cfg,
            registry=registry,
            toolkit=toolkit,
            reporter=reporter,
            stop_event=stop_event,
            startup_capture=capture_ref[0],
            token_tracker=token_tracker,
            run_started_mono=run_started_mono,
        )
        if interrupted_flag.is_set():
            return 1
        return outcome_to_exit_code(summary.outcome)
    except Exception as exc:
        if not interrupted_flag.is_set() and not (run_dir / "summary.json").is_file():
            err_code = str(getattr(exc, "error_code", "") or "").strip() or None
            retryable = getattr(exc, "retryable", None)
            phase = str(getattr(exc, "phase", "") or "").strip() or None
            elapsed_ms = getattr(exc, "elapsed_ms", None)
            raw_reason = f"{err_code}: {exc}" if err_code else f"{type(exc).__name__}: {exc}"
            err_low = f"{err_code or ''} {exc}".lower()
            if "budget_exhausted" in err_low or "wall_budget_exceeded" in err_low:
                fk = "wall_budget_exceeded"
            elif "timeout" in (err_code or "").lower() or isinstance(exc, (TimeoutError, httpx.TimeoutException)):
                fk = "timeout"
            else:
                fk = "execution_error"
            with contextlib.suppress(Exception):
                reporter.write_interrupted(
                    case_name=case_name,
                    platform=platform,
                    serial=args.device_id or args.serial or "",
                    reason=reporter.redact(raw_reason),
                    error_code=err_code,
                    retryable=retryable if isinstance(retryable, bool) else None,
                    phase=phase,
                    elapsed_ms=float(elapsed_ms) if isinstance(elapsed_ms, int | float) else None,
                    failure_kind=fk,
                    has_write_action=has_write,
                    token_usage=token_tracker.to_dict() if token_tracker.has_usage else None,
                    extra_meta=({"splitter": split_meta_ref[0]} if split_meta_ref[0] else None),
                )
        raise
    finally:
        for sig, prev in prev_sig_handlers.items():
            with contextlib.suppress(ValueError, OSError):
                signal.signal(sig, prev)
        if interrupted_flag.is_set():
            flush_done.wait(timeout=4.0)
        if (cap := capture_ref[0]) is not None:
            with contextlib.suppress(Exception):
                await cap.stop(timeout_s=3.5)
        if watchdog is not None:
            watchdog.mark_flushed()
            watchdog.stop()
        if device_start_task is not None:
            await _cancel_tasks(device_start_task)
        with contextlib.suppress(Exception):
            await device.stop()
        if toolkit is not None:
            with contextlib.suppress(Exception):
                await toolkit.close()
        if release_cb is not None:
            with contextlib.suppress(Exception):
                await maybe_await(release_cb())


async def _cmd_tool(args: argparse.Namespace) -> int:
    _cr.sanitize_no_proxy()
    if not (args.osp_url and args.plugin_id and args.device_id):
        print("Error: --osp-url, --plugin-id, and --device-id are required", file=sys.stderr)
        return 2
    tk = RemoteHttpToolkit(
        base_url=args.osp_url,
        plugin_id=args.plugin_id,
        device_id=args.device_id,
        auth_token=_resolve_core_token(args),
        core_ca_cert=_resolve_core_ca_cert(args),
    )
    try:
        await tk.fetch_manifest()
        if args.name == "list":
            print(json.dumps([t.name for t in tk.list_tools()], ensure_ascii=False))
            return 0
        parsed_args = json.loads(args.args_json) if args.args_json else {}
        res = await tk.call(args.name, parsed_args if isinstance(parsed_args, dict) else {})
        out: dict[str, Any] = {"ok": res.ok, "summary": res.summary, "data": res.data, "error": res.error, "outcomeUnknown": res.outcome_unknown}
        if res.hint:
            out["hint"] = res.hint
        print(json.dumps(out, ensure_ascii=False))
        return 0 if res.ok else 1
    finally:
        await tk.close()


async def _try_skip_same_url_prenav(device: Any, eff_nav_url: str) -> bool:
    """Return True if web `device` is already at `eff_nav_url` without reloading, ensuring a valid initial frame."""
    from . import _url_tools

    norm_target = _url_tools.normalize_url_for_compare(eff_nav_url)
    if not norm_target:
        return False

    def _read_cur_url() -> str:
        cur = str(getattr(device, "current_url", "") or "").strip()
        if not cur and callable(get_fr := getattr(device, "get_latest_frame", None)):
            latest = get_fr()
            fmeta = getattr(latest, "meta", None) if latest is not None else None
            if isinstance(fmeta, Mapping):
                cur = str(fmeta.get("currentUrl") or fmeta.get("current_url") or "").strip()
        return cur

    cur_url = _read_cur_url()
    if not cur_url and callable(diag_fn := getattr(device, "diagnose_page_health", None)):
        with contextlib.suppress(Exception):
            diag = await diag_fn(timeout=1.5)
            if isinstance(diag, Mapping):
                cur_url = str(diag.get("currentUrl") or diag.get("current_url") or diag.get("url") or "").strip() or _read_cur_url()
    if not cur_url and callable(cap_fn := getattr(device, "capture_screen_frame", None)):
        with contextlib.suppress(Exception):
            await cap_fn(seq=0)
            cur_url = _read_cur_url()
    if _url_tools.normalize_url_for_compare(cur_url) != norm_target:
        return False
    if (
        callable(get_fr := getattr(device, "get_latest_frame", None))
        and get_fr() is None
        and callable(cap_fn := getattr(device, "capture_screen_frame", None))
    ):
        with contextlib.suppress(Exception):
            await cap_fn(seq=0)
    return True


def _build_parser(ext: SkydiveExtensionPack | None = None) -> argparse.ArgumentParser:
    active_ext = ext or get_active_extension()
    prog = active_ext.prog_name or "skydive_ext"
    brand = active_ext.brand_name or "AnyScreenDive"
    p = argparse.ArgumentParser(prog=prog, description=f"{brand} Skydive L4 engine CLI")
    sub = p.add_subparsers(dest="command", required=True)

    r = sub.add_parser("run", help="Run a single automation case")
    r.add_argument("--backend", default="")
    r.add_argument("--osp-url", default="")
    r.add_argument("--plugin-id", default="")
    r.add_argument("--device-id", default="")
    r.add_argument("--core-token", default="")
    r.add_argument("--core-token-env", default="")
    r.add_argument("--core-ca-cert", default="")
    r.add_argument("--cdp-url", default="")
    r.add_argument("--serial", default="")
    r.add_argument("--platform", default="web")
    r.add_argument("--package", default="")
    r.add_argument("--involved-apps", action="append", default=[], help="Comma-separated or repeated app packages/ids involved in a multi-app session")
    r.add_argument("--pre-open-app", action=argparse.BooleanOptionalAction, default=True, help="Cold-launch --package before step 0 (default: true)")
    r.add_argument("--app-mode", default="auto")
    r.add_argument("--completed-setup-tool", action="append", default=[])
    r.add_argument("--retry-stage", action="append", type=int, default=[])
    r.add_argument("--retry-of-run-id", default="")
    r.add_argument("--allow-write-retry", action="store_true")
    r.add_argument("--case", default="")
    r.add_argument("--case-name", default="")
    r.add_argument("--goal", default="")
    r.add_argument("--goal-file", default="")
    r.add_argument("--url", default="")
    r.add_argument("--viewport", default="")
    r.add_argument("--cookies-file", default="")
    r.add_argument("--headers-file", default="")
    r.add_argument("--header", dest="headers", action="append", default=[])
    r.add_argument("--http-mock", action="append", default=[])
    r.add_argument("--target-generation", type=int, default=0)
    r.add_argument("--run-id", default="")
    r.add_argument("--runs-dir", default="")
    r.add_argument("--base-url", default=None)
    r.add_argument("--api-key", default=None)
    r.add_argument("--api-key-env", default="")
    r.add_argument("--model", default=None)
    r.add_argument("--dialect", default="deepseek")
    r.add_argument("--provider", default="")
    r.add_argument("--splitter-cache-dir", default="")
    r.add_argument("--no-chunk-steps", action="store_true")
    r.add_argument("--stateful-kv", action="store_true")
    r.add_argument("--save-video", action="store_true")
    r.add_argument("--direct", action="store_true")
    r.add_argument("--no-audit", action="store_true")
    r.add_argument("--has-write-action", action="store_true")
    r.add_argument("--max-wall-sec", type=_positive_int_seconds, default=120)
    r.add_argument("--max-steps", type=int, default=20)
    r.add_argument("--quiet", action="store_true")
    r.add_argument("--hold-for-watchdog", action="store_true", help=argparse.SUPPRESS)

    t = sub.add_parser("tool", help="List or invoke a remote OSP tool")
    t.add_argument("--osp-url", required=True)
    t.add_argument("--plugin-id", required=True)
    t.add_argument("--device-id", required=True)
    t.add_argument("--core-token", default="")
    t.add_argument("--core-token-env", default="")
    t.add_argument("--core-ca-cert", default="")
    t.add_argument("name")
    t.add_argument("--args-json", default="{}")

    d = sub.add_parser("digest", help="Regenerate digest.txt for a run directory")
    d.add_argument("run_dir")

    rep = sub.add_parser("report", help="Regenerate report.html for a run directory")
    rep.add_argument("run_dir")

    review = sub.add_parser("review", help="Persist a review, merge a retry, or append a continuation")
    review.add_argument("run_dir")
    review.add_argument("--payload-file", required=True)

    if active_ext.register_cli_args is not None:
        active_ext.register_cli_args(p, {"_subparsers": sub, "run": r, "tool": t, "digest": d, "report": rep})
    return p


def _dispatch_cli(argv: Sequence[str] | None, ext: SkydiveExtensionPack) -> int:
    parser = _build_parser(ext)
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    if args.command in ext.custom_subcommands:
        handler = ext.custom_subcommands[args.command]
        return int(asyncio.run(maybe_await(handler(args))))
    if args.command == "digest":
        print(str(write_run_digest(args.run_dir)))
        return 0
    if args.command == "report":
        print(str(write_html_report(args.run_dir)))
        return 0
    if args.command == "review":
        from skydive_ext.report.pi_review import (
            append_segment_run,
            apply_pi_review,
            merge_retry_run,
        )

        watchdog = ParentStdinWatchdog(on_eof=lambda: None) if _should_enable_watchdog() else None
        if watchdog is not None:
            watchdog.start()
        try:
            payload = _cr.redact_value(json.loads(Path(args.payload_file).read_text(encoding="utf-8")))
            if not isinstance(payload, dict):
                raise ValueError("Expected a review object")
            if child := payload.get("retry_dir"):
                result = merge_retry_run(args.run_dir, child, target_stage_indices=payload.get("stage_indices"), summary=payload.get("summary") or "")
            elif child := payload.get("segment_dir"):
                result = append_segment_run(args.run_dir, child, segment_label=payload.get("segment_label") or "")
            else:
                result = apply_pi_review(args.run_dir, payload)
            print(json.dumps(result, ensure_ascii=False))
            return 0
        except (OSError, ValueError) as exc:
            print(str(exc), file=sys.stderr)
            return 1
        finally:
            if watchdog is not None:
                watchdog.mark_flushed()
                watchdog.stop()
    if args.command == "tool":
        return asyncio.run(_cmd_tool(args))
    if args.command == "run":
        return asyncio.run(_cmd_run(args))
    return 2


def main(argv: Sequence[str] | None = None, *, extension: SkydiveExtensionPack | None = None) -> int:
    if extension is not None:
        with use_extension(extension) as active:
            return _dispatch_cli(argv, active)
    return _dispatch_cli(argv, get_active_extension())


__all__ = ["ParentStdinWatchdog", "main", "run_cli"]
