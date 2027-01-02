import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, ChevronUp, Copy, Search, Terminal, Trash2, WrapText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { copyTextSafely } from "../lib/clipboard.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { LogEntryDTO } from "../store/types.ts";

const LEVEL_COLORS: Record<LogEntryDTO["level"], string> = {
  success: "var(--wb-green-text)",
  warning: "var(--wb-orange-text)",
  error: "var(--wb-red-text)",
  info: "var(--wb-text-primary)",
};

type LogFilterLevel = "all" | "error" | "warning" | "info";

function formatLogTime(ts: string): string {
  const trimmed = ts.trim();
  if (/^\d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  return trimmed.length >= 19 ? trimmed.slice(11, 19) : trimmed;
}

export interface LogDrawerProps {
  readonly standalone?: boolean;
  readonly embedded?: boolean;
  readonly onCopyAll?: (text: string) => boolean | Promise<boolean>;
  readonly headerExtra?: ReactNode;
}

export function LogDrawer({
  standalone = false,
  embedded = false,
  onCopyAll,
  headerExtra,
}: LogDrawerProps = {}) {
  const { t } = useTranslation();
  const logs = useWorkbenchStore((s) => s.logs);
  const drawerOpen = useWorkbenchStore((s) => s.logDrawerOpen);
  const { toggleLogDrawer, clearLogs, fetchRecentLogs, addToast, navigate } = useWorkbenchStore();
  const isExpandedView = standalone || embedded;
  const open = isExpandedView || drawerOpen;

  const [levelFilter, setLevelFilter] = useState<LogFilterLevel>("all");
  const [search, setSearch] = useState("");
  const [wrapLines, setWrapLines] = useState(true);
  const stickToBottomRef = useRef(true);
  const didInitialFetchRef = useRef(false);

  useEffect(() => {
    if (didInitialFetchRef.current) return;
    didInitialFetchRef.current = true;
    if (useWorkbenchStore.getState().logs.length === 0) void fetchRecentLogs(100);
  }, [fetchRecentLogs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((entry) => {
      if (levelFilter !== "all" && entry.level !== levelFilter) return false;
      if (q && !`${entry.category} ${entry.message} ${entry.ts}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logs, levelFilter, search]);

  const { errorCount, warningCount, lastError, lastWarning } = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    let latestErr: LogEntryDTO | null = null;
    let latestWarn: LogEntryDTO | null = null;
    for (const entry of logs) {
      if (entry.level === "error") {
        errors += 1;
        latestErr = entry;
      } else if (entry.level === "warning") {
        warnings += 1;
        latestWarn = entry;
      }
    }
    return { errorCount: errors, warningCount: warnings, lastError: latestErr, lastWarning: latestWarn };
  }, [logs]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 22,
    overscan: 8,
  });

  useEffect(() => {
    if (!open || !stickToBottomRef.current || filtered.length === 0) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      virtualizer.scrollToIndex(filtered.length - 1, { align: "end" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, filtered.length, virtualizer]);

  const lastLog = logs[logs.length - 1] ?? null;
  const collapsedSummary = !lastLog
    ? t("logs.summaryEmpty")
    : lastError
      ? `${lastError.category}: ${lastError.message}`
      : lastWarning
        ? `${lastWarning.category}: ${lastWarning.message}`
        : lastLog.level === "success"
          ? t("logs.summarySuccess")
          : `${lastLog.category}: ${lastLog.message}`;
  const summaryColorClass = lastError
    ? "text-wb-red-text font-medium"
    : lastWarning
      ? "text-wb-orange-text font-medium"
      : "text-wb-muted";

  const levelLabel = (lvl: LogFilterLevel): string => {
    if (lvl === "all") return t("logs.levelAll", t("common.all"));
    if (lvl === "error") return t("logs.levelError", "Error");
    if (lvl === "warning") return t("logs.levelWarn", "Warning");
    return t("logs.levelInfo", "Info");
  };

  const handleCopyAll = async () => {
    if (!filtered.length) return;
    const text = filtered.map((l) => `${formatLogTime(l.ts)} [${l.category}] ${l.message}`).join("\n");
    const ok = onCopyAll ? await onCopyAll(text) : await copyTextSafely(text);
    addToast(
      ok ? "info" : "error",
      ok ? t("common.copied") : t("common.copyFailed", "Copy failed — select text manually"),
    );
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  };

  return (
    <section
      className={`wb-log-drawer shrink-0 bg-wb-bar ${isExpandedView ? "flex-1 min-h-0 flex flex-col" : "border-t-[0.5px] border-wb-sep"}`}
      aria-label={t("logs.title")}
      style={{ backdropFilter: "var(--wb-glass-filter)", WebkitBackdropFilter: "var(--wb-glass-filter)" }}
    >
      {standalone && (
        <header className="wb-page-header">
          <button
            type="button"
            className="wb-pill-btn is-compact"
            onClick={() => navigate({ page: "devices" })}
            aria-label={t("logs.backToDevices", t("viewport.backToDevices"))}
          >
            <ArrowLeft size={12.5} />
            <span>{t("logs.backToDevices", t("viewport.backToDevices"))}</span>
          </button>
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="wb-page-title">{t("logs.title")}</h1>
            <span className="wb-badge is-neutral wb-tabular">{logs.length}</span>
            {errorCount > 0 && (
              <span className="wb-badge is-red wb-tabular">{t("logs.errorCount", { count: errorCount, defaultValue: `${errorCount} error` })}</span>
            )}
            {warningCount > 0 && (
              <span className="wb-badge is-orange wb-tabular">{t("logs.warningCount", { count: warningCount, defaultValue: `${warningCount} warning` })}</span>
            )}
          </div>
        </header>
      )}
      <div className="h-[30px] px-2.5 flex items-center gap-2">
        {!isExpandedView && (
          <button
            type="button"
            className="wb-pill-btn is-compact !border-0 !bg-transparent !shadow-none !px-1.5 !h-[22px] shrink-0"
            onClick={toggleLogDrawer}
            title={open ? t("logs.collapse") : t("logs.expand")}
            aria-expanded={open}
          >
            <ChevronUp size={12} className={`transition-transform ${open ? "rotate-180" : ""}`} />
            <Terminal size={12} />
            <span>{t("logs.title")}</span>
            {logs.length > 0 && <span className="wb-badge is-neutral wb-tabular !px-[5px] !py-0">{logs.length}</span>}
            {!open && errorCount > 0 && (
              <span className="wb-badge is-red wb-tabular !px-[5px] !py-0">
                {t("logs.errorCount", { count: errorCount, defaultValue: `${errorCount} error` })}
              </span>
            )}
            {!open && errorCount === 0 && warningCount > 0 && (
              <span className="wb-badge is-orange wb-tabular !px-[5px] !py-0">
                {t("logs.warningCount", { count: warningCount, defaultValue: `${warningCount} warning` })}
              </span>
            )}
          </button>
        )}
        {!open ? (
          <span className={`text-[11px] truncate inline-flex items-center gap-1.5 min-w-0 ${summaryColorClass}`}>
            {(lastError || lastWarning) && (
              <span
                className={`w-[5.5px] h-[5.5px] rounded-full shrink-0 ${lastError ? "bg-wb-red" : "bg-wb-orange"}`}
                aria-hidden="true"
              />
            )}
            <span className="truncate">{collapsedSummary}</span>
          </span>
        ) : (
          <>
            <div className="inline-flex items-center gap-0.5 shrink-0">
              {(["all", "error", "warning", "info"] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setLevelFilter(lvl)}
                  aria-pressed={levelFilter === lvl}
                  className={`appearance-none border-0 px-1.5 py-[1.5px] rounded-[5px] text-[10.5px] font-medium cursor-pointer transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-wb-accent focus-visible:outline-offset-1 ${
                    levelFilter === lvl
                      ? "bg-wb-accent-soft text-wb-accent-text"
                      : "bg-transparent text-wb-muted hover:bg-wb-hover hover:text-wb-text"
                  }`}
                >
                  {levelLabel(lvl)}
                </button>
              ))}
            </div>
            <div className="relative w-[160px] max-w-[30vw] shrink-0">
              <Search size={10.5} className="absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none text-wb-faint" />
              <input
                type="text"
                className="wb-input !h-[20px] !pl-6 !pr-2 !text-[10.5px]"
                placeholder={t("common.search")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="ml-auto flex items-center gap-1">
              {headerExtra}
              <button
                type="button"
                className={`wb-pill-btn is-icon-only !w-6 !h-[22px] !border-0 !shadow-none ${wrapLines ? "!bg-wb-accent-soft !text-wb-accent-text" : "!bg-transparent"}`}
                onClick={() => setWrapLines((v) => !v)}
                title={t("logs.wrapToggle", "Toggle line wrap")}
                aria-label={t("logs.wrapToggle", "Toggle line wrap")}
                aria-pressed={wrapLines}
              >
                <WrapText size={11.5} />
              </button>
              <button type="button" className="wb-pill-btn is-icon-only !w-6 !h-[22px] !border-0 !bg-transparent !shadow-none" disabled={!filtered.length} onClick={() => void handleCopyAll()} title={t("logs.copyAll")} aria-label={t("logs.copyAll")}>
                <Copy size={11.5} />
              </button>
              <button type="button" className="wb-pill-btn is-icon-only !w-6 !h-[22px] !border-0 !bg-transparent !shadow-none" disabled={!logs.length} onClick={clearLogs} title={t("logs.clear")} aria-label={t("logs.clear")}>
                <Trash2 size={11.5} />
              </button>
            </div>
          </>
        )}
      </div>
      {open && (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className={`wb-log-console wb-mono text-[11px] overflow-auto border-t-[0.5px] border-wb-sep bg-wb-input ${isExpandedView ? "flex-1 h-full" : "h-[158px]"}`}
        >
          {filtered.length === 0 ? (
            <div className="px-3.5 py-3 text-wb-faint">{t("logs.empty")}</div>
          ) : (
            <div className="relative w-full min-w-max" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((vRow) => {
                const e = filtered[vRow.index];
                if (!e) return null;
                return (
                  <div
                    key={e.id}
                    ref={virtualizer.measureElement}
                    data-index={vRow.index}
                    className="absolute top-0 left-0 w-full flex items-baseline gap-2 px-3.5 py-[2.5px] leading-[1.45]"
                    style={{ transform: `translateY(${vRow.start}px)`, background: vRow.index % 2 === 1 ? "var(--wb-surface-zebra)" : undefined }}
                  >
                    <span className="wb-tabular whitespace-nowrap shrink-0 text-wb-faint" title={e.ts}>{formatLogTime(e.ts)}</span>
                    <span className="font-medium whitespace-nowrap shrink-0 text-wb-muted">[{e.category}]</span>
                    <span className={wrapLines ? "break-words" : "whitespace-nowrap"} style={{ color: LEVEL_COLORS[e.level] }}>{e.message}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
