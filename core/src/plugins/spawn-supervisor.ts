import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";
import { execa, type ResultPromise } from "execa";
import PQueue from "p-queue";
import treeKill from "tree-kill";
import {
  OSP_TOKEN_ENV,
  PARENT_WATCHDOG_ENV,
  SpawnReadyLineSchema,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type HostResumeEvent,
  type LoadedPluginStatus,
  type OspCallOptions,
  type OspImportProfilesResponse,
  type OspListProfilesResponse,
  type OspLiveViewEndpoint,
  type OspManifest,
  type OspProfileImportInput,
  type OspResolveLiveViewOptions,
  type OspUpdateProfileRequest,
  type OspUpdateProfileResponse,
  type OspStreamSession,
  type OspStreamSink,
  type PluginId,
  type ScreenshotOptions,
  type SpawnProviderManifest,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import { type CoreLogger } from "../shared/utils.ts";
import { buildLoopbackSafeEnv } from "../llm/stream-fetch.ts";
import { HttpOspPluginAdapter } from "./http-provider-adapter.ts";
import {
  DEVICE_NOT_READY_ERROR_CODE,
  OspHttpError,
  type DeviceDriverPort,
  type PluginLifecycleHooks,
} from "./types.ts";

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const CRASH_WINDOW_MS = 5 * 60 * 1000;
const CRASH_MAX_COUNT = 5;
const STABLE_RESET_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 3_000;
const READY_LINE_MAX_BYTES = 64 * 1024;

const BASE_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "WINDIR",
  "SystemDrive",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "XDG_RUNTIME_DIR",
] as const;

type SupervisorState =
  | { readonly phase: "stopped"; readonly lastError?: string }
  | { readonly phase: "starting"; readonly child: ResultPromise }
  | {
      readonly phase: "ready";
      readonly child: ResultPromise;
      readonly adapter: HttpOspPluginAdapter;
      readonly stableTimer: ReturnType<typeof setTimeout>;
    }
  | {
      readonly phase: "restarting";
      readonly restartTimer: ReturnType<typeof setTimeout>;
      readonly lastError: string;
    }
  | { readonly phase: "failed"; readonly lastError: string };

export async function resolveContainedPluginPath(
  pluginDir: string,
  relativeOrPath: string,
): Promise<string> {
  const rootReal = await realpath(pluginDir);
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const candidate = path.resolve(pluginDir, relativeOrPath);
  const targetReal = await realpath(candidate);
  if (targetReal !== rootReal && !targetReal.startsWith(prefix)) {
    throw new Error(`Untrusted plugin path '${relativeOrPath}' escapes plugin directory '${pluginDir}'`);
  }
  return targetReal;
}

export async function verifyTrustedPluginPath(
  pluginDir: string,
  manifestFile: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === "win32") return;
  const uid = process.getuid?.();
  for (const target of [pluginDir, manifestFile]) {
    const info = await stat(target);
    if (uid !== undefined && info.uid !== uid) {
      throw new Error(`Untrusted plugin path '${target}': owner uid ${info.uid} != ${uid}`);
    }
    if ((info.mode & 0o022) !== 0) {
      throw new Error(`Untrusted plugin path '${target}': group- or world-writable permissions`);
    }
  }
}

class RotatingLogWriter {
  private readonly filePath: string;
  private readonly queue = new PQueue({ concurrency: 1 });
  private stream: WriteStream | null = null;
  private bytes = 0;
  private closed = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async open(): Promise<void> {
    this.closed = false;
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      this.bytes = (await stat(this.filePath)).size;
    } catch {
      this.bytes = 0;
    }
    this.stream = createWriteStream(this.filePath, { flags: "a", mode: 0o600 });
  }

  write(chunk: Uint8Array | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    void this.queue.add(async () => {
      if (this.closed || !this.stream) return;
      if (this.bytes + buf.byteLength > LOG_MAX_BYTES) {
        await this.rotate();
      }
      if (this.closed || !this.stream) return;
      this.bytes += buf.byteLength;
      this.stream.write(buf);
    });
  }

  private async rotate(): Promise<void> {
    const oldStream = this.stream;
    this.stream = null;
    this.bytes = 0;
    if (oldStream) {
      await new Promise<void>((resolve) => oldStream.end(() => resolve()));
    }
    await rename(`${this.filePath}.1`, `${this.filePath}.2`).catch(() => {});
    await rename(this.filePath, `${this.filePath}.1`).catch(() => {});
    if (!this.closed) {
      this.stream = createWriteStream(this.filePath, { flags: "w", mode: 0o600 });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue.onIdle();
    const oldStream = this.stream;
    this.stream = null;
    if (oldStream) {
      await new Promise<void>((resolve) => oldStream.end(() => resolve()));
    }
  }
}

function buildSanitizedChildEnv(
  manifest: SpawnProviderManifest,
  ospToken: string,
  extra: { dataDir?: string; configDir?: string },
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    const val = hostEnv[key];
    if (val !== undefined) out[key] = val;
  }
  for (const key of manifest.envPassthrough ?? []) {
    const val = hostEnv[key];
    if (val !== undefined) out[key] = val;
  }
  Object.assign(out, buildLoopbackSafeEnv(hostEnv, "python"));
  out[OSP_TOKEN_ENV] = ospToken;
  out[PARENT_WATCHDOG_ENV] = "1";
  out.ANYSCREENDIVE_PLUGIN_ID = manifest.id;
  if (extra.dataDir) out.ANYSCREENDIVE_PLUGIN_DATA_DIR = extra.dataDir;
  if (extra.configDir) out.ANYSCREENDIVE_CONFIG_DIR = extra.configDir;
  out.PYTHONUNBUFFERED = "1";
  return out;
}

async function resolveSpawnInvocation(
  manifest: SpawnProviderManifest,
  pluginDir: string,
): Promise<{ command: string; args: string[] }> {
  const targetPath = await resolveContainedPluginPath(pluginDir, manifest.command);
  if (process.platform !== "win32") {
    const info = await stat(targetPath);
    if ((info.mode & 0o022) !== 0) {
      throw new Error(`Untrusted plugin binary '${targetPath}': group- or world-writable permissions`);
    }
  }
  const extraArgs = manifest.args ?? [];
  const runtime = manifest.runtime ?? "binary";
  if (runtime === "node") {
    return { command: process.execPath, args: [targetPath, ...extraArgs] };
  }
  if (runtime === "python") {
    const pyBin =
      process.env.ANYSCREENDIVE_PYTHON_BIN?.trim() ||
      (process.platform === "win32" ? "python" : "python3");
    return { command: pyBin, args: [targetPath, ...extraArgs] };
  }
  if (process.platform === "win32" && !targetPath.toLowerCase().endsWith(".exe")) {
    throw new Error(`spawn-provider command on Windows must be .exe: ${manifest.command}`);
  }
  return { command: targetPath, args: extraArgs };
}

function killProcessTree(pid: number, signal: NodeJS.Signals): Promise<void> {
  return new Promise((resolve) => {
    treeKill(pid, signal, () => resolve());
  });
}

function phaseToPluginStatus(phase: SupervisorState["phase"]): LoadedPluginStatus {
  switch (phase) {
    case "ready":
      return "healthy";
    case "starting":
    case "restarting":
      return "degraded";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
}

export interface SpawnSupervisorOptions {
  readonly manifest: SpawnProviderManifest;
  readonly pluginDir: string;
  readonly manifestFile: string;
  readonly logFile: string;
  readonly dataDir?: string;
  readonly configDir?: string;
  readonly logger: CoreLogger;
  readonly hooks?: PluginLifecycleHooks;
}

/**
 * Supervises a trusted `spawn-provider` child and implements `DeviceDriverPort`
 * directly so callers always route through the latest active port/token adapter
 * after crash-restarts without leaking prior `undici.Agent` instances.
 */
export class SpawnSupervisor implements DeviceDriverPort {
  readonly pluginId: PluginId;
  readonly providerKind = "spawn-provider" as const;
  readonly isLoopback = true;

  private readonly opts: SpawnSupervisorOptions;
  private readonly logWriter: RotatingLogWriter;
  private state: SupervisorState = { phase: "stopped" };
  private crashTimestamps: number[] = [];
  private hadReadyOnce = false;

  constructor(opts: SpawnSupervisorOptions) {
    this.opts = opts;
    this.pluginId = opts.manifest.id;
    this.logWriter = new RotatingLogWriter(opts.logFile);
  }

  getStatus(): { status: LoadedPluginStatus; lastError?: string } {
    const lastError =
      this.state.phase === "restarting" || this.state.phase === "failed" || this.state.phase === "stopped"
        ? this.state.lastError
        : undefined;
    return { status: phaseToPluginStatus(this.state.phase), lastError };
  }

  getAdapter(): HttpOspPluginAdapter | null {
    return this.state.phase === "ready" ? this.state.adapter : null;
  }

  private transition(next: SupervisorState): void {
    this.state = next;
    const { status, lastError } = this.getStatus();
    this.opts.hooks?.onPluginStatusChanged?.(this.pluginId, status, lastError);
  }

  private requireAdapter(): HttpOspPluginAdapter {
    if (this.state.phase === "ready") return this.state.adapter;
    throw new OspHttpError({
      status: 503,
      errorCode: DEVICE_NOT_READY_ERROR_CODE,
      message: `spawn-provider '${this.pluginId}' is not ready (phase=${this.state.phase})`,
    });
  }

  async start(): Promise<void> {
    if (this.state.phase === "ready" || this.state.phase === "starting") return;
    await verifyTrustedPluginPath(this.opts.pluginDir, this.opts.manifestFile);
    await this.logWriter.open();
    await this.spawnAndHandshake();
  }

  // DeviceDriverPort forwarding to the currently active HttpOspPluginAdapter
  async getManifest(options?: OspCallOptions): Promise<OspManifest> {
    return this.requireAdapter().getManifest(options);
  }
  async listDevices(options?: OspCallOptions): Promise<DeviceDTO[]> {
    return this.requireAdapter().listDevices(options);
  }
  async lease(deviceId: DeviceId, req: DeviceLeaseRequest, options?: OspCallOptions): Promise<DeviceLeaseResponse> {
    return this.requireAdapter().lease(deviceId, req, options);
  }
  async releaseLease(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    return this.requireAdapter().releaseLease(deviceId, options);
  }
  async screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse> {
    return this.requireAdapter().screenshot(deviceId, options);
  }
  async createDevice(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO> {
    return this.requireAdapter().createDevice(config, options);
  }
  async deleteDevice(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    return this.requireAdapter().deleteDevice(deviceId, options);
  }
  async listProfiles(options?: OspCallOptions): Promise<OspListProfilesResponse> {
    return this.requireAdapter().listProfiles(options);
  }
  async importProfiles(
    profiles: readonly OspProfileImportInput[],
    options?: OspCallOptions,
  ): Promise<OspImportProfilesResponse> {
    return this.requireAdapter().importProfiles(profiles, options);
  }
  async deleteProfile(profileId: string, options?: OspCallOptions): Promise<void> {
    return this.requireAdapter().deleteProfile(profileId, options);
  }
  async updateProfile(
    profileId: string,
    patch: OspUpdateProfileRequest,
    options?: OspCallOptions,
  ): Promise<OspUpdateProfileResponse> {
    return this.requireAdapter().updateProfile(profileId, patch, options);
  }
  async sendInput(
    deviceId: DeviceId,
    events: DeviceInputEvent[],
    expectedGeneration?: GenerationId,
    options?: OspCallOptions,
  ): Promise<DeviceInputResponse> {
    return this.requireAdapter().sendInput(deviceId, events, expectedGeneration, options);
  }
  async listTools(deviceId: DeviceId, options?: OspCallOptions): Promise<ToolkitSpec[]> {
    return this.requireAdapter().listTools(deviceId, options);
  }
  async callTool(
    deviceId: DeviceId,
    toolkitId: string,
    toolName: string,
    req: ToolCallRequest,
    options?: OspCallOptions,
  ): Promise<ToolCallResponse> {
    return this.requireAdapter().callTool(deviceId, toolkitId, toolName, req, options);
  }
  async openStream(deviceId: DeviceId, sink: OspStreamSink, options?: OspCallOptions): Promise<OspStreamSession> {
    return this.requireAdapter().openStream(deviceId, sink, options);
  }
  async resolveLiveView(
    deviceId: DeviceId,
    options?: OspResolveLiveViewOptions,
  ): Promise<OspLiveViewEndpoint | null> {
    return this.requireAdapter().resolveLiveView(deviceId, options);
  }
  async notifyHostResume(ev: HostResumeEvent): Promise<void> {
    if (this.state.phase === "ready") {
      await this.state.adapter.notifyHostResume(ev);
    }
  }

  private async spawnAndHandshake(isRestartAttempt = false): Promise<void> {
    const { manifest, pluginDir, logger, hooks } = this.opts;
    if (this.state.phase === "ready") {
      clearTimeout(this.state.stableTimer);
      await this.state.adapter
        .stop({ closeSinks: false, reconnectingMessage: `spawn-provider '${manifest.id}' restarting` })
        .catch(() => {});
    }

    const { command, args } = await resolveSpawnInvocation(manifest, pluginDir);
    if (this.opts.dataDir) {
      await mkdir(this.opts.dataDir, { recursive: true, mode: 0o700 });
    }
    const token = randomBytes(32).toString("hex");
    const env = buildSanitizedChildEnv(manifest, token, {
      dataDir: this.opts.dataDir,
      configDir: this.opts.configDir,
    });
    const proc = execa(command, args, {
      cwd: pluginDir,
      env,
      extendEnv: false,
      shell: false,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      reject: false,
      buffer: false,
      detached: process.platform !== "win32",
    });
    this.transition({ phase: "starting", child: proc });

    const pid = proc.pid;
    let exitedReported = false;
    const reportExited = async () => {
      if (!pid || exitedReported) return;
      exitedReported = true;
      await hooks?.onChildExited?.(pid);
    };
    if (pid) {
      const cmdHash = createHash("sha256")
        .update(`${command} ${args.join(" ")}`)
        .digest("hex")
        .slice(0, 16);
      try {
        await hooks?.onChildSpawned?.({
          pid,
          pgid: process.platform !== "win32" ? pid : null,
          startToken: "",
          cmdHash,
          kind: "spawn-provider",
          pluginId: manifest.id,
        });
      } catch (err) {
        await this.terminateChild(proc);
        await reportExited();
        if (!isRestartAttempt && this.state.phase === "starting" && this.state.child === proc) {
          this.transition({
            phase: "stopped",
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }
    }

    proc.stderr?.on("data", (chunk: Buffer) => this.logWriter.write(chunk));

    let readyPort: number;
    try {
      readyPort = await this.awaitReadyLine(proc, manifest.readyTimeoutMs);
    } catch (err) {
      await this.terminateChild(proc);
      await reportExited();
      if (!isRestartAttempt && this.state.phase === "starting" && this.state.child === proc) {
        this.transition({ phase: "stopped", lastError: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }

    const adapter = new HttpOspPluginAdapter({
      pluginId: manifest.id,
      providerKind: "spawn-provider",
      baseUrl: `http://127.0.0.1:${readyPort}`,
      token,
      logger,
    });
    try {
      await adapter.getManifest({ signal: AbortSignal.timeout(3_000) });
    } catch (err) {
      await this.terminateChild(proc);
      await reportExited();
      await adapter.stop().catch(() => {});
      if (!isRestartAttempt && this.state.phase === "starting" && this.state.child === proc) {
        this.transition({ phase: "stopped", lastError: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }

    if (this.state.phase === "stopped" || (this.state.phase === "starting" && this.state.child !== proc)) {
      await adapter.stop().catch(() => {});
      await this.terminateChild(proc);
      await reportExited();
      return;
    }

    const stableTimer = setTimeout(() => {
      this.crashTimestamps = [];
    }, STABLE_RESET_MS);
    stableTimer.unref?.();

    const isRestart = this.hadReadyOnce;
    this.hadReadyOnce = true;
    this.transition({ phase: "ready", child: proc, adapter, stableTimer });
    if (isRestart) {
      this.opts.hooks?.onReadyAfterRestart?.(this.pluginId);
    }

    void proc.then(async (result) => {
      await reportExited();
      if (this.state.phase !== "ready" || this.state.child !== proc) {
        return;
      }
      clearTimeout(this.state.stableTimer);
      const errMsg = `spawn-provider '${manifest.id}' exited (code=${String(result.exitCode)}, signal=${String(result.signal)})`;
      await this.state.adapter
        .stop({ closeSinks: false, reconnectingMessage: errMsg })
        .catch(() => {});
      logger.warn(errMsg);
      this.scheduleRestart(errMsg);
    });
  }

  private awaitReadyLine(proc: ResultPromise, timeoutMs: number): Promise<number> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = "";
      let discardingOversizedLine = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`spawn-provider '${this.pluginId}' did not emit ready line within ${timeoutMs}ms`));
        void this.terminateChild(proc);
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunk: Buffer) => {
        if (settled) {
          this.logWriter.write(chunk);
          return;
        }
        buffer += chunk.toString("utf8");
        while (!settled) {
          const nlIdx = buffer.indexOf("\n");
          if (nlIdx < 0) {
            if (buffer.length > READY_LINE_MAX_BYTES) {
              this.logWriter.write(buffer);
              buffer = "";
              discardingOversizedLine = true;
            }
            break;
          }
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          if (discardingOversizedLine) {
            discardingOversizedLine = false;
            this.logWriter.write(`${line}\n`);
            continue;
          }
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = SpawnReadyLineSchema.parse(JSON.parse(trimmed));
            settled = true;
            clearTimeout(timer);
            if (buffer) this.logWriter.write(buffer);
            buffer = "";
            resolve(parsed.port);
            return;
          } catch {
            // Forward pre-ready stdout lines to the plugin log instead of failing on line 1.
            this.logWriter.write(`${line}\n`);
          }
        }
      };

      proc.stdout?.on("data", onData);
      void proc.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`spawn-provider '${this.pluginId}' exited before ready handshake`));
      });
    });
  }

  private scheduleRestart(reason: string): void {
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS);
    this.crashTimestamps.push(now);
    if (this.crashTimestamps.length >= CRASH_MAX_COUNT) {
      this.transition({ phase: "failed", lastError: `${reason} (max crashes reached)` });
      this.opts.logger.error(`Plugin '${this.pluginId}' marked failed after ${CRASH_MAX_COUNT} crashes in 5m`);
      return;
    }
    const backoffMs = Math.min(60_000, 1_000 * 2 ** (this.crashTimestamps.length - 1));
    const restartTimer = setTimeout(() => {
      if (this.state.phase !== "restarting") return;
      void this.spawnAndHandshake(true).catch((err) => {
        if (this.state.phase === "stopped") return;
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.logger.error(`Restart failed for '${this.pluginId}': ${msg}`);
        this.scheduleRestart(msg);
      });
    }, backoffMs);
    restartTimer.unref?.();
    this.transition({ phase: "restarting", restartTimer, lastError: reason });
  }

  private async terminateChild(proc: ResultPromise): Promise<void> {
    const pid = proc.pid;
    try {
      proc.stdin?.end();
    } catch {}
    const exited = await Promise.race([
      proc.then(() => true, () => true),
      new Promise<false>((resolve) => {
        const t = setTimeout(() => resolve(false), STOP_GRACE_MS);
        t.unref?.();
      }),
    ]);
    if (!exited && pid) {
      await killProcessTree(pid, "SIGTERM");
      const exitedAfterTerm = await Promise.race([
        proc.then(() => true, () => true),
        new Promise<false>((resolve) => {
          const t = setTimeout(() => resolve(false), 1_000);
          t.unref?.();
        }),
      ]);
      if (!exitedAfterTerm) {
        await killProcessTree(pid, "SIGKILL");
      }
    }
  }

  async stop(): Promise<void> {
    const prev = this.state;
    if (prev.phase === "stopped") return;
    this.transition({ phase: "stopped" });
    if (prev.phase === "restarting") {
      clearTimeout(prev.restartTimer);
    } else if (prev.phase === "ready") {
      clearTimeout(prev.stableTimer);
      await prev.adapter.stop().catch(() => {});
      await this.terminateChild(prev.child);
    } else if (prev.phase === "starting") {
      await this.terminateChild(prev.child);
    }
    await this.logWriter.close();
  }
}
