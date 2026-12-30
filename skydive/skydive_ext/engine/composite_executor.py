"""CompositeMobileExecutor bridging DeviceBackend + AppToolkitRegistry with generation & alert safety."""

from __future__ import annotations

import asyncio
import inspect
import time
from collections.abc import Callable
from typing import Any

from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

from skydive_ext.devices.protocol import (
    DeviceBackend,
    DeviceFrame,
    SystemAlertAware,
    extract_frame_target_meta,
)
from skydive_ext.devices.settle import MotionGate, resolve_settle_options, wait_for_settled_frame
from skydive_ext.tools.protocol import AppToolkit, ToolResult

from ._runtime_alerts import ExtActionResult, consume_pending_alert_note, format_system_alert_note
from .credentials import DEFAULT_TOOL_TIMEOUT_S, mask_secret_args, mask_secrets
from .parser_ext import _URL_PLACEHOLDER_RE, resolve_url_placeholder

_INTER_TAP_SPACING_S = 0.16
_BUILTIN_ALERT_TOOLS = frozenset({"inspect_system_alert", "dismiss_system_alert"})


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
    device: DeviceBackend,
    action_verb: str,
    prev_frame: ScreenFrame | None,
    *,
    is_video_feed: bool = False,
) -> ScreenFrame | None:
    ref = prev_frame if (isinstance(prev_frame, DeviceFrame) and _has_valid_rgb(prev_frame)) else device.get_latest_frame()
    if ref is None:
        return device.get_latest_frame()
    opts = resolve_settle_options(action_verb, is_video_feed=is_video_feed, platform=device.platform)
    return (await wait_for_settled_frame(device, MotionGate(), ref, opts)).frame


class CompositeMobileExecutor:
    """Routes GUI actions, generation checks, alert tools, and RemoteHttpToolkit calls."""

    def __init__(
        self,
        device: DeviceBackend,
        *,
        registry: Any | None = None,
        toolkit: AppToolkit | None = None,
        target_package: str = "",
        coord_space: str = "pixel",
        global_urls: dict[str, str] | None = None,
        tool_timeout_s: float = DEFAULT_TOOL_TIMEOUT_S,
        inter_tap_spacing_s: float = _INTER_TAP_SPACING_S,
        settle_after_action: bool = True,
        on_tool_event: Callable[..., Any] | None = None,
        tool_arg_enricher: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None,
    ) -> None:
        self.device = device
        self.registry = registry
        self.toolkit = toolkit
        self.target_package = target_package
        self.coord_space = coord_space
        self.global_urls = dict(global_urls or {})
        self.tool_timeout_s = tool_timeout_s
        self.inter_tap_spacing_s = inter_tap_spacing_s
        self.settle_after_action = settle_after_action
        self._on_tool_event = on_tool_event
        self._tool_arg_enricher = tool_arg_enricher
        self._last_tap_at = 0.0
        self.has_write_action = False
        self.last_settled_frame: ScreenFrame | None = None
        self.last_action_is_video_feed = False
        self.last_action_feedback = ""

    def reset_stage_state(self) -> None:
        self.last_settled_frame = None
        self.last_action_is_video_feed = False
        self.last_action_feedback = ""

    def _resolve_toolkit_and_spec(self, tool_name: str) -> tuple[AppToolkit | None, Any | None]:
        if self.toolkit is not None:
            for spec in self.toolkit.list_tools():
                if spec.name == tool_name:
                    return self.toolkit, spec
        if self.registry is not None and callable(fn := getattr(self.registry, "find_tool", None)):
            hit = fn(tool_name)
            if hit is not None:
                return hit
        if self.toolkit is not None:
            return self.toolkit, None
        if self.registry is not None and callable(res := getattr(self.registry, "resolve", None)):
            tk = res(package_name=self.target_package)
            return tk, None
        return None, None

    def _check_generation(self, frame: ScreenFrame | None, expected_target_generation: int | None) -> str | None:
        cur_gen = getattr(self.device, "active_target_generation", None)
        if not isinstance(cur_gen, int) or isinstance(cur_gen, bool):
            return None
        target_gen = expected_target_generation
        if target_gen is None and frame is not None:
            fg, _ = extract_frame_target_meta(frame)
            target_gen = fg
        if target_gen is not None and target_gen != cur_gen:
            return "STALE_TARGET_GENERATION"
        return None

    def _capture_observed_alert(self) -> None:
        if note := consume_pending_alert_note(self):
            self.last_action_feedback = note

    async def _call_toolkit_tool(
        self,
        cmd: ActionCommand,
        tool_name: str,
        params: dict[str, Any],
        *,
        t0: float,
    ) -> ExtActionResult:
        tk, spec = self._resolve_toolkit_and_spec(tool_name)
        if tk is None:
            return ExtActionResult(cmd, False, f"No toolkit registered for tool: {tool_name}", (time.perf_counter() - t0) * 1000.0)
        enriched = self._tool_arg_enricher(tool_name, params) if self._tool_arg_enricher is not None else dict(params)
        is_ro = bool(spec.read_only) if spec is not None else False
        if not is_ro:
            # Latch BEFORE dispatch so even timeouts prevent blind retry.
            self.has_write_action = True
        timeout_s = ((int(spec.timeout_ms) / 1000.0) + 5.0) if (spec is not None and hasattr(spec, "timeout_ms")) else self.tool_timeout_s
        try:
            res: ToolResult = await asyncio.wait_for(tk.call(tool_name, enriched, self.device), timeout=timeout_s)
        except TimeoutError:
            unk = not bool(spec is not None and (spec.read_only or spec.idempotent))
            return ExtActionResult(
                cmd,
                False,
                "outcome_unknown" if unk else "TOOL_TIMEOUT",
                (time.perf_counter() - t0) * 1000.0,
                fatal=unk,
                outcome_unknown=unk,
            )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if getattr(tk, "has_write_action", False):
            self.has_write_action = True
        if self._on_tool_event is not None:
            ev = self._on_tool_event(
                toolkit=tk.app_id,
                tool_name=tool_name,
                args=mask_secret_args(enriched),
                result=res,
                elapsed_ms=elapsed_ms,
            )
            if inspect.isawaitable(ev):
                await ev
        self.last_action_feedback = mask_secrets(res.summary or "")
        return ExtActionResult(
            cmd,
            res.ok,
            None if res.ok else (res.error or res.summary),
            elapsed_ms,
            fatal=res.fatal,
            outcome_unknown=bool(getattr(res, "outcome_unknown", False)),
            meta=dict(res.data) if res.data else {},
        )

    async def execute(
        self,
        cmd: ActionCommand,
        frame: ScreenFrame | None = None,
        *,
        expected_target_generation: int | None = None,
    ) -> ActionResult:
        t0 = time.perf_counter()
        verb = cmd.verb.strip().lower()
        args = cmd.args or {}
        if verb in ("done", "unreachable", "fail", "noop", "say", "escalate"):
            return ExtActionResult(cmd, True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        if verb == "wait":
            await asyncio.sleep(max(0, min(5000, int(args.get("ms", 300)))) / 1000.0)
            self.last_settled_frame = self.device.get_latest_frame()
            return ExtActionResult(cmd, True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

        if verb == "app_tool":
            tool_name = str(args.get("name") or "").strip()
            params = dict(args.get("params") or {})
            if tool_name in _BUILTIN_ALERT_TOOLS and isinstance(self.device, SystemAlertAware):
                if tool_name == "inspect_system_alert":
                    obs = await self.device.inspect_system_alert(reason=str(params.get("reason") or "model"))
                else:
                    obs = await self.device.dismiss_system_alert(
                        button=params.get("button"),
                        expected_alert_text=params.get("expected_alert_text"),
                        reason=str(params.get("reason") or "model"),
                    )
                self.last_action_feedback = format_system_alert_note(obs)
                return ExtActionResult(cmd, True, elapsed_ms=(time.perf_counter() - t0) * 1000.0, meta=obs)
            # When device is NOT SystemAlertAware (e.g., OspDeviceBackend), alert tools forward straight to RemoteHttpToolkit.
            return await self._call_toolkit_tool(cmd, tool_name, params, t0=t0)

        if (stale := self._check_generation(frame, expected_target_generation)) is not None:
            return ExtActionResult(cmd, False, stale, (time.perf_counter() - t0) * 1000.0, meta={"errorCode": stale})

        if verb == "open_url":
            raw_url = str(args.get("text") or "").strip()
            if _URL_PLACEHOLDER_RE.fullmatch(raw_url):
                resolved = resolve_url_placeholder(raw_url, self.global_urls)
                if resolved is None:
                    return ExtActionResult(cmd, False, f"Unregistered URL placeholder: {raw_url}", (time.perf_counter() - t0) * 1000.0)
                raw_url = resolved
            tk, _ = self._resolve_toolkit_and_spec("navigate")
            if tk is not None:
                return await self._call_toolkit_tool(cmd, "navigate", {"url": raw_url}, t0=t0)
            ctrl = await self.device.open_app(self.target_package, restart=False, schema=raw_url)
            self._capture_observed_alert()
            return ExtActionResult(cmd, ctrl.ok, ctrl.error, (time.perf_counter() - t0) * 1000.0, meta=dict(ctrl.raw))

        ref_frame = frame or self.device.get_latest_frame()
        if verb in ("click", "tap", "long_press"):
            gap = time.monotonic() - self._last_tap_at
            if gap < self.inter_tap_spacing_s:
                await asyncio.sleep(self.inter_tap_spacing_s - gap)
            nx, ny = _to_norm(float(args["x"]), float(args["y"]), ref_frame, self.coord_space)
            hold = int(args.get("duration_ms", 650)) if verb == "long_press" else int(args.get("hold_ms", 80))
            ctrl = await self.device.tap(nx, ny, hold_ms=hold)
            self._last_tap_at = time.monotonic()
        else:
            res = await self.device.execute(cmd, ref_frame)
            self._capture_observed_alert()
            if self.settle_after_action and res.ok:
                self.last_settled_frame = await _try_wait_settled(self.device, verb, ref_frame)
            if isinstance(res, ExtActionResult):
                return res
            return ExtActionResult(cmd, res.ok, res.error, res.elapsed_ms)

        self._capture_observed_alert()
        outcome_unknown = bool(ctrl.raw.get("outcome_unknown"))
        if self.settle_after_action and ctrl.ok:
            self.last_settled_frame = await _try_wait_settled(self.device, verb, ref_frame)
        return ExtActionResult(
            cmd,
            ctrl.ok,
            ctrl.error,
            (time.perf_counter() - t0) * 1000.0,
            fatal=outcome_unknown,
            outcome_unknown=outcome_unknown,
            meta=dict(ctrl.raw),
        )
