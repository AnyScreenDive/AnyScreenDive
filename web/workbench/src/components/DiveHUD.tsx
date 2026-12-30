import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnyScreenDiveOrbLogo } from "./BrandLogo.tsx";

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
  readonly stagesPassed?: number;
  readonly totalStages?: number;
  readonly compilingRepairRound?: number | null;
  readonly compilingMaxRepairRounds?: number | null;
  readonly latestTickSummary?: string | null;
  readonly startedAtMs?: number | null;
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
  const startedAtMs = posMs(chatHint?.startedAtMs) ?? fallbackStartedAtMs;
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
    return mk(
      r > 0
        ? tr("hud.repairingPlan", "Repairing plan {{round}}/{{max}}", { round: r, max })
        : tr("hud.planningTask", "Planning task"),
      clampText(chatHint.harnessStatus, 36),
      false,
    );
  }
  const totalStages = chatHint?.totalStages ?? 0;
  if (totalStages > 0) {
    const current = Math.min(totalStages, (chatHint?.stagesPassed ?? 0) + 1);
    return mk(
      tr("hud.stage", "Stage {{current}}/{{total}}", { current, total: totalStages }),
      clampText(chatHint?.latestTickSummary ?? chatHint?.harnessStatus, 36),
      true,
    );
  }
  const raw = clampText(chatHint?.harnessStatus, 48);
  if (raw) {
    const sep = raw.indexOf(" · ");
    return sep > 0 ? mk(clampText(raw.slice(0, sep), 28) ?? phase, clampText(raw.slice(sep + 3), 36)) : mk(clampText(raw, 28) ?? phase, null);
  }
  return mk(chatHint?.isCheckingPrompt ? tr("hud.checkingTask", "Checking task") : phase, null);
}

function ElapsedClock({ startedAtMs }: { readonly startedAtMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const sec = Math.max(0, Math.floor((now - startedAtMs) / 1000));
  return <span className="text-[10.5px] font-medium text-white/60 whitespace-nowrap shrink-0 wb-tabular">{sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`}</span>;
}

export interface DiveHUDProps {
  readonly intentText: string;
  readonly actionText?: string | null;
  readonly isActive: boolean;
  readonly startedAtMs?: number | null;
  readonly maxWidth?: number | string;
  readonly onStop: () => void;
}

export function DiveHUD({ intentText, actionText, isActive, startedAtMs, maxWidth = "100%", onStop }: DiveHUDProps) {
  const { t } = useTranslation();
  const act = (actionText ?? "").trim();
  const stopLabel = t("viewport.stopAutomation", "Stop AI control");
  return (
    <div
      className="inline-flex items-center gap-[7px] h-[30px] max-w-full min-w-0 px-1.5 rounded-full text-white overflow-hidden select-none bg-[#181a20]/90 border-[0.65px] border-white/16 shadow-[inset_0_0.5px_0_rgba(255,255,255,0.18),0_4px_14px_rgba(0,0,0,0.28)]"
      style={{ backdropFilter: "blur(18px) saturate(180%)", WebkitBackdropFilter: "blur(18px) saturate(180%)", maxWidth }}
      role="status"
      aria-live="polite"
      title={act ? `${intentText} · ${act}` : intentText}
    >
      <span className="relative w-[21px] h-[21px] inline-flex items-center justify-center shrink-0" aria-hidden="true">
        {isActive && <span className="wb-hud-orbit absolute inset-0 rounded-full border-[1.6px] border-white/15 border-t-[#8ee6ff] border-r-white" />}
        <AnyScreenDiveOrbLogo size={15} />
      </span>
      <span className="text-[11.5px] font-semibold wb-tabular text-white truncate min-w-0">{intentText}</span>
      {act && (
        <>
          <span className="w-px h-2.5 bg-white/25 shrink-0" aria-hidden="true" />
          <span className="text-[11.5px] font-medium text-white/80 truncate min-w-0 flex-1">{act}</span>
        </>
      )}
      {isActive && typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && <ElapsedClock startedAtMs={startedAtMs} />}
      {isActive && (
        <button
          type="button"
          className="appearance-none w-[19px] h-[19px] p-0 border-0 rounded-full bg-white/20 hover:bg-[#ff453a]/85 active:scale-90 inline-flex items-center justify-center cursor-pointer shrink-0 transition-[background-color,transform] duration-150"
          onClick={onStop}
          title={stopLabel}
          aria-label={stopLabel}
        >
          <span className="w-[6.5px] h-[6.5px] rounded-[1.5px] bg-white" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
