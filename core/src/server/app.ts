import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  APP_CONTROL_TOKEN_HEADER,
  CORE_ERROR_CODES,
  toIsoTimestampUtc,
  type BuildChannel,
  type CapabilitiesSnapshot,
  type CoreHealthResponse,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import type { SettingsStore } from "../config/settings.ts";
import type { PluginExtensionRegistry, PluginRegistry } from "../plugins/registry.ts";
import type { CoreLogger } from "../shared/utils.ts";
import type { AuthCookieManager } from "./auth-cookie.ts";
import { installRouteErrorHandler, jsonError, jsonValidator } from "./route-helpers.ts";
import type { EventLoopMonitor } from "./sleep-watchdog.ts";
import { serveStaticFile } from "./static.ts";
import type { CoreWsHub, CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface CoreStaticDirs {
  readonly workbenchDir?: string | null;
  readonly runsDir?: string | null;
  readonly chatMediaDir?: string | null;
}

/**
 * Narrow read-only context passed to the sole server extension hook (`registerRoutes`).
 * Deliberately excludes `authProvider` so auth stays default-deny behind Core middleware.
 */
export interface CoreExtensionContext {
  readonly pluginRegistry: PluginExtensionRegistry;
  readonly settingsStore: SettingsStore;
  readonly wsHub: CoreWsHub;
  readonly logger: CoreLogger;
  registerWsUpgrade(handler: CustomWsUpgradeHandler): () => void;
}

export interface CoreExtensionHooks {
  registerRoutes?(app: Hono, ctx: CoreExtensionContext): void;
}

export interface CoreAppRuntime {
  readonly paths: CorePaths;
  readonly channel: BuildChannel;
  readonly bindHost: string;
  readonly coreVersion: string;
  readonly coreBuild: string;
  readonly startedAtMs: number;
  readonly authManager: AuthCookieManager;
  readonly settingsStore: SettingsStore;
  readonly pluginRegistry: PluginRegistry;
  readonly wsHub: CoreWsHub;
  readonly eventLoopMonitor: EventLoopMonitor;
  readonly logger: CoreLogger;
  readonly staticDirs?: CoreStaticDirs;
  getCapabilities(): Promise<CapabilitiesSnapshot>;
  getActiveTasks?(): number;
  getActiveLeases?(): number;
  getPiLoaded?(): boolean;
  isShuttingDown?(): boolean;
  onActivity?(): void;
  onRequestShutdown?(): void;
  mountCoreRoutes?(app: Hono): void;
}

const TicketRequestSchema = z.object({
  redirectTo: z.string().optional(),
});

const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
  '<rect width="64" height="64" rx="14" fill="#111827"/>' +
  '<path d="M18 20L46 30L33 34L28 46Z" fill="#38bdf8"/></svg>';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

async function isStaticWorkbenchFile(rootDir: string | null | undefined, reqPath: string, method: string): Promise<boolean> {
  if (!rootDir || (method !== "GET" && method !== "HEAD")) return false;
  if (reqPath === "/" || reqPath === "/index.html") return true;
  if (/^\/(?:api|ws|auth|runs|chat-media|internal)(?:\/|$)/.test(reqPath)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return false;
  const canonicalRoot = await realpath(rootDir).catch(() => null);
  if (!canonicalRoot) return false;
  const candidate = path.resolve(canonicalRoot, decoded.replace(/^\/+/, ""));
  const realCandidate = await realpath(candidate).catch(() => null);
  if (!realCandidate) return false;
  const rel = path.relative(canonicalRoot, realCandidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const info = await stat(realCandidate).catch(() => null);
  return Boolean(info?.isFile());
}

function isAuthAllowlisted(pathname: string, method: string): boolean {
  if ((method === "GET" || method === "HEAD") && (pathname === "/health" || pathname === "/api/v1/health" || pathname === "/favicon.ico")) {
    return true;
  }
  if (method === "GET" && pathname === "/auth/bootstrap") {
    return true;
  }
  return false;
}

export function createCoreApp(runtime: CoreAppRuntime, extHooks?: CoreExtensionHooks): Hono {
  const app = new Hono();
  installRouteErrorHandler(app);

  const hasBearer = (c: Context) =>
    runtime.authManager.verifyBearerToken(
      c.req.header("authorization"),
      c.req.header(APP_CONTROL_TOKEN_HEADER),
    );

  // Default-deny Host/Origin + Auth middleware protecting EVERY route including extension routes.
  app.use("*", async (c, next) => {
    const pathname = c.req.path;
    const method = c.req.method.toUpperCase();
    const allowNoAuth =
      isAuthAllowlisted(pathname, method) ||
      (await isStaticWorkbenchFile(runtime.staticDirs?.workbenchDir, pathname, method));

    const check = runtime.authManager.verifyHttpHeaders(
      {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        tokenHeader: c.req.header(APP_CONTROL_TOKEN_HEADER),
        cookie: c.req.header("cookie"),
      },
      { requireAuth: !allowNoAuth },
    );
    if (!check.ok) {
      return jsonError(
        c,
        check.status as ContentfulStatusCode,
        check.errorCode ?? CORE_ERROR_CODES.UNAUTHORIZED,
        check.error ?? "Unauthorized",
      );
    }
    if (runtime.isShuttingDown?.() && method === "POST" && pathname === "/api/v1/tasks") {
      return jsonError(c, 503, CORE_ERROR_CODES.INTERNAL_ERROR, "Core server is shutting down.");
    }
    await next();
  });

  const buildHealth = (): CoreHealthResponse => {
    const mem = process.memoryUsage();
    return {
      ok: true,
      pid: process.pid,
      port: runtime.authManager.getPort(),
      channel: runtime.channel,
      version: runtime.coreVersion,
      coreVersion: runtime.coreVersion,
      build: runtime.coreBuild,
      coreBuild: runtime.coreBuild,
      startedAt: toIsoTimestampUtc(runtime.startedAtMs),
      uptimeSec: Math.max(0, round2((Date.now() - runtime.startedAtMs) / 1000)),
      rssMB: round2(mem.rss / 1_048_576),
      heapUsedMB: round2(mem.heapUsed / 1_048_576),
      piLoaded: runtime.getPiLoaded?.() ?? false,
      activeTasks: runtime.getActiveTasks?.() ?? 0,
      activeLeases: runtime.getActiveLeases?.() ?? 0,
      activePlugins: runtime.pluginRegistry.listPluginSummaries().filter((p) => p.status === "healthy").length,
      onlineDeviceCount: runtime.pluginRegistry.listPluginSummaries().reduce((sum, p) => sum + p.deviceCount, 0),
      attachedClients: runtime.wsHub.attachedClientCount,
      eventLoopDelayMs: runtime.eventLoopMonitor.snapshot(),
    };
  };

  app.get("/favicon.ico", (c) => {
    c.header("Content-Type", "image/svg+xml");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(FAVICON_SVG, 200);
  });
  app.get("/health", (c) => c.json(buildHealth()));
  app.get("/api/v1/health", (c) => c.json(buildHealth()));

  app.get("/auth/bootstrap", (c) => {
    const consumed = runtime.authManager.consumeBootstrapTicket(c.req.query("ticket"));
    if (!consumed) {
      return jsonError(c, 401, CORE_ERROR_CODES.INVALID_TICKET, "Bootstrap ticket is missing, expired, or already used.");
    }
    c.header("Set-Cookie", consumed.setCookieHeader);
    c.header("Cache-Control", "no-store");
    return c.redirect(consumed.redirectTo, 302);
  });

  app.post("/auth/bootstrap", (c) => {
    if (!hasBearer(c)) {
      return jsonError(c, 401, CORE_ERROR_CODES.UNAUTHORIZED, "Bearer token required.");
    }
    c.header("Set-Cookie", runtime.authManager.createSessionForBearer().setCookieHeader);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/v1/auth/ticket", jsonValidator(TicketRequestSchema), (c) => {
    if (!hasBearer(c)) {
      return jsonError(c, 401, CORE_ERROR_CODES.UNAUTHORIZED, "Bearer token required.");
    }
    const { redirectTo } = c.req.valid("json");
    const issued = runtime.authManager.issueBootstrapTicket(redirectTo);
    return c.json({
      ok: true,
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      bootstrapPath: `/auth/bootstrap?ticket=${encodeURIComponent(issued.ticket)}`,
    });
  });

  app.post("/api/v1/core/shutdown", (c) => {
    if (runtime.onRequestShutdown) {
      queueMicrotask(() => runtime.onRequestShutdown?.());
    }
    return c.json({ ok: true, shuttingDown: true });
  });

  runtime.mountCoreRoutes?.(app);

  if (extHooks?.registerRoutes) {
    const extCtx: CoreExtensionContext = Object.freeze({
      pluginRegistry: runtime.pluginRegistry.asExtensionRegistry(),
      settingsStore: runtime.settingsStore,
      wsHub: runtime.wsHub,
      logger: runtime.logger,
      registerWsUpgrade: (handler: CustomWsUpgradeHandler) => runtime.wsHub.registerWsUpgrade(handler),
    });
    extHooks.registerRoutes(app, extCtx);
  }

  const dirs = runtime.staticDirs ?? {};
  app.all("/runs/*", (c) =>
    serveStaticFile(c.req.raw, dirs.runsDir ?? runtime.paths.runsDir, c.req.path.slice("/runs/".length), {
      immutable: false,
    }),
  );
  app.all("/chat-media/*", (c) =>
    serveStaticFile(
      c.req.raw,
      dirs.chatMediaDir ?? runtime.paths.chatMediaDir,
      c.req.path.slice("/chat-media/".length),
      { immutable: true },
    ),
  );
  if (dirs.workbenchDir) {
    const workbenchDir = dirs.workbenchDir;
    app.all("/*", (c) =>
      serveStaticFile(c.req.raw, workbenchDir, c.req.path.replace(/^\/+/, ""), {
        immutable: c.req.path.startsWith("/assets/") || Boolean(c.req.query("v")),
        directoryIndex: "index.html",
      }),
    );
  }

  app.notFound((c) => jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Route not found: ${c.req.method} ${c.req.path}`));
  return app;
}
