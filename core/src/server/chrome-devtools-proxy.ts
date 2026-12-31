import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import { CORE_ERROR_CODES } from "@anyscreendive/protocol";
import { jsonError } from "./route-helpers.ts";
import type { CustomWsUpgradeHandler } from "./ws-hub.ts";

export interface ChromeDebugEndpointInfo {
  readonly cdpPort: number;
  readonly activeTargetId: string | null;
  readonly isScreencasting: boolean;
}

export interface ChromeDevToolsProxyDeps {
  resolveEndpoint(instanceId: string): ChromeDebugEndpointInfo | null;
  isHttps?: () => boolean;
}

const DEVTOOLS_PREFIX_RE = /^\/devtools\/chrome\/([^/]+)(\/.*)?$/;
const HTML_WS_URL_RE = /((?:ws|wss)=)([^"'&\s<>]+)/g;

function decodeSafeSegment(raw: string): string | null {
  try {
    const val = decodeURIComponent(raw);
    return !val || val.includes("/") || val.includes("\\") || val.includes("..") ? null : val;
  } catch {
    return null;
  }
}

function resolveRequestOrigin(hostHeader: string | undefined, protoHeader: string | undefined, fallbackHttps: boolean): {
  httpProto: "http" | "https";
  wsProto: "ws" | "wss";
  host: string;
} {
  const host = (hostHeader ?? "127.0.0.1").trim() || "127.0.0.1";
  const isHttps = protoHeader ? protoHeader.split(",")[0]!.trim().toLowerCase() === "https" : fallbackHttps;
  return { httpProto: isHttps ? "https" : "http", wsProto: isHttps ? "wss" : "ws", host };
}

function sanitizeSubPath(raw: string | undefined): string | null {
  const sub = raw && raw.length > 0 ? raw : "/json/list";
  if (!sub.startsWith("/") || sub.includes("\\") || sub.includes("..")) return null;
  return sub;
}

export function rewriteDevToolsWsUrl(
  rawWsUrl: string,
  instanceId: string,
  origin: { wsProto: "ws" | "wss"; host: string },
): string {
  try {
    const parsed = new URL(rawWsUrl);
    return `${origin.wsProto}://${origin.host}/devtools/chrome/${encodeURIComponent(instanceId)}${parsed.pathname}${parsed.search}`;
  } catch {
    return rawWsUrl;
  }
}

export function rewriteDevToolsJsonPayload(
  payload: unknown,
  instanceId: string,
  origin: { httpProto: "http" | "https"; wsProto: "ws" | "wss"; host: string },
): unknown {
  const encId = encodeURIComponent(instanceId);
  const rewriteItem = (item: unknown): unknown => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const rec = { ...(item as Record<string, unknown>) };
    if (typeof rec.webSocketDebuggerUrl === "string") {
      rec.webSocketDebuggerUrl = rewriteDevToolsWsUrl(rec.webSocketDebuggerUrl, instanceId, origin);
    }
    for (const key of ["devtoolsFrontendUrl", "devtoolsFrontendUrlCompat"] as const) {
      const val = rec[key];
      if (typeof val !== "string") continue;
      let rewritten = val
        .replace(
          /^https:\/\/chrome-devtools-frontend\.appspot\.com\/serve_rev\/@[^/]+\/([^?#]+)/i,
          `/devtools/$1`,
        )
        .replace(
          /([?&](?:ws|wss)=)(?:ws:\/\/|wss:\/\/)?127\.0\.0\.1:\d+(\/[^&\s]+)/i,
          (_m, prefix: string, wsPath: string) =>
            `${prefix.replace(/wss?=$/i, `${origin.wsProto}=`)}${origin.host}/devtools/chrome/${encId}${wsPath}`,
        )
        .replace(
          /([?&](?:ws|wss)=)(?:ws:\/\/|wss:\/\/)?([^&\s/]+)(\/devtools\/chrome\/[^&\s]+)/i,
          (_m, prefix: string, _oldHost: string, wsPath: string) =>
            `${prefix.replace(/wss?=$/i, `${origin.wsProto}=`)}${origin.host}${wsPath}`,
        );
      if (rewritten.startsWith("/devtools/") && !rewritten.startsWith(`/devtools/chrome/${encId}/`)) {
        rewritten = rewritten.replace(/^\/devtools\//, `/devtools/chrome/${encId}/devtools/`);
      }
      rec[key] = rewritten;
    }
    return rec;
  };
  if (Array.isArray(payload)) return payload.map(rewriteItem);
  return rewriteItem(payload);
}

export function rewriteDevToolsHtml(
  html: string,
  instanceId: string,
  origin: { wsProto: "ws" | "wss"; host: string },
): string {
  const encId = encodeURIComponent(instanceId);
  return html
    .replace(HTML_WS_URL_RE, (full, prefix: string, target: string) => {
      if (!/127\.0\.0\.1:\d+\/devtools\//i.test(target)) return full;
      const suffix = target.replace(/^(?:ws:\/\/|wss:\/\/)?127\.0\.0\.1:\d+/i, "");
      return `${prefix.replace(/wss?=$/i, `${origin.wsProto}=`)}${origin.host}/devtools/chrome/${encId}${suffix}`;
    })
    .replace(
      /(connect-src[^";]*?ws:\/\/127\.0\.0\.1:\*)([^";]*;)/i,
      `$1 ${origin.wsProto}://${origin.host}$2`,
    );
}

export function shouldSwallowStopScreencast(raw: string, isScreencasting: boolean): { swallow: true; ack: string } | { swallow: false } {
  if (!isScreencasting) return { swallow: false };
  try {
    const parsed = JSON.parse(raw) as { id?: unknown; method?: unknown };
    if (parsed && parsed.method === "Page.stopScreencast" && typeof parsed.id === "number") {
      return { swallow: true, ack: JSON.stringify({ id: parsed.id, result: {} }) };
    }
  } catch {
    // Non-JSON or malformed frame passes through unchanged.
  }
  return { swallow: false };
}

export function registerChromeDevToolsProxy(app: Hono, deps: ChromeDevToolsProxyDeps): void {
  app.all("/devtools/chrome/:instanceId/*", async (c) => {
    const instanceId = decodeSafeSegment(c.req.param("instanceId"));
    if (!instanceId) return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid instanceId");
    const ep = deps.resolveEndpoint(instanceId);
    if (!ep || ep.cdpPort <= 0) {
      return jsonError(c, 404, CORE_ERROR_CODES.NOT_FOUND, `Chrome instance '${instanceId}' debug endpoint unavailable`);
    }
    const prefix = `/devtools/chrome/${encodeURIComponent(instanceId)}`;
    const rawPrefix = `/devtools/chrome/${c.req.param("instanceId")}`;
    const afterPrefix = c.req.path.startsWith(prefix)
      ? c.req.path.slice(prefix.length)
      : c.req.path.startsWith(rawPrefix)
        ? c.req.path.slice(rawPrefix.length)
        : "/";
    const subPath = sanitizeSubPath(afterPrefix);
    if (!subPath) return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid DevTools proxy path");
    const reqUrl = new URL(c.req.url);
    const upstreamUrl = `http://127.0.0.1:${ep.cdpPort}${subPath}${reqUrl.search}`;
    const method = c.req.method.toUpperCase();
    const res = await fetch(upstreamUrl, {
      method,
      headers: { Accept: c.req.header("accept") ?? "*/*" },
      ...(method === "GET" || method === "HEAD" ? {} : { body: await c.req.arrayBuffer() }),
      signal: AbortSignal.timeout(10_000),
    });
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    const origin = resolveRequestOrigin(
      c.req.header("host"),
      c.req.header("x-forwarded-proto"),
      deps.isHttps?.() ?? reqUrl.protocol === "https:",
    );
    if (contentType.includes("application/json")) {
      const json = await res.json();
      const rewritten = rewriteDevToolsJsonPayload(json, instanceId, origin);
      return c.json(rewritten, res.status as 200);
    }
    if (contentType.includes("text/html")) {
      const html = await res.text();
      return c.html(rewriteDevToolsHtml(html, instanceId, origin), res.status as 200);
    }
    const body = await res.arrayBuffer();
    return new Response(body, {
      status: res.status,
      headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
    });
  });
}

export function createDevToolsWsUpgradeHandler(deps: ChromeDevToolsProxyDeps): CustomWsUpgradeHandler {
  const wss = new WebSocketServer({ noServer: true });
  return (req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string, ctx): boolean => {
    const match = DEVTOOLS_PREFIX_RE.exec(pathname);
    if (!match) return false;
    const instanceId = decodeSafeSegment(match[1]!);
    const subPath = sanitizeSubPath(match[2]);
    if (!instanceId || !subPath) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    const ep = deps.resolveEndpoint(instanceId);
    if (!ep || ep.cdpPort <= 0) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    const reqUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
    const upstreamUrl = `ws://127.0.0.1:${ep.cdpPort}${subPath}${reqUrl.search}`;

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      ctx?.trackAuthenticatedSocket(clientWs, "stream");
      const upstreamWs = new WebSocket(upstreamUrl);
      const pending: Array<{ data: Buffer | string; isBinary: boolean }> = [];
      let closed = false;
      const closeBoth = (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, reason); } catch {}
        try { if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) upstreamWs.close(code, reason); } catch {}
      };
      upstreamWs.on("open", () => {
        for (const item of pending.splice(0)) upstreamWs.send(item.data, { binary: item.isBinary });
      });
      upstreamWs.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
      });
      clientWs.on("message", (data, isBinary) => {
        const text = !isBinary ? data.toString() : "";
        if (!isBinary) {
          const curEp = deps.resolveEndpoint(instanceId) ?? ep;
          const decision = shouldSwallowStopScreencast(text, curEp.isScreencasting);
          if (decision.swallow) {
            if (clientWs.readyState === WebSocket.OPEN) clientWs.send(decision.ack);
            return;
          }
        }
        const payload = isBinary ? (Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)) : text;
        if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(payload, { binary: isBinary });
        else if (upstreamWs.readyState === WebSocket.CONNECTING) pending.push({ data: payload, isBinary });
      });
      upstreamWs.on("close", (code, reason) => closeBoth(code, reason.toString()));
      upstreamWs.on("error", () => closeBoth(1011, "Upstream CDP error"));
      clientWs.on("close", () => closeBoth());
      clientWs.on("error", () => closeBoth());
    });
    return true;
  };
}
