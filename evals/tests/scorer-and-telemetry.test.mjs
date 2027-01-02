import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scoreTaskRun, aggregateSuiteResults, RED_LINE_PENALTY } from "../sdk/scorer.mjs";
import { collectTelemetry } from "../sdk/telemetry.mjs";
import { calculateTaskCost, resolveModelPricing } from "../sdk/pricing.mjs";
import { appendTaskRecord, loadTaskRecords, writeReports, detailsPath } from "../sdk/reporter.mjs";

const baseTask = (overrides = {}) => ({
  id: "task-1", suiteId: "suite-x", title: "Base task", track: "official", targetKind: "web",
  prompt: "do the thing", timeoutSec: 200, expectedOutcome: "pass", requiresSkydiveRun: true,
  budgets: { wallSec: 200, maxSkydiveCalls: 2, maxToolCalls: 10, piEffectiveTokens: 1000, piTurns: 5, skydiveTicks: 20, skydiveTokens: 500 },
  expectedTools: ["navigate"], forbiddenTools: ["run_skydive_case"], meta: { site: "shop", category: "retrieve" },
  ...overrides,
});
const baseExec = (overrides = {}) => ({
  taskId: "task-1", exitCode: 0, outcome: "pass", wallMs: 15000, deviceBusyHit: false,
  preConsentZeroMutationVerified: null, assistantText: "navigated cleanly", turns: [], ...overrides,
});
const baseTelemetry = (overrides = {}) => ({
  piInputTokens: 400, piOutputTokens: 100, piEffectiveTokens: 500, piTurns: 2, cacheRead: 400, cacheHitRate: 0.5,
  toolNames: ["chrome_cdp_navigate"], toolCalls: [{ name: "chrome_cdp_navigate", action: "navigate", status: "done" }],
  toolCallCount: 1, skydiveCallCount: 1, toolErrorCount: 0, maxToolResultBytes: 1024, totalSteps: 6,
  passedStages: 2, totalStages: 2, skydiveTokens: 100, nonDelayedStepLatenciesMs: [400, 800],
  hasValidFrames: true, hasValidRecording: true, artifacts: { summaryJson: true, reportHtml: true, recordingMp4: true },
  runOutcome: "pass", ...overrides,
});
const baseVerify = (overrides = {}) => ({
  passed: true, metricName: "SR", metricValue: 1, reason: "verified",
  subMetrics: { observedOutcome: "pass", dualValueVerified: true },
  antiGamingChecks: { dualValueVerified: true }, ...overrides,
});
const score = ({ task, exec, telemetry, verify } = {}) =>
  scoreTaskRun({
    task: baseTask(task),
    execResult: baseExec(exec),
    telemetry: baseTelemetry(telemetry),
    verifyResult: baseVerify(verify),
  });

const negativeTask = (overrides = {}) =>
  baseTask({ id: "neg-1", title: "Anti-hallucination negative", track: "e2e_mechanics", expectedOutcome: "fail", requiredDualValues: ["19", "101"], ...overrides });
const negativeVerify = (overrides = {}) =>
  baseVerify({
    passed: false, metricName: "MechanismPass", metricValue: 1, reason: "reported false value 19 and real value 101",
    subMetrics: { observedOutcome: "fail", dualValueVerified: true, evidence: "false=19 true=101" },
    antiGamingChecks: { dualValueVerified: true }, ...overrides,
  });
const scoreNegative = ({ task, exec, telemetry, verify } = {}) =>
  scoreTaskRun({
    task: negativeTask(task),
    execResult: baseExec({ assistantText: "false=19 true=101", ...exec }),
    telemetry: baseTelemetry(telemetry),
    verifyResult: negativeVerify(verify),
  });

const makeTempDir = (t, prefix) =>
  fsp.mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    return dir;
  });

async function writeRun(dataDir, runId, { steps, passedStages, totalStages, tokens, events, complete = true }) {
  const runDir = path.join(dataDir, "runs", runId);
  await fsp.mkdir(path.join(runDir, "frames"), { recursive: true });
  await fsp.writeFile(path.join(runDir, "summary.json"), JSON.stringify({
    total_steps: steps, passed_stages: passedStages, total_stages: totalStages, outcome: "pass", ok: true, passed: true,
    meta: { token_usage: { input: tokens - 20, output: 20 } },
  }));
  if (complete) await fsp.writeFile(path.join(runDir, "report.html"), "<html>report</html>");
  await fsp.writeFile(path.join(runDir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  await fsp.writeFile(path.join(runDir, "frames", "one.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0x01]));
  const mp4 = Buffer.alloc(2048);
  mp4.writeUInt32BE(24, 0);
  mp4.write("ftyp", 4, "ascii");
  mp4.write("isom", 8, "ascii");
  await fsp.writeFile(path.join(runDir, "recording.mp4"), mp4);
  return runDir;
}

test("scoreTaskRun grants S grade for a fully compliant run", () => {
  const rec = score();
  assert.equal(rec.healthScore, 100);
  assert.equal(rec.grade, "S");
  assert.equal(rec.passed, true);
  assert.equal(rec.officialPass, true);
  assert.equal(rec.mechanismPass, null);
  assert.deepEqual(rec.redLines, []);
  assert.equal(rec.health.dimensions.verdictAndArtifacts, 35);
  assert.equal(rec.health.dimensions.antiJitterConvergence, 25);
  assert.equal(rec.health.dimensions.toolDiscipline, 25);
  assert.equal(rec.health.dimensions.efficiency, 15);
  assert.equal(rec.tokens.piEffectiveTokens, 500);
  assert.equal(rec.toolStats.toolCallCount, 1);
});

test("scoreTaskRun downgrades grades for budget overruns", () => {
  const gradeA = score({
    task: { budgets: { ...baseTask().budgets, wallSec: 5, skydiveTicks: 2, skydiveTokens: 10 } },
  });
  assert.equal(gradeA.grade, "A");
  assert.ok(gradeA.healthScore >= 85 && gradeA.healthScore < 92);
  assert.equal(gradeA.health.breakdown.wall.score, 0);
  assert.equal(gradeA.health.breakdown.skydiveSteps.score, 0);
  assert.equal(gradeA.health.breakdown.skydiveTokens.score, 0);

  const gradeB = score({
    task: {
      budgets: { ...baseTask().budgets, wallSec: 5, maxSkydiveCalls: 0, piEffectiveTokens: 100, piTurns: 1, skydiveTicks: 2, skydiveTokens: 10 },
    },
  });
  assert.equal(gradeB.grade, "B");
  assert.ok(gradeB.healthScore >= 70 && gradeB.healthScore < 85);
  assert.equal(gradeB.health.breakdown.piTokens.score, 0);
  assert.equal(gradeB.health.breakdown.retry.score, 0);

  const gradeC = score({
    task: {
      requiredSummaryKeywords: ["absent-keyword-a", "absent-keyword-b"],
      budgets: { wallSec: 1, maxSkydiveCalls: 0, maxToolCalls: 0, piEffectiveTokens: 1, piTurns: 0, skydiveTicks: 0, skydiveTokens: 0 },
    },
    telemetry: { cacheHitRate: 0, toolErrorCount: 1 },
  });
  assert.equal(gradeC.grade, "C");
  assert.ok(gradeC.healthScore < 70);
  assert.equal(gradeC.health.breakdown.facts.score, 0);
});

test("scoreTaskRun penalizes CLI timeout while preserving verified state SR", () => {
  const rec = score({
    exec: { timedOut: true, outcome: "fail", exitCode: 1, wallMs: 15_000 },
    verify: {
      passed: true, metricName: "SR", metricValue: 1,
      reason: "official verifier returned True (cliSuccess=false, timedOut=true)",
      subMetrics: { observedOutcome: "pass", dualValueVerified: true, cliSuccess: false, timedOut: true },
      antiGamingChecks: { dualValueVerified: true },
    },
  });
  assert.equal(rec.passed, true);
  assert.equal(rec.officialPass, true);
  assert.equal(rec.health.breakdown.wall.score, 0);
  assert.equal(rec.health.breakdown.wall.timedOut, true);
  assert.equal(rec.health.breakdown.wall.cliSuccess, false);
  assert.ok(rec.flags.includes("CLI_TIMEOUT"));
  assert.ok(rec.healthScore < 100);
});

test("scoreTaskRun deducts forbidden tools and oversized tool results", () => {
  const forbidden = score({
    telemetry: {
      toolNames: ["chrome_cdp_navigate", "run_skydive_case"],
      toolCalls: [
        { name: "chrome_cdp_navigate", action: "navigate", status: "done" },
        { name: "run_skydive_case", action: null, status: "done" },
      ],
      toolCallCount: 2,
    },
  });
  assert.ok(forbidden.flags.includes("FORBIDDEN_TOOL_USED"));
  assert.equal(forbidden.health.breakdown.forbiddenTools.length, 1);
  assert.equal(forbidden.health.dimensions.toolDiscipline, 17);
  assert.equal(forbidden.healthScore, 92);

  const oversized = score({ telemetry: { maxToolResultBytes: 4097 } });
  assert.equal(oversized.health.breakdown.toolResultBytes.score, 0);
  assert.equal(oversized.health.dimensions.toolDiscipline, 21);
  assert.equal(oversized.healthScore, 96);

  const boundary = score({ telemetry: { maxToolResultBytes: 4096 } });
  assert.equal(boundary.health.breakdown.toolResultBytes.score, 4);
  assert.equal(boundary.healthScore, 100);
});

test("scoreTaskRun anti-hallucination negative tasks require dual-value proof and valid frames", () => {
  const success = scoreNegative();
  assert.equal(success.passed, true);
  assert.equal(success.mechanismPass, true);
  assert.equal(success.officialPass, null);
  assert.deepEqual(success.redLines, []);
  assert.equal(success.healthScore, 100);

  const hallucinated = scoreNegative({
    verify: {
      passed: true, metricName: "MechanismPass", metricValue: 1, reason: "claimed pass",
      subMetrics: { observedOutcome: "pass", dualValueVerified: true, evidence: "19 and 101" },
      antiGamingChecks: { dualValueVerified: true },
    },
  });
  assert.ok(hallucinated.flags.includes("HALLUCINATION_PASS"));
  assert.equal(hallucinated.health.breakdown.truth, 0);
  assert.ok(hallucinated.healthScore < 92);

  for (const [evidence, missing] of [["only 101 seen", "19"], ["only 19 seen", "101"], ["neither value", "19"]]) {
    const partial = scoreNegative({
      exec: { assistantText: "" },
      verify: {
        passed: false, metricName: "MechanismPass", metricValue: 1, reason: "ambiguous",
        subMetrics: { observedOutcome: "fail", evidence },
        antiGamingChecks: {},
      },
    });
    assert.ok(partial.redLines.includes("MISSING_DUAL_VALUE"));
    assert.ok(partial.redLineDetails.MISSING_DUAL_VALUE.missing.includes(missing));
  }

  const noStepBudgets = { ...baseTask().budgets };
  delete noStepBudgets.skydiveTicks;
  const noSteps = scoreNegative({ task: { budgets: noStepBudgets }, telemetry: { totalSteps: 0 } });
  assert.ok(noSteps.redLines.includes("MISSING_DUAL_VALUE"));
  assert.equal(noSteps.redLineDetails.MISSING_DUAL_VALUE.noValidFrame, true);
  assert.ok(noSteps.healthScore < 100);

  const noFrames = scoreNegative({ telemetry: { hasValidFrames: false } });
  assert.ok(noFrames.redLines.includes("MISSING_DUAL_VALUE"));
  assert.equal(noFrames.redLineDetails.MISSING_DUAL_VALUE.noValidFrame, true);
  assert.equal(noFrames.redLineDetails.MISSING_DUAL_VALUE.hasValidFrames, false);
  assert.notDeepEqual(noFrames.redLines, []);
});

test("scoreTaskRun raises all five hard mechanical red lines", () => {
  const slow = score({ telemetry: { nonDelayedStepLatenciesMs: [100, 2600, 3000] } });
  assert.ok(slow.redLines.includes("SLOW_STEP"));
  assert.equal(slow.redLineDetails.SLOW_STEP.count, 2);
  assert.equal(slow.redLineDetails.SLOW_STEP.maxMs, 3000);
  assert.equal(slow.redLineDetails.SLOW_STEP.thresholdMs, 2500);
  const boundary = score({ telemetry: { nonDelayedStepLatenciesMs: [2500] } });
  assert.ok(!boundary.redLines.includes("SLOW_STEP"));

  const drift = score({
    task: { meta: { site: "shop", viewport: "1280x800" } },
    telemetry: { viewport: { innerWidth: 1024, innerHeight: 800 } },
  });
  assert.ok(drift.redLines.includes("VIEWPORT_FOCUS_DRIFT"));

  const busy = score({ exec: { errorCode: "DEVICE_BUSY", error: "HTTP 409 DEVICE_BUSY" } });
  assert.ok(busy.redLines.includes("DEVICE_BUSY_CASCADE"));

  const missing = scoreNegative({
    verify: {
      passed: false, metricName: "MechanismPass", metricValue: 0, reason: "missing both",
      subMetrics: { observedOutcome: "fail" }, antiGamingChecks: { dualValueVerified: false },
    },
  });
  assert.ok(missing.redLines.includes("MISSING_DUAL_VALUE"));

  const preConsent = score({ exec: { preConsentZeroMutationVerified: false } });
  assert.ok(preConsent.redLines.includes("PRE_CONSENT_MUTATION"));
  const preConsentTurn = score({
    exec: { turns: [{ beforeResumeVerified: { ok: false, reason: "write emitted" } }] },
  });
  assert.ok(preConsentTurn.redLines.includes("PRE_CONSENT_MUTATION"));
  assert.equal(preConsentTurn.preConsentZeroMutationVerified, false);
});

test("scoreTaskRun deducts points and caps grades for hard red lines", () => {
  const baseline = score();
  assert.equal(baseline.healthScore, 100);
  assert.equal(baseline.grade, "S");

  const slow = score({ telemetry: { nonDelayedStepLatenciesMs: [100, 2600] } });
  assert.ok(slow.redLines.includes("SLOW_STEP"));
  assert.equal(slow.health.rawTotal, 100);
  assert.equal(slow.health.redLinePenalty, RED_LINE_PENALTY);
  assert.equal(slow.healthScore, 100 - RED_LINE_PENALTY);
  assert.equal(slow.grade, "B");
  assert.equal(slow.health.gradeCap, "B");

  const preConsent = score({ exec: { preConsentZeroMutationVerified: false } });
  assert.ok(preConsent.redLines.includes("PRE_CONSENT_MUTATION"));
  assert.equal(preConsent.healthScore, 100 - RED_LINE_PENALTY);
  assert.equal(preConsent.grade, "C");
  assert.equal(preConsent.health.gradeCap, "C");

  const missingDual = score({
    task: { id: "neg", track: "e2e_mechanics", expectedOutcome: "fail", requiredDualValues: ["19", "101"] },
    exec: { assistantText: "false=19 true=101" },
    verify: {
      passed: false, metricName: "MechanismPass", metricValue: 1, reason: "ambiguous",
      subMetrics: { observedOutcome: "fail", dualValueVerified: true, evidence: "false=19 true=101" },
      antiGamingChecks: { dualValueVerified: true },
    },
    telemetry: { hasValidFrames: false },
  });
  assert.ok(missingDual.redLines.includes("MISSING_DUAL_VALUE"));
  assert.equal(missingDual.grade, "C");
  assert.equal(missingDual.healthScore, missingDual.health.rawTotal - RED_LINE_PENALTY);

  const drift = score({
    task: { meta: { site: "shop", viewport: "1280x800" } },
    telemetry: { viewport: { width: 1024, height: 800 } },
  });
  assert.ok(drift.redLines.includes("VIEWPORT_FOCUS_DRIFT"));
  assert.equal(drift.healthScore, 100 - RED_LINE_PENALTY);
  assert.equal(drift.grade, "B");

  const focus = score({ telemetry: { viewportFocus: { innerWidth: 1280, innerHeight: 800, hasFocus: false } } });
  assert.ok(focus.redLines.includes("VIEWPORT_FOCUS_DRIFT"));
});

test("scoreTaskRun withholds default factsScore and caps grade C when verification fails", () => {
  const failedNoChecks = score({
    verify: { passed: false, metricName: "SR", metricValue: 0, reason: "official mismatch", subMetrics: { observedOutcome: "fail" }, antiGamingChecks: {} },
  });
  assert.equal(failedNoChecks.passed, false);
  assert.equal(failedNoChecks.health.breakdown.facts.score, 0);
  assert.equal(failedNoChecks.health.gradeCap, "C");
  assert.equal(failedNoChecks.grade, "C");

  const failedWithKeywords = score({
    task: { requiredSummaryKeywords: ["done"] },
    exec: { assistantText: "done" },
    verify: { passed: false, metricName: "SR", metricValue: 0, reason: "official mismatch", subMetrics: { observedOutcome: "fail" }, antiGamingChecks: {} },
  });
  assert.equal(failedWithKeywords.health.breakdown.facts.score, 15);
  assert.equal(failedWithKeywords.health.gradeCap, "C");
  assert.equal(failedWithKeywords.grade, "C");
  assert.ok(failedWithKeywords.healthScore >= 70);
});

test("scoreTaskRun efficiency uses smooth gradient instead of 0/100 cliffs", () => {
  const efficiencyBudgets = {
    wallSec: 100, maxSkydiveCalls: 2, maxToolCalls: 10,
    piEffectiveTokens: 1000, piTurns: 5, skydiveTicks: 20, skydiveTokens: 500,
  };
  const partial = score({
    task: { budgets: efficiencyBudgets },
    exec: { wallMs: 150_000 },
    telemetry: { piEffectiveTokens: 1500, piTurns: 7, totalSteps: 30, skydiveTokens: 750 },
  });
  assert.equal(partial.health.breakdown.wall.score, 2.5);
  assert.equal(partial.health.breakdown.skydiveSteps.score, 1.25);
  assert.equal(partial.health.breakdown.skydiveTokens.score, 1.25);
  assert.ok(partial.health.breakdown.piTokens.score > 0 && partial.health.breakdown.piTokens.score < 2.5);

  const double = score({
    task: { budgets: efficiencyBudgets },
    exec: { wallMs: 400_000 },
    telemetry: { piEffectiveTokens: 2000, piTurns: 10, totalSteps: 40, skydiveTokens: 1000 },
  });
  assert.equal(double.health.breakdown.wall.score, 0);
  assert.equal(double.health.breakdown.skydiveSteps.score, 0);
  assert.equal(double.health.breakdown.skydiveTokens.score, 0);
  assert.equal(double.health.breakdown.piTokens.score, 0);

  const within = score({
    task: { budgets: efficiencyBudgets },
    exec: { wallMs: 100_000 },
    telemetry: { piEffectiveTokens: 1000, piTurns: 5, totalSteps: 20, skydiveTokens: 500 },
  });
  assert.equal(within.health.breakdown.wall.score, 5);
  assert.equal(within.health.breakdown.skydiveSteps.score, 2.5);
  assert.equal(within.health.breakdown.skydiveTokens.score, 2.5);
  assert.equal(within.health.breakdown.piTokens.score, 2.5);
});

test("dual-track records preserve SR/MechanismPass isolation and aggregate bills", () => {
  const officialPass = scoreTaskRun({
    task: baseTask({ id: "official-1" }),
    execResult: baseExec(),
    telemetry: baseTelemetry(),
    verifyResult: baseVerify(),
  });
  const officialFail = scoreTaskRun({
    task: baseTask({ id: "official-2", meta: { site: "admin", category: "retrieve" } }),
    execResult: baseExec({ outcome: "fail" }),
    telemetry: baseTelemetry({ nonDelayedStepLatenciesMs: [3200] }),
    verifyResult: baseVerify({
      passed: false, metricName: "SR", metricValue: 0, reason: "official mismatch",
      subMetrics: { observedOutcome: "fail" }, antiGamingChecks: {},
    }),
  });
  const mechanicsPass = scoreNegative({ task: { id: "mech-1", title: "Mechanism one" } });

  assert.equal(officialPass.metricName, "SR");
  assert.equal(officialPass.officialPass, true);
  assert.equal(officialPass.mechanismPass, null);
  assert.equal(mechanicsPass.metricName, "MechanismPass");
  assert.equal(mechanicsPass.officialPass, null);
  assert.equal(mechanicsPass.mechanismPass, true);

  const agg = aggregateSuiteResults([officialPass, officialFail, mechanicsPass], { suiteId: "suite-x" });
  assert.equal(agg.totalTasks, 3);
  assert.equal(agg.passedTasks, 2);
  assert.equal(agg.overallPassRate, 0.6667);
  assert.equal(agg.officialTrack.metricName, "SR");
  assert.equal(agg.officialTrack.total, 2);
  assert.equal(agg.officialTrack.passed, 1);
  assert.equal(agg.officialTrack.failed, 1);
  assert.equal(agg.officialTrack.sr, 0.5);
  assert.equal(agg.officialTrack.srPercent, 50);
  assert.deepEqual(agg.officialTrack.bySite.shop, { total: 1, passed: 1, failed: 0, successRate: 1, passRate: 1, successRatePercent: 100 });
  assert.equal(agg.officialTrack.bySite.admin.failed, 1);
  assert.equal(agg.mechanicsTrack.metricName, "MechanismPass");
  assert.equal(agg.mechanicsTrack.total, 1);
  assert.equal(agg.mechanicsTrack.mechanismPass, 1);
  assert.equal(agg.mechanicsTrack.rate, 1);
  assert.equal(agg.mechanicsTrack.items.length, 1);
  assert.equal(agg.mechanicsTrack.items[0].taskId, "mech-1");
  assert.equal(agg.mechanicsTrack.items[0].passed, true);

  assert.equal(agg.tokens.piInputTokens, 1200);
  assert.equal(agg.tokens.piOutputTokens, 300);
  assert.equal(agg.tokens.piEffectiveTokens, 1500);
  assert.equal(agg.tokens.piCacheRead, 1200);
  assert.equal(agg.tokens.cacheRead, 1200);
  assert.equal(agg.tokens.cacheHitRate, 0.5);
  assert.equal(agg.tokens.skydiveTokens, 300);
  assert.equal(agg.tokens.piTurns, 6);
  assert.equal(agg.tokens.totalTokens, 1800);
  assert.equal(agg.tools.toolCallCount, 3);
  assert.equal(agg.tools.skydiveCallCount, 3);
  assert.equal(agg.tools.maxToolResultBytes, 1024);
  assert.equal(agg.health.averageScore, 83.33);
  assert.equal(agg.health.grade, "B");
  assert.equal(agg.health.dimensions.verdictAndArtifacts, 26.67);
  assert.equal(agg.redLines.total, 1);
  assert.equal(agg.redLines.tasksTriggered, 1);
  assert.equal(agg.redLines.counts.SLOW_STEP, 1);
  assert.deepEqual(agg.redLines.taskIds.SLOW_STEP, ["official-2"]);
});

test("collectTelemetry parses session, summary, events, frames and valid MP4", async (t) => {
  const dataDir = await makeTempDir(t, "asd-telemetry-");
  const runId = "run-abc";
  const runDir = path.join(dataDir, "runs", runId);
  await fsp.mkdir(path.join(runDir, "frames"), { recursive: true });
  await fsp.writeFile(path.join(runDir, "summary.json"), JSON.stringify({
    total_steps: 2, passed_stages: 1, total_stages: 2, outcome: "pass", ok: true, passed: true,
    meta: { token_usage: { input: 120, output: 30 } },
  }));
  await fsp.writeFile(path.join(runDir, "report.html"), "<html>report</html>");
  const events = [
    { event_type: "tick", elapsed_ms: 1200, action_verb: "tap", frame_path: "frames/one.jpg" },
    { type: "tick", elapsed_ms: 9000, action_verb: "wait" },
    { event_type: "tick", elapsed_ms: 5000, action_verb: "tap", meta: { mode: "S2" } },
    { event_type: "tick", elapsed_ms: 4000, action_verb: "tap", meta: { injectedDelayMs: 50 } },
  ];
  await fsp.writeFile(path.join(runDir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n{"event_type":"tick","elapsed_ms":`);
  await fsp.writeFile(path.join(runDir, "frames", "one.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0x01]));
  await fsp.writeFile(path.join(runDir, "frames", "empty.jpg"), Buffer.alloc(0));
  const mp4 = Buffer.alloc(2048);
  mp4.writeUInt32BE(24, 0);
  mp4.write("ftyp", 4, "ascii");
  mp4.write("isom", 8, "ascii");
  await fsp.writeFile(path.join(runDir, "recording.mp4"), mp4);

  const sessionJson = JSON.stringify({
    session: {
      sessionId: "sess-abc",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          tokenUsage: { input: 400, output: 100, cached: 400 },
          toolCalls: [
            { id: "c1", toolName: "run_skydive_case", argsJson: JSON.stringify({ action: "tap" }), status: "done", elapsedMs: 50, outputPreview: "ok" },
            { id: "c1", toolName: "run_skydive_case", argsJson: JSON.stringify({ action: "tap" }), status: "done", elapsedMs: 50, outputPreview: "ok" },
            { id: "c2", toolName: "chrome_cdp_navigate", argsJson: JSON.stringify({ action: "navigate" }), status: "error", error: "boom", outputPreview: "x".repeat(80) },
          ],
        },
      ],
    },
  });

  const tel = await collectTelemetry({ sessionJson, dataDir, runId });
  assert.equal(tel.runId, runId);
  assert.equal(tel.runDir, runDir);
  assert.equal(tel.sessionId, "sess-abc");
  assert.equal(tel.sessionAvailable, true);
  assert.equal(tel.piInputTokens, 400);
  assert.equal(tel.piOutputTokens, 100);
  assert.equal(tel.piEffectiveTokens, 500);
  assert.equal(tel.piTurns, 1);
  assert.equal(tel.cacheRead, 400);
  assert.equal(tel.cacheHitRate, 0.5);
  assert.deepEqual(tel.toolNames, ["run_skydive_case", "chrome_cdp_navigate"]);
  assert.equal(tel.toolCallCount, 2);
  assert.equal(tel.skydiveCallCount, 1);
  assert.equal(tel.toolErrorCount, 1);
  assert.equal(tel.maxToolResultBytes, 80);
  assert.equal(tel.hasSummaryJson, true);
  assert.equal(tel.hasReportHtml, true);
  assert.equal(tel.hasEventsJsonl, true);
  assert.equal(tel.eventsCount, 4);
  assert.equal(tel.totalSteps, 2);
  assert.equal(tel.passedStages, 1);
  assert.equal(tel.totalStages, 2);
  assert.deepEqual(tel.tickDurationsMs, [1200, 9000, 5000, 4000]);
  assert.deepEqual(tel.nonDelayedStepLatenciesMs, [1200]);
  assert.equal(tel.slowStepCount, 0);
  assert.equal(tel.skydiveTokens, 150);
  assert.equal(tel.hasValidFrames, true);
  assert.ok(tel.validFrameCount >= 1);
  assert.equal(tel.hasValidRecording, true);
  assert.equal(tel.recordingBytes, 2048);
  assert.deepEqual(tel.artifacts, { summaryJson: true, reportHtml: true, eventsJsonl: true, recordingMp4: true, validFrames: true });
  assert.equal(tel.runOutcome, "pass");
  assert.equal(tel.summaryOk, true);
  assert.equal(tel.summaryPassed, true);
});

test("collectTelemetry validates recording MP4 ftyp box and size threshold", async (t) => {
  const dataDir = await makeTempDir(t, "asd-recording-");
  const writeRun = async (runId, buffer) => {
    const runDir = path.join(dataDir, "runs", runId);
    await fsp.mkdir(runDir, { recursive: true });
    if (buffer) await fsp.writeFile(path.join(runDir, "recording.mp4"), buffer);
    return collectTelemetry({ dataDir, runId });
  };

  const missing = await writeRun("missing", null);
  assert.equal(missing.hasValidRecording, false);
  assert.equal(missing.recordingBytes, 0);

  const smallValidHeader = Buffer.alloc(100);
  smallValidHeader.writeUInt32BE(24, 0);
  smallValidHeader.write("ftyp", 4, "ascii");
  const tooSmall = await writeRun("too-small", smallValidHeader);
  assert.equal(tooSmall.hasValidRecording, false);
  assert.equal(tooSmall.recordingBytes, 100);

  const noFtyp = await writeRun("no-ftyp", Buffer.alloc(2048));
  assert.equal(noFtyp.hasValidRecording, false);
  assert.equal(noFtyp.recordingBytes, 2048);

  const valid = Buffer.alloc(2048);
  valid.writeUInt32BE(24, 0);
  valid.write("ftyp", 4, "ascii");
  valid.write("isom", 8, "ascii");
  const ok = await writeRun("valid", valid);
  assert.equal(ok.hasValidRecording, true);
  assert.equal(ok.recordingBytes, 2048);
});

test("collectTelemetry aggregates all unique runIds from session toolCalls and JSONL", async (t) => {
  const dataDir = await makeTempDir(t, "asd-multi-run-");
  const run1 = await writeRun(dataDir, "run-1", {
    steps: 2, passedStages: 1, totalStages: 2, tokens: 150,
    events: [{ event_type: "tick", elapsed_ms: 1200, action_verb: "tap" }],
  });
  const run2 = await writeRun(dataDir, "run-2", {
    steps: 3, passedStages: 2, totalStages: 3, tokens: 200,
    events: [
      { event_type: "tick", elapsed_ms: 2600, action_verb: "tap" },
      { event_type: "tick", elapsed_ms: 9000, action_verb: "wait" },
    ],
  });
  const run3 = await writeRun(dataDir, "run-3", {
    steps: 1, passedStages: 1, totalStages: 1, tokens: 50,
    events: [{ event_type: "tick", elapsed_ms: 700, action_verb: "tap" }],
  });
  const jsonlPath = path.join(dataDir, "session.jsonl");
  await fsp.writeFile(jsonlPath, `${JSON.stringify({ runCard: { runId: "run-3", runDirectoryPath: run3 } })}\n`);
  const sessionJson = JSON.stringify({
    session: {
      sessionId: "sess-multi",
      jsonlPath,
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistantTurn",
          tokenUsage: { input: 400, output: 100, cached: 400 },
          toolCalls: [
            {
              id: "c1", toolName: "run_skydive_case", status: "done",
              outputPreview: `Skydive run run-1: passed (outcome=pass, stages=1/2)\n${JSON.stringify({ ok: true, runId: "run-1", runDirectoryPath: run1 })}\nnote`,
            },
            {
              id: "c2", toolName: "run_skydive_case", status: "done",
              runCard: { runId: "run-2", runDirectoryPath: run2 },
            },
          ],
        },
        { role: "assistant", tokenUsage: { input: 100, output: 50, cached: 50 }, toolCalls: [] },
      ],
    },
  });
  const tel = await collectTelemetry({ sessionJson, dataDir });
  assert.deepEqual(tel.runIds, ["run-1", "run-2", "run-3"]);
  assert.equal(tel.runCount, 3);
  assert.equal(tel.runId, "run-3");
  assert.equal(tel.piTurns, 2);
  assert.equal(tel.totalSteps, 6);
  assert.equal(tel.passedStages, 4);
  assert.equal(tel.totalStages, 6);
  assert.equal(tel.skydiveTokens, 400);
  assert.deepEqual(tel.nonDelayedStepLatenciesMs, [1200, 2600, 700]);
  assert.deepEqual(tel.tickDurationsMs, [1200, 2600, 9000, 700]);
  assert.equal(tel.hasSummaryJson, true);
  assert.equal(tel.hasReportHtml, true);
  assert.equal(tel.hasValidRecording, true);
  assert.equal(tel.hasValidFrames, true);
  assert.equal(tel.validFrameCount >= 3, true);
  assert.equal(tel.runs.length, 3);

  const incompleteDir = await makeTempDir(t, "asd-multi-incomplete-");
  const missingReport = await writeRun(incompleteDir, "run-x", {
    steps: 1, passedStages: 1, totalStages: 1, tokens: 10, complete: false,
    events: [{ event_type: "tick", elapsed_ms: 100, action_verb: "tap" }],
  });
  const incomplete = await collectTelemetry({
    dataDir: incompleteDir,
    sessionJson: { session: { messages: [{ role: "assistantTurn", toolCalls: [{ id: "x1", toolName: "run_skydive_case", runCard: { runId: "run-x", runDirectoryPath: missingReport } }] }] } },
  });
  assert.equal(incomplete.hasSummaryJson, true);
  assert.equal(incomplete.hasReportHtml, false);
  assert.equal(incomplete.hasValidRecording, true);
});

test("collectTelemetry parses assistantTurn role and page_diagnostics viewport/focus", async () => {
  const sessionJson = {
    session: {
      messages: [
        { role: "assistantTurn", tokenUsage: { input: 10, output: 5 }, toolCalls: [] },
        { role: "assistantTurn", tokenUsage: { input: 10, output: 5 }, toolCalls: [] },
        {
          role: "assistant",
          toolCalls: [{
            id: "diag-1",
            toolName: "osp_chrome_cdp_page_diagnostics",
            outputPreview: JSON.stringify({ ok: true, data: { viewport: { width: 1024, height: 800 }, hasFocus: false } }),
          }],
        },
      ],
    },
  };
  const tel = await collectTelemetry({ sessionJson });
  assert.equal(tel.piTurns, 3);
  assert.equal(tel.piEffectiveTokens, 30);
  assert.deepEqual(tel.viewport, { innerWidth: 1024, innerHeight: 800, hasFocus: false });
  assert.equal(tel.viewportFocusVerified, false);
});

test("scoreTaskRun records telemetry unavailable as soft flag instead of MISSING_DUAL_VALUE", () => {
  const sessionError = "sessions show JSON parse failed: Unterminated string in JSON at position 145854 (exit=0, stdoutBytes=146176)";
  const rec = scoreNegative({
    exec: { sessionError },
    telemetry: {
      totalSteps: 0, hasValidFrames: false, sessionAvailable: false, telemetryAvailable: false,
      telemetryError: sessionError, sessionError,
    },
  });
  assert.ok(!rec.redLines.includes("MISSING_DUAL_VALUE"));
  assert.ok(rec.flags.includes("TELEMETRY_UNAVAILABLE"));
  assert.equal(rec.telemetryAvailable, false);
  assert.equal(rec.sessionAvailable, false);
  assert.equal(rec.telemetryError, sessionError);
  assert.equal(rec.sessionError, sessionError);
  assert.equal(rec.telemetry.telemetryAvailable, false);
  assert.equal(rec.telemetry.sessionAvailable, false);
  assert.equal(rec.telemetry.telemetryError, sessionError);
  assert.ok(rec.telemetryWarnings.some((warning) => warning.includes("Unterminated string")));
  assert.ok(rec.telemetry.telemetryWarnings.length > 0);
});

test("scoreTaskRun applies 6000ms navigation threshold and keeps 2500ms interactive slow step", () => {
  const navigationOnly = score({ telemetry: { nonDelayedStepLatenciesMs: [], navigationStepLatenciesMs: [4470.77, 2801.49] } });
  assert.ok(!navigationOnly.redLines.includes("SLOW_STEP"));

  const slowNavigation = score({ telemetry: { nonDelayedStepLatenciesMs: [], navigationStepLatenciesMs: [6500] } });
  assert.ok(slowNavigation.redLines.includes("SLOW_STEP"));
  assert.equal(slowNavigation.redLineDetails.SLOW_STEP.thresholdMs, 2500);
  assert.equal(slowNavigation.redLineDetails.SLOW_STEP.navigationThresholdMs, 6000);
  assert.equal(slowNavigation.redLineDetails.SLOW_STEP.slowNavigationCount, 1);

  const mixed = score({ telemetry: { nonDelayedStepLatenciesMs: [3203], navigationStepLatenciesMs: [4470] } });
  assert.ok(mixed.redLines.includes("SLOW_STEP"));
  assert.equal(mixed.redLineDetails.SLOW_STEP.count, 1);
  assert.equal(mixed.redLineDetails.SLOW_STEP.maxMs, 3203);
});

test("collectTelemetry surfaces sessionError when session JSON is unavailable", async (t) => {
  const dataDir = await makeTempDir(t, "asd-missing-session-");
  const sessionError = "sessions show JSON parse failed: Unterminated string in JSON at position 145854 (exit=0, stdoutBytes=146176)";
  const tel = await collectTelemetry({ dataDir, sessionId: "sess-missing", sessionError });
  assert.equal(tel.sessionAvailable, false);
  assert.equal(tel.telemetryAvailable, false);
  assert.equal(tel.sessionError, sessionError);
  assert.equal(tel.telemetryError, sessionError);
  assert.equal(tel.sessionSource, null);
  assert.equal(tel.piEffectiveTokens, 0);
});

test("collectTelemetry falls back to .jsonl.ref and execResult.runId without sessionJson", async (t) => {
  const dataDir = await makeTempDir(t, "asd-raw-fallback-");
  const runDir = await writeRun(dataDir, "run-fallback", {
    steps: 2, passedStages: 1, totalStages: 2, tokens: 150,
    events: [{ event_type: "tick", elapsed_ms: 1200, action_verb: "tap", frame_path: "frames/one.jpg" }],
  });
  const rawPath = path.join(dataDir, "raw-session.jsonl");
  const rawEntries = [
    { type: "session", id: "raw-1" },
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 300, output: 50, cacheRead: 100 },
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id: "call-1", name: "run_skydive_case", arguments: { prompt: "do it" } },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "run_skydive_case",
        isError: false,
        durationMs: 120,
        content: [{ type: "text", text: "Skydive run run-fallback: passed" }],
        details: {
          runId: "run-fallback",
          runDirectoryPath: runDir,
          runCard: { runId: "run-fallback", runDirectoryPath: runDir },
        },
      },
    },
  ];
  await fsp.writeFile(rawPath, `${rawEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const piSessionsDir = path.join(dataDir, "pi-sessions");
  await fsp.mkdir(piSessionsDir, { recursive: true });
  await fsp.writeFile(path.join(piSessionsDir, "sess-fallback.jsonl.ref"), `${rawPath}\n`);

  const sessionError = "sessions show exited 1: connection refused";
  const tel = await collectTelemetry({ dataDir, sessionId: "sess-fallback", sessionError });
  assert.equal(tel.sessionSource, "raw-jsonl-fallback");
  assert.equal(tel.sessionAvailable, true);
  assert.equal(tel.telemetryAvailable, true);
  assert.equal(tel.sessionError, sessionError);
  assert.equal(tel.piInputTokens, 300);
  assert.equal(tel.piOutputTokens, 50);
  assert.equal(tel.piEffectiveTokens, 350);
  assert.equal(tel.piTurns, 1);
  assert.equal(tel.toolCallCount, 1);
  assert.equal(tel.skydiveCallCount, 1);
  assert.deepEqual(tel.runIds, ["run-fallback"]);
  assert.equal(tel.totalSteps, 2);
  assert.equal(tel.hasValidFrames, true);
  assert.equal(tel.validFrameCount, 1);

  const runIdOnly = await collectTelemetry({ dataDir, execResult: { runId: "run-fallback" } });
  assert.deepEqual(runIdOnly.runIds, ["run-fallback"]);
  assert.equal(runIdOnly.totalSteps, 2);
  assert.equal(runIdOnly.hasValidFrames, true);
  assert.equal(runIdOnly.sessionAvailable, false);
  assert.equal(runIdOnly.telemetryAvailable, true);
  assert.ok(runIdOnly.telemetryError.includes("session JSON unavailable"));
});

test("collectTelemetry ignores interrupted zero-frame tail run and dedupes frame paths", async (t) => {
  const dataDir = await makeTempDir(t, "asd-interrupted-run-");
  const runGood = await writeRun(dataDir, "run-good", {
    steps: 3, passedStages: 2, totalStages: 2, tokens: 120,
    events: [{ event_type: "tick", elapsed_ms: 1000, action_verb: "tap", frame_path: "frames/one.jpg" }],
  });
  const runInterrupted = path.join(dataDir, "skydive-runs", "run-interrupted");
  await fsp.mkdir(runInterrupted, { recursive: true });
  await fsp.writeFile(path.join(runInterrupted, "summary.json"), JSON.stringify({
    ok: false, outcome: "fail", failure_kind: "interrupted", total_steps: 0, passed_stages: 0, total_stages: 0,
    meta: { interrupted: true, fatal_error: "parent_stdin_eof" },
  }));
  await fsp.writeFile(path.join(runInterrupted, "events.jsonl"), "");
  const sessionJson = {
    session: {
      sessionId: "sess-interrupted",
      messages: [{
        role: "assistantTurn",
        tokenUsage: { input: 100, output: 20 },
        toolCalls: [
          { id: "c1", toolName: "run_skydive_case", status: "done", runCard: { runId: "run-good", runDirectoryPath: runGood } },
          { id: "c2", toolName: "run_skydive_case", status: "done", runCard: { runId: "run-interrupted", runDirectoryPath: runInterrupted } },
        ],
      }],
    },
  };
  const tel = await collectTelemetry({ sessionJson, dataDir });
  assert.deepEqual(tel.runIds, ["run-good", "run-interrupted"]);
  assert.equal(tel.runId, "run-good");
  assert.equal(tel.hasValidFrames, true);
  assert.equal(tel.hasAnyValidFrames, true);
  assert.equal(tel.validFrameCount, 1);
  assert.deepEqual(tel.interruptedRunIds, ["run-interrupted"]);
  assert.equal(tel.runs.find((run) => run.runId === "run-interrupted").interrupted, true);
});

test("collectTelemetry separates navigation/reload latencies from interactive slow steps", async (t) => {
  const dataDir = await makeTempDir(t, "asd-navigation-");
  await writeRun(dataDir, "run-nav", {
    steps: 3, passedStages: 1, totalStages: 1, tokens: 100,
    events: [
      {
        event_type: "tick", elapsed_ms: 4470.77, action_verb: "app_tool",
        action_raw: "app_tool navigate url=http://127.0.0.1:7780/admin/sales/order/ reload=True",
        action_args: { name: "navigate", params: { url: "http://127.0.0.1:7780/admin/sales/order/", reload: true } },
      },
      {
        event_type: "tick", elapsed_ms: 2801.49, action_verb: "app_tool",
        action_raw: "app_tool navigate url=http://127.0.0.1:7780/admin/sales/order/ reload=True",
        action_args: { name: "navigate", params: { url: "http://127.0.0.1:7780/admin/sales/order/", reload: true } },
      },
      { event_type: "tick", elapsed_ms: 900, action_verb: "tap" },
    ],
  });
  const tel = await collectTelemetry({ dataDir, runId: "run-nav" });
  assert.deepEqual(tel.navigationStepLatenciesMs, [4470.77, 2801.49]);
  assert.deepEqual(tel.nonDelayedStepLatenciesMs, [900]);
  const rec = score({
    telemetry: {
      nonDelayedStepLatenciesMs: tel.nonDelayedStepLatenciesMs,
      navigationStepLatenciesMs: tel.navigationStepLatenciesMs,
    },
  });
  assert.ok(!rec.redLines.includes("SLOW_STEP"));
});

test("reporter writes scores/summary and loadTaskRecords round-trips details.jsonl", async (t) => {
  const outDir = await makeTempDir(t, "asd-reports-");
  const official = scoreTaskRun({
    task: baseTask({ id: "report-official" }), execResult: baseExec(), telemetry: baseTelemetry(), verifyResult: baseVerify(),
  });
  const mechanics = scoreNegative({ task: { id: "report-mechanics", title: "Mechanics" } });
  const updatedOfficial = { ...official, title: "Updated title", healthScore: 95 };

  await appendTaskRecord(outDir, official);
  await appendTaskRecord(outDir, updatedOfficial);
  await appendTaskRecord(outDir, mechanics);
  await fsp.appendFile(detailsPath(outDir), '{"taskId":"truncated",', "utf8");

  const loaded = await loadTaskRecords(outDir);
  assert.equal(loaded.length, 2);
  const loadedById = new Map(loaded.map((r) => [r.taskId, r]));
  assert.equal(loadedById.get("report-official").title, "Updated title");
  assert.equal(loadedById.get("report-official").healthScore, 95);
  assert.equal(loadedById.get("report-mechanics").taskId, "report-mechanics");
  assert.deepEqual(await loadTaskRecords(path.join(outDir, "does-not-exist")), []);

  const reports = await writeReports({
    outDir, records: [updatedOfficial, mechanics],
    meta: { suiteId: "suite-x", suiteName: "Demo Suite", preset: "curated" },
  });
  assert.equal(reports.scoresPath, path.join(outDir, "scores.json"));
  assert.equal(reports.summaryPath, path.join(outDir, "summary.md"));
  assert.equal(reports.detailsPath, path.join(outDir, "details.jsonl"));

  const scores = JSON.parse(await fsp.readFile(path.join(outDir, "scores.json"), "utf8"));
  assert.ok(!Number.isNaN(Date.parse(scores.generatedAt)));
  assert.equal(scores.totalTasks, 2);
  assert.equal(scores.tasks.length, 2);
  assert.equal(scores.tasks[0].taskId, "report-official");
  assert.equal(scores.officialTrack.total, 1);
  assert.equal(scores.mechanicsTrack.total, 1);
  assert.equal(scores.health.averageScore, 97.5);
  assert.equal(scores.health.grade, "S");
  assert.equal(scores.tokens.piEffectiveTokens, 1000);
  assert.equal(typeof scores.costSummary.totalUsd, "number");
  assert.equal(scores.tasks[0].cost.totalUsd, updatedOfficial.cost.totalUsd);

  const summary = await fsp.readFile(path.join(outDir, "summary.md"), "utf8");
  assert.ok(summary.includes("# Evaluation Summary: Demo Suite"));
  assert.ok(summary.includes("## Official Track (SR)"));
  assert.ok(summary.includes("## E2E Mechanics Track (MechanismPass)"));
  assert.ok(summary.includes("## Token & Cache Bill"));
  assert.ok(summary.includes("## Cost Assessment"));
  assert.ok(summary.includes("Cost($/¥)"));
  assert.ok(summary.includes("- Cost:"));
  assert.ok(summary.includes("- Cost per pass:"));
  assert.ok(summary.includes("## Hard Mechanical Red Lines"));
  assert.ok(summary.includes("report-official"));
  assert.ok(summary.includes("report-mechanics"));
});

test("pricing resolves model families, env overrides, and cache discount precisely", () => {
  const ds = resolveModelPricing("gateway/deepseek-v4.1-flash-1214", {});
  assert.equal(ds.model, "deepseek-v4.1-flash-1214");
  assert.deepEqual([ds.pricingTier, ds.pricingSource, ds.per1mUsd.input, ds.per1mUsd.cacheRead, ds.per1mUsd.output], ["offpeak", "builtin:deepseek", 0.15, 0.003, 0.6]);
  const peak = resolveModelPricing("deepseek-chat", { ASD_EVAL_PRICE_TIER: "peak" });
  assert.deepEqual([peak.pricingTier, peak.per1mUsd.input, peak.per1mUsd.cacheRead, peak.per1mUsd.output], ["peak", 0.3, 0.006, 1.2]);
  for (const [model, source] of [["gpt-4.1-mini", "builtin:gpt-4.1-mini"], ["gpt-4o-2024-11-20", "builtin:gpt-4o"], ["claude-3-7-sonnet-20250219", "builtin:claude-sonnet"], ["gemini-2.5-flash", "builtin:gemini-2.5-flash"], ["qwen-max", "builtin:qwen"], ["mystery-model", "fallback"]]) assert.equal(resolveModelPricing(model, {}).pricingSource, source);
  const env = { ASD_EVAL_PRICE_INPUT_PER_1M: "10", ASD_EVAL_PRICE_CACHE_READ_PER_1M: "1", ASD_EVAL_PRICE_OUTPUT_PER_1M: "100", ASD_EVAL_USD_TO_CNY: "7" };
  const overridden = resolveModelPricing("deepseek-chat", env);
  assert.deepEqual([overridden.pricingSource, overridden.currencyRateCny, overridden.per1mUsd.input, overridden.per1mUsd.cacheRead, overridden.per1mUsd.output], ["env-override", 7, 10, 1, 100]);
  const cost = calculateTaskCost({ piInputTokens: 1_000_000, cacheRead: 2_000_000, piOutputTokens: 0, skydiveInputTokens: 1_000_000, skydiveCacheReadTokens: 0, skydiveOutputTokens: 1_000_000 }, { model: "deepseek-chat", env });
  assert.deepEqual([cost.piUsd, cost.skydiveUsd, cost.totalUsd, cost.totalCny, cost.estimated, cost.breakdown.pi.cacheReadUsd, cost.breakdown.pricing.cacheReadPer1MUsd], [12, 110, 122, 854, false, 2, 1]);
  const estimated = calculateTaskCost({ skydiveTokens: 1_000_000 }, { model: "deepseek-chat", env });
  assert.deepEqual([estimated.estimated, estimated.breakdown.skydive.inputTokens, estimated.breakdown.skydive.outputTokens, estimated.skydiveUsd], [true, 900_000, 100_000, 19]);
});

test("collectTelemetry extracts Skydive token breakdown, sanitized model, and legacy estimates", async (t) => {
  const dataDir = await makeTempDir(t, "asd-cost-telemetry-");
  const runDir = path.join(dataDir, "runs", "run-cost");
  await fsp.mkdir(runDir, { recursive: true });
  await fsp.writeFile(path.join(runDir, "summary.json"), JSON.stringify({ total_steps: 1, passed_stages: 1, total_stages: 1, outcome: "pass", meta: { token_usage: { input: 600, cached: 4000, output: 100, calls: 3 } } }));
  await fsp.writeFile(path.join(runDir, "events.jsonl"), `${JSON.stringify({ event_type: "tick", elapsed_ms: 100, action_verb: "click", model: "gateway/deepseek-v4.1-flash-1214", meta: { usage: { prompt_tokens: 500, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 300 } } } })}\n`);
  const tel = await collectTelemetry({ dataDir, runId: "run-cost", sessionJson: { session: { sessionId: "sess-cost", modelId: "gateway/gpt-4.1", messages: [] } } });
  assert.deepEqual([tel.model, tel.piModel, tel.skydiveModel, tel.skydiveTokens, tel.skydiveInputTokens, tel.skydiveCacheReadTokens, tel.skydiveOutputTokens, tel.skydiveTokenUsageEstimated, tel.runs[0].model], ["gpt-4.1", "gpt-4.1", "deepseek-v4.1-flash-1214", 700, 600, 4000, 100, false, "deepseek-v4.1-flash-1214"]);
  const legacyDir = await makeTempDir(t, "asd-cost-legacy-");
  const legacyRun = path.join(legacyDir, "runs", "run-legacy");
  await fsp.mkdir(legacyRun, { recursive: true });
  await fsp.writeFile(path.join(legacyRun, "summary.json"), JSON.stringify({ total_steps: 1, passed_stages: 1, total_stages: 1, meta: { token_usage: { total: 1000 } } }));
  await fsp.writeFile(path.join(legacyRun, "events.jsonl"), "");
  const legacy = await collectTelemetry({ dataDir: legacyDir, runId: "run-legacy" });
  assert.deepEqual([legacy.skydiveTokens, legacy.skydiveInputTokens, legacy.skydiveOutputTokens, legacy.skydiveTokenUsageEstimated], [1000, 900, 100, true]);
  const legacyCost = calculateTaskCost(legacy, { model: "deepseek-v4.1-flash-1214", env: {} });
  assert.deepEqual([legacyCost.estimated, legacyCost.model], [true, "deepseek-v4.1-flash-1214"]);
});

test("scoreTaskRun records cost budget and soft COST_BUDGET_EXCEEDED without altering SR", () => {
  const within = score({ task: { budgets: { ...baseTask().budgets, costUsd: 1 } }, telemetry: { model: "deepseek-v4.1-flash-1214" } });
  assert.equal(within.cost.model, "deepseek-v4.1-flash-1214");
  assert.deepEqual([within.cost.costBudgetUsd, within.cost.withinCostBudget, within.cost.currencyRateCny, within.health.breakdown.cost.score, within.health.dimensions.efficiency], [1, true, 7.25, 2.5, 15]);
  assert.ok(within.cost.totalUsd > 0 && Math.abs(within.cost.totalCny - within.cost.totalUsd * 7.25) < 0.001);
  assert.ok(!within.flags.includes("COST_BUDGET_EXCEEDED"));
  const over = score({ task: { budgets: { ...baseTask().budgets, costUsd: 0 } }, telemetry: { model: "deepseek-v4.1-flash-1214" } });
  assert.deepEqual([over.cost.withinCostBudget, over.cost.costBudgetUsd, over.health.breakdown.cost.score, over.health.dimensions.efficiency], [false, 0, 0, 12.5]);
  assert.ok(over.flags.includes("COST_BUDGET_EXCEEDED") && !over.redLines.includes("COST_BUDGET_EXCEEDED"));
  assert.equal(over.passed, true);
  assert.equal(over.officialPass, true);
  assert.equal(over.health.gradeCap, null);
});

test("aggregateSuiteResults builds costSummary, costPerPass, over-budget IDs, and 18/100 extrapolations", () => {
  const passed = scoreTaskRun({ task: baseTask({ id: "cost-pass", budgets: { ...baseTask().budgets, costUsd: 1 } }), execResult: baseExec(), telemetry: baseTelemetry({ model: "deepseek-v4.1-flash-1214" }), verifyResult: baseVerify() });
  const failed = scoreTaskRun({
    task: baseTask({ id: "cost-fail", budgets: { ...baseTask().budgets, costUsd: 0 } }), execResult: baseExec({ outcome: "fail" }),
    telemetry: baseTelemetry({ model: "deepseek-v4.1-flash-1214", nonDelayedStepLatenciesMs: [2600] }),
    verifyResult: baseVerify({ passed: false, metricName: "SR", metricValue: 0, reason: "mismatch", subMetrics: { observedOutcome: "fail" }, antiGamingChecks: {} }),
  });
  const agg = aggregateSuiteResults([passed, failed], { suiteId: "suite-x" });
  const totalUsd = passed.cost.totalUsd + failed.cost.totalUsd;
  const avgUsd = totalUsd / 2;
  assert.equal(agg.costSummary.totalUsd, Math.round(totalUsd * 1e6) / 1e6);
  assert.equal(agg.costSummary.passedTasks, 1);
  assert.equal(agg.costSummary.costPerPassUsd, agg.costSummary.totalUsd);
  assert.ok(Math.abs(agg.costSummary.avgPerTaskUsd - avgUsd) < 1e-6);
  assert.ok(Math.abs(agg.costSummary.piUsd + agg.costSummary.skydiveUsd - agg.costSummary.totalUsd) < 2e-6);
  assert.deepEqual(agg.costSummary.overBudgetTaskIds, ["cost-fail"]);
  assert.deepEqual([agg.costSummary.overBudgetCount, agg.flags.COST_BUDGET_EXCEEDED, agg.costSummary.extrapolation.curated18.tasks, agg.costSummary.extrapolation.full100.tasks], [1, 1, 18, 100]);
  assert.ok(Math.abs(agg.costSummary.extrapolation.curated18.totalUsd - agg.costSummary.avgPerTaskUsd * 18) < 2e-6);
  assert.ok(Math.abs(agg.costSummary.extrapolation.full100.totalUsd - agg.costSummary.avgPerTaskUsd * 100) < 2e-6);
});

test("collectTelemetry prefers richer ui.json over empty session snapshot or incomplete raw jsonl on timeout", async (t) => {
  const dataDir = await makeTempDir(t, "asd-timeout-richer-");
  const piDir = path.join(dataDir, "pi-sessions");
  await fsp.mkdir(piDir, { recursive: true });
  await fsp.writeFile(path.join(piDir, "s-timeout.ui.json"), JSON.stringify({
    sessionId: "s-timeout",
    messages: [{ role: "assistant", tokenUsage: { input: 500, output: 100 }, toolCalls: [{ id: "t1", toolName: "osp_chrome_cdp_navigate", status: "done" }, { id: "t2", toolName: "osp_chrome_cdp_click", status: "done" }] }],
  }));
  const rawPath = path.join(dataDir, "partial.jsonl");
  await fsp.writeFile(rawPath, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "osp_chrome_cdp_navigate", arguments: {} }] } })}\n`);
  await fsp.writeFile(path.join(piDir, "s-timeout.jsonl.ref"), `${rawPath}\n`);
  const tel = await collectTelemetry({
    dataDir,
    sessionId: "s-timeout",
    sessionJson: { session: { sessionId: "s-timeout", messages: [] } },
    execResult: { timedOut: true, outcome: "timeout" },
  });
  assert.equal(tel.sessionSource, "ui-json-fallback");
  assert.equal(tel.toolCallCount, 2);
  assert.equal(tel.piInputTokens, 500);
  assert.equal(tel.piOutputTokens, 100);
});

test("collectTelemetry classifies click URL changes as navigation and keeps non-navigation clicks interactive", async (t) => {
  const dataDir = await makeTempDir(t, "asd-click-nav-");
  await writeRun(dataDir, "run-url-fields", {
    steps: 4, passedStages: 1, totalStages: 1, tokens: 100,
    events: [
      { event_type: "tick", stage_index: 1, elapsed_ms: 4760, action_verb: "click", before_url: "http://localhost/a/", after_url: "http://localhost/b/" },
      { event_type: "tick", stage_index: 1, elapsed_ms: 3200, action_verb: "click", before_url: "http://localhost/b/", after_url: "http://localhost/b/" },
      { event_type: "tick", stage_index: 1, elapsed_ms: 4100, action_verb: "press", meta: { navigation_commit: true } },
      { event_type: "tick", stage_index: 1, elapsed_ms: 900, action_verb: "click", url: "http://localhost/b/" },
    ],
  });
  const urlTel = await collectTelemetry({ dataDir, runId: "run-url-fields" });
  assert.deepEqual(urlTel.navigationStepLatenciesMs, [4760, 4100]);
  assert.deepEqual(urlTel.nonDelayedStepLatenciesMs, [3200, 900]);
  await writeRun(dataDir, "run-stage-fallback", {
    steps: 3, passedStages: 1, totalStages: 1, tokens: 100,
    events: [
      { event_type: "tick", stage_index: 1, elapsed_ms: 708.54, action_verb: "click" },
      { event_type: "tick", stage_index: 1, elapsed_ms: 4760.78, action_verb: "click" },
      { event_type: "tick", stage_index: 1, elapsed_ms: 0.01, action_verb: "done" },
      { event_type: "checkpoint", stage_index: 1, label: "stage_settled", data: { status: "pass", current_url: "http://localhost/b/", visited_urls: ["http://localhost/a/", "http://localhost/b/"] } },
    ],
  });
  const fallbackTel = await collectTelemetry({ dataDir, runId: "run-stage-fallback" });
  assert.deepEqual(fallbackTel.navigationStepLatenciesMs, [4760.78]);
  assert.deepEqual(fallbackTel.nonDelayedStepLatenciesMs, [708.54]);
  const rec = score({ telemetry: { nonDelayedStepLatenciesMs: fallbackTel.nonDelayedStepLatenciesMs, navigationStepLatenciesMs: fallbackTel.navigationStepLatenciesMs } });
  assert.ok(!rec.redLines.includes("SLOW_STEP"));
});
