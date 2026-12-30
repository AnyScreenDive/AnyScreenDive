import { applyPatch, type Operation } from "fast-json-patch";
import ReconnectingWebSocket from "reconnecting-websocket";
import {
  INITIAL_STATE,
  type ChatAction,
  type SwiftChatMessage,
  type SwiftChatState,
  type SwiftRunCard,
  type SwiftSkillDescriptor,
  type SwiftStreamDelta,
  type SwiftToolCallItem,
} from "../types.ts";
import {
  createWebShellCapabilities,
  dispatchToShell,
  isCoreAction,
  isShellAction,
  type HostKind,
  type HostShellCapabilities,
  type HostTransport,
  type ToastLevel,
} from "./hostShell.ts";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ChatStateMicroPatch {
  fields?: Partial<SwiftChatState>;
  messageUpsert?: SwiftChatMessage;
  messageRemoveId?: string;
  toolCallUpsert?: { messageId: string; toolCall: SwiftToolCallItem };
  runCardPatch?: { runId: string; patch: Partial<SwiftRunCard> };
}

export interface CoreWSTransportOptions {
  serial: string;
  pluginId?: string;
  deviceId?: string;
  sessionId?: string | null;
  platform?: string;
  deviceLabel?: string;
  baseUrl?: string;
  hostKind?: HostKind;
  shell?: HostShellCapabilities;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  locationOrigin?: string;
  onSessionChange?: (sessionId: string | null) => void;
  onRunStatusChange?: (status: "idle" | "running" | "needs_input" | "error") => void;
}

const WS_OPEN = 1;
const RwsCtor =
  (ReconnectingWebSocket as unknown as { default?: typeof ReconnectingWebSocket }).default ??
  ReconnectingWebSocket;

function applyMicroPatch(prev: SwiftChatState, rawPatch: Partial<SwiftChatState> & ChatStateMicroPatch): SwiftChatState {
  const { fields, messageUpsert, messageRemoveId, toolCallUpsert, runCardPatch, ...topLevel } = rawPatch;
  let next: SwiftChatState = { ...prev, ...topLevel, ...(fields ?? {}) };
  if (messageUpsert) {
    const list = (next.messages ?? []).slice();
    const idx = list.findIndex((m) => m.id === messageUpsert.id);
    if (idx >= 0) list[idx] = messageUpsert;
    else list.push(messageUpsert);
    next = { ...next, messages: list };
  }
  if (messageRemoveId) next = { ...next, messages: (next.messages ?? []).filter((m) => m.id !== messageRemoveId) };
  if (toolCallUpsert) {
    const list = (next.messages ?? []).slice();
    const mi = list.findIndex((m) => m.id === toolCallUpsert.messageId);
    if (mi >= 0) {
      const tcs = (list[mi].toolCalls ?? []).slice();
      const ti = tcs.findIndex((t) => t.id === toolCallUpsert.toolCall.id);
      if (ti >= 0) tcs[ti] = toolCallUpsert.toolCall;
      else tcs.push(toolCallUpsert.toolCall);
      list[mi] = { ...list[mi], toolCalls: tcs };
      next = { ...next, messages: list };
    }
  }
  if (runCardPatch) {
    next = {
      ...next,
      messages: (next.messages ?? []).map((msg) => {
        let cur = msg;
        if (msg.runCard?.runId === runCardPatch.runId) cur = { ...cur, runCard: { ...msg.runCard, ...runCardPatch.patch } };
        if (msg.toolCalls?.some((tc) => tc.runCard?.runId === runCardPatch.runId)) {
          cur = {
            ...cur,
            toolCalls: msg.toolCalls.map((tc) =>
              tc.runCard?.runId === runCardPatch.runId ? { ...tc, runCard: { ...tc.runCard, ...runCardPatch.patch } } : tc,
            ),
          };
        }
        return cur;
      }),
    };
  }
  return next;
}

function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function normalizePersistedMessage(raw: Record<string, unknown>, idx: number): SwiftChatMessage {
  const roleRaw = String(raw.role ?? "assistantText");
  const role =
    roleRaw === "user" || roleRaw === "assistantRun" || roleRaw === "assistantText" || roleRaw === "assistantTurn" || roleRaw === "compaction"
      ? roleRaw
      : roleRaw === "assistant"
        ? "assistantText"
        : "assistantText";
  const createdAtMs = typeof raw.createdAtMs === "number" ? raw.createdAtMs : Date.parse(String(raw.createdAt ?? "")) || Date.now();
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `msg-persisted-${idx}`,
    role,
    createdAtMs,
    text: typeof raw.text === "string" ? raw.text : "",
    thinkingText: typeof raw.thinkingText === "string" ? raw.thinkingText : typeof raw.thinking === "string" ? raw.thinking : null,
    toolCalls: Array.isArray(raw.toolCalls) ? (raw.toolCalls as SwiftToolCallItem[]) : [],
    runCard: (raw.runCard as SwiftRunCard | null | undefined) ?? null,
    images: Array.isArray(raw.images) ? (raw.images as SwiftChatMessage["images"]) : [],
    aguiSurfaces: Array.isArray(raw.aguiSurfaces) ? (raw.aguiSurfaces as SwiftChatMessage["aguiSurfaces"]) : [],
    ...(typeof raw.thinkingDurationMs === "number" ? { thinkingDurationMs: raw.thinkingDurationMs } : {}),
    ...(typeof raw.turnDurationMs === "number" ? { turnDurationMs: raw.turnDurationMs } : {}),
    ...(asRec(raw.tokenUsage) ? { tokenUsage: raw.tokenUsage as SwiftChatMessage["tokenUsage"] } : {}),
    ...(typeof raw.modelId === "string" ? { modelId: raw.modelId } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.turnPhase === "string" ? { turnPhase: raw.turnPhase as SwiftChatMessage["turnPhase"] } : {}),
    ...(typeof raw.compactionSummary === "string" ? { compactionSummary: raw.compactionSummary } : {}),
    ...(typeof raw.tokensBefore === "number" ? { tokensBefore: raw.tokensBefore } : {}),
    ...(typeof raw.tokensAfter === "number" ? { tokensAfter: raw.tokensAfter } : {}),
  };
}

export function buildAskUserHttpPayload(action: Extract<ChatAction, { type: "submitAskUser" }>): {
  requestId: string;
  answer?: string;
  answers?: Record<string, unknown>;
  cancelled?: boolean;
} {
  const cancelled = action.status === "skipped" || action.status === "cancelled";
  const answer = !cancelled
    ? action.text ?? (action.selectedIds?.length === 1 ? action.selectedIds[0] : undefined)
    : undefined;
  const answers = !cancelled
    ? action.fieldValues ?? (action.selectedIds?.length ? { selectedIds: action.selectedIds } : undefined)
    : undefined;
  return {
    requestId: action.requestId,
    ...(answer !== undefined ? { answer } : {}),
    ...(answers !== undefined ? { answers } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  };
}

export interface AgUiReductionResult {
  state: SwiftChatState;
  activeAssistantMsgId: string | null;
  delta?: SwiftStreamDelta;
  runStatus?: "idle" | "running" | "needs_input" | "error";
  errorMessage?: string;
}

function ensureMsgInState(
  state: SwiftChatState,
  activeAssistantMsgId: string | null,
  turnId?: string,
  nowMs = Date.now(),
): { state: SwiftChatState; msg: SwiftChatMessage; msgId: string } {
  const targetId = activeAssistantMsgId ?? (turnId ? `asst-${turnId}` : `asst-${nowMs}`);
  const existing = state.messages.find((m) => m.id === targetId);
  if (existing) return { state, msg: existing, msgId: targetId };
  const created: SwiftChatMessage = {
    id: targetId,
    role: "assistantTurn",
    createdAtMs: nowMs,
    text: "",
    thinkingText: "",
    toolCalls: [],
    aguiSurfaces: [],
    turnPhase: "thinking",
  };
  return { state: { ...state, messages: [...state.messages, created] }, msg: created, msgId: targetId };
}

function applyToolProgress(
  state: SwiftChatState,
  activeAssistantMsgId: string | null,
  raw: Record<string, unknown>,
  turnId?: string,
): AgUiReductionResult {
  const id = String(raw.toolCallId ?? raw.callId ?? "").trim();
  if (!id) return { state, activeAssistantMsgId };
  const holder = state.messages.find((msg) => msg.toolCalls?.some((t) => t.id === id));
  const ensured = holder
    ? { state, msg: holder, msgId: activeAssistantMsgId ?? holder.id }
    : ensureMsgInState(state, activeAssistantMsgId, turnId);
  const existing = ensured.msg.toolCalls?.find((t) => t.id === id);
  if (!existing) return { state: ensured.state, activeAssistantMsgId: ensured.msgId };
  const line = typeof raw.text === "string" ? raw.text : typeof raw.delta === "string" ? raw.delta : undefined;
  const stageIndex = typeof raw.stageIndex === "number" && Number.isFinite(raw.stageIndex) ? raw.stageIndex : undefined;
  const stageTotal = typeof raw.stageTotal === "number" && Number.isFinite(raw.stageTotal) ? raw.stageTotal : undefined;
  const phase = typeof raw.phase === "string" && raw.phase.trim() ? raw.phase : undefined;
  const liveTailLines = Array.isArray(raw.liveTailLines)
    ? raw.liveTailLines.map((l) => String(l ?? "").trim()).filter(Boolean)
    : undefined;
  const runCardRec = asRec(raw.runCard);
  const nextToolCall: SwiftToolCallItem = {
    ...existing,
    ...(line !== undefined ? { progressText: line } : {}),
    ...(stageIndex !== undefined ? { stageIndex } : {}),
    ...(stageTotal !== undefined ? { stageTotal } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(liveTailLines !== undefined ? { liveTailLines } : {}),
    ...(runCardRec ? { runCard: runCardRec as unknown as SwiftRunCard } : {}),
  };
  return {
    state: applyMicroPatch(ensured.state, { toolCallUpsert: { messageId: ensured.msg.id, toolCall: nextToolCall } }),
    activeAssistantMsgId: ensured.msgId,
  };
}

export function applyAgUiEventToState(
  inputState: SwiftChatState,
  activeAssistantMsgId: string | null,
  ev: Record<string, unknown>,
  turnId?: string,
  nowMs = Date.now(),
): AgUiReductionResult {
  const type = String(ev.type ?? "");
  if (type === "RUN_STARTED") {
    const { state, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    return { state: { ...state, isRunning: true, activeTurnPhase: "thinking" }, activeAssistantMsgId: msgId, runStatus: "running" };
  }
  if (type === "THINKING_CONTENT" && typeof ev.delta === "string") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    return {
      state: applyMicroPatch(state, { messageUpsert: { ...msg, thinkingText: `${msg.thinkingText ?? ""}${ev.delta}`, turnPhase: "thinking" } }),
      activeAssistantMsgId: msgId,
      delta: { messageId: msg.id, thinkingDelta: ev.delta, turnPhase: "thinking" },
    };
  }
  if (type === "THINKING_END" && typeof ev.durationMs === "number") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    return {
      state: applyMicroPatch(state, { messageUpsert: { ...msg, thinkingDurationMs: ev.durationMs } }),
      activeAssistantMsgId: msgId,
    };
  }
  if (type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    return {
      state: applyMicroPatch(state, { messageUpsert: { ...msg, text: `${msg.text ?? ""}${ev.delta}`, turnPhase: "streaming" } }),
      activeAssistantMsgId: msgId,
      delta: { messageId: msg.id, textDelta: ev.delta, turnPhase: "streaming" },
    };
  }
  if (type === "TOOL_CALL_START") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    const id = String(ev.toolCallId ?? `tc-${nowMs}`);
    const tc: SwiftToolCallItem = {
      id,
      toolName: String(ev.toolCallName ?? "tool"),
      argsSummary: String(ev.argsSummary ?? ""),
      status: "running",
      category: (ev.category as SwiftToolCallItem["category"]) ?? null,
    };
    return {
      state: applyMicroPatch(state, { fields: { isRunning: true, activeTurnPhase: "calling_tool" }, toolCallUpsert: { messageId: msg.id, toolCall: tc } }),
      activeAssistantMsgId: msgId,
    };
  }
  if (type === "TOOL_CALL_ARGS" && typeof ev.delta === "string") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    const id = String(ev.toolCallId ?? "");
    const existing = msg.toolCalls?.find((t) => t.id === id);
    if (!existing) return { state, activeAssistantMsgId: msgId };
    return {
      state: applyMicroPatch(state, { toolCallUpsert: { messageId: msg.id, toolCall: { ...existing, argsJson: `${existing.argsJson ?? ""}${ev.delta}` } } }),
      activeAssistantMsgId: msgId,
    };
  }
  if (type === "TOOL_CALL_PROGRESS") {
    return applyToolProgress(inputState, activeAssistantMsgId, ev, turnId);
  }
  if (type === "TOOL_CALL_RESULT") {
    const id = String(ev.toolCallId ?? "");
    const holder = inputState.messages.find((msg) => msg.toolCalls?.some((t) => t.id === id));
    const ensured = holder
      ? { state: inputState, msg: holder, msgId: activeAssistantMsgId ?? holder.id }
      : ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    const existing = ensured.msg.toolCalls?.find((t) => t.id === id);
    const runCardRec = asRec(ev.runCard) ?? asRec(asRec(ev.details)?.runCard);
    const runCard = runCardRec ? (runCardRec as unknown as SwiftRunCard) : undefined;
    if (!existing && !runCard) return { state: ensured.state, activeAssistantMsgId: ensured.msgId };
    const nextToolCall: SwiftToolCallItem = {
      ...(existing ?? {
        id: id || `tc-${nowMs}`,
        toolName: String(ev.toolCallName ?? (runCard ? "run_skydive_case" : "tool")),
        argsSummary: "",
      }),
      status: ev.ok === false ? "error" : "done",
      outputPreview: typeof ev.content === "string" ? ev.content : existing?.outputPreview ?? null,
      elapsedMs: typeof ev.elapsedMs === "number" ? ev.elapsedMs : existing?.elapsedMs,
      ...(typeof ev.mediaUrl === "string" ? { mediaUrl: ev.mediaUrl } : {}),
      ...(runCard ? { runCard } : {}),
    };
    return {
      state: applyMicroPatch(ensured.state, {
        ...(runCard ? { messageUpsert: { ...ensured.msg, runCard: ensured.msg.runCard ?? runCard } } : {}),
        toolCallUpsert: { messageId: ensured.msg.id, toolCall: nextToolCall },
      }),
      activeAssistantMsgId: ensured.msgId,
    };
  }
  if (type === "RUN_FINISHED" || type === "RUN_ERROR") {
    const m = activeAssistantMsgId ? inputState.messages.find((x) => x.id === activeAssistantMsgId) : null;
    const errText = type === "RUN_ERROR" ? String(ev.message ?? "Run failed") : undefined;
    const next = m ? applyMicroPatch(inputState, { messageUpsert: { ...m, turnPhase: type === "RUN_ERROR" ? "error" : "idle" } }) : inputState;
    return {
      state: { ...next, isRunning: false, activeTurnPhase: type === "RUN_ERROR" ? "error" : "idle" },
      activeAssistantMsgId: null,
      runStatus: type === "RUN_ERROR" ? "error" : "idle",
      errorMessage: errText,
    };
  }
  if (type === "STATE_SNAPSHOT") {
    const snap = asRec(ev.snapshot);
    if (snap && typeof snap.turnPhase === "string") {
      return {
        state: { ...inputState, activeTurnPhase: snap.turnPhase as SwiftChatState["activeTurnPhase"] },
        activeAssistantMsgId,
      };
    }
    return { state: inputState, activeAssistantMsgId };
  }
  if (type === "CUSTOM") {
    const val = asRec(ev.value);
    if (ev.name === "agui.surface" || ev.name === "surface") {
      const surface = asRec(val?.surface);
      const mode = val?.mode === "remove" ? "remove" : "upsert";
      const sid = typeof surface?.id === "string" ? surface.id : typeof val?.id === "string" ? val.id : null;
      if (!sid) return { state: inputState, activeAssistantMsgId };
      if (mode === "remove") {
        const nextMessages = inputState.messages.map((msg) =>
          msg.aguiSurfaces?.some((s) => s.id === sid)
            ? { ...msg, aguiSurfaces: msg.aguiSurfaces.filter((s) => s.id !== sid) }
            : msg,
        );
        return { state: { ...inputState, messages: nextMessages }, activeAssistantMsgId };
      }
      if (!surface) return { state: inputState, activeAssistantMsgId };
      const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
      const cur = msg.aguiSurfaces ?? [];
      const nextSurfaces = [...cur.filter((s) => s.id !== sid), surface as NonNullable<SwiftChatMessage["aguiSurfaces"]>[number]];
      return {
        state: applyMicroPatch(state, { messageUpsert: { ...msg, aguiSurfaces: nextSurfaces } }),
        activeAssistantMsgId: msgId,
      };
    }
    if (ev.name === "tool_call_progress" && val) {
      return applyToolProgress(inputState, activeAssistantMsgId, val, turnId);
    }
    if (ev.name === "ask_user" && val) {
      const req = (val.request ?? val.question ?? val.pendingQuestion) as SwiftChatState["pendingQuestion"];
      if (req) {
        return {
          state: { ...inputState, pendingQuestion: req },
          activeAssistantMsgId,
          runStatus: "needs_input",
        };
      }
    }
    if (ev.name === "ask_user_dismiss") {
      const rid = typeof val?.requestId === "string" ? val.requestId : null;
      const cur = inputState.pendingQuestion;
      if (!cur || (rid && cur.requestId !== rid)) return { state: inputState, activeAssistantMsgId };
      return {
        state: { ...inputState, pendingQuestion: null },
        activeAssistantMsgId,
        runStatus: inputState.isRunning ? "running" : "idle",
      };
    }
  }
  return { state: inputState, activeAssistantMsgId };
}

export class CoreWSTransport implements HostTransport {
  readonly serial: string;
  readonly pluginId: string;
  readonly deviceId: string;
  readonly mediaBaseUrl: string;
  readonly hostKind: HostKind;
  readonly shell: HostShellCapabilities;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly locationOrigin: string;
  private readonly onSessionChange?: (sessionId: string | null) => void;
  private readonly onRunStatusChange?: (status: "idle" | "running" | "needs_input" | "error") => void;
  private ws: ReconnectingWebSocket | null = null;
  private disposed = false;
  private _lastSeq = 0;
  private _isHydrated = false;
  private currentState: SwiftChatState;
  private activeAssistantMsgId: string | null = null;
  private readonly stateListeners = new Set<(state: SwiftChatState) => void>();
  private readonly deltaListeners = new Set<(delta: SwiftStreamDelta) => void>();
  private readonly composerInsertListeners = new Set<(text: string) => void>();
  private readonly hydratedListeners = new Set<(hydrated: boolean) => void>();

  constructor(options: CoreWSTransportOptions) {
    this.serial = options.serial.trim();
    const parts = this.serial.includes("/") ? this.serial.split("/", 2) : ["", this.serial];
    this.pluginId = (options.pluginId ?? parts[0] ?? "").trim();
    this.deviceId = (options.deviceId ?? parts[1] ?? "").trim();
    this.mediaBaseUrl = (options.baseUrl ?? "").trim().replace(/\/+$/, "");
    this.hostKind = options.hostKind ?? "web-workbench";
    this.shell = options.shell ?? createWebShellCapabilities();
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 300;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 5000;
    this.locationOrigin = options.locationOrigin ?? (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1");
    this.onSessionChange = options.onSessionChange;
    this.onRunStatusChange = options.onRunStatusChange;
    this.currentState = {
      ...INITIAL_STATE,
      activeSessionId: options.sessionId ?? null,
      platform: options.platform,
      deviceKind: options.platform === "web" ? "browser" : "mobile",
      deviceLabel: options.deviceLabel ?? null,
    };
  }

  get lastSeq() { return this._lastSeq; }
  get isHydrated() { return this._isHydrated; }
  get isConnected() { return this.ws?.readyState === WS_OPEN; }
  get activeSessionId(): string | null { return this.currentState.activeSessionId ?? null; }

  loadSession(sessionId: string | null): void {
    const normalized = sessionId ?? null;
    if (normalized === (this.currentState.activeSessionId ?? null)) return;
    this.activeAssistantMsgId = null;
    this.emitState({
      ...this.currentState,
      activeSessionId: normalized,
      messages: [],
      isRunning: false,
      pendingQuestion: null,
      followUpQueue: [],
      activeTurnPhase: "idle",
    });
    if (normalized) void this.fetchSessionSnapshot(normalized);
  }

  private async fetchSessionSnapshot(targetSessionId: string): Promise<void> {
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(targetSessionId)}`, { credentials: "same-origin" });
      if (!res.ok) return;
      const json = (await res.json()) as {
        session?: {
          messages?: Array<Record<string, unknown>>;
          pendingQuestion?: SwiftChatState["pendingQuestion"];
          contextWindowState?: SwiftChatState["contextWindowState"];
          modelId?: string | null;
        };
      };
      const proj = json.session;
      if (!proj || this.disposed || this.currentState.activeSessionId !== targetSessionId) return;
      if (this.currentState.isRunning || this.currentState.messages.length > 0) return;
      this.emitState({
        ...this.currentState,
        messages: (proj.messages ?? []).map((m, i) => normalizePersistedMessage(m, i)),
        pendingQuestion: proj.pendingQuestion ?? null,
        contextWindowState: proj.contextWindowState ?? null,
        ...(proj.modelId ? { piModel: proj.modelId } : {}),
      });
    } catch {
      /* keep local state if offline */
    }
  }

  private apiBase(): string { return this.mediaBaseUrl || this.locationOrigin; }

  buildWebSocketUrl(): string {
    const wsOrigin = this.apiBase().replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://").replace(/\/+$/, "");
    if (this.pluginId && this.deviceId) {
      return `${wsOrigin}/ws/chat/${encodeURIComponent(this.pluginId)}/${encodeURIComponent(this.deviceId)}`;
    }
    if (this.currentState.activeSessionId) {
      return `${wsOrigin}/ws/chat/${encodeURIComponent(this.currentState.activeSessionId)}`;
    }
    return `${wsOrigin}/ws/chat`;
  }

  resolveMediaUrl(rawUrl: string): string {
    return rawUrl && rawUrl.startsWith("/") && this.mediaBaseUrl ? `${this.mediaBaseUrl}${rawUrl}` : rawUrl || "";
  }

  connect(): void {
    this.disposed = false;
    void this.hydrateFromHttp();
    if (this.ws) return;
    const rws = new RwsCtor(() => this.buildWebSocketUrl(), undefined, {
      minReconnectionDelay: this.reconnectBaseDelayMs,
      maxReconnectionDelay: this.reconnectMaxDelayMs,
      reconnectionDelayGrowFactor: 2,
      maxRetries: this.autoReconnect ? Number.POSITIVE_INFINITY : 0,
      maxEnqueuedMessages: 0,
    });
    this.ws = rws;
    rws.onmessage = (ev) => { if (!this.disposed && this.ws === rws) this.handleInboundRaw(ev.data); };
    rws.onerror = () => {};
  }

  disconnect(): void {
    this.disposed = true;
    if (this.ws) {
      this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
      try { this.ws.close(1000, "client_disconnect"); } catch {}
      this.ws = null;
    }
  }

  private async hydrateFromHttp(): Promise<void> {
    const initialSid = this.currentState.activeSessionId;
    let skills: SwiftSkillDescriptor[] | null = null;
    let loadedSession: {
      messages: SwiftChatMessage[];
      pendingQuestion: SwiftChatState["pendingQuestion"];
      contextWindowState: SwiftChatState["contextWindowState"];
      modelId?: string | null;
    } | null = null;
    try {
      if (this.pluginId) {
        const sr = await fetch(`${this.apiBase()}/api/v1/skills?pluginId=${encodeURIComponent(this.pluginId)}`, { credentials: "same-origin" });
        if (sr.ok) {
          const sj = (await sr.json()) as {
            skills?: Array<{ name?: string; description?: string; source?: string; sourcePath?: string | null }>;
          };
          skills = (sj.skills ?? [])
            .filter((s) => typeof s.name === "string" && s.name.trim())
            .map((s) => ({
              name: s.name!,
              description: s.description?.trim() || `${this.pluginId} skill`,
              source: (s.source as SwiftSkillDescriptor["source"]) ?? "plugin",
              command: `/${s.name!}`,
              pluginId: this.pluginId as SwiftSkillDescriptor["pluginId"],
            }));
        }
      }
      if (initialSid) {
        const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(initialSid)}`, { credentials: "same-origin" });
        if (res.ok) {
          const json = (await res.json()) as { session?: { messages?: Array<Record<string, unknown>>; pendingQuestion?: SwiftChatState["pendingQuestion"]; contextWindowState?: SwiftChatState["contextWindowState"]; modelId?: string | null } };
          const proj = json.session;
          if (proj) {
            loadedSession = {
              messages: (proj.messages ?? []).map((m, i) => normalizePersistedMessage(m, i)),
              pendingQuestion: proj.pendingQuestion ?? null,
              contextWindowState: proj.contextWindowState ?? null,
              modelId: proj.modelId,
            };
          }
        }
      }
    } catch {
      /* keep local state if offline */
    }
    if (this.disposed) return;
    let next = this.currentState;
    if (skills) next = { ...next, skills };
    if (
      loadedSession &&
      next.activeSessionId === initialSid &&
      !next.isRunning &&
      next.messages.length === 0
    ) {
      next = {
        ...next,
        messages: loadedSession.messages,
        pendingQuestion: loadedSession.pendingQuestion,
        contextWindowState: loadedSession.contextWindowState,
        ...(loadedSession.modelId ? { piModel: loadedSession.modelId } : {}),
      };
    }
    this.emitState(next);
  }

  dispatch(action: ChatAction): void {
    if (!action || typeof action !== "object" || !("type" in action)) return;
    if (isShellAction(action)) {
      if (action.type === "exportTranscript" && !action.markdown && this.currentState.activeSessionId) {
        void this.exportActiveSession();
        return;
      }
      dispatchToShell(this.shell, action);
      return;
    }
    if (!isCoreAction(action)) return;
    switch (action.type) {
      case "send":
      case "sendPrompt":
        void this.sendPrompt(action.text ?? action.prompt ?? "", action.images);
        return;
      case "steer":
        void this.steerActiveTurn(action.text ?? action.prompt ?? "", action.images);
        return;
      case "enqueueFollowUp": {
        const text = (action.text ?? action.prompt ?? "").trim();
        if (!text && (!action.images || action.images.length === 0)) return;
        const item = {
          id: `fq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text,
          images: action.images ?? [],
          createdAtMs: Date.now(),
        };
        this.emitState({
          ...this.currentState,
          followUpQueue: [...(this.currentState.followUpQueue ?? []), item],
        });
        return;
      }
      case "editFollowUp": {
        const queue = (this.currentState.followUpQueue ?? []).map((item) =>
          item.id === action.id ? { ...item, text: action.text ?? item.text } : item,
        );
        this.emitState({ ...this.currentState, followUpQueue: queue });
        return;
      }
      case "removeFollowUp": {
        const queue = (this.currentState.followUpQueue ?? []).filter((item) => item.id !== action.id);
        this.emitState({ ...this.currentState, followUpQueue: queue });
        return;
      }
      case "moveFollowUp": {
        const queue = [...(this.currentState.followUpQueue ?? [])];
        const idx = queue.findIndex((item) => item.id === action.id);
        const dir = action.direction === "up" ? -1 : 1;
        const target = idx + dir;
        if (idx >= 0 && target >= 0 && target < queue.length) {
          const [moved] = queue.splice(idx, 1);
          if (moved) queue.splice(target, 0, moved);
          this.emitState({ ...this.currentState, followUpQueue: queue });
        }
        return;
      }
      case "retryTurn": {
        const lastUser = [...this.currentState.messages].reverse().find((m) => m.role === "user");
        if (lastUser?.text) void this.sendPrompt(lastUser.text, lastUser.images);
        return;
      }
      case "stop":
        void this.stopActiveTask();
        return;
      case "newSession":
        this.activeAssistantMsgId = null;
        this.onSessionChange?.(null);
        this.onRunStatusChange?.("idle");
        this.emitState({ ...this.currentState, activeSessionId: null, messages: [], isRunning: false, pendingQuestion: null, followUpQueue: [], activeTurnPhase: "idle" });
        return;
      case "setModel":
      case "setPiModel":
        this.emitState({ ...this.currentState, piModel: action.model });
        return;
      case "setThinkingLevel":
      case "setPiThinkingLevel":
        this.emitState({ ...this.currentState, piThinkingLevel: action.level });
        return;
      case "setUsePiHarness":
        this.emitState({ ...this.currentState, usePiHarness: action.enabled });
        return;
      case "setBackend":
        this.emitState({ ...this.currentState, backend: action.backend });
        return;
      case "submitAskUser":
        void this.submitAskUserAnswer(action);
        return;
      case "compactContext":
      case "compactSession":
        void this.compactActiveSession();
        return;
      default:
        this.sendRaw(JSON.stringify(action));
    }
  }

  private async compactActiveSession(): Promise<void> {
    const sid = this.currentState.activeSessionId;
    if (!sid) return;
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(sid)}/compact`, {
        method: "POST",
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) throw new Error(json.error ?? json.message ?? `HTTP ${res.status}`);
      this.shell.notify("info", json.message ?? "Context compaction requested");
    } catch (err) {
      this.shell.notify("error", err instanceof Error ? err.message : String(err));
    }
  }

  private async submitAskUserAnswer(action: Extract<ChatAction, { type: "submitAskUser" }>): Promise<void> {
    const sid = this.currentState.activeSessionId;
    const prevQuestion = this.currentState.pendingQuestion;
    if (!sid) {
      this.shell.notify("error", "No active session for answer submission");
      return;
    }
    this.emitState({ ...this.currentState, pendingQuestion: null });
    this.onRunStatusChange?.("running");
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(sid)}/ask-user`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildAskUserHttpPayload(action)),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.shell.notify("error", msg);
      if (prevQuestion && !this.currentState.pendingQuestion) {
        this.emitState({ ...this.currentState, pendingQuestion: prevQuestion });
        this.onRunStatusChange?.("needs_input");
      }
    }
  }

  private async steerActiveTurn(text: string, images?: SwiftChatMessage["images"]): Promise<void> {
    if (this.currentState.isRunning) await this.stopActiveTask();
    await this.sendPrompt(text, images);
  }

  private async sendPrompt(text: string, images?: SwiftChatMessage["images"]): Promise<void> {
    const prompt = text.trim();
    if (!prompt && (!images || images.length === 0)) return;
    if (!this.pluginId || !this.deviceId) return;
    const validImages = (images ?? [])
      .filter((img) => Boolean(img.dataBase64))
      .map((img) => ({
        id: img.id,
        name: img.name,
        mimeType: img.mimeType,
        dataBase64: img.dataBase64,
        ...(img.width ? { width: img.width } : {}),
        ...(img.height ? { height: img.height } : {}),
      }));
    const userMsg: SwiftChatMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      createdAtMs: Date.now(),
      text: prompt,
      images: images ?? [],
    };
    this.activeAssistantMsgId = null;
    this.emitState({ ...this.currentState, messages: [...this.currentState.messages, userMsg], isRunning: true, activeTurnPhase: "thinking" });
    this.onRunStatusChange?.("running");
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/send`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pluginId: this.pluginId,
          deviceId: this.deviceId,
          ...(this.currentState.activeSessionId ? { sessionId: this.currentState.activeSessionId } : {}),
          ...(this.currentState.piModel ? { model: this.currentState.piModel } : {}),
          ...(this.currentState.piThinkingLevel ? { thinkingLevel: this.currentState.piThinkingLevel } : {}),
          prompt: prompt || "Analyze attached image(s)",
          ...(validImages.length > 0 ? { images: validImages } : {}),
          interactionMode: "interactive",
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { sessionId?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      if (json.sessionId && json.sessionId !== this.currentState.activeSessionId) {
        this.emitState({ ...this.currentState, activeSessionId: json.sessionId });
        this.onSessionChange?.(json.sessionId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.shell.notify("error", msg);
      this.onRunStatusChange?.("error");
      this.emitState({ ...this.currentState, isRunning: false, activeTurnPhase: "error" });
    }
  }

  private async stopActiveTask(): Promise<void> {
    if (!this.pluginId || !this.deviceId) return;
    try {
      await fetch(`${this.apiBase()}/api/v1/tasks/stop`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pluginId: this.pluginId, deviceId: this.deviceId }),
      });
    } catch {}
    this.emitState({ ...this.currentState, isRunning: false, activeTurnPhase: "idle" });
    this.onRunStatusChange?.("idle");
  }

  private async exportActiveSession(): Promise<void> {
    const sid = this.currentState.activeSessionId;
    if (!sid) return;
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(sid)}/export`, { credentials: "same-origin" });
      if (!res.ok) return;
      const json = (await res.json()) as { markdown?: string };
      if (json.markdown) this.shell.exportTranscript(json.markdown);
    } catch {}
  }

  subscribeState(fn: (state: SwiftChatState) => void): () => void {
    this.stateListeners.add(fn);
    if (this._isHydrated) { try { fn(this.currentState); } catch {} }
    return () => { this.stateListeners.delete(fn); };
  }
  subscribeDelta(fn: (delta: SwiftStreamDelta) => void): () => void {
    this.deltaListeners.add(fn);
    return () => { this.deltaListeners.delete(fn); };
  }
  subscribeComposerInsert(fn: (text: string) => void): () => void {
    this.composerInsertListeners.add(fn);
    return () => { this.composerInsertListeners.delete(fn); };
  }
  subscribeHydrated(fn: (hydrated: boolean) => void): () => void {
    this.hydratedListeners.add(fn);
    return () => { this.hydratedListeners.delete(fn); };
  }

  injectExternalState(state: SwiftChatState) { this.emitState(state); }
  injectExternalDelta(delta: SwiftStreamDelta) { for (const fn of this.deltaListeners) fn(delta); }
  injectExternalComposerInsert(text: string) { for (const fn of this.composerInsertListeners) fn(text); }

  private handleAgUiEvent(ev: Record<string, unknown>, turnId?: string): void {
    const reduced = applyAgUiEventToState(this.currentState, this.activeAssistantMsgId, ev, turnId);
    this.activeAssistantMsgId = reduced.activeAssistantMsgId;
    if (reduced.delta) this.injectExternalDelta(reduced.delta);
    if (reduced.errorMessage) this.shell.notify("error", reduced.errorMessage);
    if (reduced.runStatus) this.onRunStatusChange?.(reduced.runStatus);
    if (reduced.state !== this.currentState) this.emitState(reduced.state);
    if (
      ev.type === "RUN_FINISHED" &&
      !reduced.state.isRunning &&
      !reduced.state.pendingQuestion &&
      (this.currentState.followUpQueue?.length ?? 0) > 0
    ) {
      const [next, ...rest] = this.currentState.followUpQueue!;
      this.emitState({ ...this.currentState, followUpQueue: rest });
      if (next) void this.sendPrompt(next.text, next.images);
    }
  }

  private handleInboundRaw(raw: unknown): void {
    if (typeof raw !== "string") return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (typeof msg.seq === "number" && Number.isFinite(msg.seq) && msg.seq > this._lastSeq) this._lastSeq = Math.trunc(msg.seq);

    if (typeof msg.sessionId === "string" && msg.sessionId && !this.currentState.activeSessionId) {
      this.currentState = { ...this.currentState, activeSessionId: msg.sessionId };
      this.onSessionChange?.(msg.sessionId);
    }

    if (msg.type === "agui" && asRec(msg.event)) {
      this.handleAgUiEvent(asRec(msg.event)!, typeof msg.turnId === "string" ? msg.turnId : undefined);
      return;
    }
    if (
      msg.type === "RUN_STARTED" || msg.type === "THINKING_CONTENT" || msg.type === "THINKING_END" ||
      msg.type === "TEXT_MESSAGE_CONTENT" || msg.type === "TOOL_CALL_START" || msg.type === "TOOL_CALL_ARGS" ||
      msg.type === "TOOL_CALL_PROGRESS" || msg.type === "TOOL_CALL_RESULT" || msg.type === "RUN_FINISHED" ||
      msg.type === "RUN_ERROR" || msg.type === "STATE_SNAPSHOT" || msg.type === "CUSTOM"
    ) {
      this.handleAgUiEvent(msg, typeof msg.turnId === "string" ? msg.turnId : undefined);
      return;
    }
    switch (msg.type) {
      case "snapshot":
      case "state": {
        const next = (msg.state ?? msg.payload) as SwiftChatState | undefined;
        if (next && typeof next === "object") this.emitState(next);
        return;
      }
      case "patch":
        if (asRec(msg.patch)) this.emitState(applyMicroPatch(this.currentState, msg.patch as Partial<SwiftChatState> & ChatStateMicroPatch));
        return;
      case "state_delta": {
        const ops = Array.isArray(msg.patch) ? (msg.patch as Operation[]) : Array.isArray(msg.ops) ? (msg.ops as Operation[]) : null;
        if (!ops) return;
        try {
          const res = applyPatch(structuredClone(this.currentState), ops, false, true);
          if (res.newDocument && typeof res.newDocument === "object") this.emitState(res.newDocument);
        } catch {}
        return;
      }
      case "delta": {
        const d = (msg.delta ?? (msg.messageId ? msg : null)) as SwiftStreamDelta | null;
        if (d?.messageId) this.injectExternalDelta(d);
        return;
      }
      case "context_state": {
        const src = asRec(msg.contextWindowState) ?? asRec(msg.state) ?? msg;
        const contextWindow = typeof src.contextWindow === "number" && Number.isFinite(src.contextWindow) ? src.contextWindow : null;
        if (contextWindow !== null && contextWindow > 0) {
          const usedTokens = typeof src.usedTokens === "number" && Number.isFinite(src.usedTokens) ? src.usedTokens : null;
          const fillRatio = typeof src.fillRatio === "number" && Number.isFinite(src.fillRatio)
            ? src.fillRatio
            : usedTokens !== null ? Math.min(1, Math.max(0, usedTokens / contextWindow)) : null;
          const reserveTokens = typeof src.reserveTokens === "number" && Number.isFinite(src.reserveTokens) ? src.reserveTokens : 16_384;
          const keepRecentTokens = typeof src.keepRecentTokens === "number" && Number.isFinite(src.keepRecentTokens) ? src.keepRecentTokens : 20_000;
          const cacheHitRate = typeof src.cacheHitRate === "number" && Number.isFinite(src.cacheHitRate) ? src.cacheHitRate : null;
          this.emitState({
            ...this.currentState,
            contextWindowState: { usedTokens, contextWindow, fillRatio, reserveTokens, keepRecentTokens, cacheHitRate },
          });
        }
        return;
      }
      case "session_error":
        this.shell.notify("error", String(msg.error ?? "Session error"));
        this.onRunStatusChange?.("error");
        this.emitState({ ...this.currentState, isRunning: false, activeTurnPhase: "error" });
        return;
      case "ask_user": {
        const q = (msg.question ?? msg.pendingQuestion ?? msg.request) as SwiftChatState["pendingQuestion"];
        if (q) {
          this.onRunStatusChange?.("needs_input");
          this.emitState({ ...this.currentState, pendingQuestion: q });
        }
        return;
      }
      case "ask_user_dismiss": {
        const rid = typeof msg.requestId === "string" ? msg.requestId : null;
        const cur = this.currentState.pendingQuestion;
        if (cur && (!rid || cur.requestId === rid)) {
          this.emitState({ ...this.currentState, pendingQuestion: null });
          this.onRunStatusChange?.(this.currentState.isRunning ? "running" : "idle");
        }
        return;
      }
      case "composer_insert":
      case "insertComposerText":
        if (typeof msg.text === "string" && msg.text.trim()) this.injectExternalComposerInsert(msg.text);
        return;
      case "toast":
      case "notify":
        if (typeof msg.message === "string" && msg.message.trim()) this.shell.notify((msg.level as ToastLevel) ?? "info", msg.message);
        return;
      case "ping":
        this.sendRaw(JSON.stringify({ type: "pong" }));
        return;
    }
  }

  private emitState(nextState: SwiftChatState): void {
    this.currentState = nextState;
    if (!this._isHydrated) {
      this._isHydrated = true;
      for (const fn of this.hydratedListeners) fn(true);
    }
    for (const fn of this.stateListeners) fn(nextState);
  }

  private sendRaw(payload: string) { try { this.ws?.send(payload); } catch {} }
}
