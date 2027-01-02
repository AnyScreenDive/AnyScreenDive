import { OspPluginError } from "@anyscreendive/protocol";
import CDP, { type Client as CdpClient } from "chrome-remote-interface";
import {
  buildLocateElementsJs,
  buildPageTextJs,
  compactPageFormControlsForText,
  computePageTextControlsBudget,
  DEFAULT_PAGE_TEXT_CONTROL_LIMIT,
  MAX_PAGE_TEXT_PAYLOAD_JSON_CHARS,
  normalizePageFormControls,
  normalizeSelectOptions,
  type LocatedElement,
  type PageStateSnapshot,
  type PageTextResult,
} from "./dom-helpers.ts";
import { type CdpDownloadManager } from "./cdp-downloads.ts";
import { normalizeBrowserUrl } from "./browser-discovery.ts";
import { resolveLocateQueryCoords, type LocateCoordSpace } from "./input-map.ts";
import { parseImageDimensions } from "./jpeg-size.ts";
import { withCdpTimeout } from "./process-safety.ts";
import { capString, partitionCookiesForCdp, resolveMockStep, type CookieInput, type WebNetworkState } from "./web-network.ts";

export { OspPluginError } from "@anyscreendive/protocol";

export interface ChromeTabInfo {
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
  readonly openerId?: string;
}

export interface OpenedTabSummary {
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
  readonly openerId?: string;
  readonly openedAtMs: number;
}

export const MAX_RECENT_OPENED_TABS = 10;
export const MAX_DIAGNOSTIC_OPENED_TABS = 5;

export function recordOpenedTab(
  recent: readonly OpenedTabSummary[],
  entry: { readonly targetId: string; readonly url: string; readonly title: string; readonly openerId?: string; readonly openedAtMs: number },
  isCreated: boolean,
): OpenedTabSummary[] {
  const url = capString(entry.url, 160);
  const title = capString(entry.title, 80);
  const openerId = entry.openerId ? capString(entry.openerId, 80) : undefined;
  const idx = recent.findIndex((t) => t.targetId === entry.targetId);
  if (idx >= 0) {
    const prev = recent[idx]!;
    const next = [...recent];
    next[idx] = {
      ...prev,
      url: url || prev.url,
      title: title || prev.title,
      ...(openerId || prev.openerId ? { openerId: openerId ?? prev.openerId } : {}),
    };
    return next;
  }
  if (!isCreated) return [...recent];
  const next: OpenedTabSummary[] = [
    ...recent,
    {
      targetId: capString(entry.targetId, 80),
      url,
      title,
      ...(openerId ? { openerId } : {}),
      openedAtMs: entry.openedAtMs,
    },
  ];
  return next.length > MAX_RECENT_OPENED_TABS ? next.slice(-MAX_RECENT_OPENED_TABS) : next;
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
  const raw = await withCdpTimeout(
    CDP.List({ host: "127.0.0.1", port: cdpPort }),
    2_000,
    "CDP.List",
  ).catch(() => null);
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: ChromeTabInfo[] = [];
  for (const item of raw) {
    if (item.type !== "page") continue;
    const tid = nonEmptyStr(item.id);
    const url = String(item.url ?? "").trim();
    if (!tid || !isDebuggablePageUrl(url) || seen.has(tid)) continue;
    seen.add(tid);
    const openerId = nonEmptyStr(asRecord(item)?.openerId);
    out.push({
      targetId: tid,
      url,
      title: String(item.title ?? ""),
      active: tid === activeId,
      ...(openerId ? { openerId } : {}),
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

function findHeader(headers: Record<string, unknown>, name: string): string | null {
  return nonEmptyStr(Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]);
}

export async function handleFetchRequestPaused(opts: {
  client: CdpClient;
  params: Record<string, unknown>;
  network: WebNetworkState;
  downloads?: CdpDownloadManager;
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
  const requestHeaders = asRecord(req.headers) ?? {};
  const origin = findHeader(requestHeaders, "origin");
  const requestedMethod = method === "OPTIONS" ? findHeader(requestHeaders, "access-control-request-method") : null;
  const fulfill = async (responseCode: number, responseHeaders: Array<{ name: string; value: string }>, body = "") => {
    opts.network.markMockedResponse(url, method);
    opts.network.networkLog.record({ url, method, status: responseCode, resourceType, mocked: true, tsMs: Date.now() });
    await opts.client.Fetch.fulfillRequest({
      requestId,
      responseCode,
      responseHeaders,
      body: Buffer.from(body, "utf8").toString("base64"),
    }).catch(() => {});
  };

  const explicitOptions = method === "OPTIONS" && opts.network.hasExplicitMock(url, "OPTIONS", postData);
  const preflightRule =
    !explicitOptions && origin && requestedMethod ? opts.network.matchMockPreflight(url, requestedMethod) : null;
  if (preflightRule && origin && requestedMethod) {
    if (preflightRule.response.delayMs > 0) await abortableDelay(preflightRule.response.delayMs, opts.signal);
    if (!opts.isCurrentClient()) return;
    if (preflightRule.response.abort) {
      opts.network.networkLog.record({ url, method, status: 0, resourceType, mocked: true, tsMs: Date.now() });
      await opts.client.Fetch.failRequest({ requestId, errorReason: "Aborted" }).catch(() => {});
      return;
    }
    const headers = new Map<string, { name: string; value: string }>([
      ["access-control-allow-origin", { name: "access-control-allow-origin", value: origin }],
      ["access-control-allow-credentials", { name: "access-control-allow-credentials", value: "true" }],
      ["access-control-allow-methods", { name: "access-control-allow-methods", value: requestedMethod }],
      ["access-control-allow-headers", { name: "access-control-allow-headers", value: findHeader(requestHeaders, "access-control-request-headers") ?? "*" }],
      ["vary", { name: "vary", value: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" }],
    ]);
    for (const [name, value] of Object.entries(preflightRule.response.headers)) {
      const lower = name.toLowerCase();
      if (lower.startsWith("access-control-allow-") || lower === "vary") {
        headers.set(lower, { name, value });
      }
    }
    await fulfill(204, [...headers.values()]);
    return;
  }

  const mockMatch = opts.network.matchMockAndRecord(url, method, postData);
  if (mockMatch) {
    const { rule, hitIndex } = mockMatch;
    const step = resolveMockStep(rule, hitIndex);
    if (step.delayMs > 0) await abortableDelay(step.delayMs, opts.signal);
    if (!opts.isCurrentClient()) return;
    if (!step.passthrough) {
      if (step.abort) {
        opts.network.networkLog.record({ url, method, status: 0, resourceType, mocked: true, tsMs: Date.now() });
        await opts.client.Fetch.failRequest({ requestId, errorReason: "Aborted" }).catch(() => {});
        return;
      }
      const headers = new Map([["content-type", { name: "content-type", value: step.contentType }]]);
      if (origin) {
        headers.set("access-control-allow-origin", { name: "access-control-allow-origin", value: origin });
        headers.set("access-control-allow-credentials", { name: "access-control-allow-credentials", value: "true" });
        headers.set("vary", { name: "vary", value: "Origin" });
      }
      for (const [name, value] of Object.entries(step.headers)) {
        headers.set(name.toLowerCase(), { name, value });
      }
      await fulfill(step.status, [...headers.values()], step.body);
      return;
    }
  }

  const mergedHeaders = opts.network.computeMergedHeaders(url, requestHeaders);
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
  sinceMs?: number,
  downloads?: Pick<CdpDownloadManager, "count" | "getDiagnosticSummary">,
  tabInfo?: { readonly openTabsCount: number; readonly recentOpenedTabs: readonly OpenedTabSummary[] },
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
    ...(info.viewport ? { viewport: info.viewport } : {}),
    ...(typeof info.hasFocus === "boolean" ? { hasFocus: info.hasFocus } : {}),
    ...(info.activeTag ? { activeTag: info.activeTag } : {}),
    ...(info.activeInIframe ? { activeInIframe: true } : {}),
    ...(typeof info.pendingImages === "number" ? { pendingImages: info.pendingImages } : {}),
    inflightCount: inflight.length,
    ...(typeof sinceMs === "number" && Number.isFinite(sinceMs) ? { freshInflightCount: network.getFreshInflightCount(sinceMs) } : {}),
    inflightSample: inflight.slice(0, 5),
    recentResponses3s,
    totalResponses: allResponses.length,
    idleForS: network.getIdleSeconds(),
    uncaughtExceptionsCount: network.uncaughtExceptions.length,
    uncaughtExceptions: network.uncaughtExceptions.slice(-5),
    consoleErrorsCount: network.consoleErrors.length,
    consoleErrors: network.consoleErrors.slice(-5),
    consoleWarningsCount: network.consoleWarnings.length,
    consoleWarnings: network.consoleWarnings.slice(-5),
    failedRequestsCount: network.failedRequests.length,
    failedRequests: network.failedRequests.slice(-5),
    dialogsCount: network.dialogs.length,
    dialogs: network.dialogs.slice(-10),
    httpErrorsCount: httpErrors.length,
    httpErrors: httpErrors.slice(-5).map((r) => ({ ...r, url: capString(r.url, 300) })),
    ...(downloads ? { downloadsCount: downloads.count, downloads: downloads.getDiagnosticSummary(5) } : {}),
    ...(tabInfo ? {
      openTabsCount: tabInfo.openTabsCount,
      recentOpenedTabs: tabInfo.recentOpenedTabs.slice(-MAX_DIAGNOSTIC_OPENED_TABS).map((t) => ({
        targetId: capString(t.targetId, 80),
        url: capString(t.url, 160),
        title: capString(t.title, 80),
        ...(t.openerId ? { openerId: capString(t.openerId, 80) } : {}),
        openedAtMs: t.openedAtMs,
      })),
    } : {}),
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
  const raw = await withCdpTimeout(
    CDP.List({ host: "127.0.0.1", port: cdpPort }),
    2_500,
    "CDP.List",
  );
  if (Array.isArray(raw)) {
    const pages = raw.filter((r) => r.type === "page");
    const picked = pages.find((p) => isDebuggablePageUrl(String(p.url ?? ""))) ?? pages[0];
    const tid = nonEmptyStr(picked?.id);
    if (tid) return { targetId: tid, url: String(picked?.url ?? "about:blank") };
  }
  const created = await withCdpTimeout(
    CDP.New({ host: "127.0.0.1", port: cdpPort, url: "about:blank" }),
    2_500,
    "CDP.New",
  ).catch(() => null);
  const tid = nonEmptyStr(created?.id);
  if (!tid) throw new Error(`No debuggable page target on CDP port ${cdpPort}`);
  return { targetId: tid, url: "about:blank" };
}

export async function waitForRafCommits(client: CdpClient, timeoutMs = 400): Promise<void> {
  await withCdpTimeout(
    client.Runtime.evaluate({
      expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
      awaitPromise: true,
    }),
    timeoutMs,
    "Runtime.rafCommit",
  ).catch(() => {});
}

export async function applyChromeViewport(
  client: CdpClient,
  width: number,
  height: number,
  deviceScaleFactor: number,
  waylandKiosk = false,
): Promise<void> {
  try {
    const { windowId } = await withCdpTimeout(client.Browser.getWindowForTarget({}), 2_500, "Browser.getWindowForTarget");
    if (waylandKiosk) {
      await withCdpTimeout(
        client.Browser.setWindowBounds({
          windowId,
          bounds: { windowState: "fullscreen" },
        }),
        2_500,
        "Browser.setWindowBounds",
      ).catch(() => {});
      await waitForRafCommits(client);
      return;
    }
    await withCdpTimeout(client.send("Browser.setContentsSize", { windowId, width, height }), 2_500, "Browser.setContentsSize");
  } catch (error) {
    if (asRecord(asRecord(error)?.response)?.code !== -32601) throw error;
  }
  await withCdpTimeout(
    client.Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor, mobile: false }),
    2_500,
    "Emulation.setDeviceMetricsOverride",
  );
  await waitForRafCommits(client);
}

export async function raceWithAbort<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error(`${label} aborted`);
  if (!signal) return withCdpTimeout(promise, timeoutMs, label);
  return withCdpTimeout(
    new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error(`${label} aborted`));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (val) => { signal.removeEventListener("abort", onAbort); resolve(val); },
        (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
      );
    }),
    timeoutMs,
    label,
  );
}

export async function stopPageLoadingSafe(client: CdpClient): Promise<void> {
  await withCdpTimeout(client.Page.stopLoading(), 1_500, "Page.stopLoading").catch(() => {});
}

export async function runCdpLocateElements(opts: {
  client: CdpClient;
  viewportWidth: number;
  viewportHeight: number;
  frameWidth: number;
  frameHeight: number;
  text?: string;
  tag?: string;
  x?: number;
  y?: number;
  radius?: number;
  limit?: number;
  coordSpace?: LocateCoordSpace;
  screenSize?: { readonly width: number; readonly height: number };
}): Promise<Array<LocatedElement & { nx: number; ny: number; fx: number; fy: number }>> {
  const hasXY = typeof opts.x === "number" && typeof opts.y === "number";
  const resolved = hasXY
    ? resolveLocateQueryCoords({
        x: opts.x!,
        y: opts.y!,
        radius: opts.radius ?? 200,
        viewportWidth: opts.viewportWidth,
        viewportHeight: opts.viewportHeight,
        frameWidth: opts.frameWidth,
        frameHeight: opts.frameHeight,
        screenSize: opts.screenSize,
        coordSpace: opts.coordSpace,
      })
    : { cssX: -1, cssY: -1, cssRadius: opts.radius ?? 200 };
  const expr = buildLocateElementsJs({
    query: (opts.text ?? "").trim(),
    tag: (opts.tag ?? "").trim(),
    hasXY,
    cssX: resolved.cssX,
    cssY: resolved.cssY,
    cssRadius: resolved.cssRadius,
    scaleX: 1,
    scaleY: 1,
    limit: opts.limit ?? 16,
  });
  const res = await opts.client.Runtime.evaluate({ expression: expr, returnByValue: true });
  const raw = Array.isArray(res.result?.value) ? (res.result.value as LocatedElement[]) : [];
  const vw = Math.max(1, opts.viewportWidth);
  const vh = Math.max(1, opts.viewportHeight);
  const targetW = opts.screenSize && opts.screenSize.width > 0 ? opts.screenSize.width : opts.frameWidth;
  const targetH = opts.screenSize && opts.screenSize.height > 0 ? opts.screenSize.height : opts.frameHeight;
  const fxScale = targetW / vw;
  const fyScale = targetH / vh;
  return raw.map((el) => {
    const { checked, selected, value, selectedText, options, optionsTruncated, ...rest } = el;
    const normalizedOpts =
      options !== undefined || optionsTruncated === true
        ? normalizeSelectOptions(options, optionsTruncated === true)
        : null;
    return {
      ...rest,
      ...(typeof checked === "boolean" ? { checked } : {}),
      ...(typeof selected === "boolean" ? { selected } : {}),
      ...(typeof value === "string" ? { value: value.slice(0, 200) } : {}),
      ...(typeof selectedText === "string" ? { selectedText: selectedText.slice(0, 120) } : {}),
      ...(normalizedOpts?.options ? { options: normalizedOpts.options } : {}),
      ...(normalizedOpts?.optionsTruncated ? { optionsTruncated: true } : {}),
      nx: Number((el.cx / vw).toFixed(4)),
      ny: Number((el.cy / vh).toFixed(4)),
      fx: Math.round(el.cx * fxScale),
      fy: Math.round(el.cy * fyScale),
    };
  });
}

export interface ViewportScrollOffset {
  readonly scrollX: number;
  readonly scrollY: number;
}

export async function readViewportScrollOffset(client: CdpClient): Promise<ViewportScrollOffset> {
  try {
    const res = await withCdpTimeout(
      client.Runtime.evaluate({
        expression:
          "(()=>{const se=document.scrollingElement||document.documentElement;const x=Number(window.scrollX??window.pageXOffset??se?.scrollLeft??0);const y=Number(window.scrollY??window.pageYOffset??se?.scrollTop??0);return {x:Number.isFinite(x)?x:0,y:Number.isFinite(y)?y:0};})()",
        returnByValue: true,
      }),
      1_000,
      "Runtime.scrollOffset",
    );
    const value = asRecord(res?.result?.value);
    const x = typeof value?.x === "number" && Number.isFinite(value.x) ? value.x : 0;
    const y = typeof value?.y === "number" && Number.isFinite(value.y) ? value.y : 0;
    return { scrollX: Math.round(x * 100) / 100, scrollY: Math.round(y * 100) / 100 };
  } catch {
    return { scrollX: 0, scrollY: 0 };
  }
}

function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

export async function runCdpGetPageText(
  client: CdpClient,
  opts: { selector?: string; offset: number; maxChars: number; includeControls?: boolean },
): Promise<PageTextResult> {
  const res = await withCdpTimeout(
    client.Runtime.evaluate({ expression: buildPageTextJs(opts), returnByValue: true }),
    5_000,
    "Runtime.getPageText",
  );
  const value = asRecord(res?.result?.value);
  if (!value) throw new Error("Page text evaluation returned no value");
  if (value.error === "INVALID_SELECTOR" || value.error === "SELECTOR_NOT_FOUND") {
    return { error: value.error, selector: typeof value.selector === "string" ? value.selector : "" };
  }
  let text = typeof value.text === "string" ? value.text : "";
  const normalizedControls = normalizePageFormControls(value.controls);
  const maxChars = Math.max(1, Math.trunc(opts.maxChars));
  const controlsBudget = computePageTextControlsBudget(maxChars);
  const bounded = compactPageFormControlsForText(
    normalizedControls,
    value.controlsTruncated === true,
    DEFAULT_PAGE_TEXT_CONTROL_LIMIT,
    controlsBudget,
  );
  let controls = bounded.controls;
  let controlsTruncated = bounded.truncated;
  const totalChars = typeof value.totalChars === "number" ? value.totalChars : text.length;
  const offset = typeof value.offset === "number" ? value.offset : opts.offset;
  const url = typeof value.url === "string" ? value.url : "";
  const title = typeof value.title === "string" ? value.title : "";
  const buildSnapshot = (sliceText: string, ctrls: typeof controls, ctrlTrunc: boolean) => ({
    text: sliceText,
    totalChars,
    offset,
    truncated: offset + sliceText.length < totalChars,
    nextOffset: offset + sliceText.length,
    url,
    title,
    ...(ctrls.length ? { controls: ctrls } : {}),
    ...(ctrlTrunc ? { controlsTruncated: true } : {}),
  });
  const fitLimit = controls.length ? Math.min(maxChars, MAX_PAGE_TEXT_PAYLOAD_JSON_CHARS) : MAX_PAGE_TEXT_PAYLOAD_JSON_CHARS;
  if (JSON.stringify(buildSnapshot(text, controls, controlsTruncated)).length > fitLimit) {
    if (controls.length) {
      const baseSize = JSON.stringify(buildSnapshot("", [], controlsTruncated)).length;
      if (baseSize + JSON.stringify(controls).length > fitLimit) {
        const refit = compactPageFormControlsForText(
          controls,
          controlsTruncated,
          DEFAULT_PAGE_TEXT_CONTROL_LIMIT,
          Math.max(0, fitLimit - baseSize),
        );
        controls = refit.controls;
        controlsTruncated = refit.truncated;
      }
    }
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = slicePrefixSafe(text, mid);
      if (JSON.stringify(buildSnapshot(candidate, controls, controlsTruncated)).length <= fitLimit) lo = mid;
      else hi = mid - 1;
    }
    text = slicePrefixSafe(text, lo);
  }
  const nextOffset = offset + text.length;
  return {
    text,
    totalChars,
    offset,
    truncated: nextOffset < totalChars,
    nextOffset,
    url,
    title,
    ...(controls.length ? { controls } : {}),
    ...(controlsTruncated ? { controlsTruncated: true } : {}),
  };
}

export const SCREENSHOT_ROUNDING_TOLERANCE_PX = 2;

export function isScreenshotDimensionMatch(
  actual: { readonly width: number; readonly height: number },
  expectedWidth: number,
  expectedHeight: number,
  tolerancePx = SCREENSHOT_ROUNDING_TOLERANCE_PX,
): boolean {
  return (
    Math.abs(actual.width - expectedWidth) <= tolerancePx &&
    Math.abs(actual.height - expectedHeight) <= tolerancePx
  );
}

export async function runCdpCaptureScreenshot(opts: {
  client: CdpClient;
  viewportWidth: number;
  viewportHeight: number;
  frameWidth: number;
  frameHeight: number;
  deviceScaleFactor: number;
  quality: number;
  scrollOffset?: ViewportScrollOffset;
  exactDimensions?: boolean;
}): Promise<{ buf: Uint8Array; dataBase64: string; width: number; height: number; atMs: number; scrollX: number; scrollY: number }> {
  const physW = opts.viewportWidth * opts.deviceScaleFactor;
  const physH = opts.viewportHeight * opts.deviceScaleFactor;
  const scale = Math.min(1, opts.frameWidth / physW, opts.frameHeight / physH);
  const captureOptsFor = (scroll: ViewportScrollOffset) => ({
    format: "jpeg" as const,
    quality: opts.quality,
    fromSurface: true,
    ...(scale < 0.999
      ? { clip: { x: scroll.scrollX, y: scroll.scrollY, width: opts.viewportWidth, height: opts.viewportHeight, scale } }
      : {}),
  });
  let scroll = opts.scrollOffset ?? (await readViewportScrollOffset(opts.client));
  let shot = await withCdpTimeout(opts.client.Page.captureScreenshot(captureOptsFor(scroll)), 3_500, "Page.captureScreenshot");
  let buf = Buffer.from(shot.data, "base64");
  let dims = parseImageDimensions(buf);
  const tolerancePx = opts.exactDimensions ? 0 : SCREENSHOT_ROUNDING_TOLERANCE_PX;
  if (dims && !isScreenshotDimensionMatch(dims, opts.frameWidth, opts.frameHeight, tolerancePx)) {
    await waitForRafCommits(opts.client, 300);
    scroll = await readViewportScrollOffset(opts.client);
    shot = await withCdpTimeout(opts.client.Page.captureScreenshot(captureOptsFor(scroll)), 3_500, "Page.captureScreenshot");
    buf = Buffer.from(shot.data, "base64");
    dims = parseImageDimensions(buf);
  }
  return {
    buf,
    dataBase64: shot.data,
    width: dims?.width ?? opts.frameWidth,
    height: dims?.height ?? opts.frameHeight,
    atMs: Date.now(),
    scrollX: scroll.scrollX,
    scrollY: scroll.scrollY,
  };
}

export function resolveNavigateTargetUrl(rawUrl: string, currentUrl: string, reload: boolean): string {
  const normalized = rawUrl.trim() ? normalizeBrowserUrl(rawUrl) : "";
  if (reload) return currentUrl || normalized || "about:blank";
  return normalized || currentUrl;
}

export async function runCdpNavigate(opts: {
  client: CdpClient;
  targetUrl: string;
  currentUrl?: string;
  reload: boolean;
  waitCommit: Promise<string | null>;
  signal?: AbortSignal;
  onState: (state: "loading" | "idle" | "failed", extra?: { navigatingUrl?: string; navigationError?: string }) => void;
  onCommit: (committedUrl: string) => void;
  isCurrentClient: () => boolean;
}): Promise<{ url: string; committed: boolean; pendingUrl?: string; error?: string }> {
  const targetUrl = opts.reload ? (opts.currentUrl || opts.targetUrl) : opts.targetUrl;
  opts.onState("loading", { navigatingUrl: targetUrl });
  try {
    if (opts.reload) {
      await raceWithAbort(opts.client.Page.reload({ ignoreCache: false }), 12_000, "Page.reload", opts.signal);
    } else {
      const nav = await raceWithAbort(opts.client.Page.navigate({ url: targetUrl }), 12_000, "Page.navigate", opts.signal);
      if (nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`);
    }
  } catch (err) {
    await stopPageLoadingSafe(opts.client);
    const msg = err instanceof Error ? err.message : String(err);
    const detail = /timed out/i.test(msg)
      ? `Navigation to ${targetUrl} timed out (${msg}); check network connectivity or proxy settings`
      : msg;
    opts.onState("failed", { navigatingUrl: targetUrl, navigationError: detail });
    return { url: targetUrl, committed: false, pendingUrl: targetUrl, error: detail };
  }
  const committedUrl = await opts.waitCommit;
  if (committedUrl === null) {
    await stopPageLoadingSafe(opts.client);
    const detail = `Navigation to ${targetUrl} did not commit within timeout; pending load stopped`;
    opts.onState("failed", { navigatingUrl: targetUrl, navigationError: detail });
    return { url: targetUrl, committed: false, pendingUrl: targetUrl, error: detail };
  }
  opts.onCommit(committedUrl);
  opts.onState("idle");
  if (committedUrl !== "about:blank" && opts.isCurrentClient()) {
    await withCdpTimeout(
      opts.client.Runtime.evaluate({
        expression:
          "new Promise((r) => { if (document.readyState !== 'loading') return r(true); const done = () => r(true); document.addEventListener('DOMContentLoaded', done, { once: true }); setTimeout(done, 1500); })",
        awaitPromise: true,
      }),
      2_000,
      "Runtime.waitDomReady",
    ).catch(() => {});
  }
  return { url: committedUrl, committed: true };
}

export function bindCdpClientEvents(opts: {
  client: CdpClient;
  cdpPort: number;
  targetId: string;
  network: WebNetworkState;
  downloads?: CdpDownloadManager;
  isCurrentClient: () => boolean;
  onScreencastFrame: (params: Record<string, unknown>) => void;
  onNavigated: (url: string, clearInflight: boolean) => void;
  onFetchPaused: (params: Record<string, unknown>) => void;
  onTargetUpsert: (info: Record<string, unknown>, targetId: string, url: string, isCreated: boolean) => void;
  onTargetDestroyed: (targetId: string) => void;
  onTargetLost: () => void;
}): void {
  const on = (event: string, fn: (params: Record<string, unknown>) => void) => {
    opts.client.on(event, (params: object) => fn(params as Record<string, unknown>));
  };
  on("Page.screencastFrame", opts.onScreencastFrame);
  on("Page.frameNavigated", (params) => {
    const frame = asRecord(params.frame);
    const url = frame && frame.parentId == null ? nonEmptyStr(frame.url) : null;
    if (url) opts.onNavigated(url, true);
  });
  on("Page.navigatedWithinDocument", (params) => {
    const url = nonEmptyStr(params.url);
    if (url) opts.onNavigated(url, false);
  });
  on("Page.javascriptDialogOpening", (params) => {
    if (!opts.isCurrentClient()) return;
    const type = nonEmptyStr(params.type) ?? "alert";
    const message = typeof params.message === "string" ? params.message : "";
    const accept = type === "alert" || type === "beforeunload";
    const handledAt = Date.now();
    opts.network.recordDialog({ type, message, handledAt, accepted: accept });
    opts.network.recordConsoleApi({
      type: "warning",
      args: [{ type: "string", value: `[dialog:${type}] ${message} (${accept ? "accepted" : "dismissed"})` }],
      timestamp: handledAt,
    });
    void opts.client.Page.handleJavaScriptDialog({ accept }).catch(() => {});
  });
  on("Runtime.consoleAPICalled", (p) => opts.network.recordConsoleApi(p));
  on("Runtime.exceptionThrown", (p) => opts.network.recordException(p));
  on("Network.requestWillBeSent", (p) => opts.network.recordRequestWillBeSent(p));
  on("Network.responseReceived", (p) => opts.network.recordResponseReceived(p));
  on("Network.loadingFinished", (p) => opts.network.recordLoadingFinished(p));
  on("Network.loadingFailed", (p) => opts.network.recordLoadingFailed(p));
  on("Browser.downloadWillBegin", (p) => opts.downloads?.recordWillBegin(p));
  on("Browser.downloadProgress", (p) => opts.downloads?.recordProgress(p));
  on("Fetch.requestPaused", opts.onFetchPaused);
  const onTarget = (isCreated: boolean) => (params: Record<string, unknown>) => {
    const info = asRecord(params.targetInfo);
    const tid = info && info.type === "page" ? nonEmptyStr(info.targetId) : null;
    const url = String(info?.url ?? "");
    if (!info || !tid || !isDebuggablePageUrl(url)) return;
    opts.onTargetUpsert(info, tid, url, isCreated);
  };
  on("Target.targetCreated", onTarget(true));
  on("Target.targetInfoChanged", onTarget(false));
  on("Target.targetDestroyed", (params) => {
    const tid = nonEmptyStr(params.targetId);
    if (tid) opts.onTargetDestroyed(tid);
  });
  on("Inspector.targetCrashed", () => { if (opts.isCurrentClient()) opts.onTargetLost(); });
  on("disconnect", () => { if (opts.isCurrentClient()) opts.onTargetLost(); });
}

export function decodeScreencastPayload(
  params: Record<string, unknown>,
  viewportWidth: number,
  viewportHeight: number,
): { buf: Buffer; dims: { width: number; height: number } | null; aspectOk: boolean } | null {
  const data = nonEmptyStr(params.data);
  if (!data) return null;
  const buf = Buffer.from(data, "base64");
  const dims = parseImageDimensions(buf);
  const aspectOk = Boolean(dims && Math.abs(dims.width * viewportHeight - dims.height * viewportWidth) <= Math.max(viewportWidth, viewportHeight));
  return { buf, dims, aspectOk };
}

export { executeMappedCdpInput, type SessionClipboardBuffer } from "./cdp-input.ts";
