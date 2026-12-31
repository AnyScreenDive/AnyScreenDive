import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Context, Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import {
  APP_CONTROL_TOKEN_HEADER,
  CORE_ERROR_CODES,
  type OspLiveViewEndpoint,
  type OspResolveLiveViewOptions,
} from "@anyscreendive/protocol";
import type { CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface LiveViewProxyDeps {
  readonly compatTokenHeader?: string | null;
  isPluginAllowed?(pluginId: string): boolean;
  resolveLiveView(
    pluginId: string,
    deviceId: string,
    options?: OspResolveLiveViewOptions,
  ): Promise<OspLiveViewEndpoint | null> | OspLiveViewEndpoint | null;
}

const LIVE_VIEW_PREFIX_RE = /^\/stream\/live\/([^/]+)\/([^/]+)(\/.*)?$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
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

export function validateLoopbackUpstreamOrigin(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
    return url;
  } catch {
    return null;
  }
}

function normalizeUpstreamBasePath(raw: string | undefined): string | null {
  if (!raw || raw === "/") return "";
  if (!raw.startsWith("/") || raw.includes("\\") || raw.includes("..") || raw.includes("\0") || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

export function injectHtmlHeadSnippet(html: string, snippet: string | undefined): string {
  if (!snippet) return html;
  const match = /<head(?:\s[^>]*)?>/i.exec(html);
  if (!match) return `${snippet}${html}`;
  const insertAt = match.index + match[0].length;
  return `${html.slice(0, insertAt)}${snippet}${html.slice(insertAt)}`;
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

function sanitizeUpstreamRedirectLocation(
  rawLocation: string | null,
  originUrl: URL,
  basePath: string,
  proxyBasePath: string,
): string | null {
  if (!rawLocation) return null;
  const trimmed = rawLocation.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, `${originUrl.origin}${basePath}/`);
  } catch {
    return null;
  }
  if (resolved.origin !== originUrl.origin) return null;
  if (resolved.pathname === proxyBasePath || resolved.pathname.startsWith(`${proxyBasePath}/`)) {
    const proxySuffix = resolved.pathname.slice(proxyBasePath.length) || "/";
    if (!sanitizeSubPath(proxySuffix)) return null;
    return `${proxyBasePath}${proxySuffix}${resolved.search}${resolved.hash}`;
  }
  if (basePath && resolved.pathname !== basePath && !resolved.pathname.startsWith(`${basePath}/`)) {
    return null;
  }
  const suffix = basePath ? resolved.pathname.slice(basePath.length) || "/" : resolved.pathname;
  if (!sanitizeSubPath(suffix)) return null;
  return `${proxyBasePath}${suffix}${resolved.search}${resolved.hash}`;
}

export function registerLiveViewProxy(app: Hono, deps: LiveViewProxyDeps): void {
  const extraStripped = deps.compatTokenHeader?.trim().toLowerCase() || null;

  app.all("/stream/live/:pluginId/:deviceId", (c) => {
    const pluginId = decodeSafeSegment(c.req.param("pluginId"));
    const deviceId = decodeSafeSegment(c.req.param("deviceId"));
    if (!pluginId || !deviceId) return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid live-view target");
    if (deps.isPluginAllowed && !deps.isPluginAllowed(pluginId)) {
      return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Live view unavailable for '${pluginId}/${deviceId}'`);
    }
    const reqUrl = new URL(c.req.url);
    return c.redirect(`/stream/live/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/${reqUrl.search}`, 302);
  });

  app.all("/stream/live/:pluginId/:deviceId/*", async (c) => {
    const match = LIVE_VIEW_PREFIX_RE.exec(c.req.path);
    const pluginId = match ? decodeSafeSegment(match[1]!) : null;
    const deviceId = match ? decodeSafeSegment(match[2]!) : null;
    if (!match || !pluginId || !deviceId) {
      return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid live-view target");
    }
    const subPath = sanitizeSubPath(match[3]);
    if (!subPath) return proxyJsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid live-view proxy path");
    if (deps.isPluginAllowed && !deps.isPluginAllowed(pluginId)) {
      return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Live view unavailable for '${pluginId}/${deviceId}'`);
    }

    let ep: OspLiveViewEndpoint | null = null;
    try {
      ep = await deps.resolveLiveView(pluginId, deviceId, { ensureStarted: true });
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404) {
        return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Live view unavailable for '${pluginId}/${deviceId}'`);
      }
      if (status === 503) {
        return proxyJsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Remote display runtime is unavailable");
      }
      return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, `Live view failed for '${pluginId}/${deviceId}'`);
    }
    if (!ep) {
      return proxyJsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Live view unavailable for '${pluginId}/${deviceId}'`);
    }
    if (ep.state === "preparing") {
      return proxyJsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Remote display runtime is preparing", {
        headers: { "Retry-After": "2" },
        preparing: true,
      });
    }
    if (ep.state === "unavailable") {
      return proxyJsonError(c, 503, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Remote display runtime is unavailable");
    }
    const originUrl = validateLoopbackUpstreamOrigin(ep.upstreamOrigin);
    const basePath = normalizeUpstreamBasePath(ep.basePath);
    if (!originUrl || basePath === null) {
      return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Invalid loopback live-view endpoint");
    }

    const reqUrl = new URL(c.req.url);
    const upstreamUrl = `${originUrl.origin}${basePath}${subPath}${reqUrl.search}`;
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
        return proxyJsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Live-view proxy request body exceeds 8 MiB limit");
      }
      reqBody = await c.req.arrayBuffer();
      if (reqBody.byteLength > MAX_PROXY_BODY_BYTES) {
        return proxyJsonError(c, 413, CORE_ERROR_CODES.BAD_REQUEST, "Live-view proxy request body exceeds 8 MiB limit");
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
      return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Upstream live-view server unreachable");
    }

    const proxyBasePath = `/stream/live/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`;
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      const safeLoc = sanitizeUpstreamRedirectLocation(res.headers.get("location"), originUrl, basePath, proxyBasePath);
      if (!safeLoc) {
        return proxyJsonError(c, 502, CORE_ERROR_CODES.SERVICE_UNAVAILABLE, "Disallowed upstream live-view redirect");
      }
      return new Response(null, {
        status: res.status,
        headers: {
          Location: safeLoc,
          "Cache-Control": "no-store",
          "X-Frame-Options": "SAMEORIGIN",
          "Content-Security-Policy": "frame-ancestors 'self'",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const outHeaders = new Headers();
    res.headers.forEach((value, key) => {
      if (!STRIPPED_RES_HEADERS.has(key.toLowerCase())) {
        outHeaders.set(key, value);
      }
    });
    const isHtml = (outHeaders.get("content-type") ?? "").toLowerCase().includes("text/html");
    if (isHtml || res.status >= 400) {
      outHeaders.set("Cache-Control", "no-store");
    }
    outHeaders.set("X-Frame-Options", "SAMEORIGIN");
    outHeaders.set("Content-Security-Policy", "frame-ancestors 'self'");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    if (method === "HEAD" || res.status === 204 || res.status === 304) {
      return new Response(null, { status: res.status, headers: outHeaders });
    }
    if (isHtml && res.status === 200 && ep.injectHeadHtml) {
      const html = injectHtmlHeadSnippet(await res.text(), ep.injectHeadHtml);
      return new Response(html, { status: res.status, headers: outHeaders });
    }
    return new Response(await res.arrayBuffer(), { status: res.status, headers: outHeaders });
  });
}

function rejectUpgradeSocket(socket: Duplex, statusLine: string, extraHeaders = ""): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${statusLine}\r\n${extraHeaders}Cache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }
}

export function createLiveViewWsUpgradeHandler(deps: LiveViewProxyDeps): CustomWsUpgradeHandler {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
  return (req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string, ctx): boolean => {
    const match = LIVE_VIEW_PREFIX_RE.exec(pathname);
    if (!match) return false;
    const pluginId = decodeSafeSegment(match[1]!);
    const deviceId = decodeSafeSegment(match[2]!);
    const subPath = sanitizeSubPath(match[3]);
    if (!pluginId || !deviceId || !subPath) {
      rejectUpgradeSocket(socket, "400 Bad Request");
      return true;
    }
    if (deps.isPluginAllowed && !deps.isPluginAllowed(pluginId)) {
      rejectUpgradeSocket(socket, "404 Not Found");
      return true;
    }

    const noopSocketErr = () => {};
    socket.on("error", noopSocketErr);
    socket.pause();
    void Promise.resolve()
      .then(() => deps.resolveLiveView(pluginId, deviceId, { ensureStarted: false }))
      .then((ep) => {
        if (socket.destroyed) return;
        if (ctx && !ctx.revalidateAuth()) {
          rejectUpgradeSocket(socket, "401 Unauthorized");
          return;
        }
        if (!ep) {
          rejectUpgradeSocket(socket, "404 Not Found");
          return;
        }
        if (ep.state === "preparing") {
          rejectUpgradeSocket(socket, "503 Service Unavailable", "Retry-After: 2\r\n");
          return;
        }
        if (ep.state === "unavailable") {
          rejectUpgradeSocket(socket, "503 Service Unavailable");
          return;
        }
        const originUrl = validateLoopbackUpstreamOrigin(ep.upstreamOrigin);
        const basePath = normalizeUpstreamBasePath(ep.basePath);
        if (!originUrl || basePath === null) {
          rejectUpgradeSocket(socket, "502 Bad Gateway");
          return;
        }

        const reqUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
        const wsProto = originUrl.protocol === "https:" ? "wss:" : "ws:";
        const upstreamUrl = `${wsProto}//${originUrl.host}${basePath}${subPath}${reqUrl.search}`;
        const rawProtocols = req.headers["sec-websocket-protocol"];
        const protocols = typeof rawProtocols === "string"
          ? rawProtocols.split(",").map((p) => p.trim()).filter(Boolean)
          : undefined;

        socket.off("error", noopSocketErr);
        socket.resume();
        wss.handleUpgrade(req, socket, head, (clientWs) => {
          ctx?.trackAuthenticatedSocket(clientWs, "stream");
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
                closeBoth(1011, "Upstream live-view error");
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
          upstreamWs.on("error", () => closeBoth(1011, "Upstream live-view error"));
          clientWs.on("close", () => closeBoth());
          clientWs.on("error", () => closeBoth());
        });
      })
      .catch(() => {
        rejectUpgradeSocket(socket, "502 Bad Gateway");
      });
    return true;
  };
}
