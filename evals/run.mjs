#!/usr/bin/env node
/**
 * Unified evaluation CLI entry for AnyScreenDive pure-ESM SDK suites.
 * Lazily loads `evals/suites/*` so standalone SDK usage/tests never require suite assets.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callDeviceTool, collectTelemetry, resolveCliEntry, resolveCoreControl, runSuite } from "./sdk/index.mjs";

const SUITE_REGISTRY = {
  "websim-admin": {
    module: "./suites/websim-admin/index.mjs",
    exportName: "websimAdminSuite",
    targetKind: "web",
  },
  appsim: {
    module: "./suites/appsim/index.mjs",
    exportName: "appsimSuite",
    targetKind: "android",
  },
};

function usageError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

function helpText() {
  return [
    "Usage: node evals/run.mjs [options]",
    "",
    "Suites: websim-admin (Web / chrome-cdp), appsim (Android / usb-android)",
    "",
    "Options:",
    "  --list                        List available suites and presets",
    "  --suite <id>                  Suite ID to run",
    "  --preset <name>               Preset name (default: suite defaultPreset, e.g. curated|full)",
    "  --device <pluginId:deviceId>  Ready OSP v1 device target",
    "  --apps <a,b>                  Filter tasks by app/package names",
    "  --task <id[,id]>              Run only specific task IDs",
    "  --limit <n>                   Limit number of tasks",
    "  --include-mutations           Include write/mutation tasks in full presets",
    "  --check-env                   Run zero-LLM environment preflight checks",
    "  --install-apks                Download/install suite assets (e.g. AppSim APKs)",
    "  --local-apk <slug>=<path>     Override APK download with local file (repeatable or comma-separated)",
    "  --dry-run                     List selected tasks without executing or writing reports",
    "  --resume                      Skip taskIds already present in details.jsonl",
    "  --retry-failed                Re-run previously failed taskIds from details.jsonl (implies --resume)",
    "  --host-tools <mode>           Host tools policy: full | artifacts-only | none (default: artifacts-only)",
    "  --out-dir <dir>               Output directory for details.jsonl / scores.json / summary.md",
    "  --core-url <url>              Override Core endpoint URL",
    "  --data-dir <dir>              Override Core data directory",
    "  --help, -h                    Show this help",
  ].join("\n");
}

function parseArgs(rawArgv) {
  const argv = [];
  for (const raw of rawArgv) {
    if (raw.startsWith("--") && raw.includes("=")) {
      const idx = raw.indexOf("=");
      argv.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      argv.push(raw);
    }
  }
  const opts = {
    list: false,
    help: false,
    includeMutations: false,
    checkEnv: false,
    installApks: false,
    dryRun: false,
    resume: false,
    retryFailed: false,
    apps: [],
    taskIds: [],
    localApks: [],
  };
  const valueFlags = new Map([
    ["--suite", "suite"],
    ["--preset", "preset"],
    ["--device", "device"],
    ["--limit", "limit"],
    ["--host-tools", "hostTools"],
    ["--out-dir", "outDir"],
    ["--core-url", "coreUrl"],
    ["--data-dir", "dataDir"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--include-mutations") {
      opts.includeMutations = true;
    } else if (arg === "--check-env") {
      opts.checkEnv = true;
    } else if (arg === "--install-apks") {
      opts.installApks = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--resume") {
      opts.resume = true;
    } else if (arg === "--retry-failed") {
      opts.retryFailed = true;
    } else if (arg === "--apps" || arg === "--task" || arg === "--local-apk") {
      const value = argv[i + 1];
      if (value === undefined) throw usageError(`Missing value for ${arg}`);
      i += 1;
      const items = value.split(",").map((item) => item.trim()).filter(Boolean);
      if (arg === "--apps") opts.apps.push(...items);
      else if (arg === "--task") opts.taskIds.push(...items);
      else {
        for (const item of items) {
          const eq = item.indexOf("=");
          if (eq <= 0 || eq === item.length - 1) {
            throw usageError(`Invalid --local-apk '${item}'; expected <slug>=<path>`);
          }
          opts.localApks.push(item);
        }
      }
    } else if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined) throw usageError(`Missing value for ${arg}`);
      i += 1;
      opts[valueFlags.get(arg)] = value;
    } else if (arg.startsWith("-")) {
      throw usageError(`Unknown option '${arg}'. Use --help for usage.`);
    } else {
      throw usageError(`Unexpected positional argument '${arg}'.`);
    }
  }
  if (opts.limit !== undefined) {
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw usageError(`Invalid --limit '${opts.limit}'`);
    opts.limit = limit;
  }
  if (opts.hostTools !== undefined) {
    const mode = String(opts.hostTools).trim();
    if (!["full", "artifacts-only", "none"].includes(mode)) {
      throw usageError(`Invalid --host-tools '${opts.hostTools}'; expected full, artifacts-only, or none`);
    }
    opts.hostTools = mode;
  }
  if (opts.retryFailed) opts.resume = true;
  opts.apps = [...new Set(opts.apps)];
  opts.taskIds = [...new Set(opts.taskIds)];
  return opts;
}

async function loadSuite(id) {
  const entry = SUITE_REGISTRY[id];
  if (!entry) {
    throw usageError(`Unknown suite '${id}'. Available suites: ${Object.keys(SUITE_REGISTRY).join(", ")}`);
  }
  let mod;
  try {
    mod = await import(new URL(entry.module, import.meta.url).href);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const error = new Error(`Suite module for '${id}' is unavailable: ${detail}`);
    error.cause = err;
    throw error;
  }
  const suite = mod[entry.exportName] ?? mod.default ?? null;
  if (!suite || typeof suite.listTasks !== "function" || typeof suite.verifyTask !== "function") {
    throw new Error(`Suite module for '${id}' does not export '${entry.exportName}' or a default BenchmarkSuite`);
  }
  return suite;
}

function parseDevice(raw) {
  const text = String(raw ?? "").trim();
  const idx = text.indexOf(":");
  if (idx <= 0 || idx === text.length - 1) {
    throw usageError(`Invalid --device '${raw}'; expected <pluginId>:<deviceId>`);
  }
  return { pluginId: text.slice(0, idx), deviceId: text.slice(idx + 1) };
}

function buildTargets(suiteId, entry, device) {
  const targets = {};
  const add = (key) => {
    if (key) targets[key] = device;
  };
  add(device.pluginId);
  add(entry.targetKind);
  if (suiteId === "websim-admin" || device.pluginId === "chrome-cdp") add("web");
  if (suiteId === "appsim" || device.pluginId === "usb-android") add("android");
  return targets;
}

function makeDeviceToolCaller(ctrl, primaryTarget, signal) {
  return (...args) => {
    if (args[0] && typeof args[0] === "object") {
      const [target, toolkitId, toolName, toolArgs] = args;
      return callDeviceTool(ctrl, target, toolkitId, toolName, toolArgs, signal);
    }
    const [toolkitId, toolName, toolArgs] = args;
    if (!primaryTarget) throw new Error("No primary device target configured for device tool call");
    return callDeviceTool(ctrl, primaryTarget, toolkitId, toolName, toolArgs, signal);
  };
}

async function listSuites() {
  const suites = [];
  for (const [id, entry] of Object.entries(SUITE_REGISTRY)) {
    try {
      const suite = await loadSuite(id);
      suites.push({
        id,
        name: suite.name,
        defaultPreset: suite.defaultPreset,
        presets: suite.presets ?? {},
        capabilities: {
          checkEnvironment: typeof suite.checkEnvironment === "function",
          prepareTask: typeof suite.prepareTask === "function",
          installAssets: typeof suite.installAssets === "function",
        },
        targetKind: entry.targetKind,
        available: true,
      });
    } catch (err) {
      suites.push({
        id,
        targetKind: entry.targetKind,
        available: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  console.log(JSON.stringify({ suites }, null, 2));
}

function normalizeAppTransitionList(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    let pkg = null;
    if (typeof item === "string") pkg = item.trim();
    else if (item && typeof item === "object") {
      const candidate = item.to ?? item.to_package ?? item.toPackage ?? item.package ?? item.packageName;
      if (typeof candidate === "string") pkg = candidate.trim();
    }
    if (!pkg) continue;
    if (out[out.length - 1] !== pkg) out.push(pkg);
  }
  return out;
}

/** Extracts normalized `appTransitions` and `distinctAppsVisited` from record, telemetry, execResult, or Skydive summary. */
export function extractTaskAppTransitions(record = {}, fallback = {}) {
  const candidates = [
    record?.appTransitions,
    record?.telemetry?.appTransitions,
    fallback?.telemetry?.appTransitions,
    fallback?.execResult?.appTransitions,
    fallback?.execResult?.telemetry?.appTransitions,
    fallback?.execResult?.stdoutJson?.appTransitions,
    fallback?.execResult?.stdoutJson?.app_transitions,
    fallback?.summary?.appTransitions,
    fallback?.summary?.app_transitions,
    fallback?.execResult?.stdoutJson?.summary?.appTransitions,
    fallback?.execResult?.stdoutJson?.summary?.app_transitions,
  ];
  let appTransitions = null;
  for (const candidate of candidates) {
    const parsed = normalizeAppTransitionList(candidate);
    if (parsed !== null) {
      appTransitions = parsed;
      break;
    }
  }
  const normalized = appTransitions ?? [];
  const explicitDistinct = [
    record?.distinctAppsVisited,
    record?.telemetry?.distinctAppsVisited,
    fallback?.telemetry?.distinctAppsVisited,
    fallback?.execResult?.distinctAppsVisited,
    fallback?.execResult?.telemetry?.distinctAppsVisited,
  ].find((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const distinctAppsVisited =
    normalized.length > 0 ? new Set(normalized).size : explicitDistinct !== undefined ? Math.trunc(explicitDistinct) : 0;
  return { appTransitions: normalized, distinctAppsVisited };
}

/** Builds a compact per-task summary entry for `evals/run.mjs` JSON output. */
export function buildPerTaskSummary(record = {}, fallback = {}) {
  const { appTransitions, distinctAppsVisited } = extractTaskAppTransitions(record, fallback);
  return {
    taskId: record?.taskId ?? null,
    passed: Boolean(record?.passed),
    outcome: record?.outcome ?? null,
    appTransitions,
    distinctAppsVisited,
  };
}

function wrapSuiteToCaptureExec(suite) {
  const captured = new Map();
  const wrapped = {
    ...suite,
    async verifyTask(task, execResult, prepState, context) {
      if (task?.id) captured.set(task.id, { execResult, dataDir: context?.dataDir ?? null });
      return suite.verifyTask(task, execResult, prepState, context);
    },
  };
  return { wrapped, captured };
}

export async function buildTaskSummaries(records, captured = new Map()) {
  const out = [];
  for (const record of Array.isArray(records) ? records : []) {
    const entry = record?.taskId ? captured.get(record.taskId) : null;
    let fallback = entry ? { execResult: entry.execResult } : {};
    const hasInlineTransitions =
      Array.isArray(record?.appTransitions) ||
      Array.isArray(record?.telemetry?.appTransitions) ||
      Array.isArray(entry?.execResult?.appTransitions);
    if (!hasInlineTransitions && entry && (entry.execResult?.sessionJson || entry.execResult?.runId || record?.runId)) {
      try {
        const telemetry = await collectTelemetry({
          dataDir: entry.dataDir ?? undefined,
          runId: record?.runId ?? entry.execResult?.runId ?? undefined,
          execResult: entry.execResult,
        });
        fallback = { ...fallback, telemetry };
      } catch {
        // Leave defaults ([] / 0) when supplemental telemetry lookup fails.
      }
    }
    out.push(buildPerTaskSummary(record, fallback));
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(helpText());
    return 0;
  }
  if (opts.list) {
    await listSuites();
    return 0;
  }
  if (!opts.suite) throw usageError("Missing required option --suite <id>. Use --list to inspect suites.");
  const suite = await loadSuite(opts.suite);
  const entry = SUITE_REGISTRY[opts.suite];
  const preset = opts.preset ?? suite.defaultPreset ?? "curated";
  if (
    suite.presets &&
    typeof suite.presets === "object" &&
    Object.keys(suite.presets).length > 0 &&
    !Object.hasOwn(suite.presets, preset)
  ) {
    throw usageError(
      `Unknown preset '${preset}' for suite '${opts.suite}'. Available presets: ${Object.keys(suite.presets).join(", ")}`,
    );
  }
  const device = opts.device ? parseDevice(opts.device) : null;
  if (!device && !opts.dryRun && !opts.checkEnv) throw usageError("Missing required option --device <pluginId:deviceId>");
  const targets = device ? buildTargets(opts.suite, entry, device) : {};
  const primaryTarget = device ? targets[entry.targetKind] ?? Object.values(targets)[0] : null;
  const cliEntry = resolveCliEntry();
  const listOptions = {
    apps: opts.apps,
    taskIds: opts.taskIds,
    localApks: opts.localApks,
    includeMutations: opts.includeMutations,
    coreUrl: opts.coreUrl,
    dataDir: opts.dataDir,
    cliEntry,
    preset,
  };
  const outDir = opts.outDir
    ? path.resolve(opts.outDir)
    : path.resolve(process.cwd(), "temp_data", "eval-runs", `${opts.suite}-${preset}`);

  const runAbort = new AbortController();
  let interruptedSignal = null;
  const onSignal = (sig) => {
    if (runAbort.signal.aborted) {
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    interruptedSignal = sig;
    console.error(`[eval] Received ${sig}; cleaning up active task before exit (send ${sig} again to force exit)`);
    runAbort.abort(new Error(`Interrupted by ${sig}`));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    if (opts.checkEnv) {
      if (typeof suite.checkEnvironment !== "function") {
        console.log(JSON.stringify({ ok: true, checks: [], detail: "Suite does not implement checkEnvironment" }, null, 2));
        return 0;
      }
      const ctrl = resolveCoreControl({ coreUrl: opts.coreUrl, dataDir: opts.dataDir, cliEntry });
      const callTool = primaryTarget ? makeDeviceToolCaller(ctrl, primaryTarget, runAbort.signal) : undefined;
      const result = await suite.checkEnvironment({
        targets,
        preset,
        options: {
          ...listOptions,
          coreUrl: ctrl.baseUrl,
          dataDir: ctrl.dataDir,
          token: ctrl.token,
          coreControl: ctrl,
          signal: runAbort.signal,
          callDeviceTool: callTool,
          callToolOnTarget: callTool
            ? (target, toolkitId, toolName, args) => callDeviceTool(ctrl, target, toolkitId, toolName, args, runAbort.signal)
            : undefined,
        },
      });
      console.log(JSON.stringify(result ?? { ok: false, checks: [] }, null, 2));
      return result && result.ok === false ? 1 : 0;
    }

    if (opts.installApks) {
      if (typeof suite.installAssets !== "function") {
        throw usageError(`Suite '${opts.suite}' does not implement installAssets (--install-apks).`);
      }
      const ctrl = resolveCoreControl({ coreUrl: opts.coreUrl, dataDir: opts.dataDir, cliEntry });
      const callTool = primaryTarget ? makeDeviceToolCaller(ctrl, primaryTarget, runAbort.signal) : undefined;
      const callToolOnTarget = (target, toolkitId, toolName, args) =>
        callDeviceTool(ctrl, target, toolkitId, toolName, args, runAbort.signal);
      const result = await suite.installAssets({
        targets,
        preset,
        apps: opts.apps,
        localApks: opts.localApks,
        options: {
          ...listOptions,
          coreUrl: ctrl.baseUrl,
          dataDir: ctrl.dataDir,
          token: ctrl.token,
          coreControl: ctrl,
          cliEntry: ctrl.cliEntry,
          signal: runAbort.signal,
          callDeviceTool: callTool,
          callToolOnTarget,
        },
        coreUrl: ctrl.baseUrl,
        dataDir: ctrl.dataDir,
        token: ctrl.token,
        cliEntry: ctrl.cliEntry,
        target: primaryTarget,
        callDeviceTool: callTool,
        callToolOnTarget,
      });
      const payload = result ?? { ok: true };
      console.log(JSON.stringify(payload, null, 2));
      return payload && typeof payload === "object" && payload.ok === false ? 1 : 0;
    }

    const runOptions = {
      preset,
      targets,
      apps: opts.apps.length > 0 ? opts.apps : undefined,
      taskIds: opts.taskIds.length > 0 ? opts.taskIds : undefined,
      localApks: opts.localApks.length > 0 ? opts.localApks : undefined,
      limit: opts.limit,
      includeMutations: opts.includeMutations,
      hostToolsMode: opts.hostTools,
      outDir,
      resume: opts.resume,
      retryFailed: opts.retryFailed,
      coreUrl: opts.coreUrl,
      dataDir: opts.dataDir,
      cliEntry,
      signal: runAbort.signal,
    };

    if (opts.dryRun) {
      const plan = await runSuite(suite, { ...runOptions, dryRun: true, quiet: true });
      console.log(JSON.stringify(plan, null, 2));
      return 0;
    }

    const { wrapped: instrumentedSuite, captured } = wrapSuiteToCaptureExec(suite);
    const result = await runSuite(instrumentedSuite, runOptions);
    const tasks = await buildTaskSummaries(result.records, captured);
    console.log(
      JSON.stringify(
        {
          ok: !runAbort.signal.aborted,
          ...(interruptedSignal ? { interrupted: true, signal: interruptedSignal } : {}),
          suiteId: opts.suite,
          preset,
          outDir: result.outDir,
          total: result.total,
          executed: result.executed,
          skipped: result.skipped,
          officialTrack: result.aggregate?.officialTrack,
          mechanicsTrack: result.aggregate?.mechanicsTrack,
          health: result.aggregate?.health,
          tokens: result.aggregate?.tokens,
          costSummary: result.aggregate?.costSummary,
          redLines: result.aggregate?.redLines,
          tasks,
          detailsPath: result.detailsPath,
          scoresPath: result.scoresPath,
          summaryPath: result.summaryPath,
        },
        null,
        2,
      ),
    );
    return interruptedSignal ? (interruptedSignal === "SIGINT" ? 130 : 143) : 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = typeof err?.exitCode === "number" ? err.exitCode : 1;
    });
}
