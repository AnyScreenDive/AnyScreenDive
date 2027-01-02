"""CompositeMobileExecutor bridging DeviceBackend + AppToolkitRegistry for MiniSkydive."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

from skydive_ext.devices.protocol import (
    DeviceBackend,
    ForegroundAppAware,
    ForegroundTracker,
    SystemAlertAware,
    extract_frame_target_meta,
)
from skydive_ext.devices.settle import compute_proportional_scroll_span
from skydive_ext.tools.protocol import AppToolkit, ToolResult, ToolSpec, tool_accepts_screen_size
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

from ._runtime_alerts import ExtActionResult, format_app_tool_observation, format_system_alert_note
from .credentials import DEFAULT_TOOL_TIMEOUT_S, mask_secret_args, redact_text_secrets
from .parser_ext import _URL_PLACEHOLDER_RE, resolve_url_placeholder
from .replan_policy import should_block_implicit_relaunch

_INTER_TAP_SPACING_S = 0.040
_OPEN_URL_DWELL_S = 0.850
DEFAULT_OPEN_URL_DEDUP_WINDOW_S = 6.0
DEFAULT_OPEN_URL_DEDUP_SETTLE_S = 0.8
_BUILTIN_READONLY_ALERT_TOOLS = frozenset({"inspect_system_alert"})
_BUILTIN_ALERT_TOOLS = frozenset({"inspect_system_alert", "dismiss_system_alert"})
_GUI_WRITE_VERBS = frozenset({
    "click", "tap", "double_click", "right_click", "long_press",
    "type", "clear_text", "press", "swipe", "drag",
})


def _device_uses_pointer_scroll(device: DeviceBackend) -> bool:
    """Route ``scroll`` to ``device.scroll()`` when capabilities declare ``scroll`` (or desktop fallback)."""
    caps = getattr(device, "capabilities", None)
    raw_inputs = getattr(caps, "inputs", None) if caps is not None else None
    if raw_inputs:
        inputs = {str(x).strip().lower() for x in raw_inputs}
        if "scroll" in inputs:
            return True
        if inputs == {"touch"}:
            return False
    return getattr(device, "platform", "") in ("web", "desktop", "macos")


def _resolve_target_url_tool(tk: AppToolkit | None) -> tuple[str, str] | None:
    """Resolve the plugin tool bound to ``target_url`` via ``meta_arg_bindings`` (fallback: open_url/navigate)."""
    if tk is None or not hasattr(tk, "list_tools"):
        return None
    tools = tk.list_tools()
    for spec in tools:
        for arg_name, meta_key in (getattr(spec, "meta_arg_bindings", None) or {}).items():
            if meta_key == "target_url":
                return spec.name, arg_name
    by_name = {spec.name: spec for spec in tools}
    if "open_url" in by_name:
        return "open_url", "url"
    if "navigate" in by_name:
        return "navigate", "url"
    return None


def _has_valid_rgb(frame: Any) -> bool:
    rgb = getattr(frame, "rgb", None)
    w, h = int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0)
    return rgb is not None and w > 0 and h > 0 and len(rgb) == w * h * 3


def _to_norm(x: float, y: float, frame: ScreenFrame | None, coord_space: str) -> tuple[float, float]:
    if coord_space == "normalized":
        return max(0.0, min(1.0, x / 1000.0)), max(0.0, min(1.0, y / 1000.0))
    w = max(1.0, float(frame.width if frame and frame.width > 0 else 840))
    h = max(1.0, float(frame.height if frame and frame.height > 0 else 1800))
    return max(0.0, min(1.0, x / w)), max(0.0, min(1.0, y / h))


async def _try_wait_settled(
    device: DeviceBackend, action_verb: str, prev_frame: ScreenFrame | None, *, is_video_feed: bool = False
) -> ScreenFrame | None:
    try:
        from skydive_ext.devices.protocol import DeviceFrame
        from skydive_ext.devices.settle import (
            MotionGate,
            resolve_settle_options,
            wait_for_settled_frame,
        )

        ref = prev_frame if (isinstance(prev_frame, DeviceFrame) and _has_valid_rgb(prev_frame)) else device.get_latest_frame()
        if ref is None:
            return device.get_latest_frame()
        opts = resolve_settle_options(action_verb, is_video_feed=is_video_feed, platform=device.platform)
        return (await wait_for_settled_frame(device, MotionGate(), ref, opts)).frame
    except (ImportError, TypeError):
        if action_verb in ("open_url", "relaunch"):
            await asyncio.sleep(_OPEN_URL_DWELL_S)
        elif action_verb in ("type", "clear_text"):
            await asyncio.sleep(0.42)
        return device.get_latest_frame()


class CompositeMobileExecutor:
    """ActionExecutor routing GUI, open_url, relaunch, and app_tool commands."""

    def __init__(
        self, device: DeviceBackend, *, registry: Any | None = None, toolkit: AppToolkit | None = None,
        target_package: str = "", coord_space: str = "pixel", global_urls: dict[str, str] | None = None,
        tool_timeout_s: float = DEFAULT_TOOL_TIMEOUT_S, inter_tap_spacing_s: float = _INTER_TAP_SPACING_S,
        settle_after_action: bool = True, on_tool_event: Any | None = None,
        tool_arg_enricher: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None,
        open_url_dedup_window_s: float = DEFAULT_OPEN_URL_DEDUP_WINDOW_S,
        open_url_dedup_settle_s: float = DEFAULT_OPEN_URL_DEDUP_SETTLE_S,
        has_write_action: bool | None = None,
        entry_package: str | None = None,
        foreground_tracker: ForegroundTracker | None = None,
        involved_apps: Sequence[str] | None = None,
    ) -> None:
        self.device, self.registry, self.toolkit = device, registry, toolkit
        self.target_package, self.coord_space, self.global_urls = target_package, coord_space, dict(global_urls or {})
        self.entry_package = str(target_package if entry_package is None else entry_package).strip()
        self.foreground_tracker = foreground_tracker if foreground_tracker is not None else ForegroundTracker()
        self.involved_apps: tuple[str, ...] | None = tuple(involved_apps) if involved_apps is not None else None
        self.tool_timeout_s, self.inter_tap_spacing_s, self.settle_after_action = tool_timeout_s, inter_tap_spacing_s, settle_after_action
        self._on_tool_event, self._tool_arg_enricher = on_tool_event, tool_arg_enricher
        self.open_url_dedup_window_s = max(0.0, float(open_url_dedup_window_s))
        self.open_url_dedup_settle_s = max(0.0, float(open_url_dedup_settle_s))
        self._last_tap_at, self._stage_opened_urls = 0.0, {}
        # ``None`` preserves conservative legacy tracking for callers that do not declare task mode.
        self.task_has_write_action = has_write_action
        self.has_write_action = False
        self.attempted_write_tools: list[str] = []
        self.last_settled_frame: ScreenFrame | None = None
        self.last_action_is_video_feed, self.last_action_feedback = False, ""
        self.last_foreground_change = ""
        self.observation_frame: ScreenFrame | None = None
        self.last_action_completed_mono, self.last_action_completed_wall = 0.0, 0.0

    def _reset_device_scroll_state(self) -> None:
        if hasattr(self.device, "last_scroll_feedback"):
            with contextlib.suppress(Exception):
                self.device.last_scroll_feedback = ""
        if hasattr(self.device, "last_scroll_moved"):
            with contextlib.suppress(Exception):
                self.device.last_scroll_moved = True

    def reset_stage_state(self) -> None:
        self.last_settled_frame, self.last_action_is_video_feed, self.last_action_feedback = None, False, ""
        self.last_foreground_change = ""
        self.last_action_completed_mono, self.last_action_completed_wall = 0.0, 0.0
        self._stage_opened_urls.clear()
        self._reset_device_scroll_state()

    def _observe_foreground(self, package_name: str | None) -> str:
        note = self.foreground_tracker.observe(package_name)
        if note:
            self.last_foreground_change = note
        return note

    def _current_foreground_package(self) -> str:
        if isinstance(self.device, ForegroundAppAware):
            with contextlib.suppress(Exception):
                fg = self.device.get_foreground_app()
                if isinstance(fg, Mapping) and (pkg := str(fg.get("packageName") or "").strip()):
                    self._observe_foreground(pkg)
                    return pkg
        return self.foreground_tracker.current_package

    def prompt_instructions(self) -> str:
        if self.registry is not None and callable(fn := getattr(self.registry, "prompt_instructions", None)):
            with contextlib.suppress(TypeError):
                return str(
                    fn(
                        involved_apps=self.involved_apps,
                        entry_package=self.entry_package or self.target_package,
                        foreground_package=self._current_foreground_package(),
                    )
                )
            return str(fn())
        return self.toolkit.prompt_instructions() if self.toolkit is not None else ""

    def _record_write_action(self, name: str) -> None:
        self.has_write_action = True
        clean = str(name or "").strip()
        if clean and clean not in self.attempted_write_tools:
            self.attempted_write_tools.append(clean)

    def _tracks_gui_writes(self) -> bool:
        return self.task_has_write_action is not False

    def _resolve_canonical_url(self, raw_url: str) -> str | None:
        if not (cleaned := (raw_url or "").strip()):
            return None
        return (
            resolve_url_placeholder(cleaned, self.global_urls)
            if (self.global_urls or _URL_PLACEHOLDER_RE.match(cleaned.strip('"').strip("'")))
            else cleaned
        )

    def _is_recent_stage_open_url(self, url: str) -> bool:
        return bool(self.open_url_dedup_window_s > 0 and url and (t := self._stage_opened_urls.get(url)) is not None and (time.monotonic() - t) <= self.open_url_dedup_window_s)

    def _active_toolkit(self, tool_name: str = "", args: dict[str, Any] | None = None) -> AppToolkit | None:
        if self.registry is not None:
            exp_app = str((args or {}).get("app") or "").strip() or None
            exp_pkg = str((args or {}).get("package") or "").strip() or None
            fg_pkg = self._current_foreground_package() or None
            entry_pkg = (self.entry_package or self.target_package).strip() or None
            if callable(focus_fn := getattr(self.registry, "resolve_for_focus", None)):
                hit = focus_fn(
                    explicit_app=exp_app,
                    explicit_package=exp_pkg,
                    foreground_package=fg_pkg,
                    entry_package=entry_pkg,
                    tool_name=tool_name or None,
                    fallback_toolkit=self.toolkit,
                )
                if hit is not None:
                    return hit
            elif hasattr(self.registry, "resolve"):
                for cand_app, cand_pkg in (
                    (exp_app, exp_pkg),
                    (None, fg_pkg),
                    (None, entry_pkg),
                    (entry_pkg, None),
                ):
                    if (cand_app or cand_pkg) and (hit := self.registry.resolve(app_id=cand_app, package_name=cand_pkg)) is not None:
                        return hit
            elif (
                hasattr(self.registry, "for_package")
                and (pkg := exp_pkg or fg_pkg or entry_pkg)
                and (hit := self.registry.for_package(pkg)) is not None
            ):
                return hit
        return self.toolkit

    async def _call_builtin_alert_tool(self, name: str, args: dict[str, Any]) -> ToolResult:
        timeout_s = float(args.get("timeout_s") or 5.0)
        reason = str(args.get("reason") or "model")
        if name == "inspect_system_alert":
            fn = getattr(self.device, "inspect_system_alert", None)
            if not callable(fn):
                return ToolResult(ok=True, summary="no system alert present", data={"status": "no_alert", "present": False, "alert_text": "", "buttons": []})
            data = await asyncio.wait_for(fn(reason=reason, timeout_s=timeout_s), timeout=min(self.tool_timeout_s, 15.0))
            note = format_system_alert_note(data) if isinstance(data, dict) and data.get("present") else ""
            if note:
                self.last_action_feedback = note
            return ToolResult(ok=True, summary=note or "no system alert present", data=data if isinstance(data, dict) else {})
        fn = getattr(self.device, "dismiss_system_alert", None)
        if not callable(fn):
            return ToolResult(ok=True, summary="dismiss_system_alert status=no_alert", data={"status": "no_alert", "alert_text": "", "buttons": [], "clicked_button": ""})
        try:
            data = await asyncio.wait_for(
                fn(
                    button=(str(args["button"]) if args.get("button") is not None else None),
                    expected_alert_text=(str(args["expected_alert_text"]) if args.get("expected_alert_text") is not None else None),
                    reason=reason, timeout_s=timeout_s,
                ),
                timeout=min(self.tool_timeout_s, max(10.0, timeout_s * 3.0)),
            )
        except TimeoutError:
            return ToolResult(ok=False, summary="dismiss_system_alert timeout (outcome_unknown)", error="outcome_unknown", data={"status": "outcome_unknown", "timeout": True}, fatal=True)
        d = data if isinstance(data, dict) else {"status": "unknown"}
        status = str(d.get("status") or "unknown")
        ok = status in ("dismissed", "no_alert")
        parts = [f"dismiss_system_alert status={status}"]
        if cb := str(d.get("clicked_button") or "").strip():
            parts.append(f'button="{cb}"')
        if at := str(d.get("alert_text") or "").strip():
            parts.append(f'alert="{at[:120]}"')
        summary = " ".join(parts)
        return ToolResult(ok=ok, summary=summary, data=d, error=None if ok else str(d.get("error") or status))

    async def call_app_tool(
        self, tool_name: str, args: dict[str, Any], frame: ScreenFrame | None = None, *, navigation: bool = False
    ) -> ToolResult:
        tkey = (tool_name or "").strip().lower()
        safe_args = mask_secret_args({k: v for k, v in args.items() if not k.startswith("_")})
        # Forward alert tools to RemoteHttpToolkit when the device is not SystemAlertAware (e.g. OspDeviceBackend).
        if tkey in _BUILTIN_ALERT_TOOLS and isinstance(self.device, SystemAlertAware):
            t0, tk_id = time.perf_counter(), "device"
            try:
                res = await self._call_builtin_alert_tool(tkey, args)
            except TimeoutError:
                res = (
                    ToolResult(ok=False, summary="tool timeout", error="timeout")
                    if tkey in _BUILTIN_READONLY_ALERT_TOOLS
                    else ToolResult(ok=False, summary="tool timeout (outcome_unknown)", error="outcome_unknown", data={"status": "outcome_unknown", "timeout": True}, fatal=True)
                )
            except Exception as exc:
                res = ToolResult(ok=False, summary="tool error", error=redact_text_secrets(str(exc)))
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
        else:
            tk = self._active_toolkit(tool_name, args)
            if tk is None:
                res, elapsed_ms, tk_id = ToolResult(ok=False, summary="no toolkit registered", error=f"no_toolkit_for:{tool_name}"), 0.0, "none"
            else:
                specs = tk.list_tools() if hasattr(tk, "list_tools") else ()
                spec = next((s for s in specs if s.name == tool_name), None)
                is_ro = bool(spec.read_only) if spec is not None and hasattr(spec, "read_only") else False
                if spec is not None and getattr(spec, "write_action", None) is not None:
                    is_write = bool(spec.write_action)
                else:
                    is_write = (not is_ro) and not navigation
                eff_timeout = ((int(spec.timeout_ms) / 1000.0) + 5.0) if (spec is not None and getattr(spec, "timeout_ms", None) is not None) else self.tool_timeout_s
                t0, tk_id = time.perf_counter(), tk.app_id
                eff_frame = frame or self.observation_frame
                try:
                    if isinstance(tk, RemoteHttpToolkit) and tool_accepts_screen_size(
                        spec if isinstance(spec, ToolSpec) else None, tool_name
                    ):
                        if self.coord_space == "normalized":
                            call = tk.call(tool_name, args, self.device, screen_size=(1000, 1000))
                        elif eff_frame is not None and eff_frame.width > 0 and eff_frame.height > 0:
                            call = tk.call(tool_name, args, self.device, screen_size=(eff_frame.width, eff_frame.height))
                        else:
                            call = tk.call(tool_name, args, self.device)
                    else:
                        call = tk.call(tool_name, args, self.device)
                    res = await asyncio.wait_for(call, timeout=eff_timeout)
                except TimeoutError:
                    is_idemp = bool(spec.idempotent) if spec is not None and hasattr(spec, "idempotent") else False
                    res = (
                        ToolResult(ok=False, summary="tool timeout", error="timeout")
                        if (is_ro or is_idemp)
                        else ToolResult(ok=False, summary="tool timeout (outcome_unknown)", error="outcome_unknown", data={"status": "outcome_unknown", "timeout": True}, fatal=True)
                    )
                except Exception as exc:
                    res = ToolResult(ok=False, summary="tool error", error=redact_text_secrets(str(exc)))
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                for name in getattr(tk, "attempted_write_tools", ()) or ():
                    self._record_write_action(str(name))
                if is_write and (res.ok or res.outcome_unknown):
                    self._record_write_action(tool_name)
                if getattr(tk, "has_write_action", False):
                    self.has_write_action = True
                if res.ok and tool_name == "open_app":
                    opened_pkg = str(args.get("packageName") or args.get("package") or "").strip()
                    if opened_pkg:
                        self._observe_foreground(opened_pkg)
                    if not self.target_package and self.device.platform == "android":
                        from .session_helpers import extract_resumable_android_package

                        if inferred := extract_resumable_android_package(args):
                            self.target_package = inferred
                self._current_foreground_package()
        if self._on_tool_event is not None:
            with contextlib.suppress(Exception):
                self._on_tool_event(toolkit=tk_id, tool_name=tool_name, args=safe_args, result=res, elapsed_ms=elapsed_ms)
        return res

    def _snapshot_pre_action(self, fallback_frame: ScreenFrame | None) -> tuple[ScreenFrame | None, bool]:
        pre_rgb = self.device.get_latest_frame()
        ref, is_video = (pre_rgb if _has_valid_rgb(pre_rgb) else fallback_frame), False
        if _has_valid_rgb(pre_rgb) and callable(get_ago := getattr(self.device, "get_frame_ago", None)):
            with contextlib.suppress(Exception):
                prev_ago = get_ago(120)
                if prev_ago is not None and prev_ago is not pre_rgb and _has_valid_rgb(prev_ago):
                    from skydive_ext.devices.protocol import DeviceFrame
                    from skydive_ext.devices.settle import MotionGate

                    if isinstance(pre_rgb, DeviceFrame) and isinstance(prev_ago, DeviceFrame):
                        is_video = MotionGate().is_video_feed(prev_ago, pre_rgb)
        self.last_action_is_video_feed = is_video
        return ref, is_video

    async def _finish(
        self, cmd: ActionCommand, t0: float, verb: str, pre_ref: ScreenFrame | None, is_video: bool,
        ok: bool, error: str | None = None, *, settle: bool = True, action_mono: float | None = None,
        fatal: bool = False, outcome_unknown: bool = False, meta: dict[str, Any] | None = None,
        control: Any | None = None,
    ) -> ActionResult:
        completed_mono = time.monotonic()
        self.last_action_completed_mono, self.last_action_completed_wall = completed_mono, time.time()
        eff_meta = dict(meta or {})
        if not ok and control is not None and isinstance(raw := getattr(control, "raw", None), dict) and raw:
            details = raw.get("error_details") if isinstance(raw.get("error_details"), dict) else {
                k: raw[k] for k in ("errorCode", "message", "httpStatus", "retryable", "outcomeUnknown", "outcome_unknown") if k in raw
            }
            if details:
                eff_meta["error_details"] = dict(details)
            if (
                str(error or "").strip().lower() == "outcome_unknown"
                or raw.get("outcome_unknown") is True
                or raw.get("outcomeUnknown") is True
                or (details and (details.get("outcome_unknown") is True or details.get("outcomeUnknown") is True))
            ):
                outcome_unknown = True
                fatal = True
                eff_meta.setdefault("outcome_unknown", True)
                eff_meta.setdefault("fatal", True)
        if ok and verb in _GUI_WRITE_VERBS and self._tracks_gui_writes():
            self._record_write_action(verb)
        if self.settle_after_action and settle and error not in ("STALE_TARGET_GENERATION", "stale_target_generation") and not outcome_unknown and not fatal:
            self.last_settled_frame = await _try_wait_settled(self.device, verb, pre_ref, is_video_feed=is_video)
            if callable(wait_net := getattr(self.device, "wait_post_action_network", None)) and (
                action_mono is not None or getattr(self.device, "platform", "") == "web"
            ):
                with contextlib.suppress(Exception):
                    if (net_frame := await wait_net(completed_mono)) is not None:
                        self.last_settled_frame = net_frame
        if not self.last_action_feedback and callable(consume_obs := getattr(self.device, "consume_observed_alert", None)):
            with contextlib.suppress(Exception):
                if obs_note := format_system_alert_note(consume_obs()):
                    self.last_action_feedback = obs_note
        self._current_foreground_package()
        elapsed = (time.perf_counter() - t0) * 1000.0
        if fatal or outcome_unknown or eff_meta:
            return ExtActionResult(command=cmd, ok=ok, error=error, elapsed_ms=elapsed, fatal=fatal, outcome_unknown=outcome_unknown, meta=eff_meta)
        return ActionResult(command=cmd, ok=ok, error=error, elapsed_ms=elapsed)

    def _capture_web_click_feedback(self) -> None:
        if self.device.platform == "web" and (fb := str(getattr(self.device, "last_click_feedback", "") or "").strip()):
            self.last_action_feedback = fb

    async def _dedup_open_url(self, cmd: ActionCommand, t0: float) -> ActionResult:
        if self.open_url_dedup_settle_s > 0:
            await asyncio.sleep(self.open_url_dedup_settle_s)
        self.last_settled_frame = self.device.get_latest_frame()
        return ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    def _is_readonly_tool(self, tool_name: str, args: dict[str, Any] | None = None) -> bool:
        tkey = (tool_name or "").strip().lower()
        if tkey in _BUILTIN_READONLY_ALERT_TOOLS and isinstance(self.device, SystemAlertAware):
            return True
        tk = self._active_toolkit(tool_name, args)
        if tk is None:
            return False
        if callable(ro_fn := getattr(tk, "is_read_only_tool", None)):
            with contextlib.suppress(Exception):
                if ro_fn(tool_name) is True:
                    return True
        if hasattr(tk, "list_tools"):
            with contextlib.suppress(Exception):
                spec = next((s for s in tk.list_tools() if s.name == tool_name), None)
                if spec is not None and hasattr(spec, "read_only"):
                    return bool(spec.read_only)
        return False

    async def _execute_app_tool(self, cmd: ActionCommand, frame: ScreenFrame | None, t0: float) -> ActionResult:
        from skydive_ext.extensions import get_active_extension, maybe_await

        ch = get_active_extension().composite_action_hooks
        tool_name, params = str(cmd.args.get("name") or ""), dict(cmd.args.get("params") or {})
        if ch is not None and ch.normalize_app_tool_params is not None:
            params = ch.normalize_app_tool_params(tool_name, params, frame, self.coord_space)
        if self._tool_arg_enricher is not None:
            with contextlib.suppress(Exception):
                params = self._tool_arg_enricher(tool_name, params)
        target_url_tool = _resolve_target_url_tool(self._active_toolkit(tool_name, params))
        is_reload = bool(params.get("reload") is True)
        url_tool_norm = target_url_tool[0].strip().lower() if target_url_tool is not None else ""
        url_arg_name = target_url_tool[1] if target_url_tool is not None else "url"
        init_key = tool_name.strip().lower()
        is_url_tool = init_key == "open_url" or (bool(url_tool_norm) and init_key == url_tool_norm)
        if is_url_tool and not is_reload:
            raw_u = str(params.get(url_arg_name) or params.get("url") or "")
            resolved_u = self._resolve_canonical_url(raw_u)
            if raw_u.strip() and not resolved_u:
                return ActionResult(command=cmd, ok=False, error="url_not_registered", elapsed_ms=(time.perf_counter() - t0) * 1000.0)
            if resolved_u and self._is_recent_stage_open_url(resolved_u):
                return await self._dedup_open_url(cmd, t0)
            if resolved_u:
                params[url_arg_name if init_key == url_tool_norm and url_tool_norm else "url"] = resolved_u
            if init_key == "open_url" and target_url_tool is not None:
                bound_name, bound_arg = target_url_tool
                if bound_name != tool_name:
                    tool_name = bound_name
                    if bound_arg != "url" and "url" in params:
                        params[bound_arg] = params.pop("url")
                    if self._tool_arg_enricher is not None:
                        with contextlib.suppress(Exception):
                            params = self._tool_arg_enricher(tool_name, params)
        is_ro = self._is_readonly_tool(tool_name, params)
        pre_ref, is_video = self._snapshot_pre_action(frame) if not is_ro else (frame, False)
        act_mono = time.monotonic()
        tr = await self.call_app_tool(tool_name, params, frame)
        tkey = tool_name.strip().lower()
        is_nav_done = (tkey == "open_url" or (bool(url_tool_norm) and tkey == url_tool_norm)) and not is_reload
        if tr.ok and is_nav_done and (opened := self._resolve_canonical_url(str(params.get(url_arg_name) or params.get("url") or ""))):
            self._stage_opened_urls[opened] = time.monotonic()
        if (self.device.platform == "web" or tkey in _BUILTIN_ALERT_TOOLS) and (tr.summary or tr.data):
            self.last_action_feedback = format_app_tool_observation(tr.summary, tr.data)
        if hint := str(getattr(tr, "hint", "") or "").strip():
            hint_note = f"hint: {hint}"
            self.last_action_feedback = f"{self.last_action_feedback} | {hint_note}" if self.last_action_feedback else hint_note
        is_unk = (tr.error == "outcome_unknown") or (isinstance(tr.data, dict) and tr.data.get("status") == "outcome_unknown")
        is_fat = bool(tr.fatal or is_unk)
        err = "outcome_unknown" if is_unk else (None if tr.ok else (tr.error or tr.summary or "app_tool_failed"))
        meta: dict[str, Any] = {}
        if is_fat:
            meta.update({"fatal": True, "outcome_unknown": is_unk})
        if is_ro:
            meta["read_only"] = True
        res = await self._finish(
            cmd, t0, "app_tool", pre_ref, is_video, tr.ok, err, settle=(not is_ro),
            fatal=is_fat, outcome_unknown=is_unk, meta=meta or None,
        )
        if ch is not None and ch.after_app_tool is not None:
            await maybe_await(ch.after_app_tool(self, tool_name, res, act_mono))
        return res

    def _is_stale_target_gen(self, expected_gen: int | None) -> bool:
        if expected_gen is None:
            return False
        if callable(chk := getattr(self.device, "check_target_generation", None)):
            return bool(chk(expected_gen))
        act = getattr(self.device, "active_target_generation", None)
        return act is not None and int(act) != int(expected_gen)

    async def execute(
        self, cmd: ActionCommand, frame: ScreenFrame | None = None, expected_target_generation: int | None = None
    ) -> ActionResult:
        from skydive_ext.extensions import get_active_extension

        if frame is not None:
            self.observation_frame = frame
        res = await self._execute_inner(cmd, frame, expected_target_generation)
        ch = get_active_extension().composite_action_hooks
        if ch is not None and ch.normalize_action_result is not None:
            return ch.normalize_action_result(res)
        return res

    async def _execute_inner(
        self, cmd: ActionCommand, frame: ScreenFrame | None = None, expected_target_generation: int | None = None
    ) -> ActionResult:
        t0, self.last_action_feedback, self.last_foreground_change = time.perf_counter(), "", ""
        self._reset_device_scroll_state()
        verb, args = cmd.verb.lower(), cmd.args
        if verb in ("done", "noop", "say", "escalate"):
            return ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        if verb == "app_tool":
            return await self._execute_app_tool(cmd, frame, t0)
        if verb == "open_url":
            if args.get("rejected"):
                return ActionResult(command=cmd, ok=False, error=str(args["rejected"]), elapsed_ms=(time.perf_counter() - t0) * 1000.0)
            if not (resolved := self._resolve_canonical_url(str(args.get("text") or ""))):
                return ActionResult(command=cmd, ok=False, error="url_not_registered", elapsed_ms=(time.perf_counter() - t0) * 1000.0)
            if self._is_recent_stage_open_url(resolved):
                return await self._dedup_open_url(cmd, t0)
            pre_ref, is_video = self._snapshot_pre_action(frame)
            res = await self._execute_open_url(resolved, pre_ref, is_video_feed=is_video)
            if res.ok:
                self._stage_opened_urls[resolved] = time.monotonic()
            elapsed = (time.perf_counter() - t0) * 1000.0
            if isinstance(res, ExtActionResult):
                return ExtActionResult(command=cmd, ok=res.ok, error=res.error, elapsed_ms=elapsed, fatal=res.fatal, outcome_unknown=res.outcome_unknown, meta=dict(res.meta))
            return ActionResult(command=cmd, ok=res.ok, error=res.error, elapsed_ms=elapsed)
        if verb == "relaunch":
            if not (pkg := str(args.get("package") or self.target_package or self.entry_package)):
                return ActionResult(command=cmd, ok=False, error="missing_package")
            raw_cmd = (cmd.raw or "").strip()
            raw_parts = raw_cmd.split(None, 1)
            explicit_pkg = (
                (len(raw_parts) > 1 and bool(raw_parts[1].strip()))
                if raw_cmd.lower().startswith("relaunch")
                else bool(str(args.get("package") or "").strip())
            )
            fg_pkg = self._current_foreground_package()
            if should_block_implicit_relaunch(pkg, fg_pkg, explicit_package=explicit_pkg):
                return ActionResult(
                    command=cmd,
                    ok=False,
                    error=f"anti_yank_back: foreground is {fg_pkg}, refusing implicit relaunch of {pkg}",
                    elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                )
            pre_ref, is_video = self._snapshot_pre_action(frame)
            ctrl = await self.device.open_app(pkg, restart=True, schema=None)
            if ctrl.ok:
                self._observe_foreground(pkg)
            await asyncio.sleep(_OPEN_URL_DWELL_S)
            if not self.device.control_connected and hasattr(self.device, "reconnect_control") and inspect.isawaitable(rc_res := self.device.reconnect_control()):  # type: ignore[attr-defined]
                await rc_res
            return await self._finish(cmd, t0, "relaunch", pre_ref, is_video, ctrl.ok, ctrl.error, control=ctrl)

        exp_gen = expected_target_generation if expected_target_generation is not None else extract_frame_target_meta(frame)[0]
        if self._is_stale_target_gen(exp_gen):
            return ActionResult(command=cmd, ok=False, error="STALE_TARGET_GENERATION", elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        guard_fn = getattr(self.device, "target_generation_guard", None)
        with (guard_fn(exp_gen) if callable(guard_fn) else contextlib.nullcontext()):
            pre_ref, is_video = self._snapshot_pre_action(frame)
            if verb in ("long_press", "click", "tap", "right_click", "double_click"):
                if self.inter_tap_spacing_s > 0:
                    if self._last_tap_at > 0 and (elapsed := time.monotonic() - self._last_tap_at) < self.inter_tap_spacing_s:
                        await asyncio.sleep(self.inter_tap_spacing_s - elapsed)
                    self._last_tap_at = time.monotonic()
                nx, ny = _to_norm(float(args["x"]), float(args["y"]), frame, self.coord_space)
                is_ios_hm = self.device.platform in ("ios", "harmony")
                if verb == "double_click":
                    action_mono, h_ms = time.monotonic(), 65 if is_ios_hm else 40
                    r1 = await self.device.tap(nx, ny, hold_ms=h_ms)
                    if r1.error in ("STALE_TARGET_GENERATION", "stale_target_generation"):
                        return ActionResult(command=cmd, ok=False, error="STALE_TARGET_GENERATION", elapsed_ms=(time.perf_counter() - t0) * 1000.0)
                    r1_raw = r1.raw if isinstance(getattr(r1, "raw", None), dict) else {}
                    r1_unk = (not r1.ok) and (
                        str(r1.error or "").strip().lower() == "outcome_unknown"
                        or r1_raw.get("outcome_unknown") is True
                        or r1_raw.get("outcomeUnknown") is True
                    )
                    if r1_unk:
                        return await self._finish(
                            cmd, t0, verb, pre_ref, is_video, False, r1.error or "outcome_unknown",
                            settle=False, action_mono=action_mono, fatal=True, outcome_unknown=True, control=r1,
                        )
                    await asyncio.sleep(0.06)
                    r2 = await self.device.tap(nx, ny, hold_ms=h_ms)
                    ok, err = (r1.ok and r2.ok), (None if (r1.ok and r2.ok) else (r2.error or r1.error))
                    ctrl = r2 if not r2.ok else r1
                else:
                    btn = str(args.get("button", "left")).lower()
                    is_right = verb == "right_click" or btn == "right"
                    if verb == "long_press":
                        action_mono, h_ms = None, max(250, min(3000, int(args.get("duration_ms", 650))))
                    else:
                        action_mono, h_ms = time.monotonic(), int(args.get("hold_ms", 75 if is_ios_hm else 40))
                    if is_right:
                        try:
                            ctrl = await self.device.tap(nx, ny, hold_ms=h_ms, button="right")
                        except TypeError:
                            ctrl = await self.device.tap(nx, ny, hold_ms=h_ms)
                    else:
                        ctrl = await self.device.tap(nx, ny, hold_ms=h_ms)
                    self._capture_web_click_feedback()
                    ok, err = ctrl.ok, ctrl.error
                return await self._finish(cmd, t0, verb, pre_ref, is_video, ok, err, action_mono=action_mono, control=ctrl)

            if verb in ("move", "hover") and callable(hover_fn := getattr(self.device, "hover", None)):
                nx, ny = _to_norm(float(args["x"]), float(args["y"]), frame, self.coord_space)
                ctrl = await hover_fn(nx, ny)
                self._capture_web_click_feedback()
                return await self._finish(cmd, t0, verb, pre_ref, is_video, ctrl.ok, ctrl.error, control=ctrl)

            if verb in ("swipe", "scroll", "drag") and (verb != "scroll" or not _device_uses_pointer_scroll(self.device)):
                if verb == "swipe" and args.get("normalized"):
                    nx1, ny1, nx2, ny2, dur = float(args["nx1"]), float(args["ny1"]), float(args["nx2"]), float(args["ny2"]), int(args.get("duration_ms", 220))
                elif verb == "scroll":
                    nx, ny = _to_norm(float(args["x"]), float(args["y"]), frame, self.coord_space)
                    is_px = self.coord_space == "pixel"
                    nx1, ny1, nx2, ny2 = compute_proportional_scroll_span(
                        nx, ny, float(args.get("dx", 0)), float(args.get("dy", 0)),
                        (frame.width if frame and frame.width > 0 else 840) if is_px else None,
                        (frame.height if frame and frame.height > 0 else 1800) if is_px else None,
                    )
                    dur = 220
                else:
                    nx1, ny1 = _to_norm(float(args["x1"]), float(args["y1"]), frame, self.coord_space)
                    nx2, ny2 = _to_norm(float(args["x2"]), float(args["y2"]), frame, self.coord_space)
                    dur = int(args.get("duration_ms", 220)) if verb == "swipe" else max(120, min(2000, int(args.get("duration_ms", 300))))
                if verb == "drag" and callable(drag_fn := getattr(self.device, "drag", None)):
                    ctrl = await drag_fn(nx1, ny1, nx2, ny2, duration_ms=dur)
                else:
                    ctrl = await self.device.swipe(nx1, ny1, nx2, ny2, duration_ms=dur)
                return await self._finish(cmd, t0, verb, pre_ref, is_video, ctrl.ok, ctrl.error, control=ctrl)

            if verb == "clear_text":
                ctrl = await self.device.clear_text(max(1, min(64, int(args.get("count", 24)))))
                self._capture_web_click_feedback()
                cmeta = {"dom_state_changed": True} if bool(getattr(self.device, "last_input_state_changed", False)) else None
                return await self._finish(cmd, t0, "clear_text", pre_ref, is_video, ctrl.ok, ctrl.error, control=ctrl, meta=cmeta)

            action_mono = time.monotonic()
            res, skip_settle = await self.device.execute(cmd, frame), False
            if self.device.platform == "web" and verb == "scroll":
                if scroll_fb := str(getattr(self.device, "last_scroll_feedback", "") or "").strip():
                    self.last_action_feedback = scroll_fb
                skip_settle = not bool(getattr(self.device, "last_scroll_moved", True))
            elif self.device.platform == "web" and verb in ("move", "hover", "type", "press"):
                self._capture_web_click_feedback()
            res_meta = dict(getattr(res, "meta", {}) or {})
            if verb in ("type", "press") and bool(getattr(self.device, "last_input_state_changed", False)):
                res_meta["dom_state_changed"] = True
            return await self._finish(
                res.command, t0, verb, pre_ref, is_video, res.ok, res.error, settle=not skip_settle,
                action_mono=action_mono, fatal=bool(getattr(res, "fatal", False)),
                outcome_unknown=bool(getattr(res, "outcome_unknown", False)), meta=res_meta,
            )

    async def _execute_open_url(self, url: str, prev_frame: ScreenFrame | None, *, is_video_feed: bool = False) -> ActionResult:
        cmd = ActionCommand(verb="open_url", args={"text": url}, raw=f"open_url {url}")
        tk = self._active_toolkit()
        target = _resolve_target_url_tool(tk)
        if target is None and tk is not None and not hasattr(tk, "list_tools"):
            target = ("open_url", "url")
        if target is not None:
            tool_name, arg_name = target
            tr = await self.call_app_tool(tool_name, {arg_name: url}, prev_frame, navigation=True)
            if tr.ok:
                completed_mono = time.monotonic()
                if self.settle_after_action:
                    self.last_settled_frame = await _try_wait_settled(self.device, "open_url", prev_frame, is_video_feed=is_video_feed)
                    if callable(wait_net := getattr(self.device, "wait_post_action_network", None)):
                        with contextlib.suppress(Exception):
                            if (net_frame := await wait_net(completed_mono)) is not None:
                                self.last_settled_frame = net_frame
                return ActionResult(command=cmd, ok=True)
            is_unk = (tr.error in ("outcome_unknown", "timeout")) or (isinstance(tr.data, dict) and tr.data.get("status") == "outcome_unknown")
            if is_unk or tr.fatal:
                err = "outcome_unknown" if is_unk else (tr.error or "open_url_failed")
                return ExtActionResult(command=cmd, ok=False, error=err, fatal=True, outcome_unknown=is_unk, meta={"fatal": True, "outcome_unknown": is_unk})
            if self.device.platform == "ios":
                return ActionResult(command=cmd, ok=False, error=tr.error or "ios_open_url_failed")
        ctrl = await self.device.open_app(self.entry_package or self.target_package, restart=False, schema=(None if self.device.platform == "ios" else url))
        if self.device.platform != "ios" and self.settle_after_action:
            self.last_settled_frame = await _try_wait_settled(self.device, "open_url", prev_frame, is_video_feed=is_video_feed)
        return ActionResult(command=cmd, ok=ctrl.ok, error=ctrl.error)
