/** Cached run-card loader and asset URL rewriter honoring canonical `run-card.json` and `recording_path`. */

import { stat } from "node:fs/promises";
import path from "node:path";
import { RunCardSchema, type RunCard, type SkydiveRunStatus, type StageItem } from "@anyscreendive/protocol";
import { LRUCache } from "lru-cache";
import { readJsonFile } from "../shared/utils.ts";
import { deriveFailureKind, isInconclusiveToken, normalizeVerdict, resolveRunStatus, runStatusOutcome } from "./live-reducer.ts";
import {
  isBlockedUriScheme,
  normalizeRunRelativePath,
  parseAttemptedWriteTools,
  readSummaryMetadata,
} from "./models.ts";

export type RunFileUrlBuilder = (runId: string, encodedRelativePath: string, runsKey: string | null) => string | null;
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
  return rel
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export async function rewriteRunCardUrls(
  card: RunCard,
  runDir: string,
  opts: RunCardBuildOptions = {},
): Promise<RunCard> {
  const probe = opts.fileProbeCache ?? new RunCardFileProbeCache();
  const buildUrl = opts.buildRunFileUrl;
  const runsKey = opts.runsKey ?? null;
  const resolveAsset = async (raw: string | null | undefined, minBytes = 1): Promise<string | null> => {
    if (!raw || isBlockedUriScheme(raw)) return null;
    if (/^https?:\/\//i.test(raw)) return raw;
    const rel = normalizeRunRelativePath(raw, runDir);
    if (!rel) return null;
    if (!(await probe.exists(path.join(runDir, rel), minBytes))) return null;
    return buildUrl ? buildUrl(card.runId, encodeRelPath(rel), runsKey) : `/${rel}`;
  };

  const reportURLString = card.reportURLString ?? (await resolveAsset("report.html", 1));
  const videoURLString = card.videoURLString ?? (await resolveAsset("recording.mp4", 1));
  const hasReportFile = card.hasReportFile || (await probe.exists(path.join(runDir, "report.html"), 1));
  const stages = await Promise.all(
    card.stages.map(async (st) => ({
      ...st,
      frameURLString: st.frameURLString ?? (await resolveAsset(st.frameRelativePath, 1)),
    })),
  );
  return {
    ...card,
    hasReportFile,
    reportURLString,
    videoURLString,
    stages,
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

function mergeStageWithSummary(rawStage: unknown, summaryStage: StageItem | undefined): StageItem | null {
  const rec = asRec(rawStage);
  if (!rec) return summaryStage ?? null;
  if (!summaryStage) return rec as unknown as StageItem;
  const recStage = rec as Partial<StageItem> & { finalReflection?: string | null; final_reflection?: string | null };
  const summaryExt = summaryStage as StageItem & { finalReflection?: string | null };
  const recSkipped = recStage.stageStatus === "skipped" || recStage.isSuperseded === true;
  const preferSummaryAudit =
    recSkipped && Boolean(summaryStage.auditVerdict) && summaryStage.auditVerdict !== "skipped";
  return {
    ...summaryStage,
    ...recStage,
    ...(preferSummaryAudit
      ? {
          auditVerdict: summaryStage.auditVerdict ?? null,
          auditPassed: summaryStage.auditPassed ?? null,
          auditReason: summaryStage.auditReason ?? recStage.auditReason ?? null,
        }
      : {}),
    isSuperseded: recStage.isSuperseded ?? summaryStage.isSuperseded ?? recSkipped,
    auditObserved:
      (asRec(rec)?.auditObserved as string | null | undefined) ?? summaryStage.auditObserved ?? null,
    verificationState: preferSummaryAudit
      ? summaryStage.verificationState ?? recStage.verificationState
      : recStage.verificationState ?? summaryStage.verificationState,
    framePaths:
      Array.isArray(rec.framePaths) && rec.framePaths.length > 0
        ? (rec.framePaths as string[])
        : summaryStage.framePaths,
    keyPoints:
      Array.isArray(rec.keyPoints) && rec.keyPoints.length > 0
        ? (rec.keyPoints as StageItem["keyPoints"])
        : summaryStage.keyPoints,
    subActions:
      Array.isArray(rec.subActions) && rec.subActions.length > 0
        ? (rec.subActions as string[])
        : summaryStage.subActions,
    ...((recStage.finalReflection ?? recStage.final_reflection ?? summaryExt.finalReflection)
      ? { finalReflection: recStage.finalReflection ?? recStage.final_reflection ?? summaryExt.finalReflection }
      : {}),
  } as StageItem;
}

/** Merges canonical disk facts onto a live run-card state without dropping live-only telemetry. */
export function mergeCanonicalRunCardInto(live: RunCard, canonical: RunCard): RunCard {
  const summaryByIndex = new Map(canonical.stages.map((stage) => [stage.index, stage]));
  const liveByIndex = new Map(live.stages.map((stage) => [stage.index, stage]));
  const stageIndices = [...new Set([...live.stages, ...canonical.stages].map((stage) => stage.index))].sort(
    (a, b) => a - b,
  );
  const stages = stageIndices
    .map((index) => {
      const liveStage = liveByIndex.get(index);
      const canonicalStage = summaryByIndex.get(index);
      if (liveStage && canonicalStage) {
        const liveExt = liveStage as StageItem & { finalReflection?: string | null };
        const canonicalExt = canonicalStage as StageItem & { finalReflection?: string | null };
        return {
          ...liveStage,
          ...canonicalStage,
          auditObserved: canonicalStage.auditObserved ?? liveStage.auditObserved ?? null,
          verificationState: canonicalStage.verificationState ?? liveStage.verificationState,
          framePaths:
            canonicalStage.framePaths?.length ? canonicalStage.framePaths : liveStage.framePaths,
          keyPoints:
            canonicalStage.keyPoints?.length ? canonicalStage.keyPoints : liveStage.keyPoints,
          subActions:
            canonicalStage.subActions?.length ? canonicalStage.subActions : liveStage.subActions,
          ...((canonicalExt.finalReflection ?? liveExt.finalReflection)
            ? { finalReflection: canonicalExt.finalReflection ?? liveExt.finalReflection }
            : {}),
        };
      }
      return canonicalStage ?? liveStage!;
    })
    .filter(Boolean);
  const merged: RunCard = {
    ...live,
    ...canonical,
    failureKind: canonical.failureKind ?? live.failureKind ?? null,
    attemptedWriteTools:
      canonical.attemptedWriteTools?.length ? canonical.attemptedWriteTools : live.attemptedWriteTools,
    totalWallSec: canonical.totalWallSec ?? live.totalWallSec ?? null,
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
  const rawStatus = normalizeVerdict(rawCard?.status ?? meta.outcome);
  const status: SkydiveRunStatus =
    rawCard?.status === "interrupted" || rawCard?.status === "stopped"
      ? (rawCard.status as SkydiveRunStatus)
      : isInconclusiveToken(rawCard?.status) || rawStatus === "inconclusive"
        ? "inconclusive"
        : resolveRunStatus({
            ok: typeof rawCard?.ok === "boolean" ? rawCard.ok : undefined,
            rawOutcome: meta.outcome ?? rawCard?.outcome ?? rawCard?.status,
            reportedInconclusiveCount: meta.inconclusiveCount,
          });
  const rawStages = Array.isArray(rawCard?.stages) ? rawCard.stages : [];
  const summaryByIndex = new Map(meta.stages.map((stage) => [stage.index, stage]));
  const mergedStages = rawStages.length
    ? rawStages
        .map((rawStage, i) => {
          const rec = asRec(rawStage);
          const index =
            typeof rec?.index === "number"
              ? rec.index
              : typeof rec?.stageIndex === "number"
                ? rec.stageIndex
                : i + 1;
          return mergeStageWithSummary(rawStage, summaryByIndex.get(index));
        })
        .filter((stage): stage is StageItem => Boolean(stage))
    : meta.stages;
  const metaRec = asRec(rawCard?.meta) ?? {};
  const baseDoc = {
    runId,
    title: typeof rawCard?.title === "string" ? rawCard.title : typeof rawCard?.case_name === "string" ? rawCard.case_name : runId,
    status,
    outcome: runStatusOutcome(status),
    failureKind:
      meta.failureKind ??
      (typeof rawCard?.failureKind === "string" ? rawCard.failureKind : null) ??
      (typeof rawCard?.failure_kind === "string" ? rawCard.failure_kind : null),
    hasWriteAction: meta.hasWriteAction,
    attemptedWriteTools:
      parseAttemptedWriteTools(
        rawCard?.attemptedWriteTools ?? rawCard?.attempted_write_tools ?? metaRec.attempted_write_tools,
      ).length > 0
        ? parseAttemptedWriteTools(
            rawCard?.attemptedWriteTools ?? rawCard?.attempted_write_tools ?? metaRec.attempted_write_tools,
          )
        : meta.attemptedWriteTools,
    errorText: typeof rawCard?.errorText === "string" ? rawCard.errorText : typeof rawCard?.error === "string" ? rawCard.error : null,
    stagesPassed: typeof rawCard?.stagesPassed === "number" ? rawCard.stagesPassed : typeof rawCard?.passed_stages === "number" ? rawCard.passed_stages : 0,
    totalStages: typeof rawCard?.totalStages === "number" ? rawCard.totalStages : typeof rawCard?.total_stages === "number" ? rawCard.total_stages : 0,
    runDirectoryPath: absDir,
    hasReportFile: await defaultFileProbe(path.join(absDir, "report.html"), 1),
    totalTimelineSec: meta.wallSec,
    totalWallSec:
      finiteNum(rawCard?.totalWallSec ?? rawCard?.total_wall_sec) ?? meta.totalWallSec,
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
  const finalReflectionByIndex = new Map<number, string>();
  for (const stage of mergedStages) {
    const ext = stage as StageItem & { finalReflection?: string | null };
    if (typeof ext.finalReflection === "string" && ext.finalReflection.trim()) {
      finalReflectionByIndex.set(stage.index, ext.finalReflection.trim());
    }
  }
  const stagesWithReflection =
    finalReflectionByIndex.size > 0
      ? parsed.data.stages.map((stage) =>
          finalReflectionByIndex.has(stage.index)
            ? ({ ...stage, finalReflection: finalReflectionByIndex.get(stage.index)! } as StageItem)
            : stage,
        )
      : parsed.data.stages;
  const videoRel = meta.recordingPath ?? "recording.mp4";
  const hasRealVideo = await defaultFileProbe(path.join(absDir, videoRel), 1);
  const card: RunCard = hasRealVideo && opts.buildRunFileUrl
    ? {
        ...parsed.data,
        stages: stagesWithReflection,
        videoURLString: opts.buildRunFileUrl(runId, encodeRelPath(videoRel), opts.runsKey ?? null),
      }
    : { ...parsed.data, stages: stagesWithReflection };
  const normalizedCard: RunCard = {
    ...card,
    failureKind:
      card.failureKind ??
      meta.failureKind ??
      deriveFailureKind({
        status,
        errorText: card.errorText ?? null,
        stages: card.stages,
        failureKind: null,
      }),
  };
  return rewriteRunCardUrls(normalizedCard, absDir, opts);
}
