"""Generic OSP v1 wire framing primitives (pure Python, no I/O)."""

from __future__ import annotations

import struct
from dataclasses import dataclass

PTS53_MAX = 0x001F_FFFF_FFFF_FFFF
MAX_FRAME_PAYLOAD = 32 * 1024 * 1024
FRAME_HEADER_BYTES = 12

FRAME_H264_DELTA = 0x00
FRAME_JPEG = 0x10
FRAME_H264_KEY = 0x20
FRAME_DIRTY_RECT = 0x30
FRAME_H264_CONFIG = 0x40
FRAME_SESSION = 0x80

SESSION_CLIENT_RESIZE = 0x01
DIRTY_REFRESH = 0x01
DIRTY_BATCH_END = 0x02

DIRTY_CODEC_JPEG = 0
DIRTY_CODEC_PNG = 1
DIRTY_CODEC_RAW_RGBA = 2
DIRTY_CODEC_COPY_RECT = 3

_VIDEO_AND_CONFIG_KINDS = (
    FRAME_H264_DELTA,
    FRAME_JPEG,
    FRAME_H264_KEY,
    FRAME_DIRTY_RECT,
    FRAME_H264_CONFIG,
)


@dataclass(frozen=True)
class DirtyRectPayload:
    x: int
    y: int
    width: int
    height: int
    codec: int
    data: bytes
    src_x: int | None = None
    src_y: int | None = None


@dataclass(frozen=True)
class OspFrame:
    kind: int
    flags: int
    pts_us: int
    payload: bytes
    width: int = 0
    height: int = 0
    is_client_resize: bool = False
    dirty_refresh: bool = False
    dirty_batch_end: bool = False
    dirty_rect: DirtyRectPayload | None = None


def decode_dirty_rect_payload(payload: bytes) -> DirtyRectPayload | None:
    """Decode ``0x30`` DirtyRectTile payload: 8B ``x,y,w,h`` + 1B codec + tile bytes."""
    if len(payload) < 9:
        return None
    x, y, w, h, codec = struct.unpack_from(">HHHHB", payload, 0)
    data = payload[9:]
    if codec == DIRTY_CODEC_COPY_RECT:
        if len(data) < 4:
            return None
        sx, sy = struct.unpack_from(">HH", data, 0)
        return DirtyRectPayload(
            x=x, y=y, width=w, height=h, codec=codec, data=data, src_x=sx, src_y=sy
        )
    return DirtyRectPayload(x=x, y=y, width=w, height=h, codec=codec, data=data)


def encode_osp_frame(
    *,
    kind: int,
    payload: bytes = b"",
    pts_us: int = 0,
    flags: int = 0,
    width: int = 0,
    height: int = 0,
) -> bytes:
    """Encode a 12-byte big-endian OSP v1 binary frame with 53-bit safe PTS."""
    masked_kind = kind & 0xF0
    b0 = masked_kind | (flags & 0x0F)
    if masked_kind == FRAME_SESSION:
        header = struct.pack(">B3xII", b0, max(0, int(width)), max(0, int(height)))
        return header
    if len(payload) > MAX_FRAME_PAYLOAD:
        raise ValueError(f"OSP frame payload exceeds 32 MiB limit: {len(payload)}")
    pts = int(pts_us)
    if pts < 0 or pts > PTS53_MAX:
        raise ValueError(f"PTS must fit within unsigned 53-bit range [0, {PTS53_MAX}], got {pts}")
    first_u64 = ((b0 & 0xFF) << 56) | pts
    return struct.pack(">QI", first_u64, len(payload)) + payload


def peek_dirty_rect_flags(raw: bytes | bytearray | memoryview) -> int | None:
    """O(1) zero-copy flag peek for ``0x30`` DirtyRect frames without copying payload bytes."""
    if len(raw) < FRAME_HEADER_BYTES:
        return None
    b0 = raw[0]
    if (b0 & 0xF0) != FRAME_DIRTY_RECT:
        return None
    return b0 & 0x0F


def decode_osp_frame(raw: bytes | bytearray | memoryview) -> OspFrame | None:
    """Decode a 12-byte big-endian OSP v1 binary frame using exact ``b0 & 0xF0`` matching."""
    buf = bytes(raw)
    if len(buf) < FRAME_HEADER_BYTES:
        return None
    b0 = buf[0]
    kind = b0 & 0xF0
    flags = b0 & 0x0F
    if kind == FRAME_SESSION:
        width, height = struct.unpack_from(">II", buf, 4)
        return OspFrame(
            kind=FRAME_SESSION,
            flags=flags,
            pts_us=0,
            payload=b"",
            width=width,
            height=height,
            is_client_resize=bool(flags & SESSION_CLIENT_RESIZE),
        )
    if kind not in _VIDEO_AND_CONFIG_KINDS:
        return None
    first_u64, payload_len = struct.unpack_from(">QI", buf, 0)
    if payload_len > MAX_FRAME_PAYLOAD or len(buf) < FRAME_HEADER_BYTES + payload_len:
        return None
    pts = first_u64 & PTS53_MAX
    payload = buf[FRAME_HEADER_BYTES : FRAME_HEADER_BYTES + payload_len]
    if kind == FRAME_DIRTY_RECT:
        dirty = decode_dirty_rect_payload(payload)
        return OspFrame(
            kind=FRAME_DIRTY_RECT,
            flags=flags,
            pts_us=pts,
            payload=payload,
            dirty_refresh=bool(flags & DIRTY_REFRESH),
            dirty_batch_end=bool(flags & DIRTY_BATCH_END),
            dirty_rect=dirty,
        )
    return OspFrame(kind=kind, flags=flags, pts_us=pts, payload=payload)
