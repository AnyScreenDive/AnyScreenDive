import type { DeviceId, PluginId } from "@anyscreendive/protocol";
import { isRunStatusTerminal, type SkydiveRunCardState } from "../skydive/live-reducer.ts";
import type { CoreWsHub } from "./ws-hub.ts";

export interface LiveToolCallLike {
  readonly toolName: string;
  readonly status: string;
  readonly progressText?: string | null;
  readonly argsSummary?: string | null;
  readonly runCard?: SkydiveRunCardState | null;
}

export interface LiveSessionLike {
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly isBusy: boolean;
  readonly activeTurnPhase: string;
  readonly harnessStatus?: string | null;
  readonly pendingQuestion?: { readonly requestId?: string; readonly title?: string } | null;
  readonly latestRunCard?: SkydiveRunCardState | null;
  readonly latestTask?: LiveTaskLike | null;
  readonly messages: readonly {
    readonly role: string;
    readonly text?: string | null;
    readonly toolCalls?: readonly LiveToolCallLike[];
    readonly runCard?: SkydiveRunCardState | null;
  }[];
}

export interface LiveTaskLike {
  readonly taskId?: string | null;
  status?: string;
  isTerminal?: boolean;
  isDeviceUIAutomationRunning?: boolean;
  intentText?: string | null;
  actionText?: string | null;
  harnessStatus?: string | null;
  stagesPassed?: number;
  totalStages?: number;
  tickCount?: number;
  startedAtMs?: number | null;
  pendingQuestion?: { readonly requestId?: string; readonly title?: string } | null;
}

export interface LiveTaskIntentSnapshot {
  readonly intentText: string | null;
  readonly actionText: string | null;
  readonly harnessStatus: string | null;
  readonly isDeviceUIAutomationRunning: boolean;
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  device_control: "Operating device",
  bash: "Running command",
  read: "Reading file",
  grep: "Searching files",
  find: "Finding files",
  device_screenshot: "Capturing screenshot",
  device_diagnose: "Diagnosing device",
  render_ui: "Rendering view",
  run_skydive_case: "Running Skydive case",
};

const PHASE_LABELS: Readonly<Record<string, readonly [string, string | null, boolean]>> = {
  streaming: ["Generating reply", null, false],
  thinking: ["Thinking", null, false],
  automating: ["Running automation", "Preparing", true],
};

function trimText(raw: string | null | undefined, max: number): string | null {
  const s = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

function makeSnapshot(
  intentText: string | null,
  actionText: string | null,
  isDeviceUIAutomationRunning: boolean,
): LiveTaskIntentSnapshot {
  return {
    intentText,
    actionText,
    harnessStatus: intentText ? (actionText ? `${intentText} · ${actionText}` : intentText) : null,
    isDeviceUIAutomationRunning,
  };
}

function humanizeTickAction(verb?: string | null, summary?: string | null): string | null {
  const cleanSummary = trimText(summary, 40);
  if (cleanSummary) return cleanSummary;
  const cleanVerb = trimText(verb, 24);
  return cleanVerb ? cleanVerb.replace(/_/g, " ") : null;
}

export function deriveLiveTaskIntent(
  session: LiveSessionLike,
  task: LiveTaskLike | null,
  card: SkydiveRunCardState | null,
): LiveTaskIntentSnapshot {
  const pendingQ = session.pendingQuestion ?? task?.pendingQuestion ?? null;
  if (pendingQ || task?.status === "needs_input") {
    return makeSnapshot("Waiting for input", trimText(pendingQ?.title, 36), false);
  }
  const eff = card ?? session.latestRunCard ?? null;
  if (task?.isTerminal && !session.isBusy) return makeSnapshot(null, null, false);

  if (eff && !isRunStatusTerminal(eff.status)) {
    const activeStages = eff.stages.filter((s) => s.stageStatus !== "skipped");
    if (
      activeStages.length > 0 &&
      activeStages.every((s) => s.execDone) &&
      activeStages.some((s) => Boolean(s.assertText) && s.auditPassed === null)
    ) {
      return makeSnapshot("Auditing stage", "Verifying outcome…", true);
    }
    const total = Math.max(0, eff.totalStages || activeStages.length);
    const lastTick = eff.ticks.at(-1) ?? null;
    const idx =
      lastTick && lastTick.stage >= 1
        ? total > 0
          ? Math.min(lastTick.stage, total)
          : lastTick.stage
        : activeStages.find((s) => !s.execDone)?.index ?? Math.max(1, activeStages.at(-1)?.index ?? 1);
    const head = (activeStages.find((s) => s.index === idx)?.act ?? activeStages.at(-1)?.act ?? "")
      .replace(/\s+/g, " ")
      .replace(/^Stage\s*\d+[:.\s]*/i, "")
      .trim();
    const act = lastTick
      ? trimText(humanizeTickAction(lastTick.verb, lastTick.actionSummary), 36) ?? "Preparing"
      : "Preparing";
    return makeSnapshot(total > 1 ? `Stage ${idx}/${total}` : (trimText(head, 24) ?? "Running automation"), act, true);
  }

  if (session.isBusy || (task && !task.isTerminal)) {
    const lastTurn = [...session.messages].reverse().find((m) => m.role === "assistantTurn");
    const running = [...(lastTurn?.toolCalls ?? [])].reverse().find((tc) => tc.status === "running");
    if (running) {
      const runningCard = running.runCard ?? eff;
      if (running.toolName === "run_skydive_case" && runningCard && isRunStatusTerminal(runningCard.status)) {
        return makeSnapshot("Summarizing result…", null, false);
      }
      return makeSnapshot(
        TOOL_LABELS[running.toolName] ?? `Running ${running.toolName}`,
        trimText(running.progressText || running.argsSummary, 36),
        running.toolName === "run_skydive_case",
      );
    }
    const cleanHarness = session.harnessStatus?.replace(/(?:…|\.\.\.)+$/, "").trim();
    if (cleanHarness) {
      return makeSnapshot(trimText(cleanHarness, 28), null, session.activeTurnPhase === "automating");
    }
    const phase = PHASE_LABELS[session.activeTurnPhase];
    return phase ? makeSnapshot(phase[0], phase[1], phase[2]) : makeSnapshot("Starting task", null, false);
  }

  return makeSnapshot(null, null, false);
}

export function applyLiveIntentToTask(
  session: LiveSessionLike,
  task: LiveTaskLike | null,
  card: SkydiveRunCardState | null = session.latestRunCard ?? null,
): LiveTaskIntentSnapshot {
  const live = deriveLiveTaskIntent(session, task, card);
  if (task) {
    Object.assign(task, live);
    if (card?.startedAtMs && (!task.startedAtMs || card.startedAtMs < task.startedAtMs)) {
      task.startedAtMs = card.startedAtMs;
    }
  }
  return live;
}

export class TaskUpdateThrottleBroadcaster {
  private readonly wsHub: CoreWsHub;
  private readonly getBusyDeviceKeys: () => string[];
  private readonly minIntervalMs: number;
  private readonly lastSentAt = new Map<string, number>();
  private readonly lastPhaseKey = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(wsHub: CoreWsHub, getBusyDeviceKeys: () => string[], minIntervalMs = 250) {
    this.wsHub = wsHub;
    this.getBusyDeviceKeys = getBusyDeviceKeys;
    this.minIntervalMs = Math.max(50, minIntervalMs);
  }

  private keyOf(session: LiveSessionLike): string {
    return `${session.pluginId}:${session.deviceId}`;
  }

  private phaseKey(session: LiveSessionLike): string {
    const t = session.latestTask;
    return JSON.stringify([
      t?.taskId,
      t?.status ?? "idle",
      t?.isTerminal ?? true,
      t?.isDeviceUIAutomationRunning ?? false,
      t?.intentText,
      t?.stagesPassed ?? 0,
      t?.totalStages ?? 0,
      session.pendingQuestion?.requestId,
    ]);
  }

  schedule(session: LiveSessionLike, opts: { immediate?: boolean } = {}): void {
    const deviceKey = this.keyOf(session);
    const pKey = this.phaseKey(session);
    const now = Date.now();
    const elapsed = now - (this.lastSentAt.get(deviceKey) ?? 0);
    if (opts.immediate || this.lastPhaseKey.get(deviceKey) !== pKey || elapsed >= this.minIntervalMs) {
      this.emitNow(session, pKey, now);
      return;
    }
    if (!this.timers.has(deviceKey)) {
      const timer = setTimeout(() => {
        this.timers.delete(deviceKey);
        this.emitNow(session);
      }, Math.max(10, this.minIntervalMs - elapsed));
      timer.unref?.();
      this.timers.set(deviceKey, timer);
    }
  }

  emitNow(session: LiveSessionLike, preKey?: string, nowMs = Date.now()): void {
    const deviceKey = this.keyOf(session);
    const existing = this.timers.get(deviceKey);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(deviceKey);
    }
    const t = session.latestTask;
    this.lastPhaseKey.set(deviceKey, preKey ?? this.phaseKey(session));
    this.lastSentAt.set(deviceKey, nowMs);
    this.wsHub.broadcastControl({
      type: "task_updated",
      pluginId: session.pluginId,
      deviceId: session.deviceId,
      taskId: t?.taskId ?? null,
      status: t?.status ?? "idle",
      isTerminal: t?.isTerminal ?? true,
      isDeviceUIAutomationRunning: t?.isDeviceUIAutomationRunning ?? false,
      intentText: t?.intentText ?? null,
      actionText: t?.actionText ?? null,
      harnessStatus: t?.harnessStatus ?? null,
      stagesPassed: t?.stagesPassed ?? 0,
      totalStages: t?.totalStages ?? 0,
      tickCount: t?.tickCount ?? 0,
      startedAtMs: t?.startedAtMs ?? null,
      busyDeviceKeys: this.getBusyDeviceKeys(),
    });
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.lastSentAt.clear();
    this.lastPhaseKey.clear();
  }
}
