import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import type { ControlEvent } from "@anyscreendive/protocol";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { AuthCookieManager } from "./auth-cookie.ts";

export interface SocketAuthMeta {
  readonly authMethod?: "bearer" | "cookie";
  readonly sessionId?: string;
}

export interface CustomWsUpgradeContext {
  readonly authMeta: SocketAuthMeta;
  revalidateAuth(): boolean;
  trackAuthenticatedSocket(ws: WebSocket, role?: WsRole): void;
}

export type CustomWsUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  pathname: string,
  ctx?: CustomWsUpgradeContext,
) => boolean;

export interface ChatSocketTarget {
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly sessionId?: string;
}

export interface CoreWsHandlers {
  onControlConnection?: (ws: WebSocket, req: IncomingMessage) => void;
  onControlMessage?: (ws: WebSocket, raw: RawData, isBinary: boolean) => void;
  onChatConnection?: (
    ws: WebSocket,
    sessionId: string | null,
    req: IncomingMessage,
    target?: ChatSocketTarget,
  ) => void;
  onStreamConnection?: (ws: WebSocket, pluginId: string, deviceId: string, req: IncomingMessage) => void;
}

export interface CoreWsHubOptions {
  readonly authManager: AuthCookieManager;
  readonly handlers?: CoreWsHandlers;
  readonly pingIntervalMs?: number;
  readonly onActivity?: () => void;
  readonly isStreamPluginRegistered?: (pluginId: string) => boolean;
  readonly isKnownChatSessionId?: (sessionId: string) => Promise<boolean> | boolean;
  readonly resolveChatWsTarget?: (
    rawSegment: string,
  ) => Promise<ChatSocketTarget | null | undefined> | ChatSocketTarget | null | undefined;
}

export type WsRole = "control" | "stream" | "chat";

export interface RegisterWsUpgradeOptions {
  readonly role?: WsRole;
  readonly aliasPaths?: readonly string[];
}

export interface BufferedWsMessage {
  readonly data: RawData;
  readonly isBinary: boolean;
}

export interface WsMessageBuffer {
  flush(handler: (data: RawData, isBinary: boolean) => void): void;
  discard(): void;
  readonly size: number;
}

interface WsMessageSource {
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): unknown;
  off(event: "message", listener: (data: RawData, isBinary: boolean) => void): unknown;
}

/** Buffers early WebSocket `message` frames in FIFO order until the consumer is ready. */
export function bufferWsUntilReady(
  ws: WsMessageSource,
  opts: { readonly maxMessages?: number; readonly maxBytes?: number; readonly onOverflow?: () => void } = {},
): WsMessageBuffer {
  const maxMessages = opts.maxMessages ?? 128;
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  const queue: BufferedWsMessage[] = [];
  let totalBytes = 0;
  let active = true;

  const byteLen = (data: RawData): number => {
    if (typeof data === "string") return Buffer.byteLength(data);
    if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
    return data.byteLength;
  };

  const discard = () => {
    if (!active) return;
    active = false;
    queue.length = 0;
    totalBytes = 0;
    ws.off("message", onMessage);
  };

  const onMessage = (data: RawData, isBinary: boolean) => {
    if (!active) return;
    const size = byteLen(data);
    if (queue.length >= maxMessages || totalBytes + size > maxBytes) {
      discard();
      opts.onOverflow?.();
      return;
    }
    totalBytes += size;
    queue.push({ data, isBinary });
  };

  ws.on("message", onMessage);

  return {
    get size() {
      return queue.length;
    },
    flush(handler) {
      if (!active) return;
      active = false;
      ws.off("message", onMessage);
      const pending = queue.splice(0, queue.length);
      totalBytes = 0;
      for (const item of pending) {
        handler(item.data, item.isBinary);
      }
      ws.on("message", handler);
    },
    discard,
  };
}

interface CustomUpgradeEntry {
  readonly handler: CustomWsUpgradeHandler;
  readonly role?: WsRole;
  readonly aliasPaths?: ReadonlySet<string>;
}

function normalizeUpgradePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return "";
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

const CONTROL_DROP_LOG_BYTES = 1 * 1024 * 1024;
const CONTROL_DISCONNECT_BYTES = 8 * 1024 * 1024;
const MAX_MISSED_PONGS = 2;

const STATUS_LABELS: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
};

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function safeClose(ws: WebSocket, code?: number, reason?: string): void {
  try {
    if (code) ws.close(code, reason);
    else ws.terminate();
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore already-closed socket teardown errors.
    }
  }
}

function rejectUpgrade(socket: Duplex, status: number, error: string): void {
  if (socket.destroyed || !socket.writable) return;
  const body = JSON.stringify({ ok: false, error });
  const label = STATUS_LABELS[status] ?? "Error";
  try {
    socket.write(
      `HTTP/1.1 ${status} ${label}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  } catch {
    // Socket may already be reset by peer.
  }
  socket.destroy();
}

function isLogControlEvent(event: unknown): boolean {
  if (typeof event === "object" && event !== null && "type" in event) {
    return (event as { type?: unknown }).type === "log";
  }
  if (typeof event === "string") {
    return /"type"\s*:\s*"log"/.test(event);
  }
  return false;
}

function encodeServerCloseFrame(code: number, reason: string): Buffer {
  const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123);
  const frame = Buffer.allocUnsafe(4 + reasonBytes.byteLength);
  frame[0] = 0x88; // FIN + Close opcode
  frame[1] = 2 + reasonBytes.byteLength;
  frame.writeUInt16BE(code, 2);
  reasonBytes.copy(frame, 4);
  return frame;
}

export class CoreWsHub implements AsyncDisposable {
  readonly binaryStreamPerMessageDeflate = false as const;
  private readonly authManager: AuthCookieManager;
  private readonly pingIntervalMs: number;
  private readonly onActivity?: () => void;
  private isStreamPluginRegistered?: (pluginId: string) => boolean;
  private isKnownChatSessionId?: (sessionId: string) => Promise<boolean> | boolean;
  private resolveChatWsTarget?: (
    rawSegment: string,
  ) => Promise<ChatSocketTarget | null | undefined> | ChatSocketTarget | null | undefined;
  private handlers: CoreWsHandlers;
  private readonly customUpgrades: CustomUpgradeEntry[] = [];
  private readonly controlEventListeners = new Set<(event: ControlEvent) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  private readonly sockets = new Map<WebSocket, WsRole>();
  private readonly socketAuth = new WeakMap<WebSocket, SocketAuthMeta>();
  private readonly rawBrowserSockets = new Map<Duplex, SocketAuthMeta>();
  private readonly chatTargets = new Map<WebSocket, ChatSocketTarget>();
  private readonly missedPongs = new WeakMap<WebSocket, number>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(opts: CoreWsHubOptions) {
    this.authManager = opts.authManager;
    this.handlers = opts.handlers ?? {};
    this.pingIntervalMs = opts.pingIntervalMs ?? 15_000;
    this.onActivity = opts.onActivity;
    this.isStreamPluginRegistered = opts.isStreamPluginRegistered;
    this.isKnownChatSessionId = opts.isKnownChatSessionId;
    this.resolveChatWsTarget = opts.resolveChatWsTarget;
  }

  setRoutingHooks(hooks: {
    readonly isStreamPluginRegistered?: (pluginId: string) => boolean;
    readonly isKnownChatSessionId?: (sessionId: string) => Promise<boolean> | boolean;
    readonly resolveChatWsTarget?: (
      rawSegment: string,
    ) => Promise<ChatSocketTarget | null | undefined> | ChatSocketTarget | null | undefined;
  }): void {
    if (hooks.isStreamPluginRegistered !== undefined) {
      this.isStreamPluginRegistered = hooks.isStreamPluginRegistered;
    }
    if (hooks.isKnownChatSessionId !== undefined) {
      this.isKnownChatSessionId = hooks.isKnownChatSessionId;
    }
    if (hooks.resolveChatWsTarget !== undefined) {
      this.resolveChatWsTarget = hooks.resolveChatWsTarget;
    }
  }

  setHandlers(handlers: CoreWsHandlers): void {
    this.handlers = { ...this.handlers, ...handlers };
  }

  registerWsUpgrade(handler: CustomWsUpgradeHandler, opts?: RegisterWsUpgradeOptions): () => void {
    const normalized = (opts?.aliasPaths ?? []).map(normalizeUpgradePath).filter(Boolean);
    const entry: CustomUpgradeEntry = {
      handler,
      ...(opts?.role ? { role: opts.role } : {}),
      ...(normalized.length > 0 ? { aliasPaths: new Set(normalized) } : {}),
    };
    this.customUpgrades.push(entry);
    return () => {
      const idx = this.customUpgrades.indexOf(entry);
      if (idx >= 0) this.customUpgrades.splice(idx, 1);
    };
  }

  onControlEvent(listener: (event: ControlEvent) => void): () => void {
    this.controlEventListeners.add(listener);
    return () => {
      this.controlEventListeners.delete(listener);
    };
  }

  get attachedClientCount(): number {
    return this.sockets.size;
  }

  get controlClientCount(): number {
    let count = 0;
    for (const role of this.sockets.values()) {
      if (role === "control") count += 1;
    }
    return count;
  }

  attach(server: HttpServer | HttpsServer): void {
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    if (this.heartbeatTimer || this.pingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => this.heartbeatTick(), this.pingIntervalMs);
    this.heartbeatTimer.unref();
  }

  private heartbeatTick(): void {
    for (const ws of [...this.sockets.keys()]) {
      if (ws.readyState >= WebSocket.CLOSING) {
        this.dropSocket(ws);
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) continue;
      const missed = this.missedPongs.get(ws) ?? 0;
      if (missed >= MAX_MISSED_PONGS) {
        try {
          ws.terminate();
        } catch {
          // Ignore already-closed socket teardown errors.
        }
        this.dropSocket(ws);
        continue;
      }
      this.missedPongs.set(ws, missed + 1);
      try {
        ws.ping();
      } catch {
        this.dropSocket(ws);
      }
    }
  }

  private dropSocket(ws: WebSocket): void {
    this.sockets.delete(ws);
    this.chatTargets.delete(ws);
  }

  trackAuthenticatedSocket(ws: WebSocket, authMeta?: SocketAuthMeta, role: WsRole = "stream"): void {
    this.sockets.set(ws, role);
    if (authMeta) this.socketAuth.set(ws, authMeta);
    this.missedPongs.set(ws, 0);
    this.onActivity?.();
    const drop = () => this.dropSocket(ws);
    ws.on("pong", () => this.missedPongs.set(ws, 0))
      .on("close", drop)
      .on("error", drop);
  }

  private isUpgradeAuthValid(req: IncomingMessage, authMeta: SocketAuthMeta): boolean {
    if (authMeta.authMethod !== "cookie") return true;
    const rechecked = this.authManager.verifyWebSocketUpgrade(req);
    return (
      rechecked.ok &&
      rechecked.authMethod === "cookie" &&
      (!authMeta.sessionId || rechecked.sessionId === authMeta.sessionId)
    );
  }

  private upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    role: WsRole,
    onOpen: (ws: WebSocket) => void,
    authMeta?: SocketAuthMeta,
  ): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.trackAuthenticatedSocket(ws, authMeta, role);
      onOpen(ws);
    });
  }

  private tryCustomUpgrades(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    pathname: string,
    authMeta: SocketAuthMeta,
  ): boolean {
    const normPath = normalizeUpgradePath(pathname);
    for (const entry of this.customUpgrades) {
      if (entry.aliasPaths && !entry.aliasPaths.has(normPath)) continue;
      let trackedWs = false;
      const ctx: CustomWsUpgradeContext = {
        authMeta,
        revalidateAuth: () => this.isUpgradeAuthValid(req, authMeta),
        trackAuthenticatedSocket: (ws, role) => {
          trackedWs = true;
          this.rawBrowserSockets.delete(socket);
          this.trackAuthenticatedSocket(ws, authMeta, role ?? entry.role ?? "stream");
        },
      };
      if (entry.handler(req, socket, head, pathname, ctx)) {
        if (!trackedWs && authMeta.authMethod === "cookie" && !socket.destroyed) {
          this.rawBrowserSockets.set(socket, authMeta);
          const cleanupRaw = () => {
            this.rawBrowserSockets.delete(socket);
          };
          socket.once("close", cleanupRaw).once("error", cleanupRaw);
        }
        this.onActivity?.();
        return true;
      }
    }
    return false;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const auth = this.authManager.verifyWebSocketUpgrade(req);
    if (!auth.ok) {
      rejectUpgrade(socket, auth.status, auth.error ?? "Unauthorized");
      return;
    }
    const authMeta: SocketAuthMeta = {
      ...(auth.authMethod ? { authMethod: auth.authMethod } : {}),
      ...(auth.sessionId ? { sessionId: auth.sessionId } : {}),
    };
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      rejectUpgrade(socket, 400, "Invalid WebSocket URL");
      return;
    }

    if (pathname === "/ws/control") {
      this.upgrade(
        req,
        socket,
        head,
        "control",
        (ws) => {
          ws.on("message", (data, isBinary) => {
            this.onActivity?.();
            this.handlers.onControlMessage?.(ws, data, isBinary);
          });
          this.handlers.onControlConnection?.(ws, req);
        },
        authMeta,
      );
      return;
    }

    if (pathname === "/ws/chat") {
      this.upgrade(
        req,
        socket,
        head,
        "chat",
        (ws) => {
          const target: ChatSocketTarget = {};
          this.chatTargets.set(ws, target);
          this.handlers.onChatConnection?.(ws, null, req, target);
        },
        authMeta,
      );
      return;
    }
    const chatDeviceMatch = /^\/ws\/chat\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (chatDeviceMatch) {
      const pluginId = decodeSegment(chatDeviceMatch[1]!);
      const deviceId = decodeSegment(chatDeviceMatch[2]!);
      if (pluginId === null || deviceId === null) {
        rejectUpgrade(socket, 400, "Invalid chat path encoding");
        return;
      }
      this.upgrade(
        req,
        socket,
        head,
        "chat",
        (ws) => {
          const target: ChatSocketTarget = { pluginId, deviceId };
          this.chatTargets.set(ws, target);
          this.handlers.onChatConnection?.(ws, null, req, target);
        },
        authMeta,
      );
      return;
    }
    const chatMatch = /^\/ws\/chat\/([^/]+)$/.exec(pathname);
    if (chatMatch) {
      const targetId = decodeSegment(chatMatch[1]!);
      if (targetId === null) {
        rejectUpgrade(socket, 400, "Invalid chat path encoding");
        return;
      }
      if (!this.resolveChatWsTarget) {
        this.upgrade(
          req,
          socket,
          head,
          "chat",
          (ws) => {
            const target: ChatSocketTarget = { sessionId: targetId };
            this.chatTargets.set(ws, target);
            this.handlers.onChatConnection?.(ws, targetId, req, target);
          },
          authMeta,
        );
        return;
      }
      const noopErr = () => {};
      socket.on("error", noopErr);
      void (async () => {
        let resolved: ChatSocketTarget | null = null;
        try {
          const isSession = this.isKnownChatSessionId ? await this.isKnownChatSessionId(targetId) : false;
          if (!isSession && this.resolveChatWsTarget) {
            resolved = (await this.resolveChatWsTarget(targetId)) ?? null;
          }
        } catch {
          resolved = null;
        } finally {
          socket.off("error", noopErr);
        }
        if (socket.destroyed || !socket.writable) return;
        if (!this.isUpgradeAuthValid(req, authMeta)) {
          rejectUpgrade(socket, 401, "Session revoked");
          return;
        }
        const target: ChatSocketTarget = resolved ?? { sessionId: targetId };
        this.upgrade(
          req,
          socket,
          head,
          "chat",
          (ws) => {
            this.chatTargets.set(ws, target);
            this.handlers.onChatConnection?.(ws, target.sessionId ?? null, req, target);
          },
          authMeta,
        );
      })();
      return;
    }

    const streamMatch = /^\/ws\/stream\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (streamMatch) {
      const pluginId = decodeSegment(streamMatch[1]!);
      const deviceId = decodeSegment(streamMatch[2]!);
      if (pluginId === null || deviceId === null) {
        rejectUpgrade(socket, 400, "Invalid stream path encoding");
        return;
      }
      if (this.isStreamPluginRegistered && !this.isStreamPluginRegistered(pluginId)) {
        if (this.tryCustomUpgrades(req, socket, head, pathname, authMeta)) {
          return;
        }
      }
      this.upgrade(
        req,
        socket,
        head,
        "stream",
        (ws) => {
          this.handlers.onStreamConnection?.(ws, pluginId, deviceId, req);
        },
        authMeta,
      );
      return;
    }

    if (this.tryCustomUpgrades(req, socket, head, pathname, authMeta)) {
      return;
    }

    rejectUpgrade(socket, 404, `Unknown WebSocket endpoint: ${pathname}`);
  }

  closeAuthenticatedBrowserSockets(opts: {
    readonly sessionId?: string;
    readonly excludeSessionId?: string;
    readonly code?: number;
    readonly reason?: string;
  } = {}): number {
    const code = opts.code ?? 4001;
    const reason = opts.reason ?? "Session ended";
    let closed = 0;
    for (const ws of [...this.sockets.keys()]) {
      const meta = this.socketAuth.get(ws);
      if (meta?.authMethod !== "cookie") continue;
      if (opts.sessionId && meta.sessionId !== opts.sessionId) continue;
      if (opts.excludeSessionId && meta.sessionId === opts.excludeSessionId) continue;
      safeClose(ws, code, reason);
      this.dropSocket(ws);
      closed += 1;
    }
    for (const [rawSocket, meta] of [...this.rawBrowserSockets.entries()]) {
      if (meta.authMethod !== "cookie") continue;
      if (opts.sessionId && meta.sessionId !== opts.sessionId) continue;
      if (opts.excludeSessionId && meta.sessionId === opts.excludeSessionId) continue;
      this.rawBrowserSockets.delete(rawSocket);
      if (rawSocket.destroyed) continue;
      const bytesWritten = (rawSocket as Duplex & { bytesWritten?: number }).bytesWritten ?? 0;
      if (bytesWritten > 0 && rawSocket.writable) {
        try {
          rawSocket.end(encodeServerCloseFrame(code, reason));
          const timer = setTimeout(() => {
            if (!rawSocket.destroyed) rawSocket.destroy();
          }, 250);
          timer.unref?.();
        } catch {
          rawSocket.destroy();
        }
      } else {
        rejectUpgrade(rawSocket, 401, reason);
      }
      closed += 1;
    }
    return closed;
  }

  broadcastControl(event: ControlEvent): void {
    const isLog = isLogControlEvent(event);
    const payload = JSON.stringify(event);
    for (const [ws, role] of [...this.sockets.entries()]) {
      if (role !== "control") continue;
      if (ws.readyState >= WebSocket.CLOSING) {
        this.dropSocket(ws);
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > CONTROL_DISCONNECT_BYTES) {
        safeClose(ws, 1009, "Control socket backpressure exceeded 8 MiB");
        this.dropSocket(ws);
        continue;
      }
      if (isLog && ws.bufferedAmount > CONTROL_DROP_LOG_BYTES) {
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        this.dropSocket(ws);
      }
    }
    for (const listener of [...this.controlEventListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate control-event listener failures from broadcast and peer sockets.
      }
    }
  }

  broadcastChat(event: unknown, target?: ChatSocketTarget): void {
    const payload = typeof event === "string" ? event : JSON.stringify(event);
    for (const [ws, sockTarget] of [...this.chatTargets.entries()]) {
      if (ws.readyState >= WebSocket.CLOSING) {
        this.dropSocket(ws);
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) continue;
      const isGlobal = !sockTarget.pluginId && !sockTarget.deviceId && !sockTarget.sessionId;
      const matchesDevice =
        Boolean(sockTarget.pluginId && sockTarget.deviceId) &&
        target?.pluginId === sockTarget.pluginId &&
        target?.deviceId === sockTarget.deviceId;
      const matchesSession =
        Boolean(sockTarget.sessionId) && target?.sessionId === sockTarget.sessionId;
      if (!isGlobal && !matchesDevice && !matchesSession) continue;
      if (ws.bufferedAmount > CONTROL_DISCONNECT_BYTES) {
        safeClose(ws, 1009, "Chat socket backpressure exceeded 8 MiB");
        this.dropSocket(ws);
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        this.dropSocket(ws);
      }
    }
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const ws of this.sockets.keys()) {
      safeClose(ws, 1001, "Core server shutting down");
    }
    for (const rawSocket of this.rawBrowserSockets.keys()) {
      if (!rawSocket.destroyed) rawSocket.destroy();
    }
    this.sockets.clear();
    this.rawBrowserSockets.clear();
    this.chatTargets.clear();
    this.wss.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.closeAll();
  }
}
