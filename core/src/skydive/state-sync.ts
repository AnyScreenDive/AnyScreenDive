/** Coalesced chat delta & shallow state patch sync (zero extra patch library dependency). */

export interface CoalescedDeltaPayload {
  readonly messageId: string;
  readonly textDelta?: string;
  readonly thinkingDelta?: string;
}

export interface ShallowStatePatch<TState extends Record<string, unknown>> {
  readonly kind: "full" | "patch";
  readonly state: Partial<TState>;
  readonly changedKeys: (keyof TState)[];
}

export interface CoalescedChatStateSyncOptions<TState extends Record<string, unknown>> {
  readonly deltaIntervalMs?: number;
  readonly stateIntervalMs?: number;
  readonly onPushDelta?: (payload: CoalescedDeltaPayload, json: string) => void;
  readonly onPushState?: (state: TState, json: string, patch: ShallowStatePatch<TState>, forceFull: boolean) => void;
}

export function computeShallowStatePatch<TState extends Record<string, unknown>>(
  prev: TState | null,
  next: TState,
  forceFull = false,
): ShallowStatePatch<TState> {
  const keys = Object.keys(next) as (keyof TState)[];
  if (!prev || forceFull) return { kind: "full", state: next, changedKeys: keys };
  const changed: (keyof TState)[] = [];
  const state: Partial<TState> = {};
  for (const key of keys) {
    if (prev[key] !== next[key] && JSON.stringify(prev[key]) !== JSON.stringify(next[key])) {
      changed.push(key);
      state[key] = next[key];
    }
  }
  return { kind: "patch", state, changedKeys: changed };
}

export class CoalescedChatStateSync<TState extends Record<string, unknown>> {
  private readonly deltaMs: number;
  private readonly stateMs: number;
  private readonly onPushDelta?: (payload: CoalescedDeltaPayload, json: string) => void;
  private readonly onPushState?: (state: TState, json: string, patch: ShallowStatePatch<TState>, forceFull: boolean) => void;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDelta: { messageId: string; textDelta: string; thinkingDelta: string } | null = null;
  private pendingState: TState | null = null;
  private pendingForce = false;
  private latestState: TState | null = null;
  private lastPushMs = 0;

  constructor(opts: CoalescedChatStateSyncOptions<TState> = {}) {
    this.deltaMs = Math.max(10, opts.deltaIntervalMs ?? 33);
    this.stateMs = Math.max(16, opts.stateIntervalMs ?? 80);
    this.onPushDelta = opts.onPushDelta;
    this.onPushState = opts.onPushState;
  }

  pushDelta(messageId: string, delta: { textDelta?: string; thinkingDelta?: string }): void {
    if (!messageId || (!delta.textDelta && !delta.thinkingDelta)) return;
    if (this.pendingDelta && this.pendingDelta.messageId !== messageId) this.flushDeltaNow();
    if (!this.pendingDelta) {
      this.pendingDelta = { messageId, textDelta: "", thinkingDelta: "" };
    }
    if (delta.textDelta) this.pendingDelta.textDelta += delta.textDelta;
    if (delta.thinkingDelta) this.pendingDelta.thinkingDelta += delta.thinkingDelta;
    if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        this.deltaTimer = null;
        this.flushDeltaNow();
      }, this.deltaMs);
      this.deltaTimer.unref?.();
    }
  }

  flushDeltaNow(): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    const p = this.pendingDelta;
    this.pendingDelta = null;
    if (!p || (!p.textDelta && !p.thinkingDelta)) return;
    const payload: CoalescedDeltaPayload = {
      messageId: p.messageId,
      ...(p.textDelta ? { textDelta: p.textDelta } : {}),
      ...(p.thinkingDelta ? { thinkingDelta: p.thinkingDelta } : {}),
    };
    this.onPushDelta?.(payload, JSON.stringify(payload));
  }

  syncState(next: TState, forceFull = false): void {
    this.pendingState = next;
    if (forceFull) this.pendingForce = true;
    const elapsed = Date.now() - this.lastPushMs;
    if (forceFull || elapsed >= this.stateMs) {
      if (this.stateTimer) {
        clearTimeout(this.stateTimer);
        this.stateTimer = null;
      }
      this.flushStateNow();
      return;
    }
    if (!this.stateTimer) {
      this.stateTimer = setTimeout(() => {
        this.stateTimer = null;
        this.flushStateNow();
      }, Math.max(5, this.stateMs - elapsed));
      this.stateTimer.unref?.();
    }
  }

  flushStateNow(): void {
    if (!this.pendingState) return;
    this.flushDeltaNow();
    const next = this.pendingState;
    const force = this.pendingForce;
    this.pendingState = null;
    this.pendingForce = false;
    const patch = computeShallowStatePatch(this.latestState, next, force);
    if (!force && patch.changedKeys.length === 0) return;
    this.latestState = next;
    this.lastPushMs = Date.now();
    this.onPushState?.(next, JSON.stringify(next), patch, force);
  }

  dispose(): void {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.deltaTimer = null;
    this.stateTimer = null;
    this.pendingDelta = null;
    this.pendingState = null;
    this.pendingForce = false;
  }
}
