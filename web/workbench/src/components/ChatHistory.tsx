import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, MessageSquare, Play, Search, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ReadOnlyThreadReplay } from "../chat/index.ts";
import { ApiError, coreApi } from "../store/apiClient.ts";
import type { ChatSessionStateDTO, ChatSessionSummaryDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import { MacDialog, MacTooltip } from "./ui/MacPrimitives.tsx";
import { formatRelativeTime, formatSessionTitle, formatShortDeviceId, getPlatformBadge } from "./SessionDrawerPopover.tsx";

type PlatformFilter = "all" | "android" | "web" | "desktop";
const HISTORY_PAGE_SIZE = 200;
const FILTERS: ReadonlyArray<{ readonly id: PlatformFilter; readonly labelKey: string; readonly fallback: string }> = [
  { id: "all", labelKey: "common.all", fallback: "All" },
  { id: "android", labelKey: "devices.platformAndroid", fallback: "Android" },
  { id: "web", labelKey: "devices.platformWeb", fallback: "Web" },
  { id: "desktop", labelKey: "devices.platformDesktop", fallback: "Desktop" },
];

const OUTCOME_DOT = {
  pass: { cls: "bg-wb-green", key: "chat.verdictPass" },
  fail: { cls: "bg-wb-red", key: "chat.verdictFail" },
  inconclusive: { cls: "bg-wb-orange", key: "chat.verdictInconclusive" },
} as const;

function downloadMd(markdown: string, title: string, sessionId: string) {
  if (typeof document === "undefined" || typeof Blob === "undefined") return;
  const safe = (title || sessionId.slice(0, 8) || "anyscreendive-chat").replace(/[/\\:*?"<>|]+/g, "_").slice(0, 64);
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `${safe}.md` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function formatSessionMarkdown(meta: ChatSessionSummaryDTO, state: ChatSessionStateDTO, fallbackTitle: string): string {
  const lines = [`# ${formatSessionTitle(meta.title, meta.sessionId, fallbackTitle)}`, ""];
  for (const m of state.messages) {
    lines.push(`## ${m.role.toUpperCase()}`, "", m.text ?? "", "");
  }
  return lines.join("\n");
}

export function ChatHistory({ initialSessionId }: { readonly initialSessionId?: string }) {
  const { t } = useTranslation();
  const { resolvedTheme, navigate, addToast } = useWorkbenchStore();
  const [sessions, setSessions] = useState<ChatSessionSummaryDTO[]>([]);
  const [totalSessions, setTotalSessions] = useState(0);
  const [hasMoreSessions, setHasMoreSessions] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>("all");
  const [selectedId, setSelectedId] = useState(() => initialSessionId ?? "");
  const [detail, setDetail] = useState<{
    readonly meta: ChatSessionSummaryDTO;
    readonly state: ChatSessionStateDTO;
    readonly rawMessages: readonly Record<string, unknown>[];
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailNonce, setDetailNonce] = useState(0);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [busyDelete, setBusyDelete] = useState(false);

  const listReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  useEffect(() => {
    if (initialSessionId) setSelectedId(initialSessionId);
  }, [initialSessionId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const reqId = ++listReqRef.current;
    setListLoading(true);
    setLoadingMore(false);
    void coreApi
      .listSessionsPage({
        platform: platformFilter === "all" ? undefined : platformFilter,
        q: debouncedQuery || undefined,
        limit: HISTORY_PAGE_SIZE,
        offset: 0,
      })
      .then((page) => {
        if (reqId !== listReqRef.current) return;
        setSessions(page.sessions);
        setTotalSessions(page.total);
        setHasMoreSessions(page.hasMore);
        setSelectedId((prev) => prev || page.sessions[0]?.sessionId || "");
      })
      .catch((e) => {
        if (reqId === listReqRef.current) addToast("error", e instanceof Error ? e.message : t("chat.historyLoadFailed"));
      })
      .finally(() => {
        if (reqId === listReqRef.current) setListLoading(false);
      });
  }, [platformFilter, debouncedQuery, addToast, t]);

  const loadMoreSessions = useCallback(() => {
    if (loadingMore || !hasMoreSessions) return;
    const reqId = listReqRef.current;
    setLoadingMore(true);
    void coreApi
      .listSessionsPage({
        platform: platformFilter === "all" ? undefined : platformFilter,
        q: debouncedQuery || undefined,
        limit: HISTORY_PAGE_SIZE,
        offset: sessionsRef.current.length,
      })
      .then((page) => {
        if (reqId !== listReqRef.current) return;
        setSessions((prev) => {
          const seen = new Set(prev.map((s) => s.sessionId));
          const merged = [...prev];
          for (const item of page.sessions) {
            if (seen.has(item.sessionId)) continue;
            seen.add(item.sessionId);
            merged.push(item);
          }
          return merged;
        });
        setTotalSessions(page.total);
        setHasMoreSessions(page.hasMore);
      })
      .catch((e) => {
        if (reqId === listReqRef.current) addToast("error", e instanceof Error ? e.message : t("chat.historyLoadFailed"));
      })
      .finally(() => {
        if (reqId === listReqRef.current) setLoadingMore(false);
      });
  }, [loadingMore, hasMoreSessions, platformFilter, debouncedQuery, addToast, t]);

  useEffect(() => {
    setConfirmDeleteOpen(false);
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const reqId = ++detailReqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    void coreApi
      .getSession(selectedId)
      .then((res) => {
        if (reqId !== detailReqRef.current) return;
        setDetail(res);
      })
      .catch((e) => {
        if (reqId !== detailReqRef.current) return;
        if (e instanceof ApiError && e.status === 404) {
          const remaining = sessionsRef.current.filter((s) => s.sessionId !== selectedId);
          setSessions(remaining);
          setTotalSessions((prev) => Math.max(0, prev - 1));
          const nextId = remaining[0]?.sessionId ?? "";
          setSelectedId(nextId);
          setDetail(null);
          setDetailError(null);
          setDetailLoading(false);
          if (nextId) navigate({ page: "history", sessionId: nextId });
          return;
        }
        setDetail(null);
        setDetailError(e instanceof Error ? e.message : t("chat.historyLoadFailed"));
      })
      .finally(() => {
        if (reqId === detailReqRef.current) setDetailLoading(false);
      });
  }, [selectedId, detailNonce, t, navigate]);

  const activeMeta = useMemo(
    () => (detail?.meta?.sessionId === selectedId ? detail.meta : sessions.find((s) => s.sessionId === selectedId) ?? null),
    [detail, sessions, selectedId],
  );

  const visibleSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) =>
      (platformFilter === "all" || (s.platform ?? "").toLowerCase() === platformFilter) &&
      (!q || `${s.title} ${s.sessionId} ${s.pluginId ?? ""} ${s.deviceId ?? ""} ${s.platform ?? ""}`.toLowerCase().includes(q)),
    );
  }, [sessions, platformFilter, query]);

  const handleExport = useCallback(() => {
    if (!detail) return;
    const displayTitle = formatSessionTitle(detail.meta.title, detail.meta.sessionId, t("chat.newSession", "New session"));
    downloadMd(formatSessionMarkdown(detail.meta, detail.state, displayTitle), displayTitle, detail.meta.sessionId);
    addToast("success", t("chat.historyExported", "Exported Markdown"));
  }, [detail, addToast, t]);

  const handleConfirmDelete = async () => {
    if (!activeMeta || busyDelete) return;
    setBusyDelete(true);
    try {
      await coreApi.deleteSession(activeMeta.sessionId);
      const remaining = sessions.filter((s) => s.sessionId !== activeMeta.sessionId);
      const nextId = remaining[0]?.sessionId ?? "";
      setConfirmDeleteOpen(false);
      setSessions(remaining);
      setTotalSessions((prev) => Math.max(0, prev - 1));
      setSelectedId(nextId);
      navigate(nextId ? { page: "history", sessionId: nextId } : { page: "history" });
      addToast("info", t("chat.historyDeleted", "Session deleted"));
    } catch (e) {
      addToast("error", e instanceof Error ? e.message : t("chat.historyLoadFailed"));
    } finally {
      setBusyDelete(false);
    }
  };

  const tr = (key: string, optionsOrDefault: string | Record<string, unknown>) =>
    typeof optionsOrDefault === "string" ? t(key, optionsOrDefault) : t(key, optionsOrDefault);

  const activeTitle = activeMeta
    ? formatSessionTitle(activeMeta.title, activeMeta.sessionId, t("chat.newSession", "New session"))
    : "";
  const activePlatformBadge = activeMeta?.platform ? getPlatformBadge(activeMeta.platform, (k, fb) => t(k, fb)) : null;
  const activeShortDeviceId = activeMeta?.deviceId ? formatShortDeviceId(activeMeta.deviceId) : "";

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden bg-wb-canvas">
      <aside className="w-[256px] xl:w-[300px] shrink-0 flex flex-col min-h-0 border-r-[0.5px] border-wb-sep bg-wb-sidebar" aria-label={t("chat.historyTitle")}>
        <div className="px-3.5 pt-3 pb-2.5 flex flex-col gap-2 border-b-[0.5px] border-wb-sep bg-wb-bar shrink-0">
          <div className="flex items-center justify-between gap-2">
            <h1 className="m-0 text-[14px] font-semibold tracking-[-0.015em] text-wb-text">{t("chat.historyTitle")}</h1>
            {(!listLoading || sessions.length > 0) && (
              <span className="text-[11px] font-medium wb-tabular px-1.5 py-px rounded-full text-wb-muted bg-wb-subtle" title={t("chat.historyShowing", { count: sessions.length, total: totalSessions, defaultValue: `Showing ${sessions.length} of ${totalSessions}` })}>
                {totalSessions}
              </span>
            )}
          </div>
          <div className="relative">
            <Search size={12.5} className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint" />
            <input className="wb-input !pl-7 !pr-7" placeholder={t("chat.historySearch")} value={query} onChange={(e) => setQuery(e.target.value)} />
            {query && (
              <button type="button" className="appearance-none border-0 bg-transparent p-0.5 text-wb-faint hover:text-wb-text absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer" aria-label={t("common.close")} onClick={() => setQuery("")}>
                <X size={12} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 flex-wrap">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setPlatformFilter(f.id)}
                className={`appearance-none border-0 px-2 py-[3px] rounded-full text-[11px] font-medium cursor-pointer transition-colors active:scale-[0.97] ${
                  platformFilter === f.id ? "bg-wb-accent text-white" : "bg-wb-subtle text-wb-muted hover:bg-wb-hover hover:text-wb-text"
                }`}
              >
                {t(f.labelKey, f.fallback)}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto wb-scroll-hidden p-2 flex flex-col gap-1">
          {listLoading && visibleSessions.length === 0 ? (
            <div className="flex flex-col gap-1.5 p-1" aria-busy="true" aria-label={t("common.loading")}>
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="flex flex-col gap-2 px-2.5 py-2.5 rounded-[9px] bg-wb-subtle/55 animate-pulse">
                  <div className="flex items-center justify-between gap-3">
                    <span className="h-3 rounded bg-wb-sep w-[68%]" />
                    <span className="h-2.5 rounded bg-wb-sep/70 w-7 shrink-0" />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="h-2.5 rounded-full bg-wb-sep/80 w-11" />
                    <span className="h-2.5 rounded bg-wb-sep/60 w-20" />
                  </div>
                </div>
              ))}
            </div>
          ) : visibleSessions.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-wb-muted">{t("chat.historyEmpty")}</div>
          ) : (
            <>
              {visibleSessions.map((item) => {
                const active = item.sessionId === selectedId;
                const resolvedOutcome = item.lastOutcome ?? item.lastRunOutcome ?? null;
                const outcome = resolvedOutcome ? OUTCOME_DOT[resolvedOutcome] : null;
                const isRunning = Boolean(item.isRunning || item.status === "running");
                const pm = item.platform ? getPlatformBadge(item.platform, (k, fb) => t(k, fb)) : null;
                const shortDevId = formatShortDeviceId(item.deviceId);
                return (
                  <button
                    key={item.sessionId}
                    type="button"
                    className={`appearance-none w-full text-left flex flex-col gap-1 px-2.5 py-2 rounded-[9px] border-[0.5px] cursor-pointer transition-colors active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-wb-accent focus-visible:outline-offset-1 ${
                      active ? "bg-wb-accent-soft border-wb-accent/30" : "bg-transparent border-transparent hover:bg-wb-hover"
                    }`}
                    onClick={() => {
                      setSelectedId(item.sessionId);
                      navigate({ page: "history", sessionId: item.sessionId });
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isRunning && <span className="w-[7px] h-[7px] rounded-full bg-wb-accent shrink-0" />}
                      <span className="text-[12.5px] font-medium text-wb-text truncate flex-1 min-w-0">
                        {formatSessionTitle(item.title, item.sessionId, t("chat.newSession", "New session"))}
                      </span>
                      <span className="text-[10.5px] text-wb-faint wb-tabular shrink-0">{formatRelativeTime(item.updatedAt, tr)}</span>
                    </div>
                    <div className="flex items-center gap-1.5 min-w-0 text-[10.5px] text-wb-muted wb-tabular">
                      {pm && <span className="wb-badge is-neutral !py-0 !px-1.5 !text-[10px] shrink-0">{pm.label}</span>}
                      {item.messageCount !== undefined && <span className="shrink-0">{t("sessions.messageCount", { count: item.messageCount })}</span>}
                      {shortDevId && (
                        <span className="wb-mono text-wb-faint truncate" title={`${item.pluginId ?? ""}/${item.deviceId ?? ""}`}>
                          {shortDevId}
                        </span>
                      )}
                      {outcome && <span className={`ml-auto w-1.5 h-1.5 rounded-full shrink-0 ${outcome.cls}`} title={t(outcome.key)} />}
                    </div>
                  </button>
                );
              })}
              {hasMoreSessions && (
                <button
                  type="button"
                  className="wb-pill-btn is-compact w-full mt-1 justify-center active:scale-[0.98]"
                  disabled={loadingMore}
                  onClick={loadMoreSessions}
                >
                  {loadingMore ? t("common.loading") : t("chat.historyLoadMore", "Load more")}
                </button>
              )}
            </>
          )}
        </div>
      </aside>

      <section className="flex-1 min-w-0 flex flex-col min-h-0 bg-wb-card" aria-label={t("chat.historyTitle")}>
        {!activeMeta ? (
          listLoading ? (
            <div className="flex-1 flex flex-col gap-4 p-8 max-w-[680px] w-full mx-auto justify-center" aria-busy="true">
              <div className="h-4 w-44 rounded bg-wb-subtle animate-pulse" />
              <div className="h-16 w-full rounded-[11px] bg-wb-subtle/60 animate-pulse" />
              <div className="h-24 w-[88%] rounded-[11px] bg-wb-subtle/45 animate-pulse" />
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 text-wb-muted p-8 select-none">
              <MessageSquare size={26} strokeWidth={1.5} className="text-wb-faint" />
              <span className="text-[13px]">{t("chat.historyEmpty")}</span>
            </div>
          )
        ) : (
          <>
            <header className="min-h-[48px] px-4 py-2 flex items-center gap-2 border-b-[0.5px] border-wb-sep bg-wb-bar shrink-0 min-w-0">
              <div className="flex-1 min-w-0 flex items-center gap-2">
                <h2 className="m-0 min-w-0 flex-1 text-[14px] font-semibold tracking-[-0.015em] text-wb-text truncate" title={activeTitle}>{activeTitle}</h2>
                {activeMeta.pluginId && activeMeta.deviceId && (
                  <span
                    className="wb-badge is-neutral wb-mono shrink-0 max-w-[220px] overflow-hidden"
                    title={`${activePlatformBadge?.label || activeMeta.pluginId} · ${activeMeta.deviceId}`}
                  >
                    <span className="min-w-0 truncate">
                      {activePlatformBadge?.label || activeMeta.pluginId} · {activeShortDeviceId}
                    </span>
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {activeMeta.pluginId && activeMeta.deviceId && (
                  <button
                    type="button"
                    className="wb-pill-btn is-compact is-primary"
                    onClick={() =>
                      navigate({
                        page: "device",
                        pluginId: activeMeta.pluginId!,
                        deviceId: activeMeta.deviceId!,
                        sessionId: activeMeta.sessionId,
                      })
                    }
                  >
                    <Play size={11} fill="currentColor" />
                    <span>{t("chat.historyContinue")}</span>
                  </button>
                )}
                <MacTooltip content={t("chat.historyExportMd")}>
                  <button type="button" className="wb-pill-btn is-icon-only" disabled={!detail} aria-label={t("chat.historyExportMd")} onClick={handleExport}>
                    <Download size={12} />
                  </button>
                </MacTooltip>
                <MacTooltip content={t("common.delete")}>
                  <button type="button" className="wb-pill-btn is-icon-only is-danger" aria-label={t("common.delete")} onClick={() => setConfirmDeleteOpen(true)}>
                    <Trash2 size={12} />
                  </button>
                </MacTooltip>
              </div>
            </header>

            <div className="chat-root chat-scope flex-1 min-h-0 flex flex-col" data-theme={resolvedTheme}>
              {detailLoading ? (
                <div className="w-full h-full flex items-center justify-center gap-2 text-[12.5px] text-wb-muted">{t("common.loading")}</div>
              ) : detailError ? (
                <div className="w-full h-full flex flex-col items-center justify-center gap-2.5 p-6 text-center">
                  <span className="text-[12.5px] text-wb-red">{detailError}</span>
                  <button type="button" className="wb-pill-btn is-compact" onClick={() => setDetailNonce((n) => n + 1)}>{t("common.retry")}</button>
                </div>
              ) : detail ? (
                <ReadOnlyThreadReplay
                  sessionId={detail.meta.sessionId}
                  messages={detail.rawMessages}
                  platform={detail.meta.platform}
                  deviceLabel={
                    detail.meta.pluginId && detail.meta.deviceId
                      ? `${detail.meta.pluginId}/${detail.meta.deviceId}`
                      : undefined
                  }
                  onOpenReport={(runId) => navigate({ page: "reports", reportId: runId })}
                  className="w-full h-full"
                />
              ) : null}
            </div>
          </>
        )}
      </section>

      <MacDialog
        open={confirmDeleteOpen}
        onOpenChange={(open) => {
          if (!open && !busyDelete) setConfirmDeleteOpen(false);
        }}
        title={t("chat.historyDeleteTitle")}
        closeAriaLabel={t("common.close")}
        maxWidth={420}
        disableDismiss={busyDelete}
        footer={
          <>
            <button type="button" className="wb-pill-btn" disabled={busyDelete} onClick={() => setConfirmDeleteOpen(false)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="wb-pill-btn !bg-wb-red !text-white !border-transparent"
              disabled={busyDelete}
              onClick={() => void handleConfirmDelete()}
            >
              {busyDelete ? t("common.deleting") : t("common.delete")}
            </button>
          </>
        }
      >
        <p className="m-0 text-[12.5px] leading-relaxed text-wb-muted">
          {t("chat.historyDeleteConfirmBody", { title: activeTitle })}
        </p>
      </MacDialog>
    </div>
  );
}
