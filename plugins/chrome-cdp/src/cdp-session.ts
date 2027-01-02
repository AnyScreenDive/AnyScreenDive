import {
  encodeFramePacket,
  encodeSessionPacket,
  OspPluginError,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceScreenshotResponse,
} from "@anyscreendive/protocol";
import CDP, { type Client as CdpClient } from "chrome-remote-interface";
import PQueue from "p-queue";
import { type BrowserInstanceRecord } from "./browser-discovery.ts";
import {
  applyChromeViewport,
  bindCdpClientEvents,
  decodeScreencastPayload,
  handleFetchRequestPaused,
  listDebuggableTabs,
  nonEmptyStr,
  pickInitialPageTarget,
  probePopupVisible,
  resolveNavigateTargetUrl,
  runCdpCaptureScreenshot,
  runCdpGetPageText,
  stopPageLoadingSafe,
  upsertTab,
  type ChromeTabInfo,
} from "./cdp-targets.ts";
import {
  captureSessionJpegScreenshot,
  connectCdpPageTarget,
  createSessionStreamSubscription,
  diagnoseSessionHealth,
  dispatchSessionInputBatch,
  enableCdpDomains,
  importSessionCookies,
  isCachedJpegFrameValid,
  locateSessionElements,
  navigateSessionTarget,
  probeWaylandScreenMatches,
  requestSessionStreamKeyframe,
  restartScreencastAfterResize,
  setSessionCookies,
  startCdpPageScreencast,
  streamScreencastQuality,
  waitForGenerationNavCommit,
  type CachedJpegFrame,
  type StreamEventCallbacks,
} from "./cdp-stream-ops.ts";
import { CdpDownloadManager } from "./cdp-downloads.ts";
import { type CdpCookieInput } from "./cookie-import.ts";
import { type LocatedElement, type PageTextResult } from "./dom-helpers.ts";
import {
  clampViewportSize,
  computeScreenshotSize,
  computeStreamFrameSize,
  type FrameDimensions,
  type LocateCoordSpace,
} from "./input-map.ts";
import { applyStorageSeed, type StorageSeedOriginInput } from "./storage-seed.ts";
import {
  isChildAlive,
  terminateChildTreeAsync,
  withCdpTimeout,
  type ManagedChromeRuntime,
  type ManagedSubprocess,
} from "./process-safety.ts";
import {
  acquireOrLaunchChromeRuntime,
  resizeSelkiesCompositor,
} from "./selkies-lifecycle.ts";
import {
  buildSelkiesBasePath,
  SelkiesFramePump,
  type SelkiesWaylandHandle,
} from "./selkies-session.ts";
import {
  attachReady,
  beginClosing,
  beginConnecting,
  evaluateResizeGuard,
  finishClosed,
  patchAttached,
  releaseToIdle,
  setConnectingProcess,
  type AttachedSessionState,
  type ManagedProcessHandle,
  type SessionLifecycleState,
} from "./session-state.ts";
import {
  normalizeMockRules,
  WebNetworkState,
  type CookieInput,
  type HeaderRule,
  type HttpMockRuleInput,
} from "./web-network.ts";

export type ChromeStreamBackend = "selkies" | "screencast";
export type { ChromeTabInfo } from "./cdp-targets.ts";
export type { StreamEventCallbacks } from "./cdp-stream-ops.ts";
export { OspPluginError } from "@anyscreendive/protocol";

export interface SessionLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export type ChromeTargetSwitchEvent = { fromTargetId: string | null; toTargetId: string; currentUrl: string; generation: number };
export type ChromeTargetSwitchHook = (event: ChromeTargetSwitchEvent) => Promise<{ ok: boolean; errorCode?: string; message?: string } | void>;
type ChromeState = SessionLifecycleState<CdpClient, AsyncDisposableStack, ManagedSubprocess>;
type ChromeAttached = AttachedSessionState<CdpClient, AsyncDisposableStack, ManagedSubprocess>;
type ChromeProcess = ManagedProcessHandle<ManagedSubprocess>;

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
  private readonly resizeQueue = new PQueue({ concurrency: 1 });
  private readonly viewportCaptureQueue = new PQueue({ concurrency: 1, intervalCap: 1, interval: 300 });
  private readonly subscribers = new Set<StreamEventCallbacks>();
  private readonly abortController = new AbortController();
  private readonly navWaiters = new Set<{ gen: number; resolve: (url: string | null) => void }>();
  private readonly popupProbing = new Set<string>();

  private state: ChromeState = { phase: "idle" };
  private generation = 1;
  private currentUrl: string;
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
  private lastInputAtMs = 0;
  private tabs: ChromeTabInfo[] = [];
  private readonly downloads: CdpDownloadManager;
  private storageSeedScriptId: string | null = null;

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
    this.currentUrl = "about:blank";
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
      onFrame: (buf, dims) => {
        if (dims.generation !== undefined && dims.generation !== this.generation) return;
        this.publishJpeg(buf, dims);
      },
      capture: async () => {
        const a = this.getAttached();
        if (!a || this.backend !== "selkies") return null;
        const captureGen = this.generation;
        const shot = await runCdpCaptureScreenshot({
          client: a.client,
          viewportWidth: this.viewportWidth,
          viewportHeight: this.viewportHeight,
          frameWidth: this.streamWidth,
          frameHeight: this.streamHeight,
          deviceScaleFactor: 1,
          quality: streamScreencastQuality(this.quality),
        });
        if (captureGen !== this.generation) return null;
        return { ...shot, generation: captureGen };
      },
    });
  }

  private computeStreamDims(width: number, height: number): FrameDimensions {
    return this.backend === "selkies" ? computeScreenshotSize(width, height, 1) : computeStreamFrameSize(width, height);
  }
  private computeScreenshotDims(width: number, height: number): FrameDimensions {
    return computeScreenshotSize(width, height, this.deviceScaleFactor);
  }

  setStreamDemand(demand: { readonly hasMediaViewers: boolean; readonly hasControlViewers: boolean }): void {
    this.hasMediaViewer = demand.hasMediaViewers;
    this.hasControlViewer = demand.hasControlViewers;
    if (this.backend !== "selkies") return;
    if (demand.hasMediaViewers) this.selkiesPump.start();
    else this.selkiesPump.stop();
  }

  setStreamMode(mode: "media" | "control"): void {
    this.setStreamDemand({
      hasMediaViewers: mode === "media",
      hasControlViewers: mode === "control",
    });
  }

  get streamBackend(): ChromeStreamBackend { return this.backend; }
  get selkiesPort(): number { return this.selkies?.port ?? 0; }
  get selkiesBasePath(): string { return this.selkies?.basePath ?? buildSelkiesBasePath(this.record.id); }
  private setBackend(next: ChromeStreamBackend): void {
    const changed = this.backend !== next;
    const prevStreamW = this.streamWidth, prevStreamH = this.streamHeight;
    this.backend = next;
    this.deviceScaleFactor = next === "selkies" ? 1 : this.record.deviceScaleFactor === 1 ? 1 : 2;
    const streamDims = this.computeStreamDims(this.viewportWidth, this.viewportHeight);
    const screenshotDims = this.computeScreenshotDims(this.viewportWidth, this.viewportHeight);
    [this.streamWidth, this.streamHeight] = [streamDims.width, streamDims.height];
    [this.screenshotWidth, this.screenshotHeight] = [screenshotDims.width, screenshotDims.height];
    this.clearFrameCaches();
    if (changed) {
      if (prevStreamW !== this.streamWidth || prevStreamH !== this.streamHeight) this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, false));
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
  clearNetworkLog(): void { this.network.clearAll(); this.downloads.clear(); }
  get isReady(): boolean { return this.state.phase === "attached"; }
  get cdpPort(): number { return this.state.phase === "attached" ? this.state.cdpPort : 0; }
  get activeTargetId(): string | null { return this.state.phase === "attached" ? this.state.targetId : null; }
  get isScreencasting(): boolean { return this.state.phase === "attached" && this.backend === "screencast" && this.state.screencast === "running"; }

  private getAttached(): ChromeAttached | null {
    return this.state.phase === "attached" ? this.state : null;
  }

  private isCurrentClient(client: CdpClient): boolean {
    return this.state.phase === "attached" && this.state.client === client;
  }

  private isStopped(): boolean {
    return this.state.phase === "closing" || this.state.phase === "closed";
  }

  private stoppedError(): OspPluginError {
    return new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: "Chrome session has been stopped" });
  }

  async ensureStarted(timeoutMs = 15_000): Promise<void> {
    if (this.state.phase === "attached") return;
    if (this.isStopped()) throw this.stoppedError();
    if (this.state.phase === "connecting") {
      await this.state.promise;
      if (this.isStopped()) throw this.stoppedError();
      return;
    }
    let resolveStart!: () => void;
    let rejectStart!: (err: unknown) => void;
    const startPromise = new Promise<void>((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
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
    if (procHandle.ownership === "owned") { await this.terminateProcess(procHandle, 1_500); await this.stopSelkies(); }
    if (clearRuntime) await this.writeRuntime(null).catch(() => {});
  }
  private async stopSelkies(): Promise<void> {
    const sk = this.selkies;
    const legacyCleanup = this.legacySelkiesCleanup;
    this.selkies = null;
    this.legacySelkiesCleanup = null;
    if (sk) await sk.stop().catch(() => {});
    if (legacyCleanup) await legacyCleanup().catch(() => {});
  }

  private async startInternal(timeoutMs: number): Promise<void> {
    const acquired = await acquireOrLaunchChromeRuntime({
      record: this.record,
      backend: this.backend,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
      pluginDataDir: this.pluginDataDir,
      timeoutMs,
      signal: this.abortController.signal,
      isCancelled: () => this.isStartCancelled(),
      logger: this.logger,
      readRuntime: this.readRuntime,
      writeRuntime: this.writeRuntime,
      onProcessProgress: (proc, port) => {
        this.state = setConnectingProcess(this.state, proc, port);
      },
      terminateOwnedProcess: (proc) => this.terminateProcess(proc, 1_500),
    });
    if (!acquired) return;
    this.selkies = acquired.selkies;
    this.legacySelkiesCleanup = acquired.legacySelkiesCleanup ?? null;
    this.setBackend(acquired.backend);
    const { procHandle, cdpPort } = acquired;
    try {
      const target = await pickInitialPageTarget(cdpPort);
      if (this.isStartCancelled()) return this.cleanupOwnedLaunch(procHandle, true);
      await this.attachToTarget(cdpPort, target.targetId, target.url, false, procHandle);
    } catch (err) {
      if (!this.abortController.signal.aborted) await this.cleanupOwnedLaunch(procHandle, procHandle.ownership === "owned");
      throw err;
    }
    if (this.abortController.signal.aborted || this.state.phase !== "attached") return;
    if (this.beforeInitialNavigate) await this.beforeInitialNavigate(this.state.client).catch((e) => this.logger.warn(String(e)));
  }

  private async attachToTarget(
    cdpPort: number,
    targetId: string,
    targetUrl: string,
    isSwitch: boolean,
    processOverride?: ChromeProcess,
  ): Promise<void> {
    if (this.abortController.signal.aborted || this.state.phase === "closing" || this.state.phase === "closed") return;
    const procHandle =
      processOverride ??
      (this.state.phase === "attached" || this.state.phase === "connecting" ? this.state.process : null);
    if (!procHandle) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "No managed Chrome process available" });
    const previousStack = this.state.phase === "attached" ? this.state.stack : null;
    let resolveAttach = (): void => {};
    if (this.state.phase !== "connecting") {
      const attachPromise = new Promise<void>((resolve) => { resolveAttach = resolve; });
      this.state = beginConnecting(this.state, attachPromise, { process: procHandle, cdpPort });
    } else {
      this.state = setConnectingProcess(this.state, procHandle, cdpPort);
    }
    try {
      if (previousStack) await previousStack.disposeAsync().catch(() => {});
      this.storageSeedScriptId = null;
      let client: CdpClient;
      try {
        client = await connectCdpPageTarget({
          cdpPort,
          targetId,
          viewportWidth: this.viewportWidth,
          viewportHeight: this.viewportHeight,
          deviceScaleFactor: this.deviceScaleFactor,
          isSelkies: this.backend === "selkies",
        });
      } catch (err) {
        if (this.state.phase === "connecting" && isSwitch) this.state = releaseToIdle(this.state);
        throw err;
      }
      if (this.abortController.signal.aborted || this.state.phase !== "connecting") {
        await client.close().catch(() => {});
        return;
      }
      const stack = new AsyncDisposableStack();
      stack.defer(async () => { await client.close().catch(() => {}); });
      this.state = attachReady(this.state, { cdpPort, targetId, client, stack, process: procHandle });
      if (isSwitch) {
        this.generation += 1;
        this.clearFrameCaches();
        this.network.clearInflight();
      }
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
    } finally {
      resolveAttach();
    }
  }

  private wireClientEvents(client: CdpClient, cdpPort: number, targetId: string): void {
    bindCdpClientEvents({
      client,
      cdpPort,
      targetId,
      network: this.network,
      downloads: this.downloads,
      isCurrentClient: () => this.isCurrentClient(client),
      onScreencastFrame: (params) => {
        if (this.state.phase !== "attached" || this.state.client !== client || this.state.screencast !== "running") return;
        if (typeof params.sessionId === "number") void client.Page.screencastFrameAck({ sessionId: params.sessionId }).catch(() => {});
        if (this.subscribers.size === 0) return;
        const decoded = decodeScreencastPayload(params, this.viewportWidth, this.viewportHeight);
        if (!decoded || !decoded.dims) return;
        if (this.state.pendingResizeGuard) {
          const evaluated = evaluateResizeGuard(this.state.pendingResizeGuard, decoded.dims, Date.now());
          if (evaluated.nextGuard !== this.state.pendingResizeGuard) this.state = patchAttached(this.state, { pendingResizeGuard: evaluated.nextGuard });
          if (evaluated.drop) return;
        }
        if (decoded.dims.width !== this.streamWidth || decoded.dims.height !== this.streamHeight) {
          const queue = this.viewportCaptureQueue;
          if (!queue.size && !queue.pending) {
            this.logger.warn(`Non-canonical screencast frame ${decoded.dims.width}x${decoded.dims.height} (expected ${this.streamWidth}x${this.streamHeight}) for ${this.record.id}; requesting stream keyframe`);
            void queue.add(async () => this.subscribers.size > 0 ? this.requestKeyframe(true) : undefined);
          }
          return;
        }
        this.cachedStreamFrame = { buf: decoded.buf, atMs: Date.now(), width: this.streamWidth, height: this.streamHeight, generation: this.generation, url: this.currentUrl };
        this.publishJpeg(decoded.buf, decoded.dims);
      },
      onNavigated: (url, clearInflight) => {
        this.applyUrl(url);
        if (clearInflight) this.network.clearInflight();
        this.resolveNavWaiters(url);
      },
      onFetchPaused: (params) => {
        void handleFetchRequestPaused({ client, params, network: this.network, isCurrentClient: () => this.isCurrentClient(client), signal: this.abortController.signal });
      },
      onTargetUpsert: (info, tid, url) => {
        this.tabs = upsertTab(this.tabs, {
          targetId: tid, url, title: String(info.title ?? ""), active: tid === this.activeTargetId,
          ...(nonEmptyStr(info.openerId) ? { openerId: nonEmptyStr(info.openerId)! } : {}),
        });
        this.maybeAutoFollowPopup(cdpPort, info);
      },
      onTargetDestroyed: (tid) => {
        this.tabs = this.tabs.filter((t) => t.targetId !== tid);
        if (tid === targetId && this.isCurrentClient(client)) void this.recoverToSurvivingTarget(cdpPort, tid);
      },
      onTargetLost: () => { void this.recoverToSurvivingTarget(cdpPort, targetId); },
    });
  }

  private maybeAutoFollowPopup(cdpPort: number, info: Record<string, unknown>): void {
    const tid = nonEmptyStr(info.targetId);
    const active = this.activeTargetId;
    if (!tid || !active || tid === active || this.popupProbing.has(tid) || nonEmptyStr(info.openerId) !== active) return;
    if (this.lastInputAtMs <= 0 || Date.now() - this.lastInputAtMs > 5_000) return;
    this.popupProbing.add(tid);
    void (async () => {
      try {
        if ((await probePopupVisible(cdpPort, tid)) && this.activeTargetId !== tid && this.state.phase === "attached") {
          await this.switchTab(tid);
        }
      } catch {
      } finally {
        this.popupProbing.delete(tid);
      }
    })();
  }

  private async recoverToSurvivingTarget(cdpPort: number, deadTargetId: string): Promise<void> {
    if (this.state.phase !== "attached") return;
    await this.lifecycleQueue.add(async () => {
      const attached = this.getAttached();
      if (!attached) return;
      const list = await listDebuggableTabs(cdpPort, null);
      const next = list?.find((t) => t.targetId !== deadTargetId);
      if (next) {
        await this.attachToTarget(cdpPort, next.targetId, next.url, true, attached.process).catch(() => {});
        return;
      }
      this.clearFrameCaches();
      this.network.clearInflight();
      this.generation += 1;
      const procHandle = attached.process;
      this.state = releaseToIdle(this.state);
      await attached.stack.disposeAsync().catch(() => {});
      await this.terminateProcess(procHandle, 1_500);
      this.selkiesPump.stop();
      this.hasControlViewer = false;
      this.hasMediaViewer = false;
      await this.stopSelkies();
      await this.writeRuntime(null).catch(() => {});
      const subs = [...this.subscribers];
      this.subscribers.clear();
      for (const sub of subs) {
        try { sub.onError?.(1011, "All browser targets closed"); } catch {}
      }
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

  private resolveNavWaiters(url: string): void {
    for (const w of [...this.navWaiters]) {
      if (w.gen === this.generation) { this.navWaiters.delete(w); w.resolve(url); }
    }
  }

  private waitForNavCommit(gen: number, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    return waitForGenerationNavCommit(this.navWaiters, gen, timeoutMs, signal);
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
      deviceId: this.record.id,
      subscribers: this.subscribers,
      callbacks,
      startupSignal,
      ensureStarted: () => this.ensureStarted(),
      startScreencast: () => this.startScreencast(),
      onZeroSubscribers: () => {
        this.hasControlViewer = false;
        this.hasMediaViewer = false;
        this.selkiesPump.stop();
        void this.stopScreencast();
      },
      getSnapshot: () => ({
        backend: this.backend,
        generation: this.generation,
        activeTargetId: this.activeTargetId,
        currentUrl: this.currentUrl,
        streamWidth: this.streamWidth,
        streamHeight: this.streamHeight,
        cachedFrame: this.cachedStreamFrame && this.isCachedStreamFrameValid(this.cachedStreamFrame) ? this.cachedStreamFrame : null,
      }),
      publishCachedFrame: (frame) => this.publishJpeg(frame.buf, frame),
      warn: (msg) => this.logger.warn(msg),
    });
  }

  private broadcastBinary(frame: Uint8Array): void {
    for (const sub of this.subscribers) { try { sub.onBinaryFrame(frame); } catch {} }
  }

  private publishJpeg(buf: Uint8Array, { width, height }: { width: number; height: number }): void {
    if (width !== this.streamWidth || height !== this.streamHeight) {
      this.logger.warn(`Dropping out-of-contract JPEG frame ${width}x${height} (expected ${this.streamWidth}x${this.streamHeight}) for ${this.record.id}`);
      return;
    }
    this.broadcastBinary(encodeFramePacket("jpeg", Math.floor(performance.now() * 1000), buf));
  }

  private broadcastJson(ev: Record<string, unknown>): void {
    for (const sub of this.subscribers) { try { sub.onJsonEvent(ev); } catch {} }
  }

  async startScreencast(): Promise<void> {
    const attached = this.getAttached();
    if (!attached || attached.screencast === "running" || this.backend === "selkies") return;
    this.state = patchAttached(this.state, { screencast: "running" });
    try {
      await startCdpPageScreencast({
        client: attached.client,
        maxWidth: this.streamWidth,
        maxHeight: this.streamHeight,
        quality: this.quality,
      });
    } catch (err) {
      if (this.isCurrentClient(attached.client)) this.state = patchAttached(this.state, { screencast: "stopped" });
      throw err;
    }
  }

  async stopScreencast(): Promise<void> {
    const attached = this.getAttached();
    if (!attached || attached.screencast !== "running") return;
    this.state = patchAttached(this.state, { screencast: "stopped" });
    if (this.backend === "selkies") return;
    await attached.client.Page.stopScreencast().catch(() => {});
  }

  resize(width: number, height: number): Promise<void> {
    return this.resizeQueue.add(async () => {
      if (this.abortController.signal.aborted || this.state.phase === "closing" || this.state.phase === "closed") return;
      await this.ensureStarted();
      const attached = this.getAttached();
      if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "CDP client unavailable", generation: this.generation });
      const prevStreamW = this.streamWidth;
      const prevStreamH = this.streamHeight;
      const clamped = clampViewportSize(width, height);
      const nextStream = this.computeStreamDims(clamped.width, clamped.height);
      const nextScreenshot = this.computeScreenshotDims(clamped.width, clamped.height);
      let forceDeviceMetrics = false;
      if (this.backend === "selkies" && this.selkies) {
        if (this.hasControlViewer) {
          this.broadcastJson({ type: "live_view_resize", width: clamped.width, height: clamped.height });
        }
        try {
          const res = await resizeSelkiesCompositor({
            deviceId: this.record.id,
            selkies: this.selkies,
            width: clamped.width,
            height: clamped.height,
            hasControlViewer: this.hasControlViewer,
            hasMediaViewer: this.hasMediaViewer || this.selkiesPump.isRunning,
            confirmCompositorSize: (w, h) => probeWaylandScreenMatches(attached.client, w, h),
            generation: this.generation,
            signal: this.abortController.signal,
            logger: this.logger,
          });
          if (res === "aborted" || !this.isCurrentClient(attached.client)) return;
        } catch (err) {
          if (this.hasControlViewer || this.abortController.signal.aborted) throw err;
          this.logger.info(`Selkies compositor resize failed without control viewer for ${this.record.id}; falling back to CDP viewport metrics`);
          forceDeviceMetrics = true;
        }
      }
      await applyChromeViewport(attached.client, clamped.width, clamped.height, this.deviceScaleFactor, this.backend === "selkies" && !forceDeviceMetrics);
      if (!this.isCurrentClient(attached.client)) return;
      this.viewportWidth = clamped.width;
      this.viewportHeight = clamped.height;
      [this.streamWidth, this.streamHeight] = [nextStream.width, nextStream.height];
      [this.screenshotWidth, this.screenshotHeight] = [nextScreenshot.width, nextScreenshot.height];
      this.generation += 1;
      const guard = this.backend === "screencast" && (prevStreamW !== this.streamWidth || prevStreamH !== this.streamHeight)
        ? { prevWidth: prevStreamW, prevHeight: prevStreamH, expiresAtMs: Date.now() + 1_500 } : null;
      this.state = patchAttached(this.state, { pendingResizeGuard: guard });
      this.clearFrameCaches();
      const wasRunning = this.state.phase === "attached" && this.state.screencast === "running";
      if (wasRunning) await this.stopScreencast();
      this.broadcastJson({ type: "generation", generation: this.generation, activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, navigationState: "idle" });
      if (this.backend === "selkies") {
        if (this.selkiesPump.isRunning) {
          this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, true));
          this.selkiesPump.triggerNow();
        }
      } else {
        this.broadcastBinary(encodeSessionPacket(this.streamWidth, this.streamHeight, true));
        if (wasRunning || this.subscribers.size > 0) {
          await restartScreencastAfterResize({
            start: () => this.startScreencast(),
            signal: this.abortController.signal,
            logger: this.logger,
            subscribers: this.subscribers,
          });
        }
      }
      await this.onViewportChanged(this.viewportWidth, this.viewportHeight);
    }, { throwOnTimeout: true });
  }

  async requestKeyframe(refresh = false): Promise<void> {
    if (!this.isReady) return;
    if (this.backend === "selkies") {
      if (this.selkiesPump.isRunning) this.selkiesPump.triggerNow();
      return;
    }
    if (!refresh && this.cachedStreamFrame && this.isCachedStreamFrameValid(this.cachedStreamFrame)) {
      this.publishJpeg(this.cachedStreamFrame.buf, this.cachedStreamFrame);
      return;
    }
    const attached = this.getAttached();
    if (!attached) return;
    const snapGen = this.generation, snapUrl = this.currentUrl;
    const snapVw = this.viewportWidth, snapVh = this.viewportHeight;
    const snapStreamW = this.streamWidth, snapStreamH = this.streamHeight;
    await requestSessionStreamKeyframe({
      deviceId: this.record.id, client: attached.client, viewportWidth: snapVw, viewportHeight: snapVh,
      streamWidth: snapStreamW, streamHeight: snapStreamH, deviceScaleFactor: this.deviceScaleFactor,
      quality: this.quality, generation: snapGen, activeTargetId: attached.targetId, currentUrl: snapUrl,
      cachedFrame: this.cachedStreamFrame, getCachedFrame: () => this.cachedStreamFrame,
      isCurrentSessionState: () => this.isCurrentClient(attached.client) && this.generation === snapGen && this.currentUrl === snapUrl &&
        this.viewportWidth === snapVw && this.viewportHeight === snapVh && this.streamWidth === snapStreamW && this.streamHeight === snapStreamH,
      setCachedFrame: (frame) => { this.cachedStreamFrame = frame; },
      isCurrent: () => this.isReady && snapGen === this.generation && snapUrl === this.currentUrl && this.streamWidth === snapStreamW && this.streamHeight === snapStreamH,
      publish: (buf, dims) => this.publishJpeg(buf, dims),
      warn: (msg) => this.logger.warn(msg),
    });
  }

  private isCachedStreamFrameValid(f: CachedJpegFrame): boolean {
    return isCachedJpegFrameValid(f, { generation: this.generation, url: this.currentUrl, frameWidth: this.streamWidth, frameHeight: this.streamHeight });
  }

  async captureScreenshot(signal?: AbortSignal): Promise<DeviceScreenshotResponse> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "Chrome CDP client not connected" });
    const snapGen = this.generation, snapUrl = this.currentUrl;
    const snapVw = this.viewportWidth, snapVh = this.viewportHeight;
    const snapSw = this.screenshotWidth, snapSh = this.screenshotHeight;
    return captureSessionJpegScreenshot({
      deviceId: this.record.id, client: attached.client, viewportWidth: snapVw, viewportHeight: snapVh,
      frameWidth: snapSw, frameHeight: snapSh, deviceScaleFactor: this.deviceScaleFactor, quality: this.quality,
      generation: snapGen, activeTargetId: attached.targetId, currentUrl: snapUrl,
      cachedFrame: this.cachedScreenshotFrame, getCachedFrame: () => this.cachedScreenshotFrame,
      isCurrentSessionState: () => this.isCurrentClient(attached.client) && this.generation === snapGen && this.currentUrl === snapUrl &&
        this.viewportWidth === snapVw && this.viewportHeight === snapVh && this.screenshotWidth === snapSw && this.screenshotHeight === snapSh,
      setCachedFrame: (frame) => { this.cachedScreenshotFrame = frame; },
      warn: (msg) => this.logger.warn(msg),
      signal,
    });
  }

  async dispatchInput(
    events: readonly DeviceInputEvent[],
    opts: { expectedGeneration?: number; signal?: AbortSignal } = {},
  ): Promise<DeviceInputResponse> {
    if (!this.isReady) await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "CDP client unavailable", generation: this.generation });
    return dispatchSessionInputBatch({
      client: attached.client,
      events,
      expectedGeneration: opts.expectedGeneration,
      signal: opts.signal,
      getGeneration: () => this.generation,
      getViewport: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      onResize: (w, h) => this.resize(w, h),
      onInputApplied: () => {
        this.lastInputAtMs = Date.now();
        this.clearFrameCaches();
        if (this.backend === "selkies") this.selkiesPump.triggerNow();
      },
    });
  }

  async navigate(
    rawUrl: string,
    reload = false,
    signal?: AbortSignal,
  ): Promise<{ url: string; committed: boolean; pendingUrl?: string; error?: string }> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const targetUrl = resolveNavigateTargetUrl(rawUrl, this.currentUrl, reload);
    this.clearFrameCaches();
    if (!reload && targetUrl === "about:blank") this.network.clearAll();
    const res = await navigateSessionTarget({
      client: attached.client,
      targetUrl,
      reload,
      waitCommit: this.waitForNavCommit(this.generation, 15_000, signal),
      signal,
      isCurrentClient: () => this.isCurrentClient(attached.client),
      getCurrentUrl: () => this.currentUrl,
      getGeneration: () => this.generation,
      getActiveTargetId: () => this.activeTargetId,
      broadcastJson: (ev) => this.broadcastJson(ev),
      applyUrl: (url) => this.applyUrl(url),
    });
    if (res.committed) {
      this.clearFrameCaches();
      if (this.subscribers.size > 0) void this.requestKeyframe(true);
    }
    return res;
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    await this.ensureStarted();
    const list = await listDebuggableTabs(this.cdpPort, this.activeTargetId);
    if (list) this.tabs = list;
    return this.tabs;
  }

  async newTab(url?: string, signal?: AbortSignal) {
    await this.ensureStarted();
    signal?.throwIfAborted();
    const port = this.cdpPort;
    const { id } = await withCdpTimeout(CDP.New({ host: "127.0.0.1", port, url: "about:blank" }), 2_500, "CDP.New");
    try {
      await this.switchTab(id);
    } catch (err) {
      await withCdpTimeout(CDP.Close({ host: "127.0.0.1", port, id }), 2_500, "CDP.Close").catch(() => {});
      throw err;
    }
    const navigation = url ? await this.navigate(url, false, signal) : { committed: true };
    return { ...navigation, targetId: id, currentUrl: this.currentUrl, generation: this.generation };
  }

  async closeTab(targetId: string) {
    const tabs = await this.listTabs();
    if (!tabs.some((tab) => tab.targetId === targetId)) return this.tabState();
    const other = tabs.find((tab) => tab.targetId !== targetId);
    if (targetId === this.activeTargetId) {
      if (other) await this.switchTab(other.targetId);
      else await this.newTab();
    }
    await withCdpTimeout(CDP.Close({ host: "127.0.0.1", port: this.cdpPort, id: targetId }), 2_500, "CDP.Close");
    return this.tabState();
  }

  async traverseHistory(offset: -1 | 1, signal?: AbortSignal) {
    await this.ensureStarted();
    return this.lifecycleQueue.add(async () => {
      const attached = this.getAttached();
      if (!attached) throw new Error("CDP client unavailable");
      const { entries, currentIndex } = await withCdpTimeout(attached.client.Page.getNavigationHistory(), 2_500, "Page.getNavigationHistory");
      const entry = entries[currentIndex + offset];
      if (!entry) return { ...this.tabState(), committed: false };
      signal?.throwIfAborted();
      this.clearFrameCaches();
      const commit = this.waitForNavCommit(this.generation, 8_000, signal);
      await withCdpTimeout(attached.client.Page.navigateToHistoryEntry({ entryId: entry.id }), 3_000, "Page.navigateToHistoryEntry");
      const committed = (await commit) !== null;
      if (!committed) await stopPageLoadingSafe(attached.client);
      return { ...this.tabState(), committed };
    }, { throwOnTimeout: true });
  }

  async reconnect() {
    await this.ensureStarted();
    return this.lifecycleQueue.add(async () => {
      const attached = this.getAttached();
      if (!attached) throw new Error("CDP client unavailable");
      const list = await withCdpTimeout(listDebuggableTabs(this.cdpPort, null), 4_000, "listDebuggableTabs");
      const liveTab = list?.find((t) => t.targetId === attached.targetId);
      await withCdpTimeout(
        this.attachToTarget(this.cdpPort, attached.targetId, liveTab?.url ?? this.currentUrl, true, attached.process),
        8_000,
        "attachToTarget",
      );
      return this.tabState();
    }, { throwOnTimeout: true });
  }

  private tabState() {
    return { activeTargetId: this.activeTargetId, currentUrl: this.currentUrl, generation: this.generation };
  }

  async switchTab(targetId: string): Promise<{ targetId: string; generation: number; currentUrl: string }> {
    await this.ensureStarted();
    const clean = targetId.trim();
    if (!clean) throw new Error("Missing targetId");
    const ack = await this.onTargetSwitch?.({ fromTargetId: this.activeTargetId, toTargetId: clean, currentUrl: this.currentUrl, generation: this.generation });
    if (ack && ack.ok === false) throw new OspPluginError({ status: 409, errorCode: ack.errorCode ?? "TARGET_SWITCH_REJECTED", message: ack.message ?? "Target switch rejected", generation: this.generation });
    const port = this.cdpPort;
    await this.lifecycleQueue.add(async () => {
      await withCdpTimeout(CDP.Activate({ host: "127.0.0.1", port, id: clean }), 2_500, "CDP.Activate").catch(() => {});
      const list = await listDebuggableTabs(port, null);
      const tab = list?.find((t) => t.targetId === clean);
      await this.attachToTarget(port, clean, tab?.url ?? this.currentUrl, true);
    });
    return { targetId: clean, generation: this.generation, currentUrl: this.currentUrl };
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
    return {
      ...(await diagnoseSessionHealth({ client: attached.client, network: this.network, downloads: this.downloads, currentUrl: this.currentUrl, generation: this.generation, sinceMs })),
      activeTargetId: attached.targetId,
    };
  }

  async setHttpMocks(rules: readonly HttpMockRuleInput[], replace = true) {
    this.network.setMocks(normalizeMockRules(rules), replace);
    await this.ensureStarted();
    await this.syncFetchInterception();
    return this.network.getMockSummary();
  }

  async clearHttpMocks(): Promise<void> {
    this.network.clearMocks();
    if (this.state.phase === "attached") await this.syncFetchInterception();
  }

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
  private async terminateProcess(procHandle: ChromeProcess, timeoutMs: number): Promise<void> {
    if (procHandle.proc && isChildAlive(procHandle.proc, process.platform)) await terminateChildTreeAsync(procHandle.proc, process.platform, timeoutMs);
    else if (!procHandle.proc && procHandle.pid > 1) try { process.kill(procHandle.pid, "SIGTERM"); } catch {}
  }
  async stop(opts: { killProcess?: boolean } = {}): Promise<void> {
    if (this.state.phase === "closed") return;
    if (this.state.phase === "closing") return this.state.promise;
    let resolveStop!: () => void;
    const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
    const pendingConnect = this.state.phase === "connecting" ? this.state.promise : null;
    const clientToFlush = this.state.phase === "attached" ? this.state.client : null;
    const { nextState, stackToDispose, processToHandle } = beginClosing(this.state, stopPromise);
    this.state = nextState;
    try {
      this.abortController.abort();
      this.selkiesPump.stop();
      this.hasControlViewer = false;
      this.hasMediaViewer = false;
      for (const w of [...this.navWaiters]) { this.navWaiters.delete(w); w.resolve(null); }
      if (pendingConnect) await withCdpTimeout(pendingConnect, 5_000, "pendingConnect").catch(() => {});
      const shouldKill = Boolean(processToHandle && (opts.killProcess ?? processToHandle.ownership === "owned"));
      if (clientToFlush && processToHandle && shouldKill) {
        await withCdpTimeout(clientToFlush.Browser.close(), 1_500, "Browser.close").catch(() => {});
        if (processToHandle.proc) for (let i = 0; i < 15 && isChildAlive(processToHandle.proc, process.platform); i += 1) await new Promise((r) => setTimeout(r, 100));
      }
      if (stackToDispose) await stackToDispose.disposeAsync().catch(() => {});
      if (processToHandle && shouldKill) { await this.terminateProcess(processToHandle, 2_000); await this.stopSelkies(); }
      if (!processToHandle || shouldKill) await this.writeRuntime(null).catch(() => {});
      await this.downloads.cleanup();
    } finally {
      this.state = finishClosed(this.state);
      resolveStop();
    }
  }
}
