"""Pure zero-mock tests for MotionGate, blank detection, scroll span, and TransientPeakDetector."""

from __future__ import annotations

import asyncio
import io

import pytest
from PIL import Image, ImageDraw

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.devices.settle import (
    MotionGate,
    SettleOptions,
    TransientPeakDetector,
    compute_proportional_scroll_span,
    is_blank_transition_frame,
    pick_recent_non_blank_frame,
    wait_for_settled_frame,
)


def _solid_frame(rgb: tuple[int, int, int], seq: int, w: int = 72, h: int = 128) -> DeviceFrame:
    raw = Image.new("RGB", (w, h), rgb).tobytes()
    return DeviceFrame(b"", w, h, seq=seq, rgb=raw)


def _split_frame(top_rgb: tuple[int, int, int], bot_rgb: tuple[int, int, int], seq: int, w: int = 72, h: int = 128) -> DeviceFrame:
    im = Image.new("RGB", (w, h), bot_rgb)
    im.paste(Image.new("RGB", (w, h // 4), top_rgb), (0, 0))
    return DeviceFrame(b"", w, h, seq=seq, rgb=im.tobytes())


def test_motion_gate_compare_and_blank_detection() -> None:
    gate = MotionGate()
    white1 = _solid_frame((250, 250, 250), seq=1)
    white2 = _solid_frame((250, 250, 250), seq=2)
    dark = _solid_frame((15, 15, 15), seq=3)
    mixed = _split_frame((250, 20, 20), (20, 240, 20), seq=4)

    assert gate.compare(white1, white2).changed_ratio == 0.0
    assert gate.compare(white1, dark).changed_ratio > 0.9
    assert gate.is_visual_blank_screen(white1) is True
    assert gate.is_visual_blank_screen(mixed) is False


def test_scroll_span_bounds_and_peak_detector() -> None:
    x1, y1, x2, y2 = compute_proportional_scroll_span(0.5, 0.5, 0.0, 400.0, 1080, 1920)
    assert x1 == x2 == 0.5
    assert 0.10 <= y1 <= 0.90 and 0.10 <= y2 <= 0.90 and y1 > y2

    det = TransientPeakDetector(baseline_adapt_s=0.2)
    base = _split_frame((40, 40, 40), (120, 120, 120), seq=1)
    banner = _split_frame((250, 250, 250), (120, 120, 120), seq=2)
    det.observe(base, now=0.0)
    det.observe(banner, now=0.1)
    det.observe(banner, now=0.5)
    peaks = det.drain_peaks()
    assert len(peaks) >= 1
    assert peaks[0].top_band_mad > 10.0


def test_burst_frame_sampler_and_timeline_selection() -> None:
    from skydive_ext.engine.temporal_audit import (
        BurstFrameSampler,
        frame_gray_thumb,
        sample_timeline_frames,
    )

    base = DeviceFrame(b"", 72, 128, seq=1, ts=10.0, rgb=_split_frame((40, 40, 40), (120, 120, 120), seq=1).rgb)
    mid = DeviceFrame(b"", 72, 128, seq=2, ts=10.3, rgb=_split_frame((250, 250, 250), (120, 120, 120), seq=2).rgb)
    end = DeviceFrame(b"", 72, 128, seq=3, ts=10.6, rgb=_solid_frame((250, 250, 250), seq=3).rgb)
    th_mid, th_end = frame_gray_thumb(mid), frame_gray_thumb(end)
    assert th_mid is not None and th_mid[1] is False
    assert th_end is not None and th_end[1] is True

    sampler = BurstFrameSampler(max_frames=4, min_interval_ms=100.0)
    sampler.reset(base)
    assert sampler.observe(mid, video_time_ms=300.0) is not None
    assert sampler.observe(end, video_time_ms=600.0) is not None
    bursts = sampler.flush()
    assert len(bursts) == 2 and bursts[0].luma_delta > 0.0

    tl = sample_timeline_frames([
        {"frame": base, "action": "stage_start"},
        {"frame": mid, "action": "scroll down"},
        {"frame": end, "action": "stage_settled"},
    ], max_frames=3)
    assert len(tl) == 3


def test_motion_gate_mean_l1_exact_and_contrast_delta() -> None:
    gate = MotionGate()
    a = _solid_frame((10, 20, 30), seq=1)
    b = _solid_frame((40, 20, 90), seq=2)
    diff = gate.compare(a, b)
    assert diff.mean_l1 == pytest.approx(30.0, abs=1e-6)
    assert diff.contrast_delta == 0.0

    flat = _solid_frame((128, 128, 128), seq=3)
    im = Image.new("RGB", (72, 128), (255, 255, 255))
    im.paste(Image.new("RGB", (72, 64), (0, 0, 0)), (0, 0))
    split = DeviceFrame(b"", 72, 128, seq=4, rgb=im.tobytes())
    assert gate.compare(flat, split).contrast_delta > 100.0


def test_motion_gate_compare_full_mode_and_crops() -> None:
    gate = MotionGate()
    motion_gray = Image.new("RGB", (64, 128), (100, 100, 100)).tobytes()
    full_a = Image.new("RGB", (144, 256), (100, 100, 100)).tobytes()
    full_b = Image.new("RGB", (144, 256), (200, 200, 200)).tobytes()
    fa = DeviceFrame(b"", 144, 256, seq=1, rgb=full_a, motion_rgb=motion_gray, motion_width=64, motion_height=128)
    fb = DeviceFrame(b"", 144, 256, seq=2, rgb=full_b, motion_rgb=motion_gray, motion_width=64, motion_height=128)

    motion_diff = gate.compare(fa, fb, mode="motion")
    full_diff = gate.compare(fa, fb, mode="full")
    assert motion_diff.changed_ratio == 0.0 and motion_diff.mean_l1 == 0.0
    assert full_diff.changed_ratio == 1.0 and full_diff.mean_l1 == pytest.approx(100.0, abs=1e-6)

    base_im = Image.new("RGB", (64, 128), (120, 120, 120))
    bar_im = base_im.copy()
    bar_im.paste(Image.new("RGB", (64, 10), (250, 250, 250)), (0, 0))
    bar_im.paste(Image.new("RGB", (64, 10), (10, 10, 10)), (0, 118))
    f1 = DeviceFrame(b"", 64, 128, seq=3, rgb=base_im.tobytes())
    f2 = DeviceFrame(b"", 64, 128, seq=4, rgb=bar_im.tobytes())
    assert gate.compare(f1, f2).changed_ratio > 0.0
    cropped = gate.compare(f1, f2, top_crop=0.12, bottom_crop=0.12)
    assert cropped.changed_ratio == 0.0 and cropped.mean_l1 == 0.0

    with pytest.raises(ValueError):
        gate.compare(f1, f2, mode="invalid")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        gate.compare(f1, f2, top_crop=0.6, bottom_crop=0.5)


def test_wait_for_settled_frame_video_feed_uses_has_feed_nav_onset() -> None:
    class _SeqDevice:
        def __init__(self, frames: list[DeviceFrame]) -> None:
            self._frames = frames
            self._idx = 0

        def get_latest_frame(self) -> DeviceFrame | None:
            return self._frames[min(self._idx, len(self._frames) - 1)] if self._frames else None

        async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
            del timeout_ms
            for i, fr in enumerate(self._frames):
                if fr.seq > after_seq:
                    self._idx = i
                    return fr
            await asyncio.sleep(0.01)
            return None

    gate = MotionGate()
    ref_im = Image.new("RGB", (64, 128), (100, 100, 100))
    # Change only a small interior band (net_diff ~0.125: above onset_ratio 0.05, below 0.22, chrome unchanged).
    vid_im = ref_im.copy()
    vid_im.paste(Image.new("RGB", (64, 16), (220, 220, 220)), (0, 56))
    # Change chrome top band (triggers chrome_band_max >= 0.08).
    nav_im = ref_im.copy()
    nav_im.paste(Image.new("RGB", (64, 16), (220, 220, 220)), (0, 4))

    ref = DeviceFrame(b"", 64, 128, seq=1, rgb=ref_im.tobytes())
    vid = DeviceFrame(b"", 64, 128, seq=2, rgb=vid_im.tobytes())
    nav = DeviceFrame(b"", 64, 128, seq=3, rgb=nav_im.tobytes())

    r_plain = asyncio.run(
        wait_for_settled_frame(_SeqDevice([vid]), gate, ref, SettleOptions(onset_timeout_ms=60, settle_quiet_ms=40, max_total_ms=140, is_video_feed=False))
    )
    r_video_mid = asyncio.run(
        wait_for_settled_frame(_SeqDevice([vid]), gate, ref, SettleOptions(onset_timeout_ms=60, settle_quiet_ms=40, max_total_ms=140, is_video_feed=True))
    )
    r_video_nav = asyncio.run(
        wait_for_settled_frame(_SeqDevice([nav]), gate, ref, SettleOptions(onset_timeout_ms=60, settle_quiet_ms=40, max_total_ms=140, is_video_feed=True))
    )
    r_cropped = asyncio.run(
        wait_for_settled_frame(_SeqDevice([nav]), gate, ref, SettleOptions(onset_timeout_ms=60, settle_quiet_ms=40, max_total_ms=140, top_crop=0.2))
    )
    assert r_plain.onset_detected is True
    assert r_video_mid.onset_detected is False
    assert r_video_nav.onset_detected is True
    assert r_cropped.onset_detected is False


def test_blank_transition_detection_catches_mostly_white_band_and_picks_recent_valid() -> None:
    def _frame(img: Image.Image, seq: int) -> DeviceFrame:
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=65)
        return DeviceFrame(buf.getvalue(), img.width, img.height, seq=seq, mime_type="image/jpeg")

    damaged = Image.new("RGB", (1470, 827), (245, 245, 245))
    draw = ImageDraw.Draw(damaged)
    draw.rectangle((400, 350, 700, 450), fill=(210, 210, 210))
    draw.rectangle((30, 827 - 70, 1440, 827 - 20), fill=(30, 30, 30))
    bad = _frame(damaged, 1)

    valid = Image.new("RGB", (1470, 827), (245, 245, 245))
    vdraw = ImageDraw.Draw(valid)
    for y in range(80, 747, 70):
        vdraw.rectangle((40, y, 1430, y + 18), fill=(45, 45, 45))
        vdraw.rectangle((40, y + 26, 1270, y + 36), fill=(90, 90, 90))
    good = _frame(valid, 2)

    gate = MotionGate()
    assert gate.is_interior_blank_screen(bad) is True
    assert gate.is_interior_blank_screen(good) is False
    assert is_blank_transition_frame(bad, gate) is True
    assert is_blank_transition_frame(good, gate) is False
    assert pick_recent_non_blank_frame([good, bad], gate=gate) is good
    assert pick_recent_non_blank_frame([bad], gate=gate) is None
