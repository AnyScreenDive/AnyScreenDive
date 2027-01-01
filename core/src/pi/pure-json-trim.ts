/** JSON-aware tool-data trimming: shrinks auxiliary arrays/fields before touching primary text slices. */

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function jsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

const PRIMARY_TEXT_KEYS = new Set(["text", "content", "markdown", "body", "output"]);

interface OmittedArrayInfo {
  readonly key: string;
  readonly kept: number;
  readonly original: number;
}

interface TrimmedStringInfo {
  readonly key: string;
  readonly kept: number;
  readonly original: number;
  readonly offset: number | null;
  readonly nextOffset: number | null;
}

function applyArrayKeep(doc: Record<string, unknown>, key: string, original: unknown[], keep: number): void {
  doc[key] = original.slice(0, keep);
  if (keep < original.length) {
    doc[`${key}Truncated`] = true;
    doc[`${key}Omitted`] = original.length - keep;
  }
}

function applyStringKeep(
  doc: Record<string, unknown>,
  key: string,
  original: string,
  keep: number,
): { offset: number | null; nextOffset: number | null } {
  const kept = slicePrefixSafe(original, keep);
  doc[key] = kept;
  if (kept.length >= original.length) return { offset: null, nextOffset: null };
  const offset = typeof doc.offset === "number" && Number.isFinite(doc.offset)
    ? Math.max(0, Math.trunc(doc.offset))
    : null;
  const nextOffset = offset !== null ? offset + kept.length : key === "text" ? kept.length : null;
  doc[`${key}Truncated`] = true;
  doc[`${key}OmittedChars`] = original.length - kept.length;
  if (nextOffset !== null) {
    doc.nextOffset = nextOffset;
    doc.truncated = true;
  }
  if (key === "text") doc.textOriginalChars = original.length;
  return { offset, nextOffset };
}

function attemptTrim(
  source: Record<string, unknown>,
  targetChars: number,
): {
  doc: Record<string, unknown>;
  omittedArrays: OmittedArrayInfo[];
  trimmedStrings: TrimmedStringInfo[];
} {
  const doc = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  const omittedArrays: OmittedArrayInfo[] = [];
  const trimmedStrings: TrimmedStringInfo[] = [];
  const fits = (): boolean => jsonLength(doc) <= targetChars;

  const arrayKeys = Object.keys(doc)
    .filter((key) => Array.isArray(doc[key]))
    .sort((a, b) => jsonLength(doc[b]) - jsonLength(doc[a]));
  for (const key of arrayKeys) {
    if (fits()) break;
    const original = doc[key] as unknown[];
    if (!original.length) continue;
    const measure = (keep: number): number => {
      const temp: Record<string, unknown> = { ...doc };
      applyArrayKeep(temp, key, original, keep);
      return jsonLength(temp);
    };
    let lo = 0;
    let hi = original.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measure(mid) <= targetChars) lo = mid;
      else hi = mid - 1;
    }
    const keep = Math.min(lo, original.length);
    applyArrayKeep(doc, key, original, keep);
    omittedArrays.push({ key, kept: keep, original: original.length });
  }

  const stringKeys = Object.keys(doc)
    .filter((key) => typeof doc[key] === "string" && (doc[key] as string).length > 0)
    .filter((key) => !key.endsWith("Truncated") && !key.endsWith("Omitted") && !key.endsWith("OmittedChars"))
    .sort((a, b) => {
      const aPrimary = PRIMARY_TEXT_KEYS.has(a) ? 1 : 0;
      const bPrimary = PRIMARY_TEXT_KEYS.has(b) ? 1 : 0;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return (doc[b] as string).length - (doc[a] as string).length;
    });
  for (const key of stringKeys) {
    if (fits()) break;
    const original = doc[key] as string;
    const measure = (keep: number): number => {
      const temp: Record<string, unknown> = { ...doc };
      applyStringKeep(temp, key, original, keep);
      return jsonLength(temp);
    };
    let lo = 0;
    let hi = original.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measure(mid) <= targetChars) lo = mid;
      else hi = mid - 1;
    }
    const keep = Math.min(lo, original.length);
    if (keep >= original.length) continue;
    const { offset, nextOffset } = applyStringKeep(doc, key, original, keep);
    trimmedStrings.push({ key, kept: keep, original: original.length, offset, nextOffset });
  }
  return { doc, omittedArrays, trimmedStrings };
}

function buildTrimNote(
  omittedArrays: readonly OmittedArrayInfo[],
  trimmedStrings: readonly TrimmedStringInfo[],
  label: string,
  doc: Record<string, unknown>,
): string {
  const parts: string[] = [];
  for (const item of omittedArrays) {
    parts.push(`${item.key}: kept ${item.kept}/${item.original} items (${item.original - item.kept} omitted)`);
  }
  for (const item of trimmedStrings) {
    const position =
      item.offset !== null && item.nextOffset !== null
        ? ` at offset ${item.offset}, resume at nextOffset ${item.nextOffset}`
        : "";
    parts.push(
      `${item.key}: kept ${item.kept}/${item.original} chars${position} (${item.original - item.kept} chars omitted; prefix kept)`,
    );
  }
  if (typeof doc.offset === "number" && typeof doc.nextOffset === "number") {
    parts.push(`text slice offset=${doc.offset} nextOffset=${doc.nextOffset}`);
  }
  return `\n[trimmed ${label} output: ${parts.join("; ")}]`;
}

export interface JsonToolDataTrimResult {
  readonly text: string;
  readonly trimmed: boolean;
}

/**
 * Serializes a JSON tool result within `maxChars`, trimming auxiliary arrays (e.g. `controls`)
 * first and preserving the primary `text` slice; if `text` itself must shrink, it keeps a
 * prefix and reports `nextOffset` explicitly so pagination stays trustworthy.
 */
export function trimJsonToolDataForBudget(
  data: Record<string, unknown>,
  maxChars: number,
  opts: { readonly toolLabel?: string } = {},
): JsonToolDataTrimResult {
  const serialized = JSON.stringify(data);
  if (serialized.length <= maxChars) {
    return { text: serialized, trimmed: false };
  }
  const label = opts.toolLabel?.trim() || "tool";
  const reserve = 240;
  let target = Math.max(256, maxChars - reserve);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = attemptTrim(data, target);
    const note =
      result.omittedArrays.length || result.trimmedStrings.length
        ? buildTrimNote(result.omittedArrays, result.trimmedStrings, label, result.doc)
        : "";
    const json = JSON.stringify(result.doc);
    const combined = `${json}${note}`;
    if (combined.length <= maxChars) {
      return { text: combined, trimmed: true };
    }
    const excess = combined.length - maxChars;
    if (!result.trimmedStrings.length && !result.omittedArrays.length) break;
    target = Math.max(128, target - excess - 24);
  }
  const fallback = attemptTrim(data, Math.max(128, maxChars - reserve));
  const note =
    fallback.omittedArrays.length || fallback.trimmedStrings.length
      ? buildTrimNote(fallback.omittedArrays, fallback.trimmedStrings, label, fallback.doc)
      : "";
  return { text: slicePrefixSafe(`${JSON.stringify(fallback.doc)}${note}`, maxChars), trimmed: true };
}
