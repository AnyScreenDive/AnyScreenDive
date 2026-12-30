import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  APP_CONTROL_TOKEN_HEADER,
  CORE_ERROR_CODES,
  SESSION_COOKIE_NAME,
  toIsoTimestampUtc,
  type IsoTimestampUtc,
} from "@anyscreendive/protocol";

export interface AuthCookieManagerOptions {
  readonly token: string;
  readonly bindHost?: string;
  readonly port?: number;
  readonly extraAllowedHosts?: readonly string[];
  readonly extraAllowedOrigins?: readonly string[];
  readonly secureCookie?: boolean;
  readonly ticketTtlMs?: number;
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
const DEFAULT_TICKET_TTL_MS = 30_000;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function sanitizeRedirectTarget(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) return "/";
  return trimmed;
}

function parseCookieHeader(header: string, name: string): string | undefined {
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k !== name) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function serializeSessionCookie(value: string, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export class AuthCookieManager {
  private readonly token: string;
  private readonly bindHost: string;
  private readonly extraHosts: Set<string>;
  private readonly extraOrigins: Set<string>;
  private readonly secureCookie: boolean;
  private readonly ticketTtlMs: number;
  private readonly tickets = new Map<string, TicketEntry>();
  private readonly sessions = new Set<string>();
  private port = 0;
  private allowedHosts = new Set<string>();

  constructor(opts: AuthCookieManagerOptions) {
    this.token = opts.token;
    this.bindHost = (opts.bindHost ?? "127.0.0.1").trim().toLowerCase();
    this.extraHosts = new Set((opts.extraAllowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
    this.extraOrigins = new Set(
      (opts.extraAllowedOrigins ?? []).map((o) => o.trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean),
    );
    this.secureCookie = opts.secureCookie ?? false;
    this.ticketTtlMs = Math.max(1_000, opts.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS);
    this.setPort(opts.port ?? 0);
  }

  setPort(port: number): void {
    this.port = port;
    const hosts = new Set(this.extraHosts);
    const names = new Set(["127.0.0.1", "localhost", "[::1]"]);
    if (this.bindHost && this.bindHost !== "0.0.0.0" && this.bindHost !== "::") {
      names.add(this.bindHost.includes(":") && !this.bindHost.startsWith("[") ? `[${this.bindHost}]` : this.bindHost);
    }
    for (const host of names) {
      hosts.add(host);
      if (port > 0) hosts.add(`${host}:${port}`);
    }
    this.allowedHosts = hosts;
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
    if (this.extraOrigins.has(norm)) return true;
    for (const host of this.allowedHosts) {
      if (norm === `http://${host}` || norm === `https://${host}`) return true;
    }
    return false;
  }

  verifyBearerToken(authHeader: string | undefined, tokenHeader?: string): boolean {
    if (tokenHeader && safeEqual(tokenHeader.trim(), this.token)) return true;
    const match = authHeader ? /^Bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    return Boolean(match && safeEqual(match[1]!.trim(), this.token));
  }

  private pruneTickets(nowMs: number): void {
    for (const [ticket, entry] of this.tickets) {
      if (nowMs >= entry.expiresAtMs) this.tickets.delete(ticket);
    }
  }

  issueBootstrapTicket(redirectTo?: string, ttlMs = this.ticketTtlMs): BootstrapTicket {
    const nowMs = Date.now();
    this.pruneTickets(nowMs);
    while (this.tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = randomBytes(24).toString("base64url");
    const expiresAtMs = nowMs + Math.max(1_000, ttlMs);
    this.tickets.set(ticket, {
      redirectTo: sanitizeRedirectTarget(redirectTo),
      expiresAtMs,
    });
    return {
      ticket,
      expiresAt: toIsoTimestampUtc(expiresAtMs),
      expiresAtMs,
    };
  }

  consumeBootstrapTicket(ticket: string | undefined): ConsumedTicket | null {
    if (!ticket) return null;
    const nowMs = Date.now();
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    this.pruneTickets(nowMs);
    if (!entry || nowMs >= entry.expiresAtMs) return null;
    const session = this.createSessionForBearer();
    return { ...session, redirectTo: entry.redirectTo };
  }

  createSessionForBearer(): { sessionId: string; setCookieHeader: string } {
    const sessionId = randomBytes(32).toString("hex");
    this.sessions.add(sessionId);
    return {
      sessionId,
      setCookieHeader: serializeSessionCookie(sessionId, this.secureCookie),
    };
  }

  validateSessionCookie(cookieHeader: string | undefined): boolean {
    if (!cookieHeader) return false;
    const sessionId = parseCookieHeader(cookieHeader, SESSION_COOKIE_NAME);
    return Boolean(sessionId && this.sessions.has(sessionId));
  }

  revokeAllSessions(): void {
    this.sessions.clear();
    this.tickets.clear();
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
    if ((!isWs || headers.origin !== undefined) && this.validateSessionCookie(headers.cookie)) {
      return { ok: true, status: okStatus, authMethod: "cookie" };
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
    return this.verify(
      {
        host: headerStr(hdr.host),
        origin: headerStr(hdr.origin),
        authorization: headerStr(hdr.authorization),
        tokenHeader: headerStr(hdr[APP_CONTROL_TOKEN_HEADER.toLowerCase()]),
        cookie: headerStr(hdr.cookie),
      },
      true,
      true,
    );
  }
}
