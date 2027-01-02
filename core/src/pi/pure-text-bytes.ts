/** Pure UTF-8 byte and text primitives shared by tool-output and Skydive summary formatters. */

export const MAX_OUTPUT_PREVIEW_BYTES = 4096;

export function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function posInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : null;
}

export function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

export function sliceSuffixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let start = str.length - maxUnits;
  const first = str.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return str.slice(start);
}

export function capText(value: unknown, max: number): string {
  const s = String(value ?? "").trim();
  return !s ? "" : s.length <= max ? s : `${slicePrefixSafe(s, Math.max(1, max - 1))}…`;
}

export function truncateUtf8(text: unknown, maxBytes = MAX_OUTPUT_PREVIEW_BYTES): string {
  if (typeof text !== "string") return "";
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const suffix = "\n…(truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
    return buf.subarray(0, end).toString("utf8");
  }
  let end = maxBytes - suffixBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8") + suffix;
}

export function serializedTextBlockBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify([{ type: "text", text }]), "utf8");
}

export function truncateForTextBlock(raw: string, maxSerializedBytes = MAX_OUTPUT_PREVIEW_BYTES): string {
  let limit = Math.min(Buffer.byteLength(raw, "utf8"), maxSerializedBytes);
  let out = truncateUtf8(raw, limit);
  while (serializedTextBlockBytes(out) > maxSerializedBytes && limit > 32) {
    const excess = serializedTextBlockBytes(out) - maxSerializedBytes;
    limit = Math.max(32, limit - Math.max(16, excess));
    out = truncateUtf8(raw, limit);
  }
  return out;
}
