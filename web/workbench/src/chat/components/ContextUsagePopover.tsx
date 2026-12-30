import { Popover } from "@base-ui/react/popover";
import { memo } from "react";
import { useChatLang } from "../lib/chatI18n";
import {
  computeFillRatio, formatCacheHitRate, formatCompactTokenCount,
  formatContextSummaryText, formatExactTokenCount, formatFillPercent,
  getContextTone,
} from "../lib/contextUsage";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import type { ContextWindowState } from "../types";

const RING_R = 6.5;
const RING_C = 2 * Math.PI * RING_R;
const RATIO_TONE = {
  normal: "bg-chat-accent-soft text-chat-accent-text",
  warning: "bg-(--warn-pill-bg) text-(--warn-fg)",
  danger: "bg-(--red-pill) text-chat-red",
  unknown: "bg-chat-pill text-chat-secondary",
} as const;
const METER_TONE = {
  normal: "bg-chat-accent", warning: "bg-chat-orange", danger: "bg-chat-red", unknown: "bg-chat-tertiary",
} as const;

export const ContextUsagePopover = memo(function ContextUsagePopover({
  contextState, isOpen, isBusy, onToggle, onClose,
}: { contextState?: ContextWindowState | null; isOpen: boolean; isBusy: boolean; onToggle: () => void; onClose: () => void }) {
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const ratio = computeFillRatio(contextState);
  const pct = formatFillPercent(contextState);
  const tone = getContextTone(ratio);
  const cacheHit = formatCacheHitRate(contextState?.cacheHitRate);
  const isEmpty = contextState?.usedTokens == null;
  const canCompact = !isBusy && Boolean(contextState && typeof contextState.usedTokens === "number" && contextState.usedTokens > 0);
  const compactTitle = isBusy
    ? pick("Available after the current turn finishes", "当前轮执行结束后可压缩")
    : !contextState || !contextState.usedTokens || contextState.usedTokens <= 0
      ? pick("No context history to compact", "当前会话暂无可压缩的上下文历史")
      : pick("Compact context now", "立即压缩上下文历史");
  const dashOffset = ratio === null ? RING_C : RING_C * (1 - Math.max(0.03, Math.min(1, ratio)));

  if (isEmpty) return null;

  const summary = ratio === null ? pick("No usage data", "暂无用量") : formatContextSummaryText(contextState);
  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={(next) => {
        if (next && !isOpen) onToggle();
        else if (!next && isOpen) onClose();
      }}
    >
      <Popover.Trigger
        className={cx(`context-ring-trigger is-${tone}`, isOpen && "is-open")}
        aria-label={pick(`Context window usage: ${summary}`, `上下文窗口用量：${summary}`)}
        title={pick(`Context window · ${summary}`, `上下文窗口 · ${summary}`)}
      >
        {ratio === null ? (
          <svg className="shrink-0" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
            <path d="M1.5 5 8 1.8 14.5 5 8 8.2zM1.5 8 8 11.2 14.5 8M1.5 11 8 14.2 14.5 11" />
          </svg>
        ) : (
          <>
            <svg className="shrink-0" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
              <circle className="stroke-(--border-strong)" cx="9" cy="9" r={RING_R} fill="none" strokeWidth="2.1" />
              <circle className="context-ring-arc" cx="9" cy="9" r={RING_R} fill="none" strokeWidth="2.1" strokeLinecap="round" strokeDasharray={RING_C} strokeDashoffset={dashOffset} transform="rotate(-90 9 9)" />
            </svg>
            <span className="min-w-6 text-right text-[11.5px] leading-none context-ring-pct tabular">{pct}</span>
          </>
        )}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[1060] outline-none">
          <Popover.Popup
            className="w-[318px] rounded-[13px] border border-wb-sep p-[11px_12px] flex flex-col gap-2.5 bg-[var(--wb-popover-bg)] shadow-[var(--wb-shadow-popover)] text-wb-text outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 data-[starting-style]:opacity-0 data-[starting-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:scale-95"
            aria-label={pick("Context window usage", "上下文窗口用量")}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5">
                <span className="text-[12.5px] font-semibold text-wb-text">{pick("Context window", "上下文窗口")}</span>
                <span className={`text-[11px] font-semibold px-1.5 py-px rounded-full tabular ${RATIO_TONE[tone]}`}>{pct}</span>
              </div>
              <button
                type="button" className="context-compact-btn" disabled={!canCompact}
                title={compactTitle}
                onClick={() => { if (canCompact) { transport.dispatch({ type: "compactContext" }); onClose(); } }}
              >{pick("Compact", "立即压缩")}</button>
            </div>
            <div className="w-full h-[5px] rounded-full bg-wb-subtle overflow-hidden" aria-hidden="true">
              <div className={`w-full h-full rounded-full origin-left transition-transform duration-200 ${METER_TONE[tone]}`} style={{ transform: `scaleX(${ratio === null ? 0 : Math.min(1, Math.max(0, ratio))})` }} />
            </div>
            <div className="flex flex-col gap-[5px]">
              <div className="flex items-center justify-between gap-2 text-[11.5px]">
                <span className="text-wb-muted">{pick("Used / Limit", "已用 / 窗口")}</span>
                <span className="font-medium text-wb-text tabular">
                  {contextState ? `${formatExactTokenCount(contextState.usedTokens)} / ${formatExactTokenCount(contextState.contextWindow)}` : "-- / --"}
                </span>
              </div>
              {contextState && contextState.usedTokens === null && (
                <div className="text-[11px] leading-[1.42] text-wb-muted bg-wb-subtle border border-wb-sep rounded-lg px-2 py-1.5">
                  {pick("Context compacted; usage refreshes on next reply", "刚完成上下文压缩，将在下次模型回复后刷新用量")}
                </div>
              )}
              {contextState && (
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span className="text-wb-muted">{pick("Reserve / Keep recent", "压缩预留 / 保留最近")}</span>
                  <span className="font-medium text-wb-text tabular">
                    {formatCompactTokenCount(contextState.reserveTokens)} / {formatCompactTokenCount(contextState.keepRecentTokens)}
                  </span>
                </div>
              )}
              {cacheHit !== null && (
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span className="text-wb-muted">{pick("Cache hit rate", "缓存命中率")}</span>
                  <span className="font-medium text-wb-green tabular">{cacheHit}</span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2 text-[11.5px] pt-1.5 border-t border-wb-sep">
                <span className="text-wb-muted">{pick("Context images", "上下文图片")}</span>
                <span className="font-medium text-wb-faint tabular">0 / 0</span>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
});
