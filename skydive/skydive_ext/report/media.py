"""Pure-Python media inspection helpers."""

from __future__ import annotations

import contextlib
import shutil
import struct
import subprocess
from pathlib import Path
from typing import BinaryIO

_FFPROBE_FALLBACKS = ("/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe")


def _iter_bmff_boxes(fh: BinaryIO, start: int, end: int):
    pos = start
    while pos + 8 <= end:
        fh.seek(pos)
        if len(hdr := fh.read(8)) < 8:
            break
        size, btype = struct.unpack(">I4s", hdr)
        hlen = 8
        if size == 1:
            if len(ext := fh.read(8)) < 8:
                break
            size, hlen = struct.unpack(">Q", ext)[0], 16
        elif size == 0:
            size = end - pos
        if size < hlen or pos + size > end:
            break
        yield btype, pos + hlen, pos + size
        pos += size


def _parse_mp4_mvhd_duration_ms(video_path: Path) -> float | None:
    with contextlib.suppress(Exception):
        if (fsize := video_path.stat().st_size) < 16:
            return None
        with video_path.open("rb") as fh:
            for bt, b0, b1 in _iter_bmff_boxes(fh, 0, fsize):
                if bt != b"moov":
                    continue
                for ct, c0, c1 in _iter_bmff_boxes(fh, b0, b1):
                    if ct != b"mvhd":
                        continue
                    fh.seek(c0)
                    p = fh.read(min(36, c1 - c0))
                    if len(p) < 20 or p[0] not in (0, 1) or (p[0] == 1 and len(p) < 32):
                        return None
                    ts, dur, sent = (
                        (*struct.unpack(">II", p[12:20]), 0xFFFFFFFF)
                        if p[0] == 0
                        else (struct.unpack(">I", p[20:24])[0], struct.unpack(">Q", p[24:32])[0], 0xFFFFFFFFFFFFFFFF)
                    )
                    return round((float(dur) / float(ts)) * 1000.0, 1) if (dur != sent and ts > 0 and dur > 0) else None
                return None
    return None


def _resolve_ffprobe() -> str | None:
    return shutil.which("ffprobe") or next((c for c in _FFPROBE_FALLBACKS if Path(c).is_file()), None)


def probe_video_duration_ms(video_path: Path) -> float | None:
    if not video_path.is_file():
        return None
    if (mp4_ms := _parse_mp4_mvhd_duration_ms(video_path)) is not None and mp4_ms > 0:
        return mp4_ms
    if not (ffprobe := _resolve_ffprobe()):
        return None
    with contextlib.suppress(Exception):
        out = subprocess.check_output(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(video_path)],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        ).strip()
        if out and (val := float(out)) > 0:
            return round(val * 1000.0, 1)
    return None
