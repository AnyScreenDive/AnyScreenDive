import {
  BINARY_INPUT,
  VIDEO_FRAME_HEADER,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTouchPacket,
  decodeFrameHeader,
  type BinaryTouchAction,
  type DecodedFrameHeader,
} from "@anyscreendive/protocol";

export {
  BINARY_INPUT,
  DIRTY_RECT_CODEC,
  VIDEO_FRAME_HEADER,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTouchPacket,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTouchPacket,
  encodeDirtyRectTilePacket,
  encodeFrameHeader,
  encodeFramePacket,
  encodeSessionPacket,
  type BinaryTouchAction,
  type DecodedDirtyRectTile,
  type DecodedFrameHeader,
} from "@anyscreendive/protocol";

const TEXT_DECODER = new TextDecoder();
const HIGH_PROFILES = new Set([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244]);
const HDR = VIDEO_FRAME_HEADER.HEADER_SIZE;

export interface ParsedOspPacket {
  readonly header: DecodedFrameHeader;
  readonly payload: Uint8Array;
  readonly rawPacket: Uint8Array;
}

export type DecodedBinaryInput =
  | { readonly type: "touch"; readonly action: BinaryTouchAction; readonly nx: number; readonly ny: number }
  | { readonly type: "scroll"; readonly nx: number; readonly ny: number; readonly deltaX: number; readonly deltaY: number }
  | { readonly type: "keycode"; readonly keycode: number }
  | { readonly type: "text"; readonly text: string };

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

export function decodeBinaryInputPacket(buf: Uint8Array, offset = 0): DecodedBinaryInput | null {
  const available = buf.byteLength - offset;
  if (available < 1) return null;
  switch (buf[offset]) {
    case BINARY_INPUT.TYPE_TOUCH: {
      const parsed = decodeBinaryTouchPacket(buf, offset);
      return parsed ? { type: "touch", ...parsed } : null;
    }
    case BINARY_INPUT.TYPE_SCROLL: {
      const parsed = decodeBinaryScrollPacket(buf, offset);
      return parsed ? { type: "scroll", ...parsed } : null;
    }
    case BINARY_INPUT.TYPE_KEYCODE: {
      const parsed = decodeBinaryKeyPacket(buf, offset);
      return parsed ? { type: "keycode", keycode: parsed.keycode } : null;
    }
    case BINARY_INPUT.TYPE_TEXT: {
      if (available < 5) return null;
      const len = new DataView(buf.buffer, buf.byteOffset + offset, 5).getUint32(1, false);
      if (available < 5 + len) return null;
      return { type: "text", text: TEXT_DECODER.decode(buf.subarray(offset + 5, offset + 5 + len)) };
    }
    default:
      return null;
  }
}

/** Zero-copy incremental parser for 12B/53-bit OSP v1 binary streams. */
export class OspStreamParser {
  private pending: Uint8Array = new Uint8Array(0);

  reset(): void {
    this.pending = new Uint8Array(0);
  }

  append(chunk: Uint8Array): ParsedOspPacket[] {
    if (!chunk.byteLength) return [];
    const buf =
      this.pending.byteLength === 0
        ? chunk
        : (() => {
            const merged = new Uint8Array(this.pending.byteLength + chunk.byteLength);
            merged.set(this.pending, 0);
            merged.set(chunk, this.pending.byteLength);
            return merged;
          })();

    const packets: ParsedOspPacket[] = [];
    let pos = 0;
    while (buf.byteLength - pos >= HDR) {
      let header: DecodedFrameHeader;
      try {
        header = decodeFrameHeader(buf, pos);
      } catch {
        this.pending = new Uint8Array(0);
        return packets;
      }
      const pktLen = HDR + header.payloadSize;
      if (buf.byteLength - pos < pktLen) break;
      packets.push({
        header,
        payload: buf.subarray(pos + HDR, pos + pktLen),
        rawPacket: buf.subarray(pos, pos + pktLen),
      });
      pos += pktLen;
    }
    this.pending = pos < buf.byteLength ? buf.slice(pos) : new Uint8Array(0);
    return packets;
  }
}
