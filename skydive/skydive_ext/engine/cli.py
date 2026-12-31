"""CLI entrypoints for `python -m skydive_ext` with single stdin reader-thread parent watchdog."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import queue
import sys
import threading
import uuid
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import httpx

from skydive_ext.devices.cdp_web import CdpWebDeviceBackend
from skydive_ext.devices.local_adb import LocalAdbDeviceBackend
from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.report.digest import write_run_digest
from skydive_ext.report.html_report import write_html_report
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.verdict import outcome_to_exit_code
from skydive_ext.tools.registry import create_default_registry
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

from . import case_loader as _cl
from . import credentials as _cr
from .session_helpers import (
    SessionConfig,
    StartupCaptureHandle,
    make_run_dir,
    resolve_recording_rel,
)
from .session_runner import begin_startup_capture, run_session
from .splitter import DEFAULT_SPLIT_CACHE_DIR, SplitMeta, make_direct_plan, split_case_intent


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


async def _cmd_run(args: argparse.Namespace) -> int:
    _cr.sanitize_no_proxy()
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
    if not goal and not args.hold_for_watchdog:
        print("Error: provide --goal, --goal-file, or --case", file=sys.stderr)
        return 2

    platform = args.platform
    reporter = EventReporter(run_id, run_dir, stream_to_stderr=not args.quiet)
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()
    interrupted_flag = threading.Event()
    flush_done = threading.Event()
    watchdog: ParentStdinWatchdog | None = None
    capture_ref: list[StartupCaptureHandle | None] = [None]
    device_ref: list[DeviceBackend | None] = [None]

    def _on_parent_eof() -> None:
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
            with contextlib.suppress(Exception):
                reporter.write_interrupted(
                    case_name=case_name,
                    platform=platform,
                    serial=args.device_id or args.serial or "",
                    reason="parent_stdin_eof",
                    recording_path=rec_rel,
                )
        finally:
            flush_done.set()
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(stop_event.set)
            if watchdog is not None:
                watchdog.mark_flushed()

    def _on_cmd(cmd: dict[str, Any]) -> None:
        if str(cmd.get("type") or cmd.get("cmd") or "").lower() in ("stop", "abort", "cancel"):
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(stop_event.set)

    if _should_enable_watchdog():
        watchdog = ParentStdinWatchdog(on_eof=_on_parent_eof, on_command=_on_cmd)
        watchdog.start()

    device: DeviceBackend
    toolkit: RemoteHttpToolkit | None = None
    core_token = _resolve_core_token(args)
    core_ca_cert = _resolve_core_ca_cert(args)
    llm_api_key = _resolve_llm_api_key(args)
    llm_provider = _cr.resolve_llm_provider(getattr(args, "provider", None))
    reporter.add_secrets([s for s in (core_token, llm_api_key) if s])
    if args.osp_url and args.plugin_id and args.device_id:
        device = OspDeviceBackend(
            base_url=args.osp_url,
            plugin_id=args.plugin_id,
            device_id=args.device_id,
            auth_token=core_token,
            core_ca_cert=core_ca_cert,
            platform=platform if platform in ("android", "ios", "harmony", "macos", "desktop", "web") else None,
        )
        toolkit = RemoteHttpToolkit(
            base_url=args.osp_url,
            plugin_id=args.plugin_id,
            device_id=args.device_id,
            auth_token=core_token,
            core_ca_cert=core_ca_cert,
        )
    elif args.cdp_url:
        device = CdpWebDeviceBackend(args.cdp_url, initial_url=target_url)
    else:
        device = LocalAdbDeviceBackend(serial=args.serial or "")
    device_ref[0] = device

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

        await device.start()
        if args.save_video:
            capture_ref[0] = await begin_startup_capture(device, out_mp4=str(run_dir / "recording.mp4"))
        if toolkit is not None:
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
        registry = create_default_registry([toolkit] if toolkit is not None else ())
        stateful_kv = _cr.resolve_stateful_kv(explicit=True if args.stateful_kv else None)
        cache_dir_raw = str(getattr(args, "splitter_cache_dir", "") or "").strip() or os.environ.get("ANYSCREENDIVE_SPLITTER_CACHE_DIR", "").strip()
        splitter_cache_dir = Path(cache_dir_raw) if cache_dir_raw else DEFAULT_SPLIT_CACHE_DIR
        meta = SplitMeta(urls={"URL1": target_url} if target_url else {})
        if args.direct:
            plan = make_direct_plan(goal, meta=meta)
        else:
            sb, sk, sm, sd = _cr.resolve_strong_endpoint_args(
                base_url=args.base_url,
                api_key=llm_api_key,
                model=args.model,
                dialect=args.dialect,
            )
            plan = await split_case_intent(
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
                splitter_hints=registry.splitter_hints(),
                setup_tools=registry.setup_tools(),
                declared_tools=[sp for specs in registry.list_all_tools().values() for sp in specs],
                default_meta=meta,
            )
        cfg = SessionConfig(
            case_name=case_name,
            target_package=args.package or "",
            run_id=run_id,
            runs_dir=runs_dir,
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
            has_write_action=has_write,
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
        )
        if interrupted_flag.is_set():
            return 1
        return outcome_to_exit_code(summary.outcome)
    finally:
        if interrupted_flag.is_set():
            flush_done.wait(timeout=4.0)
        if (cap := capture_ref[0]) is not None:
            with contextlib.suppress(Exception):
                await cap.stop(timeout_s=3.5)
        if watchdog is not None:
            watchdog.mark_flushed()
            watchdog.stop()
        with contextlib.suppress(Exception):
            await device.stop()
        if toolkit is not None:
            with contextlib.suppress(Exception):
                await toolkit.close()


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
        print(json.dumps({"ok": res.ok, "summary": res.summary, "data": res.data, "error": res.error, "outcomeUnknown": res.outcome_unknown}, ensure_ascii=False))
        return 0 if res.ok else 1
    finally:
        await tk.close()


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="skydive_ext", description="AnyScreenDive Skydive L4 engine CLI")
    sub = p.add_subparsers(dest="command", required=True)

    r = sub.add_parser("run", help="Run a single automation case")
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
    r.add_argument("--case", default="")
    r.add_argument("--case-name", default="")
    r.add_argument("--goal", default="")
    r.add_argument("--goal-file", default="")
    r.add_argument("--url", default="")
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
    r.add_argument("--max-wall-sec", type=int, default=120)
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
    return p


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2
    if args.command == "digest":
        print(str(write_run_digest(args.run_dir)))
        return 0
    if args.command == "report":
        print(str(write_html_report(args.run_dir)))
        return 0
    if args.command == "tool":
        return asyncio.run(_cmd_tool(args))
    if args.command == "run":
        return asyncio.run(_cmd_run(args))
    return 2
