import { useEffect, useState } from "react";
import { Download, RefreshCw, Search, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { coreApi } from "../store/apiClient.ts";
import type { ChatSessionStateDTO, ChatSessionSummaryDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";

function exportSessionMarkdown(meta: ChatSessionSummaryDTO, state: ChatSessionStateDTO) {
  const lines = [`# ${meta.title || meta.sessionId}`, ""];
  for (const m of state.messages) {
    lines.push(`## ${m.role.toUpperCase()}`, "", m.text ?? "", "");
  }
  const safe = (meta.title || meta.sessionId).replace(/[/\\:*?"<>|]+/g, "_").slice(0, 60);
  const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `${safe}.md` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}

export function ChatHistory({ initialSessionId }: { readonly initialSessionId?: string }) {
  const { t } = useTranslation();
  const { addToast, navigate } = useWorkbenchStore();
  const [sessions, setSessions] = useState<ChatSessionSummaryDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(initialSessionId ?? "");
  const [detail, setDetail] = useState<{ meta: ChatSessionSummaryDTO; state: ChatSessionStateDTO } | null>(null);

  const loadList = async (q?: string) => {
    setLoading(true);
    try {
      const items = await coreApi.listSessions({ q: q?.trim() || undefined });
      setSessions(items);
      setSelectedId((prev) => prev || items[0]?.sessionId || "");
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("chat.historyLoadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => void loadList(query), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    void coreApi
      .getSession(selectedId)
      .then((res) => setDetail(res))
      .catch(() => setDetail(null));
  }, [selectedId]);

  const handleDelete = async (sessionId: string) => {
    if (!window.confirm(t("chat.historyDeleteConfirm"))) return;
    try {
      await coreApi.deleteSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.sessionId !== sessionId));
      if (selectedId === sessionId) setSelectedId("");
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("chat.historyLoadFailed"));
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
      <header className="h-[52px] px-5 flex items-center justify-between gap-3 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <h1 className="m-0 text-[15px] font-semibold">{t("chat.historyTitle")}</h1>
        <div className="flex items-center gap-2">
          <div className="relative flex items-center">
            <Search size={13} className="absolute left-2.5 text-wb-faint pointer-events-none" />
            <input
              type="text"
              className="wb-input pl-8 h-[28px] w-[220px]"
              placeholder={t("chat.historySearch")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="button" className="wb-pill-btn is-icon-only" onClick={() => void loadList(query)} aria-label={t("common.refresh")}>
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 grid grid-cols-[300px_1fr] overflow-hidden">
        <div className="border-r-[0.5px] border-wb-sep overflow-y-auto bg-wb-card wb-scroll-hidden">
          {loading ? (
            <div className="p-4 text-[12px] text-wb-muted">{t("common.loading")}</div>
          ) : sessions.length === 0 ? (
            <div className="p-6 text-[12px] text-wb-muted text-center">{t("chat.historyEmpty")}</div>
          ) : (
            sessions.map((s) => (
              <div
                key={s.sessionId}
                className={`px-3.5 py-2.5 border-b-[0.5px] border-wb-sep cursor-pointer transition ${
                  s.sessionId === selectedId ? "bg-wb-accent-soft" : "hover:bg-wb-hover"
                }`}
                onClick={() => setSelectedId(s.sessionId)}
              >
                <div className="text-[12.5px] font-medium truncate">{s.title || s.sessionId}</div>
                <div className="mt-0.5 text-[11px] text-wb-muted wb-mono flex items-center gap-1.5">
                  <span>{s.pluginId && s.deviceId ? `${s.pluginId}/${s.deviceId}` : s.platform ?? ""}</span>
                  {s.lastRunOutcome && (
                    <span className={`wb-badge ${s.lastRunOutcome === "pass" ? "is-green" : s.lastRunOutcome === "fail" ? "is-red" : "is-orange"}`}>
                      {s.lastRunOutcome}
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-wb-canvas">
          {!detail ? (
            <div className="my-auto text-center text-[12px] text-wb-muted">{t("chat.historyEmpty")}</div>
          ) : (
            <>
              <div className="px-5 py-3 border-b-[0.5px] border-wb-sep bg-wb-bar flex items-center justify-between gap-2 shrink-0">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold truncate">{detail.meta.title || detail.meta.sessionId}</div>
                  <div className="text-[11px] text-wb-muted wb-mono">{detail.meta.sessionId}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {detail.meta.pluginId && detail.meta.deviceId && (
                    <button
                      type="button"
                      className="wb-pill-btn is-compact"
                      onClick={() => navigate({ page: "device", pluginId: detail.meta.pluginId!, deviceId: detail.meta.deviceId! })}
                    >
                      {t("chat.historyContinue")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="wb-pill-btn is-compact"
                    onClick={() => exportSessionMarkdown(detail.meta, detail.state)}
                  >
                    <Download size={12} />
                    <span>{t("chat.historyExportMd")}</span>
                  </button>
                  <button
                    type="button"
                    className="wb-pill-btn is-compact is-danger"
                    onClick={() => void handleDelete(detail.meta.sessionId)}
                  >
                    <Trash2 size={12} />
                    <span>{t("common.delete")}</span>
                  </button>
                </div>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 flex flex-col gap-3 wb-scroll-hidden">
                {detail.state.messages.map((m) => (
                  <div key={m.id} className="wb-card px-3.5 py-2.5">
                    <div className="text-[10.5px] font-semibold uppercase tracking-wide text-wb-faint mb-1">{m.role}</div>
                    <div className="text-[12.5px] whitespace-pre-wrap break-words">{m.text ?? ""}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
