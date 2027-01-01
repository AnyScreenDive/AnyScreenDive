import { createHash } from "node:crypto";

const MIN_SCRCPY_JAR_BYTES = 10_000;
export const ENCODER_FAIL_RE = /video\/avc|MediaCodec|CreateOmxInputSurface|SIGSEGV|no suitable encoder|Configure failed/i;
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();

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
