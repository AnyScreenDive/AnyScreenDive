import { randomBytes } from "node:crypto";
import fs, { existsSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo, Server as NetServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer, getRequestListener } from "@hono/node-server";
import type { Hono } from "hono";
import { Agent, fetch as undiciFetch } from "undici";
import {
  APP_CONTROL_TOKEN_HEADER,
  toIsoTimestampUtc,
  type BuildChannel,
  type CoreEndpointInfo,
} from "@anyscreendive/protocol";
import { buildCapabilitiesSnapshot } from "../config/capabilities.ts";
import { resolveRuntimeIdentity, type RuntimeIdentity } from "../config/identity.ts";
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
import type { AcmeDnsProvider } from "./acme.ts";
import { createCoreApp, type CoreExtensionContext, type CoreExtensionHooks, type CoreStaticDirs } from "./app.ts";
import { AuthCookieManager } from "./auth-cookie.ts";
import { probeProcessStartToken } from "./child-registry.ts";
import { acquireCoreLock } from "./instance-lock.ts";
import { PasswordStore } from "./password-store.ts";
import { CoreRuntime } from "./runtime-wiring.ts";
import { EventLoopMonitor, IdleWatchdog } from "./sleep-watchdog.ts";
import {
  collectLocalLanIps,
  computeCertSha256Fingerprint,
  computePemFileSha256,
  createDisabledTlsRuntime,
  resolveTlsMode,
} from "./tls-helpers.ts";
import type { MultiplexedTlsServer, TlsMode, TlsTier } from "./tls.ts";
import { CoreWsHub, type CustomWsUpgradeHandler, type RegisterWsUpgradeOptions } from "./ws-hub.ts";

export interface StartCoreServerOptions {
  readonly identity?: RuntimeIdentity;
  readonly appName?: string;
  readonly port?: number;
  readonly bindHost?: string;
  readonly remote?: boolean;
  readonly tlsMode?: TlsMode;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly publicHost?: string;
  readonly allowedHosts?: readonly string[];
  readonly allowInsecureHttp?: boolean;
  readonly allowInsecureRemoteBind?: boolean;
  readonly domain?: string;
  readonly acmeDirectory?: string;
  readonly acmeEmail?: string;
  readonly acmeHttpPort?: number;
  readonly acmeIp?: string;
  readonly acmeDnsProvider?: AcmeDnsProvider;
  readonly acmeDnsHook?: string;
  readonly secureCookie?: boolean;
  readonly initialPassword?: string;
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
  readonly server: HttpServer | NetServer;
  readonly app: Hono;
  readonly port: number;
  readonly bindHost: string;
  readonly protocol: "http" | "https";
  readonly tlsTier: TlsTier;
  readonly caCertPath: string | null;
  readonly setupUrl: string | null;
  readonly passwordStore: PasswordStore;
  readonly publicUrls: string[];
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

function formatUrlHost(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

function formatPortSuffix(protocol: "http" | "https", port: number): string {
  if ((protocol === "https" && port === 443) || (protocol === "http" && port === 80)) return "";
  return `:${port}`;
}

function buildPublicUrls(opts: {
  bindHost: string;
  port: number;
  protocol: "http" | "https";
  domain?: string;
  publicHost?: string;
}): string[] {
  const suffix = formatPortSuffix(opts.protocol, opts.port);
  const hosts = new Set<string>();
  if (opts.domain?.trim()) hosts.add(formatUrlHost(opts.domain));
  if (opts.publicHost?.trim()) hosts.add(formatUrlHost(opts.publicHost));
  if (opts.bindHost === "0.0.0.0" || opts.bindHost === "::") {
    for (const ip of collectLocalLanIps()) hosts.add(formatUrlHost(ip));
    hosts.add("127.0.0.1");
  } else {
    hosts.add(formatLoopbackHost(opts.bindHost));
  }
  return [...hosts].map((h) => `${opts.protocol}://${h}${suffix}`);
}

async function requestLockOwnerShutdown(
  appControlFile: string,
  ownerPid: number,
  logger: CoreLogger,
): Promise<boolean> {
  const info = await readAppControl(appControlFile);
  if (!info || info.pid !== ownerPid) return false;
  const host = formatLoopbackHost(info.bindHost);
  const protocol = info.protocol === "https" ? "https" : "http";
  const url = `${protocol}://${host}:${info.port}/api/v1/core/shutdown`;
  logger.info(`Requesting graceful shutdown of existing Core (pid=${ownerPid}, port=${info.port}) for lock handover`);
  let dispatcher: Agent | undefined;
  try {
    if (protocol === "https" && info.caCertPath && existsSync(info.caCertPath)) {
      dispatcher = new Agent({ connect: { ca: fs.readFileSync(info.caCertPath) } });
    }
    await undiciFetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        [APP_CONTROL_TOKEN_HEADER]: info.token,
        "Content-Type": "application/json",
      },
      body: "{}",
      dispatcher,
      signal: AbortSignal.timeout(3_000),
    }).catch(() => null);
  } finally {
    await dispatcher?.close().catch(() => {});
  }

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
  const identity = options.identity ?? resolveRuntimeIdentity({ appName: options.appName });
  const channel = options.channel ?? identity.channel;
  const paths = options.paths ?? resolveCorePaths({ identity });
  const repoRoot = options.repoRoot ?? resolveRepoRoot(import.meta.url);
  const bundled = readBundledCoreVersion(repoRoot);
  const coreVersion = options.coreVersion ?? bundled.version;
  const coreBuild = options.coreBuild ?? bundled.build;
  const bindHost = options.bindHost?.trim() || (options.remote ? "0.0.0.0" : "127.0.0.1");
  const preferredPort = options.port ?? identity.port;
  const token = options.token ?? randomBytes(32).toString("hex");
  const shouldWriteControl = options.writeAppControl ?? true;
  const shouldLock = options.acquireLock ?? shouldWriteControl;
  const logger = options.logger ?? createConsoleLogger("core");
  const tlsMode = resolveTlsMode(bindHost, options.tlsMode, options.remote === true);
  const allowInsecureHttp =
    options.allowInsecureHttp === true ||
    options.allowInsecureRemoteBind === true ||
    process.env.ANYSCREENDIVE_ALLOW_INSECURE_HTTP === "1" ||
    process.env.ANYSCREENDIVE_ALLOW_REMOTE_BIND === "1";
  if (!isLoopbackHostname(bindHost) && tlsMode === "off") {
    if (!allowInsecureHttp) {
      throw new Error(
        `Refusing to expose plaintext HTTP on non-loopback host '${bindHost}'. ` +
          "Use --tls auto (default for remote binds), or set allowInsecureHttp: true / ANYSCREENDIVE_ALLOW_INSECURE_HTTP=1 behind a TLS reverse proxy.",
      );
    }
    logger.warn(
      `WARNING: Binding Core to non-loopback host '${bindHost}' with plaintext HTTP; terminate TLS externally.`,
    );
  }

  const tls = tlsMode === "off" ? null : await import("./tls.ts");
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

  const tlsRuntime = tls
    ? await tls.resolveTlsRuntime({
        configDir: paths.configRoot,
        tlsMode,
        tlsCertPath: options.tlsCertPath,
        tlsKeyPath: options.tlsKeyPath,
        publicHost: options.publicHost,
        allowedHosts: options.allowedHosts,
        domain: options.domain,
        acmeDirectory: options.acmeDirectory,
        acmeEmail: options.acmeEmail,
        acmeHttpPort: options.acmeHttpPort,
        acmeIp: options.acmeIp,
        acmeDnsProvider: options.acmeDnsProvider,
        acmeDnsHook: options.acmeDnsHook,
        logger,
      })
    : createDisabledTlsRuntime();
  const protocol: "http" | "https" = tlsRuntime.enabled ? "https" : "http";
  const isWildcardBind = bindHost === "0.0.0.0" || bindHost === "::";
  const combinedExtraHosts = [
    ...(options.extraAllowedHosts ?? []),
    ...(options.allowedHosts ?? []),
    ...(options.publicHost ? [options.publicHost] : []),
    ...(options.domain ? [options.domain] : []),
    ...(options.acmeIp ? [options.acmeIp] : []),
  ];

  const settingsStore = new SettingsStore(paths.settingsFile);
  const passwordStore = new PasswordStore(paths.configRoot);
  await passwordStore.load();
  if (options.initialPassword !== undefined && options.initialPassword.length > 0) {
    await passwordStore.setPasswordForce(options.initialPassword);
  }
  const isRemoteMode = Boolean(options.remote) || !isLoopbackHostname(bindHost);
  const caFingerprintSha256 = tlsRuntime.caCertPem ? computeCertSha256Fingerprint(tlsRuntime.caCertPem) : null;
  const caPemSha256 = tlsRuntime.caCertPem ? computePemFileSha256(tlsRuntime.caCertPem) : null;
  const authManager = new AuthCookieManager({
    token,
    bindHost,
    port: preferredPort,
    appName: identity.appName,
    secureCookie: options.secureCookie ?? tlsRuntime.enabled,
    ticketTtlMs: tlsRuntime.enabled ? 300_000 : undefined,
    includeLanIps: tlsRuntime.enabled || isWildcardBind,
    extraAllowedHosts: combinedExtraHosts,
    extraAllowedOrigins: options.extraAllowedOrigins,
  });
  const { compatTokenHeader } = authManager;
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
    compatTokenHeader,
    protocol,
    caCertPath: tlsRuntime.caCertPath ?? undefined,
    caPemSha256,
    isRemoteMode: () => isRemoteMode,
    settingsStore,
    hostEnv: process.env,
    wsHub,
    logger,
    getPort: () => boundPort,
    onActivity: () => idleWatchdog.touchActivity(),
    extHooks: options.extHooks,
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

  const buildEndpointInfo = (): CoreEndpointInfo => {
    const publicUrls = buildPublicUrls({
      bindHost,
      port: boundPort,
      protocol,
      domain: options.domain,
      publicHost: options.publicHost,
    });
    return {
      pid: process.pid,
      port: boundPort,
      bindHost,
      protocol,
      tlsTier: tlsRuntime.tier,
      ...(tlsRuntime.caCertPath ? { caCertPath: tlsRuntime.caCertPath } : {}),
      publicUrls,
      token,
      channel,
      version: coreVersion,
      coreVersion,
      coreBuild,
      startedAt: toIsoTimestampUtc(startedAtMs),
    };
  };

  const extContext: CoreExtensionContext = Object.freeze({
    paths,
    pluginRegistry: runtime.pluginRegistry.asExtensionRegistry(),
    settingsStore,
    wsHub,
    logger: runtime.logger,
    getEndpointInfo: () => buildEndpointInfo(),
    getDeviceActivity: (pluginId: string, deviceId: string) => runtime.getDeviceActivity(pluginId, deviceId),
    triggerHostResume: (reason: "wake" | "network_shift") => runtime.triggerHostResume(reason),
    getTlsStatus: () => ({
      tlsEnabled: tlsRuntime.enabled,
      tlsTier: tlsRuntime.tier,
      caAvailable: Boolean(tlsRuntime.caCertPem),
      caFingerprintSha256,
      caPemSha256,
      publicUrls: buildPublicUrls({
        bindHost,
        port: boundPort,
        protocol,
        domain: options.domain,
        publicHost: options.publicHost,
      }),
    }),
    getAuthFlags: () => {
      const passwordConfigured = passwordStore.isConfigured();
      const setupRequired = Boolean(isRemoteMode && passwordStore && !passwordConfigured);
      return { passwordConfigured, setupRequired };
    },
    registerWsUpgrade: (handler: CustomWsUpgradeHandler, opts?: RegisterWsUpgradeOptions) =>
      wsHub.registerWsUpgrade(handler, opts),
  });

  let app: Hono;
  let httpServer: HttpServer | null = null;
  let muxServer: MultiplexedTlsServer | null = null;
  try {
    app = createCoreApp(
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
        passwordStore,
        isRemoteMode: () => isRemoteMode,
        getCapabilities: () => runtime.getCapabilities(),
        getActiveTasks: () => runtime.getActiveTaskCount(),
        getActiveLeases: () => runtime.getActiveLeaseCount(),
        getPiLoaded: () => runtime.sessionRegistry.size > 0,
        isPluginsReady: () => pluginsReady,
        isShuttingDown: () => shuttingDown,
        getTlsCaCertPem: () => tlsRuntime.caCertPem,
        getTlsStatus: () => ({
          tlsEnabled: tlsRuntime.enabled,
          tlsTier: tlsRuntime.tier,
          caAvailable: Boolean(tlsRuntime.caCertPem),
          caCertUrl: tlsRuntime.caCertPem ? "/tls/ca.crt" : null,
        }),
        onActivity: () => idleWatchdog.touchActivity(),
        onRequestShutdown: () => {
          void stop();
        },
        mountCoreRoutes: (honoApp) => runtime.mountRoutes(honoApp),
      },
      options.extHooks,
    );

    if (options.loadPlugins !== false) {
      await runtime.startBackgroundServices();
    } else {
      await runtime.childRegistry.init();
      runtime.hostEvents.start();
    }
    await options.extHooks?.registerPlugins?.(extContext);
    pluginsReady = true;

    if (tls && tlsRuntime.enabled && tlsRuntime.certPem && tlsRuntime.keyPem) {
      muxServer = tls.createMultiplexedTlsServer({
        certPem: tlsRuntime.certPem,
        keyPem: tlsRuntime.keyPem,
        getSecureContext: () => tlsRuntime.getSecureContext(),
        requestHandler: getRequestListener(app.fetch),
        wsHub,
        isAllowedHost: (host) => authManager.isAllowedHost(host),
        tlsTier: tlsRuntime.tier,
        caCertPem: tlsRuntime.caCertPem,
        caFingerprintSha256,
      });
      boundPort = await muxServer.listen(preferredPort, bindHost);
    } else {
      httpServer = createAdaptorServer({ fetch: app.fetch }) as HttpServer;
      wsHub.attach(httpServer);
      boundPort = await listenServer(httpServer, preferredPort, bindHost);
    }
    authManager.setPort(boundPort);
    await options.extHooks?.onReady?.(extContext);
  } catch (err) {
    await runtime[Symbol.asyncDispose]().catch(() => {});
    wsHub.closeAll();
    tlsRuntime.dispose();
    if (muxServer) {
      await muxServer.close().catch(() => {});
    } else if (httpServer?.listening) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    eventLoopMonitor.stop();
    if (lockHandle?.ok) await lockHandle.handle.release();
    throw err;
  }

  const selfProbe = await probeProcessStartToken(process.pid);
  const selfStartToken = selfProbe.status === "alive" ? selfProbe.startToken : undefined;
  const publicUrls = buildPublicUrls({
    bindHost,
    port: boundPort,
    protocol,
    domain: options.domain,
    publicHost: options.publicHost,
  });
  const baseUrl = publicUrls[0] ?? `${protocol}://${formatLoopbackHost(bindHost)}:${boundPort}`;
  const setupUrl =
    tlsRuntime.tier === "local-ca"
      ? (() => {
          try {
            const u = new URL(baseUrl);
            return `http://${u.host}/setup`;
          } catch {
            return `http://${formatLoopbackHost(bindHost)}:${boundPort}/setup`;
          }
        })()
      : null;
  let endpointInfo: CoreEndpointInfo = {
    pid: process.pid,
    port: boundPort,
    bindHost,
    protocol,
    tlsTier: tlsRuntime.tier,
    ...(tlsRuntime.caCertPath ? { caCertPath: tlsRuntime.caCertPath } : {}),
    publicUrls,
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
        tlsRuntime.dispose();
        if (muxServer) {
          await muxServer.close();
        } else if (httpServer) {
          const srv = httpServer;
          await new Promise<void>((resolve) => {
            const drainTimer = setTimeout(() => {
              srv.closeAllConnections?.();
            }, 500);
            drainTimer.unref?.();
            srv.close(() => {
              clearTimeout(drainTimer);
              resolve();
            });
            srv.closeIdleConnections?.();
          });
        }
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
    server: muxServer ? muxServer.rawServer : httpServer!,
    app,
    port: boundPort,
    bindHost,
    protocol,
    tlsTier: tlsRuntime.tier,
    caCertPath: tlsRuntime.caCertPath,
    setupUrl,
    passwordStore,
    publicUrls,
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

export function readEnvTlsOptions(options: StartCoreServerOptions): StartCoreServerOptions {
  const env = process.env;
  const rawMode = options.tlsMode ?? (env.ANYSCREENDIVE_TLS_MODE?.trim().toLowerCase() as TlsMode | undefined);
  const tlsMode = rawMode === "auto" || rawMode === "custom" || rawMode === "off" ? rawMode : undefined;
  const rawHosts = env.ANYSCREENDIVE_ALLOWED_HOSTS?.split(",").map((s) => s.trim()).filter(Boolean);
  const rawHttpPort = env.ANYSCREENDIVE_ACME_HTTP_PORT?.trim();
  const parsedHttpPort = rawHttpPort ? Number.parseInt(rawHttpPort, 10) : undefined;
  const rawDns = env.ANYSCREENDIVE_ACME_DNS_PROVIDER?.trim().toLowerCase();
  const acmeDnsProvider = options.acmeDnsProvider ?? (rawDns === "cloudflare" ? "cloudflare" : undefined);
  return {
    ...options,
    remote: options.remote ?? env.ANYSCREENDIVE_REMOTE === "1",
    bindHost: options.bindHost ?? (env.ANYSCREENDIVE_BIND_HOST?.trim() || undefined),
    tlsMode,
    tlsCertPath: options.tlsCertPath ?? (env.ANYSCREENDIVE_TLS_CERT?.trim() || undefined),
    tlsKeyPath: options.tlsKeyPath ?? (env.ANYSCREENDIVE_TLS_KEY?.trim() || undefined),
    publicHost: options.publicHost ?? (env.ANYSCREENDIVE_PUBLIC_HOST?.trim() || undefined),
    allowedHosts: options.allowedHosts ?? rawHosts,
    allowInsecureHttp: options.allowInsecureHttp ?? env.ANYSCREENDIVE_ALLOW_INSECURE_HTTP === "1",
    domain: options.domain ?? (env.ANYSCREENDIVE_DOMAIN?.trim() || undefined),
    acmeDirectory: options.acmeDirectory ?? (env.ANYSCREENDIVE_ACME_DIRECTORY?.trim() || undefined),
    acmeEmail: options.acmeEmail ?? (env.ANYSCREENDIVE_ACME_EMAIL?.trim() || undefined),
    acmeHttpPort:
      options.acmeHttpPort ??
      (parsedHttpPort !== undefined && Number.isFinite(parsedHttpPort) && parsedHttpPort >= 0
        ? parsedHttpPort
        : undefined),
    acmeIp: options.acmeIp ?? (env.ANYSCREENDIVE_ACME_IP?.trim() || undefined),
    acmeDnsProvider,
    acmeDnsHook: options.acmeDnsHook ?? (env.ANYSCREENDIVE_ACME_DNS_HOOK?.trim() || undefined),
    initialPassword: options.initialPassword ?? (env.ANYSCREENDIVE_PASSWORD || undefined),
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

  activeHandle = await startCoreServer(readEnvTlsOptions(options));
  if (pendingShutdown) {
    beginShutdown(firstSignal);
    return;
  }
  daemonLogger.info(
    `AnyScreenDive Core listening on ${activeHandle.baseUrl} (pid=${process.pid}, tls=${activeHandle.tlsTier})`,
  );
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const base = path.basename(selfPath);
  if (base !== "core.mjs" && base !== "index.ts") return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(selfPath);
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
