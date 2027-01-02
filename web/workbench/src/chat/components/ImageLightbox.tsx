import { Dialog } from "@base-ui/react/dialog";
import { ChevronLeft, ChevronRight, Minus, Plus, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import { resolveChatImageSrc } from "../types";

export interface LightboxImage {
  id?: string; src?: string; url?: string; previewUrl?: string; dataBase64?: string;
  mimeType?: string; label?: string; caption?: string; badge?: string; timestamp?: string;
}

export const LIGHTBOX_MIN_ZOOM = 1;
export const LIGHTBOX_MAX_ZOOM = 4;
export const LIGHTBOX_ZOOM_STEP = 0.5;

interface LightboxViewState {
  readonly scale: number;
  readonly pan: { readonly x: number; readonly y: number };
}

const RESET_VIEW: LightboxViewState = { scale: LIGHTBOX_MIN_ZOOM, pan: { x: 0, y: 0 } };

export const clampLightboxZoom = (scale: number): number =>
  !Number.isFinite(scale) ? LIGHTBOX_MIN_ZOOM : Math.max(LIGHTBOX_MIN_ZOOM, Math.min(LIGHTBOX_MAX_ZOOM, scale));

function clampLightboxPan(
  pan: { readonly x: number; readonly y: number },
  scale: number,
  bounds: { readonly mediaW: number; readonly mediaH: number; readonly baseW: number; readonly baseH: number },
): { readonly x: number; readonly y: number } {
  if (scale <= LIGHTBOX_MIN_ZOOM + 0.001) return { x: 0, y: 0 };
  const contentW = bounds.baseW > 0 ? bounds.baseW : bounds.mediaW;
  const contentH = bounds.baseH > 0 ? bounds.baseH : bounds.mediaH;
  const maxX = Math.max(0, (contentW * scale - bounds.mediaW) / 2);
  const maxY = Math.max(0, (contentH * scale - bounds.mediaH) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, pan.x)),
    y: Math.max(-maxY, Math.min(maxY, pan.y)),
  };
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
  const [view, setView] = useState<LightboxViewState>(RESET_VIEW);
  const [isDragging, setIsDragging] = useState(false);
  const mediaRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPan: { readonly x: number; readonly y: number };
  } | null>(null);

  useEffect(() => setIndex(clampedInit), [clampedInit]);
  useEffect(() => setIndex((prev) => clampLightboxIndex(prev, safeCount)), [safeCount]);

  const safeIndex = clampLightboxIndex(index, safeCount);
  const current = images[safeIndex];
  const currentSrc = resolveLightboxImageSrc(current);
  const isVisible = Boolean(current && currentSrc);

  useEffect(() => {
    dragRef.current = null;
    setIsDragging(false);
    setView(RESET_VIEW);
  }, [safeIndex, currentSrc]);

  const readBounds = useCallback(() => {
    const media = mediaRef.current;
    const img = imgRef.current;
    return {
      mediaW: media?.clientWidth ?? 0,
      mediaH: media?.clientHeight ?? 0,
      baseW: img?.clientWidth ?? 0,
      baseH: img?.clientHeight ?? 0,
    };
  }, []);

  const zoomAtPoint = useCallback(
    (nextRawScale: number, anchorClientX?: number, anchorClientY?: number) => {
      setView((prev) => {
        const nextScale = clampLightboxZoom(nextRawScale);
        if (nextScale <= LIGHTBOX_MIN_ZOOM + 0.001) return RESET_VIEW;
        const bounds = readBounds();
        const mediaRect = mediaRef.current?.getBoundingClientRect();
        const cxOffset =
          mediaRect && anchorClientX !== undefined ? anchorClientX - (mediaRect.left + mediaRect.width / 2) : 0;
        const cyOffset =
          mediaRect && anchorClientY !== undefined ? anchorClientY - (mediaRect.top + mediaRect.height / 2) : 0;
        const ratio = nextScale / prev.scale;
        const rawPan = {
          x: cxOffset - (cxOffset - prev.pan.x) * ratio,
          y: cyOffset - (cyOffset - prev.pan.y) * ratio,
        };
        return { scale: nextScale, pan: clampLightboxPan(rawPan, nextScale, bounds) };
      });
    },
    [readBounds],
  );

  const step = useCallback(
    (d: number) => { if (safeCount > 1) setIndex((prev) => (clampLightboxIndex(prev, safeCount) + d + safeCount) % safeCount); },
    [safeCount],
  );

  useEffect(() => {
    const el = mediaRef.current;
    if (!isVisible || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const sensitivity = e.ctrlKey ? 0.01 : 0.0022;
      const factor = Math.exp(-e.deltaY * sensitivity);
      setView((prev) => {
        const nextScale = clampLightboxZoom(prev.scale * factor);
        if (nextScale <= LIGHTBOX_MIN_ZOOM + 0.001) return RESET_VIEW;
        const rect = el.getBoundingClientRect();
        const cxOffset = e.clientX - (rect.left + rect.width / 2);
        const cyOffset = e.clientY - (rect.top + rect.height / 2);
        const ratio = nextScale / prev.scale;
        const rawPan = {
          x: cxOffset - (cxOffset - prev.pan.x) * ratio,
          y: cyOffset - (cyOffset - prev.pan.y) * ratio,
        };
        return { scale: nextScale, pan: clampLightboxPan(rawPan, nextScale, readBounds()) };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [isVisible, readBounds]);

  useEffect(() => {
    if (!isVisible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (e.key === "ArrowLeft" && safeCount > 1) { e.preventDefault(); step(-1); }
      else if (e.key === "ArrowRight" && safeCount > 1) { e.preventDefault(); step(1); }
      else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomAtPoint(view.scale + LIGHTBOX_ZOOM_STEP); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomAtPoint(view.scale - LIGHTBOX_ZOOM_STEP); }
      else if (e.key === "0") { e.preventDefault(); setView(RESET_VIEW); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVisible, safeCount, step, view.scale, zoomAtPoint]);

  const handlePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (view.scale <= LIGHTBOX_MIN_ZOOM + 0.001) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without an active pointer ID.
      }
      dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startPan: view.pan };
      setIsDragging(true);
    },
    [view.pan, view.scale],
  );

  const handlePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      e.preventDefault();
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const bounds = readBounds();
      setView((prev) => ({
        ...prev,
        pan: clampLightboxPan({ x: drag.startPan.x + dx, y: drag.startPan.y + dy }, prev.scale, bounds),
      }));
    },
    [readBounds],
  );

  const handlePointerEnd = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore already-released capture.
    }
    setIsDragging(false);
  }, []);

  const handleDoubleClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (view.scale > LIGHTBOX_MIN_ZOOM + 0.01) setView(RESET_VIEW);
      else zoomAtPoint(2, e.clientX, e.clientY);
    },
    [view.scale, zoomAtPoint],
  );

  if (!isVisible || !current) return null;
  const hasMultiple = safeCount > 1;
  const isZoomed = view.scale > LIGHTBOX_MIN_ZOOM + 0.001;
  const zoomPct = Math.round(view.scale * 100);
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
        <Dialog.Viewport className="evidence-lightbox-viewport fixed inset-0 z-[10000] flex items-center justify-center p-7 pointer-events-none" data-theme={theme}>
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
              <div
                ref={mediaRef}
                className={cx("evidence-lightbox-media", isZoomed ? "is-zoomed" : "is-zoomable", isDragging && "is-dragging")}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onLostPointerCapture={handlePointerEnd}
                onDoubleClick={handleDoubleClick}
              >
                <img
                  ref={imgRef}
                  className={cx("evidence-lightbox-img max-w-full max-h-full min-h-0 min-w-0 rounded-[9px] object-contain bg-[#0d1117] block", isDragging && "is-dragging")}
                  src={currentSrc}
                  alt={altText}
                  draggable={false}
                  style={{ transform: `translate3d(${view.pan.x}px, ${view.pan.y}px, 0) scale(${view.scale})` }}
                />
              </div>
              {hasMultiple && (
                <button type="button" className="evidence-lightbox-nav is-next" onClick={() => step(1)} aria-label={pick("Next", "下一张")} title={pick("Next (→)", "下一张 (→)")}>
                  <ChevronRight size={16} strokeWidth={1.9} />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 w-full px-0.5 shrink-0 flex-wrap">
              {current.badge && <span className="text-[10.5px] font-semibold px-1.5 py-[1.5px] rounded-[5px] shrink-0 text-white/92 bg-white/14 tabular">{current.badge}</span>}
              {current.timestamp && <span className="text-[10.5px] font-medium px-1.5 py-[1.5px] rounded-[5px] shrink-0 text-[#7cc0ff] bg-[#0a84ff]/22 tabular">{current.timestamp}</span>}
              <div className="flex flex-col gap-px min-w-0 flex-1">
                {primaryText && <span className="text-[12px] font-medium truncate text-white/90" title={primaryText}>{primaryText}</span>}
                {secondaryText && <span className="text-[11px] truncate text-white/65" title={secondaryText}>{secondaryText}</span>}
              </div>
              <div className="evidence-lightbox-zoom-bar" role="group" aria-label={pick("Zoom controls", "缩放控制")}>
                <button type="button" className="evidence-lightbox-zoom-btn" disabled={view.scale <= LIGHTBOX_MIN_ZOOM + 0.001} onClick={() => zoomAtPoint(view.scale - LIGHTBOX_ZOOM_STEP)} aria-label={pick("Zoom out", "缩小")} title={pick("Zoom out (-)", "缩小 (-)")}>
                  <Minus size={12} strokeWidth={2} />
                </button>
                <button type="button" className="evidence-lightbox-zoom-btn is-readout tabular" disabled={!isZoomed} onClick={() => setView(RESET_VIEW)} aria-label={pick("Reset zoom", "重置缩放")} title={pick("Reset zoom (0)", "重置缩放 (0)")}>
                  {isZoomed ? <RotateCcw size={10} strokeWidth={2} /> : null}
                  <span>{zoomPct}%</span>
                </button>
                <button type="button" className="evidence-lightbox-zoom-btn" disabled={view.scale >= LIGHTBOX_MAX_ZOOM - 0.001} onClick={() => zoomAtPoint(view.scale + LIGHTBOX_ZOOM_STEP)} aria-label={pick("Zoom in", "放大")} title={pick("Zoom in (+)", "放大 (+)")}>
                  <Plus size={12} strokeWidth={2} />
                </button>
              </div>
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
