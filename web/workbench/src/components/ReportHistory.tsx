import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacDialog, MacSegmentedControl } from "./ui/MacPrimitives.tsx";
import { ReportDetailViewer } from "./ReportDetailViewer.tsx";
import { ReportHistorySidebar } from "./ReportHistorySidebar.tsx";
import {
  beginReportDetailRequest,
  createReportDetailState,
  formatReportTitle,
  nextSelectedRunIdAfterDelete,
  pickGoalText,
  pruneDeletedSelection,
  pruneSelectionToExisting,
  resolveBatchDeleteOutcome,
  resolveOutcome,
  resolveReportDetailFailure,
  resolveReportDetailSuccess,
  selectDetailForActiveRun,
  type DetailTab,
  type OutcomeKey,
  type PendingDeleteTarget,
  type PlatformFilter,
  type ReportDetailPayload,
  type ReportListItem,
  type StatusFilter,
} from "./reportHistoryState.ts";

export function ReportHistory({ initialReportId }: { readonly initialReportId?: string }) {
  const { t } = useTranslation();
  const { addToast, language, resolvedTheme } = useWorkbenchStore();
  const [reports, setReports] = useState<ReportListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>("all");
  const [selectedRunId, setSelectedRunId] = useState(initialReportId ?? "");
  const [detailState, setDetailState] = useState(createReportDetailState);
  const detailSeqRef = useRef(0);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null);

  useEffect(() => {
    if (initialReportId) setSelectedRunId(initialReportId);
  }, [initialReportId]);

  const outcomeLabel = useCallback(
    (key: OutcomeKey): string => {
      if (key === "pass") return t("reports.filterPass", "Pass");
      if (key === "fail") return t("reports.filterFail", "Fail");
      if (key === "running") return t("reports.statusRunning", "Running");
      if (key === "interrupted") return t("reports.statusInterrupted", "Interrupted");
      return t("reports.filterInconclusive", "Inconclusive");
    },
    [t],
  );

  const platformLabel = useCallback(
    (raw?: string): string => {
      const key = String(raw ?? "").trim().toLowerCase();
      if (key === "android") return t("devices.platformAndroid", "Android");
      if (key === "ios") return t("devices.platformIos", "iOS");
      if (key === "web") return t("reports.platformWeb", "Web");
      if (key === "desktop" || key === "vnc" || key === "linux" || key === "macos") {
        return t("devices.platformDesktop", "Desktop");
      }
      return raw ?? "";
    },
    [t],
  );

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const rawItems = (await coreApi.listReports()) as ReportListItem[];
      const items = rawItems.map((r) => ({ ...r, id: r.id || r.runId || "" }));
      setReports(items);
      setSelectedIds((prev) => pruneSelectionToExisting(prev, items));
      setSelectedRunId((prev) => {
        if (prev) return prev;
        return items[0] ? items[0].runId || items[0].id : "";
      });
    } catch (err) {
      addToast(
        "error",
        err instanceof Error ? err.message : t("reports.loadFailed", "Failed to load reports"),
      );
    } finally {
      setLoading(false);
    }
  }, [addToast, t]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  useEffect(() => {
    const seq = ++detailSeqRef.current;
    setDetailState((prev) => beginReportDetailRequest(prev, selectedRunId, seq));
    if (!selectedRunId) return;

    const controller = new AbortController();
    const targetRunId = selectedRunId;
    fetch(`/api/v1/reports/${encodeURIComponent(targetRunId)}`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as ReportDetailPayload;
      })
      .then((payload) => {
        if (controller.signal.aborted || seq !== detailSeqRef.current) return;
        setDetailState((prev) => resolveReportDetailSuccess(prev, seq, targetRunId, payload));
      })
      .catch((err) => {
        if (controller.signal.aborted || seq !== detailSeqRef.current) return;
        const msg = err instanceof Error ? err.message : t("reports.loadFailed", "Failed to load reports");
        setDetailState((prev) => resolveReportDetailFailure(prev, seq, targetRunId, msg));
      });

    return () => {
      controller.abort();
    };
  }, [selectedRunId, t]);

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
      const haystack =
        `${i.title ?? ""} ${i.id ?? ""} ${i.runId ?? ""} ${i.pluginId ?? ""} ${i.deviceId ?? ""}`.toLowerCase();
      return statusOk && platOk && (!q || haystack.includes(q));
    });
  }, [reports, query, statusFilter, platformFilter]);

  const selectedDetail = selectDetailForActiveRun(detailState.detail, selectedRunId);
  const activeFromList = reports.find((r) => (r.runId || r.id) === selectedRunId) ?? null;
  const activeOutsideList = Boolean(
    !loading && selectedRunId && !activeFromList && selectedDetail?.runId === selectedRunId,
  );
  const active: ReportListItem | null = useMemo(() => {
    if (activeFromList) return activeFromList;
    if (selectedRunId && selectedDetail) {
      const sum = selectedDetail.summary ?? {};
      const card = selectedDetail.runCard ?? {};
      const rawOutcome =
        typeof sum.outcome === "string"
          ? sum.outcome
          : typeof card.outcome === "string"
            ? card.outcome
            : null;
      const rawStatus =
        typeof sum.status === "string"
          ? sum.status
          : typeof card.status === "string"
            ? card.status
            : "unknown";
      const goalTitle =
        pickGoalText(selectedDetail.summary) ||
        pickGoalText(selectedDetail.runCard) ||
        selectedRunId;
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
        hasVideo: selectedDetail.hasVideo,
        videoUrl: selectedDetail.videoUrl ?? undefined,
      };
    }
    return filtered[0] ?? null;
  }, [activeFromList, selectedRunId, selectedDetail, filtered]);

  const activeRunId = active ? active.runId || active.id : "";
  const activeDetail = selectDetailForActiveRun(detailState.detail, activeRunId);
  const activeOutcome = active ? resolveOutcome(active) : "inconclusive";
  const isDetailLoading = Boolean(
    selectedRunId && (detailState.loading || detailState.activeRunId !== selectedRunId),
  );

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

  const handleToggleSelectAll = useCallback(() => {
    setSelectedIds(allSelected ? new Set() : new Set(filtered.map((r) => r.id)));
  }, [allSelected, filtered]);

  const handleToggleSelectOne = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleConfirmDelete = async () => {
    if (!pendingDelete || confirmBusy) return;
    const target = pendingDelete;
    if (target.kind === "single") {
      const item = target.item;
      const id = item.runId || item.id;
      setDeletingIds((prev) => ({ ...prev, [item.id]: true }));
      try {
        await coreApi.deleteReport(id);
        const deletedIds = [item.id, id];
        setSelectedIds((prev) => pruneDeletedSelection(prev, deletedIds));
        setSelectedRunId((prev) => nextSelectedRunIdAfterDelete(prev, deletedIds));
        await loadReports();
        addToast("info", t("reports.deleted", "Report deleted"));
      } catch (e) {
        addToast(
          "error",
          e instanceof Error ? e.message : t("reports.deleteFailed", "Failed to delete report"),
        );
      } finally {
        setDeletingIds((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      }
    } else {
      setBatchDeleting(true);
      try {
        const results = await Promise.allSettled(
          target.items.map((item) => coreApi.deleteReport(item.runId || item.id)),
        );
        const { deletedIds, succeededCount, failedCount } = resolveBatchDeleteOutcome(
          target.items,
          results,
        );
        setSelectedIds((prev) => pruneDeletedSelection(prev, deletedIds));
        setSelectedRunId((prev) => nextSelectedRunIdAfterDelete(prev, deletedIds));
        await loadReports();
        if (failedCount === 0) {
          addToast(
            "info",
            t("reports.deletedBatch", {
              count: succeededCount,
              defaultValue: `Deleted ${succeededCount} reports`,
            }),
          );
        } else {
          addToast(
            "error",
            t("reports.deleteBatchPartial", { succeeded: succeededCount, failed: failedCount }),
          );
        }
      } finally {
        setBatchDeleting(false);
      }
    }
    setPendingDelete(null);
  };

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
        <ReportHistorySidebar
          query={query}
          onQueryChange={setQuery}
          platformFilter={platformFilter}
          onPlatformFilterChange={setPlatformFilter}
          filtered={filtered}
          loading={loading}
          activeRunId={activeRunId}
          activeDetail={activeDetail}
          selectedIds={selectedIds}
          selectedItemsCount={selectedItems.length}
          allSelected={allSelected}
          batchDeleting={batchDeleting}
          outcomeLabel={outcomeLabel}
          platformLabel={platformLabel}
          onToggleSelectAll={handleToggleSelectAll}
          onToggleSelectOne={handleToggleSelectOne}
          onRequestBatchDelete={() => setPendingDelete({ kind: "batch", items: selectedItems })}
          onSelectRun={setSelectedRunId}
        />
        <ReportDetailViewer
          active={active}
          activeRunId={activeRunId}
          activeOutcome={activeOutcome}
          activeOutsideList={activeOutsideList}
          detail={activeDetail}
          detailLoading={isDetailLoading}
          detailTab={detailTab}
          onDetailTabChange={setDetailTab}
          language={language}
          resolvedTheme={resolvedTheme}
          deleting={Boolean(active && deletingIds[active.id])}
          outcomeLabel={outcomeLabel}
          onRequestDelete={(item) => setPendingDelete({ kind: "single", item })}
        />
      </div>

      <MacDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !confirmBusy) setPendingDelete(null);
        }}
        title={
          pendingDelete?.kind === "batch"
            ? t("reports.confirmBatchDelete", "Delete Selected Reports")
            : t("reports.confirmDelete", "Delete Report")
        }
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        disableDismiss={confirmBusy}
      >
        {pendingDelete && (
          <div className="p-4 flex flex-col gap-3.5">
            <div className="text-[12.5px] leading-relaxed text-wb-muted">
              {pendingDelete.kind === "single"
                ? t(
                    "reports.deleteConfirmBody",
                    'Permanently delete "{{title}}" and all its recordings and evidence files?',
                    {
                      title: formatReportTitle(
                        pendingDelete.item,
                        selectDetailForActiveRun(
                          detailState.detail,
                          pendingDelete.item.runId || pendingDelete.item.id,
                        ),
                      ).title,
                    },
                  )
                : t(
                    "reports.deleteBatchConfirmBody",
                    "Permanently delete {{count}} selected reports and all their files?",
                    { count: pendingDelete.items.length },
                  )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="wb-pill-btn"
                disabled={confirmBusy}
                onClick={() => setPendingDelete(null)}
              >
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
