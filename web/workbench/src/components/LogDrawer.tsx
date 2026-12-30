import { useEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronUp, Copy, Terminal, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { LogEntryDTO } from "../store/types.ts";

const LEVEL_COLORS: Record<LogEntryDTO["level"], string> = {
  success: "var(--wb-green)",
  warning: "var(--wb-orange)",
  error: "var(--wb-red)",
  info: "var(--wb-text-primary)",
};

export function LogDrawer({ standalone = false }: { readonly standalone?: boolean }) {
  const { t } = useTranslation();
  const logs = useWorkbenchStore((s) => s.logs);
  const drawerOpen = useWorkbenchStore((s) => s.logDrawerOpen);
  const { toggleLogDrawer, clearLogs, fetchRecentLogs, addToast } = useWorkbenchStore();
  const open = standalone || drawerOpen;

  useEffect(() => {
    if (open && useWorkbenchStore.getState().logs.length === 0) void fetchRecentLogs(100);
  }, [open, fetchRecentLogs]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: logs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 22,
    overscan: 8,
  });
  useEffect(() => {
    if (open && logs.length > 0) virtualizer.scrollToIndex(logs.length - 1, { align: "end" });
  }, [open, logs.length, virtualizer]);

  const lastLog = logs[logs.length - 1] ?? null;
  const collapsedSummary = !lastLog
    ? t("logs.summaryEmpty")
    : lastLog.level === "error"
      ? t("logs.summaryError")
      : lastLog.level === "warning"
        ? t("logs.summaryWarning")
        : lastLog.level === "success"
          ? t("logs.summarySuccess")
          : t("logs.summaryDefault");
  const handleCopyAll = async () => {
    if (!logs.length) return;
    const text = logs.map((l) => `${l.ts} [${l.category}] ${l.message}`).join("\n");
    const ok = await navigator.clipboard.writeText(text).then(() => true, () => false);
    addToast(ok ? "info" : "error", ok ? t("common.copied") : t("common.copyFailed"));
  };

  return (
    <section
      className={`wb-log-drawer shrink-0 bg-wb-bar ${standalone ? "flex-1 min-h-0 flex flex-col" : "border-t-[0.5px] border-wb-sep"}`}
      aria-label={t("logs.title")}
      style={{ backdropFilter: "var(--wb-glass-filter)", WebkitBackdropFilter: "var(--wb-glass-filter)" }}
    >
      {!standalone && (
        <div className="h-[30px] px-2.5 flex items-center gap-2">
          <button
            type="button"
            className="wb-pill-btn is-compact !border-0 !bg-transparent !shadow-none !px-1.5 !h-[22px]"
            onClick={toggleLogDrawer}
            title={open ? t("logs.collapse") : t("logs.expand")}
          >
            <ChevronUp size={12} className={`transition-transform ${open ? "rotate-180" : ""}`} />
            <Terminal size={12} />
            <span>{t("logs.title")}</span>
            {logs.length > 0 && <span className="wb-badge is-neutral wb-tabular !px-[5px] !py-0">{logs.length}</span>}
          </button>
          {!open ? (
            <span className="text-[11px] text-wb-muted truncate">{collapsedSummary}</span>
          ) : lastLog ? (
            <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[11px] text-wb-muted">
              <span className="w-[5.5px] h-[5.5px] rounded-full shrink-0" style={{ background: LEVEL_COLORS[lastLog.level] }} />
              <span className="wb-mono truncate">[{lastLog.category}] {lastLog.message}</span>
            </div>
          ) : null}
          {open && (
            <div className="ml-auto flex items-center gap-1">
              <button type="button" className="wb-pill-btn is-icon-only !w-6 !h-[22px] !border-0 !bg-transparent !shadow-none" disabled={!logs.length} onClick={() => void handleCopyAll()} title={t("logs.copyAll")} aria-label={t("logs.copyAll")}>
                <Copy size={11.5} />
              </button>
              <button type="button" className="wb-pill-btn is-icon-only !w-6 !h-[22px] !border-0 !bg-transparent !shadow-none" disabled={!logs.length} onClick={clearLogs} title={t("logs.clear")} aria-label={t("logs.clear")}>
                <Trash2 size={11.5} />
              </button>
            </div>
          )}
        </div>
      )}
      {open && (
        <div ref={scrollRef} className={`wb-log-console wb-scroll-hidden wb-mono text-[11px] overflow-y-auto border-t-[0.5px] border-wb-sep bg-wb-input ${standalone ? "flex-1 h-full" : "h-[158px]"}`}>
          {logs.length === 0 ? (
            <div className="px-3.5 py-3 text-wb-faint">{t("logs.empty")}</div>
          ) : (
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((vRow) => {
                const e = logs[vRow.index];
                if (!e) return null;
                return (
                  <div
                    key={e.id}
                    ref={virtualizer.measureElement}
                    data-index={vRow.index}
                    className="absolute top-0 left-0 w-full flex items-baseline gap-2 px-3.5 py-[2.5px] leading-[1.45]"
                    style={{ transform: `translateY(${vRow.start}px)`, background: vRow.index % 2 === 1 ? "var(--wb-surface-zebra)" : undefined }}
                  >
                    <span className="wb-tabular w-[62px] shrink-0 text-wb-faint">{e.ts}</span>
                    <span className="font-medium shrink-0 text-wb-muted">[{e.category}]</span>
                    <span className="break-words" style={{ color: LEVEL_COLORS[e.level] }}>{e.message}</span>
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
