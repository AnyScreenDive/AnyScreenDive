"""Extended action-line parser supporting app_tool, open_url placeholders, swipe, long_press, scroll."""

from __future__ import annotations

import contextlib
import json
import re
from typing import Any

from skydive_agent.actions.parser import parse_action_line as _ORIG_PARSE_ACTION_LINE
from skydive_agent.types import ActionCommand

from .credentials import mask_secret_args

DEFAULT_CLEAR_TEXT_COUNT = 24
DEFAULT_LONG_PRESS_MS = 650
DEFAULT_SWIPE_DURATION_MS = 300
DEFAULT_WAIT_FALLBACK_MS = 600
_URL_PLACEHOLDER_RE = re.compile(r"^URL\d+$", re.IGNORECASE)
_PREFIX_RE = re.compile(r"^(?:[-*•]\s+|\d+[.)]\s+|action\s*:\s*)", re.IGNORECASE)
_WAIT_MS_PLACEHOLDER_RE = re.compile(r"^wait\s*\[?\s*ms\s*\]?$", re.IGNORECASE)
_QUOTE_TRANS = str.maketrans({"“": '"', "”": '"', "‘": "'", "’": "'"})
_POINTER_2PT_VERBS = frozenset({"click", "tap", "double_click", "right_click", "move", "hover"})
_SWIPE_DIRECTIONS: dict[str, tuple[float, float, float, float]] = {
    "up": (0.50, 0.72, 0.50, 0.28),
    "down": (0.50, 0.28, 0.50, 0.72),
    "left": (0.82, 0.50, 0.18, 0.50),
    "right": (0.18, 0.50, 0.82, 0.50),
}
_ATTR_RE = re.compile(r'(\w+)\s*=\s*"([^"]*)"|(\w+)\s*=\s*\'([^\']*)\'|(\w+)\s*=\s*([^\s/>]+)')


def _clamp_int(raw: Any, lo: int, hi: int, default: int) -> int:
    try:
        return max(lo, min(hi, int(round(float(str(raw).strip())))))
    except (TypeError, ValueError):
        return default


def _parse_num_xy(raw_x: str, raw_y: str) -> tuple[float, float]:
    return float(raw_x), float(raw_y)


def _normalize_coord_tokens(tail: str) -> list[str]:
    return [t for t in re.split(r"[\s,()]+", tail.strip()) if t]


def _coerce_scalar(raw: str, *, key: str = "") -> Any:
    del key
    s = raw.strip()
    low = s.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    if low in ("null", "none"):
        return None
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    if re.fullmatch(r"-?\d+\.\d+", s):
        return float(s)
    if (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
        with contextlib.suppress(ValueError):
            return json.loads(s)
    return s.strip('"').strip("'")


def _parse_kv_or_json_params(raw: str) -> dict[str, Any]:
    s = raw.strip()
    if not s:
        return {}
    if s.startswith("{"):
        with contextlib.suppress(ValueError):
            obj = json.loads(s)
            if isinstance(obj, dict):
                return obj
    out: dict[str, Any] = {}
    for m in _ATTR_RE.finditer(s):
        k = m.group(1) or m.group(3) or m.group(5)
        v = m.group(2) if m.group(1) else (m.group(4) if m.group(3) else m.group(6))
        if k:
            out[k] = _coerce_scalar(v, key=k)
    return out


def resolve_url_placeholder(raw: str, urls: dict[str, str]) -> str | None:
    key = raw.strip()
    if not key:
        return None
    for k, v in urls.items():
        if k.strip().lower() == key.lower():
            return str(v).strip()
    if _URL_PLACEHOLDER_RE.fullmatch(key):
        return None
    return key


def _wait_cmd(ms: int, line: str, max_wait_ms: int | None) -> ActionCommand:
    eff = min(ms, int(max_wait_ms)) if max_wait_ms is not None else ms
    return ActionCommand(verb="wait", args={"ms": max(0, eff)}, raw=line)


def _salvage_function_tag(line: str, max_wait_ms: int | None) -> ActionCommand | None:
    m = re.match(r"<\s*(\w+)\b([^>]*)>", line)
    if not m:
        return None
    fn = m.group(1).lower()
    attrs = _parse_kv_or_json_params(m.group(2))
    if fn == "wait":
        return _wait_cmd(_clamp_int(attrs.get("ms") or attrs.get("duration_ms"), 0, 10_000, DEFAULT_WAIT_FALLBACK_MS), line, max_wait_ms)
    if fn in ("click", "tap", "long_press") and "x" in attrs and "y" in attrs:
        with contextlib.suppress(ValueError):
            x, y = _parse_num_xy(str(attrs["x"]), str(attrs["y"]))
            extra = {"duration_ms": _clamp_int(attrs.get("duration_ms") or attrs.get("ms"), 250, 3000, DEFAULT_LONG_PRESS_MS)} if fn == "long_press" else {}
            return ActionCommand(verb=fn, args={"x": x, "y": y, **extra}, raw=line)
    if fn == "done":
        return ActionCommand(verb="done", args={"text": str(attrs.get("text") or "done").strip() or "done"}, raw=line)
    return None


def _try_parse_mobile_verb(
    line: str,
    *,
    target_package: str = "",
    global_urls: dict[str, str] | None = None,
    max_wait_ms: int | None = None,
) -> ActionCommand | None:
    if line.startswith("<"):
        return _salvage_function_tag(line, max_wait_ms)
    if line.lower() == "done":
        return ActionCommand(verb="done", args={"text": "done"}, raw=line)
    if _WAIT_MS_PLACEHOLDER_RE.fullmatch(line):
        return _wait_cmd(DEFAULT_WAIT_FALLBACK_MS, line, max_wait_ms)

    parts = line.split(None, 1)
    verb, tail = parts[0].lower(), (parts[1].strip() if len(parts) == 2 else "")

    if verb == "clear_text":
        return ActionCommand(verb="clear_text", args={"count": _clamp_int(tail.split()[0] if tail else None, 1, 64, DEFAULT_CLEAR_TEXT_COUNT)}, raw=line)
    if verb == "relaunch":
        return ActionCommand(verb="relaunch", args={"package": tail.strip('"').strip("'").strip() or target_package}, raw=line)
    if verb == "wait" and tail:
        return _wait_cmd(_clamp_int(tail.split()[0], 0, 10_000, DEFAULT_WAIT_FALLBACK_MS), line, max_wait_ms)
    if verb in ("unreachable", "fail"):
        return ActionCommand(verb=verb, args={"text": tail.strip('"').strip("'").strip() or verb}, raw=line)
    if verb == "open_url":
        if not (arg := tail.strip('"').strip("'").strip()):
            return None
        resolved = resolve_url_placeholder(arg, global_urls) if global_urls is not None else arg
        if resolved is None:
            return ActionCommand(verb="open_url", args={"text": arg, "rejected": "no_urls_registered"}, raw=line)
        return ActionCommand(verb="open_url", args={"text": resolved, "placeholder": arg}, raw=line)
    if verb == "app_tool" and tail:
        tp = tail.split(None, 1)
        tool_name = tp[0].strip().strip('"').strip("'")
        params = _parse_kv_or_json_params(tp[1] if len(tp) == 2 else "")
        masked = mask_secret_args(params)
        masked_tail = " ".join(f"{k}={v}" for k, v in masked.items())
        return ActionCommand(
            verb="app_tool",
            args={"name": tool_name, "params": params, "masked_params": masked},
            raw=f"app_tool {tool_name}" + (f" {masked_tail}" if masked_tail else ""),
        )

    toks = _normalize_coord_tokens(tail) if tail else []
    with contextlib.suppress(ValueError):
        if verb == "long_press" and len(toks) >= 2:
            x, y = _parse_num_xy(toks[0], toks[1])
            return ActionCommand(verb="long_press", args={"x": x, "y": y, "duration_ms": _clamp_int(toks[2] if len(toks) >= 3 else None, 250, 3000, DEFAULT_LONG_PRESS_MS)}, raw=line)
        if verb == "swipe" and toks:
            if (d_key := toks[0].lower()) in _SWIPE_DIRECTIONS:
                nx1, ny1, nx2, ny2 = _SWIPE_DIRECTIONS[d_key]
                dur = _clamp_int(toks[1], 120, 1200, DEFAULT_SWIPE_DURATION_MS) if (len(toks) >= 2 and float(toks[1]) >= 80) else DEFAULT_SWIPE_DURATION_MS
                return ActionCommand(verb="swipe", args={"direction": d_key, "nx1": nx1, "ny1": ny1, "nx2": nx2, "ny2": ny2, "duration_ms": dur, "normalized": True}, raw=line)
            if len(toks) >= 4:
                x1, y1 = _parse_num_xy(toks[0], toks[1])
                x2, y2 = _parse_num_xy(toks[2], toks[3])
                return ActionCommand(verb="swipe", args={"x1": x1, "y1": y1, "x2": x2, "y2": y2, "duration_ms": _clamp_int(toks[4] if len(toks) >= 5 else None, 100, 1500, DEFAULT_SWIPE_DURATION_MS), "normalized": False}, raw=line)
        if verb in _POINTER_2PT_VERBS and len(toks) >= 2:
            x, y = _parse_num_xy(toks[0], toks[1])
            extra = {"button": toks[2].lower()} if (verb == "click" and len(toks) >= 3 and toks[2].lower() in ("left", "right", "middle")) else {}
            return ActionCommand(verb=verb, args={"x": x, "y": y, **extra}, raw=line)
        if verb == "drag" and len(toks) >= 4:
            x1, y1 = _parse_num_xy(toks[0], toks[1])
            x2, y2 = _parse_num_xy(toks[2], toks[3])
            return ActionCommand(verb="drag", args={"x1": x1, "y1": y1, "x2": x2, "y2": y2}, raw=line)
        if verb == "scroll" and len(toks) >= 4:
            x, y = _parse_num_xy(toks[0], toks[1])
            return ActionCommand(verb="scroll", args={"x": x, "y": y, "dx": int(round(float(toks[2]))), "dy": int(round(float(toks[3])))}, raw=line)
    return None


def parse_mobile_action_line(
    raw_line: str,
    *,
    target_package: str = "",
    global_urls: dict[str, str] | None = None,
    max_wait_ms: int | None = None,
) -> ActionCommand | None:
    line = _PREFIX_RE.sub("", raw_line.strip().translate(_QUOTE_TRANS)).strip().rstrip("`").strip()
    if not line or line.startswith(("#", "```")):
        return None
    mobile_cmd = _try_parse_mobile_verb(line, target_package=target_package, global_urls=global_urls, max_wait_ms=max_wait_ms)
    return mobile_cmd if mobile_cmd is not None else _ORIG_PARSE_ACTION_LINE(line)


class MobileLineActionParser:
    """Streaming line-by-line action parser drop-in for upstream LineActionParser."""

    def __init__(
        self,
        *,
        target_package: str = "",
        global_urls: dict[str, str] | None = None,
        max_wait_ms: int | None = None,
    ) -> None:
        self._buf = ""
        self._kw = {"target_package": target_package, "global_urls": global_urls, "max_wait_ms": max_wait_ms}

    def feed(self, chunk: str) -> list[ActionCommand]:
        self._buf += chunk
        out: list[ActionCommand] = []
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            if (cmd := parse_mobile_action_line(line, **self._kw)) is not None:
                out.append(cmd)
        return out

    def flush(self) -> list[ActionCommand]:
        rem, self._buf = self._buf, ""
        if not rem.strip():
            return []
        cmd = parse_mobile_action_line(rem, **self._kw)
        return [cmd] if cmd is not None else []
