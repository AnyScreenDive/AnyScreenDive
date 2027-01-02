import { randomBytes } from "node:crypto";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { CORE_ERROR_CODES, OspPluginError, type PluginLogger } from "@anyscreendive/protocol";
import { ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { execa, type ResultPromise } from "execa";
import pRetry, { AbortError } from "p-retry";
import { type AdbClient, type PathResolver, getAdbStateHint } from "./adb.ts";
import { toAbortError } from "./errors.ts";
import { buildScrcpyServerArgs, createScrcpyOptions, type ScrcpyQualityPreset } from "./framing.ts";
import { deviceOfflineError } from "./input.ts";
import { resolveScrcpyServer } from "./scrcpy-server.ts";
import { summarizeScrcpyFailure } from "./scrcpy-utils.ts";

export interface ActiveTransport {
  readonly stack: AsyncDisposableStack;
  readonly controller: AbortController;
  readonly videoSocket: net.Socket;
  readonly controlSocket: net.Socket;
  readonly serializer: ScrcpyControlMessageSerializer;
}

export interface ScrcpyHandshakeResult {
  readonly videoSocket: net.Socket;
  readonly controlSocket: net.Socket;
  readonly initialBytes: Uint8Array;
  readonly bufferControl: (chunk: Buffer) => void;
  readonly earlyControlChunks: Buffer[];
}

export interface LaunchedScrcpyTransport {
  readonly stack: AsyncDisposableStack;
  readonly handshake: ScrcpyHandshakeResult;
  readonly serializer: ScrcpyControlMessageSerializer;
  readonly serverProc: ResultPromise<{
    stdio: ["ignore", "pipe", "pipe"];
    windowsHide: true;
    reject: false;
    cancelSignal: AbortSignal;
  }>;
  readonly getServerOutputTail: () => string;
  readonly hasProcessExited: () => boolean;
  readonly markTransportDead: () => void;
  readonly markFirstVideoPacket: () => void;
}

export function generateScid(): string {
  // scrcpy v3 expects a positive 31-bit hex session ID.
  return (randomBytes(4).readUInt32BE(0) & 0x7fff_ffff).toString(16).padStart(8, "0");
}

export function destroySocket(socket: net.Socket): void {
  socket.removeAllListeners();
  socket.on("error", () => {});
  socket.destroy();
}

export function waitSocketConnect(socket: net.Socket, signal: AbortSignal, timeoutMs = 1_500): Promise<void> {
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

export function tryConnectVideoDummyByte(
  port: number,
  signal?: AbortSignal,
): Promise<{ socket: net.Socket; remainder: Uint8Array } | null> {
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

export async function connectScrcpySockets(
  port: number,
  serial: string,
  opts: {
    readonly signal: AbortSignal;
    readonly isStopped: () => boolean;
    readonly hasProcessExited: () => boolean;
    readonly getFailureDetail: () => string;
    readonly handshakeTimeoutMs: number;
  },
): Promise<ScrcpyHandshakeResult> {
  return pRetry(
    async () => {
      if (opts.isStopped() || opts.signal.aborted || opts.hasProcessExited()) {
        const detail = opts.getFailureDetail();
        throw new AbortError(`scrcpy-server exited before handshake on ${serial}${detail ? `: ${detail}` : ""}`);
      }
      const attempt = await tryConnectVideoDummyByte(port, opts.signal);
      if (!attempt) throw new Error(`scrcpy dummy byte not ready on ${serial}`);
      const controlSocket = net.createConnection({ host: "127.0.0.1", port });
      controlSocket.setNoDelay(true);
      controlSocket.on("error", () => {});
      const earlyControlChunks: Buffer[] = [];
      const bufferControl = (chunk: Buffer) => earlyControlChunks.push(chunk);
      controlSocket.on("data", bufferControl);
      try {
        await waitSocketConnect(controlSocket, opts.signal);
      } catch (err) {
        destroySocket(controlSocket);
        destroySocket(attempt.socket);
        throw err;
      }
      return {
        videoSocket: attempt.socket,
        controlSocket,
        initialBytes: attempt.remainder,
        bufferControl,
        earlyControlChunks,
      };
    },
    {
      retries: 100,
      factor: 1,
      minTimeout: 60,
      maxTimeout: 60,
      maxRetryTime: opts.handshakeTimeoutMs,
      signal: opts.signal,
    },
  );
}

/**
 * Verifies device readiness, pushes scrcpy-server, establishes TCP forward and
 * completes video/control socket handshake inside the caller's AsyncDisposableStack.
 */
export async function launchScrcpyTransport(opts: {
  readonly serial: string;
  readonly adb: AdbClient;
  readonly dataDir: string;
  readonly logger: PluginLogger;
  readonly quality: ScrcpyQualityPreset;
  readonly scrcpyServerPath?: PathResolver;
  readonly controller: AbortController;
  readonly stack: AsyncDisposableStack;
  readonly handshakeTimeoutMs: number;
  readonly isStopped: () => boolean;
  readonly setServerOutputTail: (tail: string) => void;
}): Promise<LaunchedScrcpyTransport> {
  const signal = opts.controller.signal;
  const discovered = await opts.adb.listDevices(signal).catch(() => null);
  const targetInfo = discovered?.find((d) => d.serial === opts.serial);
  if (discovered !== null && !targetInfo) {
    throw deviceOfflineError(opts.serial, `Android device ${opts.serial} is not connected (not listed by adb devices)`);
  }
  if (targetInfo && !targetInfo.isReady) {
    throw deviceOfflineError(
      opts.serial,
      targetInfo.statusHint ?? getAdbStateHint(targetInfo.state) ?? `Android device ${opts.serial} is ${targetInfo.state}.`,
    );
  }
  const server = await resolveScrcpyServer({
    dataDir: opts.dataDir,
    logger: opts.logger,
    signal,
    scrcpyServerPath: opts.scrcpyServerPath,
  });
  const adbPath = await opts.adb.requireAdbPath();
  const scid = generateScid();
  const remoteJar = `/data/local/tmp/anyscreendive-${scid}.jar`;
  const options = createScrcpyOptions(scid, opts.quality);
  const serializer = new ScrcpyControlMessageSerializer(options);

  const port = await opts.adb.forwardTcp(opts.serial, "tcp:0", `localabstract:scrcpy_${scid}`, {
    timeoutMs: 5_000,
    signal,
  });
  await opts.adb.trackForward(opts.serial, port);
  let forwardRemoved = false;
  const removeForward = async () => {
    if (forwardRemoved) return;
    forwardRemoved = true;
    await opts.adb.removeForward(opts.serial, port);
  };
  opts.stack.defer(removeForward);

  const push = await opts.adb.execDevice(opts.serial, ["push", server.path, remoteJar], {
    timeoutMs: 10_000,
    signal,
  });
  if (push.exitCode !== 0) {
    throw new OspPluginError({
      status: 500,
      errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
      message: push.stderr.trim() || "Failed to push scrcpy-server jar",
    });
  }
  let transportAlive = true;
  opts.stack.defer(async () => {
    if (!transportAlive || opts.isStopped()) return;
    await opts.adb.execDevice(opts.serial, ["shell", "rm", "-f", remoteJar], { timeoutMs: 1_500 }).catch(() => {});
  });

  let serverOutputTail = "";
  const serverProc = execa(adbPath, buildScrcpyServerArgs(opts.serial, remoteJar, server.version, options), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    reject: false,
    cancelSignal: signal,
  });
  const appendTail = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (text) {
      serverOutputTail = `${serverOutputTail}${text}`.slice(-2048);
      opts.setServerOutputTail(serverOutputTail);
    }
  };
  serverProc.stdout?.on("data", appendTail);
  serverProc.stderr?.on("data", appendTail);
  let procExited = false;
  let sawFirstVideoPacket = false;
  void serverProc.finally(() => {
    procExited = true;
    if (!opts.isStopped() && !sawFirstVideoPacket) {
      const detail = summarizeScrcpyFailure(serverOutputTail, "");
      if (detail) opts.logger.warn(`scrcpy-server exited before first frame on ${opts.serial}: ${detail}`);
    }
  });
  opts.stack.defer(async () => {
    if (!procExited) {
      serverProc.kill("SIGTERM");
      await Promise.race([serverProc.catch(() => {}), delay(800, undefined, { ref: false })]);
      if (!procExited) serverProc.kill("SIGKILL");
    }
  });

  const handshake = await connectScrcpySockets(port, opts.serial, {
    signal,
    isStopped: opts.isStopped,
    hasProcessExited: () => procExited,
    getFailureDetail: () => summarizeScrcpyFailure(serverOutputTail, ""),
    handshakeTimeoutMs: opts.handshakeTimeoutMs,
  });
  opts.stack.defer(() => destroySocket(handshake.videoSocket));
  opts.stack.defer(() => destroySocket(handshake.controlSocket));
  await removeForward();

  return {
    stack: opts.stack,
    handshake,
    serializer,
    serverProc,
    getServerOutputTail: () => serverOutputTail,
    hasProcessExited: () => procExited,
    markTransportDead: () => { transportAlive = false; },
    markFirstVideoPacket: () => { sawFirstVideoPacket = true; },
  };
}
