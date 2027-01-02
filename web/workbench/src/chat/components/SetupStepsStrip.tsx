import { Check, ChevronDown, Info, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import type { SwiftSetupStep } from "../types";
import {
  formatSetupDuration,
  resolveStepLabel,
  summarizeSetupSteps,
  type SetupSummaryMeta,
} from "./setupStepFormatters";

export { formatSetupDuration, resolveStepLabel, summarizeSetupSteps, type SetupSummaryMeta };

const StepIcon = ({ status }: { status: SwiftSetupStep["status"] }) =>
  status === "running" ? <span className="mini-spinner setup-step-spinner" aria-hidden="true" />
    : status === "done" ? <Check className="shrink-0 text-chat-green" size={12} strokeWidth={2.2} aria-hidden="true" />
      : status === "failed" ? <X className="shrink-0 text-chat-red" size={12} strokeWidth={2.2} aria-hidden="true" />
        : <Info className="shrink-0 text-chat-orange" size={12} strokeWidth={1.8} aria-hidden="true" />;

export const SetupStepsStrip = memo(function SetupStepsStrip({
  steps, isRunTerminal, hasExecutionStarted,
}: { steps?: SwiftSetupStep[] | null; isRunTerminal: boolean; hasExecutionStarted: boolean }) {
  const { isZh, pick } = useChatLang();
  const safe = useMemo(() => (Array.isArray(steps) ? steps.filter((s) => s?.label?.trim() || s?.tool?.trim()) : []), [steps]);
  const summary = useMemo(() => summarizeSetupSteps(safe), [safe, isZh]);
  const isLive = !isRunTerminal && (summary.hasRunning || !hasExecutionStarted);
  const [expanded, setExpanded] = useState(false);
  const prevLiveRef = useRef(isLive);
  useEffect(() => {
    if (prevLiveRef.current && !isLive) setExpanded(false);
    prevLiveRef.current = isLive;
  }, [isLive]);
  if (!safe.length) return null;
  if (isLive) {
    return (
      <div className="setup-strip is-live px-2.5 py-2" role="status" aria-live="polite" aria-label={pick("Setup progress", "前置环境准备进度")}>
        <div className="flex flex-wrap items-center gap-[5px]">
          {safe.map((step, i) => {
            const dur = formatSetupDuration(step.durationMs);
            const label = resolveStepLabel(step);
            return (
              <div key={step.id || `${step.tool}-${i}`} className="inline-flex items-center gap-[5px] min-w-0">
                {i > 0 && <span className="text-[11px] text-chat-tertiary select-none shrink-0" aria-hidden="true">→</span>}
                <span className={`setup-pill is-${step.status}`} title={step.detail ? pick(`${label}: ${step.detail}`, `${label}：${step.detail}`) : label}>
                  <StepIcon status={step.status} />
                  <span className="truncate max-w-[220px]">{label}</span>
                  {dur && <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">{dur}</span>}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }
  const segs = [...summary.parts, ...(summary.totalDurationText ? [summary.totalDurationText] : [])];
  return (
    <div className={cx("setup-strip is-collapsed", summary.hasFailed ? "has-failed" : summary.hasAlert && "has-info")}>
      <button
        type="button" className="setup-summary-btn" aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        title={expanded ? pick("Hide setup details", "收起前置环境明细") : pick("Show setup details", "展开查看前置环境明细")}
      >
        <StepIcon status={summary.hasFailed ? "failed" : summary.hasAlert ? "info" : "done"} />
        <span className="setup-summary-text min-w-0 truncate font-medium text-chat-secondary tabular">
          {segs.length
            ? pick(`${summary.prefix}: ${segs.join(" · ")}`, `${summary.prefix}：${segs.join(" · ")}`)
            : pick(`${summary.prefix} (${safe.length})`, `${summary.prefix}（${safe.length} 项）`)}
        </span>
        {summary.hasAlert && !summary.hasFailed && (
          <span className="text-[11px] font-semibold px-1.5 py-px rounded-full bg-(--warn-pill-bg) text-(--warn-fg) whitespace-nowrap shrink-0">
            {pick("Alert handled", "弹窗已处理")}
          </span>
        )}
        <span className="spacer" />
        <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">
          {pick(`${safe.length} item${safe.length === 1 ? "" : "s"}`, `${safe.length} 项`)}
        </span>
        <ChevronDown className={cx("text-chat-tertiary shrink-0 transition-transform duration-150", expanded && "rotate-180")} size={11} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {expanded && (
        <div className="border-t border-chat-border px-[9px] py-1.5 pb-[7px] flex flex-col gap-[5px] bg-chat-surface">
          {safe.map((step, i) => {
            const dur = formatSetupDuration(step.durationMs);
            const label = resolveStepLabel(step);
            return (
              <div key={step.id || `${step.tool}-${i}`} className="flex items-start gap-[7px] text-[11.5px] leading-[1.4]">
                <span className="h-[16px] w-[13px] shrink-0 flex items-center justify-center"><StepIcon status={step.status} /></span>
                <div className="flex-1 min-w-0 flex flex-col gap-px">
                  <span className={cx("font-medium break-words", step.status === "failed" ? "text-chat-red" : "text-chat-text")}>{label}</span>
                  {step.detail && <span className="text-[11px] text-chat-tertiary break-words">{step.detail}</span>}
                </div>
                {dur && <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">{dur}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
