"""Pure keyboard/editing key normalization, OSP input event builders, and input error parsing."""

from __future__ import annotations

import time
from typing import Any

CANONICAL_KEY_NAMES: tuple[str, ...] = (
    "arrow_up", "arrow_down", "arrow_left", "arrow_right",
    "tab", "home", "end", "page_up", "page_down",
    "escape", "enter", "backspace", "delete",
    "select_all", "copy", "paste", "cut",
)

_CANONICAL_ALIASES: dict[str, str] = {
    "arrowup": "arrow_up", "arrow_up": "arrow_up", "up": "arrow_up", "up_arrow": "arrow_up",
    "arrowdown": "arrow_down", "arrow_down": "arrow_down", "down": "arrow_down", "down_arrow": "arrow_down",
    "arrowleft": "arrow_left", "arrow_left": "arrow_left", "left": "arrow_left", "left_arrow": "arrow_left",
    "arrowright": "arrow_right", "arrow_right": "arrow_right", "right": "arrow_right", "right_arrow": "arrow_right",
    "tab": "tab",
    "home": "home",
    "end": "end",
    "pageup": "page_up", "page_up": "page_up", "pgup": "page_up",
    "pagedown": "page_down", "page_down": "page_down", "pgdn": "page_down",
    "esc": "escape", "escape": "escape",
    "enter": "enter", "return": "enter",
    "backspace": "backspace", "bksp": "backspace",
    "delete": "delete", "del": "delete",
    "selectall": "select_all", "select_all": "select_all",
    "copy": "copy",
    "paste": "paste",
    "cut": "cut",
    "back": "back",
    "space": "space", "spacebar": "space", " ": "space",
    "app_switch": "app_switch",
}

_W3C_KEYS: dict[str, str] = {
    "arrow_up": "ArrowUp", "arrow_down": "ArrowDown", "arrow_left": "ArrowLeft", "arrow_right": "ArrowRight",
    "tab": "Tab", "home": "Home", "end": "End", "page_up": "PageUp", "page_down": "PageDown",
    "escape": "Escape", "enter": "Enter", "backspace": "Backspace", "delete": "Delete",
    "space": " ",
}

_EDIT_COMBOS: dict[str, tuple[str, str]] = {
    "select_all": ("a", "ctrl"),
    "copy": ("c", "ctrl"),
    "paste": ("v", "ctrl"),
    "cut": ("x", "ctrl"),
}

_MODIFIER_ALIASES: dict[str, str] = {
    "ctrl": "ctrl", "control": "ctrl",
    "alt": "alt", "option": "alt", "opt": "alt",
    "shift": "shift",
    "meta": "meta", "cmd": "meta", "command": "meta", "super": "meta",
}


def normalize_key_name(raw: Any) -> str | None:
    """Normalize a user/model key token to a canonical name (or ``None`` when unknown)."""
    text = str(raw or "").strip()
    if not text:
        return None
    compact = text.lower().replace("-", "_").replace(" ", "_")
    if compact in _CANONICAL_ALIASES:
        return _CANONICAL_ALIASES[compact]
    squashed = compact.replace("_", "")
    if squashed in _CANONICAL_ALIASES:
        return _CANONICAL_ALIASES[squashed]
    return None


def parse_key_combo(raw: Any, *, platform: str = "android") -> tuple[str, list[str]] | None:
    """Parse ``key`` / ``ctrl+a`` / editing-key aliases into ``(key_token, modifiers)``."""
    text = str(raw or "").strip()
    if not text:
        return None
    parts = [p.strip() for p in text.split("+") if p.strip()]
    if len(parts) > 1:
        mods: list[str] = []
        for part in parts[:-1]:
            if (mod := _MODIFIER_ALIASES.get(part.lower())) is not None and mod not in mods:
                mods.append(mod)
        last = parts[-1]
        canonical = normalize_key_name(last)
        if canonical in _EDIT_COMBOS:
            letter, mod = _EDIT_COMBOS[canonical]
            default_mod = "meta" if platform == "macos" and mod == "ctrl" else mod
            mods = mods or [default_mod]
            token = letter
        else:
            token = _W3C_KEYS.get(canonical or "", last if len(last) == 1 else (normalize_key_name(last) or last))
        return str(token), mods
    canonical = normalize_key_name(text)
    if canonical in _EDIT_COMBOS:
        letter, mod = _EDIT_COMBOS[canonical]
        return letter, ["meta" if platform == "macos" and mod == "ctrl" else mod]
    if canonical in _W3C_KEYS:
        return _W3C_KEYS[canonical], []
    if canonical == "back":
        return "back", []
    if len(text) == 1:
        return text, []
    if canonical is not None:
        return canonical, []
    return text, []


def build_key_events(key: str, *, platform: str = "android") -> list[dict[str, Any]]:
    """Build the OSP v1 input event batch for one normalized key press."""
    parsed = parse_key_combo(key, platform=platform)
    if parsed is None:
        return []
    token, modifiers = parsed
    if token == "back" and not modifiers:
        return [{"type": "system_key", "key": "back"}]
    event: dict[str, Any] = {"type": "key", "key": token, "action": "press"}
    if modifiers:
        event["modifiers"] = modifiers
    return [event]


def build_clear_text_events(platform: str, count: int = 20) -> list[dict[str, Any]]:
    """Build a position-independent clear-text sequence for the target platform."""
    plat = (platform or "").strip().lower()
    if plat in ("desktop", "macos", "web"):
        mod = "meta" if plat == "macos" else "ctrl"
        return [
            {"type": "key", "key": "a", "action": "press", "modifiers": [mod]},
            {"type": "system_key", "key": "backspace"},
        ]
    n = max(1, min(64, int(count)))
    if plat == "android":
        # Move the cursor to the end, select all, delete the selection, then emit
        # bounded trailing backspaces as a fallback when IME select-all is unsupported.
        backspaces = max(1, min(58, n))
        return [
            {"type": "key", "key": "End", "action": "press"},
            {"type": "key", "key": "a", "action": "press", "modifiers": ["ctrl"]},
            {"type": "system_key", "key": "backspace"},
            *({"type": "system_key", "key": "backspace"} for _ in range(backspaces)),
        ]
    return [{"type": "system_key", "key": "backspace"} for _ in range(n)]


def format_input_error(status: int, data: Any) -> tuple[str, dict[str, Any]]:
    """Extract a readable error string and structured details from an OSP /input error payload."""
    payload = data if isinstance(data, dict) else {}
    err_raw = payload.get("error")
    err_obj = err_raw if isinstance(err_raw, dict) else {}
    code = str(
        payload.get("errorCode") or payload.get("code") or err_obj.get("code")
        or (err_raw if isinstance(err_raw, str) else "") or ""
    ).strip()
    msg = str(
        payload.get("message") or payload.get("detail") or payload.get("reason")
        or err_obj.get("message") or err_obj.get("reason") or ""
    ).strip()
    if code and msg and msg.lower() != code.lower():
        error_text = f"{code}: {msg}"
    elif code:
        error_text = code
    elif msg:
        error_text = msg
    else:
        error_text = f"HTTP {int(status)}"
    details: dict[str, Any] = {
        "errorCode": code or f"HTTP_{int(status)}",
        "message": msg,
        "httpStatus": int(status),
    }
    for key in ("retryable", "outcomeUnknown", "outcome_unknown", "phase"):
        if key in payload and payload[key] is not None:
            details[key] = payload[key]
    if err_obj:
        details["details"] = err_obj
    return error_text, details


def frame_after_mono(frame: Any, since_mono: float, *, tolerance_s: float = 1e-4) -> bool:
    """Return True when ``frame`` was captured at/after monotonic timestamp ``since_mono``."""
    if frame is None:
        return False
    mono = float(getattr(frame, "mono_ts", 0.0) or 0.0)
    if mono > 0.0:
        return mono >= since_mono - tolerance_s
    ts = float(getattr(frame, "ts", 0.0) or 0.0)
    if ts <= 0.0:
        return False
    wall_since = time.time() - max(0.0, time.monotonic() - since_mono)
    return ts >= wall_since - tolerance_s


__all__ = [
    "CANONICAL_KEY_NAMES", "build_clear_text_events", "build_key_events",
    "format_input_error", "frame_after_mono", "normalize_key_name", "parse_key_combo",
]
