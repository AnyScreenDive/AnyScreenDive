import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import net from "node:net";
import path from "node:path";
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
import writeFileAtomic from "write-file-atomic";
import { type AdbClient, type PathResolver, findBinaryOnPath, getAdbStateHint, resolveOptionalPath } from "./adb.ts";
import { isAbortError, raceCallerAbort, throwIfAborted, toAbortError, toErrorMessage } from "./errors.ts";
import {
  ScrcpyStreamNormalizer,
  androidDigitKeycode,
  androidKeyEventAction,
  buildScrcpyServerArgs,
  computeScrollSegment,
  createScrcpyOptions,
  isAllDigits,
  isPrintableAscii,
  mapPointerButton,
  mapSystemKeyToAndroid,
  mapW3cKeyToAndroid,
  normalizePointerCoords,
  parsePngDimensions,
  reduceTouchContact,
  type OspVideoPacket,
  type ScrcpyQualityPreset,
  type TouchContactState,
} from "./framing.ts";

export const DEFAULT_SCRCPY_SERVER_VERSION = "3.3.3";
export const DEFAULT_SCRCPY_SERVER_SHA256 = "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0";
export const READY_WAIT_TIMEOUT_MS = OSP_TIMEOUTS_MS.INPUT_BASE;
const HANDSHAKE_TIMEOUT_MS = 4_500;
const STOP_TIMEOUT_MS = 2_500;
const MIN_SCRCPY_JAR_BYTES = 10_000;
const ENCODER_FAIL_RE = /video\/avc|MediaCodec|CreateOmxInputSurface|SIGSEGV|no suitable encoder|Configure failed/i;
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();

export function truncateUtf8(input: string, maxBytes: number): string {
  const bytes = UTF8_ENC.encode(input);
  if (bytes.byteLength <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return UTF8_DEC.decode(bytes.subarray(0, end));
}

export function summarizeScrcpyFailure(rawTail: string, fallback = "scrcpy-server exited"): string {
  const lines = rawTail.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (lines.length === 0) return fallback;
  const codecLine = lines.find((l) => ENCODER_FAIL_RE.test(l));
  if (codecLine) return codecLine.slice(0, 320);
  const errLine = lines.find((l) => /^(?:ERROR|FATAL|Exception|Caused by|Aborted):/i.test(l));
  return (errLine ?? lines.at(-1)!).slice(0, 320);
}

export function computePreFrameBackoffMs(failures: number, isFatalCodec: boolean): number {
  if (failures <= 0) return 0;
  if (!isFatalCodec && failures === 1) return 1_000;
  const exp = isFatalCodec ? failures : failures - 1;
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, exp - 1));
}

export function isValidScrcpyJar(bytes: Uint8Array, expectedSha256?: string): boolean {
  if (bytes.byteLength < MIN_SCRCPY_JAR_BYTES) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return false;
  }
  if (expectedSha256) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expectedSha256.trim().toLowerCase()) return false;
  }
  return true;
}

export interface ScrcpyServerInfo {
  readonly path: string;
  readonly version: string;
}

const downloadInFlight = new Map<string, Promise<ScrcpyServerInfo>>();

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectSystemScrcpyVersion(): Promise<string | null> {
  const bin = await findBinaryOnPath("scrcpy");
  if (!bin) return null;
  const res = await execa(bin, ["--version"], { timeout: 2_000, reject: false, windowsHide: true });
  const match = res.stdout.match(/^scrcpy\s+(\d+\.\d+\.\d+)/m);
  return match?.[1] ?? null;
}

/**
 * Resolves `scrcpy-server` (Apache-2.0) without committing binary jars:
 * 1. `SCRCPY_SERVER_PATH` override
 * 2. `<dataDir>/scrcpy-server-v<version>.jar`
 * 3. Version-matched system `scrcpy` share path (macOS / Linux / Windows)
 * 4. One-time atomic download from `Genymobile/scrcpy` releases (unless disabled)
 */
export async function isTrustedScrcpyJarFile(filePath: string, expectedSha256?: string): Promise<boolean> {
  const st = await stat(filePath).catch(() => null);
  if (!st || !st.isFile()) return false;
  if (process.platform !== "win32") {
    if ((st.mode & 0o022) !== 0) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) return false;
  }
  const bytes = await readFile(filePath).catch(() => null);
  return bytes !== null && isValidScrcpyJar(bytes, expectedSha256);
}

const SCRCPY_CANDIDATE_TIMEOUT_MS = 10_000;
const SCRCPY_TOTAL_TIMEOUT_MS = 25_000;

export function buildScrcpyDownloadCandidates(version: string, mirrorEnv?: string | null): string[] {
  const fileName = `scrcpy-server-v${version}`;
  const out = new Set<string>();
  for (const rawEntry of (mirrorEnv ?? "").split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.includes("{version}")) out.add(entry.replaceAll("{version}", version));
    else if (entry.endsWith(fileName) || entry.endsWith(".jar")) out.add(entry);
    else {
      const base = entry.replace(/\/+$/, "");
      out.add(base.includes("/releases/download") ? `${base}/v${version}/${fileName}` : `${base}/${fileName}`);
    }
  }
  out.add(`https://github.com/Genymobile/scrcpy/releases/download/v${version}/${fileName}`);
  return [...out];
}

export async function resolveScrcpyServer(opts: {
  dataDir: string;
  logger: PluginLogger;
  signal?: AbortSignal;
  scrcpyServerPath?: PathResolver;
}): Promise<ScrcpyServerInfo> {
  const version = process.env.SCRCPY_SERVER_VERSION?.trim() || DEFAULT_SCRCPY_SERVER_VERSION;
  const envSha256 = process.env.SCRCPY_SERVER_SHA256?.trim() || undefined;
  const expectedSha256 = envSha256 ?? (version === DEFAULT_SCRCPY_SERVER_VERSION ? DEFAULT_SCRCPY_SERVER_SHA256 : undefined);
  if (version !== DEFAULT_SCRCPY_SERVER_VERSION && !expectedSha256) {
    throw new OspPluginError({
      status: 500,
      errorCode: "SCRCPY_SERVER_SHA256_REQUIRED",
      message: `SCRCPY_SERVER_SHA256 is required when SCRCPY_SERVER_VERSION is overridden (${version}).`,
    });
  }
  const compatMajor = DEFAULT_SCRCPY_SERVER_VERSION.split(".")[0]!;
  const compatMinor = DEFAULT_SCRCPY_SERVER_VERSION.split(".").slice(0, 2).join(".");
  if (!version.startsWith(`${compatMajor}.`)) {
    throw new OspPluginError({ status: 500, errorCode: "SCRCPY_SERVER_VERSION_MISMATCH", message: `SCRCPY_SERVER_VERSION "${version}" is incompatible with ScrcpyOptions3_3_3 (expected ${compatMinor}.x).` });
  }
  if (!version.startsWith(`${compatMinor}.`)) {
    opts.logger.warn(`SCRCPY_SERVER_VERSION "${version}" differs from ScrcpyOptions3_3_3 (${compatMinor}.x); handshake or framing may fail.`);
  }
  const explicit = (await resolveOptionalPath(opts.scrcpyServerPath)) ?? process.env.SCRCPY_SERVER_PATH?.trim();
  if (explicit) {
    if (!(await fileExists(explicit))) {
      throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_NOT_FOUND", message: `scrcpy-server path does not exist: ${explicit}` });
    }
    const explicitBytes = await readFile(explicit).catch(() => null);
    if (!explicitBytes || !isValidScrcpyJar(explicitBytes, envSha256)) {
      throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_INVALID", message: `scrcpy-server path is not a valid jar: ${explicit}` });
    }
    return { path: explicit, version };
  }

  const cachedPath = path.join(opts.dataDir, `scrcpy-server-v${version}.jar`);
  if (await fileExists(cachedPath)) {
    const cachedBytes = await readFile(cachedPath).catch(() => null);
    if (cachedBytes && isValidScrcpyJar(cachedBytes, expectedSha256)) return { path: cachedPath, version };
    opts.logger.warn(`Removing invalid/corrupted cached scrcpy-server jar: ${cachedPath}`);
    await rm(cachedPath, { force: true }).catch(() => {});
  }

  const installedVersion = await detectSystemScrcpyVersion().catch(() => null);
  if (installedVersion && installedVersion.startsWith(`${version.split(".").slice(0, 2).join(".")}.`)) {
    const shareCandidates: string[] = [];
    if (process.platform === "darwin") {
      shareCandidates.push("/opt/homebrew/share/scrcpy/scrcpy-server", "/usr/local/share/scrcpy/scrcpy-server");
    } else if (process.platform === "win32") {
      const bin = await findBinaryOnPath("scrcpy");
      if (bin) shareCandidates.push(path.join(path.dirname(bin), "scrcpy-server"));
    } else {
      shareCandidates.push("/usr/share/scrcpy/scrcpy-server", "/usr/local/share/scrcpy/scrcpy-server");
    }
    const candidateSha = installedVersion === version ? expectedSha256 : envSha256;
    for (const candidate of shareCandidates) {
      if (!(await fileExists(candidate))) continue;
      if (await isTrustedScrcpyJarFile(candidate, candidateSha)) return { path: candidate, version: installedVersion };
      opts.logger.warn(`Skipping untrusted or invalid system scrcpy-server candidate: ${candidate}`);
    }
  }

  if (process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD === "0") {
    throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_NOT_FOUND", message: `scrcpy-server v${version} not found. Set SCRCPY_SERVER_PATH or run: npx @yume-chan/fetch-scrcpy-server ${version}` });
  }

  const existing = downloadInFlight.get(cachedPath);
  if (existing) return existing;

  const task = (async (): Promise<ScrcpyServerInfo> => {
    const candidates = buildScrcpyDownloadCandidates(version, process.env.ANYSCREENDIVE_SCRCPY_MIRROR_URL);
    const hint = `Set SCRCPY_SERVER_PATH, ANYSCREENDIVE_SCRCPY_MIRROR_URL, or HTTPS_PROXY; or run: npx @yume-chan/fetch-scrcpy-server ${version}`;
    const totalSig = AbortSignal.timeout(SCRCPY_TOTAL_TIMEOUT_MS);
    const outerSig = opts.signal ? AbortSignal.any([opts.signal, totalSig]) : totalSig;
    let bytes: Uint8Array | null = null;
    const failures: string[] = [];
    for (const url of candidates) {
      if (outerSig.aborted) break;
      opts.logger.info(`Downloading scrcpy-server v${version} (Apache-2.0) from ${url}`);
      const candSig = AbortSignal.any([outerSig, AbortSignal.timeout(SCRCPY_CANDIDATE_TIMEOUT_MS)]);
      try {
        bytes = await pRetry(
          async () => {
            const response = await fetch(url, { signal: candSig });
            if (!response.ok) {
              const err = new OspPluginError({
                status: 503,
                errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
                message: `HTTP ${response.status}`,
              });
              if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new AbortError(err);
              throw err;
            }
            const payload = new Uint8Array(await response.arrayBuffer());
            if (!isValidScrcpyJar(payload, expectedSha256)) {
              throw new AbortError(
                new OspPluginError({
                  status: 503,
                  errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
                  message: expectedSha256 ? "failed ZIP/SHA-256 verification" : "archive is invalid or unexpectedly small",
                }),
              );
            }
            return payload;
          },
          { retries: 1, minTimeout: 300, maxTimeout: 800, signal: candSig },
        );
        break;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const reason = candSig.aborted ? `timed out after ${Math.round(SCRCPY_CANDIDATE_TIMEOUT_MS / 1000)}s` : toErrorMessage(err);
        failures.push(`${url} (${reason})`);
        opts.logger.warn(`scrcpy-server download attempt failed from ${url}: ${reason}`);
      }
    }
    if (!bytes) {
      const detail = failures.length > 0 ? failures.join("; ") : totalSig.aborted ? `timed out after ${Math.round(SCRCPY_TOTAL_TIMEOUT_MS / 1000)}s` : "no reachable source";
      throw new OspPluginError({
        status: 503,
        errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
        message: `Failed to download scrcpy-server v${version} (${detail}). ${hint}`,
      });
    }
    await mkdir(opts.dataDir, { recursive: true });
    await writeFileAtomic(cachedPath, Buffer.from(bytes), { mode: 0o644 });
    return { path: cachedPath, version };
  })().finally(() => {
    downloadInFlight.delete(cachedPath);
  });

  downloadInFlight.set(cachedPath, task);
  return task;
}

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
  private readonly lifecycleQueue = new PQueue({ concurrency: 1 });
  private readonly inputQueue = new PQueue({ concurrency: 1 });
  private readonly packetListeners = new Set<PacketListener>();
  private readonly dimensionListeners = new Set<DimensionListener>();
  private readonly disconnectListeners = new Set<DisconnectListener>();

  private active: ActiveTransport | null = null;
  private disposingPromise: Promise<void> | null = null;
  private bootController: AbortController | null = null;
  private startPromise: Promise<void> | null = null;
  private readyWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
  private contact: TouchContactState = { phase: "idle", generation: 0 };
  private latestSession: OspVideoPacket | null = null;
  private latestConfig: OspVideoPacket | null = null;
  private latestKeyframe: OspVideoPacket | null = null;
  private hasDeltaSinceKeyframe = false;
  private consecutivePreFrameFailures = 0;
  private nextRetryAtMs = 0;
  private lastPreFrameError: string | null = null;
  private lastPreFrameErrorCode: string | null = null;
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

  get needsKeyframeForSync(): boolean {
    return this.hasDeltaSinceKeyframe;
  }

  getInitialSyncPackets(): OspVideoPacket[] {
    const out: OspVideoPacket[] = [];
    if (this.latestSession) out.push(this.latestSession);
    if (this.latestConfig) out.push(this.latestConfig);
    if (this.latestKeyframe && !this.hasDeltaSinceKeyframe) out.push(this.latestKeyframe);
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
        await this.dispatchSingleInput(ev, signal);
      }
    });
  }

  async sendRawAndroidKeycode(keycode: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.waitReady(READY_WAIT_TIMEOUT_MS, signal);
    await this.inputQueue.add(async () => {
      throwIfAborted(signal);
      await this.pressKeyCode(keycode, 0, 30, signal);
    });
  }

  async captureScreenshot(signal?: AbortSignal): Promise<{ mimeType: "image/png"; width: number; height: number; dataBase64: string; generation: number }> {
    throwIfAborted(signal);
    const res = await this.opts.adb.execBuffer(["-s", this.serial, "exec-out", "screencap", "-p"], {
      timeoutMs: OSP_TIMEOUTS_MS.SCREENSHOT,
      signal,
    });
    if (res.exitCode !== 0 || res.stdout.byteLength === 0) {
      throw new OspPluginError({
        status: 500,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: res.stderr.trim() || `screencap failed for ${this.serial}`,
      });
    }
    const dims = parsePngDimensions(res.stdout);
    return {
      mimeType: "image/png",
      width: dims?.width ?? this.width,
      height: dims?.height ?? this.height,
      dataBase64: Buffer.from(res.stdout).toString("base64"),
      generation: this.targetGeneration,
    };
  }

  private async boot(): Promise<void> {
    if (this.disposingPromise) await this.disposingPromise;
    if (this.disposed || this.isReady) return;
    this.normalizer.reset();
    this.latestSession = this.latestConfig = this.latestKeyframe = null;
    this.hasDeltaSinceKeyframe = false;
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
      if (targetInfo && !targetInfo.isReady) {
        throw new OspPluginError({
          status: 409,
          errorCode: CORE_ERROR_CODES.DEVICE_NOT_READY,
          message: targetInfo.statusHint ?? getAdbStateHint(targetInfo.state) ?? `Device ${this.serial} is ${targetInfo.state}.`,
        });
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

      const fwd = await this.opts.adb.execDevice(this.serial, ["forward", "tcp:0", `localabstract:scrcpy_${scid}`], {
        timeoutMs: 5_000,
        signal: combinedSignal,
      });
      if (fwd.exitCode !== 0) {
        throw new OspPluginError({ status: 500, errorCode: CORE_ERROR_CODES.INTERNAL_ERROR, message: fwd.stderr.trim() || "adb forward failed" });
      }
      const port = Number.parseInt(fwd.stdout.trim(), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new OspPluginError({ status: 500, errorCode: CORE_ERROR_CODES.INTERNAL_ERROR, message: `Invalid forwarded port: ${fwd.stdout.trim()}` });
      }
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
          controlSocket.resume();
          try {
            await waitSocketConnect(controlSocket, combinedSignal);
          } catch (err) {
            destroySocket(controlSocket);
            destroySocket(attempt.socket);
            throw err;
          }
          return { videoSocket: attempt.socket, controlSocket, initialBytes: attempt.remainder };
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
      handshake.controlSocket.on("close", onDisconnect);
      handshake.controlSocket.on("error", onDisconnect);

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
      if (!this.disposed && !(err instanceof OspPluginError && err.errorCode === CORE_ERROR_CODES.DEVICE_NOT_READY)) {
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

  private async teardownActive(): Promise<void> {
    const active = this.active;
    this.active = null;
    if (active && this.contact.phase === "down" && !active.controlSocket.destroyed && active.controlSocket.writable) {
      try {
        const pt = normalizePointerCoords(this.contact.x, this.contact.y, this.width || 1080, this.height || 2400);
        active.controlSocket.write(
          active.serializer.injectTouch({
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
        // Ignore teardown write failures.
      }
    }
    this.contact = { phase: "idle", generation: this.contact.generation + 1 };
    if (active) {
      await Promise.race([active.stack.disposeAsync().catch(() => {}), delay(STOP_TIMEOUT_MS, undefined, { ref: false })]);
    }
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
        this.hasDeltaSinceKeyframe = false;
      } else if (pkt.kind === "delta") {
        this.hasDeltaSinceKeyframe = true;
      }
      for (const listener of this.packetListeners) listener(pkt);
    }
  }

  private writeControl(bytes: Uint8Array, signal?: AbortSignal): void {
    throwIfAborted(signal);
    const active = this.active;
    if (!active || active.controlSocket.destroyed || !active.controlSocket.writable) {
      throw new OspPluginError({ status: 503, errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE, message: `scrcpy control socket is not connected for ${this.serial}` });
    }
    active.controlSocket.write(bytes);
  }

  private getSerializer(): ScrcpyControlMessageSerializer {
    const active = this.active;
    if (!active) {
      throw new OspPluginError({ status: 503, errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE, message: `scrcpy control channel unavailable for ${this.serial}` });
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
        this.contact = reduced.nextState;
        const coords = normalizePointerCoords(event.x, event.y, this.width || 1080, this.height || 2400);
        const pressed = event.action === "down" || event.action === "move";
        const btn = mapPointerButton(event.button);
        this.writeControl(
          this.getSerializer().injectTouch({ action: reduced.action, pointerId: BigInt(event.pointerId ?? 0), pointerX: coords.x, pointerY: coords.y, videoWidth: coords.videoWidth, videoHeight: coords.videoHeight, pressure: pressed ? 1 : 0, actionButton: btn, buttons: pressed ? btn : 0 }),
          signal,
        );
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
        if (isPrintableAscii(event.text)) {
          this.writeControl(this.getSerializer().injectText(event.text), signal);
          return;
        }
        const packet = this.getSerializer().setClipboard({ sequence: 0n, paste: true, content: event.text });
        this.writeControl(Array.isArray(packet) ? packet[0] : packet, signal);
        return;
      }
      case "key": {
        const mapped = mapW3cKeyToAndroid(event.key, event.modifiers);
        if (!mapped) return;
        const act = event.action ?? "press";
        if (act === "press") return void (await this.pressKeyCode(mapped.keyCode, mapped.metaState, 30, signal));
        this.writeControl(this.getSerializer().injectKeyCode({ action: androidKeyEventAction(act), keyCode: mapped.keyCode as never, repeat: 0, metaState: mapped.metaState as never }), signal);
        return;
      }
      case "system_key": {
        if (event.key === "home" && this.contact.phase === "down") {
          await this.dispatchSingleInput({ type: "pointer", action: "up", x: this.contact.x, y: this.contact.y }, signal);
        }
        await this.pressKeyCode(mapSystemKeyToAndroid(event.key), 0, 30, signal);
        return;
      }
      case "clipboard": {
        const packet = this.getSerializer().setClipboard({ sequence: 0n, paste: event.paste ?? false, content: event.text });
        this.writeControl(Array.isArray(packet) ? packet[0] : packet, signal);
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
    const steps = 4;
    for (let i = 1; i <= steps; i++) {
      await delay(16, undefined, { signal });
      if (this.contact.generation !== startGen + 1) return;
      const t = i / steps;
      await this.dispatchSingleInput({ type: "pointer", action: i === steps ? "up" : "move", x: nx1 + (nx2 - nx1) * t, y: ny1 + (ny2 - ny1) * t }, signal);
    }
  }
}
