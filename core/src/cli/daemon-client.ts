import { spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, request as undiciRequest } from "undici";
import {
  APP_CONTROL_TOKEN_HEADER,
  CoreHealthResponseSchema,
  type BuildChannel,
  type CoreEndpointInfo,
  type CoreHealthResponse,
} from "@anyscreendive/protocol";
import type { RuntimeIdentity } from "../config/identity.ts";
import { readAppControl, resolveRepoRoot } from "../config/paths.ts";
import { probeProcessStartToken } from "../server/child-registry.ts";
import { abortableDelay, formatLoopbackHost } from "../shared/utils.ts";
import { EXIT_ERROR, CliExitError } from "./cli-io.ts";

export interface DaemonClientOptions {
  readonly dataDir: string;
  readonly configDir: string;
  readonly channel: BuildChannel;
  readonly preferredPort: number;
  readonly ephemeral: boolean;
  readonly expectedCoreVersion: string;
  readonly expectedCoreBuild: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly envPrefix?: string;
  readonly identity?: RuntimeIdentity;
  readonly brandName?: string;
  readonly preserveActiveTasks?: boolean;
  readonly retryOn401?: boolean;
}

export interface RequestJsonOptions {
  readonly query?: Record<string, string | number | undefined>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly autoLaunch?: boolean;
  readonly allowErrorPayload?: boolean;
}

interface HttpResult {
  readonly status: number;
  readonly body: string;
}

const OLD_CORE_WAIT_MS = 10_000;
const NEW_CORE_READY_MS = 15_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseJsonSafe(raw: string): unknown {
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loopbackHttpRequest(opts: {
  readonly protocol?: "http" | "https";
  readonly caCertPath?: string;
  readonly host: string;
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs: number;
}): Promise<HttpResult> {
  const protocol = opts.protocol === "https" ? "https" : "http";
  let ca: Buffer | undefined;
  if (protocol === "https" && opts.caCertPath) {
    try {
      if (fsSync.existsSync(opts.caCertPath)) {
        ca = fsSync.readFileSync(opts.caCertPath);
      }
    } catch {
      ca = undefined;
    }
  }
  const agent = new Agent({
    connections: 1,
    connectTimeout: opts.timeoutMs,
    headersTimeout: opts.timeoutMs,
    bodyTimeout: opts.timeoutMs,
    ...(ca ? { connect: { ca } } : {}),
  });
  try {
    const res = await undiciRequest(`${protocol}://${opts.host}:${opts.port}${opts.path}`, {
      method: opts.method,
      headers: {
        ...opts.headers,
        ...(opts.body !== undefined ? { "content-length": String(Buffer.byteLength(opts.body)) } : {}),
      },
      body: opts.body,
      dispatcher: agent,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    return { status: res.statusCode, body: await res.body.text() };
  } finally {
    await agent.close().catch(() => {});
  }
}

function resolveCoreEntryCommand(): { command: string; args: string[] } {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const distCandidate = path.join(selfDir, "core.mjs");
  if (fsSync.existsSync(distCandidate)) {
    return { command: process.execPath, args: [distCandidate] };
  }
  const repoRoot = resolveRepoRoot(import.meta.url);
  const builtCore = path.join(repoRoot, "core", "dist", "core.mjs");
  if (fsSync.existsSync(builtCore)) {
    return { command: process.execPath, args: [builtCore] };
  }
  const srcCore = path.join(repoRoot, "core", "src", "server", "index.ts");
  return { command: process.execPath, args: ["--experimental-strip-types", srcCore] };
}

export class DaemonClient {
  readonly appControlFile: string;
  private readonly opts: DaemonClientOptions;
  private readonly envPrefix: string;
  private readonly brandName: string;

  constructor(opts: DaemonClientOptions) {
    this.opts = opts;
    this.envPrefix = (opts.envPrefix?.trim() || "ANYSCREENDIVE").replace(/_+$/, "");
    this.brandName = opts.brandName?.trim() || "AnyScreenDive";
    this.appControlFile = path.join(opts.dataDir, "app-control.json");
  }

  async readControlFile(): Promise<CoreEndpointInfo | null> {
    return readAppControl(this.appControlFile);
  }

  async fetchHealth(
    ep: Pick<CoreEndpointInfo, "bindHost" | "port" | "protocol" | "caCertPath">,
  ): Promise<CoreHealthResponse | null> {
    try {
      const res = await loopbackHttpRequest({
        protocol: ep.protocol,
        caCertPath: ep.caCertPath,
        host: formatLoopbackHost(ep.bindHost),
        port: ep.port,
        method: "GET",
        path: "/api/v1/health",
        timeoutMs: 1_500,
      });
      if (res.status !== 200) return null;
      const parsed = CoreHealthResponseSchema.safeParse(parseJsonSafe(res.body));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private matchesVersion(health: CoreHealthResponse): boolean {
    const versionOk = !this.opts.expectedCoreVersion || health.coreVersion === this.opts.expectedCoreVersion;
    const buildOk = !this.opts.expectedCoreBuild || health.coreBuild === this.opts.expectedCoreBuild;
    return versionOk && buildOk && health.channel === this.opts.channel;
  }

  async discoverRunningCore(): Promise<{ endpoint: CoreEndpointInfo; health: CoreHealthResponse; versionMatch: boolean } | null> {
    const ep = await this.readControlFile();
    if (!ep || !isProcessAlive(ep.pid)) return null;
    const health = await this.fetchHealth(ep);
    if (!health || health.pid !== ep.pid) return null;
    return {
      endpoint: ep,
      health,
      versionMatch: this.matchesVersion(health),
    };
  }

  private async waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) return true;
      await abortableDelay(100);
    }
    return !isProcessAlive(pid);
  }

  private async stopRunningCore(ep: CoreEndpointInfo): Promise<boolean> {
    if (ep.startToken) {
      const probe = await probeProcessStartToken(ep.pid);
      if (probe.status === "dead" || (probe.status === "alive" && probe.startToken !== ep.startToken)) {
        return true;
      }
    }
    await loopbackHttpRequest({
      protocol: ep.protocol,
      caCertPath: ep.caCertPath,
      host: formatLoopbackHost(ep.bindHost),
      port: ep.port,
      method: "POST",
      path: "/api/v1/core/shutdown",
      headers: {
        Authorization: `Bearer ${ep.token}`,
        [APP_CONTROL_TOKEN_HEADER]: ep.token,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: "{}",
      timeoutMs: 3_000,
    }).catch(() => null);

    if (await this.waitForExit(ep.pid, OLD_CORE_WAIT_MS)) return true;
    if (ep.startToken) {
      const recheck = await probeProcessStartToken(ep.pid);
      if (recheck.status === "dead" || (recheck.status === "alive" && recheck.startToken !== ep.startToken)) {
        return true;
      }
      if (recheck.status === "unknown") return false;
    }
    try {
      process.kill(ep.pid, "SIGTERM");
    } catch {
      return !isProcessAlive(ep.pid);
    }
    return this.waitForExit(ep.pid, 2_000);
  }

  async stopCore(): Promise<boolean> {
    const discovered = await this.discoverRunningCore();
    if (!discovered) return false;
    return this.stopRunningCore(discovered.endpoint);
  }

  private spawnDaemon(): void {
    const entry = resolveCoreEntryCommand();
    let logFd: number | null = null;
    try {
      fsSync.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      const logPath = path.join(this.opts.dataDir, "core-daemon.log");
      if (fsSync.existsSync(logPath) && fsSync.statSync(logPath).size > 2 * 1024 * 1024) {
        fsSync.truncateSync(logPath, 0);
      }
      logFd = fsSync.openSync(logPath, "a", 0o600);
    } catch {
      logFd = null;
    }

    const prefix = this.envPrefix;
    const identity = this.opts.identity;
    const childEnv: NodeJS.ProcessEnv = {
      ...(this.opts.env ?? process.env),
      ...(identity
        ? {
            [`${prefix}_APP_NAME`]: identity.appName,
            [`${prefix}_PLUGIN_DIRS`]: identity.extraPluginDirs.join(path.delimiter),
          }
        : {}),
      [`${prefix}_CHANNEL`]: this.opts.channel,
      [`${prefix}_DATA_DIR`]: this.opts.dataDir,
      [`${prefix}_CONFIG_DIR`]: this.opts.configDir,
      ...(this.opts.preferredPort >= 0 ? { [`${prefix}_PORT`]: String(this.opts.preferredPort) } : {}),
    };
    const child = spawn(entry.command, entry.args, {
      detached: true,
      stdio: logFd !== null ? ["ignore", logFd, logFd] : "ignore",
      env: childEnv,
    });
    child.unref();
    if (logFd !== null) {
      try {
        fsSync.closeSync(logFd);
      } catch {
        // Ignore close error on detached fd.
      }
    }
  }

  async ensureCoreRunning(opts: { readonly allowSpawn?: boolean } = {}): Promise<CoreEndpointInfo> {
    const discovered = await this.discoverRunningCore();
    if (discovered?.versionMatch) return discovered.endpoint;

    if (this.opts.ephemeral || opts.allowSpawn === false) {
      throw new CliExitError(EXIT_ERROR, `${this.brandName} Core is not running.`);
    }

    // If an older/mismatched Core holds the same dataDir/port, shut it down cleanly and wait <= 10s.
    // Never fall back to a random port sharing the same dataDir, and never kill a user-launched
    // remote/HTTPS `serve --remote` server just to replace it with a plain-HTTP loopback daemon.
    if (discovered && !discovered.versionMatch) {
      const ep = discovered.endpoint;
      const isRemoteOrHttps =
        ep.protocol === "https" ||
        (Boolean(ep.bindHost) &&
          ep.bindHost !== "127.0.0.1" &&
          ep.bindHost !== "::1" &&
          ep.bindHost !== "localhost");
      if (isRemoteOrHttps || (this.opts.preserveActiveTasks && discovered.health.activeTasks > 0)) {
        return ep;
      }
      const stopped = await this.stopRunningCore(ep);
      if (!stopped) {
        throw new CliExitError(
          EXIT_ERROR,
          `Existing Core (pid=${discovered.endpoint.pid}, v${discovered.health.coreVersion}) did not exit within 10s.`,
        );
      }
    }

    this.spawnDaemon();
    const deadline = Date.now() + NEW_CORE_READY_MS;
    while (Date.now() < deadline) {
      const ready = await this.discoverRunningCore();
      if (ready?.versionMatch) return ready.endpoint;
      await abortableDelay(150);
    }
    throw new CliExitError(EXIT_ERROR, `${this.brandName} Core did not become ready within 15s.`);
  }

  private sendAuthorizedJsonRequest(
    ep: CoreEndpointInfo,
    method: string,
    fullPath: string,
    serialized: string | undefined,
    timeoutMs: number,
  ): Promise<HttpResult> {
    return loopbackHttpRequest({
      protocol: ep.protocol,
      caCertPath: ep.caCertPath,
      host: formatLoopbackHost(ep.bindHost),
      port: ep.port,
      method,
      path: fullPath,
      headers: {
        Authorization: `Bearer ${ep.token}`,
        [APP_CONTROL_TOKEN_HEADER]: ep.token,
        ...(serialized !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body: serialized,
      timeoutMs,
    });
  }

  async requestJsonWithStatus<T>(
    method: string,
    pathname: string,
    opts: RequestJsonOptions = {},
  ): Promise<{ status: number; data: T }> {
    const ep =
      opts.autoLaunch === false
        ? (await this.discoverRunningCore())?.endpoint
        : await this.ensureCoreRunning();
    if (!ep) {
      throw new CliExitError(EXIT_ERROR, `${this.brandName} Core is not running.`);
    }

    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== "") sp.set(k, String(v));
    }
    const fullPath = sp.size > 0 ? `${pathname}?${sp.toString()}` : pathname;
    const serialized = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const timeoutMs = opts.timeoutMs ?? 20_000;

    let res = await this.sendAuthorizedJsonRequest(ep, method, fullPath, serialized, timeoutMs);
    if (res.status === 401 && this.opts.retryOn401) {
      const refreshed = await this.readControlFile();
      if (refreshed && refreshed.token !== ep.token && isProcessAlive(refreshed.pid)) {
        res = await this.sendAuthorizedJsonRequest(refreshed, method, fullPath, serialized, timeoutMs);
      }
    }
    const parsed = parseJsonSafe(res.body);
    if (parsed !== null && ((res.status >= 200 && res.status < 300) || opts.allowErrorPayload)) {
      return { status: res.status, data: parsed as T };
    }
    const errObj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    if (typeof errObj?.error === "string" && errObj.error.trim()) {
      const codePrefix =
        typeof errObj.errorCode === "string" && errObj.errorCode ? `[${errObj.errorCode}] ` : "";
      throw new CliExitError(EXIT_ERROR, `${codePrefix}${errObj.error}`);
    }
    throw new CliExitError(EXIT_ERROR, `Core HTTP ${res.status}${res.body.trim() ? `: ${res.body.trim()}` : ""}`);
  }

  async requestJson<T>(method: string, pathname: string, opts: RequestJsonOptions = {}): Promise<T> {
    return (await this.requestJsonWithStatus<T>(method, pathname, opts)).data;
  }

  async createBootstrapUrl(redirectTo = "/"): Promise<{ url: string; ticket: string; port: number }> {
    const ep = await this.ensureCoreRunning();
    const resp = await this.requestJson<{ ticket?: string; bootstrapPath?: string }>(
      "POST",
      "/api/v1/auth/ticket",
      { body: { redirectTo }, autoLaunch: false },
    );
    const ticket = resp.ticket?.trim();
    if (!ticket) {
      throw new CliExitError(EXIT_ERROR, "Failed to obtain bootstrap ticket from Core.");
    }
    const tail = resp.bootstrapPath || `/auth/bootstrap?ticket=${encodeURIComponent(ticket)}`;
    const firstPublicUrl = ep.publicUrls?.[0];
    const base = firstPublicUrl
      ? firstPublicUrl.replace(/\/+$/, "")
      : `${ep.protocol === "https" ? "https" : "http"}://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
    return {
      url: `${base}${tail}`,
      ticket,
      port: ep.port,
    };
  }
}
