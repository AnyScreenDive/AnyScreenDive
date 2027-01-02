import { AlertTriangle, ChevronDown, ChevronUp, Maximize2, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { useHostTransport } from "../transport";
import { cx } from "../lib/ui";
import type { SwiftKeyPointReviewItem, SwiftReviewEvidenceFrame, SwiftStageReviewItem, SwiftStrongReview } from "../types";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";

interface LightboxPayload { images: LightboxImage[]; initialIndex: number }
const vText = (p: boolean | null | undefined) =>
  p === true ? chatPick("Pass", "通过") : p === false ? chatPick("Fail", "未通过") : chatPick("Unreviewed", "未审");

function ReviewEvidenceRow({
  stageIndex, frames, onSeekEvidence, onInspectFrame,
}: {
  stageIndex: number; frames: SwiftReviewEvidenceFrame[];
  onSeekEvidence?: (si: number, t: number | null, f: string | null) => void;
  onInspectFrame: (p: LightboxPayload) => void;
}) {
  useChatLang();
  const transport = useHostTransport();
  const resolveUrl = (raw?: string | null) => (raw ? transport.resolveMediaUrl(raw) : null);
  const [showAll, setShowAll] = useState(false);
  const cited = frames.filter((f) => Boolean(f.isCited));
  const hasSubset = cited.length > 0 && frames.length > cited.length + 1;
  const visible = !hasSubset || showAll ? frames : frames.slice(0, Math.max(cited.length, 3));
  const openAt = (targetIdx: number) => {
    const imgs: LightboxImage[] = [];
    let mapped = 0;
    frames.forEach((f, idx) => {
      const src = resolveUrl(f.frameURLString);
      if (!src) return;
      if (idx === targetIdx) mapped = imgs.length;
      imgs.push({
        src,
        badge: f.isCited ? chatPick(`S${stageIndex} · Key evidence`, `S${stageIndex} · 核心证据`) : `S${stageIndex}`,
        label: f.label,
        timestamp: typeof f.videoTimeSec === "number" && Number.isFinite(f.videoTimeSec) ? `${f.videoTimeSec.toFixed(1)}s` : undefined,
      });
    });
    if (imgs.length) onInspectFrame({ images: imgs, initialIndex: mapped });
  };
  return (
    <div className="review-evidence-row flex flex-nowrap gap-1.5 overflow-x-auto pt-[3px]">
      {visible.map((f, idx) => {
        const hasTime = typeof f.videoTimeSec === "number" && Number.isFinite(f.videoTimeSec);
        const resolvedFrame = resolveUrl(f.frameURLString);
        const hasImg = Boolean(resolvedFrame);
        return (
          <div
            key={`${f.framePath}-${idx}`}
            className={cx("review-evidence-chip", f.isCited && "is-cited")}
            title={hasTime
              ? chatPick(
                `Jump to ${f.videoTimeSec!.toFixed(1)}s${hasImg ? " · double-click to zoom" : ""}`,
                `点击跳转到 ${f.videoTimeSec!.toFixed(1)}s${hasImg ? " · 双击放大截图" : ""}`,
              )
              : f.label}
          >
            <button
              type="button" className="review-evidence-main inline-flex items-center gap-1.5 border-0 bg-transparent text-chat-text p-[3px] pr-1.5 cursor-pointer min-w-0"
              onClick={() => onSeekEvidence?.(stageIndex, hasTime ? f.videoTimeSec! : null, resolvedFrame)}
              onDoubleClick={() => hasImg && openAt(idx)}
            >
              {hasImg && <img className="review-evidence-thumb" src={resolvedFrame!} alt={f.label} loading="lazy" draggable={false} />}
              <span className="flex flex-col items-start gap-px min-w-0 pl-0.5">
                <span className="inline-flex items-center gap-1">
                  {f.isCited && <span className="text-[11px] font-semibold px-1 py-px rounded bg-chat-accent text-white leading-[1.2]">{chatPick("Key", "核心")}</span>}
                  {hasTime && <span className="text-[11px] font-semibold text-chat-accent-text leading-[1.2] tabular">{f.videoTimeSec!.toFixed(1)}s</span>}
                </span>
                <span className="text-[11px] text-chat-secondary truncate max-w-[120px] leading-[1.25]">{f.label}</span>
              </span>
            </button>
            {hasImg && (
              <button
                type="button" className="review-evidence-zoom"
                onClick={(e) => { e.stopPropagation(); openAt(idx); }}
                aria-label={chatPick(`Zoom ${f.label}`, `放大查看 ${f.label}`)}
                title={chatPick("Zoom evidence screenshot", "放大查看证据截图")}
              >
                <Maximize2 size={10} strokeWidth={1.7} aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
      {hasSubset && (
        <button type="button" className="review-more-frames-btn inline-flex items-center px-2 py-1 rounded-[7px] border border-dashed border-chat-border-strong bg-transparent text-chat-secondary text-[11px] cursor-pointer shrink-0 tabular" onClick={() => setShowAll((v) => !v)}>
          {showAll
            ? chatPick("Key frames only", "仅看核心帧")
            : chatPick(`+${frames.length - visible.length} more frames`, `+${frames.length - visible.length} 过程帧`)}
        </button>
      )}
    </div>
  );
}

function ReviewKeyPointList({ stageIndex, kpReviews }: { stageIndex: number; kpReviews: SwiftKeyPointReviewItem[] }) {
  const { pick } = useChatLang();
  const [showAgreed, setShowAgreed] = useState(false);
  const diffs = kpReviews.filter((k) => !k.agrees || !k.reviewedPassed);
  const agreed = kpReviews.filter((k) => k.agrees && k.reviewedPassed);
  const fold = diffs.length > 0 && agreed.length > 0;
  return (
    <div className="flex flex-col gap-1 mt-0.5 pl-1.5 border-l-[1.5px] border-chat-border">
      {(fold && !showAgreed ? diffs : kpReviews).map((kp) => (
        <div key={`${stageIndex}-${kp.index}`} className={cx("px-[7px] py-[5px] rounded-[6px] border flex flex-col gap-0.5", !kp.agrees ? "border-(--warn-border) bg-(--warn-bg)" : kp.reviewedPassed ? "bg-chat-surface border-chat-border" : "bg-chat-surface border-(--red-border)")}>
          <div className="flex items-start gap-[5px]">
            <span className="text-[11px] font-semibold text-chat-tertiary shrink-0 tabular">S{stageIndex}.{kp.index}</span>
            <span className="text-[11px] text-chat-text flex-1 min-w-0 leading-[1.35]">{kp.point}</span>
            <span className={`review-diff-chip ${kp.agrees ? "is-agree" : "is-diff"}`}>
              {kp.agrees
                ? pick(`Agreed · ${vText(kp.reviewedPassed)}`, `一致 · ${vText(kp.reviewedPassed)}`)
                : pick(`Diff: ${vText(kp.originalPassed)} → ${vText(kp.reviewedPassed)}`, `分歧：${vText(kp.originalPassed)} → ${vText(kp.reviewedPassed)}`)}
            </span>
          </div>
          {kp.observed && <div className="text-[11px] text-chat-tertiary leading-[1.35]">{pick(`Observed: ${kp.observed}`, `所见：${kp.observed}`)}</div>}
          {kp.reason && kp.reason !== kp.observed && <div className="text-[11px] text-chat-secondary leading-[1.35]">{kp.reason}</div>}
        </div>
      ))}
      {fold && (
        <button type="button" className="review-kp-toggle text-[11px] py-0.5 tabular" onClick={() => setShowAgreed((v) => !v)}>
          {showAgreed
            ? pick(`Hide ${agreed.length} agreed assertion(s)`, `收起其余 ${agreed.length} 项一致通过断言`)
            : pick(`Show ${agreed.length} agreed assertion(s)`, `展开其余 ${agreed.length} 项一致通过断言`)}
        </button>
      )}
    </div>
  );
}

function ReviewItemRow({
  item, onSeekEvidence, onInspectFrame,
}: { item: SwiftStageReviewItem; onSeekEvidence?: (si: number, t: number | null, f: string | null) => void; onInspectFrame: (p: LightboxPayload) => void }) {
  const { pick } = useChatLang();
  const kps = item.keyPointReviews ?? [];
  const diffKps = kps.filter((k) => !k.agrees).length;
  const diffLabel = item.agrees
    ? pick(`Agreed · ${vText(item.reviewedPassed)}`, `一致 · ${vText(item.reviewedPassed)}`)
    : item.originalPassed === item.reviewedPassed && diffKps > 0
      ? pick(`Sub-item diff · ${diffKps}`, `细分分歧 · ${diffKps} 项`)
      : pick(`Diff: ${vText(item.originalPassed)} → ${vText(item.reviewedPassed)}`, `分歧：${vText(item.originalPassed)} → ${vText(item.reviewedPassed)}`);
  return (
    <div className={`review-row ${item.agrees ? "is-agree" : "is-diff"}`}>
      <div className="flex items-center gap-1.5">
        <span className="text-[11px] font-semibold text-chat-secondary tabular">S{item.stageIndex}</span>
        <span className={`review-diff-chip ${item.agrees ? "is-agree" : "is-diff"}`}>{diffLabel}</span>
        {kps.length > 0 && <span className="ml-auto text-[11px] text-chat-tertiary tabular">{pick(`${kps.filter((k) => k.reviewedPassed).length}/${kps.length} passed`, `${kps.filter((k) => k.reviewedPassed).length}/${kps.length} 项通过`)}</span>}
      </div>
      {item.observed && !kps.length && <div className="text-[11px] leading-[1.38] text-chat-tertiary">{pick(`Observed: ${item.observed}`, `所见：${item.observed}`)}</div>}
      <div className="text-[11.5px] leading-[1.4] text-chat-secondary">{item.reason}</div>
      {kps.length > 0 && <ReviewKeyPointList stageIndex={item.stageIndex} kpReviews={kps} />}
      {item.evidenceFrames && item.evidenceFrames.length > 0 && (
        <ReviewEvidenceRow stageIndex={item.stageIndex} frames={item.evidenceFrames} onSeekEvidence={onSeekEvidence} onInspectFrame={onInspectFrame} />
      )}
    </div>
  );
}

export function StrongReviewCard({ review, onSeekEvidence }: { review: SwiftStrongReview; onSeekEvidence?: (si: number, t: number | null, f: string | null) => void }) {
  const { pick } = useChatLang();
  const [expanded, setExpanded] = useState(review.status === "discrepant");
  const [showAgree, setShowAgree] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxPayload | null>(null);
  useEffect(() => {
    if (review.status === "discrepant") { setExpanded(true); setShowAgree(false); }
    else if (review.status === "confirmed") setExpanded(false);
  }, [review.status]);
  const items = review.items ?? [];
  const diffs = items.filter((i) => !i.agrees);
  const agrees = items.filter((i) => i.agrees);
  return (
    <div className={`strong-review-card is-${review.status}`}>
      <div className="flex items-center gap-1.5 flex-wrap">
        <Sparkles className="review-icon shrink-0" size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="text-[12px] font-semibold text-chat-text">{pick("Historical review", "历史复核记录")}</span>
        <span className="text-[11px] text-chat-secondary bg-chat-pill px-1.5 py-px rounded-[5px] font-chat-mono">{review.model}</span>
        {review.status === "reviewing" ? <span className="review-badge is-reviewing leading-[1.35]"><span className="mini-spinner" aria-hidden="true" /><span>{pick("Reviewing…", "复核中…")}</span></span>
          : review.status === "confirmed" ? <span className="review-badge is-confirmed">{pick("Agreed", "复核一致")}</span>
            : review.status === "discrepant" ? <span className="review-badge is-discrepant tabular">{diffs.length ? pick(`${diffs.length} discrepanc${diffs.length === 1 ? "y" : "ies"}`, `发现 ${diffs.length} 处分歧`) : pick("Discrepant", "存在分歧")}</span>
              : <span className="review-badge is-failed">{pick("Review failed", "复核失败")}</span>}
        <div className="spacer" />
        {typeof review.elapsedSec === "number" && <span className="text-[11px] text-chat-tertiary tabular">{review.elapsedSec.toFixed(1)}s</span>}
      </div>
      {(review.overallCorrect === false || review.status === "discrepant") && (
        <div className="flex items-center gap-1.5 px-[9px] py-1.5 rounded-lg bg-(--warn-pill-bg) text-(--warn-fg) border border-(--warn-border) text-[11.5px] font-medium leading-[1.4]" role="alert">
          <AlertTriangle className="shrink-0" size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>{pick("Strong-model review differs from the initial verdict. Inspect the items below.", "强模型复核与初始运行结论存在分歧，请重点核查下方差异项")}</span>
        </div>
      )}
      <div className="text-[12px] leading-[1.45] text-chat-text">
        {review.status === "failed" && review.errorText
          ? pick(`${review.summary} (${review.errorText})`, `${review.summary}（${review.errorText}）`)
          : review.summary}
      </div>
      {items.length > 0 && (
        <>
          <button type="button" className="review-toggle tabular" onClick={() => setExpanded((v) => !v)}>
            <span>
              {expanded ? pick("Hide review items", "收起逐项复核") : pick("Show review items", "展开逐项复核")} · {pick(`${agrees.length}/${items.length} agreed`, `一致 ${agrees.length}/${items.length} 阶段`)}
            </span>
            {expanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
          </button>
          {expanded && (
            <div className="review-list flex flex-col gap-1.5 pt-0.5 max-h-[320px] overflow-y-auto">
              {diffs.length > 0 && agrees.length > 0 ? (
                <>
                  {diffs.map((it) => <ReviewItemRow key={it.stageIndex} item={it} onSeekEvidence={onSeekEvidence} onInspectFrame={setLightbox} />)}
                  <button type="button" className="review-agree-toggle tabular" aria-expanded={showAgree} onClick={() => setShowAgree((p) => !p)}>
                    <span>
                      {showAgree
                        ? pick(`Hide ${agrees.length} agreed stage(s)`, `收起其余 ${agrees.length} 个一致阶段`)
                        : pick(`Show ${agrees.length} agreed stage(s)`, `查看其余 ${agrees.length} 个一致阶段`)}
                    </span>
                    <ChevronDown className={cx("tool-call-chevron", showAgree && "is-open")} size={11} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                  {showAgree && agrees.map((it) => <ReviewItemRow key={it.stageIndex} item={it} onSeekEvidence={onSeekEvidence} onInspectFrame={setLightbox} />)}
                </>
              ) : items.map((it) => <ReviewItemRow key={it.stageIndex} item={it} onSeekEvidence={onSeekEvidence} onInspectFrame={setLightbox} />)}
            </div>
          )}
        </>
      )}
      {lightbox && <ImageLightbox images={lightbox.images} initialIndex={lightbox.initialIndex} onClose={() => setLightbox(null)} />}
    </div>
  );
}
