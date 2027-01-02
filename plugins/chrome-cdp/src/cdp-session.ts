import {
  encodeFramePacket,
  encodeSessionPacket,
  OspPluginError,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceScreenshotResponse,
  type ScreenshotOptions,
} from "@anyscreendive/protocol";
import type { Client as CdpClient } from "chrome-remote-interface";
import PQueue from "p-queue";
import type { BrowserInstanceRecord } from "./browser-discovery.ts";
import { CdpDownloadManager } from "./cdp-downloads.ts";
import { createSessionClipboardBuffer } from "./cdp-input.ts";
import {
  runRecoverChromeTarget,
  runSessionCaptureScreenshot,
  runSessionCloseTab,
  runSessionDispatchInput,
  runSessionNavigate,
  runSessionNewTab,
  runSessionReconnect,
  runSessionRequestKeyframe,
  runSessionResize,
  runSessionStop,
  runSessionSwitchTab,
  runSessionTraverseHistory,
  terminateManagedProcess,
  type ChromeAttached,
  type ChromeProcess,
  type ChromeSessionOpsHost,
  type ChromeState,
  type ChromeStreamBackend,
  type ChromeTargetSwitchEvent,
  type ChromeTargetSwitchHook,
} from "./cdp-session-ops.ts";
import {
  bindSessionClientEvents,
  connectCdpPageTarget,
  createSessionStreamSubscription,
  diagnoseSessionHealth,
  enableCdpDomains,
  importSessionCookies,
  isCachedJpegFrameValid,
  locateSessionElements,
  setSessionCookies,
  startCdpPageScreencast,
  streamScreencastQuality,
  waitForGenerationNavCommit,
  type CachedJpegFrame,
  type StreamEventCallbacks,
} from "./cdp-stream-ops.ts";
import {
  listDebuggableTabs,
  pickInitialPageTarget,
  recordOpenedTab,
  runCdpCaptureScreenshot,
  runCdpGetPageText,
  type ChromeTabInfo,
  type OpenedTabSummary,
} from "./cdp-targets.ts";
import { setFileInputViaCdp } from "./cdp-upload.ts";
import type { CdpCookieInput } from "./cookie-import.ts";
import type { LocatedElement, PageTextResult } from "./dom-helpers.ts";
import { computeScreenshotSize, computeStreamFrameSize, type FrameDimensions, type LocateCoordSpace } from "./input-map.ts";
import type { ManagedChromeRuntime } from "./process-safety.ts";
import { acquireOrLaunchChromeRuntime } from "./selkies-lifecycle.ts";
import { buildSelkiesBasePath, SelkiesFramePump, type SelkiesWaylandHandle } from "./selkies-session.ts";
import { attachReady, beginConnecting, evaluateResizeGuard, patchAttached, releaseToIdle, setConnectingProcess } from "./session-state.ts";
import { applyStorageSeed, type StorageSeedOriginInput } from "./storage-seed.ts";
import { normalizeMockRules, WebNetworkState, type CookieInput, type HeaderRule, type HttpMockRuleInput } from "./web-network.ts";

export type { ChromeStreamBackend, ChromeTargetSwitchEvent, ChromeTargetSwitchHook };
export type { ChromeTabInfo } from "./cdp-targets.ts";
export type { StreamEventCallbacks } from "./cdp-stream-ops.ts";
export { OspPluginError } from "@anyscreendive/protocol";

export interface SessionLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export class ChromeCdpSession {
  readonly record: BrowserInstanceRecord;
  readonly network = new WebNetworkState();
  private readonly logger: SessionLogger;
  private readonly onUrlChanged: (url: string) => void;
  private readonly onViewportChanged: (width: number, height: number) => Promise<void>;
  private readonly onBackendChanged?: () => void;
  private readonly onTargetSwitch?: ChromeTargetSwitchHook;
  private readonly beforeInitialNavigate?: (client: CdpClient) => Promise<void>;
  private readonly readRuntime: () => Promise<ManagedChromeRuntime | null>;
  private readonly writeRuntime: (runtime: ManagedChromeRuntime | null) => Promise<void>;
  private readonly lifecycleQueue = new PQueue({ concurrency: 1 });
  private readonly viewportCaptureQueue = new PQueue({ concurrency: 1, intervalCap: 1, interval: 300 });
  private readonly subscribers = new Set<StreamEventCallbacks>();
  private readonly abortController = new AbortController();
  private readonly navWaiters = new Set<{ gen: number; resolve: (url: string | null) => void }>();

  private state: ChromeState = { phase: "idle" };
  private generation = 1;
  private currentUrl = "about:blank";
  private viewportWidth: number;
  private viewportHeight: number;
  private streamWidth: number;
  private streamHeight: number;
  private screenshotWidth: number;
  private screenshotHeight: number;
  private deviceScaleFactor: number;
  private readonly quality: number;
  private readonly pluginDataDir?: string;
  private backend: ChromeStreamBackend;
  private selkies: SelkiesWaylandHandle | null = null;
  private legacySelkiesCleanup: (() => Promise<void>) | null = null;
  private hasControlViewer = false;
  private hasMediaViewer = false;
  private readonly selkiesPump: SelkiesFramePump;
  private cachedStreamFrame: CachedJpegFrame | null = null;
  private cachedScreenshotFrame: CachedJpegFrame | null = null;
  private tabs: ChromeTabInfo[] = [];
  private recentOpenedTabs: OpenedTabSummary[] = [];
  private readonly downloads: CdpDownloadManager;
  private readonly clipboard = createSessionClipboardBuffer();
  private storageSeedScriptId: string | null = null;
  private readonly opsHost: ChromeSessionOpsHost;

  constructor(opts: {
    record: BrowserInstanceRecord;
    logger: SessionLogger;
    pluginDataDir?: string;
    streamBackend?: ChromeStreamBackend;
    onUrlChanged: (url: string) => void;
    onViewportChanged: (width: number, height: number) => Promise<void>;
    onBackendChanged?: () => void;
    onTargetSwitch?: ChromeTargetSwitchHook;
    beforeInitialNavigate?: (client: CdpClient) => Promise<void>;
    readRuntime: () => Promise<ManagedChromeRuntime | null>;
    writeRuntime: (runtime: ManagedChromeRuntime | null) => Promise<void>;
  }) {
    this.record = opts.record;
    this.downloads = new CdpDownloadManager(opts.record.id);
    this.logger = opts.logger;
    this.pluginDataDir = opts.pluginDataDir;
    this.backend = opts.streamBackend ?? "screencast";
    this.onUrlChanged = opts.onUrlChanged;
    this.onViewportChanged = opts.onViewportChanged;
    this.onBackendChanged = opts.onBackendChanged;
    this.onTargetSwitch = opts.onTargetSwitch;
    this.beforeInitialNavigate = opts.beforeInitialNavigate;
    this.readRuntime = opts.readRuntime;
    this.writeRuntime = opts.writeRuntime;
    this.viewportWidth = opts.record.viewportWidth;
    this.viewportHeight = opts.record.viewportHeight;
    this.deviceScaleFactor = this.backend === "selkies" ? 1 : opts.record.deviceScaleFactor === 1 ? 1 : 2;
    this.quality = Math.min(100, Math.max(40, Math.round(opts.record.quality || 85)));
    const streamDims = this.computeStreamDims(this.viewportWidth, this.viewportHeight);
    const screenshotDims = this.computeScreenshotDims(this.viewportWidth, this.viewportHeight);
    [this.streamWidth, this.streamHeight] = [streamDims.width, streamDims.height];
    [this.screenshotWidth, this.screenshotHeight] = [screenshotDims.width, screenshotDims.height];
    this.selkiesPump = new SelkiesFramePump({
      onSession: () => this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, false)),
      onFrame: (buf, dims) => { if (dims.generation === undefined || dims.generation === this.generation) this.publishJpeg(buf, dims); },
      capture: async () => {
        const a = this.getAttached();
        if (!a || this.backend !== "selkies") return null;
        const captureGen = this.generation;
        const shot = await runCdpCaptureScreenshot({
          client: a.client, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight,
          frameWidth: this.streamWidth, frameHeight: this.streamHeight, deviceScaleFactor: 1, quality: streamScreencastQuality(this.quality),
        });
        return captureGen === this.generation ? { ...shot, generation: captureGen } : null;
      },
    });
    this.opsHost = {
      deviceId: this.record.id, network: this.network, downloads: this.downloads, lifecycleQueue: this.lifecycleQueue,
      subscribers: this.subscribers, abortController: this.abortController, navWaiters: this.navWaiters,
      selkiesPump: this.selkiesPump, logger: this.logger, onViewportChanged: this.onViewportChanged,
      onTargetSwitch: this.onTargetSwitch, writeRuntime: this.writeRuntime, quality: this.quality,
      getState: () => this.state, setState: (next) => { this.state = next; },
      getAttached: () => this.getAttached(), isCurrentClient: (c) => this.isCurrentClient(c), isStopped: () => this.isStopped(),
      getGeneration: () => this.generation, bumpGeneration: () => { this.generation += 1; },
      getUrl: () => this.currentUrl, applyUrl: (u) => this.applyUrl(u),
      getBackend: () => this.backend, getSelkies: () => this.selkies, getDeviceScaleFactor: () => this.deviceScaleFactor,
      getViewers: () => ({ hasControlViewer: this.hasControlViewer, hasMediaViewer: this.hasMediaViewer }),
      clearViewers: () => { this.hasControlViewer = false; this.hasMediaViewer = false; },
      getViewportDims: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      getStreamDims: () => ({ width: this.streamWidth, height: this.streamHeight }),
      getScreenshotDims: () => ({ width: this.screenshotWidth, height: this.screenshotHeight }),
      setDimensions: (vp, stream, shot) => {
        this.viewportWidth = vp.width; this.viewportHeight = vp.height;
        this.streamWidth = stream.width; this.streamHeight = stream.height;
        this.screenshotWidth = shot.width; this.screenshotHeight = shot.height;
      },
      computeStreamDims: (w, h) => this.computeStreamDims(w, h),
      computeScreenshotDims: (w, h) => this.computeScreenshotDims(w, h),
      getTabState: () => ({ activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, generation: this.generation }),
      getCachedStreamFrame: () => this.cachedStreamFrame, setCachedStreamFrame: (f) => { this.cachedStreamFrame = f; },
      getCachedScreenshotFrame: () => this.cachedScreenshotFrame, setCachedScreenshotFrame: (f) => { this.cachedScreenshotFrame = f; },
      ensureStarted: () => this.ensureStarted(), startScreencast: () => this.startScreencast(), stopScreencast: () => this.stopScreencast(),
      clearFrameCaches: () => this.clearFrameCaches(),
      broadcastJson: (ev) => this.broadcastJson(ev), broadcastBinary: (f) => this.broadcastBinary(f),
      publishJpeg: (b, d) => this.publishJpeg(b, d),
      waitForNavCommit: (g, ms, s) => waitForGenerationNavCommit(this.navWaiters, g, ms, s),
      attachToTarget: (p, t, u, sw, pr) => this.attachToTarget(p, t, u, sw, pr),
      stopSelkies: () => this.stopSelkies(), listTabs: () => this.listTabs(),
    };
  }

  private computeStreamDims(w: number, h: number): FrameDimensions {
    return this.backend === "selkies" ? computeScreenshotSize(w, h, 1) : computeStreamFrameSize(w, h);
  }
  private computeScreenshotDims(w: number, h: number): FrameDimensions { return computeScreenshotSize(w, h, this.deviceScaleFactor); }
  setStreamDemand(d: { readonly hasMediaViewers: boolean; readonly hasControlViewers: boolean }): void {
    this.hasMediaViewer = d.hasMediaViewers; this.hasControlViewer = d.hasControlViewers;
    if (this.backend !== "selkies") return;
    if (d.hasMediaViewers) this.selkiesPump.start(); else this.selkiesPump.stop();
  }
  setStreamMode(mode: "media" | "control"): void { this.setStreamDemand({ hasMediaViewers: mode === "media", hasControlViewers: mode === "control" }); }
  get streamBackend(): ChromeStreamBackend { return this.backend; }
  get selkiesPort(): number { return this.selkies?.port ?? 0; }
  get selkiesBasePath(): string { return this.selkies?.basePath ?? buildSelkiesBasePath(this.record.id); }
  private setBackend(next: ChromeStreamBackend): void {
    const changed = this.backend !== next, prevW = this.streamWidth, prevH = this.streamHeight;
    this.backend = next;
    this.deviceScaleFactor = next === "selkies" ? 1 : this.record.deviceScaleFactor === 1 ? 1 : 2;
    const s = this.computeStreamDims(this.viewportWidth, this.viewportHeight);
    const sh = this.computeScreenshotDims(this.viewportWidth, this.viewportHeight);
    [this.streamWidth, this.streamHeight, this.screenshotWidth, this.screenshotHeight] = [s.width, s.height, sh.width, sh.height];
    this.clearFrameCaches();
    if (changed) {
      if (prevW !== this.streamWidth || prevH !== this.streamHeight) this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, false));
      this.onBackendChanged?.();
    }
  }
  private clearFrameCaches(): void { this.cachedStreamFrame = null; this.cachedScreenshotFrame = null; }
  get currentGeneration(): number { return this.generation; }
  get url(): string { return this.currentUrl; }
  get width(): number { return this.viewportWidth; }
  get height(): number { return this.viewportHeight; }
  get encodedWidth(): number { return this.streamWidth; }
  get encodedHeight(): number { return this.streamHeight; }
  get downloadDir(): string | null { return this.downloads.downloadDir; }
  getDownloads() { return this.downloads.getRecords(); }
  clearNetworkLog(): void { this.network.clearAll(); this.downloads.clear(); this.recentOpenedTabs = []; }
  get isReady(): boolean { return this.state.phase === "attached"; }
  get cdpPort(): number { return this.state.phase === "attached" ? this.state.cdpPort : 0; }
  get activeTargetId(): string | null { return this.state.phase === "attached" ? this.state.targetId : null; }
  get isScreencasting(): boolean { return this.state.phase === "attached" && this.backend === "screencast" && this.state.screencast === "running"; }
  private getAttached(): ChromeAttached | null { return this.state.phase === "attached" ? this.state : null; }
  private isCurrentClient(c: CdpClient): boolean { return this.state.phase === "attached" && this.state.client === c; }
  private isStopped(): boolean { return this.state.phase === "closing" || this.state.phase === "closed"; }
  private stoppedError(): OspPluginError { return new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: "Chrome session has been stopped" }); }

  async ensureStarted(timeoutMs = 15_000): Promise<void> {
    if (this.state.phase === "attached") return;
    if (this.isStopped()) throw this.stoppedError();
    if (this.state.phase === "connecting") {
      await this.state.promise;
      if (this.isStopped()) throw this.stoppedError();
      return;
    }
    let resolveStart!: () => void, rejectStart!: (err: unknown) => void;
    const startPromise = new Promise<void>((res, rej) => { resolveStart = res; rejectStart = rej; });
    this.state = beginConnecting(this.state, startPromise);
    void this.lifecycleQueue.add(() => this.startInternal(timeoutMs)).then(resolveStart, rejectStart);
    try { await startPromise; } catch (err) {
      if (this.state.phase === "connecting" && this.state.promise === startPromise) this.state = releaseToIdle(this.state);
      throw err;
    }
    if (this.isStopped()) throw this.stoppedError();
  }

  private isStartCancelled(): boolean { return this.abortController.signal.aborted || this.state.phase !== "connecting"; }
  private async cleanupOwnedLaunch(procHandle: ChromeProcess, clearRuntime: boolean): Promise<void> {
    if (procHandle.ownership === "owned") { await terminateManagedProcess(procHandle, 1_500); await this.stopSelkies(); }
    if (clearRuntime) await this.writeRuntime(null).catch(() => {});
  }
  private async stopSelkies(): Promise<void> {
    const sk = this.selkies, legacyCleanup = this.legacySelkiesCleanup;
    this.selkies = null; this.legacySelkiesCleanup = null;
    if (sk) await sk.stop().catch(() => {});
    if (legacyCleanup) await legacyCleanup().catch(() => {});
  }

  private async startInternal(timeoutMs: number): Promise<void> {
    const acquired = await acquireOrLaunchChromeRuntime({
      record: this.record, backend: this.backend, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight,
      pluginDataDir: this.pluginDataDir, timeoutMs, signal: this.abortController.signal,
      isCancelled: () => this.isStartCancelled(), logger: this.logger,
      readRuntime: this.readRuntime, writeRuntime: this.writeRuntime,
      onProcessProgress: (proc, port) => { this.state = setConnectingProcess(this.state, proc, port); },
      terminateOwnedProcess: (proc) => terminateManagedProcess(proc, 1_500),
    });
    if (!acquired) return;
    this.selkies = acquired.selkies;
    this.legacySelkiesCleanup = acquired.legacySelkiesCleanup ?? null;
    this.setBackend(acquired.backend);
    try {
      const target = await pickInitialPageTarget(acquired.cdpPort);
      if (this.isStartCancelled()) return this.cleanupOwnedLaunch(acquired.procHandle, true);
      await this.attachToTarget(acquired.cdpPort, target.targetId, target.url, false, acquired.procHandle);
    } catch (err) {
      if (!this.abortController.signal.aborted) await this.cleanupOwnedLaunch(acquired.procHandle, acquired.procHandle.ownership === "owned");
      throw err;
    }
    if (this.abortController.signal.aborted || this.state.phase !== "attached") return;
    if (this.beforeInitialNavigate) await this.beforeInitialNavigate(this.state.client).catch((e) => this.logger.warn(String(e)));
  }

  private async attachToTarget(
    cdpPort: number, targetId: string, targetUrl: string, isSwitch: boolean, processOverride?: ChromeProcess,
  ): Promise<void> {
    if (this.abortController.signal.aborted || this.isStopped()) return;
    const previousAttached = this.state.phase === "attached" ? this.state : null;
    const procHandle = processOverride ?? (this.state.phase === "attached" || this.state.phase === "connecting" ? this.state.process : null);
    if (!procHandle) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "No managed Chrome process available" });
    let resolveAttach = (): void => {};
    if (this.state.phase !== "connecting") {
      this.state = beginConnecting(this.state, new Promise<void>((r) => { resolveAttach = r; }), { process: procHandle, cdpPort });
    } else this.state = setConnectingProcess(this.state, procHandle, cdpPort);
    try {
      let client: CdpClient;
      try {
        client = await connectCdpPageTarget({
          cdpPort, targetId, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight,
          deviceScaleFactor: this.deviceScaleFactor, isSelkies: this.backend === "selkies",
        });
      } catch (err) {
        if (this.abortController.signal.aborted || this.state.phase !== "connecting") {
          await previousAttached?.stack.disposeAsync().catch(() => {});
        } else if (isSwitch && previousAttached) {
          // Keep the surviving attached session and managed Chrome process handle on tab-switch failure.
          this.state = previousAttached;
        }
        throw err;
      }
      if (this.abortController.signal.aborted || this.state.phase !== "connecting") {
        await client.close().catch(() => {});
        await previousAttached?.stack.disposeAsync().catch(() => {});
        return;
      }
      await previousAttached?.stack.disposeAsync().catch(() => {});
      this.storageSeedScriptId = null;
      const stack = new AsyncDisposableStack();
      stack.defer(async () => { await client.close().catch(() => {}); });
      this.state = attachReady(this.state, { cdpPort, targetId, client, stack, process: procHandle });
      if (isSwitch) { this.generation += 1; this.clearFrameCaches(); this.network.clearInflight(); }
      this.wireClientEvents(client, cdpPort, targetId);
      await enableCdpDomains(client);
      await this.downloads.applyToClient(client);
      await this.syncFetchInterception();
      const list = await listDebuggableTabs(cdpPort, targetId);
      if (list) this.tabs = list;
      if (targetUrl) this.applyUrl(targetUrl);
      if (isSwitch) {
        this.broadcastJson({ type: "generation", generation: this.generation, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, navigationState: "idle" });
        this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, false));
        if (this.subscribers.size > 0) await this.startScreencast().catch(() => {});
      }
    } finally { resolveAttach(); }
  }

  private wireClientEvents(client: CdpClient, cdpPort: number, targetId: string): void {
    bindSessionClientEvents({
      client, cdpPort, targetId, network: this.network, downloads: this.downloads, signal: this.abortController.signal,
      isCurrentClient: () => this.isCurrentClient(client),
      isScreencastRunning: () => this.state.phase === "attached" && this.state.screencast === "running",
      hasSubscribers: () => this.subscribers.size > 0, getActiveTargetId: () => this.activeTargetId,
      getViewport: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      onScreencastPayload: (decoded) => {
        if (this.state.phase !== "attached" || !decoded.dims) return;
        if (this.state.pendingResizeGuard) {
          const evaluated = evaluateResizeGuard(this.state.pendingResizeGuard, decoded.dims, Date.now());
          if (evaluated.nextGuard !== this.state.pendingResizeGuard) this.state = patchAttached(this.state, { pendingResizeGuard: evaluated.nextGuard });
          if (evaluated.drop) return;
        }
        if (decoded.dims.width !== this.streamWidth || decoded.dims.height !== this.streamHeight) {
          const q = this.viewportCaptureQueue;
          if (!q.size && !q.pending) {
            this.logger.warn(`Non-canonical screencast frame ${decoded.dims.width}x${decoded.dims.height} (expected ${this.streamWidth}x${this.streamHeight}) for ${this.record.id}; requesting stream keyframe`);
            void q.add(async () => this.subscribers.size > 0 ? this.requestKeyframe(true) : undefined);
          }
          return;
        }
        this.cachedStreamFrame = { buf: decoded.buf, atMs: Date.now(), width: this.streamWidth, height: this.streamHeight, generation: this.generation, url: this.currentUrl };
        this.publishJpeg(decoded.buf, decoded.dims);
      },
      onNavigated: (url, clearInflight) => {
        this.applyUrl(url);
        if (clearInflight) this.network.clearInflight();
        for (const w of [...this.navWaiters]) { if (w.gen === this.generation) { this.navWaiters.delete(w); w.resolve(url); } }
      },
      updateTabs: (updater) => { this.tabs = updater(this.tabs); },
      onTabObserved: (entry, isCreated) => { if (entry.targetId !== this.activeTargetId) this.recentOpenedTabs = recordOpenedTab(this.recentOpenedTabs, entry, isCreated); },
      onTabDestroyed: (tid) => { this.recentOpenedTabs = this.recentOpenedTabs.filter((t) => t.targetId !== tid); },
      onRecoverTarget: (port, deadId) => { void runRecoverChromeTarget(this.opsHost, port, deadId); },
    });
  }

  private applyUrl(url: string): void {
    const clean = url.trim();
    if (!clean || clean.startsWith("chrome-error://") || this.currentUrl === clean) return;
    this.currentUrl = clean;
    this.clearFrameCaches();
    if (clean !== "about:blank") this.onUrlChanged(clean);
    this.broadcastJson({ type: "generation", generation: this.generation, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, navigationState: "idle" });
  }

  private async syncFetchInterception(): Promise<void> {
    const attached = this.getAttached();
    if (!attached) return;
    const patterns = this.network.getFetchPatterns();
    if (patterns.length === 0) {
      if (attached.fetch === "enabled") {
        await attached.client.Fetch.disable().catch(() => {});
        if (this.isCurrentClient(attached.client)) this.state = patchAttached(this.state, { fetch: "disabled" });
      }
      return;
    }
    await attached.client.Fetch.enable({ patterns });
    if (this.isCurrentClient(attached.client)) this.state = patchAttached(this.state, { fetch: "enabled" });
  }

  subscribe(callbacks: StreamEventCallbacks, startupSignal?: AbortSignal): { unsubscribe: () => void; ready: Promise<void> } {
    return createSessionStreamSubscription({
      deviceId: this.record.id, subscribers: this.subscribers, callbacks, startupSignal,
      ensureStarted: () => this.ensureStarted(), startScreencast: () => this.startScreencast(),
      onZeroSubscribers: () => { this.hasControlViewer = false; this.hasMediaViewer = false; this.selkiesPump.stop(); void this.stopScreencast(); },
      getSnapshot: () => ({
        backend: this.backend, generation: this.generation, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl,
        streamWidth: this.streamWidth, streamHeight: this.streamHeight,
        cachedFrame: this.cachedStreamFrame && isCachedJpegFrameValid(this.cachedStreamFrame, { generation: this.generation, url: this.currentUrl, frameWidth: this.streamWidth, frameHeight: this.streamHeight }) ? this.cachedStreamFrame : null,
      }),
      publishCachedFrame: (frame) => this.publishJpeg(frame.buf, frame), warn: (msg) => this.logger.warn(msg),
    });
  }

  private broadcastBinary(frame: Uint8Array): void { for (const sub of this.subscribers) { try { sub.onBinaryFrame(frame); } catch {} } }
  private broadcastJson(ev: Record<string, unknown>): void { for (const sub of this.subscribers) { try { sub.onJsonEvent(ev); } catch {} } }
  private publishJpeg(buf: Uint8Array, { width, height }: { width: number; height: number }): void {
    if (width !== this.streamWidth || height !== this.streamHeight) {
      this.logger.warn(`Dropping out-of-contract JPEG frame ${width}x${height} (expected ${this.streamWidth}x${this.streamHeight}) for ${this.record.id}`);
      return;
    }
    this.broadcastBinary(encodeFramePacket("jpeg", Math.floor(performance.now() * 1000), buf));
  }

  async startScreencast(): Promise<void> {
    const attached = this.getAttached();
    if (!attached || attached.screencast === "running" || this.backend === "selkies") return;
    this.state = patchAttached(this.state, { screencast: "running" });
    try { await startCdpPageScreencast({ client: attached.client, maxWidth: this.streamWidth, maxHeight: this.streamHeight, quality: this.quality }); }
    catch (err) { if (this.isCurrentClient(attached.client)) this.state = patchAttached(this.state, { screencast: "stopped" }); throw err; }
  }

  async stopScreencast(): Promise<void> {
    const attached = this.getAttached();
    if (!attached || attached.screencast !== "running") return;
    this.state = patchAttached(this.state, { screencast: "stopped" });
    if (this.backend !== "selkies") await attached.client.Page.stopScreencast().catch(() => {});
  }

  resize(width: number, height: number): Promise<void> { return runSessionResize(this.opsHost, width, height); }
  navigate(rawUrl: string, reload = false, signal?: AbortSignal) { return runSessionNavigate(this.opsHost, rawUrl, reload, signal); }
  newTab(url?: string, signal?: AbortSignal) { return runSessionNewTab(this.opsHost, url, signal); }
  closeTab(targetId: string) { return runSessionCloseTab(this.opsHost, targetId); }
  traverseHistory(offset: -1 | 1, signal?: AbortSignal) { return runSessionTraverseHistory(this.opsHost, offset, signal); }
  reconnect() { return runSessionReconnect(this.opsHost); }
  switchTab(targetId: string) { return runSessionSwitchTab(this.opsHost, targetId); }
  stop(opts: { killProcess?: boolean } = {}): Promise<void> { return runSessionStop(this.opsHost, opts); }
  requestKeyframe(refresh = false): Promise<void> { return runSessionRequestKeyframe(this.opsHost, refresh); }
  captureScreenshot(signal?: AbortSignal, options?: Pick<ScreenshotOptions, "maxEdge" | "quality">): Promise<DeviceScreenshotResponse> {
    return runSessionCaptureScreenshot(this.opsHost, signal, options);
  }
  dispatchInput(events: readonly DeviceInputEvent[], opts: { expectedGeneration?: number; signal?: AbortSignal } = {}): Promise<DeviceInputResponse> {
    return runSessionDispatchInput(this.opsHost, events, this.clipboard, opts);
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    await this.ensureStarted();
    const list = await listDebuggableTabs(this.cdpPort, this.activeTargetId);
    if (list) this.tabs = list;
    return this.tabs;
  }
  async locateElements(opts: { text?: string; tag?: string; x?: number; y?: number; radius?: number; limit?: number; coordSpace?: LocateCoordSpace; screenSize?: { readonly width: number; readonly height: number } }): Promise<Array<LocatedElement & { nx: number; ny: number; fx: number; fy: number }>> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return locateSessionElements({ client: attached.client, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight, frameWidth: this.screenshotWidth, frameHeight: this.screenshotHeight, ...opts });
  }
  async getPageText(opts: { selector?: string; offset: number; maxChars: number; includeControls?: boolean }): Promise<PageTextResult> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return runCdpGetPageText(attached.client, opts);
  }
  async diagnosePageHealth(sinceMs?: number): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return { ...(await diagnoseSessionHealth({ client: attached.client, network: this.network, downloads: this.downloads, tabInfo: { openTabsCount: this.tabs.length, recentOpenedTabs: this.recentOpenedTabs }, currentUrl: this.currentUrl, generation: this.generation, sinceMs })), activeTargetId: attached.targetId };
  }
  async setFileInput(selector: string, files: readonly string[]) {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return setFileInputViaCdp({ client: attached.client, pluginDataDir: this.pluginDataDir, selector, files });
  }
  async setHttpMocks(rules: readonly HttpMockRuleInput[], replace = true) {
    this.network.setMocks(normalizeMockRules(rules), replace);
    await this.ensureStarted();
    await this.syncFetchInterception();
    return this.network.getMockSummary();
  }
  async clearHttpMocks(): Promise<void> { this.network.clearMocks(); if (this.state.phase === "attached") await this.syncFetchInterception(); }
  async setCookies(cookies: readonly CookieInput[], clear = false) {
    await this.ensureStarted();
    const a = this.getAttached();
    if (!a) throw new Error("CDP client unavailable");
    return setSessionCookies(a.client, cookies, this.currentUrl, clear);
  }
  async seedStorage(origins: readonly StorageSeedOriginInput[] = [], clearOrigins: readonly string[] = []) {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const applied = await applyStorageSeed(attached.client, this.storageSeedScriptId, origins, clearOrigins);
    this.storageSeedScriptId = applied.scriptId;
    return applied.result;
  }
  async importCookies(cookies: readonly CdpCookieInput[]) {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return importSessionCookies(attached.client, cookies);
  }
  async setHeaders(g: Record<string, string>, r: readonly HeaderRule[]) {
    this.network.setHeaders(g, r);
    await this.ensureStarted();
    await this.syncFetchInterception();
    return { fetchPatterns: this.network.getFetchPatterns().length };
  }
}
