/**
 * Skydive Python subprocess runner (`skydive/.venv/bin/python -m skydive_ext`, fallback `python3`).
 * Enforces `stdio[0]="pipe"` + `ANYSCREENDIVE_PARENT_WATCHDOG=1`, Python-safe `NO_PROXY` (`[::1]`),
 * disk space gate (`DISK_LOW`), child-registry registration, bounded <=3.5s shutdown flush,
 * and post-run quota eviction (keeping active run directories untouched).
 */

import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import treeKill from "tree-kill";
import {
  CORE_ERROR_CODES,
  PARENT_WATCHDOG_ENV,
  type CoreErrorCode,
  type DeviceId,
  type GenerationId,
  type LlmProviderKind,
  type PluginId,
  type RunCard,
  type RunOutcome,
  type SkydiveDialect,
  type SkydiveRunStatus,
} from "@anyscreendive/protocol";
import type { CoreSkydiveExtensionHooks, SkydiveRunOptions } from "../server/extension-types.ts";
import { sanitizeNoProxyForPython } from "../shared/utils.ts";
import { resolveEffectiveSkydiveMaxWallSec, SKYDIVE_DEFAULT_MAX_WALL_SEC } from "./budget.ts";
import { EventsJsonlTailer } from "./events-tail.ts";
import { extractRunForensics, type SkydiveForensicsSummary } from "./forensics-summary.ts";
import { assertWriteRetryAllowed, getReviewingRunDirs, recordSkydiveReview, resolveReviewRun } from "./run-review.ts";
import {
  applySkydiveEvent,
  applySkydiveSummarySnapshot,
  countInconclusiveStages,
  createInitialRunCard,
  deriveFailureKind,
  isRunStatusTerminal,
  parseFailureKind,
  resolveRunStatus,
  runStatusLabel,
  runStatusOutcome,
  type RunFailureKind,
  type SkydiveProgressUpdate,
  type SkydiveRunCardState,
  type SkydiveStageState,
  type SkydiveVisualCue,
} from "./live-reducer.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto } from "./run-card-loader.ts";
import { deriveTotalWallSec, parseAttemptedWriteTools } from "./models.ts";
import {
  checkDiskSpace,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RUNS,
  DEFAULT_MIN_FREE_BYTES,
  evictOldRuns,
} from "./report-history.ts";
import { rewriteRunCardUrls } from "./run-card-loader.ts";

export const SHUTDOWN_FLUSH_GRACE_MS = 3_500;

export interface SkydiveChildRegistration {
  readonly kind: "skydive";
  readonly pid: number;
  readonly pgid?: number;
  readonly startToken: string;
  readonly cmdHash: string;
}

export interface SkydiveChildRegistryHook {
  register(entry: SkydiveChildRegistration): Promise<void> | void;
  unregister(pid: number): Promise<void> | void;
  probeStartToken?(pid: number): Promise<string>;
}

export interface SkydiveLlmConfig {
  readonly provider?: LlmProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string | null;
  readonly dialect?: SkydiveDialect;
  readonly statefulKvCache?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly strongBaseUrl?: string;
  readonly strongModel?: string;
  readonly strongApiKey?: string | null;
}

export interface SkydiveRunRequest extends SkydiveRunOptions {
  readonly runId?: string;
  readonly prompt: string;
  readonly runsDir: string;
  readonly splitterCacheDir?: string;
  readonly repoRoot?: string;
  readonly skydiveDir?: string;
  readonly pythonPath?: string;
  readonly ospBaseUrl: string;
  readonly ospToken?: string;
  readonly ospCaCertPath?: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly targetGeneration?: GenerationId;
  readonly cookiesFile?: string;
  readonly headersFile?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly httpMockFiles?: readonly string[];
  readonly resolveLaunch?: CoreSkydiveExtensionHooks["resolveLaunch"];
  readonly maxWallSec?: number;
  readonly deadlineMs?: number;
  readonly maxSteps?: number;
  readonly hasWriteAction?: boolean;
  readonly noSidecarAudit?: boolean;
  readonly saveVideo?: boolean;
  readonly llm: SkydiveLlmConfig;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly minFreeBytes?: number;
  readonly maxRuns?: number;
  readonly maxBytes?: number;
  readonly activeDirs?: ReadonlySet<string>;
  readonly childRegistry?: SkydiveChildRegistryHook;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly onCardUpdate?: (card: SkydiveRunCardState) => void;
  readonly onProgress?: (update: SkydiveProgressUpdate) => void;
  readonly onVisualCue?: (cue: SkydiveVisualCue) => void;
  readonly getStreamDimensions?: () => { width: number; height: number } | null;
}

export interface SkydiveRetryResult {
  readonly retryRunId: string;
  readonly retryOutcome: RunOutcome;
  readonly retryStatus: SkydiveRunStatus;
  readonly retryFailureKind: RunFailureKind | null;
  readonly retryStagesPassed: number;
  readonly retryTotalStages: number;
  readonly retryInconclusiveCount: number;
  readonly retryWallSec: number;
  readonly retryTotalWallSec: number | null;
  readonly retryError: string | null;
  readonly retryRunDirectoryPath: string;
  readonly retryStages: readonly SkydiveStageState[];
}

export interface SkydiveRunResult {
  readonly ok: boolean;
  readonly errorCode?: CoreErrorCode;
  readonly runId: string;
  readonly status: SkydiveRunStatus;
  readonly outcome: RunOutcome;
  readonly failureKind: RunFailureKind | null;
  readonly inconclusiveCount: number;
  readonly hasWriteAction: boolean;
  readonly attemptedWriteTools: readonly string[];
  readonly stagesPassed: number;
  readonly totalStages: number;
  readonly wallSec: number;
  readonly totalWallSec: number | null;
  readonly exitCode: number | null;
  readonly error: string | null;
  readonly runDirectoryPath: string;
  readonly hasVideo: boolean;
  readonly effectiveMaxWallSec?: number | null;
  readonly retry?: SkydiveRetryResult;
  readonly card: SkydiveRunCardState;
  readonly forensics?: readonly SkydiveForensicsSummary[];
}

const activeRunDirs = new Set<string>();

export function getActiveRunIds(): ReadonlySet<string> {
  return new Set([...activeRunDirs].map((dir) => path.basename(dir)));
}

function computeCmdHash(args: readonly string[]): string {
  return createHash("sha256").update(args.join(" "), "utf8").digest("hex").slice(0, 16);
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const SKYDIVE_BASE_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SystemDrive",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
] as const;

export function resolveSkydiveDir(req: Pick<SkydiveRunRequest, "skydiveDir" | "repoRoot" | "baseEnv">): string | undefined {
  const base = req.baseEnv ?? process.env;
  const fromOpt = req.skydiveDir?.trim() || base.ANYSCREENDIVE_SKYDIVE_DIR?.trim();
  if (fromOpt) return path.resolve(fromOpt);
  if (req.repoRoot) return path.join(req.repoRoot, "skydive");
  return undefined;
}

export async function resolveSkydivePython(
  explicitPath?: string,
  repoRoot?: string,
  platform: NodeJS.Platform = process.platform,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  skydiveDir?: string,
): Promise<string> {
  if (explicitPath?.trim()) return explicitPath.trim();
  const envPy = baseEnv.ANYSCREENDIVE_PYTHON_BIN?.trim();
  if (envPy) return envPy;
  const resolvedSkydive = skydiveDir?.trim() || baseEnv.ANYSCREENDIVE_SKYDIVE_DIR?.trim() || (repoRoot ? path.join(repoRoot, "skydive") : undefined);
  if (resolvedSkydive) {
    const venvPython =
      platform === "win32"
        ? path.join(resolvedSkydive, ".venv", "Scripts", "python.exe")
        : path.join(resolvedSkydive, ".venv", "bin", "python");
    if (await isExecutable(venvPython)) return venvPython;
  }
  return platform === "win32" ? "python" : "python3";
}

export function buildSkydiveCliArgs(
  req: SkydiveRunRequest,
  goalFile: string,
  runId: string,
  nowMs: number = Date.now(),
): string[] {
  const budget = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: req.maxWallSec,
    deadlineMs: req.deadlineMs,
    nowMs,
  });
  // Defense-in-depth: Python argparse `--max-wall-sec` is `type=int` and rejects fractional seconds.
  const maxWallSec = Math.max(1, Math.floor(budget.effectiveMaxWallSec ?? SKYDIVE_DEFAULT_MAX_WALL_SEC));
  const args = [
    "-m",
    "skydive_ext",
    "run",
    "--platform",
    req.platform,
    "--osp-url",
    req.ospBaseUrl,
    "--plugin-id",
    req.pluginId,
    "--device-id",
    req.deviceId,
    "--goal-file",
    goalFile,
    "--runs-dir",
    req.runsDir,
    "--run-id",
    runId,
    "--max-wall-sec",
    String(maxWallSec),
    "--max-steps",
    String(req.maxSteps ?? 25),
    "--dialect",
    req.llm.dialect ?? "deepseek",
    "--base-url",
    req.llm.baseUrl,
    "--model",
    req.llm.model,
  ];
  if (req.ospToken) args.push("--core-token-env", "ANYSCREENDIVE_CORE_TOKEN");
  if (req.llm.provider) args.push("--provider", req.llm.provider);
  if (req.splitterCacheDir) args.push("--splitter-cache-dir", req.splitterCacheDir);
  if (req.llm.apiKey?.trim()) args.push("--api-key-env", "ANYSCREENDIVE_LLM_API_KEY");
  if (req.saveVideo !== false) args.push("--save-video");
  if (req.hasWriteAction) args.push("--has-write-action");
  if (req.noSidecarAudit) args.push("--no-audit");
  if (req.url) args.push("--url", req.url);
  if (req.viewport) args.push("--viewport", req.viewport);
  if (req.targetPackage) args.push("--package", req.targetPackage);
  if (req.appMode) args.push("--app-mode", req.appMode);
  for (const name of req.completedSetupTools ?? []) args.push("--completed-setup-tool", name);
  for (const index of req.retryStageIndices ?? []) args.push("--retry-stage", String(index));
  if (req.retryOfRunId) args.push("--retry-of-run-id", req.retryOfRunId);
  if (req.allowWriteRetry) args.push("--allow-write-retry");
  if (req.llm.statefulKvCache === true) args.push("--stateful-kv");
  if (req.cookiesFile?.trim()) args.push("--cookies-file", req.cookiesFile.trim());
  if (req.headersFile?.trim()) args.push("--headers-file", req.headersFile.trim());
  if (req.headers) {
    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      const key = rawKey.trim();
      if (key) args.push("--header", `${key}: ${rawVal}`);
    }
  }
  for (const m of req.httpMockFiles ?? []) {
    if (m.trim()) args.push("--http-mock", m.trim());
  }
  if (typeof req.targetGeneration === "number" && Number.isInteger(req.targetGeneration) && req.targetGeneration > 0) {
    args.push("--target-generation", String(req.targetGeneration));
  }
  return args;
}

export function buildSkydiveEnv(req: Pick<SkydiveRunRequest, "baseEnv" | "repoRoot" | "skydiveDir" |
  "ospToken" | "ospCaCertPath" | "llm" | "splitterCacheDir">): Record<string, string> {
  const base = req.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of SKYDIVE_BASE_ENV_ALLOWLIST) {
    const val = base[key];
    if (typeof val === "string" && val.length > 0) env[key] = val;
  }
  const existingNoProxy = base.NO_PROXY ?? base.no_proxy ?? "";
  const safeNoProxy = sanitizeNoProxyForPython(existingNoProxy);
  env.NO_PROXY = safeNoProxy;
  env.no_proxy = safeNoProxy;
  env[PARENT_WATCHDOG_ENV] = "1";
  env.PYTHONUTF8 = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  const skydiveDir = resolveSkydiveDir(req);
  if (skydiveDir) {
    const upstreamSrc = path.join(skydiveDir, "upstream", "src");
    const prevPyPath = base.PYTHONPATH?.trim();
    env.PYTHONPATH = [skydiveDir, upstreamSrc, ...(prevPyPath ? [prevPyPath] : [])].join(path.delimiter);
  }
  if (req.ospToken) {
    env.ANYSCREENDIVE_OSP_TOKEN = req.ospToken;
    env.ANYSCREENDIVE_CORE_TOKEN = req.ospToken;
  }
  if (req.ospCaCertPath?.trim()) {
    env.ANYSCREENDIVE_CORE_CA_CERT = req.ospCaCertPath.trim();
  }
  if (req.llm.apiKey?.trim()) env.ANYSCREENDIVE_LLM_API_KEY = req.llm.apiKey.trim();
  if (req.llm.provider) env.ANYSCREENDIVE_LLM_PROVIDER = req.llm.provider;
  if (req.splitterCacheDir) env.ANYSCREENDIVE_SPLITTER_CACHE_DIR = req.splitterCacheDir;
  if (req.llm.headers && Object.keys(req.llm.headers).length > 0) {
    env.ANYSCREENDIVE_LLM_HEADERS_JSON = JSON.stringify(req.llm.headers);
  }
  if (req.llm.strongBaseUrl) env.SKYDIVE_STRONG_BASE_URL = req.llm.strongBaseUrl;
  if (req.llm.strongModel) env.SKYDIVE_STRONG_MODEL = req.llm.strongModel;
  if (req.llm.strongApiKey) env.SKYDIVE_STRONG_API_KEY = req.llm.strongApiKey;
  return env;
}

function killTreeAsync(pid: number, signal: NodeJS.Signals): Promise<void> {
  return new Promise((resolve) => {
    treeKill(pid, signal, () => resolve());
  });
}

async function stopChildGracefully(opts: {
  pid: number | undefined;
  pgid: number | undefined;
  stdin: NodeJS.WritableStream | null | undefined;
  exitPromise: Promise<unknown>;
  graceMs?: number;
}): Promise<void> {
  const graceMs = opts.graceMs ?? SHUTDOWN_FLUSH_GRACE_MS;
  try {
    if (opts.stdin && !("destroyed" in opts.stdin && opts.stdin.destroyed)) {
      opts.stdin.end();
    }
  } catch {
    // ignore broken pipe
  }
  if (!opts.pid || opts.pid <= 1) return;

  const waitExit = async (ms: number): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        opts.exitPromise.then(() => true, () => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (await waitExit(graceMs)) return;

  if (process.platform !== "win32" && opts.pgid && opts.pgid > 1 && opts.pgid !== process.pid) {
    try {
      process.kill(-opts.pgid, "SIGTERM");
    } catch {
      await killTreeAsync(opts.pid, "SIGTERM");
    }
  } else {
    await killTreeAsync(opts.pid, "SIGTERM");
  }
  if (await waitExit(800)) return;

  if (process.platform !== "win32" && opts.pgid && opts.pgid > 1 && opts.pgid !== process.pid) {
    try {
      process.kill(-opts.pgid, "SIGKILL");
    } catch {
      await killTreeAsync(opts.pid, "SIGKILL");
    }
  } else {
    await killTreeAsync(opts.pid, "SIGKILL");
  }
}

async function readSummaryMetadata(runDir: string): Promise<{
  outcome: string | null;
  hasWriteAction: boolean;
  failureKind: RunFailureKind | null;
  attemptedWriteTools: string[];
  totalWallSec: number | null;
  inconclusiveCount: number | null;
  wallSec: number | null;
  recordingPath: string | null;
  summary: Record<string, unknown> | null;
  forensics: SkydiveForensicsSummary[];
}> {
  try {
    const raw = await readFile(path.join(runDir, "summary.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const meta = (parsed.meta && typeof parsed.meta === "object" && !Array.isArray(parsed.meta)
      ? parsed.meta
      : {}) as Record<string, unknown>;
    const wallSec =
      typeof parsed.wall_sec === "number"
        ? parsed.wall_sec
        : typeof parsed.wall_ms === "number"
          ? parsed.wall_ms / 1000
          : null;
    const recordingPath =
      typeof parsed.recording_path === "string" && parsed.recording_path.trim()
        ? parsed.recording_path.trim()
        : null;
    return {
      outcome: typeof parsed.outcome === "string" ? parsed.outcome : null,
      hasWriteAction: parsed.has_write_action === true || parsed.hasWriteAction === true,
      failureKind: parseFailureKind(
        parsed.failure_kind ?? parsed.failureKind ?? meta.failure_kind ?? meta.failureKind,
      ),
      attemptedWriteTools: parseAttemptedWriteTools(
        parsed.attempted_write_tools ??
          parsed.attemptedWriteTools ??
          meta.attempted_write_tools ??
          meta.attemptedWriteTools,
      ),
      totalWallSec: deriveTotalWallSec(parsed, meta, parsed, meta),
      inconclusiveCount:
        typeof parsed.inconclusive_count === "number" ? Math.trunc(parsed.inconclusive_count) : null,
      wallSec,
      recordingPath,
      summary: parsed,
      forensics: extractRunForensics(parsed, runDir),
    };
  } catch {
    return {
      outcome: null,
      hasWriteAction: false,
      failureKind: null,
      attemptedWriteTools: [],
      totalWallSec: null,
      inconclusiveCount: null,
      wallSec: null,
      recordingPath: null,
      summary: null,
      forensics: [],
    };
  }
}

async function hasNonEmptyFile(filePath: string, minBytes = 1024): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size >= minBytes;
  } catch {
    return false;
  }
}

function extractSummaryErrorText(summary: Record<string, unknown> | null): string | null {
  if (!summary) return null;
  const meta =
    summary.meta && typeof summary.meta === "object" && !Array.isArray(summary.meta)
      ? (summary.meta as Record<string, unknown>)
      : {};
  for (const value of [summary.fatal_error, summary.fatalError, summary.error, meta.fatal_error, meta.fatalError, meta.error]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (Array.isArray(summary.stages)) {
    for (const rawStage of summary.stages) {
      if (!rawStage || typeof rawStage !== "object" || Array.isArray(rawStage)) continue;
      const rec = rawStage as Record<string, unknown>;
      for (const value of [rec.error, rec.fatal_error, rec.fatalError]) {
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  }
  return null;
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
    ...(retryResult ? { retry: retryResult } : {}),
    card,
    forensics,
  });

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

  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const diskCheck = await checkDiskSpace(runDir, req.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES);
  if (!diskCheck.ok) {
    card.status = "failed";
    card.statusLabel = runStatusLabel("failed");
    card.isTerminal = true;
    card.failureKind = "execution_error";
    card.errorText = `Insufficient disk space (${diskCheck.freeBytes} bytes free)`;
    card.wallSec = 0;
    req.onCardUpdate?.(card);
    return buildResult(null, CORE_ERROR_CODES.DISK_LOW);
  }

  activeRunDirs.add(runDir);
  let childPid: number | undefined;
  let tailer: EventsJsonlTailer | null = null;
  let stopPromise: Promise<void> | null = null;
  let aborted = false;
  const stderrChunks: string[] = [];
  const stdoutChunks: string[] = [];

  try {
    if (req.retryOfRunId || req.appendToRunId) {
      const id = req.retryOfRunId ?? req.appendToRunId!;
      if (id === runId || activeRunDirs.has(path.resolve(req.runsDir, id))) throw new Error("Parent run is still active");
    }
    if (req.retryOfRunId) await assertWriteRetryAllowed(req.runsDir, req.retryOfRunId, req.allowWriteRetry);
    if (req.appendToRunId) await resolveReviewRun(req.runsDir, req.appendToRunId);
    const goalFile = path.join(runDir, "goal.txt");
    await writeFile(goalFile, [req.prependContext?.trim(), req.prompt].filter(Boolean).join("\n\n"), { encoding: "utf8", mode: 0o600 });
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
    const env: Record<string, string> = {
      ...defaultEnv,
      ...(launchOverride?.env ?? {}),
    };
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

    if (req.signal?.aborted) triggerStop();
    else req.signal?.addEventListener("abort", triggerStop, { once: true });

    tailer.start();
    req.onCardUpdate?.(card);

    const exitResult = await subprocess;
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
    if (meta.summary) {
      applySkydiveSummarySnapshot(card, meta.summary);
    }

    if (aborted && card.status !== "passed") {
      card.status = "interrupted";
      card.errorText ||= "Run interrupted by abort signal";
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
    card.hasVideo = isInsideRun ? await hasNonEmptyFile(resolvedVideo, 1024) : false;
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
    if (parentId && !aborted && await hasNonEmptyFile(path.join(runDir, "summary.json"), 1)) {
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
    card.status = "failed";
    card.statusLabel = runStatusLabel("failed");
    card.isTerminal = true;
    card.failureKind = card.failureKind ?? "execution_error";
    card.errorText = err instanceof Error ? err.message : String(err);
    card.wallSec = Math.max(0, (Date.now() - startedAtMs) / 1000);
    card.inconclusiveCount = countInconclusiveStages(card);
    req.onCardUpdate?.(card);
    return buildResult(null);
  } finally {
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
