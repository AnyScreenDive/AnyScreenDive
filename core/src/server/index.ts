import { randomBytes } from "node:crypto";
import fs, { existsSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";
import {
  APP_CONTROL_TOKEN_HEADER,
  toIsoTimestampUtc,
  type BuildChannel,
  type CoreEndpointInfo,
} from "@anyscreendive/protocol";
import { buildCapabilitiesSnapshot } from "../config/capabilities.ts";
import { resolveRuntimeIdentity } from "../config/identity.ts";
import {
  ensureCoreDirs,
  readAppControl,
  readBundledCoreVersion,
  removeAppControlIfOwned,
  resolveCorePaths,
  resolveRepoRoot,
  writeAppControl,
  type CorePaths,
} from "../config/paths.ts";
import { detectRuntimes } from "../config/runtimes.ts";
import { SettingsStore } from "../config/settings.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { createConsoleLogger, formatLoopbackHost, isLoopbackHostname, type CoreLogger } from "../shared/utils.ts";
import { createCoreApp, type CoreExtensionContext, type CoreExtensionHooks, type CoreStaticDirs } from "./app.ts";
import { AuthCookieManager } from "./auth-cookie.ts";
import { probeProcessStartToken } from "./child-registry.ts";
import { acquireCoreLock } from "./instance-lock.ts";
import { CoreRuntime } from "./runtime-wiring.ts";
import { EventLoopMonitor, IdleWatchdog } from "./sleep-watchdog.ts";
import { CoreWsHub, type CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface StartCoreServerOptions {
  readonly port?: number;
  readonly bindHost?: string;
  readonly allowInsecureRemoteBind?: boolean;
  readonly secureCookie?: boolean;
  readonly token?: string;
  readonly channel?: BuildChannel;
  readonly paths?: CorePaths;
  readonly repoRoot?: string;
  readonly skydiveDir?: string;
  readonly builtInPluginsDir?: string;
  readonly coreVersion?: string;
  readonly coreBuild?: string;
  readonly staticDirs?: CoreStaticDirs;
  readonly extraAllowedHosts?: readonly string[];
  readonly extraAllowedOrigins?: readonly string[];
  readonly writeAppControl?: boolean;
  readonly acquireLock?: boolean;
  readonly handoverExisting?: boolean;
  readonly idleTimeoutMs?: number;
  readonly wsPingIntervalMs?: number;
  readonly loadPlugins?: boolean;
  readonly logger?: CoreLogger;
  readonly extHooks?: CoreExtensionHooks;
}

export interface CoreServerHandle {
  readonly server: HttpServer;
  readonly app: Hono;
  readonly port: number;
  readonly bindHost: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly paths: CorePaths;
  readonly endpointInfo: CoreEndpointInfo;
  readonly authManager: AuthCookieManager;
  readonly wsHub: CoreWsHub;
  readonly pluginRegistry: PluginRegistry;
  readonly runtime: CoreRuntime;
  stop(): Promise<void>;
}

const SHUTDOWN_HARD_DEADLINE_MS = 10_000;
const LOCK_HANDOVER_WAIT_MS = 10_000;

async function requestLockOwnerShutdown(
  appControlFile: string,
  ownerPid: number,
  logger: CoreLogger,
): Promise<boolean> {
  const info = await readAppControl(appControlFile);
  if (!info || info.pid !== ownerPid) return false;
  const host = formatLoopbackHost(info.bindHost);
  const url = `http://${host}:${info.port}/api/v1/core/shutdown`;
  logger.info(`Requesting graceful shutdown of existing Core (pid=${ownerPid}, port=${info.port}) for lock handover`);
  await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${info.token}`,
      [APP_CONTROL_TOKEN_HEADER]: info.token,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(3_000),
  }).catch(() => null);

  const deadline = Date.now() + LOCK_HANDOVER_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      process.kill(ownerPid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

function listenServer(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      resolve(addr?.port ?? port);
    };
    server.once("error", onError).once("listening", onListening).listen(port, host);
  });
}

function resolveDefaultWorkbenchDir(repoRoot: string): string | null {
  const candidate = path.join(repoRoot, "web", "workbench", "dist");
  return existsSync(path.join(candidate, "index.html")) ? candidate : null;
}

export async function startCoreServer(options: StartCoreServerOptions = {}): Promise<CoreServerHandle> {
  const startedAtMs = Date.now();
  const identity = resolveRuntimeIdentity();
  const channel = options.channel ?? identity.channel;
  const paths = options.paths ?? resolveCorePaths({ identity });
  const repoRoot = options.repoRoot ?? resolveRepoRoot(import.meta.url);
  const bundled = readBundledCoreVersion(repoRoot);
  const coreVersion = options.coreVersion ?? bundled.version;
  const coreBuild = options.coreBuild ?? bundled.build;
  const bindHost = options.bindHost?.trim() || "127.0.0.1";
  const preferredPort = options.port ?? identity.port;
  const token = options.token ?? randomBytes(32).toString("hex");
  const shouldWriteControl = options.writeAppControl ?? true;
  const shouldLock = options.acquireLock ?? shouldWriteControl;
  const logger = options.logger ?? createConsoleLogger("core");
  const allowRemote =
    options.allowInsecureRemoteBind === true ||
    process.env.ANYSCREENDIVE_ALLOW_REMOTE_BIND === "1";
  if (!isLoopbackHostname(bindHost)) {
    if (!allowRemote) {
      throw new Error(
        `Refusing to bind Core to non-loopback host '${bindHost}'. ` +
          "Set allowInsecureRemoteBind: true or ANYSCREENDIVE_ALLOW_REMOTE_BIND=1 behind a TLS reverse proxy.",
      );
    }
    logger.warn(
      `WARNING: Binding Core to non-loopback host '${bindHost}' exposes the control plane over the network; terminate TLS externally.`,
    );
  }

  await ensureCoreDirs(paths);

  let lockHandle: Awaited<ReturnType<typeof acquireCoreLock>> | null = null;
  if (shouldLock) {
    lockHandle = await acquireCoreLock(paths.coreLockFile, { waitTimeoutMs: 500 });
    if (!lockHandle.ok && lockHandle.reason === "held" && lockHandle.owner && options.handoverExisting !== false) {
      const exited = await requestLockOwnerShutdown(paths.appControlFile, lockHandle.owner.pid, logger);
      if (exited) {
        lockHandle = await acquireCoreLock(paths.coreLockFile, { waitTimeoutMs: 1_500 });
      }
    }
    if (!lockHandle.ok) {
      throw new Error(
        lockHandle.reason === "held"
          ? `Another Core instance (pid=${lockHandle.owner?.pid ?? "unknown"}) holds ${paths.coreLockFile}`
          : `Unable to verify owner of ${paths.coreLockFile}`,
      );
    }
  }

  const settingsStore = new SettingsStore(paths.settingsFile);
  const authManager = new AuthCookieManager({
    token,
    bindHost,
    port: preferredPort,
    appName: identity.appName,
    secureCookie: options.secureCookie,
    extraAllowedHosts: options.extraAllowedHosts,
    extraAllowedOrigins: options.extraAllowedOrigins,
  });
  const compatTokenHeader =
    identity.appName !== "anyscreendive" && /^[A-Za-z0-9._-]+$/.test(identity.appName)
      ? `x-${identity.appName.toLowerCase()}-token`
      : null;
  const eventLoopMonitor = new EventLoopMonitor();
  eventLoopMonitor.start();

  let shuttingDown = false;
  let pluginsReady = false;
  let boundPort = preferredPort;
  let stopPromise: Promise<void> | null = null;

  const wsHub = new CoreWsHub({
    authManager,
    pingIntervalMs: options.wsPingIntervalMs ?? 15_000,
    onActivity: () => idleWatchdog.touchActivity(),
  });

  const runtime = new CoreRuntime({
    paths,
    repoRoot,
    skydiveDir: options.skydiveDir,
    builtInPluginsDir: options.builtInPluginsDir,
    channel,
    bindHost,
    coreVersion,
    coreBuild,
    token,
    settingsStore,
    hostEnv: process.env,
    wsHub,
    logger,
    getPort: () => boundPort,
    onActivity: () => idleWatchdog.touchActivity(),
  });

  const idleWatchdog = new IdleWatchdog({
    idleTimeoutMs: options.idleTimeoutMs ?? 0,
    getActivity: () => ({
      activeTasks: runtime.getActiveTaskCount() + runtime.sessionRegistry.getActiveSessionCount(),
      activeLeases: runtime.getActiveLeaseCount(),
      attachedClients: wsHub.attachedClientCount,
    }),
    onIdleShutdown: () => {
      logger.info("Idle timeout reached; shutting down Core daemon");
      void stop();
    },
  });

  const staticDirs: CoreStaticDirs = options.staticDirs ?? {
    workbenchDir: resolveDefaultWorkbenchDir(repoRoot),
    runsDir: paths.runsDir,
    chatMediaDir: paths.chatMediaDir,
  };

  const buildEndpointInfo = (): CoreEndpointInfo => ({
    pid: process.pid,
    port: boundPort,
    bindHost,
    token,
    channel,
    version: coreVersion,
    coreVersion,
    coreBuild,
    startedAt: toIsoTimestampUtc(startedAtMs),
  });

  const extContext: CoreExtensionContext = Object.freeze({
    paths,
    pluginRegistry: runtime.pluginRegistry.asExtensionRegistry(),
    settingsStore,
    wsHub,
    logger: runtime.logger,
    getEndpointInfo: () => buildEndpointInfo(),
    getDeviceActivity: (pluginId: string, deviceId: string) => runtime.getDeviceActivity(pluginId, deviceId),
    triggerHostResume: (reason: "wake" | "network_shift") => runtime.triggerHostResume(reason),
    registerWsUpgrade: (handler: CustomWsUpgradeHandler) => wsHub.registerWsUpgrade(handler),
  });

  const app = createCoreApp(
    {
      paths,
      channel,
      bindHost,
      coreVersion,
      coreBuild,
      startedAtMs,
      authManager,
      settingsStore,
      pluginRegistry: runtime.pluginRegistry,
      wsHub,
      eventLoopMonitor,
      logger: runtime.logger,
      staticDirs,
      compatTokenHeader,
      extContext,
      getCapabilities: () => runtime.getCapabilities(),
      getActiveTasks: () => runtime.getActiveTaskCount(),
      getActiveLeases: () => runtime.getActiveLeaseCount(),
      getPiLoaded: () => runtime.sessionRegistry.size > 0,
      isPluginsReady: () => pluginsReady,
      isShuttingDown: () => shuttingDown,
      onActivity: () => idleWatchdog.touchActivity(),
      onRequestShutdown: () => {
        void stop();
      },
      mountCoreRoutes: (honoApp) => runtime.mountRoutes(honoApp),
    },
    options.extHooks,
  );

  const server = createAdaptorServer({ fetch: app.fetch }) as HttpServer;
  wsHub.attach(server);
  try {
    boundPort = await listenServer(server, preferredPort, bindHost);
  } catch (err) {
    eventLoopMonitor.stop();
    wsHub.closeAll();
    if (lockHandle?.ok) await lockHandle.handle.release();
    throw err;
  }
  authManager.setPort(boundPort);

  const selfProbe = await probeProcessStartToken(process.pid);
  const selfStartToken = selfProbe.status === "alive" ? selfProbe.startToken : undefined;
  const baseUrl = `http://${formatLoopbackHost(bindHost)}:${boundPort}`;
  let endpointInfo: CoreEndpointInfo = {
    pid: process.pid,
    port: boundPort,
    bindHost,
    token,
    channel,
    version: coreVersion,
    coreVersion,
    coreBuild,
    ...(selfStartToken ? { startToken: selfStartToken } : {}),
    startedAt: toIsoTimestampUtc(startedAtMs),
  };

  if (shouldWriteControl) {
    endpointInfo = await writeAppControl(paths.appControlFile, endpointInfo);
  }

  idleWatchdog.start();
  if (options.loadPlugins !== false) {
    await runtime.startBackgroundServices();
  } else {
    await runtime.childRegistry.init();
    runtime.hostEvents.start();
  }
  pluginsReady = true;
  await options.extHooks?.onReady?.(extContext);

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    shuttingDown = true;
    const hardTimer = setTimeout(() => {
      logger.warn("Graceful shutdown exceeded 10s deadline; exiting forcefully");
      process.exit(1);
    }, SHUTDOWN_HARD_DEADLINE_MS);
    hardTimer.unref?.();

    stopPromise = (async () => {
      try {
        idleWatchdog.stop();
        runtime.abortActiveTasks();
        await runtime.waitForActiveTasks(3_500);
        await Promise.resolve(options.extHooks?.onStop?.()).catch(() => {});
        await runtime[Symbol.asyncDispose]();
        wsHub.closeAll();
        await new Promise<void>((resolve) => {
          const drainTimer = setTimeout(() => {
            server.closeAllConnections?.();
          }, 500);
          drainTimer.unref?.();
          server.close(() => {
            clearTimeout(drainTimer);
            resolve();
          });
          server.closeIdleConnections?.();
        });
        if (shouldWriteControl) {
          await removeAppControlIfOwned(paths.appControlFile, process.pid, selfStartToken).catch(() => {});
        }
        if (lockHandle?.ok) {
          await lockHandle.handle.release().catch(() => {});
        }
        eventLoopMonitor.stop();
      } finally {
        clearTimeout(hardTimer);
      }
    })();
    return stopPromise;
  };

  return {
    server,
    app,
    port: boundPort,
    bindHost,
    baseUrl,
    token,
    paths,
    endpointInfo,
    authManager,
    wsHub,
    pluginRegistry: runtime.pluginRegistry,
    runtime,
    stop,
  };
}

export async function runStandaloneDaemon(options: StartCoreServerOptions = {}): Promise<void> {
  let signalCount = 0;
  let activeHandle: CoreServerHandle | null = null;
  let pendingShutdown = false;
  let shutdownStarted = false;

  const daemonLogger = options.logger ?? createConsoleLogger("core");
  const beginShutdown = (sig: NodeJS.Signals) => {
    if (shutdownStarted || !activeHandle) return;
    shutdownStarted = true;
    daemonLogger.info(`Received ${sig}; initiating bounded 10s graceful shutdown`);
    void activeHandle.stop().then(() => process.exit(0));
  };

  let firstSignal: NodeJS.Signals = "SIGTERM";
  const onSignal = (sig: NodeJS.Signals) => {
    signalCount += 1;
    if (signalCount >= 2) {
      process.exit(1);
    }
    firstSignal = sig;
    pendingShutdown = true;
    if (activeHandle) {
      beginShutdown(sig);
    } else {
      daemonLogger.info(`Received ${sig} during startup; will shut down gracefully once initialized`);
    }
  };

  // Register signal handlers BEFORE acquiring locks, writing app-control.json, or loading plugins.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (process.platform === "win32") {
    process.on("SIGBREAK", onSignal);
  }

  activeHandle = await startCoreServer(options);
  if (pendingShutdown) {
    beginShutdown(firstSignal);
    return;
  }
  daemonLogger.info(`AnyScreenDive Core listening on ${activeHandle.baseUrl} (pid=${process.pid})`);
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  void runStandaloneDaemon().catch((err) => {
    console.error("[core] Fatal startup error:", err);
    process.exit(1);
  });
}

// Keep unused imports clean (re-export convenience for embedders).
export {
  createCoreApp,
  serveStaticFile,
  type CoreExtensionContext,
  type CoreExtensionHooks,
  type DeviceActivitySnapshot,
} from "./app.ts";
export { buildCapabilitiesSnapshot, detectRuntimes };
