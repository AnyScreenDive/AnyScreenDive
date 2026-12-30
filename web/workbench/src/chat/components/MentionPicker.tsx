import { memo } from "react";
import { useChatLang } from "../lib/chatI18n";
import type { MentionCandidate } from "../lib/mentionIndex";
import { cx } from "../lib/ui";
import { useComposerPopover } from "./useComposerPopover";

export const MentionPicker = memo(function MentionPicker({
  query, items, activeIndex, onHover, onSelect,
}: { query: string; items: readonly MentionCandidate[]; activeIndex: number; onHover: (i: number) => void; onSelect: (c: MentionCandidate) => void }) {
  const { pick } = useChatLang();
  const listRef = useComposerPopover(activeIndex);

  return (
    <div className="mention-popover" role="listbox" aria-label={pick("Reference context", "引用上下文")}>
      <div className="flex items-center justify-between gap-2 px-[11px] py-1.5 border-b border-chat-border bg-chat-card text-[11px] font-semibold text-chat-secondary">
        <span>{pick("Mention", "引用上下文")} {query ? `@${query}` : "@"}</span>
        <span className="font-normal text-chat-tertiary whitespace-nowrap">{pick("↑↓ Navigate · ↵/Tab Insert · Esc Close", "↑↓ 选择 · ↵/Tab 插入 · Esc 关闭")}</span>
      </div>
      <div className="mention-popover-list flex flex-col p-1 max-h-[240px] overflow-y-auto" ref={listRef}>
        {!items.length ? (
          <div className="px-2.5 py-3 text-center text-[12px] text-chat-tertiary">
            {query ? pick(`No mentions matching "@${query}"`, `未找到匹配 "@${query}" 的引用项`) : pick("No recent runs, devices, or files to mention", "暂无可引用的快捷路由、运行记录、设备、用例文件或黄金用例")}
          </div>
        ) : items.map((item, idx) => {
          const act = idx === activeIndex;
          return (
            <button
              key={item.id} type="button" role="option" aria-selected={act} data-active={act ? "true" : "false"}
              className={cx("mention-item", act && "is-active")}
              onMouseMove={() => onHover(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => onSelect(item)}
            >
              <div className="w-full flex items-center gap-1.5 min-w-0">
                <span className={`mention-domain-badge is-${item.domain}`}>{item.domainLabel}</span>
                <span className={cx("font-chat-mono text-[12px] font-semibold truncate", act ? "text-chat-accent-text" : "text-chat-text")}>{item.token}</span>
                {item.badge && <span className={cx("mention-item-badge", item.hasWriteAction && "is-write")}>{item.badge}</span>}
              </div>
              {item.subtitle && item.subtitle !== item.token && (
                <div className="w-full text-[11.5px] leading-[1.38] text-chat-secondary truncate">{item.subtitle}</div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
});
