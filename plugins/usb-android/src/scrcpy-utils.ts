import { createHash } from "node:crypto";
import sharp from "sharp";

const MIN_SCRCPY_JAR_BYTES = 10_000;
export const RAW_SCREENCAP_MAX_DIM = 8_192;
export const SCREENCAP_JPEG_MAX_DIM = 1_470;
export const SCREENCAP_JPEG_QUALITY = 72;
export const ENCODER_FAIL_RE = /video\/avc|MediaCodec|CreateOmxInputSurface|SIGSEGV|no suitable encoder|Configure failed/i;
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();

export interface RawScreencapHeader {
  readonly width: number;
  readonly height: number;
  readonly format: 1;
  readonly headerBytes: 12 | 16;
}

export function truncateUtf8(input: string, maxBytes: number): string {
  const bytes = UTF8_ENC.encode(input);
  if (bytes.byteLength <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return UTF8_DEC.decode(bytes.subarray(0, end));
}

export function summarizeScrcpyFailure(rawTail: string, fallback = "scrcpy-server exited"): string {
  const lines = rawTail.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (lines.length === 0) return fallback;
  const codecLine = lines.find((l) => ENCODER_FAIL_RE.test(l));
  if (codecLine) return codecLine.slice(0, 320);
  const errLine = lines.find((l) => /^(?:ERROR|FATAL|Exception|Caused by|Aborted):/i.test(l));
  return (errLine ?? lines.at(-1)!).slice(0, 320);
}

export function computePreFrameBackoffMs(failures: number, isFatalCodec: boolean): number {
  if (failures <= 0) return 0;
  if (!isFatalCodec && failures === 1) return 1_000;
  const exp = isFatalCodec ? failures : failures - 1;
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, exp - 1));
}

export function isValidScrcpyJar(bytes: Uint8Array, expectedSha256?: string): boolean {
  if (bytes.byteLength < MIN_SCRCPY_JAR_BYTES) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return false;
  }
  if (expectedSha256) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expectedSha256.trim().toLowerCase()) return false;
  }
  return true;
}

/** Parses Android raw `screencap` (12B or 16B little-endian header) for `PIXEL_FORMAT_RGBA_8888`. */
export function parseRawScreencapHeader(buf: Uint8Array): RawScreencapHeader | null {
  if (buf.byteLength < 12) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const format = view.getUint32(8, true);
  if (
    format !== 1 ||
    width < 1 ||
    width > RAW_SCREENCAP_MAX_DIM ||
    height < 1 ||
    height > RAW_SCREENCAP_MAX_DIM
  ) {
    return null;
  }
  const pixelBytes = width * height * 4;
  if (buf.byteLength === 12 + pixelBytes) {
    return { width, height, format: 1, headerBytes: 12 };
  }
  if (buf.byteLength >= 16 && buf.byteLength === 16 + pixelBytes) {
    return { width, height, format: 1, headerBytes: 16 };
  }
  return null;
}

/** Encodes raw RGBA `screencap` pixels directly to JPEG on host, bypassing device PNG zlib compression. */
export async function encodeRawScreencapToJpeg(
  buf: Uint8Array,
  header: RawScreencapHeader,
): Promise<{ width: number; height: number; dataBase64: string }> {
  const rgbaSlice = Buffer.from(
    buf.buffer,
    buf.byteOffset + header.headerBytes,
    buf.byteLength - header.headerBytes,
  );
  const { data, info } = await sharp(rgbaSlice, {
    raw: { width: header.width, height: header.height, channels: 4 },
  })
    .removeAlpha()
    .resize({
      width: SCREENCAP_JPEG_MAX_DIM,
      height: SCREENCAP_JPEG_MAX_DIM,
      fit: "inside",
      withoutEnlargement: true,
      kernel: "linear",
    })
    .jpeg({ quality: SCREENCAP_JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    dataBase64: data.toString("base64"),
  };
}
