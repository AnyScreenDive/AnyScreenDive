import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectAssertionDisplayRows, computeRunCardHeaderCounts } from "../src/chat/lib/videoSourceResolver.ts";
import { normalizeRunCard } from "../src/chat/lib/evidenceNormalizer.ts";
import {
  formatRunFailureKind, formatStageFailureBadge, formatTickDurationMs, localizeLiveRunProgressLine,
  localizedRunStatusToken, normalizeRunStatusToken,
} from "../src/chat/lib/runCardFormatters.ts";
import {
  resolveStageVerdict, summarizeRunAssertionCounts, type SwiftRunCard, type SwiftStageItem,
} from "../src/chat/types.ts";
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
    assert.equal(resolveStageVerdict(replanned), "skipped");
    assert.equal(resolveStageVerdict(replanMarkerOnly), "skipped");
    assert.equal(resolveStageVerdict(stage({ stageStatus: "max_steps", execDone: true })), "fail");
    assert.equal(resolveStageVerdict(stage({ stageStatus: "timeout", execDone: true })), "fail");
    assert.equal(resolveStageVerdict(stage({ auditTier: "tool", auditPassed: null })), "exempt");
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

  it("distinguishes failure kinds with labels and tones", () => {
    assert.equal(formatRunFailureKind("assertion_failed")?.tone, "error");
    assert.equal(formatRunFailureKind("execution_error")?.tone, "error");
    assert.equal(formatRunFailureKind("timeout")?.tone, "warn");
    assert.equal(formatRunFailureKind("max_steps")?.tone, "warn");
    assert.equal(formatRunFailureKind("wall_budget_exceeded")?.tone, "warn");
    assert.equal(formatRunFailureKind("interrupted")?.tone, "neutral");
    assert.equal(formatRunFailureKind(null), null);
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
