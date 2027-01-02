"""Pure-Pillow temporal frame sampling, interval burst capture, and timeline selection (zero OCR/NumPy/OpenCV)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import math
import shutil
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageStat

from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.devices.protocol import DeviceBackend, DeviceFrame
from skydive_ext.devices.settle import (
    PeakSample,
    TransientPeakDetector,
    thumb_diff_metrics,
)
from skydive_ext.devices.settle import frame_gray_thumb as _raw_frame_gray_thumb
from skydive_ext.report.schema import CheckpointEvent


def frame_gray_thumb(frame: Any) -> tuple[bytes, bool, int, int] | None:
    """Wrap `settle.frame_gray_thumb` returning `(gray_bytes, is_blank, width, height)`."""
    if (res := _raw_frame_gray_thumb(frame)) is None:
        return None
    buf, _, tw, th = res
    st = ImageStat.Stat(Image.frombytes("L", (tw, th), buf))
    mean, std = float(st.mean[0]), float(st.stddev[0])
    is_blank = (mean >= 244.0 or mean <= 12.0) and std < 6.5
    return buf, is_blank, tw, th

DEFAULT_BURST_MAX_FRAMES = 6
DEFAULT_BURST_MIN_INTERVAL_MS = 200.0
DEFAULT_BURST_LUMA_DELTA_THRESHOLD = 2.0
DEFAULT_BURST_BLOCK_DELTA_THRESHOLD = 8.0
_log = logging.getLogger(__name__)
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


def _ring_snapshot(device: Any | None) -> list[Any]:
    if (recent := getattr(ring := getattr(device, "ring", None), "_recent", None)) is not None:
        with lock if (lock := getattr(ring, "_lock", None)) is not None else contextlib.nullcontext():
            return list(recent)
    fr = device.get_latest_frame() if callable(getattr(device, "get_latest_frame", None)) else None
    return [fr] if fr is not None else []


def uniform_sample_indices(count: int, max_frames: int) -> list[int]:
    if count <= max_frames:
        return list(range(count))
    if max_frames <= 1:
        return [count - 1] if max_frames == 1 else []
    return [round(i * (count - 1) / (max_frames - 1)) for i in range(max_frames)]


def is_explicit_peak_entry(entry: dict[str, Any]) -> bool:
    return bool(entry.get("is_peak")) or str(entry.get("action") or "").strip().lower().startswith(_PEAK_PREFIXES)


def sample_timeline_frames(frames: list[dict[str, Any]], max_frames: int = 16) -> list[dict[str, Any]]:
    """Select up to `max_frames` chronologically ordered frames maximizing interaction & visual coverage."""
    if len(frames) > 2:
        kept, last_t = [frames[0]], frame_gray_thumb(frames[0].get("frame"))
        last_url = str(frames[0].get("url") or "").strip()
        for e in frames[1:-1]:
            cur_t = frame_gray_thumb(e.get("frame"))
            cur_url = str(e.get("url") or "").strip()
            if (
                not is_explicit_peak_entry(e) and str(e.get("action") or "").strip().lower().startswith(("wait", "reflect"))
                and last_t and cur_t and last_t[2:] == cur_t[2:]
                and (not cur_url or cur_url == last_url)
            ):
                g, blk, top = thumb_diff_metrics(last_t[0], cur_t[0], width=cur_t[2], height=cur_t[3])
                if g < 0.35 and blk < 6.0 and top < 2.5:
                    continue
            kept.append(e)
            if cur_url:
                last_url = cur_url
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

    chosen, diff_cache = {0, n - 1}, {}
    verbs = [str(e.get("action") or "").partition(" ")[0].lower() for e in frames]
    url_groups: dict[str, list[int]] = {}
    for idx, entry in enumerate(frames):
        if url := str(entry.get("url") or "").strip():
            url_groups.setdefault(url, []).append(idx)
    if len(url_groups) >= 2:
        # Deterministically reserve one stable frame per distinct page/URL identity (detail pages preserved).
        reps = [idxs[-1] for idxs in url_groups.values()]
        if len(reps) >= max_frames:
            chosen = {reps[i] for i in uniform_sample_indices(len(reps), max_frames)}
        else:
            chosen = {*reps, 0, n - 1}
            if len(chosen) > max_frames:
                chosen = set(reps)
                for idx in (0, n - 1):
                    if len(chosen) >= max_frames:
                        break
                    chosen.add(idx)
    pair_budget = max(0, (max_frames - len(chosen)) // 2)
    for i in range(n - 1, 0, -1):
        if len(chosen) >= max_frames:
            break
        if verbs[i] in _INTERACT_VERBS and (pair := {i - 1, i} - chosen) and len(pair) <= pair_budget and len(chosen) + len(pair) <= max_frames:
            chosen.update(pair)
            if not (pair_budget := pair_budget - len(pair)):
                break

    def _metrics(a: int, b: int) -> tuple[float, float, float]:
        if thumbs[a] is None or thumbs[b] is None:
            return 0.0, 0.0, 0.0
        key = (a, b) if a < b else (b, a)
        if key not in diff_cache:
            diff_cache[key] = thumb_diff_metrics(thumbs[a][0], thumbs[b][0], width=thumbs[a][2], height=thumbs[a][3])  # type: ignore[index]
        return diff_cache[key]

    def _novelty(a: int, b: int) -> float:
        g, blk, top = _metrics(a, b)
        return g + 0.25 * blk + 0.60 * top

    def _add_ranked(cands: list[tuple[int, float, bool]], budget: int) -> None:
        added = 0
        for idx, _, _ in sorted(cands, key=lambda x: (not x[2], x[1]), reverse=True):
            if added >= budget or len(chosen) >= max_frames:
                break
            if not any(g < 1.2 and blk < 7.0 and top < 3.0 for g, blk, top in (_metrics(idx, ex) for ex in chosen)):
                chosen.add(idx)
                added += 1

    if peaks := [
        (i, float(frames[i].get("peak_score") or 0.0) or (min(_novelty(i, 0), _novelty(i, n - 1)) if thumbs[i] else 0.0), bool(thumbs[i][1]) if thumbs[i] else False)
        for i in range(1, n - 1) if is_explicit_peak_entry(frames[i])
    ]:
        _add_ranked(peaks, min(len(peaks), max(2, (max_frames - 2) // 2)))

    anc, trans = next((idx for idx in range(n) if thumbs[idx] is not None), 0), []
    for i in range(1, n - 1):
        if i in chosen:
            anc = i if thumbs[i] is not None else anc
            continue
        if thumbs[i] is not None and thumbs[anc] is not None:
            g, blk, top = _metrics(i, anc)
            if g >= 6.0 or (blk >= 12.0 and g >= 0.65) or top >= 5.5:
                trans.append((i, g + 0.30 * blk + 0.65 * top, thumbs[i][1]))  # type: ignore[index]
                anc = i

    rem = max_frames - len(chosen)
    if len(trans) <= rem:
        chosen.update(i for i, _, _ in trans)
    elif rem > 0:
        scrolls = [i for i, _, blank in trans if not blank and verbs[i] in {"scroll", "swipe", "drag"}]
        if len(scrolls) >= 2 and rem >= 4:
            chosen.update(scrolls[j] for j in uniform_sample_indices(len(scrolls), (rem + 1) // 2))
            rem, trans = max_frames - len(chosen), [it for it in trans if it[0] not in chosen]
        _add_ranked(trans, max(1, rem - (min(2, max(1, rem // 4)) if rem >= 4 else 0)))

    def _best_in_span(l_i: int, r_i: int) -> tuple[int, tuple[float, int]]:
        return max(
            ((i, (min(_novelty(i, l_i), _novelty(i, r_i)) * (0.25 if ti[1] else 1.0), min(i - l_i, r_i - i)))
             for i in range(l_i + 1, r_i) if (ti := thumbs[i]) is not None and i not in chosen),
            key=lambda x: x[1], default=(-1, (-1.0, -1)),
        )

    min_gap = max(6, int(math.ceil(n / float(max(2, max_frames)))) * 2)
    while len(chosen) < max_frames:
        sc = sorted(chosen)
        best_i, best_r = max((_best_in_span(l_i, r_i) for l_i, r_i in zip(sc, sc[1:], strict=False)), key=lambda x: x[1], default=(-1, (-1.0, -1)))
        if best_r[0] < 4.0 and len(sc) >= 2:
            gaps = [
                (ms, r_i - l_i, l_i, r_i) for l_i, r_i in zip(sc, sc[1:], strict=False)
                if r_i - l_i > 1 and (
                    (ms := float(tr - tl) if isinstance(tl := frames[l_i].get("video_time_ms"), (int, float)) and isinstance(tr := frames[r_i].get("video_time_ms"), (int, float)) and tr >= tl else 0.0) >= 10_000.0
                    or (r_i - l_i) >= min_gap
                )
            ]
            if gaps and (gi := _best_in_span(*max(gaps)[2:])[0]) >= 0:
                best_i = gi
        if best_i < 0:
            break
        chosen.add(best_i)
    return [frames[i] for i in sorted(chosen)]


def has_temporal_regression(kps: list[dict[str, Any]], anchors: list[int] | None) -> str | None:
    if not anchors or len(anchors) != len(kps):
        return None
    last_a = last_f = last_i = 0
    for i, (kp, anc) in enumerate(zip(kps, anchors, strict=False), start=1):
        if isinstance(fidx := kp.get("frame_index"), int) and not isinstance(fidx, bool) and anc > 0:
            if anc > last_a > 0 and fidx < last_f:
                return f"A{i}(步骤{anc})引用F{fidx}早于A{last_i}(步骤{last_a})引用的F{last_f}"
            if anc > last_a or (anc == last_a and fidx >= last_f):
                last_a, last_f, last_i = anc, fidx, i
    return None


def _select_bounded_burst(cands: list[tuple[BurstFrameSample, tuple[bytes, bool, int, int]]], max_frames: int) -> list[BurstFrameSample]:
    if len(cands) <= max_frames:
        return [c[0] for c in cands]
    if max_frames <= 2:
        return [] if max_frames <= 0 else ([cands[-1][0]] if max_frames == 1 else [cands[0][0], cands[-1][0]])
    ranked = sorted(range(1, len(cands) - 1), key=lambda i: (cands[i][0].luma_delta, cands[i][0].offset_ms), reverse=True)
    return [cands[i][0] for i in sorted({0, len(cands) - 1, *ranked[: max(0, max_frames - 2)]})]


class BurstFrameSampler:
    """Thread-safe interval burst sampler wired into `_StagePeakMonitor`."""

    def __init__(
        self, *, max_frames: int = DEFAULT_BURST_MAX_FRAMES, min_interval_ms: float = DEFAULT_BURST_MIN_INTERVAL_MS,
        luma_delta_threshold: float = DEFAULT_BURST_LUMA_DELTA_THRESHOLD, block_delta_threshold: float = DEFAULT_BURST_BLOCK_DELTA_THRESHOLD,
    ) -> None:
        self.max_frames, self.min_interval_ms = max(1, int(max_frames)), max(0.0, float(min_interval_ms))
        self.luma_delta_threshold, self.block_delta_threshold = float(luma_delta_threshold), float(block_delta_threshold)
        self._lock, self._anchor_ts, self._anchor_seq, self._last_seq, self._last_kept_ts = threading.Lock(), None, -1, -1, 0.0
        self._anchor_thumb = self._last_kept_thumb = None
        self._samples: list[tuple[BurstFrameSample, tuple[bytes, bool, int, int]]] = []

    def reset(self, baseline_frame: DeviceFrame | None = None) -> None:
        thumb = frame_gray_thumb(baseline_frame) if isinstance(baseline_frame, DeviceFrame) else None
        base_ts, base_seq = (float(getattr(baseline_frame, "ts", 0.0) or 0.0), int(getattr(baseline_frame, "seq", 0) or 0)) if baseline_frame is not None else (0.0, -1)
        with self._lock:
            self._anchor_ts, self._anchor_seq, self._last_seq, self._last_kept_ts = (base_ts if base_ts > 0.0 else None), base_seq, base_seq, base_ts
            self._anchor_thumb = self._last_kept_thumb = thumb
            self._samples.clear()

    def mark_action_anchor(self, frame: DeviceFrame | None = None) -> None:
        thumb = frame_gray_thumb(frame) if isinstance(frame, DeviceFrame) else None
        cur_ts = float(getattr(frame, "ts", 0.0) or 0.0) if frame is not None else 0.0
        with self._lock:
            self._anchor_ts = self._anchor_ts or (cur_ts if cur_ts > 0.0 else time.time())
            if thumb is not None and self._last_kept_thumb is None:
                self._last_kept_thumb = thumb

    def _consider_locked(self, frame: DeviceFrame, *, video_time_ms: float | None = None) -> BurstFrameSample | None:
        seq = int(getattr(frame, "seq", 0) or 0)
        if not _has_encodable_image(frame) or (seq > 0 and seq == self._last_seq) or (thumb := frame_gray_thumb(frame)) is None:
            return None
        fr_ts = float(getattr(frame, "ts", 0.0) or 0.0) or time.time()
        if seq > 0:
            self._last_seq = seq
        if self._anchor_ts is None:
            self._anchor_ts = self._last_kept_ts = fr_ts
            self._anchor_thumb = self._last_kept_thumb = thumb
            return None
        prev_thumb = self._last_kept_thumb or self._anchor_thumb
        if prev_thumb is not None and prev_thumb[2:] == thumb[2:]:
            mean_d, max_blk, _ = thumb_diff_metrics(prev_thumb[0], thumb[0], width=thumb[2], height=thumb[3])
        else:
            mean_d, max_blk = 0.0, 0.0
        if mean_d < self.luma_delta_threshold and max_blk < self.block_delta_threshold:
            return None
        score = round(max(mean_d, max_blk * 0.4), 2)
        sample = BurstFrameSample(frame, round(max(0.0, (fr_ts - self._anchor_ts) * 1000.0), 1), fr_ts, video_time_ms, score)
        if self._samples and self.min_interval_ms > 0.0 and 0.0 <= (fr_ts - self._last_kept_ts) * 1000.0 < self.min_interval_ms:
            if score > self._samples[-1][0].luma_delta * 1.25:
                self._samples[-1], self._last_kept_thumb, self._last_kept_ts = (sample, thumb), thumb, fr_ts
                return sample
            return None
        self._samples.append((sample, thumb))
        if len(self._samples) > self.max_frames * 3:
            keep = {id(s) for s in _select_bounded_burst(self._samples, self.max_frames * 2)}
            self._samples = [it for it in self._samples if id(it[0]) in keep]
        self._last_kept_thumb, self._last_kept_ts = thumb, fr_ts
        return sample

    def observe(self, frame: DeviceFrame | None, *, video_time_ms: float | None = None) -> BurstFrameSample | None:
        if not isinstance(frame, DeviceFrame):
            return None
        with self._lock:
            return self._consider_locked(frame, video_time_ms=video_time_ms)

    def harvest_ring(self, device: Any | None, *, video_offset_fn: Callable[[], float | None] | None = None) -> list[BurstFrameSample]:
        ordered = sorted(
            (f for f in _ring_snapshot(device) if isinstance(f, DeviceFrame) and _has_encodable_image(f)),
            key=lambda f: (float(getattr(f, "ts", 0.0) or 0.0), int(getattr(f, "seq", 0) or 0)),
        )
        if not ordered:
            return []
        now_vts, latest_ts, added = (video_offset_fn() if callable(video_offset_fn) else None), float(getattr(ordered[-1], "ts", 0.0) or 0.0), []
        with self._lock:
            seen_seqs = {int(getattr(s.frame, "seq", 0) or 0) for s, _ in self._samples if getattr(s.frame, "seq", 0)}
            for fr in ordered:
                seq, fr_ts = int(getattr(fr, "seq", 0) or 0), float(getattr(fr, "ts", 0.0) or 0.0)
                if (seq > 0 and (seq in seen_seqs or (self._anchor_seq > 0 and seq <= self._anchor_seq))) or (self._anchor_ts is not None and 0.0 < fr_ts < self._anchor_ts):
                    continue
                est_vts = round(max(0.0, now_vts - max(0.0, latest_ts - fr_ts) * 1000.0), 1) if (now_vts is not None and latest_ts > 0.0 and fr_ts > 0.0) else now_vts
                saved = self._last_kept_thumb
                self._last_kept_thumb = next((t for s, t in reversed(self._samples) if s.ts <= fr_ts), self._anchor_thumb)
                if (sample := self._consider_locked(fr, video_time_ms=est_vts)) is not None:
                    added.append(sample)
                elif saved is not None:
                    self._last_kept_thumb = saved
        return added

    def flush(self, device: Any | None = None, *, video_offset_fn: Callable[[], float | None] | None = None) -> list[BurstFrameSample]:
        if device is not None:
            self.harvest_ring(device, video_offset_fn=video_offset_fn)
        with self._lock:
            ordered = sorted(self._samples, key=lambda it: (it[0].ts, it[0].offset_ms, int(getattr(it[0].frame, "seq", 0) or 0)))
            return _select_bounded_burst(ordered, self.max_frames)


def collect_stage_temporal_checkpoints(
    *, run_id: str, stage_index: int, startup_peaks: Sequence[PeakSample], peak_monitor: Any | None,
    settled_sig: str | None, reporter: Any | None, max_edge: int, quality: int,
    record_timeline_frame: Any | None, emit_checkpoint_fn: Callable[[CheckpointEvent], None], save_frame_fn: Callable[..., str | None],
) -> list[CheckpointEvent]:
    checkpoints, seen_sigs = [], ({settled_sig} if settled_sig else set())

    def _persist(
        raw_frame: Any, label: str, action: str, ts: float, vts: float | None, score: float,
        data: dict[str, Any], save_cb: Callable[[Any, bytes], str | None], *, dedup: bool = True, offset_ms: float | None = None,
    ) -> None:
        ready = ensure_jpeg_frame(raw_frame, max_edge=max_edge, quality=quality)
        if not (jpeg := getattr(ready, "jpeg_bytes", None)):
            return
        sig = hashlib.sha1(jpeg).hexdigest()
        if dedup and sig in seen_sigs:
            return
        seen_sigs.add(sig)
        fp = save_cb(ready, jpeg) or getattr(ready, "saved_path", None)
        kw: dict[str, Any] = {"action": action, "is_peak": True, "peak_score": score, "ts": ts, **({"offset_ms": offset_ms} if offset_ms is not None else {})}
        if (record_timeline_frame is None or bool(record_timeline_frame(ready, fp, vts, **kw))) and fp:
            cp = CheckpointEvent(
                run_id=run_id, stage_index=stage_index, label=label,
                ts_ms=int(ts * 1000.0) if ts > 0 else int(time.time() * 1000),
                video_time_ms=vts, frame_seq=raw_frame.seq, frame_path=fp, data=data,
            )
            checkpoints.append(cp)
            emit_checkpoint_fn(cp)

    peaks = [("startup_peak", pk) for pk in startup_peaks] + ([("stream_peak", pk) for pk in peak_monitor.flush_peaks()] if peak_monitor is not None else [])
    for i, (kind, pk) in enumerate(peaks, start=1):
        _persist(
            pk.frame, kind, f"{kind}(score={pk.score:.1f})", pk.ts, pk.video_time_ms, pk.score,
            {"score": pk.score, "top_band_mad": pk.top_band_mad, "full_mad": pk.full_mad},
            lambda rdy, _j, idx=i, k=kind: save_frame_fn(reporter, rdy, kind="peak", stage_index=stage_index, tick_index=idx, suffix=("startup" if k == "startup_peak" else ""), max_edge=max_edge, quality=quality),
            dedup=(kind == "stream_peak"),
        )
    bursts = list(peak_monitor.flush_burst()) if (peak_monitor is not None and hasattr(peak_monitor, "flush_burst")) else []
    for i, s in enumerate(bursts, start=1):
        name = f"burst_S{stage_index:02d}_{i:02d}.jpg"
        _persist(
            s.frame, "burst_frame", f"burst ({s.format_offset()})", s.ts, s.video_time_ms, max(6.0, s.luma_delta),
            {"offset_ms": round(s.offset_ms, 1), "luma_delta": s.luma_delta},
            lambda _r, jpg, n=name: str(reporter.save_frame(jpg, n, quality=quality)) if reporter is not None and hasattr(reporter, "save_frame") else f"frames/{n}",
            offset_ms=s.offset_ms,
        )
    return checkpoints


class _StagePeakMonitor:
    def __init__(self, device: DeviceBackend, *, video_offset_fn: Callable[[], float | None], max_peaks: int = 8, poll_interval_s: float = 0.15) -> None:
        self._device, self._video_offset_fn, self._poll_interval_s = device, video_offset_fn, max(0.03, float(poll_interval_s))
        self.detector, self.burst = TransientPeakDetector(max_peaks=max_peaks), BurstFrameSampler()
        self._attached_recorder: Any | None = None
        self._poll_task: asyncio.Task[None] | None = None
        self._stopped = False

    def _on_recorder_frame(self, frame: DeviceFrame, video_time_ms: float | None) -> None:
        if not self._stopped and _has_encodable_image(frame):
            vts = video_time_ms if video_time_ms is not None else self._video_offset_fn()
            self.detector.observe(frame, video_time_ms=vts)
            self.burst.observe(frame, video_time_ms=vts)

    def start(self, active_recorder: Any | None = None) -> None:
        self._stopped = False
        for fr in _ring_snapshot(self._device):
            if isinstance(fr, DeviceFrame) and _has_encodable_image(fr):
                self.detector.observe(fr, video_time_ms=self._video_offset_fn())
        attached = False
        if active_recorder is not None and callable(getattr(active_recorder, "set_frame_observer", None)) and bool(getattr(active_recorder, "is_running", False)):
            with contextlib.suppress(Exception):
                active_recorder.set_frame_observer(self._on_recorder_frame)
                self._attached_recorder, attached = active_recorder, True
        if not attached and self._poll_task is None:
            self._poll_task = asyncio.create_task(self._poll_loop(), name="skydive-peak-monitor")

    async def _poll_loop(self) -> None:
        with contextlib.suppress(asyncio.CancelledError):
            while not self._stopped:
                self._observe_latest_now()
                await asyncio.sleep(self._poll_interval_s)

    def reset(self, baseline_frame: DeviceFrame | None = None) -> None:
        valid = baseline_frame if _has_encodable_image(baseline_frame) else None
        self.detector.reset(valid)
        self.burst.reset(valid)

    def set_baseline(self, frame: DeviceFrame | None) -> None:
        if isinstance(frame, DeviceFrame) and _has_encodable_image(frame):
            self.detector.set_baseline(frame)
            self.burst.mark_action_anchor(frame)

    def _observe_latest_now(self) -> None:
        with contextlib.suppress(Exception):
            if (fr := self._device.get_latest_frame()) is not None and _has_encodable_image(fr):
                vts = self._video_offset_fn()
                self.detector.observe(fr, video_time_ms=vts)
                self.burst.observe(fr, video_time_ms=vts)

    def drain_peaks(self) -> list[PeakSample]:
        self._observe_latest_now()
        return self.detector.drain_peaks()

    def flush_peaks(self) -> list[PeakSample]:
        self._observe_latest_now()
        return self.detector.flush_peaks()

    def flush_burst(self) -> list[Any]:
        return self.burst.flush(self._device, video_offset_fn=self._video_offset_fn)

    async def stop(self) -> None:
        self._stopped = True
        rec, self._attached_recorder = self._attached_recorder, None
        if rec is not None and callable(getattr(rec, "set_frame_observer", None)):
            with contextlib.suppress(Exception):
                rec.set_frame_observer(None)
        task, self._poll_task = self._poll_task, None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


@dataclass
class StartupCaptureHandle:
    device: DeviceBackend
    peak_monitor: _StagePeakMonitor
    recording_path: str | None = None
    recording_started_at_ms: int | None = None
    device_recording_started: bool = False
    adopted: bool = False
    recorder: Any | None = None
    poll_task: asyncio.Task[None] | None = None
    stop_poll: asyncio.Event | None = None
    recording_error: str | None = None
    _stopped: bool = False
    _result_path: str | None = None

    def stop_sync(self, timeout_s: float = 3.0) -> str | None:
        if self._stopped:
            return self._result_path
        self._stopped = True
        if self.stop_poll is not None:
            self.stop_poll.set()
        if self.poll_task is not None and not self.poll_task.done():
            self.poll_task.cancel()
        if self.recorder is not None:
            with contextlib.suppress(Exception):
                self._result_path = self.recorder.stop(timeout_s=timeout_s)
        return self._result_path

    async def stop(self, timeout_s: float = 3.5) -> str | None:
        if self._stopped:
            return self._result_path
        self._stopped = True
        if self.stop_poll is not None:
            self.stop_poll.set()
        if self.poll_task is not None and not self.poll_task.done():
            self.poll_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self.poll_task
        with contextlib.suppress(Exception):
            await self.peak_monitor.stop()
        if self.recorder is not None:
            with contextlib.suppress(Exception):
                self._result_path = await asyncio.to_thread(self.recorder.stop, timeout_s)
        elif self.device_recording_started and hasattr(self.device, "stop_recording"):
            self.device_recording_started = False
            with contextlib.suppress(Exception):
                self._result_path = await self.device.stop_recording()  # type: ignore[attr-defined]
        return self._result_path


async def begin_startup_capture(device: DeviceBackend, *, out_mp4: str | None = None, max_peaks: int = 8) -> StartupCaptureHandle:
    from skydive_ext.devices.video_recorder import MjpegPipeVideoRecorder, StreamVideoRecorder

    rec_path, rec_started_ms, rec_error, dev_started = None, None, None, False
    rec_errors: list[str] = []
    recorder: Any | None = None
    poll_task: asyncio.Task[None] | None = None
    stop_poll: asyncio.Event | None = None
    if out_mp4:
        Path(out_mp4).parent.mkdir(parents=True, exist_ok=True)
        if hasattr(device, "start_recording"):
            try:
                if await device.start_recording(out_mp4):  # type: ignore[attr-defined]
                    dev_started, rec_path, rec_started_ms = True, "recording.mp4", int(time.time() * 1000)
                else:
                    detail = str(getattr(device, "last_recording_error", "") or "").strip()
                    msg = f"device.start_recording: {detail or 'returned False'}"
                    rec_errors.append(msg)
                    _log.warning("Device recording failed for %s: %s", out_mp4, msg)
            except Exception as exc:
                msg = f"device.start_recording: {type(exc).__name__}: {exc}"
                rec_errors.append(msg)
                _log.warning("Device recording raised for %s: %s", out_mp4, msg)
        if not dev_started:
            try:
                codecs = {str(c).lower() for c in (getattr(getattr(device, "capabilities", None), "codecs", ()) or ())}
                is_jpeg_only = bool(getattr(device, "uses_dirty_rect", False)) or (
                    bool(codecs) and "h264" not in codecs and bool(codecs & {"jpeg", "mjpeg", "dirty-rect"})
                )
                rec_cls = MjpegPipeVideoRecorder if is_jpeg_only else StreamVideoRecorder
                stream_rec = rec_cls(device.get_latest_frame, out_mp4, fps=12)
                if stream_rec.start():
                    recorder, rec_path, rec_started_ms = stream_rec, "recording.mp4", int(time.time() * 1000)
                else:
                    detail = str(getattr(stream_rec, "last_error", "") or "").strip()
                    if not detail and shutil.which("ffmpeg") is None:
                        detail = "ffmpeg not found on PATH"
                    msg = f"{rec_cls.__name__}: {detail or 'start() returned False'}"
                    rec_errors.append(msg)
                    _log.warning("Video recorder failed for %s: %s", out_mp4, msg)
            except Exception as exc:
                msg = f"stream recorder: {type(exc).__name__}: {exc}"
                rec_errors.append(msg)
                _log.warning("Video recorder raised for %s: %s", out_mp4, msg)
        if rec_path is None:
            rec_error = "; ".join(rec_errors) or "recording failed to start"
            _log.warning("Video recording unavailable for %s: %s", out_mp4, rec_error)
        if (dev_started or recorder is not None) and bool(getattr(device, "uses_dirty_rect", False)) and not bool(getattr(device, "has_screenshot_poll", False)):
            stop_poll = asyncio.Event()

            async def _poll_dirty_rect() -> None:
                while stop_poll is not None and not stop_poll.is_set():
                    with contextlib.suppress(Exception):
                        await device.capture_screen_frame(seq=0)
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(stop_poll.wait(), timeout=0.5)

            poll_task = asyncio.create_task(_poll_dirty_rect(), name="skydive-dirty-rect-poll")

    def _offset_ms() -> float | None:
        if rec_started_ms is None:
            return None
        active_r = recorder or getattr(device, "_recorder", None)
        if callable(getattr(active_r, "current_video_time_ms", None)):
            with contextlib.suppress(Exception):
                if (ms := active_r.current_video_time_ms()) is not None:
                    return round(max(0.0, float(ms)), 1)
        return round(max(0.0, float(int(time.time() * 1000) - rec_started_ms)), 1)

    monitor = _StagePeakMonitor(device, video_offset_fn=_offset_ms, max_peaks=max_peaks)
    monitor.start(active_recorder=recorder or getattr(device, "_recorder", None))
    return StartupCaptureHandle(
        device, monitor, rec_path, rec_started_ms, dev_started,
        recorder=recorder, poll_task=poll_task, stop_poll=stop_poll,
        recording_error=rec_error,
    )
