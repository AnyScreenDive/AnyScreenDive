import { applyPatch, type Operation } from "fast-json-patch";
import ReconnectingWebSocket from "reconnecting-websocket";
import { canUseLlm } from "../../store/llmProvider.ts";
import type { LlmModelConfigDTO } from "../../store/types.ts";
import {
  INITIAL_STATE,
  type ChatAction,
  type RunStatusListener,
  type SwiftChatMessage,
  type SwiftChatState,
  type SwiftSkillDescriptor,
  type SwiftStreamDelta,
} from "../types.ts";
import {
  applyAgUiEventToState,
  applyMicroPatch,
  asRec,
  buildAskUserHttpPayload,
  normalizePersistedMessage,
  reconcileSessionSnapshotState,
  type AgUiReductionResult,
  type ChatStateMicroPatch,
  type SessionSnapshotDTO,
} from "./coreWsEventReducer.ts";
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

export {
  applyAgUiEventToState,
  buildAskUserHttpPayload,
  normalizePersistedMessage,
  type AgUiReductionResult,
  type ChatStateMicroPatch,
};

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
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
  onRunStatusChange?: RunStatusListener;
}

const WS_OPEN = 1;
const RwsCtor =
  (ReconnectingWebSocket as unknown as { default?: typeof ReconnectingWebSocket }).default ??
  ReconnectingWebSocket;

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
  private readonly onRunStatusChange?: RunStatusListener;
  private ws: ReconnectingWebSocket | null = null;
  private disposed = false;
  private _lastSeq = 0;
  private _isHydrated = false;
  private currentState: SwiftChatState;
  private activeAssistantMsgId: string | null = null;
  private sessionEpoch = 0;
  private snapshotHydratedForSession = false;
  private pendingNewSessionEpoch: number | null = null;
  private lastErrorNotifyAt = 0;
  private lastErrorNotifyText = "";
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
      deviceKind:
        options.platform === "web"
          ? "browser"
          : options.platform === "desktop"
            ? "desktop"
            : options.platform
              ? "mobile"
              : undefined,
      deviceLabel: options.deviceLabel ?? null,
    };
  }

  get lastSeq() { return this._lastSeq; }
  get isHydrated() { return this._isHydrated; }
  get isConnected() { return this.ws?.readyState === WS_OPEN; }
  get activeSessionId(): string | null { return this.currentState.activeSessionId ?? null; }

  loadSession(sessionId: string | null): void {
    const normalized = sessionId ?? null;
    if (normalized && normalized === this.currentState.activeSessionId) return;
    this.sessionEpoch += 1;
    this.snapshotHydratedForSession = false;
    this.activeAssistantMsgId = null;
    this.emitState({
      ...this.currentState,
      activeSessionId: normalized,
      messages: [],
      isRunning: false,
      pendingQuestion: null,
      followUpQueue: [],
      activeTurnPhase: "idle",
      activeTurnStartedAtMs: null,
      activeThinkingDurationMs: null,
      contextWindowState: null,
    });
    this.onRunStatusChange?.("idle");
    if (normalized) void this.fetchSessionSnapshot(normalized);
  }

  private async fetchSessionSnapshot(targetSessionId: string, forceReconcile = false): Promise<void> {
    const epoch = this.sessionEpoch;
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(targetSessionId)}?includeMedia=false`, { credentials: "same-origin" });
      if (!res.ok) return;
      const json = (await res.json()) as { session?: SessionSnapshotDTO };
      const proj = json.session;
      if (!proj || this.disposed || this.sessionEpoch !== epoch || this.currentState.activeSessionId !== targetSessionId) return;
      if (!forceReconcile && this.snapshotHydratedForSession) return;
      const reconciled = reconcileSessionSnapshotState(this.currentState, this.activeAssistantMsgId, proj, { force: forceReconcile });
      if (forceReconcile && reconciled.state.messages.length < this.currentState.messages.length) return;
      this.snapshotHydratedForSession = true;
      this.activeAssistantMsgId = reconciled.activeAssistantMsgId;
      this.emitState(reconciled.state);
      this.onRunStatusChange?.(
        reconciled.state.pendingQuestion ? "needs_input" : reconciled.state.isRunning ? "running" : "idle",
        reconciled.state.isRunning ? { startedAtMs: reconciled.state.activeTurnStartedAtMs ?? null } : undefined,
      );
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
      maxEnqueuedMessages: 16,
    });
    this.ws = rws;
    rws.onopen = () => {
      if (this.disposed || this.ws !== rws) return;
      this.sendRaw(JSON.stringify({ type: "ready" }));
      const sid = this.currentState.activeSessionId;
      if (sid && this.currentState.isRunning) void this.fetchSessionSnapshot(sid, true);
      this.emitState({ ...this.currentState });
    };
    rws.onclose = () => {
      if (this.disposed || this.ws !== rws) return;
      this.emitState({ ...this.currentState });
    };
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
    const epoch = this.sessionEpoch;
    const initialSid = this.currentState.activeSessionId;
    let hasApiKey: boolean | null = null;
    let availablePiModels: string[] | null = null;
    let configuredPiModel: string | null = null;
    let skills: SwiftSkillDescriptor[] | null = null;
    let loadedSession: SessionSnapshotDTO | null = null;
    try {
      const [srSettings, srSkills, srSession] = await Promise.all([
        fetch(`${this.apiBase()}/api/v1/settings`, { credentials: "same-origin" }).catch(() => null),
        this.pluginId
          ? fetch(`${this.apiBase()}/api/v1/skills?pluginId=${encodeURIComponent(this.pluginId)}`, { credentials: "same-origin" }).catch(() => null)
          : Promise.resolve(null),
        initialSid
          ? fetch(`${this.apiBase()}/api/v1/sessions/${encodeURIComponent(initialSid)}?includeMedia=false`, { credentials: "same-origin" }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (srSettings?.ok) {
        const raw = (await srSettings.json()) as {
          settings?: { llm?: LlmModelConfigDTO };
          llm?: LlmModelConfigDTO;
        };
        const llm = raw.settings?.llm ?? raw.llm;
        hasApiKey = canUseLlm(llm);
        const primary = llm?.pi?.model?.trim() || llm?.default?.model?.trim() || "";
        const avail = llm?.pi?.availableModels ?? [];
        const merged = [...new Set([primary, ...avail].map((m) => m.trim()).filter(Boolean))];
        if (primary) configuredPiModel = primary;
        if (merged.length > 0) availablePiModels = merged;
      }
      if (srSkills?.ok) {
        const sj = (await srSkills.json()) as {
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
      if (srSession?.ok) {
        const json = (await srSession.json()) as { session?: SessionSnapshotDTO };
        if (json.session) loadedSession = json.session;
      }
    } catch {
      /* keep local state if offline */
    }
    if (this.disposed || this.sessionEpoch !== epoch) return;
    let next = this.currentState;
    if (hasApiKey !== null) next = { ...next, hasApiKey };
    if (availablePiModels) next = { ...next, availablePiModels };
    if (configuredPiModel && !next.piModel) next = { ...next, piModel: configuredPiModel };
    if (skills) next = { ...next, skills };
    let appliedSessionSnapshot = false;
    if (loadedSession && next.activeSessionId === initialSid && !this.snapshotHydratedForSession) {
      const reconciled = reconcileSessionSnapshotState(next, this.activeAssistantMsgId, loadedSession);
      next = reconciled.state;
      this.activeAssistantMsgId = reconciled.activeAssistantMsgId;
      this.snapshotHydratedForSession = true;
      appliedSessionSnapshot = true;
    }
    this.emitState(next);
    if (appliedSessionSnapshot) {
      this.onRunStatusChange?.(
        next.pendingQuestion ? "needs_input" : next.isRunning ? "running" : "idle",
        next.isRunning ? { startedAtMs: next.activeTurnStartedAtMs ?? null } : undefined,
      );
    }
  }

  private enqueueFollowUpItem(text: string, images?: SwiftChatMessage["images"]): void {
    const trimmed = text.trim();
    if (!trimmed && (!images || images.length === 0)) return;
    this.emitState({
      ...this.currentState,
      followUpQueue: [
        ...(this.currentState.followUpQueue ?? []),
        {
          id: `fq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text: trimmed,
          images: images ?? [],
          createdAtMs: Date.now(),
        },
      ],
    });
  }

  dispatch(action: ChatAction): void {
    if (!action || typeof action !== "object" || !("type" in action)) return;
    if (isShellAction(action)) {
      if (action.type === "ready") {
        dispatchToShell(this.shell, action);
        // While CONNECTING, rws.onopen emits a single ready frame to avoid duplicate snapshots.
        if (this.ws?.readyState === WS_OPEN) {
          this.sendRaw(JSON.stringify({ type: "ready" }));
        }
        return;
      }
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
      case "sendPrompt": {
        const txt = action.text ?? action.prompt ?? "";
        if (this.currentState.isRunning) this.enqueueFollowUpItem(txt, action.images);
        else void this.sendPrompt(txt, action.images);
        return;
      }
      case "steer":
        void this.steerActiveTurn(action.text ?? action.prompt ?? "", action.images);
        return;
      case "enqueueFollowUp":
        this.enqueueFollowUpItem(action.text ?? action.prompt ?? "", action.images);
        return;
      case "editFollowUp":
        this.emitState({
          ...this.currentState,
          followUpQueue: (this.currentState.followUpQueue ?? []).map((item) =>
            item.id === action.id ? { ...item, text: action.text ?? item.text } : item,
          ),
        });
        return;
      case "removeFollowUp":
        this.emitState({
          ...this.currentState,
          followUpQueue: (this.currentState.followUpQueue ?? []).filter((item) => item.id !== action.id),
        });
        return;
      case "moveFollowUp": {
        const queue = [...(this.currentState.followUpQueue ?? [])];
        const idx = queue.findIndex((item) => item.id === action.id);
        const target = idx + (action.direction === "up" ? -1 : 1);
        if (idx >= 0 && target >= 0 && target < queue.length) {
          const [moved] = queue.splice(idx, 1);
          if (moved) queue.splice(target, 0, moved);
          this.emitState({ ...this.currentState, followUpQueue: queue });
        }
        return;
      }
      case "retryTurn": {
        const msgs = this.currentState.messages;
        const targetIdx = action.messageId ? msgs.findIndex((m) => m.id === action.messageId) : -1;
        let userMsg: SwiftChatMessage | undefined;
        if (targetIdx > 0) {
          for (let i = targetIdx - 1; i >= 0; i--) {
            if (msgs[i]?.role === "user") { userMsg = msgs[i]; break; }
          }
        }
        if (!userMsg) userMsg = [...msgs].reverse().find((m) => m.role === "user");
        const prompt = (action.prompt ?? userMsg?.text ?? "").trim();
        if (prompt || (userMsg?.images?.length ?? 0) > 0) {
          const skipDuplicate = Boolean(msgs.length > 0 && msgs[msgs.length - 1]?.role === "user");
          void this.sendPrompt(prompt, userMsg?.images, skipDuplicate);
        }
        return;
      }
      case "stop":
        void this.stopActiveTask();
        return;
      case "newSession":
        this.loadSession(null);
        this.onSessionChange?.(null);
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
    const epoch = this.sessionEpoch;
    const sid = this.currentState.activeSessionId;
    const prevQuestion = this.currentState.pendingQuestion;
    if (!sid) {
      this.shell.notify("error", "No active session for answer submission");
      return;
    }
    this.emitState({ ...this.currentState, pendingQuestion: null });
    this.onRunStatusChange?.("running", { startedAtMs: this.currentState.activeTurnStartedAtMs ?? null });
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
      if (this.sessionEpoch !== epoch || this.disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.shell.notify("error", msg);
      if (prevQuestion && !this.currentState.pendingQuestion) {
        this.emitState({ ...this.currentState, pendingQuestion: prevQuestion });
        this.onRunStatusChange?.("needs_input", { startedAtMs: this.currentState.activeTurnStartedAtMs ?? null });
      }
    }
  }

  private async steerActiveTurn(text: string, images?: SwiftChatMessage["images"]): Promise<void> {
    if (this.currentState.isRunning) {
      const stopped = await this.stopActiveTask({ clearQueue: false });
      if (!stopped) return;
    }
    await this.sendPrompt(text, images);
  }

  private async sendPrompt(text: string, images?: SwiftChatMessage["images"], skipUserAppend = false): Promise<void> {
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
    const epoch = this.sessionEpoch;
    const existingSessionId = this.activeSessionId;
    // Assign the session before sending so socket events can be routed as soon as they arrive.
    const sessionId = existingSessionId ?? `sess-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    if (!existingSessionId) {
      this.pendingNewSessionEpoch = epoch;
      this.snapshotHydratedForSession = true;
    }
    this.activeAssistantMsgId = null;
    const turnStartedAtMs = Date.now();
    const nextMessages = skipUserAppend ? this.currentState.messages : [...this.currentState.messages, userMsg];
    this.emitState({
      ...this.currentState,
      activeSessionId: sessionId,
      messages: nextMessages,
      isRunning: true,
      activeTurnPhase: "thinking",
      activeTurnStartedAtMs: turnStartedAtMs,
      activeThinkingDurationMs: null,
    });
    if (!existingSessionId) this.onSessionChange?.(sessionId);
    this.onRunStatusChange?.("running", { startedAtMs: turnStartedAtMs });
    try {
      const uiLocale =
        typeof document !== "undefined" && document.documentElement?.lang
          ? document.documentElement.lang.trim()
          : "";
      const res = await fetch(`${this.apiBase()}/api/v1/sessions/send`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pluginId: this.pluginId,
          deviceId: this.deviceId,
          sessionId,
          ...(this.currentState.piModel ? { model: this.currentState.piModel } : {}),
          ...(this.currentState.piThinkingLevel ? { thinkingLevel: this.currentState.piThinkingLevel } : {}),
          ...(uiLocale ? { locale: uiLocale } : {}),
          prompt: prompt || "Analyze attached image(s)",
          ...(validImages.length > 0 ? { images: validImages } : {}),
          interactionMode: "interactive",
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { sessionId?: string; error?: string };
      if (this.sessionEpoch !== epoch || this.disposed) return;
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      if (this.pendingNewSessionEpoch === epoch) this.pendingNewSessionEpoch = null;
      if (json.sessionId && json.sessionId !== this.currentState.activeSessionId) {
        this.emitState({ ...this.currentState, activeSessionId: json.sessionId });
        this.onSessionChange?.(json.sessionId);
      }
    } catch (err) {
      if (this.pendingNewSessionEpoch === epoch) this.pendingNewSessionEpoch = null;
      if (this.sessionEpoch !== epoch || this.disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.shell.notify("error", msg);
      this.onRunStatusChange?.("error");
      const errAssistant: SwiftChatMessage = {
        id: `err-${Date.now()}`,
        role: "assistant",
        createdAtMs: Date.now(),
        text: `Request failed: ${msg}`,
        images: [],
      };
      this.emitState({
        ...this.currentState,
        messages: [...this.currentState.messages, errAssistant],
        isRunning: false,
        activeTurnPhase: "error",
        activeTurnStartedAtMs: null,
      });
      if (prompt) this.injectExternalComposerInsert(prompt);
    }
  }

  private async stopActiveTask(opts?: { clearQueue?: boolean }): Promise<boolean> {
    if (!this.pluginId || !this.deviceId) return false;
    const epoch = this.sessionEpoch;
    const clearQueue = opts?.clearQueue !== false;
    if (clearQueue) {
      // Drop queued prompts before Core acknowledges the stop and emits RUN_FINISHED.
      this.emitState({ ...this.currentState, followUpQueue: [] });
    }
    try {
      const res = await fetch(`${this.apiBase()}/api/v1/tasks/stop`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pluginId: this.pluginId, deviceId: this.deviceId }),
      });
      if (this.sessionEpoch !== epoch || this.disposed) return false;
      if (!res.ok && res.status !== 404) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      this.emitState({
        ...this.currentState,
        isRunning: false,
        pendingQuestion: null,
        activeTurnPhase: "idle",
        activeTurnStartedAtMs: null,
      });
      this.onRunStatusChange?.("idle");
      return true;
    } catch (err) {
      this.shell.notify("error", err instanceof Error ? err.message : "Failed to stop active task");
      return false;
    }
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

  private notifyErrorOnce(message: string): void {
    const clean = message.trim();
    if (!clean) return;
    const now = Date.now();
    // Suppress paired RUN_ERROR + session_error notifications for the same failure.
    if (now - this.lastErrorNotifyAt < 2500 && (clean === this.lastErrorNotifyText || this.lastErrorNotifyText.length > 0)) {
      return;
    }
    this.lastErrorNotifyAt = now;
    this.lastErrorNotifyText = clean;
    this.shell.notify("error", clean);
  }

  private handleAgUiEvent(ev: Record<string, unknown>, turnId?: string): void {
    const reduced = applyAgUiEventToState(this.currentState, this.activeAssistantMsgId, ev, turnId);
    this.activeAssistantMsgId = reduced.activeAssistantMsgId;
    if (reduced.delta) this.injectExternalDelta(reduced.delta);
    if (reduced.errorMessage) this.notifyErrorOnce(reduced.errorMessage);
    if (reduced.runStatus) {
      this.onRunStatusChange?.(
        reduced.runStatus,
        reduced.runStatus === "running" || reduced.runStatus === "needs_input"
          ? { startedAtMs: reduced.state.activeTurnStartedAtMs ?? null }
          : undefined,
      );
    }
    if (reduced.state !== this.currentState) this.emitState(reduced.state);
    if (ev.type === "RUN_FINISHED" && !reduced.state.isRunning && !reduced.state.pendingQuestion) {
      const queue = this.currentState.followUpQueue ?? [];
      if (queue.length > 0) {
        const [next, ...rest] = queue;
        this.emitState({ ...this.currentState, followUpQueue: rest });
        if (next) void this.sendPrompt(next.text, next.images);
      } else {
        const sid = this.currentState.activeSessionId;
        if (sid) void this.fetchSessionSnapshot(sid, true);
      }
    }
  }

  private handleInboundRaw(raw: unknown): void {
    if (typeof raw !== "string") return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (typeof msg.seq === "number" && Number.isFinite(msg.seq) && msg.seq > this._lastSeq) this._lastSeq = Math.trunc(msg.seq);

    if (typeof msg.sessionId === "string" && msg.sessionId !== this.activeSessionId) {
      if (this.pendingNewSessionEpoch === this.sessionEpoch && this.currentState.isRunning) {
        this.emitState({ ...this.currentState, activeSessionId: msg.sessionId });
        this.onSessionChange?.(msg.sessionId);
      } else {
        return;
      }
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
        this.notifyErrorOnce(String(msg.error ?? "Session error"));
        this.onRunStatusChange?.("error");
        this.emitState({ ...this.currentState, isRunning: false, activeTurnPhase: "error", activeTurnStartedAtMs: null });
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
