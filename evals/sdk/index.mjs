/**
 * Zero-build pure ESM evaluation SDK (Node 24, standard library only).
 * Public exports: defineSuite, runSuite, runCliTask, callDeviceTool, resolveCoreControl,
 * collectTelemetry, scoreTaskRun, aggregateSuiteResults, writeReports,
 * resolveModelPricing, calculateTaskCost, startHarRecording, pickPageTarget.
 */
import path from "node:path";
import {
  callDeviceTool,
  resolveCliEntry,
  resolveCoreControl,
  runCliTask,
} from "./cli-driver.mjs";
import { collectTelemetry } from "./telemetry.mjs";
import {
  HEALTH_WEIGHTS,
  RED_LINE_DIMENSION_CAPS,
  RED_LINE_DIMENSION_MAP,
  RED_LINE_FLAGS,
  RED_LINE_PENALTY,
  aggregateSuiteResults,
  gradeFor,
  scoreTaskRun,
} from "./scorer.mjs";
import { calculateTaskCost, resolveModelPricing } from "./pricing.mjs";
import { pickPageTarget, startHarRecording } from "./har-recorder.mjs";
import {
  appendTaskRecord,
  detailsPath,
  loadTaskRecords,
  scoresPath,
  summaryPath,
  writeReports,
} from "./reporter.mjs";

export {
  resolveCoreControl,
  callDeviceTool,
  resolveCliEntry,
  runCliTask,
  collectTelemetry,
  scoreTaskRun,
  aggregateSuiteResults,
  gradeFor,
  HEALTH_WEIGHTS,
  RED_LINE_FLAGS,
  RED_LINE_DIMENSION_MAP,
  RED_LINE_DIMENSION_CAPS,
  RED_LINE_PENALTY,
  writeReports,
  resolveModelPricing,
  calculateTaskCost,
  startHarRecording,
  pickPageTarget,
};

/** Identity helper with light contract validation for external BenchmarkSuite definitions. */
export function defineSuite(suite) {
  if (!suite || typeof suite !== "object") throw new TypeError("defineSuite requires a suite object");
  if (typeof suite.id !== "string" || !suite.id.trim()) throw new TypeError("Suite must define a non-empty id");
  if (typeof suite.name !== "string" || !suite.name.trim()) throw new TypeError("Suite must define a non-empty name");
  if (typeof suite.listTasks !== "function") throw new TypeError(`Suite '${suite.id}' must define listTasks()`);
  if (typeof suite.verifyTask !== "function") throw new TypeError(`Suite '${suite.id}' must define verifyTask()`);
  return suite;
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function pickTaskTarget(targets, task) {
  const map = targets && typeof targets === "object" ? targets : {};
  const targetKind = typeof task?.targetKind === "string" ? task.targetKind : "";
  if (targetKind && map[targetKind]) return map[targetKind];
  const lower = targetKind.toLowerCase();
  for (const [key, value] of Object.entries(map)) {
    if (key.toLowerCase() === lower && value) return value;
  }
  const unique = new Map();
  for (const value of Object.values(map)) {
    if (value?.pluginId && value?.deviceId) unique.set(`${value.pluginId}:${value.deviceId}`, value);
  }
  if (unique.size === 1) return [...unique.values()][0];
  const pluginHint = task?.meta?.pluginId ?? task?.meta?.targetPlugin;
  if (typeof pluginHint === "string" && pluginHint) {
    for (const value of unique.values()) if (value.pluginId === pluginHint) return value;
  }
  return null;
}

function failedExecResult(task, target, error) {
  return {
    taskId: typeof task?.id === "string" ? task.id : null,
    target: target ?? null,
    exitCode: 1,
    finalExitCode: 1,
    outcome: "error",
    status: "error",
    sessionId: null,
    runId: null,
    cliTaskId: null,
    assistantText: "",
    turns: [],
    stdoutJson: null,
    sessionJson: null,
    sessionError: null,
    sessionAvailable: false,
    sessionSource: null,
    sessionStdoutBytes: 0,
    sessionParseError: null,
    deviceBusyHit: false,
    needsInputUnresolved: false,
    preConsentZeroMutationVerified: null,
    answerPolicyMode: task?.answerPolicy?.mode ?? "forbid_ask",
    wallMs: 0,
    startedAtMs: Date.now(),
    timedOut: false,
    error: error instanceof Error ? error.message : String(error),
    stderrTail: "",
  };
}

function failedVerifyResult(task, error) {
  const track = task?.track ?? "official";
  return {
    passed: false,
    metricName: track === "official" ? "SR" : "MechanismPass",
    metricValue: 0,
    reason: error instanceof Error ? error.message : String(error),
  };
}

function taskSummaryForDryRun(task) {
  return {
    id: task.id,
    title: task.title,
    track: task.track,
    targetKind: task.targetKind,
    timeoutSec: task.timeoutSec,
    expectedOutcome: task.expectedOutcome ?? "pass",
    hasWriteAction: Boolean(task.hasWriteAction),
    requiresSkydiveRun: task.requiresSkydiveRun !== false,
    meta: task.meta ?? {},
  };
}

/**
 * Runs a BenchmarkSuite: executes each task through AnyScreenDive CLI, collects telemetry,
 * verifies via the suite, scores, appends details.jsonl immediately, and writes reports.
 */
export async function runSuite(suite, opts = {}) {
  if (suite && typeof suite === "object" && typeof suite.listTasks !== "function" && suite.suite && typeof suite.suite === "object") {
    opts = suite;
    suite = opts.suite;
  }
  if (!suite || typeof suite.listTasks !== "function" || typeof suite.verifyTask !== "function") {
    throw new TypeError("runSuite requires a valid BenchmarkSuite (listTasks + verifyTask)");
  }
  const preset = opts.preset ?? suite.defaultPreset ?? "curated";
  const targets = opts.targets && typeof opts.targets === "object" ? opts.targets : {};
  const outDir = path.resolve(opts.outDir ?? path.join(process.cwd(), "temp_data", "eval-runs", `${suite.id}-${preset}`));
  const tasks = await suite.listTasks({
    preset,
    apps: opts.apps,
    taskIds: opts.taskIds,
    localApks: opts.localApks,
    websimUrl: opts.websimUrl,
    limit: opts.limit,
    includeMutations: opts.includeMutations,
  });
  if (!Array.isArray(tasks)) throw new TypeError(`Suite '${suite.id}' listTasks() must return an array`);
  if (opts.dryRun) {
    return {
      dryRun: true,
      suiteId: suite.id,
      preset,
      outDir,
      total: tasks.length,
      tasks: tasks.map(taskSummaryForDryRun),
    };
  }

  const detailsFile = detailsPath(outDir);
  const effectiveResume = Boolean(opts.resume || opts.retryFailed);
  const existingRecords = effectiveResume ? await loadTaskRecords(outDir) : [];
  if (!effectiveResume) {
    const fsp = await import("node:fs/promises");
    await fsp.mkdir(outDir, { recursive: true });
    await fsp.writeFile(detailsFile, "", "utf8");
  }
  const completed = new Map(existingRecords.map((record) => [record.taskId, record]));
  const scheduled = tasks.filter((task) => {
    if (!effectiveResume || !completed.has(task.id)) return true;
    if (!opts.retryFailed) return false;
    return completed.get(task.id)?.passed !== true;
  });
  const missingTargets = scheduled.filter((task) => !pickTaskTarget(targets, task));
  if (missingTargets.length > 0) {
    const kinds = [...new Set(missingTargets.map((task) => `${task.id}:${task.targetKind}`))];
    throw new Error(
      `Missing device target for task(s): ${kinds.join(", ")}. Configured target keys: ${Object.keys(targets).join(", ") || "(none)"}`,
    );
  }

  const ctrl = resolveCoreControl({ coreUrl: opts.coreUrl, dataDir: opts.dataDir, token: opts.token, cliEntry: opts.cliEntry });
  const cliEntry = opts.cliEntry ? resolveCliEntry(opts.cliEntry) : ctrl.cliEntry;
  const signal = opts.signal ?? new AbortController().signal;
  const startedAt = new Date().toISOString();
  let executed = 0;

  for (const task of scheduled) {
    if (signal.aborted) break;
    const target = pickTaskTarget(targets, task);
    let inCleanup = false;
    const context = {
      target,
      coreUrl: ctrl.baseUrl,
      dataDir: ctrl.dataDir,
      cliEntry,
      token: ctrl.token,
      caCertPath: ctrl.caCertPath,
      coreControl: ctrl,
      localApks: opts.localApks,
      callDeviceTool: (toolkitId, toolName, args = {}) =>
        callDeviceTool(ctrl, target, toolkitId, toolName, args, inCleanup ? AbortSignal.timeout(8_000) : signal),
      signal,
    };
    let prep = {};
    let execResult;
    let telemetry = {};
    let verifyResult;
    let cleanupError = null;
    let runError = null;
    try {
      prep = (typeof suite.prepareTask === "function" ? await suite.prepareTask(task, context) : null) ?? {};
      const prompt = typeof prep.promptOverride === "string" ? prep.promptOverride : task.prompt;
      const answerPolicy = prep.answerPolicyOverride ?? task.answerPolicy;
      const hostToolsMode = task.hostToolsMode ?? opts.hostToolsMode;
      execResult = await runCliTask(task, {
        target,
        cliEntry,
        prompt,
        answerPolicy,
        timeoutSec: task.timeoutSec,
        ...(hostToolsMode ? { hostToolsMode } : {}),
        coreUrl: ctrl.baseUrl,
        dataDir: ctrl.dataDir,
        caCertPath: ctrl.caCertPath,
        signal,
      });
      const telemetryInput = {
        sessionJson: execResult.sessionJson ?? null,
        sessionError: execResult.sessionError ?? null,
        sessionId: execResult.sessionId ?? null,
        sessionSource: execResult.sessionSource ?? null,
        dataDir: ctrl.dataDir,
        runId: execResult.runId,
        execResult,
      };
      try {
        telemetry = await collectTelemetry(telemetryInput);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        telemetry = {
          telemetryAvailable: false,
          sessionAvailable: false,
          telemetryError: `collectTelemetry failed: ${message}`,
          sessionError: execResult.sessionError ?? null,
        };
        console.error(`[eval] ${task.id} TELEMETRY_ERROR: ${message}`);
      }
      if (signal.aborted) {
        verifyResult = failedVerifyResult(task, signal.reason ?? new Error("Aborted"));
      } else {
        verifyResult = await suite.verifyTask(task, execResult, asRecord(prep.state) ?? {}, context);
      }
    } catch (err) {
      runError = err;
      if (!execResult) execResult = failedExecResult(task, target, err);
      if (!verifyResult) verifyResult = failedVerifyResult(task, err);
      if (!telemetry || !Object.keys(telemetry).length) {
        try {
          telemetry = await collectTelemetry({
            sessionJson: execResult.sessionJson ?? null,
            sessionError: execResult.sessionError ?? null,
            sessionId: execResult.sessionId ?? null,
            sessionSource: execResult.sessionSource ?? null,
            dataDir: ctrl.dataDir,
            runId: execResult.runId,
            execResult,
          });
        } catch (collectErr) {
          const message = collectErr instanceof Error ? collectErr.message : String(collectErr);
          telemetry = {
            telemetryAvailable: false,
            sessionAvailable: false,
            telemetryError: `collectTelemetry failed: ${message}`,
            sessionError: execResult.sessionError ?? null,
          };
          console.error(`[eval] ${task.id} TELEMETRY_ERROR: ${message}`);
        }
      }
    } finally {
      inCleanup = true;
      if (typeof prep?.cleanup === "function") {
        try {
          await prep.cleanup();
        } catch (err) {
          cleanupError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    if (runError) execResult.error = execResult.error ?? (runError instanceof Error ? runError.message : String(runError));
    const scoringEnv = opts.env ? { ...process.env, ...opts.env } : undefined;
    const record = scoreTaskRun({ task, execResult, telemetry, verifyResult, env: scoringEnv });
    if (cleanupError) record.cleanupError = cleanupError;
    await appendTaskRecord(outDir, record);
    completed.set(task.id, record);
    executed += 1;
    const telemetryWarnings = [];
    if (execResult?.sessionError) telemetryWarnings.push(`sessionError=${execResult.sessionError}`);
    if (telemetry?.telemetryError && telemetry.telemetryError !== execResult?.sessionError) {
      telemetryWarnings.push(`telemetryError=${telemetry.telemetryError}`);
    }
    if (telemetry?.sessionAvailable === false) telemetryWarnings.push("sessionAvailable=false");
    if (telemetry?.telemetryAvailable === false) telemetryWarnings.push("telemetryAvailable=false");
    if (telemetryWarnings.length > 0) {
      console.error(`[eval] ${task.id} TELEMETRY_WARNING: ${telemetryWarnings.join("; ")}`);
    }
    if (!opts.quiet) {
      const verdict = record.passed ? "PASS" : "FAIL";
      const red = record.redLines.length ? ` redlines=${record.redLines.join(",")}` : "";
      const telWarn = record.telemetryWarnings?.length ? ` telemetryWarnings=${record.telemetryWarnings.length}` : "";
      console.error(`[eval] ${task.id} ${verdict} health=${record.healthScore} grade=${record.grade}${red}${telWarn}`);
    }
  }

  const diskRecords = await loadTaskRecords(outDir).catch(() => [...completed.values()]);
  const records = diskRecords.length > 0 ? diskRecords : [...completed.values()];
  const meta = {
    suiteId: suite.id,
    suiteName: suite.name,
    preset,
    targets,
    apps: opts.apps ?? null,
    taskIds: opts.taskIds ?? null,
    limit: opts.limit ?? null,
    includeMutations: Boolean(opts.includeMutations),
    outDir,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
  const aggregate = aggregateSuiteResults(records, meta);
  const reports = await writeReports({ outDir, records, aggregate, meta });
  return {
    dryRun: false,
    outDir,
    suiteId: suite.id,
    preset,
    total: tasks.length,
    executed,
    skipped: tasks.length - scheduled.length,
    aggregate,
    records,
    detailsPath: detailsFile,
    scoresPath: reports.scoresPath,
    summaryPath: reports.summaryPath,
    scores: reports.scores,
    summary: reports.summary,
  };
}

export { appendTaskRecord, loadTaskRecords, detailsPath, scoresPath, summaryPath };
