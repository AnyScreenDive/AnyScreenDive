import { type Agent, fetch as undiciFetch } from "undici";
import WebSocket, { type RawData } from "ws";
import {
  decodeFrameHeader,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type GenerationId,
  type OspCallOptions,
  type OspStreamSession,
  type OspStreamSink,
  type PluginId,
} from "@anyscreendive/protocol";
import type { CoreLogger } from "../shared/utils.ts";

const WS_PING_INTERVAL_MS = 15_000;
const WS_MAX_MISSED_PONGS = 2;
const RECONNECT_MIN_MS = 750;
const RECONNECT_MAX_MS = 4_000;
const OSP_HEADER_BYTES = 12;
const TERMINAL_WS_CLOSE_CODES = new Set([4404, 4401, 4403, 1008]);

export interface OspStreamStopOptions {
  readonly closeSinks?: boolean;
  readonly reconnectingMessage?: string;
}

export interface OspDeviceEventsOptions {
  readonly baseUrl: string;
  readonly agent: Agent;
  readonly authHeaders: (extra?: Record<string, string>) => Record<string, string>;
}

export interface HttpOspStreamBridgeOptions {
  readonly pluginId: PluginId;
  readonly baseUrl: string;
  readonly authHeaders: (extra?: Record<string, string>) => Record<string, string>;
  readonly sendInput: (
    deviceId: DeviceId,
    events: DeviceInputEvent[],
    expectedGeneration?: GenerationId,
    options?: OspCallOptions,
  ) => Promise<DeviceInputResponse>;
  readonly logger?: CoreLogger;
}

export function toWsUrl(baseUrl: string, pathSuffix: string): string {
  const url = new URL(pathSuffix, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function jitteredBackoffMs(attempt: number): number {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(base * jitter);
}

function waitForBackoff(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Buffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return new Uint8Array(Buffer.concat(data));
  }
  return new Uint8Array(data);
}

function forwardWsMessage(
  data: RawData,
  isBinary: boolean,
  sink: OspStreamSink,
  pluginId: PluginId,
  deviceId: DeviceId,
  logger?: CoreLogger,
): void {
  if (isBinary) {
    const bytes = rawDataToUint8Array(data);
    if (bytes.byteLength < OSP_HEADER_BYTES) {
      logger?.warn(
        `Dropping short binary OSP frame (${bytes.byteLength}B) from '${pluginId}:${deviceId}'`,
      );
      return;
    }
    try {
      const header = decodeFrameHeader(bytes, 0);
      if (OSP_HEADER_BYTES + header.payloadSize !== bytes.byteLength) {
        logger?.warn(
          `Dropping misaligned binary OSP frame (header=${OSP_HEADER_BYTES + header.payloadSize}B, got=${bytes.byteLength}B) from '${pluginId}:${deviceId}'`,
        );
        return;
      }
    } catch (err) {
      logger?.warn(
        `Dropping invalid binary OSP frame from '${pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    try {
      sink.sendBinary(bytes);
    } catch (err) {
      logger?.warn(
        `OSP sink.sendBinary failed for '${pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  try {
    const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
    try {
      sink.sendJson(parsed);
    } catch (err) {
      logger?.warn(
        `OSP sink.sendJson failed for '${pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } catch (err) {
    logger?.warn(
      `Dropping malformed JSON frame from '${pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function subscribeOspDeviceEvents(
  ctx: OspDeviceEventsOptions,
  onChange: () => void,
  signal: AbortSignal,
): void {
  const run = async () => {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const url = new URL("events", `${ctx.baseUrl}/`);
        const resp = await undiciFetch(url, {
          method: "GET",
          headers: ctx.authHeaders({ Accept: "text/event-stream" }),
          signal,
          dispatcher: ctx.agent,
        });
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) return;
        if (!resp.ok || !resp.body) {
          throw new Error(`HTTP ${resp.status}`);
        }
        attempt = 0;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let buffer = "";
        let hasEventData = false;
        try {
          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl = buffer.indexOf("\n");
            while (nl >= 0) {
              const line = buffer.slice(0, nl).replace(/\r$/, "");
              buffer = buffer.slice(nl + 1);
              if (!line) {
                if (hasEventData) {
                  hasEventData = false;
                  onChange();
                }
              } else if (line.startsWith("data:") || line.startsWith("event:")) {
                hasEventData = true;
              }
              nl = buffer.indexOf("\n");
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        if (signal.aborted) return;
      }
      attempt += 1;
      await waitForBackoff(jitteredBackoffMs(attempt), signal);
    }
  };
  void run();
}

/**
 * Manages OSP v1 WebSocket device streams (handshake, keepalive ping/pong,
 * exponential reconnect backoff, 12-byte/53-bit PTS binary frame validation,
 * and control/input forwarding) for {@link HttpOspPluginAdapter}.
 */
export class HttpOspStreamBridge {
  private readonly pluginId: PluginId;
  private readonly baseUrl: string;
  private readonly authHeaders: (extra?: Record<string, string>) => Record<string, string>;
  private readonly sendInput: HttpOspStreamBridgeOptions["sendInput"];
  private readonly logger?: CoreLogger;
  private readonly activeSessions = new Map<OspStreamSession, OspStreamSink>();

  constructor(opts: HttpOspStreamBridgeOptions) {
    this.pluginId = opts.pluginId;
    this.baseUrl = opts.baseUrl;
    this.authHeaders = opts.authHeaders;
    this.sendInput = opts.sendInput;
    this.logger = opts.logger;
  }

  async openStream(
    deviceId: DeviceId,
    sink: OspStreamSink,
    options?: OspCallOptions,
  ): Promise<OspStreamSession> {
    if (options?.signal?.aborted) {
      sink.close(1001, "aborted");
      throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const wsUrl = toWsUrl(`${this.baseUrl}/`, `devices/${encodeURIComponent(deviceId)}/stream`);
    let closed = false;
    let initialOpened = false;
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let missedPongs = 0;
    let reconnectAttempt = 0;
    let resolveInitial: (() => void) | null = null;
    let rejectInitial: ((err: Error) => void) | null = null;
    let latestStreamModeMessage: string | null = null;

    const initialOpenPromise = new Promise<void>((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });

    const clearTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const sessionDisposables = new DisposableStack();

    const closeInternal = async (
      notifySink: boolean,
      code = 1000,
      reason = "stream closed",
    ): Promise<void> => {
      if (closed) return;
      closed = true;
      sessionDisposables.dispose();
      if (notifySink) {
        try {
          sink.close(code, reason);
        } catch {
          // Ignore sink close errors.
        }
      }
    };

    const safeWsSend = (payload: string | Uint8Array, binary = false): void => {
      const socket = ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (binary) socket.send(payload, { binary: true });
        else socket.send(payload);
      } catch (err) {
        this.logger?.warn(
          `OSP ws.send failed for '${this.pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
        );
        socket.terminate();
      }
    };

    const connect = () => {
      reconnectTimer = null;
      if (closed || options?.signal?.aborted) return;
      const socket = new WebSocket(wsUrl, {
        headers: this.authHeaders(),
        handshakeTimeout: 5_000,
      });
      ws = socket;

      socket.on("open", () => {
        if (closed) {
          socket.terminate();
          return;
        }
        const isReconnect = initialOpened;
        missedPongs = 0;
        reconnectAttempt = 0;
        if (!initialOpened) {
          initialOpened = true;
          options?.signal?.removeEventListener("abort", onAbort);
          resolveInitial?.();
          resolveInitial = null;
          rejectInitial = null;
        }
        if (isReconnect && latestStreamModeMessage && ws === socket && socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(latestStreamModeMessage);
          } catch {
            socket.terminate();
            return;
          }
        }
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (missedPongs >= WS_MAX_MISSED_PONGS) {
            socket.terminate();
            return;
          }
          missedPongs += 1;
          try {
            socket.ping();
          } catch {
            socket.terminate();
          }
        }, WS_PING_INTERVAL_MS);
        pingTimer.unref?.();
      });

      socket.on("pong", () => {
        missedPongs = 0;
      });

      socket.on("message", (data, isBinary) => {
        if (closed) return;
        forwardWsMessage(data, isBinary, sink, this.pluginId, deviceId, this.logger);
      });

      socket.on("close", (code, reasonBuf) => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ws === socket) ws = null;
        const reasonStr = reasonBuf?.toString() || "";
        if (!initialOpened) {
          const reject = rejectInitial;
          resolveInitial = null;
          rejectInitial = null;
          if (reject) {
            const msg = reasonStr || `WebSocket closed before open (code=${code})`;
            reject(new Error(`OSP stream '${this.pluginId}:${deviceId}' handshake failed: ${msg}`));
          }
          return;
        }
        if (closed) return;
        if (TERMINAL_WS_CLOSE_CODES.has(code)) {
          void closeInternal(true, code, reasonStr || `stream closed (${code})`);
          return;
        }
        try {
          sink.sendJson({
            type: "error",
            errorCode: "STREAM_RECONNECTING",
            message: reasonStr || `Upstream stream dropped (code=${code}); reconnecting`,
            recoverable: true,
          });
        } catch {
          // Ignore sink errors during transient reconnect notification.
        }
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connect, jitteredBackoffMs(reconnectAttempt));
        reconnectTimer.unref?.();
      });

      socket.on("error", (err) => {
        if (!initialOpened && rejectInitial) {
          const reject = rejectInitial;
          resolveInitial = null;
          rejectInitial = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    const session: OspStreamSession = {
      handleInput: async (event, opts) => {
        if (opts?.signal?.aborted) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          safeWsSend(JSON.stringify(event));
          return;
        }
        await this.sendInput(deviceId, [event], undefined, opts);
      },
      handleBinaryInput: (packet, opts) => {
        if (opts?.signal?.aborted) return;
        safeWsSend(packet, true);
      },
      handleControl: (message) => {
        const serialized = JSON.stringify(message);
        if (message.type === "set_stream_mode") {
          latestStreamModeMessage = serialized;
        }
        safeWsSend(serialized);
      },
      requestKeyframe: () => {
        safeWsSend(JSON.stringify({ type: "request_keyframe" }));
      },
      close: () => closeInternal(false),
    };

    const onAbort = () => {
      if (initialOpened) return;
      if (rejectInitial) {
        const reject = rejectInitial;
        resolveInitial = null;
        rejectInitial = null;
        reject(options?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      }
      void closeInternal(true, 1001, "aborted");
    };

    sessionDisposables.defer(() => {
      clearTimers();
      options?.signal?.removeEventListener("abort", onAbort);
      this.activeSessions.delete(session);
      const socket = ws;
      ws = null;
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
    });

    options?.signal?.addEventListener("abort", onAbort, { once: true });
    this.activeSessions.set(session, sink);
    connect();

    try {
      await initialOpenPromise;
      options?.signal?.removeEventListener("abort", onAbort);
      return session;
    } catch (err) {
      await closeInternal(false);
      throw err;
    }
  }

  async stop(opts?: OspStreamStopOptions): Promise<void> {
    const closeSinks = opts?.closeSinks ?? true;
    const entries = [...this.activeSessions.entries()];
    this.activeSessions.clear();
    await Promise.allSettled(
      entries.map(async ([session, sink]) => {
        await session.close();
        if (closeSinks) {
          try {
            sink.close(1000, "adapter stopped");
          } catch {
            // Ignore sink close errors during adapter shutdown.
          }
        } else if (opts?.reconnectingMessage) {
          try {
            sink.sendJson({
              type: "error",
              errorCode: "STREAM_RECONNECTING",
              message: opts.reconnectingMessage,
              recoverable: true,
            });
          } catch {
            // Ignore sink errors while restarting spawn-provider.
          }
        }
      }),
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }
}
