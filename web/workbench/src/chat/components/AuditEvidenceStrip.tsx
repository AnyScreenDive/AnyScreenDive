import { ChevronDown, Crop, Image as ImageIcon, Table2 } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n.ts";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { isStageSuperseded, type SwiftCrossStageLedgerEntry, type SwiftRoiCropItem, type SwiftRunCard } from "../types";
import { ImageLightbox, stableImageKey, type LightboxImage } from "./ImageLightbox";

const isValidBox = (b?: readonly number[] | null): b is readonly [number, number, number, number] =>
  Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && Number.isFinite(v));

export function collectRunRoiCrops(card: Pick<SwiftRunCard, "roiCrops" | "stages">): SwiftRoiCropItem[] {
  const byPath = new Map<string, SwiftRoiCropItem>();
  const order: string[] = [];
  const upsert = (crop: SwiftRoiCropItem, fallbackStage?: number) => {
    const p = typeof crop?.cropPath === "string" ? crop.cropPath.trim() : "";
    if (!p) return;
    const prev = byPath.get(p);
    const norm: SwiftRoiCropItem = { ...crop, cropPath: p, stageIndex: crop.stageIndex ?? fallbackStage ?? null };
    if (!prev) { order.push(p); byPath.set(p, norm); return; }
    byPath.set(p, {
      framePath: norm.framePath ?? prev.framePath,
      frameUrl: norm.frameUrl ?? prev.frameUrl,
      cropPath: prev.cropPath,
      cropUrl: norm.cropUrl ?? prev.cropUrl,
      boxNorm: Array.isArray(norm.boxNorm) && norm.boxNorm.length === 4 ? norm.boxNorm : prev.boxNorm,
      scale: typeof norm.scale === "number" && Number.isFinite(norm.scale) && norm.scale > 0 ? norm.scale : prev.scale,
      purpose: norm.purpose || prev.purpose,
      stageIndex: norm.stageIndex ?? prev.stageIndex,
    });
  };
  for (const c of card.roiCrops ?? []) upsert(c);
  for (const st of card.stages ?? []) if (!isStageSuperseded(st)) for (const c of st.roiCrops ?? []) upsert(c, st.index);
  return order.map((p) => byPath.get(p)!);
}

export const collectRunCrossStageLedger = (card: Pick<SwiftRunCard, "crossStageLedger">): SwiftCrossStageLedgerEntry[] =>
  (Array.isArray(card.crossStageLedger) ? card.crossStageLedger : []).filter(
    (e) => Boolean(e && typeof e.key === "string" && e.key.trim() && typeof e.value === "string" && e.value.trim()),
  );

export const formatBoxNormHint = (boxNorm?: readonly number[] | null): string | null =>
  isValidBox(boxNorm) ? `[${boxNorm.map((v) => Math.min(1, Math.max(0, v)).toFixed(2)).join(", ")}]` : null;

export const formatScaleBadge = (scale?: number | null): string =>
  typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0 || Math.abs(scale - 1.0) < 0.01 ? "1:1" : `${scale.toFixed(1)}×`;

export function formatBoxNormTitle(boxNorm?: readonly number[] | null, scale?: number | null): string {
  const parts = isValidBox(boxNorm)
    ? [chatPick(
      `Normalized region x ${Math.round(boxNorm[0] * 100)}%–${Math.round(boxNorm[2] * 100)}%, y ${Math.round(boxNorm[1] * 100)}%–${Math.round(boxNorm[3] * 100)}%`,
      `归一化区域 x ${Math.round(boxNorm[0] * 100)}%–${Math.round(boxNorm[2] * 100)}%, y ${Math.round(boxNorm[1] * 100)}%–${Math.round(boxNorm[3] * 100)}%`,
    )]
    : [];
  if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
    parts.push(chatPick(`${formatScaleBadge(scale)} native`, `${formatScaleBadge(scale)} 原像素`));
  }
  return parts.join(" · ");
}

export const formatLedgerSourceMeta = (source?: string | null) =>
  typeof source === "string" && source.trim().toLowerCase() === "tool"
    ? { label: chatPick("Tool", "工具"), isTool: true }
    : { label: chatPick("Visual", "视觉"), isTool: false };

export function buildRoiCropLightboxImages(crops: readonly SwiftRoiCropItem[], resolveUrl: (r: string) => string = (r) => r) {
  const images: LightboxImage[] = [];
  const indexByCropIdx = new Map<number, number>();
  crops.forEach((c, i) => {
    const raw = (c.cropUrl ?? "").trim() || (c.frameUrl ?? "").trim();
    const url = raw ? resolveUrl(raw) : "";
    if (!url) return;
    indexByCropIdx.set(i, images.length);
    const purpose = c.purpose?.trim() || "";
    images.push({
      id: stableImageKey(`${c.cropPath}|${url}`, i, "m4-roi"), url,
      badge: `${typeof c.stageIndex === "number" && c.stageIndex > 0 ? chatPick(`Stage ${c.stageIndex} · `, `阶段 ${c.stageIndex} · `) : ""}${chatPick(`${formatScaleBadge(c.scale)} HD`, `${formatScaleBadge(c.scale)} 高清`)}`,
      timestamp: formatBoxNormHint(c.boxNorm) ?? undefined,
      label: purpose || c.cropPath,
      caption: purpose ? undefined : (c.framePath && c.framePath !== c.cropPath ? chatPick(`Source frame ${c.framePath}`, `源帧 ${c.framePath}`) : undefined),
    });
  });
  return { images, indexByCropIdx };
}

export function buildLedgerFrameLightboxImages(entries: readonly SwiftCrossStageLedgerEntry[], resolveUrl: (r: string) => string = (r) => r) {
  const images: LightboxImage[] = [];
  const indexByEntryIdx = new Map<number, number>();
  entries.forEach((e, i) => {
    const raw = (e.frameUrl ?? "").trim();
    const url = raw ? resolveUrl(raw) : "";
    if (!url) return;
    indexByEntryIdx.set(i, images.length);
    images.push({
      id: stableImageKey(`${e.key}|${e.stageIndex}|${url}`, i, "m4-ledger"), url,
      badge: `${e.stageIndex > 0 ? chatPick(`Stage ${e.stageIndex}`, `阶段 ${e.stageIndex}`) : chatPick("Cross-stage", "跨页")} · ${formatLedgerSourceMeta(e.source).label}`,
      label: `${e.key} = ${e.value}`, caption: e.framePath || undefined,
    });
  });
  return { images, indexByEntryIdx };
}

function useHorizontalFadeRight(depsKey: string | number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [hasFadeRight, setHasFadeRight] = useState(false);
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = el.scrollWidth - el.scrollLeft - el.clientWidth > 2;
    setHasFadeRight((cur) => (cur === next ? cur : next));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      setHasFadeRight(false);
      return;
    }
    update();
    const raf = window.requestAnimationFrame(update);
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      ro?.disconnect();
    };
  }, [depsKey, update]);
  return { ref, hasFadeRight, onScroll: update };
}

export const AuditEvidenceStrip = memo(function AuditEvidenceStrip({
  card,
}: { card: Pick<SwiftRunCard, "roiCrops" | "crossStageLedger" | "stages"> }) {
  const { isZh } = useChatLang();
  const transport = useHostTransport();
  const roiCrops = useMemo(() => collectRunRoiCrops(card), [card]);
  const ledger = useMemo(() => collectRunCrossStageLedger(card), [card]);
  const [ledgerExpanded, setLedgerExpanded] = useState(() => ledger.length > 0 && ledger.length <= 6);
  const [lightbox, setLightbox] = useState<{ images: LightboxImage[]; initialIndex: number } | null>(null);
  const roiLb = useMemo(() => buildRoiCropLightboxImages(roiCrops, (u) => transport.resolveMediaUrl(u)), [roiCrops, transport]);
  const ledgerLb = useMemo(() => buildLedgerFrameLightboxImages(ledger, (u) => transport.resolveMediaUrl(u)), [ledger, transport]);
  const roiFade = useHorizontalFadeRight(roiCrops.length);
  const ledgerFade = useHorizontalFadeRight(ledgerExpanded ? `${ledger.length}:${ledgerLb.images.length}` : "");
  const stageSpan = useMemo(() => {
    const ss = ledger.map((e) => e.stageIndex).filter((n) => Number.isFinite(n) && n > 0);
    if (!ss.length) return null;
    const lo = Math.min(...ss);
    const hi = Math.max(...ss);
    return lo === hi ? chatPick(`Stage ${lo}`, `阶段 ${lo}`) : chatPick(`Stages ${lo}–${hi}`, `阶段 ${lo}–${hi}`);
  }, [ledger, isZh]);
  const isSingleStageLedger = useMemo(() => {
    if (!ledger.length) return false;
    const first = ledger[0]!.stageIndex;
    return Number.isFinite(first) && first > 0 && ledger.every((e) => e.stageIndex === first);
  }, [ledger]);

  if (!roiCrops.length && !ledger.length) return null;

  return (
    <div className="m4-evidence-strip flex flex-col gap-2 min-w-0 max-w-full pt-2 border-t border-chat-border" role="region" aria-label={chatPick("Visual evidence and cross-stage ledger", "视觉取证与跨页账本")}>
      {roiCrops.length > 0 && (
        <section className="flex flex-col gap-1.5 min-w-0" aria-label={chatPick("1:1 HD crop review", "1:1 高清裁切复核")}>
          <div className="flex items-center gap-[5px] min-w-0 flex-wrap">
            <span className="inline-flex items-center justify-center shrink-0 text-(--m4-roi-accent)" aria-hidden="true"><Crop size={12} strokeWidth={1.7} /></span>
            <span className="text-[11.5px] font-semibold text-chat-text">{chatPick("1:1 HD crop review", "1:1 高清裁切复核")}</span>
            <span className="inline-flex items-center justify-center min-w-[18px] h-4 px-1.5 rounded-full bg-chat-pill text-chat-secondary text-[10px] font-semibold tabular">{roiCrops.length}</span>
            {roiLb.images.length > 0 && <span className="ml-auto text-[10.5px] text-chat-tertiary">{chatPick("Click to zoom", "点击放大原图")}</span>}
          </div>
          <div
            ref={roiFade.ref}
            onScroll={roiFade.onScroll}
            className={cx("m4-roi-strip flex gap-[7px] overflow-x-auto p-px pb-0.5 min-w-0", roiFade.hasFadeRight && "has-fade-right")}
            role="list"
          >
            {roiCrops.map((crop, idx) => {
              const rawThumb = (crop.cropUrl ?? "").trim() || (crop.frameUrl ?? "").trim();
              const thumbSrc = rawThumb ? transport.resolveMediaUrl(rawThumb) : "";
              const lbIdx = roiLb.indexByCropIdx.get(idx);
              const boxHint = formatBoxNormHint(crop.boxNorm);
              const scaleTag = formatScaleBadge(crop.scale);
              const label = crop.purpose || crop.cropPath;
              const title = [label, formatBoxNormTitle(crop.boxNorm, crop.scale), crop.framePath ? chatPick(`Source: ${crop.framePath}`, `源帧：${crop.framePath}`) : ""].filter(Boolean).join(" · ");
              const body = (
                <>
                  <div className="relative w-full h-[68px] rounded-[6px] overflow-hidden bg-(--m4-thumb-bg) border border-chat-border flex items-center justify-center">
                    {thumbSrc ? <img className="w-full h-full object-contain block" src={thumbSrc} alt={label} loading="lazy" draggable={false} />
                      : <span className="font-chat-mono text-[11px] font-semibold text-chat-tertiary" aria-hidden="true">{scaleTag}</span>}
                    <span className="absolute top-1 right-1 px-1 py-px rounded font-chat-mono text-[9.5px] font-semibold leading-[1.3] text-white bg-[#0f1014]/72 tabular">{scaleTag}</span>
                    {typeof crop.stageIndex === "number" && crop.stageIndex > 0 && (
                      <span className="absolute top-1 left-1 px-1 py-px rounded text-[9.5px] font-semibold leading-[1.3] text-white bg-[#4f46e5]/86 tabular">{chatPick(`Stage ${crop.stageIndex}`, `阶段 ${crop.stageIndex}`)}</span>
                    )}
                  </div>
                  <div className="flex flex-col gap-0.5 min-w-0 px-px">
                    <span className="text-[11px] font-medium leading-[1.3] text-chat-text line-clamp-2">{label}</span>
                    {boxHint && <span className="font-chat-mono text-[9.5px] leading-[1.25] truncate text-chat-tertiary tabular">{boxHint}</span>}
                  </div>
                </>
              );
              const k = stableImageKey(crop.cropPath, idx, "roi-card");
              return lbIdx !== undefined ? (
                <button key={k} type="button" role="listitem" className="m4-roi-card is-clickable" title={chatPick(`Inspect full image · ${title}`, `点击查看大图 · ${title}`)} aria-label={chatPick(`Zoom 1:1 crop: ${label}`, `放大查看 1:1 裁切：${label}`)} onClick={() => setLightbox({ images: roiLb.images, initialIndex: lbIdx })}>{body}</button>
              ) : <div key={k} role="listitem" className="m4-roi-card" title={title}>{body}</div>;
            })}
          </div>
        </section>
      )}
      {ledger.length > 0 && (
        <section className="flex flex-col gap-1.5 min-w-0" aria-label={chatPick("Cross-stage ledger", "跨页账本核对")}>
          <div className="rounded-[9px] border border-chat-border bg-chat-card overflow-hidden min-w-0">
            <button type="button" className="m4-ledger-toggle w-full flex items-center gap-1.5 px-[9px] py-[7px] border-0 bg-transparent text-chat-text text-left cursor-pointer outline-none" aria-expanded={ledgerExpanded} onClick={() => setLedgerExpanded((p) => !p)}>
              <span className="inline-flex items-center justify-center shrink-0 text-(--m4-ledger-accent)" aria-hidden="true"><Table2 size={12} strokeWidth={1.6} /></span>
              <span className="text-[11.5px] font-semibold text-chat-text">{chatPick("Cross-stage ledger", "跨页账本核对")}</span>
              <span className="inline-flex items-center justify-center min-w-[18px] h-4 px-1.5 rounded-full bg-chat-pill text-chat-secondary text-[10px] font-semibold tabular">{chatPick(`${ledger.length} ${ledger.length === 1 ? "item" : "items"}`, `${ledger.length} 项`)}</span>
              {stageSpan && <span className="px-1.5 py-px rounded-full bg-(--m4-ledger-soft) text-(--m4-ledger-accent) text-[10px] font-semibold tabular">{stageSpan}</span>}
              <span className="spacer" />
              <ChevronDown className={cx("text-chat-tertiary shrink-0 transition-transform duration-150", ledgerExpanded && "rotate-180")} size={11} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {ledgerExpanded && (
              <div
                ref={ledgerFade.ref}
                onScroll={ledgerFade.onScroll}
                className={cx("m4-ledger-table-wrap border-t border-chat-border bg-chat-surface overflow-x-auto", ledgerFade.hasFadeRight && "has-fade-right")}
              >
                <table className="m4-ledger-table">
                  <thead>
                    <tr><th scope="col">{chatPick("Key", "字段")}</th><th scope="col">{chatPick("Value", "核对值")}</th><th scope="col">{isSingleStageLedger ? chatPick("Source", "来源") : chatPick("Stage", "阶段")}</th>{ledgerLb.images.length > 0 && <th scope="col">{chatPick("Frame", "参考帧")}</th>}</tr>
                  </thead>
                  <tbody>
                    {ledger.map((e, i) => {
                      const sm = formatLedgerSourceMeta(e.source);
                      const lbIdx = ledgerLb.indexByEntryIdx.get(i);
                      return (
                        <tr key={`${e.stageIndex}:${e.key}:${e.value}:${i}`}>
                          <td className="font-medium text-chat-secondary min-w-[96px] max-w-[180px] whitespace-normal break-words" title={e.key}>{e.key}</td>
                          <td className="m4-ledger-value tabular" title={e.value}>{e.value}</td>
                          <td className="whitespace-nowrap">
                            {!isSingleStageLedger && (
                              <span className="inline-flex items-center px-[5px] py-px rounded bg-chat-pill text-chat-secondary text-[10px] font-semibold mr-1 tabular">{e.stageIndex > 0 ? chatPick(`Stage ${e.stageIndex}`, `阶段 ${e.stageIndex}`) : "—"}</span>
                            )}
                            <span className={cx("inline-flex items-center px-[5px] py-px rounded text-[9.5px] font-semibold", sm.isTool ? "bg-(--m4-ledger-soft) text-(--m4-ledger-accent)" : "bg-chat-accent-soft text-chat-accent-text")} title={sm.isTool ? chatPick("Source: deterministic tool output", "来源：确定性工具返回") : chatPick("Source: multimodal visual extraction", "来源：多模态视觉提取")}>{sm.label}</span>
                          </td>
                          {ledgerLb.images.length > 0 && (
                            <td className="whitespace-nowrap text-right">
                              {lbIdx !== undefined ? (
                                <button type="button" className="m4-ledger-frame-btn" title={chatPick(`View frame: ${e.framePath || `Stage ${e.stageIndex}`}`, `查看参考帧：${e.framePath || `阶段 ${e.stageIndex}`}`)} aria-label={chatPick(`Preview frame for ${e.key}`, `预览 ${e.key} 参考帧`)} onClick={() => setLightbox({ images: ledgerLb.images, initialIndex: lbIdx })}>
                                  <ImageIcon size={11} strokeWidth={1.6} aria-hidden="true" /><span>{chatPick("Frame", "帧")}</span>
                                </button>
                              ) : <span className="text-chat-tertiary">—</span>}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}
      {lightbox && <ImageLightbox images={lightbox.images} initialIndex={lightbox.initialIndex} onClose={() => setLightbox(null)} />}
    </div>
  );
});
