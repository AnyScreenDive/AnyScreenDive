import ReconnectingWebSocket from "reconnecting-websocket";
import { buildDeviceApiPath, buildDeviceToolPath, buildWsUrl } from "../lib/routes.ts";
import type { DeviceInputEvent } from "../lib/input-codec.ts";
import type {
  CapabilitiesDTO,
  ChatSessionStateDTO,
  ChatSessionSummaryDTO,
  ControlEventDTO,
  DeviceItemDTO,
  LogEntryDTO,
  PluginManifestDTO,
  ReportSummaryDTO,
  StorageQuotaDTO,
  ToolInvocationResultDTO,
  ToolkitDTO,
  WorkbenchSettingsDTO,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly fieldErrors?: Record<string, string>;
  readonly outcomeUnknown?: boolean;

  constructor(
    message: string,
    opts: { status: number; errorCode?: string; fieldErrors?: Record<string, string>; outcomeUnknown?: boolean },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.fieldErrors = opts.fieldErrors;
    this.outcomeUnknown = opts.outcomeUnknown;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, { credentials: "same-origin", ...init, headers });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const fieldErrors =
      obj.fieldErrors && typeof obj.fieldErrors === "object"
        ? Object.fromEntries(
            Object.entries(obj.fieldErrors as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined;
    throw new ApiError(
      typeof obj.error === "string" && obj.error.trim() ? obj.error : `HTTP ${res.status}`,
      {
        status: res.status,
        errorCode: typeof obj.errorCode === "string" ? obj.errorCode : undefined,
        fieldErrors,
        outcomeUnknown: Boolean(obj.outcomeUnknown),
      },
    );
  }
  return (parsed ?? {}) as T;
}

function normalizeDeviceList(raw: unknown): DeviceItemDTO[] {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray((raw as { devices?: unknown }).devices)
    ? ((raw as { devices: unknown[] }).devices)
    : Array.isArray(raw)
      ? raw
      : [];
  return list
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((entry) => {
      const caps =
        entry.capabilities && typeof entry.capabilities === "object"
          ? (entry.capabilities as Record<string, unknown>)
          : {};
      return {
        pluginId: String(entry.pluginId ?? ""),
        id: String(entry.id ?? entry.deviceId ?? ""),
        name: String(entry.name ?? entry.id ?? ""),
        platform: String(entry.platform ?? caps.platform ?? "desktop"),
        state: String(entry.state ?? "available"),
        deletable: entry.deletable === true,
        stale: entry.stale === true,
        capabilities: {
          platform: String(caps.platform ?? entry.platform ?? "desktop"),
          codecs: Array.isArray(caps.codecs) ? caps.codecs.map(String) : ["jpeg"],
          inputs: Array.isArray(caps.inputs) ? caps.inputs.map(String) : [],
          nativeWidth: typeof caps.nativeWidth === "number" ? caps.nativeWidth : 0,
          nativeHeight: typeof caps.nativeHeight === "number" ? caps.nativeHeight : 0,
        },
        meta: entry.meta && typeof entry.meta === "object" ? (entry.meta as Record<string, unknown>) : undefined,
      };
    })
    .filter((d) => d.pluginId.length > 0 && d.id.length > 0);
}

export const coreApi = {
  getCapabilities: () => requestJson<CapabilitiesDTO>("/api/v1/capabilities"),

  async listPlugins(): Promise<PluginManifestDTO[]> {
    const res = await requestJson<{ plugins?: PluginManifestDTO[] } | PluginManifestDTO[]>("/api/v1/plugins");
    if (Array.isArray(res)) return res;
    return Array.isArray(res.plugins) ? res.plugins : [];
  },

  async listDevices(): Promise<DeviceItemDTO[]> {
    const res = await requestJson<unknown>("/api/v1/devices");
    return normalizeDeviceList(res);
  },

  createDeviceInstance: (pluginId: string, config: Record<string, unknown>) =>
    requestJson<{ ok: boolean; device?: DeviceItemDTO }>(
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/devices`,
      { method: "POST", body: JSON.stringify(config) },
    ),

  deleteDeviceInstance: (pluginId: string, deviceId: string) =>
    requestJson<{ ok: boolean }>(buildDeviceApiPath(pluginId, deviceId), { method: "DELETE" }),

  sendDeviceInput: (
    pluginId: string,
    deviceId: string,
    events: readonly DeviceInputEvent[],
    expectedGeneration?: number,
  ) =>
    requestJson<{ ok: boolean; generation?: number; observedAlert?: string }>(
      buildDeviceApiPath(pluginId, deviceId, "/input"),
      {
        method: "POST",
        body: JSON.stringify({
          events,
          ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
        }),
      },
    ),

  async listDeviceTools(pluginId: string, deviceId: string): Promise<ToolkitDTO[]> {
    const res = await requestJson<{ toolkits?: ToolkitDTO[] }>(buildDeviceApiPath(pluginId, deviceId, "/tools"));
    return Array.isArray(res.toolkits) ? res.toolkits : [];
  },

  invokeDeviceTool: (
    pluginId: string,
    deviceId: string,
    toolkitId: string,
    toolName: string,
    args: Record<string, unknown>,
    generation?: number,
  ) =>
    requestJson<ToolInvocationResultDTO>(buildDeviceToolPath(pluginId, deviceId, toolkitId, toolName), {
      method: "POST",
      body: JSON.stringify({ args, ...(generation !== undefined ? { generation } : {}) }),
    }),

  getDeviceScreenshot: (pluginId: string, deviceId: string) =>
    requestJson<{
      ok: boolean;
      mimeType?: string;
      width?: number;
      height?: number;
      generation?: number;
      meta?: Record<string, unknown>;
      dataBase64?: string;
    }>(buildDeviceApiPath(pluginId, deviceId, "/screenshot")),

  async listSessions(params?: { q?: string; platform?: string }): Promise<ChatSessionSummaryDTO[]> {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.platform) sp.set("platform", params.platform);
    const qs = sp.toString();
    const res = await requestJson<{ sessions?: ChatSessionSummaryDTO[] }>(`/api/v1/sessions${qs ? `?${qs}` : ""}`);
    return Array.isArray(res.sessions) ? res.sessions : [];
  },

  getSession: (sessionId: string) =>
    requestJson<{ meta: ChatSessionSummaryDTO; state: ChatSessionStateDTO }>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    ),

  deleteSession: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),

  async listReports(): Promise<ReportSummaryDTO[]> {
    const res = await requestJson<{ reports?: ReportSummaryDTO[] }>("/api/v1/reports");
    return Array.isArray(res.reports) ? res.reports : [];
  },

  deleteReport: (reportId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/reports/${encodeURIComponent(reportId)}`, { method: "DELETE" }),

  getSettings: () => requestJson<WorkbenchSettingsDTO>("/api/v1/settings"),

  patchSettings: (patch: Record<string, unknown>) =>
    requestJson<WorkbenchSettingsDTO>("/api/v1/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  getStorage: () => requestJson<StorageQuotaDTO>("/api/v1/storage"),

  cleanupStorage: (target: "reports" | "chat_media") =>
    requestJson<{ ok: boolean; reclaimedBytes: number }>("/api/v1/storage/cleanup", {
      method: "POST",
      body: JSON.stringify({ target }),
    }),

  async getRecentLogs(limit = 100): Promise<LogEntryDTO[]> {
    const res = await requestJson<{ logs?: LogEntryDTO[] }>(`/api/v1/logs?limit=${limit}`);
    return Array.isArray(res.logs) ? res.logs : [];
  },
};

export class ControlEventSubscriber {
  private ws: ReconnectingWebSocket | null = null;
  private buffer: ControlEventDTO[] = [];
  private rafId: number | null = null;
  private hasOpenedOnce = false;

  constructor(
    private readonly onBatch: (events: ControlEventDTO[]) => void,
    private readonly onConnectionChange: (connected: boolean, reconnected: boolean) => void,
  ) {}

  connect(): void {
    if (this.ws) return;
    const socket = new ReconnectingWebSocket(buildWsUrl("/ws/control"), undefined, {
      minReconnectionDelay: 600,
      maxReconnectionDelay: 8_000,
    });
    socket.addEventListener("open", () => {
      const reconnected = this.hasOpenedOnce;
      this.hasOpenedOnce = true;
      this.onConnectionChange(true, reconnected);
    });
    socket.addEventListener("close", () => {
      this.onConnectionChange(false, false);
    });
    socket.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as ControlEventDTO;
        if (msg && typeof msg.type === "string") {
          this.buffer.push(msg);
          this.scheduleFlush();
        }
      } catch {
        /* ignore invalid payload */
      }
    });
    this.ws = socket;
  }

  private scheduleFlush(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.buffer.length === 0) return;
      const batch = this.buffer;
      this.buffer = [];
      this.onBatch(batch);
    });
  }

  disconnect(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "client_dispose");
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}

export class ChatSessionSocket {
  private ws: ReconnectingWebSocket | null = null;
  private rafId: number | null = null;
  private pendingState: ChatSessionStateDTO | null = null;

  constructor(
    private readonly pluginId: string,
    private readonly deviceId: string,
    private readonly onState: (state: ChatSessionStateDTO) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
    private readonly onError: (message: string) => void,
  ) {}

  connect(): void {
    if (this.ws) return;
    const path = `/ws/chat?pluginId=${encodeURIComponent(this.pluginId)}&deviceId=${encodeURIComponent(this.deviceId)}`;
    const socket = new ReconnectingWebSocket(buildWsUrl(path), undefined, {
      minReconnectionDelay: 600,
      maxReconnectionDelay: 8_000,
    });
    socket.addEventListener("open", () => this.onConnectionChange(true));
    socket.addEventListener("close", () => this.onConnectionChange(false));
    socket.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as Record<string, unknown>;
        if (msg.type === "state" && msg.state && typeof msg.state === "object") {
          this.pendingState = msg.state as ChatSessionStateDTO;
          if (this.rafId === null) {
            this.rafId = requestAnimationFrame(() => {
              this.rafId = null;
              if (this.pendingState) {
                const next = this.pendingState;
                this.pendingState = null;
                this.onState(next);
              }
            });
          }
        } else if (msg.type === "error" && typeof msg.message === "string") {
          this.onError(msg.message);
        }
      } catch {
        /* ignore malformed messages */
      }
    });
    this.ws = socket;
  }

  sendAction(action: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(action));
    return true;
  }

  disconnect(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "client_dispose");
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
