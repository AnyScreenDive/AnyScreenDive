/**
 * Pure in-flight turn reducer used to expose live Pi progress to late-joining clients
 * before `turn_end` persists the assistant message into `.ui.json`.
 * ZERO I/O, ZERO Pi SDK imports, ZERO `process.env` reads.
 */

import { toIsoTimestampUtc, type AgUiSurface, type ChatToolCallItem, type RunCard, type TokenUsage, type ToolCallCategory, type TurnPhase } from "@anyscreendive/protocol";
import { applyAgUiSurfaceUpdate, type PersistedChatMessage } from "./session-persistence.ts";
import { thinkingBlockSeparator } from "./pure-thinking.ts";

export type ActiveTurnToolCall = ChatToolCallItem & {
  stageIndex?: number | null;
  stageTotal?: number | null;
  phase?: string | null;
  precedingText?: string | null;
  startedAtMs?: number | null;
  finishedAtMs?: number | null;
};

export interface ActiveTurnState {
  readonly startedAtMs: number;
  readonly phase: TurnPhase;
  readonly text: string;
  readonly thinking: string;
  readonly thinkingStartedAtMs: number | null;
  readonly thinkingBlockBoundary: boolean;
  readonly totalThinkMs: number;
  readonly turnDurationMs: number | null;
  readonly toolCalls: ActiveTurnToolCall[];
  readonly aguiSurfaces: AgUiSurface[];
  readonly runCard: RunCard | null;
  readonly tokenUsage: TokenUsage | null;
}

export interface ActiveTurnSnapshot {
  readonly startedAtMs: number;
  readonly phase: TurnPhase;
  readonly assistantMessage: PersistedChatMessage;
}

const TURN_PHASES: ReadonlySet<string> = new Set(["idle", "thinking", "calling_tool", "automating", "streaming", "error"]);

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isTurnPhase(value: unknown): value is TurnPhase {
  return typeof value === "string" && TURN_PHASES.has(value);
}

export function createActiveTurnState(startedAtMs = Date.now(), phase: TurnPhase = "thinking"): ActiveTurnState {
  return {
    startedAtMs,
    phase,
    text: "",
    thinking: "",
    thinkingStartedAtMs: null,
    thinkingBlockBoundary: false,
    totalThinkMs: 0,
    turnDurationMs: null,
    toolCalls: [],
    aguiSurfaces: [],
    runCard: null,
    tokenUsage: null,
  };
}

function upsertToolCall(
  toolCalls: readonly ActiveTurnToolCall[],
  id: string,
  updater: (existing: ActiveTurnToolCall) => ActiveTurnToolCall,
): ActiveTurnToolCall[] {
  const idx = toolCalls.findIndex((t) => t.id === id);
  if (idx < 0) return [...toolCalls];
  const next = toolCalls.slice();
  next[idx] = updater(toolCalls[idx]!);
  return next;
}

function applyToolProgress(state: ActiveTurnState, raw: Record<string, unknown>): ActiveTurnState {
  const id = String(raw.toolCallId ?? raw.callId ?? "").trim();
  if (!id) return state;
  const existing = state.toolCalls.find((t) => t.id === id);
  if (!existing) return state;
  const liveTailLines = Array.isArray(raw.liveTailLines)
    ? raw.liveTailLines.map((line) => String(line ?? "")).filter(Boolean)
    : undefined;
  const runCard = asRec(raw.runCard) as RunCard | null;
  const nextToolCalls = upsertToolCall(state.toolCalls, id, (tool) => ({
    ...tool,
    ...(typeof raw.text === "string" ? { progressText: raw.text } : {}),
    ...(typeof raw.stageIndex === "number" && Number.isFinite(raw.stageIndex) ? { stageIndex: raw.stageIndex } : {}),
    ...(typeof raw.stageTotal === "number" && Number.isFinite(raw.stageTotal) ? { stageTotal: raw.stageTotal } : {}),
    ...(typeof raw.phase === "string" ? { phase: raw.phase } : {}),
    ...(liveTailLines !== undefined ? { liveTailLines } : {}),
    ...(runCard ? { runCard } : {}),
  }));
  return {
    ...state,
    toolCalls: nextToolCalls,
    ...(runCard ? { runCard } : {}),
  };
}

export function applyActiveTurnRunCard(state: ActiveTurnState, toolCallId: string, runCard: RunCard): ActiveTurnState {
  return {
    ...state,
    runCard,
    toolCalls: upsertToolCall(state.toolCalls, toolCallId, (tool) => ({ ...tool, runCard })),
  };
}

/** Pure reducer for AG-UI envelopes and `turn_end` payloads emitted by `TurnEventAccumulator`. */
export function reduceActiveTurnEvent(
  state: ActiveTurnState,
  payload: Record<string, unknown>,
  nowMs = Date.now(),
): ActiveTurnState {
  if (payload.type === "turn_end") {
    const hasPreceding = state.toolCalls.some((tool) => Boolean(tool.precedingText));
    const text = hasPreceding
      ? typeof payload.trailingText === "string"
        ? payload.trailingText
        : state.text
      : typeof payload.text === "string" && payload.text.length > 0
        ? payload.text
        : state.text;
    const thinking = typeof payload.thinking === "string" && payload.thinking.length > 0 ? payload.thinking : state.thinking;
    const totalThinkMs =
      typeof payload.thinkingDurationMs === "number" && Number.isFinite(payload.thinkingDurationMs)
        ? Math.max(state.totalThinkMs, payload.thinkingDurationMs)
        : state.totalThinkMs;
    const turnDurationMs =
      typeof payload.turnDurationMs === "number" && Number.isFinite(payload.turnDurationMs)
        ? payload.turnDurationMs
        : state.turnDurationMs;
    const usage = asRec(payload.tokenUsage);
    const tokenUsage = usage
      ? {
          ...(typeof usage.input === "number" ? { input: usage.input } : {}),
          ...(typeof usage.output === "number" ? { output: usage.output } : {}),
          ...(typeof usage.cached === "number" ? { cached: usage.cached } : {}),
        }
      : state.tokenUsage;
    return {
      ...state,
      text,
      thinking,
      thinkingStartedAtMs: null,
      thinkingBlockBoundary: false,
      totalThinkMs,
      turnDurationMs,
      tokenUsage,
      ...(typeof payload.error === "string" && payload.error ? { phase: "error" as const } : {}),
    };
  }
  if (payload.type !== "agui") return state;
  const ev = asRec(payload.event);
  if (!ev) return state;
  const type = String(ev.type ?? "");
  switch (type) {
    case "RUN_STARTED":
      return { ...state, phase: "thinking" };
    case "STATE_SNAPSHOT": {
      const snap = asRec(ev.snapshot);
      if (!snap) return state;
      const nextPhase = isTurnPhase(snap.turnPhase) ? snap.turnPhase : state.phase;
      const usage = asRec(snap.tokenUsage);
      const tokenUsage = usage
        ? {
            ...(typeof usage.input === "number" ? { input: usage.input } : {}),
            ...(typeof usage.output === "number" ? { output: usage.output } : {}),
            ...(typeof usage.cached === "number" ? { cached: usage.cached } : {}),
          }
        : state.tokenUsage;
      return { ...state, phase: nextPhase, tokenUsage };
    }
    case "THINKING_START": {
      const startingNewBlock = state.thinkingStartedAtMs === null;
      return {
        ...state,
        thinkingStartedAtMs: state.thinkingStartedAtMs ?? nowMs,
        thinkingBlockBoundary:
          state.thinkingBlockBoundary || (startingNewBlock && state.thinking.length > 0),
      };
    }
    case "THINKING_CONTENT": {
      if (typeof ev.delta !== "string") return state;
      const newBlock =
        state.thinkingBlockBoundary ||
        (state.thinkingStartedAtMs === null && state.thinking.length > 0);
      const sep = newBlock ? thinkingBlockSeparator(state.thinking, ev.delta) : "";
      return {
        ...state,
        phase: "thinking",
        thinking: `${state.thinking}${sep}${ev.delta}`,
        thinkingStartedAtMs: state.thinkingStartedAtMs ?? nowMs,
        thinkingBlockBoundary: false,
      };
    }
    case "THINKING_END": {
      const durationMs = typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) ? ev.durationMs : state.totalThinkMs;
      return {
        ...state,
        thinkingStartedAtMs: null,
        thinkingBlockBoundary: false,
        totalThinkMs: Math.max(state.totalThinkMs, durationMs),
      };
    }
    case "TEXT_MESSAGE_START":
      return { ...state, phase: "streaming" };
    case "TEXT_MESSAGE_CONTENT": {
      if (typeof ev.delta !== "string") return state;
      return { ...state, phase: "streaming", text: `${state.text}${ev.delta}` };
    }
    case "TOOL_CALL_START": {
      const id = String(ev.toolCallId ?? `tc-${nowMs}`);
      if (state.toolCalls.some((tool) => tool.id === id)) return { ...state, phase: "calling_tool" };
      const category =
        typeof ev.category === "string" && ["shell", "file", "device", "automation", "ui"].includes(ev.category)
          ? (ev.category as ToolCallCategory)
          : null;
      const precedingText =
        typeof ev.precedingText === "string" && ev.precedingText
          ? ev.precedingText
          : state.text.trim() || "";
      const toolCall: ActiveTurnToolCall = {
        id,
        toolName: String(ev.toolCallName ?? "tool"),
        argsSummary: String(ev.argsSummary ?? ""),
        status: "running",
        ...(category ? { category } : {}),
        ...(precedingText ? { precedingText } : {}),
        startedAtMs: nowMs,
      };
      return { ...state, phase: "calling_tool", text: "", toolCalls: [...state.toolCalls, toolCall] };
    }
    case "TOOL_CALL_ARGS": {
      if (typeof ev.delta !== "string") return state;
      const id = String(ev.toolCallId ?? "");
      if (!state.toolCalls.some((tool) => tool.id === id)) return state;
      return {
        ...state,
        toolCalls: upsertToolCall(state.toolCalls, id, (tool) => ({
          ...tool,
          argsJson: `${tool.argsJson ?? ""}${ev.delta}`,
        })),
      };
    }
    case "TOOL_CALL_RESULT": {
      const id = String(ev.toolCallId ?? "");
      const runCard = (asRec(ev.runCard) ?? asRec(asRec(ev.details)?.runCard)) as RunCard | null;
      const existing = state.toolCalls.find((tool) => tool.id === id);
      if (!existing && !runCard) return state;
      const elapsedMs = typeof ev.elapsedMs === "number" && Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : null;
      const mediaUrl = typeof ev.mediaUrl === "string" ? ev.mediaUrl : null;
      const status: ActiveTurnToolCall["status"] = ev.ok === false ? "error" : "done";
      const nextToolCalls: ActiveTurnToolCall[] = existing
        ? upsertToolCall(state.toolCalls, id, (tool) => ({
            ...tool,
            status,
            outputPreview: typeof ev.content === "string" ? ev.content : tool.outputPreview ?? null,
            elapsedMs: elapsedMs ?? tool.elapsedMs ?? null,
            finishedAtMs: nowMs,
            ...(mediaUrl ? { mediaUrl } : {}),
            ...(runCard ? { runCard } : {}),
          }))
        : [
            ...state.toolCalls,
            {
              id: id || `tc-${nowMs}`,
              toolName: String(ev.toolCallName ?? (runCard ? "run_skydive_case" : "tool")),
              argsSummary: "",
              status,
              outputPreview: typeof ev.content === "string" ? ev.content : null,
              elapsedMs,
              finishedAtMs: nowMs,
              ...(mediaUrl ? { mediaUrl } : {}),
              ...(runCard ? { runCard } : {}),
            },
          ];
      return {
        ...state,
        toolCalls: nextToolCalls,
        ...(runCard ? { runCard } : {}),
      };
    }
    case "RUN_FINISHED": {
      const result = asRec(ev.result);
      const resultThinkMs =
        result && typeof result.thinkingDurationMs === "number" && Number.isFinite(result.thinkingDurationMs)
          ? Math.max(state.totalThinkMs, result.thinkingDurationMs)
          : state.totalThinkMs;
      const durationMs =
        typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) ? ev.durationMs : state.turnDurationMs;
      const usage = asRec(ev.usage);
      const tokenUsage = usage
        ? {
            ...(typeof usage.input === "number" ? { input: usage.input } : {}),
            ...(typeof usage.output === "number" ? { output: usage.output } : {}),
            ...(typeof usage.cached === "number" ? { cached: usage.cached } : {}),
          }
        : state.tokenUsage;
      return {
        ...state,
        phase: "idle",
        thinkingStartedAtMs: null,
        thinkingBlockBoundary: false,
        totalThinkMs: resultThinkMs,
        turnDurationMs: durationMs,
        tokenUsage,
      };
    }
    case "RUN_ERROR":
      return { ...state, phase: "error", thinkingStartedAtMs: null, thinkingBlockBoundary: false };
    case "CUSTOM": {
      const val = asRec(ev.value);
      if (ev.name === "tool_call_progress" && val) return applyToolProgress(state, val);
      if (ev.name === "agui.surface" || ev.name === "surface") {
        const surface = asRec(val?.surface);
        if (!surface || typeof surface.id !== "string") return state;
        const mode = val?.mode === "remove" ? "remove" : "upsert";
        return {
          ...state,
          aguiSurfaces: applyAgUiSurfaceUpdate(
            state.aguiSurfaces,
            surface as unknown as AgUiSurface,
            mode,
          ),
        };
      }
      return state;
    }
    default:
      return state;
  }
}

export function buildActiveTurnSnapshot(
  state: ActiveTurnState,
  opts: { turnId?: string | null; nowMs?: number } = {},
): ActiveTurnSnapshot {
  const nowMs = opts.nowMs ?? Date.now();
  const liveThinkMs = state.thinkingStartedAtMs !== null ? Math.max(0, nowMs - state.thinkingStartedAtMs) : 0;
  const thinkingDurationMs = Math.round(state.totalThinkMs + liveThinkMs);
  const turnId = opts.turnId?.trim() || "active";
  const assistantMessage: PersistedChatMessage = {
    id: `asst-${turnId}`,
    role: "assistantTurn",
    createdAt: toIsoTimestampUtc(state.startedAtMs),
    createdAtMs: state.startedAtMs,
    text: state.text,
    ...(state.thinking ? { thinkingText: state.thinking } : {}),
    ...(thinkingDurationMs > 0 ? { thinkingDurationMs } : {}),
    ...(state.turnDurationMs !== null ? { turnDurationMs: state.turnDurationMs } : {}),
    ...(state.toolCalls.length ? { toolCalls: state.toolCalls.map((tool) => ({ ...tool })) } : {}),
    ...(state.aguiSurfaces.length ? { aguiSurfaces: [...state.aguiSurfaces] } : {}),
    ...(state.runCard ? { runCard: state.runCard } : {}),
    ...(state.tokenUsage ? { tokenUsage: state.tokenUsage } : {}),
    turnPhase: state.phase,
  };
  return {
    startedAtMs: state.startedAtMs,
    phase: state.phase,
    assistantMessage,
  };
}
