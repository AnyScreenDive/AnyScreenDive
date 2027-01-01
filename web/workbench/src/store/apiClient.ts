import ReconnectingWebSocket from "reconnecting-websocket";
import { buildDeviceApiPath, buildDeviceToolPath, buildWsUrl } from "../lib/routes.ts";
import type { DeviceInputEvent } from "../lib/input-codec.ts";
import type {
  CapabilitiesDTO,
  ChatSessionStateDTO,
  ChatSessionSummaryDTO,
  ControlEventDTO,
  DeviceItemDTO,
  LlmEndpointDraftDTO,
  LlmHealthDTO,
  LlmListModelsResponseDTO,
  LlmTestResponseDTO,
  LogEntryDTO,
  PluginManifestDTO,
  ReportSummaryDTO,
  SkillsInventoryDTO,
  StorageQuotaDTO,
  ToolInvocationResultDTO,
  ToolkitDTO,
  WorkbenchSettingsDTO,
} from "./types.ts";

export type TlsTier = "custom" | "acme" | "tailscale" | "local-ca" | "off";

export interface AuthStatusDTO {
  readonly ok: boolean;
  readonly authenticated: boolean;
  readonly tlsEnabled: boolean;
  readonly tlsTier: TlsTier;
  readonly caAvailable: boolean;
  readonly caCertUrl: string | null;
  readonly caFingerprintSha256?: string | null;
  readonly passwordConfigured?: boolean;
  readonly setupRequired?: boolean;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly fieldErrors?: Record<string, string>;
  readonly outcomeUnknown?: boolean;
  readonly retryAfterSec?: number;

  constructor(
    message: string,
    opts: {
      status: number;
      errorCode?: string;
      fieldErrors?: Record<string, string>;
      outcomeUnknown?: boolean;
      retryAfterSec?: number;
    },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.fieldErrors = opts.fieldErrors;
    this.outcomeUnknown = opts.outcomeUnknown;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

export interface SessionListPage {
  readonly sessions: ChatSessionSummaryDTO[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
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
    const retryRaw = Number(res.headers.get("Retry-After"));
    const retryAfterSec = Number.isFinite(retryRaw) && retryRaw > 0 ? Math.ceil(retryRaw) : undefined;
    throw new ApiError(
      typeof obj.error === "string" && obj.error.trim() ? obj.error : `HTTP ${res.status}`,
      {
        status: res.status,
        errorCode: typeof obj.errorCode === "string" ? obj.errorCode : undefined,
        fieldErrors,
        outcomeUnknown: Boolean(obj.outcomeUnknown),
        retryAfterSec,
      },
    );
  }
  return (parsed ?? {}) as T;
}

export function normalizeDeviceList(raw: unknown): DeviceItemDTO[] {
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
      const rawLive =
        entry.liveView && typeof entry.liveView === "object"
          ? (entry.liveView as Record<string, unknown>)
          : null;
      const liveView =
        rawLive && typeof rawLive.path === "string" && rawLive.path.trim()
          ? {
              path: rawLive.path.trim(),
              state: typeof rawLive.state === "string" ? rawLive.state : "ready",
              ...(typeof rawLive.error === "string" ? { error: rawLive.error } : {}),
            }
          : undefined;
      return {
        pluginId: String(entry.pluginId ?? ""),
        id: String(entry.id ?? entry.deviceId ?? ""),
        name: String(entry.name ?? entry.id ?? ""),
        platform: String(entry.platform ?? caps.platform ?? "desktop"),
        state: String(entry.state ?? "available"),
        deletable: entry.deletable === true,
        stale: entry.stale === true,
        ...(liveView ? { liveView } : {}),
        capabilities: {
          platform: String(caps.platform ?? entry.platform ?? "desktop"),
          codecs: Array.isArray(caps.codecs) ? caps.codecs.map(String) : ["jpeg"],
          inputs: Array.isArray(caps.inputs) ? caps.inputs.map(String) : [],
          nativeWidth: typeof caps.nativeWidth === "number" ? caps.nativeWidth : 0,
          nativeHeight: typeof caps.nativeHeight === "number" ? caps.nativeHeight : 0,
          ...(typeof caps.logicalWidth === "number" ? { logicalWidth: caps.logicalWidth } : {}),
          ...(typeof caps.logicalHeight === "number" ? { logicalHeight: caps.logicalHeight } : {}),
          ...(typeof caps.scaleFactor === "number" ? { scaleFactor: caps.scaleFactor } : {}),
        },
        meta: entry.meta && typeof entry.meta === "object" ? (entry.meta as Record<string, unknown>) : undefined,
      };
    })
    .filter((d) => d.pluginId.length > 0 && d.id.length > 0);
}

export const coreApi = {
  getAuthStatus: () => requestJson<AuthStatusDTO>("/api/v1/auth/status"),

  loginWithToken: (token: string) =>
    requestJson<{ ok: boolean }>("/api/v1/auth/session", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  loginWithPassword: (password: string) =>
    requestJson<{ ok: boolean }>("/api/v1/auth/session", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),

  setupPassword: (password: string, confirmPassword: string) =>
    requestJson<{ ok: boolean }>("/api/v1/auth/setup-password", {
      method: "POST",
      body: JSON.stringify({ password, confirmPassword }),
    }),

  changePassword: (currentPassword: string, newPassword: string, confirmPassword: string) =>
    requestJson<{ ok: boolean }>("/api/v1/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
    }),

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
      `/api/v1/devices/${encodeURIComponent(pluginId)}`,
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

  async listSessionsPage(params?: {
    q?: string;
    platform?: string;
    pluginId?: string;
    deviceId?: string;
    limit?: number;
    offset?: number;
  }): Promise<SessionListPage> {
    const limit = Math.max(1, Math.min(500, Math.trunc(params?.limit ?? 200)));
    const offset = Math.max(0, Math.trunc(params?.offset ?? 0));
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.platform) sp.set("platform", params.platform);
    if (params?.pluginId) sp.set("pluginId", params.pluginId);
    if (params?.deviceId) sp.set("deviceId", params.deviceId);
    sp.set("limit", String(limit));
    if (offset > 0) sp.set("offset", String(offset));
    const res = await requestJson<{
      sessions?: ChatSessionSummaryDTO[];
      total?: number;
      limit?: number;
      offset?: number;
      hasMore?: boolean;
    }>(`/api/v1/sessions?${sp.toString()}`);
    const sessions = Array.isArray(res.sessions) ? res.sessions : [];
    const total =
      typeof res.total === "number" && Number.isFinite(res.total)
        ? Math.max(0, Math.trunc(res.total))
        : offset + sessions.length;
    return {
      sessions,
      total,
      limit: typeof res.limit === "number" && Number.isFinite(res.limit) ? res.limit : limit,
      offset: typeof res.offset === "number" && Number.isFinite(res.offset) ? res.offset : offset,
      hasMore: typeof res.hasMore === "boolean" ? res.hasMore : offset + sessions.length < total,
    };
  },

  async listSessions(params?: {
    q?: string;
    platform?: string;
    pluginId?: string;
    deviceId?: string;
    limit?: number;
    offset?: number;
  }): Promise<ChatSessionSummaryDTO[]> {
    const page = await coreApi.listSessionsPage({ ...params, limit: params?.limit ?? 200 });
    return page.sessions;
  },

  async getSession(sessionId: string): Promise<{ meta: ChatSessionSummaryDTO; state: ChatSessionStateDTO; rawMessages: readonly Record<string, unknown>[] }> {
    const raw = await requestJson<Record<string, unknown>>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
    );
    if (raw.meta && typeof raw.meta === "object" && raw.state && typeof raw.state === "object") {
      const st = raw.state as { messages?: readonly Record<string, unknown>[] };
      return {
        ...(raw as { meta: ChatSessionSummaryDTO; state: ChatSessionStateDTO }),
        rawMessages: Array.isArray(st.messages) ? st.messages : [],
      };
    }
    const proj = (raw.session && typeof raw.session === "object" ? raw.session : raw) as Record<string, unknown>;
    const rawMessages = Array.isArray(proj.messages) ? (proj.messages as Array<Record<string, unknown>>) : [];
    const messages = rawMessages.map((m, idx) => {
      let text = "";
      if (typeof m.text === "string") text = m.text;
      else if (typeof m.content === "string") text = m.content;
      else if (Array.isArray(m.content)) {
        text = m.content
          .map((part) => (typeof part === "string" ? part : (part as { text?: string })?.text ?? ""))
          .filter(Boolean)
          .join("\n");
      }
      const role: "user" | "assistant" | "system" =
        m.role === "user" || m.role === "assistant" || m.role === "system" ? m.role : "assistant";
      return {
        id: typeof m.id === "string" ? m.id : `msg-${idx}`,
        role,
        text,
        thinking: typeof m.thinking === "string" ? m.thinking : undefined,
        createdAt: typeof m.createdAt === "string" ? m.createdAt : undefined,
      };
    });
    const resolvedId = typeof proj.sessionId === "string" ? proj.sessionId : sessionId;
    const updatedMs = typeof proj.updatedAtMs === "number" ? proj.updatedAtMs : undefined;
    const meta: ChatSessionSummaryDTO = {
      sessionId: resolvedId,
      title: typeof proj.title === "string" && proj.title.trim() ? proj.title : resolvedId,
      pluginId: typeof proj.pluginId === "string" ? proj.pluginId : undefined,
      deviceId: typeof proj.deviceId === "string" ? proj.deviceId : undefined,
      platform: typeof proj.platform === "string" ? proj.platform : undefined,
      updatedAt:
        typeof proj.updatedAt === "string"
          ? proj.updatedAt
          : updatedMs
            ? new Date(updatedMs).toISOString()
            : undefined,
      messageCount: messages.length,
      status: typeof proj.status === "string" ? proj.status : proj.isRunning === true ? "running" : undefined,
      lastOutcome:
        proj.lastOutcome === "pass" || proj.lastOutcome === "fail" || proj.lastOutcome === "inconclusive"
          ? proj.lastOutcome
          : proj.lastRunOutcome === "pass" || proj.lastRunOutcome === "fail" || proj.lastRunOutcome === "inconclusive"
            ? proj.lastRunOutcome
            : null,
    };
    const state: ChatSessionStateDTO = {
      sessionId: resolvedId,
      title: meta.title,
      isRunning: Boolean(proj.isRunning),
      messages,
      pendingQuestion: (proj.pendingQuestion as ChatSessionStateDTO["pendingQuestion"]) ?? null,
    };
    return { meta, state, rawMessages };
  },

  deleteSession: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),

  async listReports(): Promise<ReportSummaryDTO[]> {
    const res = await requestJson<{ reports?: ReportSummaryDTO[] }>("/api/v1/reports");
    return Array.isArray(res.reports) ? res.reports : [];
  },

  deleteReport: (reportId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/reports/${encodeURIComponent(reportId)}`, { method: "DELETE" }),

  async getSettings(): Promise<WorkbenchSettingsDTO> {
    const res = await requestJson<WorkbenchSettingsDTO | { settings?: WorkbenchSettingsDTO }>("/api/v1/settings");
    if (res && typeof res === "object" && "settings" in res && res.settings) return res.settings;
    return res as WorkbenchSettingsDTO;
  },

  async patchSettings(patch: Record<string, unknown>): Promise<WorkbenchSettingsDTO> {
    const res = await requestJson<WorkbenchSettingsDTO | { settings?: WorkbenchSettingsDTO }>("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    if (res && typeof res === "object" && "settings" in res && res.settings) return res.settings;
    return res as WorkbenchSettingsDTO;
  },

  getLlmHealth: () => requestJson<LlmHealthDTO>("/api/v1/settings/llm-health"),

  testLlm: (payload: { target: "pi" | "skydive" | "both"; pi?: LlmEndpointDraftDTO; skydive?: LlmEndpointDraftDTO }) =>
    requestJson<LlmTestResponseDTO>("/api/v1/settings/test-llm", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listLlmModels: (draft: LlmEndpointDraftDTO) =>
    requestJson<LlmListModelsResponseDTO>("/api/v1/settings/list-models", {
      method: "POST",
      body: JSON.stringify(draft),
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

  async listSkills(pluginId?: string): Promise<SkillsInventoryDTO> {
    const qs = pluginId ? `?pluginId=${encodeURIComponent(pluginId)}` : "";
    const res = await requestJson<Partial<SkillsInventoryDTO>>(`/api/v1/skills${qs}`);
    return {
      ok: res.ok ?? true,
      skills: Array.isArray(res.skills) ? res.skills : [],
      byPlugin: res.byPlugin && typeof res.byPlugin === "object" ? res.byPlugin : undefined,
      installed: Array.isArray(res.installed) ? res.installed : [],
      importDirs: Array.isArray(res.importDirs) ? res.importDirs.map(String) : [],
    };
  },

  async importSkillDir(dirPath: string): Promise<SkillsInventoryDTO> {
    const res = await requestJson<Partial<SkillsInventoryDTO>>("/api/v1/skills/import-dir", {
      method: "POST",
      body: JSON.stringify({ dirPath }),
    });
    return {
      ok: res.ok ?? true,
      skills: Array.isArray(res.skills) ? res.skills : [],
      byPlugin: res.byPlugin && typeof res.byPlugin === "object" ? res.byPlugin : undefined,
      installed: Array.isArray(res.installed) ? res.installed : [],
      importDirs: Array.isArray(res.importDirs) ? res.importDirs.map(String) : [],
    };
  },

  async removeSkillDir(dirPath: string): Promise<SkillsInventoryDTO> {
    const res = await requestJson<Partial<SkillsInventoryDTO>>("/api/v1/skills/import-dir", {
      method: "DELETE",
      body: JSON.stringify({ dirPath }),
    });
    return {
      ok: res.ok ?? true,
      skills: Array.isArray(res.skills) ? res.skills : [],
      byPlugin: res.byPlugin && typeof res.byPlugin === "object" ? res.byPlugin : undefined,
      installed: Array.isArray(res.installed) ? res.installed : [],
      importDirs: Array.isArray(res.importDirs) ? res.importDirs.map(String) : [],
    };
  },

  toggleSkill: (name: string, enabled: boolean) =>
    requestJson<{ ok: boolean; name: string; enabled: boolean; source?: string }>(
      `/api/v1/skills/${encodeURIComponent(name)}`,
      { method: "PATCH", body: JSON.stringify({ enabled }) },
    ),

  uninstallSkill: (name: string) =>
    requestJson<{ ok: boolean; name: string; removed: boolean }>(
      `/api/v1/skills/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
};

export class ControlEventSubscriber {
  private ws: ReconnectingWebSocket | null = null;
  private buffer: ControlEventDTO[] = [];
  private rafId: number | null = null;
  private hasOpenedOnce = false;
  private readonly onBatch: (events: ControlEventDTO[]) => void;
  private readonly onConnectionChange: (connected: boolean, reconnected: boolean) => void;

  constructor(
    onBatch: (events: ControlEventDTO[]) => void,
    onConnectionChange: (connected: boolean, reconnected: boolean) => void,
  ) {
    this.onBatch = onBatch;
    this.onConnectionChange = onConnectionChange;
  }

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
