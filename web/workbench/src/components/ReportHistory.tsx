import { useEffect, useState } from "react";
import { ExternalLink, RefreshCw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type { ReportSummaryDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacSegmentedControl } from "./ui/MacPrimitives.tsx";

type VerdictFilter = "all" | "pass" | "fail" | "inconclusive";

function badgeClass(verdict: string): string {
  if (verdict === "pass") return "is-green";
  if (verdict === "fail") return "is-red";
  if (verdict === "inconclusive") return "is-orange";
  return "is-neutral";
}

export function ReportHistory({ initialReportId }: { readonly initialReportId?: string }) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const [reports, setReports] = useState<ReportSummaryDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<VerdictFilter>("all");
  const [selectedId, setSelectedId] = useState(initialReportId ?? "");

  const loadReports = async () => {
    setLoading(true);
    try {
      const items = await coreApi.listReports();
      setReports(items);
      setSelectedId((prev) => prev || items[0]?.id || "");
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("reports.loadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadReports();
  }, []);

  const visible = filter === "all" ? reports : reports.filter((r) => r.verdict === filter);
  const active = reports.find((r) => r.id === selectedId) ?? visible[0] ?? null;

  const handleDelete = async (report: ReportSummaryDTO) => {
    if (!window.confirm(t("reports.deleteConfirm", { title: report.title }))) return;
    try {
      await coreApi.deleteReport(report.id);
      setReports((prev) => prev.filter((r) => r.id !== report.id));
      addToast("success", t("reports.deleted"));
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("reports.deleteFailed"));
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
      <header className="h-[52px] px-5 flex items-center justify-between gap-3 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <div className="min-w-0">
          <h1 className="m-0 text-[15px] font-semibold">{t("reports.title")}</h1>
          <p className="m-0 text-[11.5px] text-wb-muted truncate">{t("reports.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <MacSegmentedControl<VerdictFilter>
            value={filter}
            onValueChange={setFilter}
            ariaLabel={t("reports.title")}
            options={[
              { value: "all", label: t("reports.filterAll") },
              { value: "pass", label: t("reports.filterPass") },
              { value: "fail", label: t("reports.filterFail") },
              { value: "inconclusive", label: t("reports.filterInconclusive") },
            ]}
          />
          <button type="button" className="wb-pill-btn is-icon-only" onClick={() => void loadReports()} aria-label={t("reports.refresh")}>
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 grid grid-cols-[320px_1fr] overflow-hidden">
        <div className="border-r-[0.5px] border-wb-sep overflow-y-auto bg-wb-card wb-scroll-hidden">
          {loading ? (
            <div className="p-4 text-[12px] text-wb-muted">{t("common.loading")}</div>
          ) : visible.length === 0 ? (
            <div className="p-6 text-[12px] text-wb-muted text-center">{t("reports.empty")}</div>
          ) : (
            visible.map((r) => (
              <div
                key={r.id}
                className={`px-3.5 py-2.5 border-b-[0.5px] border-wb-sep cursor-pointer transition ${
                  active?.id === r.id ? "bg-wb-accent-soft" : "hover:bg-wb-hover"
                }`}
                onClick={() => setSelectedId(r.id)}
              >
                <div className="flex items-center gap-2">
                  <span className={`wb-badge ${badgeClass(r.verdict)}`}>{r.verdict}</span>
                  <span className="text-[12.5px] font-medium truncate">{r.title}</span>
                </div>
                <div className="mt-1 text-[11px] text-wb-muted wb-tabular flex items-center gap-2">
                  {r.totalStages !== undefined && <span>{t("reports.stagesCount", { count: r.totalStages })}</span>}
                  {r.durationMs !== undefined && <span>· {(r.durationMs / 1000).toFixed(1)}s</span>}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-4 wb-scroll-hidden">
          {!active ? (
            <div className="my-auto text-center text-[12px] text-wb-muted">{t("reports.noPreview")}</div>
          ) : (
            <>
              <div className="wb-card p-4 flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`wb-badge ${badgeClass(active.verdict)}`}>{active.verdict}</span>
                    <h2 className="m-0 text-[15px] font-semibold truncate">{active.title}</h2>
                  </div>
                  <div className="mt-1.5 text-[11.5px] text-wb-muted wb-mono flex items-center gap-3 flex-wrap">
                    {active.pluginId && active.deviceId && (
                      <span>{t("reports.deviceLabel")}: {active.pluginId}/{active.deviceId}</span>
                    )}
                    {active.durationMs !== undefined && (
                      <span className="wb-tabular">{t("reports.durationLabel")}: {(active.durationMs / 1000).toFixed(1)}s</span>
                    )}
                    {active.createdAt && <span>{active.createdAt}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {active.htmlUrl && (
                    <button
                      type="button"
                      className="wb-pill-btn is-compact is-primary"
                      onClick={() => window.open(active.htmlUrl!, "_blank", "noopener,noreferrer")}
                    >
                      <ExternalLink size={12} />
                      <span>{t("reports.openHtml")}</span>
                    </button>
                  )}
                  <button type="button" className="wb-pill-btn is-compact is-danger" onClick={() => void handleDelete(active)}>
                    <Trash2 size={12} />
                    <span>{t("reports.delete")}</span>
                  </button>
                </div>
              </div>

              {active.videoUrl && (
                <div className="wb-card p-3">
                  <div className="text-[12px] font-medium text-wb-muted mb-2">{t("reports.recording")}</div>
                  <video src={active.videoUrl} controls className="w-full max-h-[420px] rounded-lg bg-black" />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
