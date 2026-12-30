"""Model-driven 1:1 native HD ROI crop review for fine-grained visual assertions (zero OCR/NumPy/OpenCV)."""

from __future__ import annotations

import contextlib
import io
import math
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.h264_decoder import encode_rgb_to_jpeg, parse_jpeg_dimensions

MAX_ROI_CROPS_PER_STAGE = 3
NATIVE_CKPT_QUALITY = 92
NATIVE_CKPT_FALLBACK_QUALITY = 82
NATIVE_CKPT_MAX_BYTES = 3_000_000
MIN_ROI_PIXELS = 24
MAX_ROI_PIXELS = 1200
MIN_BOX_NORM_SPAN = 0.005


@dataclass(frozen=True)
class RoiCropEvidence:
    frame_path: str
    crop_path: str
    box_norm: tuple[float, float, float, float]
    scale: float = 1.0
    purpose: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "framePath": self.frame_path,
            "cropPath": self.crop_path,
            "boxNorm": [round(float(v), 4) for v in self.box_norm],
            "scale": round(float(self.scale), 4),
            "purpose": self.purpose,
        }


def normalize_box_norm(raw_box: Any) -> tuple[float, float, float, float] | None:
    if not isinstance(raw_box, list | tuple) or len(raw_box) != 4:
        return None
    if any(isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(float(v)) for v in raw_box):
        return None
    v = [max(0.0, min(1.0, float(x))) for x in raw_box]
    x1, x2, y1, y2 = min(v[0], v[2]), max(v[0], v[2]), min(v[1], v[3]), max(v[1], v[3])
    return (round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)) if (x2 - x1) >= MIN_BOX_NORM_SPAN and (y2 - y1) >= MIN_BOX_NORM_SPAN else None


def parse_roi_requests(raw: Any, *, max_items: int = MAX_ROI_CROPS_PER_STAGE) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or max_items <= 0:
        return []
    parsed: list[dict[str, Any]] = []
    seen: set[tuple[float, float, float, float]] = set()
    for it in raw:
        if len(parsed) >= max_items:
            break
        if isinstance(it, dict) and (box := normalize_box_norm(it.get("boxNorm") if "boxNorm" in it else it.get("box_norm"))) and box not in seen:
            seen.add(box)
            parsed.append({"boxNorm": list(box), "purpose": str(it.get("purpose") or it.get("reason") or "").strip()[:120]})
    return parsed


def _open_pil(source: ScreenFrame | bytes | Path | Image.Image) -> Image.Image:
    if isinstance(source, Image.Image):
        return source.convert("RGB")
    if isinstance(source, Path | bytes | bytearray | memoryview):
        with Image.open(source if isinstance(source, Path) else io.BytesIO(bytes(source))) as im:
            return im.convert("RGB")
    rgb = getattr(source, "rgb", None)
    w, h = int(getattr(source, "width", 0) or 0), int(getattr(source, "height", 0) or 0)
    if rgb and w > 0 and h > 0 and len(rgb) in (w * h * 3, w * h * 4):
        return Image.frombytes("RGB" if len(rgb) == w * h * 3 else "RGBA", (w, h), bytes(rgb)).convert("RGB")
    if jpeg := getattr(source, "jpeg_bytes", None):
        with Image.open(io.BytesIO(jpeg)) as im:
            return im.convert("RGB")
    if (saved := getattr(source, "saved_path", None)) and Path(str(saved)).is_file():
        with Image.open(str(saved)) as im:
            return im.convert("RGB")
    raise ValueError("No readable image data in ROI crop source")


def crop_roi_frame(
    source: ScreenFrame | bytes | Path | Image.Image,
    box_norm: tuple[float, float, float, float],
    *,
    output_path: Path,
    frame_path: str = "",
    purpose: str = "",
) -> tuple[ScreenFrame, RoiCropEvidence]:
    img = _open_pil(source)
    w, h = img.size
    x1, y1 = max(0, int(math.floor(box_norm[0] * w))), max(0, int(math.floor(box_norm[1] * h)))
    x2, y2 = min(w, int(math.ceil(box_norm[2] * w))), min(h, int(math.ceil(box_norm[3] * h)))
    if x2 - x1 < MIN_ROI_PIXELS:
        cx = (x1 + x2) // 2
        x1, x2 = max(0, cx - MIN_ROI_PIXELS // 2), min(w, cx + MIN_ROI_PIXELS // 2)
    if y2 - y1 < MIN_ROI_PIXELS:
        cy = (y1 + y2) // 2
        y1, y2 = max(0, cy - MIN_ROI_PIXELS // 2), min(h, cy + MIN_ROI_PIXELS // 2)
    cropped = img.crop((x1, y1, max(x1 + 1, x2), max(y1 + 1, y2)))
    scale = 1.0
    if max(cropped.size) > MAX_ROI_PIXELS:
        scale = MAX_ROI_PIXELS / float(max(cropped.size))
        cropped = cropped.resize(
            (max(1, int(round(cropped.width * scale))), max(1, int(round(cropped.height * scale)))),
            Image.Resampling.LANCZOS,
        )
    buf = io.BytesIO()
    cropped.save(buf, format="JPEG", quality=92)
    jpg = buf.getvalue()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(jpg)
    ev = RoiCropEvidence(
        frame_path=frame_path,
        crop_path=str(output_path),
        box_norm=box_norm,
        scale=scale,
        purpose=purpose,
    )
    fr = ScreenFrame(jpg, cropped.width, cropped.height, mime_type="image/jpeg", saved_path=str(output_path))
    return fr, ev


def capture_native_checkpoint(
    frame: ScreenFrame | None,
    *,
    reporter: Any | None = None,
    stage_index: int,
    device: Any | None = None,
    quality: int = NATIVE_CKPT_QUALITY,
    max_bytes: int = NATIVE_CKPT_MAX_BYTES,
) -> tuple[ScreenFrame | None, str | None]:
    del device
    if frame is None:
        return None, None
    ow, oh = int(getattr(frame, "width", 0) or 0), int(getattr(frame, "height", 0) or 0)
    q = max(50, min(95, int(quality)))
    if (rgb := getattr(frame, "rgb", None)) and ow > 0 and oh > 0 and len(rgb) == ow * oh * 3:
        jpg, ow, oh = encode_rgb_to_jpeg(bytes(rgb), ow, oh, max_edge=0, quality=q)
        if max_bytes > 0 and len(jpg) > max_bytes:
            jpg, ow, oh = encode_rgb_to_jpeg(bytes(rgb), ow, oh, max_edge=0, quality=min(q, NATIVE_CKPT_FALLBACK_QUALITY))
    elif raw_jpg := getattr(frame, "jpeg_bytes", None):
        jpg = bytes(raw_jpg)
        if dims := parse_jpeg_dimensions(jpg):
            ow, oh = dims
    else:
        return frame, None
    rel_path: str | None = None
    if reporter is not None and callable(getattr(reporter, "save_checkpoint_frame", None)):
        with contextlib.suppress(Exception):
            rel_path = reporter.save_checkpoint_frame(stage_index, jpg, suffix="native", quality=q)
    return ScreenFrame(jpg, ow, oh, seq=int(getattr(frame, "seq", 0) or 0), ts=float(getattr(frame, "ts", 0.0) or 0.0), saved_path=rel_path), rel_path


async def run_roi_followup_audit(
    *,
    stage_index: int,
    roi_requests: list[dict[str, Any]],
    base_prompt: str,
    main_frame: ScreenFrame,
    context_frames: list[ScreenFrame],
    frame_labels: list[str],
    call_tier_fn: Callable[..., Awaitable[tuple[str, dict[str, Any] | None, str]]],
    system_prompt: str,
    max_tokens: int,
    run_dir: Path | None = None,
) -> tuple[dict[str, Any] | None, str, list[dict[str, Any]]]:
    if not roi_requests or run_dir is None:
        return None, "", []
    crop_dir = Path(run_dir) / "frames"
    crop_frames: list[ScreenFrame] = []
    crop_labels: list[str] = []
    evidence: list[dict[str, Any]] = []
    for idx, req in enumerate(roi_requests[:MAX_ROI_CROPS_PER_STAGE], start=1):
        box = normalize_box_norm(req.get("boxNorm"))
        if box is None:
            continue
        out_path = crop_dir / f"roi_S{stage_index:02d}_{idx}.jpg"
        fr, ev = crop_roi_frame(main_frame, box, output_path=out_path, frame_path=str(getattr(main_frame, "saved_path", "") or ""), purpose=str(req.get("purpose") or ""))
        crop_frames.append(fr)
        crop_labels.append(f"ROI_{idx}: {ev.purpose or 'zoom'}")
        evidence.append({**ev.to_dict(), "cropPath": f"frames/{out_path.name}"})
    if not crop_frames:
        return None, "", []
    prompt = base_prompt + "\n\n[ROI Follow-up]\nHigh-resolution cropped regions are attached. Re-evaluate the verdict strictly from the evidence."
    _, parsed, model_name = await call_tier_fn(
        is_tier2=True,
        prompt_text=prompt,
        frame=crop_frames[-1],
        context_frames=[*context_frames, main_frame, *crop_frames[:-1]],
        system_prompt=system_prompt,
        max_tokens=max_tokens,
        frame_labels=[*frame_labels, "MAIN", *crop_labels],
    )
    return parsed, model_name, evidence
