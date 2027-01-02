/** Local Skydive report history index, disk free check (`DISK_LOW`), and automatic quota eviction. */

import { readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { CORE_ERROR_CODES, toIsoTimestampUtc, type RunOutcome } from "@anyscreendive/protocol";
import { deriveTotalWallSec } from "./models.ts";
import {
  deriveVerificationState,
  isStageAuditedPass,
  isStageSuperseded,
  normalizeStageStatus,
  normalizeVerdict,
  parseVerificationState,
} from "./run-card-fields.ts";

export const DEFAULT_MAX_RUNS = 200;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;
export const DEFAULT_MIN_FREE_BYTES = 1 * 1024 * 1024 * 1024;

export interface DiskSpaceCheckResult {
  readonly ok: boolean;
  readonly errorCode?: typeof CORE_ERROR_CODES.DISK_LOW;
  readonly freeBytes: number;
  readonly minFreeBytes: number;
}

export interface ListRunHistoryOptions {
  readonly activeRunIds?: ReadonlySet<string>;
}

export interface RunHistoryEntry {
  readonly runId: string;
  readonly runDir: string;
  readonly title: string | null;
  readonly platform: string | null;
  readonly pluginId: string | null;
  readonly deviceId: string | null;
  readonly mtimeMs: number;
  readonly createdAtMs: number;
  readonly updatedAt: string;
  readonly sizeBytes: number;
  readonly outcome: RunOutcome | null;
  readonly status: string;
  readonly isTerminal: boolean;
  readonly stagesPassed: number;
  readonly verifiedStages: number;
  readonly executedUnverifiedStages: number;
  readonly totalStages: number;
  readonly wallSec: number | null;
  readonly totalWallSec: number | null;
  readonly totalWallMs?: number | null;
  readonly setupWallMs?: number | null;
  readonly execWallMs?: number | null;
  readonly durationMs: number | null;
  readonly hasVideo: boolean;
  readonly hasReport: boolean;
}

export interface QuotaEvictionResult {
  readonly evictedRunIds: string[];
  readonly reclaimedBytes: number;
  readonly remainingRuns: number;
  readonly remainingBytes: number;
}

async function computeDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await computeDirSizeBytes(full);
    } else if (entry.isFile()) {
      const info = await stat(full).catch(() => null);
      if (info) total += info.size;
    }
  }
  return total;
}

async function nonEmptyFileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export async function checkDiskSpace(
  targetDir: string,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
): Promise<DiskSpaceCheckResult> {
  try {
    const fsInfo = await statfs(targetDir);
    const freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    if (freeBytes < minFreeBytes) {
      return { ok: false, errorCode: CORE_ERROR_CODES.DISK_LOW, freeBytes, minFreeBytes };
    }
    return { ok: true, freeBytes, minFreeBytes };
  } catch {
    // Do not block runs on filesystems where statfs is unavailable.
    return { ok: true, freeBytes: minFreeBytes, minFreeBytes };
  }
}

const GENERIC_STAGE_RE = /^(?:stage\s*\d+|s\d+)$/i;
const EXEC_FAILURE_STATUSES = new Set(["timeout", "max_steps", "error", "interrupted", "fail", "failed"]);
const ACTION_PASSED_STATUSES = new Set(["pass", "passed", "done", "completed", "ok"]);
const VALID_PLUGIN_ID_PREFIX_RE = /^[a-z][a-z0-9-]*$/;

function finiteNum(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function isHostPortSerial(prefix: string, rest: string): boolean {
  return /^\d{1,5}$/.test(rest) && (prefix === "localhost" || prefix.includes("."));
}

function asRec(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function cleanTitle(raw: string | null, runId: string): string | null {
  if (!raw) return null;
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  if (!line || line === runId || line.toLowerCase() === "adhoc") return null;
  return line.slice(0, 120);
}

function firstStageGoal(obj: Record<string, unknown>, runId: string): string | null {
  if (!Array.isArray(obj.stages)) return null;
  for (const raw of obj.stages) {
    const rec = asRec(raw);
    if (!rec) continue;
    const idx = typeof rec.stage_index === "number" ? rec.stage_index : typeof rec.index === "number" ? rec.index : 1;
    if (idx <= 0) continue;
    for (const key of ["goal", "act", "action", "stage_name"]) {
      const val = typeof rec[key] === "string" ? cleanTitle(rec[key], runId) : null;
      if (val && !GENERIC_STAGE_RE.test(val)) return val;
    }
  }
  return null;
}

function computeStageCounts(stages: unknown): {
  activeCount: number;
  auditedPassed: number;
  completedPassed: number;
  verifiedStages: number;
  executedUnverifiedStages: number;
} | null {
  if (!Array.isArray(stages)) return null;
  let activeCount = 0;
  let auditedPassed = 0;
  let completedPassed = 0;
  let verifiedStages = 0;
  let executedUnverifiedStages = 0;
  for (let i = 0; i < stages.length; i += 1) {
    const rec = asRec(stages[i]);
    if (!rec) continue;
    const idx =
      typeof rec.stage_index === "number"
        ? rec.stage_index
        : typeof rec.stageIndex === "number"
          ? rec.stageIndex
          : typeof rec.index === "number"
            ? rec.index
            : i + 1;
    if (idx <= 0) continue;
    const stageStatus = normalizeStageStatus(rec.status ?? rec.stage_status ?? rec.stageStatus);
    const hasReplanSuperseded =
      rec.superseded_by_replan === true ||
      rec.supersededByReplan === true ||
      rec.is_superseded === true ||
      (typeof rec.superseded_by_replan === "number" && rec.superseded_by_replan > 0) ||
      (typeof rec.supersededByReplan === "number" && rec.supersededByReplan > 0);
    if (isStageSuperseded({ isSuperseded: rec.isSuperseded === true || rec.superseded === true || hasReplanSuperseded, stageStatus })) continue;
    activeCount += 1;
    const audit = asRec(rec.audit);
    const auditVerdict = normalizeVerdict(audit?.verdict ?? rec.auditVerdict ?? rec.audit_verdict);
    const auditPassed =
      typeof audit?.ok === "boolean"
        ? audit.ok
        : typeof audit?.passed === "boolean"
          ? audit.passed
          : typeof rec.auditPassed === "boolean"
            ? rec.auditPassed
            : null;
    const vs =
      parseVerificationState(rec.verification_state ?? rec.verificationState) ??
      deriveVerificationState({ auditPassed, auditVerdict, stageStatus });
    if (vs !== "executed_unverified") {
      verifiedStages += 1;
    } else if (!stageStatus || !EXEC_FAILURE_STATUSES.has(stageStatus)) {
      executedUnverifiedStages += 1;
    }
    if (isStageAuditedPass({ auditPassed, auditVerdict, stageStatus, verificationState: vs })) {
      auditedPassed += 1;
      completedPassed += 1;
    } else if (vs === "executed_unverified" && stageStatus !== null && ACTION_PASSED_STATUSES.has(stageStatus)) {
      completedPassed += 1;
    }
  }
  return activeCount > 0 ? { activeCount, auditedPassed, completedPassed, verifiedStages, executedUnverifiedStages } : null;
}

async function resolvePiReviewRescue(
  runDir: string,
  summaryObj: Record<string, unknown>,
  cardObj: Record<string, unknown>,
): Promise<{
  readonly counts: ReturnType<typeof computeStageCounts>;
  readonly fallbackTotal: number;
  readonly fallbackPassed: number;
  readonly retryVideoPath: string | null;
  readonly retryStageGoal: string | null;
} | null> {
  let piReview = asRec(cardObj.piReview ?? cardObj.pi_review ?? summaryObj.pi_review ?? summaryObj.piReview);
  if (!piReview) {
    try {
      piReview = asRec(JSON.parse(await readFile(path.join(runDir, "pi-review.json"), "utf8")));
    } catch {
      piReview = null;
    }
  }
  const summaryMeta = asRec(summaryObj.meta) ?? {};
  const cardMeta = asRec(cardObj.meta) ?? {};
  const piVerdict = String(piReview?.verdict ?? summaryMeta.pi_review_verdict ?? cardMeta.pi_review_verdict ?? "").trim().toLowerCase();
  const piOverallPassed =
    piReview?.overall_passed === true ||
    piReview?.overallPassed === true ||
    summaryMeta.pi_review_overall_passed === true ||
    cardMeta.pi_review_overall_passed === true;
  const rawRetries = Array.isArray(piReview?.retries) ? piReview.retries : [];
  let passedRetry: Record<string, unknown> | null = null;
  for (let i = rawRetries.length - 1; i >= 0; i -= 1) {
    const r = asRec(rawRetries[i]);
    if (!r || r.passed !== true) continue;
    const ro = String(r.retry_outcome ?? r.retryOutcome ?? "").trim().toLowerCase();
    if (piVerdict === "retry_passed" || ro === "pass" || ro === "passed" || piOverallPassed) {
      passedRetry = r;
      break;
    }
  }
  const rescuedPass =
    (piVerdict === "retry_passed" && (piOverallPassed || passedRetry !== null)) ||
    (piVerdict === "override_pass" && piOverallPassed) ||
    (piOverallPassed && passedRetry !== null);
  if (!rescuedPass) return null;

  let counts: ReturnType<typeof computeStageCounts> = null;
  let fallbackTotal = 0;
  let fallbackPassed = 0;
  let retryStageGoal: string | null = null;
  const retryRunId = typeof passedRetry?.retry_run_id === "string"
    ? passedRetry.retry_run_id.trim()
    : typeof passedRetry?.retryRunId === "string"
      ? passedRetry.retryRunId.trim()
      : "";
  const resolvedRunDir = path.resolve(runDir);
  if (retryRunId) {
    const retryDir = path.resolve(resolvedRunDir, "retries", retryRunId);
    if (retryDir.startsWith(`${resolvedRunDir}${path.sep}`)) {
      try {
        const retrySummary = asRec(JSON.parse(await readFile(path.join(retryDir, "summary.json"), "utf8")));
        if (retrySummary) {
          counts = computeStageCounts(retrySummary.stages);
          retryStageGoal = firstStageGoal(retrySummary, retryRunId);
          fallbackTotal = finiteNum(retrySummary.total_stages ?? retrySummary.totalStages) ?? 0;
          fallbackPassed = finiteNum(retrySummary.passed_stages ?? retrySummary.stages_passed) ?? fallbackTotal;
        }
      } catch {
        // Retry summary may not exist on disk; fall back to inline retry metadata.
      }
    }
  }
  if (!counts && passedRetry) {
    counts = computeStageCounts(passedRetry.retry_stages ?? passedRetry.stages);
  }
  if (!counts && fallbackTotal === 0 && passedRetry) {
    const rawIndices = Array.isArray(passedRetry.stage_indices)
      ? passedRetry.stage_indices
      : Array.isArray(passedRetry.stageIndices)
        ? passedRetry.stageIndices
        : [];
    const idxLen = rawIndices.filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0).length;
    fallbackPassed = finiteNum(passedRetry.passed_stages ?? passedRetry.passedStages) ?? idxLen;
    fallbackTotal = finiteNum(passedRetry.total_stages ?? passedRetry.totalStages) ?? Math.max(fallbackPassed, idxLen);
  }
  const rawVideoPath = typeof passedRetry?.video_path === "string"
    ? passedRetry.video_path.trim()
    : typeof passedRetry?.videoPath === "string"
      ? passedRetry.videoPath.trim()
      : "";
  const retryVideoPath = rawVideoPath || (retryRunId ? `retries/${retryRunId}/recording.mp4` : null);
  return { counts, fallbackTotal, fallbackPassed, retryVideoPath, retryStageGoal };
}

export async function listRunHistory(
  runsDir: string,
  limit = DEFAULT_MAX_RUNS,
  opts: ListRunHistoryOptions = {},
): Promise<RunHistoryEntry[]> {
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: RunHistoryEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = path.join(runsDir, entry.name);
    const info = await stat(runDir).catch(() => null);
    if (!info) continue;
    let outcome: RunOutcome | null = null;
    let status = "running";
    let hasSummary = false;
    let summaryObj: Record<string, unknown> = {};
    let cardObj: Record<string, unknown> = {};
    let title: string | null = null;
    let stageGoalFallback: string | null = null;
    let platform: string | null = null;
    let pluginId: string | null = null;
    let deviceId: string | null = null;
    let createdAtMs: number | null = null;
    let stagesPassed = 0;
    let verifiedStages = 0;
    let executedUnverifiedStages = 0;
    let hasStageBreakdown = false;
    let totalStages = 0;
    let wallSec: number | null = null;
    let recordingRel = "recording.mp4";
    const pickStr = (obj: Record<string, unknown>, ...keys: string[]): string | null => {
      for (const key of keys) {
        const val = obj[key];
        if (typeof val === "string" && val.trim()) return val.trim();
      }
      return null;
    };
    const pickMeta = (obj: Record<string, unknown>) => {
      const meta = asRec(obj.meta) ?? {};
      const goalOrTitle =
        cleanTitle(pickStr(obj, "goal", "case_goal", "caseGoal", "prompt", "title"), entry.name) ??
        cleanTitle(pickStr(meta, "goal", "case_goal", "caseGoal", "prompt", "title"), entry.name) ??
        cleanTitle(pickStr(obj, "case_name", "caseName"), entry.name) ??
        cleanTitle(pickStr(meta, "case_name", "caseName"), entry.name);
      title ??= goalOrTitle;
      stageGoalFallback ??= firstStageGoal(obj, entry.name);
      platform ??= pickStr(obj, "platform") ?? pickStr(meta, "platform");
      pluginId ??= pickStr(obj, "pluginId", "plugin_id") ?? pickStr(meta, "pluginId", "plugin_id");
      deviceId ??= pickStr(obj, "deviceId", "device_id") ?? pickStr(meta, "deviceId", "device_id");
      if (pluginId === null || deviceId === null) {
        const serial = pickStr(obj, "serial") ?? pickStr(meta, "serial");
        if (serial) {
          const sepIdx = serial.indexOf(":");
          const prefix = sepIdx > 0 ? serial.slice(0, sepIdx).trim() : "";
          const rest = sepIdx > 0 && sepIdx < serial.length - 1 ? serial.slice(sepIdx + 1).trim() : "";
          if (prefix && rest && VALID_PLUGIN_ID_PREFIX_RE.test(prefix) && !isHostPortSerial(prefix, rest)) {
            pluginId ??= prefix;
            deviceId ??= rest;
          } else {
            deviceId ??= serial;
          }
        }
      }
      if (createdAtMs === null) {
        const rawTs = obj.createdAtMs ?? obj.startedAtMs ?? obj.started_at_ms ?? meta.started_at_ms;
        if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0) createdAtMs = Math.trunc(rawTs);
      }
      if (wallSec === null) {
        if (typeof obj.wall_sec === "number") wallSec = obj.wall_sec;
        else if (typeof obj.wallSec === "number") wallSec = obj.wallSec;
        else if (typeof obj.wall_ms === "number") wallSec = obj.wall_ms / 1000;
        else if (typeof meta.exec_wall_sec === "number") wallSec = meta.exec_wall_sec;
        else if (typeof obj.durationMs === "number") wallSec = obj.durationMs / 1000;
        else if (typeof obj.duration_ms === "number") wallSec = obj.duration_ms / 1000;
      }
    };
    const applyStageCounts = (obj: Record<string, unknown>) => {
      if (hasStageBreakdown) return;
      const counts = computeStageCounts(obj.stages);
      if (counts) {
        hasStageBreakdown = true;
        stagesPassed = counts.completedPassed;
        verifiedStages = counts.verifiedStages;
        executedUnverifiedStages = counts.executedUnverifiedStages;
        if (totalStages === 0) totalStages = counts.activeCount;
      }
    };
    try {
      const raw = await readFile(path.join(runDir, "summary.json"), "utf8");
      const parsed = asRec(JSON.parse(raw));
      if (parsed) {
        hasSummary = true;
        summaryObj = parsed;
        const parsedMeta = asRec(parsed.meta);
        if (parsed.outcome === "pass" || parsed.outcome === "fail" || parsed.outcome === "inconclusive") {
          outcome = parsed.outcome;
        } else if (parsed.outcome === "interrupted") {
          outcome = "fail";
          status = "interrupted";
        }
        const metaStatus = typeof parsedMeta?.status === "string" ? parsedMeta.status.trim() : "";
        const topStatus = typeof parsed.status === "string" ? parsed.status.trim() : "";
        if (metaStatus.toLowerCase() === "interrupted" || topStatus.toLowerCase() === "interrupted") {
          status = "interrupted";
          outcome ??= "fail";
        } else if (topStatus) {
          status = topStatus;
        } else if (metaStatus) {
          status = metaStatus;
        } else if (outcome) {
          status = outcome === "pass" ? "passed" : outcome === "inconclusive" ? "inconclusive" : "failed";
        }
        if (typeof parsed.total_stages === "number") totalStages = parsed.total_stages;
        else if (typeof parsed.totalStages === "number") totalStages = parsed.totalStages;
        applyStageCounts(parsed);
        if (!hasStageBreakdown) {
          if (typeof parsed.passed_stages === "number") stagesPassed = parsed.passed_stages;
          else if (typeof parsed.stages_passed === "number") stagesPassed = parsed.stages_passed;
          verifiedStages = stagesPassed;
        }
        if (typeof parsed.recording_path === "string" && parsed.recording_path.trim()) {
          recordingRel = parsed.recording_path.trim();
        }
        pickMeta(parsed);
      }
    } catch {
      // summary.json may not exist for in-progress runs
    }
    const resolvedVideo = path.resolve(runDir, recordingRel);
    const safeVideo = resolvedVideo.startsWith(`${path.resolve(runDir)}${path.sep}`) ? resolvedVideo : null;
    let hasVideo = safeVideo ? await nonEmptyFileExists(safeVideo) : false;
    let hasCardTerminal = false;
    let cardSizeBytes: number | null = null;
    try {
      const cardRaw = await readFile(path.join(runDir, "run-card.json"), "utf8");
      const card = asRec(JSON.parse(cardRaw));
      if (card) {
        cardObj = card;
        pickMeta(card);
        if (totalStages === 0) {
          if (typeof card.totalStages === "number") totalStages = card.totalStages;
          else if (typeof card.total_stages === "number") totalStages = card.total_stages;
        }
        applyStageCounts(card);
        if (!hasSummary && !hasStageBreakdown) {
          if (typeof card.stagesPassed === "number") stagesPassed = card.stagesPassed;
          else if (typeof card.passed_stages === "number") stagesPassed = card.passed_stages;
          verifiedStages = stagesPassed;
        }
        const cardStatus = typeof card.status === "string" ? card.status.trim().toLowerCase() : "";
        const cardOutcome = card.outcome === "pass" || card.outcome === "fail" || card.outcome === "inconclusive"
          ? card.outcome
          : null;
        if (
          !hasSummary &&
          card.isTerminal !== false &&
          cardStatus !== "running" &&
          cardStatus !== "compiling" &&
          (cardOutcome !== null || cardStatus === "interrupted" || cardStatus === "stopped")
        ) {
          hasCardTerminal = true;
          outcome = cardOutcome ?? "fail";
          status = cardStatus || (outcome === "pass" ? "passed" : outcome === "inconclusive" ? "inconclusive" : "failed");
        }
        if (typeof card.size_bytes === "number" && Number.isFinite(card.size_bytes) && card.size_bytes >= 0) {
          cardSizeBytes = Math.trunc(card.size_bytes);
        }
        if (!hasVideo && card.has_video === true && typeof card.recording_path === "string" && card.recording_path.trim()) {
          const cardVideo = path.resolve(runDir, card.recording_path.trim());
          if (cardVideo.startsWith(`${path.resolve(runDir)}${path.sep}`)) {
            hasVideo = await nonEmptyFileExists(cardVideo);
          }
        }
      }
    } catch {
      // run-card.json optional
    }
    if (outcome !== "pass" || totalStages === 0 || stagesPassed < totalStages) {
      const rescue = await resolvePiReviewRescue(runDir, summaryObj, cardObj);
      if (rescue) {
        outcome = "pass";
        status = "passed";
        hasCardTerminal = true;
        stageGoalFallback ??= rescue.retryStageGoal;
        if (totalStages === 0) {
          if (rescue.counts) {
            totalStages = rescue.counts.activeCount;
            stagesPassed = rescue.counts.completedPassed;
            verifiedStages = rescue.counts.verifiedStages;
            executedUnverifiedStages = rescue.counts.executedUnverifiedStages;
          } else if (rescue.fallbackTotal > 0) {
            totalStages = rescue.fallbackTotal;
            stagesPassed = Math.max(rescue.fallbackPassed, rescue.fallbackTotal);
            verifiedStages = stagesPassed;
            executedUnverifiedStages = 0;
          }
        } else if (stagesPassed < totalStages) {
          stagesPassed = totalStages;
          verifiedStages = Math.max(verifiedStages, totalStages - executedUnverifiedStages);
        }
        if (!hasVideo && rescue.retryVideoPath) {
          const rv = path.resolve(runDir, rescue.retryVideoPath);
          if (rv.startsWith(`${path.resolve(runDir)}${path.sep}`)) {
            hasVideo = await nonEmptyFileExists(rv);
          }
        }
      }
    }
    const isActive = Boolean(opts.activeRunIds?.has(entry.name));
    const lowerStatus = status.toLowerCase();
    const isTerminal =
      !isActive &&
      (hasSummary || hasCardTerminal) &&
      lowerStatus !== "running" &&
      lowerStatus !== "compiling" &&
      lowerStatus !== "unknown" &&
      (outcome !== null || lowerStatus === "interrupted" || lowerStatus === "stopped");
    if (!isTerminal) {
      status = "running";
      outcome = null;
    } else if (outcome === null) {
      outcome = "fail";
    }
    if (title === null) {
      const goalRaw = await readFile(path.join(runDir, "goal.txt"), "utf8").catch(() => "");
      title = cleanTitle(goalRaw, entry.name);
    }
    title ??= stageGoalFallback;
    const summaryMeta = asRec(summaryObj.meta) ?? {};
    const cardMeta = asRec(cardObj.meta) ?? {};
    const explicitTotalWallMs = finiteNum(
      summaryObj.total_wall_ms ??
        summaryObj.totalWallMs ??
        summaryMeta.total_wall_ms ??
        summaryMeta.totalWallMs ??
        cardObj.total_wall_ms ??
        cardObj.totalWallMs ??
        cardMeta.total_wall_ms ??
        cardMeta.totalWallMs,
    );
    const derivedTotalWallSec = deriveTotalWallSec(cardObj, cardMeta, summaryObj, summaryMeta);
    const totalWallSec = derivedTotalWallSec ?? (explicitTotalWallMs !== null ? explicitTotalWallMs / 1000 : null);
    const totalWallMs = explicitTotalWallMs !== null
      ? Math.round(explicitTotalWallMs)
      : totalWallSec !== null
        ? Math.round(totalWallSec * 1000)
        : null;
    const setupWallSec = finiteNum(
      summaryMeta.setup_sec ?? summaryMeta.setup_wall_sec ?? summaryObj.setup_sec ?? cardMeta.setup_sec ?? cardObj.setup_sec,
    );
    const explicitSetupWallMs = finiteNum(
      summaryObj.setup_wall_ms ?? summaryMeta.setup_wall_ms ?? cardObj.setup_wall_ms ?? cardMeta.setup_wall_ms,
    );
    const setupWallMs = explicitSetupWallMs !== null
      ? Math.round(explicitSetupWallMs)
      : setupWallSec !== null
        ? Math.round(setupWallSec * 1000)
        : null;
    const execWallMs = wallSec !== null ? Math.round(wallSec * 1000) : null;
    const [hasReport, sizeBytes] = await Promise.all([
      nonEmptyFileExists(path.join(runDir, "report.html")),
      cardSizeBytes !== null ? Promise.resolve(cardSizeBytes) : computeDirSizeBytes(runDir),
    ]);
    results.push({
      runId: entry.name,
      runDir,
      title: title ?? entry.name,
      platform,
      pluginId,
      deviceId,
      mtimeMs: info.mtimeMs,
      createdAtMs: createdAtMs ?? Math.trunc(info.mtimeMs),
      updatedAt: toIsoTimestampUtc(info.mtimeMs),
      sizeBytes,
      outcome,
      status,
      isTerminal,
      stagesPassed,
      verifiedStages,
      executedUnverifiedStages,
      totalStages,
      wallSec,
      totalWallSec,
      ...(totalWallMs !== null ? { totalWallMs } : {}),
      ...(setupWallMs !== null ? { setupWallMs } : {}),
      ...(execWallMs !== null ? { execWallMs } : {}),
      durationMs: totalWallMs ?? execWallMs,
      hasVideo,
      hasReport,
    });
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return limit > 0 ? results.slice(0, limit) : results;
}

/**
 * Evicts oldest inactive run directories when exceeding `maxRuns` or `maxBytes`.
 * Directories listed in `activeDirs` are always skipped.
 */
export async function evictOldRuns(opts: {
  runsDir: string;
  maxRuns?: number;
  maxBytes?: number;
  activeDirs?: ReadonlySet<string>;
}): Promise<QuotaEvictionResult> {
  const maxRuns = Math.max(1, opts.maxRuns ?? DEFAULT_MAX_RUNS);
  const maxBytes = Math.max(1, opts.maxBytes ?? DEFAULT_MAX_BYTES);
  const active = new Set([...(opts.activeDirs ?? [])].map((d) => path.resolve(d)));

  const all = await listRunHistory(opts.runsDir, 0);
  let remainingRuns = all.length;
  let remainingBytes = all.reduce((sum, item) => sum + item.sizeBytes, 0);
  const evictedRunIds: string[] = [];
  let reclaimedBytes = 0;

  // Iterate oldest -> newest
  for (let i = all.length - 1; i >= 0; i--) {
    if (remainingRuns <= maxRuns && remainingBytes <= maxBytes) break;
    const item = all[i]!;
    if (active.has(path.resolve(item.runDir))) continue;
    try {
      await rm(item.runDir, { recursive: true, force: true });
      evictedRunIds.push(item.runId);
      reclaimedBytes += item.sizeBytes;
      remainingRuns -= 1;
      remainingBytes -= item.sizeBytes;
    } catch {
      // Skip locked/unremovable dirs cleanly.
    }
  }

  return { evictedRunIds, reclaimedBytes, remainingRuns, remainingBytes };
}
