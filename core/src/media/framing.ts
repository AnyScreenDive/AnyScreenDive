import {
  BINARY_INPUT,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTextPacket,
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
  decodeBinaryTextPacket,
  decodeBinaryTouchPacket,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTextPacket,
  encodeBinaryTouchPacket,
  encodeDirtyRectTilePacket,
  encodeFrameHeader,
  encodeFramePacket,
  encodeSessionPacket,
  parseH264SpsDimensions,
  splitAnnexBNalus,
  type BinaryTouchAction,
  type DecodedDirtyRectTile,
  type DecodedFrameHeader,
} from "@anyscreendive/protocol";

const HDR = 12;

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

export function decodeBinaryInputPacket(buf: Uint8Array, offset = 0): DecodedBinaryInput | null {
  if (buf.byteLength - offset < 1) return null;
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
      const parsed = decodeBinaryTextPacket(buf, offset);
      return parsed ? { type: "text", text: parsed.text } : null;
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
