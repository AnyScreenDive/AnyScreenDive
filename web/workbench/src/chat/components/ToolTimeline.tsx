import { Fragment, memo, useMemo } from "react";
import { useChatLang } from "../lib/chatI18n.ts";
import { buildProcessTimeline, type ProcessTimelineEntry } from "../lib/processSummary";
import type { SwiftToolCallItem } from "../types";
import { ProcessCapsule } from "./ProcessCapsule";
import { RichEditorialText } from "./RichEditorialText";
import { ToolCallCard } from "./ToolCallCard";

export interface ToolTimelineProps {
  toolCalls: SwiftToolCallItem[];
  deviceKind?: "mobile" | "browser" | "desktop";
  isTurnActive?: boolean;
  isFailedTurn?: boolean;
  latestRunId?: string | null;
  thinkingText?: string | null;
  thinkingDurationMs?: number | null;
  absorbThinking?: boolean;
  entries?: ProcessTimelineEntry[];
}

function collectPrecedingText(entry: ProcessTimelineEntry): string {
  const items = entry.kind === "cluster" ? entry.cluster.items : [entry.item];
  return items
    .map((it) => (it.precedingText ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export const ToolTimeline = memo(function ToolTimeline({
  toolCalls, deviceKind, isTurnActive, isFailedTurn, latestRunId, thinkingText, thinkingDurationMs,
  absorbThinking = false, entries: precomputed,
}: ToolTimelineProps) {
  const { pick } = useChatLang();
  const computed = useMemo(
    () => precomputed ?? buildProcessTimeline(toolCalls, { thinkingText, thinkingDurationMs, absorbThinking, deviceKind, isFailedTurn }).entries,
    [precomputed, toolCalls, thinkingText, thinkingDurationMs, absorbThinking, deviceKind, isFailedTurn],
  );
  if (!computed.length) return null;
  return (
    <div className="flex flex-col gap-1.5 min-w-0" role="list" aria-label={pick("Tool timeline", "工具执行时间线")}>
      {computed.map((e) => {
        const key = e.kind === "cluster" ? e.cluster.id : e.item.id;
        const preText = collectPrecedingText(e);
        const trailingText = (e.trailingText ?? "").trim();
        return (
          <Fragment key={key}>
            {preText && (
              <div className="w-full px-0.5">
                <RichEditorialText text={preText} size="md" richSemantics />
              </div>
            )}
            {e.kind === "cluster" ? (
              <ProcessCapsule cluster={e.cluster} deviceKind={deviceKind} isTurnActive={isTurnActive} />
            ) : (
              <ToolCallCard
                item={e.item} deviceKind={deviceKind} isTurnActive={isTurnActive}
                isLatestRun={Boolean(latestRunId && e.item.runCard?.runId === latestRunId)}
              />
            )}
            {trailingText && (
              <div className="w-full px-0.5">
                <RichEditorialText text={trailingText} size="md" richSemantics />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
});
