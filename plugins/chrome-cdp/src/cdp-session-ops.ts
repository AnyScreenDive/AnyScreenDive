import {
  encodeSessionPacket,
  normalizeScreenshotOptions,
  OspPluginError,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceScreenshotResponse,
  type ScreenshotOptions,
} from "@anyscreendive/protocol";
import CDP, { type Client as CdpClient } from "chrome-remote-interface";
import type PQueue from "p-queue";
import type { CdpDownloadManager } from "./cdp-downloads.ts";
import type { SessionClipboardBuffer } from "./cdp-input.ts";
import {
  captureSessionJpegScreenshot,
  dispatchSessionInputBatch,
  isCachedJpegFrameValid,
  navigateSessionTarget,
  performSessionResize,
  recoverSessionToSurvivingTarget,
  requestSessionStreamKeyframe,
  restartScreencastAfterResize,
  type CachedJpegFrame,
  type StreamEventCallbacks,
} from "./cdp-stream-ops.ts";
import { listDebuggableTabs, resolveNavigateTargetUrl, stopPageLoadingSafe } from "./cdp-targets.ts";
import { clampViewportSize, computeScreenshotTargetSize, type FrameDimensions } from "./input-map.ts";
import { isChildAlive, terminateChildTreeAsync, withCdpTimeout, type ManagedSubprocess } from "./process-safety.ts";
import type { SelkiesFramePump, SelkiesWaylandHandle } from "./selkies-session.ts";
import {
  beginClosing,
  finishClosed,
  patchAttached,
  releaseToIdle,
  type AttachedSessionState,
  type ManagedProcessHandle,
  type SessionLifecycleState,
} from "./session-state.ts";
import type { WebNetworkState } from "./web-network.ts";

export type ChromeStreamBackend = "selkies" | "screencast";
export type ChromeTargetSwitchEvent = { fromTargetId: string | null; toTargetId: string; currentUrl: string; generation: number };
export type ChromeTargetSwitchHook = (event: ChromeTargetSwitchEvent) => Promise<{ ok: boolean; errorCode?: string; message?: string } | void>;
export type ChromeState = SessionLifecycleState<CdpClient, AsyncDisposableStack, ManagedSubprocess>;
export type ChromeAttached = AttachedSessionState<CdpClient, AsyncDisposableStack, ManagedSubprocess>;
export type ChromeProcess = ManagedProcessHandle<ManagedSubprocess>;

export interface SessionOpsLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface ChromeSessionOpsHost {
  readonly deviceId: string;
  readonly network: WebNetworkState;
  readonly downloads: CdpDownloadManager;
  readonly lifecycleQueue: PQueue;
  readonly subscribers: Set<StreamEventCallbacks>;
  readonly abortController: AbortController;
  readonly navWaiters: Set<{ gen: number; resolve: (url: string | null) => void }>;
  readonly selkiesPump: SelkiesFramePump;
  readonly logger: SessionOpsLogger;
  readonly onViewportChanged: (width: number, height: number) => Promise<void>;
  readonly onTargetSwitch?: ChromeTargetSwitchHook;
  readonly writeRuntime: (runtime: null) => Promise<void>;
  readonly quality: number;
  getState(): ChromeState;
  setState(next: ChromeState): void;
  getAttached(): ChromeAttached | null;
  isCurrentClient(client: CdpClient): boolean;
  isStopped(): boolean;
  getGeneration(): number;
  bumpGeneration(): void;
  getUrl(): string;
  applyUrl(url: string): void;
  getBackend(): ChromeStreamBackend;
  getSelkies(): SelkiesWaylandHandle | null;
  getDeviceScaleFactor(): number;
  getViewers(): { hasControlViewer: boolean; hasMediaViewer: boolean };
  clearViewers(): void;
  getViewportDims(): FrameDimensions;
  getStreamDims(): FrameDimensions;
  getScreenshotDims(): FrameDimensions;
  setDimensions(viewport: FrameDimensions, stream: FrameDimensions, screenshot: FrameDimensions): void;
  computeStreamDims(width: number, height: number): FrameDimensions;
  computeScreenshotDims(width: number, height: number): FrameDimensions;
  getTabState(): { activeTargetId: string | null; currentUrl: string; generation: number };
  getCachedStreamFrame(): CachedJpegFrame | null;
  setCachedStreamFrame(frame: CachedJpegFrame | null): void;
  getCachedScreenshotFrame(): CachedJpegFrame | null;
  setCachedScreenshotFrame(frame: CachedJpegFrame | null): void;
  ensureStarted(): Promise<void>;
  startScreencast(): Promise<void>;
  stopScreencast(): Promise<void>;
  clearFrameCaches(): void;
  broadcastJson(ev: Record<string, unknown>): void;
  broadcastBinary(frame: Uint8Array): void;
  publishJpeg(buf: Uint8Array, dims: { width: number; height: number }): void;
  waitForNavCommit(gen: number, timeoutMs: number, signal?: AbortSignal): Promise<string | null>;
  attachToTarget(cdpPort: number, targetId: string, targetUrl: string, isSwitch: boolean, processOverride?: ChromeProcess): Promise<void>;
  stopSelkies(): Promise<void>;
  listTabs(): Promise<Array<{ targetId: string }>>;
}

export async function terminateManagedProcess(procHandle: ChromeProcess, timeoutMs: number): Promise<void> {
  if (procHandle.proc && isChildAlive(procHandle.proc, process.platform)) {
    await terminateChildTreeAsync(procHandle.proc, process.platform, timeoutMs);
  } else if (!procHandle.proc && procHandle.pid > 1) {
    try { process.kill(procHandle.pid, "SIGTERM"); } catch {}
  }
}

export async function runSessionResize(host: ChromeSessionOpsHost, width: number, height: number): Promise<void> {
  if (host.abortController.signal.aborted || host.isStopped()) return;
  await host.ensureStarted();
  return host.lifecycleQueue.add(async () => {
    if (host.abortController.signal.aborted || host.isStopped()) return;
    const attached = host.getAttached();
    if (!attached) {
      throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "CDP client unavailable", generation: host.getGeneration() });
    }
    const prev = host.getStreamDims();
    const clamped = clampViewportSize(width, height);
    const viewers = host.getViewers();
    const backend = host.getBackend();
    const applied = await performSessionResize({
      deviceId: host.deviceId, client: attached.client, width: clamped.width, height: clamped.height,
      deviceScaleFactor: host.getDeviceScaleFactor(), backend, selkies: host.getSelkies(),
      hasControlViewer: viewers.hasControlViewer, hasMediaViewer: viewers.hasMediaViewer,
      isSelkiesPumpRunning: host.selkiesPump.isRunning, generation: host.getGeneration(),
      signal: host.abortController.signal, logger: host.logger,
      isCurrentClient: () => host.isCurrentClient(attached.client),
      broadcastJson: (ev) => host.broadcastJson(ev),
    });
    if (!applied) return;
    const nextStream = host.computeStreamDims(applied.width, applied.height);
    const nextScreenshot = host.computeScreenshotDims(applied.width, applied.height);
    host.setDimensions(applied, nextStream, nextScreenshot);
    host.bumpGeneration();
    const guard =
      backend === "screencast" && (prev.width !== nextStream.width || prev.height !== nextStream.height)
        ? { prevWidth: prev.width, prevHeight: prev.height, expiresAtMs: Date.now() + 1_500 } : null;
    host.setState(patchAttached(host.getState(), { pendingResizeGuard: guard }));
    host.clearFrameCaches();
    const curState = host.getState();
    const wasRunning = curState.phase === "attached" && curState.screencast === "running";
    if (wasRunning) await host.stopScreencast();
    host.broadcastJson({ type: "generation", generation: host.getGeneration(), activeTargetId: host.getTabState().activeTargetId, currentUrl: host.getUrl(), navigationState: "idle" });
    if (backend === "selkies") {
      if (host.selkiesPump.isRunning) { host.broadcastBinary(encodeSessionPacket(nextStream.width, nextStream.height, true)); host.selkiesPump.triggerNow(); }
    } else {
      host.broadcastBinary(encodeSessionPacket(nextStream.width, nextStream.height, true));
      if (wasRunning || host.subscribers.size > 0) {
        await restartScreencastAfterResize({ start: () => host.startScreencast(), signal: host.abortController.signal, logger: host.logger, subscribers: host.subscribers });
      }
    }
    await host.onViewportChanged(applied.width, applied.height);
  }, { throwOnTimeout: true });
}

export async function runSessionNavigate(
  host: ChromeSessionOpsHost, rawUrl: string, reload = false, signal?: AbortSignal,
): Promise<{ url: string; committed: boolean; pendingUrl?: string; error?: string }> {
  await host.ensureStarted();
  const attached = host.getAttached();
  if (!attached) throw new Error("CDP client unavailable");
  const targetUrl = resolveNavigateTargetUrl(rawUrl, host.getUrl(), reload);
  host.clearFrameCaches();
  if (!reload && targetUrl === "about:blank") host.network.clearAll();
  const res = await navigateSessionTarget({
    client: attached.client, targetUrl, reload, waitCommit: host.waitForNavCommit(host.getGeneration(), 15_000, signal), signal,
    isCurrentClient: () => host.isCurrentClient(attached.client), getCurrentUrl: () => host.getUrl(),
    getGeneration: () => host.getGeneration(), getActiveTargetId: () => host.getTabState().activeTargetId,
    broadcastJson: (ev) => host.broadcastJson(ev), applyUrl: (url) => host.applyUrl(url),
  });
  if (res.committed) {
    host.clearFrameCaches();
    if (host.subscribers.size > 0) void runSessionRequestKeyframe(host, true);
  }
  return res;
}

export async function runSessionNewTab(host: ChromeSessionOpsHost, url?: string, signal?: AbortSignal) {
  await host.ensureStarted();
  signal?.throwIfAborted();
  const port = host.getAttached()?.cdpPort ?? 0;
  const { id } = await withCdpTimeout(CDP.New({ host: "127.0.0.1", port, url: "about:blank" }), 2_500, "CDP.New");
  try { await runSessionSwitchTab(host, id); } catch (err) {
    await withCdpTimeout(CDP.Close({ host: "127.0.0.1", port, id }), 2_500, "CDP.Close").catch(() => {});
    throw err;
  }
  const navigation = url ? await runSessionNavigate(host, url, false, signal) : { committed: true };
  return { ...navigation, targetId: id, currentUrl: host.getUrl(), generation: host.getGeneration() };
}

export async function runSessionCloseTab(host: ChromeSessionOpsHost, targetId: string) {
  const tabs = await host.listTabs();
  if (!tabs.some((tab) => tab.targetId === targetId)) return host.getTabState();
  const other = tabs.find((tab) => tab.targetId !== targetId);
  if (targetId === host.getTabState().activeTargetId) {
    if (other) await runSessionSwitchTab(host, other.targetId);
    else await runSessionNewTab(host);
  }
  const port = host.getAttached()?.cdpPort ?? 0;
  await withCdpTimeout(CDP.Close({ host: "127.0.0.1", port, id: targetId }), 2_500, "CDP.Close");
  return host.getTabState();
}

export async function runSessionTraverseHistory(host: ChromeSessionOpsHost, offset: -1 | 1, signal?: AbortSignal) {
  await host.ensureStarted();
  return host.lifecycleQueue.add(async () => {
    const attached = host.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const { entries, currentIndex } = await withCdpTimeout(attached.client.Page.getNavigationHistory(), 2_500, "Page.getNavigationHistory");
    const entry = entries[currentIndex + offset];
    if (!entry) return { ...host.getTabState(), committed: false };
    signal?.throwIfAborted();
    host.clearFrameCaches();
    const commit = host.waitForNavCommit(host.getGeneration(), 8_000, signal);
    await withCdpTimeout(attached.client.Page.navigateToHistoryEntry({ entryId: entry.id }), 3_000, "Page.navigateToHistoryEntry");
    const committed = (await commit) !== null;
    if (!committed) await stopPageLoadingSafe(attached.client);
    return { ...host.getTabState(), committed };
  }, { throwOnTimeout: true });
}

export async function runSessionReconnect(host: ChromeSessionOpsHost) {
  await host.ensureStarted();
  return host.lifecycleQueue.add(async () => {
    const attached = host.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const list = await withCdpTimeout(listDebuggableTabs(attached.cdpPort, null), 4_000, "listDebuggableTabs");
    const liveTab = list?.find((t) => t.targetId === attached.targetId);
    await withCdpTimeout(host.attachToTarget(attached.cdpPort, attached.targetId, liveTab?.url ?? host.getUrl(), true, attached.process), 8_000, "attachToTarget");
    return host.getTabState();
  }, { throwOnTimeout: true });
}

export async function runSessionSwitchTab(host: ChromeSessionOpsHost, targetId: string) {
  await host.ensureStarted();
  const clean = targetId.trim();
  if (!clean) throw new Error("Missing targetId");
  const cur = host.getTabState();
  const ack = await host.onTargetSwitch?.({ fromTargetId: cur.activeTargetId, toTargetId: clean, currentUrl: cur.currentUrl, generation: cur.generation });
  if (ack && ack.ok === false) {
    throw new OspPluginError({ status: 409, errorCode: ack.errorCode ?? "TARGET_SWITCH_REJECTED", message: ack.message ?? "Target switch rejected", generation: cur.generation });
  }
  const port = host.getAttached()?.cdpPort ?? 0;
  await host.lifecycleQueue.add(async () => {
    await withCdpTimeout(CDP.Activate({ host: "127.0.0.1", port, id: clean }), 2_500, "CDP.Activate").catch(() => {});
    const list = await listDebuggableTabs(port, null);
    const tab = list?.find((t) => t.targetId === clean);
    await host.attachToTarget(port, clean, tab?.url ?? host.getUrl(), true);
  });
  return { targetId: clean, generation: host.getGeneration(), currentUrl: host.getUrl() };
}

export async function runSessionRequestKeyframe(host: ChromeSessionOpsHost, refresh = false): Promise<void> {
  const attached = host.getAttached();
  if (!attached) return;
  if (host.getBackend() === "selkies") { if (host.selkiesPump.isRunning) host.selkiesPump.triggerNow(); return; }
  const cached = host.getCachedStreamFrame();
  const snapGen = host.getGeneration(), snapUrl = host.getUrl();
  const vp = host.getViewportDims(), stream = host.getStreamDims();
  if (!refresh && cached && isCachedJpegFrameValid(cached, { generation: snapGen, url: snapUrl, frameWidth: stream.width, frameHeight: stream.height })) {
    host.publishJpeg(cached.buf, cached);
    return;
  }
  await requestSessionStreamKeyframe({
    deviceId: host.deviceId, client: attached.client, viewportWidth: vp.width, viewportHeight: vp.height,
    streamWidth: stream.width, streamHeight: stream.height, deviceScaleFactor: host.getDeviceScaleFactor(), quality: host.quality,
    generation: snapGen, activeTargetId: attached.targetId, currentUrl: snapUrl,
    cachedFrame: cached, getCachedFrame: () => host.getCachedStreamFrame(),
    isCurrentSessionState: () => {
      const cv = host.getViewportDims(), cs = host.getStreamDims();
      return host.isCurrentClient(attached.client) && host.getGeneration() === snapGen && host.getUrl() === snapUrl &&
        cv.width === vp.width && cv.height === vp.height && cs.width === stream.width && cs.height === stream.height;
    },
    setCachedFrame: (frame) => host.setCachedStreamFrame(frame),
    isCurrent: () => {
      const cs = host.getStreamDims();
      return host.getAttached() !== null && snapGen === host.getGeneration() && snapUrl === host.getUrl() && cs.width === stream.width && cs.height === stream.height;
    },
    publish: (buf, dims) => host.publishJpeg(buf, dims),
    warn: (msg) => host.logger.warn(msg),
  });
}

export async function runSessionCaptureScreenshot(
  host: ChromeSessionOpsHost, signal?: AbortSignal, options?: Pick<ScreenshotOptions, "maxEdge" | "quality">,
): Promise<DeviceScreenshotResponse> {
  await host.ensureStarted();
  const attached = host.getAttached();
  if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "Chrome CDP client not connected" });
  const norm = normalizeScreenshotOptions(options);
  const snapGen = host.getGeneration(), snapUrl = host.getUrl();
  const vp = host.getViewportDims(), shot = host.getScreenshotDims();
  const target = computeScreenshotTargetSize(shot.width, shot.height, norm.maxEdge);
  return captureSessionJpegScreenshot({
    deviceId: host.deviceId, client: attached.client, viewportWidth: vp.width, viewportHeight: vp.height,
    frameWidth: target.width, frameHeight: target.height, deviceScaleFactor: host.getDeviceScaleFactor(), quality: norm.quality ?? host.quality,
    generation: snapGen, activeTargetId: attached.targetId, currentUrl: snapUrl,
    cachedFrame: host.getCachedScreenshotFrame(), getCachedFrame: () => host.getCachedScreenshotFrame(),
    isCurrentSessionState: () => {
      const cv = host.getViewportDims();
      return host.isCurrentClient(attached.client) && host.getGeneration() === snapGen && host.getUrl() === snapUrl &&
        cv.width === vp.width && cv.height === vp.height;
    },
    setCachedFrame: (frame) => host.setCachedScreenshotFrame(frame),
    warn: (msg) => host.logger.warn(msg),
    signal,
  });
}

export async function runSessionDispatchInput(
  host: ChromeSessionOpsHost,
  events: readonly DeviceInputEvent[],
  clipboard: SessionClipboardBuffer,
  opts: { expectedGeneration?: number; signal?: AbortSignal } = {},
): Promise<DeviceInputResponse> {
  if (!host.getAttached()) await host.ensureStarted();
  const attached = host.getAttached();
  if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "CDP client unavailable", generation: host.getGeneration() });
  return dispatchSessionInputBatch({
    client: attached.client, events, expectedGeneration: opts.expectedGeneration, signal: opts.signal, clipboard,
    getGeneration: () => host.getGeneration(), getViewport: () => host.getViewportDims(),
    onResize: (w, h) => runSessionResize(host, w, h),
    onInputApplied: () => { host.clearFrameCaches(); if (host.getBackend() === "selkies") host.selkiesPump.triggerNow(); },
  });
}

export async function runRecoverChromeTarget(host: ChromeSessionOpsHost, cdpPort: number, deadTargetId: string): Promise<void> {
  if (host.getState().phase !== "attached") return;
  await host.lifecycleQueue.add(async () => {
    const attached = host.getAttached();
    if (!attached) return;
    await recoverSessionToSurvivingTarget({
      cdpPort, deadTargetId,
      attachNext: (tid, url) => host.attachToTarget(cdpPort, tid, url, true, attached.process),
      cleanupEmptyBrowser: async () => {
        host.clearFrameCaches();
        host.network.clearInflight();
        host.bumpGeneration();
        host.setState(releaseToIdle(host.getState()));
        await attached.stack.disposeAsync().catch(() => {});
        await terminateManagedProcess(attached.process, 1_500);
        host.selkiesPump.stop();
        host.clearViewers();
        await host.stopSelkies();
        await host.writeRuntime(null).catch(() => {});
        const subs = [...host.subscribers];
        host.subscribers.clear();
        for (const sub of subs) { try { sub.onError?.(1011, "All browser targets closed"); } catch {} }
      },
    });
  });
}

export async function runSessionStop(host: ChromeSessionOpsHost, opts: { killProcess?: boolean } = {}): Promise<void> {
  const state = host.getState();
  if (state.phase === "closed") return;
  if (state.phase === "closing") return state.promise;
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
  const pendingConnect = state.phase === "connecting" ? state.promise : null;
  const clientToFlush = state.phase === "attached" ? state.client : null;
  const { nextState, stackToDispose, processToHandle } = beginClosing(state, stopPromise);
  host.setState(nextState);
  try {
    host.abortController.abort();
    host.selkiesPump.stop();
    host.clearViewers();
    for (const w of [...host.navWaiters]) { host.navWaiters.delete(w); w.resolve(null); }
    if (pendingConnect) await withCdpTimeout(pendingConnect, 5_000, "pendingConnect").catch(() => {});
    const shouldKill = Boolean(processToHandle && (opts.killProcess ?? processToHandle.ownership === "owned"));
    if (clientToFlush && processToHandle && shouldKill) {
      await withCdpTimeout(clientToFlush.Browser.close(), 1_500, "Browser.close").catch(() => {});
      if (processToHandle.proc) {
        for (let i = 0; i < 15 && isChildAlive(processToHandle.proc, process.platform); i += 1) {
          await new Promise<void>((r) => { const timer = setTimeout(r, 100); timer.unref?.(); });
        }
      }
    }
    if (stackToDispose) await stackToDispose.disposeAsync().catch(() => {});
    if (processToHandle && shouldKill) { await terminateManagedProcess(processToHandle, 2_000); await host.stopSelkies(); }
    if (!processToHandle || shouldKill) await host.writeRuntime(null).catch(() => {});
    await host.downloads.cleanup();
  } finally {
    host.setState(finishClosed(host.getState()));
    resolveStop();
  }
}
