/** Cached run-card loader and asset URL rewriter honoring canonical `run-card.json` and `recording_path`. */

import { stat } from "node:fs/promises";
import path from "node:path";
import { RunCardSchema, type PiReview, type RunCard, type SkydiveRunStatus, type StageItem } from "@anyscreendive/protocol";
import { LRUCache } from "lru-cache";
import { readJsonFile } from "../shared/utils.ts";
import { collectRawStageFrames, deriveFailureKind, isInconclusiveToken, isRunStatusTerminal, isStageAuditedPass, isStageInconclusive, isStageSuperseded, normalizeVerdict, resolveRunStatus, runStatusLabel, runStatusOutcome } from "./live-reducer.ts";
import {
  finiteInt,
  isBlockedUriScheme,
  normalizeRunRelativePath,
  parseAttemptedWriteTools,
  readSummaryMetadata,
} from "./models.ts";
import {
  collectRunCardAssetRawStrings,
  defaultRunFileUrlBuilder,
  encodeRunRelativePath,
  isAbsoluteOrExternalAssetUrl,
  normalizeRunCardAssetUrls,
  type RunFileUrlBuilder,
} from "./run-card-urls.ts";
import {
  normalizePiReviewPayload,
  normalizeSegmentsPayload,
  normalizeStrongReviewPayload,
} from "./run-card-reviews.ts";

export type { RunFileUrlBuilder };
export type FileProbeFn = (absPath: string, minBytes: number) => Promise<boolean> | boolean;

export interface RunCardBuildOptions {
  readonly runsRoot?: string;
  readonly runsKey?: string | null;
  readonly buildRunFileUrl?: RunFileUrlBuilder;
  readonly fileProbeCache?: RunCardFileProbeCache;
}

export const sanitizeRunsSerialSegment = (raw: string): string =>
  raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "device";

export const defaultFileProbe = (absPath: string, minBytes = 0): Promise<boolean> =>
  stat(absPath).then((s) => s.isFile() && (minBytes > 0 ? s.size > minBytes : true), () => false);

export class RunCardFileProbeCache {
  private readonly cache: LRUCache<string, boolean>;
  private readonly probe: FileProbeFn;

  constructor(opts: { maxEntries?: number; ttlMs?: number; probe?: FileProbeFn } = {}) {
    this.probe = opts.probe ?? defaultFileProbe;
    this.cache = new LRUCache<string, boolean>({
      max: Math.max(16, opts.maxEntries ?? 1024),
      ttl: Math.max(100, opts.ttlMs ?? 5_000),
    });
  }

  async exists(absPath: string, minBytes = 0): Promise<boolean> {
    const key = `${path.resolve(absPath)}:${minBytes}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const result = await this.probe(absPath, minBytes);
    this.cache.set(key, result);
    return result;
  }

  clear(): void {
    this.cache.clear();
  }
}

export function resolveCanonicalRunsSerial(input: {
  readonly runDir?: string | null;
  readonly runsSerial?: string | null;
  readonly runsRoot?: string | null;
}): string | null {
  const runDir = input.runDir?.trim() || null;
  const serial = input.runsSerial?.trim() || null;
  if (runDir && input.runsRoot?.trim()) {
    const rel = path.relative(path.resolve(input.runsRoot), path.resolve(runDir)).replace(/\\/g, "/");
    if (rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const parts = rel.split("/").filter(Boolean);
      if (parts.length >= 2) return parts[0]!;
    }
  }
  if (serial && !/[^a-zA-Z0-9._-]/.test(serial)) return serial;
  if (runDir) {
    const parent = path.basename(path.dirname(path.resolve(runDir)));
    if (parent && parent !== "." && parent !== path.sep) return sanitizeRunsSerialSegment(parent);
  }
  return serial ? sanitizeRunsSerialSegment(serial) : null;
}

function encodeRelPath(rel: string): string {
  return encodeRunRelativePath(rel);
}

async function buildProbedAssetMap(
  card: RunCard,
  runDir: string,
  opts: RunCardBuildOptions,
): Promise<Map<string, string | null>> {
  const probe = opts.fileProbeCache ?? new RunCardFileProbeCache();
  const buildUrl = opts.buildRunFileUrl ?? defaultRunFileUrlBuilder;
  const runsKey = opts.runsKey ?? null;
  const rawRefs = new Set<string>(["report.html", "recording.mp4", ...collectRunCardAssetRawStrings(card)]);
  const out = new Map<string, string | null>();
  await Promise.all(
    [...rawRefs].map(async (raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (isAbsoluteOrExternalAssetUrl(trimmed)) {
        out.set(trimmed, isBlockedUriScheme(trimmed) ? null : trimmed);
        return;
      }
      if (isBlockedUriScheme(trimmed)) {
        out.set(trimmed, null);
        return;
      }
      const rel = normalizeRunRelativePath(trimmed, runDir);
      if (!rel) {
        out.set(trimmed, null);
        return;
      }
      const exists = await probe.exists(path.join(runDir, rel), 1);
      out.set(trimmed, exists ? buildUrl(card.runId, encodeRelPath(rel), runsKey) : null);
    }),
  );
  return out;
}

export async function rewriteRunCardUrls(
  card: RunCard,
  runDir: string,
  opts: RunCardBuildOptions = {},
): Promise<RunCard> {
  const probe = opts.fileProbeCache ?? new RunCardFileProbeCache();
  const videoRel = card.videoURLString && !isAbsoluteOrExternalAssetUrl(card.videoURLString)
    ? normalizeRunRelativePath(card.videoURLString, runDir) ?? "recording.mp4"
    : "recording.mp4";
  const [hasReportFile, hasRealVideo, assetMap] = await Promise.all([
    probe.exists(path.join(runDir, "report.html"), 1),
    probe.exists(path.join(runDir, videoRel), 1),
    buildProbedAssetMap(card, runDir, opts),
  ]);
  const firstFrame = card.stages.find((stage) => stage.frameRelativePath || stage.frameURLString);
  const withFallbacks: RunCard = {
    ...card,
    reportURLString: card.reportURLString ?? (hasReportFile ? "report.html" : null),
    videoURLString: card.videoURLString ?? (hasRealVideo ? videoRel : null),
    posterURLString:
      card.posterURLString ??
      firstFrame?.frameRelativePath ??
      firstFrame?.frameURLString ??
      null,
  };
  const normalized = normalizeRunCardAssetUrls(withFallbacks, {
    buildRunFileUrl: opts.buildRunFileUrl ?? defaultRunFileUrlBuilder,
    resolveAsset: (raw) => {
      if (raw == null) return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      return assetMap.get(trimmed) ?? null;
    },
  });
  return {
    ...normalized,
    hasReportFile: card.hasReportFile || hasReportFile,
    hasVideo: hasRealVideo || card.hasVideo === true,
  };
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractSummaryErrorText(raw: Record<string, unknown> | null): string | null {
  if (!raw) return null;
  const meta = asRec(raw.meta) ?? {};
  for (const value of [raw.fatal_error, raw.fatalError, raw.error, meta.fatal_error, meta.fatalError, meta.error]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (Array.isArray(raw.stages)) {
    for (const rawStage of raw.stages) {
      const rec = asRec(rawStage);
      if (!rec) continue;
      for (const value of [rec.error, rec.fatal_error, rec.fatalError]) {
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  }
  return null;
}

function resolveCanonicalErrorText(
  rawErrorText: string | null,
  piReview: ReturnType<typeof normalizePiReviewPayload>,
  summaryErrorText: string | null,
): string | null {
  const raw = rawErrorText?.trim() || null;
  if (!raw || !piReview || piReview.retries.length === 0) return raw;
  const rootCause = piReview.rootCause?.trim() || null;
  const summaryText = piReview.summary?.trim() || null;
  const retryDerived = (rootCause !== null && raw === rootCause) || (summaryText !== null && raw === summaryText);
  if (!retryDerived) return raw;
  return summaryErrorText ?? (rootCause !== null && raw === rootCause ? null : raw);
}

const SPECIFIC_STAGE_STATUSES = new Set(["max_steps", "timeout", "error", "interrupted", "skipped"]);

function mergeStageWithSummary(rawStage: unknown, summaryStage: StageItem | undefined): StageItem | null {
  const rec = asRec(rawStage);
  if (!rec) return summaryStage ?? null;
  const recFramePaths = collectRawStageFrames(rec);
  const recStage = rec as Partial<StageItem> & {
    exec_observation?: string | null;
    final_reflection?: string | null;
  };
  if (!summaryStage) {
    const execObs = recStage.execObservation ?? recStage.exec_observation;
    return {
      ...rec,
      ...(recFramePaths.length > 0 ? { framePaths: recFramePaths } : {}),
      ...(execObs !== undefined ? { execObservation: execObs } : {}),
    } as unknown as StageItem;
  }
  const recSkipped = recStage.stageStatus === "skipped" || recStage.isSuperseded === true;
  const preferSummaryAudit =
    recSkipped && Boolean(summaryStage.auditVerdict) && summaryStage.auditVerdict !== "skipped";
  const recStatus = typeof recStage.stageStatus === "string" ? recStage.stageStatus.toLowerCase() : null;
  const summaryStatus = typeof summaryStage.stageStatus === "string" ? summaryStage.stageStatus.toLowerCase() : null;
  // Canonical run-card.json folds `max_steps`/`timeout` into `fail`; preserve the specific execution status.
  const stageStatus =
    recStatus && SPECIFIC_STAGE_STATUSES.has(recStatus)
      ? recStatus
      : summaryStatus && SPECIFIC_STAGE_STATUSES.has(summaryStatus)
        ? summaryStatus
        : (recStage.stageStatus ?? summaryStage.stageStatus ?? null);
  const supersededByReplan =
    finiteInt(recStage.supersededByReplan ?? rec.superseded_by_replan) ??
    finiteInt(summaryStage.supersededByReplan) ??
    null;
  const isSuperseded =
    recStage.isSuperseded === true ||
    summaryStage.isSuperseded === true ||
    stageStatus === "skipped" ||
    supersededByReplan !== null;
  const execObservation =
    recStage.execObservation ?? recStage.exec_observation ?? summaryStage.execObservation ?? null;
  const finalReflection =
    recStage.finalReflection ?? recStage.final_reflection ?? summaryStage.finalReflection ?? null;
  return {
    ...summaryStage,
    ...recStage,
    stageStatus,
    isSuperseded,
    supersededByReplan,
    ...(preferSummaryAudit
      ? {
          auditVerdict: summaryStage.auditVerdict ?? null,
          auditPassed: summaryStage.auditPassed ?? null,
          auditReason: summaryStage.auditReason ?? recStage.auditReason ?? null,
        }
      : {}),
    auditObserved:
      (rec.auditObserved as string | null | undefined) ?? summaryStage.auditObserved ?? null,
    auditNeedsReview:
      recStage.auditNeedsReview ?? summaryStage.auditNeedsReview ?? null,
    auditReviewReason:
      recStage.auditReviewReason ?? summaryStage.auditReviewReason ?? null,
    execObservation,
    finalReflection,
    verificationState: preferSummaryAudit
      ? summaryStage.verificationState ?? recStage.verificationState
      : recStage.verificationState ?? summaryStage.verificationState,
    framePaths: recFramePaths.length > 0 ? recFramePaths : summaryStage.framePaths,
    evidenceFrame:
      (typeof recStage.evidenceFrame === "string" ? recStage.evidenceFrame : null) ??
      summaryStage.evidenceFrame ??
      (typeof recStage.frameRelativePath === "string" ? recStage.frameRelativePath : null) ??
      summaryStage.frameRelativePath ??
      null,
    segmentIndex: recStage.segmentIndex ?? summaryStage.segmentIndex ?? null,
    segmentLabel: recStage.segmentLabel ?? summaryStage.segmentLabel ?? null,
    keyPoints:
      Array.isArray(rec.keyPoints) && rec.keyPoints.length > 0
        ? (rec.keyPoints as StageItem["keyPoints"])
        : summaryStage.keyPoints,
    subActions:
      Array.isArray(rec.subActions) && rec.subActions.length > 0
        ? (rec.subActions as string[])
        : summaryStage.subActions,
  } as StageItem;
}

const PI_INCONCLUSIVE_VERDICTS = new Set(["confirm_inconclusive", "retry_inconclusive", "inconclusive", "impossible"]);
const PI_FAIL_VERDICTS = new Set(["confirm_fail", "retry_failed", "fail", "failed"]);
const PI_PASS_VERDICTS = new Set(["confirm_pass", "override_pass", "retry_passed", "pass", "passed"]);

function isPiInconclusiveToken(value: unknown): boolean {
  const token = typeof value === "string" ? value.trim().toLowerCase() : "";
  return isInconclusiveToken(token) || PI_INCONCLUSIVE_VERDICTS.has(token);
}

function inspectPiReviewStages(piReview: PiReview | null | undefined): {
  readonly resolvedPassIndices: Set<number>;
  readonly hasInconclusiveStage: boolean;
  readonly hasFailedStage: boolean;
} {
  const resolvedPassIndices = new Set<number>();
  let hasInconclusiveStage = false;
  let hasFailedStage = false;
  for (const stage of piReview?.stages ?? []) {
    const disp = (stage.disposition ?? "").trim().toLowerCase();
    const verdict = (stage.finalVerdict ?? stage.verdict ?? "").trim().toLowerCase();
    if (isPiInconclusiveToken(disp) || isPiInconclusiveToken(verdict)) {
      hasInconclusiveStage = true;
      continue;
    }
    if (PI_FAIL_VERDICTS.has(disp) || PI_FAIL_VERDICTS.has(verdict) || stage.finalPassed === false) {
      hasFailedStage = true;
      continue;
    }
    if (stage.finalPassed === true || PI_PASS_VERDICTS.has(disp) || PI_PASS_VERDICTS.has(verdict)) {
      resolvedPassIndices.add(stage.stageIndex);
    }
  }
  return { resolvedPassIndices, hasInconclusiveStage, hasFailedStage };
}

function isStageCardInconclusive(stage: StageItem): boolean {
  return stage.verificationState === "audited_inconclusive" || isStageInconclusive(stage);
}

function countUnresolvedInconclusiveStages(
  stages: readonly StageItem[],
  piReview: PiReview | null | undefined,
): number {
  const { resolvedPassIndices } = inspectPiReviewStages(piReview);
  let count = 0;
  for (const stage of stages) {
    if (isStageSuperseded(stage)) continue;
    if (isStageCardInconclusive(stage) && !resolvedPassIndices.has(stage.index)) {
      count += 1;
    }
  }
  return count;
}

function hasPiReviewInconclusiveSignal(piReview: PiReview | null | undefined): boolean {
  if (!piReview) return false;
  if ((piReview.inconclusiveCount ?? 0) > 0) return true;
  if (piReview.outcome === "inconclusive") return true;
  if (isPiInconclusiveToken(piReview.verdict)) return true;
  return inspectPiReviewStages(piReview).hasInconclusiveStage;
}

function isPiReviewCleanPass(piReview: PiReview | null | undefined, stages: readonly StageItem[]): boolean {
  if (!piReview || piReview.overallPassed !== true) return false;
  if (piReview.outcome === "fail" || piReview.outcome === "inconclusive") return false;
  const verdict = (piReview.verdict ?? "").trim().toLowerCase();
  if (PI_FAIL_VERDICTS.has(verdict) || isPiInconclusiveToken(verdict)) return false;
  if ((piReview.inconclusiveCount ?? 0) > 0) return false;
  const stageCheck = inspectPiReviewStages(piReview);
  if (stageCheck.hasInconclusiveStage || stageCheck.hasFailedStage) return false;
  return countUnresolvedInconclusiveStages(stages, piReview) === 0;
}

/** Merges canonical disk facts onto a live run-card state without dropping live-only telemetry. */
export function mergeCanonicalRunCardInto(live: RunCard, canonical: RunCard): RunCard {
  const summaryByIndex = new Map(canonical.stages.map((stage) => [stage.index, stage]));
  const liveByIndex = new Map(live.stages.map((stage) => [stage.index, stage]));
  const stageIndices = [...new Set([...live.stages, ...canonical.stages].map((stage) => stage.index))]
    .filter((index) => index > 0)
    .sort((a, b) => a - b);
  const stages = stageIndices
    .map((index) => {
      const liveStage = liveByIndex.get(index);
      const canonicalStage = summaryByIndex.get(index);
      if (liveStage && canonicalStage) {
        const canonicalStatus = canonicalStage.stageStatus?.toLowerCase();
        const liveStatus = liveStage.stageStatus?.toLowerCase();
        const stageStatus =
          canonicalStatus && SPECIFIC_STAGE_STATUSES.has(canonicalStatus)
            ? canonicalStage.stageStatus
            : liveStatus && SPECIFIC_STAGE_STATUSES.has(liveStatus)
              ? liveStage.stageStatus
              : (canonicalStage.stageStatus ?? liveStage.stageStatus ?? null);
        return {
          ...liveStage,
          ...canonicalStage,
          stageStatus,
          isSuperseded: canonicalStage.isSuperseded ?? liveStage.isSuperseded,
          supersededByReplan: canonicalStage.supersededByReplan ?? liveStage.supersededByReplan ?? null,
          auditObserved: canonicalStage.auditObserved ?? liveStage.auditObserved ?? null,
          auditNeedsReview: canonicalStage.auditNeedsReview ?? liveStage.auditNeedsReview ?? null,
          auditReviewReason: canonicalStage.auditReviewReason ?? liveStage.auditReviewReason ?? null,
          execObservation: canonicalStage.execObservation ?? liveStage.execObservation ?? null,
          finalReflection: canonicalStage.finalReflection ?? liveStage.finalReflection ?? null,
          verificationState: canonicalStage.verificationState ?? liveStage.verificationState,
          framePaths:
            canonicalStage.framePaths?.length ? canonicalStage.framePaths : liveStage.framePaths,
          evidenceFrame:
            canonicalStage.evidenceFrame ??
            liveStage.evidenceFrame ??
            canonicalStage.frameRelativePath ??
            liveStage.frameRelativePath ??
            null,
          keyPoints:
            canonicalStage.keyPoints?.length ? canonicalStage.keyPoints : liveStage.keyPoints,
          subActions:
            canonicalStage.subActions?.length ? canonicalStage.subActions : liveStage.subActions,
          segmentIndex: canonicalStage.segmentIndex ?? liveStage.segmentIndex ?? null,
          segmentLabel: canonicalStage.segmentLabel ?? liveStage.segmentLabel ?? null,
        };
      }
      return canonicalStage ?? liveStage!;
    })
    .filter(Boolean);
  const effectivePiReview = canonical.piReview ?? live.piReview ?? null;
  const unresolvedInconclusiveStages = countUnresolvedInconclusiveStages(stages, effectivePiReview);
  const piInconclusiveSignal = hasPiReviewInconclusiveSignal(effectivePiReview);
  const piReviewCleanPass = isPiReviewCleanPass(effectivePiReview, stages);
  const canonicalInconclusive = canonical.inconclusiveCount ?? 0;
  const liveInconclusive =
    canonical.inconclusiveCount === undefined || canonical.inconclusiveCount === null
      ? (live.inconclusiveCount ?? 0)
      : 0;
  const maxInconclusive = Math.max(
    unresolvedInconclusiveStages,
    canonicalInconclusive,
    liveInconclusive,
    effectivePiReview?.inconclusiveCount ?? 0,
    piInconclusiveSignal ? 1 : 0,
  );
  const effectiveInconclusiveCount =
    piReviewCleanPass && unresolvedInconclusiveStages === 0 && !piInconclusiveSignal && canonicalInconclusive === 0
      ? 0
      : maxInconclusive > 0
        ? maxInconclusive
        : (canonical.inconclusiveCount ?? live.inconclusiveCount ?? null);
  const hasInconclusive =
    unresolvedInconclusiveStages > 0 ||
    piInconclusiveSignal ||
    (effectiveInconclusiveCount !== null && effectiveInconclusiveCount > 0);
  const effectivePassed =
    !hasInconclusive &&
    (canonical.outcome === "pass" || canonical.status === "passed" || piReviewCleanPass);
  const effectiveStatus: SkydiveRunStatus = effectivePassed
    ? "passed"
    : hasInconclusive && (canonical.status === "passed" || canonical.outcome === "pass")
      ? "inconclusive"
      : canonical.status;
  const effectiveOutcome = effectivePassed
    ? "pass"
    : hasInconclusive && (canonical.status === "passed" || canonical.outcome === "pass")
      ? "inconclusive"
      : canonical.outcome;
  const merged: RunCard = {
    ...live,
    ...canonical,
    status: effectiveStatus,
    outcome: effectiveOutcome,
    statusLabel: effectivePassed
      ? (canonical.status === "passed" && canonical.statusLabel ? canonical.statusLabel : runStatusLabel("passed"))
      : effectiveStatus !== canonical.status
        ? runStatusLabel(effectiveStatus)
        : (canonical.statusLabel ?? live.statusLabel ?? null),
    isTerminal: effectivePassed ? true : (canonical.isTerminal ?? live.isTerminal ?? isRunStatusTerminal(effectiveStatus)),
    wallSec: canonical.wallSec ?? live.wallSec ?? null,
    inconclusiveCount: effectivePassed ? 0 : effectiveInconclusiveCount,
    failureKind: effectivePassed ? null : (canonical.failureKind ?? live.failureKind ?? null),
    errorText: effectivePassed ? null : (canonical.errorText ?? live.errorText ?? null),
    errorCode: effectivePassed ? null : (canonical.errorCode ?? live.errorCode ?? null),
    attemptedWriteTools:
      canonical.attemptedWriteTools?.length ? canonical.attemptedWriteTools : live.attemptedWriteTools,
    piReview: canonical.piReview ?? live.piReview ?? null,
    strongReview: canonical.strongReview ?? live.strongReview ?? null,
    segments: canonical.segments?.length ? canonical.segments : live.segments,
    activeRetry: canonical.activeRetry ?? live.activeRetry ?? null,
    activeSegment: canonical.activeSegment ?? live.activeSegment ?? null,
    sharedURLString: canonical.sharedURLString ?? live.sharedURLString ?? null,
    totalWallSec: canonical.totalWallSec ?? live.totalWallSec ?? null,
    hasVideo: canonical.hasVideo ?? live.hasVideo,
    stages,
    ticks: canonical.ticks?.length ? canonical.ticks : live.ticks,
    setupSteps: canonical.setupSteps?.length ? canonical.setupSteps : live.setupSteps,
    roiCrops: canonical.roiCrops?.length ? canonical.roiCrops : live.roiCrops,
    crossStageLedger: canonical.crossStageLedger?.length
      ? canonical.crossStageLedger
      : live.crossStageLedger,
  };
  return merged;
}

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type RunCardCarrierMessage = {
  readonly runCard?: RunCard | null;
  readonly toolCalls?: ReadonlyArray<{ readonly runCard?: RunCard | null }>;
};

/** Refreshes persisted replay run cards against canonical disk artifacts (e.g. post-run `override_pass`). */
export async function refreshPersistedRunCardsFromDisk<T extends RunCardCarrierMessage>(
  messages: readonly T[],
  runsDir: string,
  opts: RunCardBuildOptions = {},
): Promise<T[]> {
  const resolvedRoot = path.resolve(runsDir);
  const runIds = new Set<string>();
  const collect = (card: RunCard | null | undefined) => {
    if (card?.runId && SAFE_RUN_ID_RE.test(card.runId)) runIds.add(card.runId);
  };
  for (const msg of messages) {
    collect(msg.runCard);
    if (Array.isArray(msg.toolCalls)) for (const tc of msg.toolCalls) collect(tc.runCard);
  }
  if (runIds.size === 0) return [...messages];
  const buildRunFileUrl: RunFileUrlBuilder =
    opts.buildRunFileUrl ?? ((rid, rel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${rel}`);
  const loaded = new Map<string, RunCard | null>();
  await Promise.all(
    [...runIds].map(async (runId) => {
      const runDir = path.resolve(resolvedRoot, runId);
      if (!runDir.startsWith(`${resolvedRoot}${path.sep}`)) return;
      const card = await loadRunCardFromDirectory(runDir, { ...opts, buildRunFileUrl }).catch(() => null);
      loaded.set(runId, card);
    }),
  );
  const refreshCard = (card: RunCard): RunCard => {
    const canonical = loaded.get(card.runId);
    if (canonical) return mergeCanonicalRunCardInto(card, canonical);
    const hasStageZero = card.stages.some((s) => s.index <= 0);
    const isPassed = card.outcome === "pass" || card.status === "passed";
    if (!hasStageZero && (!isPassed || (!card.failureKind && !card.errorText && !card.errorCode))) return card;
    return {
      ...card,
      stages: hasStageZero ? card.stages.filter((s) => s.index > 0) : card.stages,
      ...(isPassed ? { failureKind: null, errorText: null, errorCode: null } : {}),
    };
  };
  return messages.map((msg) => {
    let changed = false;
    const nextRunCard = msg.runCard ? refreshCard(msg.runCard) : msg.runCard;
    if (nextRunCard !== msg.runCard) changed = true;
    let nextToolCalls = msg.toolCalls;
    if (Array.isArray(msg.toolCalls)) {
      let tcChanged = false;
      nextToolCalls = msg.toolCalls.map((tc) => {
        if (!tc.runCard) return tc;
        const refreshed = refreshCard(tc.runCard);
        if (refreshed === tc.runCard) return tc;
        tcChanged = true;
        return { ...tc, runCard: refreshed };
      });
      if (tcChanged) changed = true;
    }
    return changed ? { ...msg, ...(nextRunCard !== undefined ? { runCard: nextRunCard } : {}), ...(nextToolCalls ? { toolCalls: nextToolCalls } : {}) } : msg;
  });
}

/** Loads a validated `RunCard` from canonical `run-card.json` (with `summary.json` fallback). */
export async function loadRunCardFromDirectory(
  runDir: string,
  opts: RunCardBuildOptions = {},
): Promise<RunCard | null> {
  const absDir = path.resolve(runDir);
  const rawCard = (await readJsonFile<Record<string, unknown>>(path.join(absDir, "run-card.json"))) ?? null;
  const meta = await readSummaryMetadata(absDir);
  if (!rawCard && !meta.outcome && !meta.hasVideo && !meta.recordingPath) return null;

  const runId = typeof rawCard?.run_id === "string" && rawCard.run_id.trim()
    ? rawCard.run_id.trim()
    : typeof rawCard?.runId === "string" && rawCard.runId.trim()
      ? rawCard.runId.trim()
      : path.basename(absDir);
  const [piFile, strongFile, segmentsFile, rawSummary] = await Promise.all([
    rawCard?.piReview == null && rawCard?.pi_review == null
      ? readJsonFile<Record<string, unknown>>(path.join(absDir, "pi-review.json"))
      : Promise.resolve(null),
    rawCard?.strongReview == null && rawCard?.strong_review == null
      ? readJsonFile<Record<string, unknown>>(path.join(absDir, "strong-review.json"))
      : Promise.resolve(null),
    !Array.isArray(rawCard?.segments)
      ? readJsonFile<Record<string, unknown>>(path.join(absDir, "run-segments.json"))
      : Promise.resolve(null),
    readJsonFile<Record<string, unknown>>(path.join(absDir, "summary.json")),
  ]);
  const summaryMeta = asRec(rawSummary?.meta);
  const rawStages = Array.isArray(rawCard?.stages) ? rawCard.stages : [];
  const summaryByIndex = new Map(meta.stages.map((stage) => [stage.index, stage]));
  const validCardStages = rawStages
    .map((rawStage, i) => {
      const rec = asRec(rawStage);
      const index =
        typeof rec?.index === "number"
          ? rec.index
          : typeof rec?.stageIndex === "number"
            ? rec.stageIndex
            : i + 1;
      if (index <= 0) return null;
      return mergeStageWithSummary(rawStage, summaryByIndex.get(index));
    })
    .filter((stage): stage is StageItem => Boolean(stage));
  const mergedStages = (validCardStages.length ? validCardStages : meta.stages).filter((stage) => stage.index > 0);
  const piReview = normalizePiReviewPayload(rawCard?.piReview ?? rawCard?.pi_review ?? piFile);
  const unresolvedInconclusiveStages = countUnresolvedInconclusiveStages(mergedStages, piReview);
  const piInconclusiveSignal = hasPiReviewInconclusiveSignal(piReview);
  const cardInconclusive = finiteInt(rawCard?.inconclusiveCount ?? rawCard?.inconclusive_count);
  const summaryInconclusive = finiteInt(
    rawSummary?.inconclusive_count ??
      rawSummary?.inconclusiveCount ??
      rawSummary?.impossible_stages ??
      summaryMeta?.pi_review_inconclusive_count,
  );
  const maxInconclusive = Math.max(
    unresolvedInconclusiveStages,
    cardInconclusive ?? 0,
    summaryInconclusive ?? 0,
    meta.inconclusiveCount ?? 0,
    piReview?.inconclusiveCount ?? 0,
    piInconclusiveSignal ? 1 : 0,
  );
  const effectiveInconclusiveCount =
    maxInconclusive > 0 ? maxInconclusive : (cardInconclusive ?? meta.inconclusiveCount ?? null);
  const summaryMetaOutcome = normalizeVerdict(summaryMeta?.pi_review_outcome);
  const hasInconclusive =
    unresolvedInconclusiveStages > 0 ||
    piInconclusiveSignal ||
    (effectiveInconclusiveCount !== null && effectiveInconclusiveCount > 0) ||
    summaryMetaOutcome === "inconclusive" ||
    isPiInconclusiveToken(summaryMeta?.pi_review_verdict);
  const summaryPiPass =
    !hasInconclusive &&
    (rawSummary?.outcome === "pass" ||
      (summaryMeta?.pi_review_overall_passed === true && (!summaryMetaOutcome || summaryMetaOutcome === "pass"))) &&
    rawSummary?.outcome !== "fail" &&
    rawSummary?.outcome !== "inconclusive" &&
    piReview?.outcome !== "fail" &&
    piReview?.outcome !== "inconclusive";
  const rawStatus = normalizeVerdict(rawCard?.status ?? meta.outcome);
  const status: SkydiveRunStatus = summaryPiPass
    ? "passed"
    : rawCard?.status === "interrupted" || rawCard?.status === "stopped"
      ? (rawCard.status as SkydiveRunStatus)
      : isInconclusiveToken(rawCard?.status) || rawStatus === "inconclusive"
        ? "inconclusive"
        : resolveRunStatus({
            ok: typeof rawCard?.ok === "boolean" ? rawCard.ok : undefined,
            rawOutcome: meta.outcome ?? rawCard?.outcome ?? rawCard?.status,
            reportedInconclusiveCount: effectiveInconclusiveCount,
          });
  const isPassed = status === "passed";
  const metaRec = asRec(rawCard?.meta) ?? {};
  const rawSegments = Array.isArray(rawCard?.segments)
    ? rawCard.segments
    : Array.isArray(segmentsFile?.segments)
      ? segmentsFile.segments
      : [];
  const normalizeActiveSubRun = (raw: unknown): Record<string, unknown> | null => {
    const rec = asRec(raw);
    if (!rec) return null;
    const rawStatusValue = typeof rec.status === "string" ? rec.status : "running";
    const allowed = ["compiling", "running", "passed", "failed", "inconclusive", "stopped", "interrupted"];
    return { ...rec, status: allowed.includes(rawStatusValue) ? rawStatusValue : "running" };
  };
  const rawErrorText =
    typeof rawCard?.errorText === "string" ? rawCard.errorText : typeof rawCard?.error === "string" ? rawCard.error : null;
  const errorText = resolveCanonicalErrorText(rawErrorText, piReview, extractSummaryErrorText(rawSummary));
  const baseDoc = {
    runId,
    title: typeof rawCard?.title === "string" ? rawCard.title : typeof rawCard?.case_name === "string" ? rawCard.case_name : runId,
    status,
    statusLabel:
      !summaryPiPass && typeof rawCard?.statusLabel === "string" && rawCard.statusLabel.trim()
        ? rawCard.statusLabel.trim()
        : runStatusLabel(status),
    outcome: runStatusOutcome(status),
    isTerminal:
      summaryPiPass
        ? true
        : typeof rawCard?.isTerminal === "boolean"
          ? rawCard.isTerminal
          : isRunStatusTerminal(status),
    failureKind: isPassed
      ? null
      : (meta.failureKind ??
        (typeof rawCard?.failureKind === "string" ? rawCard.failureKind : null) ??
        (typeof rawCard?.failure_kind === "string" ? rawCard.failure_kind : null)),
    hasWriteAction: meta.hasWriteAction,
    attemptedWriteTools:
      parseAttemptedWriteTools(
        rawCard?.attemptedWriteTools ?? rawCard?.attempted_write_tools ?? metaRec.attempted_write_tools,
      ).length > 0
        ? parseAttemptedWriteTools(
            rawCard?.attemptedWriteTools ?? rawCard?.attempted_write_tools ?? metaRec.attempted_write_tools,
          )
        : meta.attemptedWriteTools,
    errorText: isPassed ? null : errorText,
    errorCode: isPassed
      ? null
      : (typeof rawCard?.errorCode === "string"
          ? rawCard.errorCode
          : typeof rawCard?.error_code === "string"
            ? rawCard.error_code
            : null),
    stagesPassed:
      typeof rawCard?.stagesPassed === "number"
        ? rawCard.stagesPassed
        : typeof rawCard?.passed_stages === "number"
          ? rawCard.passed_stages
          : meta.stages.filter((stage) => isStageAuditedPass(stage)).length,
    totalStages:
      typeof rawCard?.totalStages === "number"
        ? rawCard.totalStages
        : typeof rawCard?.total_stages === "number"
          ? rawCard.total_stages
          : meta.stages.filter((stage) => stage.index > 0 && !isStageSuperseded(stage)).length,
    inconclusiveCount: effectiveInconclusiveCount,
    wallSec: finiteNum(rawCard?.wallSec ?? rawCard?.wall_sec) ?? meta.wallSec,
    runDirectoryPath: absDir,
    hasReportFile: await defaultFileProbe(path.join(absDir, "report.html"), 1),
    hasVideo: rawCard?.hasVideo === true || rawCard?.has_video === true || meta.hasVideo,
    sharedURLString:
      typeof rawCard?.sharedURLString === "string"
        ? rawCard.sharedURLString
        : typeof rawCard?.shared_url_string === "string"
          ? rawCard.shared_url_string
          : null,
    totalTimelineSec: meta.wallSec,
    totalWallSec:
      finiteNum(rawCard?.totalWallSec ?? rawCard?.total_wall_sec) ?? meta.totalWallSec,
    piReview,
    strongReview: normalizeStrongReviewPayload(rawCard?.strongReview ?? rawCard?.strong_review ?? strongFile),
    segments: normalizeSegmentsPayload(rawSegments),
    activeRetry: normalizeActiveSubRun(rawCard?.activeRetry ?? rawCard?.active_retry),
    activeSegment: normalizeActiveSubRun(rawCard?.activeSegment ?? rawCard?.active_segment),
    model: typeof rawCard?.model === "string" ? rawCard.model : null,
    modelId: typeof rawCard?.modelId === "string" ? rawCard.modelId : null,
    stages: mergedStages,
    ticks: Array.isArray(rawCard?.ticks) ? rawCard.ticks : [],
    setupSteps: Array.isArray(rawCard?.setupSteps) ? rawCard.setupSteps : undefined,
    roiCrops: meta.roiCrops,
    crossStageLedger: meta.crossStageLedger,
    tokenUsage: meta.tokenUsage,
    startedAtMs: finiteNum(rawCard?.startedAtMs ?? rawCard?.started_at_ms),
    posterURLString: typeof rawCard?.posterURLString === "string" ? rawCard.posterURLString : null,
  };
  const parsed = RunCardSchema.safeParse(baseDoc);
  if (!parsed.success) return null;
  const normalizedCard: RunCard = {
    ...parsed.data,
    failureKind: isPassed
      ? null
      : deriveFailureKind({
          status,
          errorText: parsed.data.errorText ?? null,
          stages: parsed.data.stages,
          failureKind: parsed.data.failureKind ?? meta.failureKind ?? null,
        }),
    ...(isPassed ? { errorText: null, errorCode: null } : {}),
  };
  return rewriteRunCardUrls(normalizedCard, absDir, opts);
}
