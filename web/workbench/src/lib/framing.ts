import {
  DIRTY_RECT_CODEC,
  VIDEO_FRAME_HEADER,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
  type DecodedFrameHeader,
  type DirtyRectCodec,
  type EncodeDirtyRectTileOptions,
} from "@anyscreendive/protocol/framing";

export {
  DIRTY_RECT_CODEC,
  VIDEO_FRAME_HEADER,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
  type DecodedFrameHeader,
  type DirtyRectCodec,
  type EncodeDirtyRectTileOptions,
};

export const H264_NALU_TYPE = {
  NON_IDR: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
} as const;

export type DecodedFramePacket =
  | {
      readonly kind: "session";
      readonly isClientResize: boolean;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "config" | "keyframe" | "delta" | "jpeg";
      readonly ptsUs: number;
      readonly payloadSize: number;
      readonly payload: Uint8Array;
    }
  | {
      readonly kind: "dirty-rect";
      readonly ptsUs: number;
      readonly isRefresh: boolean;
      readonly isBatchEnd: boolean;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly codec: DirtyRectCodec;
      readonly srcX?: number;
      readonly srcY?: number;
      readonly tileData: Uint8Array;
    };

export interface AnnexBNalu {
  readonly type: number;
  readonly startCodeLength: 0 | 3 | 4;
  readonly data: Uint8Array;
}

export interface AnnexBInspection {
  readonly nalus: AnnexBNalu[];
  readonly hasSps: boolean;
  readonly hasPps: boolean;
  readonly hasIdr: boolean;
  readonly spsNalu: Uint8Array | null;
  readonly ppsNalu: Uint8Array | null;
  readonly codec: string | null;
  readonly configBytes: Uint8Array | null;
}

export interface PreparedKeyChunk {
  readonly data: Uint8Array;
  readonly hasIdr: boolean;
  readonly inBandConfig: Uint8Array | null;
  readonly inBandCodec: string | null;
}

const EMPTY_BYTES = new Uint8Array(0);
const START_CODE_4B = new Uint8Array([0, 0, 0, 1]);
const toBytes = (input: ArrayBuffer | Uint8Array): Uint8Array =>
  input instanceof Uint8Array ? input : new Uint8Array(input);
const hex2 = (v: number): string => (v & 0xff).toString(16).toUpperCase().padStart(2, "0");

export function parseMediaPacket(input: ArrayBuffer | Uint8Array, offset = 0): DecodedFramePacket | null {
  const bytes = toBytes(input);
  if (offset < 0 || bytes.byteLength - offset < VIDEO_FRAME_HEADER.HEADER_SIZE) return null;

  let header: DecodedFrameHeader;
  try {
    header = decodeFrameHeader(bytes, offset);
  } catch {
    return null;
  }

  if (header.kind === "session") {
    return {
      kind: "session",
      isClientResize: header.isClientResize,
      width: header.width,
      height: header.height,
    };
  }

  const start = offset + VIDEO_FRAME_HEADER.HEADER_SIZE;
  const end = start + header.payloadSize;
  if (bytes.byteLength < end) return null;

  if (header.kind === "dirty-rect") {
    try {
      const tile = decodeDirtyRectPayload(bytes, start, header.payloadSize);
      if (tile.codec === DIRTY_RECT_CODEC.COPY_RECT) {
        return {
          kind: "dirty-rect",
          ptsUs: header.ptsUs,
          isRefresh: header.isRefresh,
          isBatchEnd: header.isBatchEnd,
          x: tile.x,
          y: tile.y,
          width: tile.width,
          height: tile.height,
          codec: tile.codec,
          srcX: tile.srcX,
          srcY: tile.srcY,
          tileData: EMPTY_BYTES,
        };
      }
      return {
        kind: "dirty-rect",
        ptsUs: header.ptsUs,
        isRefresh: header.isRefresh,
        isBatchEnd: header.isBatchEnd,
        x: tile.x,
        y: tile.y,
        width: tile.width,
        height: tile.height,
        codec: tile.codec,
        tileData: tile.data,
      };
    } catch {
      return null;
    }
  }

  return {
    kind: header.kind,
    ptsUs: header.ptsUs,
    payloadSize: header.payloadSize,
    payload: bytes.subarray(start, end),
  };
}

export function parseAnnexBNalus(data: Uint8Array): AnnexBNalu[] {
  const n = data.byteLength;
  if (n === 0) return [];
  const starts: Array<{ prefixStart: number; naluStart: number; startCodeLength: 3 | 4 }> = [];
  for (let i = 0; i + 3 <= n; ) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        starts.push({ prefixStart: i, naluStart: i + 3, startCodeLength: 3 });
        i += 3;
        continue;
      }
      if (i + 4 <= n && data[i + 2] === 0 && data[i + 3] === 1) {
        starts.push({ prefixStart: i, naluStart: i + 4, startCodeLength: 4 });
        i += 4;
        continue;
      }
    }
    i += 1;
  }
  if (!starts.length) return [{ type: data[0] & 0x1f, startCodeLength: 0, data }];
  const nalus: AnnexBNalu[] = [];
  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx].naluStart;
    const end = idx + 1 < starts.length ? starts[idx + 1].prefixStart : n;
    if (end > start) {
      const slice = data.subarray(start, end);
      nalus.push({ type: slice[0] & 0x1f, startCodeLength: starts[idx].startCodeLength, data: slice });
    }
  }
  return nalus;
}

export function packAnnexBNalus4B(naluPayloads: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = naluPayloads.reduce((acc, u) => acc + (u.byteLength ? 4 + u.byteLength : 0), 0);
  if (!total) return EMPTY_BYTES;
  const out = new Uint8Array(total);
  let off = 0;
  for (const u of naluPayloads) {
    if (u.byteLength) {
      out.set(START_CODE_4B, off);
      out.set(u, off + 4);
      off += 4 + u.byteLength;
    }
  }
  return out;
}

export function normalizeAnnexBStartCodes(data: Uint8Array): Uint8Array {
  if (!data.byteLength) return EMPTY_BYTES;
  const nalus = parseAnnexBNalus(data);
  if (!nalus.length) return EMPTY_BYTES;
  const packed = nalus.reduce((s, n) => s + 4 + n.data.byteLength, 0);
  return nalus.every((n) => n.startCodeLength === 4) && packed === data.byteLength
    ? new Uint8Array(data)
    : packAnnexBNalus4B(nalus.map((n) => n.data));
}

export const extractAvcCodecFromSps = (sps: Uint8Array): string | null =>
  sps.byteLength >= 4 && (sps[0] & 0x1f) === H264_NALU_TYPE.SPS
    ? `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`
    : null;

export function extractAvcCodecFromAnnexB(data: Uint8Array): string | null {
  for (const n of parseAnnexBNalus(data)) {
    if (n.type === H264_NALU_TYPE.SPS) {
      const codec = extractAvcCodecFromSps(n.data);
      if (codec) return codec;
    }
  }
  return null;
}

export function inspectAnnexB(data: Uint8Array): AnnexBInspection {
  const nalus = parseAnnexBNalus(data);
  const spsNalu = nalus.find((n) => n.type === H264_NALU_TYPE.SPS)?.data ?? null;
  const ppsNalu = nalus.find((n) => n.type === H264_NALU_TYPE.PPS)?.data ?? null;
  const spsList = nalus.filter((n) => n.type === H264_NALU_TYPE.SPS).map((n) => n.data);
  const ppsList = nalus.filter((n) => n.type === H264_NALU_TYPE.PPS).map((n) => n.data);
  return {
    nalus,
    hasSps: spsNalu !== null,
    hasPps: ppsNalu !== null,
    hasIdr: nalus.some((n) => n.type === H264_NALU_TYPE.IDR),
    spsNalu,
    ppsNalu,
    codec: spsNalu ? extractAvcCodecFromSps(spsNalu) : null,
    configBytes: spsList.length && ppsList.length ? packAnnexBNalus4B([...spsList, ...ppsList]) : null,
  };
}

export const bytesEqual = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
  a === b || (Boolean(a && b && a.byteLength === b.byteLength) && a!.every((v, i) => v === b![i]));

export const hasConfigChanged = (prev: Uint8Array | null, next: Uint8Array | null): boolean =>
  Boolean(next && next.byteLength > 0 && !bytesEqual(prev, next));

export function prepareKeyChunkAnnexB(cachedConfig: Uint8Array, framePayload: Uint8Array): PreparedKeyChunk {
  const insp = inspectAnnexB(framePayload);
  const cfg = insp.configBytes ?? normalizeAnnexBStartCodes(cachedConfig);
  const body = packAnnexBNalus4B(
    insp.nalus
      .filter((n) => n.type !== H264_NALU_TYPE.SPS && n.type !== H264_NALU_TYPE.PPS)
      .map((n) => n.data),
  );
  const data = new Uint8Array(cfg.byteLength + body.byteLength);
  data.set(cfg, 0);
  data.set(body, cfg.byteLength);
  return { data, hasIdr: insp.hasIdr, inBandConfig: insp.configBytes, inBandCodec: insp.codec };
}
