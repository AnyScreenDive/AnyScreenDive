"""Pre-upload optimizer for AnyScreenDive report bundles (dedup + WebP + H.264 re-encode)."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from PIL import Image

_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
_SUBRUN_REFS = ("index.html", "report.html", "summary.json", "events.jsonl", "digest.txt", "agent-manifest.json", "run-card.json")
_REFS = (*_SUBRUN_REFS, "pi-review.json", "run-segments.json", "strong-review.json", "strong-review.js")
_FFMPEG_FB = ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg")


def _write_bytes_atomic(target: Path, data: bytes) -> None:
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, target)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


def _optimize_frames(frames_dir: Path, *, rel_prefix: str = "frames", webp_quality: int, webp_method: int) -> tuple[int, int, int, int, dict[str, str]]:
    if not frames_dir.is_dir():
        return 0, 0, 0, 0, {}
    prefix = rel_prefix.strip("/") or "frames"
    files = sorted(
        (p for p in frames_dir.iterdir() if p.is_file() and p.suffix.lower() in _IMAGE_EXTS),
        key=lambda p: (0 if p.name.startswith("tick_") else (1 if p.name.startswith("ckpt_") else 2), p.name),
    )
    seen_b, seen_p, repls, kept, dedup, webp = {}, {}, {}, set(), 0, 0
    for path in files:
        try:
            raw = path.read_bytes()
        except OSError:
            continue
        orig, bh, px = path.name, hashlib.sha256(raw).hexdigest(), None
        canon = seen_b.get(bh)
        if canon is None:
            with contextlib.suppress(Exception), Image.open(path) as im:
                rgb = im.convert("RGB")
                px = (rgb.size, hashlib.sha256(rgb.tobytes()).hexdigest())
            canon = seen_p.get(px) if px else None
        if canon is not None:
            with contextlib.suppress(OSError):
                path.unlink()
            seen_b[bh] = canon
            if px:
                seen_p[px] = canon
            if orig != canon:
                repls[f"{prefix}/{orig}"] = f"{prefix}/{canon}"
            dedup += 1
            continue
        target = orig
        if path.suffix.lower() != ".webp":
            with contextlib.suppress(Exception), Image.open(path) as im:
                buf = io.BytesIO()
                (im if im.mode in ("RGB", "RGBA") else im.convert("RGB")).save(buf, format="WEBP", quality=webp_quality, method=webp_method)
                wb, cname = buf.getvalue(), f"{path.stem}.webp"
                if wb and len(wb) < len(raw) and cname not in kept and (cname == orig or not (frames_dir / cname).exists()):
                    _write_bytes_atomic(frames_dir / cname, wb)
                    if cname != orig:
                        with contextlib.suppress(OSError):
                            path.unlink()
                        repls[f"{prefix}/{orig}"] = f"{prefix}/{cname}"
                    target, webp = cname, webp + 1
        kept.add(target)
        seen_b[bh] = target
        if px:
            seen_p[px] = target
    return len(files), len(kept), dedup, webp, repls


def _rewrite_refs(bundle_dir: Path, repls: dict[str, str], *, refs: tuple[str, ...] = _REFS) -> int:
    if not repls:
        return 0
    mp = {k: v for o, n in repls.items() for k, v in ((o, n), (o.replace("/", r"\/"), n.replace("/", r"\/")))}
    pat = re.compile(rf"(?<![A-Za-z0-9_.-])(?<![A-Za-z0-9_-]/)(?<![A-Za-z0-9_-]\\/)(?:{'|'.join(re.escape(k) for k in sorted(mp, key=len, reverse=True))})")
    cnt = 0
    for rel in refs:
        if not (t := bundle_dir / rel).is_file():
            continue
        with contextlib.suppress(OSError, UnicodeDecodeError):
            if (upd := pat.sub(lambda m: mp[m.group(0)], txt := t.read_text(encoding="utf-8"))) != txt:
                _write_bytes_atomic(t, upd.encode("utf-8"))
                cnt += 1
    return cnt


def _optimize_video(bundle_dir: Path, *, crf: int, preset: str, gop: int, ffmpeg_bin: str | None, timeout_s: float) -> tuple[int, int]:
    mp4 = bundle_dir / "recording.mp4"
    if not mp4.is_file() or (orig := mp4.stat().st_size) <= 0:
        return 0, 0
    ff = (ffmpeg_bin if (os.path.isfile(ffmpeg_bin) and os.access(ffmpeg_bin, os.X_OK)) else None) if ffmpeg_bin else (
        shutil.which("ffmpeg") or next((c for c in _FFMPEG_FB if os.path.isfile(c) and os.access(c, os.X_OK)), None)
    )
    if not ff:
        return orig, orig
    tmp = mp4.with_name("recording.opt.mp4")
    cmd = [ff, "-y", "-v", "error", "-i", str(mp4), "-c:v", "libx264", "-crf", str(crf), "-preset", preset, "-tune", "stillimage", "-pix_fmt", "yuv420p", "-g", str(gop), "-movflags", "+faststart", str(tmp)]
    try:
        proc = subprocess.run(cmd, timeout=timeout_s, capture_output=True, check=False)
        if proc.returncode == 0 and tmp.is_file() and 0 < (ns := tmp.stat().st_size) < orig:
            os.replace(tmp, mp4)
            return orig, ns
    except (subprocess.SubprocessError, OSError):
        pass
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
    return orig, orig


def optimize_report_bundle(
    bundle_dir: str | Path, *, video_crf: int = 15, video_preset: str = "medium", video_gop: int = 48,
    webp_quality: int = 85, webp_method: int = 4, ffmpeg_bin: str | None = None, video_timeout_s: float = 60.0, skip_video: bool = False,
) -> dict[str, Any]:
    root = Path(bundle_dir)
    before = sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) if root.is_dir() else 0
    fb, fa, fd, fw, repls = _optimize_frames(root / "frames", rel_prefix="frames", webp_quality=webp_quality, webp_method=webp_method)
    all_repls, rew = dict(repls), 0
    for cn in ("segments", "retries"):
        if (cd := root / cn).is_dir():
            for ch in sorted(p for p in cd.iterdir() if p.is_dir() and (p / "frames").is_dir()):
                sb, sa, sd, sw, sr = _optimize_frames(ch / "frames", rel_prefix=f"{cn}/{ch.name}/frames", webp_quality=webp_quality, webp_method=webp_method)
                fb, fa, fd, fw = fb + sb, fa + sa, fd + sd, fw + sw
                if sr:
                    all_repls.update(sr)
                    rew += _rewrite_refs(ch, {f"frames/{o.split('/')[-1]}": f"frames/{n.split('/')[-1]}" for o, n in sr.items()}, refs=_SUBRUN_REFS)
    rew += _rewrite_refs(root, all_repls)
    vb, va = (0, 0) if skip_video else _optimize_video(root, crf=video_crf, preset=video_preset, gop=video_gop, ffmpeg_bin=ffmpeg_bin, timeout_s=video_timeout_s)
    after = sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) if root.is_dir() else 0
    return {
        "bytes_before": before, "bytes_after": after, "saved_bytes": max(0, before - after),
        "frames_before": fb, "frames_after": fa, "frames_deduped": fd, "frames_webp": fw,
        "video_before": vb, "video_after": va, "rewritten_files": rew,
    }


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Optimize a staged AnyScreenDive report bundle.")
    p.add_argument("bundle_dir")
    p.add_argument("--crf", type=int, default=15)
    p.add_argument("--webp-quality", type=int, default=85)
    p.add_argument("--skip-video", action="store_true")
    a = p.parse_args(argv)
    print(json.dumps(optimize_report_bundle(a.bundle_dir, video_crf=a.crf, webp_quality=a.webp_quality, skip_video=a.skip_video), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
