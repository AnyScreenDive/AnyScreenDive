import { monitorEventLoopDelay } from "node:perf_hooks";
import { toIsoTimestampUtc, type EventLoopDelayStats } from "@anyscreendive/protocol";

export interface WatchdogActivityState {
  readonly activeTasks: number;
  readonly activeLeases: number;
  readonly attachedClients: number;
}

export interface WakeJumpEvent {
  readonly jumpMs: number;
  readonly detectedAt: string;
}

export interface IdleWatchdogOptions {
  readonly pollIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly jumpThresholdMs?: number;
  readonly now?: () => number;
  readonly getActivity: () => WatchdogActivityState;
  readonly onIdleShutdown?: () => void;
  readonly onWakeJump?: (event: WakeJumpEvent) => void;
}

export const DEFAULT_WATCHDOG_POLL_MS = 2_000;
export const DEFAULT_IDLE_SHUTDOWN_MS = 0;
export const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 7_000;

function nsToMs(ns: number): number {
  return Number.isFinite(ns) && ns >= 0 ? Math.round((ns / 1e6) * 1000) / 1000 : 0;
}

export class EventLoopMonitor {
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay>;
  private running = false;

  constructor(resolutionMs = 10) {
    this.histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.histogram.enable();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.histogram.disable();
  }

  reset(): void {
    this.histogram.reset();
  }

  snapshot(): EventLoopDelayStats {
    if (this.histogram.count === 0) {
      return { min: 0, mean: 0, max: 0, p50: 0, p95: 0, p99: 0 };
    }
    return {
      min: nsToMs(this.histogram.min),
      mean: nsToMs(this.histogram.mean),
      max: nsToMs(this.histogram.max),
      p50: nsToMs(this.histogram.percentile(50)),
      p95: nsToMs(this.histogram.percentile(95)),
      p99: nsToMs(this.histogram.percentile(99)),
    };
  }
}

export class IdleWatchdog {
  private readonly pollIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly jumpThresholdMs: number;
  private readonly now: () => number;
  private readonly getActivity: () => WatchdogActivityState;
  private readonly onIdleShutdown?: () => void;
  private readonly onWakeJump?: (event: WakeJumpEvent) => void;
  private timer: NodeJS.Timeout | null = null;
  private idleSinceMs: number | null = null;
  private lastTickMs: number | null = null;
  private shutdownFired = false;

  constructor(opts: IdleWatchdogOptions) {
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? DEFAULT_WATCHDOG_POLL_MS);
    this.idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? DEFAULT_IDLE_SHUTDOWN_MS);
    this.jumpThresholdMs = Math.max(0, opts.jumpThresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS);
    this.now = opts.now ?? Date.now;
    this.getActivity = opts.getActivity;
    this.onIdleShutdown = opts.onIdleShutdown;
    this.onWakeJump = opts.onWakeJump;
  }

  start(): void {
    if (this.timer || (this.idleTimeoutMs <= 0 && !this.onWakeJump)) return;
    this.lastTickMs = this.now();
    this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.lastTickMs = null;
  }

  touchActivity(): void {
    this.idleSinceMs = null;
  }

  getIdleSinceMs(): number | null {
    return this.idleSinceMs;
  }

  private tick(): void {
    const nowMs = this.now();
    const deltaMs = this.lastTickMs === null ? 0 : nowMs - this.lastTickMs;
    this.lastTickMs = nowMs;
    if (deltaMs > this.jumpThresholdMs) {
      this.idleSinceMs = null;
      this.onWakeJump?.({ jumpMs: deltaMs, detectedAt: toIsoTimestampUtc(nowMs) });
      return;
    }
    if (this.idleTimeoutMs <= 0 || this.shutdownFired) return;
    const activity = this.getActivity();
    if (activity.activeTasks > 0 || activity.activeLeases > 0 || activity.attachedClients > 0) {
      this.idleSinceMs = null;
      return;
    }
    this.idleSinceMs ??= nowMs;
    if (nowMs - this.idleSinceMs >= this.idleTimeoutMs) {
      this.shutdownFired = true;
      this.stop();
      this.onIdleShutdown?.();
    }
  }
}
