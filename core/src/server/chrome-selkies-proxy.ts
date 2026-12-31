import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import { CORE_ERROR_CODES } from "@anyscreendive/protocol";
import { jsonError } from "./route-helpers.ts";
import type { CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface ChromeLiveViewEndpointInfo {
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
}

export interface ChromeSelkiesProxyDeps {
  resolveEndpoint(deviceId: string): ChromeLiveViewEndpointInfo | null;
  ensureEndpoint(deviceId: string): Promise<ChromeLiveViewEndpointInfo | null>;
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
  "x-app-control-token",
]);
const STRIPPED_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024;
const MAX_WS_PENDING_MESSAGES = 256;
const MAX_WS_PENDING_BYTES = 2 * 1024 * 1024;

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
  let decoded: string;
  try {
    decoded = decodeURIComponent(sub);
  } catch {
    return null;
  }
  if (!decoded.startsWith("/") || decoded.includes("\\") || decoded.includes("..") || decoded.includes("\0")) {
    return null;
  }
  if (!sub.startsWith("/") || sub.includes("\\") || sub.includes("..") || sub.includes("\0")) {
    return null;
  }
  return sub;
}

export function registerChromeSelkiesProxy(app: Hono, deps: ChromeSelkiesProxyDeps): void {
  app.all("/stream/selkies/:deviceId", (c) => {
    const deviceId = decodeSafeSegment(c.req.param("deviceId"));
    if (!deviceId) return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid deviceId");
    const reqUrl = new URL(c.req.url);
    return c.redirect(`/stream/selkies/${encodeURIComponent(deviceId)}/${reqUrl.search}`, 302);
  });

  app.all("/stream/selkies/:deviceId/*", async (c) => {
    const deviceId = decodeSafeSegment(c.req.param("deviceId"));
    if (!deviceId) return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid deviceId");
    const rawParam = c.req.param("deviceId");
    const encPrefix = `/stream/selkies/${encodeURIComponent(deviceId)}`;
    const rawPrefix = `/stream/selkies/${rawParam}`;
    const afterPrefix = c.req.path.startsWith(encPrefix)
      ? c.req.path.slice(encPrefix.length)
      : c.req.path.startsWith(rawPrefix)
        ? c.req.path.slice(rawPrefix.length)
        : "/";
    const subPath = sanitizeSubPath(afterPrefix);
    if (!subPath) return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid Selkies proxy path");

    let ep: ChromeLiveViewEndpointInfo | null = null;
    try {
      ep = await deps.ensureEndpoint(deviceId);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 503) {
        return c.json(
          {
            ok: false,
            errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE,
            error: err instanceof Error ? err.message : "Remote browser runtime is preparing",
            preparing: true,
          },
          503,
          { "Retry-After": "2" },
        );
      }
      return jsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, `Selkies live view failed for '${deviceId}'`);
    }
    if (!ep || ep.port <= 0) {
      return jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Selkies live view unavailable for '${deviceId}'`);
    }

    const reqUrl = new URL(c.req.url);
    const upstreamUrl = `http://${ep.host}:${ep.port}${ep.basePath}${subPath}${reqUrl.search}`;
    const fwdHeaders = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      if (!STRIPPED_REQ_HEADERS.has(key.toLowerCase())) {
        fwdHeaders.set(key, value);
      }
    });
    const method = c.req.method.toUpperCase();
    let reqBody: ArrayBuffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const lenHeader = Number(c.req.header("content-length") ?? "");
      if (Number.isFinite(lenHeader) && lenHeader > MAX_PROXY_BODY_BYTES) {
        return jsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Selkies proxy request body exceeds 8 MiB limit");
      }
      reqBody = await c.req.arrayBuffer();
      if (reqBody.byteLength > MAX_PROXY_BODY_BYTES) {
        return jsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Selkies proxy request body exceeds 8 MiB limit");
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
    } catch (err) {
      return jsonError(
        c,
        502,
        CORE_ERROR_CODES.SERVICE_UNAVAILABLE,
        `Upstream Selkies unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const outHeaders = new Headers();
    res.headers.forEach((value, key) => {
      if (!STRIPPED_RES_HEADERS.has(key.toLowerCase())) {
        outHeaders.set(key, value);
      }
    });
    outHeaders.set("X-Frame-Options", "SAMEORIGIN");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    const body = method === "HEAD" || res.status === 204 || res.status === 304 ? null : await res.arrayBuffer();
    return new Response(body, { status: res.status, headers: outHeaders });
  });
}

export function createSelkiesWsUpgradeHandler(deps: ChromeSelkiesProxyDeps): CustomWsUpgradeHandler {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  return (req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string): boolean => {
    const match = SELKIES_PREFIX_RE.exec(pathname);
    if (!match) return false;
    const deviceId = decodeSafeSegment(match[1]!);
    const subPath = sanitizeSubPath(match[2]);
    if (!deviceId || !subPath) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    const ep = deps.resolveEndpoint(deviceId);
    if (!ep || ep.port <= 0) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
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
      const upstreamWs = protocols?.length
        ? new WebSocket(upstreamUrl, protocols, { perMessageDeflate: false })
        : new WebSocket(upstreamUrl, { perMessageDeflate: false });
      const pending: Array<{ data: Buffer | string; isBinary: boolean; bytes: number }> = [];
      let pendingBytes = 0;
      let closed = false;
      const closeBoth = (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        pending.length = 0;
        pendingBytes = 0;
        try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, reason); } catch {}
        try {
          if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
            upstreamWs.close(code, reason);
          }
        } catch {}
      };
      upstreamWs.on("open", () => {
        pendingBytes = 0;
        for (const item of pending.splice(0)) {
          try { upstreamWs.send(item.data, { binary: item.isBinary }); } catch {}
        }
      });
      upstreamWs.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          try { clientWs.send(data, { binary: isBinary }); } catch { closeBoth(); }
        }
      });
      clientWs.on("message", (data, isBinary) => {
        const payload = isBinary
          ? (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data))
          : data.toString();
        const bytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
        if (upstreamWs.readyState === WebSocket.OPEN) {
          try { upstreamWs.send(payload, { binary: isBinary }); } catch { closeBoth(); }
        } else if (
          upstreamWs.readyState === WebSocket.CONNECTING &&
          pending.length < MAX_WS_PENDING_MESSAGES &&
          pendingBytes + bytes <= MAX_WS_PENDING_BYTES
        ) {
          pending.push({ data: payload, isBinary, bytes });
          pendingBytes += bytes;
        }
      });
      upstreamWs.on("close", (code, reason) => closeBoth(code === 1005 || code === 1006 ? 1011 : code, reason.toString()));
      upstreamWs.on("error", () => closeBoth(1011, "Upstream Selkies error"));
      clientWs.on("close", () => closeBoth());
      clientWs.on("error", () => closeBoth());
    });
    return true;
  };
}
