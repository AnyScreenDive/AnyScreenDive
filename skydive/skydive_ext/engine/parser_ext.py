"""Zero-intrusion mobile action parser wrapping upstream skydive_agent.actions.parser."""

from __future__ import annotations

import contextlib
import json
import re
from typing import Any

from skydive_agent.actions import parser as _upstream_parser
from skydive_agent.types import ActionCommand

from .credentials import mask_secret_args

_ORIG_PARSE_ACTION_LINE = _upstream_parser.parse_action_line
_POINTER_2PT_VERBS = frozenset({"move", "click", "double_click", "right_click", "mouse_down", "mouse_up"})
_SWIPE_DIRECTIONS: dict[str, tuple[float, float, float, float]] = {
    "up": (0.50, 0.72, 0.50, 0.28), "down": (0.50, 0.28, 0.50, 0.72),
    "left": (0.82, 0.50, 0.18, 0.50), "right": (0.18, 0.50, 0.82, 0.50),
}
_PREFIX_RE = re.compile(r"^(?:[-*•>]+\s*|\d+[.)]\s+|`+)")
_FUNC_TAG_RE = re.compile(r"^<\s*function\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\b([^>]*)>?", re.IGNORECASE)
_KV_RE = re.compile(r"""([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\([^)>]*\)|\[[^\]>]*\])|([^\s,，>]+(?:\s*[,，]\s*(?![A-Za-z_][A-Za-z0-9_]*\s*=)[^\s,，>]+)*))""")
_URL_PLACEHOLDER_RE = re.compile(r"^(?:URL|url)_?(\d+)$")
_WAIT_MS_PLACEHOLDER_RE = re.compile(r"^wait(?:\s+(?:ms|MS|<ms>|\[ms\]))?$", re.IGNORECASE)
_RAW_STRING_KEYS = frozenset({"code", "sms_code", "verify_code", "password", "payment_password", "phone", "mobile", "pin", "lane", "swimlane", "env", "serial", "url"})
_QUOTE_TRANS = str.maketrans({"“": '"', "”": '"', "„": '"', "‘": "'", "’": "'"})
_COORD_TRANS = str.maketrans({"，": ",", "(": " ", ")": " ", "[": " ", "]": " "})

DEFAULT_CLEAR_TEXT_COUNT = 24
DEFAULT_LONG_PRESS_MS = 650
DEFAULT_SWIPE_DURATION_MS = 300
DEFAULT_WAIT_FALLBACK_MS = 600


def _clamp_int(val: Any, lo: int, hi: int, default: int) -> int:
    try:
        return max(lo, min(hi, int(round(float(val)))))
    except (TypeError, ValueError):
        return default


def resolve_url_placeholder(raw_url: str, global_urls: dict[str, str] | None = None) -> str | None:
    if not (arg := raw_url.strip().strip('"').strip("'")):
        return None
    urls = global_urls or {}
    if arg in urls:
        return urls[arg]
    if arg.upper() in urls:
        return urls[arg.upper()]
    if m := _URL_PLACEHOLDER_RE.match(arg):
        return urls.get(f"URL{m.group(1)}")
    return arg if urls else None


def _normalize_coord_tokens(body: str) -> list[str]:
    return re.sub(r"[,;]+", " ", body.translate(_COORD_TRANS)).split()


def _parse_num_xy(sx: str, sy: str) -> tuple[int, int]:
    fx, fy = float(sx), float(sy)
    if "." in sx and "." in sy and 0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0:
        fx, fy = fx * 1000.0, fy * 1000.0
    return max(0, min(10_000, int(round(fx)))), max(0, min(10_000, int(round(fy))))


def _coerce_scalar(val: str, *, key: str = "") -> Any:
    from skydive_ext.extensions import get_active_extension

    ph = get_active_extension().action_parser_hook
    extra_keys = {str(k).strip().lower() for k in (ph.extra_raw_string_keys if ph else ()) if str(k).strip()}
    if key.strip().lower() in (_RAW_STRING_KEYS | extra_keys) or re.fullmatch(r"-?0\d+", val):
        return val
    if (low := val.lower()) in ("true", "false"):
        return low == "true"
    if re.fullmatch(r"-?\d+", val):
        with contextlib.suppress(ValueError):
            return int(val)
    if re.fullmatch(r"-?\d+\.\d+", val):
        with contextlib.suppress(ValueError):
            return float(val)
    return val


def _parse_kv_or_json_params(raw_tail: str) -> dict[str, Any]:
    if not (tail := raw_tail.strip()):
        return {}
    if tail.startswith("{") and tail.endswith("}"):
        with contextlib.suppress(json.JSONDecodeError):
            if isinstance(obj := json.loads(tail), dict):
                return obj
    params: dict[str, Any] = {}
    for m in _KV_RE.finditer(tail):
        val = (
            m.group(2) if m.group(2) is not None
            else m.group(3) if m.group(3) is not None
            else re.sub(r"\s*[,，]\s*", ",", (m.group(4)[1:-1] if m.group(4) is not None else m.group(5)).strip())
        )
        params[m.group(1)] = _coerce_scalar(val, key=m.group(1))
    return params


def _wait_cmd(ms_val: int, raw: str, max_wait_ms: int | None) -> ActionCommand:
    ms = max(0, min(10_000, ms_val))
    return ActionCommand(verb="wait", args={"ms": max_wait_ms if (max_wait_ms is not None and ms > 900) else ms}, raw=raw)


def _salvage_function_tag(line: str, max_wait_ms: int | None) -> ActionCommand | None:
    if not (m := _FUNC_TAG_RE.match(line)):
        return None
    fn, attrs = m.group(1).strip().lower(), _parse_kv_or_json_params(m.group(2) or "")
    if fn == "wait":
        raw_ms = attrs.get("ms") or attrs.get("duration") or attrs.get("duration_ms") or DEFAULT_WAIT_FALLBACK_MS
        return _wait_cmd(_clamp_int(raw_ms, 0, 10_000, DEFAULT_WAIT_FALLBACK_MS), line, max_wait_ms)
    if fn in ("click", "long_press") and "x" in attrs and "y" in attrs:
        with contextlib.suppress(ValueError):
            x, y = _parse_num_xy(str(attrs["x"]), str(attrs["y"]))
            extra = {"duration_ms": _clamp_int(attrs.get("duration_ms") or attrs.get("ms"), 250, 3000, DEFAULT_LONG_PRESS_MS)} if fn == "long_press" else {}
            return ActionCommand(verb=fn, args={"x": x, "y": y, **extra}, raw=line)
    if fn == "done":
        return ActionCommand(verb="done", args={"text": str(attrs.get("text") or "done").strip() or "done"}, raw=line)
    return None


def _try_parse_mobile_verb(
    line: str, *, target_package: str = "", global_urls: dict[str, str] | None = None, max_wait_ms: int | None = None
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
        tool_name, params = tp[0].strip().strip('"').strip("'"), _parse_kv_or_json_params(tp[1] if len(tp) == 2 else "")
        masked = mask_secret_args(params)
        masked_tail = " ".join(f"{k}={v}" for k, v in masked.items())
        return ActionCommand(verb="app_tool", args={"name": tool_name, "params": params, "masked_params": masked}, raw=f"app_tool {tool_name}" + (f" {masked_tail}" if masked_tail else ""))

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
    raw_line: str, *, target_package: str = "", global_urls: dict[str, str] | None = None, max_wait_ms: int | None = None
) -> ActionCommand | None:
    from skydive_ext.extensions import get_active_extension

    line = _PREFIX_RE.sub("", raw_line.strip().translate(_QUOTE_TRANS)).strip().rstrip("`").strip()
    if not line or line.startswith(("#", "```")):
        return None
    ph = get_active_extension().action_parser_hook
    if ph is not None and ph.parse_line is not None:
        custom = ph.parse_line(line, {"target_package": target_package, "global_urls": global_urls, "max_wait_ms": max_wait_ms})
        if custom is not None:
            return custom
    mobile_cmd = _try_parse_mobile_verb(line, target_package=target_package, global_urls=global_urls, max_wait_ms=max_wait_ms)
    return mobile_cmd if mobile_cmd is not None else _ORIG_PARSE_ACTION_LINE(line)


class MobileLineActionParser:
    """Streaming line-by-line mobile action parser drop-in for upstream LineActionParser."""

    def __init__(self, *, target_package: str = "", global_urls: dict[str, str] | None = None, max_wait_ms: int | None = None) -> None:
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
        if not self._buf.strip():
            return []
        buf, self._buf = self._buf, ""
        return [cmd] if (cmd := parse_mobile_action_line(buf, **self._kw)) is not None else []
