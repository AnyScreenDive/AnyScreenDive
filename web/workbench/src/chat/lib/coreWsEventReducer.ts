import type {
  ChatAction,
  SwiftChatMessage,
  SwiftChatState,
  SwiftRunCard,
  SwiftStreamDelta,
  SwiftToolCallItem,
} from "../types.ts";
import { normalizeRunCard } from "./evidenceNormalizer.ts";

export interface ChatStateMicroPatch {
  fields?: Partial<SwiftChatState>;
  messageUpsert?: SwiftChatMessage;
  messageRemoveId?: string;
  toolCallUpsert?: { messageId: string; toolCall: SwiftToolCallItem };
  runCardPatch?: { runId: string; patch: Partial<SwiftRunCard> };
}

export interface SessionSnapshotDTO {
  messages?: Array<Record<string, unknown>>;
  pendingQuestion?: SwiftChatState["pendingQuestion"];
  contextWindowState?: SwiftChatState["contextWindowState"];
  modelId?: string | null;
  isRunning?: boolean;
  activeTurnStartedAtMs?: number | null;
  activeTurnPhase?: string | null;
  activeTurnMessageId?: string | null;
}

const TURN_PHASES: ReadonlySet<string> = new Set(["idle", "thinking", "calling_tool", "automating", "streaming", "error"]);

function normalizeTurnPhase(raw: unknown): SwiftChatState["activeTurnPhase"] {
  return typeof raw === "string" && TURN_PHASES.has(raw) ? (raw as SwiftChatState["activeTurnPhase"]) : null;
}

export function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function applyMicroPatch(prev: SwiftChatState, rawPatch: Partial<SwiftChatState> & ChatStateMicroPatch): SwiftChatState {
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

export function normalizePersistedMessage(raw: Record<string, unknown>, idx: number): SwiftChatMessage {
  const roleRaw = String(raw.role ?? "assistantText");
  const role =
    roleRaw === "user" || roleRaw === "assistantRun" || roleRaw === "assistantText" || roleRaw === "assistantTurn" || roleRaw === "compaction" || roleRaw === "caseCheckRejected"
      ? roleRaw
      : "assistantText";
  const createdAtMs = typeof raw.createdAtMs === "number" ? raw.createdAtMs : Date.parse(String(raw.createdAt ?? "")) || Date.now();
  const runCard = normalizeRunCard(raw.runCard as SwiftRunCard | null | undefined);
  const toolCalls = Array.isArray(raw.toolCalls)
    ? (raw.toolCalls as SwiftToolCallItem[]).map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const nextCard = normalizeRunCard(tc.runCard);
        return nextCard === tc.runCard ? tc : { ...tc, runCard: nextCard };
      })
    : [];
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `msg-persisted-${idx}`,
    role,
    createdAtMs,
    text: typeof raw.text === "string" ? raw.text : "",
    thinkingText: typeof raw.thinkingText === "string" ? raw.thinkingText : typeof raw.thinking === "string" ? raw.thinking : null,
    toolCalls,
    runCard,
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
    ...(role === "caseCheckRejected"
      ? {
          ...(typeof raw.checkTitle === "string" ? { checkTitle: raw.checkTitle } : {}),
          ...(Array.isArray(raw.checkIssues) ? { checkIssues: raw.checkIssues.filter((x): x is string => typeof x === "string") } : {}),
          ...(typeof raw.checkSuggestion === "string" ? { checkSuggestion: raw.checkSuggestion } : {}),
          ...(typeof raw.originalPrompt === "string" ? { originalPrompt: raw.originalPrompt } : {}),
        }
      : {}),
  };
}

export function hydrateSessionSnapshotState(prev: SwiftChatState, proj: SessionSnapshotDTO): SwiftChatState {
  const messages = (proj.messages ?? []).map((m, i) => normalizePersistedMessage(m, i));
  const isRunning = Boolean(proj.isRunning);
  const startedAtMs =
    typeof proj.activeTurnStartedAtMs === "number" &&
    Number.isFinite(proj.activeTurnStartedAtMs) &&
    proj.activeTurnStartedAtMs > 0
      ? proj.activeTurnStartedAtMs
      : null;
  const phase = normalizeTurnPhase(proj.activeTurnPhase);
  const last = messages[messages.length - 1];
  const lastThinkingDurationMs =
    typeof last?.thinkingDurationMs === "number" && Number.isFinite(last.thinkingDurationMs)
      ? last.thinkingDurationMs
      : null;
  return {
    ...prev,
    messages,
    isRunning,
    pendingQuestion: proj.pendingQuestion ?? null,
    contextWindowState: proj.contextWindowState ?? null,
    activeTurnStartedAtMs: isRunning ? startedAtMs : null,
    activeTurnPhase: isRunning ? (phase ?? last?.turnPhase ?? "thinking") : "idle",
    activeThinkingDurationMs: isRunning ? lastThinkingDurationMs : null,
    ...(proj.modelId ? { piModel: proj.modelId } : {}),
  };
}

export function resolveSessionSnapshotActiveAssistantMsgId(
  proj: Pick<SessionSnapshotDTO, "isRunning" | "activeTurnMessageId" | "activeTurnStartedAtMs">,
  messages: readonly SwiftChatMessage[],
): string | null {
  if (!proj.isRunning) return null;
  const explicitId = typeof proj.activeTurnMessageId === "string" && proj.activeTurnMessageId ? proj.activeTurnMessageId : null;
  if (explicitId && messages.some((m) => m.id === explicitId)) return explicitId;
  const last = messages[messages.length - 1];
  if (last && last.role === "assistantTurn" && typeof proj.activeTurnStartedAtMs === "number") return last.id;
  return null;
}

export function buildAskUserHttpPayload(action: Extract<ChatAction, { type: "submitAskUser" }>): {
  requestId: string;
  answer?: string;
  answers?: Record<string, unknown>;
  selectedIds?: string[];
  cancelled?: boolean;
} {
  const cancelled = action.status === "skipped" || action.status === "cancelled";
  const selectedIds = !cancelled && Array.isArray(action.selectedIds) && action.selectedIds.length > 0
    ? action.selectedIds.map((id) => String(id)).filter((id) => id.trim().length > 0)
    : undefined;
  const answer = !cancelled
    ? action.text ?? (selectedIds?.length === 1 ? selectedIds[0] : undefined)
    : undefined;
  const answers = !cancelled && action.fieldValues && Object.keys(action.fieldValues).length > 0
    ? action.fieldValues
    : undefined;
  return {
    requestId: action.requestId,
    ...(answer !== undefined ? { answer } : {}),
    ...(answers !== undefined ? { answers } : {}),
    ...(selectedIds && selectedIds.length > 0 ? { selectedIds } : {}),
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
    const eventStartedAtMs =
      typeof ev.timestamp === "number" && Number.isFinite(ev.timestamp) && ev.timestamp > 0 ? ev.timestamp : nowMs;
    return {
      state: {
        ...state,
        isRunning: true,
        activeTurnPhase: "thinking",
        activeTurnStartedAtMs: inputState.activeTurnStartedAtMs ?? eventStartedAtMs,
      },
      activeAssistantMsgId: msgId,
      runStatus: "running",
    };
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
    const prev = msg.text ?? "";
    const afterTool = Boolean(msg.needsParagraphBreak || msg.turnPhase === "calling_tool");
    let delta = ev.delta;
    if (afterTool && prev.length > 0 && !prev.endsWith("\n\n") && delta.length > 0) {
      const stripped = delta.replace(/^[ \t]+/, "");
      if (stripped.length > 0 && !stripped.startsWith("\n\n")) {
        delta = prev.endsWith("\n") ? (stripped.startsWith("\n") ? stripped : `\n${stripped}`) : `\n\n${stripped}`;
      }
    }
    const clearBreak = delta.trim().length > 0 ? false : msg.needsParagraphBreak;
    return {
      state: applyMicroPatch(state, {
        messageUpsert: {
          ...msg,
          text: `${prev}${delta}`,
          turnPhase: "streaming",
          needsParagraphBreak: clearBreak,
        },
      }),
      activeAssistantMsgId: msgId,
      delta: { messageId: msg.id, textDelta: delta, turnPhase: "streaming" },
    };
  }
  if (type === "TOOL_CALL_START") {
    const { state, msg, msgId } = ensureMsgInState(inputState, activeAssistantMsgId, turnId, nowMs);
    const id = String(ev.toolCallId ?? `tc-${nowMs}`);
    if (msg.toolCalls?.some((call) => call.id === id)) return { state, activeAssistantMsgId: msgId };
    const tc: SwiftToolCallItem = {
      id,
      precedingText: msg.text || null,
      toolName: String(ev.toolCallName ?? "tool"),
      argsSummary: String(ev.argsSummary ?? ""),
      status: "running",
      category: (ev.category as SwiftToolCallItem["category"]) ?? null,
      startedAtMs: nowMs,
    };
    return {
      state: applyMicroPatch(state, {
        fields: { isRunning: true, activeTurnPhase: "calling_tool" },
        messageUpsert: { ...msg, text: "", turnPhase: "calling_tool", needsParagraphBreak: false },
        toolCallUpsert: { messageId: msg.id, toolCall: tc },
      }),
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
      finishedAtMs: nowMs,
      elapsedMs:
        typeof ev.elapsedMs === "number"
          ? ev.elapsedMs
          : typeof existing?.elapsedMs === "number"
            ? existing.elapsedMs
            : typeof existing?.startedAtMs === "number"
              ? Math.max(0, nowMs - existing.startedAtMs)
              : undefined,
      ...(typeof ev.mediaUrl === "string" ? { mediaUrl: ev.mediaUrl } : {}),
      ...(runCard ? { runCard } : {}),
    };
    return {
      state: applyMicroPatch(ensured.state, {
        ...(runCard
          ? { messageUpsert: { ...ensured.msg, turnPhase: "calling_tool", needsParagraphBreak: true, runCard: ensured.msg.runCard ?? runCard } }
          : { messageUpsert: { ...ensured.msg, turnPhase: "calling_tool", needsParagraphBreak: true } }),
        toolCallUpsert: { messageId: ensured.msg.id, toolCall: nextToolCall },
      }),
      activeAssistantMsgId: ensured.msgId,
    };
  }
  if (type === "RUN_FINISHED" || type === "RUN_ERROR") {
    const msgId = activeAssistantMsgId ?? (turnId ? `asst-${turnId}` : null);
    const m = msgId ? inputState.messages.find((x) => x.id === msgId) : null;
    const errText = type === "RUN_ERROR" ? String(ev.message ?? "Run failed") : undefined;
    const usageRec = asRec(ev.usage);
    const tokenUsage = usageRec ? { ...m?.tokenUsage } : undefined;
    if (tokenUsage && usageRec) {
      for (const field of ["input", "output", "cached"] as const) {
        const count = usageRec[field];
        if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
          tokenUsage[field] = (tokenUsage[field] ?? 0) + count;
        }
      }
      if (typeof usageRec.model === "string") tokenUsage.model = usageRec.model;
    }
    const durationMs = typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) ? ev.durationMs : undefined;
    const next = m
      ? applyMicroPatch(inputState, {
          messageUpsert: {
            ...m,
            turnPhase: type === "RUN_ERROR" ? "error" : "idle",
            needsParagraphBreak: false,
            ...(durationMs !== undefined ? { turnDurationMs: durationMs } : {}),
            ...(tokenUsage ? { tokenUsage } : {}),
          },
        })
      : inputState;
    return {
      state: {
        ...next,
        isRunning: false,
        activeTurnPhase: type === "RUN_ERROR" ? "error" : "idle",
        activeTurnStartedAtMs: null,
      },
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
