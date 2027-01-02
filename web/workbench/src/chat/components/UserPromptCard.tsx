import { Check, ChevronDown, Copy } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { extractPromptSummary } from "../lib/promptSummary";
import { formatUserReplyDisplay } from "../lib/toolSummaryFormatters";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { resolveChatImageSrc, type SwiftChatMessage } from "../types";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { RichEditorialText } from "./RichEditorialText";

export interface UserPromptCardProps {
  msg: SwiftChatMessage;
  onEditInComposer: (text: string) => void;
  formatEnvBadge?: (raw: string) => string;
}
const envTone = () => "is-neutral";
const defaultFormatEnvBadge = (raw: string): string => raw.trim();

export const UserPromptCard = memo(function UserPromptCard({ msg, onEditInComposer, formatEnvBadge }: UserPromptCardProps) {
  const { pick } = useChatLang();
  const { shell } = useHostTransport();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [lbIdx, setLbIdx] = useState<number | null>(null);
  const displayText = useMemo(() => formatUserReplyDisplay(msg.text), [msg.text]);
  const summary = useMemo(() => extractPromptSummary(displayText), [displayText]);
  const envDisplay = useMemo(
    () => (summary.envBadge ? (formatEnvBadge ?? defaultFormatEnvBadge)(summary.envBadge) : null),
    [summary.envBadge, formatEnvBadge],
  );
  const imgs = useMemo(() => (msg.images ?? []).map((img) => ({ img, src: resolveChatImageSrc(img) })).filter((e) => e.src), [msg.images]);
  const lbImgs = useMemo<LightboxImage[]>(
    () => imgs.map(({ img, src }) => ({ id: img.assetId || img.id, src, url: img.url, previewUrl: img.previewUrl, label: img.name })),
    [imgs],
  );
  const handleCopy = () => {
    void shell.copyText(msg.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="msg-user-wrap flex flex-col items-end gap-1 pl-[52px]">
      {imgs.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5 max-w-full">
          {imgs.map(({ img, src }, i) => (
            <button key={img.assetId || img.id} type="button" className="msg-user-image-btn p-0 border border-chat-border-strong rounded-[10px] overflow-hidden bg-chat-card cursor-zoom-in block leading-none" onClick={() => setLbIdx(i)} title={pick(`View ${img.name}`, `点击放大查看 ${img.name}`)}>
              <img className="w-24 h-24 object-cover block" src={src} alt={img.name} loading="lazy" draggable={false} />
            </button>
          ))}
        </div>
      )}

      {msg.text && !summary.isLong && (
        <>
          <div className="msg-user-bubble"><RichEditorialText text={displayText} size="md" emphasizePlaceholders /></div>
          <div className="msg-user-actions inline-flex items-center gap-1">
            <button type="button" className={cx("hover-action-btn inline-flex items-center gap-1", copied && "is-copied text-chat-green")} onClick={handleCopy} title={pick("Copy message", "复制消息")}>
              {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
              <span>{copied ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
            </button>
            <button type="button" className="hover-action-btn" onClick={() => onEditInComposer(msg.text)} title={pick("Edit in composer", "填入输入框重编辑")}>{pick("Edit", "重编辑")}</button>
          </div>
        </>
      )}

      {msg.text && summary.isLong && (
        <div className="prompt-summary-card w-full max-w-full rounded-[14px_14px_5px_14px] border border-(--surface-user-border) bg-(--surface-user) overflow-hidden">
          <div className="px-3.5 pt-2.5 pb-1.5 flex flex-col gap-1.5">
            <div className="flex items-center flex-wrap gap-[5px] min-w-0">
              {envDisplay && summary.envBadge && (
                <span className={`prompt-meta-pill is-env ${envTone()} max-w-[200px] truncate`} title={pick(`Environment: ${envDisplay}`, `运行环境：${envDisplay}`)}>{envDisplay}</span>
              )}
              <span className="prompt-meta-pill tabular shrink-0">{summary.stepCount !== null ? pick(`${summary.stepCount} ${summary.stepCount === 1 ? "step" : "steps"}`, `共 ${summary.stepCount} 步`) : pick(`${summary.lineCount} ${summary.lineCount === 1 ? "line" : "lines"}`, `共 ${summary.lineCount} 行`)}</span>
            </div>
            <div className="text-[13.5px] font-semibold leading-[1.38] text-chat-text min-w-0 w-full break-words line-clamp-2" title={summary.title}>{summary.title}</div>
          </div>
          {!expanded && summary.previewLines.length > 0 && (
            <div className="prompt-summary-preview px-3.5 pb-2 flex flex-col gap-0.5">
              {summary.previewLines.map((l, i) => <div key={i} className="text-[12px] leading-[1.48] text-chat-secondary truncate">{l}</div>)}
            </div>
          )}
          {expanded && (
            <div className="px-3.5 pt-1.5 pb-2.5 border-t border-chat-border">
              <RichEditorialText text={displayText} size="md" emphasizePlaceholders />
            </div>
          )}
          <div className="flex items-center gap-1.5 py-[5px] pb-1.5 pl-3 pr-2.5 border-t border-chat-border bg-chat-surface/45">
            <button type="button" className="prompt-summary-toggle" aria-expanded={expanded} onClick={() => setExpanded((p) => !p)}>
              <span>{expanded ? pick("Collapse", "收起") : pick(`Expand (${summary.lineCount} ${summary.lineCount === 1 ? "line" : "lines"})`, `展开全文 (${summary.lineCount} 行)`)}</span>
              <ChevronDown className={cx("shrink-0 transition-transform duration-150", expanded && "rotate-180")} size={11} strokeWidth={1.8} aria-hidden="true" />
            </button>
            <span className="spacer" />
            <div className="inline-flex items-center gap-0.5">
              <button type="button" className={cx("prompt-action-btn inline-flex items-center gap-1", copied && "is-copied text-chat-green")} onClick={handleCopy} title={pick("Copy prompt", "复制用例原文")}>
                {copied ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
                <span>{copied ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
              </button>
              <button type="button" className="prompt-action-btn" onClick={() => onEditInComposer(msg.text)} title={pick("Edit in composer", "填入输入框重编辑")}>{pick("Edit", "重编辑")}</button>
            </div>
          </div>
        </div>
      )}

      {lbIdx !== null && lbImgs.length > 0 && <ImageLightbox images={lbImgs} initialIndex={lbIdx} onClose={() => setLbIdx(null)} />}
    </div>
  );
});
