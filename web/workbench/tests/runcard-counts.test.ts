import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyAssertionEntryBucket, collectAssertionDisplayRows, computeRunCardHeaderCounts,
  resolveDisplayVideoDurationSec, resolveRunVideoSources,
} from "../src/chat/lib/videoSourceResolver.ts";
import { formatReportBudgetReason } from "../src/report-viewer/i18n.ts";
import {
  computeRetryScrubMs, computeTimelinePlayheadPct, isRetryVideoSource, resolveRetryDurationMs,
} from "../src/report-viewer/timeline-math.ts";
import { normalizeRunCard } from "../src/chat/lib/evidenceNormalizer.ts";
import {
  formatBudgetReasonText, formatPiReviewText, formatRunErrorText, formatRunFailureKind, formatStageFailureBadge, formatTickDurationMs,
  localizeLiveRunProgressLine, localizedRunStatusToken, normalizeRunStatusToken,
} from "../src/chat/lib/runCardFormatters.ts";
import { collapseAppTransitions, hasMultipleDistinctApps } from "../src/chat/lib/toolSummaryFormatters.ts";
import {
  isStageSuperseded, resolveActiveStageIndex, resolveStageVerdict, summarizeRunAssertionCounts, type SwiftRunCard, type SwiftStageItem,
} from "../src/chat/types.ts";
import {
  clampTimeSec,
  computeProgressPct,
  isInteractiveSpaceTarget,
  isSpaceKeyEvent,
  ratioFromPointer,
  resolveScrubKeyTarget,
} from "../src/chat/components/videoScrubberMath.ts";
import {
  beginReportDetailRequest,
  buildActiveReportFromDetail,
  createReportDetailState,
  formatReportTitle,
  mergeReportItemWithDetail,
  nextSelectedRunIdAfterDelete,
  pruneDeletedSelection,
  pruneSelectionToExisting,
  resolveBatchDeleteOutcome,
  resolveOutcome,
  resolveReportDetailFailure,
  resolveReportDetailSuccess,
  resolveReportWallDisplay,
  resolveStageRatio,
  selectDetailForActiveRun,
  type ReportDetailPayload,
} from "../src/components/reportHistoryState.ts";
import { i18n, setAppLanguage } from "../src/i18n/index.ts";

function makeCard(stages: SwiftRunCard["stages"], totalStages: number, stagesPassed: number): SwiftRunCard {
  return {
    runId: "run-test-counts",
    title: "Test run",
    runDirectoryPath: "/tmp/run-test-counts",
    status: "passed",
    isTerminal: true,
    totalStages,
    stagesPassed,
    stages,
    ticks: [],
    hasReportFile: false,
    hasVideo: false,
  };
}

describe("computeRunCardHeaderCounts", () => {
  it("counts expanded multi-keyPoint sub-assertions instead of only asserted stage count", () => {
    const card = makeCard(
      [
        { index: 1, act: "Open app", mode: "action", execDone: true, auditPassed: true },
        {
          index: 2,
          act: "Check balance card",
          mode: "assert",
          assertText: "Verify balance and tier",
          execDone: true,
          auditPassed: true,
          keyPoints: [
            { index: 1, stageIndex: 2, point: "Balance visible", evidence: "ok", ok: true },
            { index: 2, stageIndex: 2, point: "Tier badge visible", evidence: "ok", ok: true },
            { index: 3, stageIndex: 2, point: "No loading shimmer", evidence: "ok", ok: true },
          ],
        },
        {
          index: 3,
          act: "Check receipt",
          mode: "assert",
          assertText: "Verify code and amount",
          execDone: true,
          auditPassed: true,
          keyPoints: [
            { index: 1, stageIndex: 3, point: "Code matches", evidence: "ok", ok: true },
            { index: 2, stageIndex: 3, point: "Amount matches", evidence: "ok", ok: true },
          ],
        },
      ],
      3,
      3,
    );

    const { displayRows, assertStages } = collectAssertionDisplayRows(card);
    const panelCounts = summarizeRunAssertionCounts(displayRows, assertStages, card.inconclusiveCount);
    const headerCounts = computeRunCardHeaderCounts(card);

    assert.equal(headerCounts.passedAssertions, panelCounts.passedCount);
    assert.equal(headerCounts.passedAssertions, 5);
    assert.equal(headerCounts.totalAssertions, 5);
    assert.equal(headerCounts.totalSteps, 3);
    assert.equal(headerCounts.showAssertionBreakdown, true);
  });

  it("keeps compact step summary when every stage has exactly one assertion", () => {
    const card = makeCard(
      [
        { index: 1, act: "Step 1", mode: "assert", assertText: "Check 1", execDone: true, auditPassed: true },
        { index: 2, act: "Step 2", mode: "assert", assertText: "Check 2", execDone: true, auditPassed: true },
      ],
      2,
      2,
    );
    const headerCounts = computeRunCardHeaderCounts(card);
    assert.equal(headerCounts.passedAssertions, 2);
    assert.equal(headerCounts.totalAssertions, 2);
    assert.equal(headerCounts.showAssertionBreakdown, false);
  });

  it("includes failed and inconclusive sub-assertions in totalAssertions", () => {
    const card = makeCard(
      [
        {
          index: 1,
          act: "Check dashboard",
          mode: "assert",
          assertText: "Multiple checks",
          execDone: true,
          auditPassed: false,
          keyPoints: [
            { index: 1, stageIndex: 1, point: "Header ok", evidence: "ok", ok: true },
            { index: 2, stageIndex: 1, point: "Total wrong", evidence: "mismatch", ok: false },
            { index: 3, stageIndex: 1, point: "Chart unclear", evidence: "blurry", ok: false, verdict: "inconclusive" },
          ],
        },
      ],
      1,
      0,
    );
    const headerCounts = computeRunCardHeaderCounts(card);
    assert.equal(headerCounts.passedAssertions, 1);
    assert.equal(headerCounts.totalAssertions, 3);
    assert.equal(headerCounts.showAssertionBreakdown, true);
  });
});

const stage = (overrides: Partial<SwiftStageItem>): SwiftStageItem => ({
  index: 1,
  mode: "s1",
  act: "Check",
  execDone: true,
  ...overrides,
});

describe("run card stage verification, status, failure, and asset normalization", () => {
  it("prioritizes failure and inconclusive statuses ahead of executed_unverified", () => {
    const passStage = stage({ stageStatus: "pass", auditPassed: null, verificationState: "executed_unverified" });
    const failStage = stage({ stageStatus: "fail", auditPassed: null, verificationState: "executed_unverified" });
    const timeoutStage = stage({ stageStatus: "timeout", auditPassed: null, verificationState: "executed_unverified" });
    const maxStepsStage = stage({ stageStatus: "max_steps", auditPassed: null, verificationState: "executed_unverified" });
    const errorStage = stage({ stageStatus: "error", auditPassed: null, verificationState: "executed_unverified" });
    const inconclusiveStage = stage({ stageStatus: "inconclusive", auditPassed: null, verificationState: "executed_unverified" });
    assert.equal(resolveStageVerdict(passStage), "unverified");
    assert.equal(resolveStageVerdict(failStage), "fail");
    assert.equal(resolveStageVerdict(timeoutStage), "fail");
    assert.equal(resolveStageVerdict(maxStepsStage), "fail");
    assert.equal(resolveStageVerdict(errorStage), "fail");
    assert.equal(resolveStageVerdict(inconclusiveStage), "inconclusive");

    const audited = stage({ stageStatus: "pass", auditPassed: true, auditVerdict: "pass", verificationState: "audited_pass" });
    assert.equal(resolveStageVerdict(audited), "pass");
  });

  it("filters phantom Stage 0 rows and formats tick durations cleanly", async () => {
    const card = makeCard(
      [
        stage({ index: 0, act: "splitter_progress", execDone: false, stageStatus: "running" }),
        stage({ index: 1, act: "Verify header", mode: "assert", assertText: "Header visible", execDone: true, auditPassed: true }),
      ],
      1,
      1,
    );
    const { activeStages, displayRows } = collectAssertionDisplayRows(card);
    assert.deepEqual(activeStages.map((s) => s.index), [1]);
    assert.deepEqual(displayRows.map((s) => s.index), [1]);
    assert.equal(formatTickDurationMs(891), "891ms");
    assert.equal(formatTickDurationMs(2383), "2.4s");
    try {
      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(formatStageFailureBadge("timeout"), "执行超时");
      assert.equal(formatStageFailureBadge("max_steps"), "达步数上限");
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      assert.equal(formatStageFailureBadge("timeout"), "Timed out");
      assert.equal(formatStageFailureBadge("max_steps"), "Max steps");
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("keeps pending stages unexecuted even with stale executed_unverified state", () => {
    const pending = stage({ execDone: false, stageStatus: null, verificationState: "executed_unverified" });
    assert.equal(resolveStageVerdict(pending), "unexecuted");
    const pendingFail = stage({ execDone: false, stageStatus: "error", verificationState: "executed_unverified" });
    assert.equal(resolveStageVerdict(pendingFail), "fail");
    const executedPendingAudit = stage({ execDone: true, stageStatus: "pass", verificationState: "executed_unverified" });
    assert.equal(resolveStageVerdict(executedPendingAudit), "unverified");
  });

  it("localizes live progress lines for zh-CN and en", async () => {
    try {
      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(
        localizeLiveRunProgressLine("Run running · 0/2 stage(s) · 15 tick(s)"),
        "执行中 · 0/2 阶段 · 15 次操作",
      );
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      assert.equal(
        localizeLiveRunProgressLine("Run running · 0/2 stage(s) · 15 tick(s)"),
        "Running · 0/2 stage(s) · 15 tick(s)",
      );
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("prioritizes superseded/replanned stages over stale fail verdicts and keeps failure statuses out of exempt", () => {
    const replanned = stage({
      isSuperseded: true,
      stageStatus: "skipped",
      supersededByReplan: 1,
      auditVerdict: "fail",
      auditPassed: false,
    });
    const replanMarkerOnly = stage({
      stageStatus: "fail",
      supersededByReplan: 2,
      auditVerdict: "fail",
      auditPassed: false,
    });
    const boolSuperseded = stage({
      index: 1,
      stageStatus: "running",
      supersededByReplan: true,
      execDone: false,
    });
    assert.equal(resolveStageVerdict(replanned), "skipped");
    assert.equal(resolveStageVerdict(replanMarkerOnly), "skipped");
    assert.equal(isStageSuperseded(boolSuperseded), true);
    assert.equal(resolveActiveStageIndex([boolSuperseded, stage({ index: 2, execDone: false })]), 2);
    assert.equal(resolveStageVerdict(stage({ stageStatus: "max_steps", execDone: true })), "fail");
    assert.equal(resolveStageVerdict(stage({ stageStatus: "timeout", execDone: true })), "fail");
    assert.equal(resolveStageVerdict(stage({ auditTier: "tool", auditPassed: null })), "exempt");

    assert.deepEqual(collapseAppTransitions(["OmniLife", "OmniLife", "QuickAuth", "QuickAuth", "OmniLife"]), ["OmniLife", "QuickAuth", "OmniLife"]);
    assert.equal(hasMultipleDistinctApps(["OmniLife", "QuickAuth", "OmniLife"]), true);
    assert.equal(hasMultipleDistinctApps(["OmniLife"]), false);
    const withTransitions = normalizeRunCard({
      runId: "run-apps",
      title: "Cross-app",
      runDirectoryPath: "/tmp/run-apps",
      status: "passed",
      stagesPassed: 1,
      totalStages: 1,
      stages: [],
      ticks: [],
      app_transitions: ["OmniLife", "OmniLife", "QuickAuth", "OmniLife"],
    } as unknown as SwiftRunCard);
    assert.deepEqual(withTransitions?.appTransitions, ["OmniLife", "QuickAuth", "OmniLife"]);
  });

  it("counts unverified assertions separately and includes them in totalAssertions", () => {
    const card = makeCard(
      [
        stage({
          index: 1,
          mode: "assert",
          assertText: "Verify total",
          stageStatus: "pass",
          auditPassed: null,
          verificationState: "executed_unverified",
        }),
      ],
      1,
      0,
    );
    const { displayRows, assertStages } = collectAssertionDisplayRows(card);
    const counts = summarizeRunAssertionCounts(displayRows, assertStages, card.inconclusiveCount);
    assert.equal(counts.unverifiedCount, 1);
    assert.equal(counts.passedCount, 0);
    assert.equal(counts.failedCount, 0);
    assert.equal(counts.exemptCount, 0);

    const headerCounts = computeRunCardHeaderCounts(card);
    assert.equal(headerCounts.unverifiedAssertions, 1);
    assert.equal(headerCounts.totalAssertions, 1);
    assert.equal(headerCounts.passedAssertions, 0);
  });

  it("normalizes status tokens from both English and Chinese backend labels", () => {
    assert.equal(normalizeRunStatusToken("passed"), "passed");
    assert.equal(normalizeRunStatusToken("Passed"), "passed");
    assert.equal(normalizeRunStatusToken("已完成"), "passed");
    assert.equal(normalizeRunStatusToken("未通过"), "failed");
    assert.equal(normalizeRunStatusToken("执行中…"), "running");
    assert.equal(normalizeRunStatusToken("正在拆解任务…"), "compiling");
    assert.equal(normalizeRunStatusToken("已手动接管"), "interrupted");
    assert.equal(localizedRunStatusToken("passed", (en) => en), "Passed");
    assert.equal(localizedRunStatusToken("passed", (_en, zh) => zh), "已通过");
  });

  it("distinguishes failure kinds with labels and tones and humanizes budget errors", async () => {
    assert.equal(formatRunFailureKind("assertion_failed")?.tone, "error");
    assert.equal(formatRunFailureKind("execution_error")?.tone, "error");
    assert.equal(formatRunFailureKind("timeout")?.tone, "warn");
    assert.equal(formatRunFailureKind("max_steps")?.tone, "warn");
    assert.equal(formatRunFailureKind("wall_budget_exceeded")?.tone, "warn");
    assert.equal(formatRunFailureKind("interrupted")?.tone, "neutral");
    assert.equal(formatRunFailureKind(null), null);

    try {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      assert.equal(formatRunErrorText("wall_budget_exceeded"), "Execution time budget reached");
      assert.equal(
        formatRunErrorText("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)"),
        "Task planning time budget reached",
      );
      assert.equal(
        formatRunErrorText("Traceback (most recent call last):\n  File \"a.py\", line 1, in <module>\nTimeoutError: wall_budget_exceeded"),
        "Execution time budget reached",
      );

      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(formatRunErrorText("wall_budget_exceeded"), "执行总耗时达到预算上限");
      assert.equal(
        formatRunErrorText("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)"),
        "任务规划阶段耗时达到预算上限",
      );
      assert.equal(
        formatRunErrorText("Audit LLM wall budget exhausted"),
        "断言核验阶段耗时达到预算上限",
      );
      assert.equal(
        formatRunErrorText("Replan LLM wall budget exhausted before attempt"),
        "重新规划阶段耗时达到预算上限",
      );
      assert.equal(formatRunErrorText("Network reset by peer"), "Network reset by peer");
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("normalizes replay run cards with isTerminal, statusLabel, and report artifact URLs", () => {
    const raw = {
      runId: "run-1",
      title: "Replay card",
      status: "passed",
      outcome: "pass",
      stagesPassed: 1,
      totalStages: 1,
      runDirectoryPath: "/tmp/run-1",
      hasReportFile: true,
      posterURLString: "frames/ckpt_S01_settled.jpg",
      videoURLString: "recording.mp4",
      reportURLString: "report.html",
      stages: [
        {
          index: 1,
          mode: "s1",
          act: "Check",
          execDone: true,
          stageStatus: "pass",
          auditPassed: true,
          auditVerdict: "pass",
          verificationState: "audited_pass",
          frameRelativePath: "frames/ckpt_S01_settled.jpg",
          frameURLString: "frames/ckpt_S01_settled.jpg",
          keyPoints: [{ index: 1, stageIndex: 1, point: "ok", evidence: "e", ok: true, frameURLString: "frames/kp.jpg" }],
          roiCrops: [{ cropPath: "frames/crop.jpg", framePath: "frames/frame.jpg", boxNorm: [0, 0, 1, 1], scale: 1, purpose: "x" }],
        },
      ],
      ticks: [],
      crossStageLedger: [{ key: "k", value: "v", stageIndex: 1, source: "model", framePath: "frames/ledger.jpg" }],
      piReview: {
        verdict: "confirm_pass",
        overallPassed: true,
        summary: "ok",
        stages: [
          {
            stageIndex: 1,
            finalPassed: true,
            disposition: "confirm_pass",
            reason: "ok",
            evidenceFrames: ["frames/pi.jpg"],
            retryVideoPath: "retry.mp4",
          },
        ],
        retries: [{ retryRunId: "retry-1", stageIndices: [1], passed: true, videoPath: "retry.mp4", summary: "ok" }],
      },
      strongReview: {
        status: "confirmed",
        model: "m",
        summary: "ok",
        items: [{ stageIndex: 1, reviewedPassed: true, agrees: true, reason: "ok", evidenceFrames: [{ framePath: "frames/strong.jpg", label: "S1" }] }],
      },
      segments: [{ segmentIndex: 2, segmentRunId: "seg-2", segmentLabel: "Seg", stageIndices: [1], passed: true, videoPath: "seg.mp4" }],
    } as unknown as SwiftRunCard;
    const normalized = normalizeRunCard(raw);
    assert.ok(normalized);
    assert.equal(normalized.isTerminal, true);
    assert.equal(normalized.statusLabel, "Passed");
    const artifact = (rel: string) => `/api/v1/reports/run-1/artifacts/${rel}`;
    assert.equal(normalized.reportURLString, artifact("report.html"));
    assert.equal(normalized.videoURLString, artifact("recording.mp4"));
    assert.equal(normalized.posterURLString, artifact("frames/ckpt_S01_settled.jpg"));
    assert.equal(normalized.stages[0]?.frameURLString, artifact("frames/ckpt_S01_settled.jpg"));
    assert.equal(normalized.stages[0]?.keyPoints?.[0]?.frameURLString, artifact("frames/kp.jpg"));
    assert.equal(normalized.stages[0]?.roiCrops?.[0]?.cropUrl, artifact("frames/crop.jpg"));
    assert.equal(normalized.stages[0]?.roiCrops?.[0]?.frameUrl, artifact("frames/frame.jpg"));
    assert.equal(normalized.crossStageLedger?.[0]?.frameUrl, artifact("frames/ledger.jpg"));
    assert.deepEqual(normalized.piReview?.stages[0]?.evidenceFrameURLs, [artifact("frames/pi.jpg")]);
    assert.equal(normalized.piReview?.stages[0]?.retryVideoURLString, artifact("retry.mp4"));
    assert.equal(normalized.piReview?.retries[0]?.videoURLString, artifact("retry.mp4"));
    assert.equal(normalized.strongReview?.items[0]?.evidenceFrames?.[0]?.frameURLString, artifact("frames/strong.jpg"));
    assert.equal(normalized.segments?.[0]?.videoURLString, artifact("seg.mp4"));
    assert.equal(normalizeRunCard(normalized, normalized), normalized);
  });
});

describe("videoScrubberMath", () => {
  it("clamps time, progress percentage, and pointer ratio within safe bounds", () => {
    assert.equal(clampTimeSec(-2, 10), 0);
    assert.equal(clampTimeSec(4.5, 10), 4.5);
    assert.equal(clampTimeSec(14, 10), 10);
    assert.equal(clampTimeSec(5, 0), 0);
    assert.equal(clampTimeSec(Number.NaN, 10), 0);
    assert.equal(computeProgressPct(2.5, 10), 25);
    assert.equal(computeProgressPct(15, 10), 100);
    assert.equal(computeProgressPct(3, 0), 0);
    assert.equal(ratioFromPointer(50, 100, 200), 0);
    assert.equal(ratioFromPointer(150, 100, 200), 0.25);
    assert.equal(ratioFromPointer(400, 100, 200), 1);
    assert.equal(ratioFromPointer(150, 100, 0), 0);
  });

  it("resolves keyboard scrub steps for arrows, shift+arrows, Home, and End", () => {
    assert.equal(resolveScrubKeyTarget({ key: "ArrowRight", currentTimeSec: 4, durationSec: 12 }), 5);
    assert.equal(resolveScrubKeyTarget({ key: "ArrowLeft", currentTimeSec: 4, durationSec: 12 }), 3);
    assert.equal(resolveScrubKeyTarget({ key: "ArrowRight", shiftKey: true, currentTimeSec: 4, durationSec: 12 }), 9);
    assert.equal(resolveScrubKeyTarget({ key: "ArrowLeft", shiftKey: true, currentTimeSec: 4, durationSec: 12 }), 0);
    assert.equal(resolveScrubKeyTarget({ key: "ArrowRight", shiftKey: true, currentTimeSec: 10, durationSec: 12 }), 12);
    assert.equal(resolveScrubKeyTarget({ key: "Home", currentTimeSec: 7, durationSec: 12 }), 0);
    assert.equal(resolveScrubKeyTarget({ key: "End", currentTimeSec: 1, durationSec: 12 }), 12);
    assert.equal(resolveScrubKeyTarget({ key: "KeyA", currentTimeSec: 3, durationSec: 12 }), null);
    assert.equal(resolveScrubKeyTarget({ key: "ArrowRight", currentTimeSec: 0, durationSec: 0 }), null);
  });

  it("detects Space key events and skips interactive controls from hijack", () => {
    assert.equal(isSpaceKeyEvent({ key: " " }), true);
    assert.equal(isSpaceKeyEvent({ key: "Unidentified", code: "Space" }), true);
    assert.equal(isSpaceKeyEvent({ key: "Enter", code: "Enter" }), false);

    const makeClosestTarget = (match: string | null) => ({
      closest: (selector: string) => (match && selector.includes(match) ? {} : null),
    }) as unknown as EventTarget;

    assert.equal(isInteractiveSpaceTarget(makeClosestTarget("button")), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget("a")), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget("input")), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget("textarea")), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget("select")), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget('[role="button"]')), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget('[contenteditable="true"]')), true);
    assert.equal(isInteractiveSpaceTarget(makeClosestTarget(null)), false);
    assert.equal(isInteractiveSpaceTarget(null), false);
    assert.equal(isInteractiveSpaceTarget({ tagName: "BUTTON" } as unknown as EventTarget), true);
    assert.equal(
      isInteractiveSpaceTarget({ tagName: "DIV", getAttribute: (n: string) => (n === "role" ? "slider" : null) } as unknown as EventTarget),
      false,
    );
  });
});

describe("reportHistoryState guards", () => {
  it("immediately invalidates prior detail metadata and rejects out-of-order responses", () => {
    const initial = createReportDetailState();
    const reqA = beginReportDetailRequest(initial, "run-a");
    assert.equal(reqA.requestSeq, 1);
    assert.equal(reqA.loading, true);
    assert.equal(reqA.detail, null);

    const loadedA = resolveReportDetailSuccess(reqA, reqA.requestSeq, "run-a", {
      runId: "run-a",
      digest: "Report A summary",
      artifacts: ["a.png"],
    });
    assert.equal(loadedA.loading, false);
    assert.equal(loadedA.detail?.digest, "Report A summary");

    const reqB = beginReportDetailRequest(loadedA, "run-b");
    assert.equal(reqB.requestSeq, 2);
    assert.equal(reqB.activeRunId, "run-b");
    assert.equal(reqB.detail, null);
    assert.equal(reqB.loading, true);

    const staleA = resolveReportDetailSuccess(reqB, reqA.requestSeq, "run-a", {
      runId: "run-a",
      digest: "Stale A payload",
    });
    assert.equal(staleA, reqB);
    assert.equal(staleA.detail, null);

    const mismatchedPayload = resolveReportDetailSuccess(reqB, reqB.requestSeq, "run-b", {
      runId: "run-a",
      digest: "Wrong run payload",
    });
    assert.equal(mismatchedPayload, reqB);
    assert.equal(mismatchedPayload.detail, null);

    const staleFail = resolveReportDetailFailure(reqB, reqA.requestSeq, "run-a", "boom");
    assert.equal(staleFail, reqB);
    assert.equal(staleFail.loading, true);

    const failedB = resolveReportDetailFailure(reqB, reqB.requestSeq, "run-b", "HTTP 500");
    assert.equal(failedB.loading, false);
    assert.equal(failedB.detail, null);
    assert.equal(failedB.error, "HTTP 500");

    assert.equal(selectDetailForActiveRun(loadedA.detail, "run-b"), null);
    assert.equal(selectDetailForActiveRun(loadedA.detail, "run-a")?.runId, "run-a");
    assert.equal(
      formatReportTitle({ id: "run-b", title: "adhoc", verdict: "pass", createdAt: "" }, loadedA.detail).title,
      "run-b",
    );
  });

  it("prunes deleted and stale selections cleanly across full and partial batch deletes", () => {
    const items = [
      { id: "r1", runId: "run-1" },
      { id: "r2", runId: "run-2" },
      { id: "r3", runId: "run-3" },
    ];
    const partialOutcome = resolveBatchDeleteOutcome(items, [
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: new Error("locked") },
      { status: "fulfilled", value: undefined },
    ]);
    assert.equal(partialOutcome.succeededCount, 2);
    assert.equal(partialOutcome.failedCount, 1);
    assert.deepEqual(partialOutcome.failedIds, ["r2"]);

    const selected = new Set(["r1", "r2", "r3", "ghost"]);
    const afterPartial = pruneDeletedSelection(selected, partialOutcome.deletedIds);
    assert.deepEqual([...afterPartial], ["r2", "ghost"]);

    const afterReload = pruneSelectionToExisting(afterPartial, [{ id: "r2", runId: "run-2" }]);
    assert.deepEqual([...afterReload], ["r2"]);

    assert.equal(nextSelectedRunIdAfterDelete("run-1", partialOutcome.deletedIds), "");
    assert.equal(nextSelectedRunIdAfterDelete("run-2", partialOutcome.deletedIds), "run-2");

    const fullOutcome = resolveBatchDeleteOutcome(
      [{ id: "r2", runId: "run-2" }],
      [{ status: "fulfilled", value: undefined }],
    );
    const afterFull = pruneDeletedSelection(afterReload, fullOutcome.deletedIds);
    assert.equal(afterFull.size, 0);
  });

  it("prioritizes interrupted/timeout status over fail outcome and excludes replanned stages in resolveStageRatio", () => {
    assert.equal(resolveOutcome({ outcome: "fail", status: "interrupted" }), "interrupted");
    assert.equal(resolveOutcome({ outcome: "fail", status: "timeout" }), "interrupted");
    assert.equal(resolveOutcome({ verdict: "fail", status: "timed_out" }), "interrupted");
    assert.equal(resolveOutcome({ outcome: "pass", status: "timeout" }), "pass");
    assert.equal(resolveOutcome({ outcome: "fail", status: "failed" }), "fail");

    const item = { id: "run-replan", runId: "run-replan", title: "Replanned", verdict: "pass", outcome: "pass", status: "passed", totalStages: 4, stagesPassed: 4, createdAt: "" };
    const detail = {
      runId: "run-replan",
      summary: {
        stages: [
          { stage_index: 1, status: "fail", superseded_by_replan: 1 },
          { stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true } },
          { stage_index: 2, status: "pass", audit: { verdict: "pass", ok: true } },
          { stage_index: 3, status: "pass", audit: { verdict: "pass", ok: true } },
          { stage_index: 4, status: "pass", audit: { verdict: "pass", ok: true } },
        ],
      },
    };
    assert.deepEqual(resolveStageRatio(item, detail), { passed: 4, total: 4, unverified: 0 });
  });
});

describe("retry video dedup, real duration, 0-100% retry timeline, and superseded unexecuted collapse", () => {
  it("appends #1/#2 ordinals when multiple retry clips cover the same stages", async () => {
    const card: SwiftRunCard = {
      ...makeCard([stage({ index: 2, execDone: true, auditPassed: true }), stage({ index: 3, execDone: true, auditPassed: true })], 3, 3),
      videoURLString: "/api/v1/reports/r/artifacts/recording.mp4",
      piReview: {
        verdict: "retry_passed",
        overallPassed: true,
        summary: "ok",
        stages: [],
        retries: [
          { retryRunId: "rt-a", stageIndices: [2, 3], passed: false, videoURLString: "/api/v1/reports/r/artifacts/rt-a.mp4", summary: "first" },
          { retryRunId: "rt-b", stageIndices: [2, 3], passed: true, videoURLString: "/api/v1/reports/r/artifacts/rt-b.mp4", summary: "second" },
        ],
      },
    };
    try {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      const enRetries = resolveRunVideoSources(card).filter((s) => s.kind === "retry");
      assert.deepEqual(enRetries.map((s) => s.label), ["Retry S2,3 #1", "Retry S2,3 #2"]);
      assert.deepEqual(enRetries.map((s) => s.shortLabel), ["Retry S2,3 #1", "Retry S2,3 #2"]);

      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      const zhRetries = resolveRunVideoSources(card).filter((s) => s.kind === "retry");
      assert.deepEqual(zhRetries.map((s) => s.label), ["补跑 S2,3 #1", "补跑 S2,3 #2"]);
      assert.deepEqual(zhRetries.map((s) => s.shortLabel), ["补跑 S2,3 #1", "补跑 S2,3 #2"]);
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("prefers loaded real video.duration and maps is_retry clips across 0-100% independently", () => {
    assert.equal(resolveDisplayVideoDurationSec(12.4, 200), 12.4);
    assert.equal(resolveDisplayVideoDurationSec(0, 200), 200);
    assert.equal(resolveDisplayVideoDurationSec(Number.NaN, 45), 45);
    assert.equal(resolveDisplayVideoDurationSec(0, 0), 0);

    const retrySrc = { id: "rt-1", is_retry: true, duration_ms: 5100, stage_indices: [2, 3] };
    assert.equal(isRetryVideoSource(retrySrc), true);
    assert.equal(isRetryVideoSource({ id: "primary", is_segment: false, duration_ms: 200_000 }), false);
    assert.equal(resolveRetryDurationMs(5.1, 1000, 200_000), 5100);
    assert.equal(resolveRetryDurationMs(null, 5100, 200_000), 5100);

    assert.equal(computeRetryScrubMs(0, 5100), 0);
    assert.equal(computeRetryScrubMs(0.5, 5100), 2550);
    assert.equal(computeRetryScrubMs(1, 5100), 5100);
    assert.equal(
      computeTimelinePlayheadPct({ src: retrySrc, currentMs: 2550, primaryDurationMs: 200_000, retryDurationMs: 5100 }),
      50,
    );
    assert.equal(
      computeTimelinePlayheadPct({ src: retrySrc, currentMs: 5100, primaryDurationMs: 200_000, retryDurationMs: 5100 }),
      100,
    );
  });

  it("collapses superseded or pre-replan unexecuted assertions out of top attentionEntries", () => {
    const preReplanUnexecuted = stage({ index: 1, mode: "assert", assertText: "Old check", execDone: false });
    const skippedStage = stage({ index: 2, mode: "assert", assertText: "Replanned check", execDone: false, stageStatus: "skipped", supersededByReplan: 1 });
    const passedRetry = stage({ index: 3, mode: "assert", assertText: "Final check", execDone: true, auditPassed: true });
    const rescuedCard: SwiftRunCard = {
      ...makeCard([preReplanUnexecuted, skippedStage, passedRetry], 2, 2),
      outcome: "pass",
      piReview: { verdict: "retry_passed", overallPassed: true, summary: "rescued", stages: [], retries: [] },
    };
    const buckets = [preReplanUnexecuted, skippedStage, passedRetry].map((st) => ({
      index: st.index,
      bucket: classifyAssertionEntryBucket({ stage: st, card: rescuedCard }),
    }));
    assert.deepEqual(buckets, [
      { index: 1, bucket: "archived" },
      { index: 2, bucket: "archived" },
      { index: 3, bucket: "passed" },
    ]);

    // A genuinely failed run's trailing unexecuted stage remains in attention.
    const failedTail = stage({ index: 2, mode: "assert", assertText: "Pending tail", execDone: false });
    const failedHead = stage({ index: 1, mode: "assert", assertText: "Broken step", execDone: true, auditPassed: false });
    const failedCard: SwiftRunCard = {
      ...makeCard([failedHead, failedTail], 2, 0),
      status: "failed",
      outcome: "fail",
    };
    assert.equal(classifyAssertionEntryBucket({ stage: failedTail, card: failedCard }), "attention");
  });

  it("prioritizes detail.resolved over stale raw summary/runCard for rescued runs and falls back when absent", () => {
    const rescuedDetail: ReportDetailPayload = {
      runId: "run-rescued",
      hasVideo: true,
      videoUrl: "/api/v1/reports/run-rescued/artifacts/recording.mp4",
      resolved: {
        runId: "run-rescued",
        title: "Rescued checkout flow",
        platform: "web",
        pluginId: "chrome-cdp",
        deviceId: "browser-1",
        mtimeMs: 1700000100000,
        createdAtMs: 1700000000000,
        updatedAt: "2027-01-01T00:00:00.000Z",
        sizeBytes: 2048,
        outcome: "pass",
        status: "passed",
        isTerminal: true,
        stagesPassed: 3,
        verifiedStages: 2,
        executedUnverifiedStages: 1,
        totalStages: 3,
        wallSec: 37,
        totalWallSec: 42,
        totalWallMs: 42_000,
        setupWallMs: 5_000,
        execWallMs: 37_000,
        durationMs: 37_000,
        hasVideo: true,
        hasReport: true,
      },
      summary: {
        title: "adhoc",
        outcome: "fail",
        status: "failed",
        passed_stages: 0,
        total_stages: 0,
        totalWallMs: 99_000,
        stages: [
          { stage_index: 1, status: "fail" },
          { stage_index: 2, status: "fail" },
        ],
      },
      runCard: {
        outcome: "fail",
        status: "failed",
        stages: [{ stage_index: 1, status: "fail" }],
      },
    };

    const active = buildActiveReportFromDetail("run-rescued", rescuedDetail);
    assert.equal(resolveOutcome(active), "pass");
    assert.equal(active.title, "Rescued checkout flow");
    assert.equal(active.platform, "web");
    assert.equal(active.stagesPassed, 3);
    assert.equal(active.totalStages, 3);
    assert.deepEqual(resolveStageRatio(active, rescuedDetail), { passed: 3, total: 3, unverified: 1 });
    assert.deepEqual(resolveReportWallDisplay(active, rescuedDetail), {
      label: "42.0s",
      breakdown: "Setup 5.0s + Exec 37.0s",
    });

    const staleListItem = {
      id: "run-rescued",
      runId: "run-rescued",
      title: "adhoc",
      verdict: "fail",
      outcome: "fail",
      status: "failed",
      stagesPassed: 0,
      totalStages: 2,
      createdAt: "",
    };
    assert.deepEqual(formatReportTitle(staleListItem, rescuedDetail), {
      title: "Rescued checkout flow",
      isFallbackId: false,
    });
    const merged = mergeReportItemWithDetail(staleListItem, rescuedDetail);
    assert.equal(resolveOutcome(merged), "pass");
    assert.equal(merged.stagesPassed, 3);
    assert.equal(merged.totalStages, 3);
    assert.equal(mergeReportItemWithDetail(staleListItem, { runId: "other-run", resolved: rescuedDetail.resolved }), staleListItem);

    const zeroStageRescued: ReportDetailPayload = {
      ...rescuedDetail,
      resolved: { ...rescuedDetail.resolved!, totalStages: 0, stagesPassed: 0, executedUnverifiedStages: 0 },
    };
    assert.equal(resolveStageRatio(active, zeroStageRescued), null);

    const execOnlyWall: ReportDetailPayload = {
      ...rescuedDetail,
      resolved: { ...rescuedDetail.resolved!, totalWallMs: null, totalWallSec: null, setupWallMs: null, execWallMs: 5_000 },
    };
    assert.deepEqual(resolveReportWallDisplay(active, execOnlyWall), { label: "5.0s" });

    const legacyDetail: ReportDetailPayload = {
      runId: "run-legacy",
      hasVideo: false,
      summary: {
        goal: "Legacy failed checkout",
        outcome: "fail",
        status: "failed",
        platform: "android",
        total_stages: 2,
        passed_stages: 1,
        wallSec: 12.5,
      },
    };
    const legacyActive = buildActiveReportFromDetail("run-legacy", legacyDetail);
    assert.equal(resolveOutcome(legacyActive), "fail");
    assert.equal(legacyActive.title, "Legacy failed checkout");
    assert.equal(legacyActive.platform, "android");
    assert.deepEqual(resolveStageRatio(legacyActive, legacyDetail), { passed: 1, total: 2, unverified: 0 });
    assert.deepEqual(resolveReportWallDisplay(legacyActive, legacyDetail), { label: "12.5s" });
    assert.equal(mergeReportItemWithDetail(staleListItem, legacyDetail), staleListItem);
  });

  it("localizes budget exhaustion reasons in RunAssertionParts and report-viewer without altering normal evidence", async () => {
    const prevLang = i18n.language.startsWith("zh") ? "zh-CN" : "en";
    try {
      await setAppLanguage("zh-CN");
      assert.equal(formatBudgetReasonText("wall_budget_exceeded"), "执行总耗时达到预算上限");
      assert.equal(
        formatBudgetReasonText("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)"),
        "任务规划阶段耗时达到预算上限",
      );
      assert.equal(formatBudgetReasonText("audit wall_budget_exceeded"), "断言核验阶段耗时达到预算上限");
      assert.equal(formatBudgetReasonText("replan wall budget exhausted"), "重新规划阶段耗时达到预算上限");
      assert.equal(formatBudgetReasonText("reflection wall_budget_exceeded"), "步骤推理耗时达到预算上限");
      assert.equal(formatBudgetReasonText("Expected balance 1970.65"), "Expected balance 1970.65");
      assert.equal(formatBudgetReasonText("  "), "");

      await setAppLanguage("en");
      assert.equal(formatBudgetReasonText("wall_budget_exceeded"), "Execution time budget reached");
      assert.equal(
        formatBudgetReasonText("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)"),
        "Task planning time budget reached",
      );
      assert.equal(formatBudgetReasonText("Expected balance 1970.65"), "Expected balance 1970.65");

      assert.equal(
        formatReportBudgetReason("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)", "zh"),
        "任务规划阶段耗时达到预算上限",
      );
      assert.equal(
        formatReportBudgetReason("BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)", "en"),
        "Task planning time budget reached",
      );
      assert.equal(formatReportBudgetReason("wall_budget_exceeded", "zh"), "执行总耗时达到预算上限");
      assert.equal(formatReportBudgetReason("wall_budget_exceeded", "en"), "Execution time budget reached");
      assert.equal(formatReportBudgetReason("Row count matched 12 items", "zh"), "Row count matched 12 items");
      assert.equal(formatReportBudgetReason("Row count matched 12 items", "en"), "Row count matched 12 items");

      const retryStartSample =
        "定向补跑 S1 启动失败（BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)），已记录到初次报告。";
      const retryShortSample =
        "补跑启动失败：BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)";
      const retryPassSample = "定向补跑 S1、S2 已通过（2/2 步），结果已合并到初次报告。";
      const retryFailBudgetSample = "定向补跑 S2 仍未通过（wall_budget_exceeded），已记录到初次报告。";
      const retryFailCountSample = "定向补跑 S1 未通过（1/2 步），已记录到初次报告。";
      const retryIncSample = "定向补跑 S2 结论为无法判定（inconclusive，1/2 步），已记录到初次报告。";
      const retryDiagPassSample = "Pi 复核诊断（S1）：transient timeout；定向补跑（1/1 步 · 4.2s）已通过并合并入报告。";

      await setAppLanguage("zh-CN");
      assert.equal(
        formatPiReviewText(retryStartSample),
        "定向补跑 S1 启动失败（任务规划阶段耗时达到预算上限），已记录到初次报告。",
      );
      assert.equal(formatPiReviewText(retryShortSample), "补跑启动失败：任务规划阶段耗时达到预算上限");
      assert.equal(formatPiReviewText(retryPassSample), retryPassSample);
      assert.equal(
        formatPiReviewText(retryFailBudgetSample),
        "定向补跑 S2 仍未通过（执行总耗时达到预算上限），已记录到初次报告。",
      );
      for (const s of [retryStartSample, retryShortSample, retryFailBudgetSample]) {
        const out = formatPiReviewText(s);
        assert.equal(out.includes("BUDGET_EXHAUSTED") || out.includes("wall_budget_exceeded"), false);
        assert.equal(formatPiReviewText(out), out);
      }

      await setAppLanguage("en");
      const enOutputs = [
        [retryStartSample, "Targeted retry S1 failed to start (Task planning time budget reached); recorded on the initial report."],
        [retryShortSample, "Retry failed to start: Task planning time budget reached"],
        [retryPassSample, "Targeted retry S1, S2 passed (2/2 steps) and was merged into the initial report."],
        [retryFailBudgetSample, "Targeted retry S2 failed (Execution time budget reached); recorded on the initial report."],
        [retryFailCountSample, "Targeted retry S1 failed (1/2 steps); recorded on the initial report."],
        [retryIncSample, "Targeted retry S2 was inconclusive (1/2 steps); recorded on the initial report."],
        [retryDiagPassSample, "Pi review diagnosis (S1): transient timeout; targeted retry (1/1 steps · 4.2s) passed and was merged into the report."],
      ] as const;
      for (const [sample, expected] of enOutputs) {
        const out = formatPiReviewText(sample);
        assert.equal(out, expected);
        assert.equal(out.includes("BUDGET_EXHAUSTED") || out.includes("wall_budget_exceeded"), false);
        assert.equal(/[\u4e00-\u9fff]/.test(out), false, `unexpected CJK residue in en-US output: ${out}`);
        assert.equal(formatPiReviewText(out), out);
      }
      assert.equal(
        formatBudgetReasonText("Stage aborted: BUDGET_EXHAUSTED: Splitter LLM wall budget exhausted (remaining <= 0.5s)"),
        "Stage aborted: Task planning time budget reached",
      );
    } finally {
      await setAppLanguage(prevLang);
    }
  });
});
