"""CLI entrypoints and parser construction for `python -m skydive_ext`."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from skydive_ext.extensions import (
    SkydiveExtensionPack,
    get_active_extension,
    maybe_await,
    run_cli,
    use_extension,
)
from skydive_ext.report.digest import write_run_digest
from skydive_ext.report.html_report import write_html_report
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

from . import credentials as _cr
from .cli_run import (
    _await_startup_and_split,
    _cmd_run,
    _resolve_core_ca_cert,
    _resolve_core_token,
    _resolve_llm_api_key,
    _run_async,
    _try_skip_same_url_prenav,
)
from .watchdog import ParentStdinWatchdog, _should_enable_watchdog


def _positive_int_seconds(value: str) -> int:
    """Parse positive seconds from int/float strings, flooring to a positive integer."""
    try:
        seconds = float(str(value).strip())
    except (TypeError, ValueError) as exc:
        raise argparse.ArgumentTypeError(f"invalid positive seconds value: {value!r}") from exc
    if not math.isfinite(seconds) or seconds < 0:
        raise argparse.ArgumentTypeError(f"invalid positive seconds value: {value!r}")
    return max(1, int(seconds))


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
        out: dict[str, Any] = {
            "ok": res.ok, "summary": res.summary, "data": res.data,
            "error": res.error, "outcomeUnknown": res.outcome_unknown,
        }
        if res.hint:
            out["hint"] = res.hint
        print(json.dumps(out, ensure_ascii=False))
        return 0 if res.ok else 1
    finally:
        await tk.close()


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
                result = merge_retry_run(
                    args.run_dir, child, target_stage_indices=payload.get("stage_indices"), summary=payload.get("summary") or ""
                )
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
        return asyncio.run(_run_async(args))
    return 2


def main(argv: Sequence[str] | None = None, *, extension: SkydiveExtensionPack | None = None) -> int:
    if extension is not None:
        with use_extension(extension) as active:
            return _dispatch_cli(argv, active)
    return _dispatch_cli(argv, get_active_extension())


__all__ = [
    "ParentStdinWatchdog",
    "_await_startup_and_split",
    "_build_parser",
    "_cmd_run",
    "_cmd_tool",
    "_dispatch_cli",
    "_positive_int_seconds",
    "_resolve_core_ca_cert",
    "_resolve_core_token",
    "_resolve_llm_api_key",
    "_run_async",
    "_should_enable_watchdog",
    "_try_skip_same_url_prenav",
    "main",
    "run_cli",
]
