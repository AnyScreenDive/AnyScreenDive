"""Frame annotation, freshness/resolution helpers, JPEG compression, and context image pruning."""

from __future__ import annotations

import io
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from PIL import Image, ImageDraw
from skydive_agent.actions.executor import _catmull_rom_smooth
from skydive_agent.types import ActionResult, ScreenFrame

from skydive_ext.devices.protocol import extract_frame_target_meta

from ._runtime_alerts import visual_diff_ratio
from .credentials import mask_secrets
from .llm_hooks import MobileScreenFrame, _wrap_mobile_frame

MARKER_VERBS = frozenset({"click", "double_click", "right_click", "long_press", "move", "scroll"})
IN_STAGE_IMAGE_KEEP_RECENT = 7
COMPACT_IMAGE_HIGH_WATERMARK = 24
COMPACT_PROMPT_TOKEN_HIGH_WATERMARK = 60_000


def build_captured_frame(frame: ScreenFrame, seq: int) -> MobileScreenFrame:
    """Wrap a newly captured frame with sequential index and target metadata."""
    tg, tid = extract_frame_target_meta(frame)
    return MobileScreenFrame(
        frame.jpeg_bytes, frame.width, frame.height, seq, frame.ts, frame.mime_type,
        display_bounds=getattr(frame, "display_bounds", None), display_id=getattr(frame, "display_id", None),
        target_generation=tg, target_id=tid,
    )


def wrap_frame_with_target_gen(
    frame: ScreenFrame | None, current_target_gen: int | None
) -> tuple[MobileScreenFrame | None, int | None]:
    """Wrap a ScreenFrame as MobileScreenFrame and update tracked target_generation if present."""
    wrapped = _wrap_mobile_frame(frame) if frame is not None else None
    if wrapped is not None and wrapped.target_generation is not None:
        return wrapped, wrapped.target_generation
    return wrapped, current_target_gen


def frame_dims_extra(frame: ScreenFrame | None) -> dict[str, int]:
    """Extract frame dimension metadata dict for `action.emit` events when available."""
    if frame is not None and getattr(frame, "width", 0) > 0 and getattr(frame, "height", 0) > 0:
        return {"frame_width": int(frame.width), "frame_height": int(frame.height)}
    return {}


def decode_frame_rgb(frame: ScreenFrame) -> Image.Image:
    """Decode a ScreenFrame to RGB PIL Image, preferring zero-copy raw RGB when dimensions match."""
    rgb = getattr(frame, "rgb", None)
    if (
        rgb is not None
        and frame.width > 0
        and frame.height > 0
        and len(rgb) == int(frame.width) * int(frame.height) * 3
    ):
        return Image.frombytes("RGB", (int(frame.width), int(frame.height)), rgb).copy()
    with Image.open(io.BytesIO(frame.jpeg_bytes)) as raw_im:
        return raw_im.convert("RGB")


def downscale_image(im: Image.Image, *, max_edge: int | None = None) -> Image.Image:
    """Downscale an image proportionally if its longest edge exceeds `max_edge`."""
    if max_edge is None or max_edge <= 0:
        return im
    w, h = im.size
    longest = max(w, h)
    if longest <= max_edge:
        return im
    scale = float(max_edge) / float(longest)
    return im.resize((max(1, int(round(w * scale))), max(1, int(round(h * scale)))), Image.Resampling.BILINEAR)


def encode_frame_jpeg(im: Image.Image, *, quality: int = 70, max_edge: int | None = None) -> bytes:
    """Optionally downscale and JPEG-encode an RGB PIL Image."""
    buf = io.BytesIO()
    downscale_image(im, max_edge=max_edge).save(buf, format="JPEG", quality=int(quality))
    return buf.getvalue()


def compress_jpeg_bytes(jpeg_bytes: bytes, *, quality: int = 70, max_edge: int | None = None) -> bytes:
    """Re-encode raw JPEG bytes with optional max-edge downscaling and target quality."""
    if not jpeg_bytes:
        return jpeg_bytes
    with Image.open(io.BytesIO(jpeg_bytes)) as raw_im:
        return encode_frame_jpeg(raw_im.convert("RGB"), quality=quality, max_edge=max_edge)


def extract_pointer_marker_point(step_results: Sequence[ActionResult]) -> tuple[int, int] | None:
    """Return landing coordinates of the last pointer or drag action in `step_results`."""
    for res in reversed(step_results):
        verb, args = res.command.verb.lower(), res.command.args
        if verb in MARKER_VERBS and "x" in args and "y" in args:
            return (int(args["x"]), int(args["y"]))
        if verb == "drag" and "x2" in args and "y2" in args:
            return (int(args["x2"]), int(args["y2"]))
    return None


def annotate_pointer_marker(
    frame: ScreenFrame | None,
    step_results: Sequence[ActionResult],
    *,
    coord_space: str = "pixel",
    jpeg_quality: int = 70,
) -> tuple[ScreenFrame | None, tuple[int, int] | None]:
    """Draw a red crosshair at the last pointer landing point and mirror overlay ink strokes."""
    if frame is None:
        return None, None
    pt = extract_pointer_marker_point(step_results)
    ink = [r.command for r in step_results if r.ok and r.command.verb.lower() in ("circle", "ellipse", "stroke")]
    if pt is None and not ink:
        return _wrap_mobile_frame(frame), None
    try:
        im = decode_frame_rgb(frame)
        w, h = im.size
        draw = ImageDraw.Draw(im)

        def _map_xy(x: float, y: float) -> tuple[float, float]:
            if coord_space == "pixel":
                return max(0.0, min(float(w - 1), float(x))), max(0.0, min(float(h - 1), float(y)))
            return (
                max(0.0, min(1000.0, float(x))) / 1000.0 * max(1, w - 1),
                max(0.0, min(1000.0, float(y))) / 1000.0 * max(1, h - 1),
            )

        for cmd in ink:
            if cmd.verb.lower() == "stroke":
                pts = [_map_xy(float(p[0]), float(p[1])) for p in (cmd.args.get("points") or ()) if len(p) >= 2]
                if len(smooth := _catmull_rom_smooth(pts)) >= 2:
                    draw.line(smooth, fill=(56, 189, 248), width=5)
        if pt is not None:
            mx, my = _map_xy(pt[0], pt[1])
            cx, cy, rad = int(round(mx)), int(round(my)), 15
            draw.ellipse((cx - rad - 1, cy - rad - 1, cx + rad + 1, cy + rad + 1), outline=(255, 255, 255), width=2)
            draw.ellipse((cx - rad, cy - rad, cx + rad, cy + rad), outline=(255, 32, 32), width=2)
            for seg in (
                (cx - rad - 8, cy, cx - rad - 1, cy), (cx + rad + 1, cy, cx + rad + 8, cy),
                (cx, cy - rad - 8, cx, cy - rad - 1), (cx, cy + rad + 1, cx, cy + rad + 8),
            ):
                draw.line(seg, fill=(255, 32, 32), width=2)
            draw.ellipse((cx - 2, cy - 2, cx + 2, cy + 2), fill=(255, 32, 32))

        tg, tid = extract_frame_target_meta(frame)
        return (
            MobileScreenFrame(
                jpeg_bytes=encode_frame_jpeg(im, quality=jpeg_quality),
                width=w, height=h, seq=frame.seq, ts=frame.ts, mime_type="image/jpeg",
                saved_path=frame.saved_path, display_bounds=getattr(frame, "display_bounds", None),
                display_id=getattr(frame, "display_id", None), target_generation=tg, target_id=tid,
            ),
            pt,
        )
    except Exception:
        return _wrap_mobile_frame(frame), pt


def annotate_post_action_frame(
    raw_post: ScreenFrame | None,
    post_frame: ScreenFrame | None,
    settled_frame: Any,
    step_results: Sequence[ActionResult],
    *,
    coord_space: str = "pixel",
    annotate_fn: Callable[..., tuple[ScreenFrame | None, tuple[int, int] | None]] = annotate_pointer_marker,
) -> tuple[ScreenFrame | None, tuple[int, int] | None]:
    """Annotate post-action frame (preferring settled RGB when matching) and preserve disk/target metadata."""
    if post_frame is None:
        return None, None
    src = raw_post if raw_post is not None else post_frame
    if (
        settled_frame is not None
        and getattr(settled_frame, "rgb", None) is not None
        and (
            int(getattr(settled_frame, "seq", -1)),
            int(getattr(settled_frame, "width", 0)),
            int(getattr(settled_frame, "height", 0)),
        )
        == (int(src.seq), int(src.width), int(src.height))
    ):
        src = settled_frame
    annotated, marker_pt = annotate_fn(src, step_results, coord_space=coord_space)
    if annotated is not None and raw_post is not None and not annotated.saved_path and raw_post.saved_path:
        ptg, ptid = extract_frame_target_meta(annotated)
        rtg, rtid = extract_frame_target_meta(raw_post)
        annotated = MobileScreenFrame(
            jpeg_bytes=annotated.jpeg_bytes, width=annotated.width, height=annotated.height,
            seq=annotated.seq, ts=raw_post.ts, mime_type=annotated.mime_type, saved_path=raw_post.saved_path,
            display_bounds=getattr(annotated, "display_bounds", None) or getattr(raw_post, "display_bounds", None),
            display_id=getattr(annotated, "display_id", None) or getattr(raw_post, "display_id", None),
            target_generation=ptg if ptg is not None else rtg, target_id=ptid or rtid,
        )
    return annotated, marker_pt


def format_resolution_note(frame: ScreenFrame | None, *, coord_space: str) -> str:
    """Format the coordinate/resolution line included in fast-action prompts."""
    if frame is None:
        return ""
    if coord_space == "pixel":
        return f"Screenshot resolution: {frame.width}x{frame.height} pixels (X in 0..{frame.width}, Y in 0..{frame.height}).\n"
    return "Coordinates: normalized 0..1000.\n"


def resolve_step_frame_note(
    step: int, attach: ScreenFrame | None, last_dims: tuple[int, int] | None, *, coord_space: str
) -> tuple[tuple[int, int] | None, str]:
    """Return updated `(width, height)` tracker and resolution note when entering a step or changing dims."""
    if step == 1:
        next_dims = (attach.width, attach.height) if attach is not None else last_dims
        return next_dims, format_resolution_note(attach, coord_space=coord_space)
    if attach is not None and (attach.width, attach.height) != last_dims:
        return (attach.width, attach.height), format_resolution_note(attach, coord_space=coord_space)
    return last_dims, ""


def compute_post_action_fresh_after(
    executor: Any, *, action_started_mono: float, action_started_wall: float, stale_gen: bool
) -> float:
    """Compute the wall-clock freshness floor for capturing a post-action frame."""
    if stale_gen:
        return 0.0
    completed_mono = float(getattr(executor, "last_action_completed_mono", 0.0) or 0.0)
    completed_wall = float(getattr(executor, "last_action_completed_wall", 0.0) or 0.0)
    if completed_mono <= 0.0 or completed_mono < action_started_mono:
        completed_mono = action_started_mono
    if completed_wall <= 0.0 or completed_wall < action_started_wall:
        completed_wall = action_started_wall
    sf = getattr(executor, "last_settled_frame", None)
    sf_mono = float(getattr(sf, "mono_ts", 0.0) or 0.0) if sf is not None else 0.0
    sf_ts = float(getattr(sf, "ts", 0.0) or 0.0) if sf is not None else 0.0
    is_fresh_sf = sf is not None and ((sf_mono >= completed_mono) if sf_mono > 0 else (sf_ts >= completed_wall))
    return sf_ts - 1e-3 if (is_fresh_sf and sf_ts > completed_wall) else completed_wall


def should_attach_fresh_live_frame(post_frame: ScreenFrame | None, live_frame: ScreenFrame | None) -> bool:
    """Return True when a newer live frame diverged enough during reflection to re-attach."""
    return bool(
        live_frame is not None
        and post_frame is not None
        and live_frame.seq > post_frame.seq
        and live_frame.jpeg_bytes
        and post_frame.jpeg_bytes
        and visual_diff_ratio(post_frame.jpeg_bytes, live_frame.jpeg_bytes) >= 0.05
    )


def kept_memory_turns(memory: Any, *, fallback: int = 0) -> int:
    """Read current kept turn count from public `memory.stats()` without sniffing private attributes."""
    stats_fn = getattr(memory, "stats", None)
    if callable(stats_fn) and isinstance(stats := stats_fn(), Mapping):
        kept = stats.get("kept_turns")
        if isinstance(kept, int) and not isinstance(kept, bool):
            return kept
    return int(fallback)


def _turn_frames(turn: Any) -> list[Any]:
    if callable(af := getattr(turn, "all_frames", None)):
        return list(af())
    frame = getattr(turn, "frame", None)
    return [frame] if frame is not None else []


def _clear_turn_frames(turn: Any) -> int:
    frames = _turn_frames(turn)
    if not frames:
        return 0
    turn.frame = None
    if hasattr(turn, "extra_frames") and isinstance(turn.extra_frames, list):
        turn.extra_frames.clear()
    return len(frames)


def _memory_turn_list(memory: Any) -> list[Any]:
    """Narrow adapter for upstream SharedKVCacheMemory32K lacking text-preserving image pruning."""
    turns = getattr(memory, "_turns", None)
    return turns if isinstance(turns, list) else []


def _bump_prefix_epoch(memory: Any) -> None:
    if hasattr(memory, "_prefix_epoch"):
        memory._prefix_epoch += 1


def can_prune_images(memory: Any, *, is_lan_llm: bool, dedup_enabled: bool, min_attached: int) -> bool:
    """Check whether attached context images exceed `min_attached` on non-LAN, non-dedup backends."""
    if is_lan_llm or dedup_enabled:
        return False
    return int(memory.stats()["attached_images"]) > min_attached


def prune_images_clean(memory: Any, keep_recent_frames: int) -> int:
    """Strip inline images from older turns without mutating historical turn text."""
    turns = _memory_turn_list(memory)
    if not turns:
        return 0
    seen, pruned, keep = 0, 0, max(0, int(keep_recent_frames))
    for turn in reversed(turns):
        frames = _turn_frames(turn)
        if not frames:
            continue
        if seen < keep:
            seen += len(frames)
            continue
        pruned += _clear_turn_frames(turn)
    if pruned:
        _bump_prefix_epoch(memory)
    return pruned


def prune_images_if_above(
    memory: Any, *, keep_recent_frames: int, min_attached: int, is_lan_llm: bool, dedup_enabled: bool
) -> int:
    """Prune older context images cleanly when attached image count exceeds `min_attached`."""
    if not can_prune_images(memory, is_lan_llm=is_lan_llm, dedup_enabled=dedup_enabled, min_attached=min_attached):
        return 0
    return prune_images_clean(memory, keep_recent_frames)


def compact_in_stage_images(
    memory: Any,
    *,
    stage_start_turn: int = 0,
    keep_recent: int = IN_STAGE_IMAGE_KEEP_RECENT,
    batch_size: int = 4,
    image_high_watermark: int = COMPACT_IMAGE_HIGH_WATERMARK,
    token_high_watermark: int = COMPACT_PROMPT_TOKEN_HIGH_WATERMARK,
) -> int:
    """Bound in-stage image context without mutating historical turn text (preserves remote KV prefix)."""
    turns = _memory_turn_list(memory)
    if not turns:
        return 0
    all_img_indices = [idx for idx, turn in enumerate(turns) if _turn_frames(turn)]
    stats = memory.stats() if callable(getattr(memory, "stats", None)) else {}
    est_tokens = 0
    if isinstance(stats, Mapping):
        raw_tok = stats.get("estimated_tokens")
        if raw_tok is None:
            raw_tok = stats.get("prompt_tokens")
        if isinstance(raw_tok, int | float) and not isinstance(raw_tok, bool):
            est_tokens = int(raw_tok)
    if len(all_img_indices) < image_high_watermark and est_tokens <= token_high_watermark:
        return 0
    start = max(0, min(int(stage_start_turn), len(turns)))
    img_indices = [idx for idx in all_img_indices if idx >= start]
    keep, batch = max(1, int(keep_recent)), max(1, int(batch_size))
    if len(img_indices) < keep + 1 + batch:
        return 0
    protected = {img_indices[0], *img_indices[-keep:]}
    pruned = sum(_clear_turn_frames(turns[idx]) for idx in img_indices if idx not in protected)
    if pruned:
        _bump_prefix_epoch(memory)
    return pruned


def redact_memory_turns(memory: Any, *, start_idx: int = 0) -> tuple[int, int]:
    """Redact secrets across memory turns from `start_idx` onward; returns `(mutated_count, total_turns)`."""
    turns = _memory_turn_list(memory)
    total = len(turns)
    if not total:
        return 0, 0
    effective_start = 0 if start_idx > total else max(0, int(start_idx))
    mutated = 0
    for turn in turns[effective_start:]:
        if isinstance(old := getattr(turn, "text", ""), str) and old and (new := mask_secrets(old)) != old:
            turn.text, mutated = new, mutated + 1
    return mutated, total
