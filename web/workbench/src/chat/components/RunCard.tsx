import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Circle, Compass,
  ExternalLink, Play, Share, ShieldAlert, XCircle,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useWorkbenchExtension } from "../../extensions/context.tsx";
import { toRunCardActionDTO } from "../../extensions/types.ts";
import { chatPick, useChatLang } from "../lib/chatI18n";
import {
  formatActionLabel, formatCompilingDetail, formatCompilingHeadline, formatEffortBadge,
  formatRunErrorText, formatTickDurationMs, normalizeChineseEllipsis, normalizeLiveLine,
  stripInconclusiveSuffix, TICK_MODE_LABELS, TIER_LABELS,
} from "../lib/runCardFormatters";
import { formatElapsedSec, useLiveElapsedSec } from "../lib/timeFormat";
import { safeChatUrl } from "../lib/safeUrl.ts";
import { cx } from "../lib/ui";
import { computeRunCardHeaderCounts, resolveRunVideoSources } from "../lib/videoSourceResolver";
import { useHostTransport } from "../transport";
import {
  isInconclusiveVerdict, isRunCardInconclusive, resolveRunOutcome,
  resolveStageVerdict, type SwiftActiveRetry, type SwiftActiveSegment, type SwiftRunCard,
  type SwiftStageItem, type SwiftTickItem,
} from "../types";
import { PiReviewCard } from "./PiReviewCard";
import { RichEditorialText } from "./RichEditorialText";
import { RunAssertionSummary, type ExternalSeekRequest } from "./RunAssertionPanel";
import { SetupStepsStrip } from "./SetupStepsStrip";
import { StrongReviewCard } from "./StrongReviewCard";

export { formatRunErrorText };

const isStagePendingAudit = (st: SwiftStageItem): boolean =>
  !st.isSuperseded && st.execDone && !isInconclusiveVerdict(st.auditVerdict) &&
  !isInconclusiveVerdict(st.stageStatus) && st.auditPassed == null && !st.auditTier?.trim() && Boolean(st.assertText?.trim());

function StageRow({
  stage, isActive = false, isLiveCard = false, rowRef,
}: { stage: SwiftStageItem; isActive?: boolean; isLiveCard?: boolean; rowRef?: (el: HTMLDivElement | null) => void }) {
  const verdict = resolveStageVerdict(stage);
  const isInc = verdict === "inconclusive";
  const isFail = verdict === "fail";
  const isPass = verdict === "pass";
  const pending = isLiveCard && isStagePendingAudit(stage);
  const isDone = isPass || (stage.execDone && !pending && !isFail && !isInc);
  const isExecuting = isActive && !pending && !isDone && !isFail && !isInc;
  const showSubActions = Boolean(stage.subActions && stage.subActions.length >= 2 && (!isLiveCard || isExecuting));
  const dotCls = isInc ? "text-chat-amber"
    : isFail ? "text-chat-red"
      : isPass ? "text-chat-green"
        : pending ? "text-chat-accent-text"
          : isExecuting || isDone ? "text-(--accent)"
            : "text-chat-tertiary";
  return (
    <div
      ref={rowRef}
      className={cx(
        "stage-row flex items-start gap-[9px] px-1.5 py-1 rounded-[7px] border-l-2",
        isExecuting ? "bg-chat-accent-soft border-chat-accent" : "border-transparent",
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
            <RichEditorialText text={stage.act} size="sm" muted={pending} />
          </span>
          {stage.segmentIndex != null && stage.segmentIndex > 1 && <span className="tier-badge align-middle ml-1.5" title={stage.segmentLabel || chatPick(`Segment ${stage.segmentIndex}`, `续段 ${stage.segmentIndex}`)}>{chatPick(`Seg ${stage.segmentIndex}`, `续段 ${stage.segmentIndex}`)}</span>}
          {stage.subActions && stage.subActions.length >= 2 && <>{"\u2060"}<span className="inline align-middle ml-1.5 text-[10.5px] font-medium text-chat-tertiary bg-(--surface-user) border border-chat-border rounded-full px-1.5 py-[1px] whitespace-nowrap tabular">{chatPick(`${stage.subActions.length} sub-steps`, `${stage.subActions.length} 子步`)}</span></>}
          {stage.roiCrops && stage.roiCrops.length > 0 && <span className="tier-badge is-roi align-middle ml-1.5 tabular" title={chatPick("1:1 HD crop verified", "已执行 1:1 高清裁切复核")}>{chatPick(`1:1 crop ×${stage.roiCrops.length}`, `1:1 裁切 ×${stage.roiCrops.length}`)}</span>}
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
      </div>
      {isInc ? <span className="tier-badge is-inconclusive" title={stage.auditReason || chatPick("Insufficient evidence to judge", "当前条件不足，无法判定")}>{chatPick("Inconclusive", "无法判定")}</span>
        : stage.auditNeedsReview && isPass ? <span className="review-badge is-discrepant" title={stage.auditReviewReason || chatPick("Weak evidence pass; pending Pi review", "弱证据通过，待 Pi 复核")}>{chatPick("Review", "待复核")}</span>
          : stage.auditTier === "1" && isPass ? <span className="tier-badge is-passed" title={chatPick("Tier 1 review", "Tier 1 初审")}>{chatPick("Passed", "已通过")}</span>
            : stage.auditTier ? <span className="tier-badge" title={stage.auditTier === "1" ? chatPick("Tier 1 review", "Tier 1 初审") : undefined}>{TIER_LABELS[stage.auditTier] ?? chatPick("Visual check", "视觉核验")}</span>
              : pending ? (
                <span className="tier-badge is-auditing inline-flex items-center gap-1 bg-chat-accent-soft text-chat-accent-text">
                  <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />
                  <span>{chatPick("Verifying", "核验中")}</span>
                </span>
              ) : null}
    </div>
  );
}

function resolveActiveStageIndex(stages: SwiftStageItem[], lastTick?: SwiftTickItem): number {
  const firstInc = stages.find((s) => !s.isSuperseded && !s.execDone && s.auditPassed == null);
  if (!firstInc) {
    const pa = stages.find(isStagePendingAudit);
    if (pa) return pa.index;
  }
  if (lastTick) {
    const ts = stages.find((s) => s.index === lastTick.stage);
    if (ts && (!(ts.execDone || ts.auditPassed != null) || !firstInc)) return ts.index;
  }
  return firstInc?.index ?? stages[stages.length - 1]?.index ?? 0;
}

function RunningStageList({ stages, activeStageIndex }: { stages: SwiftStageItem[]; activeStageIndex: number }) {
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
          <StageRow key={st.index} stage={st} isActive={st.index === activeStageIndex} isLiveCard rowRef={(el) => { if (el) rowRefs.current.set(st.index, el); else rowRefs.current.delete(st.index); }} />
        ))}
      </div>
    </div>
  );
}

function ActiveSubRunPanel({ subRun, kind }: { subRun: SwiftActiveRetry | SwiftActiveSegment; kind: "retry" | "segment" }) {
  const elapsedSec = useLiveElapsedSec(true, subRun.startedAtMs);
  const lastTick = subRun.ticks[subRun.ticks.length - 1];
  const active = subRun.stages.filter((s) => !s.isSuperseded);
  const allDone = subRun.status === "running" && active.length > 0 && (subRun.totalStages <= 0 || active.length >= subRun.totalStages) && active.every((s) => s.execDone);
  const pending = allDone ? active.filter(isStagePendingAudit) : [];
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
      {subRun.stages.length > 0 && <RunningStageList stages={subRun.stages} activeStageIndex={resolveActiveStageIndex(subRun.stages, lastTick)} />}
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

export const RunCard = memo(function RunCard({
  card,
  isTurnActive = false,
  isLatestRun = false,
  liveTailLines,
  extraActions,
  resolveReportUrl,
}: {
  card: SwiftRunCard;
  isTurnActive?: boolean;
  isLatestRun?: boolean;
  liveTailLines?: readonly string[];
  extraActions?: (card: SwiftRunCard) => ReactNode;
  resolveReportUrl?: (card: SwiftRunCard) => string | undefined;
}) {
  const { isZh } = useChatLang();
  const extension = useWorkbenchExtension();
  const transport = useHostTransport();
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const [ticksExpanded, setTicksExpanded] = useState(false);
  const [startupVideoExpanded, setStartupVideoExpanded] = useState(false);
  const [externalSeek, setExternalSeek] = useState<ExternalSeekRequest | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const videoWrapRef = useRef<HTMLDivElement | null>(null);
  const seekSeqRef = useRef(0);
  const lastTick = card.ticks[card.ticks.length - 1];
  const liveElapsedSec = useLiveElapsedSec(!card.isTerminal, card.startedAtMs);
  const activeStages = card.stages.filter((s) => !s.isSuperseded);
  const allExecDone = !card.isTerminal && card.status === "running" && activeStages.length > 0 && (card.totalStages <= 0 || activeStages.length >= card.totalStages) && activeStages.every((s) => s.execDone);
  const pendingAudit = activeStages.filter(isStagePendingAudit);
  const activeStageIndex = resolveActiveStageIndex(card.stages, lastTick);
  const totalSteps = card.totalStages > 0 ? card.totalStages : activeStages.length;
  const execDoneCount = activeStages.filter((s) => s.execDone || s.auditPassed != null).length;
  const progressRatio = totalSteps > 0
    ? Math.min(1, Math.max(0.06, allExecDone ? (pendingAudit.length > 0 ? 0.92 : 0.98) : (execDoneCount + 0.35) / totalSteps))
    : 0.12;
  const isSubRunLive = Boolean(card.activeRetry || card.activeSegment);
  const isAwaiting = card.isTerminal && !isSubRunLive && Boolean(isTurnActive);
  const hasExecStarted = card.isTerminal || card.ticks.length > 0 || activeStages.some((s) => s.execDone || s.auditPassed != null);
  const isInc = card.isTerminal && resolveRunOutcome(card) === "inconclusive";
  const isZeroStageCrash = card.isTerminal && card.totalStages === 0 && (card.status === "failed" || card.status === "interrupted");
  const hasStartupVideo = useMemo(() => (isZeroStageCrash ? resolveRunVideoSources(card).length > 0 : false), [isZeroStageCrash, card]);
  const latestTailLine = useMemo(() => {
    const raw = (liveTailLines ?? []).filter((l) => l.trim().length > 0).at(-1);
    return raw ? normalizeLiveLine(raw) : null;
  }, [liveTailLines, isZh]);
  const lastTickDurationLabel = lastTick ? formatTickDurationMs(lastTick.durationMs) : null;
  const needsReview = card.isTerminal && card.status === "passed" && !isInc && !isSubRunLive
    ? activeStages.filter((s) => resolveStageVerdict(s) === "pass" && s.auditNeedsReview === true).length : 0;

  const handleSeekEvidence = useCallback(
    (stageIndex: number, videoTimeSec: number | null, frameURLString: string | null) =>
      setExternalSeek({ seq: ++seekSeqRef.current, timeSec: videoTimeSec, stageIndex, frameURLString }),
    [],
  );
  const handleSelectRetryVideo = useCallback((retryRunId: string) => {
    setExternalSeek({ seq: ++seekSeqRef.current, timeSec: null, preferredSourceId: `retry-${retryRunId}` });
    const target =
      videoWrapRef.current?.querySelector<HTMLElement>(".run-video-column, .run-video-wrap") ??
      videoWrapRef.current;
    target?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }, []);
  useEffect(() => {
    const root = cardRef.current;
    if (!root) return;
    const sel = ".review-evidence-row, .ed-table-wrap";
    const syncEl = (el: HTMLElement) => {
      el.classList.toggle("has-fade-right", el.scrollWidth - el.scrollLeft - el.clientWidth > 2);
    };
    const syncAll = () => {
      for (const el of root.querySelectorAll<HTMLElement>(sel)) syncEl(el);
    };
    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncAll();
      });
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof HTMLElement && target.matches(sel)) syncEl(target);
    };
    syncAll();
    scheduleSync();
    root.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", scheduleSync);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(root);
    const mo = typeof MutationObserver === "function" ? new MutationObserver(scheduleSync) : null;
    mo?.observe(root, { childList: true, subtree: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      root.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", scheduleSync);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, []);
  useEffect(() => {
    setStartupVideoExpanded(false);
  }, [card.runId]);

  const rawStatusText = stripInconclusiveSuffix(card.statusLabel);
  const localizedStatus = (raw: string | null | undefined): string => {
    const key = String(raw ?? "").trim().toLowerCase();
    if (key === "passed" || key === "pass") return chatPick("Passed", "已通过");
    if (key === "failed" || key === "fail") return chatPick("Failed", "未通过");
    if (key === "inconclusive") return chatPick("Inconclusive", "无法确认");
    if (key === "stopped") return chatPick("Stopped", "已停止");
    if (key === "interrupted") return chatPick("Interrupted", "已中断");
    if (key === "compiling") return chatPick("Planning…", "规划中…");
    if (key === "running") return chatPick("Running…", "执行中…");
    return String(raw ?? "").trim();
  };
  const cleanedStatusLabel = localizedStatus(rawStatusText) || localizedStatus(card.status);
  const transitional = isAwaiting
    ? isRunCardInconclusive(card) ? { label: chatPick("Inconclusive · Pi reviewing", "初审无法确认 · Pi 复核中"), tone: "is-trans-review" }
      : needsReview > 0 && !card.piReview ? { label: chatPick("Initial pass · Pi reviewing", "初审完成 · Pi 复核中"), tone: "is-trans-review" }
        : card.status === "passed" ? { label: chatPick("Stages done · Pi finalizing", "阶段已完成 · Pi 处理中"), tone: "is-trans-accent" }
          : card.status === "failed" ? { label: chatPick("Failed · Pi inspecting", "初审未通过 · Pi 排查中"), tone: "is-trans-danger" }
            : { label: chatPick(`${cleanedStatusLabel} · Pi processing`, `${cleanedStatusLabel} · Pi 处理中`), tone: "is-trans-neutral" }
    : null;
  const repairRound = typeof card.compilingRepairRound === "number" && card.compilingRepairRound > 0 ? card.compilingRepairRound : 0;
  const statusLabel = normalizeChineseEllipsis(
    !card.isTerminal && card.status === "compiling" && repairRound > 0
      ? chatPick(`Repairing plan (${repairRound}/${card.compilingMaxRepairRounds ?? 5})…`, `自修复拆解 (${repairRound}/${card.compilingMaxRepairRounds ?? 5})…`)
      : !card.isTerminal && card.status === "running" && allExecDone
        ? (pendingAudit.length ? chatPick("Verifying assertions…", "断言核验中…") : chatPick("Generating report…", "生成报告中…"))
        : isInc
          ? (/无法判定|无法确认/.test(rawStatusText) ? chatPick("Inconclusive", rawStatusText) : chatPick("Inconclusive", "无法确认"))
          : cleanedStatusLabel,
  );
  const headerCounts = useMemo(() => computeRunCardHeaderCounts(card), [card]);
  const headerStepLabel = totalSteps > 0
    ? card.isTerminal
      ? headerCounts.showAssertionBreakdown
        ? chatPick(`${headerCounts.passedAssertions}/${headerCounts.totalAssertions} assertions · ${totalSteps} stages`, `${headerCounts.passedAssertions}/${headerCounts.totalAssertions} 断言 · ${totalSteps} 阶段`)
        : chatPick(`${card.stagesPassed}/${totalSteps} passed`, `${card.stagesPassed}/${totalSteps} 步通过`)
      : pendingAudit.length > 0
        ? chatPick(`${execDoneCount}/${totalSteps} executed · ${pendingAudit.length} verifying`, `已执行 ${execDoneCount}/${totalSteps} 步 · 核验中 ${pendingAudit.length}`)
        : execDoneCount >= totalSteps
          ? chatPick(`${totalSteps}/${totalSteps} executed`, `已执行 ${totalSteps}/${totalSteps} 步`)
          : chatPick(`Step ${activeStageIndex > 0 ? Math.min(activeStageIndex, totalSteps) : Math.min(execDoneCount + 1, totalSteps)}/${totalSteps}`, `第 ${activeStageIndex > 0 ? Math.min(activeStageIndex, totalSteps) : Math.min(execDoneCount + 1, totalSteps)}/${totalSteps} 步`)
    : null;
  const liveStatusText = allExecDone
    ? (pendingAudit.length
      ? chatPick(`All ${activeStages.length} step(s) executed; verifying step ${pendingAudit.map((s) => s.index).join(", ")}…`, `全部 ${activeStages.length} 步操作已完成，正在核验第 ${pendingAudit.map((s) => s.index).join("、")} 步断言…`)
      : chatPick(`All ${activeStages.length} step(s) executed; generating report…`, `全部 ${activeStages.length} 步操作已完成，正在生成回放报告…`))
    : latestTailLine && (card.status !== "compiling" || Boolean(lastTick) || latestTailLine !== normalizeChineseEllipsis(card.compilingMessage?.trim() ?? ""))
      ? latestTailLine
      : lastTick
        ? normalizeLiveLine(`${totalSteps > 0 && lastTick.stage > 0 ? chatPick(`Step ${lastTick.stage}/${totalSteps} · `, `第 ${lastTick.stage}/${totalSteps} 步 · `) : ""}${formatActionLabel(lastTick.verb, lastTick.actionSummary)}`)
        : null;
  const liveStatusMeta = allExecDone
    ? (liveElapsedSec !== null ? formatElapsedSec(liveElapsedSec) : null)
    : lastTick
      ? (lastTickDurationLabel ? chatPick(`Action ${lastTick.tick} · ${lastTickDurationLabel}`, `第 ${lastTick.tick} 次 · ${lastTickDurationLabel}`) : chatPick(`Action ${lastTick.tick}`, `第 ${lastTick.tick} 次`))
      : (liveElapsedSec !== null ? formatElapsedSec(liveElapsedSec) : null);
  const rawReportPath = safeChatUrl(
    resolveReportUrl
      ? resolveReportUrl(card)
      : card.runId
        ? `/api/v1/reports/${encodeURIComponent(card.runId)}/artifacts/report.html`
        : card.reportURLString,
  );
  const reportUrl = useMemo(() => {
    const resolved = rawReportPath && safeChatUrl(transport.resolveMediaUrl(rawReportPath));
    if (!resolved) return undefined;
    try {
      const base = typeof window !== "undefined" ? window.location.href : "http://127.0.0.1";
      const parsed = new URL(resolved, base);
      parsed.searchParams.set("lang", isZh ? "zh-CN" : "en");
      if (typeof document !== "undefined") {
        const themeAttr = document.documentElement.dataset.theme;
        if (themeAttr === "dark" || themeAttr === "light") parsed.searchParams.set("theme", themeAttr);
      }
      return safeChatUrl(parsed.origin === new URL(base).origin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString());
    } catch {
      return resolved;
    }
  }, [rawReportPath, transport, isZh]);
  const sharedUrl = safeChatUrl(card.sharedURLString);
  const compilingHeadline = formatCompilingHeadline(card.compilingMessage);
  const compilingDetail = formatCompilingDetail(card.compilingDetail);
  const effortBadge = formatEffortBadge(card.compilingReasoningEffort);
  const errCls = cx("text-[13px] leading-[1.45] select-text", card.status === "interrupted" ? "text-chat-orange" : "text-chat-red");
  const displayErrorText = card.errorText ? formatRunErrorText(card.errorText) : "";

  return (
    <div ref={cardRef} className={cx("run-card", (!card.isTerminal || isSubRunLive || isAwaiting) && "is-live", isInc && "is-inconclusive")}>
      <div className="flex items-center gap-2 flex-wrap">
        {transitional ? (
          <span className={`run-status is-transitional ${transitional.tone}`}><span className="mini-spinner mini-spinner-sm" aria-hidden="true" />{transitional.label}</span>
        ) : (
          <span className={`run-status status-${isInc ? "inconclusive" : card.status}`}>
            {!card.isTerminal ? <span className="mini-spinner" aria-hidden="true" /> : isInc ? <span className="font-bold leading-none" aria-hidden="true">?</span> : <span className="w-[7px] h-[7px] rounded-full bg-current" />}
            {statusLabel}
          </span>
        )}
        {!isAwaiting && !isInc && card.isTerminal && card.status === "passed" && !isSubRunLive && needsReview > 0 && <span className="review-badge is-discrepant tabular" title={chatPick("Weak-evidence stage awaiting Pi review", "存在弱证据通过阶段，等待 Pi 复核")}>{chatPick(`Review ${needsReview}`, `待复核 ${needsReview}`)}</span>}
        {!isAwaiting && !isInc && card.isTerminal && card.status === "passed" && !isSubRunLive && !needsReview && card.piReview?.verdict === "confirm_pass" && card.piReview?.overallPassed !== false && (
          <span className="review-badge is-confirmed" title={card.piReview.summary || chatPick("Confirmed by Pi review", "Pi 复核确认通过")}>{chatPick("Pi confirmed", "Pi 复核确认")}</span>
        )}
        {card.hasWriteAction === true && (
          <span
            className="run-write-guard-badge"
            title={chatPick(
              "Contains write actions (e.g. submit, payment, or state change); do not blindly auto-retry",
              "该用例包含写操作（如提交、支付或修改状态），禁止盲目自动重试",
            )}
          >
            <ShieldAlert size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{chatPick("Write actions · No blind retry", "含写操作 · 禁止盲目重试")}</span>
          </span>
        )}
        {card.segments && card.segments.length > 0 && (
          <span className="text-[12px] text-chat-secondary tabular" title={card.segments.map((s) => chatPick(`Segment ${s.segmentIndex}: ${s.segmentLabel}`, `续段 ${s.segmentIndex}: ${s.segmentLabel}`)).join(" / ")}>{chatPick(`${card.segments.length + 1} segments merged`, `${card.segments.length + 1} 段合并`)}</span>
        )}
        {headerStepLabel && <span className="text-[12px] text-chat-secondary tabular">{headerStepLabel}</span>}
        {typeof card.wallSec === "number" ? <span className="text-[12px] text-chat-tertiary tabular">{card.wallSec.toFixed(1)}s</span>
          : liveElapsedSec !== null ? <span className="text-[12px] text-chat-tertiary tabular">{formatElapsedSec(liveElapsedSec)}</span> : null}
        {((card.isTerminal && card.stages.length > 0) || card.ticks.length > 0) && (
          <div className="inline-flex items-center gap-1.5 shrink-0 ml-auto">
            {card.isTerminal && card.stages.length > 0 && (
              <button type="button" className="tick-toggle tabular whitespace-nowrap" aria-expanded={stepsExpanded} onClick={() => setStepsExpanded((v) => !v)}>
                <span>{chatPick(`${card.stages.length} stage${card.stages.length === 1 ? "" : "s"}`, `${card.stages.length} 步明细`)}</span>{stepsExpanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
              </button>
            )}
            {card.ticks.length > 0 && (
              <button type="button" className="tick-toggle tabular whitespace-nowrap" aria-expanded={ticksExpanded} onClick={() => setTicksExpanded((v) => !v)}>
                <span>{chatPick(`${card.ticks.length} action${card.ticks.length === 1 ? "" : "s"}`, `${card.ticks.length} 次操作`)}</span>{ticksExpanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
              </button>
            )}
          </div>
        )}
      </div>

      {!card.isTerminal && card.status !== "compiling" && (
        <div className="run-progress-track" aria-hidden="true">
          <div className="run-progress-fill" style={{ transform: `scaleX(${progressRatio})` }} />
          <div className="run-progress-shimmer" />
        </div>
      )}

      {card.setupSteps && card.setupSteps.length > 0 && <SetupStepsStrip steps={card.setupSteps} isRunTerminal={Boolean(card.isTerminal)} hasExecutionStarted={hasExecStarted} />}

      {!card.isTerminal && card.status === "compiling" && (
        <div className="compiling-panel flex flex-col gap-[7px] px-[11px] py-2.5 rounded-[10px] bg-chat-surface border border-chat-border" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[12.5px] font-medium text-chat-text leading-[1.4] min-w-0 flex-1">{compilingHeadline}</span>
            {(repairRound > 0 || effortBadge) && (
              <div className="inline-flex items-center gap-[5px] shrink-0">
                {repairRound > 0 && <span className="text-[10.5px] font-semibold px-1.5 py-[1.5px] rounded-full whitespace-nowrap bg-(--warn-pill-bg) text-(--warn-fg) tabular">{chatPick(`Repair ${repairRound}/${card.compilingMaxRepairRounds || 5}`, `自修复 ${repairRound}/${card.compilingMaxRepairRounds || 5}`)}</span>}
                {effortBadge && <span className="text-[10.5px] font-semibold px-1.5 py-[1.5px] rounded-full whitespace-nowrap bg-chat-accent-soft text-chat-accent-text">{effortBadge}</span>}
              </div>
            )}
          </div>
          {compilingDetail && <div className="text-[11.5px] leading-[1.45] text-chat-secondary break-words">{compilingDetail}</div>}
          <div className="compiling-progress-track" aria-hidden="true"><div className="compiling-progress-bar" /></div>
        </div>
      )}

      {card.isTerminal && displayErrorText && <div className={errCls}>{displayErrorText}</div>}
      {card.isTerminal && (
        isZeroStageCrash ? (
          hasStartupVideo ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="pill-btn startup-video-toggle self-start"
                aria-expanded={startupVideoExpanded}
                onClick={() => setStartupVideoExpanded((v) => !v)}
              >
                <Play size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>
                  {startupVideoExpanded
                    ? chatPick("Hide startup video", "收起启动录屏")
                    : chatPick("View startup video", "查看启动录屏")}
                </span>
                {startupVideoExpanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
              </button>
              {startupVideoExpanded && (
                <div ref={videoWrapRef} className="min-w-0">
                  <RunAssertionSummary card={card} externalSeek={externalSeek} isLatestRun={isLatestRun} />
                </div>
              )}
            </div>
          ) : null
        ) : (
          <div ref={videoWrapRef} className="min-w-0">
            <RunAssertionSummary card={card} externalSeek={externalSeek} isLatestRun={isLatestRun} />
          </div>
        )
      )}
      {card.isTerminal && card.activeRetry && <ActiveSubRunPanel subRun={card.activeRetry} kind="retry" />}
      {card.isTerminal && !card.activeRetry && card.activeSegment && <ActiveSubRunPanel subRun={card.activeSegment} kind="segment" />}
      {card.isTerminal && !isSubRunLive && card.piReview && <PiReviewCard review={card.piReview} onSelectRetryVideo={handleSelectRetryVideo} />}
      {card.isTerminal && !isSubRunLive && !card.piReview && card.strongReview && <StrongReviewCard review={card.strongReview} onSeekEvidence={handleSeekEvidence} />}
      {!card.isTerminal && card.stages.length > 0 && <RunningStageList stages={card.stages} activeStageIndex={activeStageIndex} />}

      {!card.isTerminal && liveStatusText && (
        <div
          className="live-ticker"
          role="status"
          aria-live="polite"
          aria-label={chatPick("Live execution progress", "用例执行实时进度")}
          title={lastTick?.reasonNote || liveStatusText}
        >
          <span className="mini-spinner" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate text-chat-text font-medium">{liveStatusText}</span>
          {liveStatusMeta && <span className="text-[11.5px] text-chat-tertiary shrink-0 tabular">{liveStatusMeta}</span>}
        </div>
      )}

      {!card.isTerminal && displayErrorText && <div className={errCls}>{displayErrorText}</div>}
      {card.isTerminal && stepsExpanded && card.stages.length > 0 && (
        <div className="stage-list border-t border-chat-border pt-[11px] max-h-[320px] overflow-y-auto flex flex-col gap-1.5">
          {card.stages.map((st) => <StageRow key={st.index} stage={st} />)}
        </div>
      )}
      {ticksExpanded && card.ticks.length > 0 && (
        <div className="border-t border-chat-border pt-2.5 flex flex-col gap-1.5">
          {card.ticks.map((t) => {
            const durLabel = formatTickDurationMs(t.durationMs);
            const rawMode = t.mode.toUpperCase();
            const modeLabel = TICK_MODE_LABELS[t.mode.toLowerCase()] ?? rawMode;
            return (
              <div key={t.id} className="flex items-center gap-2 text-[12px]" title={t.reasonNote || t.actionSummary}>
                <span className="w-[26px] text-right text-chat-tertiary tabular shrink-0">#{t.tick}</span>
                <span className="min-w-[38px] text-chat-secondary font-semibold tabular whitespace-nowrap shrink-0">{chatPick(`S${t.stage}`, `第${t.stage}步`)}</span>
                <span className={`tick-mode shrink-0 ${t.mode === "s3" ? "is-s3" : t.mode === "s2" ? "is-s2" : "is-s1"}`} title={rawMode}>{modeLabel}</span>
                <span className="flex-1 min-w-0 truncate">{formatActionLabel(t.verb, t.actionSummary)}</span>
                {durLabel && <span className="text-[11.5px] text-chat-tertiary tabular shrink-0">{durLabel}</span>}
              </div>
            );
          })}
        </div>
      )}

      {(() => {
        if (!card.isTerminal || isSubRunLive || isAwaiting) return null;
        const showReportActions = Boolean(card.hasReportFile && reportUrl);
        const extraActionNodes = extraActions
          ? extraActions(card)
          : extension?.renderRunCardActions?.(toRunCardActionDTO(card, reportUrl));
        if (!showReportActions && !extraActionNodes) return null;
        return (
          <div className="run-card-actions border-t border-chat-border pt-[11px] flex flex-wrap gap-2">
            {showReportActions && reportUrl && (
              <>
                <button type="button" className="pill-btn" onClick={() => transport.shell.openReport({ runId: card.runId, url: reportUrl, runDirectoryPath: card.runDirectoryPath })}>
                  <Play size={12} fill="currentColor" aria-hidden="true" />{chatPick("View Report", "查看报告")}
                </button>
                <button type="button" className="pill-btn" onClick={() => transport.shell.openExternal(reportUrl)}>
                  <Compass size={13} strokeWidth={1.6} aria-hidden="true" />{chatPick("Open in Browser", "在浏览器中打开")}
                </button>
                {sharedUrl && (
                  <button type="button" className="pill-btn icon-only" onClick={() => transport.shell.openExternal(sharedUrl)} title={sharedUrl} aria-label={chatPick("Open report URL", "打开报告链接")}>
                    <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                )}
              </>
            )}
            {extraActionNodes}
          </div>
        );
      })()}
    </div>
  );
});
