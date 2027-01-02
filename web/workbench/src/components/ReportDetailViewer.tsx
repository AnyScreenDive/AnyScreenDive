import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Image as ImageIcon, Loader2, Trash2, ZoomIn } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ImageLightbox, type LightboxImage } from "../chat/components/ImageLightbox.tsx";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import { MacSegmentedControl, MacTooltip } from "./ui/MacPrimitives.tsx";
import { OUTCOME_META } from "./ReportHistorySidebar.tsx";
import { ReportVideoCard } from "./ReportVideoCard.tsx";
import {
  artifactUrl,
  fmtTime,
  formatReportTitle,
  formatTimelineEvent,
  isImageArtifact,
  resolveReportWallDisplay,
  type DetailTab,
  type OutcomeKey,
  type ReportDetailPayload,
  type ReportListItem,
} from "./reportHistoryState.ts";

export interface ReportDetailViewerProps {
  readonly active: ReportListItem | null;
  readonly activeRunId: string;
  readonly activeOutcome: OutcomeKey;
  readonly activeOutsideList: boolean;
  readonly detail: ReportDetailPayload | null;
  readonly detailLoading: boolean;
  readonly detailTab: DetailTab;
  readonly onDetailTabChange: (tab: DetailTab) => void;
  readonly language: string;
  readonly resolvedTheme: string;
  readonly deleting: boolean;
  readonly outcomeLabel: (key: OutcomeKey) => string;
  readonly onRequestDelete: (item: ReportListItem) => void;
}

export function ReportDetailViewer({
  active,
  activeRunId,
  activeOutcome,
  activeOutsideList,
  detail,
  detailLoading,
  detailTab,
  onDetailTabChange,
  language,
  resolvedTheme,
  deleting,
  outcomeLabel,
  onRequestDelete,
}: ReportDetailViewerProps) {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  useEffect(() => {
    setLightboxIndex(null);
  }, [activeRunId]);

  const activeTitleInfo = active
    ? formatReportTitle(active, detail)
    : { title: "", isFallbackId: false };
  const detailArtifacts = detail?.artifacts ?? [];
  const hasHtmlArtifact = detailArtifacts.includes("report.html");
  const reportHtmlUrl =
    hasHtmlArtifact && activeRunId ? artifactUrl(activeRunId, "report.html") : active?.htmlUrl;
  const detailHtmlUrl = reportHtmlUrl
    ? (() => {
        const url = new URL(reportHtmlUrl, window.location.href);
        if (url.origin !== window.location.origin) return undefined;
        url.searchParams.set("lang", language);
        url.searchParams.set("theme", resolvedTheme);
        return url.href;
      })()
    : undefined;
  const detailVideoUrl = detail?.videoUrl ?? active?.videoUrl ?? null;
  const imageArtifacts = useMemo(
    () => detailArtifacts.filter(isImageArtifact),
    [detailArtifacts],
  );
  const lightboxImages = useMemo<LightboxImage[]>(
    () =>
      imageArtifacts.map((rel) => ({
        id: `${activeRunId}:${rel}`,
        src: artifactUrl(activeRunId, rel),
        label: rel,
        caption: activeTitleInfo.title || activeRunId,
      })),
    [activeRunId, activeTitleInfo.title, imageArtifacts],
  );
  const events = detail?.events ?? [];
  const timelineBaseTsMs = useMemo(() => {
    for (const ev of events) {
      const ts = ev.ts_ms ?? ev.started_at_ms;
      if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return ts;
    }
    return 0;
  }, [events]);
  const effectiveTab: DetailTab = detailTab === "digest" && !detail?.digest ? "overview" : detailTab;

  if (!active) {
    return (
      <section className="flex-1 min-h-0 overflow-y-auto p-4 xl:p-5 flex flex-col gap-4 wb-scroll-hidden">
        <div className="my-auto text-center text-[12.5px] text-wb-muted">
          {t("reports.noPreview", "Select a report to inspect replay video, timeline, and evidence.")}
        </div>
      </section>
    );
  }

  return (
    <section className="flex-1 min-h-0 overflow-y-auto p-4 xl:p-5 flex flex-col gap-4 wb-scroll-hidden">
      {activeOutsideList && (
        <div
          role="status"
          className="px-3 py-2 rounded-[9px] text-[12px] bg-wb-accent-soft border-[0.5px] border-wb-accent-border text-wb-text shrink-0"
        >
          {t("reports.deepLinkMissing", "Showing report outside the latest 200 entries.")}
        </div>
      )}
      <div className="wb-card p-4 flex flex-col gap-3 shrink-0">
        <div className="flex items-start justify-between gap-3 flex-wrap min-w-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`wb-badge ${OUTCOME_META[activeOutcome].badge} shrink-0`}>
                {activeOutcome === "running" && <Loader2 size={11} className="wb-spin" />}
                <span>{outcomeLabel(activeOutcome)}</span>
              </span>
              <h2
                className={`m-0 text-[15px] font-semibold truncate${activeTitleInfo.isFallbackId ? " wb-mono text-[14px]" : ""}`}
                title={activeRunId}
              >
                {activeTitleInfo.title}
              </h2>
            </div>
            <div className="mt-1.5 text-[11.5px] text-wb-muted wb-mono flex items-center gap-x-3 gap-y-1 flex-wrap">
              {!activeTitleInfo.isFallbackId && <span className="text-wb-faint">{activeRunId}</span>}
              {active.pluginId && active.deviceId && (
                <span>
                  {active.pluginId}/{active.deviceId}
                </span>
              )}
              {(() => {
                const wall = resolveReportWallDisplay(active, detail);
                return wall ? (
                  <span className="wb-tabular" title={wall.breakdown}>
                    {wall.label}
                    {wall.breakdown ? ` (${wall.breakdown})` : ""}
                  </span>
                ) : null;
              })()}
              {fmtTime(active) && <span>{fmtTime(active)}</span>}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
            {extension?.renderReportActions?.(active)}
            {detailHtmlUrl && (
              <MacTooltip content={t("reports.openHtml", "Open HTML report")}>
                <button
                  type="button"
                  className="wb-pill-btn is-compact is-primary"
                  aria-label={t("reports.openHtml", "Open HTML report")}
                  onClick={() => window.open(detailHtmlUrl, "_blank", "noopener,noreferrer")}
                >
                  <ExternalLink size={12} />
                  <span className="hidden xl:inline">{t("reports.openHtml", "Open HTML")}</span>
                </button>
              </MacTooltip>
            )}
            <MacTooltip content={t("reports.delete", "Delete report")}>
              <button
                type="button"
                className="wb-pill-btn is-compact is-danger"
                aria-label={t("reports.delete", "Delete report")}
                disabled={deleting}
                onClick={() => onRequestDelete(active)}
              >
                <Trash2 size={12} />
                <span className="hidden xl:inline">{t("reports.delete", "Delete")}</span>
              </button>
            </MacTooltip>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <MacSegmentedControl<DetailTab>
            value={effectiveTab}
            onValueChange={onDetailTabChange}
            ariaLabel={t("reports.detailTabs", "Report detail view")}
            style={{ minWidth: 0 }}
            options={[
              { value: "overview", label: t("reports.tabOverview", "Overview") },
              ...(detail?.digest
                ? [{ value: "digest" as const, label: t("reports.digest", "Digest") }]
                : []),
              {
                value: "timeline",
                label: (
                  <span className="wb-tabular">
                    {t("reports.tabTimeline", "Timeline")} ({events.length})
                  </span>
                ),
              },
              {
                value: "artifacts",
                label: (
                  <span className="wb-tabular">
                    {t("reports.tabArtifacts", "Artifacts")} ({detailArtifacts.length})
                  </span>
                ),
              },
            ]}
          />
        </div>
      </div>

      {detailLoading ? (
        <div className="wb-card p-6 text-[12px] text-wb-muted">
          {t("common.loading", "Loading...")}
        </div>
      ) : effectiveTab === "overview" ? (
        <>
          {!detailHtmlUrl && detailVideoUrl && (
            <ReportVideoCard
              key={`${activeRunId}:${detailVideoUrl}`}
              videoUrl={detailVideoUrl}
              isRunning={activeOutcome === "running"}
            />
          )}
          {!detailHtmlUrl && detail?.digest && (
            <div className="wb-card p-4 shrink-0">
              <div className="text-[11.5px] font-medium text-wb-muted mb-2">
                {t("reports.digest", "Summary Digest")}
              </div>
              <pre className="m-0 text-[11.5px] leading-relaxed wb-mono whitespace-pre-wrap break-words text-wb-text">
                {detail.digest}
              </pre>
            </div>
          )}
          {detailHtmlUrl && (
            <div className="wb-card overflow-hidden flex-1 min-h-[540px] flex flex-col">
              <div className="px-3.5 py-2 border-b-[0.5px] border-wb-sep text-[11.5px] font-medium text-wb-muted flex items-center justify-between shrink-0">
                <span>{t("reports.interactiveReport", "Interactive Report Preview")}</span>
                <a
                  href={detailHtmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="wb-link-btn"
                >
                  {t("reports.openFullscreen", "Fullscreen")}
                </a>
              </div>
              <iframe
                title={activeTitleInfo.title || activeRunId}
                src={detailHtmlUrl}
                sandbox="allow-scripts allow-same-origin"
                className="w-full flex-1 min-h-[480px] border-0 bg-wb-card"
              />
            </div>
          )}
        </>
      ) : effectiveTab === "digest" ? (
        <div className="wb-card p-4 shrink-0">
          <div className="text-[11.5px] font-medium text-wb-muted mb-2">
            {t("reports.digest", "Summary Digest")}
          </div>
          <pre className="m-0 text-[11.5px] leading-relaxed wb-mono whitespace-pre-wrap break-words text-wb-text">
            {detail?.digest || t("common.none", "None")}
          </pre>
        </div>
      ) : effectiveTab === "timeline" ? (
        <div className="wb-card divide-y divide-wb-sep">
          {events.length === 0 ? (
            <div className="p-6 text-[12px] text-wb-muted text-center">
              {t("reports.noEvents", "No timeline events recorded.")}
            </div>
          ) : (
            events.map((ev, idx) => {
              const row = formatTimelineEvent(ev, timelineBaseTsMs);
              const showErr = row.error && row.error !== row.message;
              return (
                <div key={idx} className="px-4 py-2.5 flex items-start gap-2.5 text-[12px]">
                  <span className="wb-mono wb-tabular text-[11px] text-wb-faint shrink-0 w-[52px] text-right pt-0.5">
                    {row.timeLabel}
                  </span>
                  <span className="wb-badge is-neutral wb-mono shrink-0">{row.type}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {row.stageIndex !== null && (
                        <span className="wb-mono text-[11px] text-wb-muted">S{row.stageIndex}</span>
                      )}
                      {row.badge && (
                        <span className={`wb-badge ${row.badge.cls}`}>{row.badge.label}</span>
                      )}
                      {row.message && <span className="text-wb-text break-words">{row.message}</span>}
                    </div>
                    {showErr && (
                      <div className="mt-0.5 text-[11px] text-wb-red-text break-words">{row.error}</div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {imageArtifacts.length > 0 && (
            <div className="wb-card p-4">
              <div className="text-[11.5px] font-medium text-wb-muted mb-3 flex items-center gap-1.5">
                <ImageIcon size={13} />
                <span>{t("reports.screenshots", "Evidence Screenshots")}</span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
                {imageArtifacts.map((rel, idx) => {
                  const url = artifactUrl(activeRunId, rel);
                  const zoomLabel = t("reports.zoomImage", "Inspect screenshot");
                  return (
                    <button
                      key={rel}
                      type="button"
                      onClick={() => setLightboxIndex(idx)}
                      aria-label={`${zoomLabel}: ${rel}`}
                      title={zoomLabel}
                      className="group relative rounded-xl overflow-hidden border-[0.5px] border-wb-sep bg-wb-canvas block text-left p-0 cursor-zoom-in focus-visible:outline-2 focus-visible:outline-wb-accent focus-visible:outline-offset-2"
                    >
                      <img src={url} alt={rel} loading="lazy" className="w-full h-32 object-cover block" />
                      <span
                        className="absolute top-2 right-2 w-6 h-6 rounded-full bg-black/55 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
                        aria-hidden="true"
                      >
                        <ZoomIn size={12} />
                      </span>
                      <div className="px-2 py-1 text-[10.5px] wb-mono truncate text-wb-muted group-hover:text-wb-text">
                        {rel}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="wb-card divide-y divide-wb-sep">
            {detailArtifacts.length === 0 ? (
              <div className="p-6 text-[12px] text-wb-muted text-center">
                {t("reports.noArtifacts", "No artifacts found.")}
              </div>
            ) : (
              detailArtifacts.map((rel) => (
                <a
                  key={rel}
                  href={artifactUrl(activeRunId, rel)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2.5 flex items-center justify-between gap-3 text-[12px] hover:bg-wb-hover transition"
                >
                  <span className="wb-mono truncate text-wb-text">{rel}</span>
                  <ExternalLink size={12} className="shrink-0 text-wb-faint" />
                </a>
              ))
            )}
          </div>
        </div>
      )}

      {lightboxIndex !== null && lightboxImages.length > 0 && (
        <ImageLightbox
          images={lightboxImages}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </section>
  );
}
