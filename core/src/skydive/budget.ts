/** Pure task-budget helpers for clamping Skydive `maxWallSec` to the remaining task deadline. */

export const SKYDIVE_DEFAULT_MAX_WALL_SEC = 600;
export const SKYDIVE_TASK_SAFETY_MARGIN_SEC = 15;
export const SKYDIVE_MIN_MAX_WALL_SEC = 5;
export const MIN_VIABLE_SKYDIVE_WALL_SEC = 20;

export function computeTaskRemainingSec(
  deadlineMs: number | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)) return null;
  return Math.max(0, (deadlineMs - nowMs) / 1000);
}

export interface EffectiveSkydiveBudget {
  readonly effectiveMaxWallSec: number | undefined;
  readonly requestedMaxWallSec: number;
  readonly remainingSec: number | null;
  readonly clamped: boolean;
  /** True when no task deadline is set or the remaining usable budget fits a viable run. */
  readonly sufficient: boolean;
  readonly minViableWallSec: number;
  /** Minimum remaining task seconds (viable run wall + safety margin) required to admit a run. */
  readonly minRequiredSec: number;
}

export function resolveEffectiveSkydiveMaxWallSec(input: {
  readonly requestedMaxWallSec?: number | null;
  readonly deadlineMs?: number | null;
  readonly nowMs?: number;
  readonly safetyMarginSec?: number;
  readonly minWallSec?: number;
  readonly minViableWallSec?: number;
}): EffectiveSkydiveBudget {
  const requestedValid =
    typeof input.requestedMaxWallSec === "number" &&
    Number.isFinite(input.requestedMaxWallSec) &&
    input.requestedMaxWallSec > 0
      ? input.requestedMaxWallSec
      : null;
  const requested = requestedValid ?? SKYDIVE_DEFAULT_MAX_WALL_SEC;
  const margin = Math.max(0, input.safetyMarginSec ?? SKYDIVE_TASK_SAFETY_MARGIN_SEC);
  const minWall = Math.max(1, input.minWallSec ?? SKYDIVE_MIN_MAX_WALL_SEC);
  const minViable = Math.max(1, input.minViableWallSec ?? MIN_VIABLE_SKYDIVE_WALL_SEC);
  const minRequiredSec = minViable + margin;
  const remainingSec = computeTaskRemainingSec(input.deadlineMs, input.nowMs);
  if (remainingSec === null) {
    return {
      effectiveMaxWallSec: requestedValid !== null ? Math.max(1, Math.floor(requestedValid)) : undefined,
      requestedMaxWallSec: requested,
      remainingSec: null,
      clamped: false,
      sufficient: true,
      minViableWallSec: minViable,
      minRequiredSec,
    };
  }
  const budgetSec = Math.max(0, remainingSec - margin);
  const sufficient = budgetSec >= minViable;
  const floorSec = Math.min(minWall, Math.max(1, remainingSec));
  const capped = Math.max(floorSec, Math.min(requested, budgetSec));
  // Skydive CLI `--max-wall-sec` is argparse `type=int`: always return a strict positive integer.
  const effectiveMaxWallSec = Math.max(1, Math.floor(capped));
  return {
    effectiveMaxWallSec,
    requestedMaxWallSec: requested,
    remainingSec,
    clamped: effectiveMaxWallSec < requested - 1e-9,
    sufficient,
    minViableWallSec: minViable,
    minRequiredSec,
  };
}
