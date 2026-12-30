import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { execa, type ResultPromise } from "execa";
import treeKill from "tree-kill";
import {
  OSP_TOKEN_ENV,
  PARENT_WATCHDOG_ENV,
  SpawnReadyLineSchema,
  type LoadedPluginStatus,
  type SpawnProviderManifest,
} from "@anyscreendive/protocol";
import { type CoreLogger } from "../shared/utils.ts";
import { buildLoopbackSafeEnv } from "../llm/stream-fetch.ts";
import { HttpOspPluginAdapter } from "./http-provider-adapter.ts";
import type { PluginLifecycleHooks } from "./types.ts";

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const CRASH_WINDOW_MS = 5 * 60 * 1000;
const CRASH_MAX_COUNT = 5;
const STABLE_RESET_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 3_000;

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
] as const;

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
    if ((info.mode & 0o002) !== 0) {
      throw new Error(`Untrusted plugin path '${target}': world-writable permissions`);
    }
  }
}

class RotatingLogWriter {
  private readonly filePath: string;
  private stream: WriteStream | null = null;
  private bytes = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async open(): Promise<void> {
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
    if (this.bytes + buf.byteLength > LOG_MAX_BYTES) {
      void this.rotate();
    }
    this.bytes += buf.byteLength;
    this.stream?.write(buf);
  }

  private async rotate(): Promise<void> {
    this.stream?.end();
    this.stream = null;
    this.bytes = 0;
    await rename(`${this.filePath}.1`, `${this.filePath}.2`).catch(() => {});
    await rename(this.filePath, `${this.filePath}.1`).catch(() => {});
    this.stream = createWriteStream(this.filePath, { flags: "w", mode: 0o600 });
  }

  close(): void {
    this.stream?.end();
    this.stream = null;
  }
}

function buildSanitizedChildEnv(
  manifest: SpawnProviderManifest,
  ospToken: string,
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
  return out;
}

function killProcessTree(pid: number, signal: NodeJS.Signals): Promise<void> {
  return new Promise((resolve) => {
    treeKill(pid, signal, () => resolve());
  });
}

export interface SpawnSupervisorOptions {
  readonly manifest: SpawnProviderManifest;
  readonly pluginDir: string;
  readonly manifestFile: string;
  readonly logFile: string;
  readonly logger: CoreLogger;
  readonly hooks?: PluginLifecycleHooks;
}

/**
 * Supervises a single trusted `spawn-provider` OSP v1 child process:
 * dedicated loopback token, `stdin` EOF watchdog, `{"osp":"ready","port":N}`
 * handshake, rotating 5 MiB x 2 logs, and 1s->60s crash backoff (5 in 5m => failed).
 */
export class SpawnSupervisor {
  private readonly opts: SpawnSupervisorOptions;
  private readonly logWriter: RotatingLogWriter;
  private child: ResultPromise | null = null;
  private adapter: HttpOspPluginAdapter | null = null;
  private status: LoadedPluginStatus = "stopped";
  private lastError: string | undefined;
  private stopping = false;
  private crashTimestamps: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SpawnSupervisorOptions) {
    this.opts = opts;
    this.logWriter = new RotatingLogWriter(opts.logFile);
  }

  getStatus(): { status: LoadedPluginStatus; lastError?: string } {
    return { status: this.status, lastError: this.lastError };
  }

  getAdapter(): HttpOspPluginAdapter | null {
    return this.adapter;
  }

  async start(): Promise<HttpOspPluginAdapter> {
    this.stopping = false;
    await verifyTrustedPluginPath(this.opts.pluginDir, this.opts.manifestFile);
    await this.logWriter.open();
    return this.spawnAndHandshake();
  }

  private setStatus(status: LoadedPluginStatus, error?: string): void {
    this.status = status;
    this.lastError = error;
    this.opts.hooks?.onPluginStatusChanged?.(this.opts.manifest.id, status, error);
  }

  private async spawnAndHandshake(): Promise<HttpOspPluginAdapter> {
    const { manifest, pluginDir, logger, hooks } = this.opts;
    const commandPath = path.resolve(pluginDir, manifest.command);
    if (process.platform === "win32" && !commandPath.toLowerCase().endsWith(".exe")) {
      throw new Error(`spawn-provider command on Windows must be .exe: ${manifest.command}`);
    }
    const token = randomBytes(32).toString("hex");
    const env = buildSanitizedChildEnv(manifest, token);
    const proc = execa(commandPath, manifest.args ?? [], {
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
    this.child = proc;

    const pid = proc.pid;
    if (pid) {
      const cmdHash = createHash("sha256")
        .update(`${commandPath} ${(manifest.args ?? []).join(" ")}`)
        .digest("hex")
        .slice(0, 16);
      await hooks?.onChildSpawned?.({
        pid,
        pgid: process.platform !== "win32" ? pid : null,
        startToken: `${Date.now()}`,
        cmdHash,
        kind: "spawn-provider",
        pluginId: manifest.id,
      });
    }

    proc.stderr?.on("data", (chunk: Buffer) => this.logWriter.write(chunk));

    const readyPort = await this.awaitReadyLine(proc, manifest.readyTimeoutMs);
    const baseUrl = `http://127.0.0.1:${readyPort}`;
    const adapter = new HttpOspPluginAdapter({
      pluginId: manifest.id,
      providerKind: "spawn-provider",
      baseUrl,
      token,
    });
    try {
      await adapter.getManifest({ signal: AbortSignal.timeout(3_000) });
    } catch (err) {
      await this.terminateChild(proc);
      await adapter.stop();
      throw err;
    }

    this.adapter = adapter;
    this.setStatus("healthy");
    this.stableTimer = setTimeout(() => {
      this.crashTimestamps = [];
    }, STABLE_RESET_MS);
    this.stableTimer.unref?.();

    void proc.then(async (result) => {
      if (this.stableTimer) {
        clearTimeout(this.stableTimer);
        this.stableTimer = null;
      }
      if (pid) await hooks?.onChildExited?.(pid);
      if (this.child === proc) this.child = null;
      if (this.stopping) {
        this.setStatus("stopped");
        return;
      }
      const errMsg = `spawn-provider '${manifest.id}' exited (code=${String(result.exitCode)}, signal=${String(result.signal)})`;
      logger.warn(errMsg);
      this.scheduleRestart(errMsg);
    });

    return adapter;
  }

  private awaitReadyLine(proc: ResultPromise, timeoutMs: number): Promise<number> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`spawn-provider '${this.opts.manifest.id}' did not emit ready line within ${timeoutMs}ms`));
        void this.terminateChild(proc);
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunk: Buffer) => {
        if (settled) {
          this.logWriter.write(chunk);
          return;
        }
        buffer += chunk.toString("utf8");
        const nlIdx = buffer.indexOf("\n");
        if (nlIdx < 0) return;
        const firstLine = buffer.slice(0, nlIdx).trim();
        const remainder = buffer.slice(nlIdx + 1);
        try {
          const parsed = SpawnReadyLineSchema.parse(JSON.parse(firstLine));
          settled = true;
          clearTimeout(timer);
          if (remainder) this.logWriter.write(remainder);
          resolve(parsed.port);
        } catch (err) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Invalid OSP ready line '${firstLine}': ${err instanceof Error ? err.message : String(err)}`));
          void this.terminateChild(proc);
        }
      };

      proc.stdout?.on("data", onData);
      void proc.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`spawn-provider '${this.opts.manifest.id}' exited before ready handshake`));
      });
    });
  }

  private scheduleRestart(reason: string): void {
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS);
    this.crashTimestamps.push(now);
    if (this.crashTimestamps.length >= CRASH_MAX_COUNT) {
      this.setStatus("failed", `${reason} (max crashes reached)`);
      this.opts.logger.error(`Plugin '${this.opts.manifest.id}' marked failed after ${CRASH_MAX_COUNT} crashes in 5m`);
      return;
    }
    const backoffMs = Math.min(60_000, 1_000 * 2 ** (this.crashTimestamps.length - 1));
    this.setStatus("degraded", reason);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      void this.spawnAndHandshake().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.logger.error(`Restart failed for '${this.opts.manifest.id}': ${msg}`);
        this.scheduleRestart(msg);
      });
    }, backoffMs);
    this.restartTimer.unref?.();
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
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    await this.adapter?.stop();
    this.adapter = null;
    const proc = this.child;
    this.child = null;
    if (proc) {
      await this.terminateChild(proc);
    }
    this.logWriter.close();
    this.setStatus("stopped");
  }
}
