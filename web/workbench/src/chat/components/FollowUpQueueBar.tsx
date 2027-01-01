import { ArrowDown, ArrowUp, ListOrdered, Pencil, X } from "lucide-react";
import { memo, useState, type KeyboardEvent } from "react";
import { useChatLang } from "../lib/chatI18n";
import { useHostTransport } from "../transport";
import { resolveChatImageSrc, type FollowUpQueueItem } from "../types";

export const canMoveFollowUpItem = (i: number, total: number, dir: "up" | "down"): boolean =>
  total > 1 && i >= 0 && i < total && (dir === "up" ? i > 0 : i < total - 1);

export const FollowUpQueueBar = memo(function FollowUpQueueBar({ items }: { items: readonly FollowUpQueueItem[] }) {
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  if (!items.length) return null;
  const cancel = () => {
    setEditingId(null);
    setDraft("");
  };
  const commit = (id: string) => {
    const t = draft.trim();
    if (t) transport.dispatch({ type: "editFollowUp", id, text: t });
    cancel();
  };

  return (
    <section className="followup-queue-bar w-full rounded-[13px] border border-chat-border-strong bg-chat-card shadow-(--shadow-card) overflow-hidden" aria-label={pick("Queued follow-up messages", "待发送排队消息")}>
      <div className="flex items-center justify-between gap-2 px-[11px] py-[7px] border-b border-chat-border text-[11.5px]">
        <span className="inline-flex items-center gap-1.5 font-semibold text-chat-text">
          <ListOrdered size={12} strokeWidth={1.7} aria-hidden="true" />
          <span>{pick("Queued", "排队待发")}</span>
          <span className="inline-flex items-center justify-center min-w-[18px] h-[17px] px-[5px] rounded-full bg-chat-accent-soft text-chat-accent-text text-[10.5px] font-semibold tabular">{items.length}</span>
        </span>
        <span className="text-[11px] whitespace-nowrap text-chat-tertiary">{pick("Sent automatically after this turn", "当前轮完成后按序自动发送")}</span>
      </div>
      <div className="followup-queue-list flex flex-col max-h-[156px] overflow-y-auto" role="list">
        {items.map((item, idx) => {
          const editing = editingId === item.id;
          const imgs = item.images ?? [];
          const thumb = imgs.length ? resolveChatImageSrc(imgs[0]) : "";
          return (
            <div key={item.id} role="listitem" className="followup-queue-item flex items-center gap-2 px-2.5 py-[7px] border-b border-chat-border last:border-b-0">
              <span className="w-[18px] h-[18px] rounded-full bg-chat-pill text-chat-secondary text-[10.5px] font-semibold inline-flex items-center justify-center shrink-0 tabular">{idx + 1}</span>
              {editing ? (
                <div className="flex-1 flex flex-col gap-1.5">
                  <textarea
                    className="followup-edit-input" rows={2} value={draft} autoFocus
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process") return;
                      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
                      else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); commit(item.id); }
                    }}
                  />
                  <div className="flex justify-end gap-1.5">
                    <button type="button" className="h-6 px-[9px] rounded-[6px] border border-chat-border-strong bg-transparent text-chat-secondary text-[11.5px] font-medium cursor-pointer" onClick={cancel}>{pick("Cancel", "取消")}</button>
                    <button type="button" className="h-6 px-[9px] rounded-[6px] border-0 bg-chat-accent text-white text-[11.5px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed" disabled={!draft.trim()} onClick={() => commit(item.id)}>{pick("Save", "保存")}</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex-1 min-w-0 flex items-center gap-2">
                    <span className="flex-1 min-w-0 text-[12.5px] leading-[1.4] truncate text-chat-text">{item.text || pick("(Images only)", "（仅附图）")}</span>
                    {imgs.length > 0 && (
                      <span className="inline-flex items-center gap-1 py-0.5 pr-1.5 pl-[3px] rounded-[6px] bg-chat-pill text-chat-secondary text-[11px] shrink-0 tabular" title={pick(`${imgs.length} attached image(s)`, `已附加 ${imgs.length} 张图片`)}>
                        {thumb && <img className="followup-item-thumb w-4 h-4 rounded object-cover" src={thumb} alt="" draggable={false} />}
                        <span>{pick(`${imgs.length} img`, `${imgs.length} 张图`)}</span>
                      </span>
                    )}
                  </div>
                  <div className="inline-flex items-center gap-0.5 shrink-0">
                    <button type="button" className="followup-act-btn" aria-label={pick("Edit queued message", "编辑排队消息")} title={pick("Edit", "编辑")} onClick={() => { setEditingId(item.id); setDraft(item.text); }}>
                      <Pencil size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button type="button" className="followup-act-btn" disabled={!canMoveFollowUpItem(idx, items.length, "up")} aria-label={pick("Move up", "上移排队消息")} title={pick("Move up", "上移")} onClick={() => transport.dispatch({ type: "moveFollowUp", id: item.id, direction: "up" })}>
                      <ArrowUp size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    <button type="button" className="followup-act-btn" disabled={!canMoveFollowUpItem(idx, items.length, "down")} aria-label={pick("Move down", "下移排队消息")} title={pick("Move down", "下移")} onClick={() => transport.dispatch({ type: "moveFollowUp", id: item.id, direction: "down" })}>
                      <ArrowDown size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    <button type="button" className="followup-act-btn is-danger" aria-label={pick("Remove queued message", "移除排队消息")} title={pick("Remove", "移除")} onClick={() => transport.dispatch({ type: "removeFollowUp", id: item.id })}>
                      <X size={12} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
});
