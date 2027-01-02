import { setTimeout as delay } from "node:timers/promises";
import {
  CORE_ERROR_CODES,
  OSP_TIMEOUTS_MS,
  OspPluginError,
  type DeviceInputEvent,
  type PluginLogger,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import type { AdbClient, PathResolver } from "./adb.ts";
import { isAbortError, raceCallerAbort, throwIfAborted, toErrorMessage } from "./errors.ts";
import {
  ScrcpyStreamNormalizer,
  parsePngDimensions,
  type OspVideoPacket,
  type ScrcpyQualityPreset,
} from "./framing.ts";
import { ANDROID_INPUT_ERROR_CODES, classifyScreencapOutput, deviceOfflineError, inputDispatchError } from "./input.ts";
import { ScrcpyControlController, type DeviceClipboardSnapshot } from "./scrcpy-control.ts";
import { type ActiveTransport, launchScrcpyTransport } from "./scrcpy-socket.ts";
import {
  ENCODER_FAIL_RE,
  computePreFrameBackoffMs,
  encodeRawScreencapToJpeg,
  parseRawScreencapHeader,
  summarizeScrcpyFailure,
} from "./scrcpy-utils.ts";

export type { DeviceClipboardSnapshot } from "./scrcpy-control.ts";
export const READY_WAIT_TIMEOUT_MS = OSP_TIMEOUTS_MS.INPUT_BASE;
const HANDSHAKE_TIMEOUT_MS = 4_500;
const STOP_TIMEOUT_MS = 2_500;

export {
  DEFAULT_SCRCPY_SERVER_SHA256,
  DEFAULT_SCRCPY_SERVER_VERSION,
  buildScrcpyDownloadCandidates,
  isTrustedScrcpyJarFile,
  resolveScrcpyServer,
  type ScrcpyServerInfo,
} from "./scrcpy-server.ts";
export {
  computePreFrameBackoffMs,
  encodeRawScreencapToJpeg,
  isValidScrcpyJar,
  parseRawScreencapHeader,
  summarizeScrcpyFailure,
  truncateUtf8,
  type RawScreencapHeader,
} from "./scrcpy-utils.ts";

type DisconnectMeta = { readonly errorCode: string; readonly recoverable: boolean };
type PacketListener = (packet: OspVideoPacket) => void;
type DimensionListener = (width: number, height: number) => void;
type DisconnectListener = (reason: string, meta?: DisconnectMeta) => void;

type ScrcpySessionState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "starting";
      readonly controller: AbortController;
      readonly promise: Promise<void>;
      readonly prevFailures: number;
    }
  | { readonly phase: "attached"; readonly active: ActiveTransport }
  | {
      readonly phase: "backoff";
      readonly consecutiveFailures: number;
      readonly nextRetryAtMs: number;
      readonly lastError: string;
      readonly lastErrorCode: string;
    }
  | { readonly phase: "disposing"; readonly promise: Promise<void>; readonly target: "idle" | "disposed" }
  | { readonly phase: "disposed" };

function monotonicUs(): bigint {
  return process.hrtime.bigint() / 1_000n;
}

/**
 * Per-device scrcpy session managing H.264 video streaming, normalized input dispatch,
 * dynamic rotation re-emission, and deterministic `AsyncDisposableStack` teardown.
 */
export class ScrcpyDeviceSession {
  private readonly normalizer = new ScrcpyStreamNormalizer(monotonicUs());
  private readonly lifecycleQueue = new PQueue({ concurrency: 1 });
  private readonly inputQueue = new PQueue({ concurrency: 1 });
  private readonly packetListeners = new Set<PacketListener>();
  private readonly dimensionListeners = new Set<DimensionListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();
  private readonly readyWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
  private readonly control: ScrcpyControlController;

  private state: ScrcpySessionState = { phase: "idle" };
  private latestSession: OspVideoPacket | null = null;
  private latestConfig: OspVideoPacket | null = null;
  private latestKeyframe: OspVideoPacket | null = null;
  private _hasDeltaSinceKeyframe = false;
  private targetGeneration = 1;

  readonly serial: string;
  private readonly opts: {
    adb: AdbClient;
    dataDir: string;
    logger: PluginLogger;
    quality?: ScrcpyQualityPreset;
    scrcpyServerPath?: PathResolver;
  };

  constructor(
    serial: string,
    opts: {
      adb: AdbClient;
      dataDir: string;
      logger: PluginLogger;
      quality?: ScrcpyQualityPreset;
      scrcpyServerPath?: PathResolver;
    },
  ) {
    this.serial = serial;
    this.opts = opts;
    this.control = new ScrcpyControlController({
      serial,
      logger: opts.logger,
      getActive: () => this.getActive(),
      getSize: () => ({ width: this.width, height: this.height }),
    });
  }

  get width(): number { return this.normalizer.width; }
  get height(): number { return this.normalizer.height; }
  get generation(): number { return this.targetGeneration; }
  get subscriberCount(): number { return this.packetListeners.size; }
  get hasDeltaSinceKeyframe(): boolean { return this._hasDeltaSinceKeyframe; }
  get needsKeyframeForSync(): boolean { return this._hasDeltaSinceKeyframe; }
  get isReady(): boolean {
    const active = this.getActive();
    return active !== null && !active.videoSocket.destroyed && !active.controlSocket.destroyed;
  }

  private getActive(): ActiveTransport | null {
    return this.state.phase === "attached" ? this.state.active : null;
  }

  private isDisposingOrDisposed(): boolean {
    return this.state.phase === "disposed" || (this.state.phase === "disposing" && this.state.target === "disposed");
  }

  private rejectReadyWaiters(err: Error): void {
    for (const waiter of [...this.readyWaiters]) waiter.reject(err);
  }

  private resolveReadyWaiters(): void {
    for (const waiter of [...this.readyWaiters]) waiter.resolve();
  }

  private stoppedError(message = "usb-android plugin has been stopped"): OspPluginError {
    return new OspPluginError({ status: 503, errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE, message });
  }

  getClipboard(): DeviceClipboardSnapshot | null {
    return this.control.getClipboard(this.isReady);
  }

  onPacket(listener: PacketListener): () => void {
    this.packetListeners.add(listener);
    return () => { this.packetListeners.delete(listener); };
  }

  onDimensions(listener: DimensionListener): () => void {
    this.dimensionListeners.add(listener);
    return () => { this.dimensionListeners.delete(listener); };
  }

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  getInitialSyncPackets(): OspVideoPacket[] {
    const out: OspVideoPacket[] = [];
    if (this.latestSession) out.push(this.latestSession);
    if (this.latestConfig) out.push(this.latestConfig);
    if (this.latestKeyframe && !this._hasDeltaSinceKeyframe) out.push(this.latestKeyframe);
    return out;
  }

  ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.isDisposingOrDisposed()) {
      const err = this.stoppedError();
      this.rejectReadyWaiters(err);
      return Promise.reject(err);
    }
    if (this.isReady) return Promise.resolve();
    if (this.state.phase === "disposing") {
      return raceCallerAbort(this.state.promise, signal).then(() => this.ensureStarted(signal));
    }
    if (this.state.phase === "backoff") {
      const waitMs = this.state.nextRetryAtMs - Date.now();
      if (waitMs > 0) {
        const err = new OspPluginError({
          status: 503,
          errorCode: this.state.lastErrorCode,
          message: `${this.state.lastError} (retry in ${Math.ceil(waitMs / 1000)}s)`,
        });
        this.rejectReadyWaiters(err);
        return Promise.reject(err);
      }
    }
    if (this.state.phase === "starting") return raceCallerAbort(this.state.promise, signal);
    const prevFailures = this.state.phase === "backoff" ? this.state.consecutiveFailures : 0;
    const controller = new AbortController();
    let resolveStart!: () => void;
    let rejectStart!: (err: unknown) => void;
    const shared = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    void shared.catch(() => {});
    this.state = { phase: "starting", controller, promise: shared, prevFailures };
    void this.lifecycleQueue.add(() => this.boot(controller, prevFailures)).then(resolveStart, rejectStart);
    return raceCallerAbort(shared, signal);
  }

  async waitReady(timeoutMs = READY_WAIT_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.isReady) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { cleanup(); resolve(); },
        reject: (err: Error) => { cleanup(); reject(err); },
      };
      const onAbort = () =>
        waiter.reject(
          new OspPluginError({
            status: 504,
            errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            message: "Aborted while waiting for scrcpy control channel",
            outcomeUnknown: false,
          }),
        );
      const timer = setTimeout(() => {
        waiter.reject(
          new OspPluginError({
            status: 504,
            errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            message: `Timed out waiting ${timeoutMs}ms for scrcpy channel on ${this.serial}`,
            outcomeUnknown: false,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.readyWaiters.delete(waiter);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.readyWaiters.add(waiter);
      void this.ensureStarted().catch((err) => waiter.reject(err instanceof Error ? err : new Error(String(err))));
    });
  }

  requestKeyframe(): void {
    this.control.requestKeyframe(this.getActive());
  }

  async restart(): Promise<void> {
    if (this.isDisposingOrDisposed()) return;
    await this.lifecycleQueue.add(async () => {
      if (this.isDisposingOrDisposed()) return;
      const wasActive = this.state.phase === "attached";
      if (this.state.phase === "attached") {
        const active = this.state.active;
        this.state = { phase: "idle" };
        await this.teardownTransport(active);
      } else if (this.state.phase === "backoff") {
        this.state = { phase: "idle" };
      }
      if (!this.isDisposingOrDisposed() && (wasActive || this.subscriberCount > 0)) {
        const controller = new AbortController();
        this.state = { phase: "starting", controller, promise: Promise.resolve(), prevFailures: 0 };
        await this.boot(controller, 0);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.state.phase === "disposed") return;
    if (this.state.phase === "disposing" && this.state.target === "disposed") return this.state.promise;
    const prevState = this.state;
    let resolveStop!: () => void;
    const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
    this.state = { phase: "disposing", promise: stopPromise, target: "disposed" };
    if (prevState.phase === "starting") prevState.controller.abort();
    this.rejectReadyWaiters(this.stoppedError(`Session stopped for ${this.serial}`));
    this.inputQueue.clear();
    if (prevState.phase === "disposing") {
      await Promise.race([prevState.promise.catch(() => {}), delay(STOP_TIMEOUT_MS, undefined, { ref: false })]);
    }
    await Promise.race([
      this.lifecycleQueue.add(async () => {
        if (prevState.phase === "attached") await this.teardownTransport(prevState.active);
        else this.control.reset();
      }),
      delay(STOP_TIMEOUT_MS, undefined, { ref: false }),
    ]);
    this.state = { phase: "disposed" };
    resolveStop();
  }

  async sendInput(events: readonly DeviceInputEvent[], signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.waitReady(READY_WAIT_TIMEOUT_MS, signal);
    await this.inputQueue.add(async () => {
      for (const ev of events) {
        throwIfAborted(signal);
        try {
          await this.control.dispatchSingleInput(ev, signal);
        } catch (err) {
          if (isAbortError(err)) throw err;
          throw inputDispatchError(this.serial, ev.type, err);
        }
      }
    });
  }

  async sendRawAndroidKeycode(keycode: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.waitReady(READY_WAIT_TIMEOUT_MS, signal);
    await this.inputQueue.add(async () => {
      throwIfAborted(signal);
      try {
        await this.control.pressKeyCode(keycode, 0, 30, signal);
      } catch (err) {
        if (isAbortError(err)) throw err;
        throw inputDispatchError(this.serial, "key", err);
      }
    });
  }

  async captureScreenshot(
    signal?: AbortSignal,
  ): Promise<{ mimeType: "image/jpeg" | "image/png"; width: number; height: number; dataBase64: string; generation: number }> {
    throwIfAborted(signal);
    const rawRes = await this.opts.adb.execRawScreenCap(this.serial, { timeoutMs: OSP_TIMEOUTS_MS.SCREENSHOT, signal });
    throwIfAborted(signal);
    if (rawRes.exitCode !== 0 || rawRes.stdout.byteLength === 0) throw classifyScreencapOutput(this.serial, rawRes)!;
    const header = parseRawScreencapHeader(rawRes.stdout);
    if (header) {
      const encoded = await encodeRawScreencapToJpeg(rawRes.stdout, header);
      throwIfAborted(signal);
      return { mimeType: "image/jpeg", width: encoded.width, height: encoded.height, dataBase64: encoded.dataBase64, generation: this.targetGeneration };
    }
    const pngRes = await this.opts.adb.execBuffer(["-s", this.serial, "exec-out", "screencap", "-p"], {
      timeoutMs: OSP_TIMEOUTS_MS.SCREENSHOT,
      signal,
    });
    throwIfAborted(signal);
    const captureErr = classifyScreencapOutput(this.serial, pngRes);
    if (captureErr) throw captureErr;
    const dims = parsePngDimensions(pngRes.stdout);
    return {
      mimeType: "image/png",
      width: dims?.width ?? this.width,
      height: dims?.height ?? this.height,
      dataBase64: Buffer.from(pngRes.stdout).toString("base64"),
      generation: this.targetGeneration,
    };
  }

  private async boot(controller: AbortController, prevFailures: number): Promise<void> {
    if (this.isDisposingOrDisposed() || this.isReady) return;
    this.normalizer.reset();
    this.control.reset();
    this.latestSession = this.latestConfig = this.latestKeyframe = null;
    this._hasDeltaSinceKeyframe = false;

    const stack = new AsyncDisposableStack();
    stack.defer(() => controller.abort());
    let serverOutputTail = "";
    try {
      const launched = await launchScrcpyTransport({
        serial: this.serial,
        adb: this.opts.adb,
        dataDir: this.opts.dataDir,
        logger: this.opts.logger,
        quality: this.opts.quality ?? "sharp",
        scrcpyServerPath: this.opts.scrcpyServerPath,
        controller,
        stack,
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        isStopped: () => this.isDisposingOrDisposed(),
        setServerOutputTail: (tail) => { serverOutputTail = tail; },
      });
      const { handshake, serializer } = launched;
      if (this.isDisposingOrDisposed() || handshake.videoSocket.destroyed || handshake.controlSocket.destroyed) {
        await stack.disposeAsync();
        if (this.state.phase === "starting" && this.state.controller === controller) this.state = { phase: "idle" };
        return;
      }

      const active: ActiveTransport = { stack, controller, videoSocket: handshake.videoSocket, controlSocket: handshake.controlSocket, serializer };
      this.state = { phase: "attached", active };
      let sawFirstVideoPacket = false;

      const onDisconnect = () => {
        if (this.state.phase !== "attached" || this.state.active !== active) return;
        launched.markTransportDead();
        this.control.reset();
        const preFrame = !sawFirstVideoPacket;
        let resolveCleanup!: () => void;
        const cleanupPromise = new Promise<void>((resolve) => { resolveCleanup = resolve; });
        this.state = { phase: "disposing", promise: cleanupPromise, target: "idle" };
        void this.lifecycleQueue.add(async () => {
          try {
            if (preFrame && !launched.hasProcessExited()) {
              await Promise.race([launched.serverProc.catch(() => {}), delay(150, undefined, { ref: false })]);
            }
            await stack.disposeAsync().catch(() => {});
            if (this.state.phase !== "disposing" || this.state.promise !== cleanupPromise || this.state.target !== "idle") return;
            if (preFrame) {
              const tail = launched.getServerOutputTail();
              const reason = summarizeScrcpyFailure(tail, "scrcpy-server exited before first frame");
              const fatalCodec = ENCODER_FAIL_RE.test(tail);
              const errorCode = fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR;
              const consecutiveFailures = prevFailures + 1;
              this.state = {
                phase: "backoff",
                consecutiveFailures,
                nextRetryAtMs: Date.now() + computePreFrameBackoffMs(consecutiveFailures, fatalCodec),
                lastError: reason,
                lastErrorCode: errorCode,
              };
              this.rejectReadyWaiters(new OspPluginError({ status: 503, errorCode, message: reason }));
              for (const listener of [...this.disconnectListeners]) listener(reason, { errorCode, recoverable: !fatalCodec });
              return;
            }
            this.state = { phase: "idle" };
            this.rejectReadyWaiters(deviceOfflineError(this.serial, "scrcpy disconnected"));
            for (const listener of [...this.disconnectListeners]) {
              listener("scrcpy disconnected", { errorCode: CORE_ERROR_CODES.INTERNAL_ERROR, recoverable: true });
            }
          } finally {
            resolveCleanup();
          }
        });
      };

      handshake.videoSocket.on("data", (chunk: Buffer) => {
        if (this.state.phase !== "attached" || this.state.active !== active) return;
        sawFirstVideoPacket = true;
        launched.markFirstVideoPacket();
        this.consumeVideoBytes(chunk);
      });
      handshake.videoSocket.on("close", onDisconnect);
      handshake.videoSocket.on("error", onDisconnect);
      handshake.controlSocket.off("data", handshake.bufferControl);
      handshake.controlSocket.on("data", (chunk: Buffer) => {
        if (this.state.phase === "attached" && this.state.active === active) this.control.consumeControlBytes(chunk);
      });
      handshake.controlSocket.on("close", onDisconnect);
      handshake.controlSocket.on("error", onDisconnect);
      for (const chunk of handshake.earlyControlChunks) this.control.consumeControlBytes(chunk);
      if (handshake.initialBytes.byteLength > 0) {
        sawFirstVideoPacket = true;
        launched.markFirstVideoPacket();
        this.consumeVideoBytes(handshake.initialBytes);
      }
      this.resolveReadyWaiters();
    } catch (err) {
      await stack.disposeAsync().catch(() => {});
      const fatalCodec = ENCODER_FAIL_RE.test(serverOutputTail);
      const concise = serverOutputTail ? summarizeScrcpyFailure(serverOutputTail, toErrorMessage(err)) : toErrorMessage(err);
      const isOffline =
        err instanceof OspPluginError &&
        (err.errorCode === CORE_ERROR_CODES.DEVICE_NOT_READY || err.errorCode === ANDROID_INPUT_ERROR_CODES.DEVICE_OFFLINE);
      if (this.state.phase === "starting" && this.state.controller === controller) {
        if (isOffline) this.state = { phase: "idle" };
        else {
          const errorCode = err instanceof OspPluginError ? err.errorCode : fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR;
          const consecutiveFailures = prevFailures + 1;
          this.state = {
            phase: "backoff",
            consecutiveFailures,
            nextRetryAtMs: Date.now() + computePreFrameBackoffMs(consecutiveFailures, fatalCodec),
            lastError: err instanceof OspPluginError ? err.message : concise,
            lastErrorCode: errorCode,
          };
        }
      }
      const wrapped =
        err instanceof OspPluginError
          ? err
          : new OspPluginError({
              status: isAbortError(err) ? 504 : fatalCodec ? 503 : 500,
              errorCode: isAbortError(err) ? CORE_ERROR_CODES.PLUGIN_TIMEOUT : fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR,
              message: `Failed to start scrcpy on ${this.serial}: ${concise}`,
            });
      this.rejectReadyWaiters(wrapped);
      throw wrapped;
    }
  }

  private async teardownTransport(active: ActiveTransport): Promise<void> {
    this.control.reset(active);
    await Promise.race([active.stack.disposeAsync().catch(() => {}), delay(STOP_TIMEOUT_MS, undefined, { ref: false })]);
  }

  private consumeVideoBytes(chunk: Uint8Array): void {
    let packets: OspVideoPacket[];
    try {
      packets = this.normalizer.append(chunk, monotonicUs());
    } catch (err) {
      this.opts.logger.warn(`Resetting scrcpy normalizer for ${this.serial}: ${toErrorMessage(err)}`);
      this.normalizer.reset();
      return;
    }
    for (const pkt of packets) {
      if (pkt.kind === "session") {
        this.latestSession = pkt;
        this.targetGeneration += 1;
        for (const listener of this.dimensionListeners) listener(pkt.width, pkt.height);
      } else if (pkt.kind === "config") this.latestConfig = pkt;
      else if (pkt.kind === "keyframe") {
        this.latestKeyframe = pkt;
        this._hasDeltaSinceKeyframe = false;
      } else if (pkt.kind === "delta") this._hasDeltaSinceKeyframe = true;
      for (const listener of this.packetListeners) listener(pkt);
    }
  }
}
