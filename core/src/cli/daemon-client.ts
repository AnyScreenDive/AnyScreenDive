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

const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_RETRY_ATTEMPTS = 3;
const HEALTH_RETRY_DELAY_MS = 250;
const OLD_CORE_WAIT_MS = 10_000;
const NEW_CORE_READY_MS = 15_000;

const TRANSIENT_TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

const TRANSIENT_TRANSPORT_MESSAGE_RE =
  /timeout|socket|other side closed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE/i;

interface ErrorChainNode {
  readonly name?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
}

function walkErrorChain(err: unknown, visit: (node: ErrorChainNode) => boolean): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur !== null && cur !== undefined && depth < 5; depth += 1) {
    if (typeof cur === "string") return visit({ message: cur });
    if (typeof cur !== "object") return false;
    const node = cur as ErrorChainNode;
    if (visit(node)) return true;
    cur = node.cause ?? (Array.isArray(node.errors) ? node.errors[0] : undefined);
  }
  return false;
}

export function isConnectionRefusedError(err: unknown): boolean {
  return walkErrorChain(err, (node) => node.code === "ECONNREFUSED");
}

export function isTransientTransportError(err: unknown): boolean {
  return walkErrorChain(err, (node) => {
    if (node.name === "TimeoutError" || node.name === "AbortError") return true;
    if (typeof node.code === "string" && TRANSIENT_TRANSPORT_CODES.has(node.code)) return true;
    return typeof node.message === "string" && TRANSIENT_TRANSPORT_MESSAGE_RE.test(node.message);
  });
}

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
  private cachedEndpoint: CoreEndpointInfo | null = null;

  constructor(opts: DaemonClientOptions) {
    this.opts = opts;
    this.envPrefix = (opts.envPrefix?.trim() || "ANYSCREENDIVE").replace(/_+$/, "");
    this.brandName = opts.brandName?.trim() || "AnyScreenDive";
    this.appControlFile = path.join(opts.dataDir, "app-control.json");
  }

  async readControlFile(): Promise<CoreEndpointInfo | null> {
    return readAppControl(this.appControlFile);
  }

  private isRemoteOrHttpsEndpoint(ep: CoreEndpointInfo): boolean {
    return (
      ep.protocol === "https" ||
      (Boolean(ep.bindHost) &&
        ep.bindHost !== "127.0.0.1" &&
        ep.bindHost !== "::1" &&
        ep.bindHost !== "localhost")
    );
  }

  private getCachedEndpoint(): CoreEndpointInfo | null {
    const cached = this.cachedEndpoint;
    if (!cached) return null;
    if (!isProcessAlive(cached.pid)) {
      this.cachedEndpoint = null;
      return null;
    }
    return cached;
  }

  private rememberEndpoint(ep: CoreEndpointInfo): CoreEndpointInfo {
    this.cachedEndpoint = ep;
    return ep;
  }

  private forgetCachedEndpoint(): void {
    this.cachedEndpoint = null;
  }

  async fetchHealth(
    ep: Pick<CoreEndpointInfo, "bindHost" | "port" | "protocol" | "caCertPath">,
    opts: { readonly timeoutMs?: number } = {},
  ): Promise<CoreHealthResponse | null> {
    try {
      const res = await loopbackHttpRequest({
        protocol: ep.protocol,
        caCertPath: ep.caCertPath,
        host: formatLoopbackHost(ep.bindHost),
        port: ep.port,
        method: "GET",
        path: "/api/v1/health",
        timeoutMs: opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      });
      if (res.status !== 200) return null;
      const parsed = CoreHealthResponseSchema.safeParse(parseJsonSafe(res.body));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private async fetchHealthWithRetry(
    ep: Pick<CoreEndpointInfo, "bindHost" | "port" | "protocol" | "caCertPath">,
    opts: { readonly attempts?: number; readonly timeoutMs?: number; readonly retryDelayMs?: number } = {},
  ): Promise<CoreHealthResponse | null> {
    const attempts = Math.max(1, opts.attempts ?? HEALTH_RETRY_ATTEMPTS);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const health = await this.fetchHealth(
        ep,
        opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {},
      );
      if (health) return health;
      if (attempt + 1 < attempts) {
        await abortableDelay(opts.retryDelayMs ?? HEALTH_RETRY_DELAY_MS);
      }
    }
    return null;
  }

  private matchesVersion(health: CoreHealthResponse): boolean {
    const versionOk = !this.opts.expectedCoreVersion || health.coreVersion === this.opts.expectedCoreVersion;
    const buildOk = !this.opts.expectedCoreBuild || health.coreBuild === this.opts.expectedCoreBuild;
    return versionOk && buildOk && health.channel === this.opts.channel;
  }

  private async verifyEndpointProcess(ep: CoreEndpointInfo): Promise<"alive" | "stale" | "unknown"> {
    if (!isProcessAlive(ep.pid)) return "stale";
    if (!ep.startToken) return "unknown";
    const probe = await probeProcessStartToken(ep.pid);
    if (probe.status === "dead") return "stale";
    if (probe.status === "alive") {
      return probe.startToken === ep.startToken ? "alive" : "stale";
    }
    return "unknown";
  }

  private async removeStaleControlFile(stale: CoreEndpointInfo): Promise<void> {
    try {
      const current = await this.readControlFile();
      if (!current) return;
      if (current.pid !== stale.pid) return;
      if (stale.startToken && current.startToken && current.startToken !== stale.startToken) return;
      fsSync.unlinkSync(this.appControlFile);
    } catch {
      // Ignore concurrent cleanup or permission errors.
    }
  }

  async discoverRunningCore(): Promise<{ endpoint: CoreEndpointInfo; health: CoreHealthResponse; versionMatch: boolean } | null> {
    const ep = await this.readControlFile();
    if (!ep) return null;
    if ((await this.verifyEndpointProcess(ep)) === "stale") return null;
    const health = await this.fetchHealth(ep);
    if (!health || health.pid !== ep.pid) return null;
    const versionMatch = this.matchesVersion(health);
    if (versionMatch) this.rememberEndpoint(ep);
    return {
      endpoint: ep,
      health,
      versionMatch,
    };
  }

  private async resolveRunningEndpointWithoutSpawn(): Promise<CoreEndpointInfo | null> {
    const cached = this.getCachedEndpoint();
    if (cached) return cached;
    const discovered = await this.discoverRunningCore();
    return discovered?.endpoint ?? null;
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
    const startToken = ep.startToken?.trim();
    if (startToken) {
      const probe = await probeProcessStartToken(ep.pid);
      if (probe.status === "dead" || (probe.status === "alive" && probe.startToken !== startToken)) {
        return true;
      }
    }
    const shutdownRes = await loopbackHttpRequest({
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

    const shutdownAccepted = shutdownRes !== null && shutdownRes.status >= 200 && shutdownRes.status < 300;
    if (shutdownAccepted && (await this.waitForExit(ep.pid, OLD_CORE_WAIT_MS))) return true;
    if (!shutdownAccepted && (await this.waitForExit(ep.pid, shutdownRes === null ? 1_000 : 0))) return true;
    if (!startToken) return false;
    const recheck = await probeProcessStartToken(ep.pid);
    if (recheck.status === "dead" || (recheck.status === "alive" && recheck.startToken !== startToken)) {
      return true;
    }
    if (recheck.status === "unknown") return false;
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
    this.forgetCachedEndpoint();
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
    const cached = this.getCachedEndpoint();
    if (cached) return cached;

    const ep = await this.readControlFile();
    if (ep) {
      const procState = await this.verifyEndpointProcess(ep);
      if (procState === "stale") {
        await this.removeStaleControlFile(ep);
        if (this.opts.ephemeral || opts.allowSpawn === false) {
          throw new CliExitError(EXIT_ERROR, `${this.brandName} Core is not running.`);
        }
      } else {
        const health = await this.fetchHealthWithRetry(ep);
        if (!health || health.pid !== ep.pid) {
          // User-launched remote/HTTPS `serve --remote` may be unreachable over plain loopback probe;
          // preserve it when process identity is still alive/unverified (stale/recycled PIDs were filtered above).
          if (this.isRemoteOrHttpsEndpoint(ep)) {
            return this.rememberEndpoint(ep);
          }
          if (this.opts.ephemeral || opts.allowSpawn === false) {
            throw new CliExitError(
              EXIT_ERROR,
              `${this.brandName} Core (pid=${ep.pid}, port=${ep.port}) is unresponsive.`,
            );
          }
          if (health && health.pid !== ep.pid) {
            await this.removeStaleControlFile(ep);
          } else if (procState === "alive") {
            const stopped = await this.stopRunningCore(ep);
            if (!stopped) {
              throw new CliExitError(
                EXIT_ERROR,
                `Existing Core (pid=${ep.pid}) is unresponsive and did not exit within 10s.`,
              );
            }
            await this.removeStaleControlFile(ep);
          } else {
            throw new CliExitError(
              EXIT_ERROR,
              `Existing Core (pid=${ep.pid}, port=${ep.port}) is unresponsive.`,
            );
          }
        } else if (this.matchesVersion(health)) {
          return this.rememberEndpoint(ep);
        } else {
          if (this.opts.ephemeral || opts.allowSpawn === false) {
            throw new CliExitError(EXIT_ERROR, `${this.brandName} Core is not running.`);
          }
          // If an older/mismatched Core holds the same dataDir/port, shut it down cleanly and wait <= 10s.
          // Never fall back to a random port sharing the same dataDir, and never kill a user-launched
          // remote/HTTPS `serve --remote` server just to replace it with a plain-HTTP loopback daemon.
          if (this.isRemoteOrHttpsEndpoint(ep) || (this.opts.preserveActiveTasks && health.activeTasks > 0)) {
            return this.rememberEndpoint(ep);
          }
          const stopped = await this.stopRunningCore(ep);
          if (!stopped) {
            throw new CliExitError(
              EXIT_ERROR,
              ep.startToken?.trim()
                ? `Existing Core (pid=${ep.pid}, v${health.coreVersion}) did not exit within 10s.`
                : `Refusing to SIGTERM existing Core (pid=${ep.pid}, v${health.coreVersion}) without a verified startToken after graceful shutdown failed.`,
            );
          }
        }
      }
    } else if (this.opts.ephemeral || opts.allowSpawn === false) {
      throw new CliExitError(EXIT_ERROR, `${this.brandName} Core is not running.`);
    }

    // Re-check immediately before spawning: a concurrent CLI may have started Core meanwhile.
    const live = await this.readControlFile();
    if (live && (await this.verifyEndpointProcess(live)) !== "stale") {
      const liveHealth = await this.fetchHealth(live);
      if (liveHealth && liveHealth.pid === live.pid) {
        return this.rememberEndpoint(live);
      }
    }

    this.spawnDaemon();
    const deadline = Date.now() + NEW_CORE_READY_MS;
    while (Date.now() < deadline) {
      const ready = await this.discoverRunningCore();
      if (ready?.versionMatch) return this.rememberEndpoint(ready.endpoint);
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
    const resolveEndpoint = async (): Promise<CoreEndpointInfo | null> =>
      opts.autoLaunch === false
        ? await this.resolveRunningEndpointWithoutSpawn()
        : await this.ensureCoreRunning();

    let ep = await resolveEndpoint();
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

    let res: HttpResult;
    try {
      res = await this.sendAuthorizedJsonRequest(ep, method, fullPath, serialized, timeoutMs);
    } catch (err) {
      if (!isConnectionRefusedError(err)) throw err;
      this.forgetCachedEndpoint();
      const rediscovered = await resolveEndpoint();
      if (!rediscovered) throw err;
      ep = rediscovered;
      res = await this.sendAuthorizedJsonRequest(ep, method, fullPath, serialized, timeoutMs);
    }

    if (res.status === 401) {
      const refreshed = await this.readControlFile();
      if (refreshed && isProcessAlive(refreshed.pid)) {
        const tokenChanged = refreshed.token !== ep.token;
        ep = this.rememberEndpoint(refreshed);
        if (this.opts.retryOn401 && tokenChanged) {
          res = await this.sendAuthorizedJsonRequest(ep, method, fullPath, serialized, timeoutMs);
        }
      } else {
        this.forgetCachedEndpoint();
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
