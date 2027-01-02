import { ChevronDown, ChevronUp, Sparkles } from "lucide-react";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../../i18n/index.ts";
import { formatPiReviewText } from "../lib/runCardFormatters";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import { isInconclusiveVerdict, type SwiftPiReview, type SwiftPiStageReview } from "../types";
import { ImageLightbox, stableImageKey, type LightboxImage } from "./ImageLightbox";

interface LightboxPayload { images: LightboxImage[]; initialIndex: number }
export type PiReviewTone = "confirmed" | "discrepant" | "inconclusive" | "failed";

type PiReviewMetaSpec = { tone: PiReviewTone; badgeKey: string; titleKey: string };

const VERDICT_META: Record<SwiftPiReview["verdict"], PiReviewMetaSpec> = {
  confirm_pass: { tone: "confirmed", badgeKey: "piReview.badgeConfirmPass", titleKey: "piReview.title" },
  retry_passed: { tone: "confirmed", badgeKey: "piReview.badgeRetryPassed", titleKey: "piReview.titleWithRetries" },
  override_pass: { tone: "confirmed", badgeKey: "piReview.badgeOverridePass", titleKey: "piReview.title" },
  confirm_inconclusive: { tone: "inconclusive", badgeKey: "piReview.badgeInconclusive", titleKey: "piReview.title" },
  confirm_fail: { tone: "failed", badgeKey: "piReview.badgeConfirmFail", titleKey: "piReview.title" },
  override_fail: { tone: "failed", badgeKey: "piReview.badgeOverrideFail", titleKey: "piReview.title" },
  needs_retry: { tone: "discrepant", badgeKey: "piReview.badgeNeedsRetry", titleKey: "piReview.title" },
  retry_failed: { tone: "failed", badgeKey: "piReview.badgeRetryFailed", titleKey: "piReview.titleWithRetries" },
};
const OVERALL_FAILED: Partial<Record<SwiftPiReview["verdict"], PiReviewMetaSpec>> = {
  retry_passed: { tone: "failed", badgeKey: "piReview.badgeOverallRetryPassed", titleKey: "piReview.titleWithRetries" },
  confirm_pass: { tone: "failed", badgeKey: "piReview.badgeOverallConfirmPass", titleKey: "piReview.title" },
  override_pass: { tone: "failed", badgeKey: "piReview.badgeOverallOverridePass", titleKey: "piReview.title" },
};

export const resolvePiStageOutcome = (
  st: Pick<SwiftPiStageReview, "disposition" | "finalPassed" | "verdict" | "finalVerdict">,
): "pass" | "fail" | "inconclusive" =>
  st.disposition === "confirm_inconclusive" || isInconclusiveVerdict(st.finalVerdict) || isInconclusiveVerdict(st.verdict)
    ? "inconclusive"
    : st.finalPassed === true ? "pass" : "fail";

function localizePiReviewMeta(spec: PiReviewMetaSpec, t: TFunction): { tone: PiReviewTone; badge: string; title: string } {
  return { tone: spec.tone, badge: t(spec.badgeKey), title: t(spec.titleKey) };
}

export function resolvePiReviewMeta(
  review: Pick<SwiftPiReview, "verdict" | "overallPassed" | "outcome" | "inconclusiveCount" | "stages">,
  t: TFunction = i18n.t,
): { tone: PiReviewTone; badge: string; title: string } {
  const hasInc = Boolean((review.inconclusiveCount ?? 0) > 0 || review.stages?.some((st) => resolvePiStageOutcome(st) === "inconclusive"));
  if (review.verdict === "confirm_inconclusive" || review.outcome === "inconclusive") {
    return localizePiReviewMeta(VERDICT_META.confirm_inconclusive, t);
  }
  if (review.overallPassed === false) {
    if (hasInc && review.verdict !== "confirm_fail" && review.verdict !== "retry_failed") {
      return { tone: "inconclusive", badge: t("piReview.badgePartialInconclusive"), title: t("piReview.title") };
    }
    if (OVERALL_FAILED[review.verdict]) return localizePiReviewMeta(OVERALL_FAILED[review.verdict]!, t);
  }
  if (hasInc && review.verdict !== "confirm_fail" && review.verdict !== "retry_failed") {
    return localizePiReviewMeta(VERDICT_META.confirm_inconclusive, t);
  }
  const spec = VERDICT_META[review.verdict];
  if (spec) return localizePiReviewMeta(spec, t);
  return {
    tone: review.overallPassed ? "confirmed" : "failed",
    badge: t(review.overallPassed ? "piReview.badgeFallbackPass" : "piReview.badgeFallbackFail"),
    title: t("piReview.title"),
  };
}

function PiEvidenceFilmstrip({
  stage, dispLabel, onOpenLightbox,
}: { stage: SwiftPiStageReview; dispLabel: string; onOpenLightbox: (p: LightboxPayload) => void }) {
  const { t } = useTranslation();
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
  const rsn = formatPiReviewText(stage.reason);
  const caption = obs && rsn && obs !== rsn
    ? t("piReview.observedCaption", { observed: obs, reason: rsn })
    : obs || rsn || undefined;
  return (
    <div className="pi-evidence-section flex flex-col gap-[5px] mt-1.5 pt-1.5 border-t border-chat-border">
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-[11px] text-chat-tertiary tabular">
          {t("piReview.evidenceFrameCounter", { current: (hoverIdx ?? 0) + 1, total: urls.length })}
        </span>
        <span className="text-[11px] text-chat-tertiary">{t("piReview.clickToZoom")}</span>
      </div>
      <div
        ref={stripRef}
        onScroll={updateFade}
        className={cx("pi-evidence-strip flex items-center gap-1.5 overflow-x-auto py-0.5 px-px", hasFadeRight && "has-fade-right")}
        role="list"
        aria-label={t("piReview.stageEvidenceAria", { stage: stage.stageIndex })}
      >
        {urls.map((url, idx) => {
          const frameLabel = t("piReview.evidenceFrameLabel", { current: idx + 1, total: urls.length });
          return (
            <button
              key={stableImageKey(url, idx, `s${stage.stageIndex}`)} type="button" role="listitem" className="pi-evidence-thumb-btn"
              onClick={() => onOpenLightbox({
                images: urls.map((src, i) => ({
                  src,
                  badge: t("piReview.stageBadge", { stage: stage.stageIndex, label: dispLabel }),
                  label: t("piReview.evidenceFrameLabel", { current: i + 1, total: urls.length }),
                  caption,
                })),
                initialIndex: idx,
              })}
              onMouseEnter={() => setHoverIdx(idx)} onMouseLeave={() => setHoverIdx(null)}
              onFocus={() => setHoverIdx(idx)} onBlur={() => setHoverIdx(null)}
              aria-label={t("piReview.viewEvidenceFrameAria", { stage: stage.stageIndex, current: idx + 1, total: urls.length })}
              title={`${frameLabel}${caption ? ` · ${caption}` : ""}`}
            >
              <img className="w-full h-full block object-cover bg-[#0d1117]" src={url} alt={t("piReview.stageEvidenceFrameAlt", { stage: stage.stageIndex, current: idx + 1 })} loading="lazy" draggable={false} />
              <span className="absolute right-0.5 bottom-0.5 px-[3.5px] rounded bg-[#0d1117]/78 text-white/95 text-[11px] font-semibold leading-[14px] pointer-events-none tabular" aria-hidden="true">{idx + 1}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

const normalizeConclusionText = (raw?: string | null): string =>
  (raw ?? "").replace(/\s+/g, " ").replace(/[。；，、.!?;,:]+$/g, "").trim().toLowerCase();

function isOverlappingText(a?: string | null, b?: string | null): boolean {
  const na = normalizeConclusionText(a);
  const nb = normalizeConclusionText(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

export function PiReviewCard({ review, onSelectRetryVideo }: { review: SwiftPiReview; onSelectRetryVideo?: (retryRunId: string) => void }) {
  const { t } = useTranslation();
  const meta = resolvePiReviewMeta(review, t);
  const stages = (review.stages ?? []).filter((st) => st.stageIndex > 0);
  const retries = review.retries ?? [];
  const [expanded, setExpanded] = useState(stages.length <= 2 || !review.overallPassed || meta.tone === "inconclusive");
  const [lightbox, setLightbox] = useState<LightboxPayload | null>(null);
  const singleStage = stages.length === 1 ? stages[0] : null;
  const formattedSummary = formatPiReviewText(review.summary);
  const formattedSingleReason = formatPiReviewText(singleStage?.reason);
  const normSummary = normalizeConclusionText(formattedSummary);
  const normSingleReason = normalizeConclusionText(formattedSingleReason);
  const isDuplicateSingleConclusion = Boolean(
    singleStage && isOverlappingText(formattedSummary, formattedSingleReason),
  );
  const overviewSummary =
    isDuplicateSingleConclusion && normSingleReason.length > normSummary.length
      ? formattedSingleReason
      : formattedSummary;
  return (
    <div className={`strong-review-card is-${meta.tone}`}>
      <div className="flex items-center gap-1.5 flex-wrap">
        <Sparkles className="review-icon shrink-0" size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="text-[12px] font-semibold text-chat-text">{meta.title}</span>
        {review.model && <span className="text-[11px] text-chat-secondary bg-chat-pill px-1.5 py-px rounded-[5px] font-chat-mono">{review.model}</span>}
        <span className={`review-badge is-${meta.tone}`}>{meta.badge}</span>
        <div className="spacer" />
        {retries.length > 0 && (
          <span className="text-[11px] text-chat-tertiary tabular">
            {t("piReview.mergedRetries", { count: retries.length })}
          </span>
        )}
      </div>
      {overviewSummary && <div className="text-[12px] leading-[1.45] text-chat-text">{overviewSummary}</div>}
      {stages.length > 0 && (
        <>
          <button type="button" className="review-toggle tabular" onClick={() => setExpanded((v) => !v)}>
            <span>
              {expanded ? t("piReview.hideDetails") : t("piReview.showDetails")} · {t("piReview.stagesCount", { count: stages.length })}
            </span>
            {expanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
          </button>
          {expanded && (
            <div className="review-list flex flex-col gap-1.5 pt-0.5 max-h-[320px] overflow-y-auto">
              {stages.map((st) => {
                const retryId = st.retryRunId?.trim() || "";
                const retryMeta = retryId ? retries.find((r) => (r.retryRunId ?? "").trim() === retryId) : undefined;
                const outcome = resolvePiStageOutcome(st);
                const disp = outcome === "inconclusive"
                  ? (st.originalPassed != null ? t("piReview.dispositionOverriddenInconclusive") : t("piReview.dispositionConfirmedInconclusive"))
                  : outcome === "pass"
                    ? (st.disposition === "retry_passed" ? t("piReview.dispositionRetryPassed") : st.disposition === "confirm_pass" || st.originalPassed === true ? t("piReview.dispositionConfirmedPass") : t("piReview.dispositionOverriddenPass"))
                    : (st.disposition === "retry_failed" ? t("piReview.dispositionRetryFailed") : st.originalPassed === true ? t("piReview.dispositionOverriddenFail") : t("piReview.dispositionConfirmedFail"));
                const formattedInitialReason = formatPiReviewText(st.initialReason);
                const formattedRootCause = formatPiReviewText(st.rootCause);
                const formattedStageReason = formatPiReviewText(st.reason);
                const initialReason = formattedInitialReason || (isInconclusiveVerdict(st.originalVerdict)
                  ? t("piReview.initialInconclusive")
                  : st.originalPassed === true ? t("piReview.initialPassWeak") : t("piReview.initialFail"));
                const reviewAction = retryId
                  ? `${t("piReview.actionRetry")}${retryMeta?.wallSec ? t("piReview.actionRetryDuration", { sec: retryMeta.wallSec.toFixed(1) }) : ""}${formattedRootCause ? t("piReview.actionRetryCause", { cause: formattedRootCause }) : ""}`
                  : outcome === "inconclusive"
                    ? (formattedRootCause ? t("piReview.actionInconclusiveBlocked", { cause: formattedRootCause }) : t("piReview.actionInconclusive"))
                    : outcome === "pass"
                      ? (st.disposition === "confirm_pass" || st.originalPassed === true ? t("piReview.actionMaintainPass") : t("piReview.actionOverturnPass"))
                      : (formattedRootCause ? t("piReview.actionFailCause", { cause: formattedRootCause }) : t("piReview.actionFail"));
                const finalReason = formattedStageReason || (outcome === "inconclusive" ? t("piReview.finalInconclusive") : outcome === "pass" ? t("piReview.finalPass") : t("piReview.finalFail"));
                const skipFinal =
                  isDuplicateSingleConclusion ||
                  isOverlappingText(reviewAction, finalReason) ||
                  isOverlappingText(initialReason, finalReason) ||
                  isOverlappingText(overviewSummary, finalReason);
                const steps: [string, string][] = [
                  [t("piReview.stepInitial"), initialReason],
                  [t("piReview.stepAction"), reviewAction],
                  ...(!skipFinal
                    ? [[t("piReview.stepFinal"), finalReason] as [string, string]]
                    : []),
                ];
                return (
                  <div key={st.stageIndex} className={cx("review-row", outcome === "inconclusive" ? "is-inconclusive" : outcome === "fail" && "is-diff")}>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-semibold text-chat-secondary tabular">{t("piReview.stageLabel", { stage: st.stageIndex })}</span>
                      <span className={`review-verdict is-${outcome}`}>{disp}</span>
                      {retryId && (onSelectRetryVideo && (retryMeta?.videoURLString || st.retryVideoURLString) ? (
                        <button type="button" className="review-retry-jump-btn" onClick={() => onSelectRetryVideo(retryId)} title={t("piReview.switchToRetry")}>{t("piReview.switchToRetryShort")}</button>
                      ) : <span className="text-[11px] text-chat-tertiary">{t("piReview.retrySwitchHint")}</span>)}
                    </div>
                    <div className="flex flex-col gap-[5px] mt-1.5">
                      {steps.map(([k, v], i) => (
                        <div key={k} className="flex items-start gap-[7px] text-[12px] leading-[1.45] text-chat-secondary">
                          <span className="w-[18px] h-[18px] rounded-full border border-chat-border-strong bg-chat-surface text-chat-text text-[11px] font-semibold inline-flex items-center justify-center shrink-0 mt-px tabular">{i + 1}</span>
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
