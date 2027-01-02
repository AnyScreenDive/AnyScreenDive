/** Pure task-budget helpers for clamping Skydive `maxWallSec` to the remaining task deadline. */

export const SKYDIVE_DEFAULT_MAX_WALL_SEC = 600;
export const SKYDIVE_TASK_SAFETY_MARGIN_SEC = 15;
export const SKYDIVE_MIN_MAX_WALL_SEC = 5;
export const MIN_VIABLE_SKYDIVE_WALL_SEC = 20;
export const PI_SUMMARY_MIN_RESERVE_SEC = 30;
export const PI_SUMMARY_MAX_RESERVE_SEC = 45;
export const PI_HARD_WRAPUP_MIN_RESERVE_SEC = 18;
export const PI_HARD_WRAPUP_MAX_RESERVE_SEC = 30;
export const PI_SUMMARY_RESERVE_MAX_READONLY_CALLS = 1;

export interface PiSummaryWrapUpState {
  readonly active: boolean;
  readonly remainingSec: number;
  readonly reserveSec: number;
}

export type PiSummaryReserveReason = "insufficient_budget_refusal" | "post_skydive_reserve";

export type PiSummaryReserveLatchState =
  | { readonly phase: "inactive"; readonly skydiveRunCount: number }
  | {
      readonly phase: "latched";
      readonly skydiveRunCount: number;
      readonly reason: PiSummaryReserveReason;
      readonly readOnlyCallsUsed: 0 | 1;
    };

export type PiSummaryReserveLatchEvent =
  | { readonly type: "reset_turn" }
  | { readonly type: "skydive_budget_refused" }
  | {
      readonly type: "skydive_completed";
      readonly remainingSec: number | null;
      readonly taskTimeoutSec: number | null;
    };

export interface PiSummaryReserveToolDecision {
  readonly nextState: PiSummaryReserveLatchState;
  readonly block: boolean;
  readonly reason?: string;
}

export interface PiSummaryReserveRuntime {
  getState(): PiSummaryReserveLatchState;
  resetForTurn(): void;
  onSkydiveBudgetRefused(): void;
  onSkydiveCompleted(remainingSec: number | null, taskTimeoutSec: number | null): void;
  onBeforeToolCall(input: {
    readonly toolName: string;
    readonly isReadOnlyProbe: boolean;
    readonly deadlineMs: number | null | undefined;
    readonly taskTimeoutSec: number | null | undefined;
    readonly nowMs?: number;
  }): { block: true; reason: string } | undefined;
}

/**
 * Reserves headroom for Pi's final summary turn inside a bounded task deadline.
 * Scales smoothly from 15s (<=60s tasks) -> 30s (120s tasks) -> 45s (>=180s tasks).
 */
export function computePiSummaryReserveSec(totalSec: number): number {
  if (!Number.isFinite(totalSec) || totalSec <= 60) return SKYDIVE_TASK_SAFETY_MARGIN_SEC;
  if (totalSec >= 180) return PI_SUMMARY_MAX_RESERVE_SEC;
  if (totalSec >= 120) {
    return Math.round(PI_SUMMARY_MIN_RESERVE_SEC + ((totalSec - 120) / 60) * (PI_SUMMARY_MAX_RESERVE_SEC - PI_SUMMARY_MIN_RESERVE_SEC));
  }
  return Math.round(SKYDIVE_TASK_SAFETY_MARGIN_SEC + ((totalSec - 60) / 60) * (PI_SUMMARY_MIN_RESERVE_SEC - SKYDIVE_TASK_SAFETY_MARGIN_SEC));
}

/**
 * Evaluates whether Pi's tool loop has entered its hard wrap-up reserve window `[18, 30]s`.
 * Always keeps `reserveSec < taskTimeoutSec * 0.4` so tiny test timeouts never block immediately.
 */
export function shouldEnterPiSummaryWrapUp(
  deadlineMs: number | null | undefined,
  taskTimeoutSec: number | null | undefined,
  nowMs: number = Date.now(),
): PiSummaryWrapUpState {
  const remainingSec = computeTaskRemainingSec(deadlineMs, nowMs);
  if (remainingSec === null) {
    return { active: false, remainingSec: Number.POSITIVE_INFINITY, reserveSec: 0 };
  }
  const timeoutSec =
    typeof taskTimeoutSec === "number" && Number.isFinite(taskTimeoutSec) && taskTimeoutSec > 0
      ? taskTimeoutSec
      : null;
  const rawReserve =
    timeoutSec === null
      ? PI_HARD_WRAPUP_MIN_RESERVE_SEC
      : Math.max(
          PI_HARD_WRAPUP_MIN_RESERVE_SEC,
          Math.min(PI_HARD_WRAPUP_MAX_RESERVE_SEC, Math.round(timeoutSec * 0.12)),
        );
  const reserveSec =
    timeoutSec !== null && rawReserve >= timeoutSec * 0.4
      ? Math.max(0, Math.round(timeoutSec * 0.35 * 100) / 100)
      : rawReserve;
  return {
    active: remainingSec <= reserveSec,
    remainingSec,
    reserveSec,
  };
}

export function createInitialPiSummaryReserveState(): PiSummaryReserveLatchState {
  return { phase: "inactive", skydiveRunCount: 0 };
}

export function reducePiSummaryReserveLatch(
  state: PiSummaryReserveLatchState,
  event: PiSummaryReserveLatchEvent,
): PiSummaryReserveLatchState {
  switch (event.type) {
    case "reset_turn":
      return createInitialPiSummaryReserveState();
    case "skydive_budget_refused":
      if (state.phase === "latched") return state;
      return {
        phase: "latched",
        skydiveRunCount: state.skydiveRunCount,
        reason: "insufficient_budget_refusal",
        readOnlyCallsUsed: 0,
      };
    case "skydive_completed": {
      const skydiveRunCount = state.skydiveRunCount + 1;
      if (state.phase === "latched") {
        return { ...state, skydiveRunCount };
      }
      if (
        event.remainingSec !== null &&
        Number.isFinite(event.remainingSec) &&
        event.remainingSec <= computePiSummaryReserveSec(event.taskTimeoutSec ?? event.remainingSec)
      ) {
        return {
          phase: "latched",
          skydiveRunCount,
          reason: "post_skydive_reserve",
          readOnlyCallsUsed: 0,
        };
      }
      return { phase: "inactive", skydiveRunCount };
    }
  }
}

export function evaluatePiSummaryReserveToolCall(
  state: PiSummaryReserveLatchState,
  input: {
    readonly toolName: string;
    readonly isReadOnlyProbe: boolean;
    readonly deadlineMs: number | null | undefined;
    readonly taskTimeoutSec: number | null | undefined;
    readonly nowMs?: number;
  },
): PiSummaryReserveToolDecision {
  const wrapUp = shouldEnterPiSummaryWrapUp(input.deadlineMs, input.taskTimeoutSec, input.nowMs ?? Date.now());
  const timeoutSec =
    typeof input.taskTimeoutSec === "number" && Number.isFinite(input.taskTimeoutSec) && input.taskTimeoutSec > 0
      ? input.taskTimeoutSec
      : null;

  let nextState = state;
  if (
    nextState.phase === "inactive" &&
    nextState.skydiveRunCount >= 1 &&
    Number.isFinite(wrapUp.remainingSec) &&
    wrapUp.remainingSec <= computePiSummaryReserveSec(timeoutSec ?? wrapUp.remainingSec)
  ) {
    nextState = {
      phase: "latched",
      skydiveRunCount: nextState.skydiveRunCount,
      reason: "post_skydive_reserve",
      readOnlyCallsUsed: 0,
    };
  }

  if (wrapUp.active) {
    return {
      nextState,
      block: true,
      reason: `TASK_SUMMARY_RESERVE_ACTIVE: Only ${Math.ceil(wrapUp.remainingSec)}s remain (reserve=${wrapUp.reserveSec}s). Stop calling tools immediately and produce your final non-empty summary from already-gathered evidence before the deadline.`,
    };
  }

  if (nextState.phase !== "latched") {
    return { nextState, block: false };
  }

  const remainingLabel = Number.isFinite(wrapUp.remainingSec)
    ? `${Math.ceil(wrapUp.remainingSec)}s remain`
    : "budget reserve active";
  const triggerLabel =
    nextState.reason === "insufficient_budget_refusal"
      ? "run_skydive_case was refused for insufficient task budget"
      : "run_skydive_case already ran and entered the summary reserve window";

  if (!input.isReadOnlyProbe) {
    return {
      nextState,
      block: true,
      reason: `TASK_SUMMARY_RESERVE_ACTIVE: ${triggerLabel} (${remainingLabel}). Tool '${input.toolName}' is blocked. Stop calling write/heavy/navigation tools immediately and produce your final non-empty summary from already-gathered evidence.`,
    };
  }

  if (nextState.readOnlyCallsUsed >= PI_SUMMARY_RESERVE_MAX_READONLY_CALLS) {
    return {
      nextState,
      block: true,
      reason: `TASK_SUMMARY_RESERVE_ACTIVE: ${triggerLabel} (${remainingLabel}), and the ${PI_SUMMARY_RESERVE_MAX_READONLY_CALLS} allowed lightweight read-only check has already been used. Stop calling tools immediately and produce your final non-empty summary from already-gathered evidence.`,
    };
  }

  return {
    nextState: { ...nextState, readOnlyCallsUsed: 1 },
    block: false,
  };
}

export function createPiSummaryReserveRuntime(): PiSummaryReserveRuntime {
  let state: PiSummaryReserveLatchState = createInitialPiSummaryReserveState();
  return {
    getState: () => state,
    resetForTurn: () => {
      state = reducePiSummaryReserveLatch(state, { type: "reset_turn" });
    },
    onSkydiveBudgetRefused: () => {
      state = reducePiSummaryReserveLatch(state, { type: "skydive_budget_refused" });
    },
    onSkydiveCompleted: (remainingSec, taskTimeoutSec) => {
      state = reducePiSummaryReserveLatch(state, { type: "skydive_completed", remainingSec, taskTimeoutSec });
    },
    onBeforeToolCall: (input) => {
      const decision = evaluatePiSummaryReserveToolCall(state, input);
      state = decision.nextState;
      return decision.block ? { block: true, reason: decision.reason! } : undefined;
    },
  };
}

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
  /** Reserves extra Pi final-summary time slice when `safetyMarginSec` is omitted. */
  readonly piOrchestrated?: boolean;
  /** Original task timeout in seconds (when known) so mid-turn delays keep full summary reserve. */
  readonly taskTimeoutSec?: number | null;
}): EffectiveSkydiveBudget {
  const requestedValid =
    typeof input.requestedMaxWallSec === "number" &&
    Number.isFinite(input.requestedMaxWallSec) &&
    input.requestedMaxWallSec > 0
      ? input.requestedMaxWallSec
      : null;
  const requested = requestedValid ?? SKYDIVE_DEFAULT_MAX_WALL_SEC;
  const minWall = Math.max(1, input.minWallSec ?? SKYDIVE_MIN_MAX_WALL_SEC);
  const minViable = Math.max(1, input.minViableWallSec ?? MIN_VIABLE_SKYDIVE_WALL_SEC);
  const remainingSec = computeTaskRemainingSec(input.deadlineMs, input.nowMs);
  const defaultMargin = input.piOrchestrated && (input.taskTimeoutSec ?? remainingSec) !== null
    ? computePiSummaryReserveSec(input.taskTimeoutSec ?? remainingSec ?? 0)
    : SKYDIVE_TASK_SAFETY_MARGIN_SEC;
  const margin = Math.max(0, input.safetyMarginSec ?? defaultMargin);
  const minRequiredSec = minViable + margin;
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
