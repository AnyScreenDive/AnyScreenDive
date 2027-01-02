/** Shared Skydive run-card models, evidence merging, URI checks, and canonical summary reader. */

import path from "node:path";
import type {
  CrossStageLedgerEntry,
  KeyPointItem,
  RoiCropItem,
  RunCard,
  RunOutcome,
  StageItem,
  TokenUsage,
} from "@anyscreendive/protocol";
import { readJsonFile } from "../shared/utils.ts";
import { extractRunForensics, type SkydiveForensicsSummary } from "./forensics-summary.ts";
import { collectRawStageFrames, deriveVerificationState, normalizeStageStatus, normalizeVerdict, parseFailureKind, parseVerificationState } from "./live-reducer.ts";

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
  const out = base.map((entry) => ({ ...entry }));
  const indexByKey = new Map(
    out.map((entry, index) => [`${entry.stageIndex}:${entry.key}:${entry.value}:${entry.source}`, index]),
  );
  for (const item of incoming) {
    if (!item.key || !item.value) continue;
    const key = `${item.stageIndex}:${item.key}:${item.value}:${item.source}`;
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, out.length);
      out.push({ ...item });
      continue;
    }
    const prev = out[existingIndex]!;
    out[existingIndex] = {
      ...prev,
      ...(item.framePath ? { framePath: item.framePath } : {}),
      ...(item.verified !== undefined ? { verified: item.verified } : {}),
    };
  }
  return out;
}

export function parseAttemptedWriteTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    const text = asStr(value);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

export function deriveTotalWallSec(
  obj: Record<string, unknown>,
  meta: Record<string, unknown>,
  sum: Record<string, unknown>,
  sumMeta: Record<string, unknown>,
): number | null {
  const explicit = finiteNum(
    obj.totalWallSec ??
      obj.total_wall_sec ??
      meta.total_wall_sec ??
      meta.totalWallSec ??
      sum.totalWallSec ??
      sum.total_wall_sec ??
      sumMeta.total_wall_sec ??
      sumMeta.totalWallSec,
  );
  if (explicit !== null) return explicit;
  const setupSec = finiteNum(meta.setup_sec ?? sumMeta.setup_sec);
  const execSec =
    finiteNum(meta.exec_wall_sec ?? sumMeta.exec_wall_sec) ??
    (finiteNum(sum.wall_ms ?? obj.wall_ms) !== null ? finiteNum(sum.wall_ms ?? obj.wall_ms)! / 1000 : null);
  if (setupSec !== null && execSec !== null) return Math.round((setupSec + execSec) * 1000) / 1000;
  return null;
}

function parseSummaryKeyPoints(raw: unknown, stageIndex: number, runDir: string): KeyPointItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, i) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const point = asStr(rec.point ?? rec.label ?? rec.assertion);
    if (!point) return [];
    const verdictRaw = normalizeVerdict(rec.verdict) ?? asStr(rec.verdict);
    const inconclusive = Boolean(rec.inconclusive) || verdictRaw === "inconclusive" || verdictRaw === "impossible";
    const ok = inconclusive ? false : Boolean(rec.ok ?? rec.passed ?? verdictRaw === "pass");
    const framePath = normalizeRunRelativePath(asStr(rec.frame_path ?? rec.framePath), runDir);
    const videoTimeMs = finiteNum(rec.video_time_ms ?? rec.videoTimeMs);
    const videoTimeSec = finiteNum(rec.video_time_sec ?? rec.videoTimeSec);
    return [
      {
        index: finiteInt(rec.index) ?? i + 1,
        stageIndex,
        point,
        ok,
        verdict: verdictRaw || null,
        inconclusive,
        evidence: asStr(rec.evidence ?? rec.reason) ?? "",
        observed: asStr(rec.observed),
        framePath,
        videoTimeSec: videoTimeSec ?? (videoTimeMs !== null ? videoTimeMs / 1000 : null),
      },
    ];
  });
}

function parseSummaryStages(raw: unknown, runDir: string): StageItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, fallbackIndex) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const idx = finiteInt(rec.stage_index ?? rec.stageIndex ?? rec.index) ?? fallbackIndex + 1;
    if (idx <= 0) return [];
    const audit = asRec(rec.audit);
    const auditMeta = asRec(audit?.meta) ?? {};
    const rawStatus = rec.status ?? rec.stage_status;
    const stageStatus = normalizeStageStatus(rawStatus) ?? asStr(rawStatus);
    const verdictRaw = audit?.verdict ?? rec.auditVerdict ?? rec.audit_verdict;
    const auditVerdict =
      verdictRaw === undefined || verdictRaw === null
        ? null
        : (normalizeVerdict(verdictRaw) ?? asStr(verdictRaw)) || null;
    const auditPassed =
      typeof audit?.ok === "boolean"
        ? audit.ok
        : typeof rec.auditPassed === "boolean"
          ? rec.auditPassed
          : auditVerdict === "pass"
            ? true
            : auditVerdict === "fail" || auditVerdict === "inconclusive" || auditVerdict === "impossible"
              ? false
              : null;
    const auditObserved =
      asStr(rec.audit_observed ?? rec.auditObserved ?? rec.observed ?? auditMeta.observed ?? audit?.observed) ?? null;
    const auditFramePaths = Array.isArray(audit?.frame_paths)
      ? audit.frame_paths.map((p) => normalizeRunRelativePath(asStr(p), runDir)).filter((p): p is string => Boolean(p))
      : [];
    const checkpoints = Array.isArray(rec.checkpoints) ? rec.checkpoints : [];
    const stageFramesRaw = auditFramePaths.length > 0 ? [] : collectRawStageFrames(rec);
    const fallbackFramePathsRaw =
      auditFramePaths.length > 0
        ? []
        : stageFramesRaw.length > 0
          ? stageFramesRaw
          : checkpoints.map((c) => asStr(asRec(c)?.frame_path)).filter((p): p is string => Boolean(p));
    const framePaths =
      auditFramePaths.length > 0
        ? auditFramePaths
        : [...new Set(fallbackFramePathsRaw.map((p) => normalizeRunRelativePath(p, runDir)).filter((p): p is string => Boolean(p)))];
    const settledCheckpoint = [...checkpoints].reverse().find((c) => {
      const label = (asStr(asRec(c)?.label) ?? "").toLowerCase();
      return label.includes("settled");
    });
    const frameRelativePath =
      normalizeRunRelativePath(
        asStr(rec.frame_path ?? rec.frameRelativePath ?? asRec(settledCheckpoint)?.frame_path),
        runDir,
      ) ?? framePaths.at(-1) ?? null;
    const verificationState =
      parseVerificationState(rec.verification_state ?? rec.verificationState) ??
      deriveVerificationState({ auditPassed, auditVerdict, stageStatus });
    const execObservation = asStr(rec.exec_observation ?? rec.execObservation);
    const finalReflection = asStr(
      rec.final_reflection ?? rec.finalReflection ?? rec.final_note ?? rec.finalNote,
    );
    const supersededByReplan = finiteInt(rec.superseded_by_replan ?? rec.supersededByReplan);
    const auditNeedsReview =
      typeof rec.auditNeedsReview === "boolean"
        ? rec.auditNeedsReview
        : typeof rec.needs_review === "boolean"
          ? rec.needs_review
          : typeof auditMeta.needs_review === "boolean"
            ? auditMeta.needs_review
            : null;
    const auditReviewReason =
      asStr(rec.auditReviewReason ?? rec.review_reason ?? auditMeta.review_reason ?? auditMeta.reviewReason) ?? null;
    const segmentIndex = finiteInt(rec.segment_index ?? rec.segmentIndex);
    const segmentLabel = asStr(rec.segment_label ?? rec.segmentLabel) ?? null;
    const evidenceFrame = asStr(rec.evidenceFrame ?? rec.evidence_frame) ?? frameRelativePath ?? framePaths.at(-1) ?? null;
    const stage: StageItem = {
      index: idx,
      mode: asStr(rec.mode) || "s1",
      act: asStr(rec.goal ?? rec.stage_name ?? rec.act ?? rec.action) || `Stage ${idx}`,
      assertText: asStr(rec.assert_spec ?? rec.assertText ?? rec.assert) || null,
      execDone: true,
      stageStatus: stageStatus || null,
      isSuperseded:
        stageStatus === "skipped" ||
        rec.isSuperseded === true ||
        rec.superseded === true ||
        supersededByReplan !== null,
      supersededByReplan,
      auditPassed,
      auditVerdict,
      auditTier: audit?.tier !== undefined && audit?.tier !== null ? String(audit.tier) : null,
      auditReason: asStr(audit?.why ?? rec.auditReason) || asStr(rec.error) || null,
      auditObserved,
      auditNeedsReview,
      auditReviewReason,
      verificationState,
      frameRelativePath,
      evidenceFrame,
      framePaths,
      subActions: Array.isArray(rec.sub_actions)
        ? rec.sub_actions.map((s) => asStr(s)).filter((s): s is string => Boolean(s))
        : [],
      keyPoints: parseSummaryKeyPoints(audit?.key_points_checked ?? rec.key_points_checked, idx, runDir),
      roiCrops: parseRoiCrops(audit?.roi_crops ?? rec.roi_crops, runDir),
      segmentIndex,
      segmentLabel,
      tStartSec: finiteNum(rec.video_start_ms) !== null ? finiteNum(rec.video_start_ms)! / 1000 : null,
      ckptTimeSec: finiteNum(rec.video_end_ms) !== null ? finiteNum(rec.video_end_ms)! / 1000 : null,
      tEndSec: finiteNum(rec.video_end_ms) !== null ? finiteNum(rec.video_end_ms)! / 1000 : null,
      execObservation: execObservation ?? null,
      finalReflection: finalReflection ?? null,
    };
    return [stage];
  });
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
  const parsed = raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const key = asStr(rec.key);
    const value = asStr(rec.value);
    if (!key || !value) return [];
    const verified =
      typeof rec.verified === "boolean"
        ? rec.verified
        : typeof rec.is_verified === "boolean"
          ? rec.is_verified
          : undefined;
    return [
      {
        key,
        value,
        stageIndex: finiteInt(rec.stage_index ?? rec.stageIndex) ?? 0,
        framePath: normalizeRunRelativePath(asStr(rec.frame_path ?? rec.framePath), runDir),
        source: asStr(rec.source) ?? "model",
        ...(verified !== undefined ? { verified } : {}),
      },
    ];
  });
  return mergeCrossStageLedger([], parsed);
}

export interface RunSummaryMetadata {
  readonly outcome: RunOutcome | null;
  readonly inconclusiveCount: number | null;
  readonly hasWriteAction: boolean;
  readonly failureKind: RunCard["failureKind"] | null;
  readonly attemptedWriteTools: string[];
  readonly totalWallSec: number | null;
  readonly hasVideo: boolean;
  readonly recordingPath: string | null;
  readonly wallSec: number | null;
  readonly roiCrops: RoiCropItem[];
  readonly crossStageLedger: CrossStageLedgerEntry[];
  readonly stages: StageItem[];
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
      failureKind: null,
      attemptedWriteTools: [],
      totalWallSec: null,
      hasVideo: false,
      recordingPath: null,
      wallSec: null,
      roiCrops: [],
      crossStageLedger: [],
      stages: [],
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
    failureKind: parseFailureKind(
      obj.failureKind ??
        obj.failure_kind ??
        meta.failure_kind ??
        meta.failureKind ??
        sum.failure_kind ??
        sum.failureKind ??
        sumMeta.failure_kind,
    ),
    attemptedWriteTools: parseAttemptedWriteTools(
      obj.attemptedWriteTools ??
        obj.attempted_write_tools ??
        meta.attempted_write_tools ??
        meta.attemptedWriteTools ??
        sum.attempted_write_tools ??
        sum.attemptedWriteTools ??
        sumMeta.attempted_write_tools,
    ),
    totalWallSec: deriveTotalWallSec(obj, meta, sum, sumMeta),
    hasVideo: obj.has_video === true || obj.hasVideo === true || Boolean(recordingPath),
    recordingPath,
    wallSec,
    roiCrops: parseRoiCrops(firstArray(obj.roi_crops, obj.roiCrops, sum.roi_crops), runDir),
    crossStageLedger: parseLedger(
      firstArray(obj.cross_stage_ledger, obj.crossStageLedger, sum.cross_stage_ledger),
      runDir,
    ),
    stages: parseSummaryStages(firstArray(sum.stages, obj.stages), runDir),
    tokenUsage: parseTokenUsage(obj.tokenUsage ?? meta.token_usage ?? sumMeta.token_usage),
    forensics: rcForensics.length ? rcForensics : extractRunForensics(sum, runDir),
  };
}
