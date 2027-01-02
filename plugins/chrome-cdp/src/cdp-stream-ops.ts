import {
  encodeSessionPacket,
  OspPluginError,
  parseGenerationId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceScreenshotResponse,
} from "@anyscreendive/protocol";
import CDP, { type Client as CdpClient } from "chrome-remote-interface";
import {
  abortableDelay,
  applyChromeViewport,
  applyCookiesViaCdp,
  bindCdpClientEvents,
  buildPageDiagnosticsPayload,
  decodeScreencastPayload,
  handleFetchRequestPaused,
  isScreenshotDimensionMatch,
  listDebuggableTabs,
  nonEmptyStr,
  readViewportScrollOffset,
  runCdpCaptureScreenshot,
  runCdpLocateElements,
  runCdpNavigate,
  SCREENSHOT_ROUNDING_TOLERANCE_PX,
  upsertTab,
  type ChromeTabInfo,
  type OpenedTabSummary,
} from "./cdp-targets.ts";
import { executeMappedCdpInput, type SessionClipboardBuffer } from "./cdp-input.ts";
import { type CdpDownloadManager } from "./cdp-downloads.ts";
import { importCookiesInBatches, type CdpCookieInput } from "./cookie-import.ts";
import { buildPageStateJs, type LocatedElement, type PageStateSnapshot } from "./dom-helpers.ts";
import { mapDeviceInputToCdp, type LocateCoordSpace } from "./input-map.ts";
import { matchesViewportAspect } from "./jpeg-size.ts";
import { withCdpTimeout } from "./process-safety.ts";
import { resizeSelkiesCompositor } from "./selkies-lifecycle.ts";
import type { SelkiesWaylandHandle } from "./selkies-session.ts";
import type { CookieInput, WebNetworkState } from "./web-network.ts";

export interface StreamEventCallbacks {
  readonly onBinaryFrame: (frame: Uint8Array) => void;
  readonly onJsonEvent: (event: Record<string, unknown>) => void;
  readonly onError?: (code: number, reason: string) => void;
}

export interface CachedJpegFrame {
  readonly buf: Uint8Array;
  atMs: number;
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  readonly url: string;
  readonly quality?: number;
  readonly scrollX?: number;
  readonly scrollY?: number;
}

export function isCachedJpegFrameValid(
  frame: CachedJpegFrame | null,
  expected: {
    readonly generation: number;
    readonly url: string;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly quality?: number;
    readonly scrollX?: number;
    readonly scrollY?: number;
    readonly dimensionTolerancePx?: number;
  },
): frame is CachedJpegFrame {
  if (
    !frame ||
    frame.generation !== expected.generation ||
    frame.url !== expected.url ||
    !isScreenshotDimensionMatch(frame, expected.frameWidth, expected.frameHeight, expected.dimensionTolerancePx ?? 0)
  ) {
    return false;
  }
  if (expected.quality !== undefined && frame.quality !== expected.quality) {
    return false;
  }
  if (expected.scrollX !== undefined && (frame.scrollX === undefined || Math.abs(frame.scrollX - expected.scrollX) > 0.5)) {
    return false;
  }
  if (expected.scrollY !== undefined && (frame.scrollY === undefined || Math.abs(frame.scrollY - expected.scrollY) > 0.5)) {
    return false;
  }
  return true;
}

export const LIVE_SCREENCAST_QUALITY_CAP = 72;
export const LIVE_SCREENCAST_MAX_FRAMES_IN_FLIGHT = 2;

export function streamScreencastQuality(quality: number): number {
  return Math.min(LIVE_SCREENCAST_QUALITY_CAP, quality);
}

export async function startCdpPageScreencast(opts: {
  readonly client: CdpClient;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
}): Promise<void> {
  await opts.client.send(
    "Page.startScreencast" as Parameters<CdpClient["send"]>[0],
    {
      format: "jpeg",
      quality: streamScreencastQuality(opts.quality),
      maxWidth: Math.max(2, Math.round(opts.maxWidth)),
      maxHeight: Math.max(2, Math.round(opts.maxHeight)),
      everyNthFrame: 1,
      maxFramesInFlight: LIVE_SCREENCAST_MAX_FRAMES_IN_FLIGHT,
    } as never,
  );
}

export async function probeWaylandScreenMatches(
  client: CdpClient,
  expectedWidth: number,
  expectedHeight: number,
): Promise<boolean> {
  const evalRes = await withCdpTimeout(
    client.Runtime.evaluate({
      expression: "({ w: window.screen.width, h: window.screen.height })",
      returnByValue: true,
    }),
    1_500,
    "probeWaylandScreen",
  ).catch(() => null);
  const val = evalRes?.result?.value as { w?: unknown; h?: unknown } | undefined;
  return Number(val?.w) === expectedWidth && Number(val?.h) === expectedHeight;
}

export async function captureSessionJpegScreenshot(opts: {
  readonly deviceId: string;
  readonly client: CdpClient;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly deviceScaleFactor: number;
  readonly quality: number;
  readonly generation: number;
  readonly activeTargetId?: string | null;
  readonly currentUrl: string;
  readonly cachedFrame: CachedJpegFrame | null;
  readonly getCachedFrame?: () => CachedJpegFrame | null;
  readonly isCurrentSessionState?: () => boolean;
  readonly setCachedFrame: (frame: CachedJpegFrame) => void;
  readonly validateScrollCache?: boolean;
  readonly warn: (msg: string) => void;
  readonly signal?: AbortSignal;
}): Promise<DeviceScreenshotResponse> {
  if (opts.signal?.aborted) {
    throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Screenshot aborted" });
  }
  const scroll = await readViewportScrollOffset(opts.client);
  const validateScroll = opts.validateScrollCache !== false;
  const expected = {
    generation: opts.generation,
    url: opts.currentUrl,
    frameWidth: opts.frameWidth,
    frameHeight: opts.frameHeight,
    ...(validateScroll
      ? {
          quality: opts.quality,
          scrollX: scroll.scrollX,
          scrollY: scroll.scrollY,
          dimensionTolerancePx: SCREENSHOT_ROUNDING_TOLERANCE_PX,
        }
      : {}),
  };
  const isStateUnchanged = () => (opts.isCurrentSessionState ? opts.isCurrentSessionState() : true);
  const readValidCache = (): CachedJpegFrame | null => {
    if (!isStateUnchanged()) return null;
    const candidate = opts.getCachedFrame ? opts.getCachedFrame() : opts.cachedFrame;
    return isCachedJpegFrameValid(candidate, expected) ? candidate : null;
  };
  const buildResponse = (frame: CachedJpegFrame, dataBase64?: string): DeviceScreenshotResponse => ({
    ok: true,
    mimeType: "image/jpeg",
    width: frame.width,
    height: frame.height,
    timestampMs: frame.atMs || Date.now(),
    generation: parseGenerationId(opts.generation),
    meta: {
      currentUrl: opts.currentUrl,
      ...(opts.activeTargetId ? { activeTargetId: opts.activeTargetId } : {}),
      logicalWidth: opts.viewportWidth,
      logicalHeight: opts.viewportHeight,
      deviceScaleFactor: opts.deviceScaleFactor,
      scrollX: frame.scrollX ?? scroll.scrollX,
      scrollY: frame.scrollY ?? scroll.scrollY,
    },
    dataBase64:
      dataBase64 ?? Buffer.from(frame.buf.buffer, frame.buf.byteOffset, frame.buf.byteLength).toString("base64"),
  });

  const preCache = readValidCache();
  if (preCache && Date.now() - preCache.atMs < 400) {
    return buildResponse(preCache);
  }
  try {
    const res = await runCdpCaptureScreenshot({
      client: opts.client,
      viewportWidth: opts.viewportWidth,
      viewportHeight: opts.viewportHeight,
      frameWidth: opts.frameWidth,
      frameHeight: opts.frameHeight,
      deviceScaleFactor: opts.deviceScaleFactor,
      quality: opts.quality,
      scrollOffset: scroll,
      exactDimensions: !validateScroll,
    });
    const frame: CachedJpegFrame = {
      buf: res.buf,
      atMs: res.atMs,
      width: res.width,
      height: res.height,
      generation: opts.generation,
      url: opts.currentUrl,
      quality: opts.quality,
      scrollX: res.scrollX,
      scrollY: res.scrollY,
    };
    const cacheTolerance = validateScroll ? SCREENSHOT_ROUNDING_TOLERANCE_PX : 0;
    if (isStateUnchanged() && isScreenshotDimensionMatch(frame, opts.frameWidth, opts.frameHeight, cacheTolerance)) {
      opts.setCachedFrame(frame);
    }
    return buildResponse(frame, res.dataBase64);
  } catch (err) {
    const postCache = readValidCache();
    if (postCache) {
      opts.warn(`captureScreenshot fell back to cached frame for ${opts.deviceId}: ${String(err)}`);
      return buildResponse(postCache);
    }
    throw err;
  }
}

export async function requestSessionStreamKeyframe(opts: {
  readonly deviceId: string;
  readonly client: CdpClient;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly streamWidth: number;
  readonly streamHeight: number;
  readonly deviceScaleFactor: number;
  readonly quality: number;
  readonly generation: number;
  readonly activeTargetId?: string | null;
  readonly currentUrl: string;
  readonly cachedFrame: CachedJpegFrame | null;
  readonly getCachedFrame: () => CachedJpegFrame | null;
  readonly isCurrentSessionState: () => boolean;
  readonly setCachedFrame: (frame: CachedJpegFrame) => void;
  readonly isCurrent: () => boolean;
  readonly publish: (buf: Uint8Array, dims: { width: number; height: number }) => void;
  readonly warn: (msg: string) => void;
}): Promise<void> {
  try {
    const shot = await captureSessionJpegScreenshot({
      deviceId: opts.deviceId, client: opts.client, viewportWidth: opts.viewportWidth, viewportHeight: opts.viewportHeight,
      frameWidth: opts.streamWidth, frameHeight: opts.streamHeight, deviceScaleFactor: opts.deviceScaleFactor,
      quality: streamScreencastQuality(opts.quality), generation: opts.generation, activeTargetId: opts.activeTargetId,
      currentUrl: opts.currentUrl, cachedFrame: opts.cachedFrame, getCachedFrame: opts.getCachedFrame,
      isCurrentSessionState: opts.isCurrentSessionState, setCachedFrame: opts.setCachedFrame,
      validateScrollCache: false, warn: opts.warn,
    });
    if (opts.isCurrent() && shot.width === opts.streamWidth && shot.height === opts.streamHeight && matchesViewportAspect(shot, opts.viewportWidth, opts.viewportHeight)) {
      opts.publish(Buffer.from(shot.dataBase64, "base64"), shot);
    } else if (opts.isCurrent()) {
      opts.warn(`Dropping non-canonical stream keyframe ${shot.width}x${shot.height} (expected ${opts.streamWidth}x${opts.streamHeight}) for ${opts.deviceId}`);
    }
  } catch (err) {
    opts.warn(`requestKeyframe failed for ${opts.deviceId}: ${String(err)}`);
  }
}

export async function dispatchSessionInputBatch(opts: {
  readonly client: CdpClient;
  readonly events: readonly DeviceInputEvent[];
  readonly expectedGeneration?: number;
  readonly signal?: AbortSignal;
  readonly getGeneration: () => number;
  readonly getViewport: () => { readonly width: number; readonly height: number };
  readonly onResize: (width: number, height: number) => Promise<void>;
  readonly onInputApplied: () => void;
  readonly clipboard?: SessionClipboardBuffer;
}): Promise<DeviceInputResponse> {
  let guardGen =
    opts.expectedGeneration !== undefined && opts.expectedGeneration >= 1 ? opts.expectedGeneration : undefined;
  const initialGen = opts.getGeneration();
  if (guardGen !== undefined && guardGen !== initialGen) {
    throw new OspPluginError({
      status: 409,
      errorCode: "STALE_TARGET_GENERATION",
      message: `Expected generation ${guardGen}, active is ${initialGen}`,
      generation: initialGen,
    });
  }
  let lastScrollFeedback: { readonly moved: boolean; readonly feedback: string } | undefined;
  for (const event of opts.events) {
    const curGen = opts.getGeneration();
    if (opts.signal?.aborted) {
      throw new OspPluginError({
        status: 504,
        errorCode: "PLUGIN_TIMEOUT",
        message: "Input aborted before dispatch",
        generation: curGen,
      });
    }
    if (guardGen !== undefined && guardGen !== curGen) {
      throw new OspPluginError({
        status: 409,
        errorCode: "STALE_TARGET_GENERATION",
        message: "Target generation changed mid-batch",
        generation: curGen,
      });
    }
    const { width, height } = opts.getViewport();
    let scrollFeedbackInfo: { readonly moved: boolean; readonly feedback: string } | undefined;
    const applied = await executeMappedCdpInput(
      opts.client,
      mapDeviceInputToCdp(event, width, height),
      opts.signal,
      opts.onResize,
      (info) => { scrollFeedbackInfo = info; },
      opts.clipboard,
    );
    if (applied) {
      const nextGen = opts.getGeneration();
      if (event.type === "resize" && guardGen !== undefined && nextGen > curGen) {
        guardGen = nextGen;
      }
      opts.onInputApplied();
    }
    if (scrollFeedbackInfo) lastScrollFeedback = scrollFeedbackInfo;
  }
  return {
    ok: true,
    generation: parseGenerationId(opts.getGeneration()),
    ...(lastScrollFeedback ? { scrollFeedback: lastScrollFeedback.feedback, scrollMoved: lastScrollFeedback.moved } : {}),
  };
}

export async function navigateSessionTarget(opts: {
  readonly client: CdpClient;
  readonly targetUrl: string;
  readonly reload: boolean;
  readonly waitCommit: Promise<string | null>;
  readonly signal?: AbortSignal;
  readonly isCurrentClient: () => boolean;
  readonly getCurrentUrl: () => string;
  readonly getGeneration: () => number;
  readonly getActiveTargetId?: () => string | null;
  readonly broadcastJson: (ev: Record<string, unknown>) => void;
  readonly applyUrl: (url: string) => void;
}): Promise<{ url: string; committed: boolean; pendingUrl?: string; error?: string }> {
  const res = await runCdpNavigate({
    client: opts.client,
    targetUrl: opts.targetUrl,
    currentUrl: opts.getCurrentUrl(),
    reload: opts.reload,
    waitCommit: opts.waitCommit,
    signal: opts.signal,
    isCurrentClient: opts.isCurrentClient,
    onState: (navigationState, extra) => {
      const activeTargetId = opts.getActiveTargetId?.();
      opts.broadcastJson({
        type: "generation",
        generation: opts.getGeneration(),
        ...(activeTargetId ? { activeTargetId } : {}),
        currentUrl: opts.getCurrentUrl(),
        navigationState,
        ...extra,
      });
    },
    onCommit: opts.applyUrl,
  });
  return res.committed ? res : { ...res, url: opts.getCurrentUrl() };
}

export async function locateSessionElements(opts: {
  readonly client: CdpClient;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly text?: string;
  readonly tag?: string;
  readonly x?: number;
  readonly y?: number;
  readonly radius?: number;
  readonly limit?: number;
  readonly coordSpace?: LocateCoordSpace;
  readonly screenSize?: { readonly width: number; readonly height: number };
}): Promise<Array<LocatedElement & { nx: number; ny: number; fx: number; fy: number }>> {
  return runCdpLocateElements(opts);
}

export async function diagnoseSessionHealth(opts: {
  readonly client: CdpClient;
  readonly network: WebNetworkState;
  readonly downloads?: CdpDownloadManager;
  readonly tabInfo?: { readonly openTabsCount: number; readonly recentOpenedTabs: readonly OpenedTabSummary[] };
  readonly currentUrl: string;
  readonly generation: number;
  readonly sinceMs?: number;
}): Promise<Record<string, unknown>> {
  const evalRes = await opts.client.Runtime.evaluate({
    expression: buildPageStateJs(),
    returnByValue: true,
  }).catch(() => null);
  const info = (evalRes?.result?.value ?? {
    href: opts.currentUrl,
    ready: "unknown",
    len: 0,
    links: 0,
    title: "",
  }) as PageStateSnapshot;
  return buildPageDiagnosticsPayload(info, opts.network, opts.currentUrl, opts.generation, opts.sinceMs, opts.downloads, opts.tabInfo);
}

export async function setSessionCookies(client: CdpClient, cookies: readonly CookieInput[], currentUrl: string, clear = false) {
  if (clear) await client.Network.clearBrowserCookies().catch(() => {});
  return applyCookiesViaCdp(client, cookies, currentUrl !== "about:blank" ? currentUrl : "");
}

export function importSessionCookies(client: CdpClient, cookies: readonly CdpCookieInput[]) {
  return importCookiesInBatches(client, cookies);
}

export async function connectCdpPageTarget(opts: {
  readonly cdpPort: number;
  readonly targetId: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly deviceScaleFactor: number;
  readonly isSelkies: boolean;
}): Promise<CdpClient> {
  const client = await withCdpTimeout(
    CDP({ host: "127.0.0.1", port: opts.cdpPort, target: opts.targetId, local: true }),
    5_000,
    "CDP.connect",
  );
  await applyChromeViewport(
    client,
    opts.viewportWidth,
    opts.viewportHeight,
    opts.deviceScaleFactor,
    opts.isSelkies,
  ).catch(async (err) => {
    await client.close().catch(() => {});
    throw err;
  });
  return client;
}

export async function enableCdpDomains(client: CdpClient): Promise<void> {
  await Promise.allSettled([
    client.Page.enable(),
    client.Runtime.enable(),
    client.Network.enable({}),
    client.Target.setDiscoverTargets({ discover: true }),
    client.Page.bringToFront(),
    client.send("Emulation.setFocusEmulationEnabled" as Parameters<CdpClient["send"]>[0], { enabled: true } as never),
  ]);
}

export function waitForGenerationNavCommit(
  navWaiters: Set<{ gen: number; resolve: (url: string | null) => void }>,
  gen: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (url: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      navWaiters.delete(waiter);
      resolve(url);
    };
    const waiter = { gen, resolve: finish };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), Math.max(200, timeoutMs));
    timer.unref?.();
    navWaiters.add(waiter);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function restartScreencastAfterResize(opts: {
  readonly start: () => Promise<void>;
  readonly signal: AbortSignal;
  readonly logger: { error(msg: string): void };
  readonly subscribers: Set<StreamEventCallbacks>;
}): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await opts.start();
      return;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await abortableDelay(150, opts.signal);
    }
  }
  const msg = `Restart stream after resize failed: ${String(lastErr)}`;
  opts.logger.error(msg);
  const failedSubs = [...opts.subscribers];
  opts.subscribers.clear();
  for (const sub of failedSubs) {
    try {
      sub.onError?.(1011, msg);
    } catch {}
  }
}

export function bindSessionClientEvents(opts: {
  readonly client: CdpClient;
  readonly cdpPort: number;
  readonly targetId: string;
  readonly network: WebNetworkState;
  readonly downloads: CdpDownloadManager;
  readonly signal: AbortSignal;
  readonly isCurrentClient: () => boolean;
  readonly isScreencastRunning: () => boolean;
  readonly hasSubscribers: () => boolean;
  readonly getActiveTargetId: () => string | null;
  readonly onScreencastPayload: (decoded: NonNullable<ReturnType<typeof decodeScreencastPayload>>) => void;
  readonly getViewport: () => { readonly width: number; readonly height: number };
  readonly onNavigated: (url: string, clearInflight: boolean) => void;
  readonly updateTabs: (updater: (tabs: ChromeTabInfo[]) => ChromeTabInfo[]) => void;
  readonly onTabObserved: (entry: { readonly targetId: string; readonly url: string; readonly title: string; readonly openerId?: string; readonly openedAtMs: number }, isCreated: boolean) => void;
  readonly onTabDestroyed: (targetId: string) => void;
  readonly onRecoverTarget: (cdpPort: number, deadTargetId: string) => void;
}): void {
  bindCdpClientEvents({
    client: opts.client,
    cdpPort: opts.cdpPort,
    targetId: opts.targetId,
    network: opts.network,
    downloads: opts.downloads,
    isCurrentClient: opts.isCurrentClient,
    onScreencastFrame: (params) => {
      if (!opts.isCurrentClient() || !opts.isScreencastRunning()) return;
      if (typeof params.sessionId === "number") void opts.client.Page.screencastFrameAck({ sessionId: params.sessionId }).catch(() => {});
      if (!opts.hasSubscribers()) return;
      const vp = opts.getViewport();
      const decoded = decodeScreencastPayload(params, vp.width, vp.height);
      if (decoded?.dims) opts.onScreencastPayload(decoded);
    },
    onNavigated: opts.onNavigated,
    onFetchPaused: (params) => {
      void handleFetchRequestPaused({ client: opts.client, params, network: opts.network, isCurrentClient: opts.isCurrentClient, signal: opts.signal });
    },
    onTargetUpsert: (info, tid, url, isCreated) => {
      const openerId = nonEmptyStr(info.openerId);
      const title = String(info.title ?? "");
      opts.updateTabs((tabs) => upsertTab(tabs, {
        targetId: tid, url, title, active: tid === opts.getActiveTargetId(),
        ...(openerId ? { openerId } : {}),
      }));
      opts.onTabObserved({
        targetId: tid,
        url,
        title,
        ...(openerId ? { openerId } : {}),
        openedAtMs: Date.now(),
      }, isCreated);
    },
    onTargetDestroyed: (tid) => {
      opts.updateTabs((tabs) => tabs.filter((t) => t.targetId !== tid));
      opts.onTabDestroyed(tid);
      if (tid === opts.targetId && opts.isCurrentClient()) opts.onRecoverTarget(opts.cdpPort, tid);
    },
    onTargetLost: () => { opts.onRecoverTarget(opts.cdpPort, opts.targetId); },
  });
}

export async function recoverSessionToSurvivingTarget(opts: {
  readonly cdpPort: number;
  readonly deadTargetId: string;
  readonly attachNext: (targetId: string, url: string) => Promise<void>;
  readonly cleanupEmptyBrowser: () => Promise<void>;
}): Promise<void> {
  const list = await listDebuggableTabs(opts.cdpPort, null);
  const next = list?.find((t) => t.targetId !== opts.deadTargetId);
  if (next) {
    await opts.attachNext(next.targetId, next.url).catch(() => {});
    return;
  }
  await opts.cleanupEmptyBrowser();
}

export async function performSessionResize(opts: {
  readonly deviceId: string;
  readonly client: CdpClient;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly backend: "selkies" | "screencast";
  readonly selkies: SelkiesWaylandHandle | null;
  readonly hasControlViewer: boolean;
  readonly hasMediaViewer: boolean;
  readonly isSelkiesPumpRunning: boolean;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly logger: { info(m: string): void; error(m: string): void };
  readonly isCurrentClient: () => boolean;
  readonly broadcastJson: (ev: Record<string, unknown>) => void;
}): Promise<{ width: number; height: number } | null> {
  let forceDeviceMetrics = false;
  if (opts.backend === "selkies" && opts.selkies) {
    if (opts.hasControlViewer) opts.broadcastJson({ type: "live_view_resize", width: opts.width, height: opts.height });
    try {
      const res = await resizeSelkiesCompositor({
        deviceId: opts.deviceId,
        selkies: opts.selkies,
        width: opts.width,
        height: opts.height,
        hasControlViewer: opts.hasControlViewer,
        hasMediaViewer: opts.hasMediaViewer || opts.isSelkiesPumpRunning,
        confirmCompositorSize: (w, h) => probeWaylandScreenMatches(opts.client, w, h),
        generation: opts.generation,
        signal: opts.signal,
        logger: opts.logger,
      });
      if (res === "aborted" || !opts.isCurrentClient()) return null;
    } catch (err) {
      if (opts.hasControlViewer || opts.signal.aborted) throw err;
      opts.logger.info(`Selkies compositor resize failed without control viewer for ${opts.deviceId}; falling back to CDP viewport metrics`);
      forceDeviceMetrics = true;
    }
  }
  await applyChromeViewport(opts.client, opts.width, opts.height, opts.deviceScaleFactor, opts.backend === "selkies" && !forceDeviceMetrics);
  if (!opts.isCurrentClient()) return null;
  return { width: opts.width, height: opts.height };
}

export function createSessionStreamSubscription(opts: {
  readonly deviceId: string;
  readonly subscribers: Set<StreamEventCallbacks>;
  readonly callbacks: StreamEventCallbacks;
  readonly startupSignal?: AbortSignal;
  readonly ensureStarted: () => Promise<void>;
  readonly startScreencast: () => Promise<void>;
  readonly onZeroSubscribers: () => void;
  readonly getSnapshot: () => {
    readonly backend: "selkies" | "screencast";
    readonly generation: number;
    readonly activeTargetId?: string | null;
    readonly currentUrl: string;
    readonly streamWidth: number;
    readonly streamHeight: number;
    readonly cachedFrame: CachedJpegFrame | null;
  };
  readonly publishCachedFrame: (frame: CachedJpegFrame) => void;
  readonly warn: (msg: string) => void;
}): { unsubscribe: () => void; ready: Promise<void> } {
  let unsubscribed = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  opts.subscribers.add(opts.callbacks);
  const onStartupAbort = () => {
    if (unsubscribed) return;
    unsubscribed = true;
    opts.subscribers.delete(opts.callbacks);
    if (opts.subscribers.size === 0) opts.onZeroSubscribers();
    const err = new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream startup aborted" });
    opts.callbacks.onError?.(1001, "aborted");
    rejectReady(err);
  };
  const detachAbort = () => opts.startupSignal?.removeEventListener("abort", onStartupAbort);
  if (opts.startupSignal?.aborted) {
    onStartupAbort();
    return { unsubscribe: () => {}, ready };
  }
  opts.startupSignal?.addEventListener("abort", onStartupAbort, { once: true });
  void opts.ensureStarted()
    .then(async () => {
      if (unsubscribed || !opts.subscribers.has(opts.callbacks)) {
        resolveReady();
        return;
      }
      detachAbort();
      const snap = opts.getSnapshot();
      opts.callbacks.onJsonEvent({
        type: "generation",
        generation: snap.generation,
        ...(snap.activeTargetId ? { activeTargetId: snap.activeTargetId } : {}),
        currentUrl: snap.currentUrl,
      });
      if (snap.backend === "selkies") {
        resolveReady();
        return;
      }
      opts.callbacks.onBinaryFrame(encodeSessionPacket(snap.streamWidth, snap.streamHeight, false));
      if (snap.cachedFrame) opts.publishCachedFrame(snap.cachedFrame);
      if (unsubscribed || !opts.subscribers.has(opts.callbacks)) {
        resolveReady();
        return;
      }
      await opts.startScreencast();
      resolveReady();
    })
    .catch((err) => {
      if (unsubscribed) return;
      const msg = String(err);
      opts.warn(`Stream start failed for ${opts.deviceId}: ${msg}`);
      opts.subscribers.delete(opts.callbacks);
      opts.callbacks.onError?.(1011, msg);
      rejectReady(err);
    })
    .finally(detachAbort);
  return {
    unsubscribe: () => {
      detachAbort();
      unsubscribed = true;
      opts.subscribers.delete(opts.callbacks);
      if (opts.subscribers.size === 0) opts.onZeroSubscribers();
      resolveReady();
    },
    ready,
  };
}
