"""System alert observation projection and fatal write-action detection helpers for ExtSkyDiveRuntime."""

from __future__ import annotations

import contextlib
import io
import json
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


def luma_diff_64x36(prev_jpg: bytes, curr_jpg: bytes) -> bytes:
    with Image.open(io.BytesIO(prev_jpg)) as a, Image.open(io.BytesIO(curr_jpg)) as b:
        return ImageChops.difference(
            a.convert("L").resize((64, 36), Image.Resampling.BILINEAR),
            b.convert("L").resize((64, 36), Image.Resampling.BILINEAR),
        ).tobytes()


def local_patch_diff_ratio(
    prev_jpg: bytes | None, curr_jpg: bytes, pt: tuple[int, int] | None, *, radius: int = 48, channel_threshold: int = 25
) -> float:
    if prev_jpg is None or pt is None or prev_jpg == curr_jpg:
        return 0.0
    with contextlib.suppress(Exception):
        r, px, py = max(4, int(radius)), int(pt[0]), int(pt[1])
        with Image.open(io.BytesIO(prev_jpg)) as ia, Image.open(io.BytesIO(curr_jpg)) as ib:
            ra, rb = ia.convert("RGB"), ib.convert("RGB")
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


def chrome_bar_diff_ratio(prev_jpg: bytes | None, curr_jpg: bytes) -> float:
    if prev_jpg is None or prev_jpg == curr_jpg:
        return 1.0 if prev_jpg is None else 0.0
    with contextlib.suppress(Exception):
        raw = luma_diff_64x36(prev_jpg, curr_jpg)
        return max(sum(1 for v in raw[64 : 5 * 64] if v >= 15), sum(1 for v in raw[32 * 64 : 36 * 64] if v >= 15)) / 256.0
    return 1.0
