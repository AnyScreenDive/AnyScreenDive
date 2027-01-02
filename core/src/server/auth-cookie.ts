import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import { parse as parseCookies, serialize as serializeCookie } from "hono/utils/cookie";
import { LRUCache } from "lru-cache";
import {
  ANYSCREENDIVE_APP_NAME,
  APP_CONTROL_TOKEN_HEADER,
  CORE_ERROR_CODES,
  SESSION_COOKIE_NAME,
  toIsoTimestampUtc,
  type IsoTimestampUtc,
} from "@anyscreendive/protocol";
import { collectLocalLanIps } from "./tls-helpers.ts";

export interface AuthCookieManagerOptions {
  readonly token: string;
  readonly bindHost?: string;
  readonly port?: number;
  readonly appName?: string;
  readonly extraAllowedHosts?: readonly string[];
  readonly extraAllowedOrigins?: readonly string[];
  readonly secureCookie?: boolean;
  readonly ticketTtlMs?: number;
  readonly includeLanIps?: boolean;
  readonly cookieName?: string;
  readonly tokenHeader?: string;
  readonly now?: () => number;
  readonly allowPortlessLoopbackHost?: boolean;
}

export interface BootstrapTicket {
  readonly ticket: string;
  readonly expiresAt: IsoTimestampUtc;
  readonly expiresAtMs: number;
}

export interface ConsumedTicket {
  readonly sessionId: string;
  readonly setCookieHeader: string;
  readonly redirectTo: string;
}

export interface AuthCheckResult {
  readonly ok: boolean;
  readonly status: 101 | 200 | 401 | 403;
  readonly authMethod?: "bearer" | "cookie";
  readonly sessionId?: string;
  readonly errorCode?: string;
  readonly error?: string;
}

export interface AuthHeaderBag {
  readonly host?: string;
  readonly origin?: string;
  readonly authorization?: string;
  readonly tokenHeader?: string;
  readonly cookie?: string;
}

interface TicketEntry {
  readonly redirectTo: string;
  readonly expiresAtMs: number;
}

const MAX_PENDING_TICKETS = 256;
const MAX_ACTIVE_SESSIONS = 256;
const MAX_LOGIN_FAILURE_IPS = 1024;
const LOGIN_RATE_LIMIT_MAX_FAILURES = 10;
const LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_TICKET_TTL_MS = 30_000;
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface LoginRateEntry {
  count: number;
  resetAtMs: number;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

export function sanitizeRedirectTarget(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) return "/";
  return trimmed;
}

function serializeSessionCookie(value: string, secure: boolean, cookieName: string): string {
  return serializeCookie(cookieName, value, {
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    ...(secure ? { secure: true } : {}),
  });
}

function serializeClearedSessionCookie(secure: boolean, cookieName: string): string {
  return serializeCookie(cookieName, "", {
    path: "/",
    httpOnly: true,
    sameSite: "Strict",
    maxAge: 0,
    expires: new Date(0),
    ...(secure ? { secure: true } : {}),
  });
}

export class AuthCookieManager {
  readonly token: string;
  readonly compatTokenHeader: string | null;
  private readonly bindHost: string;
  private readonly primaryCookieName: string;
  private readonly primaryTokenHeader: string;
  private readonly compatCookieName: string | null;
  private readonly now: () => number;
  private readonly allowPortlessLoopbackHost: boolean;
  private readonly extraHosts: Set<string>;
  private readonly extraOrigins: Set<string>;
  private readonly secureCookie: boolean;
  private readonly ticketTtlMs: number;
  private readonly includeLanIps: boolean;
  private readonly tickets: LRUCache<string, TicketEntry>;
  private readonly sessions: LRUCache<string, true>;
  private readonly loginFailures: LRUCache<string, LoginRateEntry>;
  private port = 0;
  private allowedHosts = new Set<string>();
  private allowedOrigins = new Set<string>();

  constructor(opts: AuthCookieManagerOptions) {
    this.token = opts.token;
    this.bindHost = (opts.bindHost ?? "127.0.0.1").trim().toLowerCase();
    const rawApp = opts.appName?.trim();
    const edition = rawApp && rawApp !== ANYSCREENDIVE_APP_NAME && /^[A-Za-z0-9._-]+$/.test(rawApp) ? rawApp : null;
    const editionCookieName = edition ? `${edition}_session` : null;
    this.primaryCookieName = opts.cookieName?.trim() || editionCookieName || SESSION_COOKIE_NAME;
    this.compatCookieName = editionCookieName === this.primaryCookieName ? null : editionCookieName;
    this.primaryTokenHeader = (opts.tokenHeader?.trim() || APP_CONTROL_TOKEN_HEADER).toLowerCase();
    this.compatTokenHeader = edition ? `x-${edition.toLowerCase()}-token` : null;
    this.now = opts.now ?? Date.now;
    this.allowPortlessLoopbackHost = opts.allowPortlessLoopbackHost ?? false;
    this.extraHosts = new Set((opts.extraAllowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
    this.extraOrigins = new Set(
      (opts.extraAllowedOrigins ?? []).map((o) => o.trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean),
    );
    this.secureCookie = opts.secureCookie ?? false;
    this.ticketTtlMs = Math.max(1_000, opts.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS);
    this.includeLanIps = opts.includeLanIps ?? (this.bindHost === "0.0.0.0" || this.bindHost === "::");
    this.tickets = new LRUCache<string, TicketEntry>({ max: MAX_PENDING_TICKETS, ttl: this.ticketTtlMs });
    this.sessions = new LRUCache<string, true>({ max: MAX_ACTIVE_SESSIONS, ttl: DEFAULT_SESSION_TTL_MS });
    this.loginFailures = new LRUCache<string, LoginRateEntry>({
      max: MAX_LOGIN_FAILURE_IPS,
      ttl: LOGIN_RATE_LIMIT_WINDOW_MS,
    });
    this.setPort(opts.port ?? 0);
  }

  setPort(port: number): void {
    this.port = port;
    const hosts = new Set(this.extraHosts);
    const origins = new Set(this.extraOrigins);
    const names = new Set(["127.0.0.1", "localhost", "[::1]"]);
    if (this.bindHost && this.bindHost !== "0.0.0.0" && this.bindHost !== "::") {
      names.add(this.bindHost.includes(":") && !this.bindHost.startsWith("[") ? `[${this.bindHost}]` : this.bindHost);
    }
    if (this.includeLanIps || this.bindHost === "0.0.0.0" || this.bindHost === "::") {
      const hostname = os.hostname().trim().toLowerCase();
      if (hostname) names.add(hostname);
      for (const ip of collectLocalLanIps()) {
        names.add(ip.includes(":") ? `[${ip}]` : ip);
      }
    }
    for (const extraHost of this.extraHosts) {
      origins.add(`http://${extraHost}`);
      origins.add(`https://${extraHost}`);
      const hasPort = extraHost.startsWith("[")
        ? /\]:\d+$/.test(extraHost)
        : /:\d+$/.test(extraHost);
      if (!hasPort) {
        const bracketed = extraHost.includes(":") && !extraHost.startsWith("[") ? `[${extraHost}]` : extraHost;
        names.add(bracketed);
      }
    }
    for (const host of names) {
      if (port > 0 && port !== 80 && port !== 443) {
        hosts.add(`${host}:${port}`);
        origins.add(`http://${host}:${port}`);
        origins.add(`https://${host}:${port}`);
      } else if (port === 80) {
        hosts.add(host);
        hosts.add(`${host}:80`);
        origins.add(`http://${host}`);
        origins.add(`http://${host}:80`);
      } else if (port === 443) {
        hosts.add(host);
        hosts.add(`${host}:443`);
        origins.add(`https://${host}`);
        origins.add(`https://${host}:443`);
      } else {
        hosts.add(host);
        origins.add(`http://${host}`);
        origins.add(`https://${host}`);
      }
    }
    if (this.allowPortlessLoopbackHost) {
      hosts.add("127.0.0.1");
      hosts.add("localhost");
      hosts.add("[::1]");
    }
    this.allowedHosts = hosts;
    this.allowedOrigins = origins;
  }

  getPort(): number {
    return this.port;
  }

  isAllowedHost(host: string | undefined): boolean {
    const norm = host?.trim().toLowerCase() ?? "";
    return Boolean(norm) && this.allowedHosts.has(norm);
  }

  isAllowedOrigin(origin: string | undefined): boolean {
    const norm = origin?.trim().toLowerCase().replace(/\/+$/, "") ?? "";
    if (!norm || norm === "null") return false;
    return this.allowedOrigins.has(norm);
  }

  verifyTokenValue(candidate: string): boolean {
    return Boolean(candidate) && safeEqual(candidate.trim(), this.token);
  }

  checkLoginRateLimit(clientIp: string, nowMs = this.now()): { allowed: boolean; retryAfterSec: number } {
    const key = clientIp.trim() || "unknown";
    const entry = this.loginFailures.get(key);
    if (!entry || nowMs >= entry.resetAtMs) {
      if (entry) this.loginFailures.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= LOGIN_RATE_LIMIT_MAX_FAILURES) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1_000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordLoginFailure(clientIp: string, nowMs = this.now()): void {
    const key = clientIp.trim() || "unknown";
    const entry = this.loginFailures.get(key);
    if (!entry || nowMs >= entry.resetAtMs) {
      this.loginFailures.set(
        key,
        { count: 1, resetAtMs: nowMs + LOGIN_RATE_LIMIT_WINDOW_MS },
        { ttl: LOGIN_RATE_LIMIT_WINDOW_MS },
      );
      return;
    }
    entry.count += 1;
    this.loginFailures.set(key, entry, { ttl: Math.max(1_000, entry.resetAtMs - nowMs) });
  }

  clearLoginFailures(clientIp: string): void {
    this.loginFailures.delete(clientIp.trim() || "unknown");
  }

  verifyBearerToken(authHeader: string | undefined, tokenHeader?: string): boolean {
    if (tokenHeader && this.verifyTokenValue(tokenHeader)) return true;
    const match = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    return Boolean(match && this.verifyTokenValue(match[1]!));
  }

  issueBootstrapTicket(redirectTo?: string, ttlMs = this.ticketTtlMs): BootstrapTicket {
    const nowMs = this.now();
    const safeTtlMs = Math.max(1_000, ttlMs);
    const ticket = randomBytes(24).toString("base64url");
    const expiresAtMs = nowMs + safeTtlMs;
    this.tickets.set(
      ticket,
      {
        redirectTo: sanitizeRedirectTarget(redirectTo),
        expiresAtMs,
      },
      { ttl: safeTtlMs },
    );
    return {
      ticket,
      expiresAt: toIsoTimestampUtc(expiresAtMs),
      expiresAtMs,
    };
  }

  consumeBootstrapTicket(ticket: string | undefined): ConsumedTicket | null {
    if (!ticket) return null;
    const nowMs = this.now();
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!entry || nowMs >= entry.expiresAtMs) return null;
    const session = this.createSessionForBearer();
    return { ...session, redirectTo: entry.redirectTo };
  }

  createSessionForBearer(): { sessionId: string; setCookieHeader: string } {
    const sessionId = randomBytes(32).toString("hex");
    this.sessions.set(sessionId, true);
    return {
      sessionId,
      setCookieHeader: serializeSessionCookie(sessionId, this.secureCookie, this.primaryCookieName),
    };
  }

  extractSessionIdFromCookie(cookieHeader: string | undefined): string | null {
    if (!cookieHeader) return null;
    const parsed = parseCookies(cookieHeader);
    const sessionId =
      parsed[this.primaryCookieName] ??
      (this.compatCookieName ? parsed[this.compatCookieName] : undefined);
    return sessionId && this.sessions.has(sessionId) ? sessionId : null;
  }

  validateSessionCookie(cookieHeader: string | undefined): boolean {
    return this.extractSessionIdFromCookie(cookieHeader) !== null;
  }

  revokeSessionFromCookie(cookieHeader: string | undefined): {
    readonly revokedSessionId: string | null;
    readonly clearCookieHeaders: string[];
  } {
    let revokedSessionId: string | null = null;
    if (cookieHeader) {
      const parsed = parseCookies(cookieHeader);
      for (const name of [this.primaryCookieName, this.compatCookieName]) {
        if (!name) continue;
        const candidate = parsed[name];
        if (candidate) {
          if (this.sessions.has(candidate) && !revokedSessionId) {
            revokedSessionId = candidate;
          }
          this.sessions.delete(candidate);
        }
      }
    }
    const clearCookieHeaders = [serializeClearedSessionCookie(this.secureCookie, this.primaryCookieName)];
    if (this.compatCookieName) {
      clearCookieHeaders.push(serializeClearedSessionCookie(this.secureCookie, this.compatCookieName));
    }
    return { revokedSessionId, clearCookieHeaders };
  }

  revokeOtherSessions(keepSessionId?: string | null): number {
    let revoked = 0;
    for (const id of [...this.sessions.keys()]) {
      if (keepSessionId && id === keepSessionId) continue;
      this.sessions.delete(id);
      revoked += 1;
    }
    this.tickets.clear();
    return revoked;
  }

  revokeAllSessions(): number {
    const count = this.sessions.size;
    this.sessions.clear();
    this.tickets.clear();
    return count;
  }

  private verify(headers: AuthHeaderBag, requireAuth: boolean, isWs: boolean): AuthCheckResult {
    const okStatus: 101 | 200 = isWs ? 101 : 200;
    if (!this.isAllowedHost(headers.host)) {
      return {
        ok: false,
        status: 403,
        errorCode: CORE_ERROR_CODES.INVALID_HOST,
        error: `Disallowed Host: ${headers.host ?? "<missing>"}`,
      };
    }
    if (headers.origin !== undefined && !this.isAllowedOrigin(headers.origin)) {
      return {
        ok: false,
        status: 403,
        errorCode: CORE_ERROR_CODES.FORBIDDEN_ORIGIN,
        error: `Disallowed Origin: ${headers.origin}`,
      };
    }
    if (!requireAuth) return { ok: true, status: okStatus };
    if (this.verifyBearerToken(headers.authorization, headers.tokenHeader)) {
      return { ok: true, status: okStatus, authMethod: "bearer" };
    }
    if (!isWs || headers.origin !== undefined) {
      const sessionId = this.extractSessionIdFromCookie(headers.cookie);
      if (sessionId) {
        return { ok: true, status: okStatus, authMethod: "cookie", sessionId };
      }
    }
    return {
      ok: false,
      status: 401,
      errorCode: CORE_ERROR_CODES.UNAUTHORIZED,
      error: "Authentication required.",
    };
  }

  verifyHttpHeaders(headers: AuthHeaderBag, opts: { requireAuth?: boolean } = {}): AuthCheckResult {
    return this.verify(headers, opts.requireAuth !== false, false);
  }

  verifyWebSocketUpgrade(req: IncomingMessage): AuthCheckResult {
    const headerStr = (value: string | string[] | undefined) => (typeof value === "string" ? value : undefined);
    const hdr = req.headers;
    const defaultHeader = APP_CONTROL_TOKEN_HEADER.toLowerCase();
    const compatTok = this.compatTokenHeader ? headerStr(hdr[this.compatTokenHeader]) : undefined;
    const tokenHeader =
      headerStr(hdr[this.primaryTokenHeader]) ??
      (this.primaryTokenHeader !== defaultHeader ? headerStr(hdr[defaultHeader]) : undefined) ??
      compatTok;
    return this.verify(
      {
        host: headerStr(hdr.host),
        origin: headerStr(hdr.origin),
        authorization: headerStr(hdr.authorization),
        tokenHeader,
        cookie: headerStr(hdr.cookie),
      },
      true,
      true,
    );
  }
}
