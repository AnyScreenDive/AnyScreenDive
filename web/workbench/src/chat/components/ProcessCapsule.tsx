import { Check, ChevronRight, CircleDot, X } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { formatProcessFailureSummary, type ProcessCluster } from "../lib/processSummary";
import { describeProbeFallback, isAskUserConfirmationPause } from "../lib/toolSummaryFormatters";
import { cx } from "../lib/ui";
import { formatDurationMs } from "./aguiNormalizer";
import { ImageLightbox, isEllipsisPrefixOf, type LightboxImage } from "./ImageLightbox";
import { localizeScreenshotSummary, ToolCallCard } from "./ToolCallCard";

export interface ProcessCapsuleProps { cluster: ProcessCluster; deviceKind?: "mobile" | "browser" | "desktop"; isTurnActive?: boolean }

export const ProcessCapsule = memo(function ProcessCapsule({ cluster, deviceKind, isTurnActive }: ProcessCapsuleProps) {
  const { pick } = useChatLang();
  const [expanded, setExpanded] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const isThinkingOnly = cluster.items.length === 0 && Boolean(cluster.thinking?.text);
  const hasRunning = cluster.hasRunning ?? cluster.items.some((i) => i.status === "running");
  const errorCount = cluster.errorCount ?? cluster.items.filter((i) => i.status === "error" && !isAskUserConfirmationPause(i) && !describeProbeFallback(i) && !cluster.mergedSubRunIds?.includes(i.id)).length;
  const failureSummary = formatProcessFailureSummary(cluster, pick);
  const hasError = cluster.hasError ?? errorCount > 0;
  const runningKinds = useMemo(() => new Set(cluster.runningKinds ?? []), [cluster.runningKinds]);
  const isAwaitingUser = runningKinds.has("ask_user") || cluster.items.some((i) => isAskUserConfirmationPause(i));
  const isAskUserOnlyDone = !hasRunning && !hasError && cluster.items.length > 0 && cluster.items.every((i) => (i.toolName || "").trim().toLowerCase() === "ask_user");
  const rawActiveLabel = hasRunning ? (cluster.activeLabel ?? pick("Running…", "执行中…")) : null;
  const activeLabel = rawActiveLabel && deviceKind === "browser"
    ? (rawActiveLabel === "正在截取画面…" || rawActiveLabel === "Capturing screen…"
      ? pick("Capturing page…", "正在截取页面…")
      : localizeScreenshotSummary(rawActiveLabel, deviceKind))
    : rawActiveLabel;
  const thinkingDur = formatDurationMs(cluster.thinking?.durationMs ?? null);
  const thinkingChip = cluster.thinking?.text
    ? (thinkingDur ? pick(`Thought ${thinkingDur}`, `已思考 ${thinkingDur}`) : pick("Thought", "已思考"))
    : null;
  const spanMs = cluster.wallMs && cluster.wallMs > 0 ? cluster.wallMs : cluster.totalMs;
  const elapsed = formatDurationMs(spanMs > 0 ? spanMs : null);
  const allChips = useMemo(() => {
    const list: Array<{ key: string; className: string; label: string }> = [];
    if (thinkingChip) list.push({ key: "thinking", className: "process-chip is-thinking tabular", label: thinkingChip });
    for (const c of cluster.chips) {
      const label = deviceKind === "browser"
        ? (c.kind === "capture_screen"
          ? pick(`Captured ${Math.max(1, Math.round(c.count))} page screenshot${Math.max(1, Math.round(c.count)) > 1 ? "s" : ""}`, `截取 ${Math.max(1, Math.round(c.count))} 张页面截图`)
          : localizeScreenshotSummary(c.label, deviceKind))
        : c.label;
      list.push({
        key: c.kind,
        className: cx(`process-chip is-${c.kind}`, runningKinds.has(c.kind) && "is-running", "tabular"),
        label,
      });
    }
    return list;
  }, [thinkingChip, cluster.chips, runningKinds, deviceKind, pick]);
  const visibleChips = allChips.slice(0, 2);
  const hiddenChipCount = Math.max(0, allChips.length - visibleChips.length);
  const showActiveLabel = Boolean(activeLabel && !visibleChips.some((c) => c.label === activeLabel));
  const tooltip = [...allChips.map((c) => c.label), failureSummary, activeLabel].filter(Boolean).join(" · ") || undefined;
  const badgeTone = isAwaitingUser ? "is-waiting" : hasRunning ? "is-running" : hasError ? "is-error" : isThinkingOnly || isAskUserOnlyDone ? "is-thinking" : "is-done";
  const mediaItems = useMemo(() => cluster.mediaItems.map((m) => {
    if (deviceKind !== "browser") return m;
    const isShot = (m.toolName || "").trim().toLowerCase() === "device_screenshot";
    let label = localizeScreenshotSummary(m.label, deviceKind);
    if (isShot) {
      if (label === "实时画面" || label === "Live screen") label = pick("Current page", "截取当前页面");
      else if (/^(?:画面|Screen)\s+(\d+)$/.test(label)) {
        const n = /^(?:画面|Screen)\s+(\d+)$/.exec(label)![1];
        label = pick(`Page ${n}`, `页面 ${n}`);
      }
    }
    const caption = m.caption ? localizeScreenshotSummary(m.caption, deviceKind) : undefined;
    return { ...m, label, caption };
  }), [cluster.mediaItems, deviceKind, pick]);
  const lightboxImages = useMemo<LightboxImage[]>(
    () => mediaItems.map((m) => ({ src: m.url, label: m.label, caption: m.caption })),
    [mediaItems],
  );

  return (
    <div className={cx("process-capsule", isThinkingOnly && "is-thinking-only", isAwaitingUser ? "is-waiting" : hasRunning && "is-running")} data-running={hasRunning ? "true" : "false"} role="listitem">
      <button type="button" className="process-capsule-header" aria-expanded={expanded} title={tooltip} onClick={() => setExpanded((p) => !p)}>
        <span className={`process-capsule-badge ${badgeTone}`} aria-hidden="true">
          {isAwaitingUser ? <CircleDot size={10} strokeWidth={2} />
            : hasRunning ? <span className="mini-spinner mini-spinner-sm process-capsule-spinner" />
              : hasError ? <X size={10} strokeWidth={2.2} />
                : isThinkingOnly ? <CircleDot size={10} strokeWidth={1.8} />
                  : <Check size={10} strokeWidth={2.2} />}
        </span>
        <span className="process-capsule-chips">
          {failureSummary && !hasRunning && <span className="process-chip tabular">{failureSummary}</span>}
          {(!failureSummary || hasRunning) && visibleChips.map((c) => (
            <span key={c.key} className={c.className}>{c.label}</span>
          ))}
          {(!failureSummary || hasRunning) && hiddenChipCount > 0 && (
            <span className="process-chip is-more tabular" aria-label={pick(`${hiddenChipCount} more actions`, `另有 ${hiddenChipCount} 项操作`)}>+{hiddenChipCount}</span>
          )}
        </span>
        {errorCount > 0 && hasRunning && (
          <span className="process-capsule-err-badge tabular" title={pick(`${errorCount} probe action${errorCount > 1 ? "s" : ""} failed`, `${errorCount} 项探测操作失败`)}>
            <span className="process-capsule-err-dot" aria-hidden="true" />
            <span>{pick(`${errorCount} failed`, `${errorCount} 失败`)}</span>
          </span>
        )}
        <span className="spacer" />
        {showActiveLabel ? (
          <span className="text-[11px] font-medium text-chat-accent-text whitespace-nowrap shrink-0 pl-1 tabular" role="status" aria-live="polite">{activeLabel}</span>
        ) : elapsed && !isThinkingOnly ? (
          <span className="text-[11.5px] font-medium text-chat-tertiary whitespace-nowrap shrink-0 pl-1 process-capsule-elapsed tabular">{elapsed}</span>
        ) : null}
        <ChevronRight className={cx("text-chat-tertiary shrink-0 transition-transform duration-150", expanded && "rotate-90")} size={11} strokeWidth={1.8} aria-hidden="true" />
      </button>

      {mediaItems.length > 0 && (
        <div className="border-t border-chat-border px-2.5 py-1.5 bg-chat-card/65" aria-label={pick("Captured thumbnails", "过程截图缩略图")}>
          <div className="process-filmstrip" role="list">
            {mediaItems.map((m, idx) => {
              const thumbTitle = m.caption && m.caption !== m.label
                ? (isEllipsisPrefixOf(m.label, m.caption) ? pick(`Open ${m.caption}`, `放大查看 ${m.caption}`) : pick(`Open ${m.label} (${m.caption})`, `放大查看 ${m.label} (${m.caption})`))
                : pick(`Open ${m.label}`, `放大查看 ${m.label}`);
              return (
                <button key={m.id} type="button" role="listitem" className="process-thumb-btn" onClick={() => setLightboxIndex(idx)} title={thumbTitle}>
                  <img
                    className={cx(
                      "process-thumb-img rounded-[5px] object-cover block bg-[#111318] shrink-0",
                      deviceKind === "browser" || deviceKind === "desktop" ? "w-[34px] h-[22px]" : "w-6 h-6",
                    )}
                    src={m.url} alt={m.label} loading="lazy" draggable={false}
                  />
                  <span className="block font-chat-mono text-[11px] font-medium leading-[1.2] max-w-[116px] truncate tabular">{m.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {expanded && (
        <div className="process-capsule-body flex flex-col gap-[7px] p-2 border-t border-chat-border bg-chat-card">
          {cluster.thinking?.text && (
            <div className="rounded-lg border border-chat-border bg-chat-surface px-2.5 py-2 flex flex-col gap-[5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-chat-tertiary">{pick("Thought process", "思考过程")}</span>
                {thinkingDur && <span className="text-[11px] text-chat-tertiary tabular">{thinkingDur}</span>}
              </div>
              <div className="process-thinking-text text-chat-secondary text-[12px] leading-[1.56] whitespace-pre-wrap break-words max-h-[220px] overflow-y-auto select-text" role="region" aria-label={pick("Thinking content", "思考内容")}>
                {cluster.thinking.text}
              </div>
            </div>
          )}
          {cluster.items.length > 0 && (
            <div className="flex flex-col gap-[5px]">
              {cluster.items.map((item) => (
                <ToolCallCard key={item.id} item={item} deviceKind={deviceKind} isTurnActive={isTurnActive} isMergedSubRun={cluster.mergedSubRunIds?.includes(item.id)} />
              ))}
            </div>
          )}
        </div>
      )}

      {lightboxIndex !== null && lightboxImages.length > 0 && (
        <ImageLightbox images={lightboxImages} initialIndex={lightboxIndex} onClose={() => setLightboxIndex(null)} />
      )}
    </div>
  );
});
