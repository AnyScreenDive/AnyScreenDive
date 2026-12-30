export const SKYDIVE_IPC_PREFIX = "[skydive-ipc]";
export const DEFAULT_TARGET_SWITCH_ACK_TIMEOUT_MS = 5_000;

export interface WebTargetSwitchPayload {
  readonly targetId: string;
  readonly targetGeneration: number;
  readonly wsUrl: string;
}

export type TargetSwitchAckResult =
  | { readonly ok: true; readonly targetId: string; readonly targetGeneration: number; readonly superseded?: boolean }
  | {
      readonly ok: false;
      readonly errorCode: "TARGET_SWITCH_FAILED" | "TARGET_SWITCH_ACK_TIMEOUT";
      readonly error: string;
      readonly targetGeneration: number;
    };

export interface WebTargetSwitchCoordinatorOptions {
  readonly writeStdin: (line: string) => boolean;
  readonly initialTargetGeneration?: number;
  readonly ackTimeoutMs?: number;
  readonly onAbortStep?: (
    reason: "target_switch_failed" | "target_switch_ack_timeout",
    targetGeneration: number,
  ) => void;
}

interface PendingSwitchWaiter {
  readonly targetId: string;
  readonly targetGeneration: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (res: TargetSwitchAckResult) => void;
}

function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/** Coordinates in-flight Web `target_switch` NDJSON over Python `stdin` and `[skydive-ipc]` ACKs on `stderr`. */
export class WebTargetSwitchCoordinator {
  private readonly writeStdin: (line: string) => boolean;
  private readonly ackTimeoutMs: number;
  private readonly onAbortStep?: (
    reason: "target_switch_failed" | "target_switch_ack_timeout",
    targetGeneration: number,
  ) => void;
  private latestGen: number;
  private waiter: PendingSwitchWaiter | null = null;
  private disposed = false;

  constructor(opts: WebTargetSwitchCoordinatorOptions) {
    this.writeStdin = opts.writeStdin;
    this.latestGen = Math.max(0, Math.trunc(opts.initialTargetGeneration ?? 0));
    this.ackTimeoutMs = Math.max(50, opts.ackTimeoutMs ?? DEFAULT_TARGET_SWITCH_ACK_TIMEOUT_MS);
    this.onAbortStep = opts.onAbortStep;
  }

  get latestTargetGeneration(): number {
    return this.latestGen;
  }

  private sendAbortStep(
    reason: "target_switch_failed" | "target_switch_ack_timeout",
    targetGeneration: number,
  ): void {
    this.writeStdin(`${JSON.stringify({ type: "abort_step", reason, targetGeneration })}\n`);
    this.onAbortStep?.(reason, targetGeneration);
  }

  requestSwitch(ev: WebTargetSwitchPayload): Promise<TargetSwitchAckResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        errorCode: "TARGET_SWITCH_FAILED",
        error: "Target switch channel closed",
        targetGeneration: ev.targetGeneration,
      });
    }
    const gen = Math.trunc(ev.targetGeneration);
    if (gen <= this.latestGen) {
      return Promise.resolve({ ok: true, targetId: ev.targetId, targetGeneration: gen, superseded: true });
    }
    this.latestGen = gen;
    if (this.waiter) {
      const prev = this.waiter;
      this.waiter = null;
      clearTimeout(prev.timer);
      prev.resolve({ ok: true, targetId: ev.targetId, targetGeneration: gen, superseded: true });
    }
    const line = `${JSON.stringify({ type: "target_switch", targetId: ev.targetId, targetGeneration: gen, wsUrl: ev.wsUrl })}\n`;
    if (!this.writeStdin(line)) {
      this.sendAbortStep("target_switch_failed", gen);
      return Promise.resolve({
        ok: false,
        errorCode: "TARGET_SWITCH_FAILED",
        error: "Failed to write target_switch to stdin",
        targetGeneration: gen,
      });
    }
    return new Promise<TargetSwitchAckResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter?.targetGeneration !== gen) return;
        this.waiter = null;
        this.sendAbortStep("target_switch_ack_timeout", gen);
        resolve({
          ok: false,
          errorCode: "TARGET_SWITCH_ACK_TIMEOUT",
          error: `Timed out waiting for target_switched ACK (gen=${gen})`,
          targetGeneration: gen,
        });
      }, this.ackTimeoutMs);
      timer.unref?.();
      this.waiter = { targetId: ev.targetId, targetGeneration: gen, timer, resolve };
    });
  }

  ingestStderrLine(rawLine: string): boolean {
    const idx = rawLine.indexOf(SKYDIVE_IPC_PREFIX);
    if (idx < 0) return false;
    const jsonText = rawLine.slice(idx + SKYDIVE_IPC_PREFIX.length).trim();
    if (!jsonText.startsWith("{")) return false;
    let msg: Record<string, unknown> | null = null;
    try {
      msg = asRec(JSON.parse(jsonText));
    } catch {
      return false;
    }
    if (!msg) return false;
    const type = nonEmpty(msg.type);
    const gen =
      typeof msg.targetGeneration === "number" && Number.isFinite(msg.targetGeneration)
        ? Math.trunc(msg.targetGeneration)
        : null;
    if ((type !== "target_switched" && type !== "target_switch_failed") || gen === null) return false;
    if (gen < this.latestGen) return true;
    const w = this.waiter;
    if (!w || w.targetGeneration !== gen) return true;
    this.waiter = null;
    clearTimeout(w.timer);
    if (type === "target_switched") {
      w.resolve({ ok: true, targetId: nonEmpty(msg.targetId) ?? w.targetId, targetGeneration: gen });
    } else {
      const errMsg = nonEmpty(msg.error) ?? `Target switch failed (gen=${gen})`;
      this.sendAbortStep("target_switch_failed", gen);
      w.resolve({ ok: false, errorCode: "TARGET_SWITCH_FAILED", error: errMsg, targetGeneration: gen });
    }
    return true;
  }

  dispose(reason = "Web Skydive run ended before target_switch ACK"): void {
    this.disposed = true;
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    clearTimeout(w.timer);
    w.resolve({
      ok: false,
      errorCode: "TARGET_SWITCH_FAILED",
      error: reason,
      targetGeneration: w.targetGeneration,
    });
  }
}
