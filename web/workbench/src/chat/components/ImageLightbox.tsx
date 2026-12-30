import { Dialog } from "@base-ui/react/dialog";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { resolveChatImageSrc } from "../types";

export interface LightboxImage {
  id?: string; src?: string; url?: string; previewUrl?: string; dataBase64?: string;
  mimeType?: string; label?: string; caption?: string; badge?: string; timestamp?: string;
}

export const resolveLightboxImageSrc = (item?: LightboxImage | null): string =>
  item ? resolveChatImageSrc({ url: item.url, previewUrl: item.previewUrl || item.src, dataBase64: item.dataBase64, mimeType: item.mimeType || "image/jpeg" }) : "";

export const clampLightboxIndex = (index: number, count: number): number =>
  !Number.isFinite(count) || count <= 0 ? 0 : Math.max(0, Math.min(Number.isFinite(index) ? Math.trunc(index) : 0, count - 1));

export function stableImageKey(src: string, idx: number, prefix = "img"): string {
  let h = 2166136261;
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}-${idx}-${src.length}-${(h >>> 0).toString(36)}`;
}

const INTERNAL_FRAME_PATH_RE = /^(?:(?:源帧\s+)?(?:[\w./-]*\/)?(?:frames\/[^\s]+|roi_[^\s]+\.(?:png|jpe?g|webp))(?:\s*·\s*)?)+$/i;

export function isEllipsisPrefixOf(label: string, caption: string): boolean {
  const l = label.trim();
  const c = caption.trim();
  if (!l || !c) return false;
  const prefix = l.endsWith("…") ? l.slice(0, -1).trimEnd() : l.endsWith("...") ? l.slice(0, -3).trimEnd() : "";
  return Boolean(prefix) && c.startsWith(prefix);
}

export function ImageLightbox({ images, initialIndex = 0, onClose }: { images: LightboxImage[]; initialIndex?: number; onClose: () => void }) {
  const { pick } = useChatLang();
  const safeCount = images.length;
  const clampedInit = clampLightboxIndex(initialIndex, safeCount);
  const [index, setIndex] = useState(clampedInit);

  useEffect(() => setIndex(clampedInit), [clampedInit]);
  useEffect(() => setIndex((prev) => clampLightboxIndex(prev, safeCount)), [safeCount]);

  const safeIndex = clampLightboxIndex(index, safeCount);
  const step = useCallback(
    (d: number) => { if (safeCount > 1) setIndex((prev) => (clampLightboxIndex(prev, safeCount) + d + safeCount) % safeCount); },
    [safeCount],
  );
  const current = images[safeIndex];
  const currentSrc = resolveLightboxImageSrc(current);
  const isVisible = Boolean(current && currentSrc);

  useEffect(() => {
    if (!isVisible || safeCount <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVisible, safeCount, step]);

  if (!isVisible || !current) return null;
  const hasMultiple = safeCount > 1;
  const trimmedLabel = current.label?.trim() || "";
  const trimmedCaption = current.caption?.trim() || "";
  const hasReadableLabel = Boolean(trimmedLabel && !INTERNAL_FRAME_PATH_RE.test(trimmedLabel));
  const visibleCaption =
    trimmedCaption && trimmedCaption !== trimmedLabel && !(hasReadableLabel && INTERNAL_FRAME_PATH_RE.test(trimmedCaption))
      ? trimmedCaption
      : null;
  const isTruncatedCaptionLabel = Boolean(visibleCaption && isEllipsisPrefixOf(trimmedLabel, visibleCaption));
  const primaryText = isTruncatedCaptionLabel ? visibleCaption : (trimmedLabel || null);
  const secondaryText = isTruncatedCaptionLabel ? null : visibleCaption;
  const altText = primaryText || secondaryText || pick("Image preview", "预览图片");
  const theme = typeof document !== "undefined"
    ? document.querySelector<HTMLElement>(".chat-root")?.dataset.theme || document.documentElement.dataset.theme || undefined
    : undefined;

  return (
    <Dialog.Root
      open={isVisible}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="evidence-lightbox-backdrop" data-theme={theme} />
        <Dialog.Viewport className="fixed inset-0 z-[10000] flex items-center justify-center p-7 pointer-events-none">
          <Dialog.Popup className="evidence-lightbox-card pointer-events-auto outline-none" aria-label={pick(`Image preview: ${altText}`, `预览图片：${altText}`)}>
            <Dialog.Close className="evidence-lightbox-close" aria-label={pick("Close preview", "关闭大图预览")} title={pick("Close (Esc)", "关闭 (Esc)")}>
              <X size={14} strokeWidth={1.9} />
            </Dialog.Close>
            <div className={cx("evidence-lightbox-stage", hasMultiple && "has-nav")}>
              {hasMultiple && (
                <button type="button" className="evidence-lightbox-nav is-prev" onClick={() => step(-1)} aria-label={pick("Previous", "上一张")} title={pick("Previous (←)", "上一张 (←)")}>
                  <ChevronLeft size={16} strokeWidth={1.9} />
                </button>
              )}
              <div className="evidence-lightbox-media">
                <img className="max-w-full max-h-full min-h-0 min-w-0 rounded-[9px] object-contain bg-[#0d1117] block" src={currentSrc} alt={altText} draggable={false} />
              </div>
              {hasMultiple && (
                <button type="button" className="evidence-lightbox-nav is-next" onClick={() => step(1)} aria-label={pick("Next", "下一张")} title={pick("Next (→)", "下一张 (→)")}>
                  <ChevronRight size={16} strokeWidth={1.9} />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 w-full px-0.5 shrink-0">
              {current.badge && <span className="text-[10.5px] font-semibold px-1.5 py-[1.5px] rounded-[5px] shrink-0 text-white/92 bg-white/14 tabular">{current.badge}</span>}
              {current.timestamp && <span className="text-[10.5px] font-medium px-1.5 py-[1.5px] rounded-[5px] shrink-0 text-[#7cc0ff] bg-[#0a84ff]/22 tabular">{current.timestamp}</span>}
              <div className="flex flex-col gap-px min-w-0">
                {primaryText && <span className="text-[12px] font-medium truncate text-white/90" title={primaryText}>{primaryText}</span>}
                {secondaryText && <span className="text-[11px] truncate text-white/65" title={secondaryText}>{secondaryText}</span>}
              </div>
              <span className="spacer" />
              {hasMultiple && <span className="text-[11px] font-medium shrink-0 text-white/70 tabular">{safeIndex + 1} / {safeCount}</span>}
            </div>
            {hasMultiple && safeCount <= 12 && (
              <div className="evidence-lightbox-strip flex items-center gap-1.5 max-w-full overflow-x-auto pt-0.5 shrink-0" role="tablist" aria-label={pick("Images", "图片列表")}>
                {images.map((item, idx) => {
                  const itemSrc = resolveLightboxImageSrc(item);
                  const thumbTitle = (item.label && item.caption && isEllipsisPrefixOf(item.label, item.caption) ? item.caption.trim() : item.label?.trim()) || pick(`Image ${idx + 1}`, `第 ${idx + 1} 张`);
                  return (
                    <button key={item.id || stableImageKey(itemSrc, idx, "lb")} type="button" role="tab" aria-selected={idx === safeIndex} className={cx("evidence-lightbox-dot-thumb", idx === safeIndex && "is-active")} onClick={() => setIndex(idx)} title={thumbTitle}>
                      <img className="w-full h-full object-cover block" src={itemSrc} alt={thumbTitle} loading="lazy" draggable={false} />
                    </button>
                  );
                })}
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
