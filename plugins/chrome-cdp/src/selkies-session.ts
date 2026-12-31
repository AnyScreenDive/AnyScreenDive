import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { abortableDelay } from "./cdp-targets.ts";
import { clampViewportSize } from "./input-map.ts";
import {
  hasExactSelkiesSubfolderArg,
  killVerifiedProcess,
  listSystemProcesses,
  stripSensitiveEnv,
  terminateChildTreeAsync,
  type ManagedSubprocess,
} from "./process-safety.ts";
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
  private readonly capture: () => Promise<{ buf: Uint8Array; width: number; height: number; generation?: number } | null>;
  private readonly onSession: () => void;
  private readonly onFrame: (buf: Uint8Array, dims: { width: number; height: number; generation?: number }) => void;

  constructor(opts: {
    readonly intervalMs?: number;
    readonly capture: () => Promise<{ buf: Uint8Array; width: number; height: number; generation?: number } | null>;
    readonly onSession: () => void;
    readonly onFrame: (buf: Uint8Array, dims: { width: number; height: number; generation?: number }) => void;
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
      if (this.running && frame) {
        this.onFrame(frame.buf, {
          width: frame.width,
          height: frame.height,
          ...(frame.generation !== undefined ? { generation: frame.generation } : {}),
        });
      }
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

export async function runSelkiesResize(
  binaryPath: string | undefined,
  xdgRuntimeDir: string,
  waylandDisplay: string,
  width: number,
  height: number,
): Promise<boolean> {
  if (!binaryPath) return false;
  const res = await execa(binaryPath, ["resize", `${Math.round(width)}x${Math.round(height)}`], {
    env: { ...buildSelkiesEnv(xdgRuntimeDir), WAYLAND_DISPLAY: waylandDisplay },
    extendEnv: false,
    reject: false,
    timeout: 4_000,
  });
  return res.exitCode === 0 && res.stdout.trim() !== "None";
}

export async function runSelkiesResizeWithRetry(
  resizeFn: () => Promise<boolean>,
  opts: { readonly retryWindowMs?: number; readonly backoffMs?: number; readonly signal?: AbortSignal } = {},
): Promise<boolean> {
  const retryWindowMs = Math.max(0, opts.retryWindowMs ?? 4_000);
  const backoffMs = Math.max(20, opts.backoffMs ?? 200);
  const deadline = Date.now() + retryWindowMs;
  while (true) {
    if (opts.signal?.aborted) return false;
    const ok = await resizeFn().catch(() => false);
    if (ok) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || opts.signal?.aborted) return false;
    await abortableDelay(Math.min(backoffMs, remaining), opts.signal);
  }
}

export function buildSelkiesBasePath(deviceId: string): string {
  return `/stream/live/chrome-cdp/${encodeURIComponent(deviceId)}`;
}

/**
 * Self-contained `<head>` bridge injected into Selkies' HTML by the live-view proxy.
 * Keeps Selkies-specific `localStorage` keys (`Ve()`) and `setManualResolution`
 * encapsulated inside `plugins/chrome-cdp` so Core and Workbench stay 100% vendor-neutral.
 */
export function buildSelkiesBridgeHeadScript(width: number, height: number): string {
  const evenW = Math.max(2, Math.round((Number.isFinite(width) ? width : 1920) / 2) * 2);
  const evenH = Math.max(2, Math.round((Number.isFinite(height) ? height : 1080) / 2) * 2);
  return `<script>(function(){var w=${evenW},h=${evenH};function seed(sw,sh){try{var p=(location.origin+location.pathname).replace(/[^a-zA-Z0-9._-]/g,"_");localStorage.setItem(p+"_manual_resolution","true");localStorage.setItem(p+"_manual_width",String(sw));localStorage.setItem(p+"_manual_height",String(sh));}catch(e){}}seed(w,h);window.addEventListener("message",function(ev){if(ev.origin!==location.origin||!ev.data||ev.data.type!=="osp:live-view-resize")return;var nw=Math.max(2,Math.round(Number(ev.data.width)/2)*2);var nh=Math.max(2,Math.round(Number(ev.data.height)/2)*2);if(!Number.isFinite(nw)||!Number.isFinite(nh))return;seed(nw,nh);window.postMessage({type:"setManualResolution",width:nw,height:nh},location.origin);});})();</script>`;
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
  const fallback = path.join(os.tmpdir(), `asd-sk-${tag}`);
  if (Buffer.byteLength(path.join(fallback, `wayland-${socketIndex}`), "utf8") <= 107) {
    return fallback;
  }
  const shortTmp = path.join("/tmp", `asd-sk-${tag}`);
  if (Buffer.byteLength(path.join(shortTmp, `wayland-${socketIndex}`), "utf8") <= 107) {
    return shortTmp;
  }
  throw new Error(`Selkies XDG_RUNTIME_DIR socket path exceeds 107-byte SUN_LEN limit (${deviceId})`);
}

export async function isOwnedNonSymlinkDir(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) return false;
    return true;
  } catch {
    return false;
  }
}

async function prepareSelkiesXdgRuntimeDir(xdgRuntimeDir: string): Promise<void> {
  try {
    const st = await fs.lstat(xdgRuntimeDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to use non-directory or symlink XDG_RUNTIME_DIR: ${xdgRuntimeDir}`);
    }
    if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) {
      throw new Error(`Refusing to use XDG_RUNTIME_DIR owned by another user: ${xdgRuntimeDir}`);
    }
    await fs.rm(xdgRuntimeDir, { recursive: true, force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  await fs.mkdir(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  await fs.chmod(xdgRuntimeDir, 0o700);
  if (!(await isOwnedNonSymlinkDir(xdgRuntimeDir))) {
    throw new Error(`Selkies XDG_RUNTIME_DIR validation failed: ${xdgRuntimeDir}`);
  }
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
    ...stripSensitiveEnv(baseEnv),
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
        const procs = await listSystemProcesses("linux");
        const row = procs?.find((r) => r.pid === pid);
        if (row && row.command.includes("selkies") && hasExactSelkiesSubfolderArg(row.command, opts.deviceId, { allowLegacy: true })) {
          await killVerifiedProcess(row, "linux");
        }
      }
      if (await isOwnedNonSymlinkDir(opts.xdgRuntimeDir)) {
        await fs.rm(opts.xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
      }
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

export async function probeSelkiesHttp(port: number, basePath: string): Promise<boolean> {
  const url = `http://127.0.0.1:${port}${basePath}/`;
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1_000) });
    await res.body?.cancel().catch(() => {});
    return res.status < 400;
  } catch {
    return false;
  }
}

function raceCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(new Error("Selkies launch aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(new Error("Selkies launch aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener("abort", onAbort); resolve(val); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export async function tryStartSelkiesWayland(opts: {
  readonly pluginDataDir: string;
  readonly deviceId: string;
  readonly userDataDir: string;
  readonly width: number;
  readonly height: number;
  readonly logger: { info(msg: string): void; warn(msg: string): void; error?(msg: string): void };
  readonly signal?: AbortSignal;
}): Promise<SelkiesWaylandHandle | null> {
  try {
    // Do NOT pass per-device AbortSignal into the shared inflight install task.
    const binPath = await raceCallerAbort(
      ensureSelkiesBinary({
        dataDir: opts.pluginDataDir,
        logger: opts.logger,
      }),
      opts.signal,
    );
    if (!binPath || opts.signal?.aborted) return null;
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
  await prepareSelkiesXdgRuntimeDir(xdgRuntimeDir);

  const port = await allocateLoopbackPort();
  const args = buildSelkiesLaunchArgs({ port, basePath, width: opts.width, height: opts.height, socketIndex });
  const proc = execa(opts.binaryPath, args, {
    env: buildSelkiesEnv(xdgRuntimeDir),
    extendEnv: false,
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
    if (await isOwnedNonSymlinkDir(xdgRuntimeDir)) {
      await fs.rm(xdgRuntimeDir, { recursive: true, force: true }).catch(() => {});
    }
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
      const clamped = clampViewportSize(opts.width ?? 1920, opts.height ?? 1080);
      const initW = clamped.width & ~1;
      const initH = clamped.height & ~1;
      if (initW !== 1920 || initH !== 1080) {
        const ok = await runSelkiesResizeWithRetry(
          () => runSelkiesResize(opts.binaryPath, xdgRuntimeDir, waylandDisplay, initW, initH),
          { retryWindowMs: 3_000, backoffMs: 200, signal: opts.signal },
        );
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
