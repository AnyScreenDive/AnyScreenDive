import { Check, Eye, EyeOff } from "lucide-react";
import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import type { AskUserRequest, AskUserResponse, SwiftAction } from "../types";

export interface AskUserDraft { selectedIds: string[]; text: string; fieldValues: Record<string, string> }

export function createInitialAskUserDraft(q: AskUserRequest): AskUserDraft {
  const fieldValues: Record<string, string> = {};
  for (const f of q.fields ?? []) fieldValues[f.key] = f.defaultValue ?? "";
  return { selectedIds: [], text: "", fieldValues };
}

export function canSubmitAskUser(q: AskUserRequest, d: AskUserDraft): boolean {
  if (q.kind === "single_select") return d.selectedIds.length === 1;
  if (q.kind === "multi_select") return d.selectedIds.length > 0;
  if (q.kind === "text") return d.text.trim().length > 0;
  const fields = q.fields ?? [];
  return !fields.length || fields.some((f) => (d.fieldValues[f.key] ?? "").trim().length > 0);
}

export function buildAskUserSubmission(
  q: AskUserRequest, d: AskUserDraft, status: "submitted" | "skipped" = "submitted",
): Extract<SwiftAction, { type: "submitAskUser" }> {
  if (status === "skipped") return { type: "submitAskUser", requestId: q.requestId, status: "skipped" };
  if (q.kind === "single_select" || q.kind === "multi_select") {
    return { type: "submitAskUser", requestId: q.requestId, status: "submitted", selectedIds: d.selectedIds.slice() };
  }
  if (q.kind === "text") return { type: "submitAskUser", requestId: q.requestId, status: "submitted", text: d.text.trim() };
  const fieldValues: Record<string, string> = {};
  for (const f of q.fields ?? []) fieldValues[f.key] = d.fieldValues[f.key] ?? "";
  return { type: "submitAskUser", requestId: q.requestId, status: "submitted", fieldValues };
}

export const AskUserCard = memo(function AskUserCard({
  question, onSubmit,
}: { question: AskUserRequest; onSubmit?: (r: AskUserResponse) => void }) {
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const [draft, setDraft] = useState<AskUserDraft>(() => createInitialAskUserDraft(question));
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const latestRef = useRef(question);
  const prevIdRef = useRef(question.requestId);
  latestRef.current = question;

  useEffect(() => {
    if (prevIdRef.current === question.requestId) return;
    prevIdRef.current = question.requestId;
    setDraft(createInitialAskUserDraft(latestRef.current));
    setRevealed({});
    setSubmittedId(null);
  }, [question.requestId]);

  const isSubmitting = submittedId === question.requestId;
  useEffect(() => {
    if (!isSubmitting) return;
    const t = setTimeout(() => setSubmittedId((p) => (p === question.requestId ? null : p)), 8000);
    return () => clearTimeout(t);
  }, [isSubmitting, question.requestId]);

  const dispatch = (status: "submitted" | "skipped") => {
    if (isSubmitting || (status === "submitted" && !canSubmitAskUser(question, draft))) return;
    if (!onSubmit && transport.isConnected === false) {
      transport.shell.notify("error", pick("Disconnected; wait for reconnect before submitting", "连接已断开，请等待重连后再提交"));
      setSubmittedId(null);
      return;
    }
    const action = buildAskUserSubmission(question, draft, status);
    setSubmittedId(question.requestId);
    try {
      if (onSubmit) {
        const { type: _omit, ...resp } = action;
        const res: unknown = onSubmit(resp);
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(res).catch((err) => {
            setSubmittedId((p) => (p === question.requestId ? null : p));
            transport.shell.notify("error", err instanceof Error ? err.message : pick("Failed to submit response", "提交回复失败"));
          });
        }
      } else transport.dispatch(action);
    } catch (err) {
      setSubmittedId(null);
      transport.shell.notify("error", err instanceof Error ? err.message : pick("Failed to submit response", "提交回复失败"));
    }
  };

  const isSingle = question.kind === "single_select";
  return (
    <section className={cx("ask-user-card", isSubmitting && "opacity-75")} aria-label={pick(`Input required: ${question.title}`, `需要用户确认：${question.title}`)} data-ask-kind={question.kind} data-request-id={question.requestId}>
      <div className="flex items-center gap-2">
        <span className="inline-flex items-center gap-[5px] px-2 py-0.5 rounded-full bg-(--warn-pill-bg) text-(--warn-fg) text-[11px] font-semibold shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-chat-orange" aria-hidden="true" /><span>{pick("Input needed", "待输入")}</span>
        </span>
        <h3 className="m-0 text-[14px] font-semibold leading-[1.3] text-chat-text">{question.title}</h3>
      </div>
      {question.prompt.trim() && <p className="m-0 text-[13px] leading-[1.55] whitespace-pre-wrap text-chat-secondary">{question.prompt}</p>}
      <form className="flex flex-col gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); dispatch("submitted"); }}>
        {(isSingle || question.kind === "multi_select") && (
          <div className="flex flex-col gap-2" role={isSingle ? "radiogroup" : "group"} aria-label={question.title}>
            {(question.options ?? []).map((opt) => {
              const sel = draft.selectedIds.includes(opt.id);
              return (
                <label key={opt.id} className={cx("ask-user-option", sel && "is-selected")}>
                  <input
                    type={isSingle ? "radio" : "checkbox"}
                    name={isSingle ? `question-${question.requestId}` : undefined}
                    value={opt.id}
                    checked={sel}
                    disabled={isSubmitting}
                    className="sr-only"
                    onChange={() => !isSubmitting && setDraft((p) => ({
                      ...p,
                      selectedIds: isSingle ? [opt.id] : p.selectedIds.includes(opt.id) ? p.selectedIds.filter((i) => i !== opt.id) : [...p.selectedIds, opt.id],
                    }))}
                  />
                  {isSingle ? (
                    <span className={cx("w-4 h-4 mt-px rounded-full border-[1.5px] inline-flex items-center justify-center shrink-0", sel ? "border-(--accent)" : "border-chat-border-strong")} aria-hidden="true">
                      {sel && <span className="w-2 h-2 rounded-full bg-chat-accent" />}
                    </span>
                  ) : (
                    <span className={cx("w-4 h-4 mt-px rounded-[5px] border-[1.5px] inline-flex items-center justify-center shrink-0 text-white", sel ? "border-(--accent) bg-chat-accent" : "border-chat-border-strong bg-chat-surface")} aria-hidden="true">
                      {sel && <Check size={10} strokeWidth={2.3} />}
                    </span>
                  )}
                  <span className="flex flex-col gap-0.5 min-w-0">
                    <span className="text-[13px] font-medium text-chat-text">{opt.label}</span>
                    {opt.description && <span className="text-[12px] leading-[1.42] text-chat-secondary">{opt.description}</span>}
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {question.kind === "text" && (
          <textarea
            className="ask-user-textarea" rows={3} disabled={isSubmitting} placeholder={pick("Type your reply… (⌘↵ to submit)", "请输入回复内容… (⌘↵ 提交)")} value={draft.text}
            onChange={(e) => setDraft((p) => ({ ...p, text: e.target.value }))}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); dispatch("submitted"); } }}
          />
        )}
        {question.kind === "form" && (
          <div className="flex flex-col gap-[9px]">
            {(question.fields ?? []).map((f) => {
              const masked = Boolean(f.maskInput);
              const rev = Boolean(revealed[f.key]);
              const inputId = `ask-field-${question.requestId}-${f.key}`;
              return (
                <div key={f.key} className="flex flex-col gap-1">
                  <label className="text-[12px] font-medium text-chat-secondary" htmlFor={inputId}>{f.label}</label>
                  <div className="relative flex items-center">
                    <input
                      id={inputId} type={masked && !rev ? "password" : "text"} className="ask-user-field-input"
                      disabled={isSubmitting} placeholder={f.placeholder ?? ""} value={draft.fieldValues[f.key] ?? ""}
                      autoComplete="off" spellCheck={false}
                      onChange={(e) => { const v = e.target.value; setDraft((p) => ({ ...p, fieldValues: { ...p.fieldValues, [f.key]: v } })); }}
                    />
                    {masked && (
                      <button type="button" className="ask-user-mask-toggle" aria-label={rev ? pick(`Hide ${f.label}`, `隐藏 ${f.label}`) : pick(`Show ${f.label}`, `显示 ${f.label}`)} title={rev ? pick("Hide", "隐藏") : pick("Show", "显示")} onClick={() => setRevealed((p) => ({ ...p, [f.key]: !p[f.key] }))}>
                        {rev ? <Eye size={14} strokeWidth={1.6} aria-hidden="true" /> : <EyeOff size={14} strokeWidth={1.6} aria-hidden="true" />}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex items-center gap-2 pt-0.5">
          {question.kind === "multi_select" && <span className="text-[11.5px] text-chat-secondary tabular">{chatPick(`${draft.selectedIds.length} selected`, `已选 ${draft.selectedIds.length} 项`)}</span>}
          <span className="spacer" />
          {question.allowSkip && <button type="button" className="ask-user-skip-btn" disabled={isSubmitting} onClick={() => dispatch("skipped")}>{pick("Skip", "跳过")}</button>}
          <button type="submit" className="ask-user-submit-btn" disabled={isSubmitting || !canSubmitAskUser(question, draft)}>
            {isSubmitting ? pick("Submitting…", "已提交…") : pick("Submit", "提交回复")}
          </button>
        </div>
      </form>
    </section>
  );
});
