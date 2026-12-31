import { performance } from "node:perf_hooks";
import { toIsoTimestampUtc, type HostResumeEvent, type IsoTimestampUtc } from "@anyscreendive/protocol";
import {
  captureNetworkInterfaceSnapshot,
  diffNetworkInterfaceSnapshots,
  type NetworkInterfaceSnapshot,
} from "../media/network-recovery.ts";
import type { CoreLogger } from "../shared/utils.ts";

export { isIgnoredNetworkInterface } from "../media/network-recovery.ts";

export interface HostResumeNotification extends HostResumeEvent {
  readonly detectedAt: IsoTimestampUtc;
  readonly jumpMs?: number;
}

export type HostResumeListener = (event: HostResumeNotification) => Promise<void> | void;

export interface HostEventsOptions {
  readonly pollIntervalMs?: number;
  readonly debounceMs?: number;
  readonly wakeThresholdMs?: number;
  readonly logger?: Pick<CoreLogger, "warn">;
}

export interface WakeDetectionInput {
  readonly wallDeltaMs: number;
  readonly monoDeltaMs: number;
  readonly pollIntervalMs: number;
  readonly thresholdMs?: number;
  readonly platform?: NodeJS.Platform;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_DEBOUNCE_MS = 2_000;
const DEFAULT_WAKE_THRESHOLD_MS = 5_000;
const DEFAULT_WIN32_WAKE_THRESHOLD_MS = 7_500;

export function detectWakeJump(input: WakeDetectionInput): number | null {
  const platform = input.platform ?? process.platform;
  const thresholdMs =
    input.thresholdMs ??
    (platform === "win32" ? DEFAULT_WIN32_WAKE_THRESHOLD_MS : DEFAULT_WAKE_THRESHOLD_MS);
  if (platform === "win32") {
    const excess = input.wallDeltaMs - input.pollIntervalMs;
    return excess > thresholdMs ? Math.round(excess) : null;
  }
  const skew = input.wallDeltaMs - input.monoDeltaMs;
  return skew > thresholdMs ? Math.round(skew) : null;
}

export class HostEventsDetector implements AsyncDisposable {
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly wakeThresholdMs: number;
  private readonly logger?: Pick<CoreLogger, "warn">;
  private readonly listeners = new Set<HostResumeListener>();
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastWallMs = Date.now();
  private lastMonoMs = performance.now();
  private lastNicSnap: NetworkInterfaceSnapshot = {};
  private pendingReason: "wake" | "network_shift" | null = null;
  private pendingJumpMs: number | undefined;
  private dispatching = false;
  private queuedWhileDispatching = false;
  private disposed = false;

  constructor(opts: HostEventsOptions = {}) {
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.wakeThresholdMs = Math.max(500, opts.wakeThresholdMs ?? DEFAULT_WAKE_THRESHOLD_MS);
    this.logger = opts.logger;
  }

  subscribe(listener: HostResumeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.pollTimer || this.disposed) return;
    this.lastWallMs = Date.now();
    this.lastMonoMs = performance.now();
    this.lastNicSnap = captureNetworkInterfaceSnapshot();
    this.pollTimer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.pollTimer.unref();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingReason = null;
    this.pendingJumpMs = undefined;
    this.queuedWhileDispatching = false;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }

  trigger(reason: "wake" | "network_shift", jumpMs?: number): void {
    if (this.disposed) return;
    if (this.pendingReason !== "wake") {
      this.pendingReason = reason;
    }
    if (reason === "wake" && jumpMs !== undefined) {
      this.pendingJumpMs = Math.max(this.pendingJumpMs ?? 0, jumpMs);
    }
    if (this.dispatching) {
      this.queuedWhileDispatching = true;
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flushPending();
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  private poll(): void {
    const wallNow = Date.now();
    const monoNow = performance.now();
    const wallDeltaMs = wallNow - this.lastWallMs;
    const monoDeltaMs = monoNow - this.lastMonoMs;
    this.lastWallMs = wallNow;
    this.lastMonoMs = monoNow;

    const jumpMs = detectWakeJump({
      wallDeltaMs,
      monoDeltaMs,
      pollIntervalMs: this.pollIntervalMs,
      thresholdMs: this.wakeThresholdMs,
    });
    if (jumpMs !== null) {
      this.lastNicSnap = captureNetworkInterfaceSnapshot();
      this.trigger("wake", jumpMs);
      return;
    }

    const nextNic = captureNetworkInterfaceSnapshot();
    if (diffNetworkInterfaceSnapshots(this.lastNicSnap, nextNic)) {
      this.lastNicSnap = nextNic;
      this.trigger("network_shift");
    }
  }

  private async flushPending(): Promise<void> {
    if (this.disposed || this.dispatching || !this.pendingReason) return;
    this.dispatching = true;
    try {
      while (!this.disposed && this.pendingReason) {
        const reason = this.pendingReason;
        const jumpMs = this.pendingJumpMs;
        this.pendingReason = null;
        this.pendingJumpMs = undefined;
        this.queuedWhileDispatching = false;

        const event: HostResumeNotification = {
          reason,
          detectedAt: toIsoTimestampUtc(Date.now()),
          ...(jumpMs !== undefined ? { jumpMs } : {}),
        };
        for (const listener of [...this.listeners]) {
          try {
            await listener(event);
          } catch (err) {
            this.logger?.warn(`[host-events] listener error on ${reason}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (!this.queuedWhileDispatching && !this.pendingReason) break;
      }
    } finally {
      this.dispatching = false;
      if (!this.disposed && this.pendingReason && !this.debounceTimer) {
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          void this.flushPending();
        }, this.debounceMs);
        this.debounceTimer.unref();
      }
    }
  }
}
