import { createStore, type StoreApi } from "zustand/vanilla";
import { normalizeChatState } from "../components/aguiNormalizer";
import { maxOptionalMs } from "../components/ThinkingDrawer";
import {
  INITIAL_STATE,
  type SwiftChatMessage,
  type SwiftChatState,
  type SwiftStreamDelta,
} from "../types";

export interface ChatStoreSnapshot {
  state: SwiftChatState;
  epoch: number;
  hydrated: boolean;
}

export class ChatStore {
  private readonly store: StoreApi<ChatStoreSnapshot>;
  private readonly pendingDeltas = new Map<string, SwiftStreamDelta>();
  private rafHandle: number | null = null;
  private timerHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(initialState: SwiftChatState = INITIAL_STATE) {
    this.store = createStore<ChatStoreSnapshot>(() => ({
      state: normalizeChatState(initialState),
      epoch: 0,
      hydrated: false,
    }));
  }

  getSnapshot = (): ChatStoreSnapshot => this.store.getState();
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  reset(initialState: SwiftChatState = INITIAL_STATE): void {
    this.cancelFlush();
    this.pendingDeltas.clear();
    this.store.setState(
      { state: normalizeChatState(initialState), epoch: 0, hydrated: false },
      true,
    );
  }

  receiveState = (next: SwiftChatState): void => {
    this.cancelFlush();
    this.pendingDeltas.clear();
    const prev = this.store.getState();
    const normalized = normalizeChatState(next, prev.state);
    if (normalized === prev.state && prev.hydrated) return;
    this.store.setState({ state: normalized, epoch: prev.epoch + 1, hydrated: true }, true);
  };

  receiveDelta = (delta: SwiftStreamDelta): void => {
    if (
      !delta?.messageId ||
      (!delta.textDelta &&
        !delta.thinkingDelta &&
        delta.turnPhase === undefined &&
        delta.thinkingDurationMs === undefined)
    )
      return;
    const prev = this.pendingDeltas.get(delta.messageId);
    this.pendingDeltas.set(
      delta.messageId,
      prev
        ? {
            messageId: delta.messageId,
            textDelta: delta.textDelta
              ? `${prev.textDelta ?? ""}${delta.textDelta}`
              : prev.textDelta,
            thinkingDelta: delta.thinkingDelta
              ? `${prev.thinkingDelta ?? ""}${delta.thinkingDelta}`
              : prev.thinkingDelta,
            turnPhase: delta.turnPhase ?? prev.turnPhase,
            thinkingDurationMs:
              delta.thinkingDurationMs !== undefined
                ? (maxOptionalMs(prev.thinkingDurationMs, delta.thinkingDurationMs) ??
                  delta.thinkingDurationMs)
                : prev.thinkingDurationMs,
          }
        : { ...delta },
    );
    this.scheduleFlush();
  };

  flushPendingDeltas = (): void => {
    this.cancelFlush();
    if (this.pendingDeltas.size === 0) return;
    const batch = Array.from(this.pendingDeltas.values());
    this.pendingDeltas.clear();
    const snap = this.store.getState();
    const prev = snap.state;
    const list = Array.isArray(prev.messages) ? prev.messages : [];
    let messages: SwiftChatMessage[] | null = null;
    let activeTurnPhase = prev.activeTurnPhase;
    let activeThinkingDurationMs = prev.activeThinkingDurationMs;

    for (const d of batch) {
      const target = messages ?? list;
      const i = target.findIndex((m) => m.id === d.messageId);
      if (i < 0) continue;
      const cur = target[i];
      const text = d.textDelta ? `${cur.text ?? ""}${d.textDelta}` : (cur.text ?? "");
      const thinkingText = d.thinkingDelta
        ? `${cur.thinkingText ?? ""}${d.thinkingDelta}`
        : cur.thinkingText;
      const turnPhase = d.turnPhase !== undefined ? d.turnPhase : cur.turnPhase;
      const thinkingDurationMs =
        d.thinkingDurationMs !== undefined
          ? (maxOptionalMs(cur.thinkingDurationMs, d.thinkingDurationMs) ?? d.thinkingDurationMs)
          : cur.thinkingDurationMs;
      if (d.turnPhase !== undefined) activeTurnPhase = d.turnPhase;
      if (d.thinkingDurationMs !== undefined) activeThinkingDurationMs = thinkingDurationMs;
      if (
        text === cur.text &&
        thinkingText === cur.thinkingText &&
        turnPhase === cur.turnPhase &&
        thinkingDurationMs === cur.thinkingDurationMs
      )
        continue;
      messages ??= list.slice();
      messages[i] = {
        ...cur,
        text,
        thinkingText,
        turnPhase,
        thinkingDurationMs,
      };
    }
    if (
      !messages &&
      activeTurnPhase === prev.activeTurnPhase &&
      activeThinkingDurationMs === prev.activeThinkingDurationMs
    )
      return;
    this.store.setState(
      {
        ...snap,
        state: {
          ...prev,
          messages: messages ?? prev.messages,
          activeTurnPhase,
          activeThinkingDurationMs,
        },
      },
      true,
    );
  };

  dispose(): void {
    this.cancelFlush();
    this.pendingDeltas.clear();
  }

  private scheduleFlush(): void {
    if (this.rafHandle !== null || this.timerHandle !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.rafHandle = window.requestAnimationFrame(() => {
        this.rafHandle = null;
        this.flushPendingDeltas();
      });
    } else {
      this.timerHandle = setTimeout(() => {
        this.timerHandle = null;
        this.flushPendingDeltas();
      }, 0);
    }
  }

  private cancelFlush(): void {
    if (
      this.rafHandle !== null &&
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    if (this.timerHandle !== null) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }
}
