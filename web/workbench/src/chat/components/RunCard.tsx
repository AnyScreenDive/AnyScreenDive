import { AlertTriangle, ChevronDown, ChevronUp, Compass, ExternalLink, Play, ShieldAlert } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useWorkbenchExtension } from "../../extensions/context.tsx";
import { toRunCardActionDTO } from "../../extensions/types.ts";
import { chatPick, useChatLang } from "../lib/chatI18n";
import {
  formatActionLabel, formatCompilingDetail, formatCompilingHeadline, formatEffortBadge,
  formatRunErrorText, formatRunFailureKind, formatTickDurationMs, localizeLiveRunProgressLine,
  localizedRunStatusToken, normalizeChineseEllipsis, normalizeLiveLine, normalizeRunStatusToken,
  stripInconclusiveSuffix, TICK_MODE_LABELS,
} from "../lib/runCardFormatters";
import { formatElapsedSec, useLiveElapsedSec } from "../lib/timeFormat";
import { safeChatUrl } from "../lib/safeUrl.ts";
import { collapseAppTransitions, hasMultipleDistinctApps } from "../lib/toolSummaryFormatters.ts";
import { cx } from "../lib/ui";
import { computeRunCardHeaderCounts, resolveRunVideoSources } from "../lib/videoSourceResolver";
import { useHostTransport } from "../transport";
import {
  isRunCardInconclusive, isStageSuperseded, resolveRunOutcome, resolveStageVerdict,
  type SwiftRunCard,
} from "../types";
import { PiReviewCard } from "./PiReviewCard";
import { RunAssertionSummary, type ExternalSeekRequest } from "./RunAssertionPanel";
import {
  ActiveSubRunPanel, isStagePendingAudit, resolveActiveStageIndex, RunningStageList, StageRow,
} from "./RunCardStages";
import { SetupStepsStrip } from "./SetupStepsStrip";
import { StrongReviewCard } from "./StrongReviewCard";

export { formatRunErrorText };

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
  const realStages = card.stages.filter((s) => s.index > 0);
  const activeStages = realStages.filter((s) => !isStageSuperseded(s));
  const supersededStages = realStages.filter((s) => isStageSuperseded(s));
  const allExecDone = !card.isTerminal && card.status === "running" && activeStages.length > 0 && (card.totalStages <= 0 || activeStages.length >= card.totalStages) && activeStages.every((s) => s.execDone);
  const pendingAudit = activeStages.filter((s) => isStagePendingAudit(s, Boolean(card.isTerminal)));
  const activeStageIndex = resolveActiveStageIndex(realStages, lastTick);
  const totalSteps = card.totalStages > 0 ? card.totalStages : activeStages.length;
  const execDoneCount = activeStages.filter((s) => s.execDone || s.auditPassed != null).length;
  const progressRatio = totalSteps > 0
    ? Math.min(1, Math.max(0.06, allExecDone ? (pendingAudit.length > 0 ? 0.92 : 0.98) : (execDoneCount + 0.35) / totalSteps))
    : 0.12;
  const isSubRunLive = Boolean(card.activeRetry || card.activeSegment);
  const isAwaiting = card.isTerminal && !isSubRunLive && Boolean(isTurnActive);
  const hasExecStarted = card.isTerminal || card.ticks.length > 0 || activeStages.some((s) => s.execDone || s.auditPassed != null);
  const effectiveOutcome = card.isTerminal ? resolveRunOutcome(card) : null;
  const isInc = card.isTerminal && effectiveOutcome === "inconclusive";
  const isEffectivePass = effectiveOutcome === "pass";
  const isZeroStageCrash = card.isTerminal && card.totalStages === 0 && (card.status === "failed" || card.status === "interrupted");
  const hasStartupVideo = useMemo(() => (isZeroStageCrash ? resolveRunVideoSources(card).length > 0 : false), [isZeroStageCrash, card]);
  const latestTailLine = useMemo(() => {
    const raw = (liveTailLines ?? []).filter((l) => l.trim().length > 0).at(-1);
    return raw ? localizeLiveRunProgressLine(raw) : null;
  }, [liveTailLines, isZh]);
  const lastTickDurationLabel = lastTick ? formatTickDurationMs(lastTick.durationMs) : null;
  const needsReview = card.isTerminal && card.status === "passed" && !isInc && !isSubRunLive
    ? activeStages.filter((s) => resolveStageVerdict(s) === "pass" && s.auditNeedsReview === true).length : 0;
  const unverifiedStages = card.isTerminal && !isInc && !isSubRunLive && !isAwaiting
    ? activeStages.filter((s) => resolveStageVerdict(s) === "unverified") : [];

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
  const statusToken =
    normalizeRunStatusToken(card.status) ??
    normalizeRunStatusToken(rawStatusText) ??
    normalizeRunStatusToken(card.outcome);
  const cleanedStatusLabel =
    localizedRunStatusToken(statusToken, chatPick) ||
    localizedRunStatusToken(normalizeRunStatusToken(rawStatusText), chatPick) ||
    (isZh ? rawStatusText : (/[\u4e00-\u9fff]/.test(rawStatusText) ? "" : rawStatusText)) ||
    localizedRunStatusToken(normalizeRunStatusToken(card.status), chatPick) ||
    String(card.status ?? "");
  const transitional = isAwaiting
    ? isRunCardInconclusive(card) ? { label: chatPick("Inconclusive · Pi reviewing", "初审无法判定 · Pi 复核中"), tone: "is-trans-review" }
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
          ? chatPick("Inconclusive", "无法判定")
          : cleanedStatusLabel,
  );
  const headerCounts = useMemo(() => computeRunCardHeaderCounts(card), [card]);
  const headerStepLabel = totalSteps > 0
    ? card.isTerminal
      ? headerCounts.showAssertionBreakdown
        ? chatPick(`${headerCounts.passedAssertions}/${headerCounts.totalAssertions} assertions · ${totalSteps} stages`, `${headerCounts.passedAssertions}/${headerCounts.totalAssertions} 断言 · ${totalSteps} 阶段`)
        : chatPick(`${card.stagesPassed}/${totalSteps} passed`, `${card.stagesPassed}/${totalSteps} 阶段通过`)
      : pendingAudit.length > 0
        ? chatPick(`${execDoneCount}/${totalSteps} executed · ${pendingAudit.length} verifying`, `已执行 ${execDoneCount}/${totalSteps} 阶段 · 核验中 ${pendingAudit.length}`)
        : execDoneCount >= totalSteps
          ? chatPick(`${totalSteps}/${totalSteps} executed`, `已执行 ${totalSteps}/${totalSteps} 阶段`)
          : chatPick(`Stage ${activeStageIndex > 0 ? Math.min(activeStageIndex, totalSteps) : Math.min(execDoneCount + 1, totalSteps)}/${totalSteps}`, `阶段 ${activeStageIndex > 0 ? Math.min(activeStageIndex, totalSteps) : Math.min(execDoneCount + 1, totalSteps)}/${totalSteps}`)
    : null;
  const liveStatusText = card.status === "compiling"
    ? null
    : allExecDone
      ? (pendingAudit.length
        ? chatPick(`All ${activeStages.length} stage(s) executed; verifying stage ${pendingAudit.map((s) => s.index).join(", ")}…`, `全部 ${activeStages.length} 阶段操作已完成，正在核验阶段 ${pendingAudit.map((s) => s.index).join("、")} 断言…`)
        : chatPick(`All ${activeStages.length} stage(s) executed; generating report…`, `全部 ${activeStages.length} 阶段操作已完成，正在生成回放报告…`))
      : latestTailLine
        ? latestTailLine
        : lastTick
          ? normalizeLiveLine(`${totalSteps > 0 && lastTick.stage > 0 ? chatPick(`Stage ${lastTick.stage}/${totalSteps} · `, `阶段 ${lastTick.stage}/${totalSteps} · `) : ""}${formatActionLabel(lastTick.verb, lastTick.actionSummary)}`)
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
  const failureMeta = isEffectivePass ? null : formatRunFailureKind(card.failureKind);
  const errCls = cx(
    "text-[13px] leading-[1.45] select-text",
    failureMeta ? (failureMeta.tone === "error" ? "text-chat-red" : "text-chat-orange") : card.status === "interrupted" ? "text-chat-orange" : "text-chat-red",
  );
  const displayErrorText = !isEffectivePass && card.errorText ? formatRunErrorText(card.errorText) : "";
  const failureSummaryText =
    card.isTerminal && !isEffectivePass && !displayErrorText && failureMeta?.description ? failureMeta.description : "";
  const hasTotalWall = typeof card.totalWallSec === "number" && Number.isFinite(card.totalWallSec) && card.totalWallSec >= 0;
  const hasExecWall = typeof card.wallSec === "number" && Number.isFinite(card.wallSec) && card.wallSec >= 0;
  const displayWallSec = hasTotalWall ? card.totalWallSec! : hasExecWall ? card.wallSec! : null;
  const wallBreakdownDiff = hasTotalWall && hasExecWall && Math.abs(card.totalWallSec! - card.wallSec!) > 1.0;
  const setupSec = wallBreakdownDiff ? Math.max(0, card.totalWallSec! - card.wallSec!) : 0;
  const fmtWall = (s: number) => (s >= 60 ? formatElapsedSec(s) : `${s.toFixed(1)}s`);
  const wallLabel = displayWallSec !== null
    ? wallBreakdownDiff
      ? chatPick(`Total ${fmtWall(displayWallSec)}`, `总 ${fmtWall(displayWallSec)}`)
      : fmtWall(displayWallSec)
    : null;
  const wallTitle = displayWallSec !== null
    ? wallBreakdownDiff
      ? chatPick(
        `Total ${fmtWall(displayWallSec)} (Setup ${fmtWall(setupSec)} + Exec ${fmtWall(card.wallSec!)})`,
        `总耗时 ${fmtWall(displayWallSec)}（准备 ${fmtWall(setupSec)} + 执行 ${fmtWall(card.wallSec!)}）`,
      )
      : hasTotalWall
        ? chatPick("Total duration", "总耗时")
        : chatPick("Execution duration", "执行耗时")
    : undefined;

  const collapsedTransitions = useMemo(
    () => collapseAppTransitions(card.appTransitions) ?? [],
    [card.appTransitions],
  );
  const showAppTransitions = hasMultipleDistinctApps(collapsedTransitions);

  return (
    <div ref={cardRef} className={cx("run-card", (!card.isTerminal || isSubRunLive || isAwaiting) && "is-live", isInc && "is-inconclusive")}>
      {showAppTransitions && (
        <div
          className="run-app-transitions"
          aria-label={chatPick("App transition path", "跨应用切换路径")}
        >
          {collapsedTransitions.map((appName, idx) => (
            <span key={`${idx}-${appName}`} className="inline-flex items-center gap-1.5 shrink-0">
              {idx > 0 && <span className="text-chat-tertiary select-none" aria-hidden="true">→</span>}
              <span className="run-app-transition-chip">{appName}</span>
            </span>
          ))}
        </div>
      )}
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
        {failureMeta && card.isTerminal && (
          <span className={`run-failure-badge is-${failureMeta.tone}`} title={failureMeta.description || failureMeta.label}>
            <AlertTriangle size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{failureMeta.label}</span>
          </span>
        )}
        {unverifiedStages.length > 0 && (
          <span
            className="review-badge is-discrepant tabular"
            title={chatPick("Some steps ran without independent audit", "部分步骤已执行但未经过独立审计")}
          >
            {chatPick(`Unverified ${unverifiedStages.length}`, `未审计 ${unverifiedStages.length}`)}
          </span>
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
        {wallLabel !== null ? <span className="text-[12px] text-chat-tertiary tabular" title={wallTitle}>{wallLabel}</span>
          : liveElapsedSec !== null ? <span className="text-[12px] text-chat-tertiary tabular">{formatElapsedSec(liveElapsedSec)}</span> : null}
        {((card.isTerminal && realStages.length > 0) || card.ticks.length > 0) && (
          <div className="inline-flex items-center gap-1.5 shrink-0 ml-auto">
            {card.isTerminal && realStages.length > 0 && (
              <button type="button" className="tick-toggle tabular whitespace-nowrap" aria-expanded={stepsExpanded} onClick={() => setStepsExpanded((v) => !v)} title={supersededStages.length > 0 ? chatPick(`${activeStages.length} stage(s), ${supersededStages.length} replanned attempt(s)`, `${activeStages.length} 个阶段，含 ${supersededStages.length} 项已重规划旧尝试`) : undefined}>
                <span>
                  {activeStages.length > 0
                    ? chatPick("Details", "明细")
                    : chatPick(`${supersededStages.length} replanned`, `${supersededStages.length} 项旧尝试`)}
                </span>{stepsExpanded ? <ChevronUp size={11} strokeWidth={1.8} /> : <ChevronDown size={11} strokeWidth={1.8} />}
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
      {card.isTerminal && failureSummaryText && <div className={cx(errCls, "opacity-90")}>{failureSummaryText}</div>}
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
      {!card.isTerminal && activeStages.length > 0 && <RunningStageList stages={activeStages} activeStageIndex={activeStageIndex} />}

      {!card.isTerminal && liveStatusText && (
        <div
          className="live-ticker"
          role="status"
          aria-live="polite"
          aria-label={chatPick("Live execution progress", "用例执行实时进度")}
          title={lastTick?.reasonNote || liveStatusText}
        >
          <span className="w-[6px] h-[6px] rounded-full bg-chat-accent shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0 truncate text-chat-text font-medium">{liveStatusText}</span>
          {liveStatusMeta && <span className="text-[11.5px] text-chat-tertiary shrink-0 tabular">{liveStatusMeta}</span>}
        </div>
      )}

      {!card.isTerminal && displayErrorText && <div className={errCls}>{displayErrorText}</div>}
      {card.isTerminal && stepsExpanded && realStages.length > 0 && (
        <div className="stage-list border-t border-chat-border pt-[11px] max-h-[320px] overflow-y-auto flex flex-col gap-1.5">
          {activeStages.map((st) => <StageRow key={st.index} stage={st} />)}
          {supersededStages.length > 0 && (
            <details className="mt-0.5">
              <summary className="cursor-pointer select-none py-0.5 text-[11.5px] font-medium text-chat-tertiary">
                {chatPick(`Replanned attempts (${supersededStages.length})`, `已重规划旧尝试（${supersededStages.length}）`)}
              </summary>
              <div className="flex flex-col gap-1.5 pt-1.5">
                {supersededStages.map((st) => <StageRow key={st.index} stage={st} />)}
              </div>
            </details>
          )}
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
