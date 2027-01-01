export interface ThinkingTimerState { key: string; startedAtMs: number | null; accumulatedMs: number }
export interface AdvanceThinkingTimerInput {
  key: string; pendingKey: string; isTurnRunning: boolean; isThinking: boolean;
  baselineDurationMs: number | null | undefined; nowMs: number;
  externalStartedAtMs?: number | null;
}

const posOrZero = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function maxOptionalMs(...values: Array<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) best = best === null ? v : Math.max(best, v);
  }
  return best;
}

export function advanceThinkingTimer(prev: ThinkingTimerState | null, input: AdvanceThinkingTimerInput): ThinkingTimerState | null {
  const { key, pendingKey, isTurnRunning, isThinking, baselineDurationMs, nowMs } = input;
  const base = posOrZero(baselineDurationMs);
  const ext = posOrZero(input.externalStartedAtMs) || null;
  if (!isTurnRunning && !isThinking) return null;
  const same = prev !== null && (prev.key === key || (prev.key === pendingKey && key !== pendingKey));
  const prevAcc = same ? prev.accumulatedMs : 0;
  const prevLive = same && prev.startedAtMs !== null ? Math.max(0, nowMs - prev.startedAtMs) : 0;
  const high = Math.max(prevAcc, prevLive, base);
  if (isThinking) {
    let start: number;
    if (same && prev.startedAtMs !== null) start = base > prevLive + 50 ? nowMs - base : prev.startedAtMs;
    else if (base > 0) start = nowMs - base;
    else if (ext !== null && ext <= nowMs) start = ext;
    else start = nowMs - high;
    if (nowMs - start < prevAcc) start = nowMs - prevAcc;
    return prev && prev.key === key && prev.startedAtMs === start && prev.accumulatedMs === high
      ? prev : { key, startedAtMs: start, accumulatedMs: high };
  }
  if (!same && base === 0) return null;
  return prev && prev.key === key && prev.startedAtMs === null && prev.accumulatedMs === high
    ? prev : { key, startedAtMs: null, accumulatedMs: high };
}

export function computeThinkingAnchor(prevAnchorMs: number | null, isThinking: boolean, baselineDurationMs: number | null | undefined, nowMs: number): number | null {
  if (!isThinking) return null;
  const base = posOrZero(baselineDurationMs);
  return prevAnchorMs === null || base > Math.max(0, nowMs - prevAnchorMs) + 50 ? nowMs - base : prevAnchorMs;
}

export function computeLiveThinkingMs(anchorStartMs: number | null, nowMs: number, baselineDurationMs?: number | null): number {
  const base = typeof baselineDurationMs === "number" && Number.isFinite(baselineDurationMs) && baselineDurationMs >= 0 ? baselineDurationMs : null;
  if (anchorStartMs === null) return base ?? 0;
  const elapsed = Math.max(0, nowMs - anchorStartMs);
  return base !== null ? Math.max(elapsed, base) : elapsed;
}
