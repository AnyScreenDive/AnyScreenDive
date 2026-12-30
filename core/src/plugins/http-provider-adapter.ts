import WebSocket from "ws";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import {
  ApiErrorResponseSchema,
  CORE_ERROR_CODES,
  CreateDeviceResponseSchema,
  DeviceInputResponseSchema,
  DeviceLeaseResponseSchema,
  DeviceListResponseSchema,
  DeviceScreenshotResponseSchema,
  DeviceToolsResponseSchema,
  OSP_TIMEOUTS_MS,
  OSP_VERSION,
  OspManifestSchema,
  ToolCallResponseSchema,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type HostResumeEvent,
  type OspCallOptions,
  type OspManifest,
  type OspStreamSession,
  type OspStreamSink,
  type PluginId,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import { isLoopbackUrl } from "../shared/utils.ts";
import { OspHttpError, type DeviceDriverPort } from "./types.ts";

export interface HttpOspPluginAdapterOptions {
  readonly pluginId: PluginId;
  readonly providerKind: "spawn-provider" | "http-provider";
  readonly baseUrl: string;
  readonly token?: string | null;
}

const WS_PING_INTERVAL_MS = 15_000;
const WS_MAX_MISSED_PONGS = 2;
const RECONNECT_MIN_MS = 750;
const RECONNECT_MAX_MS = 4_000;

function toWsUrl(baseUrl: string, pathSuffix: string): string {
  const url = new URL(pathSuffix, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function jitteredBackoffMs(attempt: number): number {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(base * jitter);
}

/**
 * Shared OSP v1 HTTP/WebSocket driver adapter used identically by both
 * `spawn-provider` children and external `http-provider` services.
 */
export class HttpOspPluginAdapter implements DeviceDriverPort {
  readonly pluginId: PluginId;
  readonly providerKind: "spawn-provider" | "http-provider";
  readonly baseUrl: string;
  readonly isLoopback: boolean;
  private readonly token: string | null;
  private readonly agent: Agent;
  private readonly activeSessions = new Map<OspStreamSession, OspStreamSink>();

  constructor(opts: HttpOspPluginAdapterOptions) {
    this.pluginId = opts.pluginId;
    this.providerKind = opts.providerKind;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token?.trim() || null;
    this.isLoopback = isLoopbackUrl(this.baseUrl);
    const maxTimeout = OSP_TIMEOUTS_MS.TOOL_MAX + OSP_TIMEOUTS_MS.TOOL_CLIENT_MARGIN;
    this.agent = new Agent({
      connectTimeout: 10_000,
      headersTimeout: maxTimeout,
      bodyTimeout: maxTimeout,
    });
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  private async requestJson(
    method: string,
    pathSuffix: string,
    body: unknown | undefined,
    options?: OspCallOptions,
  ): Promise<unknown> {
    const url = new URL(pathSuffix, `${this.baseUrl}/`);
    const init: UndiciRequestInit = {
      method,
      headers: this.authHeaders(body !== undefined ? { "Content-Type": "application/json" } : undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: options?.signal,
      ...(this.isLoopback ? { dispatcher: this.agent } : { dispatcher: this.agent }),
    };
    const resp = await undiciFetch(url, init);
    const text = await resp.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!resp.ok) {
      const apiErr = ApiErrorResponseSchema.safeParse(parsed);
      if (apiErr.success) {
        throw new OspHttpError({
          status: resp.status,
          errorCode: apiErr.data.errorCode,
          message: apiErr.data.error,
          outcomeUnknown: apiErr.data.outcomeUnknown,
          generation: apiErr.data.generation,
          fieldErrors: apiErr.data.fieldErrors,
        });
      }
      throw new OspHttpError({
        status: resp.status,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} returned HTTP ${resp.status}`,
        outcomeUnknown: resp.status === 504,
      });
    }
    return parsed;
  }

  async getManifest(options?: OspCallOptions): Promise<OspManifest> {
    const raw = await this.requestJson("GET", "manifest", undefined, options);
    const manifest = OspManifestSchema.parse(raw);
    if (manifest.ospVersion !== OSP_VERSION) {
      throw new OspHttpError({
        status: 400,
        errorCode: CORE_ERROR_CODES.UNSUPPORTED_OSP_VERSION,
        message: `Unsupported OSP version: ${String(manifest.ospVersion)}`,
      });
    }
    if (manifest.pluginId !== this.pluginId) {
      throw new OspHttpError({
        status: 400,
        errorCode: CORE_ERROR_CODES.BAD_REQUEST,
        message: `Manifest pluginId '${manifest.pluginId}' does not match expected '${this.pluginId}'`,
      });
    }
    return manifest;
  }

  async listDevices(options?: OspCallOptions): Promise<DeviceDTO[]> {
    const raw = await this.requestJson("GET", "devices", undefined, options);
    return DeviceListResponseSchema.parse(raw).devices.map((d) => ({
      ...d,
      pluginId: d.pluginId ?? this.pluginId,
    }));
  }

  async lease(
    deviceId: DeviceId,
    req: DeviceLeaseRequest,
    options?: OspCallOptions,
  ): Promise<DeviceLeaseResponse> {
    const raw = await this.requestJson(
      "POST",
      `devices/${encodeURIComponent(deviceId)}/lease`,
      req,
      options,
    );
    return DeviceLeaseResponseSchema.parse(raw);
  }

  async releaseLease(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    await this.requestJson(
      "DELETE",
      `devices/${encodeURIComponent(deviceId)}/lease`,
      undefined,
      options,
    );
  }

  async screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse> {
    const raw = await this.requestJson(
      "GET",
      `devices/${encodeURIComponent(deviceId)}/screenshot`,
      undefined,
      options,
    );
    return DeviceScreenshotResponseSchema.parse(raw);
  }

  async createDevice(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO> {
    const raw = await this.requestJson("POST", "devices", config, options);
    const created = CreateDeviceResponseSchema.parse(raw).device;
    return { ...created, pluginId: created.pluginId ?? this.pluginId };
  }

  async deleteDevice(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    await this.requestJson(
      "DELETE",
      `devices/${encodeURIComponent(deviceId)}`,
      undefined,
      options,
    );
  }

  async sendInput(
    deviceId: DeviceId,
    events: DeviceInputEvent[],
    expectedGeneration?: GenerationId,
    options?: OspCallOptions,
  ): Promise<DeviceInputResponse> {
    const raw = await this.requestJson(
      "POST",
      `devices/${encodeURIComponent(deviceId)}/input`,
      { events, ...(expectedGeneration !== undefined ? { expectedGeneration } : {}) },
      options,
    );
    return DeviceInputResponseSchema.parse(raw);
  }

  async listTools(deviceId: DeviceId, options?: OspCallOptions): Promise<ToolkitSpec[]> {
    const raw = await this.requestJson(
      "GET",
      `devices/${encodeURIComponent(deviceId)}/tools`,
      undefined,
      options,
    );
    return DeviceToolsResponseSchema.parse(raw).toolkits;
  }

  async callTool(
    deviceId: DeviceId,
    toolkitId: string,
    toolName: string,
    req: ToolCallRequest,
    options?: OspCallOptions,
  ): Promise<ToolCallResponse> {
    const raw = await this.requestJson(
      "POST",
      `devices/${encodeURIComponent(deviceId)}/tools/${encodeURIComponent(toolkitId)}/${encodeURIComponent(toolName)}`,
      req,
      options,
    );
    return ToolCallResponseSchema.parse(raw);
  }

  async openStream(
    deviceId: DeviceId,
    sink: OspStreamSink,
    options?: OspCallOptions,
  ): Promise<OspStreamSession> {
    const wsUrl = toWsUrl(`${this.baseUrl}/`, `devices/${encodeURIComponent(deviceId)}/stream`);
    let closed = false;
    let initialOpened = false;
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let missedPongs = 0;
    let reconnectAttempt = 0;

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

    let resolveInitial: (() => void) | null = null;
    let rejectInitial: ((err: Error) => void) | null = null;
    const initialOpenPromise = new Promise<void>((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });

    const connect = () => {
      if (closed || options?.signal?.aborted) return;
      const socket = new WebSocket(wsUrl, {
        headers: this.authHeaders(),
        handshakeTimeout: 5_000,
      });
      ws = socket;

      socket.on("open", () => {
        missedPongs = 0;
        reconnectAttempt = 0;
        if (!initialOpened) {
          initialOpened = true;
          resolveInitial?.();
          resolveInitial = null;
          rejectInitial = null;
        }
        pingTimer = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (missedPongs >= WS_MAX_MISSED_PONGS) {
            socket.terminate();
            return;
          }
          missedPongs += 1;
          socket.ping();
        }, WS_PING_INTERVAL_MS);
        pingTimer.unref?.();
      });

      socket.on("pong", () => {
        missedPongs = 0;
      });

      socket.on("message", (data, isBinary) => {
        if (closed) return;
        if (isBinary) {
          const bytes =
            data instanceof Buffer
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : Array.isArray(data)
                ? new Uint8Array(Buffer.concat(data))
                : new Uint8Array(data);
          sink.sendBinary(bytes);
          return;
        }
        try {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
          sink.sendJson(parsed);
        } catch {}
      });

      socket.on("close", (code, reasonBuf) => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ws === socket) ws = null;
        if (!initialOpened) {
          const reject = rejectInitial;
          resolveInitial = null;
          rejectInitial = null;
          if (reject) {
            const msg = reasonBuf?.toString() || `WebSocket closed before open (code=${code})`;
            reject(new Error(`OSP stream '${this.pluginId}:${deviceId}' handshake failed: ${msg}`));
          }
          return;
        }
        if (closed || options?.signal?.aborted) return;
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

    const closeInternal = async (notifySink: boolean, code = 1000, reason = "stream closed") => {
      if (closed) return;
      closed = true;
      clearTimers();
      options?.signal?.removeEventListener("abort", onAbort);
      this.activeSessions.delete(session);
      const socket = ws;
      ws = null;
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
      if (notifySink) {
        sink.close(code, reason);
      }
    };

    const session: OspStreamSession = {
      handleInput: async (event, opts) => {
        if (opts?.signal?.aborted) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(event));
          return;
        }
        await this.sendInput(deviceId, [event], undefined, opts);
      },
      handleBinaryInput: (packet, opts) => {
        if (opts?.signal?.aborted) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(packet, { binary: true });
        }
      },
      handleControl: (message) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(message));
        }
      },
      requestKeyframe: () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "request_keyframe" }));
        }
      },
      close: () => closeInternal(false),
    };

    const onAbort = () => {
      if (!initialOpened && rejectInitial) {
        const reject = rejectInitial;
        resolveInitial = null;
        rejectInitial = null;
        reject(options?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      }
      void closeInternal(true, 1000, "aborted");
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    this.activeSessions.set(session, sink);
    connect();

    try {
      await initialOpenPromise;
      return session;
    } catch (err) {
      await closeInternal(false);
      throw err;
    }
  }

  async notifyHostResume(ev: HostResumeEvent): Promise<void> {
    try {
      await this.requestJson("POST", "host-resume", { reason: ev.reason }, {
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Optional OSP endpoint: swallow 404/405/network errors.
    }
  }

  async stop(): Promise<void> {
    const entries = [...this.activeSessions.entries()];
    this.activeSessions.clear();
    await Promise.allSettled(
      entries.map(async ([session, sink]) => {
        await session.close();
        sink.close(1000, "adapter stopped");
      }),
    );
    await this.agent.close();
  }
}
