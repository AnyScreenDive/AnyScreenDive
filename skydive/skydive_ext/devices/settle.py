"""Pure-pixel MotionGate, TransientPeakDetector, luma thumbs, and event-driven settle wait."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import inspect
import io
import math
import threading
import time
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from PIL import Image, ImageChops, ImageStat

from skydive_ext.devices.protocol import DeviceFrame, DevicePlatform

_THUMB_W, _THUMB_H, _THUMB_TOP, _THUMB_BOT = 36, 80, 4, 76
_LAND_W, _LAND_H, _BLK = 72, 42, 6
_CACHE_LOCK = threading.Lock()
_MOTION_CACHE: OrderedDict[tuple[Any, ...], Image.Image] = OrderedDict()
_THUMB_CACHE: OrderedDict[tuple[Any, ...], bytes] = OrderedDict()
_MAX_MOTION_CACHE = 32
_MAX_THUMB_CACHE = 96


@dataclass(frozen=True)
class MotionDiffResult:
    changed_ratio: float
    changed_blocks: int
    total_blocks: int
    mean_l1: float
    contrast_delta: float = 0.0


@dataclass(frozen=True)
class SettleOptions:
    onset_timeout_ms: int = 720
    settle_quiet_ms: int = 200
    max_total_ms: int = 1450
    onset_ratio: float = 0.05
    inter_motion_max: float = 0.055
    min_dwell_ms: int = 0
    target_norm: tuple[float, float] | None = None
    is_video_feed: bool = False
    mode: Literal["motion", "full"] = "motion"
    top_crop: float = 0.0
    bottom_crop: float = 0.0


@dataclass(frozen=True)
class SettleResult:
    frame: DeviceFrame
    diff_from_ref: float
    peak_frame: DeviceFrame | None
    onset_detected: bool
    elapsed_ms: float
    fresh_frame: bool = False


@dataclass(frozen=True)
class PeakSample:
    frame: DeviceFrame
    score: float
    full_mad: float
    top_band_mad: float
    top_band_ratio: float
    max_block_mad: float
    ts: float
    video_time_ms: float | None = None


def _valid_plane(buf: Any, w: int, h: int) -> tuple[bytes, int, int] | None:
    return (buf, w, h) if (buf is not None and w > 0 and h > 0 and len(buf) in (w * h * 3, w * h * 4)) else None


def _frame_source_key(frame: Any, *, prefer_motion: bool = True, allow_jpeg: bool = True) -> tuple[Any, ...] | None:
    if frame is None:
        return None
    fh = str(getattr(frame, "frame_hash", "") or "")
    m = _valid_plane(getattr(frame, "motion_rgb", None), int(getattr(frame, "motion_width", 0) or 0), int(getattr(frame, "motion_height", 0) or 0))
    f = _valid_plane(getattr(frame, "rgb", None), int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0))
    if (plane := (m or f) if prefer_motion else (f or m)) is not None:
        buf, w, h = plane
        if plane is m:
            raw = buf if isinstance(buf, bytes) else bytes(buf)
            return ("m", hashlib.blake2b(raw, digest_size=8).hexdigest(), w, h)
        if fh:
            return ("r", fh, w, h)
        raw = buf if isinstance(buf, bytes) else bytes(buf)
        return ("r", hashlib.blake2b(raw, digest_size=8).hexdigest(), w, h)
    if allow_jpeg and (jpeg := getattr(frame, "jpeg_bytes", None)):
        raw = jpeg if isinstance(jpeg, bytes) else bytes(jpeg)
        return ("j", hashlib.blake2b(raw, digest_size=8).hexdigest(), len(raw))
    return None


def _lru_put(cache: OrderedDict[tuple[Any, ...], Any], key: tuple[Any, ...], val: Any, limit: int) -> None:
    cache[key] = val
    cache.move_to_end(key)
    while len(cache) > limit:
        cache.popitem(last=False)


def _populate_caches_from_image(
    key: tuple[Any, ...], img: Image.Image, *, req_thumb: tuple[int, int] | None = None
) -> Image.Image:
    w, h = img.size
    motion_img = img.resize((64, 128), Image.Resampling.NEAREST) if (w > 96 or h > 160) else img
    gray = img.convert("L")
    default_sz = (_LAND_W, _LAND_H) if w >= h else (_THUMB_W, _THUMB_H)
    thumbs: dict[tuple[int, int], bytes] = {}
    for sz in {(64, 36), default_sz, *([req_thumb] if req_thumb is not None else [])}:
        if sz[0] > 0 and sz[1] > 0:
            thumbs[sz] = gray.resize(sz, Image.Resampling.BILINEAR).tobytes()
    with _CACHE_LOCK:
        _lru_put(_MOTION_CACHE, key, motion_img, _MAX_MOTION_CACHE)
        for sz, buf in thumbs.items():
            _lru_put(_THUMB_CACHE, (*key, sz), buf, _MAX_THUMB_CACHE)
    return motion_img


def _decode_raw_rgb(frame: Any, *, prefer_motion: bool, allow_jpeg: bool) -> Image.Image | None:
    m = _valid_plane(getattr(frame, "motion_rgb", None), int(getattr(frame, "motion_width", 0) or 0), int(getattr(frame, "motion_height", 0) or 0))
    f = _valid_plane(getattr(frame, "rgb", None), int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0))
    if (plane := (m or f) if prefer_motion else (f or m)) is not None:
        buf, w, h = plane
        raw = bytes(buf) if not isinstance(buf, bytes) else buf
        return Image.frombytes("RGB", (w, h), raw) if len(raw) == w * h * 3 else Image.frombytes("RGBA", (w, h), raw).convert("RGB")
    if allow_jpeg and (jpeg := getattr(frame, "jpeg_bytes", None)):
        try:
            with Image.open(io.BytesIO(jpeg)) as opened:
                return opened.convert("RGB")
        except Exception:
            return None
    return None


def _frame_image(
    frame: Any, *, prefer_motion: bool = True, allow_jpeg: bool = False, scale_motion: bool = True
) -> Image.Image | None:
    if frame is None:
        return None
    if scale_motion and (key := _frame_source_key(frame, prefer_motion=prefer_motion, allow_jpeg=allow_jpeg)) is not None:
        with _CACHE_LOCK:
            if (cached := _MOTION_CACHE.get(key)) is not None:
                _MOTION_CACHE.move_to_end(key)
                return cached
        if (img := _decode_raw_rgb(frame, prefer_motion=prefer_motion, allow_jpeg=allow_jpeg)) is None:
            return None
        return _populate_caches_from_image(key, img)
    img = _decode_raw_rgb(frame, prefer_motion=prefer_motion, allow_jpeg=allow_jpeg)
    if img is None:
        return None
    return img.resize((64, 128), Image.Resampling.NEAREST) if (scale_motion and (img.width > 96 or img.height > 160)) else img


def _as_motion_image(frame: DeviceFrame, *, allow_jpeg: bool = False) -> Image.Image | None:
    return _frame_image(frame, prefer_motion=True, allow_jpeg=allow_jpeg, scale_motion=True)


def _is_uniform_luma(img: Image.Image, *, hi: float = 244.0, lo: float = 12.0, max_std: float = 6.5, max_area: int = 0) -> bool:
    if max_area > 0 and img.width * img.height > max_area:
        img = img.resize((40, 40), Image.Resampling.NEAREST)
    st = ImageStat.Stat(img if img.mode == "L" else img.convert("L"))
    return bool((float(st.mean[0]) >= hi or float(st.mean[0]) <= lo) and float(st.stddev[0]) < max_std)


def _blank_block_ratio(
    img: Image.Image, *, cols: int = 8, rows: int = 16, hi: float = 236.0, lo: float = 20.0, max_std: float = 8.0
) -> float:
    """Return the fraction of macro-blocks that are near-uniform white/black (catches large blank bands)."""
    gray = img.convert("L")
    w, h = gray.size
    if w <= 0 or h <= 0 or w < cols or h < rows:
        return 0.0
    raw = gray.tobytes()
    blank = 0
    for gy in range(rows):
        y0, y1 = gy * h // rows, (gy + 1) * h // rows
        if y1 <= y0:
            continue
        sy = max(1, (y1 - y0) // 8)
        for gx in range(cols):
            x0, x1 = gx * w // cols, (gx + 1) * w // cols
            if x1 <= x0:
                continue
            sx = max(1, (x1 - x0) // 8)
            vals = [raw[y * w + x] for y in range(y0, y1, sy) for x in range(x0, x1, sx)]
            if not vals:
                continue
            mean = sum(vals) / float(len(vals))
            var = sum((v - mean) ** 2 for v in vals) / float(len(vals))
            if (mean >= hi or mean <= lo) and math.sqrt(var) < max_std:
                blank += 1
    return blank / float(cols * rows)


def _block_diff(
    diff: Image.Image, cols: int, rows: int, *, channels: int = 3, thresh: float = 10.0, step_div: int = 4
) -> tuple[int, float, int, float]:
    w, h = diff.size
    bw, bh = max(1, w // cols), max(1, h // rows)
    sx, sy = (max(1, bw // step_div), max(1, bh // step_div)) if step_div > 0 else (1, 1)
    raw, stride, ch, samples, l1_tot, max_blk = diff.tobytes(), w * channels, 0, 0, 0.0, 0.0
    for gy in range(rows):
        ys = range(gy * bh, min(h, (gy + 1) * bh), sy)
        if not ys:
            continue
        for gx in range(cols):
            x0, x1 = gx * bw, min(w, (gx + 1) * bw)
            xs = range(x0, x1, sx)
            if not (cnt := len(ys) * len(xs)):
                continue
            if sx == 1:
                off, rl = x0 * channels, (x1 - x0) * channels
                l1 = sum(sum(raw[y * stride + off : y * stride + off + rl]) for y in ys)
            else:
                l1 = sum(sum(raw[y * stride + x * channels : y * stride + (x + 1) * channels]) for y in ys for x in xs)
            bm = l1 / float(channels * cnt)
            ch, max_blk, l1_tot, samples = ch + int(bm >= thresh), max(max_blk, bm), l1_tot + bm * cnt, samples + cnt
    return ch, l1_tot, samples, max_blk


def _luma_diff_stats(
    a_img: Image.Image, b_img: Image.Image, *, top_rows: int, bot_rows: int = 0
) -> tuple[float, float, float, float, float]:
    if a_img.size != b_img.size:
        b_img = b_img.resize(a_img.size, Image.Resampling.BILINEAR)
    w, h = a_img.size
    raw = ImageChops.difference(a_img, b_img).tobytes()
    full_mad = sum(raw) / float(len(raw)) if raw else 0.0
    tr = max(1, min(h, top_rows))
    top_bytes = raw[: tr * w]
    top_mad = sum(top_bytes) / float(len(top_bytes)) if top_bytes else 0.0
    top_ratio = (sum(1 for v in top_bytes if v >= 16) / float(len(top_bytes))) if top_bytes else 0.0
    if bot_rows > 0 and tr < h - bot_rows:
        mid_bytes = raw[tr * w : (h - bot_rows) * w]
        mid_mad = sum(mid_bytes) / float(len(mid_bytes)) if mid_bytes else full_mad
    else:
        mid_mad = full_mad
    max_blk = 0.0
    diff_img = Image.frombytes("L", (w, h), raw)
    _, _, _, max_blk = _block_diff(diff_img, max(1, w // _BLK), max(1, h // _BLK), channels=1, thresh=10.0, step_div=0)
    return full_mad, top_mad, top_ratio, max_blk, mid_mad


def get_frame_gray_thumb(frame: Any, size: tuple[int, int] = (64, 36)) -> bytes | None:
    """Return cached ``size[0] * size[1]`` grayscale bytes for a frame (single decode per frame)."""
    tw, th = int(size[0]), int(size[1])
    if frame is None or tw <= 0 or th <= 0:
        return None
    sz = (tw, th)
    key = _frame_source_key(frame, prefer_motion=True, allow_jpeg=True)
    if key is None:
        return None
    tkey = (*key, sz)
    with _CACHE_LOCK:
        if (cached := _THUMB_CACHE.get(tkey)) is not None:
            _THUMB_CACHE.move_to_end(tkey)
            return cached
        motion_cached = _MOTION_CACHE.get(key)
    if (img := _decode_raw_rgb(frame, prefer_motion=True, allow_jpeg=True)) is None:
        if motion_cached is None:
            return None
        raw = motion_cached.convert("L").resize(sz, Image.Resampling.BILINEAR).tobytes()
        with _CACHE_LOCK:
            _lru_put(_THUMB_CACHE, tkey, raw, _MAX_THUMB_CACHE)
        return raw
    _populate_caches_from_image(key, img, req_thumb=sz)
    with _CACHE_LOCK:
        return _THUMB_CACHE.get(tkey)


def frame_thumb_diff_ratio(
    a: Any, b: Any, *, size: tuple[int, int] = (64, 36), threshold: int = 12
) -> float:
    """Fraction of cached grayscale thumbnail pixels differing by at least ``threshold``."""
    ta, tb = get_frame_gray_thumb(a, size), get_frame_gray_thumb(b, size)
    if not ta or not tb or len(ta) != len(tb):
        return 0.0
    return sum(1 for x, y in zip(ta, tb, strict=False) if abs(x - y) >= threshold) / float(len(ta))


def _resolve_frame_dims(frame: Any) -> tuple[int, int] | None:
    mw, mh = int(getattr(frame, "motion_width", 0) or 0), int(getattr(frame, "motion_height", 0) or 0)
    rw, rh = int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0)
    w, h = (mw, mh) if (mw > 0 and mh > 0 and getattr(frame, "motion_rgb", None)) else (rw, rh)
    if w > 0 and h > 0:
        return w, h
    if (img := _decode_raw_rgb(frame, prefer_motion=True, allow_jpeg=True)) is None:
        return None
    if (key := _frame_source_key(frame, prefer_motion=True, allow_jpeg=True)) is not None:
        _populate_caches_from_image(key, img)
    return img.size


def frame_gray_thumb(frame: Any) -> tuple[bytes, int, int, int] | None:
    if frame is None or (dims := _resolve_frame_dims(frame)) is None:
        return None
    tw, th = (_LAND_W, _LAND_H) if dims[0] >= dims[1] else (_THUMB_W, _THUMB_H)
    if (buf := get_frame_gray_thumb(frame, (tw, th))) is None:
        return None
    return buf, tw * th, tw, th


def thumb_diff_metrics(
    a_bytes: bytes, b_bytes: bytes, *, width: int = _THUMB_W, height: int = _THUMB_H
) -> tuple[float, float, float]:
    if not a_bytes or len(a_bytes) != len(b_bytes) or width <= 0 or height <= 0:
        return 0.0, 0.0, 0.0
    ia = Image.frombytes("L", (width, height), a_bytes)
    ib = Image.frombytes("L", (width, height), b_bytes)
    fm, tm, _, mb, _ = _luma_diff_stats(ia, ib, top_rows=max(4, height // 5), bot_rows=max(2, height // 10))
    return fm, mb, tm


def compute_luma_delta(a: DeviceFrame | None, b: DeviceFrame | None) -> float:
    ta, tb = frame_gray_thumb(a), frame_gray_thumb(b)
    if ta is None or tb is None or ta[2:] != tb[2:]:
        return 0.0
    fm, _, _ = thumb_diff_metrics(ta[0], tb[0], width=ta[2], height=ta[3])
    return round(fm, 3)


class MotionGate:
    """Pure-Pillow macroblock luma/RGB motion detector (zero NumPy/OpenCV)."""

    def __init__(self, cols: int = 8, rows: int = 16, block_thresh: float = 10.0) -> None:
        self.cols = max(2, int(cols))
        self.rows = max(2, int(rows))
        self.block_thresh = float(block_thresh)

    def _to_gray(self, frame: DeviceFrame | None, size: tuple[int, int] = (64, 36)) -> bytes | None:
        return get_frame_gray_thumb(frame, size)

    def compare(
        self,
        a: DeviceFrame | None,
        b: DeviceFrame | None,
        *,
        mode: Literal["motion", "full"] = "motion",
        top_crop: float = 0.0,
        bottom_crop: float = 0.0,
    ) -> MotionDiffResult:
        if mode not in ("motion", "full"):
            raise ValueError(f"Unsupported compare mode: {mode!r}")
        tc, bc = float(top_crop), float(bottom_crop)
        if tc < 0.0 or bc < 0.0 or tc + bc >= 1.0:
            raise ValueError(f"Invalid crop fractions: top_crop={tc}, bottom_crop={bc}")
        prefer_motion = mode == "motion"
        ia = _frame_image(a, prefer_motion=prefer_motion, allow_jpeg=True, scale_motion=prefer_motion) if a is not None else None
        ib = _frame_image(b, prefer_motion=prefer_motion, allow_jpeg=True, scale_motion=prefer_motion) if b is not None else None
        if ia is None or ib is None:
            return MotionDiffResult(0.0, 0, self.cols * self.rows, 0.0, 0.0)
        if ia.size != ib.size:
            ib = ib.resize(ia.size, Image.Resampling.BILINEAR)
        if tc > 0.0 or bc > 0.0:
            w, h = ia.size
            py0 = max(0, min(h - 1, int(round(h * tc))))
            py1 = max(py0 + 1, min(h, int(round(h * (1.0 - bc)))))
            ia, ib = ia.crop((0, py0, w, py1)), ib.crop((0, py0, w, py1))
        diff = ImageChops.difference(ia, ib)
        changed, l1_tot, samples, _ = _block_diff(diff, self.cols, self.rows, channels=3, thresh=self.block_thresh, step_div=4)
        total_blocks = self.cols * self.rows
        std_a = float(ImageStat.Stat(ia.convert("L")).stddev[0])
        std_b = float(ImageStat.Stat(ib.convert("L")).stddev[0])
        return MotionDiffResult(
            changed_ratio=changed / float(max(1, total_blocks)),
            changed_blocks=changed,
            total_blocks=total_blocks,
            mean_l1=(l1_tot / float(max(1, samples))),
            contrast_delta=round(abs(std_b - std_a), 4),
        )

    def compute_band_changed_ratio(self, a: DeviceFrame, b: DeviceFrame, y0_norm: float, y1_norm: float) -> float:
        ia, ib = _as_motion_image(a, allow_jpeg=True), _as_motion_image(b, allow_jpeg=True)
        if ia is None or ib is None:
            return 0.0
        if ia.size != ib.size:
            ib = ib.resize(ia.size, Image.Resampling.BILINEAR)
        w, h = ia.size
        py0, py1 = max(0, int(round(h * y0_norm))), min(h, int(round(h * y1_norm)))
        if py1 <= py0:
            return 0.0
        diff = ImageChops.difference(ia.crop((0, py0, w, py1)), ib.crop((0, py0, w, py1)))
        rows = max(1, int(math.ceil((py1 - py0) / max(1, h // self.rows))))
        ch, _, _, _ = _block_diff(diff, self.cols, rows, channels=3, thresh=self.block_thresh, step_div=4)
        return ch / float(max(1, self.cols * rows))

    def _blank(
        self,
        frame: DeviceFrame,
        crop: tuple[float, float, float, float] | None = None,
        *,
        hi: float = 244.0,
        lo: float = 12.0,
        std: float = 6.5,
        motion: bool = False,
        default: bool = False,
        min_crop: bool = False,
        block_ratio: float = 0.0,
        block_std: float = 8.0,
    ) -> bool:
        use_cached = motion or (
            getattr(frame, "rgb", None) is None
            and getattr(frame, "motion_rgb", None) is None
            and bool(getattr(frame, "jpeg_bytes", None))
        )
        if (img := _frame_image(frame, prefer_motion=motion or use_cached, allow_jpeg=True, scale_motion=use_cached)) is None:
            return default
        w, h = img.size
        if crop is not None:
            if w < 20 or h < 20:
                if min_crop:
                    return False
            else:
                x0, y0 = int(round(w * crop[0])), int(round(h * crop[1]))
                img = img.crop((x0, y0, max(x0 + 1, int(round(w * crop[2]))), max(y0 + 1, int(round(h * crop[3])))))
        if _is_uniform_luma(img, hi=hi, lo=lo, max_std=std, max_area=1600 if motion else 4096):
            return True
        if block_ratio > 0.0:
            mean = float(ImageStat.Stat(img.convert("L")).mean[0])
            if mean >= hi - 4.0 or mean <= lo + 4.0:
                ratio = _blank_block_ratio(
                    img, hi=max(0.0, hi - 8.0), lo=min(255.0, lo + 8.0), max_std=max(float(std), float(block_std))
                )
                if ratio >= block_ratio:
                    return True
        return False

    def is_visual_blank_screen(self, frame: DeviceFrame) -> bool:
        return self._blank(frame, default=True, block_ratio=0.90)

    def is_interior_blank_screen(self, frame: DeviceFrame) -> bool:
        return self._blank(
            frame, (0.15, 0.08, 0.95, 0.88), std=8.0, motion=True, block_ratio=0.88, block_std=8.0
        )

    def is_body_blank(self, frame: DeviceFrame) -> bool:
        return self._blank(frame, (0.18, 0.30, 0.82, 0.84), hi=238.0, lo=18.0, std=2.5, motion=True, min_crop=True)

    def chrome_band_max(self, a: DeviceFrame, b: DeviceFrame) -> float:
        return max(self.compute_band_changed_ratio(a, b, 0.03, 0.13), self.compute_band_changed_ratio(a, b, 0.89, 0.98))

    def is_video_feed(self, prev_frame: DeviceFrame, curr_frame: DeviceFrame) -> bool:
        ia, ib = _as_motion_image(prev_frame, allow_jpeg=True), _as_motion_image(curr_frame, allow_jpeg=True)
        if ia is None or ib is None or ia.size != ib.size:
            return False
        return (
            self.compute_band_changed_ratio(prev_frame, curr_frame, 0.15, 0.85) >= 0.18
            and self.chrome_band_max(prev_frame, curr_frame) < 0.08
        )


def is_blank_transition_frame(frame: Any, gate: MotionGate | None = None) -> bool:
    """Detect uniform or mostly-blank transition frames that should never become terminal evidence."""
    if frame is None:
        return False
    g = gate if gate is not None else MotionGate()
    return bool(g.is_interior_blank_screen(frame) or g.is_visual_blank_screen(frame))


def pick_recent_non_blank_frame(frames: Sequence[Any], *, gate: MotionGate | None = None) -> Any | None:
    """Return the most recent non-blank frame from a chronological sequence, or None."""
    g = gate if gate is not None else MotionGate()
    for frame in reversed(frames):
        if frame is not None and not is_blank_transition_frame(frame, g):
            return frame
    return None


def has_feed_nav_onset(motion: MotionGate, ref_frame: DeviceFrame, next_frame: DeviceFrame, net_diff: float) -> bool:
    return net_diff >= 0.22 or motion.chrome_band_max(ref_frame, next_frame) >= 0.08


_SETTLE_PROFILES = {
    (True, "type"): (120, 45, 300, 0.005, 0, False),
    (True, "open"): (900, 100, 2000, 0.02, 120, True),
    (True, "tap"): (140, 55, 550, 0.015, 30, True),
    (True, "scroll"): (180, 65, 550, 0.015, 0, True),
    (False, "type"): (260, 75, 550, 0.015, 0, False),
    (False, "open"): (1800, 120, 3200, 0.05, 400, True),
    (False, "tap"): (280, 75, 1100, 0.05, 60, True),
    (False, "scroll"): (320, 80, 1150, 0.05, 0, True),
}


def resolve_settle_options(verb: str, is_video_feed: bool = False, platform: DevicePlatform = "android") -> SettleOptions:
    from skydive_ext.extensions import get_active_extension

    if (v := verb.strip().lower()) == "back":
        opts = SettleOptions(320 if platform == "android" else 360, 80, 1150, 0.05, 0.055, 0, None, is_video_feed)
    else:
        b = (
            "type" if v in ("type", "clear_text")
            else "open" if v in ("open_url", "relaunch", "open_app")
            else "tap" if v in ("click", "tap", "long_press")
            else "scroll"
        )
        o, q, t, r, dw, av = _SETTLE_PROFILES[(platform == "web", b)]
        opts = SettleOptions(o, q, t, r, 0.055, dw, None, is_video_feed if av else False)
    policy = get_active_extension().settle_policy
    if policy is not None and policy.resolve_options is not None:
        return policy.resolve_options(verb, is_video_feed, platform, opts)
    return opts


def compute_proportional_scroll_span(
    anchor_x: float,
    anchor_y: float,
    dx: float,
    dy: float,
    frame_w: int | None = None,
    frame_h: int | None = None,
) -> tuple[float, float, float, float]:
    ax, ay = max(0.08, min(0.92, anchor_x)), max(0.10, min(0.90, anchor_y))

    def _span(d: float, dim: int | None, anc: float, lo: float, hi: float) -> tuple[float, float]:
        frac = abs(d) / 10.0 if abs(d) <= 10 else abs(d) / float(dim if (dim and dim > 0) else 1000.0)
        half, s = max(0.06, min(0.39, frac * 0.58 if frac > 0 else 0.22)), (-1.0 if d >= 0 else 1.0)
        return max(lo, min(hi, anc - s * half)), max(lo, min(hi, anc + s * half))

    if abs(dy) >= abs(dx):
        ny1, ny2 = _span(dy, frame_h, ay, 0.10, 0.90)
        return ax, ny1, ax, ny2
    nx1, nx2 = _span(dx, frame_w, ax, 0.08, 0.92)
    return nx1, ay, nx2, ay


async def wait_for_settled_frame(
    device: Any, motion: MotionGate, ref_frame: DeviceFrame, opts: SettleOptions | None = None
) -> SettleResult:
    cfg = opts or SettleOptions()
    t0 = time.monotonic()
    cur = ref_frame
    peak_frame: DeviceFrame | None = None
    peak_diff = 0.0
    onset = False
    quiet_since: float | None = None
    last_frame_at = t0
    max_s = max(0.01, cfg.max_total_ms / 1000.0)
    dwell_s = max(0.0, cfg.min_dwell_ms / 1000.0)
    onset_s = max(0.01, cfg.onset_timeout_ms / 1000.0)
    quiet_s = max(0.04, cfg.settle_quiet_ms / 1000.0)
    wait_fn = getattr(device, "wait_for_frame", None)
    has_wait = callable(wait_fn) and bool(inspect.signature(wait_fn).parameters) if callable(wait_fn) else False
    get_latest = getattr(device, "get_latest_frame", None)
    while (now := time.monotonic()) - t0 < max_s:
        elapsed = now - t0
        if not onset:
            phase_rem = max(0.0, onset_s - elapsed)
        else:
            q_ref = quiet_since if quiet_since is not None else last_frame_at
            phase_rem = max(0.0, max(quiet_s - (now - q_ref), dwell_s - elapsed))
        wait_ms = max(15, math.ceil(min(max_s - elapsed, phase_rem) * 1000.0))
        if has_wait:
            nxt = await wait_fn(cur.seq, timeout_ms=wait_ms)
            if nxt is None and callable(get_latest):
                nxt = get_latest()
        else:
            await asyncio.sleep(min(0.04, max(0.01, max_s - elapsed)))
            nxt = get_latest() if callable(get_latest) else None
        if nxt is None or nxt.seq == cur.seq:
            now_after = time.monotonic()
            if not onset and (now_after - t0) >= onset_s:
                break
            if onset:
                q_ref = quiet_since if quiet_since is not None else last_frame_at
                if (now_after - q_ref) >= quiet_s and (now_after - t0) >= dwell_s:
                    break
            if has_wait and nxt is None and (getattr(device, "_stopping", False) or getattr(getattr(device, "ring", None), "_closed", False)):
                break
            continue
        inter = motion.compare(cur, nxt, mode=cfg.mode, top_crop=cfg.top_crop, bottom_crop=cfg.bottom_crop).changed_ratio
        net = motion.compare(ref_frame, nxt, mode=cfg.mode, top_crop=cfg.top_crop, bottom_crop=cfg.bottom_crop).changed_ratio
        last_frame_at = time.monotonic()
        cur = nxt
        if net > peak_diff:
            peak_diff, peak_frame = net, nxt
        if has_feed_nav_onset(motion, ref_frame, nxt, net) if cfg.is_video_feed else (net >= cfg.onset_ratio):
            onset = True
        if onset:
            if inter <= cfg.inter_motion_max:
                quiet_since = quiet_since or time.monotonic()
                if (time.monotonic() - quiet_since) >= quiet_s and (time.monotonic() - t0) >= dwell_s:
                    break
            else:
                quiet_since = None
        elif (time.monotonic() - t0) >= onset_s:
            break

    def _is_newer(cand: DeviceFrame) -> bool:
        return cand is not ref_frame and (cand.seq != ref_frame.seq or float(getattr(cand, "ts", 0.0) or 0.0) > float(getattr(ref_frame, "ts", 0.0) or 0.0))

    if not _is_newer(cur):
        latest = get_latest() if callable(get_latest) else None
        stream_healthy = (
            (not bool(getattr(device, "uses_dirty_rect", False)))
            and bool(getattr(device, "_control_connected", False))
            and (latest is not None)
            and int(getattr(cur, "seq", 0) or 0) > 0
            and (getattr(cur, "rgb", None) is not None or bool(getattr(cur, "jpeg_bytes", b"")))
        )
        if not stream_healthy:
            capture_fn = getattr(device, "capture_screen_frame", None)
            if callable(capture_fn):
                with contextlib.suppress(Exception):
                    fresh = await capture_fn(seq=int(getattr(ref_frame, "seq", 0) or 0) + 1)
                    if fresh is not None and _is_newer(fresh):
                        cur = fresh
    return SettleResult(
        frame=cur,
        diff_from_ref=round(
            motion.compare(ref_frame, cur, mode=cfg.mode, top_crop=cfg.top_crop, bottom_crop=cfg.bottom_crop).changed_ratio,
            4,
        ),
        peak_frame=peak_frame,
        onset_detected=onset,
        elapsed_ms=round((time.monotonic() - t0) * 1000.0, 1),
        fresh_frame=_is_newer(cur),
    )


class TransientPeakDetector:
    """Tracks short-lived visual peaks (banners, toasts, dialogs) using pure-Pillow luma thumbs."""

    def __init__(
        self,
        *,
        max_peaks: int | None = None,
        baseline_adapt_s: float | None = None,
        top_mad: float | None = None,
        top_ratio: float | None = None,
        full_mad: float | None = None,
        local_block_mad: float | None = None,
        local_full_min: float | None = None,
        dedup_dist: tuple[float, float, float] | None = None,
    ) -> None:
        from skydive_ext.extensions import get_active_extension

        policy = get_active_extension().settle_policy
        defs = policy.peak_detector_defaults if policy is not None else {}
        eff_max_peaks = max_peaks if max_peaks is not None else int(defs.get("max_peaks", 4))
        eff_adapt = baseline_adapt_s if baseline_adapt_s is not None else float(defs.get("baseline_adapt_s", 0.65))
        eff_top_mad = top_mad if top_mad is not None else float(defs.get("top_mad", 6.0))
        eff_top_ratio = top_ratio if top_ratio is not None else float(defs.get("top_ratio", 0.14))
        eff_full_mad = full_mad if full_mad is not None else float(defs.get("full_mad", 12.0))
        eff_blk_mad = local_block_mad if local_block_mad is not None else float(defs.get("local_block_mad", 28.0))
        eff_full_min = local_full_min if local_full_min is not None else float(defs.get("local_full_min", 2.0))
        eff_dist = dedup_dist if dedup_dist is not None else tuple(defs.get("dedup_dist", (3.5, 4.5, 16.0)))
        self.max_peaks = max(1, int(eff_max_peaks))
        self.baseline_adapt_s = max(0.1, float(eff_adapt))
        self._th = (eff_top_mad, eff_top_ratio, eff_full_mad, eff_blk_mad, eff_full_min)
        self._dist = eff_dist
        self._policy = policy
        self._lock = threading.Lock()
        self._base: tuple[Image.Image, bool, bool] | None = None
        self._prev: tuple[Image.Image, bool, bool] | None = None
        self._last_seq = -1
        self._vid_streak = 0
        self._active: tuple[PeakSample, tuple[Image.Image, bool, bool]] | None = None
        self._quiet_since: float | None = None
        self._peaks: list[tuple[PeakSample, tuple[Image.Image, bool, bool]]] = []

    def _to_thumb(self, frame: DeviceFrame | None) -> tuple[Image.Image, bool, bool] | None:
        if frame is None or (dims := _resolve_frame_dims(frame)) is None:
            return None
        is_land = dims[0] >= dims[1]
        pol = self._policy
        if is_land:
            tw, th = pol.landscape_thumb_size if (pol and pol.landscape_thumb_size) else (_LAND_W, _LAND_H)
        else:
            tw, th = pol.portrait_thumb_size if (pol and pol.portrait_thumb_size) else (_THUMB_W, _THUMB_H)
        if (buf := get_frame_gray_thumb(frame, (tw, th))) is None:
            return None
        gray = Image.frombytes("L", (tw, th), buf)
        if not is_land and pol and pol.portrait_thumb_crop:
            gray = gray.crop(pol.portrait_thumb_crop)
        return gray, _is_uniform_luma(gray), is_land

    @staticmethod
    def _cmp(a: tuple[Image.Image, bool, bool], b: tuple[Image.Image, bool, bool]) -> tuple[float, float, float, float, float]:
        return _luma_diff_stats(a[0], b[0], top_rows=18 if a[2] else 12, bot_rows=12 if a[2] else 6)

    def reset(self, baseline_frame: DeviceFrame | None = None) -> None:
        th = self._to_thumb(baseline_frame)
        with self._lock:
            self._base = self._prev = th
            self._last_seq = int(getattr(baseline_frame, "seq", 0) or 0) if baseline_frame is not None else -1
            self._vid_streak, self._active, self._quiet_since = 0, None, None
            self._peaks.clear()

    def set_baseline(self, frame: DeviceFrame | None) -> None:
        if (th := self._to_thumb(frame)) is None or th[1]:
            return
        with self._lock:
            self._commit_locked()
            self._base, self._prev, self._quiet_since, self._vid_streak = th, th, None, 0
            if (seq := int(getattr(frame, "seq", 0) or 0)) > 0:
                self._last_seq = seq

    def _commit_locked(self) -> PeakSample | None:
        active, self._active, self._quiet_since = self._active, None, None
        if active is None:
            return None
        cs, ct = active
        for i, (es, et) in enumerate(self._peaks):
            if ct[0].size == et[0].size:
                fm, tm, _, mb, _ = self._cmp(ct, et)
                if fm < self._dist[0] and tm < self._dist[1] and mb < self._dist[2]:
                    if cs.score > es.score:
                        self._peaks[i] = (cs, ct)
                        return cs
                    return None
        self._peaks.append((cs, ct))
        if len(self._peaks) > self.max_peaks:
            self._peaks.pop(min(range(len(self._peaks)), key=lambda i: self._peaks[i][0].score))
        return cs

    def observe(
        self,
        frame: DeviceFrame | None,
        *,
        video_time_ms: float | None = None,
        now: float | None = None,
    ) -> PeakSample | None:
        if frame is None or not (
            getattr(frame, "jpeg_bytes", None)
            or _valid_plane(getattr(frame, "rgb", None), int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0))
        ):
            return None
        seq = int(getattr(frame, "seq", 0) or 0)
        with self._lock:
            if seq > 0 and seq == self._last_seq:
                return None
            if seq > 0:
                self._last_seq = seq
        if (th := self._to_thumb(frame)) is None:
            return None
        t_now = time.monotonic() if now is None else float(now)
        with self._lock:
            if self._base is None:
                self._base, self._prev = (None if th[1] else th), th
                return None
            inf, itop, _, _, imid = self._cmp(self._prev or self._base, th)
            self._prev = th
            if imid >= 7.0 and itop < 4.0:
                self._vid_streak = min(10, self._vid_streak + 1)
            elif imid < 3.0:
                self._vid_streak = max(0, self._vid_streak - 1)
            if th[1]:
                self._quiet_since = None
                return None
            is_vid = self._vid_streak >= 3
            fm, tm, tr, mb, _ = self._cmp(self._base, th)
            t_mad, t_rat, f_mad, lb_mad, lf_min = self._th
            hit = (
                (tr >= t_rat and tm >= t_mad)
                or fm >= (22.0 if is_vid else f_mad)
                or (not is_vid and mb >= lb_mad and fm >= lf_min)
            )
            if not hit:
                return self._commit_locked() if self._active is not None else None
            score = round(max(tm * 1.4, fm * 1.2, mb * 0.45) * (1.15 if inf < 4.0 else 1.0), 2)
            sample = PeakSample(
                frame,
                score,
                round(fm, 2),
                round(tm, 2),
                round(tr, 3),
                round(mb, 2),
                float(getattr(frame, "ts", 0.0) or time.time()),
                video_time_ms,
            )
            if self._active is None or sample.score > self._active[0].score:
                self._active = (sample, th)
            if inf >= 3.0:
                self._quiet_since = None
            elif self._quiet_since is None:
                self._quiet_since = t_now
            elif (t_now - self._quiet_since) >= self.baseline_adapt_s:
                committed, self._base = self._commit_locked(), th
                return committed
            return None

    def _collect(self, *, clear: bool) -> list[PeakSample]:
        with self._lock:
            self._commit_locked()
            ordered = sorted((s for s, _ in self._peaks), key=lambda s: (s.ts, int(getattr(s.frame, "seq", 0) or 0)))
            if clear:
                self._peaks.clear()
            return ordered

    def flush_peaks(self) -> list[PeakSample]:
        return self._collect(clear=False)

    def drain_peaks(self) -> list[PeakSample]:
        return self._collect(clear=True)
