/**
 * Subprocess argument, environment, shutdown, and artifact-metadata helpers for the Skydive runner.
 */

import { createHash } from "node:crypto";
import { access, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import treeKill from "tree-kill";
import {
  PARENT_WATCHDOG_ENV,
  type CoreErrorCode,
  type DeviceId,
  type GenerationId,
  type LlmProviderKind,
  type PluginId,
  type RunOutcome,
  type SkydiveDialect,
  type SkydiveRunStatus,
} from "@anyscreendive/protocol";
import type { CoreSkydiveExtensionHooks, SkydiveRunOptions } from "../server/extension-types.ts";
import { sanitizeNoProxyForPython } from "../shared/utils.ts";
import { resolveEffectiveSkydiveMaxWallSec, SKYDIVE_DEFAULT_MAX_WALL_SEC } from "./budget.ts";
import { extractRunForensics, type SkydiveForensicsSummary } from "./forensics-summary.ts";
import {
  parseFailureKind,
  type RunFailureKind,
  type SkydiveProgressUpdate,
  type SkydiveRunCardState,
  type SkydiveStageState,
  type SkydiveVisualCue,
} from "./live-reducer.ts";
import { deriveTotalWallSec, parseAttemptedWriteTools } from "./models.ts";

export const SHUTDOWN_FLUSH_GRACE_MS = 3_500;
export const SOFT_DEADLINE_GRACE_MS = 5_000;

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
  /** True when invoked by Pi so budget clamping reserves Pi final-summary time. */
  readonly piOrchestrated?: boolean;
  /** Original task timeout in seconds when known. */
  readonly taskTimeoutSec?: number | null;
  /** Extra grace beyond `effectiveMaxWallSec` before terminating only the Skydive subprocess. */
  readonly softDeadlineGraceMs?: number;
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
  readonly softTimedOut?: boolean;
  readonly retry?: SkydiveRetryResult;
  readonly card: SkydiveRunCardState;
  readonly forensics?: readonly SkydiveForensicsSummary[];
}

export function computeCmdHash(args: readonly string[]): string {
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
  const resolvedSkydive =
    skydiveDir?.trim() ||
    baseEnv.ANYSCREENDIVE_SKYDIVE_DIR?.trim() ||
    (repoRoot ? path.join(repoRoot, "skydive") : undefined);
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
    piOrchestrated: req.piOrchestrated,
    taskTimeoutSec: req.taskTimeoutSec,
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
  if (req.involvedApps?.length) args.push("--involved-apps", req.involvedApps.join(","));
  if (req.preOpenApp === true) args.push("--pre-open-app");
  else if (req.preOpenApp === false) args.push("--no-pre-open-app");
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

export function buildSkydiveEnv(
  req: Pick<
    SkydiveRunRequest,
    "baseEnv" | "repoRoot" | "skydiveDir" | "ospToken" | "ospCaCertPath" | "llm" | "splitterCacheDir"
  >,
): Record<string, string> {
  const base = req.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of SKYDIVE_BASE_ENV_ALLOWLIST) {
    const val = base[key];
    if (typeof val === "string" && val.length > 0) env[key] = val;
  }
  const safeNoProxy = sanitizeNoProxyForPython(base.NO_PROXY ?? base.no_proxy ?? "");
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
  if (req.ospCaCertPath?.trim()) env.ANYSCREENDIVE_CORE_CA_CERT = req.ospCaCertPath.trim();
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

async function sendSignalToGroup(pid: number, pgid: number | undefined, signal: NodeJS.Signals): Promise<void> {
  if (process.platform !== "win32" && pgid && pgid > 1 && pgid !== process.pid) {
    try {
      process.kill(-pgid, signal);
      return;
    } catch {
      // Fall back to treeKill below.
    }
  }
  await killTreeAsync(pid, signal);
}

export async function stopChildGracefully(opts: {
  pid: number | undefined;
  pgid: number | undefined;
  stdin: NodeJS.WritableStream | null | undefined;
  exitPromise: Promise<unknown>;
  graceMs?: number;
  /** When true (soft deadline), send SIGTERM right away and wait `graceMs` for summary flush before SIGKILL. */
  immediateTerm?: boolean;
}): Promise<void> {
  const graceMs = opts.graceMs ?? SHUTDOWN_FLUSH_GRACE_MS;
  try {
    if (opts.stdin && !("destroyed" in opts.stdin && opts.stdin.destroyed)) opts.stdin.end();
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

  if (opts.immediateTerm) {
    await sendSignalToGroup(opts.pid, opts.pgid, "SIGTERM");
    if (await waitExit(graceMs)) return;
    await sendSignalToGroup(opts.pid, opts.pgid, "SIGKILL");
    await waitExit(800);
    return;
  }

  if (await waitExit(graceMs)) return;
  await sendSignalToGroup(opts.pid, opts.pgid, "SIGTERM");
  if (await waitExit(800)) return;
  await sendSignalToGroup(opts.pid, opts.pgid, "SIGKILL");
}

export async function readSummaryMetadata(runDir: string): Promise<{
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

export async function hasNonEmptyFile(filePath: string, minBytes = 1024): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size >= minBytes;
  } catch {
    return false;
  }
}

const MP4_BOX_TYPE_RE = /^[\x20-\x7e]{4}$/;
const MP4_LEADING_BOXES = new Set(["ftyp", "wide", "free"]);
const MP4_MAX_TOP_LEVEL_BOXES = 10_000;

/**
 * Validates that an MP4 file contains both a valid `ftyp` and `moov` top-level box
 * by reading only bounded box headers (handles 64-bit `largesize` boxes without loading `mdat`).
 */
export async function hasValidMp4MoovBox(filePath: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(filePath, "r");
    const info = await fh.stat();
    if (!info.isFile() || info.size < 32) return false;
    const fileSize = BigInt(info.size);
    const header = Buffer.allocUnsafe(16);
    let offset = 0n;
    let hasFtyp = false;
    let hasMoov = false;
    for (let i = 0; i < MP4_MAX_TOP_LEVEL_BOXES && offset < fileSize; i += 1) {
      if (offset + 8n > fileSize) return false;
      const toRead = offset + 16n <= fileSize ? 16 : 8;
      const { bytesRead } = await fh.read(header, 0, toRead, Number(offset));
      if (bytesRead < 8) return false;
      const size32 = header.readUInt32BE(0);
      const boxType = header.toString("ascii", 4, 8);
      if (!MP4_BOX_TYPE_RE.test(boxType)) return false;
      if (offset === 0n && !MP4_LEADING_BOXES.has(boxType)) return false;
      let boxSize: bigint;
      if (size32 === 0) {
        boxSize = fileSize - offset;
      } else if (size32 === 1) {
        if (bytesRead < 16) return false;
        boxSize = header.readBigUInt64BE(8);
        if (boxSize < 16n) return false;
      } else if (size32 >= 8) {
        boxSize = BigInt(size32);
      } else {
        return false;
      }
      if (offset + boxSize > fileSize) return false;
      if (boxType === "ftyp") {
        if (boxSize < 16n) return false;
        hasFtyp = true;
      } else if (boxType === "moov") {
        if (boxSize < 16n) return false;
        hasMoov = true;
      }
      offset += boxSize;
    }
    return hasFtyp && hasMoov;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export function extractSummaryErrorText(summary: Record<string, unknown> | null): string | null {
  if (!summary) return null;
  const meta =
    summary.meta && typeof summary.meta === "object" && !Array.isArray(summary.meta)
      ? (summary.meta as Record<string, unknown>)
      : {};
  for (const value of [
    summary.fatal_error,
    summary.fatalError,
    summary.error,
    meta.fatal_error,
    meta.fatalError,
    meta.error,
  ]) {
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
