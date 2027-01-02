import { AlertTriangle, CheckCircle2, Circle, XCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { chatPick } from "../lib/chatI18n";
import {
  formatActionLabel,
  formatCompilingDetail,
  formatCompilingHeadline,
  formatStageFailureBadge,
  formatTickDurationMs,
  TIER_LABELS,
} from "../lib/runCardFormatters";
import { formatElapsedSec, useLiveElapsedSec } from "../lib/timeFormat";
import { cx } from "../lib/ui";
import {
  isInconclusiveVerdict,
  isStageFailureStatus,
  isStageSuperseded,
  resolveStageVerdict,
  type SwiftActiveRetry,
  type SwiftActiveSegment,
  type SwiftStageItem,
  type SwiftTickItem,
} from "../types";
import { RichEditorialText } from "./RichEditorialText";

export const isStagePendingAudit = (st: SwiftStageItem, cardIsTerminal = false): boolean =>
  !cardIsTerminal && !isStageSuperseded(st) && st.execDone &&
  (st.verificationState == null || st.verificationState === "executed_unverified") &&
  !isInconclusiveVerdict(st.auditVerdict) && !isInconclusiveVerdict(st.stageStatus) &&
  !isStageFailureStatus(st.stageStatus) && !isStageFailureStatus(st.auditVerdict) &&
  st.auditPassed == null && !st.auditTier?.trim() &&
  (Boolean(st.assertText?.trim()) || Boolean(st.keyPoints?.length));

export function StageRow({
  stage, isActive = false, isLiveCard = false, rowRef,
}: { stage: SwiftStageItem; isActive?: boolean; isLiveCard?: boolean; rowRef?: (el: HTMLDivElement | null) => void }) {
  const verdict = resolveStageVerdict(stage);
  const superseded = isStageSuperseded(stage);
  const isInc = verdict === "inconclusive";
  const isUnverified = verdict === "unverified";
  const isFail = verdict === "fail";
  const isPass = verdict === "pass";
  const pending = isLiveCard && isStagePendingAudit(stage, false);
  const isDone = isPass;
  const isExecuting = isActive && !pending && !isDone && !isFail && !isInc && !isUnverified && !superseded;
  const showSubActions = Boolean(stage.subActions && stage.subActions.length >= 2 && (!isLiveCard || isExecuting));
  const dotCls = isInc ? "text-chat-amber"
    : isFail ? "text-chat-red"
      : isPass ? "text-chat-green"
        : pending ? "text-chat-accent-text"
          : isUnverified ? "text-chat-amber"
            : isExecuting ? "text-(--accent)"
              : "text-chat-tertiary";
  const observed = stage.auditObserved?.trim() ?? "";
  const auditReason = stage.auditReason?.trim() ?? "";
  const showObserved = observed.length > 0 && observed !== auditReason;
  const replanRound = typeof stage.supersededByReplan === "number" && stage.supersededByReplan > 0
    ? stage.supersededByReplan
    : null;
  const specificFailLabel = isFail ? formatStageFailureBadge(stage.stageStatus) : null;
  return (
    <div
      ref={rowRef}
      className={cx(
        "stage-row flex items-start gap-[9px] px-1.5 py-1 rounded-[7px] border-l-2",
        isExecuting ? "bg-chat-accent-soft border-chat-accent" : "border-transparent",
        superseded && "opacity-65",
        pending && !isInc && !isFail && "is-pending",
        isInc && "bg-(--amber-bg)",
      )}
    >
      <span className={cx("h-[20.25px] w-[14px] shrink-0 flex items-center justify-center", dotCls)} aria-hidden="true">
        {isInc ? <AlertTriangle size={14} strokeWidth={1.7} />
          : isFail ? <XCircle size={14} strokeWidth={1.8} />
            : pending || isExecuting ? <span className="mini-spinner mini-spinner-md stage-row-spinner" />
              : isDone ? <CheckCircle2 size={14} strokeWidth={1.8} />
                : <Circle size={14} strokeWidth={1.5} />}
      </span>
      <div className="flex-1 min-w-0 flex flex-col gap-0.5">
        <div className="stage-title-flow text-[13.5px] leading-normal break-words">
          <span className={cx("font-semibold tabular mr-1", pending ? "text-chat-tertiary" : "text-chat-secondary")}>{stage.index}.</span>
          <span className="stage-title-inline">
            <RichEditorialText text={stage.act} size="sm" muted={pending || superseded} />
          </span>
          {stage.segmentIndex != null && stage.segmentIndex > 1 && (
            <span className="tier-badge align-middle ml-1.5" title={stage.segmentLabel || chatPick(`Segment ${stage.segmentIndex}`, `续段 ${stage.segmentIndex}`)}>
              {chatPick(`Seg ${stage.segmentIndex}`, `续段 ${stage.segmentIndex}`)}
            </span>
          )}
          {stage.subActions && stage.subActions.length >= 2 && (
            <>
              {"\u2060"}
              <span className="inline align-middle ml-1.5 text-[10.5px] font-medium text-chat-tertiary bg-(--surface-user) border border-chat-border rounded-full px-1.5 py-[1px] whitespace-nowrap tabular">
                {chatPick(`${stage.subActions.length} sub-steps`, `${stage.subActions.length} 子步`)}
              </span>
            </>
          )}
          {stage.roiCrops && stage.roiCrops.length > 0 && (
            <span className="tier-badge is-roi align-middle ml-1.5 tabular" title={chatPick("1:1 HD crop verified", "已执行 1:1 高清裁切复核")}>
              {chatPick(`1:1 crop ×${stage.roiCrops.length}`, `1:1 裁切 ×${stage.roiCrops.length}`)}
            </span>
          )}
        </div>
        {showSubActions && stage.subActions && (
          <ol className="my-1 mb-0.5 pl-[18px] flex flex-col gap-0.5 text-chat-secondary text-[11.5px] leading-[1.45]">
            {stage.subActions.map((sub, i) => <li key={i} className="break-words">{sub}</li>)}
          </ol>
        )}
        {stage.auditReason && (
          <div className={isInc ? "stage-inconclusive-why" : undefined}>
            <RichEditorialText text={stage.auditReason} size="xs" muted={!isFail && !isInc} danger={isFail} />
          </div>
        )}
        {showObserved && (
          <div className="text-[11px] leading-[1.4] text-chat-tertiary break-words">
            <span className="font-medium">{chatPick("Observed: ", "所见：")}</span>{observed}
          </div>
        )}
      </div>
      {superseded ? (
        <span className="tier-badge" title={chatPick("Replaced by a later replanned attempt", "该阶段已被后续重规划的新尝试替代")}>
          {replanRound ? chatPick(`Replanned #${replanRound}`, `已重规划 #${replanRound}`) : chatPick("Replanned", "已重规划")}
        </span>
      ) : isFail && specificFailLabel ? (
        <span className="tier-badge is-failed" title={stage.auditReason || specificFailLabel}>{specificFailLabel}</span>
      ) : isInc ? (
        <span className="tier-badge is-inconclusive" title={stage.auditReason || chatPick("Insufficient evidence to judge", "当前条件不足，无法判定")}>
          {chatPick("Inconclusive", "无法判定")}
        </span>
      ) : pending ? (
        <span className="tier-badge is-auditing inline-flex items-center gap-1 bg-chat-accent-soft text-chat-accent-text">
          <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />
          <span>{chatPick("Verifying", "核验中")}</span>
        </span>
      ) : isUnverified ? (
        <span className="tier-badge is-unverified" title={chatPick("Executed, but not independently audited", "步骤已执行，但尚未经过独立审计")}>
          {chatPick("Executed · not audited", "已执行·未审计")}
        </span>
      ) : stage.auditNeedsReview && (isPass || isInc) ? (
        <span className="review-badge is-discrepant" title={stage.auditReviewReason || chatPick("Weak evidence pass; pending Pi review", "弱证据通过，待 Pi 复核")}>
          {chatPick("Review", "待复核")}
        </span>
      ) : stage.auditTier === "1" && isPass ? (
        <span className="tier-badge is-passed" title={chatPick("Tier 1 review", "Tier 1 初审")}>{chatPick("Passed", "已通过")}</span>
      ) : stage.auditTier ? (
        <span className="tier-badge" title={stage.auditTier === "1" ? chatPick("Tier 1 review", "Tier 1 初审") : undefined}>
          {TIER_LABELS[stage.auditTier] ?? chatPick("Visual check", "视觉核验")}
        </span>
      ) : null}
    </div>
  );
}

export function resolveActiveStageIndex(stages: SwiftStageItem[], lastTick?: SwiftTickItem): number {
  const active = stages.filter((s) => !isStageSuperseded(s));
  const pool = active.length ? active : stages;
  const firstInc = pool.find((s) => !s.execDone && s.auditPassed == null && !isStageFailureStatus(s.stageStatus));
  if (!firstInc) {
    const pa = pool.find((s) => isStagePendingAudit(s, false));
    if (pa) return pa.index;
  }
  if (lastTick) {
    const ts = pool.find((s) => s.index === lastTick.stage && !isStageFailureStatus(s.stageStatus));
    if (ts && (!(ts.execDone || ts.auditPassed != null) || !firstInc)) return ts.index;
  }
  return firstInc?.index ?? pool[pool.length - 1]?.index ?? 0;
}

export function RunningStageList({ stages, activeStageIndex }: { stages: SwiftStageItem[]; activeStageIndex: number }) {
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const hoveringRef = useRef(false);
  const [fade, setFade] = useState({ top: false, bottom: false });
  const updateFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 4;
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 4;
    setFade((cur) => (cur.top === top && cur.bottom === bottom ? cur : { top, bottom }));
  }, []);
  const scrollToActive = useCallback((behavior: ScrollBehavior) => {
    const list = listRef.current;
    const row = rowRefs.current.get(activeStageIndex);
    if (!list || !row) return;
    const fitsFromTop = row.offsetTop + row.clientHeight <= list.clientHeight - 28;
    const top = fitsFromTop ? 0 : Math.max(0, row.offsetTop - list.clientHeight / 2 + row.clientHeight / 2);
    list.scrollTo({ top, behavior });
  }, [activeStageIndex]);
  useEffect(() => {
    if (!hoveringRef.current) scrollToActive("smooth");
    const raf = window.requestAnimationFrame(updateFade);
    const el = listRef.current;
    const ro = el && typeof ResizeObserver === "function" ? new ResizeObserver(updateFade) : null;
    if (el && ro) ro.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [scrollToActive, stages.length, updateFade]);
  return (
    <div className="bg-chat-surface border border-chat-border rounded-[10px] overflow-hidden">
      <div
        ref={listRef}
        className={cx(
          "stage-list flex flex-col gap-1.5 relative max-h-[256px] overflow-y-auto px-[9px] pt-[10px] pb-[14px]",
          fade.top && "has-fade-top",
          fade.bottom && "has-fade-bottom",
        )}
        onScroll={updateFade}
        onMouseEnter={() => { hoveringRef.current = true; }}
        onMouseLeave={() => { hoveringRef.current = false; scrollToActive("smooth"); }}
      >
        {stages.map((st) => (
          <StageRow
            key={st.index}
            stage={st}
            isActive={st.index === activeStageIndex}
            isLiveCard
            rowRef={(el) => {
              if (el) rowRefs.current.set(st.index, el);
              else rowRefs.current.delete(st.index);
            }}
          />
        ))}
      </div>
    </div>
  );
}

export function ActiveSubRunPanel({ subRun, kind }: { subRun: SwiftActiveRetry | SwiftActiveSegment; kind: "retry" | "segment" }) {
  const elapsedSec = useLiveElapsedSec(true, subRun.startedAtMs);
  const lastTick = subRun.ticks[subRun.ticks.length - 1];
  const active = subRun.stages.filter((s) => !isStageSuperseded(s));
  const allDone = subRun.status === "running" && active.length > 0 && (subRun.totalStages <= 0 || active.length >= subRun.totalStages) && active.every((s) => s.execDone);
  const pending = allDone ? active.filter((s) => isStagePendingAudit(s, false)) : [];
  const prefix = kind === "retry" ? chatPick("Retry", "补跑") : chatPick("Segment", "续段");
  const retryRun = kind === "retry" ? (subRun as SwiftActiveRetry) : null;
  const segRun = kind === "segment" ? (subRun as SwiftActiveSegment) : null;
  const title = retryRun
    ? chatPick(
      `Pi targeted retry · Stage ${retryRun.targetStageIndices.length ? retryRun.targetStageIndices.join(", ") : "failed"}`,
      `Pi 复核补跑中 · 针对阶段 ${retryRun.targetStageIndices.length ? retryRun.targetStageIndices.map((i) => `${i}`).join("、") : "失败阶段"}`,
    )
    : chatPick(
      `Continuation segment ${segRun!.segmentIndex}${segRun!.segmentLabel ? ` · ${segRun!.segmentLabel}` : ""}`,
      `同任务续段 ${segRun!.segmentIndex} 执行中${segRun!.segmentLabel ? ` · ${segRun!.segmentLabel}` : ""}`,
    );
  return (
    <div className="flex flex-col gap-2 px-[13px] py-[11px] rounded-[10px] border border-[#0a84ff]/28 bg-[#0a84ff]/5" role="status" aria-live="polite">
      <div className="flex items-center gap-[7px] flex-wrap">
        <span className="mini-spinner" aria-hidden="true" />
        <span className="text-[12.5px] font-semibold text-chat-accent-text">{title}</span>
        {subRun.totalStages > 0 && <span className="text-[12px] text-chat-secondary tabular">{chatPick(`${subRun.stagesPassed}/${subRun.totalStages} steps`, `${subRun.stagesPassed}/${subRun.totalStages} 步`)}</span>}
        {elapsedSec !== null && <span className="text-[12px] text-chat-tertiary tabular">{formatElapsedSec(elapsedSec)}</span>}
        <div className="spacer" />
        <span className="text-[11px] text-chat-tertiary">{chatPick("Auto-merges into report", retryRun ? "完成后自动并入当前报告" : "完成后自动合并进当前报告")}</span>
      </div>
      {retryRun?.reason && <div className="text-[12px] leading-[1.45] text-chat-secondary"><strong className="text-chat-text font-semibold">{chatPick("Retry reason: ", "补跑原因：")}</strong>{retryRun.reason}</div>}
      {subRun.status === "compiling" && (
        <div className="flex flex-col gap-0.5 text-[12px] text-chat-secondary">
          <span>{formatCompilingHeadline(subRun.compilingMessage, retryRun ? chatPick("Planning retry steps…", "正在拆解定向补跑步骤…") : chatPick("Planning segment steps…", "正在拆解续段执行步骤…"))}</span>
          {formatCompilingDetail(subRun.compilingDetail) && <span className="text-[11px] text-chat-tertiary">{formatCompilingDetail(subRun.compilingDetail)}</span>}
        </div>
      )}
      {active.length > 0 && <RunningStageList stages={active} activeStageIndex={resolveActiveStageIndex(active, lastTick)} />}
      {allDone ? (
        <div className="live-ticker">
          <span className="mini-spinner" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate">
            {pending.length
              ? chatPick(`${prefix} actions done; verifying step ${pending.map((s) => s.index).join(", ")}…`, `${prefix}操作已完成，正在核验第 ${pending.map((s) => s.index).join("、")} 步断言…`)
              : retryRun
                ? chatPick("Retry verified; merging into report…", "补跑核验完成，正在合并回初次报告…")
                : chatPick("Segment verified; merging into report…", "续段核验完成，正在合并进主报告…")}
          </span>
        </div>
      ) : lastTick ? (
        <div className="live-ticker" title={lastTick.reasonNote || lastTick.actionSummary}>
          <span className="mini-spinner" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate">{chatPick(`${prefix} #${lastTick.tick} · `, `${prefix}第 ${lastTick.tick} 次操作 · `)}{formatActionLabel(lastTick.verb, lastTick.actionSummary)}</span>
          {formatTickDurationMs(lastTick.durationMs) && (
            <span className="text-[11.5px] text-chat-tertiary tabular">{formatTickDurationMs(lastTick.durationMs)}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}
