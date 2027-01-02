import { Check, ChevronDown, Copy, RotateCcw, Sparkles } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { formatCompactionTokenDelta } from "../lib/contextUsage";
import { buildProcessTimeline } from "../lib/processSummary";
import { parseSingleLineJsonObject } from "../lib/toolSummaryFormatters";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import type { SwiftChatMessage, TurnPhase } from "../types";
import { AgUiSurfaceList } from "./AgUiSurface";
import { formatDurationMs, formatTokenUsage } from "./aguiNormalizer";
import { RejectedCard } from "./RejectedCard";
import { RichEditorialText } from "./RichEditorialText";
import { RunCard } from "./RunCard";
import { StructuredJsonSummary } from "./StructuredJsonSummary";
import { maxOptionalMs, ThinkingDrawer } from "./ThinkingDrawer";
import { ToolTimeline } from "./ToolTimeline";

function AssistantFooterBar({
  msg, canRetry, retryPrompt, onRetry,
}: { msg: SwiftChatMessage; canRetry: boolean; retryPrompt?: string; onRetry: (id: string, prompt?: string) => void }) {
  const { pick } = useChatLang();
  const { shell } = useHostTransport();
  const [copied, setCopied] = useState(false);
  const elapsed = formatDurationMs(msg.turnDurationMs);
  const tokens = formatTokenUsage(msg.tokenUsage);
  const copyText = [...(msg.toolCalls ?? []).map((t) => t.precedingText), msg.text]
    .map((text) => text?.trim()).filter(Boolean).join("\n\n");
  const hasText = copyText.length > 0;
  const hasActions = hasText || canRetry;
  if (!hasActions && !elapsed && !tokens) return null;
  return (
    <div className="w-full flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-h-[22px]">
      {hasActions && (
        <div className="msg-assistant-actions inline-flex items-center gap-1 shrink-0">
          {hasText && (
            <button type="button" className={cx("hover-action-btn inline-flex items-center gap-1", copied && "is-copied text-chat-green")} title={pick("Copy Markdown", "复制 Markdown 原文")} onClick={() => { void shell.copyText(copyText); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>
              {copied ? <Check className="text-chat-green shrink-0" size={11} strokeWidth={2.2} aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
              <span>{copied ? pick("Copied", "已复制") : pick("Copy Markdown", "复制 Markdown")}</span>
            </button>
          )}
          {canRetry && (
            <button type="button" className="hover-action-btn inline-flex items-center gap-1" title={pick("Retry turn", "重新执行本轮")} onClick={() => onRetry(msg.id, retryPrompt)}>
              <RotateCcw size={11} strokeWidth={1.7} aria-hidden="true" /><span>{pick("Retry", "重试")}</span>
            </button>
          )}
        </div>
      )}
      {(elapsed || tokens) && (
        <div className="inline-flex items-center gap-1.5 flex-wrap">
          {elapsed && <span className="text-[10.5px] font-medium text-chat-tertiary px-1.5 py-px rounded-full bg-chat-pill whitespace-nowrap tabular">{elapsed}</span>}
          {tokens && <span className="text-[10.5px] font-medium text-chat-tertiary px-1.5 py-px rounded-full bg-chat-pill whitespace-nowrap tabular">{tokens}</span>}
        </div>
      )}
    </div>
  );
}

export const CompactionDividerRow = memo(function CompactionDividerRow({ msg }: { msg: SwiftChatMessage }) {
  const { pick } = useChatLang();
  const [expanded, setExpanded] = useState(false);
  const delta = formatCompactionTokenDelta(msg.tokensBefore, msg.tokensAfter);
  const summary = msg.compactionSummary?.trim() || msg.text.trim();
  return (
    <div className="compaction-divider-wrap w-full my-2 flex flex-col items-center gap-1.5" role="separator" aria-label={pick("Context compacted", "上下文已压缩")}>
      <div className="w-full flex items-center gap-2.5">
        <span className="flex-1 h-px bg-chat-border" aria-hidden="true" />
        <button type="button" className={cx("compaction-divider-pill", summary && "is-expandable")} disabled={!summary} aria-expanded={summary ? expanded : undefined} onClick={() => summary && setExpanded((p) => !p)}>
          <Sparkles size={12} strokeWidth={1.6} aria-hidden="true" />
          <span>{pick("Context compacted", "上下文已压缩")}</span>
          {delta && <span className="text-chat-tertiary font-normal tabular">{delta}</span>}
          {summary && <ChevronDown className={cx("transition-transform duration-150", expanded && "rotate-180")} size={11} strokeWidth={1.7} aria-hidden="true" />}
        </button>
        <span className="flex-1 h-px bg-chat-border" aria-hidden="true" />
      </div>
      {summary && expanded && (
        <div className="w-full max-w-[640px] px-[11px] py-2 rounded-[9px] border border-chat-border bg-chat-card text-chat-secondary text-[12px] leading-normal whitespace-pre-wrap">{summary}</div>
      )}
    </div>
  );
});

export const AssistantMessageRow = memo(function AssistantMessageRow(p: {
  msg: SwiftChatMessage; isLatestActive: boolean; latestRunId?: string | null;
  suppressedRunIds?: ReadonlySet<string>;
  activeTurnPhase?: TurnPhase | null; activeThinkingDurationMs?: number | null;
  thinkingStartedAtMs?: number | null; deviceKind?: "mobile" | "browser" | "desktop";
  canRetry: boolean; retryPrompt?: string;
  onRetry: (id: string, prompt?: string) => void; onEditInComposer: (text: string) => void;
}) {
  const { msg, isLatestActive } = p;
  const thinking = msg.thinkingText?.trim() ?? "";
  const toolCalls = msg.toolCalls ?? [];
  const surfaces = msg.aguiSurfaces ?? [];
  const hasText = msg.text.trim().length > 0;
  const effectivePhase = msg.turnPhase ?? (isLatestActive ? p.activeTurnPhase : null);
  const isFailedTurn = effectivePhase === "error";
  const isThinkingNow = isLatestActive && effectivePhase === "thinking";
  const isStreamingNow = isLatestActive && (effectivePhase === "streaming" || p.activeTurnPhase === "streaming") && hasText;
  const thinkingMs = isLatestActive ? maxOptionalMs(msg.thinkingDurationMs, p.activeThinkingDurationMs) : msg.thinkingDurationMs;
  const structuredJson = useMemo(
    () => (hasText && !isStreamingNow ? parseSingleLineJsonObject(msg.text) : null),
    [hasText, isStreamingNow, msg.text],
  );
  const isRunCardSuppressed = Boolean(msg.runCard?.runId && p.suppressedRunIds?.has(msg.runCard.runId.trim()));
  const timeline = useMemo(
    () => (msg.role === "assistantTurn" ? buildProcessTimeline(toolCalls, {
      absorbThinking: false,
      deviceKind: p.deviceKind, isFailedTurn,
      primaryRunCards: msg.runCard && !isRunCardSuppressed ? [msg.runCard] : undefined,
      suppressedRunIds: p.suppressedRunIds,
    }) : null),
    [msg.role, toolCalls, p.deviceKind, isFailedTurn, msg.runCard, isRunCardSuppressed, p.suppressedRunIds],
  );
  if (msg.role === "caseCheckRejected") return <RejectedCard message={msg} onEditInComposer={p.onEditInComposer} />;
  if (msg.role === "assistantRun" && msg.runCard) {
    if (isRunCardSuppressed) return null;
    return <RunCard card={msg.runCard} isTurnActive={isLatestActive} isLatestRun={Boolean(p.latestRunId && msg.runCard.runId === p.latestRunId)} />;
  }
  const body = (
    <div className="msg-assistant-wrap flex flex-col items-start gap-[5px]">
      {msg.role !== "assistantTurn" && surfaces.length > 0 && <AgUiSurfaceList surfaces={surfaces} onEditInComposer={p.onEditInComposer} />}
      {hasText && (
        <div className="w-full px-0.5">
          {structuredJson ? (
            <StructuredJsonSummary data={structuredJson} />
          ) : (
            <RichEditorialText text={msg.text} size="md" richSemantics isStreaming={isStreamingNow} />
          )}
        </div>
      )}
      {!isLatestActive && <AssistantFooterBar msg={msg} canRetry={p.canRetry} retryPrompt={p.retryPrompt} onRetry={p.onRetry} />}
    </div>
  );
  if (msg.role !== "assistantTurn" || !timeline) return body;
  return (
    <div className={cx("assistant-turn flex flex-col gap-2 min-w-0", isLatestActive && "is-streaming")}>
      {(thinking || isThinkingNow) && (
        <ThinkingDrawer text={thinking} isThinking={isThinkingNow} hasAnswer={hasText || toolCalls.length > 0 || surfaces.length > 0} durationMs={thinkingMs} thinkingStartedAtMs={isThinkingNow ? p.thinkingStartedAtMs : null} />
      )}
      {timeline.entries.length > 0 && (
        <ToolTimeline toolCalls={toolCalls} deviceKind={p.deviceKind} isTurnActive={isLatestActive} isFailedTurn={isFailedTurn} latestRunId={p.latestRunId} entries={timeline.entries} />
      )}
      {surfaces.length > 0 && <AgUiSurfaceList surfaces={surfaces} onEditInComposer={p.onEditInComposer} />}
      {(hasText || (!isLatestActive && (surfaces.length > 0 || toolCalls.length > 0))) && body}
    </div>
  );
});
