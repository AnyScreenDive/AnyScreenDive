import type { Client as CdpClient } from "chrome-remote-interface";
import type { PageStateSnapshot } from "./dom-helpers.ts";
import { directLoopbackJsonGet } from "./process-safety.ts";
import { partitionCookiesForCdp, resolveMockPayload, type CookieInput, type WebNetworkState } from "./web-network.ts";

export interface ChromeTabInfo {
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
  readonly openerId?: string;
}

export class OspPluginError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly generation?: number;
  readonly fieldErrors?: Record<string, string>;

  constructor(
    status: number,
    errorCode: string,
    message: string,
    extra: { generation?: number; fieldErrors?: Record<string, string> } = {},
  ) {
    super(message);
    this.name = "OspPluginError";
    this.status = status;
    this.errorCode = errorCode;
    this.generation = extra.generation;
    this.fieldErrors = extra.fieldErrors;
  }
}

export const isDebuggablePageUrl = (url: string): boolean => !/^(?:chrome-extension|devtools):\/\//i.test(url.trim());
export const asRecord = (val: unknown): Record<string, unknown> | null =>
  val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
export const nonEmptyStr = (val: unknown): string | null =>
  typeof val === "string" && val.trim().length > 0 ? val.trim() : null;

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function listDebuggableTabs(cdpPort: number, activeId: string | null): Promise<ChromeTabInfo[] | null> {
  const raw = await directLoopbackJsonGet(`http://127.0.0.1:${cdpPort}/json/list`, 2_000).catch(() => null);
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: ChromeTabInfo[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || rec.type !== "page") continue;
    const tid = nonEmptyStr(rec.id);
    const url = String(rec.url ?? "").trim();
    if (!tid || !isDebuggablePageUrl(url) || seen.has(tid)) continue;
    seen.add(tid);
    out.push({
      targetId: tid,
      url,
      title: String(rec.title ?? ""),
      active: tid === activeId,
      ...(nonEmptyStr(rec.openerId) ? { openerId: nonEmptyStr(rec.openerId)! } : {}),
    });
  }
  return out;
}

export function upsertTab(tabs: readonly ChromeTabInfo[], tab: ChromeTabInfo): ChromeTabInfo[] {
  const idx = tabs.findIndex((t) => t.targetId === tab.targetId);
  if (idx < 0) return [...tabs, tab];
  const next = [...tabs];
  next[idx] = { ...next[idx]!, ...tab };
  return next;
}

export async function handleFetchRequestPaused(opts: {
  client: CdpClient;
  params: Record<string, unknown>;
  network: WebNetworkState;
  isCurrentClient: () => boolean;
  signal: AbortSignal;
}): Promise<void> {
  const requestId = nonEmptyStr(opts.params.requestId);
  const req = asRecord(opts.params.request);
  if (!requestId || !req) return;
  const url = String(req.url ?? "");
  const method = String(req.method ?? "GET").toUpperCase();
  const postData = typeof req.postData === "string" ? req.postData : "";
  const resourceType = typeof opts.params.resourceType === "string" ? opts.params.resourceType : "Other";

  const mockMatch = opts.network.matchMockAndRecord(url, method, postData);
  if (mockMatch) {
    const { rule, hitIndex } = mockMatch;
    if (rule.response.delayMs > 0) await abortableDelay(rule.response.delayMs, opts.signal);
    if (!opts.isCurrentClient()) return;
    if (rule.response.abort) {
      opts.network.networkLog.record({ url, method, status: 0, resourceType, mocked: true, tsMs: Date.now() });
      await opts.client.Fetch.failRequest({ requestId, errorReason: "Aborted" }).catch(() => {});
      return;
    }
    const { body, contentType } = resolveMockPayload(rule, hitIndex);
    const headerMap = new Map<string, { name: string; value: string }>();
    headerMap.set("content-type", { name: "content-type", value: contentType });
    for (const [k, v] of Object.entries(rule.response.headers)) {
      headerMap.set(k.toLowerCase(), { name: k, value: v });
    }
    opts.network.networkLog.record({ url, method, status: rule.response.status, resourceType, mocked: true, tsMs: Date.now() });
    await opts.client.Fetch.fulfillRequest({
      requestId,
      responseCode: rule.response.status,
      responseHeaders: [...headerMap.values()],
      body: Buffer.from(body, "utf8").toString("base64"),
    }).catch(() => {});
    return;
  }

  const mergedHeaders = opts.network.computeMergedHeaders(url, asRecord(req.headers) ?? {});
  await opts.client.Fetch.continueRequest({
    requestId,
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
  }).catch(() => {});
}

export function buildPageDiagnosticsPayload(
  info: PageStateSnapshot,
  network: WebNetworkState,
  currentUrl: string,
  generation: number,
): Record<string, unknown> {
  const inflight = network.getActiveInflight();
  const allResponses = network.networkLog.query();
  const now = Date.now();
  const recentResponses3s = allResponses.filter((r) => now - r.tsMs <= 3_000).length;
  const httpErrors = allResponses.filter((r) => r.status >= 400);
  const serious = httpErrors.filter(
    (r) => r.method !== "OPTIONS" && (r.status >= 500 || ["Document", "Script", "XHR", "Fetch"].includes(r.resourceType)),
  );
  const status =
    info.ready !== "complete" || inflight.length > 0 || recentResponses3s >= 2
      ? "network_loading"
      : (network.uncaughtExceptions.length > 0 || network.failedRequests.length > 0 || serious.length > 0) &&
          info.len < 220
        ? "error_detected"
        : "idle";
  return {
    status,
    url: info.href || currentUrl,
    title: info.title,
    readyState: info.ready,
    bodyTextLen: info.len,
    interactiveElements: info.links,
    inflightCount: inflight.length,
    inflightSample: inflight.slice(0, 5),
    recentResponses3s,
    totalResponses: allResponses.length,
    idleForS: network.getIdleSeconds(),
    uncaughtExceptionsCount: network.uncaughtExceptions.length,
    uncaughtExceptions: network.uncaughtExceptions.slice(-5),
    consoleErrorsCount: network.consoleErrors.length,
    consoleErrors: network.consoleErrors.slice(-5),
    failedRequestsCount: network.failedRequests.length,
    failedRequests: network.failedRequests.slice(-5),
    httpErrorsCount: httpErrors.length,
    httpErrors: httpErrors.slice(-5),
    mockSummary: network.getMockSummary(),
    generation,
  };
}

export async function applyCookiesViaCdp(
  client: CdpClient,
  cookies: readonly CookieInput[],
  defaultUrl: string,
): Promise<{ applied: number; expired: string[]; invalid: number; rejected: string[] }> {
  const { valid, expired, invalid } = partitionCookiesForCdp(cookies, { defaultUrl });
  let applied = 0;
  const rejected: string[] = [];
  if (valid.length > 0) {
    try {
      await client.Network.setCookies({ cookies: valid });
      applied = valid.length;
    } catch {
      for (const c of valid) {
        try {
          const res = await client.Network.setCookie(c);
          if (res.success !== false) applied += 1;
          else rejected.push(c.name);
        } catch {
          rejected.push(c.name);
        }
      }
    }
  }
  return { applied, expired: expired.map((c) => c.name), invalid: invalid.length, rejected };
}

export async function pickInitialPageTarget(cdpPort: number): Promise<{ targetId: string; url: string }> {
  const raw = await directLoopbackJsonGet(`http://127.0.0.1:${cdpPort}/json/list`, 2_500);
  if (Array.isArray(raw)) {
    const pages = raw.map(asRecord).filter((r): r is Record<string, unknown> => r !== null && r.type === "page");
    const picked = pages.find((p) => isDebuggablePageUrl(String(p.url ?? ""))) ?? pages[0];
    const tid = nonEmptyStr(picked?.id);
    if (tid) return { targetId: tid, url: String(picked?.url ?? "about:blank") };
  }
  const created = await directLoopbackJsonGet(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, 2_500).catch(() => null);
  const tid = nonEmptyStr(asRecord(created)?.id);
  if (!tid) throw new Error(`No debuggable page target on CDP port ${cdpPort}`);
  return { targetId: tid, url: "about:blank" };
}

export async function executeMappedCdpInput(
  client: CdpClient,
  cmds: ReturnType<typeof import("./input-map.ts").mapDeviceInputToCdp>,
  signal?: AbortSignal,
  onResize?: (width: number, height: number) => Promise<void>,
): Promise<boolean> {
  let dispatched = false;
  for (const cmd of cmds) {
    if (signal?.aborted) throw new OspPluginError(504, "PLUGIN_TIMEOUT", "Input aborted before dispatch");
    if (cmd.kind === "cdp") {
      await client.send(cmd.method as Parameters<CdpClient["send"]>[0], cmd.params as never);
      dispatched = true;
    } else if (cmd.kind === "history_back") {
      const hist = await client.Page.getNavigationHistory();
      const prev = hist.entries[hist.currentIndex - 1];
      if (prev) await client.Page.navigateToHistoryEntry({ entryId: prev.id });
      dispatched = true;
    } else if (cmd.kind === "clipboard" && cmd.paste && cmd.text) {
      await client.Input.insertText({ text: cmd.text });
      dispatched = true;
    } else if (cmd.kind === "resize" && onResize) {
      await onResize(cmd.width, cmd.height);
      dispatched = true;
    }
  }
  return dispatched;
}
