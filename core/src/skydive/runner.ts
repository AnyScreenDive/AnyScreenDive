/**
 * Skydive Python subprocess runner (`skydive/.venv/bin/python -m skydive_ext`, fallback `python3`).
 * Enforces `stdio[0]="pipe"` + `ANYSCREENDIVE_PARENT_WATCHDOG=1`, Python-safe `NO_PROXY` (`[::1]`),
 * disk space gate (`DISK_LOW`), pre-`mkdir` write-retry validation, independent soft-deadline
 * subprocess termination, bounded <=3.5s shutdown flush, and post-run quota eviction.
 */

import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import {
  CORE_ERROR_CODES,
  PARENT_WATCHDOG_ENV,
  type CoreErrorCode,
  type RunCard,
} from "@anyscreendive/protocol";
import { sanitizeNoProxyForPython } from "../shared/utils.ts";
import { resolveEffectiveSkydiveMaxWallSec } from "./budget.ts";
import { EventsJsonlTailer } from "./events-tail.ts";
import type { SkydiveForensicsSummary } from "./forensics-summary.ts";
import {
  applySkydiveEvent,
  applySkydiveSummarySnapshot,
  countInconclusiveStages,
  createInitialRunCard,
  deriveFailureKind,
  isRunStatusTerminal,
  resolveRunStatus,
  runStatusLabel,
  runStatusOutcome,
} from "./live-reducer.ts";
import {
  checkDiskSpace,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RUNS,
  DEFAULT_MIN_FREE_BYTES,
  evictOldRuns,
} from "./report-history.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto, rewriteRunCardUrls } from "./run-card-loader.ts";
import { assertWriteRetryAllowed, getReviewingRunDirs, recordSkydiveReview, resolveReviewRun } from "./run-review.ts";
import {
  buildSkydiveCliArgs,
  buildSkydiveEnv,
  computeCmdHash,
  extractSummaryErrorText,
  hasNonEmptyFile,
  hasValidMp4MoovBox,
  readSummaryMetadata,
  resolveSkydiveDir,
  resolveSkydivePython,
  SHUTDOWN_FLUSH_GRACE_MS,
  SOFT_DEADLINE_GRACE_MS,
  stopChildGracefully,
  type SkydiveChildRegistration,
  type SkydiveChildRegistryHook,
  type SkydiveLlmConfig,
  type SkydiveRetryResult,
  type SkydiveRunRequest,
  type SkydiveRunResult,
} from "./runner-process.ts";

export {
  buildSkydiveCliArgs,
  buildSkydiveEnv,
  resolveSkydiveDir,
  resolveSkydivePython,
  SHUTDOWN_FLUSH_GRACE_MS,
  SOFT_DEADLINE_GRACE_MS,
  type SkydiveChildRegistration,
  type SkydiveChildRegistryHook,
  type SkydiveLlmConfig,
  type SkydiveRetryResult,
  type SkydiveRunRequest,
  type SkydiveRunResult,
};

const activeRunDirs = new Set<string>();

export function getActiveRunIds(): ReadonlySet<string> {
  return new Set([...activeRunDirs].map((dir) => path.basename(dir)));
}

export async function runSkydiveCase(req: SkydiveRunRequest): Promise<SkydiveRunResult> {
  const runId = req.runId?.trim() || `run-${Date.now()}-${randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
    throw new Error(`Invalid runId: ${runId}`);
  }
  const runsRoot = path.resolve(req.runsDir);
  const runDir = path.resolve(runsRoot, runId);
  const relRun = path.relative(runsRoot, runDir);
  if (!relRun || relRun.startsWith("..") || path.isAbsolute(relRun)) {
    throw new Error(`Invalid runId path: ${runId}`);
  }
  const startedAtMs = Date.now();
  const effectiveBudget = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: req.maxWallSec,
    deadlineMs: req.deadlineMs,
    nowMs: startedAtMs,
    piOrchestrated: req.piOrchestrated,
    taskTimeoutSec: req.taskTimeoutSec,
  });
  const effectiveMaxWallSec = effectiveBudget.effectiveMaxWallSec ?? null;
  const launchReq: SkydiveRunRequest =
    effectiveMaxWallSec !== null ? { ...req, maxWallSec: effectiveMaxWallSec } : req;
  const card = createInitialRunCard({
    runId,
    title: req.prompt.slice(0, 80),
    runDirectoryPath: runDir,
    startedAtMs,
    hasWriteAction: req.hasWriteAction,
  });

  let forensics: SkydiveForensicsSummary[] = [];
  let retryResult: SkydiveRetryResult | null = null;
  let softTimedOut = false;
  const buildResult = (exitCode: number | null, errorCode?: CoreErrorCode): SkydiveRunResult => ({
    ok: card.status === "passed",
    ...(errorCode ? { errorCode } : {}),
    runId: card.runId,
    status: card.status,
    outcome: runStatusOutcome(card.status) ?? "fail",
    failureKind: card.failureKind ?? null,
    inconclusiveCount: countInconclusiveStages(card),
    hasWriteAction: card.hasWriteAction,
    attemptedWriteTools: [...(card.attemptedWriteTools ?? [])],
    stagesPassed: card.stagesPassed,
    totalStages: card.totalStages,
    wallSec: card.wallSec ?? Math.max(0, (Date.now() - startedAtMs) / 1000),
    totalWallSec: card.totalWallSec ?? null,
    exitCode,
    error: card.errorText ?? null,
    runDirectoryPath: card.runDirectoryPath,
    hasVideo: card.hasVideo,
    ...(effectiveMaxWallSec !== null ? { effectiveMaxWallSec } : {}),
    ...(softTimedOut ? { softTimedOut: true } : {}),
    ...(retryResult ? { retry: retryResult } : {}),
    card,
    forensics,
  });
  const failCard = (message: string, errorCode?: CoreErrorCode): SkydiveRunResult => {
    card.status = "failed";
    card.statusLabel = runStatusLabel("failed");
    card.isTerminal = true;
    card.failureKind = card.failureKind ?? "execution_error";
    card.errorText = message;
    card.wallSec = Math.max(0, (Date.now() - startedAtMs) / 1000);
    card.inconclusiveCount = countInconclusiveStages(card);
    req.onCardUpdate?.(card);
    return buildResult(null, errorCode);
  };

  if (req.signal?.aborted) {
    card.status = "interrupted";
    card.statusLabel = runStatusLabel("interrupted");
    card.isTerminal = true;
    card.failureKind = "interrupted";
    card.errorText = "Cancelled before start";
    card.wallSec = 0;
    req.onCardUpdate?.(card);
    return buildResult(null);
  }

  // Validate retry/continuation guards BEFORE creating `runDir` so refused retries leave no orphan dir.
  if (req.retryOfRunId || req.appendToRunId) {
    try {
      const parentId = req.retryOfRunId ?? req.appendToRunId!;
      if (parentId === runId || activeRunDirs.has(path.resolve(req.runsDir, parentId))) {
        throw new Error("Parent run is still active");
      }
      if (req.retryOfRunId) await assertWriteRetryAllowed(req.runsDir, req.retryOfRunId, req.allowWriteRetry);
      if (req.appendToRunId) await resolveReviewRun(req.runsDir, req.appendToRunId);
    } catch (err) {
      return failCard(err instanceof Error ? err.message : String(err));
    }
  }

  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const diskCheck = await checkDiskSpace(runDir, req.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES);
  if (!diskCheck.ok) {
    return failCard(`Insufficient disk space (${diskCheck.freeBytes} bytes free)`, CORE_ERROR_CODES.DISK_LOW);
  }

  activeRunDirs.add(runDir);
  let childPid: number | undefined;
  let tailer: EventsJsonlTailer | null = null;
  let stopPromise: Promise<void> | null = null;
  let softDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let aborted = false;
  const stderrChunks: string[] = [];
  const stdoutChunks: string[] = [];

  try {
    const goalFile = path.join(runDir, "goal.txt");
    await writeFile(goalFile, [req.prependContext?.trim(), req.prompt].filter(Boolean).join("\n\n"), {
      encoding: "utf8",
      mode: 0o600,
    });
    const skydiveDir = resolveSkydiveDir(req);
    const defaultPython = await resolveSkydivePython(
      req.pythonPath,
      req.repoRoot,
      process.platform,
      req.baseEnv ?? process.env,
      skydiveDir,
    );
    const defaultArgv = buildSkydiveCliArgs(launchReq, goalFile, runId, startedAtMs);
    const defaultEnv = buildSkydiveEnv(launchReq);
    const launchOverride = launchReq.resolveLaunch
      ? await launchReq.resolveLaunch({
          runId,
          prompt: req.prompt,
          goalFile,
          runDir,
          runsDir: req.runsDir,
          ...(req.splitterCacheDir ? { splitterCacheDir: req.splitterCacheDir } : {}),
          ...(req.repoRoot ? { repoRoot: req.repoRoot } : {}),
          ...(skydiveDir ? { skydiveDir } : {}),
          defaultPython,
          defaultArgv,
          defaultEnv,
          ospBaseUrl: req.ospBaseUrl,
          ...(req.ospToken ? { ospToken: req.ospToken } : {}),
          ...(req.ospCaCertPath ? { ospCaCertPath: req.ospCaCertPath } : {}),
          pluginId: req.pluginId,
          deviceId: req.deviceId,
          platform: req.platform,
          url: req.url,
          viewport: req.viewport,
          prependContext: req.prependContext,
          allowWriteRetry: req.allowWriteRetry,
          retryOfRunId: req.retryOfRunId,
          retryStageIndices: req.retryStageIndices,
          retryReason: req.retryReason,
          appendToRunId: req.appendToRunId,
          segmentLabel: req.segmentLabel,
          completedSetupTools: req.completedSetupTools,
          targetPackage: req.targetPackage,
          targetApp: req.targetApp,
          involvedApps: req.involvedApps,
          preOpenApp: req.preOpenApp,
          appMode: req.appMode,
          ...(req.targetGeneration !== undefined ? { targetGeneration: req.targetGeneration } : {}),
          ...(req.cookiesFile ? { cookiesFile: req.cookiesFile } : {}),
          ...(req.headersFile ? { headersFile: req.headersFile } : {}),
          ...(req.headers ? { headers: req.headers } : {}),
          ...(req.httpMockFiles?.length ? { httpMockFiles: req.httpMockFiles } : {}),
          ...(launchReq.maxWallSec !== undefined ? { maxWallSec: launchReq.maxWallSec } : {}),
          ...(launchReq.maxSteps !== undefined ? { maxSteps: launchReq.maxSteps } : {}),
          ...(req.hasWriteAction !== undefined ? { hasWriteAction: req.hasWriteAction } : {}),
          ...(req.noSidecarAudit !== undefined ? { noSidecarAudit: req.noSidecarAudit } : {}),
          ...(req.saveVideo !== undefined ? { saveVideo: req.saveVideo } : {}),
          llm: req.llm,
        })
      : null;
    if (req.signal?.aborted) {
      aborted = true;
      card.status = "interrupted";
      card.statusLabel = runStatusLabel("interrupted");
      card.isTerminal = true;
      card.failureKind = "interrupted";
      card.errorText = "Cancelled before launch";
      card.wallSec = Math.max(0, (Date.now() - startedAtMs) / 1000);
      req.onCardUpdate?.(card);
      return buildResult(null);
    }
    const pythonPath = launchOverride?.python?.trim() || defaultPython;
    const args = launchOverride?.argv
      ? [...launchOverride.argv]
      : launchOverride?.module?.trim() && defaultArgv[0] === "-m"
        ? ["-m", launchOverride.module.trim(), ...defaultArgv.slice(2)]
        : defaultArgv;
    const env: Record<string, string> = { ...defaultEnv, ...(launchOverride?.env ?? {}) };
    const mergedNoProxy = sanitizeNoProxyForPython(env.NO_PROXY ?? env.no_proxy ?? "");
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
    env[PARENT_WATCHDOG_ENV] = "1";

    tailer = new EventsJsonlTailer({
      filePath: path.join(runDir, "events.jsonl"),
      pollIntervalMs: req.pollIntervalMs ?? 25,
      onBatch: (events) => {
        for (const ev of events) {
          applySkydiveEvent(card, ev, {
            onProgress: req.onProgress,
            onVisualCue: req.onVisualCue,
            getStreamDimensions: req.getStreamDimensions,
          });
        }
        req.onCardUpdate?.(card);
      },
    });

    const subprocess = execa(pythonPath, args, {
      env,
      cwd: skydiveDir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      reject: false,
      buffer: false,
    });
    childPid = subprocess.pid;
    const pgid = process.platform !== "win32" ? subprocess.pid : undefined;
    subprocess.stdin?.on("error", () => {});
    subprocess.stdout?.setEncoding("utf8");
    subprocess.stdout?.on("data", (chunk: string) => {
      stdoutChunks.push(chunk);
      if (stdoutChunks.length > 32) stdoutChunks.shift();
    });
    subprocess.stderr?.setEncoding("utf8");
    subprocess.stderr?.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 64) stderrChunks.shift();
    });

    if (childPid && req.childRegistry) {
      try {
        const startToken = req.childRegistry.probeStartToken
          ? await req.childRegistry.probeStartToken(childPid)
          : String(startedAtMs);
        await req.childRegistry.register({
          kind: "skydive",
          pid: childPid,
          ...(pgid ? { pgid } : {}),
          startToken,
          cmdHash: computeCmdHash([pythonPath, ...args]),
        });
      } catch (regErr) {
        await stopChildGracefully({
          pid: childPid,
          pgid,
          stdin: subprocess.stdin,
          exitPromise: subprocess,
          graceMs: 500,
        }).catch(() => {});
        throw regErr;
      }
    }

    const triggerStop = () => {
      if (stopPromise) return;
      aborted = true;
      stopPromise = stopChildGracefully({
        pid: childPid,
        pgid,
        stdin: subprocess.stdin,
        exitPromise: subprocess,
        graceMs: SHUTDOWN_FLUSH_GRACE_MS,
      });
    };
    const softGraceMs = Math.max(0, Math.floor(req.softDeadlineGraceMs ?? SOFT_DEADLINE_GRACE_MS));
    const triggerSoftDeadline = () => {
      if (stopPromise) return;
      // Terminate ONLY the Python Skydive subprocess; never abort Pi's outer turn.
      softTimedOut = true;
      stopPromise = stopChildGracefully({
        pid: childPid,
        pgid,
        stdin: subprocess.stdin,
        exitPromise: subprocess,
        graceMs: SHUTDOWN_FLUSH_GRACE_MS,
        immediateTerm: true,
      });
    };

    if (effectiveMaxWallSec !== null) {
      const rawSoftMs = effectiveMaxWallSec * 1_000 + softGraceMs;
      const remainingMs =
        req.piOrchestrated && typeof req.deadlineMs === "number" && Number.isFinite(req.deadlineMs)
          ? req.deadlineMs - Date.now()
          : null;
      const softDelayMs =
        remainingMs !== null && remainingMs > 10_000
          ? Math.max(1, Math.min(rawSoftMs, remainingMs - 8_000))
          : Math.max(1, rawSoftMs);
      softDeadlineTimer = setTimeout(triggerSoftDeadline, softDelayMs);
      softDeadlineTimer.unref?.();
    }

    if (req.signal?.aborted) triggerStop();
    else req.signal?.addEventListener("abort", triggerStop, { once: true });

    tailer.start();
    req.onCardUpdate?.(card);

    const exitResult = await subprocess;
    if (softDeadlineTimer) {
      clearTimeout(softDeadlineTimer);
      softDeadlineTimer = null;
    }
    req.signal?.removeEventListener("abort", triggerStop);
    if (stopPromise) await stopPromise;
    await tailer.stop({ flushRemainder: true });

    const meta = await readSummaryMetadata(runDir);
    forensics = meta.forensics;
    if (meta.wallSec !== null && card.wallSec === null) card.wallSec = meta.wallSec;
    if (meta.hasWriteAction) card.hasWriteAction = true;
    if (meta.inconclusiveCount !== null) {
      card.reportedInconclusiveCount = Math.max(card.reportedInconclusiveCount ?? 0, meta.inconclusiveCount);
    }
    if (meta.totalWallSec !== null) card.totalWallSec = meta.totalWallSec;
    if (meta.failureKind !== null) card.failureKind = meta.failureKind;
    if (meta.attemptedWriteTools.length > 0) {
      card.attemptedWriteTools = Array.from(
        new Set([...(card.attemptedWriteTools ?? []), ...meta.attemptedWriteTools]),
      );
    }
    if (meta.summary) applySkydiveSummarySnapshot(card, meta.summary);

    if (aborted && card.status !== "passed") {
      card.status = "interrupted";
      card.errorText ||= "Run interrupted by abort signal";
    } else if (softTimedOut && card.status !== "passed") {
      if (!isRunStatusTerminal(card.status)) {
        card.status = countInconclusiveStages(card) > 0 ? "inconclusive" : "failed";
        if (card.status === "failed") card.failureKind = "wall_budget_exceeded";
      }
      card.errorText ||= `Skydive subprocess hit soft deadline (${effectiveMaxWallSec}s + ${Math.round(softGraceMs / 1000)}s grace); returning flushed stage results.`;
    } else if (!isRunStatusTerminal(card.status)) {
      card.status = resolveRunStatus({
        ok: exitResult.exitCode === 0,
        rawOutcome: meta.outcome,
        reportedInconclusiveCount: card.reportedInconclusiveCount,
        stages: card.stages,
        fatalError: card.errorText,
      });
      if (card.status === "failed" && !card.errorText) {
        const stderrTail = stderrChunks.join("").trim().split("\n").slice(-3).join(" | ");
        const stdoutTail = stdoutChunks.join("").trim().split("\n").slice(-3).join(" | ");
        if (stderrTail || stdoutTail) card.errorText = stderrTail || stdoutTail;
      }
    }
    card.failureKind =
      card.status === "passed" || card.status === "inconclusive"
        ? null
        : deriveFailureKind({
            status: card.status,
            errorText: card.errorText ?? null,
            stages: card.stages,
            failureKind: card.failureKind ?? null,
          });
    card.isTerminal = isRunStatusTerminal(card.status);
    card.statusLabel = runStatusLabel(card.status);
    card.inconclusiveCount = countInconclusiveStages(card);

    const videoRel = meta.recordingPath ?? "recording.mp4";
    const resolvedVideo = path.resolve(runDir, videoRel);
    const isInsideRun = resolvedVideo.startsWith(`${runDir}${path.sep}`);
    card.hasVideo = isInsideRun ? await hasValidMp4MoovBox(resolvedVideo) : false;
    card.wallSec ??= Math.max(0, (Date.now() - startedAtMs) / 1000);
    card.outcome = runStatusOutcome(card.status);
    const rewritten = await rewriteRunCardUrls(card, runDir, {
      buildRunFileUrl: (rid, encodedRel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${encodedRel}`,
    });
    Object.assign(card, rewritten);
    const canonical = await loadRunCardFromDirectory(runDir, {
      buildRunFileUrl: (rid, encodedRel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${encodedRel}`,
    }).catch(() => null);
    if (canonical) {
      const liveWallSec = card.wallSec;
      const liveErrorText = card.errorText;
      const liveWrite = card.hasWriteAction;
      const merged = mergeCanonicalRunCardInto(card, canonical);
      // Canonical Python artifacts are the single terminal source of truth for status/outcome/failureKind.
      Object.assign(card, merged, {
        status: canonical.status,
        statusLabel: canonical.statusLabel ?? runStatusLabel(canonical.status),
        isTerminal: true,
        outcome: canonical.outcome ?? runStatusOutcome(canonical.status),
        failureKind: canonical.failureKind ?? null,
        wallSec: liveWallSec ?? null,
        inconclusiveCount: countInconclusiveStages(card),
        errorText: merged.errorText ?? liveErrorText ?? null,
        hasWriteAction: liveWrite || Boolean(merged.hasWriteAction),
      });
    }
    const parentId = req.retryOfRunId ?? req.appendToRunId;
    if (parentId && !aborted && (await hasNonEmptyFile(path.join(runDir, "summary.json"), 1))) {
      const hadWrite = card.hasWriteAction;
      const retrySnapshot: SkydiveRetryResult | null = req.retryOfRunId
        ? {
            retryRunId: runId,
            retryOutcome: runStatusOutcome(card.status) ?? "fail",
            retryStatus: card.status,
            retryFailureKind: card.failureKind ?? null,
            retryStagesPassed: card.stagesPassed,
            retryTotalStages: card.totalStages,
            retryInconclusiveCount: countInconclusiveStages(card),
            retryWallSec: card.wallSec ?? Math.max(0, (Date.now() - startedAtMs) / 1000),
            retryTotalWallSec: card.totalWallSec ?? null,
            retryError: card.errorText ?? null,
            retryRunDirectoryPath: card.runDirectoryPath,
            retryStages: structuredClone(card.stages),
          }
        : null;
      if (retrySnapshot) retryResult = retrySnapshot;
      const merged = await recordSkydiveReview({
        ...req,
        input: req.retryOfRunId
          ? { runId: parentId, retryRunId: runId, stage_indices: req.retryStageIndices }
          : { runId: parentId, segmentRunId: runId, segment_label: req.segmentLabel },
      });
      if (merged.card) {
        Object.assign(card, merged.card);
        const parentMeta = await readSummaryMetadata(card.runDirectoryPath);
        card.hasWriteAction = hadWrite || parentMeta.hasWriteAction;
        if (parentMeta.wallSec !== null) card.wallSec = parentMeta.wallSec;
        if (parentMeta.totalWallSec !== null) card.totalWallSec = parentMeta.totalWallSec;
        if (parentMeta.failureKind !== null) card.failureKind = parentMeta.failureKind;
        if (parentMeta.attemptedWriteTools.length > 0) {
          card.attemptedWriteTools = Array.from(
            new Set([...(card.attemptedWriteTools ?? []), ...parentMeta.attemptedWriteTools]),
          );
        }
        card.reportedInconclusiveCount = parentMeta.inconclusiveCount;
        card.hasVideo = Boolean((merged.card as RunCard).videoURLString);
        forensics = parentMeta.forensics;
        if (retrySnapshot) {
          const retryReason = req.retryReason?.trim() || null;
          const currentError = card.errorText?.trim() || null;
          const parentError = extractSummaryErrorText(parentMeta.summary);
          if (card.status === "passed") {
            if (retryReason && currentError === retryReason) card.errorText = null;
          } else if (parentError) {
            card.errorText = parentError;
          } else if (retryReason && currentError === retryReason) {
            card.errorText = retrySnapshot.retryError ?? null;
          }
          const archivedRetryDir = path.join(card.runDirectoryPath, "retries", runId);
          if ((await stat(archivedRetryDir).catch(() => null))?.isDirectory()) {
            retryResult = { ...retrySnapshot, retryRunDirectoryPath: archivedRetryDir };
          }
        }
      }
    }
    req.onCardUpdate?.(card);
    return buildResult(exitResult.exitCode ?? null);
  } catch (err) {
    return failCard(err instanceof Error ? err.message : String(err));
  } finally {
    if (softDeadlineTimer) clearTimeout(softDeadlineTimer);
    if (tailer?.isRunning) await tailer.stop({ flushRemainder: true }).catch(() => {});
    if (childPid && req.childRegistry) {
      await Promise.resolve(req.childRegistry.unregister(childPid)).catch(() => {});
    }
    activeRunDirs.delete(runDir);
    const mergedActive = new Set<string>([...activeRunDirs, ...getReviewingRunDirs(), ...(req.activeDirs ?? [])]);
    void evictOldRuns({
      runsDir: req.runsDir,
      maxRuns: req.maxRuns ?? DEFAULT_MAX_RUNS,
      maxBytes: req.maxBytes ?? DEFAULT_MAX_BYTES,
      activeDirs: mergedActive,
    }).catch(() => {});
  }
}
