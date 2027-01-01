import { ChevronDown, ChevronUp, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { isInconclusiveVerdict, type SwiftPiReview, type SwiftPiStageReview } from "../types";
import { ImageLightbox, stableImageKey, type LightboxImage } from "./ImageLightbox";

interface LightboxPayload { images: LightboxImage[]; initialIndex: number }
export type PiReviewTone = "confirmed" | "discrepant" | "inconclusive" | "failed";

const VERDICT_META: Record<SwiftPiReview["verdict"], { tone: PiReviewTone; badge: string; title: string }> = {
  confirm_pass: { tone: "confirmed", badge: "复核确认通过", title: "Pi 复核结论" },
  retry_passed: { tone: "confirmed", badge: "补跑通过 · 已并入报告", title: "Pi 复核与补跑记录" },
  override_pass: { tone: "confirmed", badge: "复核改判通过", title: "Pi 复核结论" },
  confirm_inconclusive: { tone: "inconclusive", badge: "无法判定", title: "Pi 复核结论" },
  confirm_fail: { tone: "failed", badge: "复核确认失败", title: "Pi 复核结论" },
  override_fail: { tone: "failed", badge: "复核改判失败", title: "Pi 复核结论" },
  needs_retry: { tone: "discrepant", badge: "需要补跑", title: "Pi 复核结论" },
  retry_failed: { tone: "failed", badge: "补跑仍未通过", title: "Pi 复核与补跑记录" },
};
const OVERALL_FAILED: Partial<Record<SwiftPiReview["verdict"], { tone: "failed"; badge: string; title: string }>> = {
  retry_passed: { tone: "failed", badge: "补跑已通过 · 整体未通过", title: "Pi 复核与补跑记录" },
  confirm_pass: { tone: "failed", badge: "局部确认通过 · 整体未通过", title: "Pi 复核结论" },
  override_pass: { tone: "failed", badge: "局部改判通过 · 整体未通过", title: "Pi 复核结论" },
};

export const resolvePiStageOutcome = (
  st: Pick<SwiftPiStageReview, "disposition" | "finalPassed" | "verdict" | "finalVerdict">,
): "pass" | "fail" | "inconclusive" =>
  st.disposition === "confirm_inconclusive" || isInconclusiveVerdict(st.finalVerdict) || isInconclusiveVerdict(st.verdict)
    ? "inconclusive"
    : st.finalPassed === true ? "pass" : "fail";

export function resolvePiReviewMeta(
  review: Pick<SwiftPiReview, "verdict" | "overallPassed" | "outcome" | "inconclusiveCount" | "stages">,
): { tone: PiReviewTone; badge: string; title: string } {
  const hasInc = Boolean((review.inconclusiveCount ?? 0) > 0 || review.stages?.some((st) => resolvePiStageOutcome(st) === "inconclusive"));
  if (review.verdict === "confirm_inconclusive" || review.outcome === "inconclusive") return VERDICT_META.confirm_inconclusive;
  if (review.overallPassed === false) {
    if (hasInc && review.verdict !== "confirm_fail" && review.verdict !== "retry_failed") {
      return { tone: "inconclusive", badge: "局部已核验 · 整体无法判定", title: "Pi 复核结论" };
    }
    if (OVERALL_FAILED[review.verdict]) return OVERALL_FAILED[review.verdict]!;
  }
  if (hasInc && review.verdict !== "confirm_fail" && review.verdict !== "retry_failed") return VERDICT_META.confirm_inconclusive;
  return VERDICT_META[review.verdict] ?? {
    tone: review.overallPassed ? "confirmed" : "failed",
    badge: review.overallPassed ? "复核通过" : "确认失败",
    title: "Pi 复核结论",
  };
}

function PiEvidenceFilmstrip({
  stage, dispLabel, onOpenLightbox,
}: { stage: SwiftPiStageReview; dispLabel: string; onOpenLightbox: (p: LightboxPayload) => void }) {
  const transport = useHostTransport();
  const urls = useMemo(
    () => Array.from(new Set((stage.evidenceFrameURLs ?? []).map((u) => (typeof u === "string" ? u.trim() : "")).filter(Boolean))).map((u) => transport.resolveMediaUrl(u)),
    [stage.evidenceFrameURLs, transport],
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [hasFadeRight, setHasFadeRight] = useState(false);
  const updateFade = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const next = el.scrollWidth - el.scrollLeft - el.clientWidth > 2;
    setHasFadeRight((cur) => (cur === next ? cur : next));
  }, []);
  useEffect(() => {
    const el = stripRef.current;
    if (!el || !urls.length) {
      setHasFadeRight(false);
      return;
    }
    updateFade();
    const raf = window.requestAnimationFrame(updateFade);
    window.addEventListener("resize", updateFade);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(updateFade) : null;
    ro?.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateFade);
      ro?.disconnect();
    };
  }, [urls.length, updateFade]);
  if (!urls.length) return null;
  const obs = stage.observed?.trim() || "";
  const rsn = stage.reason?.trim() || "";
  const caption = obs && rsn && obs !== rsn ? `所见：${obs}，${rsn}` : obs || rsn || undefined;
  return (
    <div className="pi-evidence-section flex flex-col gap-[5px] mt-1.5 pt-1.5 border-t border-chat-border">
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-[10.5px] text-chat-tertiary tabular">证据帧 {(hoverIdx ?? 0) + 1}/{urls.length}</span>
        <span className="text-[10.5px] text-chat-tertiary">点击查看大图</span>
      </div>
      <div
        ref={stripRef}
        onScroll={updateFade}
        className={cx("pi-evidence-strip flex items-center gap-1.5 overflow-x-auto py-0.5 px-px", hasFadeRight && "has-fade-right")}
        role="list"
        aria-label={`阶段 ${stage.stageIndex} 证据帧`}
      >
        {urls.map((url, idx) => (
          <button
            key={stableImageKey(url, idx, `s${stage.stageIndex}`)} type="button" role="listitem" className="pi-evidence-thumb-btn"
            onClick={() => onOpenLightbox({ images: urls.map((src, i) => ({ src, badge: `阶段 ${stage.stageIndex} · ${dispLabel}`, label: `证据帧 ${i + 1}/${urls.length}`, caption })), initialIndex: idx })}
            onMouseEnter={() => setHoverIdx(idx)} onMouseLeave={() => setHoverIdx(null)}
            onFocus={() => setHoverIdx(idx)} onBlur={() => setHoverIdx(null)}
            aria-label={`查看阶段 ${stage.stageIndex} 证据帧 ${idx + 1}/${urls.length}`}
            title={`证据帧 ${idx + 1}/${urls.length}${caption ? ` · ${caption}` : ""}`}
          >
            <img className="w-full h-full block object-cover bg-[#0d1117]" src={url} alt={`阶段 ${stage.stageIndex} 证据帧 ${idx + 1}`} loading="lazy" draggable={false} />
            <span className="absolute right-0.5 bottom-0.5 px-[3.5px] rounded bg-[#0d1117]/74 text-white/92 text-[9px] font-semibold leading-[13px] pointer-events-none tabular" aria-hidden="true">{idx + 1}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

const normalizeConclusionText = (raw?: string | null): string => (raw ?? "").replace(/\s+/g, " ").trim();

export function PiReviewCard({ review, onSelectRetryVideo }: { review: SwiftPiReview; onSelectRetryVideo?: (retryRunId: string) => void }) {
  const meta = resolvePiReviewMeta(review);
  const stages = review.stages ?? [];
  const retries = review.retries ?? [];
  const [expanded, setExpanded] = useState(stages.length <= 2 || !review.overallPassed || meta.tone === "inconclusive");
  const [lightbox, setLightbox] = useState<LightboxPayload | null>(null);
  const singleStage = stages.length === 1 ? stages[0] : null;
  const normSummary = normalizeConclusionText(review.summary);
  const normSingleReason = normalizeConclusionText(singleStage?.reason);
  const isDuplicateSingleConclusion = Boolean(
    singleStage &&
      normSummary &&
      normSingleReason &&
      (normSingleReason === normSummary ||
        normSummary.includes(normSingleReason) ||
        normSingleReason.includes(normSummary)),
  );
  const overviewSummary =
    isDuplicateSingleConclusion && normSingleReason.length > normSummary.length
      ? singleStage!.reason
      : review.summary;
  return (
    <div className={`strong-review-card is-${meta.tone}`}>
      <div className="flex items-center gap-1.5 flex-wrap">
        <Sparkles className="review-icon shrink-0" size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="text-[12px] font-semibold text-chat-text">{meta.title}</span>
        {review.model && <span className="text-[10.5px] text-chat-secondary bg-chat-pill px-1.5 py-px rounded-[5px] font-chat-mono">{review.model}</span>}
        <span className={`review-badge is-${meta.tone}`}>{meta.badge}</span>
        <div className="spacer" />
        {retries.length > 0 && <span className="text-[10.5px] text-chat-tertiary tabular">已并入 {retries.length} 次补跑录屏</span>}
      </div>
      {overviewSummary && <div className="text-[12px] leading-[1.45] text-chat-text">{overviewSummary}</div>}
      {stages.length > 0 && (
        <>
          <button type="button" className="review-toggle tabular" onClick={() => setExpanded((v) => !v)}>
            <span>{expanded ? "收起复核过程" : "查看复核过程"} · {stages.length} 个阶段</span>
            {expanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
          </button>
          {expanded && (
            <div className="review-list flex flex-col gap-1.5 pt-0.5 max-h-[320px] overflow-y-auto">
              {stages.map((st) => {
                const retryId = st.retryRunId?.trim() || "";
                const retryMeta = retryId ? retries.find((r) => (r.retryRunId ?? "").trim() === retryId) : undefined;
                const outcome = resolvePiStageOutcome(st);
                const disp = outcome === "inconclusive"
                  ? (st.originalPassed != null ? "改判无法判定" : "确认无法判定")
                  : outcome === "pass"
                    ? (st.disposition === "retry_passed" ? "补跑通过" : st.disposition === "confirm_pass" || st.originalPassed === true ? "确认通过" : "改判通过")
                    : (st.disposition === "retry_failed" ? "补跑未通过" : st.originalPassed === true ? "改判失败" : "确认失败");
                const steps: [string, string][] = [
                  ["初次判定：", st.initialReason || (isInconclusiveVerdict(st.originalVerdict) ? "初审无法判定（环境或前置条件阻塞）" : st.originalPassed === true ? "初审通过（弱证据待复核）" : "初审未通过")],
                  ["Pi 复核动作：", retryId
                    ? `判定为偶发执行问题并定向补跑${retryMeta?.wallSec ? `（${retryMeta.wallSec.toFixed(1)}s）` : ""}${st.rootCause ? `：${st.rootCause}` : ""}`
                    : outcome === "inconclusive"
                      ? (st.rootCause ? `核对截图与日志，因环境/前置条件阻塞无法判定：${st.rootCause}` : "核对截图与日志，确认当前条件下无法判定（不计入通过）")
                      : outcome === "pass"
                        ? (st.disposition === "confirm_pass" || st.originalPassed === true ? "核对阶段关键帧与日志，确认结论有效并维持通过" : "核对阶段关键帧与日志，确认初审误判并改判通过")
                        : (st.rootCause ? `核对截图与日志，确认根因：${st.rootCause}` : "核对截图与日志，确认失败")],
                  ...(!isDuplicateSingleConclusion
                    ? [["最终结论：", st.reason || (outcome === "inconclusive" ? "无法判定" : outcome === "pass" ? "通过" : "未通过")] as [string, string]]
                    : []),
                ];
                return (
                  <div key={st.stageIndex} className={cx("review-row", outcome === "inconclusive" ? "is-inconclusive" : outcome === "fail" && "is-diff")}>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-semibold text-chat-secondary tabular">阶段 {st.stageIndex}</span>
                      <span className={`review-verdict is-${outcome}`}>{disp}</span>
                      {retryId && (onSelectRetryVideo && (retryMeta?.videoURLString || st.retryVideoURLString) ? (
                        <button type="button" className="review-retry-jump-btn" onClick={() => onSelectRetryVideo(retryId)} title="切换到本阶段补跑录屏">切到补跑录屏</button>
                      ) : <span className="text-[10.5px] text-chat-tertiary">报告内支持切换初次/补跑录屏</span>)}
                    </div>
                    <div className="flex flex-col gap-[5px] mt-1.5">
                      {steps.map(([k, v], i) => (
                        <div key={k} className="flex items-start gap-[7px] text-[12px] leading-[1.45] text-chat-secondary">
                          <span className="w-4 h-4 rounded-full border border-chat-border-strong bg-chat-surface text-chat-text text-[10px] font-bold inline-flex items-center justify-center shrink-0 mt-px">{i + 1}</span>
                          <span className="flex-1 min-w-0 break-words"><strong className="text-chat-text font-semibold">{k}</strong>{v}</span>
                        </div>
                      ))}
                    </div>
                    <PiEvidenceFilmstrip stage={st} dispLabel={disp} onOpenLightbox={setLightbox} />
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      {lightbox && <ImageLightbox images={lightbox.images} initialIndex={lightbox.initialIndex} onClose={() => setLightbox(null)} />}
    </div>
  );
}
