import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  CheckCircle2,
  ExternalLink,
  FileText,
  Film,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchExtension } from "../extensions/context.tsx";
import { coreApi } from "../store/apiClient.ts";
import type { ReportSummaryDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacDialog, MacSegmentedControl, MacTooltip } from "./ui/MacPrimitives.tsx";

type StatusFilter = "all" | "pass" | "fail" | "inconclusive";
type PlatformFilter = "all" | "android" | "ios" | "web" | "desktop";
type DetailTab = "overview" | "digest" | "timeline" | "artifacts";

interface ReportDetailPayload {
  readonly runId: string;
  readonly summary?: Record<string, unknown> | null;
  readonly runCard?: Record<string, unknown> | null;
  readonly events?: readonly Record<string, unknown>[];
  readonly digest?: string | null;
  readonly artifacts?: readonly string[];
  readonly hasVideo?: boolean;
  readonly videoUrl?: string | null;
}

type ReportListItem = Omit<ReportSummaryDTO, "outcome"> & {
  readonly runId?: string;
  readonly outcome?: string | null;
  readonly status?: string;
  readonly platform?: string;
  readonly hasVideo?: boolean;
  readonly hasRecording?: boolean;
  readonly totalSteps?: number;
  readonly stagesPassed?: number;
  readonly passed_stages?: number;
  readonly diskSizeBytes?: number;
  readonly sizeBytes?: number;
  readonly wallSec?: number;
  readonly updatedAt?: string;
  readonly createdAtMs?: number;
};

const OUTCOME_META = {
  pass: { badge: "is-green", Icon: CheckCircle2, cls: "text-wb-green-text" },
  fail: { badge: "is-red", Icon: XCircle, cls: "text-wb-red-text" },
  running: { badge: "is-accent", Icon: Loader2, cls: "text-wb-accent-text" },
  inconclusive: { badge: "is-orange", Icon: HelpCircle, cls: "text-wb-orange-text" },
  interrupted: { badge: "is-orange", Icon: HelpCircle, cls: "text-wb-orange-text" },
} as const;

const resolveOutcome = (
  input: Pick<ReportListItem, "verdict" | "outcome" | "status"> | string | undefined,
): keyof typeof OUTCOME_META => {
  if (typeof input === "string") {
    const v = input.trim().toLowerCase();
    if (v === "pass" || v === "passed") return "pass";
    if (v === "fail" || v === "failed" || v === "error") return "fail";
    if (v === "running" || v === "in_progress" || v === "pending") return "running";
    if (v === "interrupted") return "interrupted";
    return "inconclusive";
  }
  const rawPrimary = input?.verdict ?? input?.outcome ?? null;
  const statusVal = String(input?.status ?? "").trim().toLowerCase();
  if (rawPrimary == null || String(rawPrimary).trim() === "") {
    if (statusVal === "pass" || statusVal === "passed") return "pass";
    if (statusVal === "fail" || statusVal === "failed" || statusVal === "error") return "fail";
    if (statusVal === "interrupted") return "interrupted";
    if (statusVal === "inconclusive") return "inconclusive";
    return "running";
  }
  const v = String(rawPrimary).trim().toLowerCase();
  if (v === "pass" || v === "passed") return "pass";
  if (v === "fail" || v === "failed" || v === "error") return "fail";
  if (v === "running" || v === "in_progress" || v === "pending") return "running";
  if (v === "interrupted") return "interrupted";
  return "inconclusive";
};

function formatShortRunId(runId: string): string {
  const s = runId.trim();
  const match = s.match(/^run-\d+-([0-9a-f]{6,})$/i);
  if (match) return `run-…${match[1]}`;
  return s.length > 22 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s;
}

function pickGoalText(obj: Record<string, unknown> | null | undefined): string {
  if (!obj) return "";
  for (const key of ["goal", "title", "prompt", "case_name", "caseName"]) {
    const val = obj[key];
    if (typeof val === "string") {
      const t = val.trim();
      if (t && t.toLowerCase() !== "adhoc") return t;
    }
  }
  const meta = obj.meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    return pickGoalText(meta as Record<string, unknown>);
  }
  return "";
}

function formatReportTitle(item: ReportListItem, detail?: ReportDetailPayload | null): { title: string; isFallbackId: boolean } {
  const runId = item.runId || item.id || "";
  const rawItemTitle = (item.title ?? "").trim();
  if (rawItemTitle && rawItemTitle !== runId && rawItemTitle.toLowerCase() !== "adhoc") {
    return { title: rawItemTitle, isFallbackId: false };
  }
  if (detail && detail.runId === runId) {
    const fromDetail = pickGoalText(detail.summary) || pickGoalText(detail.runCard);
    if (fromDetail && fromDetail !== runId) return { title: fromDetail, isFallbackId: false };
  }
  return { title: formatShortRunId(runId), isFallbackId: true };
}

const fmtBytes = (b?: number) =>
  !b || !Number.isFinite(b) || b <= 0
    ? ""
    : b < 1048576
      ? `${(b / 1024).toFixed(0)} KB`
      : b < 1073741824
        ? `${(b / 1048576).toFixed(1)} MB`
        : `${(b / 1073741824).toFixed(2)} GB`;

const fmtTime = (item: ReportListItem) => {
  const ms =
    (item.createdAtMs ?? (item.createdAt ? Date.parse(item.createdAt) : 0)) ||
    (item.updatedAt ? Date.parse(item.updatedAt) : 0);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const artifactUrl = (runId: string, relPath: string): string => {
  const encodedRel = relPath
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `/api/v1/reports/${encodeURIComponent(runId)}/artifacts/${encodedRel}`;
};

const isImageArtifact = (rel: string): boolean => /\.(png|jpe?g|webp)$/i.test(rel);

export function ReportHistory({ initialReportId }: { readonly initialReportId?: string }) {
  const { t } = useTranslation();
  const extension = useWorkbenchExtension();
  const { addToast, language, resolvedTheme } = useWorkbenchStore();
  const [reports, setReports] = useState<ReportListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>("all");
  const [selectedRunId, setSelectedRunId] = useState(initialReportId ?? "");
  const [detail, setDetail] = useState<ReportDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [videoFailedUrl, setVideoFailedUrl] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<
    | { readonly kind: "single"; readonly item: ReportListItem }
    | { readonly kind: "batch"; readonly items: readonly ReportListItem[] }
    | null
  >(null);

  useEffect(() => {
    if (initialReportId) setSelectedRunId(initialReportId);
  }, [initialReportId]);

  const outcomeLabel = (key: keyof typeof OUTCOME_META): string => {
    if (key === "pass") return t("reports.filterPass", "Pass");
    if (key === "fail") return t("reports.filterFail", "Fail");
    if (key === "running") return t("reports.statusRunning", "Running");
    if (key === "interrupted") return t("reports.statusInterrupted", "Interrupted");
    return t("reports.filterInconclusive", "Inconclusive");
  };
  const platformLabel = (raw?: string): string => {
    const key = String(raw ?? "").trim().toLowerCase();
    if (key === "android") return t("devices.platformAndroid", "Android");
    if (key === "ios") return t("devices.platformIos", "iOS");
    if (key === "web") return t("reports.platformWeb", "Web");
    if (key === "desktop" || key === "vnc" || key === "linux" || key === "macos") return t("devices.platformDesktop", "Desktop");
    return raw ?? "";
  };

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const rawItems = (await coreApi.listReports()) as ReportListItem[];
      const items = rawItems.map((r) => ({ ...r, id: r.id || r.runId || "" }));
      setReports(items);
      setSelectedRunId((prev) => {
        if (prev) return prev;
        return items[0] ? items[0].runId || items[0].id : "";
      });
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("reports.loadFailed", "Failed to load reports"));
    } finally {
      setLoading(false);
    }
  }, [addToast, t]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setVideoFailedUrl(null);
    fetch(`/api/v1/reports/${encodeURIComponent(selectedRunId)}`, { credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ReportDetailPayload;
      })
      .then((payload) => {
        if (!cancelled) setDetail(payload);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRunId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return reports.filter((i) => {
      const outcome = resolveOutcome(i);
      const statusOk =
        statusFilter === "all" ||
        outcome === statusFilter ||
        (statusFilter === "inconclusive" && outcome === "interrupted");
      const plat = (i.platform ?? "").toLowerCase();
      const platOk = platformFilter === "all" || plat === platformFilter;
      const haystack = `${i.title ?? ""} ${i.id ?? ""} ${i.runId ?? ""} ${i.pluginId ?? ""} ${i.deviceId ?? ""}`.toLowerCase();
      return statusOk && platOk && (!q || haystack.includes(q));
    });
  }, [reports, query, statusFilter, platformFilter]);

  const activeFromList = reports.find((r) => (r.runId || r.id) === selectedRunId) ?? null;
  const activeOutsideList = Boolean(!loading && selectedRunId && !activeFromList && detail?.runId === selectedRunId);
  const active: ReportListItem | null = useMemo(() => {
    if (activeFromList) return activeFromList;
    if (selectedRunId && detail?.runId === selectedRunId) {
      const sum = detail.summary ?? {};
      const card = detail.runCard ?? {};
      const rawOutcome = typeof sum.outcome === "string" ? sum.outcome : typeof card.outcome === "string" ? card.outcome : null;
      const rawStatus = typeof sum.status === "string" ? sum.status : typeof card.status === "string" ? card.status : "unknown";
      const goalTitle = pickGoalText(detail.summary) || pickGoalText(detail.runCard) || selectedRunId;
      return {
        id: selectedRunId,
        runId: selectedRunId,
        title: goalTitle,
        verdict: rawOutcome ?? "",
        outcome: rawOutcome,
        status: rawStatus,
        platform: typeof sum.platform === "string" ? sum.platform : undefined,
        pluginId: typeof sum.pluginId === "string" ? sum.pluginId : undefined,
        deviceId: typeof sum.deviceId === "string" ? sum.deviceId : undefined,
        hasVideo: detail.hasVideo,
        videoUrl: detail.videoUrl ?? undefined,
      };
    }
    return filtered[0] ?? null;
  }, [activeFromList, selectedRunId, detail, filtered]);
  const activeRunId = active ? active.runId || active.id : "";
  const activeOutcome = active ? resolveOutcome(active) : "inconclusive";
  const activeTitleInfo = active ? formatReportTitle(active, detail) : { title: "", isFallbackId: false };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 74,
    overscan: 6,
  });

  const selectedItems = useMemo(
    () => filtered.filter((r) => selectedIds.has(r.id)),
    [filtered, selectedIds],
  );
  const allSelected = filtered.length > 0 && selectedItems.length === filtered.length;

  const confirmBusy = pendingDelete
    ? pendingDelete.kind === "single"
      ? Boolean(deletingIds[pendingDelete.item.id])
      : batchDeleting
    : false;

  const handleConfirmDelete = async () => {
    if (!pendingDelete || confirmBusy) return;
    const target = pendingDelete;
    if (target.kind === "single") {
      const item = target.item;
      const id = item.runId || item.id;
      setDeletingIds((p) => ({ ...p, [item.id]: true }));
      try {
        await coreApi.deleteReport(id);
        setSelectedIds((p) => {
          const n = new Set(p);
          n.delete(item.id);
          return n;
        });
        if (selectedRunId === id) setSelectedRunId("");
        await loadReports();
        addToast("info", t("reports.deleted", "Report deleted"));
      } catch (e) {
        addToast("error", e instanceof Error ? e.message : t("reports.deleteFailed", "Failed to delete report"));
      } finally {
        setDeletingIds((p) => {
          const n = { ...p };
          delete n[item.id];
          return n;
        });
      }
    } else {
      setBatchDeleting(true);
      try {
        const results = await Promise.allSettled(
          target.items.map((item) => coreApi.deleteReport(item.runId || item.id)),
        );
        const succeeded = results.filter((r) => r.status === "fulfilled").length;
        const failed = results.length - succeeded;
        setSelectedIds(new Set());
        await loadReports();
        if (failed === 0) {
          addToast("info", t("reports.deletedBatch", { count: succeeded, defaultValue: `Deleted ${succeeded} reports` }));
        } else {
          addToast("error", t("reports.deleteBatchPartial", { succeeded, failed }));
        }
      } finally {
        setBatchDeleting(false);
      }
    }
    setPendingDelete(null);
  };

  const detailArtifacts = detail?.artifacts ?? [];
  const hasHtmlArtifact = detailArtifacts.includes("report.html");
  const reportHtmlUrl = hasHtmlArtifact && activeRunId ? artifactUrl(activeRunId, "report.html") : active?.htmlUrl;
  const detailHtmlUrl = reportHtmlUrl ? (() => {
    const url = new URL(reportHtmlUrl, window.location.href);
    if (url.origin !== window.location.origin) return undefined;
    url.searchParams.set("lang", language);
    url.searchParams.set("theme", resolvedTheme);
    return url.href;
  })() : undefined;
  const detailVideoUrl = detail?.videoUrl ?? active?.videoUrl ?? null;
  const imageArtifacts = detailArtifacts.filter(isImageArtifact);
  const events = detail?.events ?? [];
  const isVideoFailed = Boolean(detailVideoUrl && videoFailedUrl === detailVideoUrl);

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-wb-canvas">
      <header className="wb-page-header">
        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="wb-page-title">{t("reports.title", "Reports")}</h1>
            <span className="wb-badge is-neutral wb-tabular shrink-0">
              {filtered.length} / {reports.length}
            </span>
          </div>
          <span className="wb-page-subtitle">{t("reports.subtitle", "recorded runs")}</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <MacSegmentedControl<StatusFilter>
            value={statusFilter}
            onValueChange={setStatusFilter}
            ariaLabel={t("reports.title", "Filter reports by outcome")}
            style={{ minWidth: 0 }}
            options={[
              { value: "all", label: t("reports.filterAll", "All") },
              { value: "pass", label: t("reports.filterPass", "Pass") },
              { value: "fail", label: t("reports.filterFail", "Fail") },
              { value: "inconclusive", label: t("reports.filterInconclusive", "Inconclusive") },
            ]}
          />
        </div>
      </header>

      <div className="flex-1 min-h-0 grid grid-cols-[minmax(256px,300px)_1fr] xl:grid-cols-[minmax(290px,340px)_1fr] overflow-hidden">
        <aside className="min-h-0 flex flex-col border-r-[0.5px] border-wb-sep bg-wb-sidebar">
          <div className="p-3 flex flex-col gap-2 border-b-[0.5px] border-wb-sep">
            <div className="relative">
              <Search size={13} className="absolute left-[9px] top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint" />
              <input
                className="wb-input !pl-7"
                placeholder={t("reports.searchPlaceholder", "Search runs or devices...")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <MacSegmentedControl<PlatformFilter>
                value={platformFilter}
                onValueChange={setPlatformFilter}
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
                <button
                  type="button"
                  className="wb-link-btn is-muted"
                  onClick={() => setSelectedIds(allSelected ? new Set() : new Set(filtered.map((r) => r.id)))}
                >
                  {allSelected ? t("reports.unselectAll", "Clear") : t("reports.selectAll", "Select all")}
                </button>
                {selectedItems.length > 0 && (
                  <button
                    type="button"
                    className="wb-link-btn is-danger"
                    disabled={batchDeleting}
                    onClick={() => setPendingDelete({ kind: "batch", items: selectedItems })}
                  >
                    <Trash2 size={11} />
                    <span>{t("reports.deleteSelected", "Delete")} ({selectedItems.length})</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto wb-scroll-hidden">
            {loading ? (
              <div className="flex flex-col gap-1.5 p-2" aria-busy="true" aria-label={t("common.loading", "Loading...")}>
                {[0, 1, 2, 3, 4].map((idx) => (
                  <div key={idx} className="flex items-center gap-2.5 px-3 py-3 rounded-[9px] bg-wb-subtle/55 animate-pulse">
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
                  {t("reports.emptyHint", "Run an automation task to archive recordings and evidence here.")}
                </div>
              </div>
            ) : (
              <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map((vRow) => {
                  const item = filtered[vRow.index];
                  if (!item) return null;
                  const itemRunId = item.runId || item.id;
                  const outcome = resolveOutcome(item);
                  const meta = OUTCOME_META[outcome];
                  const isActive = itemRunId === activeRunId;
                  const sizeLabel = fmtBytes(item.diskSizeBytes);
                  const timeLabel = fmtTime(item);
                  const titleInfo = formatReportTitle(item, detail);
                  const showStageRatio = item.totalStages !== undefined && !(outcome === "running" && item.totalStages === 0);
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
                        onChange={() =>
                          setSelectedIds((p) => {
                            const n = new Set(p);
                            if (n.has(item.id)) n.delete(item.id);
                            else n.add(item.id);
                            return n;
                          })
                        }
                        className="shrink-0 cursor-pointer accent-wb-accent"
                      />
                      <span className="shrink-0 inline-flex">
                        <meta.Icon size={16} className={`${meta.cls}${outcome === "running" ? " wb-spin" : ""}`} />
                      </span>
                      <div className="wb-row-main cursor-pointer" onClick={() => setSelectedRunId(itemRunId)}>
                        <div className="wb-row-title-line">
                          <span className={`wb-row-title${titleInfo.isFallbackId ? " wb-mono text-[12.5px]" : ""}`} title={itemRunId}>
                            {titleInfo.title}
                          </span>
                          {(item.hasVideo || item.hasRecording || item.videoUrl) && (
                            <Film size={12} className="shrink-0 text-wb-faint" />
                          )}
                        </div>
                        <div className="wb-row-meta wb-tabular !flex-wrap gap-x-2 gap-y-0.5">
                          <span className={`${meta.cls} font-medium whitespace-nowrap`}>{outcomeLabel(outcome)}</span>
                          {item.platform && <span className="whitespace-nowrap">{platformLabel(item.platform)}</span>}
                          {showStageRatio && (
                            <span className="whitespace-nowrap">{item.passedStages ?? item.passed_stages ?? item.stagesPassed ?? 0}/{item.totalStages}</span>
                          )}
                          {(item.durationMs !== undefined || item.wallSec !== undefined) && (
                            <span className="whitespace-nowrap">{((item.durationMs !== undefined ? item.durationMs / 1000 : item.wallSec ?? 0)).toFixed(1)}s</span>
                          )}
                          {(sizeLabel || fmtBytes(item.sizeBytes)) && <span className="whitespace-nowrap">{sizeLabel || fmtBytes(item.sizeBytes)}</span>}
                          {timeLabel && <span className="whitespace-nowrap">{timeLabel}</span>}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        <section className="flex-1 min-h-0 overflow-y-auto p-4 xl:p-5 flex flex-col gap-4 wb-scroll-hidden">
          {!active ? (
            <div className="my-auto text-center text-[12.5px] text-wb-muted">
              {t("reports.noPreview", "Select a report to inspect replay video, timeline, and evidence.")}
            </div>
          ) : (
            <>
              {activeOutsideList && (
                <div role="status" className="px-3 py-2 rounded-[9px] text-[12px] bg-wb-accent-soft border-[0.5px] border-wb-accent-border text-wb-text shrink-0">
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
                        <span>{active.pluginId}/{active.deviceId}</span>
                      )}
                      {active.durationMs !== undefined && (
                        <span className="wb-tabular">{(active.durationMs / 1000).toFixed(1)}s</span>
                      )}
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
                        disabled={Boolean(deletingIds[active.id])}
                        onClick={() => setPendingDelete({ kind: "single", item: active })}
                      >
                        <Trash2 size={12} />
                        <span className="hidden xl:inline">{t("reports.delete", "Delete")}</span>
                      </button>
                    </MacTooltip>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <MacSegmentedControl<DetailTab>
                    value={detailTab}
                    onValueChange={setDetailTab}
                    ariaLabel={t("reports.detailTabs", "Report detail view")}
                    style={{ minWidth: 0 }}
                    options={[
                      { value: "overview", label: t("reports.tabOverview", "Overview") },
                      ...(detail?.digest ? [{ value: "digest" as const, label: t("reports.digest", "Digest") }] : []),
                      { value: "timeline", label: <span className="wb-tabular">{t("reports.tabTimeline", "Timeline")} ({events.length})</span> },
                      { value: "artifacts", label: <span className="wb-tabular">{t("reports.tabArtifacts", "Artifacts")} ({detailArtifacts.length})</span> },
                    ]}
                  />
                </div>
              </div>

              {detailLoading ? (
                <div className="wb-card p-6 text-[12px] text-wb-muted">{t("common.loading", "Loading...")}</div>
              ) : detailTab === "overview" ? (
                <>
                  {!detailHtmlUrl && detailVideoUrl && (
                    <div className="wb-card p-3 shrink-0">
                      <div className="text-[11.5px] font-medium text-wb-muted mb-2 flex items-center gap-1.5">
                        <Film size={13} />
                        <span>{t("reports.recording", "Recording")}</span>
                      </div>
                      {activeOutcome === "running" ? (
                        <div className="w-full min-h-[200px] rounded-xl bg-wb-subtle border-[0.5px] border-wb-sep flex flex-col items-center justify-center gap-2 p-6 text-center">
                          <Loader2 size={18} className="text-wb-accent-text wb-spin" />
                          <div className="text-[13px] font-medium text-wb-text">
                            {t("reports.recordingInProgress", "Recording in progress…")}
                          </div>
                          <div className="text-[11.5px] text-wb-muted">
                            {t("reports.recordingInProgressHint", "The video file will be playable once the run finishes.")}
                          </div>
                        </div>
                      ) : isVideoFailed ? (
                        <div className="w-full min-h-[200px] rounded-xl bg-wb-subtle border-[0.5px] border-wb-sep flex flex-col items-center justify-center gap-2 p-6 text-center">
                          <Film size={18} className="text-wb-faint" />
                          <div className="text-[12.5px] text-wb-muted">
                            {t("reports.recordingUnavailable", "Recording unavailable or incomplete.")}
                          </div>
                        </div>
                      ) : (
                        <video
                          key={detailVideoUrl}
                          src={detailVideoUrl}
                          controls
                          preload="metadata"
                          onError={() => setVideoFailedUrl(detailVideoUrl)}
                          className="w-full h-auto max-h-[360px] object-contain rounded-xl bg-black"
                        />
                      )}
                    </div>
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
              ) : detailTab === "digest" ? (
                <div className="wb-card p-4 shrink-0">
                  <div className="text-[11.5px] font-medium text-wb-muted mb-2">
                    {t("reports.digest", "Summary Digest")}
                  </div>
                  <pre className="m-0 text-[11.5px] leading-relaxed wb-mono whitespace-pre-wrap break-words text-wb-text">
                    {detail?.digest || t("common.none", "None")}
                  </pre>
                </div>
              ) : detailTab === "timeline" ? (
                <div className="wb-card divide-y divide-wb-sep">
                  {events.length === 0 ? (
                    <div className="p-6 text-[12px] text-wb-muted text-center">
                      {t("reports.noEvents", "No timeline events recorded.")}
                    </div>
                  ) : (
                    events.map((ev, idx) => {
                      const evType = String(ev.type ?? ev.kind ?? "event");
                      const msg = String(ev.summary ?? ev.why ?? ev.action ?? ev.message ?? "");
                      const stageIdx = ev.stage_index ?? ev.stageIndex;
                      const ok = typeof ev.ok === "boolean" ? ev.ok : undefined;
                      return (
                        <div key={idx} className="px-4 py-2.5 flex items-start gap-3 text-[12px]">
                          <span className="wb-badge is-neutral wb-mono shrink-0">{evType}</span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              {stageIdx !== undefined && (
                                <span className="wb-mono text-[11px] text-wb-muted">S{String(stageIdx)}</span>
                              )}
                              {ok !== undefined && (
                                <span className={`wb-badge ${ok ? "is-green" : "is-red"}`}>
                                  {ok ? t("reports.timelineOk", "Pass") : t("reports.timelineFail", "Fail")}
                                </span>
                              )}
                              {msg && <span className="text-wb-text break-words">{msg}</span>}
                            </div>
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
                        {imageArtifacts.map((rel) => {
                          const url = artifactUrl(activeRunId, rel);
                          return (
                            <a
                              key={rel}
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="group rounded-xl overflow-hidden border-[0.5px] border-wb-sep bg-wb-canvas block"
                            >
                              <img src={url} alt={rel} loading="lazy" className="w-full h-32 object-cover" />
                              <div className="px-2 py-1 text-[10.5px] wb-mono truncate text-wb-muted group-hover:text-wb-text">
                                {rel}
                              </div>
                            </a>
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
            </>
          )}
        </section>
      </div>

      <MacDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => { if (!open && !confirmBusy) setPendingDelete(null); }}
        title={pendingDelete?.kind === "batch" ? t("reports.confirmBatchDelete", "Delete Selected Reports") : t("reports.confirmDelete", "Delete Report")}
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        disableDismiss={confirmBusy}
      >
        {pendingDelete && (
          <div className="p-4 flex flex-col gap-3.5">
            <div className="text-[12.5px] leading-relaxed text-wb-muted">
              {pendingDelete.kind === "single"
                ? t("reports.deleteConfirmBody", "Permanently delete \"{{title}}\" and all its recordings and evidence files?", {
                    title: formatReportTitle(pendingDelete.item, detail).title,
                  })
                : t("reports.deleteBatchConfirmBody", "Permanently delete {{count}} selected reports and all their files?", {
                    count: pendingDelete.items.length,
                  })}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="wb-pill-btn" disabled={confirmBusy} onClick={() => setPendingDelete(null)}>
                {t("common.cancel", "Cancel")}
              </button>
              <button
                type="button"
                className="wb-pill-btn !bg-wb-red !text-white !border-transparent"
                disabled={confirmBusy}
                onClick={() => void handleConfirmDelete()}
              >
                {confirmBusy ? t("common.deleting", "Deleting...") : t("reports.delete", "Delete")}
              </button>
            </div>
          </div>
        )}
      </MacDialog>
    </div>
  );
}
