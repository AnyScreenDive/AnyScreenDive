import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectAssertionDisplayRows, computeRunCardHeaderCounts } from "../src/chat/lib/videoSourceResolver.ts";
import { summarizeRunAssertionCounts, type SwiftRunCard } from "../src/chat/types.ts";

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
