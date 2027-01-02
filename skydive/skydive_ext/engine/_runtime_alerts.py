"""System alert observation projection and fatal write-action detection helpers for ExtSkyDiveRuntime."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import threading
from collections import OrderedDict, deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from PIL import Image, ImageChops
from skydive_agent.types import ActionResult


@dataclass(frozen=True)
class ExtActionResult(ActionResult):
    """Zero-intrusion ActionResult subclass preserving fatal and outcome_unknown metadata."""

    fatal: bool = False
    outcome_unknown: bool = False
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        d = super().to_dict()
        if self.fatal:
            d["fatal"] = True
        if self.outcome_unknown:
            d["outcome_unknown"] = True
        if self.meta:
            d["meta"] = dict(self.meta)
        return d


def format_system_alert_note(obs: Mapping[str, Any] | None) -> str:
    if not isinstance(obs, Mapping):
        return ""
    text = str(obs.get("text") or obs.get("alert_text") or "").strip()
    btns = [str(b).strip() for b in (obs.get("buttons") or ()) if str(b).strip()]
    if not text and not btns:
        return ""
    src = str(obs.get("source") or "device").strip()
    return f'[System Alert Observed] source={src}, text="{text}", buttons={json.dumps(btns, ensure_ascii=False)}'


def consume_pending_alert_note(executor: Any) -> str:
    if executor is None:
        return ""
    device = getattr(executor, "device", None)
    if device is not None and callable(fn := getattr(device, "consume_observed_alert", None)):
        obs = fn()
        if note := format_system_alert_note(obs):
            if str(getattr(executor, "last_action_feedback", "") or "").startswith("[System Alert Observed]"):
                executor.last_action_feedback = ""
            return note
    fb = str(getattr(executor, "last_action_feedback", "") or "").strip()
    if fb.startswith("[System Alert Observed]"):
        executor.last_action_feedback = ""
        return fb
    return ""


def find_fatal_write_action(step_results: Sequence[ActionResult]) -> tuple[ActionResult, bool] | None:
    for r in step_results:
        if r.ok:
            continue
        meta = getattr(r, "meta", None)
        meta_map = meta if isinstance(meta, Mapping) else {}
        is_unk = (
            str(r.error or "").strip().lower() == "outcome_unknown"
            or bool(getattr(r, "outcome_unknown", False))
            or bool(meta_map.get("outcome_unknown"))
        )
        is_fat = bool(getattr(r, "fatal", False)) or bool(meta_map.get("fatal"))
        if is_unk or is_fat:
            return r, is_unk
    return None


def supports_device_system_alert(device: Any) -> bool:
    if device is None:
        return False
    caps = getattr(device, "capabilities", None)
    if caps is not None and bool(getattr(caps, "supports_system_alert", False)):
        return True
    plat = str(getattr(device, "platform", "") or "").strip().lower()
    if plat in ("ios", "harmony"):
        return True
    return getattr(device, "_ios_alert_guard", None) is not None or getattr(device, "_harmony_alert_guard", None) is not None


_ALERT_IMG_CACHE: OrderedDict[str, tuple[Image.Image, bytes]] = OrderedDict()
_ALERT_IMG_LOCK = threading.Lock()
_ALERT_IMG_MAX = 8


def _decode_alert_image(jpg: bytes) -> tuple[Image.Image, bytes]:
    digest = hashlib.blake2b(jpg, digest_size=12).hexdigest()
    with _ALERT_IMG_LOCK:
        if (hit := _ALERT_IMG_CACHE.get(digest)) is not None:
            _ALERT_IMG_CACHE.move_to_end(digest)
            return hit
    with Image.open(io.BytesIO(jpg)) as opened:
        rgb = opened.convert("RGB")
    luma64 = rgb.convert("L").resize((64, 36), Image.Resampling.BILINEAR).tobytes()
    val = (rgb, luma64)
    with _ALERT_IMG_LOCK:
        _ALERT_IMG_CACHE[digest] = val
        _ALERT_IMG_CACHE.move_to_end(digest)
        while len(_ALERT_IMG_CACHE) > _ALERT_IMG_MAX:
            _ALERT_IMG_CACHE.popitem(last=False)
    return val


def luma_diff_64x36(prev_jpg: bytes, curr_jpg: bytes) -> bytes:
    _, la = _decode_alert_image(prev_jpg)
    _, lb = _decode_alert_image(curr_jpg)
    return bytes(abs(a - b) for a, b in zip(la, lb, strict=False))


def local_patch_diff_ratio(
    prev_jpg: bytes | None, curr_jpg: bytes, pt: tuple[int, int] | None, *, radius: int = 48, channel_threshold: int = 25
) -> float:
    if prev_jpg is None or pt is None or prev_jpg == curr_jpg:
        return 0.0
    with contextlib.suppress(Exception):
        r, px, py = max(4, int(radius)), int(pt[0]), int(pt[1])
        ra, _ = _decode_alert_image(prev_jpg)
        rb, _ = _decode_alert_image(curr_jpg)
        wa, ha = ra.size
        if wa <= 0 or ha <= 0 or rb.size[0] <= 0 or rb.size[1] <= 0:
            return 0.0
        if rb.size != (wa, ha):
            rb = rb.resize((wa, ha), Image.Resampling.BILINEAR)
        box = (max(0, px - r), max(0, py - r), min(wa, px + r), min(ha, py + r))
        if box[2] <= box[0] or box[3] <= box[1]:
            return 0.0
        raw = ImageChops.difference(ra.crop(box), rb.crop(box)).tobytes()
        if (total := len(raw) // 3) > 0:
            return sum(1 for i in range(0, total * 3, 3) if max(raw[i], raw[i + 1], raw[i + 2]) >= channel_threshold) / float(total)
    return 0.0


def horizontal_band_diff_ratio(
    prev_jpg: bytes | None, curr_jpg: bytes, pt: tuple[int, int] | None, *, half_height: int = 48, channel_threshold: int = 25
) -> float:
    """Measure RGB pixel change across a full-width horizontal strip centered on ``pt[1] ± half_height``."""
    if prev_jpg is None or pt is None or prev_jpg == curr_jpg:
        return 0.0
    with contextlib.suppress(Exception):
        hh, py = max(8, int(half_height)), int(pt[1])
        ra, _ = _decode_alert_image(prev_jpg)
        rb, _ = _decode_alert_image(curr_jpg)
        wa, ha = ra.size
        if wa <= 0 or ha <= 0 or rb.size[0] <= 0 or rb.size[1] <= 0:
            return 0.0
        if rb.size != (wa, ha):
            rb = rb.resize((wa, ha), Image.Resampling.BILINEAR)
        box = (0, max(0, py - hh), wa, min(ha, py + hh))
        if box[3] <= box[1]:
            return 0.0
        raw = ImageChops.difference(ra.crop(box), rb.crop(box)).tobytes()
        if (total := len(raw) // 3) > 0:
            return sum(1 for i in range(0, total * 3, 3) if max(raw[i], raw[i + 1], raw[i + 2]) >= channel_threshold) / float(total)
    return 0.0


def visual_diff_ratio(prev_jpg: bytes | None, curr_jpg: bytes) -> float:
    if prev_jpg is None or prev_jpg == curr_jpg:
        return 1.0 if prev_jpg is None else 0.0
    with contextlib.suppress(Exception):
        raw = luma_diff_64x36(prev_jpg, curr_jpg)
        bar_y, x0, x1 = int(36 * 0.76), int(64 * 0.22), int(64 * 0.78)
        changed = sum(
            sum(1 for v in (raw[y * 64 : y * 64 + x0] + raw[y * 64 + x1 : y * 64 + 64] if y >= bar_y else raw[y * 64 : y * 64 + 64]) if v >= 15)
            for y in range(1, 36)
        )
        return float(changed) / float(35 * 64)
    return 1.0


def _action_point_and_verb(result: Any) -> tuple[str, Mapping[str, Any]]:
    cmd = getattr(result, "command", None)
    if cmd is not None:
        args = getattr(cmd, "args", None)
        return str(getattr(cmd, "verb", "") or "").strip().lower(), args if isinstance(args, Mapping) else {}
    if isinstance(result, Mapping):
        nested = result.get("command")
        if isinstance(nested, Mapping):
            args = nested.get("args")
            return str(nested.get("verb") or "").strip().lower(), args if isinstance(args, Mapping) else {}
        args = result.get("args")
        return str(result.get("verb") or "").strip().lower(), args if isinstance(args, Mapping) else {}
    return "", {}


def extract_action_point(
    step_results: Sequence[Any], *, verbs: frozenset[str], include_drag_endpoint: bool = False,
    prior_point: tuple[int, int] | None = None,
) -> tuple[tuple[int, int], int] | None:
    """Return the last coordinate-bearing action point and its default local patch radius.

    Coordinate-less text-entry/key actions (``type`` / ``input_text`` / ``press``) reuse ``prior_point``
    (the most recent click/focus anchor in the same stage) so small control edits still receive a local patch anchor.
    """
    coordless_text = False
    for result in reversed(step_results):
        verb, args = _action_point_and_verb(result)
        if verb in ("type", "input_text", "press", "clear_text", "paste") and verb in verbs:
            coordless_text = True
        if verb in verbs and "x" in args and "y" in args:
            with contextlib.suppress(TypeError, ValueError):
                return (int(args["x"]), int(args["y"])), (120 if verb in ("move", "hover") else 48)
        if include_drag_endpoint and verb == "drag" and "x2" in args and "y2" in args:
            with contextlib.suppress(TypeError, ValueError):
                return (int(args["x2"]), int(args["y2"])), 48
    if coordless_text and prior_point is not None:
        return prior_point, 48
    return None


@dataclass(frozen=True)
class PageChangeAssessment:
    changed: bool
    visual_diff_ratio: float
    local_diff_ratio: float
    local_radius: int
    band_diff_ratio: float = 0.0


def assess_page_change(
    prev_jpg: bytes | None,
    curr_jpg: bytes,
    action_point: tuple[int, int] | None,
    *,
    full_threshold: float,
    local_threshold: float,
    radius: int = 48,
    channel_threshold: int = 25,
    horizontal_band_half_height: int | None = None,
    band_threshold: float | None = None,
) -> PageChangeAssessment:
    """Combine full-screen diff, local action-patch diff, and optional wide horizontal band diff."""
    full_ratio = visual_diff_ratio(prev_jpg, curr_jpg)
    local_ratio = (
        local_patch_diff_ratio(prev_jpg, curr_jpg, action_point, radius=radius, channel_threshold=channel_threshold)
        if action_point is not None
        else 0.0
    )
    band_ratio = (
        horizontal_band_diff_ratio(
            prev_jpg, curr_jpg, action_point, half_height=horizontal_band_half_height, channel_threshold=channel_threshold
        )
        if (action_point is not None and horizontal_band_half_height is not None and horizontal_band_half_height > 0)
        else 0.0
    )
    eff_band_thresh = min(local_threshold, 0.001) if band_threshold is None else float(band_threshold)
    changed = (
        full_ratio >= full_threshold
        or (action_point is not None and local_ratio >= local_threshold)
        or (
            action_point is not None
            and horizontal_band_half_height is not None
            and horizontal_band_half_height > 0
            and band_ratio >= eff_band_thresh
        )
    )
    return PageChangeAssessment(
        changed,
        round(full_ratio, 5),
        round(local_ratio, 5),
        radius if action_point is not None else 0,
        round(band_ratio, 5),
    )


def chrome_bar_diff_ratio(prev_jpg: bytes | None, curr_jpg: bytes) -> float:
    if prev_jpg is None or prev_jpg == curr_jpg:
        return 1.0 if prev_jpg is None else 0.0
    with contextlib.suppress(Exception):
        raw = luma_diff_64x36(prev_jpg, curr_jpg)
        return max(sum(1 for v in raw[64 : 5 * 64] if v >= 15), sum(1 for v in raw[32 * 64 : 36 * 64] if v >= 15)) / 256.0
    return 1.0


_OBSERVATION_MAX_CHARS = 1200
_OBSERVATION_ITEM_KEYS = (
    "tag", "type", "role", "id", "name", "label", "text", "fx", "fy",
    "value", "selectedText", "checked", "selected", "options",
)


def _compact_tool_item(item: Any) -> Any:
    if not isinstance(item, Mapping):
        return item
    out = {k: item[k] for k in _OBSERVATION_ITEM_KEYS if k in item and item[k] not in (None, "", [], {})}
    return out or {k: v for k, v in list(item.items())[:8] if v not in (None, "", [], {})}


def _format_tool_data_preview(data: Any) -> str:
    if not isinstance(data, Mapping):
        return ""
    picked: dict[str, Any] = {}
    for key in ("text", "elements", "controls", "count", "url", "currentUrl", "committedUrl", "status", "error"):
        if key not in data or data[key] in (None, "", [], {}):
            continue
        val = data[key]
        if isinstance(val, list):
            picked[key] = [_compact_tool_item(x) for x in val[:16]]
        elif isinstance(val, (str, int, float, bool)):
            picked[key] = val
    if not picked:
        picked = {k: v for k, v in list(data.items())[:8] if v not in (None, "", [], {})}
    if not picked:
        return ""
    with contextlib.suppress(Exception):
        return json.dumps(picked, ensure_ascii=False, separators=(",", ":"), default=str)
    return str(picked)


def format_app_tool_observation(summary: Any, data: Any = None, *, max_chars: int = _OBSERVATION_MAX_CHARS) -> str:
    """Combine a tool summary with a bounded compact structured preview of its data payload."""
    head = " ".join(str(summary or "").split())
    preview = _format_tool_data_preview(data)
    if not preview:
        return head[:max_chars]
    head = head[: min(400, max(80, max_chars // 3))]
    sep = " | data: "
    room = max_chars - len(head) - len(sep)
    if room <= 40:
        return head[:max_chars]
    if len(preview) > room:
        preview = preview[: max(0, room - 1)].rstrip() + "…"
    return f"{head}{sep}{preview}"


_OSC_W, _OSC_H = 64, 36
_OSC_LEN = _OSC_W * _OSC_H
VISUAL_OSCILLATION_ALERT = (
    "[Visual Oscillation Alert] Screen alternated between 2 repeating states across recent actions "
    "without net progress; try a different interaction strategy or escalate."
)


def _gray_thumb_64x36(frame_or_bytes: Any) -> bytes | None:
    if frame_or_bytes is None:
        return None
    if not isinstance(frame_or_bytes, (bytes, bytearray, memoryview)):
        with contextlib.suppress(Exception):
            from skydive_ext.devices import settle as _settle

            if callable(fn := getattr(_settle, "get_frame_gray_thumb", None)):
                res = fn(frame_or_bytes)
                buf = res[0] if isinstance(res, tuple) and res else res
                if isinstance(buf, (bytes, bytearray)) and len(buf) == _OSC_LEN:
                    return bytes(buf)
        rgb = getattr(frame_or_bytes, "rgb", None)
        w, h = int(getattr(frame_or_bytes, "width", 0) or 0), int(getattr(frame_or_bytes, "height", 0) or 0)
        if rgb is not None and w > 0 and h > 0 and len(rgb) == w * h * 3:
            with contextlib.suppress(Exception):
                raw_rgb = rgb if isinstance(rgb, bytes) else bytes(rgb)
                return Image.frombytes("RGB", (w, h), raw_rgb).convert("L").resize((_OSC_W, _OSC_H), Image.Resampling.BILINEAR).tobytes()
        raw_jpg = getattr(frame_or_bytes, "jpeg_bytes", None)
    else:
        raw_jpg = bytes(frame_or_bytes)
    if not raw_jpg:
        return None
    with contextlib.suppress(Exception), Image.open(io.BytesIO(raw_jpg)) as im:
        return im.convert("L").resize((_OSC_W, _OSC_H), Image.Resampling.BILINEAR).tobytes()
    return None


def _thumb_diff_ratio(a: bytes, b: bytes, *, pixel_delta: int = 15) -> float:
    if len(a) != len(b) or not a:
        return 1.0
    hist = ImageChops.difference(
        Image.frombytes("L", (_OSC_W, _OSC_H), a),
        Image.frombytes("L", (_OSC_W, _OSC_H), b),
    ).histogram()
    return sum(hist[pixel_delta:]) / float(len(a))


class VisualOscillationDetector:
    """Detect 2-period (``A -> B -> A -> B``) screen alternation per stage without OCR or keyword rules."""

    def __init__(
        self,
        *,
        maxlen: int = 6,
        same_threshold: float = 0.025,
        diff_threshold: float = 0.04,
        pixel_delta: int = 15,
        cooldown_steps: int = 8,
    ) -> None:
        self._history: deque[bytes] = deque(maxlen=max(4, int(maxlen)))
        self.same_threshold = float(same_threshold)
        self.diff_threshold = float(diff_threshold)
        self.pixel_delta = max(1, int(pixel_delta))
        self.cooldown_steps = max(1, int(cooldown_steps))
        self._step_count = 0
        self._last_alert_step: int | None = None

    def reset(self) -> None:
        self._history.clear()
        self._step_count = 0
        self._last_alert_step = None

    def observe(self, frame_or_bytes: Any) -> str | None:
        thumb = _gray_thumb_64x36(frame_or_bytes)
        if thumb is None:
            return None
        self._history.append(thumb)
        self._step_count += 1
        if len(self._history) < 4:
            return None
        if self._last_alert_step is not None and (self._step_count - self._last_alert_step) < self.cooldown_steps:
            return None
        f_t3, f_t2, f_t1, f_t = self._history[-4], self._history[-3], self._history[-2], self._history[-1]
        if (
            _thumb_diff_ratio(f_t, f_t2, pixel_delta=self.pixel_delta) <= self.same_threshold
            and _thumb_diff_ratio(f_t1, f_t3, pixel_delta=self.pixel_delta) <= self.same_threshold
            and _thumb_diff_ratio(f_t, f_t1, pixel_delta=self.pixel_delta) >= self.diff_threshold
            and _thumb_diff_ratio(f_t2, f_t3, pixel_delta=self.pixel_delta) >= self.diff_threshold
        ):
            self._last_alert_step = self._step_count
            return VISUAL_OSCILLATION_ALERT
        return None
