"""Shared ActionCommand -> DeviceBackend dispatch helper."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

from skydive_ext.devices.keys import parse_key_combo
from skydive_ext.devices.protocol import ControlResult
from skydive_ext.devices.settle import compute_proportional_scroll_span

DIRECTION_SWIPES: dict[str, tuple[float, float, float, float]] = {
    "up": (0.50, 0.72, 0.50, 0.28),
    "down": (0.50, 0.28, 0.50, 0.72),
    "left": (0.82, 0.50, 0.18, 0.50),
    "right": (0.18, 0.50, 0.82, 0.50),
}
_NOOP_VERBS = frozenset({"noop", "done", "say", "escalate", "pen", "marker", "label", "caption", "clear"})


def map_command_coords(x: float, y: float, *, coord_space: str, frame: ScreenFrame | None) -> tuple[float, float]:
    """Convert model coordinates (``normalized`` 0..1000 or ``pixel``) to ``[0.0, 1.0]``."""
    fx, fy = float(x), float(y)
    if coord_space == "pixel" and frame is not None and frame.width > 0 and frame.height > 0:
        nx, ny = fx / float(frame.width), fy / float(frame.height)
    else:
        nx, ny = (fx, fy) if (0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0) else (fx / 1000.0, fy / 1000.0)
    return max(0.0, min(1.0, nx)), max(0.0, min(1.0, ny))


async def dispatch_mobile_action(
    backend: Any,
    cmd: ActionCommand,
    frame: ScreenFrame | None = None,
    *,
    coord_space: str = "normalized",
    default_package: str = "",
) -> ActionResult:
    """Execute a parsed ``ActionCommand`` on any ``DeviceBackend`` implementation."""
    t0, verb, args = time.perf_counter(), cmd.verb.strip().lower(), cmd.args
    if verb in _NOOP_VERBS:
        return ActionResult(cmd, True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    def _xy(kx: str = "x", ky: str = "y") -> tuple[float, float]:
        return map_command_coords(args[kx], args[ky], coord_space=coord_space, frame=frame)

    try:
        ctrl: ControlResult
        if verb == "wait":
            await asyncio.sleep(max(0, min(3_000, int(args.get("ms", 250)))) / 1000.0)
            ctrl = ControlResult(True)
        elif verb in ("click", "tap", "right_click", "long_press"):
            is_right = verb == "right_click" or str(args.get("button", "left")).lower() == "right"
            hold = (
                40
                if is_right
                else max(250, min(3_000, int(args.get("duration_ms", args.get("hold_ms", 650)))))
                if verb == "long_press"
                else int(args.get("hold_ms", 80))
            )
            nx, ny = _xy()
            if is_right:
                try:
                    ctrl = await backend.tap(nx, ny, hold_ms=hold, button="right")
                except TypeError:
                    ctrl = await backend.tap(nx, ny, hold_ms=hold)
            else:
                ctrl = await backend.tap(nx, ny, hold_ms=hold)
        elif verb == "double_click":
            nx, ny = _xy()
            hold = 65 if getattr(backend, "platform", "") in ("ios", "harmony") else 40
            r1 = await backend.tap(nx, ny, hold_ms=hold)
            r1_raw = r1.raw if isinstance(getattr(r1, "raw", None), dict) else {}
            r1_unk = (not r1.ok) and (
                str(r1.error or "").strip().lower() == "outcome_unknown"
                or r1_raw.get("outcome_unknown") is True
                or r1_raw.get("outcomeUnknown") is True
            )
            if r1_unk:
                ctrl = r1
            else:
                await asyncio.sleep(0.06)
                r2 = await backend.tap(nx, ny, hold_ms=hold)
                r2_raw = r2.raw if isinstance(getattr(r2, "raw", None), dict) else {}
                ctrl = ControlResult(
                    r1.ok and r2.ok,
                    None if (r1.ok and r2.ok) else (r2.error or r1.error),
                    raw=(r2_raw if not r2.ok else r1_raw) if not (r1.ok and r2.ok) else {},
                )
        elif verb in ("drag", "swipe"):
            is_drag = verb == "drag"
            dur = max(120 if is_drag else 100, min(2_000, int(args.get("duration_ms", 300 if is_drag else 240))))
            pts = None if is_drag else DIRECTION_SWIPES.get(str(args.get("direction", "")).strip().lower())
            ctrl = await backend.swipe(*(pts or (*_xy("x1", "y1"), *_xy("x2", "y2"))), duration_ms=dur)
        elif verb in ("move", "hover"):
            if callable(hover_fn := getattr(backend, "hover", None)):
                ctrl = await hover_fn(*_xy())
            else:
                ctrl = ControlResult(False, f"hover not supported on {getattr(backend, 'platform', 'device')}")
        elif verb == "scroll":
            is_px = coord_space == "pixel"
            fw = frame.width if (is_px and frame and frame.width > 0) else None
            fh = frame.height if (is_px and frame and frame.height > 0) else None
            ax, ay = map_command_coords(
                args.get("x", (fw / 2 if fw else 0.5) if is_px else 500),
                args.get("y", (fh / 2 if fh else 0.5) if is_px else 500),
                coord_space=coord_space,
                frame=frame,
            )
            if hasattr(backend, "scroll"):
                ctrl = await backend.scroll(ax, ay, float(args.get("dx", 0)), float(args.get("dy", 0)))
            else:
                span = compute_proportional_scroll_span(ax, ay, float(args.get("dx", 0)), float(args.get("dy", 0)), fw, fh)
                ctrl = await backend.swipe(*span, duration_ms=max(150, min(800, int(args.get("duration_ms", 280)))))
        elif verb == "type":
            ctrl = await backend.type_text(str(args.get("text", "")))
        elif verb == "clear_text":
            ctrl = await backend.clear_text(count=max(1, min(64, int(args.get("count", 24)))))
        elif verb in ("back", "home"):
            ctrl = await getattr(backend, verb)()
        elif verb == "press":
            keys = args.get("keys") or []
            raw_key = (
                "+".join(str(k).strip() for k in keys if str(k).strip())
                if isinstance(keys, list) and len(keys) > 1
                else (str(keys[0]).strip() if isinstance(keys, list) and keys else str(keys or "").strip())
            )
            parsed = parse_key_combo(raw_key, platform=str(getattr(backend, "platform", "") or ""))
            token, mods = parsed or (raw_key, [])
            low = raw_key.strip().lower()
            if token == "back" and not mods:
                ctrl = await backend.back()
            elif hasattr(backend, "press_key"):
                ctrl = await backend.press_key("+".join([*mods, token]) if mods else token)
            elif low in ("enter", "return"):
                ctrl = await backend.press_enter()
            elif low in ("home",):
                ctrl = await backend.home()
            elif low in ("backspace", "bksp", "delete", "del"):
                ctrl = await backend.clear_text(count=1)
            else:
                ctrl = ControlResult(False, f"Unsupported key: {low}")
        elif verb in ("open_url", "open_app", "relaunch"):
            url_or_pkg = str(args.get("text") or args.get("url") or args.get("package_name") or args.get("package") or default_package).strip()
            if verb == "open_url":
                ctrl = await backend.open_app(default_package, restart=False, schema=url_or_pkg)
            else:
                ctrl = await backend.open_app(url_or_pkg, restart=(verb == "relaunch"))
        else:
            ctrl = ControlResult(False, f"Unsupported action verb: {verb}")
        elapsed = (time.perf_counter() - t0) * 1000.0
        if not ctrl.ok and isinstance(ctrl.raw, dict) and ctrl.raw:
            raw = ctrl.raw
            details = raw.get("error_details") if isinstance(raw.get("error_details"), dict) else {
                k: raw[k] for k in ("errorCode", "message", "httpStatus", "retryable", "outcomeUnknown", "outcome_unknown") if k in raw
            }
            is_unk = bool(
                str(ctrl.error or "").strip().lower() == "outcome_unknown"
                or raw.get("outcome_unknown") is True
                or raw.get("outcomeUnknown") is True
                or (details and (details.get("outcome_unknown") is True or details.get("outcomeUnknown") is True))
            )
            if details or is_unk:
                from skydive_ext.engine._runtime_alerts import ExtActionResult

                meta_out: dict[str, Any] = {"error_details": dict(details)} if details else {}
                if is_unk:
                    meta_out.update({"outcome_unknown": True, "fatal": True})
                return ExtActionResult(cmd, False, ctrl.error, elapsed, fatal=is_unk, outcome_unknown=is_unk, meta=meta_out)
        return ActionResult(cmd, ctrl.ok, ctrl.error, elapsed)
    except Exception as exc:
        return ActionResult(cmd, False, str(exc), (time.perf_counter() - t0) * 1000.0)
