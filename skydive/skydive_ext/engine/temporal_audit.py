"""Pure-Pillow temporal frame sampling and timeline selection (zero OCR/NumPy/OpenCV)."""

from __future__ import annotations

import asyncio
import contextlib
import time
from dataclasses import dataclass
from typing import Any

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.devices.settle import compute_luma_delta, frame_gray_thumb, thumb_diff_metrics

DEFAULT_BURST_MAX_FRAMES = 6
DEFAULT_BURST_MIN_INTERVAL_MS = 200.0
_PEAK_PREFIXES = ("stream_peak", "startup_peak")
_INTERACT_VERBS = frozenset({"click", "double_click", "long_press", "type", "clear_text", "press"})


@dataclass(frozen=True)
class BurstFrameSample:
    frame: DeviceFrame
    offset_ms: float
    ts: float
    video_time_ms: float | None = None
    luma_delta: float = 0.0

    def format_offset(self) -> str:
        return f"+{max(0.0, self.offset_ms) / 1000.0:.1f}s"


def _has_encodable_image(frame: Any) -> bool:
    return frame is not None and (
        bool(getattr(frame, "jpeg_bytes", None))
        or (bool(getattr(frame, "rgb", None)) and int(getattr(frame, "width", 0) or 0) > 0 and int(getattr(frame, "height", 0) or 0) > 0)
    )


def uniform_sample_indices(count: int, max_frames: int) -> list[int]:
    if count <= max_frames:
        return list(range(count))
    if max_frames <= 1:
        return [count - 1] if max_frames == 1 else []
    return [round(i * (count - 1) / (max_frames - 1)) for i in range(max_frames)]


def is_explicit_peak_entry(entry: dict[str, Any]) -> bool:
    return bool(entry.get("is_peak")) or str(entry.get("action") or "").strip().lower().startswith(_PEAK_PREFIXES)


def sample_timeline_frames(frames: list[dict[str, Any]], max_frames: int = 16) -> list[dict[str, Any]]:
    """Select up to ``max_frames`` chronologically ordered frames maximizing interaction & visual coverage."""
    if len(frames) > 2:
        kept = [frames[0]]
        last_t = frame_gray_thumb(frames[0].get("frame"))
        for e in frames[1:-1]:
            cur_t = frame_gray_thumb(e.get("frame"))
            if (
                not is_explicit_peak_entry(e)
                and str(e.get("action") or "").strip().lower().startswith(("wait", "reflect"))
                and last_t
                and cur_t
                and last_t[2:] == cur_t[2:]
            ):
                g, blk, top = thumb_diff_metrics(last_t[0], cur_t[0], width=cur_t[2], height=cur_t[3])
                if g < 0.35 and blk < 6.0 and top < 2.5:
                    continue
            kept.append(e)
            if cur_t is not None:
                last_t = cur_t
        frames = [*kept, frames[-1]]
    n = len(frames)
    if n <= max_frames:
        return frames
    if max_frames <= 2:
        return [] if max_frames <= 0 else ([frames[-1]] if max_frames == 1 else [frames[0], frames[-1]])
    thumbs = [frame_gray_thumb(e.get("frame")) for e in frames]
    if sum(1 for t in thumbs if t is not None) < 2:
        return [frames[i] for i in uniform_sample_indices(n, max_frames)]

    chosen: set[int] = {0, n - 1}
    verbs = [str(e.get("action") or "").partition(" ")[0].lower() for e in frames]
    pair_budget = (max_frames - 2) // 2
    for i in range(n - 1, 0, -1):
        if verbs[i] in _INTERACT_VERBS and len(pair := {i - 1, i} - chosen) <= pair_budget:
            chosen.update(pair)
            if not (pair_budget := pair_budget - len(pair)):
                break

    for i in range(n):
        if len(chosen) >= max_frames:
            break
        if is_explicit_peak_entry(frames[i]):
            chosen.add(i)

    def _dist(a: int, b: int) -> float:
        ta, tb = thumbs[a], thumbs[b]
        if ta is None or tb is None or ta[2:] != tb[2:]:
            return 0.0
        g, blk, top = thumb_diff_metrics(ta[0], tb[0], width=ta[2], height=ta[3])
        return g + 0.25 * blk + 0.60 * top

    while len(chosen) < max_frames:
        best_idx = -1
        best_score = -1.0
        for i in range(n):
            if i in chosen:
                continue
            score = min(_dist(i, c) for c in chosen)
            if score > best_score:
                best_score, best_idx = score, i
        if best_idx < 0:
            break
        chosen.add(best_idx)
    return [frames[i] for i in sorted(chosen)]


async def capture_burst_samples(
    device: Any,
    *,
    max_frames: int = DEFAULT_BURST_MAX_FRAMES,
    min_interval_ms: float = DEFAULT_BURST_MIN_INTERVAL_MS,
    duration_s: float = 1.5,
) -> list[BurstFrameSample]:
    t0 = time.monotonic()
    samples: list[BurstFrameSample] = []
    last_fr: DeviceFrame | None = None
    interval_s = max(0.05, min_interval_ms / 1000.0)
    while len(samples) < max_frames and (time.monotonic() - t0) < duration_s:
        fr = device.get_latest_frame() if callable(getattr(device, "get_latest_frame", None)) else None
        if _has_encodable_image(fr):
            delta = compute_luma_delta(last_fr, fr) if last_fr is not None else 99.0
            if last_fr is None or delta >= 2.0:
                samples.append(BurstFrameSample(frame=fr, offset_ms=(time.monotonic() - t0) * 1000.0, ts=time.time(), luma_delta=delta))
                last_fr = fr
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.sleep(interval_s)
    return samples
