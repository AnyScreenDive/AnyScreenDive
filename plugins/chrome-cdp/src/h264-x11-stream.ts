import { existsSync } from "node:fs";
import {
  encodeFramePacket,
  encodeSessionPacket,
  parseH264SpsDimensions,
  splitAnnexBNalus,
} from "@anyscreendive/protocol";
import { execa } from "execa";
import { abortableDelay } from "./cdp-targets.ts";
import { isChildAlive, terminateChildTreeAsync, type ManagedSubprocess } from "./process-safety.ts";

export type ChromeStreamBackend = "x11-h264" | "screencast";

export interface XvfbHandle {
  readonly display: number;
  readonly width: number;
  readonly height: number;
  readonly pid: number;
  readonly proc: ManagedSubprocess;
}

const START_CODE_4 = new Uint8Array([0, 0, 0, 1]);
const X11_DISPLAY_MIN = 100;
const X11_DISPLAY_MAX = 250;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function joinAnnexBNalus(nalus: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const n of nalus) total += START_CODE_4.byteLength + n.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const n of nalus) {
    out.set(START_CODE_4, offset);
    out.set(n, offset + START_CODE_4.byteLength);
    offset += START_CODE_4.byteLength + n.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function findLastStartCodeOffset(buf: Uint8Array): number {
  for (let i = buf.byteLength - 4; i >= 0; i -= 1) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) return i;
    if (buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) return i + 1;
  }
  if (buf.byteLength >= 3 && buf[0] === 0 && buf[1] === 0 && buf[2] === 1) return 0;
  return -1;
}

export function normalizeEvenSize(width: number, height: number): { readonly width: number; readonly height: number } {
  return {
    width: Math.max(2, Math.floor(width / 2) * 2),
    height: Math.max(2, Math.floor(height / 2) * 2),
  };
}

/**
 * Pure incremental Annex-B H.264 access-unit assembler for `ffmpeg -f h264` streams
 * encoded with `aud=1:repeat-headers=1:sliced-threads=1` and zero B-frames.
 * Emits OSP v1 packets (`0x80` Session, `0x40` Config, `0x20` Keyframe, `0x00` Delta).
 */
export class AnnexBFrameAssembler {
  private pending: Uint8Array = new Uint8Array(0);
  private currentAuNalus: Uint8Array[] = [];
  private currentAuHasVcl = false;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private knownWidth = 0;
  private knownHeight = 0;
  private latestConfigPayload: Uint8Array | null = null;
  private latestConfigPacket: Uint8Array | null = null;
  private latestKeyframePacket: Uint8Array | null = null;
  private pendingClientResize = false;

  get width(): number { return this.knownWidth; }
  get height(): number { return this.knownHeight; }
  get configPacket(): Uint8Array | null { return this.latestConfigPacket; }
  get keyframePacket(): Uint8Array | null { return this.latestKeyframePacket; }

  markClientResize(): void {
    this.pendingClientResize = true;
    this.latestKeyframePacket = null;
  }

  reset(clearDimensions = false): void {
    this.pending = new Uint8Array(0);
    this.currentAuNalus = [];
    this.currentAuHasVcl = false;
    this.sps = null;
    this.pps = null;
    this.latestConfigPayload = null;
    this.latestConfigPacket = null;
    this.latestKeyframePacket = null;
    if (clearDimensions) {
      this.knownWidth = 0;
      this.knownHeight = 0;
      this.pendingClientResize = false;
    }
  }

  append(chunk: Uint8Array, ptsUs: number): Uint8Array[] {
    if (chunk.byteLength === 0) return [];
    const buf = concatBytes(this.pending, chunk);
    const lastSc = findLastStartCodeOffset(buf);
    if (lastSc < 0) {
      this.pending = buf;
      return [];
    }
    const completePrefix = lastSc > 0 ? buf.subarray(0, lastSc) : new Uint8Array(0);
    this.pending = buf.slice(lastSc);
    if (completePrefix.byteLength === 0) return [];
    const out: Uint8Array[] = [];
    for (const nalu of splitAnnexBNalus(completePrefix)) {
      if (nalu.byteLength === 0) continue;
      this.pushNalu(nalu, ptsUs, out);
    }
    return out;
  }

  flush(ptsUs: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (this.pending.byteLength > 0) {
      for (const nalu of splitAnnexBNalus(this.pending)) {
        if (nalu.byteLength > 0) this.pushNalu(nalu, ptsUs, out);
      }
      this.pending = new Uint8Array(0);
    }
    this.emitAccessUnit(ptsUs, out);
    return out;
  }

  private pushNalu(nalu: Uint8Array, ptsUs: number, out: Uint8Array[]): void {
    const nalType = nalu[0]! & 0x1f;
    if (nalType === 9) {
      if (this.currentAuHasVcl) this.emitAccessUnit(ptsUs, out);
      return;
    }
    if (nalType === 7) {
      this.sps = nalu.slice();
      return;
    }
    if (nalType === 8) {
      this.pps = nalu.slice();
      return;
    }
    if (nalType === 1 || nalType === 5) {
      this.currentAuHasVcl = true;
    }
    this.currentAuNalus.push(nalu);
  }

  private emitAccessUnit(ptsUs: number, out: Uint8Array[]): void {
    const nalus = this.currentAuNalus;
    const hasVcl = this.currentAuHasVcl;
    this.currentAuNalus = [];
    this.currentAuHasVcl = false;
    if (!hasVcl || nalus.length === 0) return;

    const isKeyframe = nalus.some((n) => (n[0]! & 0x1f) === 5);
    if (this.sps && this.pps) {
      const cfgPayload = joinAnnexBNalus([this.sps, this.pps]);
      const dims = parseH264SpsDimensions(cfgPayload);
      const dimsChanged = Boolean(dims && (dims.width !== this.knownWidth || dims.height !== this.knownHeight));
      if (dims && (dimsChanged || this.pendingClientResize)) {
        this.knownWidth = dims.width;
        this.knownHeight = dims.height;
        out.push(encodeSessionPacket(dims.width, dims.height, this.pendingClientResize));
        this.pendingClientResize = false;
      }
      if (!bytesEqual(this.latestConfigPayload, cfgPayload) || dimsChanged) {
        this.latestConfigPayload = cfgPayload;
        const cfgPkt = encodeFramePacket("config", ptsUs, cfgPayload);
        this.latestConfigPacket = cfgPkt;
        out.push(cfgPkt);
      }
    }

    const body = joinAnnexBNalus(nalus);
    const framePkt = encodeFramePacket(isKeyframe ? "keyframe" : "delta", ptsUs, body);
    if (isKeyframe) this.latestKeyframePacket = framePkt;
    out.push(framePkt);
  }
}

let cachedAutoSupport: boolean | null = null;

async function commandExists(bin: string): Promise<boolean> {
  const res = await execa("which", [bin], { reject: false, timeout: 2_000 });
  return res.exitCode === 0 && res.stdout.trim().length > 0;
}

export async function probeX11H264Support(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const override = env.ANYSCREENDIVE_CHROME_STREAM_BACKEND?.trim().toLowerCase();
  if (override === "screencast") return false;
  if (override === "x11-h264") return platform === "linux";
  if (platform !== "linux") return false;
  if (env === process.env && cachedAutoSupport !== null) return cachedAutoSupport;
  const ok =
    (await commandExists("Xvfb")) &&
    (await commandExists("ffmpeg")) &&
    (await execa("ffmpeg", ["-hide_banner", "-encoders"], { reject: false, timeout: 3_000 }).then(
      (r) => r.exitCode === 0 && /\blibx264\b/.test(r.stdout),
      () => false,
    ));
  if (env === process.env) cachedAutoSupport = ok;
  return ok;
}

export function allocateFreeX11Display(): number {
  for (let d = X11_DISPLAY_MIN; d <= X11_DISPLAY_MAX; d += 1) {
    if (!existsSync(`/tmp/.X11-unix/X${d}`) && !existsSync(`/tmp/.X${d}-lock`)) return d;
  }
  throw new Error("No free X11 display available for Xvfb");
}

export function computeXvfbScreenSize(viewportWidth: number, viewportHeight: number): { width: number; height: number } {
  return normalizeEvenSize(viewportWidth, viewportHeight);
}

export async function spawnXvfb(
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<XvfbHandle> {
  const screen = computeXvfbScreenSize(width, height);
  const display = allocateFreeX11Display();
  const proc = execa(
    "Xvfb",
    [`:${display}`, "-screen", "0", `${screen.width}x${screen.height}x24`, "-nolisten", "tcp", "-ac"],
    { stdio: "ignore", detached: true, reject: false, cleanup: false },
  );
  const socketPath = `/tmp/.X11-unix/X${display}`;
  const deadline = Date.now() + 4_000;
  let exited = false;
  void proc.then(() => { exited = true; }, () => { exited = true; });
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await terminateChildTreeAsync(proc, "linux", 1_000);
      throw new Error("Xvfb launch aborted");
    }
    if (exited) throw new Error(`Xvfb :${display} exited prematurely`);
    if (existsSync(socketPath)) {
      return { display, width: screen.width, height: screen.height, pid: proc.pid ?? 0, proc };
    }
    await abortableDelay(50, signal);
  }
  await terminateChildTreeAsync(proc, "linux", 1_000);
  throw new Error(`Timed out waiting for Xvfb socket ${socketPath}`);
}

export function buildFfmpegX11H264Args(opts: {
  display: number;
  width: number;
  height: number;
  offsetY?: number;
  fps?: number;
  crf?: number;
  maxRateMbps?: number;
  threads?: number;
}): string[] {
  const size = normalizeEvenSize(opts.width, opts.height);
  const offsetY = Math.max(0, Math.round(opts.offsetY ?? 0));
  const fps = Math.max(15, Math.min(60, Math.round(opts.fps ?? 60)));
  const crf = Math.max(16, Math.min(35, Math.round(opts.crf ?? 23)));
  const maxRate = Math.max(2, Math.min(20, Math.round(opts.maxRateMbps ?? 8)));
  const threads = Math.max(1, Math.min(4, Math.round(opts.threads ?? 4)));
  return [
    "-loglevel", "error",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    "-f", "x11grab",
    "-draw_mouse", "0",
    "-framerate", String(fps),
    "-video_size", `${size.width}x${size.height}`,
    "-i", `:${opts.display}.0+0,${offsetY}`,
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-profile:v", "baseline",
    "-level", "4.2",
    "-pix_fmt", "yuv420p",
    "-bf", "0",
    "-g", String(fps),
    "-crf", String(crf),
    "-maxrate", `${maxRate}M`,
    "-bufsize", `${Math.max(1, Math.round(maxRate / 2))}M`,
    "-threads", String(threads),
    "-x264-params", "repeat-headers=1:sliced-threads=1:aud=1",
    "-flush_packets", "1",
    "-f", "h264",
    "pipe:1",
  ];
}

export interface X11H264CaptureCallbacks {
  readonly onPacket: (packet: Uint8Array) => void;
  readonly onExit?: (reason: string) => void;
  readonly logger: { warn(msg: string): void };
}

export class X11H264Capture {
  private readonly assembler = new AnnexBFrameAssembler();
  private readonly callbacks: X11H264CaptureCallbacks;
  private proc: ManagedSubprocess | null = null;
  private runId = 0;
  private startedAtNs = 0n;
  private display = 0;
  private activeWidth = 0;
  private activeHeight = 0;

  constructor(callbacks: X11H264CaptureCallbacks) {
    this.callbacks = callbacks;
  }

  get isRunning(): boolean {
    return this.proc !== null && isChildAlive(this.proc, "linux");
  }

  get cachedReplayPackets(): Uint8Array[] {
    const pkts: Uint8Array[] = [];
    if (this.assembler.width > 0 && this.assembler.height > 0) {
      pkts.push(encodeSessionPacket(this.assembler.width, this.assembler.height, false));
    }
    if (this.assembler.configPacket) pkts.push(this.assembler.configPacket);
    if (this.assembler.keyframePacket) pkts.push(this.assembler.keyframePacket);
    return pkts;
  }

  async start(display: number, width: number, height: number, isClientResize = false, offsetY = 0): Promise<void> {
    const size = normalizeEvenSize(width, height);
    if (this.isRunning && this.display === display && this.activeWidth === size.width && this.activeHeight === size.height) {
      return;
    }
    if (this.proc) await this.stop();
    const myRunId = ++this.runId;
    this.display = display;
    this.activeWidth = size.width;
    this.activeHeight = size.height;
    this.assembler.reset(!isClientResize);
    if (isClientResize) this.assembler.markClientResize();
    this.startedAtNs = process.hrtime.bigint();

    const proc = execa("ffmpeg", buildFfmpegX11H264Args({ display, width: size.width, height: size.height, offsetY }), {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      reject: false,
      buffer: false,
      cleanup: false,
    });
    this.proc = proc;
    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-512);
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (this.runId !== myRunId) return;
      const ptsUs = Number((process.hrtime.bigint() - this.startedAtNs) / 1000n);
      for (const pkt of this.assembler.append(chunk, ptsUs)) {
        this.callbacks.onPacket(pkt);
      }
    });
    void proc.then((res) => {
      if (this.runId !== myRunId) return;
      this.proc = null;
      const reason = stderrTail.trim() || `ffmpeg exited (code=${String(res.exitCode)}, signal=${String(res.signal)})`;
      if (res.exitCode !== 0 && !res.signal) {
        this.callbacks.logger.warn(`x11-h264 capture stopped: ${reason}`);
        this.callbacks.onExit?.(reason);
      }
    });
  }

  async stop(): Promise<void> {
    this.runId += 1;
    const proc = this.proc;
    this.proc = null;
    if (proc) await terminateChildTreeAsync(proc, "linux", 1_000);
  }
}
