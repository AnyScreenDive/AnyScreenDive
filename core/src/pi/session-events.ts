/** Per-session turn & AG-UI event accumulator (ZERO module globals, ZERO Pi SDK imports, ZERO `process.env`). */

import {
  AGUI_EVENT_TYPES,
  classifyToolCategory,
  createAgUiEvent,
  createSurfaceEvent,
  createToolCallProgressEvent,
  normalizeTokenUsage,
  synthesizeSurfacesForToolOutcome,
  wrapAgUiEnvelope,
  type AgUiEvent,
  type AgUiEventType,
  type GalleryItem,
  type InlineImageUrlResolver,
  type TokenUsage,
  type TurnPhase,
} from "./pure-agui.ts";
import {
  buildToolUpdateEventPayloads,
  MAX_OUTPUT_PREVIEW_BYTES,
  safeStringifyArgs,
  summarizeToolArgs,
  truncateUtf8,
} from "./pure-output-trim.ts";
import { thinkingBlockSeparator } from "./pure-thinking.ts";

export interface TurnEventAccumulatorOptions {
  readonly getThreadId: () => string;
  readonly emit: (payload: Record<string, unknown>) => void;
  readonly emitStatus: (text: string) => void;
  readonly onTurnFinalized: () => void;
  readonly onCompactionEnd: (event: Record<string, unknown>) => void;
  readonly getPendingRunCard?: (toolCallId: string) => unknown;
  readonly finalizeOn?: readonly string[];
  readonly isSingleStream?: boolean;
  readonly localizeStatus?: (key: "compacting" | "compaction_failed", detail?: string) => string;
  readonly summarizeToolArgs?: (toolName: string, args: unknown) => string;
  readonly synthesizeSurfaces?: typeof synthesizeSurfacesForToolOutcome;
  readonly resolveInlineImageUrl?: InlineImageUrlResolver;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractTextFromContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .flatMap((raw) => {
        const block = asRec(raw);
        if (block?.type === "text" && typeof block.text === "string") return [block.text];
        return block?.type === "image"
          ? [`[image:${typeof block.mimeType === "string" ? block.mimeType : "image/jpeg"}]`]
          : [];
      })
      .join("\n");
  }
  const rec = asRec(content);
  if (typeof rec?.text === "string") return rec.text;
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

export function extractThinkingFromMessage(msg: unknown): string {
  const content = asRec(msg)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const rec = asRec(block);
      return rec?.type === "thinking" && typeof rec.thinking === "string" ? rec.thinking : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function freshTurnState() {
  return {
    text: "",
    toolTextCursor: 0,
    thinking: "",
    error: null as string | null,
    hasRunCard: false,
    runStarted: false,
    startMs: Date.now(),
    thinkStartMs: 0,
    totalThinkMs: 0,
    textMsgId: null as string | null,
    phase: "idle" as TurnPhase,
    usage: null as TokenUsage | null,
    gallery: [] as GalleryItem[],
    toolStarts: new Map<string, number>(),
    activeTools: new Map<string, string>(),
  };
}

function accumulateTokenUsage(prev: TokenUsage | null, next: TokenUsage): TokenUsage {
  if (!prev) return { ...next };
  const sum = (a: number | null | undefined, b: number | null | undefined) =>
    typeof a === "number" || typeof b === "number" ? (a ?? 0) + (b ?? 0) : undefined;
  const input = sum(prev.input, next.input);
  const output = sum(prev.output, next.output);
  const cached = sum(prev.cached, next.cached);
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cached !== undefined ? { cached } : {}),
  };
}

export class TurnEventAccumulator {
  private readonly deps: TurnEventAccumulatorOptions;
  private readonly finalizeEvents: Set<string>;
  private state = freshTurnState();
  private msgSeq = 0;
  turnActive = false;
  activeTurnId: string | null = null;
  turnSeq = 0;

  constructor(deps: TurnEventAccumulatorOptions) {
    this.deps = deps;
    this.finalizeEvents = new Set(deps.finalizeOn ?? ["agent_end"]);
  }

  get hasRunCard(): boolean {
    return this.state.hasRunCard;
  }

  markRunCardSeen(): void {
    this.state.hasRunCard = true;
  }

  private runIdOf(tid?: string | null): string {
    return (tid !== undefined ? tid : this.activeTurnId) || `run-${this.turnSeq}`;
  }

  private emitTurnEvent(payload: Record<string, unknown>, tid?: string | null): void {
    const id = tid !== undefined ? tid : this.activeTurnId;
    this.deps.emit(id != null && payload.turnId === undefined ? { ...payload, turnId: id } : payload);
  }

  private emitAgUi(type: AgUiEventType, fields: Record<string, unknown> = {}, tid?: string | null): void {
    const event: AgUiEvent = createAgUiEvent(type, fields);
    this.deps.emit(wrapAgUiEnvelope(event, tid !== undefined ? tid : this.activeTurnId));
  }

  private emitSnapshot(phase: TurnPhase, activeToolName: string | null): void {
    this.state.phase = phase;
    this.emitAgUi(AGUI_EVENT_TYPES.STATE_SNAPSHOT, {
      snapshot: {
        turnPhase: phase,
        activeToolName,
        ...(this.state.usage ? { tokenUsage: { ...this.state.usage } } : {}),
      },
    });
  }

  private ensureStarted(): void {
    if (this.state.runStarted) return;
    this.state.runStarted = true;
    this.emitAgUi(AGUI_EVENT_TYPES.RUN_STARTED, {
      threadId: this.deps.getThreadId(),
      runId: this.runIdOf(),
    });
    this.emitSnapshot("thinking", null);
  }

  private closeThinking(): void {
    if (!this.state.thinkStartMs) return;
    this.state.totalThinkMs += Math.max(0, Date.now() - this.state.thinkStartMs);
    this.state.thinkStartMs = 0;
    this.emitAgUi(AGUI_EVENT_TYPES.THINKING_END, { durationMs: Math.round(this.state.totalThinkMs) });
  }

  private closeText(): void {
    if (!this.state.textMsgId) return;
    const messageId = this.state.textMsgId;
    this.state.textMsgId = null;
    this.emitAgUi(AGUI_EVENT_TYPES.TEXT_MESSAGE_END, { messageId });
  }

  beginTurn(turnId: string | null): number {
    this.turnSeq += 1;
    this.activeTurnId = turnId;
    this.turnActive = true;
    this.state = freshTurnState();
    return this.turnSeq;
  }

  emitPreStartError(message: string, tid: string | null): void {
    this.emitAgUi(
      AGUI_EVENT_TYPES.RUN_ERROR,
      { threadId: this.deps.getThreadId(), runId: this.runIdOf(tid), message },
      tid,
    );
    this.emitTurnEvent({ type: "turn_end", text: "", thinking: "", error: message }, tid);
    this.emitTurnEvent({ type: "agent_end" }, tid);
  }

  finalizeTurn(fallbackError?: string): void {
    if (!this.turnActive) return;
    const tid = this.activeTurnId;
    const errMsg = fallbackError ?? this.state.error ?? undefined;
    this.closeThinking();
    this.closeText();
    for (const [id, name] of this.state.activeTools.entries()) {
      const start = this.state.toolStarts.get(id);
      const elapsedMs = start ? Math.max(0, Math.round(Date.now() - start)) : 0;
      this.emitAgUi(AGUI_EVENT_TYPES.TOOL_CALL_RESULT, {
        messageId: `tool-msg-${id}`,
        toolCallId: id,
        content: errMsg ? String(errMsg) : "aborted",
        role: "tool",
        ok: false,
        elapsedMs,
      });
      this.emitAgUi(AGUI_EVENT_TYPES.STEP_FINISHED, { stepName: name });
    }
    const turnDurationMs = Math.max(0, Math.round(Date.now() - this.state.startMs));
    const thinkingDurationMs = Math.round(this.state.totalThinkMs);
    const tokenUsage = this.state.usage ? { ...this.state.usage } : undefined;
    const { text, thinking, toolTextCursor } = this.state;
    const trailingText = toolTextCursor > 0 ? text.slice(toolTextCursor).trim() : text;
    const threadId = this.deps.getThreadId();
    const runId = this.runIdOf(tid);

    this.turnActive = false;
    this.activeTurnId = null;
    this.state = freshTurnState();

    const metrics = { thinkingDurationMs, turnDurationMs, ...(tokenUsage ? { tokenUsage } : {}) };
    if (errMsg) {
      this.emitAgUi(AGUI_EVENT_TYPES.RUN_ERROR, { threadId, runId, message: String(errMsg) }, tid);
    } else {
      this.emitAgUi(
        AGUI_EVENT_TYPES.RUN_FINISHED,
        {
          threadId,
          runId,
          durationMs: turnDurationMs,
          ...(tokenUsage ? { usage: tokenUsage } : {}),
          result: { text, thinking, ...metrics },
        },
        tid,
      );
    }
    this.emitAgUi(
      AGUI_EVENT_TYPES.STATE_SNAPSHOT,
      { snapshot: { turnPhase: errMsg ? "error" : "idle", ...metrics, activeToolName: null } },
      tid,
    );
    this.emitTurnEvent({ type: "turn_end", text, trailingText, thinking, ...metrics, ...(errMsg ? { error: String(errMsg) } : {}) }, tid);
    this.emitTurnEvent({ type: "agent_end" }, tid);
    this.deps.onTurnFinalized();
  }

  handleSessionEvent(ev: Record<string, unknown>): void {
    const type = String(ev.type ?? "");
    if (type === "agent_start") {
      if (!this.turnActive) {
        this.turnActive = true;
        this.state = freshTurnState();
      }
      this.emitTurnEvent({ type: "agent_start" });
      this.ensureStarted();
      return;
    }
    if (type === "compaction_start" || type === "auto_compaction_start") {
      this.deps.emitStatus(this.deps.localizeStatus ? this.deps.localizeStatus("compacting") : "Compacting context…");
      return;
    }
    if (type === "compaction_end" || type === "auto_compaction_end") {
      const err = ev.errorMessage ? String(ev.errorMessage) : undefined;
      this.deps.emitStatus(
        err
          ? this.deps.localizeStatus
            ? this.deps.localizeStatus("compaction_failed", err)
            : `Compaction failed: ${err}`
          : "",
      );
      this.deps.onCompactionEnd(ev);
      return;
    }
    if (type === "message_update") {
      this.ensureStarted();
      const deltaEv = asRec(ev.assistantMessageEvent);
      const deltaType = String(deltaEv?.type ?? "");
      if (deltaType === "thinking_start") {
        if (this.state.thinkStartMs) this.closeThinking();
        return;
      }
      if (deltaType === "thinking_end") {
        this.closeThinking();
        return;
      }
      if (deltaType === "thinking_delta" && typeof deltaEv?.delta === "string") {
        const startsNewBlock = !this.state.thinkStartMs;
        if (startsNewBlock) {
          this.state.thinkStartMs = Date.now();
          this.emitAgUi(AGUI_EVENT_TYPES.THINKING_START, {});
        }
        if (startsNewBlock && this.state.thinking.length > 0) {
          const sep = thinkingBlockSeparator(this.state.thinking, deltaEv.delta);
          if (sep) {
            this.state.thinking += sep;
            this.emitAgUi(AGUI_EVENT_TYPES.THINKING_CONTENT, { delta: sep });
          }
        }
        this.state.thinking += deltaEv.delta;
        this.emitAgUi(AGUI_EVENT_TYPES.THINKING_CONTENT, { delta: deltaEv.delta });
      } else if (deltaType === "text_delta" && typeof deltaEv?.delta === "string") {
        this.closeThinking();
        if (!this.state.textMsgId) {
          this.msgSeq += 1;
          this.state.textMsgId = `msg-${this.turnSeq}-${this.msgSeq}`;
          this.emitAgUi(AGUI_EVENT_TYPES.TEXT_MESSAGE_START, { messageId: this.state.textMsgId, role: "assistant" });
          this.emitSnapshot("streaming", null);
          if (!this.deps.isSingleStream && this.state.text.length > 0 && !this.state.text.endsWith("\n\n")) {
            const trailingNl = this.state.text.endsWith("\n") ? 1 : 0;
            const leadingNl = deltaEv.delta.startsWith("\n\n") ? 2 : deltaEv.delta.startsWith("\n") ? 1 : 0;
            const needed = Math.max(0, 2 - trailingNl - leadingNl);
            if (needed > 0) {
              const sep = "\n".repeat(needed);
              this.state.text += sep;
              this.emitAgUi(AGUI_EVENT_TYPES.TEXT_MESSAGE_CONTENT, {
                messageId: this.state.textMsgId,
                delta: sep,
              });
            }
          }
        }
        this.state.text += deltaEv.delta;
        this.emitAgUi(AGUI_EVENT_TYPES.TEXT_MESSAGE_CONTENT, {
          messageId: this.state.textMsgId,
          delta: deltaEv.delta,
        });
      }
      return;
    }
    if (type === "message_end") {
      const msg = asRec(ev.message);
      if (msg?.role === "assistant") {
        const usage = normalizeTokenUsage(msg.usage);
        if (usage) this.state.usage = accumulateTokenUsage(this.state.usage, usage);
        if (!this.state.text) this.state.text = extractTextFromContent(msg.content);
        if (!this.state.thinking) this.state.thinking = extractThinkingFromMessage(msg);
        if (msg.stopReason === "error" && typeof msg.errorMessage === "string") {
          this.state.error = msg.errorMessage;
        }
      }
      return;
    }
    if (type === "tool_execution_start") {
      this.ensureStarted();
      this.closeThinking();
      this.closeText();
      const toolCallId = String(ev.toolCallId ?? `tc-${Date.now()}`);
      const toolName = String(ev.toolName ?? "tool");
      const precedingText = this.state.text.slice(this.state.toolTextCursor).trim();
      this.state.toolTextCursor = this.state.text.length;
      this.state.toolStarts.set(toolCallId, Date.now());
      this.state.activeTools.set(toolCallId, toolName);
      this.emitAgUi(AGUI_EVENT_TYPES.STEP_STARTED, { stepName: toolName });
      this.emitAgUi(AGUI_EVENT_TYPES.TOOL_CALL_START, {
        toolCallId,
        toolCallName: toolName,
        category: classifyToolCategory(toolName),
        argsSummary: (this.deps.summarizeToolArgs ?? summarizeToolArgs)(toolName, ev.args),
        ...(precedingText ? { precedingText } : {}),
      });
      this.emitAgUi(AGUI_EVENT_TYPES.TOOL_CALL_ARGS, {
        toolCallId,
        delta: safeStringifyArgs(ev.args, MAX_OUTPUT_PREVIEW_BYTES),
      });
      this.emitSnapshot(toolName === "run_skydive_case" ? "automating" : "calling_tool", toolName);
      return;
    }
    if (type === "tool_execution_update") {
      const payloads = buildToolUpdateEventPayloads(
        ev as { toolCallId?: string; partialResult?: unknown },
        (s) => truncateUtf8(s),
      );
      if (payloads) {
        this.deps.emit(wrapAgUiEnvelope(createToolCallProgressEvent(payloads.progress), this.activeTurnId));
      }
      return;
    }
    if (type === "tool_execution_end") {
      const toolCallId = String(ev.toolCallId ?? "");
      const toolName = String(ev.toolName ?? this.state.activeTools.get(toolCallId) ?? "tool");
      const start = this.state.toolStarts.get(toolCallId);
      const elapsedMs = start ? Math.max(0, Math.round(Date.now() - start)) : 0;
      this.state.activeTools.delete(toolCallId);
      this.state.toolStarts.delete(toolCallId);
      const resRec = asRec(ev.result);
      const detailsRec = asRec(resRec?.details);
      const ok = !ev.isError && resRec?.isError !== true;
      const synthesized = (this.deps.synthesizeSurfaces ?? synthesizeSurfacesForToolOutcome)({
        toolName,
        ok,
        result: ev.result,
        existingGalleryItems: this.state.gallery,
        resolveImageUrl: this.deps.resolveInlineImageUrl,
      });
      this.state.gallery = synthesized.nextGalleryItems;
      for (const surface of synthesized.surfaces) {
        this.deps.emit(wrapAgUiEnvelope(createSurfaceEvent({ surface }), this.activeTurnId));
      }
      const runCard = detailsRec?.runCard ?? this.deps.getPendingRunCard?.(toolCallId) ?? null;
      const preview = truncateUtf8(extractTextFromContent(resRec?.content ?? ev.result));
      this.emitAgUi(AGUI_EVENT_TYPES.TOOL_CALL_END, { toolCallId });
      this.emitAgUi(AGUI_EVENT_TYPES.TOOL_CALL_RESULT, {
        messageId: `tool-msg-${toolCallId}`,
        toolCallId,
        content: preview,
        role: "tool",
        ok,
        elapsedMs,
        ...(synthesized.mediaUrl ? { mediaUrl: synthesized.mediaUrl } : {}),
        ...(runCard ? { runCard } : {}),
      });
      this.emitAgUi(AGUI_EVENT_TYPES.STEP_FINISHED, { stepName: toolName });
      if (toolName === "run_skydive_case") this.state.hasRunCard = true;
      return;
    }
    if (this.finalizeEvents.has(type)) {
      this.finalizeTurn();
    }
  }
}
