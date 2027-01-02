import { ChevronDown, Pause, Play } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { formatBudgetReasonText, formatStageFailureBadge } from "../lib/runCardFormatters";
import { cx } from "../lib/ui";
import {
  classifyAssertionEntryBucket, formatCompactTime, getSourceTimelineSec, hasMaskedMultiKeyPointFailure,
  resolveKeyPointTargetSec, resolveStageTargetSec, type RunVideoSource,
} from "../lib/videoSourceResolver";
import {
  isInconclusiveVerdict, isKeyPointInconclusive, isRunCardInconclusive,
  resolveStageVerdict, type SwiftKeyPointItem, type SwiftKeyPointReviewItem, type SwiftRunCard,
  type SwiftStageItem, type SwiftStageReviewItem,
} from "../types";
import { AuditEvidenceStrip } from "./AuditEvidenceStrip";
import { RichEditorialText } from "./RichEditorialText";
import { VideoScrubber } from "./VideoScrubber";

export type SeekHandler = (
  rowKey: string,
  stageIdx: number,
  sec: number | null,
  frameUrl: string | null,
) => void;

export interface PlayerViewState {
  activeSourceId: string | null;
  blobVersion: number;
  activeRowKey: string | null;
  posterCleared: boolean;
  previewFrameUrl: string | null;
  isPlaying: boolean;
  hasInteracted: boolean;
  isBuffering: boolean;
  isSwitchingSource: boolean;
  retryNonce: number;
  currentTimeSec: number;
  durationSec: number;
}

export const initPlayerState = (srcId: string | null): PlayerViewState => ({
  activeSourceId: srcId, blobVersion: 0, activeRowKey: null, posterCleared: false,
  previewFrameUrl: null, isPlaying: false, hasInteracted: false, isBuffering: false,
  isSwitchingSource: false, retryNonce: 0, currentTimeSec: 0, durationSec: 0,
});

export const toTimelineSec = (el: HTMLVideoElement, src: RunVideoSource) => {
  const tl = getSourceTimelineSec(src);
  return tl > 0 && Number.isFinite(el.duration) && el.duration > 0
    ? el.currentTime * (tl / el.duration)
    : el.currentTime;
};

export const safeSetCurrentTime = (el: HTMLVideoElement, sec: number): boolean => {
  try {
    el.currentTime = sec;
    return true;
  } catch {
    return false;
  }
};

const STATUS_META = {
  inconclusive: { cls: "assert-badge is-inconclusive", get label() { return chatPick("Inconclusive", "无法判定"); } },
  fail: { cls: "assert-badge is-fail", get label() { return chatPick("Fail", "未通过"); } },
  pass: { cls: "assert-badge is-pass", get label() { return chatPick("Pass", "通过"); } },
  skipped: { cls: "assert-badge is-skip", get label() { return chatPick("Replanned", "已重规划"); } },
  unexecuted: { cls: "assert-badge is-skip", get label() { return chatPick("Not run", "未执行"); } },
  exempt: { cls: "assert-badge is-skip", get label() { return chatPick("Exempt", "免审"); } },
  unverified: { cls: "assert-badge is-unverified", get label() { return chatPick("Not audited", "未审计"); } },
} as const;

export const assertStatusMeta = (stage: SwiftStageItem) => {
  const verdict = resolveStageVerdict(stage);
  const base = STATUS_META[verdict];
  if (verdict === "fail") {
    const specific = formatStageFailureBadge(stage.stageStatus);
    if (specific) return { cls: base.cls, label: specific };
  }
  return base;
};

export type EvidenceDotTone = "pass" | "fail" | "inconclusive" | "unverified" | "neutral";

export interface EvidenceRowProps {
  rowKey: string;
  stageTag: string;
  stageIndex: number;
  segmentIndex?: number | null;
  segmentLabel?: string | null;
  bodyText: string;
  badgeCls: string;
  badgeLabel: string;
  statusTone?: EvidenceDotTone;
  isNonExecutable?: boolean;
  isFailed: boolean;
  isInconclusive: boolean;
  observed?: string | null;
  reasonText: string;
  reviewDiffLabel?: string | null;
  reviewReason?: string | null;
  isActive: boolean;
  canSeek: boolean;
  targetSec: number | null;
  frameUrl: string | null;
  isRetryTarget?: boolean;
  onSeek: SeekHandler;
}

export function EvidenceAssertionRow(p: EvidenceRowProps) {
  useChatLang();
  const interactive = p.canSeek && !p.isNonExecutable && (p.targetSec !== null || Boolean(p.frameUrl));
  const hasDiff = Boolean(p.reviewDiffLabel);
  const dotTone: EvidenceDotTone = p.statusTone
    ?? (p.isInconclusive ? "inconclusive"
      : p.isFailed ? "fail"
        : p.badgeCls.includes("is-pass") ? "pass"
          : "neutral");
  const cls = cx(
    "assert-item",
    interactive ? "is-clickable" : "is-static cursor-default",
    p.isActive && "is-active",
    hasDiff && "is-review-diff",
    p.isInconclusive && "is-inconclusive",
  );
  const displayObserved = formatBudgetReasonText(p.observed);
  const displayReason = formatBudgetReasonText(p.reasonText);
  const displayReviewReason = formatBudgetReasonText(p.reviewReason);
  const content = (
    <>
      <div className="assert-item-top">
        <span className="assert-stage tabular">
          <span className={`assert-status-dot is-${dotTone}`} aria-hidden="true" />
          <span>{p.stageTag}</span>
        </span>
        <div className="flex-1 min-w-0">
          <RichEditorialText text={p.bodyText} size="xs" />
        </div>
        <div className="flex items-center gap-[5px] shrink-0 flex-wrap justify-end">
          {p.segmentIndex != null && p.segmentIndex > 1 && (
            <span className="assert-segment-tag tabular" title={p.segmentLabel || chatPick(`Segment ${p.segmentIndex}`, `续段 ${p.segmentIndex}`)}>
              {chatPick(`Seg ${p.segmentIndex}`, `续段 ${p.segmentIndex}`)}
            </span>
          )}
          {interactive && (
            p.isRetryTarget ? (
              <span className="assert-segment-tag inline-flex items-center gap-[3px]" title={chatPick("Switch to retry recording", "点击切换到补跑录屏")}>
                <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                <span>{chatPick("Retry", "补跑")}</span>
              </span>
            ) : p.targetSec !== null ? (
              <span className="assert-time-chip inline-flex items-center gap-[3px] tabular">
                <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                <span>{p.targetSec.toFixed(1)}s</span>
              </span>
            ) : (
              <span className="assert-time-chip inline-flex items-center gap-[3px]">
                <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                <span>{chatPick("Keyframe", "关键帧")}</span>
              </span>
            )
          )}
          <span className={p.badgeCls}>{p.badgeLabel}</span>
          {hasDiff && (
            <span
              className="text-[10px] font-semibold px-1.5 py-[1.5px] rounded-full bg-(--warn-pill-bg) text-chat-orange whitespace-nowrap"
              title={p.reviewReason || undefined}
            >
              {chatPick(`Final → ${p.reviewDiffLabel}`, `终审→${p.reviewDiffLabel}`)}
            </span>
          )}
        </div>
      </div>
      {displayObserved && <div className="pl-[11px] text-[11px] leading-[1.38] text-chat-tertiary">{chatPick(`Observed: ${displayObserved}`, `所见：${displayObserved}`)}</div>}
      {displayReason && (
        <div className={cx("pl-[11px] assert-item-reason", p.isInconclusive && "is-inconclusive")}>
          <RichEditorialText text={displayReason} size="xs" muted={!p.isFailed && !p.isInconclusive} danger={p.isFailed} />
        </div>
      )}
      {hasDiff && displayReviewReason && (
        <div className="pl-[11px] text-[11px] leading-[1.4] text-chat-orange font-medium">{chatPick(`Final review: ${displayReviewReason}`, `终审：${displayReviewReason}`)}</div>
      )}
    </>
  );
  if (!interactive) return <div className={cls}>{content}</div>;
  const title = p.isRetryTarget
    ? chatPick("Switch to retry recording", "切换到补跑录屏播放")
    : p.targetSec !== null
      ? chatPick(`Seek video to ${p.targetSec.toFixed(2)}s`, `跳转到视频 ${p.targetSec.toFixed(2)}s`)
      : chatPick("View keyframe", "查看对应关键帧");
  return (
    <button type="button" className={cls} title={title} onClick={() => p.onSeek(p.rowKey, p.stageIndex, p.targetSec, p.frameUrl)}>
      {content}
    </button>
  );
}

export function buildAssertionEntries(params: {
  displayRows: readonly SwiftStageItem[];
  reviewByStage: Map<number, SwiftStageReviewItem>;
  targetByStage: Map<number, RunVideoSource | null>;
  activeRowKey: string | null;
  canSeek: boolean;
  onSeek: SeekHandler;
  card?: Pick<SwiftRunCard, "status" | "outcome" | "stages" | "piReview">;
}) {
  const { displayRows, reviewByStage, targetByStage, activeRowKey, canSeek, onSeek, card } = params;
  const attentionEntries: Array<{ key: string; node: ReactNode }> = [];
  const passedEntries: Array<{ key: string; node: ReactNode }> = [];
  const archivedEntries: Array<{ key: string; node: ReactNode }> = [];

  const mkStage = (
    rowKey: string,
    st: SwiftStageItem,
    rev: SwiftStageReviewItem | undefined,
    src: RunVideoSource | null,
    fb?: string,
  ) => {
    const verdict = resolveStageVerdict(st);
    const isNonExecutable = verdict === "unexecuted" || verdict === "skipped";
    const statusTone: EvidenceDotTone =
      verdict === "pass" ? "pass"
        : verdict === "fail" ? "fail"
          : verdict === "inconclusive" ? "inconclusive"
            : verdict === "unverified" ? "unverified"
              : "neutral";
    const meta = assertStatusMeta(st);
    const observed = formatBudgetReasonText(st.auditObserved);
    const auditReason = formatBudgetReasonText(st.auditReason);
    const diff = Boolean(rev && !rev.agrees);
    const diffLbl = diff && rev
      ? (isInconclusiveVerdict(rev.verdict) ? chatPick("Inconclusive", "无法判定") : rev.reviewedPassed ? chatPick("Pass", "通过") : chatPick("Fail", "未通过"))
      : null;
    return (
      <EvidenceAssertionRow
        key={rowKey} rowKey={rowKey} stageTag={chatPick(`Stage ${st.index}`, `阶段 ${st.index}`)} stageIndex={st.index}
        segmentIndex={st.segmentIndex} segmentLabel={st.segmentLabel} bodyText={st.assertText?.trim() || st.act}
        badgeCls={meta.cls} badgeLabel={meta.label} statusTone={statusTone} isNonExecutable={isNonExecutable}
        isFailed={verdict === "fail"} isInconclusive={verdict === "inconclusive"}
        observed={observed && observed !== auditReason ? observed : null}
        reasonText={auditReason || fb || ""} reviewDiffLabel={diffLbl} reviewReason={diff ? formatBudgetReasonText(rev?.reason) || null : null}
        isActive={activeRowKey === rowKey} canSeek={canSeek}
        targetSec={isNonExecutable ? null : resolveStageTargetSec(st, src)}
        frameUrl={isNonExecutable ? null : (st.frameURLString ?? null)}
        isRetryTarget={src?.kind === "retry"} onSeek={onSeek}
      />
    );
  };

  const mkKp = (
    rowKey: string,
    st: SwiftStageItem,
    kp: SwiftKeyPointItem,
    rev: SwiftKeyPointReviewItem | undefined,
    src: RunVideoSource | null,
  ) => {
    const inc = isKeyPointInconclusive(kp);
    const diff = Boolean(rev && !rev.agrees);
    const kpObserved = formatBudgetReasonText(kp.observed);
    const kpEvidence = formatBudgetReasonText(kp.evidence);
    return (
      <EvidenceAssertionRow
        key={rowKey} rowKey={rowKey} stageTag={chatPick(`Stage ${st.index}.${kp.index}`, `阶段 ${st.index}.${kp.index}`)} stageIndex={st.index}
        segmentIndex={st.segmentIndex} segmentLabel={st.segmentLabel} bodyText={kp.point}
        badgeCls={inc ? "assert-badge is-inconclusive" : kp.ok ? "assert-badge is-pass" : "assert-badge is-fail"}
        badgeLabel={inc ? chatPick("Inconclusive", "无法判定") : kp.ok ? chatPick("Pass", "通过") : chatPick("Fail", "未通过")}
        statusTone={inc ? "inconclusive" : kp.ok ? "pass" : "fail"}
        isFailed={!kp.ok && !inc} isInconclusive={inc}
        observed={kpObserved && kpObserved !== kpEvidence ? kpObserved : null}
        reasonText={kpEvidence} reviewDiffLabel={diff && rev ? (rev.reviewedPassed ? chatPick("Pass", "通过") : chatPick("Fail", "未通过")) : null}
        reviewReason={diff ? formatBudgetReasonText(rev?.reason) || null : null} isActive={activeRowKey === rowKey} canSeek={canSeek}
        targetSec={resolveKeyPointTargetSec(st, kp, src)} frameUrl={kp.frameURLString ?? st.frameURLString ?? null}
        isRetryTarget={src?.kind === "retry"} onSeek={onSeek}
      />
    );
  };

  for (const st of displayRows) {
    const rev = reviewByStage.get(st.index);
    const src = targetByStage.get(st.index) ?? null;
    if (st.keyPoints && st.keyPoints.length >= 2) {
      const maskedInc = resolveStageVerdict(st) === "inconclusive" && !st.keyPoints.some(isKeyPointInconclusive);
      if (hasMaskedMultiKeyPointFailure(st) || maskedInc || Boolean(rev && !rev.agrees && !rev.keyPointReviews?.length)) {
        const fb = maskedInc
          ? chatPick("Insufficient evidence to judge", "当前条件不足，无法判定")
          : hasMaskedMultiKeyPointFailure(st) ? chatPick("Stage assertion failed", "阶段断言核验未通过") : undefined;
        attentionEntries.push({ key: `stage-fail:${st.index}`, node: mkStage(`stage-fail:${st.index}`, st, rev, src, fb) });
      }
      const kpRevs = new Map((rev?.keyPointReviews ?? []).map((r) => [r.index, r]));
      for (const kp of st.keyPoints) {
        const k = `kp:${st.index}:${kp.index}`;
        const r = kpRevs.get(kp.index);
        (!isKeyPointInconclusive(kp) && kp.ok && (!r || r.agrees) ? passedEntries : attentionEntries)
          .push({ key: k, node: mkKp(k, st, kp, r, src) });
      }
    } else {
      const k = `stage:${st.index}`;
      const bucket = classifyAssertionEntryBucket({
        stage: st,
        source: src,
        reviewAgrees: !rev || rev.agrees,
        card,
        allStages: displayRows,
      });
      (bucket === "passed" ? passedEntries : bucket === "archived" ? archivedEntries : attentionEntries)
        .push({ key: k, node: mkStage(k, st, rev, src) });
    }
  }
  return { attentionEntries, passedEntries, archivedEntries };
}

export function RunVideoControlsBar({
  isPlaying, currentTimeSec, displayDuration, onScrub, onTogglePlay,
}: {
  isPlaying: boolean;
  currentTimeSec: number;
  displayDuration: number;
  onScrub: (timeSec: number, ratio: number) => void;
  onTogglePlay: () => void;
}) {
  return (
    <div className="run-video-bar" onClick={(e) => e.stopPropagation()}>
      <VideoScrubber
        className="run-video-scrub"
        currentTimeSec={currentTimeSec}
        durationSec={displayDuration}
        ariaLabel={chatPick("Playback progress", "回放进度")}
        onScrub={onScrub}
        onTogglePlay={onTogglePlay}
      />
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="run-video-play-btn"
          onClick={onTogglePlay}
          aria-label={isPlaying ? chatPick("Pause", "暂停") : chatPick("Play", "播放")}
          title={isPlaying ? chatPick("Pause", "暂停") : chatPick("Play", "播放")}
        >
          {isPlaying
            ? <Pause size={10} fill="currentColor" aria-hidden="true" />
            : <Play size={10} fill="currentColor" aria-hidden="true" />}
        </button>
        <span className="text-[10px] font-medium text-white/92 whitespace-nowrap truncate tabular">
          {formatCompactTime(currentTimeSec)}
          {displayDuration > 0 ? ` / ${formatCompactTime(displayDuration)}` : ""}
        </span>
      </div>
    </div>
  );
}

export function RunAssertionListPanel(props: {
  card: SwiftRunCard;
  displayRows: readonly SwiftStageItem[];
  assertStages: readonly SwiftStageItem[];
  toolNotes: readonly SwiftStageItem[];
  targetByStage: Map<number, RunVideoSource | null>;
  counts: {
    passedCount: number;
    failedCount: number;
    inconclusiveCount: number;
    unverifiedCount: number;
    skippedCount: number;
    exemptCount: number;
  };
  abortedBeforeFirst: boolean;
  attentionEntries: ReadonlyArray<{ key: string; node: ReactNode }>;
  passedEntries: ReadonlyArray<{ key: string; node: ReactNode }>;
  archivedEntries?: ReadonlyArray<{ key: string; node: ReactNode }>;
  activeRowKey: string | null;
  canSeek: boolean;
  onSeek: SeekHandler;
}) {
  const {
    card, displayRows, assertStages, toolNotes, targetByStage, counts,
    abortedBeforeFirst, attentionEntries, passedEntries, archivedEntries = [], activeRowKey, canSeek, onSeek,
  } = props;
  const assertListRef = useRef<HTMLDivElement | null>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);
  const [showPassedRows, setShowPassedRows] = useState(false);
  const [showArchivedRows, setShowArchivedRows] = useState(false);

  const updateScrollFade = useCallback(() => {
    const el = assertListRef.current;
    if (el) setHasMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 4);
  }, []);

  useEffect(() => {
    updateScrollFade();
    const raf = window.requestAnimationFrame(updateScrollFade);
    return () => window.cancelAnimationFrame(raf);
  }, [displayRows.length, toolNotes.length, showPassedRows, updateScrollFade]);

  const shouldCollapsePassed =
    card.isTerminal && passedEntries.length > 0 && (attentionEntries.length > 0 || passedEntries.length > 4);

  useEffect(() => {
    if (shouldCollapsePassed && activeRowKey && !showPassedRows && passedEntries.some((e) => e.key === activeRowKey)) {
      setShowPassedRows(true);
    }
  }, [shouldCollapsePassed, activeRowKey, showPassedRows, passedEntries]);

  useEffect(() => {
    if (archivedEntries.length > 0 && activeRowKey && !showArchivedRows && archivedEntries.some((e) => e.key === activeRowKey)) {
      setShowArchivedRows(true);
    }
  }, [archivedEntries, activeRowKey, showArchivedRows]);

  const isZeroStageCrash =
    card.totalStages === 0 && (card.status === "failed" || card.status === "interrupted");
  const hasEvidence = Boolean(card.roiCrops?.length || card.crossStageLedger?.length);
  if (isZeroStageCrash && !abortedBeforeFirst && displayRows.length === 0 && toolNotes.length === 0 && !hasEvidence) {
    return null;
  }

  const noExplicitChips =
    !isZeroStageCrash && !assertStages.length && !counts.skippedCount && !counts.failedCount && !counts.inconclusiveCount && !counts.unverifiedCount;

  return (
    <div className="assert-panel min-w-0 flex flex-col gap-[9px] bg-chat-surface border border-chat-border rounded-[11px] px-3 py-[11px]">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[12.5px] font-semibold text-chat-text">{chatPick("Assertions", "断言结果")}</span>
        {isZeroStageCrash ? (
          <span className={cx("assert-chip", card.status === "interrupted" ? "is-skip" : "is-fail")}>
            {card.status === "interrupted" ? chatPick("Startup interrupted", "启动中断") : chatPick("Startup failed", "启动失败")}
          </span>
        ) : noExplicitChips ? (
          <span className="assert-chip is-skip tabular">{chatPick(`Actions only · ${card.stagesPassed}/${card.totalStages} steps`, `纯动作 · ${card.stagesPassed}/${card.totalStages} 步到位`)}</span>
        ) : (
          <div className="flex gap-[5px] flex-wrap">
            {counts.passedCount > 0 && <span className="assert-chip is-pass tabular">{chatPick(`Pass ${counts.passedCount}`, `通过 ${counts.passedCount}`)}</span>}
            {counts.inconclusiveCount > 0 && <span className="assert-chip is-inconclusive tabular">{chatPick(`Inconclusive ${counts.inconclusiveCount}`, `无法判定 ${counts.inconclusiveCount}`)}</span>}
            {counts.unverifiedCount > 0 && <span className="assert-chip is-unverified tabular">{chatPick(`Not audited ${counts.unverifiedCount}`, `未审计 ${counts.unverifiedCount}`)}</span>}
            {counts.failedCount > 0 && <span className="assert-chip is-fail tabular">{chatPick(`Fail ${counts.failedCount}`, `未通过 ${counts.failedCount}`)}</span>}
            {counts.skippedCount > 0 && <span className="assert-chip is-skip tabular">{chatPick(`Not run ${counts.skippedCount}`, `未执行 ${counts.skippedCount}`)}</span>}
            {counts.exemptCount > 0 && <span className="assert-chip is-skip tabular">{chatPick(`Exempt ${counts.exemptCount}`, `免审 ${counts.exemptCount}`)}</span>}
          </div>
        )}
      </div>
      <div
        ref={assertListRef}
        className={cx("assert-list flex flex-col gap-[7px] max-h-[276px] overflow-y-auto pb-1", hasMoreBelow && "has-fade-bottom")}
        onScroll={updateScrollFade}
      >
        {abortedBeforeFirst ? (
          <div className="text-[12.5px] text-chat-secondary py-1.5 px-0.5">{chatPick(`Earlier stage failed; ${card.stages.filter((s) => s.index > 0).length} remaining step(s) did not run.`, `前置阶段失败，后续 ${card.stages.filter((s) => s.index > 0).length} 个步骤未执行`)}</div>
        ) : displayRows.length > 0 ? (
          <>
            {attentionEntries.map((e) => e.node)}
            {shouldCollapsePassed ? (
              <>
                {!attentionEntries.length && !counts.inconclusiveCount && !isRunCardInconclusive(card) && (
                  <div
                    className={
                      "assert-all-pass-banner flex items-center gap-[7px] px-2.5 py-[7px] rounded-lg " +
                      "border border-(--green-border) bg-(--green-bg) text-chat-green text-[12px] font-semibold"
                    }
                  >
                    <span className="w-[6.5px] h-[6.5px] rounded-full bg-current shrink-0" aria-hidden="true" />
                    <span className="tabular">{chatPick(`All ${passedEntries.length} assertions passed`, `全部 ${passedEntries.length} 项断言已通过`)}</span>
                  </div>
                )}
                <button
                  type="button"
                  className="assert-passed-toggle tabular"
                  aria-expanded={showPassedRows}
                  onClick={() => setShowPassedRows((v) => !v)}
                >
                  <span>
                    {showPassedRows
                      ? chatPick(`Hide ${passedEntries.length} passed assertions`, `收起已通过的 ${passedEntries.length} 项断言`)
                      : chatPick(`Show ${passedEntries.length} passed assertions`, `展开已通过的 ${passedEntries.length} 项断言`)}
                  </span>
                  <ChevronDown
                    className={cx("tool-call-chevron", showPassedRows && "is-open")}
                    size={11}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                </button>
                {showPassedRows && passedEntries.map((e) => e.node)}
              </>
            ) : passedEntries.map((e) => e.node)}
            {archivedEntries.length > 0 && (
              <details
                className="mt-0.5"
                open={showArchivedRows}
                onToggle={(e) => setShowArchivedRows(e.currentTarget.open)}
              >
                <summary className="cursor-pointer select-none py-0.5 text-[11.5px] font-medium text-chat-tertiary tabular">
                  {chatPick(
                    `Show ${archivedEntries.length} superseded / not-run item${archivedEntries.length === 1 ? "" : "s"}`,
                    `展开 ${archivedEntries.length} 项已覆盖或未执行记录`,
                  )}
                </summary>
                <div className="flex flex-col gap-[7px] pt-1.5">
                  {archivedEntries.map((e) => e.node)}
                </div>
              </details>
            )}
          </>
        ) : (
          <div className="text-[12.5px] text-chat-secondary py-1.5 px-0.5">
            {isRunCardInconclusive(card)
              ? chatPick("Blocked by environment or prerequisite; outcome inconclusive.", "存在环境或前置条件阻塞，当前结果无法判定")
              : isZeroStageCrash
                ? (card.status === "interrupted" ? chatPick("Run interrupted before assertions.", "执行已中断，未产生步骤断言") : chatPick("Run failed to start before assertions.", "执行启动失败，未产生步骤断言"))
                : chatPick(`All ${card.totalStages} step(s) completed with no explicit assertions.`, `全部 ${card.totalStages} 个执行步骤已到位，无显式断言项`)}
          </div>
        )}
        {toolNotes.map((st) => {
          const key = `tool:${st.index}`;
          const src = targetByStage.get(st.index) ?? null;
          const isRetry = src?.kind === "retry";
          const sec = resolveStageTargetSec(st, src);
          const frameUrl = st.frameURLString ?? null;
          const interactive = canSeek && (sec !== null || Boolean(frameUrl));
          const inner = (
            <>
              <span className="assert-stage tabular">
                <span className="assert-status-dot is-neutral" aria-hidden="true" />
                <span>{chatPick(`Stage ${st.index}`, `阶段 ${st.index}`)}</span>
              </span>
              <span className="flex-1 min-w-0 break-words">{formatBudgetReasonText(st.auditReason)}</span>
              {st.segmentIndex != null && st.segmentIndex > 1 && (
                <span className="assert-segment-tag tabular" title={st.segmentLabel || chatPick(`Segment ${st.segmentIndex}`, `续段 ${st.segmentIndex}`)}>
                  {chatPick(`Seg ${st.segmentIndex}`, `续段 ${st.segmentIndex}`)}
                </span>
              )}
              {interactive && (
                isRetry ? (
                  <span className="assert-segment-tag inline-flex items-center gap-[3px]">
                    <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                    <span>{chatPick("Retry", "补跑")}</span>
                  </span>
                ) : sec !== null ? (
                  <span className="assert-time-chip inline-flex items-center gap-[3px] tabular">
                    <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                    <span>{sec.toFixed(1)}s</span>
                  </span>
                ) : (
                  <span className="assert-time-chip inline-flex items-center gap-[3px]">
                    <Play size={8} fill="currentColor" className="assert-play-icon" aria-hidden="true" />
                    <span>{chatPick("Keyframe", "关键帧")}</span>
                  </span>
                )
              )}
            </>
          );
          const cls = cx("assert-tool-note", interactive ? "is-clickable" : "is-static cursor-default", activeRowKey === key && "is-active");
          const title = isRetry
            ? chatPick("Switch to retry recording", "切换到补跑录屏播放")
            : sec !== null ? chatPick(`Seek video to ${sec.toFixed(2)}s`, `跳转到视频 ${sec.toFixed(2)}s`) : chatPick("View keyframe", "查看对应关键帧");
          return interactive ? (
            <button key={key} type="button" className={cls} onClick={() => onSeek(key, st.index, sec, frameUrl)} title={title}>
              {inner}
            </button>
          ) : (
            <div key={key} className={cls}>{inner}</div>
          );
        })}
      </div>
      <AuditEvidenceStrip card={card} />
    </div>
  );
}

export function RunVideoSourceSwitcher({
  sources, activeSourceId, onSelect,
}: {
  sources: RunVideoSource[];
  activeSourceId: string | null;
  onSelect: (id: string) => void;
}) {
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  useEffect(() => {
    if (activeSourceId) {
      tabRefs.current.get(activeSourceId)?.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  }, [activeSourceId]);
  if (sources.length <= 1) return null;
  return (
    <div
      className="run-video-switcher inline-flex items-center gap-0.5 p-0.5 max-w-full rounded-lg bg-chat-pill border border-chat-border overflow-x-auto"
      role="tablist"
      aria-label={chatPick("Switch recording clip", "切换录屏片段")}
      onClick={(e) => e.stopPropagation()}
    >
      {sources.map((src) => {
        const isActive = src.id === activeSourceId;
        return (
          <button
            key={src.id}
            ref={(el) => {
              if (el) tabRefs.current.set(src.id, el);
              else tabRefs.current.delete(src.id);
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            title={src.label}
            className={cx("run-video-tab tabular", isActive && "is-active")}
            onClick={() => onSelect(src.id)}
          >
            {src.kind !== "primary" && src.passed === false && (
              <span className="w-[5px] h-[5px] rounded-full shrink-0 bg-chat-red" aria-hidden="true" />
            )}
            <span>{src.shortLabel}</span>
            {src.detailLabel && <span className="run-video-tab-detail"> · {src.detailLabel}</span>}
          </button>
        );
      })}
    </div>
  );
}
