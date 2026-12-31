import fs from "node:fs/promises";
import {
  encodeFramePacket,
  encodeSessionPacket,
  OspPluginError,
  parseGenerationId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceScreenshotResponse,
} from "@anyscreendive/protocol";
import CDP, { type Client as CdpClient } from "chrome-remote-interface";
import PQueue from "p-queue";
import { normalizeBrowserUrl, type BrowserInstanceRecord } from "./browser-discovery.ts";
import {
  abortableDelay,
  applyChromeViewport,
  applyCookiesViaCdp,
  bindCdpClientEvents,
  buildPageDiagnosticsPayload,
  decodeScreencastPayload,
  executeMappedCdpInput,
  handleFetchRequestPaused,
  listDebuggableTabs,
  nonEmptyStr,
  pickInitialPageTarget,
  probePopupVisible,
  runCdpCaptureScreenshot,
  runCdpLocateElements,
  runCdpNavigate,
  upsertTab,
  type ChromeTabInfo,
} from "./cdp-targets.ts";
import { importCookiesInBatches, type CdpCookieInput } from "./cookie-import.ts";
import { buildPageStateJs, type LocatedElement, type PageStateSnapshot } from "./dom-helpers.ts";
import { clampViewportSize, computeScreencastSize, mapDeviceInputToCdp, type LocateCoordSpace } from "./input-map.ts";
import { matchesViewportAspect } from "./jpeg-size.ts";
import {
  cleanStaleSingletonLocks,
  isChildAlive,
  probeLiveManagedChrome,
  spawnManagedChromeProcess,
  terminateChildTreeAsync,
  withCdpTimeout,
  type ManagedChromeRuntime,
  type ManagedSubprocess,
} from "./process-safety.ts";
import {
  buildChromeRuntimeSnapshot,
  resizeSelkiesCompositor,
  tryReattachSelkies,
} from "./selkies-lifecycle.ts";
import { isSelkiesDisabledByEnv } from "./selkies-runtime.ts";
import {
  buildSelkiesBasePath,
  SelkiesFramePump,
  tryStartSelkiesWayland,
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
export { OspPluginError } from "@anyscreendive/protocol";

export interface StreamEventCallbacks {
  readonly onBinaryFrame: (frame: Uint8Array) => void;
  readonly onJsonEvent: (event: Record<string, unknown>) => void;
  readonly onError?: (code: number, reason: string) => void;
}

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
type CachedFrame = { buf: Uint8Array; atMs: number; width: number; height: number; generation: number; url: string };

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
  private frameWidth: number;
  private frameHeight: number;
  private streamWidth: number;
  private streamHeight: number;
  private deviceScaleFactor: number;
  private readonly quality: number;
  private readonly pluginDataDir?: string;
  private backend: ChromeStreamBackend;
  private selkies: SelkiesWaylandHandle | null = null;
  private hasControlViewer = false;
  private readonly selkiesPump: SelkiesFramePump;
  private cachedFrame: CachedFrame | null = null;
  private lastInputAtMs = 0;
  private tabs: ChromeTabInfo[] = [];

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
    this.currentUrl = opts.record.lastURL || "about:blank";
    this.viewportWidth = opts.record.viewportWidth;
    this.viewportHeight = opts.record.viewportHeight;
    this.deviceScaleFactor = this.backend === "selkies" ? 1 : opts.record.deviceScaleFactor === 1 ? 1 : 2;
    this.quality = Math.min(100, Math.max(40, Math.round(opts.record.quality || 85)));
    const target = computeScreencastSize(this.viewportWidth, this.viewportHeight, this.deviceScaleFactor);
    this.frameWidth = this.streamWidth = target.maxWidth;
    this.frameHeight = this.streamHeight = target.maxHeight;
    this.selkiesPump = new SelkiesFramePump({
      onSession: () => this.broadcastBinary(encodeSessionPacket(this.frameWidth, this.frameHeight, false)),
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
          frameWidth: this.frameWidth,
          frameHeight: this.frameHeight,
          deviceScaleFactor: 1,
          quality: 72,
        });
        if (captureGen !== this.generation) return null;
        return { ...shot, generation: captureGen };
      },
    });
  }

  setStreamMode(mode: "media" | "control"): void {
    if (this.backend !== "selkies") return;
    this.hasControlViewer = mode === "control";
    if (mode === "media") this.selkiesPump.start();
    else this.selkiesPump.stop();
  }

  get streamBackend(): ChromeStreamBackend { return this.backend; }
  get selkiesPort(): number { return this.selkies?.port ?? 0; }
  get selkiesBasePath(): string { return this.selkies?.basePath ?? buildSelkiesBasePath(this.record.id); }
  private setBackend(next: ChromeStreamBackend): void {
    const changed = this.backend !== next;
    this.backend = next;
    this.deviceScaleFactor = next === "selkies" ? 1 : this.record.deviceScaleFactor === 1 ? 1 : 2;
    const t = computeScreencastSize(this.viewportWidth, this.viewportHeight, this.deviceScaleFactor);
    this.frameWidth = this.streamWidth = t.maxWidth;
    this.frameHeight = this.streamHeight = t.maxHeight;
    if (changed) this.onBackendChanged?.();
  }

  get currentGeneration(): number { return this.generation; }
  get url(): string { return this.currentUrl; }
  get width(): number { return this.viewportWidth; }
  get height(): number { return this.viewportHeight; }
  get encodedWidth(): number { return this.frameWidth; }
  get encodedHeight(): number { return this.frameHeight; }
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
    if (!sk) return;
    this.selkies = null;
    await sk.stop().catch(() => {});
  }

  private async startInternal(timeoutMs: number): Promise<void> {
    if (this.isStartCancelled()) return;
    await fs.mkdir(this.record.userDataDirPath, { recursive: true, mode: 0o700 });
    await fs.chmod(this.record.userDataDirPath, 0o700).catch(() => {});
    if (this.isStartCancelled()) return;
    let procHandle: ChromeProcess;
    let cdpPort: number;
    const persisted = await this.readRuntime();
    if (this.isStartCancelled()) return;
    if (persisted && (await probeLiveManagedChrome(persisted))) {
      if (this.isStartCancelled()) return;
      this.logger.info(`Re-attaching to live Chrome ${this.record.id} (pid=${persisted.pid}, port=${persisted.cdpPort})`);
      const reattached = !isSelkiesDisabledByEnv()
        ? await tryReattachSelkies({ deviceId: this.record.id, persisted, pluginDataDir: this.pluginDataDir })
        : null;
      if (this.isStartCancelled()) return;
      if (reattached) {
        this.selkies = reattached;
        this.setBackend("selkies");
      } else if (this.backend === "selkies") {
        this.logger.warn(`Live Chrome ${this.record.id} has no compatible Selkies session; keeping CDP screencast until restart`);
        this.setBackend("screencast");
      }
      cdpPort = persisted.cdpPort;
      procHandle = { pid: persisted.pid, proc: null, ownership: "reattached" };
      this.state = setConnectingProcess(this.state, procHandle, cdpPort);
    } else {
      const clean = await cleanStaleSingletonLocks(this.record.userDataDirPath);
      if (this.isStartCancelled()) return;
      if (!clean.cleaned) {
        const detail = clean.reason === "owner_alive" ? `owner pid=${clean.ownerPid} alive` : "probe uncertain";
        throw new Error(`Cannot start Chrome for ${this.record.id}: Singleton lock held (${detail})`);
      }
      if (this.backend === "selkies" && this.pluginDataDir) {
        this.selkies = await tryStartSelkiesWayland({
          pluginDataDir: this.pluginDataDir,
          deviceId: this.record.id,
          userDataDir: this.record.userDataDirPath,
          width: this.viewportWidth,
          height: this.viewportHeight,
          logger: this.logger,
          signal: this.abortController.signal,
        });
        if (this.isStartCancelled()) {
          await this.stopSelkies();
          return;
        }
        if (this.selkies) {
          // Persist Selkies PID before spawning Chrome so SIGKILL mid-startup leaves no untracked orphan.
          await this.writeRuntime(
            buildChromeRuntimeSnapshot({ pid: 0, cdpPort: 0, userDataDir: this.record.userDataDirPath, selkies: this.selkies }),
          ).catch(() => {});
        } else {
          this.setBackend("screencast");
        }
      }
      if (this.isStartCancelled()) {
        await this.stopSelkies();
        await this.writeRuntime(null).catch(() => {});
        return;
      }
      const launched = await spawnManagedChromeProcess({
        browserPath: this.record.browserPath,
        userDataDir: this.record.userDataDirPath,
        profileDirectory: this.record.profileDirectory,
        viewportWidth: this.viewportWidth,
        viewportHeight: this.viewportHeight,
        headless: this.record.headless,
        wayland: this.backend === "selkies" && this.selkies
          ? { xdgRuntimeDir: this.selkies.xdgRuntimeDir, waylandDisplay: this.selkies.waylandDisplay }
          : null,
        timeoutMs,
        signal: this.abortController.signal,
        logger: this.logger,
        onSpawned: (proc) => {
          this.state = setConnectingProcess(this.state, { pid: proc.pid ?? 0, proc, ownership: "owned" }, null);
        },
      }).catch(async (err) => {
        await this.stopSelkies();
        await this.writeRuntime(null).catch(() => {});
        throw err;
      });
      cdpPort = launched.cdpPort;
      procHandle = { pid: launched.pid, proc: launched.proc, ownership: "owned" };
      if (this.isStartCancelled()) return this.cleanupOwnedLaunch(procHandle, true);
      this.state = setConnectingProcess(this.state, procHandle, cdpPort);
      await this.writeRuntime(
        buildChromeRuntimeSnapshot({ pid: launched.pid, cdpPort, userDataDir: this.record.userDataDirPath, selkies: this.selkies }),
      );
      if (this.isStartCancelled()) return this.cleanupOwnedLaunch(procHandle, true);
    }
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
    if (this.record.lastURL && this.record.lastURL !== "about:blank" && this.currentUrl === "about:blank") {
      await this.navigate(this.record.lastURL, false).catch((err) => this.logger.warn(String(err)));
    }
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
      let client: CdpClient;
      try {
        client = await withCdpTimeout(
          CDP({ host: "127.0.0.1", port: cdpPort, target: targetId, local: true }),
          5_000,
          "CDP.connect",
        );
        await applyChromeViewport(client, this.viewportWidth, this.viewportHeight, this.deviceScaleFactor, this.backend === "selkies").catch(async (err) => {
          await client.close().catch(() => {});
          throw err;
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
        this.cachedFrame = null;
        this.network.clearInflight();
      }
      this.wireClientEvents(client, cdpPort, targetId);
      await Promise.allSettled([
        client.Page.enable(),
        client.Runtime.enable(),
        client.Network.enable({}),
        client.Target.setDiscoverTargets({ discover: true }),
      ]);
      await this.syncFetchInterception();
      const list = await listDebuggableTabs(cdpPort, targetId);
      if (list) this.tabs = list;
      if (targetUrl) this.applyUrl(targetUrl);
      if (isSwitch) {
        this.broadcastJson({ type: "generation", generation: this.generation, currentUrl: this.currentUrl, navigationState: "idle" });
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
      isCurrentClient: () => this.isCurrentClient(client),
      onScreencastFrame: (params) => {
        if (this.state.phase !== "attached" || this.state.client !== client || this.state.screencast !== "running") return;
        if (typeof params.sessionId === "number") void client.Page.screencastFrameAck({ sessionId: params.sessionId }).catch(() => {});
        if (this.subscribers.size === 0) return;
        const decoded = decodeScreencastPayload(params, this.viewportWidth, this.viewportHeight);
        if (!decoded) return;
        if (!decoded.dims || !decoded.aspectOk) {
          const queue = this.viewportCaptureQueue;
          if (decoded.dims && !queue.size && !queue.pending) void queue.add(async () => this.subscribers.size > 0 ? this.requestKeyframe(true) : undefined);
          return;
        }
        if (this.state.pendingResizeGuard) {
          const evaluated = evaluateResizeGuard(this.state.pendingResizeGuard, decoded.dims, Date.now());
          if (evaluated.nextGuard !== this.state.pendingResizeGuard) this.state = patchAttached(this.state, { pendingResizeGuard: evaluated.nextGuard });
          if (evaluated.drop) return;
        }
        if (decoded.dims.width === this.frameWidth && decoded.dims.height === this.frameHeight) {
          this.cachedFrame = { buf: decoded.buf, atMs: Date.now(), width: this.frameWidth, height: this.frameHeight, generation: this.generation, url: this.currentUrl };
        }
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
      this.cachedFrame = null;
      this.network.clearInflight();
      this.generation += 1;
      const procHandle = attached.process;
      this.state = releaseToIdle(this.state);
      await attached.stack.disposeAsync().catch(() => {});
      await this.terminateProcess(procHandle, 1_500);
      this.selkiesPump.stop();
      this.hasControlViewer = false;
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
    this.cachedFrame = null;
    if (clean === "about:blank") this.network.clearAll();
    else this.onUrlChanged(clean);
    this.broadcastJson({ type: "generation", generation: this.generation, currentUrl: this.currentUrl, navigationState: "idle" });
  }

  private resolveNavWaiters(url: string): void {
    for (const w of [...this.navWaiters]) {
      if (w.gen === this.generation) { this.navWaiters.delete(w); w.resolve(url); }
    }
  }

  private waitForNavCommit(gen: number, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (url: string | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.navWaiters.delete(waiter);
        resolve(url);
      };
      const waiter = { gen, resolve: finish };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), Math.max(200, timeoutMs));
      timer.unref?.();
      this.navWaiters.add(waiter);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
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
    let unsubscribed = false;
    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    this.subscribers.add(callbacks);
    const onStartupAbort = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.subscribers.delete(callbacks);
      if (this.subscribers.size === 0) void this.stopScreencast();
      const err = new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream startup aborted" });
      callbacks.onError?.(1001, "aborted");
      rejectReady(err);
    };
    const detachAbort = () => {
      startupSignal?.removeEventListener("abort", onStartupAbort);
    };
    if (startupSignal?.aborted) {
      onStartupAbort();
      return { unsubscribe: () => {}, ready };
    }
    startupSignal?.addEventListener("abort", onStartupAbort, { once: true });
    void this.ensureStarted()
      .then(async () => {
        if (unsubscribed || !this.subscribers.has(callbacks)) {
          resolveReady();
          return;
        }
        detachAbort();
        callbacks.onJsonEvent({ type: "generation", generation: this.generation, currentUrl: this.currentUrl });
        if (this.backend === "selkies") {
          resolveReady();
          return;
        }
        callbacks.onBinaryFrame(encodeSessionPacket(this.streamWidth, this.streamHeight, false));
        if (this.cachedFrame && this.isCachedFrameValid(this.cachedFrame)) this.publishJpeg(this.cachedFrame.buf, this.cachedFrame);
        if (unsubscribed || !this.subscribers.has(callbacks)) {
          resolveReady();
          return;
        }
        await this.startScreencast();
        resolveReady();
      })
      .catch((err) => {
        if (unsubscribed) return;
        const msg = String(err);
        this.logger.warn(`Stream start failed for ${this.record.id}: ${msg}`);
        this.subscribers.delete(callbacks);
        callbacks.onError?.(1011, msg);
        rejectReady(err);
      })
      .finally(() => {
        detachAbort();
      });
    return {
      unsubscribe: () => {
        detachAbort();
        unsubscribed = true;
        this.subscribers.delete(callbacks);
        if (this.subscribers.size === 0) {
          this.hasControlViewer = false;
          void this.stopScreencast();
        }
        resolveReady();
      },
      ready,
    };
  }

  private broadcastBinary(frame: Uint8Array): void {
    for (const sub of this.subscribers) { try { sub.onBinaryFrame(frame); } catch {} }
  }

  private publishJpeg(buf: Uint8Array, { width, height }: { width: number; height: number }): void {
    if (width !== this.streamWidth || height !== this.streamHeight) {
      this.streamWidth = width;
      this.streamHeight = height;
      this.broadcastBinary(encodeSessionPacket(width, height, false));
    }
    this.broadcastBinary(encodeFramePacket("jpeg", Math.floor(performance.now() * 1000), buf));
  }

  private broadcastJson(ev: Record<string, unknown>): void {
    for (const sub of this.subscribers) { try { sub.onJsonEvent(ev); } catch {} }
  }

  async startScreencast(): Promise<void> {
    const attached = this.getAttached();
    if (!attached || attached.screencast === "running" || this.backend === "selkies") return;
    const raw = computeScreencastSize(this.viewportWidth, this.viewportHeight, this.deviceScaleFactor);
    const liveScale = Math.min(1, 1920 / raw.maxWidth, 1080 / raw.maxHeight);
    const maxWidth = Math.max(2, Math.round(raw.maxWidth * liveScale));
    const maxHeight = Math.max(2, Math.round(raw.maxHeight * liveScale));
    const liveQuality = Math.min(72, this.quality);
    this.state = patchAttached(this.state, { screencast: "running" });
    try {
      await attached.client.send(
        "Page.startScreencast" as Parameters<CdpClient["send"]>[0],
        { format: "jpeg", quality: liveQuality, maxWidth, maxHeight, everyNthFrame: 1, maxFramesInFlight: 2 } as never,
      );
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
      const target = computeScreencastSize(clamped.width, clamped.height, this.deviceScaleFactor);
      if (this.backend === "selkies" && this.selkies) {
        const res = await resizeSelkiesCompositor({
          deviceId: this.record.id,
          selkies: this.selkies,
          width: clamped.width,
          height: clamped.height,
          hasControlViewer: this.hasControlViewer,
          generation: this.generation,
          signal: this.abortController.signal,
          logger: this.logger,
        });
        if (res === "aborted" || !this.isCurrentClient(attached.client)) return;
      }
      await applyChromeViewport(attached.client, clamped.width, clamped.height, this.deviceScaleFactor, this.backend === "selkies");
      if (!this.isCurrentClient(attached.client)) return;
      this.viewportWidth = clamped.width;
      this.viewportHeight = clamped.height;
      this.frameWidth = this.streamWidth = target.maxWidth;
      this.frameHeight = this.streamHeight = target.maxHeight;
      this.generation += 1;
      const guard = this.backend === "screencast" && (prevStreamW !== target.maxWidth || prevStreamH !== target.maxHeight) ? { prevWidth: prevStreamW, prevHeight: prevStreamH, expiresAtMs: Date.now() + 1_500 } : null;
      this.state = patchAttached(this.state, { pendingResizeGuard: guard });
      this.cachedFrame = null;
      const wasRunning = this.state.phase === "attached" && this.state.screencast === "running";
      if (wasRunning) await this.stopScreencast();
      this.broadcastJson({ type: "generation", generation: this.generation, currentUrl: this.currentUrl, navigationState: "idle" });
      if (this.backend === "selkies") {
        if (this.selkiesPump.isRunning) {
          this.broadcastBinary(encodeSessionPacket(this.frameWidth, this.frameHeight, true));
          this.selkiesPump.triggerNow();
        }
      } else {
        this.broadcastBinary(encodeSessionPacket(this.frameWidth, this.frameHeight, true));
        if (wasRunning || this.subscribers.size > 0) {
          let restarted = false;
          let lastErr: unknown = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try { await this.startScreencast(); restarted = true; break; } catch (err) {
              lastErr = err;
              if (attempt === 0) await abortableDelay(150, this.abortController.signal);
            }
          }
          if (!restarted) {
            const msg = `Restart stream after resize failed: ${String(lastErr)}`;
            this.logger.error(msg);
            const failedSubs = [...this.subscribers];
            this.subscribers.clear();
            for (const sub of failedSubs) { try { sub.onError?.(1011, msg); } catch {} }
          }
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
    if (!refresh && this.cachedFrame && this.isCachedFrameValid(this.cachedFrame)) {
      this.publishJpeg(this.cachedFrame.buf, this.cachedFrame);
      return;
    }
    const { generation, currentUrl } = this;
    try {
      const shot = await this.captureScreenshot();
      if (this.isReady && generation === this.generation && currentUrl === this.currentUrl &&
        matchesViewportAspect(shot, this.viewportWidth, this.viewportHeight)) {
        this.publishJpeg(Buffer.from(shot.dataBase64, "base64"), shot);
      }
    } catch (err) {
      this.logger.warn(`requestKeyframe failed for ${this.record.id}: ${String(err)}`);
    }
  }

  private isCachedFrameValid(f: CachedFrame): boolean {
    return f.generation === this.generation && f.url === this.currentUrl && f.width === this.frameWidth && f.height === this.frameHeight;
  }

  async captureScreenshot(signal?: AbortSignal): Promise<DeviceScreenshotResponse> {
    await this.ensureStarted();
    if (signal?.aborted) throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Screenshot aborted" });
    const attached = this.getAttached();
    if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "Chrome CDP client not connected" });
    const buildResponse = (frame: CachedFrame, dataBase64?: string): DeviceScreenshotResponse => ({
      ok: true, mimeType: "image/jpeg", width: frame.width, height: frame.height,
      timestampMs: frame.atMs || Date.now(), generation: parseGenerationId(this.generation),
      meta: { currentUrl: this.currentUrl, logicalWidth: this.viewportWidth, logicalHeight: this.viewportHeight, deviceScaleFactor: this.deviceScaleFactor },
      dataBase64: dataBase64 ?? Buffer.from(frame.buf.buffer, frame.buf.byteOffset, frame.buf.byteLength).toString("base64"),
    });
    if (this.cachedFrame && this.isCachedFrameValid(this.cachedFrame) && Date.now() - this.cachedFrame.atMs < 400) {
      return buildResponse(this.cachedFrame);
    }
    try {
      const res = await runCdpCaptureScreenshot({ client: attached.client, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight, frameWidth: this.frameWidth, frameHeight: this.frameHeight, deviceScaleFactor: this.deviceScaleFactor, quality: this.quality });
      const frame: CachedFrame = { buf: res.buf, atMs: res.atMs, width: res.width, height: res.height, generation: this.generation, url: this.currentUrl };
      if (frame.width === this.frameWidth && frame.height === this.frameHeight) this.cachedFrame = frame;
      return buildResponse(frame, res.dataBase64);
    } catch (err) {
      if (this.cachedFrame && this.isCachedFrameValid(this.cachedFrame)) {
        this.logger.warn(`captureScreenshot fell back to cached frame for ${this.record.id}: ${String(err)}`);
        return buildResponse(this.cachedFrame);
      }
      throw err;
    }
  }

  async dispatchInput(
    events: readonly DeviceInputEvent[],
    opts: { expectedGeneration?: number; signal?: AbortSignal } = {},
  ): Promise<DeviceInputResponse> {
    if (!this.isReady) await this.ensureStarted();
    let guardGen = opts.expectedGeneration !== undefined && opts.expectedGeneration >= 1 ? opts.expectedGeneration : undefined;
    if (guardGen !== undefined && guardGen !== this.generation) {
      throw new OspPluginError({ status: 409, errorCode: "STALE_TARGET_GENERATION", message: `Expected generation ${guardGen}, active is ${this.generation}`, generation: this.generation });
    }
    const attached = this.getAttached();
    if (!attached) throw new OspPluginError({ status: 503, errorCode: "DEVICE_NOT_READY", message: "CDP client unavailable", generation: this.generation });
    for (const event of events) {
      if (opts.signal?.aborted) throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Input aborted before dispatch", generation: this.generation });
      if (guardGen !== undefined && guardGen !== this.generation) {
        throw new OspPluginError({ status: 409, errorCode: "STALE_TARGET_GENERATION", message: "Target generation changed mid-batch", generation: this.generation });
      }
      const prevGen = this.generation;
      if (
        await executeMappedCdpInput(
          attached.client,
          mapDeviceInputToCdp(event, this.viewportWidth, this.viewportHeight),
          opts.signal,
          (w, h) => this.resize(w, h),
        )
      ) {
        if (event.type === "resize" && guardGen !== undefined && this.generation > prevGen) guardGen = this.generation;
        this.lastInputAtMs = Date.now();
        if (this.cachedFrame) this.cachedFrame.atMs = 0;
        if (this.backend === "selkies") this.selkiesPump.triggerNow();
      }
    }
    return { ok: true, generation: parseGenerationId(this.generation) };
  }

  async navigate(
    rawUrl: string,
    reload = false,
    signal?: AbortSignal,
  ): Promise<{ url: string; committed: boolean; pendingUrl?: string; error?: string }> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const targetUrl = normalizeBrowserUrl(rawUrl) || this.currentUrl;
    this.cachedFrame = null;
    if (targetUrl === "about:blank") this.network.clearAll();
    const opts2 = { client: attached.client, targetUrl, reload, waitCommit: this.waitForNavCommit(this.generation, 15_000, signal), signal, isCurrentClient: () => this.isCurrentClient(attached.client), onState: (navigationState: "loading" | "idle" | "failed", extra?: { navigatingUrl?: string; navigationError?: string }) => this.broadcastJson({ type: "generation", generation: this.generation, currentUrl: this.currentUrl, navigationState, ...extra }), onCommit: (url: string) => this.applyUrl(url) };
    const res = await runCdpNavigate(opts2);
    return res.committed ? res : { ...res, url: this.currentUrl };
  }

  async listTabs(): Promise<ChromeTabInfo[]> {
    await this.ensureStarted();
    const list = await listDebuggableTabs(this.cdpPort, this.activeTargetId);
    if (list) this.tabs = list;
    return this.tabs;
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

  async locateElements(opts: { text?: string; x?: number; y?: number; radius?: number; limit?: number; coordSpace?: LocateCoordSpace; screenSize?: { readonly width: number; readonly height: number } }): Promise<Array<LocatedElement & { nx: number; ny: number; fx: number; fy: number }>> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return runCdpLocateElements({ client: attached.client, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight, frameWidth: this.frameWidth, frameHeight: this.frameHeight, ...opts });
  }

  async diagnosePageHealth(): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    const evalRes = await attached.client.Runtime.evaluate({ expression: buildPageStateJs(), returnByValue: true }).catch(() => null);
    const info = (evalRes?.result?.value ?? { href: this.currentUrl, ready: "unknown", len: 0, links: 0, title: "" }) as PageStateSnapshot;
    return buildPageDiagnosticsPayload(info, this.network, this.currentUrl, this.generation);
  }

  async setHttpMocks(rules: readonly HttpMockRuleInput[], replace = true) {
    await this.ensureStarted();
    this.network.setMocks(normalizeMockRules(rules), replace);
    await this.syncFetchInterception();
    return this.network.getMockSummary();
  }

  async clearHttpMocks(): Promise<void> {
    this.network.clearMocks();
    if (this.state.phase === "attached") await this.syncFetchInterception();
  }

  clearNetworkLog(): void {
    this.network.clearAll();
  }

  async setCookies(cookies: readonly CookieInput[]) {
    await this.ensureStarted();
    const a = this.getAttached();
    if (!a) throw new Error("CDP client unavailable");
    return applyCookiesViaCdp(a.client, cookies, this.currentUrl !== "about:blank" ? this.currentUrl : "");
  }
  async importCookies(cookies: readonly CdpCookieInput[]) {
    await this.ensureStarted();
    const attached = this.getAttached();
    if (!attached) throw new Error("CDP client unavailable");
    return importCookiesInBatches(attached.client, cookies);
  }
  async setHeaders(g: Record<string, string>, r: readonly HeaderRule[]) { await this.ensureStarted(); this.network.setHeaders(g, r); await this.syncFetchInterception(); return { fetchPatterns: this.network.getFetchPatterns().length }; }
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
      for (const w of [...this.navWaiters]) { this.navWaiters.delete(w); w.resolve(null); }
      if (pendingConnect) await withCdpTimeout(pendingConnect, 5_000, "pendingConnect").catch(() => {});
      if (clientToFlush && processToHandle && (opts.killProcess ?? processToHandle.ownership === "owned")) {
        await withCdpTimeout(clientToFlush.Browser.close(), 1_500, "Browser.close").catch(() => {});
        if (processToHandle.proc) for (let i = 0; i < 15 && isChildAlive(processToHandle.proc, process.platform); i += 1) await new Promise((r) => setTimeout(r, 100));
      }
      if (stackToDispose) await stackToDispose.disposeAsync().catch(() => {});
      if (processToHandle && (opts.killProcess ?? processToHandle.ownership === "owned")) {
        await this.terminateProcess(processToHandle, 2_000);
        await this.stopSelkies();
      }
      await this.writeRuntime(null).catch(() => {});
    } finally {
      this.state = finishClosed(this.state);
      resolveStop();
    }
  }
}
