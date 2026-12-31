"""Model-driven 1:1 native HD ROI crop review for fine-grained visual assertions (zero OCR/NumPy/OpenCV)."""

from __future__ import annotations

import contextlib
import html
import io
import math
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.h264_decoder import encode_rgb_to_jpeg, parse_jpeg_dimensions

MAX_ROI_CROPS_PER_STAGE, NATIVE_CKPT_QUALITY, NATIVE_CKPT_FALLBACK_QUALITY = 3, 92, 82
NATIVE_CKPT_MAX_BYTES, MIN_ROI_PIXELS, MAX_ROI_PIXELS, MIN_BOX_NORM_SPAN = 3_000_000, 24, 1200, 0.005


@dataclass(frozen=True)
class RoiCropEvidence:
    frame_path: str
    crop_path: str
    box_norm: tuple[float, float, float, float]
    scale: float = 1.0
    purpose: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "framePath": self.frame_path, "cropPath": self.crop_path,
            "boxNorm": [round(float(v), 4) for v in self.box_norm],
            "scale": round(float(self.scale), 4), "purpose": self.purpose,
        }


def normalize_box_norm(raw_box: Any) -> tuple[float, float, float, float] | None:
    if not isinstance(raw_box, (list, tuple)) or len(raw_box) != 4:
        return None
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)) for v in raw_box):
        return None
    v = [max(0.0, min(1.0, float(x))) for x in raw_box]
    x1, x2, y1, y2 = min(v[0], v[2]), max(v[0], v[2]), min(v[1], v[3]), max(v[1], v[3])
    return (round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)) if (x2 - x1) >= MIN_BOX_NORM_SPAN and (y2 - y1) >= MIN_BOX_NORM_SPAN else None


def parse_roi_requests(raw: Any, *, max_items: int = MAX_ROI_CROPS_PER_STAGE) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or max_items <= 0:
        return []
    parsed, seen = [], set()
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
    if isinstance(source, (Path, bytes, bytearray, memoryview)):
        with Image.open(source if isinstance(source, Path) else io.BytesIO(bytes(source))) as im:
            return im.convert("RGB")
    rgb, w, h = getattr(source, "rgb", None), int(getattr(source, "width", 0) or 0), int(getattr(source, "height", 0) or 0)
    if rgb and w > 0 and h > 0 and len(rgb) in (w * h * 3, w * h * 4):
        return Image.frombytes("RGB" if len(rgb) == w * h * 3 else "RGBA", (w, h), bytes(rgb)).convert("RGB")
    if jpeg := getattr(source, "jpeg_bytes", None):
        with Image.open(io.BytesIO(jpeg)) as im:
            return im.convert("RGB")
    if (saved := getattr(source, "saved_path", None)) and Path(str(saved)).is_file():
        with Image.open(str(saved)) as im:
            return im.convert("RGB")
    raise ValueError("No readable image data in ROI crop source")


def capture_native_checkpoint(
    frame: ScreenFrame | None, *, reporter: Any | None = None, stage_index: int,
    device: Any | None = None, quality: int = NATIVE_CKPT_QUALITY, max_bytes: int = NATIVE_CKPT_MAX_BYTES,
) -> tuple[ScreenFrame | None, str | None]:
    src = frame
    if src is not None and not (getattr(src, "rgb", None) and int(getattr(src, "width", 0) or 0) > 0) and (recent := getattr(ring := getattr(device, "ring", None), "_recent", None)) is not None:
        tseq = int(getattr(src, "seq", 0) or 0)
        with lock if (lock := getattr(ring, "_lock", None)) is not None else contextlib.nullcontext():
            snap = list(recent)
        src = next((c for c in reversed(snap) if getattr(c, "rgb", None) and int(getattr(c, "width", 0) or 0) > 0 and (tseq <= 0 or int(getattr(c, "seq", 0) or 0) == tseq)), src)
    if src is None:
        return None, None
    ow, oh, q = int(getattr(src, "width", 0) or 0), int(getattr(src, "height", 0) or 0), max(50, min(95, int(quality)))
    if (rgb := getattr(src, "rgb", None)) and ow > 0 and oh > 0 and len(rgb) == ow * oh * 3:
        jpg, ow, oh = encode_rgb_to_jpeg(bytes(rgb), ow, oh, max_edge=0, quality=q)
        if max_bytes > 0 and len(jpg) > max_bytes:
            jpg, ow, oh = encode_rgb_to_jpeg(bytes(rgb), ow, oh, max_edge=0, quality=min(q, NATIVE_CKPT_FALLBACK_QUALITY))
    elif raw_jpg := getattr(src, "jpeg_bytes", None):
        jpg = bytes(raw_jpg)
        if dims := parse_jpeg_dimensions(jpg):
            ow, oh = dims
        if max_bytes > 0 and len(jpg) > max_bytes:
            with contextlib.suppress(Exception):
                im = _open_pil(jpg)
                ow, oh, buf = im.size[0], im.size[1], io.BytesIO()
                im.save(buf, format="JPEG", quality=NATIVE_CKPT_FALLBACK_QUALITY, optimize=True)
                jpg = buf.getvalue()
    else:
        return None, None
    if not jpg or ow <= 0 or oh <= 0:
        return None, None
    saved: str | None = None
    if reporter is not None:
        with contextlib.suppress(Exception):
            if hasattr(reporter, "save_checkpoint_frame"):
                saved = str(reporter.save_checkpoint_frame(stage_index, jpg, suffix="native", quality=q))
            elif hasattr(reporter, "save_frame"):
                saved = str(reporter.save_frame(jpg, f"ckpt_S{stage_index:02d}_native.jpg", quality=q))
    rel = saved or f"frames/ckpt_S{stage_index:02d}_native.jpg"
    return ScreenFrame(
        jpeg_bytes=jpg, width=ow, height=oh, seq=int(getattr(src, "seq", 0) or 0),
        ts=float(getattr(src, "ts", 0.0) or time.time()), mime_type="image/jpeg", saved_path=rel,
    ), rel


def crop_native_roi(
    source: ScreenFrame | bytes | Path | Image.Image, box_norm: Sequence[float], *,
    min_px: int = MIN_ROI_PIXELS, max_px: int = MAX_ROI_PIXELS, quality: int = NATIVE_CKPT_QUALITY,
) -> tuple[bytes, tuple[float, float, float, float], float, tuple[int, int]]:
    if (norm := normalize_box_norm(list(box_norm))) is None:
        raise ValueError(f"Invalid normalized ROI box: {box_norm!r}")
    img = _open_pil(source)
    iw, ih = img.size
    if iw <= 0 or ih <= 0:
        raise ValueError("Source image has invalid dimensions")
    emin = max(1, min(int(min_px), iw, ih))

    def _span(a: float, b: float, lim: int) -> tuple[int, int]:
        p1, p2 = max(0, min(lim - 1, int(math.floor(a * lim)))), max(1, min(lim, int(math.ceil(b * lim))))
        if (p2 - p1) >= emin:
            return p1, p2
        p2 = min(lim, max(0, int(round((p1 + p2) / 2.0 - emin / 2.0))) + emin)
        return max(0, p2 - emin), p2

    px1, px2 = _span(norm[0], norm[2], iw)
    py1, py2 = _span(norm[1], norm[3], ih)
    cropped = img.crop((px1, py1, px2, py2))
    ow, oh, scale, emax = cropped.size[0], cropped.size[1], 1.0, max(emin, int(max_px))
    if (longest := max(ow, oh)) > emax:
        scale = emax / float(longest)
        ow, oh = max(2, int(round(ow * scale))), max(2, int(round(oh * scale)))
        cropped = cropped.resize((ow, oh), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    cropped.save(buf, format="JPEG", quality=max(50, min(95, int(quality))), optimize=True)
    return buf.getvalue(), (round(px1 / float(iw), 4), round(py1 / float(ih), 4), round(px2 / float(iw), 4), round(py2 / float(ih), 4)), round(scale, 4), (ow, oh)


def build_roi_prompt_hint(native_frame_path: str | None, native_dims: tuple[int, int] | None = None, *, english: bool = False) -> str:
    if not native_frame_path:
        return ""
    if english:
        dim = f" (native {native_dims[0]}x{native_dims[1]})" if native_dims and native_dims[0] > 0 and native_dims[1] > 0 else ""
        return (
            f'\nHD ROI zoom{dim}: if tiny badges, dots, strikethroughs, or dense small text are hard to read in the scaled screenshot, '
            'include optional `"roi_requests": [{"boxNorm": [x1, y1, x2, y2], "purpose": "reason"}]` (max 3, normalized 0..1) '
            'to inspect 1:1 native crops; omit `roi_requests` when the full frame is already clear.'
        )
    dim = f"（原图分辨率 {native_dims[0]}×{native_dims[1]}）" if native_dims and native_dims[0] > 0 and native_dims[1] > 0 else ""
    return (
        f'\n高清局部放大能力{dim}：若断言涉及极小角标、红点、删除线、圆角、细小图标或密集小字且整图缩放后难以看清，'
        '可在 JSON 中附带可选字段 `"roi_requests": [{"boxNorm": [x1, y1, x2, y2], "purpose": "核验原因"}]`（最多 3 个，'
        '坐标为 0..1 归一化比例），系统将从原图 1:1 裁切高清局部后发起一次复核；若当前整图证据已足够清晰，请勿填写 `roi_requests`。'
    )


async def maybe_run_roi_followup(
    *, parsed: dict[str, Any] | None, stage_index: int, native_frame: ScreenFrame | None,
    native_frame_path: str | None, base_prompt: str, main_frame: ScreenFrame,
    context_frames: list[ScreenFrame], frame_labels: list[str] | None,
    call_tier_fn: Callable[..., Awaitable[tuple[str, dict[str, Any] | None, str]]],
    system_prompt: str | None = None, max_tokens: int | None = None, expected_key_points: int = 0,
    require_key_points: bool = False, reporter: Any | None = None, run_dir: str | Path | None = None,
    english: bool = False,
) -> tuple[dict[str, Any] | None, str | None, list[dict[str, Any]]]:
    if not isinstance(parsed, dict) or native_frame is None or not native_frame_path:
        return parsed, None, []
    if not (reqs := parse_roi_requests(parsed.get("roi_requests") if "roi_requests" in parsed else parsed.get("roiRequests"))):
        return parsed, None, []
    evs, cframes, clabels, cdescs = [], [], [], []
    for i, req in enumerate(reqs, start=1):
        try:
            cbytes, cbox, sc, (cw, ch) = crop_native_roi(native_frame, req["boxNorm"])
        except Exception:
            continue
        fname, cpath = f"roi_S{stage_index:02d}_{i:02d}.jpg", ""
        if reporter is not None and hasattr(reporter, "save_frame"):
            with contextlib.suppress(Exception):
                cpath = str(reporter.save_frame(cbytes, fname, quality=NATIVE_CKPT_QUALITY))
        if not cpath:
            if run_dir is not None:
                (fdir := Path(run_dir) / "frames").mkdir(parents=True, exist_ok=True)
                (fdir / fname).write_bytes(cbytes)
            cpath = f"frames/{fname}"
        purpose = str(req.get("purpose") or (f"HD ROI review #{i}" if english else f"局部高清复核 #{i}")).strip()
        evs.append(RoiCropEvidence(native_frame_path, cpath, cbox, sc, purpose))
        cframes.append(ScreenFrame(jpeg_bytes=cbytes, width=cw, height=ch, seq=i, ts=time.time(), mime_type="image/jpeg", saved_path=cpath))
        clabels.append(
            f"ROI_{i} ({'1:1 native' if abs(sc - 1.0) < 0.001 else f'{sc:.2f}x'} crop · {purpose[:36]})"
            if english else f"ROI_{i} ({'1:1原图' if abs(sc - 1.0) < 0.001 else f'{sc:.2f}x'}裁切 · {purpose[:36]})"
        )
        cdescs.append(f"- ROI_{i} ({cpath}, boxNorm={list(cbox)}, scale={sc}): {purpose}")
    if not evs:
        return parsed, None, []
    bn = len(context_frames) + 1
    end_tag = (" (final frame)" if english else "（终态帧）")
    eff_labels = list(frame_labels) if frame_labels and len(frame_labels) == bn else [f"F{i + 1}{end_tag if i == bn - 1 else ''}" for i in range(bn)]
    hdr = (
        f"{base_prompt}\n\n[1:1 HD ROI Review] Native crops attached below; give the final verdict (do NOT emit `roi_requests` again):\n"
        if english else f"{base_prompt}\n\n【1:1 高清裁切复核】已按要求从原图裁切以下高清局部区域并附于末尾，请结合原图与 1:1 高清裁切给出最终判定（本轮为最终复核，请勿再次输出 `roi_requests`）：\n"
    )
    _, pf, mf = await call_tier_fn(
        is_tier2=True,
        prompt_text=hdr + "\n".join(cdescs),
        frame=cframes[-1], context_frames=[*context_frames, main_frame, *cframes[:-1]],
        system_prompt=system_prompt, max_tokens=max_tokens, frame_labels=[*eff_labels, *clabels],
        expected_key_points=expected_key_points, require_key_points=require_key_points,
    )
    return (pf or parsed), mf, [ev.to_dict() for ev in evs]


def render_roi_crops_html(roi_crops: Sequence[dict[str, Any]], *, asset_prefix: str = ".") -> str:
    items = [c for c in roi_crops if isinstance(c, dict) and str(c.get("cropPath") or "").strip()]
    if not items:
        return ""
    pref, cards = asset_prefix.rstrip("/"), []
    for i, it in enumerate(items, start=1):
        rel = str(it.get("cropPath") or "").strip().lstrip("/")
        low = "".join(ch for ch in rel if ord(ch) > 0x20).lower()
        if not rel or low.startswith(("javascript:", "data:", "vbscript:")):
            continue
        url = html.escape(f"{pref}/{rel}" if pref and pref != "." else f"./{rel}", quote=True)
        purpose = html.escape(str(it.get("purpose") or f"1:1 高清裁切 #{i}").strip(), quote=True)
        box = ("[" + ", ".join(f"{float(v):.2f}" for v in rb[:4]) + "]") if isinstance(rb := it.get("boxNorm"), list) and len(rb) == 4 else ""
        sc = f"{float(it.get('scale', 1.0)):.2g}x" if isinstance(it.get("scale", 1.0), (int, float)) else "1x"
        cards.append(
            f'<a class="roi-crop-item" href="{url}" target="_blank" rel="noopener" style="display:flex;flex-direction:column;gap:4px;text-decoration:none;color:inherit;border:1px solid var(--border,rgba(128,128,128,.25));border-radius:8px;padding:6px;max-width:168px;">'
            f'<img src="{url}" alt="{purpose}" loading="lazy" style="width:154px;height:108px;object-fit:contain;border-radius:5px;background:#111;"/>'
            f'<div style="font-size:11px;font-weight:600;">{purpose}</div>'
            f'<div style="font-size:10px;opacity:.72;font-family:ui-monospace,monospace;">{html.escape(sc, quote=True)} {html.escape(box, quote=True)}</div></a>'
        )
    return f'<details class="forensics-box roi-crops-box" open><summary>1:1 高清裁切复核（{len(items)}）</summary><div class="forensics-body" style="display:flex;flex-wrap:wrap;gap:8px;padding-top:6px;">{"".join(cards)}</div></details>'


def _prefix_rel_evidence_path(raw: Any, rel_prefix: str) -> str:
    if not (val := str(raw or "").strip()):
        return ""
    cleaned, pref = (val.lstrip("./").lstrip("/") if not val.startswith("/") else val), rel_prefix.strip("/")
    return cleaned if (not pref or cleaned.startswith("/") or cleaned == pref or cleaned.startswith(f"{pref}/")) else f"{pref}/{cleaned}"


def _merge_evidence_items(
    existing: Any, incoming: Any, norm_fn: Callable[[dict[str, Any]], tuple[Any, dict[str, Any]] | None], fill_keys: tuple[str, ...]
) -> list[dict[str, Any]]:
    merged, idx_by_key = [], {}
    for src in (existing, incoming):
        for raw in src if isinstance(src, list) else ():
            if not isinstance(raw, dict) or (res := norm_fn(raw)) is None:
                continue
            key, item = res
            if key in idx_by_key:
                prev = merged[idx_by_key[key]]
                for k in fill_keys:
                    if not prev.get(k) and item.get(k):
                        prev[k] = item[k]
            else:
                idx_by_key[key] = len(merged)
                merged.append(item)
    return merged


def merge_roi_crops(existing: Any, incoming: Any) -> list[dict[str, Any]]:
    return _merge_evidence_items(
        existing, incoming,
        lambda it: ((cp, {**{k: v for k, v in it.items() if k != "crop_path"}, "cropPath": cp}) if (cp := str(it.get("cropPath") or it.get("crop_path") or "").strip()) else None),
        ("framePath", "stageIndex", "purpose", "boxNorm"),
    )


def remap_roi_crops(
    raw_items: Any, *, rel_prefix: str = "", stage_offset: int = 0, default_stage_index: int | None = None
) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    out_list: list[dict[str, Any]] = []
    for it in raw_items:
        if not isinstance(it, dict) or not (cp := _prefix_rel_evidence_path(it.get("cropPath") if "cropPath" in it else it.get("crop_path"), rel_prefix)):
            continue
        out = {**{k: v for k, v in it.items() if k not in ("crop_path", "frame_path", "stage_index")}, "cropPath": cp}
        if fp := _prefix_rel_evidence_path(it.get("framePath") if "framePath" in it else it.get("frame_path"), rel_prefix):
            out["framePath"] = fp
        rst = it.get("stageIndex") if "stageIndex" in it else it.get("stage_index")
        if isinstance(rst, int) and not isinstance(rst, bool) and rst > 0:
            out["stageIndex"] = rst + int(stage_offset)
        elif default_stage_index is not None and int(default_stage_index) > 0:
            out["stageIndex"] = int(default_stage_index)
        out_list.append(out)
    return merge_roi_crops([], out_list)
