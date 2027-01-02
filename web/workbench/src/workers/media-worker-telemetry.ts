import type { MediaTelemetry } from "./media-worker-protocol.ts";

const TELEMETRY_INTERVAL_MS = 500;
const IDLE_FPS_MS = 1_500;

export interface MediaTelemetryTracker {
  recordFrame(): { firstFrame: boolean };
  resetFpsWindow(): void;
  emit(force?: boolean): void;
  clearTimers(): void;
  dispose(): void;
}

export function createMediaTelemetryTracker(deps: {
  readonly isDisposed: () => boolean;
  readonly getSnapshot: (currentFps: number, firstFrameAtMs: number | null) => MediaTelemetry;
  readonly onEmit: (telemetry: MediaTelemetry) => void;
}): MediaTelemetryTracker {
  let fpsWindowFrames = 0;
  let currentFps = 0;
  let fpsWindowStartMs = performance.now();
  let lastFrameAtMs = 0;
  let lastTelemetrySentMs = -Infinity;
  let firstFrameAtMs: number | null = null;
  let telemetryTimer: ReturnType<typeof setTimeout> | null = null;
  let idleFpsTimer: ReturnType<typeof setInterval> | null = null;

  const clearTelemetryTimer = () => {
    if (telemetryTimer !== null) {
      clearTimeout(telemetryTimer);
      telemetryTimer = null;
    }
  };

  const clearIdleTimer = () => {
    if (idleFpsTimer !== null) {
      clearInterval(idleFpsTimer);
      idleFpsTimer = null;
    }
  };

  const emit = (force = false) => {
    if (deps.isDisposed()) return;
    const now = performance.now();
    const elapsed = now - lastTelemetrySentMs;
    if (!force && elapsed < TELEMETRY_INTERVAL_MS) {
      if (telemetryTimer === null) {
        telemetryTimer = setTimeout(() => {
          telemetryTimer = null;
          emit(true);
        }, Math.max(1, TELEMETRY_INTERVAL_MS - elapsed));
        (telemetryTimer as { unref?: () => void }).unref?.();
      }
      return;
    }
    clearTelemetryTimer();
    if (now - fpsWindowStartMs >= 250) {
      currentFps = Math.round((fpsWindowFrames * 1000) / (now - fpsWindowStartMs));
      fpsWindowFrames = 0;
      fpsWindowStartMs = now;
    }
    lastTelemetrySentMs = now;
    deps.onEmit(deps.getSnapshot(currentFps, firstFrameAtMs));
  };

  const resetFpsWindow = () => {
    clearIdleTimer();
    currentFps = 0;
    fpsWindowFrames = 0;
    fpsWindowStartMs = performance.now();
  };

  return {
    recordFrame() {
      const now = performance.now();
      const firstFrame = firstFrameAtMs === null;
      lastFrameAtMs = now;
      fpsWindowFrames += 1;
      if (firstFrame) firstFrameAtMs = now;
      if (!deps.isDisposed() && idleFpsTimer === null) {
        idleFpsTimer = setInterval(() => {
          if (deps.isDisposed()) {
            clearIdleTimer();
            return;
          }
          if (performance.now() - lastFrameAtMs >= IDLE_FPS_MS) {
            resetFpsWindow();
            emit(true);
          }
        }, 500);
        (idleFpsTimer as { unref?: () => void }).unref?.();
      }
      emit();
      return { firstFrame };
    },
    resetFpsWindow,
    emit,
    clearTimers() {
      clearTelemetryTimer();
      clearIdleTimer();
    },
    dispose() {
      clearTelemetryTimer();
      clearIdleTimer();
    },
  };
}
