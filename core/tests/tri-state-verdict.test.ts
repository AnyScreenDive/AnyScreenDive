import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunHistoryEntrySchema } from "@anyscreendive/protocol";
import { projectSkydiveRetrySummaryPayload } from "../src/pi/pure-skydive-summary.ts";
import {
  createInitialPiSummaryReserveState,
  createPiSummaryReserveRuntime,
  evaluatePiSummaryReserveToolCall,
  reducePiSummaryReserveLatch,
} from "../src/pi/summary-reserve-latch.ts";
import {
  createPiSummaryReserveRuntime as budgetCreateRuntime,
  evaluatePiSummaryReserveToolCall as budgetEvaluate,
} from "../src/skydive/budget.ts";
import { createInitialRunCard } from "../src/skydive/live-reducer.ts";
import { listRunHistory } from "../src/skydive/report-history.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto } from "../src/skydive/run-card-loader.ts";

test("report-history refuses partial-retry or inconclusive whitewash while allowing full rescues", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-tristate-hist-"));
  try {
    const partialDir = path.join(runsDir, "run-partial-retry");
    await mkdir(path.join(partialDir, "retries", "rt-1"), { recursive: true });
    await writeFile(path.join(partialDir, "summary.json"), JSON.stringify({
      run_id: "run-partial-retry", outcome: "fail", total_stages: 3, passed_stages: 1, inconclusive_count: 1,
      stages: [
        { stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false } },
        { stage_index: 2, status: "pass", audit: { verdict: "pass", ok: true } },
        { stage_index: 3, status: "impossible", audit: { verdict: "inconclusive", ok: false } },
      ],
    }));
    await writeFile(path.join(partialDir, "pi-review.json"), JSON.stringify({
      verdict: "retry_passed", overall_passed: true,
      retries: [{ retry_run_id: "rt-1", passed: true, retry_outcome: "pass", stage_indices: [1] }],
    }));
    await writeFile(path.join(partialDir, "retries", "rt-1", "summary.json"), JSON.stringify({
      run_id: "rt-1", outcome: "pass", total_stages: 1, passed_stages: 1,
      stages: [{ stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true } }],
    }));

    const incDir = path.join(runsDir, "run-inc-retry");
    await mkdir(incDir, { recursive: true });
    await writeFile(path.join(incDir, "summary.json"), JSON.stringify({
      run_id: "run-inc-retry", outcome: "inconclusive", total_stages: 1, passed_stages: 0, inconclusive_count: 1,
      stages: [{ stage_index: 1, status: "impossible", audit: { verdict: "inconclusive", ok: false } }],
    }));
    await writeFile(path.join(incDir, "pi-review.json"), JSON.stringify({
      verdict: "retry_passed", overall_passed: true,
      retries: [{ retry_run_id: "rt-inc", passed: true, retry_outcome: "inconclusive", stage_indices: [1] }],
    }));

    const fullRetryDir = path.join(runsDir, "run-full-rescue");
    await mkdir(path.join(fullRetryDir, "retries", "rt-all"), { recursive: true });
    await writeFile(path.join(fullRetryDir, "summary.json"), JSON.stringify({
      run_id: "run-full-rescue", outcome: "fail", total_stages: 2, passed_stages: 1,
      stages: [
        { stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true } },
        { stage_index: 2, status: "fail", audit: { verdict: "fail", ok: false } },
      ],
    }));
    await writeFile(path.join(fullRetryDir, "pi-review.json"), JSON.stringify({
      verdict: "retry_passed", overall_passed: true, outcome: "pass", inconclusive_count: 0,
      retries: [{ retry_run_id: "rt-all", passed: true, retry_outcome: "pass", stage_indices: [2] }],
    }));
    await writeFile(path.join(fullRetryDir, "retries", "rt-all", "summary.json"), JSON.stringify({
      run_id: "rt-all", outcome: "pass", total_stages: 1, passed_stages: 1,
      stages: [{ stage_index: 2, status: "pass", audit: { verdict: "pass", ok: true } }],
    }));

    const fullOvDir = path.join(runsDir, "run-full-override");
    await mkdir(fullOvDir, { recursive: true });
    await writeFile(path.join(fullOvDir, "summary.json"), JSON.stringify({
      run_id: "run-full-override", outcome: "fail", total_stages: 1, passed_stages: 0,
      stages: [{ stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false } }],
    }));
    await writeFile(path.join(fullOvDir, "pi-review.json"), JSON.stringify({
      verdict: "override_pass", overall_passed: true, outcome: "pass", inconclusive_count: 0,
      stages: [{ stage_index: 1, final_passed: true, disposition: "override_pass" }],
    }));

    const entries = await listRunHistory(runsDir, 20);
    const byId = new Map(entries.map((e) => [e.runId, e]));
    for (const entry of entries) assert.equal(RunHistoryEntrySchema.safeParse(entry).success, true);
    assert.deepEqual([byId.get("run-partial-retry")?.outcome, byId.get("run-partial-retry")?.stagesPassed, byId.get("run-partial-retry")?.totalStages], ["fail", 1, 3]);
    assert.deepEqual([byId.get("run-inc-retry")?.outcome, byId.get("run-inc-retry")?.stagesPassed], ["inconclusive", 0]);
    assert.deepEqual([byId.get("run-full-rescue")?.outcome, byId.get("run-full-rescue")?.status, byId.get("run-full-rescue")?.stagesPassed], ["pass", "passed", 2]);
    assert.deepEqual([byId.get("run-full-override")?.outcome, byId.get("run-full-override")?.status, byId.get("run-full-override")?.stagesPassed], ["pass", "passed", 1]);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("run-card-loader preserves inconclusiveCount and stage-level inconclusive across load and merge", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-tristate-card-"));
  try {
    await writeFile(path.join(dir, "summary.json"), JSON.stringify({
      run_id: "r-inc", outcome: "pass", ok: true, inconclusive_count: 1, total_stages: 2, passed_stages: 1,
      meta: { pi_review_overall_passed: true },
      stages: [
        { stage_index: 1, goal: "Open", status: "pass", audit: { verdict: "pass", ok: true } },
        { stage_index: 2, goal: "Check", status: "impossible", audit: { verdict: "inconclusive", ok: false } },
      ],
    }));
    const loaded = await loadRunCardFromDirectory(dir);
    assert.ok(loaded);
    assert.deepEqual([loaded.status, loaded.outcome, loaded.inconclusiveCount], ["inconclusive", "inconclusive", 1]);
    const live = createInitialRunCard({ runId: "r-inc", title: "Inc", runDirectoryPath: dir });
    const merged = mergeCanonicalRunCardInto(live, { ...loaded, status: "passed", outcome: "pass", inconclusiveCount: 0 });
    assert.deepEqual([merged.status, merged.outcome, merged.inconclusiveCount], ["inconclusive", "inconclusive", 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pure-skydive-summary refuses inconclusive retry whitewash and summary-reserve-latch resets cleanly", () => {
  const incPromoted = projectSkydiveRetrySummaryPayload({
    runId: "p-1", status: "passed", outcome: "pass", totalStages: 0, stagesPassed: 0,
    retryRunId: "rt-1", retryOutcome: "inconclusive", retryStatus: "passed", retryTotalStages: 1, retryStagesPassed: 0,
  });
  assert.deepEqual([incPromoted.ok, incPromoted.outcome], [false, "inconclusive"]);
  const passPromoted = projectSkydiveRetrySummaryPayload({
    runId: "p-2", status: "failed", outcome: "fail", totalStages: 0, stagesPassed: 0,
    retryRunId: "rt-2", retryStatus: "passed", retryTotalStages: 1, retryStagesPassed: 1,
  });
  assert.equal(passPromoted.ok, true);
  assert.equal(createPiSummaryReserveRuntime, budgetCreateRuntime);
  assert.equal(evaluatePiSummaryReserveToolCall, budgetEvaluate);
  const runtime = createPiSummaryReserveRuntime();
  runtime.onSkydiveBudgetRefused();
  assert.equal(runtime.getState().phase, "latched");
  assert.equal(runtime.onBeforeToolCall({ toolName: "device_control", isReadOnlyProbe: false, deadlineMs: 1_060_000, taskTimeoutSec: 180, nowMs: 1_000_000 })?.block, true);
  runtime.resetForTurn();
  assert.deepEqual(runtime.getState(), createInitialPiSummaryReserveState());
  assert.deepEqual(reducePiSummaryReserveLatch(runtime.getState(), { type: "reset_turn" }), { phase: "inactive", skydiveRunCount: 0 });
  assert.equal(runtime.onBeforeToolCall({ toolName: "device_control", isReadOnlyProbe: false, deadlineMs: 1_060_000, taskTimeoutSec: 180, nowMs: 1_000_000 }), undefined);
});
