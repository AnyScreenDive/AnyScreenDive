import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import PQueue from "p-queue";
import {
  keyToKeySym,
  type ModifierName,
  modifierToKeySym,
  type SystemKeyName,
  systemKeyToKeySyms,
  textToKeySyms,
} from "./keysym-map.ts";
import {
  assertRfbLength,
  ByteQueue,
  clampDesktopSize,
  coversFullFrame,
  decodeTightRect,
  encodeClientCutTextBytes,
  encodeFramebufferUpdateRequest,
  encodeKeyEvent,
  encodePixelFormatMessage,
  encodePointerEvent,
  encodeRfbLatin1,
  encodeSetDesktopSizeMessage,
  encodeSetEncodingsMessage,
  isLoopbackHost,
  MAX_RECT_DIM,
  MAX_RECT_PAYLOAD,
  MAX_RFB_CUT_TEXT_LEN,
  MAX_RFB_TEXT_LEN,
  parseExtendedDesktopSizeBody,
  PersistentZlibStreams,
  RFB_ENCODINGS,
  RFB_SECURITY,
  type RfbRect,
  type RfbScreenInfo,
  vncAuthResponse,
} from "./rfb-codec.ts";

export type { RfbRect, RfbScreenInfo } from "./rfb-codec.ts";
export { isLoopbackHost, RFB_ENCODINGS, RFB_SECURITY } from "./rfb-codec.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const CLIPBOARD_PASTE_SYNC_MS = 25;

export type PointerButton = "left" | "middle" | "right";

export interface RfbFramebufferUpdate {
  rects: RfbRect[];
  isRefresh: boolean;
}

export interface RfbLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface RfbClientOptions {
  host: string;
  port: number;
  password?: string;
  viewOnly?: boolean;
  securityHint?: string;
  preferredWidth?: number;
  preferredHeight?: number;
  connectTimeoutMs?: number;
  logger: RfbLogger;
  onUpdate: (update: RfbFramebufferUpdate) => void | Promise<void>;
  onResize: (width: number, height: number, isClientResize: boolean) => void;
  onCutText?: (text: string) => void;
  onClose: (error?: Error) => void;
}

type ResizeSyncState =
  | { kind: "none" }
  | { kind: "awaiting-client"; width: number; height: number };

type DesktopExtensionState =
  | { supported: false }
  | { supported: true; screens: RfbScreenInfo[]; autoResizeAttempted: boolean };

type RfbLifecycleState =
  | { status: "disconnected" }
  | { status: "connecting"; socket: Socket }
  | { status: "handshaking"; socket: Socket }
  | {
      status: "ready";
      socket: Socket;
      width: number;
      height: number;
      desktopName: string;
      refreshPending: boolean;
      ext: DesktopExtensionState;
      pendingResize: ResizeSyncState;
    }
  | { status: "closing"; socket: Socket; notified: boolean; promise: Promise<void> }
  | { status: "closed"; notified: boolean };

export class RfbClient {
  private readonly opts: RfbClientOptions;
  private readonly queue = new ByteQueue();
  private readonly zlib = new PersistentZlibStreams();
  private readonly abortController = new AbortController();
  private readonly writeQueue = new PQueue({ concurrency: 1 });
  private state: RfbLifecycleState = { status: "disconnected" };
  private buttonMask = 0;
  private readyDeferred: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;

  constructor(opts: RfbClientOptions) {
    this.opts = opts;
  }

  get width(): number {
    return this.state.status === "ready" ? this.state.width : 0;
  }

  get height(): number {
    return this.state.status === "ready" ? this.state.height : 0;
  }

  get isReady(): boolean {
    return this.state.status === "ready";
  }

  get canResizeDesktop(): boolean {
    return this.state.status === "ready" && this.state.ext.supported && !this.opts.viewOnly;
  }

  async connect(signal?: AbortSignal): Promise<{ width: number; height: number; desktopName: string }> {
    if (this.state.status !== "disconnected") {
      throw new Error(`RfbClient already in state "${this.state.status}"`);
    }
    if (!isLoopbackHost(this.opts.host) && !this.opts.securityHint?.toLowerCase().includes("ssh")) {
      this.opts.logger.warn(
        `Plain RFB connection to non-loopback host "${this.opts.host}:${this.opts.port}" is unencrypted; prefer an SSH tunnel.`,
      );
    }

    const timeoutMs = this.opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const connectSignal = signal
      ? AbortSignal.any([this.abortController.signal, signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.any([this.abortController.signal, AbortSignal.timeout(timeoutMs)]);

    const socket = new Socket();
    this.state = { status: "connecting", socket };
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Suppress unhandledRejection when connect() fails before any concurrent waiter calls waitUntilReady().
    promise.catch(() => {});
    this.readyDeferred = { promise, resolve: resolveReady, reject: rejectReady };

    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      try {
        this.queue.append(chunk);
      } catch (err) {
        this.finishWithError(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("error", (err: Error) => this.finishWithError(err));
    socket.on("close", () => this.finishWithError(new Error("RFB socket closed")));

    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(connectSignal.reason ?? new Error("RFB connect aborted"));
        connectSignal.addEventListener("abort", onAbort, { once: true });
        socket.once("connect", () => {
          connectSignal.removeEventListener("abort", onAbort);
          resolve();
        });
        socket.once("error", (err) => {
          connectSignal.removeEventListener("abort", onAbort);
          reject(err);
        });
        socket.connect(this.opts.port, this.opts.host);
      });

      this.state = { status: "handshaking", socket };
      const init = await this.performHandshake(socket, connectSignal);
      this.state = {
        status: "ready",
        socket,
        width: init.width,
        height: init.height,
        desktopName: init.desktopName,
        refreshPending: true,
        ext: { supported: false },
        pendingResize: { kind: "none" },
      };
      this.readyDeferred.resolve();
      this.readyDeferred = null;

      socket.write(encodePixelFormatMessage());
      socket.write(
        encodeSetEncodingsMessage([
          RFB_ENCODINGS.TIGHT,
          RFB_ENCODINGS.COPY_RECT,
          RFB_ENCODINGS.RAW,
          RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE,
          RFB_ENCODINGS.DESKTOP_SIZE,
          RFB_ENCODINGS.COMPRESS_LEVEL_6,
          RFB_ENCODINGS.JPEG_QUALITY_8,
        ]),
      );
      socket.write(encodeFramebufferUpdateRequest(0, 0, init.width, init.height, false));

      void this.readLoop().catch((err) => {
        this.finishWithError(err instanceof Error ? err : new Error(String(err)));
      });
      return init;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.finishWithError(error);
      throw error;
    }
  }

  private async performHandshake(
    socket: Socket,
    signal: AbortSignal,
  ): Promise<{ width: number; height: number; desktopName: string }> {
    const versionStr = (await this.queue.readExact(12, signal)).toString("ascii");
    const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(versionStr);
    if (!match) throw new Error("Invalid RFB version banner from server");
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const protoMinor = major > 3 || minor >= 8 ? 8 : minor >= 7 ? 7 : 3;
    socket.write(`RFB 003.00${protoMinor}\n`, "ascii");

    let chosenSecurity: number;
    if (protoMinor === 3) {
      chosenSecurity = (await this.queue.readExact(4, signal)).readUInt32BE(0);
      if (chosenSecurity === RFB_SECURITY.INVALID) {
        const reasonLen = assertRfbLength(
          "RFB rejection reason",
          (await this.queue.readExact(4, signal)).readUInt32BE(0),
          MAX_RFB_TEXT_LEN,
        );
        throw new Error(`RFB rejected: ${(await this.queue.readExact(reasonLen, signal)).toString("utf8")}`);
      }
    } else {
      const count = (await this.queue.readExact(1, signal))[0]!;
      if (count === 0) {
        const reasonLen = assertRfbLength(
          "RFB rejection reason",
          (await this.queue.readExact(4, signal)).readUInt32BE(0),
          MAX_RFB_TEXT_LEN,
        );
        throw new Error(`RFB rejected: ${(await this.queue.readExact(reasonLen, signal)).toString("utf8")}`);
      }
      const types = await this.queue.readExact(count, signal);
      const hasNone = types.includes(RFB_SECURITY.NONE);
      const hasVnc = types.includes(RFB_SECURITY.VNC_AUTH);
      if (this.opts.password && hasVnc) chosenSecurity = RFB_SECURITY.VNC_AUTH;
      else if (hasNone) chosenSecurity = RFB_SECURITY.NONE;
      else if (hasVnc) throw new Error("VNC server requires a password but none was provided");
      else throw new Error(`Unsupported RFB security types: [${Array.from(types).join(", ")}]`);
      socket.write(Buffer.from([chosenSecurity]));
    }

    if (chosenSecurity === RFB_SECURITY.VNC_AUTH) {
      const challenge = await this.queue.readExact(16, signal);
      socket.write(vncAuthResponse(this.opts.password ?? "", challenge));
    } else if (chosenSecurity !== RFB_SECURITY.NONE) {
      throw new Error(`Unsupported selected RFB security type: ${chosenSecurity}`);
    }

    if (protoMinor >= 8 || chosenSecurity === RFB_SECURITY.VNC_AUTH) {
      const result = (await this.queue.readExact(4, signal)).readUInt32BE(0);
      if (result !== 0) {
        let reason = `SecurityResult=${result}`;
        if (protoMinor >= 8) {
          const len = assertRfbLength(
            "RFB auth error reason",
            (await this.queue.readExact(4, signal)).readUInt32BE(0),
            MAX_RFB_TEXT_LEN,
          );
          reason = (await this.queue.readExact(len, signal)).toString("utf8");
        }
        throw new Error(`RFB authentication failed: ${reason}`);
      }
    }

    socket.write(Buffer.from([1])); // ClientInit: shared=1
    const serverInit = await this.queue.readExact(24, signal);
    const width = serverInit.readUInt16BE(0);
    const height = serverInit.readUInt16BE(2);
    const nameLen = assertRfbLength("RFB desktop name", serverInit.readUInt32BE(20), MAX_RFB_TEXT_LEN);
    const desktopName = (await this.queue.readExact(nameLen, signal)).toString("utf8");
    if (width === 0 || height === 0 || width > MAX_RECT_DIM || height > MAX_RECT_DIM) {
      throw new Error(`Invalid RFB framebuffer size: ${width}x${height}`);
    }
    return { width, height, desktopName };
  }

  private async readLoop(): Promise<void> {
    const signal = this.abortController.signal;
    while (!signal.aborted && this.state.status === "ready") {
      const msgType = (await this.queue.readExact(1, signal))[0]!;
      if (msgType === 0) {
        await this.readFramebufferUpdate(signal);
      } else if (msgType === 1) {
        await this.queue.readExact(3, signal);
        const numColours = (await this.queue.readExact(2, signal)).readUInt16BE(0);
        await this.queue.readExact(numColours * 6, signal);
      } else if (msgType === 2) {
        // Bell
      } else if (msgType === 3) {
        await this.queue.readExact(3, signal);
        const len = assertRfbLength(
          "RFB cut text",
          (await this.queue.readExact(4, signal)).readUInt32BE(0),
          MAX_RFB_CUT_TEXT_LEN,
        );
        const cutText = (await this.queue.readExact(len, signal)).toString("latin1");
        this.opts.onCutText?.(cutText);
      } else {
        throw new Error(`Unsupported RFB server message type: ${msgType}`);
      }
    }
  }

  private async readFramebufferUpdate(signal: AbortSignal): Promise<void> {
    const numRects = (await this.queue.readExact(3, signal)).readUInt16BE(1);
    const rects: RfbRect[] = [];
    let resized = false;
    let sawExtDesktopSize = false;
    let sawLegacyDesktopSize = false;
    let hasCopyRect = false;

    for (let i = 0; i < numRects; i++) {
      const rh = await this.queue.readExact(12, signal);
      const x = rh.readUInt16BE(0);
      const y = rh.readUInt16BE(2);
      const w = rh.readUInt16BE(4);
      const h = rh.readUInt16BE(6);
      const enc = rh.readInt32BE(8);

      if (enc === RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE) {
        const numScreensBuf = await this.queue.readExact(4, signal);
        const numScreens = numScreensBuf[0]!;
        const screenBytes = await this.queue.readExact(numScreens * 16, signal);
        const body = Buffer.concat([numScreensBuf, screenBytes]);
        const ext = parseExtendedDesktopSizeBody(x, y, w, h, body);
        sawExtDesktopSize = true;
        if (this.state.status !== "ready") continue;

        const prevAutoResize = this.state.ext.supported ? this.state.ext.autoResizeAttempted : false;
        this.state.ext = { supported: true, screens: ext.screens, autoResizeAttempted: prevAutoResize };

        if (ext.status !== 0) {
          this.state.pendingResize = { kind: "none" };
          this.opts.logger.warn(
            `RFB ExtendedDesktopSize rejected (reason=${ext.reason}, status=${ext.status}, requested=${w}x${h})`,
          );
          continue;
        }
        if (ext.width === 0 || ext.height === 0 || ext.width > MAX_RECT_DIM || ext.height > MAX_RECT_DIM) {
          throw new Error(`Invalid ExtendedDesktopSize dimensions: ${ext.width}x${ext.height}`);
        }

        const pending = this.state.pendingResize;
        const matchesTarget =
          pending.kind === "awaiting-client" && ext.width === pending.width && ext.height === pending.height;
        const isClientResize = matchesTarget || (pending.kind === "awaiting-client" && ext.reason === 1);
        const sizeChanged = ext.width !== this.state.width || ext.height !== this.state.height;

        // TigerVNC often echoes reason=0 with the old size before reason=1 with the new size.
        // Only emit 0x80 when the size actually changes or the response matches our pending resize.
        if (isClientResize || sizeChanged) {
          if (isClientResize) this.state.pendingResize = { kind: "none" };
          rects.length = 0;
          hasCopyRect = false;
          this.state.width = ext.width;
          this.state.height = ext.height;
          this.state.refreshPending = true;
          resized = true;
          this.opts.onResize(ext.width, ext.height, isClientResize);
        }

        if (
          !this.state.ext.autoResizeAttempted &&
          !this.opts.viewOnly &&
          this.opts.preferredWidth !== undefined &&
          this.opts.preferredHeight !== undefined
        ) {
          this.state.ext.autoResizeAttempted = true;
          const pref = clampDesktopSize(this.opts.preferredWidth, this.opts.preferredHeight);
          if (ext.width !== pref.width || ext.height !== pref.height) {
            void this.setDesktopSize(pref.width, pref.height, { isClientResize: false }).catch((err) => {
              this.opts.logger.warn(`Auto SetDesktopSize(${pref.width}x${pref.height}) failed: ${String(err)}`);
            });
          }
        }
        continue;
      }

      if (enc === RFB_ENCODINGS.DESKTOP_SIZE) {
        if (w === 0 || h === 0 || w > MAX_RECT_DIM || h > MAX_RECT_DIM) {
          throw new Error(`Invalid DesktopSize dimensions: ${w}x${h}`);
        }
        sawLegacyDesktopSize = true;
        // Drop pre-resize drawable rects from the same message so they never paint on the new canvas.
        rects.length = 0;
        hasCopyRect = false;
        let isClientResize = false;
        if (this.state.status === "ready") {
          isClientResize = this.state.pendingResize.kind === "awaiting-client";
          this.state.pendingResize = { kind: "none" };
          this.state.width = w;
          this.state.height = h;
          this.state.refreshPending = true;
          resized = true;
        }
        this.opts.onResize(w, h, isClientResize);
        continue;
      }

      if (w === 0 || h === 0 || w > MAX_RECT_DIM || h > MAX_RECT_DIM) continue;

      if (enc === RFB_ENCODINGS.TIGHT) {
        rects.push(await decodeTightRect(this.queue, this.zlib, x, y, w, h, signal));
      } else if (enc === RFB_ENCODINGS.COPY_RECT) {
        const src = await this.queue.readExact(4, signal);
        hasCopyRect = true;
        rects.push({ kind: "copy-rect", x, y, w, h, srcX: src.readUInt16BE(0), srcY: src.readUInt16BE(2) });
      } else if (enc === RFB_ENCODINGS.RAW) {
        const byteLen = w * h * 4;
        if (byteLen > MAX_RECT_PAYLOAD) throw new Error(`Raw rect exceeds limit: ${byteLen}`);
        const data = await this.queue.readExact(byteLen, signal);
        for (let p = 3; p < data.length; p += 4) data[p] = 255;
        rects.push({ kind: "raw-rgba", x, y, w, h, data });
      } else {
        throw new Error(`Unsupported RFB encoding: ${enc}`);
      }
    }

    if (this.state.status !== "ready") return;
    const isRefresh =
      rects.length > 0 &&
      this.state.refreshPending &&
      !hasCopyRect &&
      coversFullFrame(rects, this.state.width, this.state.height);

    if (isRefresh) {
      this.state.refreshPending = false;
    }
    if (rects.length > 0) {
      await this.opts.onUpdate({ rects, isRefresh });
    }
    if (this.state.status !== "ready" || signal.aborted) return;

    // TigerVNC replies to FBUR(inc=false) with a pseudo-only ExtendedDesktopSize FBU (0 pixel rects).
    // Sending inc=false again causes an infinite livelock; send inc=true so TigerVNC flushes the
    // invalidated full framebuffer pixels on the very next FBU while keeping refreshPending=true.
    const requestIncremental =
      sawExtDesktopSize && rects.length === 0
        ? true
        : !(sawLegacyDesktopSize || resized || this.state.refreshPending);

    this.state.socket.write(
      encodeFramebufferUpdateRequest(0, 0, this.state.width, this.state.height, requestIncremental),
    );
  }

  requestRefresh(full = true): void {
    if (this.state.status !== "ready") return;
    if (full) this.state.refreshPending = true;
    this.state.socket.write(
      encodeFramebufferUpdateRequest(0, 0, this.state.width, this.state.height, !full),
    );
  }

  async waitUntilReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.state.status === "ready") return;
    const deferred = this.readyDeferred;
    if (!deferred) throw new Error("RFB client not started");
    const waitSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(waitSignal.reason ?? new Error("RFB ready wait timed out"));
      waitSignal.addEventListener("abort", onAbort, { once: true });
      deferred.promise.then(
        () => {
          waitSignal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          waitSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private assertCanWrite(signal?: AbortSignal): Socket {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Input aborted");
    }
    if (this.opts.viewOnly) throw new Error("VNC instance is configured as viewOnly");
    if (this.state.status !== "ready") throw new Error("VNC connection is not ready");
    return this.state.socket;
  }

  private normToPixel(nx: number, ny: number): { x: number; y: number } {
    const cx = Math.max(0, Math.min(1, nx));
    const cy = Math.max(0, Math.min(1, ny));
    return {
      x: Math.round(cx * Math.max(0, this.width - 1)),
      y: Math.round(cy * Math.max(0, this.height - 1)),
    };
  }

  private enqueueWrite(fn: (socket: Socket) => void | Promise<void>, signal?: AbortSignal): Promise<void> {
    return this.writeQueue.add(async () => {
      await fn(this.assertCanWrite(signal));
    });
  }

  sendPointer(
    action: "down" | "move" | "up" | "hover",
    nx: number,
    ny: number,
    button: PointerButton = "left",
    signal?: AbortSignal,
    modifiers: readonly ModifierName[] = [],
  ): Promise<void> {
    return this.enqueueWrite((socket) => {
      const bit = button === "middle" ? 1 << 1 : button === "right" ? 1 << 2 : 1;
      if (action === "down") this.buttonMask |= bit;
      else if (action === "up") this.buttonMask &= ~bit;
      // Preserve buttonMask on "move" and "hover" so stray hover events never cancel an active drag.
      const { x, y } = this.normToPixel(nx, ny);
      const modSyms = modifiers.map(modifierToKeySym);
      for (const m of modSyms) socket.write(encodeKeyEvent(true, m));
      try {
        socket.write(encodePointerEvent(this.buttonMask, x, y));
      } finally {
        for (let i = modSyms.length - 1; i >= 0; i--) {
          if (!socket.destroyed) {
            try { socket.write(encodeKeyEvent(false, modSyms[i]!)); } catch {}
          }
        }
      }
    }, signal);
  }

  sendScroll(nx: number, ny: number, deltaX: number, deltaY: number, signal?: AbortSignal): Promise<void> {
    return this.enqueueWrite((socket) => {
      const { x, y } = this.normToPixel(nx, ny);
      const pulse = (bit: number, count: number) => {
        for (let i = 0; i < count; i++) {
          socket.write(encodePointerEvent(this.buttonMask | bit, x, y));
          socket.write(encodePointerEvent(this.buttonMask, x, y));
        }
      };
      if (deltaY !== 0) {
        pulse(deltaY > 0 ? 1 << 4 : 1 << 3, Math.max(1, Math.min(5, Math.round(Math.abs(deltaY) / 100))));
      }
      if (deltaX !== 0) {
        pulse(deltaX > 0 ? 1 << 6 : 1 << 5, Math.max(1, Math.min(5, Math.round(Math.abs(deltaX) / 100))));
      }
    }, signal);
  }

  sendKey(
    key: string,
    action: "down" | "up" | "press" = "press",
    modifiers: readonly ModifierName[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    const sym = keyToKeySym(key);
    if (sym === null) throw new Error(`Unsupported key name: "${key}"`);
    return this.enqueueWrite((socket) => {
      const modSyms = modifiers.map(modifierToKeySym);
      if (action === "down") {
        for (const m of modSyms) socket.write(encodeKeyEvent(true, m));
        socket.write(encodeKeyEvent(true, sym));
      } else if (action === "up") {
        socket.write(encodeKeyEvent(false, sym));
        for (let i = modSyms.length - 1; i >= 0; i--) socket.write(encodeKeyEvent(false, modSyms[i]!));
      } else {
        for (const m of modSyms) socket.write(encodeKeyEvent(true, m));
        socket.write(encodeKeyEvent(true, sym));
        socket.write(encodeKeyEvent(false, sym));
        for (let i = modSyms.length - 1; i >= 0; i--) socket.write(encodeKeyEvent(false, modSyms[i]!));
      }
    }, signal);
  }

  sendText(text: string, signal?: AbortSignal): Promise<void> {
    const syms = textToKeySyms(text);
    return this.enqueueWrite((socket) => {
      for (const sym of syms) {
        socket.write(encodeKeyEvent(true, sym));
        socket.write(encodeKeyEvent(false, sym));
      }
    }, signal);
  }

  sendKeySym(keysym: number, action: "down" | "up" | "press" = "press", signal?: AbortSignal): Promise<void> {
    return this.enqueueWrite((socket) => {
      if (action === "down") {
        socket.write(encodeKeyEvent(true, keysym));
      } else if (action === "up") {
        socket.write(encodeKeyEvent(false, keysym));
      } else {
        socket.write(encodeKeyEvent(true, keysym));
        socket.write(encodeKeyEvent(false, keysym));
      }
    }, signal);
  }

  sendShortcut(keysyms: readonly number[], signal?: AbortSignal): Promise<void> {
    return this.enqueueWrite((socket) => {
      for (const sym of keysyms) socket.write(encodeKeyEvent(true, sym));
      for (let i = keysyms.length - 1; i >= 0; i--) socket.write(encodeKeyEvent(false, keysyms[i]!));
    }, signal);
  }

  sendSystemKey(key: SystemKeyName, signal?: AbortSignal): Promise<void> {
    return this.sendShortcut(systemKeyToKeySyms(key), signal);
  }

  sendClipboard(text: string, paste = false, signal?: AbortSignal): Promise<void> {
    const { buffer, hasNonLatin1 } = encodeRfbLatin1(text);
    if (hasNonLatin1) {
      this.opts.logger.warn(
        "RFB ClientCutText only supports ISO 8859-1 (latin1); non-Latin-1 characters were replaced with '?'. Use text input for full Unicode text.",
      );
    }
    return this.enqueueWrite(async (socket) => {
      socket.write(encodeClientCutTextBytes(buffer));
      if (paste) {
        const waitSignal = signal
          ? AbortSignal.any([signal, this.abortController.signal])
          : this.abortController.signal;
        await delay(CLIPBOARD_PASTE_SYNC_MS, undefined, { signal: waitSignal });
        const activeSocket = this.assertCanWrite(signal);
        const ctrl = modifierToKeySym("ctrl");
        activeSocket.write(encodeKeyEvent(true, ctrl));
        activeSocket.write(encodeKeyEvent(true, 0x76));
        activeSocket.write(encodeKeyEvent(false, 0x76));
        activeSocket.write(encodeKeyEvent(false, ctrl));
      }
    }, signal);
  }

  async setDesktopSize(
    width: number,
    height: number,
    opts?: { isClientResize?: boolean; signal?: AbortSignal },
  ): Promise<{ ok: boolean; width: number; height: number; reason?: string }> {
    const target = clampDesktopSize(width, height);
    if (opts?.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Resize aborted");
    }
    if (this.state.status !== "ready" || !this.state.ext.supported) {
      const reason = "RFB server does not support ExtendedDesktopSize (-308)";
      this.opts.logger.warn(reason);
      return { ok: false, width: this.width, height: this.height, reason };
    }
    await this.enqueueWrite((socket) => {
      if (this.state.status !== "ready" || !this.state.ext.supported) return;
      if (opts?.isClientResize ?? true) {
        this.state.pendingResize = { kind: "awaiting-client", width: target.width, height: target.height };
      }
      socket.write(encodeSetDesktopSizeMessage(target.width, target.height, this.state.ext.screens));
    }, opts?.signal);
    return { ok: true, width: target.width, height: target.height };
  }

  private finishWithError(err: Error): void {
    const prev = this.state;
    const alreadyNotified = (prev.status === "closing" || prev.status === "closed") && prev.notified;
    this.state = { status: "closed", notified: true };
    if (!this.abortController.signal.aborted) this.abortController.abort(err);
    this.zlib.dispose();
    if (prev.status === "connecting" || prev.status === "handshaking" || prev.status === "ready" || prev.status === "closing") {
      prev.socket.removeAllListeners();
      prev.socket.destroy();
    }
    if (this.readyDeferred) {
      this.readyDeferred.reject(err);
      this.readyDeferred = null;
    }
    if (!alreadyNotified) {
      this.opts.onClose(err);
    }
  }

  async dispose(): Promise<void> {
    if (this.state.status === "closed" || this.state.status === "disconnected") {
      this.state = { status: "closed", notified: true };
      return;
    }
    if (this.state.status === "closing") return this.state.promise;
    const prev = this.state;
    let resolveDispose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveDispose = resolve;
    });
    this.state = { status: "closing", socket: prev.socket, notified: true, promise: closePromise };
    try {
      this.abortController.abort(new Error("RfbClient disposed"));
      this.writeQueue.clear();
      this.zlib.dispose();
      await new Promise<void>((resolve) => {
        prev.socket.removeAllListeners();
        prev.socket.once("close", () => resolve());
        prev.socket.destroy();
        if (prev.socket.destroyed) resolve();
      });
      this.state = { status: "closed", notified: true };
    } finally {
      resolveDispose();
    }
  }
}
