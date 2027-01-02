import { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  CheckCircle2,
  FileText,
  Film,
  HelpCircle,
  Loader2,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { MacSegmentedControl } from "./ui/MacPrimitives.tsx";
import {
  fmtBytes,
  fmtTime,
  formatReportTitle,
  mergeReportItemWithDetail,
  resolveOutcome,
  resolveReportWallDisplay,
  resolveStageRatio,
  selectDetailForActiveRun,
  type OutcomeKey,
  type PlatformFilter,
  type ReportDetailPayload,
  type ReportListItem,
} from "./reportHistoryState.ts";

export const OUTCOME_META: Record<
  OutcomeKey,
  { readonly badge: string; readonly Icon: typeof CheckCircle2; readonly cls: string }
> = {
  pass: { badge: "is-green", Icon: CheckCircle2, cls: "text-wb-green-text" },
  fail: { badge: "is-red", Icon: XCircle, cls: "text-wb-red-text" },
  running: { badge: "is-accent", Icon: Loader2, cls: "text-wb-accent-text" },
  inconclusive: { badge: "is-orange", Icon: HelpCircle, cls: "text-wb-orange-text" },
  interrupted: { badge: "is-orange", Icon: HelpCircle, cls: "text-wb-orange-text" },
};

export interface ReportHistorySidebarProps {
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly platformFilter: PlatformFilter;
  readonly onPlatformFilterChange: (value: PlatformFilter) => void;
  readonly filtered: readonly ReportListItem[];
  readonly loading: boolean;
  readonly activeRunId: string;
  readonly activeDetail: ReportDetailPayload | null;
  readonly selectedIds: ReadonlySet<string>;
  readonly selectedItemsCount: number;
  readonly allSelected: boolean;
  readonly batchDeleting: boolean;
  readonly outcomeLabel: (key: OutcomeKey) => string;
  readonly platformLabel: (raw?: string) => string;
  readonly onToggleSelectAll: () => void;
  readonly onToggleSelectOne: (id: string) => void;
  readonly onRequestBatchDelete: () => void;
  readonly onSelectRun: (runId: string) => void;
}

export function ReportHistorySidebar({
  query,
  onQueryChange,
  platformFilter,
  onPlatformFilterChange,
  filtered,
  loading,
  activeRunId,
  activeDetail,
  selectedIds,
  selectedItemsCount,
  allSelected,
  batchDeleting,
  outcomeLabel,
  platformLabel,
  onToggleSelectAll,
  onToggleSelectOne,
  onRequestBatchDelete,
  onSelectRun,
}: ReportHistorySidebarProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 74,
    overscan: 6,
  });

  return (
    <aside className="min-h-0 flex flex-col border-r-[0.5px] border-wb-sep bg-wb-sidebar">
      <div className="p-3 flex flex-col gap-2 border-b-[0.5px] border-wb-sep">
        <div className="relative">
          <Search
            size={13}
            className="absolute left-[9px] top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint"
          />
          <input
            className="wb-input !pl-7"
            placeholder={t("reports.searchPlaceholder", "Search runs or devices...")}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <MacSegmentedControl<PlatformFilter>
            value={platformFilter}
            onValueChange={onPlatformFilterChange}
            ariaLabel={t("reports.platformFilter", "Filter by platform")}
            style={{ minWidth: 0 }}
            options={[
              { value: "all", label: t("reports.filterAll", "All") },
              { value: "android", label: t("devices.platformAndroid", "Android") },
              { value: "ios", label: t("devices.platformIos", "iOS") },
              { value: "web", label: t("reports.platformWeb", "Web") },
              { value: "desktop", label: t("devices.platformDesktop", "Desktop") },
            ]}
          />
        </div>
        {filtered.length > 0 && (
          <div className="flex items-center gap-2 text-[11.5px]">
            <button type="button" className="wb-link-btn is-muted" onClick={onToggleSelectAll}>
              {allSelected ? t("reports.unselectAll", "Clear") : t("reports.selectAll", "Select all")}
            </button>
            {selectedItemsCount > 0 && (
              <button
                type="button"
                className="wb-link-btn is-danger"
                disabled={batchDeleting}
                onClick={onRequestBatchDelete}
              >
                <Trash2 size={11} />
                <span>
                  {t("reports.deleteSelected", "Delete")} ({selectedItemsCount})
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto wb-scroll-hidden">
        {loading ? (
          <div
            className="flex flex-col gap-1.5 p-2"
            aria-busy="true"
            aria-label={t("common.loading", "Loading...")}
          >
            {[0, 1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="flex items-center gap-2.5 px-3 py-3 rounded-[9px] bg-wb-subtle/55 animate-pulse"
              >
                <span className="w-4 h-4 rounded-full bg-wb-sep shrink-0" />
                <div className="flex-1 min-w-0 flex flex-col gap-2">
                  <span className="h-3 rounded bg-wb-sep w-[74%]" />
                  <span className="h-2.5 rounded bg-wb-sep/70 w-[52%]" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-6 text-center flex flex-col items-center gap-2 text-wb-muted">
            <FileText size={18} className="opacity-60" />
            <div className="text-[12.5px] font-medium text-wb-text">
              {t("reports.empty", "No matching reports")}
            </div>
            <div className="text-[11.5px]">
              {t(
                "reports.emptyHint",
                "Run an automation task to archive recordings and evidence here.",
              )}
            </div>
          </div>
        ) : (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((vRow) => {
              const item = filtered[vRow.index];
              if (!item) return null;
              const itemRunId = item.runId || item.id;
              const matchedItemDetail = selectDetailForActiveRun(activeDetail, itemRunId);
              const displayItem = mergeReportItemWithDetail(item, matchedItemDetail);
              const outcome = resolveOutcome(displayItem);
              const meta = OUTCOME_META[outcome];
              const isActive = itemRunId === activeRunId;
              const sizeLabel = fmtBytes(displayItem.diskSizeBytes);
              const timeLabel = fmtTime(displayItem);
              const titleInfo = formatReportTitle(displayItem, matchedItemDetail);
              const stageRatio = resolveStageRatio(displayItem, matchedItemDetail);
              return (
                <div
                  key={item.id}
                  ref={virtualizer.measureElement}
                  data-index={vRow.index}
                  className={`wb-row is-clickable absolute top-0 left-0 w-full min-h-[70px] ${
                    isActive ? "bg-wb-accent-soft" : ""
                  }`}
                  style={{
                    borderBottom: vRow.index === filtered.length - 1 ? "none" : undefined,
                    transform: `translateY(${vRow.start}px)`,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selectedIds.has(item.id)}
                    aria-label={`Select ${titleInfo.title}`}
                    onChange={() => onToggleSelectOne(item.id)}
                    className="shrink-0 cursor-pointer accent-wb-accent"
                  />
                  <span className="shrink-0 inline-flex">
                    <meta.Icon
                      size={16}
                      className={`${meta.cls}${outcome === "running" ? " wb-spin" : ""}`}
                    />
                  </span>
                  <button
                    type="button"
                    className="wb-row-main text-left cursor-pointer border-0 bg-transparent p-0"
                    onClick={() => onSelectRun(itemRunId)}
                  >
                    <div className="wb-row-title-line">
                      <span
                        className={`wb-row-title${titleInfo.isFallbackId ? " wb-mono text-[12.5px]" : ""}`}
                        title={itemRunId}
                      >
                        {titleInfo.title}
                      </span>
                      {(displayItem.hasVideo || displayItem.hasRecording || displayItem.videoUrl) && (
                        <Film size={12} className="shrink-0 text-wb-faint" />
                      )}
                    </div>
                    <div className="wb-row-meta wb-tabular !flex-wrap gap-x-2 gap-y-0.5">
                      <span className={`${meta.cls} font-medium whitespace-nowrap`}>
                        {outcomeLabel(outcome)}
                      </span>
                      {displayItem.platform && (
                        <span className="whitespace-nowrap">{platformLabel(displayItem.platform)}</span>
                      )}
                      {stageRatio && (
                        <span
                          className="whitespace-nowrap"
                          title={
                            stageRatio.unverified > 0
                              ? `${stageRatio.passed}/${stageRatio.total} (${stageRatio.unverified} unverified)`
                              : undefined
                          }
                        >
                          {stageRatio.passed}/{stageRatio.total}
                        </span>
                      )}
                      {(() => {
                        const wall = resolveReportWallDisplay(displayItem, matchedItemDetail);
                        return wall ? (
                          <span className="whitespace-nowrap" title={wall.breakdown}>
                            {wall.label}
                          </span>
                        ) : null;
                      })()}
                      {(sizeLabel || fmtBytes(displayItem.sizeBytes)) && (
                        <span className="whitespace-nowrap">
                          {sizeLabel || fmtBytes(displayItem.sizeBytes)}
                        </span>
                      )}
                      {timeLabel && <span className="whitespace-nowrap">{timeLabel}</span>}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
