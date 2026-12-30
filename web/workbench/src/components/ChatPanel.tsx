import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronRight, Eye, EyeOff, ExternalLink, Send, Square, SquarePen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatSessionSocket } from "../store/apiClient.ts";
import type { AskUserRequestDTO, ChatMessageDTO, ChatSessionStateDTO, DeviceItemDTO, RunCardDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";

const INITIAL_CHAT_STATE: ChatSessionStateDTO = {
  sessionId: null,
  isRunning: false,
  messages: [],
  pendingQuestion: null,
};

function verdictBadgeClass(verdict: string): string {
  if (verdict === "pass" || verdict === "passed") return "is-green";
  if (verdict === "fail" || verdict === "failed") return "is-red";
  if (verdict === "inconclusive") return "is-orange";
  return "is-neutral";
}

function AskUserCard({
  question,
  connected,
  onSubmit,
}: {
  readonly question: AskUserRequestDTO;
  readonly connected: boolean;
  readonly onSubmit: (payload: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() =>
    Object.fromEntries((question.fields ?? []).map((f) => [f.key, f.defaultValue ?? ""])),
  );
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedIds([]);
    setText("");
    setFieldValues(Object.fromEntries((question.fields ?? []).map((f) => [f.key, f.defaultValue ?? ""])));
    setRevealed({});
    setError(null);
  }, [question.requestId, question.fields]);

  const canSubmit =
    question.kind === "single_select"
      ? selectedIds.length === 1
      : question.kind === "multi_select"
        ? selectedIds.length > 0
        : question.kind === "text"
          ? text.trim().length > 0
          : (question.fields ?? []).length === 0 ||
            (question.fields ?? []).some((f) => (fieldValues[f.key] ?? "").trim().length > 0);

  const submit = (status: "submitted" | "skipped") => {
    if (!connected) {
      setError(t("chat.askUserDisconnected"));
      return;
    }
    setError(null);
    if (status === "skipped") {
      onSubmit({ type: "submitAskUser", requestId: question.requestId, status: "skipped" });
      return;
    }
    if (question.kind === "single_select" || question.kind === "multi_select") {
      onSubmit({ type: "submitAskUser", requestId: question.requestId, status: "submitted", selectedIds });
    } else if (question.kind === "text") {
      onSubmit({ type: "submitAskUser", requestId: question.requestId, status: "submitted", text: text.trim() });
    } else {
      onSubmit({ type: "submitAskUser", requestId: question.requestId, status: "submitted", fieldValues });
    }
  };

  return (
    <section className="rounded-[12px] border-[0.75px] border-wb-orange/40 bg-wb-orange-soft p-3.5 flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <span className="wb-badge is-orange">{t("chat.askUserBadge")}</span>
        <h4 className="m-0 text-[13px] font-semibold text-wb-text">{question.title}</h4>
      </div>
      {question.prompt && <p className="m-0 text-[12px] text-wb-muted">{question.prompt}</p>}

      {(question.kind === "single_select" || question.kind === "multi_select") && (
        <div className="flex flex-col gap-1.5">
          {(question.options ?? []).map((opt) => {
            const active = selectedIds.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                className={`text-left rounded-lg px-3 py-2 border-[0.75px] cursor-pointer text-[12px] transition ${
                  active
                    ? "border-wb-accent bg-wb-accent-soft text-wb-text font-medium"
                    : "border-wb-pill-border bg-wb-card text-wb-text hover:bg-wb-hover"
                }`}
                onClick={() => {
                  if (question.kind === "single_select") setSelectedIds([opt.id]);
                  else setSelectedIds((prev) => (prev.includes(opt.id) ? prev.filter((id) => id !== opt.id) : [...prev, opt.id]));
                }}
              >
                <div>{opt.label}</div>
                {opt.description && <div className="text-[11px] text-wb-muted mt-0.5">{opt.description}</div>}
              </button>
            );
          })}
        </div>
      )}

      {question.kind === "text" && (
        <input
          type="text"
          className="wb-input"
          placeholder={t("chat.askUserPlaceholder")}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}

      {question.kind === "fields" && (
        <div className="flex flex-col gap-2">
          {(question.fields ?? []).map((f) => {
            const shown = Boolean(revealed[f.key]);
            return (
              <label key={f.key} className="flex flex-col gap-1 text-[11.5px] font-medium">
                <span>{f.label}</span>
                <div className="relative flex items-center">
                  <input
                    type={f.secret && !shown ? "password" : "text"}
                    className={`wb-input ${f.secret ? "pr-9" : ""}`}
                    placeholder={f.placeholder ?? ""}
                    value={fieldValues[f.key] ?? ""}
                    onChange={(e) => setFieldValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  />
                  {f.secret && (
                    <button
                      type="button"
                      className="absolute right-1.5 w-7 h-7 inline-flex items-center justify-center border-0 bg-transparent text-wb-muted cursor-pointer"
                      aria-label={shown ? t("chat.askUserSecretHide") : t("chat.askUserSecretShow")}
                      onClick={() => setRevealed((prev) => ({ ...prev, [f.key]: !prev[f.key] }))}
                    >
                      {shown ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      )}

      {error && <div className="text-[11px] text-wb-red">{error}</div>}
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="wb-pill-btn is-compact" onClick={() => submit("skipped")}>
          {t("chat.askUserSkip")}
        </button>
        <button type="button" className="wb-pill-btn is-compact is-primary" disabled={!canSubmit} onClick={() => submit("submitted")}>
          {t("chat.askUserSubmit")}
        </button>
      </div>
    </section>
  );
}

function RunCardView({ card }: { readonly card: RunCardDTO }) {
  const { t } = useTranslation();
  const { navigate } = useWorkbenchStore();
  const stages = card.stages ?? [];
  const passed = stages.filter((s) => s.verdict === "pass").length;
  const failed = stages.filter((s) => s.verdict === "fail").length;
  const inconclusive = stages.filter((s) => s.verdict === "inconclusive").length;
  const finalVerdict = card.outcome ?? card.status;
  const verdictLabel =
    finalVerdict === "pass" || finalVerdict === "passed"
      ? t("chat.verdictPass")
      : finalVerdict === "fail" || finalVerdict === "failed"
        ? t("chat.verdictFail")
        : finalVerdict === "inconclusive"
          ? t("chat.verdictInconclusive")
          : t("chat.statusRunning");

  return (
    <div className="rounded-[11px] border-[0.75px] border-wb-sep bg-wb-canvas p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`wb-badge ${verdictBadgeClass(finalVerdict)}`}>{verdictLabel}</span>
          <span className="text-[12.5px] font-semibold truncate">{card.title ?? t("chat.runCardTitle")}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0 text-[11px] text-wb-muted wb-tabular">
          {card.durationMs !== undefined && (
            <span>{t("chat.runCardDuration", { sec: (card.durationMs / 1000).toFixed(1) })}</span>
          )}
          {(card.reportId || card.reportUrl) && (
            <button
              type="button"
              className="wb-pill-btn is-compact"
              onClick={() => {
                if (card.reportId) navigate({ page: "reports", reportId: card.reportId });
                else if (card.reportUrl) window.open(card.reportUrl, "_blank", "noopener,noreferrer");
              }}
            >
              <ExternalLink size={11} />
              <span>{t("chat.runCardViewReport")}</span>
            </button>
          )}
        </div>
      </div>
      {stages.length > 0 && (
        <>
          <div className="text-[11px] text-wb-muted wb-tabular">
            {t("chat.runCardStages", { passed, failed, inconclusive })}
          </div>
          <div className="flex flex-col gap-1">
            {stages.map((s, idx) => (
              <div key={`${s.name}-${idx}`} className="flex items-center gap-2 text-[11.5px]">
                <span className={`wb-badge ${verdictBadgeClass(s.verdict)}`}>{t(`chat.verdict${s.verdict.charAt(0).toUpperCase()}${s.verdict.slice(1)}`, { defaultValue: s.verdict })}</span>
                <span className="truncate font-medium">{s.name}</span>
                {s.detail && <span className="text-wb-muted truncate ml-auto">{s.detail}</span>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function MessageRow({ msg }: { readonly msg: ChatMessageDTO }) {
  const { t } = useTranslation();
  const [thinkingOpen, setThinkingOpen] = useState(false);

  if (msg.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-[12px] px-3 py-2 bg-wb-accent-soft text-wb-text text-[12.5px] whitespace-pre-wrap break-words">
          {msg.text}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 max-w-[96%]">
      {msg.thinking && (
        <div>
          <button
            type="button"
            className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11.5px] text-wb-muted hover:text-wb-text cursor-pointer"
            onClick={() => setThinkingOpen((o) => !o)}
          >
            <ChevronRight size={12} className={`transition-transform ${thinkingOpen ? "rotate-90" : ""}`} />
            <span>{msg.isStreaming ? t("chat.thinkingLive") : t("chat.thinking")}</span>
          </button>
          {thinkingOpen && (
            <pre className="mt-1 mb-0 p-2.5 rounded-lg bg-wb-canvas border-l-2 border-wb-accent text-[11.5px] text-wb-muted whitespace-pre-wrap break-words max-h-[220px] overflow-y-auto">
              {msg.thinking}
            </pre>
          )}
        </div>
      )}

      {msg.toolCalls && msg.toolCalls.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {msg.toolCalls.map((tc) => (
            <details key={tc.id} className={`rounded-lg border-[0.5px] px-2.5 py-1.5 text-[11.5px] ${tc.isError ? "border-wb-red-border bg-wb-red-soft" : "border-wb-sep bg-wb-canvas"}`}>
              <summary className="cursor-pointer font-medium wb-mono">
                {tc.name}
              </summary>
              {tc.output && (
                <pre className="mt-1.5 mb-0 text-[10.5px] wb-mono whitespace-pre-wrap break-words max-h-[160px] overflow-y-auto">
                  {tc.output}
                </pre>
              )}
            </details>
          ))}
        </div>
      )}

      {msg.runCard && <RunCardView card={msg.runCard} />}

      {msg.text && (
        <div className="text-[12.5px] leading-relaxed text-wb-text whitespace-pre-wrap break-words">
          {msg.text}
        </div>
      )}
    </div>
  );
}

export function ChatPanel({ device }: { readonly device: DeviceItemDTO }) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const [state, setState] = useState<ChatSessionStateDTO>(INITIAL_CHAT_STATE);
  const [connected, setConnected] = useState(false);
  const [draft, setDraft] = useState("");
  const socketRef = useRef<ChatSessionSocket | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setState(INITIAL_CHAT_STATE);
    const socket = new ChatSessionSocket(
      device.pluginId,
      device.id,
      (next) => setState(next),
      (isConnected) => setConnected(isConnected),
      (message) => addToast("error", message),
    );
    socket.connect();
    socketRef.current = socket;
    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [device.pluginId, device.id, addToast]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [state.messages.length, state.pendingQuestion?.requestId]);

  const sendAction = (action: Record<string, unknown>) => {
    const ok = socketRef.current?.sendAction(action) ?? false;
    if (!ok) addToast("error", t("chat.askUserDisconnected"));
    return ok;
  };

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    const prompt = draft.trim();
    if (!prompt) return;
    if (sendAction({ type: "sendPrompt", text: prompt, interactionMode: "interactive" })) {
      setDraft("");
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="h-[38px] px-3.5 flex items-center justify-between gap-2 shrink-0 border-b-[0.5px] border-wb-sep bg-wb-bar">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full ${state.pendingQuestion ? "bg-wb-orange" : state.isRunning ? "bg-wb-accent" : connected ? "bg-wb-green" : "bg-wb-faint"}`} />
          <span className="text-[12px] font-medium truncate">
            {state.title ?? (state.pendingQuestion ? t("chat.statusNeedsInput") : state.isRunning ? t("chat.statusRunning") : t("chat.statusIdle"))}
          </span>
        </div>
        <button
          type="button"
          className="wb-pill-btn is-compact"
          onClick={() => void sendAction({ type: "newSession" })}
        >
          <SquarePen size={11.5} />
          <span>{t("chat.newSession")}</span>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-3.5 wb-scroll-hidden">
        {state.messages.length === 0 && !state.pendingQuestion ? (
          <div className="my-auto text-center px-6">
            <div className="text-[14px] font-semibold text-wb-text">{t("chat.emptyTitle")}</div>
            <p className="mt-1 mb-0 text-[12px] text-wb-muted">{t("chat.emptyBody")}</p>
          </div>
        ) : (
          state.messages.map((msg) => <MessageRow key={msg.id} msg={msg} />)
        )}

        {state.pendingQuestion && (
          <AskUserCard
            question={state.pendingQuestion}
            connected={connected}
            onSubmit={(payload) => void sendAction(payload)}
          />
        )}
        <div ref={bottomRef} />
      </div>

      <form onSubmit={handleSubmit} className="p-3 border-t-[0.5px] border-wb-sep bg-wb-bar flex items-end gap-2 shrink-0">
        <textarea
          className="wb-textarea flex-1 min-h-[40px] max-h-[120px] resize-none"
          placeholder={t("chat.composerPlaceholder")}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSubmit();
            }
          }}
        />
        {state.isRunning ? (
          <button
            type="button"
            className="wb-pill-btn is-danger h-[40px] px-3 shrink-0"
            onClick={() => void sendAction({ type: "abort" })}
          >
            <Square size={12} />
            <span>{t("chat.stop")}</span>
          </button>
        ) : (
          <button
            type="submit"
            className="wb-pill-btn is-primary h-[40px] px-3 shrink-0"
            disabled={!draft.trim() || !connected}
          >
            <Send size={12.5} />
            <span>{t("chat.send")}</span>
          </button>
        )}
      </form>
    </div>
  );
}
