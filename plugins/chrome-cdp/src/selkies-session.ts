import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { abortableDelay } from "./cdp-targets.ts";
import { terminateChildTreeAsync, type ManagedSubprocess } from "./process-safety.ts";
import { ensureSelkiesBinary } from "./selkies-runtime.ts";

export interface SelkiesWaylandHandle {
  readonly port: number;
  readonly basePath: string;
  readonly xdgRuntimeDir: string;
  readonly waylandDisplay: string;
  readonly pid: number;
  readonly proc: ManagedSubprocess;
  resize(width: number, height: number): Promise<boolean>;
  stop(): Promise<void>;
}

/** Single-flight JPEG capture loop feeding OSP frames ONLY when non-control viewers demand them. */
export class SelkiesFramePump {
  private running = false;
  private capturing = false;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly intervalMs: number;
  private readonly capture: () => Promise<{ buf: Uint8Array; width: number; height: number } | null>;
  private readonly onSession: () => void;
  private readonly onFrame: (buf: Uint8Array, dims: { width: number; height: number }) => void;

  constructor(opts: {
    readonly intervalMs?: number;
    readonly capture: () => Promise<{ buf: Uint8Array; width: number; height: number } | null>;
    readonly onSession: () => void;
    readonly onFrame: (buf: Uint8Array, dims: { width: number; height: number }) => void;
  }) {
    this.intervalMs = Math.max(80, opts.intervalMs ?? 220);
    this.capture = opts.capture;
    this.onSession = opts.onSession;
    this.onFrame = opts.onFrame;
  }

  get isRunning(): boolean { return this.running; }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.onSession();
    void this.tick();
  }

  triggerNow(): void {
    if (!this.running) return;
    if (this.capturing) {
      this.dirty = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    void this.tick();
  }

  stop(): void {
    this.running = false;
    this.dirty = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (!this.running || this.capturing) return;
    this.capturing = true;
    this.dirty = false;
    try {
      const frame = await this.capture();
      if (this.running && frame) this.onFrame(frame.buf, { width: frame.width, height: frame.height });
    } catch {
      // Transient CDP screenshot errors retry on the next interval.
    } finally {
      this.capturing = false;
      if (this.running) {
        if (this.dirty) {
          this.dirty = false;
          void this.tick();
        } else {
          this.timer = setTimeout(() => {
            this.timer = null;
            void this.tick();
          }, this.intervalMs);
          this.timer.unref?.();
        }
      }
    }
  }
}

async function runSelkiesResize(
  binaryPath: string | undefined,
  xdgRuntimeDir: string,
  waylandDisplay: string,
  width: number,
  height: number,
): Promise<boolean> {
  if (!binaryPath) return false;
  const res = await execa(binaryPath, ["resize", `${Math.round(width)}x${Math.round(height)}`], {
    env: { ...buildSelkiesEnv(xdgRuntimeDir), WAYLAND_DISPLAY: waylandDisplay },
    reject: false,
    timeout: 4_000,
  });
  return res.exitCode === 0 && res.stdout.trim() !== "None";
}

export function buildSelkiesBasePath(deviceId: string): string {
  return `/stream/selkies/${encodeURIComponent(deviceId)}`;
}

/**
 * Unix domain socket paths on Linux are capped at 107 bytes (SUN_LEN).
 * Prefer `<userDataDir>/.selkies-xdg` when short, falling back to `os.tmpdir()`.
 */
export function resolveSelkiesXdgRuntimeDir(userDataDir: string, deviceId: string, socketIndex = 1): string {
  const preferred = path.join(userDataDir, ".selkies-xdg");
  if (Buffer.byteLength(path.join(preferred, `wayland-${socketIndex}`), "utf8") <= 100) {
    return preferred;
  }
  const tag = createHash("sha256").update(`${deviceId}:${userDataDir}`).digest("hex").slice(0, 10);
  return path.join(os.tmpdir(), `asd-sk-${tag}`);
}

export function buildSelkiesLaunchArgs(opts: {
  readonly port: number;
  readonly basePath: string;
  readonly width?: number;
  readonly height?: number;
  readonly socketIndex?: number;
}): string[] {
  const socketIndex = opts.socketIndex ?? 1;
  return [
    "--wayland",
    "--wm=false",
    `--wayland-socket-index=${socketIndex}`,
    "--addr=127.0.0.1",
    `--port=${opts.port}`,
    `--subfolder=${opts.basePath}`,
    "--enable-basic-auth=false",
    "--frame-ancestors='self'",
    "--ui-show-sidebar=false",
    "--ui-show-logo=false",
    "--ui-show-core-buttons=false",
    "--ui-show-connection-indicator=false",
    "--enable-resize=true",
    "--use-css-scaling=true",
    "--scaling-dpi=96",
    "--enable-cursors=true",
    "--use-browser-cursors=true",
    "--cursor-size=48",
    "--mac-cmd-as-ctrl=true",
    "--mac-ctrl-click-as-right-click=true",
    "--enable-clipboard=true",
    "--clipboard-seamless=true",
    "--enable-binary-clipboard=true",
    "--audio-enabled=false",
    "--gamepad-enabled=false",
    "--webcam-enabled=false",
    "--printing-enabled=false",
    "--framerate=60,8-60",
    "--encoder=h264enc",
    "--rate-control-mode=crf",
    "--video-fullcolor=true",
    "--video-crf=18,5-50",
    "--use-paint-over-quality=true",
    "--video-paintover-crf=10,5-50",
    "--video-lossless-still=true",
  ];
}

export function buildSelkiesEnv(xdgRuntimeDir: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    XDG_RUNTIME_DIR: xdgRuntimeDir,
    XCURSOR_THEME: "Adwaita",
    XCURSOR_SIZE: "48",
  };
}

export function createReattachedSelkiesHandle(opts: {
  readonly deviceId: string;
  readonly port: number;
  readonly pid?: number;
  readonly xdgRuntimeDir: string;
  readonly waylandDisplay?: string;
  readonly binaryPath?: string;
}): SelkiesWaylandHandle {
  const pid = opts.pid ?? 0;
  const waylandDisplay = opts.waylandDisplay ?? "wayland-1";
  return {
    port: opts.port,
    basePath: buildSelkiesBasePath(opts.deviceId),
    xdgRuntimeDir: opts.xdgRuntimeDir,
    waylandDisplay,
    pid,
    proc: { pid, exitCode: null, signalCode: null, kill: () => false },
    resize: (w, h) => runSelkiesResize(opts.binaryPath, opts.xdgRuntimeDir, waylandDisplay, w, h),
    stop: async () => {
      if (pid > 1) {
        try { process.kill(pid, "SIGTERM"); } catch {}
        await abortableDelay(300);
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
      await fs.rm(opts.xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      server.close((err) => {
        if (err || port <= 0) reject(err ?? new Error("Failed to allocate loopback port"));
        else resolve(port);
      });
    });
  });
}

async function probeSelkiesHttp(port: number, basePath: string): Promise<boolean> {
  const url = `http://127.0.0.1:${port}${basePath}/`;
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1_000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function tryStartSelkiesWayland(opts: {
  readonly pluginDataDir: string;
  readonly deviceId: string;
  readonly userDataDir: string;
  readonly width: number;
  readonly height: number;
  readonly logger: { info(msg: string): void; warn(msg: string): void };
  readonly signal?: AbortSignal;
}): Promise<SelkiesWaylandHandle | null> {
  try {
    const binPath = await ensureSelkiesBinary({
      dataDir: opts.pluginDataDir,
      logger: opts.logger,
      signal: opts.signal,
    });
    if (!binPath) return null;
    return await spawnSelkiesWayland({
      binaryPath: binPath,
      deviceId: opts.deviceId,
      userDataDir: opts.userDataDir,
      width: opts.width,
      height: opts.height,
      logger: opts.logger,
      signal: opts.signal,
    });
  } catch (err) {
    opts.logger.warn(`Selkies unavailable for ${opts.deviceId}, falling back to CDP screencast: ${String(err)}`);
    return null;
  }
}

export async function spawnSelkiesWayland(opts: {
  readonly binaryPath: string;
  readonly deviceId: string;
  readonly userDataDir: string;
  readonly width?: number;
  readonly height?: number;
  readonly logger: { info(msg: string): void; warn(msg: string): void };
  readonly socketIndex?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<SelkiesWaylandHandle> {
  const socketIndex = opts.socketIndex ?? 1;
  const basePath = buildSelkiesBasePath(opts.deviceId);
  const xdgRuntimeDir = resolveSelkiesXdgRuntimeDir(opts.userDataDir, opts.deviceId, socketIndex);
  const waylandDisplay = `wayland-${socketIndex}`;
  const waylandSocket = path.join(xdgRuntimeDir, waylandDisplay);
  await fs.rm(xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  await fs.chmod(xdgRuntimeDir, 0o700).catch(() => {});

  const port = await allocateLoopbackPort();
  const args = buildSelkiesLaunchArgs({ port, basePath, width: opts.width, height: opts.height, socketIndex });
  const proc = execa(opts.binaryPath, args, {
    env: buildSelkiesEnv(xdgRuntimeDir),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    reject: false,
    buffer: false,
    cleanup: false,
  });
  let logTail = "";
  proc.stdout?.on("data", (chunk: Buffer) => {
    logTail = `${logTail}${chunk.toString("utf8")}`.slice(-600);
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    logTail = `${logTail}${chunk.toString("utf8")}`.slice(-600);
  });
  let exited = false;
  void proc.then(() => { exited = true; }, () => { exited = true; });

  const stop = async () => {
    await terminateChildTreeAsync(proc, "linux", 2_000).catch(() => {});
    await fs.rm(xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
  };

  const deadline = Date.now() + Math.max(5_000, opts.timeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      await stop();
      throw new Error("Selkies launch aborted");
    }
    if (exited) {
      await fs.rm(xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Selkies exited prematurely: ${logTail.trim() || "no output"}`);
    }
    if (existsSync(waylandSocket) && (await probeSelkiesHttp(port, basePath))) {
      const initW = Math.max(640, Math.round(opts.width ?? 1920));
      const initH = Math.max(360, Math.round(opts.height ?? 1080));
      if (initW !== 1920 || initH !== 1080) {
        const ok = await runSelkiesResize(opts.binaryPath, xdgRuntimeDir, waylandDisplay, initW, initH).catch(() => false);
        if (!ok) opts.logger.warn(`Initial Selkies resize ${initW}x${initH} returned non-zero for ${opts.deviceId}`);
      }
      opts.logger.info(`Started Selkies Wayland for ${opts.deviceId} on 127.0.0.1:${port}${basePath}/ (${waylandDisplay}, ${initW}x${initH})`);
      return {
        port,
        basePath,
        xdgRuntimeDir,
        waylandDisplay,
        pid: proc.pid ?? 0,
        proc,
        resize: (w, h) => runSelkiesResize(opts.binaryPath, xdgRuntimeDir, waylandDisplay, w, h),
        stop,
      };
    }
    await abortableDelay(100, opts.signal);
  }
  await stop();
  throw new Error(`Timed out waiting for Selkies Wayland (${waylandSocket}): ${logTail.trim() || "no output"}`);
}
