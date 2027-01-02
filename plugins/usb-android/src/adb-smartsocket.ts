import net from "node:net";
import { isAbortError, throwIfAborted, toAbortError, toErrorMessage } from "./errors.ts";

const DEFAULT_ADB_HOST = "127.0.0.1";
const DEFAULT_ADB_PORT = 5037;
const CONNECT_TIMEOUT_CAP_MS = 1_500;
const MAX_EXEC_BYTES = 8_192 * 8_192 * 4 + 16;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;

export interface AdbServerEndpoint { readonly host: string; readonly port: number; }
export type SmartHostResponseMode = "string" | "status" | "forward";
export interface SmartHostQueryOptions { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly responseMode?: SmartHostResponseMode; readonly host?: string; readonly port?: number; }
export interface SmartExecOptions { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly host?: string; readonly port?: number; readonly maxBytes?: number; }

export class AdbSmartSocketError extends Error {
  readonly kind: "connect" | "protocol" | "fail" | "timeout";
  constructor(kind: "connect" | "protocol" | "fail" | "timeout", message: string, options?: ErrorOptions) {
    super(message, options); this.name = "AdbSmartSocketError"; this.kind = kind;
  }
}

export function resolveAdbServerEndpoint(env: NodeJS.ProcessEnv = process.env): AdbServerEndpoint | null {
  const host = env.ANDROID_ADB_SERVER_HOST?.trim() || DEFAULT_ADB_HOST;
  const rawPort = env.ANDROID_ADB_SERVER_PORT?.trim();
  if (!rawPort) return { host, port: DEFAULT_ADB_PORT };
  if (!/^\d+$/.test(rawPort)) return null;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : null;
}

function resolveEndpoint(host?: string, port?: number): AdbServerEndpoint {
  const env = resolveAdbServerEndpoint(process.env);
  if (host !== undefined || port !== undefined) {
    return { host: host?.trim() || env?.host || DEFAULT_ADB_HOST, port: port ?? env?.port ?? DEFAULT_ADB_PORT };
  }
  if (!env) throw new AdbSmartSocketError("connect", "Invalid ANDROID_ADB_SERVER_PORT");
  return env;
}

class SmartChannel {
  private readonly socket: net.Socket;
  private readonly signal?: AbortSignal;
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private constructor(socket: net.Socket, signal?: AbortSignal) {
    this.socket = socket; this.signal = signal;
    signal?.addEventListener("abort", this.onAbort, { once: true });
    socket.on("data", this.onData).on("end", this.onEnd).on("close", this.onEnd).on("error", this.onError);
  }
  private readonly onAbort = () => this.fail(toAbortError(this.signal?.reason));
  private readonly onEnd = () => { this.ended = true; this.wake(); };
  private readonly onError = (err: Error) => this.fail(this.socket.connecting ? new AdbSmartSocketError("connect", err.message, { cause: err }) : err);
  private readonly onData = (chunk: Buffer) => {
    if (!chunk.byteLength) return;
    this.chunks.push(chunk); this.buffered += chunk.byteLength; this.wake();
  };
  private wake(): void { const fn = this.waiter; this.waiter = null; fn?.(); }
  private fail(err: Error): void { this.failure ??= err; this.ended = true; if (!this.socket.destroyed) this.socket.destroy(); this.wake(); }
  private armTimer(ms: number, kind: "connect" | "timeout", msg: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(new AdbSmartSocketError(kind, msg)), ms);
    this.timer.unref?.();
  }

  static async open(endpoint: AdbServerEndpoint, timeoutMs: number, signal?: AbortSignal): Promise<SmartChannel> {
    throwIfAborted(signal);
    const startedAt = Date.now();
    const socket = net.createConnection({ host: endpoint.host, port: endpoint.port }).setNoDelay(true);
    const ch = new SmartChannel(socket, signal);
    const connectMs = Math.min(timeoutMs, CONNECT_TIMEOUT_CAP_MS);
    ch.armTimer(connectMs, "connect", `ADB connect timed out after ${connectMs}ms (${endpoint.host}:${endpoint.port})`);
    try {
      await new Promise<void>((resolve, reject) => {
        const done = (err?: Error) => { socket.off("connect", onOk).off("error", onErr).off("close", onClose); err ? reject(err) : resolve(); };
        const onOk = () => done();
        const onErr = (err: Error) => done(new AdbSmartSocketError("connect", `ADB connect failed: ${err.message}`, { cause: err }));
        const onClose = () => done(ch.failure ?? new AdbSmartSocketError("connect", "ADB socket closed before connect"));
        socket.once("connect", onOk).once("error", onErr).once("close", onClose);
      });
      ch.armTimer(Math.max(1, timeoutMs - (Date.now() - startedAt)), "timeout", `ADB smartsocket timed out after ${timeoutMs}ms`);
      return ch;
    } catch (err) { ch.dispose(); throw err; }
  }

  send(command: string): void {
    if (this.failure) throw this.failure;
    const len = Buffer.byteLength(command, "utf8");
    if (len > 0xffff) throw new AdbSmartSocketError("protocol", `ADB command exceeds 65535 bytes (${len})`);
    const frame = Buffer.allocUnsafe(4 + len);
    frame.write(len.toString(16).padStart(4, "0"), 0, "ascii");
    frame.write(command, 4, "utf8");
    this.socket.write(frame);
  }

  async readExact(count: number, allowEmptyEof = false): Promise<Buffer | null> {
    while (this.buffered < count) {
      if (this.failure) throw this.failure;
      if (this.ended) {
        if (allowEmptyEof && this.buffered === 0) return null;
        throw new AdbSmartSocketError("protocol", `Unexpected EOF (wanted ${count}B, got ${this.buffered}B)`);
      }
      await new Promise<void>((resolve) => { this.waiter = resolve; });
    }
    const first = this.chunks[0]!;
    if (first.byteLength >= count) {
      this.buffered -= count;
      if (first.byteLength === count) return this.chunks.shift()!;
      this.chunks[0] = first.subarray(count);
      return first.subarray(0, count);
    }
    const out = Buffer.allocUnsafe(count);
    for (let offset = 0; offset < count; ) {
      const head = this.chunks[0]!;
      const take = Math.min(head.byteLength, count - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      if (take === head.byteLength) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.buffered -= count;
    return out;
  }

  async readUntilEof(maxBytes: number): Promise<Uint8Array> {
    while (!this.ended) {
      if (this.failure) throw this.failure;
      if (this.buffered > maxBytes) this.fail(new AdbSmartSocketError("protocol", `ADB stream exceeded ${maxBytes} bytes`));
      if (!this.ended) await new Promise<void>((resolve) => { this.waiter = resolve; });
    }
    if (this.failure) throw this.failure;
    if (this.buffered > maxBytes) throw new AdbSmartSocketError("protocol", `ADB stream exceeded ${maxBytes} bytes`);
    const out = this.chunks.length === 0 ? Buffer.alloc(0) : this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered);
    this.chunks.length = 0; this.buffered = 0;
    return out;
  }

  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.signal?.removeEventListener("abort", this.onAbort);
    this.socket.removeAllListeners().on("error", () => {});
    if (!this.socket.destroyed) this.socket.destroy();
    this.wake();
  }
}

const readFramed = async (ch: SmartChannel, hexBuf?: Buffer): Promise<string> => {
  const lenText = (hexBuf ?? (await ch.readExact(4))!).toString("ascii");
  if (!HEX4_RE.test(lenText)) throw new AdbSmartSocketError("protocol", `Invalid ADB length header: ${JSON.stringify(lenText)}`);
  return (await ch.readExact(Number.parseInt(lenText, 16)))!.toString("utf8");
};
const readStatus = async (ch: SmartChannel): Promise<void> => {
  const tag = (await ch.readExact(4))!.toString("ascii");
  if (tag === "OKAY") return;
  if (tag === "FAIL") throw new AdbSmartSocketError("fail", await readFramed(ch).catch(() => "ADB FAIL"));
  throw new AdbSmartSocketError("protocol", `Unexpected ADB status: ${JSON.stringify(tag)}`);
};
async function withChannel<T>(opts: { host?: string; port?: number; timeoutMs: number; signal?: AbortSignal }, fn: (ch: SmartChannel) => Promise<T>): Promise<T> {
  const endpoint = resolveEndpoint(opts.host, opts.port);
  const ch = await SmartChannel.open(endpoint, opts.timeoutMs, opts.signal);
  try { return await fn(ch); } catch (err) {
    if (err instanceof AdbSmartSocketError || isAbortError(err)) throw err;
    throw new AdbSmartSocketError("connect", `ADB smartsocket error (${endpoint.host}:${endpoint.port}): ${toErrorMessage(err)}`, { cause: err });
  } finally { ch.dispose(); }
}

export async function smartHostQuery(command: string, opts: SmartHostQueryOptions = {}): Promise<string> {
  const mode = opts.responseMode ?? "string";
  return withChannel({ host: opts.host, port: opts.port, timeoutMs: opts.timeoutMs ?? 4_000, signal: opts.signal }, async (ch) => {
    ch.send(command); await readStatus(ch);
    if (mode === "string") return readFramed(ch);
    const second = await ch.readExact(4, true);
    if (!second) return "";
    const tag = second.toString("ascii");
    if (tag === "FAIL") throw new AdbSmartSocketError("fail", await readFramed(ch).catch(() => "ADB FAIL"));
    if (mode === "status") {
      if (tag === "OKAY") return "";
      throw new AdbSmartSocketError("protocol", `Unexpected ADB status trailer: ${JSON.stringify(tag)}`);
    }
    if (tag === "OKAY") { const lenBuf = await ch.readExact(4, true); return lenBuf ? readFramed(ch, lenBuf) : ""; }
    if (HEX4_RE.test(tag)) return readFramed(ch, second);
    throw new AdbSmartSocketError("protocol", `Unexpected ADB forward response: ${JSON.stringify(tag)}`);
  });
}

export async function smartDeviceExecBuffer(serial: string, service: string, opts: SmartExecOptions = {}): Promise<Uint8Array> {
  return withChannel({ host: opts.host, port: opts.port, timeoutMs: opts.timeoutMs ?? 5_000, signal: opts.signal }, async (ch) => {
    ch.send(`host:transport:${serial}`); await readStatus(ch);
    ch.send(service); await readStatus(ch);
    return ch.readUntilEof(opts.maxBytes ?? MAX_EXEC_BYTES);
  });
}
