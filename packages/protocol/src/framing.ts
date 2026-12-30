import { PTS_53_MASK, PTS_53_MAX } from "./common.ts";

/**
 * OSP v1 unified 12-byte big-endian frame header and binary input wire codec.
 * Pure ES + TypedArray implementation compatible with Node 24, browsers, and Web Workers.
 *
 * Byte 0 high nibble (matched via exact `switch (b0 & 0xF0)`):
 * - 0x80: Session (no payload; u32BE[4:8]=width, u32BE[8:12]=height; b0 & 0x01=isClientResize)
 * - 0x40: H264Config (Annex-B SPS/PPS)
 * - 0x20: H264Keyframe (Annex-B IDR)
 * - 0x00: H264Delta (Annex-B P-frame)
 * - 0x10: JpegFrame (raw JPEG bytes)
 * - 0x30: DirtyRectTile (b0 & 0x01=REFRESH, b0 & 0x02=BATCH_END; 9B subheader + tile bytes)
 */
export const VIDEO_FRAME_HEADER = {
  HEADER_SIZE: 12,
  TYPE_MASK: 0xf0,
  FLAG_DELTA: 0x00,
  FLAG_JPEG: 0x10,
  FLAG_KEYFRAME: 0x20,
  FLAG_DIRTY_RECT: 0x30,
  FLAG_CONFIG: 0x40,
  FLAG_SESSION: 0x80,
  SESSION_FLAG_CLIENT_RESIZE: 0x01,
  DIRTY_RECT_FLAG_REFRESH: 0x01,
  DIRTY_RECT_FLAG_BATCH_END: 0x02,
  DIRTY_RECT_SUBHEADER_SIZE: 9,
  DIRTY_RECT_COPY_RECT_PAYLOAD_SIZE: 4,
  PTS_SAFE_MASK: PTS_53_MASK,
  PTS_SAFE_MAX: PTS_53_MAX,
  MAX_PAYLOAD_SIZE: 32 * 1024 * 1024,
  BACKPRESSURE_HIGH_WATER_BYTES: 512 * 1024,
  BACKPRESSURE_LOW_WATER_BYTES: 128 * 1024,
  TILE_LOG_MAX_BYTES: 4 * 1024 * 1024,
  TILE_LOG_MAX_TILES: 600,
} as const;

export const DIRTY_RECT_CODEC = {
  JPEG: 0,
  PNG: 1,
  RAW_RGBA: 2,
  COPY_RECT: 3,
} as const;
export type DirtyRectCodec = (typeof DIRTY_RECT_CODEC)[keyof typeof DIRTY_RECT_CODEC];

export const BINARY_INPUT = {
  TYPE_KEYCODE: 0x00,
  TYPE_TEXT: 0x01,
  TYPE_TOUCH: 0x02,
  TYPE_SCROLL: 0x03,
  TOUCH_ACTION_DOWN: 0,
  TOUCH_ACTION_UP: 1,
  TOUCH_ACTION_MOVE: 2,
  KEYCODE_PACKET_SIZE: 5,
  TEXT_HEADER_SIZE: 5,
  TOUCH_PACKET_SIZE: 6,
  SCROLL_PACKET_SIZE: 14,
  COORD_MAX: 65535,
} as const;

export type BinaryTouchAction =
  | typeof BINARY_INPUT.TOUCH_ACTION_DOWN
  | typeof BINARY_INPUT.TOUCH_ACTION_UP
  | typeof BINARY_INPUT.TOUCH_ACTION_MOVE;

export type NonSessionFrameKind = "config" | "keyframe" | "delta" | "jpeg" | "dirty-rect";

export interface DirtyRectFlags {
  refresh?: boolean;
  batchEnd?: boolean;
}

export type DecodedFrameHeader =
  | {
      kind: "session";
      width: number;
      height: number;
      isClientResize: boolean;
      payloadSize: 0;
    }
  | {
      kind: "config" | "keyframe" | "delta" | "jpeg";
      ptsUs: number;
      payloadSize: number;
    }
  | {
      kind: "dirty-rect";
      ptsUs: number;
      payloadSize: number;
      isRefresh: boolean;
      isBatchEnd: boolean;
    };

export type DecodedDirtyRectTile =
  | {
      x: number;
      y: number;
      width: number;
      height: number;
      codec:
        | typeof DIRTY_RECT_CODEC.JPEG
        | typeof DIRTY_RECT_CODEC.PNG
        | typeof DIRTY_RECT_CODEC.RAW_RGBA;
      data: Uint8Array;
    }
  | {
      x: number;
      y: number;
      width: number;
      height: number;
      codec: typeof DIRTY_RECT_CODEC.COPY_RECT;
      srcX: number;
      srcY: number;
    };

export type EncodeDirtyRectTileOptions = {
  ptsUs: number | bigint;
  x: number;
  y: number;
  width: number;
  height: number;
  isRefresh?: boolean;
  isBatchEnd?: boolean;
} & (
  | {
      codec:
        | typeof DIRTY_RECT_CODEC.JPEG
        | typeof DIRTY_RECT_CODEC.PNG
        | typeof DIRTY_RECT_CODEC.RAW_RGBA;
      data: Uint8Array;
    }
  | {
      codec: typeof DIRTY_RECT_CODEC.COPY_RECT;
      srcX: number;
      srcY: number;
    }
);

function assertPayloadSize(payloadSize: number): number {
  if (!Number.isInteger(payloadSize) || payloadSize < 0) {
    throw new RangeError(`Invalid frame payloadSize: ${String(payloadSize)}`);
  }
  if (payloadSize > VIDEO_FRAME_HEADER.MAX_PAYLOAD_SIZE) {
    throw new RangeError(
      `Frame payloadSize ${payloadSize} exceeds 32 MiB limit (${VIDEO_FRAME_HEADER.MAX_PAYLOAD_SIZE})`,
    );
  }
  return payloadSize;
}

function assertU16(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`Field '${name}' must be u16 (0..65535), got ${String(value)}`);
  }
  return value;
}

function maskPts53(ptsUs: number | bigint): bigint {
  if (typeof ptsUs === "bigint") {
    return (ptsUs < 0n ? 0n : ptsUs) & VIDEO_FRAME_HEADER.PTS_SAFE_MASK;
  }
  if (!Number.isFinite(ptsUs) || ptsUs < 0) return 0n;
  return BigInt(Math.trunc(ptsUs)) & VIDEO_FRAME_HEADER.PTS_SAFE_MASK;
}

export function encodeSessionPacket(
  width: number,
  height: number,
  isClientResize = false,
): Uint8Array {
  const buf = new Uint8Array(VIDEO_FRAME_HEADER.HEADER_SIZE);
  const view = new DataView(buf.buffer);
  buf[0] =
    VIDEO_FRAME_HEADER.FLAG_SESSION |
    (isClientResize ? VIDEO_FRAME_HEADER.SESSION_FLAG_CLIENT_RESIZE : 0);
  view.setUint32(4, Math.max(0, Math.trunc(width)) >>> 0, false);
  view.setUint32(8, Math.max(0, Math.trunc(height)) >>> 0, false);
  return buf;
}

export function encodeFrameHeader(
  kind: NonSessionFrameKind,
  ptsUs: number | bigint,
  payloadSize: number,
  flags?: DirtyRectFlags,
): Uint8Array {
  const checkedSize = assertPayloadSize(payloadSize);
  const buf = new Uint8Array(VIDEO_FRAME_HEADER.HEADER_SIZE);
  const view = new DataView(buf.buffer);

  let b0: number;
  switch (kind) {
    case "config":
      b0 = VIDEO_FRAME_HEADER.FLAG_CONFIG;
      break;
    case "keyframe":
      b0 = VIDEO_FRAME_HEADER.FLAG_KEYFRAME;
      break;
    case "delta":
      b0 = VIDEO_FRAME_HEADER.FLAG_DELTA;
      break;
    case "jpeg":
      b0 = VIDEO_FRAME_HEADER.FLAG_JPEG;
      break;
    case "dirty-rect":
      b0 =
        VIDEO_FRAME_HEADER.FLAG_DIRTY_RECT |
        (flags?.refresh ? VIDEO_FRAME_HEADER.DIRTY_RECT_FLAG_REFRESH : 0) |
        (flags?.batchEnd ? VIDEO_FRAME_HEADER.DIRTY_RECT_FLAG_BATCH_END : 0);
      break;
  }

  const header64 = (BigInt(b0) << 56n) | maskPts53(ptsUs);
  view.setBigUint64(0, header64, false);
  view.setUint32(8, checkedSize, false);
  return buf;
}

export function encodeFramePacket(
  kind: NonSessionFrameKind,
  ptsUs: number | bigint,
  payload: Uint8Array,
  flags?: DirtyRectFlags,
): Uint8Array {
  const header = encodeFrameHeader(kind, ptsUs, payload.byteLength, flags);
  const packet = new Uint8Array(VIDEO_FRAME_HEADER.HEADER_SIZE + payload.byteLength);
  packet.set(header, 0);
  packet.set(payload, VIDEO_FRAME_HEADER.HEADER_SIZE);
  return packet;
}

export function decodeFrameHeader(buf: Uint8Array, offset = 0): DecodedFrameHeader {
  if (buf.byteLength - offset < VIDEO_FRAME_HEADER.HEADER_SIZE) {
    throw new RangeError("Buffer too short for 12-byte OSP frame header");
  }
  const view = new DataView(buf.buffer, buf.byteOffset + offset, VIDEO_FRAME_HEADER.HEADER_SIZE);
  const b0 = buf[offset];
  const typeNibble = b0 & VIDEO_FRAME_HEADER.TYPE_MASK;

  switch (typeNibble) {
    case VIDEO_FRAME_HEADER.FLAG_SESSION:
      return {
        kind: "session",
        width: view.getUint32(4, false),
        height: view.getUint32(8, false),
        isClientResize: (b0 & VIDEO_FRAME_HEADER.SESSION_FLAG_CLIENT_RESIZE) !== 0,
        payloadSize: 0,
      };
    case VIDEO_FRAME_HEADER.FLAG_CONFIG:
    case VIDEO_FRAME_HEADER.FLAG_KEYFRAME:
    case VIDEO_FRAME_HEADER.FLAG_DELTA:
    case VIDEO_FRAME_HEADER.FLAG_JPEG:
    case VIDEO_FRAME_HEADER.FLAG_DIRTY_RECT: {
      const ptsUs = Number(view.getBigUint64(0, false) & VIDEO_FRAME_HEADER.PTS_SAFE_MASK);
      const payloadSize = assertPayloadSize(view.getUint32(8, false));
      if (typeNibble === VIDEO_FRAME_HEADER.FLAG_DIRTY_RECT) {
        return {
          kind: "dirty-rect",
          ptsUs,
          payloadSize,
          isRefresh: (b0 & VIDEO_FRAME_HEADER.DIRTY_RECT_FLAG_REFRESH) !== 0,
          isBatchEnd: (b0 & VIDEO_FRAME_HEADER.DIRTY_RECT_FLAG_BATCH_END) !== 0,
        };
      }
      const kind =
        typeNibble === VIDEO_FRAME_HEADER.FLAG_CONFIG
          ? "config"
          : typeNibble === VIDEO_FRAME_HEADER.FLAG_KEYFRAME
            ? "keyframe"
            : typeNibble === VIDEO_FRAME_HEADER.FLAG_JPEG
              ? "jpeg"
              : "delta";
      return { kind, ptsUs, payloadSize };
    }
    default:
      throw new RangeError(`Unknown OSP frame type nibble: 0x${typeNibble.toString(16)}`);
  }
}

export function encodeDirtyRectTilePacket(opts: EncodeDirtyRectTileOptions): Uint8Array {
  const x = assertU16("x", opts.x);
  const y = assertU16("y", opts.y);
  const width = assertU16("width", opts.width);
  const height = assertU16("height", opts.height);

  if (opts.codec === DIRTY_RECT_CODEC.COPY_RECT) {
    if (opts.isRefresh) {
      throw new RangeError("copy-rect (codec=3) is forbidden inside a REFRESH batch");
    }
    const srcX = assertU16("srcX", opts.srcX);
    const srcY = assertU16("srcY", opts.srcY);
    const payloadLen =
      VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE +
      VIDEO_FRAME_HEADER.DIRTY_RECT_COPY_RECT_PAYLOAD_SIZE;
    const header = encodeFrameHeader("dirty-rect", opts.ptsUs, payloadLen, {
      refresh: false,
      batchEnd: opts.isBatchEnd,
    });
    const packet = new Uint8Array(VIDEO_FRAME_HEADER.HEADER_SIZE + payloadLen);
    packet.set(header, 0);
    const view = new DataView(packet.buffer, VIDEO_FRAME_HEADER.HEADER_SIZE, payloadLen);
    view.setUint16(0, x, false);
    view.setUint16(2, y, false);
    view.setUint16(4, width, false);
    view.setUint16(6, height, false);
    view.setUint8(8, DIRTY_RECT_CODEC.COPY_RECT);
    view.setUint16(9, srcX, false);
    view.setUint16(11, srcY, false);
    return packet;
  }

  const payloadLen = assertPayloadSize(
    VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE + opts.data.byteLength,
  );
  const header = encodeFrameHeader("dirty-rect", opts.ptsUs, payloadLen, {
    refresh: opts.isRefresh,
    batchEnd: opts.isBatchEnd,
  });
  const packet = new Uint8Array(VIDEO_FRAME_HEADER.HEADER_SIZE + payloadLen);
  packet.set(header, 0);
  const view = new DataView(
    packet.buffer,
    VIDEO_FRAME_HEADER.HEADER_SIZE,
    VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE,
  );
  view.setUint16(0, x, false);
  view.setUint16(2, y, false);
  view.setUint16(4, width, false);
  view.setUint16(6, height, false);
  view.setUint8(8, opts.codec);
  packet.set(opts.data, VIDEO_FRAME_HEADER.HEADER_SIZE + VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE);
  return packet;
}

export function decodeDirtyRectPayload(
  buf: Uint8Array,
  offset = 0,
  byteLength = buf.byteLength - offset,
): DecodedDirtyRectTile {
  if (byteLength < VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE) {
    throw new RangeError("Buffer too short for 9-byte dirty-rect subheader");
  }
  const view = new DataView(buf.buffer, buf.byteOffset + offset, byteLength);
  const x = view.getUint16(0, false);
  const y = view.getUint16(2, false);
  const width = view.getUint16(4, false);
  const height = view.getUint16(6, false);
  const codec = view.getUint8(8);

  if (width === 0 || height === 0) {
    throw new RangeError(`Dirty-rect dimensions must be positive, got ${width}x${height}`);
  }

  if (codec === DIRTY_RECT_CODEC.COPY_RECT) {
    if (
      byteLength <
      VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE +
        VIDEO_FRAME_HEADER.DIRTY_RECT_COPY_RECT_PAYLOAD_SIZE
    ) {
      throw new RangeError("Buffer too short for copy-rect srcX/srcY payload");
    }
    return {
      x,
      y,
      width,
      height,
      codec: DIRTY_RECT_CODEC.COPY_RECT,
      srcX: view.getUint16(9, false),
      srcY: view.getUint16(11, false),
    };
  }

  if (
    codec === DIRTY_RECT_CODEC.JPEG ||
    codec === DIRTY_RECT_CODEC.PNG ||
    codec === DIRTY_RECT_CODEC.RAW_RGBA
  ) {
    const dataStart = offset + VIDEO_FRAME_HEADER.DIRTY_RECT_SUBHEADER_SIZE;
    const data = buf.subarray(dataStart, offset + byteLength);
    if (codec === DIRTY_RECT_CODEC.RAW_RGBA) {
      const expected = width * height * 4;
      if (data.byteLength !== expected) {
        throw new RangeError(
          `RAW_RGBA payload length ${data.byteLength} does not match ${width}x${height}x4 (${expected})`,
        );
      }
    }
    return { x, y, width, height, codec, data };
  }

  throw new RangeError(`Unknown dirty-rect codec: ${codec}`);
}

export function encodeBinaryKeyPacket(keycode: number): Uint8Array {
  const buf = new Uint8Array(BINARY_INPUT.KEYCODE_PACKET_SIZE);
  const view = new DataView(buf.buffer);
  buf[0] = BINARY_INPUT.TYPE_KEYCODE;
  view.setUint32(1, keycode >>> 0, false);
  return buf;
}

export function decodeBinaryKeyPacket(
  buf: Uint8Array,
  offset = 0,
): { keycode: number } | null {
  if (buf.byteLength - offset < BINARY_INPUT.KEYCODE_PACKET_SIZE) return null;
  if (buf[offset] !== BINARY_INPUT.TYPE_KEYCODE) return null;
  const view = new DataView(buf.buffer, buf.byteOffset + offset, BINARY_INPUT.KEYCODE_PACKET_SIZE);
  return { keycode: view.getUint32(1, false) };
}

export function encodeBinaryTouchPacket(
  action: BinaryTouchAction,
  nx: number,
  ny: number,
): Uint8Array {
  const buf = new Uint8Array(BINARY_INPUT.TOUCH_PACKET_SIZE);
  const view = new DataView(buf.buffer);
  const clampedX = Number.isFinite(nx) ? Math.max(0, Math.min(1, nx)) : 0;
  const clampedY = Number.isFinite(ny) ? Math.max(0, Math.min(1, ny)) : 0;
  buf[0] = BINARY_INPUT.TYPE_TOUCH;
  buf[1] = action;
  view.setUint16(2, Math.round(clampedX * BINARY_INPUT.COORD_MAX), false);
  view.setUint16(4, Math.round(clampedY * BINARY_INPUT.COORD_MAX), false);
  return buf;
}

export function decodeBinaryTouchPacket(
  buf: Uint8Array,
  offset = 0,
): { action: BinaryTouchAction; nx: number; ny: number } | null {
  if (buf.byteLength - offset < BINARY_INPUT.TOUCH_PACKET_SIZE) return null;
  if (buf[offset] !== BINARY_INPUT.TYPE_TOUCH) return null;
  const action = buf[offset + 1];
  if (action !== 0 && action !== 1 && action !== 2) return null;
  const view = new DataView(buf.buffer, buf.byteOffset + offset, BINARY_INPUT.TOUCH_PACKET_SIZE);
  return {
    action,
    nx: view.getUint16(2, false) / BINARY_INPUT.COORD_MAX,
    ny: view.getUint16(4, false) / BINARY_INPUT.COORD_MAX,
  };
}

export function encodeBinaryScrollPacket(
  nx: number,
  ny: number,
  deltaX: number,
  deltaY: number,
): Uint8Array {
  const buf = new Uint8Array(BINARY_INPUT.SCROLL_PACKET_SIZE);
  const view = new DataView(buf.buffer);
  const clampedX = Number.isFinite(nx) ? Math.max(0, Math.min(1, nx)) : 0;
  const clampedY = Number.isFinite(ny) ? Math.max(0, Math.min(1, ny)) : 0;
  const clampI32 = (v: number) =>
    Number.isFinite(v) ? Math.max(-2147483648, Math.min(2147483647, Math.round(v))) : 0;
  buf[0] = BINARY_INPUT.TYPE_SCROLL;
  buf[1] = 0;
  view.setUint16(2, Math.round(clampedX * BINARY_INPUT.COORD_MAX), false);
  view.setUint16(4, Math.round(clampedY * BINARY_INPUT.COORD_MAX), false);
  view.setInt32(6, clampI32(deltaX), false);
  view.setInt32(10, clampI32(deltaY), false);
  return buf;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const HIGH_PROFILES = new Set([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244]);

/** Encodes a unified `0x01` binary UTF-8 text packet: `[0x01, len_u32BE, ...utf8]`. */
export function encodeBinaryTextPacket(text: string): Uint8Array {
  const bytes = TEXT_ENCODER.encode(text);
  const buf = new Uint8Array(BINARY_INPUT.TEXT_HEADER_SIZE + bytes.byteLength);
  buf[0] = BINARY_INPUT.TYPE_TEXT;
  new DataView(buf.buffer).setUint32(1, bytes.byteLength, false);
  buf.set(bytes, BINARY_INPUT.TEXT_HEADER_SIZE);
  return buf;
}

export function decodeBinaryTextPacket(
  buf: Uint8Array,
  offset = 0,
): { text: string } | null {
  const available = buf.byteLength - offset;
  if (available < BINARY_INPUT.TEXT_HEADER_SIZE) return null;
  if (buf[offset] !== BINARY_INPUT.TYPE_TEXT) return null;
  const len = new DataView(buf.buffer, buf.byteOffset + offset, BINARY_INPUT.TEXT_HEADER_SIZE).getUint32(1, false);
  if (available < BINARY_INPUT.TEXT_HEADER_SIZE + len) return null;
  return {
    text: TEXT_DECODER.decode(
      buf.subarray(
        offset + BINARY_INPUT.TEXT_HEADER_SIZE,
        offset + BINARY_INPUT.TEXT_HEADER_SIZE + len,
      ),
    ),
  };
}

/** Zero-copy Annex-B NALU splitter handling 3-byte (`00 00 01`) and 4-byte (`00 00 00 01`) start codes. */
export function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const n = data.byteLength;
  if (n < 4) return [];
  const starts: Array<[number, number]> = [];
  for (let i = 0; i + 3 <= n; ) {
    if (
      data[i] === 0 &&
      data[i + 1] === 0 &&
      (data[i + 2] === 1 || (i + 4 <= n && data[i + 2] === 0 && data[i + 3] === 1))
    ) {
      const len = data[i + 2] === 1 ? 3 : 4;
      starts.push([i, i + len]);
      i += len;
    } else {
      i += 1;
    }
  }
  if (!starts.length) return [data];
  const out: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const body = starts[i][1];
    const end = i + 1 < starts.length ? starts[i + 1][0] : n;
    if (end > body) out.push(data.subarray(body, end));
  }
  return out;
}

function parseSingleSpsBody(body: Uint8Array): { width: number; height: number } | null {
  const rbsp: number[] = [];
  for (let i = 0, zeros = 0; i < body.byteLength; i += 1) {
    const b = body[i];
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    rbsp.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  let pos = 0;
  const bits = (count: number): number => {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      if ((pos >> 3) >= rbsp.length) throw new RangeError("SPS EOF");
      val = (val << 1) | ((rbsp[pos >> 3] >> (7 - (pos++ & 7))) & 1);
    }
    return val;
  };
  const ue = (): number => {
    let zeros = 0;
    while (bits(1) === 0) if (++zeros > 32) throw new RangeError("Invalid Exp-Golomb");
    return zeros ? (1 << zeros) - 1 + bits(zeros) : 0;
  };
  const se = (): number => {
    const k = ue();
    return k & 1 ? (k + 1) >> 1 : -((k + 1) >> 1);
  };

  const profileIdc = bits(8);
  bits(16);
  ue();
  let chroma = 1;
  let sepPlane = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    chroma = ue();
    if (chroma === 3) sepPlane = bits(1);
    ue();
    ue();
    bits(1);
    if (bits(1) === 1) {
      for (let j = 0, count = chroma !== 3 ? 8 : 12; j < count; j += 1) {
        if (bits(1) !== 1) continue;
        for (let i = 0, last = 8, next = 8, sz = j < 6 ? 16 : 64; i < sz; i += 1) {
          if (next !== 0) next = (last + se() + 256) % 256;
          if (next !== 0) last = next;
        }
      }
    }
  }
  ue();
  const poc = ue();
  if (poc === 0) ue();
  else if (poc === 1) {
    bits(1);
    se();
    se();
    for (let i = 0, count = ue(); i < count; i += 1) se();
  }
  ue();
  bits(1);
  const mbW = ue();
  const mbH = ue();
  const frameMbsOnly = bits(1);
  if (frameMbsOnly === 0) bits(1);
  bits(1);
  const [cL, cR, cT, cB] = bits(1) === 1 ? [ue(), ue(), ue(), ue()] : [0, 0, 0, 0];
  const subX = sepPlane === 1 ? 1 : chroma === 1 || chroma === 2 ? 2 : 1;
  const subY = (sepPlane === 0 && chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  const width = (mbW + 1) * 16 - (cL + cR) * subX;
  const height = (2 - frameMbsOnly) * (mbH + 1) * 16 - (cT + cB) * subY;
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Extracts native video `(width, height)` from Annex-B H.264 SPS (NALU type 7). */
export function parseH264SpsDimensions(annexb: Uint8Array): { width: number; height: number } | null {
  for (const nalu of splitAnnexBNalus(annexb)) {
    if (nalu.byteLength < 2 || (nalu[0] & 0x1f) !== 7) continue;
    try {
      const dims = parseSingleSpsBody(nalu.subarray(1));
      if (dims) return dims;
    } catch {}
  }
  return null;
}

export function decodeBinaryScrollPacket(
  buf: Uint8Array,
  offset = 0,
): { nx: number; ny: number; deltaX: number; deltaY: number } | null {
  if (buf.byteLength - offset < BINARY_INPUT.SCROLL_PACKET_SIZE) return null;
  if (buf[offset] !== BINARY_INPUT.TYPE_SCROLL) return null;
  const view = new DataView(buf.buffer, buf.byteOffset + offset, BINARY_INPUT.SCROLL_PACKET_SIZE);
  return {
    nx: view.getUint16(2, false) / BINARY_INPUT.COORD_MAX,
    ny: view.getUint16(4, false) / BINARY_INPUT.COORD_MAX,
    deltaX: view.getInt32(6, false),
    deltaY: view.getInt32(10, false),
  };
}
