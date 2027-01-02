import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { matchedRoutes } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type {
  AppDescriptor,
  AuthStatusResponse,
  BuildChannel,
  CapabilitiesSnapshot,
  CoreEndpointInfo,
  CoreHealthResponse,
  TlsTier,
} from "@anyscreendive/protocol";
import {
  APP_CONTROL_TOKEN_HEADER,
  AppDescriptorSchema,
  AuthSessionRequestSchema,
  ChangePasswordRequestSchema,
  CORE_ERROR_CODES,
  SetupPasswordRequestSchema,
  toIsoTimestampUtc,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import type { SettingsStore } from "../config/settings.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { CoreLogger } from "../shared/utils.ts";
import type { AuthCookieManager } from "./auth-cookie.ts";
import type {
  AuthStatusRequestInfo,
  CoreExtensionContext,
  CoreExtensionHooks,
  CorePiExtensionHooks,
  CoreSkydiveExtensionHooks,
  CoreWsExtensionHooks,
  CustomWsUpgradeContext,
  DeviceActivitySnapshot,
  PiOutputTrimPolicy,
  PiSessionFetchContext,
  PiSystemPromptContext,
  ResolvedDeviceAlias,
  SkydiveLaunchOverride,
  SkydiveLaunchRequest,
  SkydiveWebFixtureContext,
  SocketAuthMeta,
  WrappedSessionFetchHandle,
} from "./extension-types.ts";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PasswordStoreError,
  type PasswordStore,
} from "./password-store.ts";
import { installRouteErrorHandler, jsonError, jsonValidator } from "./route-helpers.ts";
import type { EventLoopMonitor } from "./sleep-watchdog.ts";
import { serveStaticFile } from "./static.ts";
import { computeCertSha256Fingerprint, computePemFileSha256 } from "./tls-helpers.ts";
import type { CoreWsHub, CustomWsUpgradeHandler, RegisterWsUpgradeOptions } from "./ws-hub.ts";

export { serveStaticFile };
export type {
  AuthStatusRequestInfo,
  CoreExtensionContext,
  CoreExtensionHooks,
  CorePiExtensionHooks,
  CoreSkydiveExtensionHooks,
  CoreWsExtensionHooks,
  CustomWsUpgradeContext,
  DeviceActivitySnapshot,
  PiOutputTrimPolicy,
  PiSessionFetchContext,
  PiSystemPromptContext,
  ResolvedDeviceAlias,
  SkydiveLaunchOverride,
  SkydiveLaunchRequest,
  SkydiveWebFixtureContext,
  SocketAuthMeta,
  WrappedSessionFetchHandle,
};

export interface CoreStaticDirs {
  readonly workbenchDir?: string | null;
  readonly runsDir?: string | null;
  readonly chatMediaDir?: string | null;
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
  readonly compatTokenHeader?: string | null;
  readonly extContext?: CoreExtensionContext;
  readonly passwordStore?: PasswordStore;
  isRemoteMode?(): boolean;
  getCapabilities(): Promise<CapabilitiesSnapshot>;
  getActiveTasks?(): number;
  getActiveLeases?(): number;
  getPiLoaded?(): boolean;
  isPluginsReady?(): boolean;
  isShuttingDown?(): boolean;
  getTlsCaCertPem?(): string | null;
  getTlsStatus?(): {
    readonly tlsEnabled: boolean;
    readonly tlsTier: TlsTier;
    readonly caAvailable: boolean;
    readonly caCertUrl: string | null;
  };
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

interface ResolvedStaticMatch {
  readonly canonicalRoot: string;
  readonly resolvedPath: string | null;
}

const RESERVED_PREFIX_RE = /^\/(?:api|ws|auth|runs|chat-media|internal|stream|devtools)(?:\/|$)/;

async function resolveStaticWorkbenchFile(
  rootDir: string | null | undefined,
  reqPath: string,
  method: string,
): Promise<ResolvedStaticMatch | null> {
  if (!rootDir || (method !== "GET" && method !== "HEAD")) return null;
  if (RESERVED_PREFIX_RE.test(reqPath)) return null;
  const canonicalRoot = await realpath(rootDir).catch(() => null);
  if (!canonicalRoot) return null;
  if (reqPath === "/" || reqPath === "/index.html") {
    return { canonicalRoot, resolvedPath: null };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const candidate = path.resolve(canonicalRoot, decoded.replace(/^\/+/, ""));
  const realCandidate = await realpath(candidate).catch(() => null);
  if (!realCandidate) return null;
  const rel = path.relative(canonicalRoot, realCandidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const info = await stat(realCandidate).catch(() => null);
  return info?.isFile() ? { canonicalRoot, resolvedPath: realCandidate } : null;
}

function isAuthAllowlisted(pathname: string, method: string, hasPushTicket = false): boolean {
  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/health" ||
      pathname === "/api/v1/health" ||
      pathname === "/favicon.ico" ||
      pathname === "/tls/ca.crt" ||
      pathname === "/profiles/push.sh" ||
      pathname === "/profiles/push.ps1" ||
      pathname === "/api/v1/auth/status")
  ) {
    return true;
  }
  if (method === "GET" && pathname === "/auth/bootstrap") {
    return true;
  }
  if (method === "POST" && (pathname === "/api/v1/auth/session" || pathname === "/api/v1/auth/setup-password")) {
    return true;
  }
  if (
    method === "POST" &&
    hasPushTicket &&
    /^\/api\/v1\/plugins\/[^/]+\/profiles\/push$/.test(pathname)
  ) {
    return true;
  }
  return false;
}

function getClientIp(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress?.trim() || "unknown";
}

const AUTH_STATUS_STRIPPED_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

function sanitizeAuthStatusHeaders(
  rawHeaders: Record<string, string>,
  extraStripHeaders?: readonly (string | null | undefined)[],
): Readonly<Record<string, string>> {
  const blocked = new Set(AUTH_STATUS_STRIPPED_HEADERS);
  blocked.add(APP_CONTROL_TOKEN_HEADER.toLowerCase());
  for (const name of extraStripHeaders ?? []) {
    if (name?.trim()) blocked.add(name.trim().toLowerCase());
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (blocked.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return Object.freeze(out);
}

export function validateExtensionAppCatalog(
  rawCatalog: readonly AppDescriptor[] | undefined,
): readonly AppDescriptor[] {
  if (rawCatalog === undefined) return [];
  return z.array(AppDescriptorSchema).parse(rawCatalog);
}

export function createCoreApp(runtime: CoreAppRuntime, extHooks?: CoreExtensionHooks): Hono {
  if (extHooks?.appCatalog !== undefined) {
    validateExtensionAppCatalog(extHooks.appCatalog);
  }
  const app = new Hono();
  installRouteErrorHandler(app);

  const staticMatches = new WeakMap<Request, ResolvedStaticMatch>();
  const authExemptRequests = new WeakSet<Request>();
  const getTokenHeader = (c: Context) =>
    c.req.header(APP_CONTROL_TOKEN_HEADER) ??
    (runtime.compatTokenHeader ? c.req.header(runtime.compatTokenHeader) : undefined);

  const hasBearer = (c: Context) =>
    runtime.authManager.verifyBearerToken(c.req.header("authorization"), getTokenHeader(c));

  // Default-deny Host/Origin + Auth middleware protecting EVERY route including extension routes.
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "SAMEORIGIN");
    const pathname = c.req.path;
    const method = c.req.method.toUpperCase();
    const hasPushTicket = Boolean(c.req.header("x-profile-push-ticket")?.trim());
    const staticMatch = isAuthAllowlisted(pathname, method, hasPushTicket)
      ? null
      : await resolveStaticWorkbenchFile(runtime.staticDirs?.workbenchDir, pathname, method);
    if (staticMatch) staticMatches.set(c.req.raw, staticMatch);
    const allowNoAuth = isAuthAllowlisted(pathname, method, hasPushTicket) || staticMatch !== null;
    if (allowNoAuth && extHooks?.registerPreCoreRoutes) authExemptRequests.add(c.req.raw);

    const check = runtime.authManager.verifyHttpHeaders(
      {
        host: c.req.header("host"),
        origin: c.req.header("origin"),
        authorization: c.req.header("authorization"),
        tokenHeader: getTokenHeader(c),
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
    if (
      runtime.isShuttingDown?.() &&
      method === "POST" &&
      (pathname === "/api/v1/tasks" ||
        pathname === "/api/v1/sessions/send" ||
        pathname === "/api/v1/plugins/register" ||
        /^\/api\/v1\/devices\/[^/]+$/.test(pathname))
    ) {
      return jsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Core server is shutting down.");
    }
    await next();
    try {
      if (!c.res.headers.has("X-Content-Type-Options")) c.res.headers.set("X-Content-Type-Options", "nosniff");
      if (!c.res.headers.has("Referrer-Policy")) c.res.headers.set("Referrer-Policy", "no-referrer");
      if (!c.res.headers.has("X-Frame-Options")) c.res.headers.set("X-Frame-Options", "SAMEORIGIN");
    } catch {
      // Ignore immutable redirect responses.
    }
  });

  const buildHealth = (): CoreHealthResponse & { pluginsReady?: boolean } => {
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
      ...(runtime.isPluginsReady ? { pluginsReady: runtime.isPluginsReady() } : {}),
    };
  };

  app.get("/favicon.ico", (c) => {
    c.header("Content-Type", "image/svg+xml");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(FAVICON_SVG, 200);
  });
  app.get("/health", (c) => c.json(buildHealth()));
  app.get("/api/v1/health", (c) => c.json(buildHealth()));

  app.get("/tls/ca.crt", (c) => {
    const pem = runtime.getTlsCaCertPem?.() ?? null;
    if (!pem) {
      return jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, "Local root CA certificate is not available.");
    }
    c.header("Content-Type", "application/x-x509-ca-cert");
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(pem, 200);
  });

  const resolveAuthFlags = () => {
    const passwordConfigured = runtime.passwordStore?.isConfigured() ?? false;
    const setupRequired = Boolean((runtime.isRemoteMode?.() ?? false) && runtime.passwordStore && !passwordConfigured);
    return { passwordConfigured, setupRequired };
  };

  app.get("/api/v1/auth/status", async (c) => {
    const authenticated =
      hasBearer(c) || runtime.authManager.validateSessionCookie(c.req.header("cookie"));
    const tlsInfo = runtime.getTlsStatus?.() ?? {
      tlsEnabled: false,
      tlsTier: "off" as const,
      caAvailable: false,
      caCertUrl: null,
    };
    const caPem = runtime.getTlsCaCertPem?.() ?? null;
    const caFingerprintSha256 = caPem ? computeCertSha256Fingerprint(caPem) : null;
    const { passwordConfigured, setupRequired } = resolveAuthFlags();
    let extensions: Record<string, unknown> | undefined;
    if (extHooks?.contributeAuthStatusExtensions) {
      const reqInfo: AuthStatusRequestInfo = Object.freeze({
        method: c.req.method.toUpperCase(),
        path: c.req.path,
        authenticated,
        headers: sanitizeAuthStatusHeaders(c.req.header(), [runtime.compatTokenHeader]),
      });
      const contributed = await extHooks.contributeAuthStatusExtensions(
        reqInfo,
        Object.freeze({ authenticated }),
      );
      if (contributed && typeof contributed === "object" && !Array.isArray(contributed) && Object.keys(contributed).length > 0) {
        extensions = { ...contributed };
      }
    }
    const body: AuthStatusResponse = {
      ok: true,
      authenticated,
      tlsEnabled: tlsInfo.tlsEnabled,
      tlsTier: tlsInfo.tlsTier,
      caAvailable: tlsInfo.caAvailable,
      caCertUrl: tlsInfo.caCertUrl,
      ...(caFingerprintSha256 ? { caFingerprintSha256 } : {}),
      passwordConfigured,
      setupRequired,
      ...(extensions ? { extensions } : {}),
    };
    c.header("Cache-Control", "no-store");
    return c.json(body);
  });

  app.get("/api/v1/auth/session", (c) => {
    const authKind = hasBearer(c) ? "bearer" : "cookie";
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      authenticated: true,
      authKind,
      authMethod: authKind,
    });
  });

  app.delete("/api/v1/auth/session", (c) => {
    const cookieHeader = c.req.header("cookie");
    const revoked = runtime.authManager.revokeSessionFromCookie(cookieHeader);
    c.header("Cache-Control", "no-store");
    if (revoked.revokedSessionId) {
      for (const hdr of revoked.clearCookieHeaders) {
        c.header("Set-Cookie", hdr, { append: true });
      }
      const closedSockets = runtime.wsHub.closeAuthenticatedBrowserSockets({
        sessionId: revoked.revokedSessionId,
        code: 4001,
        reason: "Session ended",
      });
      return c.json({
        ok: true,
        authenticated: false,
        revokedSessions: 1,
        closedSockets,
      });
    }
    const revokeAll = c.req.query("all") === "1" || c.req.query("all") === "true";
    if (!revokeAll) {
      return c.json({
        ok: true,
        authenticated: true,
        revokedSessions: 0,
        closedSockets: 0,
      });
    }
    const revokedSessions = runtime.authManager.revokeAllSessions();
    const closedSockets = runtime.wsHub.closeAuthenticatedBrowserSockets({
      code: 4001,
      reason: "Session ended",
    });
    return c.json({
      ok: true,
      authenticated: false,
      revokedSessions,
      closedSockets,
    });
  });

  app.post("/api/v1/auth/setup-password", jsonValidator(SetupPasswordRequestSchema), async (c) => {
    const clientIp = getClientIp(c);
    const rate = runtime.authManager.checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSec));
      return jsonError(
        c,
        429,
        "RATE_LIMITED",
        `Too many failed attempts. Retry in ${rate.retryAfterSec}s.`,
      );
    }
    const store = runtime.passwordStore;
    if (!store) {
      return jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, "Remote passcode setup is not enabled.");
    }
    if (store.isConfigured()) {
      return jsonError(c, 409, "PASSWORD_ALREADY_SET", "Remote passcode has already been configured.");
    }
    if (!runtime.isRemoteMode?.()) {
      return jsonError(c, 403, "SETUP_NOT_REQUIRED", "Initial passcode setup is only available in remote mode.");
    }
    const { password, confirmPassword } = c.req.valid("json");
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      return jsonError(
        c,
        400,
        "INVALID_PASSWORD",
        `Passcode must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      );
    }
    if (password !== confirmPassword) {
      return jsonError(c, 400, "PASSWORD_MISMATCH", "Passcodes do not match.");
    }
    try {
      await store.setupInitialPassword(password);
    } catch (err) {
      if (err instanceof PasswordStoreError && err.code === "PASSWORD_ALREADY_SET") {
        return jsonError(c, 409, "PASSWORD_ALREADY_SET", err.message);
      }
      if (err instanceof PasswordStoreError) {
        return jsonError(c, 400, err.code, err.message);
      }
      throw err;
    }
    runtime.authManager.clearLoginFailures(clientIp);
    c.header("Set-Cookie", runtime.authManager.createSessionForBearer().setCookieHeader);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/v1/auth/session", jsonValidator(AuthSessionRequestSchema), async (c) => {
    const clientIp = getClientIp(c);
    const rate = runtime.authManager.checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSec));
      return jsonError(
        c,
        429,
        "RATE_LIMITED",
        `Too many failed login attempts. Retry in ${rate.retryAfterSec}s.`,
      );
    }
    const { password, token } = c.req.valid("json");
    let valid = false;
    if (password !== undefined) {
      if (runtime.passwordStore?.isConfigured()) {
        valid = await runtime.passwordStore.verifyPassword(password);
      }
      if (!valid) {
        valid = runtime.authManager.verifyTokenValue(password);
      }
    } else if (token !== undefined) {
      valid = runtime.authManager.verifyTokenValue(token);
    }
    if (!valid) {
      runtime.authManager.recordLoginFailure(clientIp);
      return jsonError(c, 401, CORE_ERROR_CODES.UNAUTHORIZED, "Invalid passcode or access token.");
    }
    runtime.authManager.clearLoginFailures(clientIp);
    c.header("Set-Cookie", runtime.authManager.createSessionForBearer().setCookieHeader);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/v1/auth/change-password", jsonValidator(ChangePasswordRequestSchema), async (c) => {
    const clientIp = getClientIp(c);
    const rate = runtime.authManager.checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSec));
      return jsonError(
        c,
        429,
        "RATE_LIMITED",
        `Too many failed attempts. Retry in ${rate.retryAfterSec}s.`,
      );
    }
    const store = runtime.passwordStore;
    if (!store) {
      return jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, "Remote passcode store is not available.");
    }
    const { currentPassword, newPassword, confirmPassword } = c.req.valid("json");
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      return jsonError(
        c,
        400,
        "INVALID_PASSWORD",
        `Passcode must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      );
    }
    if (newPassword !== confirmPassword) {
      return jsonError(c, 400, "PASSWORD_MISMATCH", "New passcodes do not match.");
    }
    try {
      await store.changePassword(currentPassword, newPassword);
    } catch (err) {
      if (err instanceof PasswordStoreError && err.code === "WRONG_CURRENT_PASSWORD") {
        runtime.authManager.recordLoginFailure(clientIp);
        return jsonError(c, 401, "WRONG_CURRENT_PASSWORD", err.message);
      }
      if (err instanceof PasswordStoreError && err.code === "PASSWORD_NOT_SET") {
        return jsonError(c, 409, "PASSWORD_NOT_SET", err.message);
      }
      if (err instanceof PasswordStoreError) {
        return jsonError(c, 400, err.code, err.message);
      }
      throw err;
    }
    const currentSessionId = runtime.authManager.extractSessionIdFromCookie(c.req.header("cookie"));
    runtime.authManager.clearLoginFailures(clientIp);
    runtime.authManager.revokeOtherSessions(currentSessionId);
    runtime.wsHub.closeAuthenticatedBrowserSockets({
      ...(currentSessionId ? { excludeSessionId: currentSessionId } : {}),
      code: 4001,
      reason: "Password changed",
    });
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true });
  });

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

  let extCtx: CoreExtensionContext | undefined;
  if (extHooks?.registerPreCoreRoutes || extHooks?.registerRoutes) {
    extCtx =
      runtime.extContext ??
      Object.freeze({
        paths: runtime.paths,
        pluginRegistry: runtime.pluginRegistry.asExtensionRegistry(),
        settingsStore: runtime.settingsStore,
        wsHub: runtime.wsHub,
        logger: runtime.logger,
        getEndpointInfo: () => ({
          pid: process.pid,
          port: runtime.authManager.getPort(),
          bindHost: runtime.bindHost,
          token: "",
          channel: runtime.channel,
          version: runtime.coreVersion,
          coreVersion: runtime.coreVersion,
          coreBuild: runtime.coreBuild,
          startedAt: toIsoTimestampUtc(runtime.startedAtMs),
        }),
        getDeviceActivity: () => ({ viewers: 0, tasks: 0, activeSessions: 0 }),
        triggerHostResume: async () => {},
        getTlsStatus: () => {
          const status = runtime.getTlsStatus?.();
          const caPem = runtime.getTlsCaCertPem?.() ?? null;
          return {
            tlsEnabled: status?.tlsEnabled ?? false,
            tlsTier: status?.tlsTier ?? "off",
            caAvailable: status?.caAvailable ?? false,
            caFingerprintSha256: caPem ? computeCertSha256Fingerprint(caPem) : null,
            ...(caPem ? { caPemSha256: computePemFileSha256(caPem) } : {}),
            publicUrls: [],
          };
        },
        getAuthFlags: () => resolveAuthFlags(),
        registerWsUpgrade: (handler: CustomWsUpgradeHandler, opts?: RegisterWsUpgradeOptions) =>
          runtime.wsHub.registerWsUpgrade(handler, opts),
      });
  }

  if (extCtx && extHooks?.registerPreCoreRoutes) {
    const preCoreRoutes = new Set<(typeof app.routes)[number]>();
    app.use("*", async (c, next) => {
      // Public Core and static paths must not confer an exemption on an extension handler.
      if (
        authExemptRequests.has(c.req.raw) &&
        matchedRoutes(c).some((route) => preCoreRoutes.has(route)) &&
        !hasBearer(c) &&
        !runtime.authManager.validateSessionCookie(c.req.header("cookie"))
      ) {
        return jsonError(c, 401, CORE_ERROR_CODES.UNAUTHORIZED, "Authentication required.");
      }
      await next();
    });
    const routeStart = app.routes.length;
    extHooks.registerPreCoreRoutes(app, extCtx);
    for (const route of app.routes.slice(routeStart)) preCoreRoutes.add(route);
  }
  runtime.mountCoreRoutes?.(app);
  if (extCtx) extHooks?.registerRoutes?.(app, extCtx);

  const dirs = runtime.staticDirs ?? {};
  app.all("/runs/*", (c) =>
    serveStaticFile(c.req.raw, dirs.runsDir ?? runtime.paths.runsDir, c.req.path.slice("/runs/".length), {
      immutable: false,
      securityMode: "report",
      reportDepth: 2,
    }),
  );
  app.all("/chat-media/*", (c) =>
    serveStaticFile(
      c.req.raw,
      dirs.chatMediaDir ?? runtime.paths.chatMediaDir,
      c.req.path.slice("/chat-media/".length),
      { immutable: true, securityMode: "untrusted" },
    ),
  );
  if (dirs.workbenchDir) {
    const workbenchDir = dirs.workbenchDir;
    app.all("/*", (c, next) => {
      const method = c.req.method.toUpperCase();
      const pathname = c.req.path;
      if ((method !== "GET" && method !== "HEAD") || RESERVED_PREFIX_RE.test(pathname)) {
        return next();
      }
      const isAsset = pathname.startsWith("/assets/");
      const hasExtension = path.posix.extname(pathname).length > 0;
      const match = staticMatches.get(c.req.raw);
      return serveStaticFile(c.req.raw, workbenchDir, pathname.replace(/^\/+/, ""), {
        immutable: isAsset || Boolean(c.req.query("v")),
        directoryIndex: !isAsset && (!hasExtension || pathname === "/index.html") ? "index.html" : undefined,
        ...(match ? { canonicalRoot: match.canonicalRoot, ...(match.resolvedPath ? { resolvedPath: match.resolvedPath } : {}) } : {}),
      });
    });
  }

  app.notFound((c) => jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Route not found: ${c.req.method} ${c.req.path}`));
  return app;
}
