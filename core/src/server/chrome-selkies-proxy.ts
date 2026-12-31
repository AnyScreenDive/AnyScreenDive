import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Context, Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import { APP_CONTROL_TOKEN_HEADER, CORE_ERROR_CODES } from "@anyscreendive/protocol";
import type { CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface ChromeLiveViewEndpointInfo {
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
}

export type ChromeLiveViewEndpointState = "ready" | "preparing" | "unavailable" | "not_found";

export interface ChromeSelkiesProxyDeps {
  readonly compatTokenHeader?: string | null;
  resolveEndpoint(deviceId: string): ChromeLiveViewEndpointInfo | null;
  ensureEndpoint(deviceId: string): Promise<ChromeLiveViewEndpointInfo | null>;
  getEndpointState?(deviceId: string): ChromeLiveViewEndpointState;
}

const SELKIES_PREFIX_RE = /^\/stream\/selkies\/([^/]+)(\/.*)?$/;
const STRIPPED_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
  APP_CONTROL_TOKEN_HEADER.toLowerCase(),
]);
const STRIPPED_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "set-cookie",
]);

const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_WS_PENDING_MESSAGES = 256;
const MAX_WS_PENDING_BYTES = 2 * 1024 * 1024;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export function toSafeWsCloseCode(code?: number): number | undefined {
  if (code === undefined) return undefined;
  if (code < 1000 || code > 4999 || code === 1004 || code === 1005 || code === 1006 || code === 1015) {
    return 1011;
  }
  return code;
}

function decodeSafeSegment(raw: string): string | null {
  try {
    const val = decodeURIComponent(raw);
    return !val || val.includes("/") || val.includes("\\") || val.includes("..") || val.includes("\0") ? null : val;
  } catch {
    return null;
  }
}

function sanitizeSubPath(raw: string | undefined): string | null {
  const sub = raw && raw.length > 0 ? raw : "/";
  if (!sub.startsWith("/") || sub.includes("\\") || sub.includes("..") || sub.includes("\0") || /%2f/i.test(sub)) {
    return null;
  }
  let cur = sub;
  for (let i = 0; i < 2; i += 1) {
    if (/%2f/i.test(cur)) return null;
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return null;
    }
    if (next === cur) break;
    if (!next.startsWith("/") || next.includes("\\") || next.includes("..") || next.includes("\0")) {
      return null;
    }
    cur = next;
  }
  if (/%2f|%25(?:2e|5c|00|2f|25)/i.test(cur)) return null;
  return sub;
}

function proxyJsonError(
  c: Context,
  status: 400 | 404 | 413 | 502 | 503,
  errorCode: string,
  error: string,
  extra?: { headers?: Record<string, string>; preparing?: boolean },
) {
  return c.json(
    {
      ok: false,
      errorCode,
      error,
      ...(extra?.preparing ? { preparing: true } : {}),
    },
    status,
    { ...NO_STORE_HEADERS, ...extra?.headers },
  );
}

export function registerChromeSelkiesProxy(app: Hono, deps: ChromeSelkiesProxyDeps): void {
  const extraStripped = deps.compatTokenHeader?.trim().toLowerCase() || null;

  app.all("/stream/selkies/:deviceId", (c) => {
    const deviceId = decodeSafeSegment(c.req.param("deviceId"));
    if (!deviceId) return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid deviceId");
    const reqUrl = new URL(c.req.url);
    return c.redirect(`/stream/selkies/${encodeURIComponent(deviceId)}/${reqUrl.search}`, 302);
  });

  app.all("/stream/selkies/:deviceId/*", async (c) => {
    const match = SELKIES_PREFIX_RE.exec(c.req.path);
    const deviceId = match ? decodeSafeSegment(match[1]!) : null;
    if (!match || !deviceId) return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid deviceId");
    const subPath = sanitizeSubPath(match[2]);
    if (!subPath) return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid Selkies proxy path");

    let ep: ChromeLiveViewEndpointInfo | null = null;
    try {
      ep = await deps.ensureEndpoint(deviceId);
    } catch (err) {
      const preparing = (err as { preparing?: boolean } | null)?.preparing === true;
      const status = (err as { status?: number } | null)?.status;
      if (preparing) {
        return proxyJsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Remote browser runtime is preparing", {
          headers: { "Retry-After": "2" },
          preparing: true,
        });
      }
      if (status === 404) {
        return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Selkies live view unavailable for '${deviceId}'`);
      }
      if (status === 503) {
        return proxyJsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Remote browser runtime is unavailable");
      }
      return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, `Selkies live view failed for '${deviceId}'`);
    }
    if (!ep || ep.port <= 0) {
      return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Selkies live view unavailable for '${deviceId}'`);
    }

    const reqUrl = new URL(c.req.url);
    const upstreamUrl = `http://${ep.host}:${ep.port}${ep.basePath}${subPath}${reqUrl.search}`;
    const fwdHeaders = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (!STRIPPED_REQ_HEADERS.has(lower) && lower !== extraStripped) {
        fwdHeaders.set(key, value);
      }
    });
    const method = c.req.method.toUpperCase();
    let reqBody: ArrayBuffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const lenHeader = Number(c.req.header("content-length") ?? "");
      if (Number.isFinite(lenHeader) && lenHeader > MAX_PROXY_BODY_BYTES) {
        return proxyJsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Selkies proxy request body exceeds 8 MiB limit");
      }
      reqBody = await c.req.arrayBuffer();
      if (reqBody.byteLength > MAX_PROXY_BODY_BYTES) {
        return proxyJsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Selkies proxy request body exceeds 8 MiB limit");
      }
    }
    let res: globalThis.Response;
    try {
      res = await fetch(upstreamUrl, {
        method,
        headers: fwdHeaders,
        redirect: "manual",
        ...(reqBody !== undefined ? { body: reqBody } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Upstream Selkies unreachable");
    }

    const outHeaders = new Headers();
    res.headers.forEach((value, key) => {
      if (!STRIPPED_RES_HEADERS.has(key.toLowerCase())) {
        outHeaders.set(key, value);
      }
    });
    if ((outHeaders.get("content-type") ?? "").toLowerCase().includes("text/html") || res.status >= 400) {
      outHeaders.set("Cache-Control", "no-store");
    }
    outHeaders.set("X-Frame-Options", "SAMEORIGIN");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    const body = method === "HEAD" || res.status === 204 || res.status === 304 ? null : await res.arrayBuffer();
    return new Response(body, { status: res.status, headers: outHeaders });
  });
}

export function createSelkiesWsUpgradeHandler(deps: ChromeSelkiesProxyDeps): CustomWsUpgradeHandler {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  return (req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string): boolean => {
    const match = SELKIES_PREFIX_RE.exec(pathname);
    if (!match) return false;
    const deviceId = decodeSafeSegment(match[1]!);
    const subPath = sanitizeSubPath(match[2]);
    if (!deviceId || !subPath) {
      socket.write("HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return true;
    }
    if (deps.getEndpointState?.(deviceId) === "preparing") {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
      return true;
    }
    const ep = deps.resolveEndpoint(deviceId);
    if (!ep || ep.port <= 0) {
      socket.write("HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return true;
    }
    const reqUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
    const upstreamUrl = `ws://${ep.host}:${ep.port}${ep.basePath}${subPath}${reqUrl.search}`;
    const rawProtocols = req.headers["sec-websocket-protocol"];
    const protocols = typeof rawProtocols === "string"
      ? rawProtocols.split(",").map((p) => p.trim()).filter(Boolean)
      : undefined;

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const wsOpts = { perMessageDeflate: false, maxPayload: MAX_WS_PAYLOAD_BYTES };
      const upstreamWs = protocols?.length
        ? new WebSocket(upstreamUrl, protocols, wsOpts)
        : new WebSocket(upstreamUrl, wsOpts);
      const pending: Array<{ data: Buffer | string; isBinary: boolean; bytes: number }> = [];
      let pendingBytes = 0;
      let closed = false;
      const safeClose = (ws: WebSocket, code?: number, reason?: string) => {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(code, reason);
          }
        } catch {
          try { ws.terminate(); } catch {}
        }
      };
      const closeBoth = (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        pending.length = 0;
        pendingBytes = 0;
        const safeCode = toSafeWsCloseCode(code);
        if (clientWs.readyState === WebSocket.OPEN) safeClose(clientWs, safeCode, reason);
        safeClose(upstreamWs, safeCode, reason);
      };
      upstreamWs.on("open", () => {
        pendingBytes = 0;
        for (const item of pending.splice(0)) {
          if (upstreamWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            closeBoth(1009, "Upstream buffer overflow");
            return;
          }
          try {
            upstreamWs.send(item.data, { binary: item.isBinary });
          } catch {
            closeBoth(1011, "Upstream Selkies error");
            return;
          }
        }
      });
      upstreamWs.on("message", (data, isBinary) => {
        if (clientWs.readyState !== WebSocket.OPEN) return;
        if (clientWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
          closeBoth(1009, "Client buffer overflow");
          return;
        }
        try {
          clientWs.send(data, { binary: isBinary });
        } catch {
          closeBoth(1011, "Client send failed");
        }
      });
      clientWs.on("message", (data, isBinary) => {
        const payload = isBinary
          ? (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data))
          : data.toString();
        const bytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
        if (upstreamWs.readyState === WebSocket.OPEN) {
          if (upstreamWs.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            closeBoth(1009, "Upstream buffer overflow");
            return;
          }
          try {
            upstreamWs.send(payload, { binary: isBinary });
          } catch {
            closeBoth(1011, "Upstream send failed");
          }
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          if (pending.length < MAX_WS_PENDING_MESSAGES && pendingBytes + bytes <= MAX_WS_PENDING_BYTES) {
            pending.push({ data: payload, isBinary, bytes });
            pendingBytes += bytes;
          } else {
            closeBoth(1009, "Pending buffer overflow");
          }
        }
      });
      upstreamWs.on("close", (code, reason) => closeBoth(toSafeWsCloseCode(code), reason.toString()));
      upstreamWs.on("error", () => closeBoth(1011, "Upstream Selkies error"));
      clientWs.on("close", () => closeBoth());
      clientWs.on("error", () => closeBoth());
    });
    return true;
  };
}
