/** Shared Skydive run-card models, evidence merging, URI checks, and canonical summary reader. */

import path from "node:path";
import type {
  CrossStageLedgerEntry,
  RoiCropItem,
  RunOutcome,
  TokenUsage,
} from "@anyscreendive/protocol";
import { readJsonFile } from "../shared/utils.ts";
import { extractRunForensics, type SkydiveForensicsSummary } from "./forensics-summary.ts";
import { normalizeVerdict } from "./live-reducer.ts";

export type { SkydiveForensicsSummary };

const BLOCKED_URI_SCHEMES = /^\s*(?:javascript|vbscript|data):/i;

function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function finiteInt(v: unknown): number | null {
  const n = finiteNum(v);
  return n !== null ? Math.trunc(n) : null;
}

export function nonNegativeInt(v: unknown): number | null {
  const n = finiteInt(v);
  return n !== null && n >= 0 ? n : null;
}

export function firstArray(...cands: unknown[]): unknown[] {
  for (const c of cands) {
    if (Array.isArray(c)) return c;
  }
  return [];
}

export function isBlockedUriScheme(raw: string): boolean {
  return BLOCKED_URI_SCHEMES.test(raw);
}

/** Normalizes a run-relative asset path while blocking traversal (`..`) and absolute escapes. */
export function normalizeRunRelativePath(raw: string | null | undefined, runDir: string): string | null {
  const trimmed = asStr(raw);
  if (!trimmed || isBlockedUriScheme(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  const resolvedRoot = path.resolve(runDir);
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed.replace(/\\/g, "/"));
  const rel = path.relative(resolvedRoot, candidate).replace(/\\/g, "/");
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel;
}

export function mergeRoiCrops(
  base: readonly RoiCropItem[],
  incoming: readonly RoiCropItem[],
): RoiCropItem[] {
  const seen = new Set<string>();
  const out: RoiCropItem[] = [];
  for (const item of [...base, ...incoming]) {
    if (!item.cropPath || seen.has(item.cropPath)) continue;
    seen.add(item.cropPath);
    out.push(item);
  }
  return out;
}

export function mergeCrossStageLedger(
  base: readonly CrossStageLedgerEntry[],
  incoming: readonly CrossStageLedgerEntry[],
): CrossStageLedgerEntry[] {
  const seen = new Set<string>();
  const out: CrossStageLedgerEntry[] = [];
  for (const item of [...base, ...incoming]) {
    const key = `${item.stageIndex}:${item.key}:${item.value}`;
    if (!item.key || !item.value || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseTokenUsage(raw: unknown): TokenUsage | null {
  const obj = asRec(raw);
  if (!obj) return null;
  const input = finiteNum(obj.input ?? obj.input_tokens ?? obj.prompt_tokens);
  const output = finiteNum(obj.output ?? obj.output_tokens ?? obj.completion_tokens);
  const cached = finiteNum(obj.cached ?? obj.cached_tokens ?? obj.cache_read_input_tokens);
  if (input === null && output === null && cached === null) return null;
  return {
    input: input !== null ? Math.max(0, Math.round(input)) : null,
    output: output !== null ? Math.max(0, Math.round(output)) : null,
    cached: cached !== null ? Math.max(0, Math.round(cached)) : null,
  };
}

function parseRoiCrops(raw: unknown, runDir: string): RoiCropItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const cropPath = normalizeRunRelativePath(asStr(rec.crop_path ?? rec.cropPath), runDir);
    if (!cropPath) return [];
    const box = Array.isArray(rec.box_norm ?? rec.boxNorm)
      ? ((rec.box_norm ?? rec.boxNorm) as unknown[]).map((n) => finiteNum(n) ?? 0)
      : [];
    return [
      {
        framePath: normalizeRunRelativePath(asStr(rec.frame_path ?? rec.framePath), runDir),
        cropPath,
        boxNorm: box,
        scale: finiteNum(rec.scale) ?? 1,
        purpose: asStr(rec.purpose) ?? "",
        stageIndex: finiteInt(rec.stage_index ?? rec.stageIndex),
      },
    ];
  });
}

function parseLedger(raw: unknown, runDir: string): CrossStageLedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const key = asStr(rec.key);
    const value = asStr(rec.value);
    if (!key || !value) return [];
    return [
      {
        key,
        value,
        stageIndex: finiteInt(rec.stage_index ?? rec.stageIndex) ?? 0,
        framePath: normalizeRunRelativePath(asStr(rec.frame_path ?? rec.framePath), runDir),
        source: asStr(rec.source) ?? "model",
      },
    ];
  });
}

export interface RunSummaryMetadata {
  readonly outcome: RunOutcome | null;
  readonly inconclusiveCount: number | null;
  readonly hasWriteAction: boolean;
  readonly hasVideo: boolean;
  readonly recordingPath: string | null;
  readonly wallSec: number | null;
  readonly roiCrops: RoiCropItem[];
  readonly crossStageLedger: CrossStageLedgerEntry[];
  readonly tokenUsage: TokenUsage | null;
  readonly forensics: SkydiveForensicsSummary[];
}

/** Prefers Python canonical `run-card.json`, falling back to `summary.json`. */
export async function readSummaryMetadata(runDir: string): Promise<RunSummaryMetadata> {
  const rc = asRec(await readJsonFile(path.join(runDir, "run-card.json"))) ?? {};
  const isCanonical = Object.keys(rc).length > 0;
  const sum = asRec(await readJsonFile(path.join(runDir, "summary.json"))) ?? {};
  const obj = isCanonical ? rc : sum;
  if (!Object.keys(obj).length) {
    return {
      outcome: null,
      inconclusiveCount: null,
      hasWriteAction: false,
      hasVideo: false,
      recordingPath: null,
      wallSec: null,
      roiCrops: [],
      crossStageLedger: [],
      tokenUsage: null,
      forensics: [],
    };
  }
  const meta = asRec(obj.meta) ?? {};
  const sumMeta = asRec(sum.meta) ?? {};
  const norm = normalizeVerdict(asStr(obj.outcome) ?? (isCanonical ? asStr(obj.status) : null));
  const wallSec =
    finiteNum(obj.wall_sec ?? obj.wallSec) ??
    (finiteNum(obj.wall_ms ?? sum.wall_ms) !== null ? finiteNum(obj.wall_ms ?? sum.wall_ms)! / 1000 : null);
  const recordingPath =
    normalizeRunRelativePath(asStr(obj.recording_path ?? obj.recordingPath ?? sum.recording_path), runDir);
  const rcForensics = extractRunForensics(obj, runDir);
  return {
    outcome: norm === "pass" || norm === "fail" || norm === "inconclusive" ? norm : null,
    inconclusiveCount: finiteInt(obj.inconclusiveCount ?? obj.inconclusive_count ?? sum.inconclusive_count),
    hasWriteAction:
      obj.hasWriteAction === true ||
      obj.has_write_action === true ||
      meta.has_write_action === true ||
      sum.has_write_action === true,
    hasVideo: obj.has_video === true || obj.hasVideo === true || Boolean(recordingPath),
    recordingPath,
    wallSec,
    roiCrops: parseRoiCrops(firstArray(obj.roi_crops, obj.roiCrops, sum.roi_crops), runDir),
    crossStageLedger: parseLedger(
      firstArray(obj.cross_stage_ledger, obj.crossStageLedger, sum.cross_stage_ledger),
      runDir,
    ),
    tokenUsage: parseTokenUsage(obj.tokenUsage ?? meta.token_usage ?? sumMeta.token_usage),
    forensics: rcForensics.length ? rcForensics : extractRunForensics(sum, runDir),
  };
}
