import { randomBytes } from "node:crypto";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  CORE_ERROR_CODES,
  OSP_TIMEOUTS_MS,
  OspPluginError,
  type DeviceInputEvent,
  type PluginLogger,
} from "@anyscreendive/protocol";
import { AndroidMotionEventAction, ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { execa } from "execa";
import PQueue from "p-queue";
import pRetry, { AbortError } from "p-retry";
import { type AdbClient, type PathResolver, getAdbStateHint } from "./adb.ts";
import { isAbortError, raceCallerAbort, throwIfAborted, toAbortError, toErrorMessage } from "./errors.ts";
import {
  ANDROID_INPUT_ERROR_CODES,
  classifyScreencapOutput,
  deviceOfflineError,
  inputDispatchError,
  serializeClipboardPacket,
  unsupportedKeyError,
  unsupportedSystemKeyError,
} from "./input.ts";
import { resolveScrcpyServer } from "./scrcpy-server.ts";
import {
  ENCODER_FAIL_RE,
  computePreFrameBackoffMs,
  encodeRawScreencapToJpeg,
  parseRawScreencapHeader,
  summarizeScrcpyFailure,
} from "./scrcpy-utils.ts";
import {
  SCRCPY_CLIPBOARD_MAX_BYTES,
  ScrcpyDeviceMessageParser,
  ScrcpyStreamNormalizer,
  androidDigitKeycode,
  androidKeyEventAction,
  buildScrcpyServerArgs,
  capUtf8Text,
  computeScrollSegment,
  createScrcpyOptions,
  isAllDigits,
  mapPointerButton,
  mapSystemKeyWithMetaToAndroid,
  mapW3cKeyToAndroid,
  normalizePointerCoords,
  parsePngDimensions,
  reduceTouchContact,
  segmentAsciiTextInput,
  type OspVideoPacket,
  type ScrcpyQualityPreset,
  type TouchContactState,
} from "./framing.ts";

export interface DeviceClipboardSnapshot {
  readonly text: string;
  readonly updatedAtMs: number;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly source: "device_sync" | "host_write";
}

export const READY_WAIT_TIMEOUT_MS = OSP_TIMEOUTS_MS.INPUT_BASE;
const HANDSHAKE_TIMEOUT_MS = 4_500;
const STOP_TIMEOUT_MS = 2_500;
const CLIPBOARD_ACK_TIMEOUT_MS = 5_000;
const SCROLL_SWIPE_STEPS = 12;
const SCROLL_SWIPE_STEP_MS = 20;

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

interface ActiveTransport {
  readonly stack: AsyncDisposableStack;
  readonly controller: AbortController;
  readonly videoSocket: net.Socket;
  readonly controlSocket: net.Socket;
  readonly serializer: ScrcpyControlMessageSerializer;
}

function waitSocketConnect(socket: net.Socket, signal: AbortSignal, timeoutMs = 1_500): Promise<void> {
  if (!socket.connecting && !socket.destroyed) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err) reject(err);
      else resolve();
    };
    const onConnect = () => done();
    const onError = (err: Error) => done(err);
    const onClose = () => done(new Error("control socket closed before connect"));
    const onAbort = () => done(toAbortError(signal.reason));
    const timer = setTimeout(() => done(new Error("control socket connect timeout")), timeoutMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function destroySocket(socket: net.Socket): void {
  socket.removeAllListeners();
  socket.on("error", () => {});
  socket.destroy();
}

function generateScid(): string {
  // scrcpy v3 expects a positive 31-bit hex session ID.
  return (randomBytes(4).readUInt32BE(0) & 0x7fff_ffff).toString(16).padStart(8, "0");
}

function monotonicUs(): bigint {
  return process.hrtime.bigint() / 1_000n;
}

function tryConnectVideoDummyByte(port: number, signal?: AbortSignal): Promise<{ socket: net.Socket; remainder: Uint8Array } | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return void resolve(null);
    const sock = net.createConnection({ host: "127.0.0.1", port });
    sock.setNoDelay(true);
    let settled = false;
    const finish = (result: { socket: net.Socket; remainder: Uint8Array } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (!result) destroySocket(sock);
      resolve(result);
    };
    const onAbort = () => finish(null);
    const onFail = () => finish(null);
    const onData = (chunk: Buffer) => {
      if (chunk.byteLength === 0) return;
      if (chunk[0] !== 0x00) return void finish(null);
      sock.off("data", onData);
      sock.off("error", onFail);
      sock.off("close", onFail);
      finish({ socket: sock, remainder: chunk.subarray(1) });
    };
    const timer = setTimeout(() => finish(null), 1_500);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    sock.on("data", onData);
    sock.on("error", onFail);
    sock.on("close", onFail);
  });
}

/**
 * Per-device scrcpy session managing H.264 video streaming, normalized input dispatch,
 * dynamic rotation re-emission, and deterministic `AsyncDisposableStack` teardown.
 */
export class ScrcpyDeviceSession {
  private readonly normalizer = new ScrcpyStreamNormalizer(monotonicUs());
  private readonly deviceMessageParser = new ScrcpyDeviceMessageParser();
  private readonly lifecycleQueue = new PQueue({ concurrency: 1 });
  private readonly inputQueue = new PQueue({ concurrency: 1 });
  private readonly packetListeners = new Set<PacketListener>();
  private readonly dimensionListeners = new Set<DimensionListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();
  private readonly pendingClipboardAcks = new Map<bigint, { resolve: (acked: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

  private active: ActiveTransport | null = null;
  private disposingPromise: Promise<void> | null = null;
  private bootController: AbortController | null = null;
  private startPromise: Promise<void> | null = null;
  private readyWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
  private contact: TouchContactState = { phase: "idle", generation: 0 };
  private latestSession: OspVideoPacket | null = null;
  private latestConfig: OspVideoPacket | null = null;
  private latestKeyframe: OspVideoPacket | null = null;
  private _hasDeltaSinceKeyframe = false;
  private consecutivePreFrameFailures = 0;
  private nextRetryAtMs = 0;
  private lastPreFrameError: string | null = null;
  private lastPreFrameErrorCode: string | null = null;
  private nextClipboardSequence = 1n;
  private deviceClipboard: DeviceClipboardSnapshot | null = null;
  private targetGeneration = 1;
  private disposed = false;

  readonly serial: string;
  private readonly opts: { adb: AdbClient; dataDir: string; logger: PluginLogger; quality?: ScrcpyQualityPreset; scrcpyServerPath?: PathResolver };
  constructor(serial: string, opts: { adb: AdbClient; dataDir: string; logger: PluginLogger; quality?: ScrcpyQualityPreset; scrcpyServerPath?: PathResolver }) {
    this.serial = serial;
    this.opts = opts;
  }

  get width(): number {
    return this.normalizer.width;
  }

  get height(): number {
    return this.normalizer.height;
  }

  get generation(): number {
    return this.targetGeneration;
  }

  get subscriberCount(): number {
    return this.packetListeners.size;
  }

  get isReady(): boolean {
    return this.active !== null && !this.active.videoSocket.destroyed && !this.active.controlSocket.destroyed;
  }

  getClipboard(): DeviceClipboardSnapshot | null {
    return this.isReady && this.deviceClipboard ? { ...this.deviceClipboard } : null;
  }

  onPacket(listener: PacketListener): () => void {
    this.packetListeners.add(listener);
    return () => {
      this.packetListeners.delete(listener);
    };
  }

  onDimensions(listener: DimensionListener): () => void {
    this.dimensionListeners.add(listener);
    return () => {
      this.dimensionListeners.delete(listener);
    };
  }

  onDisconnect(listener: DisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  get hasDeltaSinceKeyframe(): boolean {
    return this._hasDeltaSinceKeyframe;
  }

  get needsKeyframeForSync(): boolean {
    return this._hasDeltaSinceKeyframe;
  }

  getInitialSyncPackets(): OspVideoPacket[] {
    const out: OspVideoPacket[] = [];
    if (this.latestSession) out.push(this.latestSession);
    if (this.latestConfig) out.push(this.latestConfig);
    if (this.latestKeyframe && !this._hasDeltaSinceKeyframe) out.push(this.latestKeyframe);
    return out;
  }

  ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new OspPluginError({ status: 503, errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE, message: "usb-android plugin has been stopped" }));
    }
    if (this.isReady) return Promise.resolve();
    const waitMs = this.nextRetryAtMs - Date.now();
    if (!this.startPromise && waitMs > 0) {
      return Promise.reject(
        new OspPluginError({
          status: 503,
          errorCode: this.lastPreFrameErrorCode ?? CORE_ERROR_CODES.INTERNAL_ERROR,
          message: `${this.lastPreFrameError ?? `scrcpy failed on ${this.serial}`} (retry in ${Math.ceil(waitMs / 1000)}s)`,
        }),
      );
    }
    if (!this.startPromise) {
      const shared = this.lifecycleQueue.add(() => this.boot()).finally(() => { this.startPromise = null; });
      void shared.catch(() => {});
      this.startPromise = shared;
    }
    return raceCallerAbort(this.startPromise, signal);
  }

  async waitReady(timeoutMs = READY_WAIT_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.isReady) return;
    void this.ensureStarted().catch(() => {});
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        waiter.reject(
          new OspPluginError({
            status: 504,
            errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            message: "Aborted while waiting for scrcpy control channel",
            outcomeUnknown: false,
          }),
        );
      };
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
    });
  }

  requestKeyframe(): void {
    const active = this.active;
    if (!active || active.controlSocket.destroyed) return;
    try {
      active.controlSocket.write(active.serializer.resetVideo());
    } catch (err) {
      this.opts.logger.warn(`Failed to send resetVideo to ${this.serial}: ${toErrorMessage(err)}`);
    }
  }

  async restart(): Promise<void> {
    if (this.disposed) return;
    this.nextRetryAtMs = 0;
    await this.lifecycleQueue.add(async () => {
      const wasActive = this.active !== null;
      await this.teardownActive();
      if (!this.disposed && (wasActive || this.subscriberCount > 0)) await this.boot();
    });
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.bootController?.abort();
    const stopErr = new OspPluginError({ status: 503, errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE, message: `Session stopped for ${this.serial}` });
    for (const waiter of [...this.readyWaiters]) waiter.reject(stopErr);
    this.inputQueue.clear();
    await Promise.race([
      this.lifecycleQueue.add(() => this.teardownActive()),
      delay(STOP_TIMEOUT_MS, undefined, { ref: false }),
    ]);
  }

  async sendInput(events: readonly DeviceInputEvent[], signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.waitReady(READY_WAIT_TIMEOUT_MS, signal);
    await this.inputQueue.add(async () => {
      for (const ev of events) {
        throwIfAborted(signal);
        try {
          await this.dispatchSingleInput(ev, signal);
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
        await this.pressKeyCode(keycode, 0, 30, signal);
      } catch (err) {
        if (isAbortError(err)) throw err;
        throw inputDispatchError(this.serial, "key", err);
      }
    });
  }

  async captureScreenshot(signal?: AbortSignal): Promise<{ mimeType: "image/jpeg" | "image/png"; width: number; height: number; dataBase64: string; generation: number }> {
    throwIfAborted(signal);
    const rawRes = await this.opts.adb.execRawScreenCap(this.serial, {
      timeoutMs: OSP_TIMEOUTS_MS.SCREENSHOT,
      signal,
    });
    throwIfAborted(signal);
    if (rawRes.exitCode !== 0 || rawRes.stdout.byteLength === 0) {
      throw classifyScreencapOutput(this.serial, rawRes)!;
    }
    const header = parseRawScreencapHeader(rawRes.stdout);
    if (header) {
      const encoded = await encodeRawScreencapToJpeg(rawRes.stdout, header);
      throwIfAborted(signal);
      return {
        mimeType: "image/jpeg",
        width: encoded.width,
        height: encoded.height,
        dataBase64: encoded.dataBase64,
        generation: this.targetGeneration,
      };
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

  private async boot(): Promise<void> {
    if (this.disposingPromise) await this.disposingPromise;
    if (this.disposed || this.isReady) return;
    this.normalizer.reset();
    this.deviceMessageParser.reset();
    this.clearPendingClipboardAcks();
    this.deviceClipboard = null;
    this.latestSession = this.latestConfig = this.latestKeyframe = null;
    this._hasDeltaSinceKeyframe = false;
    this.contact = { phase: "idle", generation: this.contact.generation + 1 };

    const stack = new AsyncDisposableStack();
    const controller = new AbortController();
    this.bootController = controller;
    const combinedSignal = controller.signal;
    stack.defer(() => {
      if (this.bootController === controller) this.bootController = null;
      controller.abort();
    });

    let serverOutputTail = "";
    try {
      const discovered = await this.opts.adb.listDevices(combinedSignal).catch(() => null);
      const targetInfo = discovered?.find((d) => d.serial === this.serial);
      if (discovered !== null && !targetInfo) {
        throw deviceOfflineError(this.serial, `Android device ${this.serial} is not connected (not listed by adb devices)`);
      }
      if (targetInfo && !targetInfo.isReady) {
        throw deviceOfflineError(
          this.serial,
          targetInfo.statusHint ?? getAdbStateHint(targetInfo.state) ?? `Android device ${this.serial} is ${targetInfo.state}.`,
        );
      }

      const server = await resolveScrcpyServer({
        dataDir: this.opts.dataDir,
        logger: this.opts.logger,
        signal: combinedSignal,
        scrcpyServerPath: this.opts.scrcpyServerPath,
      });
      const adbPath = await this.opts.adb.requireAdbPath();
      const scid = generateScid();
      const remoteJar = `/data/local/tmp/anyscreendive-${scid}.jar`;
      const options = createScrcpyOptions(scid, this.opts.quality ?? "sharp");
      const serializer = new ScrcpyControlMessageSerializer(options);

      const port = await this.opts.adb.forwardTcp(this.serial, "tcp:0", `localabstract:scrcpy_${scid}`, {
        timeoutMs: 5_000,
        signal: combinedSignal,
      });
      await this.opts.adb.trackForward(this.serial, port);
      let forwardRemoved = false;
      const removeForward = async () => {
        if (forwardRemoved) return;
        forwardRemoved = true;
        await this.opts.adb.removeForward(this.serial, port);
      };
      stack.defer(removeForward);

      const push = await this.opts.adb.execDevice(this.serial, ["push", server.path, remoteJar], {
        timeoutMs: 10_000,
        signal: combinedSignal,
      });
      if (push.exitCode !== 0) {
        throw new OspPluginError({
          status: 500,
          errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
          message: push.stderr.trim() || "Failed to push scrcpy-server jar",
        });
      }
      let transportAlive = true;
      stack.defer(async () => {
        if (!transportAlive || this.disposed) return;
        await this.opts.adb.execDevice(this.serial, ["shell", "rm", "-f", remoteJar], { timeoutMs: 1_500 }).catch(() => {});
      });

      const serverProc = execa(adbPath, buildScrcpyServerArgs(this.serial, remoteJar, server.version, options), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        reject: false,
        cancelSignal: controller.signal,
      });
      const appendTail = (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (text) serverOutputTail = `${serverOutputTail}${text}`.slice(-2048);
      };
      serverProc.stdout?.on("data", appendTail);
      serverProc.stderr?.on("data", appendTail);
      let procExited = false;
      let sawFirstVideoPacket = false;
      void serverProc.finally(() => {
        procExited = true;
        if (!this.disposed && !sawFirstVideoPacket) {
          const detail = summarizeScrcpyFailure(serverOutputTail, "");
          if (detail) this.opts.logger.warn(`scrcpy-server exited before first frame on ${this.serial}: ${detail}`);
        }
      });
      stack.defer(async () => {
        if (!procExited) {
          serverProc.kill("SIGTERM");
          await Promise.race([serverProc.catch(() => {}), delay(800, undefined, { ref: false })]);
          if (!procExited) serverProc.kill("SIGKILL");
        }
      });

      const handshake = await pRetry(
        async () => {
          if (this.disposed || combinedSignal.aborted || procExited) {
            const detail = summarizeScrcpyFailure(serverOutputTail, "");
            throw new AbortError(`scrcpy-server exited before handshake on ${this.serial}${detail ? `: ${detail}` : ""}`);
          }
          const attempt = await tryConnectVideoDummyByte(port, combinedSignal);
          if (!attempt) throw new Error(`scrcpy dummy byte not ready on ${this.serial}`);
          const controlSocket = net.createConnection({ host: "127.0.0.1", port });
          controlSocket.setNoDelay(true);
          controlSocket.on("error", () => {});
          const earlyControlChunks: Buffer[] = [];
          const bufferControl = (chunk: Buffer) => earlyControlChunks.push(chunk);
          controlSocket.on("data", bufferControl);
          try {
            await waitSocketConnect(controlSocket, combinedSignal);
          } catch (err) {
            destroySocket(controlSocket);
            destroySocket(attempt.socket);
            throw err;
          }
          return { videoSocket: attempt.socket, controlSocket, initialBytes: attempt.remainder, bufferControl, earlyControlChunks };
        },
        { retries: 100, factor: 1, minTimeout: 60, maxTimeout: 60, maxRetryTime: HANDSHAKE_TIMEOUT_MS, signal: combinedSignal },
      );

      stack.defer(() => destroySocket(handshake.videoSocket));
      stack.defer(() => destroySocket(handshake.controlSocket));
      await removeForward();
      if (this.disposed || handshake.videoSocket.destroyed || handshake.controlSocket.destroyed) {
        await stack.disposeAsync();
        return;
      }

      const active: ActiveTransport = { stack, controller, videoSocket: handshake.videoSocket, controlSocket: handshake.controlSocket, serializer };
      this.active = active;

      const onDisconnect = () => {
        if (this.active !== active) return;
        transportAlive = false;
        this.active = null;
        this.deviceMessageParser.reset();
        this.clearPendingClipboardAcks();
        this.deviceClipboard = null;
        this.contact = { phase: "idle", generation: this.contact.generation + 1 };
        const preFrame = !sawFirstVideoPacket;
        const notify = async () => {
          if (preFrame && !procExited) {
            await Promise.race([serverProc.catch(() => {}), delay(150, undefined, { ref: false })]);
          }
          const disposing = stack.disposeAsync().catch(() => {}).finally(() => {
            if (this.disposingPromise === disposing) this.disposingPromise = null;
          });
          this.disposingPromise = disposing;
          if (preFrame && !this.disposed) {
            const reason = summarizeScrcpyFailure(serverOutputTail, "scrcpy-server exited before first frame");
            const fatalCodec = ENCODER_FAIL_RE.test(serverOutputTail);
            const errorCode = fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR;
            this.consecutivePreFrameFailures += 1;
            this.lastPreFrameError = reason;
            this.lastPreFrameErrorCode = errorCode;
            this.nextRetryAtMs = Date.now() + computePreFrameBackoffMs(this.consecutivePreFrameFailures, fatalCodec);
            for (const listener of [...this.disconnectListeners]) listener(reason, { errorCode, recoverable: !fatalCodec });
            return;
          }
          for (const listener of [...this.disconnectListeners]) listener("scrcpy disconnected", { errorCode: CORE_ERROR_CODES.INTERNAL_ERROR, recoverable: true });
        };
        void notify();
      };
      handshake.videoSocket.on("data", (chunk: Buffer) => {
        if (this.active === active) {
          if (!sawFirstVideoPacket) {
            sawFirstVideoPacket = true;
            this.consecutivePreFrameFailures = 0;
            this.nextRetryAtMs = 0;
            this.lastPreFrameError = null;
            this.lastPreFrameErrorCode = null;
          }
          this.consumeVideoBytes(chunk);
        }
      });
      handshake.videoSocket.on("close", onDisconnect);
      handshake.videoSocket.on("error", onDisconnect);
      handshake.controlSocket.off("data", handshake.bufferControl);
      handshake.controlSocket.on("data", (chunk: Buffer) => {
        if (this.active === active) this.consumeControlBytes(chunk);
      });
      handshake.controlSocket.on("close", onDisconnect);
      handshake.controlSocket.on("error", onDisconnect);
      for (const chunk of handshake.earlyControlChunks) this.consumeControlBytes(chunk);

      if (handshake.initialBytes.byteLength > 0) {
        sawFirstVideoPacket = true;
        this.consecutivePreFrameFailures = 0;
        this.nextRetryAtMs = 0;
        this.consumeVideoBytes(handshake.initialBytes);
      }
      for (const waiter of [...this.readyWaiters]) waiter.resolve();
    } catch (err) {
      await stack.disposeAsync().catch(() => {});
      const fatalCodec = ENCODER_FAIL_RE.test(serverOutputTail);
      const concise = serverOutputTail ? summarizeScrcpyFailure(serverOutputTail, toErrorMessage(err)) : toErrorMessage(err);
      if (!this.disposed && !(err instanceof OspPluginError && (err.errorCode === CORE_ERROR_CODES.DEVICE_NOT_READY || err.errorCode === ANDROID_INPUT_ERROR_CODES.DEVICE_OFFLINE))) {
        const errorCode = err instanceof OspPluginError ? err.errorCode : fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR;
        this.consecutivePreFrameFailures += 1;
        this.lastPreFrameError = err instanceof OspPluginError ? err.message : concise;
        this.lastPreFrameErrorCode = errorCode;
        this.nextRetryAtMs = Date.now() + computePreFrameBackoffMs(this.consecutivePreFrameFailures, fatalCodec);
      }
      const wrapped =
        err instanceof OspPluginError
          ? err
          : new OspPluginError({
              status: isAbortError(err) ? 504 : fatalCodec ? 503 : 500,
              errorCode: isAbortError(err) ? CORE_ERROR_CODES.PLUGIN_TIMEOUT : fatalCodec ? "SCRCPY_ENCODER_FAILED" : CORE_ERROR_CODES.INTERNAL_ERROR,
              message: `Failed to start scrcpy on ${this.serial}: ${concise}`,
            });
      for (const waiter of [...this.readyWaiters]) waiter.reject(wrapped);
      throw wrapped;
    }
  }

  private releaseTouchBestEffort(nx: number, ny: number, transport: ActiveTransport | null = this.active): void {
    if (!transport || transport.controlSocket.destroyed || !transport.controlSocket.writable) return;
    try {
      const pt = normalizePointerCoords(nx, ny, this.width || 1080, this.height || 2400);
      transport.controlSocket.write(
        transport.serializer.injectTouch({
          action: AndroidMotionEventAction.Up,
          pointerId: 0n,
          pointerX: pt.x,
          pointerY: pt.y,
          videoWidth: pt.videoWidth,
          videoHeight: pt.videoHeight,
          pressure: 0,
          actionButton: 0,
          buttons: 0,
        }),
      );
    } catch {
      // Best-effort pointer release; never mask caller or teardown errors.
    }
  }

  private async teardownActive(): Promise<void> {
    const active = this.active;
    this.active = null;
    this.deviceMessageParser.reset();
    this.clearPendingClipboardAcks();
    this.deviceClipboard = null;
    if (active && this.contact.phase === "down") {
      this.releaseTouchBestEffort(this.contact.x, this.contact.y, active);
    }
    this.contact = { phase: "idle", generation: this.contact.generation + 1 };
    if (active) {
      await Promise.race([active.stack.disposeAsync().catch(() => {}), delay(STOP_TIMEOUT_MS, undefined, { ref: false })]);
    }
  }

  private clearPendingClipboardAcks(): void {
    for (const pending of this.pendingClipboardAcks.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingClipboardAcks.clear();
  }

  private consumeControlBytes(chunk: Uint8Array): void {
    let messages;
    try {
      messages = this.deviceMessageParser.append(chunk);
    } catch (err) {
      this.opts.logger.warn(`Resetting scrcpy device message parser for ${this.serial}: ${toErrorMessage(err)}`);
      return;
    }
    for (const msg of messages) {
      if (msg.type === "clipboard") {
        this.deviceClipboard = {
          text: msg.text,
          updatedAtMs: Date.now(),
          byteLength: msg.byteLength,
          truncated: msg.truncated,
          source: "device_sync",
        };
      } else if (msg.type === "ack_clipboard") {
        const pending = this.pendingClipboardAcks.get(msg.sequence);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingClipboardAcks.delete(msg.sequence);
          pending.resolve(true);
        }
      }
    }
  }

  private sendClipboardPacket(content: string, paste: boolean, source: "text" | "clipboard", signal?: AbortSignal): void {
    const sequence = this.nextClipboardSequence++;
    const packet = serializeClipboardPacket(this.serial, this.getSerializer(), { sequence, paste, content }, source);
    const timer = setTimeout(() => {
      const pending = this.pendingClipboardAcks.get(sequence);
      if (pending) {
        this.pendingClipboardAcks.delete(sequence);
        pending.resolve(false);
      }
    }, CLIPBOARD_ACK_TIMEOUT_MS);
    timer.unref?.();
    this.pendingClipboardAcks.set(sequence, {
      resolve: (acked) => {
        if (acked && this.deviceClipboard?.source === "host_write") {
          this.deviceClipboard = { ...this.deviceClipboard, updatedAtMs: Date.now() };
        }
      },
      timer,
    });
    try {
      this.writeControl(packet, signal);
    } catch (err) {
      clearTimeout(timer);
      this.pendingClipboardAcks.delete(sequence);
      throw err;
    }
    const capped = capUtf8Text(content, SCRCPY_CLIPBOARD_MAX_BYTES);
    this.deviceClipboard = { ...capped, updatedAtMs: Date.now(), source: "host_write" };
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
      } else if (pkt.kind === "config") {
        this.latestConfig = pkt;
      } else if (pkt.kind === "keyframe") {
        this.latestKeyframe = pkt;
        this._hasDeltaSinceKeyframe = false;
      } else if (pkt.kind === "delta") {
        this._hasDeltaSinceKeyframe = true;
      }
      for (const listener of this.packetListeners) listener(pkt);
    }
  }

  private writeControl(bytes: Uint8Array, signal?: AbortSignal): void {
    throwIfAborted(signal);
    const active = this.active;
    if (!active || active.controlSocket.destroyed || !active.controlSocket.writable) {
      throw deviceOfflineError(this.serial, `Android device ${this.serial} scrcpy control socket is not connected`);
    }
    active.controlSocket.write(bytes);
  }

  private getSerializer(): ScrcpyControlMessageSerializer {
    const active = this.active;
    if (!active) {
      throw deviceOfflineError(this.serial, `Android device ${this.serial} scrcpy control channel is unavailable`);
    }
    return active.serializer;
  }

  private async dispatchSingleInput(event: DeviceInputEvent, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    switch (event.type) {
      case "pointer": {
        if (event.action === "hover") return;
        const reduced = reduceTouchContact(this.contact, { type: event.action, x: event.x, y: event.y });
        if (!reduced.accept || reduced.action === undefined) return;
        const coords = normalizePointerCoords(event.x, event.y, this.width || 1080, this.height || 2400);
        const pressed = event.action === "down" || event.action === "move";
        const btn = mapPointerButton(event.button);
        this.writeControl(
          this.getSerializer().injectTouch({ action: reduced.action, pointerId: BigInt(event.pointerId ?? 0), pointerX: coords.x, pointerY: coords.y, videoWidth: coords.videoWidth, videoHeight: coords.videoHeight, pressure: pressed ? 1 : 0, actionButton: btn, buttons: pressed ? btn : 0 }),
          signal,
        );
        this.contact = reduced.nextState;
        return;
      }
      case "scroll": {
        if (this.contact.phase === "down") return;
        const seg = computeScrollSegment(event.x, event.y, event.deltaX, event.deltaY);
        if (!seg) return;
        await this.performSwipe(seg.nx1, seg.ny1, seg.nx2, seg.ny2, signal);
        return;
      }
      case "text": {
        if (!event.text.length) return;
        if (isAllDigits(event.text)) {
          for (const ch of event.text) {
            const keyCode = androidDigitKeycode(ch);
            if (keyCode !== null) await this.pressKeyCode(keyCode, 0, 25, signal);
          }
          return;
        }
        const asciiSegments = segmentAsciiTextInput(event.text);
        if (asciiSegments) {
          for (const seg of asciiSegments) {
            throwIfAborted(signal);
            if (seg.kind === "text") {
              this.writeControl(this.getSerializer().injectText(seg.value), signal);
            } else {
              await this.pressKeyCode(seg.keyCode, 0, 30, signal);
            }
          }
          return;
        }
        this.sendClipboardPacket(event.text, true, "text", signal);
        return;
      }
      case "key": {
        const mapped = mapW3cKeyToAndroid(event.key, event.modifiers);
        if (!mapped) throw unsupportedKeyError(this.serial, event.key, event.modifiers);
        const act = event.action ?? "press";
        if (act === "press") return void (await this.pressKeyCode(mapped.keyCode, mapped.metaState, 30, signal));
        this.writeControl(this.getSerializer().injectKeyCode({ action: androidKeyEventAction(act), keyCode: mapped.keyCode as never, repeat: 0, metaState: mapped.metaState as never }), signal);
        return;
      }
      case "system_key": {
        if (event.key === "home" && this.contact.phase === "down") {
          await this.dispatchSingleInput({ type: "pointer", action: "up", x: this.contact.x, y: this.contact.y }, signal);
        }
        const mapped = mapSystemKeyWithMetaToAndroid(event.key);
        if (!mapped) throw unsupportedSystemKeyError(this.serial, event.key);
        await this.pressKeyCode(mapped.keyCode, mapped.metaState, 30, signal);
        return;
      }
      case "clipboard": {
        this.sendClipboardPacket(event.text, event.paste ?? true, "clipboard", signal);
        return;
      }
      case "wait": {
        await delay(Math.max(1, Math.min(10_000, Math.round(event.durationMs))), undefined, { signal });
        return;
      }
      case "resize":
        throw new OspPluginError({ status: 400, errorCode: CORE_ERROR_CODES.BAD_REQUEST, message: `Device ${this.serial} does not support resize` });
    }
  }

  private async pressKeyCode(keyCode: number, metaState: number, pauseMs: number, signal?: AbortSignal): Promise<void> {
    const ser = this.getSerializer();
    this.writeControl(ser.injectKeyCode({ action: androidKeyEventAction("down"), keyCode: keyCode as never, repeat: 0, metaState: metaState as never }), signal);
    await delay(pauseMs, undefined, { signal });
    this.writeControl(ser.injectKeyCode({ action: androidKeyEventAction("up"), keyCode: keyCode as never, repeat: 0, metaState: metaState as never }), signal);
  }

  private async performSwipe(nx1: number, ny1: number, nx2: number, ny2: number, signal?: AbortSignal): Promise<void> {
    const startGen = this.contact.generation;
    await this.dispatchSingleInput({ type: "pointer", action: "down", x: nx1, y: ny1 }, signal);
    let lastX = nx1;
    let lastY = ny1;
    let released = false;
    try {
      for (let i = 1; i <= SCROLL_SWIPE_STEPS; i++) {
        await delay(SCROLL_SWIPE_STEP_MS, undefined, { signal });
        if (this.contact.generation !== startGen + 1) {
          released = true;
          return;
        }
        const t = i / SCROLL_SWIPE_STEPS;
        lastX = nx1 + (nx2 - nx1) * t;
        lastY = ny1 + (ny2 - ny1) * t;
        const isFinal = i === SCROLL_SWIPE_STEPS;
        await this.dispatchSingleInput({ type: "pointer", action: isFinal ? "up" : "move", x: lastX, y: lastY }, signal);
        if (isFinal) released = true;
      }
    } finally {
      if (!released) {
        this.releaseTouchBestEffort(lastX, lastY);
        this.contact = reduceTouchContact(this.contact, { type: "reset" }).nextState;
      }
    }
  }
}
