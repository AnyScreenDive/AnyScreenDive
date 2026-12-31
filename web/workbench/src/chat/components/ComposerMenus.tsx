import { Select } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import type { SlashMenuItem } from "../lib/mentionIndex";
import { cx } from "../lib/ui";
import type { ChatImageAttachment, PiThinkingLevel, SkillSource } from "../types";
import { useComposerPopover } from "./useComposerPopover";

const SKILL_SRC: Record<SkillSource, string> = {
  get plugin() { return chatPick("Plugin", "插件"); },
  get user() { return chatPick("User", "用户"); },
  get workspace() { return chatPick("Workspace", "工作区"); },
  get custom() { return chatPick("Custom", "自定义"); },
};

export async function resizeImageFile(file: File): Promise<ChatImageAttachment> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const el = new Image();
      el.onload = () => res(el);
      el.onerror = () => rej(new Error(chatPick(`Cannot decode image: ${file.name || "image"}`, `无法解码图片：${file.name || "image"}`)));
      el.src = url;
    });
    const sw = img.naturalWidth || img.width || 1;
    const sh = img.naturalHeight || img.height || 1;
    const sc = Math.max(sw, sh) > 1280 ? 1280 / Math.max(sw, sh) : 1;
    const width = Math.max(1, Math.round(sw * sc));
    const height = Math.max(1, Math.round(sh * sc));
    const canvas = Object.assign(document.createElement("canvas"), { width, height });
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(chatPick("Failed to create image canvas", "无法创建图片缩放画布"));
    ctx.drawImage(img, 0, 0, width, height);
    const previewUrl = canvas.toDataURL("image/jpeg", 0.82);
    const dataBase64 = previewUrl.slice(previewUrl.indexOf(",") + 1);
    if (!dataBase64) throw new Error(chatPick("Failed to encode image", "图片编码失败"));
    const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return {
      id,
      name: `${(file.name || "pasted-image").replace(/\.(png|jpe?g|webp)$/i, "") || "image"}.jpg`,
      mimeType: "image/jpeg",
      dataBase64,
      previewUrl,
      width,
      height,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function SlashCommandPopover({
  heading,
  items,
  activeIndex,
  onHover,
  onSelect,
}: {
  heading: string;
  items: SlashMenuItem[];
  activeIndex: number;
  onHover: (i: number) => void;
  onSelect: (it: SlashMenuItem) => void;
}) {
  const { pick } = useChatLang();
  const listRef = useComposerPopover(activeIndex);
  const desc = (it: SlashMenuItem) =>
    it.kind === "builtin"
      ? { k: `b:${it.command.id}`, name: it.command.command, badge: pick(`Cmd · ${it.command.label}`, `命令 · ${it.command.label}`), builtin: true, d: it.command.description }
      : it.kind === "model_option"
        ? { k: `m:${it.modelId}`, name: it.modelId, badge: it.isCurrent ? pick("Current", "当前") : it.label, builtin: false, d: "" }
        : it.kind === "think_option"
          ? { k: `t:${it.level}`, name: `/think ${it.level}`, badge: it.isCurrent ? pick(`${it.label} · Current`, `${it.label} · 当前`) : it.label, builtin: false, d: "" }
          : { k: `${it.skill.source}:${it.skill.name}`, name: `/skill:${it.skill.name}`, badge: SKILL_SRC[it.skill.source] ?? it.skill.source, builtin: false, d: it.skill.description };
  return (
    <div className="skill-popover" role="listbox" aria-label={heading}>
      <div className="flex items-center justify-between gap-2 px-[11px] py-1.5 border-b border-chat-border bg-chat-card text-[11px] font-semibold text-chat-secondary">
        <span className="truncate">{heading}</span>
        <span className="font-normal text-chat-tertiary whitespace-nowrap shrink-0">
          <span className="skill-hint-full">{pick("↑↓ Navigate · ↵/Tab Run · Esc Close", "↑↓ 选择 · ↵/Tab 执行 · Esc 关闭")}</span>
          <span className="skill-hint-compact">↑↓ · ↵ · Esc</span>
        </span>
      </div>
      <div className="skill-popover-list flex flex-col p-1 pb-2 scroll-pb-2 max-h-[256px] overflow-y-auto" ref={listRef}>
        {!items.length ? (
          <div className="px-2.5 py-3 text-center text-[12px] text-chat-tertiary">{pick("No matching commands or skills", "未找到匹配的命令或技能")}</div>
        ) : items.map((it, idx) => {
          const m = desc(it);
          const act = idx === activeIndex;
          return (
            <button
              key={m.k} type="button" role="option" aria-selected={act} data-active={act ? "true" : "false"}
              className={cx("skill-item shrink-0", act && "is-active")}
              onMouseMove={() => onHover(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => onSelect(it)}
            >
              <div className="w-full flex items-center justify-between gap-2 min-w-0">
                <span className={cx("font-chat-mono text-[12px] font-semibold truncate", act ? "text-chat-accent-text" : "text-chat-text")}>{m.name}</span>
                <span className={cx("text-[10px] font-medium px-1.5 py-px rounded-full whitespace-nowrap shrink-0", m.builtin ? "bg-chat-accent-soft text-chat-accent-text" : "bg-chat-pill text-chat-secondary")}>{m.badge}</span>
              </div>
              {m.d && <div className="w-full text-[11.5px] leading-[1.38] text-chat-secondary truncate">{m.d}</div>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ThinkingEffortIcon({ level }: { level: PiThinkingLevel }) {
  const lit = level === "off" ? 0 : level === "minimal" || level === "low" ? 1 : level === "medium" ? 2 : level === "high" ? 3 : 4;
  return (
    <span className="inline-flex items-end gap-[1.5px] h-3 shrink-0" aria-hidden="true">
      {[4, 6.5, 9, 11.5].map((h, i) => (
        <span key={h} style={{ height: `${h}px` }} className={cx("w-0.5 rounded-full bg-current", lit >= i + 1 ? "opacity-95" : "opacity-30")} />
      ))}
    </span>
  );
}

export function ComposerDropdownMenu(p: {
  ariaLabel: string;
  triggerClassName?: string;
  triggerTitle?: string;
  leadingIcon?: ReactNode;
  value: string;
  triggerLabel?: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  footerNote?: string;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (id: string) => void;
}) {
  const selectedLabel = p.options.find((o) => o.id === p.value)?.label ?? p.value;
  const shortLabel = selectedLabel
    .trim()
    .replace(/^deepseek-v([\d.]+)-flash(?:-\d+)?$/i, "DeepSeek $1")
    .replace(/^gpt-/i, "GPT ");

  return (
    <Select.Root
      open={p.isOpen}
      onOpenChange={(next) => {
        if (next && !p.isOpen) p.onToggle();
        else if (!next && p.isOpen) p.onClose();
      }}
      value={p.value}
      items={p.options.map((o) => ({ value: o.id, label: o.label }))}
      onValueChange={(next) => {
        if (next != null) p.onSelect(String(next));
      }}
    >
      <Select.Trigger
        className={cx("model-select composer-menu-trigger", p.isOpen && "is-open", p.triggerClassName)}
        aria-label={`${p.ariaLabel}: ${selectedLabel}`}
        title={p.triggerTitle ?? selectedLabel}
      >
        {p.leadingIcon}
        <span className="composer-menu-label min-w-0 truncate">{p.triggerLabel ?? shortLabel}</span>
        <ChevronDown
          className={cx("shrink-0 transition-transform duration-150", p.isOpen ? "rotate-180 opacity-100" : "opacity-70")}
          size={11}
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner side="top" align="start" sideOffset={7} alignItemWithTrigger={false} className="z-[1060] outline-none">
          <Select.Popup className="wb-mac-select-popup min-w-[164px] rounded-[12px] p-1 border border-wb-sep bg-[var(--wb-popover-bg)]">
            <Select.List className="flex flex-col gap-px wb-scroll-hidden">
              {p.options.map((opt) => (
                <Select.Item key={opt.id} value={opt.id} className="wb-mac-select-item justify-between gap-2.5 text-[12px]">
                  <Select.ItemText className="min-w-0 truncate">{opt.label}</Select.ItemText>
                  <Select.ItemIndicator className="inline-flex items-center shrink-0 text-wb-accent">
                    <Check size={11} strokeWidth={2.1} aria-hidden="true" />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
            {p.footerNote && (
              <div className="mt-1 px-2.5 pt-1.5 pb-1 border-t border-wb-sep text-[11px] leading-[1.35] text-wb-faint whitespace-nowrap">
                {p.footerNote}
              </div>
            )}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}
