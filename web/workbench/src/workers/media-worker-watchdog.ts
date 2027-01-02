import type { WorkerStreamStatus } from "./media-worker-protocol.ts";

export const POST_FIRST_FRAME_STALL_MS = 4_000;
export const STALL_RETRY_COOLDOWN_MS = 3_000;

export interface StreamWatchdogState {
  readonly hasEverRenderedFrame: boolean;
  readonly connected: boolean;
  readonly awaitingPacketsSinceMs: number | null;
  readonly lastPacketAtMs: number | null;
  readonly lastRenderedAtMs: number | null;
  readonly lastStallRecoveryAtMs: number | null;
  readonly stallActive: boolean;
  readonly protectedScreen: boolean;
  readonly reconnecting: boolean;
}

export type StreamWatchdogEvent =
  | { readonly type: "connected"; readonly nowMs: number }
  | { readonly type: "manual_reconnect" }
  | { readonly type: "disconnected"; readonly intentional: boolean }
  | { readonly type: "packet_received"; readonly nowMs: number }
  | { readonly type: "frame_rendered"; readonly nowMs: number }
  | { readonly type: "protected_screen" }
  | {
      readonly type: "tick";
      readonly nowMs: number;
      readonly stallThresholdMs?: number;
      readonly retryCooldownMs?: number;
    };

export type StreamWatchdogEffect =
  | { readonly type: "status_changed"; readonly status: WorkerStreamStatus | null }
  | { readonly type: "request_keyframe" };

export interface StreamWatchdogTransition {
  readonly state: StreamWatchdogState;
  readonly effects: readonly StreamWatchdogEffect[];
}

export const INITIAL_STREAM_WATCHDOG_STATE: StreamWatchdogState = {
  hasEverRenderedFrame: false,
  connected: false,
  awaitingPacketsSinceMs: null,
  lastPacketAtMs: null,
  lastRenderedAtMs: null,
  lastStallRecoveryAtMs: null,
  stallActive: false,
  protectedScreen: false,
  reconnecting: false,
};

export function deriveStreamStatus(state: StreamWatchdogState): WorkerStreamStatus | null {
  if (state.protectedScreen) return "protected_screen";
  if (!state.hasEverRenderedFrame) return null;
  if (state.reconnecting) return "reconnecting";
  if (state.stallActive) return "decode_stalled";
  return null;
}

export function shouldArmDecodeStallTimer(state: StreamWatchdogState): boolean {
  return (
    state.hasEverRenderedFrame &&
    state.connected &&
    !state.protectedScreen &&
    state.awaitingPacketsSinceMs !== null
  );
}

export function reduceStreamWatchdog(
  prev: StreamWatchdogState,
  event: StreamWatchdogEvent,
): StreamWatchdogTransition {
  const prevStatus = deriveStreamStatus(prev);
  let next = prev;
  const effects: StreamWatchdogEffect[] = [];

  switch (event.type) {
    case "connected":
      next = {
        ...prev,
        connected: true,
        reconnecting: false,
        stallActive: false,
        awaitingPacketsSinceMs: null,
      };
      break;
    case "manual_reconnect":
      next = {
        ...prev,
        connected: false,
        stallActive: false,
        awaitingPacketsSinceMs: null,
        protectedScreen: false,
        reconnecting: prev.hasEverRenderedFrame,
      };
      break;
    case "disconnected":
      next = {
        ...prev,
        connected: false,
        stallActive: false,
        awaitingPacketsSinceMs: null,
        protectedScreen: event.intentional ? false : prev.protectedScreen,
        reconnecting: !event.intentional && prev.hasEverRenderedFrame,
      };
      break;
    case "packet_received":
      next = {
        ...prev,
        lastPacketAtMs: event.nowMs,
        awaitingPacketsSinceMs:
          prev.hasEverRenderedFrame && prev.connected && prev.awaitingPacketsSinceMs === null
            ? event.nowMs
            : prev.awaitingPacketsSinceMs,
      };
      break;
    case "frame_rendered":
      next = {
        ...prev,
        hasEverRenderedFrame: true,
        lastRenderedAtMs: event.nowMs,
        awaitingPacketsSinceMs: null,
        lastStallRecoveryAtMs: null,
        stallActive: false,
        protectedScreen: false,
        reconnecting: false,
      };
      break;
    case "protected_screen":
      next = {
        ...prev,
        protectedScreen: true,
        stallActive: false,
        awaitingPacketsSinceMs: null,
      };
      break;
    case "tick": {
      if (
        !prev.hasEverRenderedFrame ||
        !prev.connected ||
        prev.protectedScreen ||
        prev.awaitingPacketsSinceMs === null
      ) {
        break;
      }
      const threshold = event.stallThresholdMs ?? POST_FIRST_FRAME_STALL_MS;
      const cooldown = event.retryCooldownMs ?? STALL_RETRY_COOLDOWN_MS;
      if (event.nowMs - prev.awaitingPacketsSinceMs < threshold) break;
      const shouldRetry =
        prev.lastStallRecoveryAtMs === null || event.nowMs - prev.lastStallRecoveryAtMs >= cooldown;
      next = {
        ...prev,
        stallActive: true,
        lastStallRecoveryAtMs: shouldRetry ? event.nowMs : prev.lastStallRecoveryAtMs,
      };
      if (shouldRetry) effects.push({ type: "request_keyframe" });
      break;
    }
  }

  const nextStatus = deriveStreamStatus(next);
  if (nextStatus !== prevStatus) {
    effects.unshift({ type: "status_changed", status: nextStatus });
  }
  return { state: next, effects };
}

export interface StreamWatchdogRunner {
  dispatch(event: StreamWatchdogEvent, reason?: string): void;
  getStatus(): WorkerStreamStatus | null;
  isProtectedScreen(): boolean;
  clearTimer(): void;
  dispose(): void;
}

export function createStreamWatchdogRunner(deps: {
  readonly isDisposed: () => boolean;
  readonly onStatusChange: (status: WorkerStreamStatus | null, reason?: string) => void;
  readonly onRequestKeyframe: () => void;
}): StreamWatchdogRunner {
  let state: StreamWatchdogState = INITIAL_STREAM_WATCHDOG_STATE;
  let protectedReason: string | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const syncTimer = () => {
    if (deps.isDisposed() || !shouldArmDecodeStallTimer(state)) {
      clearTimer();
      return;
    }
    if (stallTimer !== null) return;
    const elapsed = performance.now() - (state.awaitingPacketsSinceMs ?? performance.now());
    const delayMs = state.stallActive
      ? STALL_RETRY_COOLDOWN_MS
      : Math.max(1, POST_FIRST_FRAME_STALL_MS - elapsed);
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (!deps.isDisposed()) dispatch({ type: "tick", nowMs: performance.now() });
    }, delayMs);
    (stallTimer as { unref?: () => void }).unref?.();
  };

  const dispatch = (event: StreamWatchdogEvent, reason?: string) => {
    if (event.type === "protected_screen") protectedReason = reason;
    else if (event.type === "frame_rendered" || event.type === "manual_reconnect") protectedReason = undefined;
    else if (event.type === "disconnected" && event.intentional) protectedReason = undefined;

    const res = reduceStreamWatchdog(state, event);
    state = res.state;
    syncTimer();
    if (deps.isDisposed()) return;
    for (const eff of res.effects) {
      if (eff.type === "status_changed") {
        deps.onStatusChange(eff.status, eff.status === "protected_screen" ? protectedReason : undefined);
      } else if (eff.type === "request_keyframe") {
        deps.onRequestKeyframe();
      }
    }
  };

  return {
    dispatch,
    getStatus: () => deriveStreamStatus(state),
    isProtectedScreen: () => state.protectedScreen,
    clearTimer,
    dispose: clearTimer,
  };
}
