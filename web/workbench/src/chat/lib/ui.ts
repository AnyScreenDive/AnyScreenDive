export const UI = {
  card: "rounded-[12px] border border-chat-border bg-chat-card shadow-(--shadow-card)",
  surfaceCard: "rounded-[10px] border border-chat-border bg-chat-surface",
  popover: "rounded-[12px] border border-chat-border-strong p-1.5 z-30",
  pillBtn:
    "pill-btn inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[7px] border border-chat-border " +
    "bg-chat-surface text-chat-text text-[12px] font-medium cursor-pointer transition-colors",
  primaryBtn:
    "primary-btn inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] border-0 " +
    "bg-chat-accent text-white text-[12px] font-semibold cursor-pointer disabled:opacity-45",
  ghostBtn:
    "inline-flex items-center gap-1 px-2 py-1 rounded-[6px] border-0 bg-transparent " +
    "text-chat-secondary text-[11.5px] font-medium cursor-pointer hover:bg-chat-hover hover:text-chat-text",
  iconBtn:
    "inline-flex items-center justify-center w-[28px] h-[28px] rounded-[7px] border-0 " +
    "bg-transparent text-chat-secondary cursor-pointer hover:bg-chat-hover hover:text-chat-text",
  chip: "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium",
  badge: "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] text-[10.5px] font-semibold",
  monoBox:
    "m-0 px-2.5 py-2 rounded-[8px] border border-chat-border bg-(--code-bg) " +
    "font-chat-mono text-[11.5px] leading-[1.48] text-chat-text overflow-x-auto select-text",
  thumbBtn:
    "relative overflow-hidden rounded-[8px] border border-chat-border bg-(--m4-thumb-bg) p-0 cursor-pointer shrink-0",
  rowHover:
    "flex items-center gap-2 w-full px-2.5 py-1.5 rounded-[7px] border-0 bg-transparent " +
    "text-left text-[12px] text-chat-text cursor-pointer transition-colors",
  sectionTitle: "text-[12px] font-semibold text-chat-text",
  mutedMeta: "text-[11px] text-chat-tertiary tabular",
} as const;

export const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(" ");
