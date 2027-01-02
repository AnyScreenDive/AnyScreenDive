import { isStageSuperseded, resolveActiveStageIndex, type SwiftChatState, type SwiftRunCard, type SwiftToolCallItem } from "../chat/types.ts";
import { formatActionLabel, formatHudActionSummary } from "../chat/lib/runCardFormatters.ts";

export interface DerivedDiveHUDState {
  readonly isActive: boolean;
  readonly isDeviceUIAutomationRunning: boolean;
  readonly intentText: string;
  readonly actionText: string | null;
  readonly startedAtMs: number | null;
}

export interface ChatRunHint {
  readonly isRunning: boolean;
  readonly isCheckingPrompt?: boolean;
  readonly activeTurnPhase?: string | null;
  readonly harnessStatus?: string | null;
  readonly hasPendingQuestion?: boolean;
  readonly pendingQuestionTitle?: string | null;
  readonly activeRunStatus?: string | null;
  readonly activeStageIndex?: number | null;
  readonly stagesPassed?: number;
  readonly totalStages?: number;
  readonly compilingRepairRound?: number | null;
  readonly compilingMaxRepairRounds?: number | null;
  readonly latestTickSummary?: string | null;
  readonly startedAtMs?: number | null;
  readonly thinkingStartedAtMs?: number | null;
  readonly deviceKind?: "mobile" | "browser" | "desktop";
}

export type DiveHUDTranslator = (key: string, defaultValue: string, options?: Record<string, unknown>) => string;

const PHASE_HEADLINES: Record<string, { key: string; fallback: string }> = {
  thinking: { key: "hud.thinking", fallback: "Agent thinking" },
  calling_tool: { key: "hud.callingTool", fallback: "Calling tool" },
  automating: { key: "hud.automating", fallback: "Operating device" },
  streaming: { key: "hud.streaming", fallback: "Generating response" },
};
const clampText = (raw: string | null | undefined, max: number) => {
  if (typeof raw !== "string") return null;
  const line = raw.replace(/\s+/g, " ").trim();
  return !line ? null : line.length <= max ? line : `${line.slice(0, Math.max(1, max - 1))}…`;
};
const posMs = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

function findLatestActiveRunCard(messages: SwiftChatState["messages"]): SwiftRunCard | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const calls = msg.toolCalls;
    if (Array.isArray(calls)) {
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        const rc = calls[j]?.runCard;
        if (rc && !rc.isTerminal) return rc;
      }
    }
    if (msg.runCard && !msg.runCard.isTerminal) return msg.runCard;
  }
  return null;
}

function findLatestRunningToolCall(messages: SwiftChatState["messages"]): SwiftToolCallItem | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const calls = messages[i]?.toolCalls;
    if (!Array.isArray(calls)) continue;
    for (let j = calls.length - 1; j >= 0; j -= 1) {
      const tc = calls[j];
      if (tc && tc.status === "running") return tc;
    }
  }
  return null;
}

export function extractChatRunHint(
  state: Pick<
    SwiftChatState,
    "messages" | "isRunning" | "isCheckingPrompt" | "activeTurnPhase" | "activeTurnStartedAtMs" | "activeThinkingDurationMs" | "harnessStatus" | "pendingQuestion" | "deviceKind"
  >,
  fallbackDeviceKind?: "mobile" | "browser" | "desktop",
  thinkingStartedAtMs?: number | null,
): ChatRunHint {
  const isLive = Boolean(state.isRunning || state.isCheckingPrompt);
  const activeCard = isLive ? findLatestActiveRunCard(state.messages) : null;
  const activeTool = isLive ? findLatestRunningToolCall(state.messages) : null;
  const lastMessage = state.messages[state.messages.length - 1] ?? null;
  const lastTick = activeCard?.ticks?.[activeCard.ticks.length - 1];
  const latestTail = Array.isArray(activeTool?.liveTailLines)
    ? activeTool.liveTailLines.filter((l) => typeof l === "string" && l.trim().length > 0).at(-1)?.trim() ?? null
    : null;
  const toolProgress =
    typeof activeTool?.progressText === "string" && activeTool.progressText.trim()
      ? activeTool.progressText.trim()
      : null;
  const formattedLastTick = lastTick
    ? (lastTick.actionSummary?.trim() || lastTick.verb?.trim()
      ? formatActionLabel(lastTick.verb ?? "", lastTick.actionSummary ?? lastTick.verb ?? "")
      : null)
    : null;
  const latestTickSummary =
    (formattedLastTick && formattedLastTick.trim()) ||
    latestTail ||
    toolProgress ||
    null;
  const toolStageTotal = typeof activeTool?.stageTotal === "number" && activeTool.stageTotal > 0 ? activeTool.stageTotal : 0;
  const toolStageIndex =
    typeof activeTool?.stageIndex === "number" && activeTool.stageIndex >= 1 ? Math.trunc(activeTool.stageIndex) : null;
  const toolStagePassed = toolStageIndex !== null ? toolStageIndex - 1 : 0;
  let activeStageIndex: number | null = toolStageIndex;
  if (activeCard) {
    const realStages = (activeCard.stages ?? []).filter((s) => s.index > 0);
    const activeNonSuperseded = realStages.filter((s) => !isStageSuperseded(s));
    const resolvedIdx = realStages.length > 0 ? resolveActiveStageIndex(realStages, lastTick) : 0;
    let maxActiveExecIdx = 0;
    for (const s of activeNonSuperseded) {
      if ((s.execDone || s.auditPassed != null) && s.index > maxActiveExecIdx) maxActiveExecIdx = s.index;
    }
    const lastTickIdx =
      lastTick && typeof lastTick.stage === "number" && lastTick.stage > 0
        && (!activeNonSuperseded.length || activeNonSuperseded.some((s) => s.index === lastTick.stage))
        ? Math.trunc(lastTick.stage)
        : 0;
    const candidate = Math.max(resolvedIdx, maxActiveExecIdx, lastTickIdx);
    activeStageIndex = candidate > 0 ? candidate : null;
  }
  const fallbackThinkingStart =
    typeof state.activeThinkingDurationMs === "number" && Number.isFinite(state.activeThinkingDurationMs) && state.activeThinkingDurationMs > 0
      ? Date.now() - state.activeThinkingDurationMs
      : null;
  return {
    isRunning: Boolean(state.isRunning),
    isCheckingPrompt: Boolean(state.isCheckingPrompt),
    activeTurnPhase: state.activeTurnPhase ?? lastMessage?.turnPhase ?? null,
    harnessStatus: state.harnessStatus ?? toolProgress ?? null,
    hasPendingQuestion: Boolean(state.pendingQuestion),
    pendingQuestionTitle: state.pendingQuestion?.title ?? state.pendingQuestion?.prompt ?? null,
    activeRunStatus: activeCard?.status ?? (activeTool?.phase === "compiling" ? "compiling" : null),
    activeStageIndex,
    stagesPassed: activeCard?.totalStages ? (activeCard.stagesPassed ?? 0) : toolStagePassed,
    totalStages: activeCard?.totalStages || toolStageTotal,
    compilingRepairRound: activeCard?.compilingRepairRound ?? null,
    compilingMaxRepairRounds: activeCard?.compilingMaxRepairRounds ?? null,
    latestTickSummary,
    startedAtMs: posMs(activeCard?.startedAtMs) ?? posMs(activeTool?.startedAtMs) ?? posMs(state.activeTurnStartedAtMs),
    thinkingStartedAtMs: posMs(thinkingStartedAtMs) ?? posMs(fallbackThinkingStart),
    deviceKind: state.deviceKind ?? fallbackDeviceKind,
  };
}

export function isSameChatRunHint(a: ChatRunHint | null, b: ChatRunHint | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.isRunning === b.isRunning &&
    a.isCheckingPrompt === b.isCheckingPrompt &&
    a.activeTurnPhase === b.activeTurnPhase &&
    a.harnessStatus === b.harnessStatus &&
    a.hasPendingQuestion === b.hasPendingQuestion &&
    a.pendingQuestionTitle === b.pendingQuestionTitle &&
    a.activeRunStatus === b.activeRunStatus &&
    a.activeStageIndex === b.activeStageIndex &&
    a.stagesPassed === b.stagesPassed &&
    a.totalStages === b.totalStages &&
    a.compilingRepairRound === b.compilingRepairRound &&
    a.compilingMaxRepairRounds === b.compilingMaxRepairRounds &&
    a.latestTickSummary === b.latestTickSummary &&
    a.startedAtMs === b.startedAtMs &&
    a.thinkingStartedAtMs === b.thinkingStartedAtMs &&
    a.deviceKind === b.deviceKind
  );
}

export function deriveDiveHUDState(
  chatHint: ChatRunHint | null | undefined,
  fallbackStartedAtMs: number | null,
  t?: DiveHUDTranslator,
): DerivedDiveHUDState {
  const tr: DiveHUDTranslator = t ?? ((_key, fallback, options) => {
    if (!options) return fallback;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(options[k] ?? ""));
  });
  const chatLive = Boolean(chatHint && (chatHint.isRunning || chatHint.isCheckingPrompt));
  if (!chatLive) {
    return {
      isActive: false,
      isDeviceUIAutomationRunning: false,
      intentText: tr("hud.ready", "Ready"),
      actionText: null,
      startedAtMs: null,
    };
  }
  const startedAtMs =
    chatHint?.activeTurnPhase === "thinking" && !chatHint.activeRunStatus && !(chatHint.totalStages && chatHint.totalStages > 0)
      ? (posMs(chatHint.thinkingStartedAtMs) ?? posMs(chatHint.startedAtMs) ?? fallbackStartedAtMs)
      : (posMs(chatHint?.startedAtMs) ?? fallbackStartedAtMs);
  const auto = Boolean(chatHint?.activeTurnPhase === "automating");
  const phaseSpec = chatHint?.activeTurnPhase ? PHASE_HEADLINES[chatHint.activeTurnPhase] : undefined;
  const phase = chatHint?.activeTurnPhase === "automating" && chatHint.deviceKind === "desktop"
    ? tr("hud.automatingDesktop", "Operating desktop")
    : chatHint?.activeTurnPhase === "automating" && chatHint.deviceKind === "browser"
      ? tr("hud.automatingBrowser", "Operating browser")
      : phaseSpec ? tr(phaseSpec.key, phaseSpec.fallback) : tr("hud.running", "AI running");
  const mk = (intentText: string, actionText: string | null, isDeviceUIAutomationRunning = auto): DerivedDiveHUDState => ({
    isActive: true,
    isDeviceUIAutomationRunning,
    intentText,
    actionText,
    startedAtMs,
  });

  if (chatHint?.hasPendingQuestion) {
    return mk(tr("hud.waitingInput", "Waiting for input"), clampText(chatHint?.pendingQuestionTitle, 36), false);
  }
  if (chatHint?.activeRunStatus === "compiling") {
    const r = chatHint.compilingRepairRound ?? 0;
    const max = chatHint.compilingMaxRepairRounds ?? 5;
    const cleanedSub = formatHudActionSummary(chatHint.harnessStatus, { dropRunProgressEcho: true });
    return mk(
      r > 0
        ? tr("hud.repairingPlan", "Repairing plan {{round}}/{{max}}", { round: r, max })
        : tr("hud.planningTask", "Planning task"),
      clampText(cleanedSub, 36),
      false,
    );
  }
  const totalStages = chatHint?.totalStages ?? 0;
  if (totalStages > 0) {
    const resolvedCurrent =
      typeof chatHint?.activeStageIndex === "number" && Number.isFinite(chatHint.activeStageIndex) && chatHint.activeStageIndex >= 1
        ? Math.trunc(chatHint.activeStageIndex)
        : (chatHint?.stagesPassed ?? 0) + 1;
    const current = Math.max(1, Math.min(totalStages, resolvedCurrent));
    const cleanedAction =
      formatHudActionSummary(chatHint?.latestTickSummary, { dropRunProgressEcho: true }) ??
      formatHudActionSummary(chatHint?.harnessStatus, { dropRunProgressEcho: true });
    return mk(
      tr("hud.stage", "Stage {{current}}/{{total}}", { current, total: totalStages }),
      clampText(cleanedAction, 36),
      true,
    );
  }
  const rawHarnessStatus = formatHudActionSummary(chatHint?.harnessStatus, { dropRunProgressEcho: false });
  const raw = clampText(rawHarnessStatus, 48);
  if (raw) {
    const sep = raw.indexOf(" · ");
    return sep > 0 ? mk(clampText(raw.slice(0, sep), 28) ?? phase, clampText(raw.slice(sep + 3), 36)) : mk(clampText(raw, 28) ?? phase, null);
  }
  return mk(chatHint?.isCheckingPrompt ? tr("hud.checkingTask", "Checking task") : phase, null);
}
