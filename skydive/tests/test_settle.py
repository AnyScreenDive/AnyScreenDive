"""Pure zero-mock tests for MotionGate, blank detection, scroll span, and TransientPeakDetector."""

from __future__ import annotations

from PIL import Image

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.devices.settle import (
    MotionGate,
    TransientPeakDetector,
    compute_proportional_scroll_span,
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
