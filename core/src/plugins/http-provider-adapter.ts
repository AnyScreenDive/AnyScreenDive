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
  OSP_FEATURES,
  OSP_TIMEOUTS_MS,
  OSP_VERSION,
  OspImportProfilesResponseSchema,
  OspInstanceSchemaResponseSchema,
  OspListProfilesResponseSchema,
  OspLiveViewEndpointSchema,
  OspManifestSchema,
  OspUpdateProfileResponseSchema,
  ToolCallResponseSchema, ToolProgressEventSchema, decodeFrameHeader, normalizeScreenshotOptions,
  type DeviceDTO, type DeviceId, type DeviceInputEvent, type DeviceInputResponse, type DeviceLeaseRequest,
  type DeviceLeaseResponse, type DeviceScreenshotResponse, type GenerationId, type HostResumeEvent,
  type InstanceConfig, type OspCallOptions, type OspImportProfilesResponse, type OspListProfilesResponse,
  type OspLiveViewEndpoint, type OspManifest, type OspProfileImportInput, type OspResolveLiveViewOptions,
  type OspStreamSession, type OspUpdateProfileRequest, type OspUpdateProfileResponse, type OspStreamSink,
  type PluginId, type ScreenshotOptions, type ToolCallRequest, type ToolCallResponse, type ToolkitSpec,
} from "@anyscreendive/protocol";
import { isLinkLocalOrMetadataIp, isLoopbackUrl, type CoreLogger } from "../shared/utils.ts";
import { OspHttpError, type DeviceDriverPort } from "./types.ts";

export interface HttpOspPluginAdapterOptions {
  readonly pluginId: PluginId;
  readonly providerKind: "spawn-provider" | "http-provider";
  readonly baseUrl: string;
  readonly token?: string | null;
  readonly logger?: CoreLogger;
}

const WS_PING_INTERVAL_MS = 15_000;
const WS_MAX_MISSED_PONGS = 2;
const RECONNECT_MIN_MS = 750;
const RECONNECT_MAX_MS = 4_000;
const OSP_HEADER_BYTES = 12;
const TERMINAL_WS_CLOSE_CODES = new Set([4404, 4401, 4403, 1008]);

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

export function canonicalLiveViewPath(pluginId: string, deviceId: string): string {
  return `/stream/live/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/`;
}

export function sanitizeDeviceLiveView(
  device: DeviceDTO,
  pluginId: PluginId,
  canServeLiveView: boolean,
): DeviceDTO {
  const withPlugin: DeviceDTO = { ...device, pluginId: device.pluginId ?? pluginId };
  if (!withPlugin.liveView) return withPlugin;
  const expected = canonicalLiveViewPath(pluginId, withPlugin.id);
  const rawPath = withPlugin.liveView.path.trim();
  if (!canServeLiveView || (rawPath !== expected && rawPath !== expected.slice(0, -1))) {
    const { liveView: _stripped, ...rest } = withPlugin;
    return rest;
  }
  return {
    ...withPlugin,
    liveView: { ...withPlugin.liveView, path: expected },
  };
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
  private readonly logger?: CoreLogger;
  private readonly agent: Agent;
  private readonly activeSessions = new Map<OspStreamSession, OspStreamSink>();
  private supportsLiveView: boolean | null = null;

  constructor(opts: HttpOspPluginAdapterOptions) {
    this.pluginId = opts.pluginId;
    this.providerKind = opts.providerKind;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    const parsedUrl = new URL(this.baseUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Unsupported OSP provider baseUrl protocol '${parsedUrl.protocol}'; expected http: or https:`);
    }
    if (isLinkLocalOrMetadataIp(parsedUrl.hostname)) {
      throw new Error(`Refusing link-local/metadata OSP provider host '${parsedUrl.hostname}'`);
    }
    this.token = opts.token?.trim() || null;
    this.logger = opts.logger;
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

  private toHttpError(status: number, parsed: unknown): OspHttpError {
    const apiErr = ApiErrorResponseSchema.safeParse(parsed);
    if (apiErr.success) {
      return new OspHttpError({
        status,
        errorCode: apiErr.data.errorCode,
        message: apiErr.data.error,
        outcomeUnknown: apiErr.data.outcomeUnknown,
        generation: apiErr.data.generation,
        fieldErrors: apiErr.data.fieldErrors,
      });
    }
    return new OspHttpError({
      status,
      errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
      message: `OSP provider ${this.pluginId} returned HTTP ${status}`,
      outcomeUnknown: status === 504,
    });
  }

  private wrapTransportError(method: string, pathSuffix: string, err: unknown, signal?: AbortSignal): never {
    if (err instanceof OspHttpError) throw err;
    if (signal?.aborted) throw err;
    if (err instanceof DOMException && (err.name === "AbortError" || err.name === "TimeoutError")) {
      throw err;
    }
    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite) {
      throw new OspHttpError({
        status: 502,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} connection dropped during ${method} ${pathSuffix}: ${err instanceof Error ? err.message : String(err)}`,
        outcomeUnknown: true,
      });
    }
    throw err;
  }

  private async requestJsonWithStatus(
    method: string,
    pathSuffix: string,
    body: unknown | undefined,
    options?: OspCallOptions,
    allowStatuses: readonly number[] = [],
  ): Promise<{ status: number; ok: boolean; parsed: unknown }> {
    const url = new URL(pathSuffix, `${this.baseUrl}/`);
    const init: UndiciRequestInit = {
      method,
      headers: this.authHeaders(body !== undefined ? { "Content-Type": "application/json" } : undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: options?.signal,
      dispatcher: this.agent,
    };
    let resp: Awaited<ReturnType<typeof undiciFetch>>;
    let text: string;
    try {
      resp = await undiciFetch(url, init);
    } catch (err) {
      this.wrapTransportError(method, pathSuffix, err, options?.signal);
    }
    if (resp.status >= 300 && resp.status < 400) {
      void resp.body?.cancel().catch(() => {});
      throw new OspHttpError({
        status: 502,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} returned disallowed HTTP redirect (${resp.status}) for ${method} ${pathSuffix}`,
        outcomeUnknown: method !== "GET" && method !== "HEAD",
      });
    }
    try {
      text = await resp.text();
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      throw new OspHttpError({
        status: 502,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} dropped response body for ${method} ${pathSuffix}: ${err instanceof Error ? err.message : String(err)}`,
        outcomeUnknown: method !== "GET" && method !== "HEAD",
      });
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!resp.ok && !allowStatuses.includes(resp.status)) {
      throw this.toHttpError(resp.status, parsed);
    }
    return { status: resp.status, ok: resp.ok, parsed };
  }

  private async requestJson(
    method: string,
    pathSuffix: string,
    body: unknown | undefined,
    options?: OspCallOptions,
  ): Promise<unknown> {
    return (await this.requestJsonWithStatus(method, pathSuffix, body, options)).parsed;
  }

  private handleNonOkToolResponse(status: number, parsed: unknown): ToolCallResponse {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (rec.ok === false && (typeof rec.summary === "string" || typeof rec.fatal === "boolean")) {
        const toolRes = ToolCallResponseSchema.safeParse(parsed);
        if (toolRes.success) return toolRes.data;
      }
    }
    throw this.toHttpError(status, parsed);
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
    this.supportsLiveView = manifest.features.includes(OSP_FEATURES.LIVE_VIEW);
    return manifest;
  }

  async getInstanceSchema(options?: OspCallOptions): Promise<InstanceConfig | null> {
    const res = await this.requestJsonWithStatus(
      "GET",
      "instance-schema",
      undefined,
      options,
      [404, 405, 501],
    );
    if (res.ok) {
      return OspInstanceSchemaResponseSchema.parse(res.parsed).instanceConfigSchema;
    }
    return (await this.getManifest(options)).instanceConfigSchema ?? null;
  }

  private canServeLiveView(): boolean {
    return this.isLoopback && this.supportsLiveView !== false;
  }

  async resolveLiveView(
    deviceId: DeviceId,
    options?: OspResolveLiveViewOptions,
  ): Promise<OspLiveViewEndpoint | null> {
    if (!this.canServeLiveView()) return null;
    const ensure = options?.ensureStarted ? "1" : "0";
    const res = await this.requestJsonWithStatus(
      "GET",
      `devices/${encodeURIComponent(deviceId)}/live-view?ensure=${ensure}`,
      undefined,
      options,
      [404, 405, 501],
    );
    if (!res.ok || res.parsed === null) return null;
    const endpoint = OspLiveViewEndpointSchema.parse(res.parsed);
    if (endpoint.state === "ready" && (!endpoint.upstreamOrigin || !isLoopbackUrl(endpoint.upstreamOrigin))) {
      throw new OspHttpError({
        status: 502,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} returned non-loopback live-view upstreamOrigin`,
      });
    }
    return endpoint;
  }

  async listDevices(options?: OspCallOptions): Promise<DeviceDTO[]> {
    const raw = await this.requestJson("GET", "devices", undefined, options);
    const canServe = this.canServeLiveView();
    return DeviceListResponseSchema.parse(raw).devices.map((d) =>
      sanitizeDeviceLiveView(d, this.pluginId, canServe),
    );
  }

  async lease(
    deviceId: DeviceId,
    req: DeviceLeaseRequest,
    options?: OspCallOptions,
  ): Promise<DeviceLeaseResponse> {
    const res = await this.requestJsonWithStatus(
      "POST",
      `devices/${encodeURIComponent(deviceId)}/lease`,
      req,
      options,
      [404, 501],
    );
    if (!res.ok) return { ok: true, leaseId: "noop" };
    return DeviceLeaseResponseSchema.parse(res.parsed);
  }

  async releaseLease(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    await this.requestJsonWithStatus(
      "DELETE",
      `devices/${encodeURIComponent(deviceId)}/lease`,
      undefined,
      options,
      [404, 501],
    );
  }

  async screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse> {
    const qs = new URLSearchParams();
    const norm = normalizeScreenshotOptions(options);
    if (norm.maxEdge !== undefined) qs.set("maxEdge", String(norm.maxEdge));
    if (norm.quality !== undefined) qs.set("quality", String(norm.quality));
    const q = qs.toString();
    const raw = await this.requestJson("GET", `devices/${encodeURIComponent(deviceId)}/screenshot${q ? `?${q}` : ""}`, undefined, options);
    return DeviceScreenshotResponseSchema.parse(raw);
  }

  async createDevice(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO> {
    const signal = options?.signal
      ? options.timeoutMs
        ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
        : options.signal
      : options?.timeoutMs
        ? AbortSignal.timeout(options.timeoutMs)
        : undefined;
    // HTTP 200/201/202 are all accepted (202 = asynchronous provisioning).
    const res = await this.requestJsonWithStatus("POST", "devices", config, { ...options, signal });
    const created = CreateDeviceResponseSchema.parse(res.parsed).device;
    return sanitizeDeviceLiveView(created, this.pluginId, this.canServeLiveView());
  }

  async deleteDevice(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
    await this.requestJson(
      "DELETE",
      `devices/${encodeURIComponent(deviceId)}`,
      undefined,
      options,
    );
  }

  async listProfiles(options?: OspCallOptions): Promise<OspListProfilesResponse> {
    const raw = await this.requestJson("GET", "profiles", undefined, options);
    return OspListProfilesResponseSchema.parse(raw);
  }

  async importProfiles(
    profiles: readonly OspProfileImportInput[],
    options?: OspCallOptions,
  ): Promise<OspImportProfilesResponse> {
    const raw = await this.requestJson("POST", "profiles/import", { profiles }, options);
    return OspImportProfilesResponseSchema.parse(raw);
  }

  async deleteProfile(profileId: string, options?: OspCallOptions): Promise<void> {
    await this.requestJson(
      "DELETE",
      `profiles/${encodeURIComponent(profileId)}`,
      undefined,
      options,
    );
  }

  async updateProfile(
    profileId: string,
    patch: OspUpdateProfileRequest,
    options?: OspCallOptions,
  ): Promise<OspUpdateProfileResponse> {
    const raw = await this.requestJson(
      "PATCH",
      `profiles/${encodeURIComponent(profileId)}`,
      patch,
      options,
    );
    return OspUpdateProfileResponseSchema.parse(raw);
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
    const res = await this.requestJsonWithStatus(
      "GET",
      `devices/${encodeURIComponent(deviceId)}/tools`,
      undefined,
      options,
      [404, 501],
    );
    if (!res.ok) return [];
    return DeviceToolsResponseSchema.parse(res.parsed).toolkits;
  }

  async callTool(
    deviceId: DeviceId,
    toolkitId: string,
    toolName: string,
    req: ToolCallRequest,
    options?: OspCallOptions,
  ): Promise<ToolCallResponse> {
    const pathSuffix = `devices/${encodeURIComponent(deviceId)}/tools/${encodeURIComponent(toolkitId)}/${encodeURIComponent(toolName)}`;
    const url = new URL(pathSuffix, `${this.baseUrl}/`);
    let resp: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      resp = await undiciFetch(url, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          Accept: "application/x-ndjson, application/json",
        }),
        body: JSON.stringify(req),
        redirect: "manual",
        signal: options?.signal,
        dispatcher: this.agent,
      });
    } catch (err) {
      this.wrapTransportError("POST", pathSuffix, err, options?.signal);
    }
    if (resp.status >= 300 && resp.status < 400) {
      void resp.body?.cancel().catch(() => {});
      throw new OspHttpError({
        status: 502,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: `OSP provider ${this.pluginId} returned disallowed HTTP redirect (${resp.status}) for POST ${pathSuffix}`,
        outcomeUnknown: true,
      });
    }
    const contentType = resp.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/x-ndjson") && resp.body) {
      let finalRaw: unknown = null;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let buffer = "";
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let obj: unknown;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          this.logger?.warn(`OSP provider '${this.pluginId}' emitted malformed NDJSON tool frame`);
          return;
        }
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
        const rec = obj as Record<string, unknown>;
        if (rec.type === "progress" || (typeof rec.ok !== "boolean" && typeof rec.text === "string")) {
          const ev = ToolProgressEventSchema.safeParse(rec);
          if (ev.success) options?.onProgress?.(ev.data);
          return;
        }
        if (typeof rec.ok === "boolean") {
          finalRaw = rec;
        } else if (rec.type === "result" && rec.result && typeof rec.result === "object") {
          finalRaw = rec.result;
        }
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            processLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) processLine(buffer);
      } catch (err) {
        this.wrapTransportError("POST", pathSuffix, err, options?.signal);
      } finally {
        reader.releaseLock();
      }
      if (finalRaw === null) {
        throw new OspHttpError({
          status: resp.ok ? 502 : resp.status,
          errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
          message: `OSP provider ${this.pluginId} ended NDJSON tool stream without a result`,
          outcomeUnknown: true,
        });
      }
      return resp.ok
        ? ToolCallResponseSchema.parse(finalRaw)
        : this.handleNonOkToolResponse(resp.status, finalRaw);
    }

    let text: string;
    try {
      text = await resp.text();
    } catch (err) {
      this.wrapTransportError("POST", pathSuffix, err, options?.signal);
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return resp.ok
      ? ToolCallResponseSchema.parse(parsed)
      : this.handleNonOkToolResponse(resp.status, parsed);
  }

  subscribeDeviceEvents(onChange: () => void, signal: AbortSignal): void {
    const run = async () => {
      let attempt = 0;
      while (!signal.aborted) {
        try {
          const url = new URL("events", `${this.baseUrl}/`);
          const resp = await undiciFetch(url, {
            method: "GET",
            headers: this.authHeaders({ Accept: "text/event-stream" }),
            signal,
            dispatcher: this.agent,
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
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, jitteredBackoffMs(attempt));
          timer.unref?.();
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    };
    void run();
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
    let latestStreamModeMessage: string | null = null;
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
        if (isBinary) {
          const bytes =
            data instanceof Buffer
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : Array.isArray(data)
                ? new Uint8Array(Buffer.concat(data))
                : new Uint8Array(data);
          if (bytes.byteLength < OSP_HEADER_BYTES) {
            this.logger?.warn(
              `Dropping short binary OSP frame (${bytes.byteLength}B) from '${this.pluginId}:${deviceId}'`,
            );
            return;
          }
          try {
            const header = decodeFrameHeader(bytes, 0);
            if (OSP_HEADER_BYTES + header.payloadSize !== bytes.byteLength) {
              this.logger?.warn(
                `Dropping misaligned binary OSP frame (header=${OSP_HEADER_BYTES + header.payloadSize}B, got=${bytes.byteLength}B) from '${this.pluginId}:${deviceId}'`,
              );
              return;
            }
          } catch (err) {
            this.logger?.warn(
              `Dropping invalid binary OSP frame from '${this.pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
          }
          try {
            sink.sendBinary(bytes);
          } catch (err) {
            this.logger?.warn(
              `OSP sink.sendBinary failed for '${this.pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          return;
        }
        try {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
          try {
            sink.sendJson(parsed);
          } catch (err) {
            this.logger?.warn(
              `OSP sink.sendJson failed for '${this.pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } catch (err) {
          this.logger?.warn(
            `Dropping malformed JSON frame from '${this.pluginId}:${deviceId}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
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

  async notifyHostResume(ev: HostResumeEvent): Promise<void> {
    try {
      await this.requestJson("POST", "host-resume", { reason: ev.reason }, {
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Optional OSP endpoint: swallow 404/405/network errors.
    }
  }

  async stop(opts?: { closeSinks?: boolean; reconnectingMessage?: string }): Promise<void> {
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
    await this.agent.close();
  }
}
