/** Local Skydive report history index, disk free check (`DISK_LOW`), and automatic quota eviction. */

import { readdir, readFile, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { CORE_ERROR_CODES, toIsoTimestampUtc, type RunOutcome } from "@anyscreendive/protocol";

export const DEFAULT_MAX_RUNS = 200;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;
export const DEFAULT_MIN_FREE_BYTES = 1 * 1024 * 1024 * 1024;

export interface DiskSpaceCheckResult {
  readonly ok: boolean;
  readonly errorCode?: typeof CORE_ERROR_CODES.DISK_LOW;
  readonly freeBytes: number;
  readonly minFreeBytes: number;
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
  readonly stagesPassed: number;
  readonly totalStages: number;
  readonly wallSec: number | null;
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

export async function listRunHistory(runsDir: string, limit = DEFAULT_MAX_RUNS): Promise<RunHistoryEntry[]> {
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
    let status = "unknown";
    let title: string | null = null;
    let platform: string | null = null;
    let pluginId: string | null = null;
    let deviceId: string | null = null;
    let createdAtMs: number | null = null;
    let stagesPassed = 0;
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
      const meta = obj.meta && typeof obj.meta === "object" && !Array.isArray(obj.meta)
        ? (obj.meta as Record<string, unknown>)
        : {};
      title ??= pickStr(obj, "title", "goal", "prompt") ?? pickStr(meta, "title", "goal", "prompt");
      if (title === null) {
        const caseName = pickStr(obj, "case_name", "caseName") ?? pickStr(meta, "case_name", "caseName");
        if (caseName && caseName.toLowerCase() !== "adhoc") title = caseName;
      }
      platform ??= pickStr(obj, "platform") ?? pickStr(meta, "platform");
      pluginId ??= pickStr(obj, "pluginId", "plugin_id") ?? pickStr(meta, "pluginId", "plugin_id");
      deviceId ??= pickStr(obj, "deviceId", "device_id") ?? pickStr(meta, "deviceId", "device_id");
      if (pluginId === null || deviceId === null) {
        const serial = pickStr(obj, "serial") ?? pickStr(meta, "serial");
        const sepIdx = serial ? serial.indexOf(":") : -1;
        if (serial && sepIdx > 0 && sepIdx < serial.length - 1) {
          pluginId ??= serial.slice(0, sepIdx).trim() || null;
          deviceId ??= serial.slice(sepIdx + 1).trim() || null;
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
        else if (typeof obj.durationMs === "number") wallSec = obj.durationMs / 1000;
        else if (typeof obj.duration_ms === "number") wallSec = obj.duration_ms / 1000;
      }
    };
    try {
      const raw = await readFile(path.join(runDir, "summary.json"), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.outcome === "pass" || parsed.outcome === "fail" || parsed.outcome === "inconclusive") {
        outcome = parsed.outcome;
      }
      if (typeof parsed.status === "string") status = parsed.status;
      else if (outcome) status = outcome === "pass" ? "passed" : outcome === "inconclusive" ? "inconclusive" : "failed";
      if (typeof parsed.passed_stages === "number") stagesPassed = parsed.passed_stages;
      else if (typeof parsed.stages_passed === "number") stagesPassed = parsed.stages_passed;
      if (typeof parsed.total_stages === "number") totalStages = parsed.total_stages;
      if (typeof parsed.recording_path === "string" && parsed.recording_path.trim()) {
        recordingRel = parsed.recording_path.trim();
      }
      pickMeta(parsed);
    } catch {
      // summary.json may not exist for interrupted/in-progress runs
    }
    const resolvedVideo = path.resolve(runDir, recordingRel);
    const safeVideo = resolvedVideo.startsWith(`${path.resolve(runDir)}${path.sep}`) ? resolvedVideo : null;
    let hasVideo = safeVideo ? await nonEmptyFileExists(safeVideo) : false;
    let cardSizeBytes: number | null = null;
    try {
      const cardRaw = await readFile(path.join(runDir, "run-card.json"), "utf8");
      const card = JSON.parse(cardRaw) as Record<string, unknown>;
      pickMeta(card);
      if (typeof card.size_bytes === "number" && Number.isFinite(card.size_bytes) && card.size_bytes >= 0) {
        cardSizeBytes = Math.trunc(card.size_bytes);
      }
      if (!hasVideo && card.has_video === true && typeof card.recording_path === "string" && card.recording_path.trim()) {
        const cardVideo = path.resolve(runDir, card.recording_path.trim());
        if (cardVideo.startsWith(`${path.resolve(runDir)}${path.sep}`)) {
          hasVideo = await nonEmptyFileExists(cardVideo);
        }
      }
    } catch {
      // run-card.json optional
    }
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
      stagesPassed,
      totalStages,
      wallSec,
      durationMs: wallSec !== null ? Math.round(wallSec * 1000) : null,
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
