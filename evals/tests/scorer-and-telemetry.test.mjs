import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scoreTaskRun, aggregateSuiteResults } from "../sdk/scorer.mjs";
import { collectTelemetry } from "../sdk/telemetry.mjs";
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
  assert.equal(agg.health.averageScore, 91.67);
  assert.equal(agg.health.grade, "A");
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

  const summary = await fsp.readFile(path.join(outDir, "summary.md"), "utf8");
  assert.ok(summary.includes("# Evaluation Summary: Demo Suite"));
  assert.ok(summary.includes("## Official Track (SR)"));
  assert.ok(summary.includes("## E2E Mechanics Track (MechanismPass)"));
  assert.ok(summary.includes("## Token & Cache Bill"));
  assert.ok(summary.includes("## Hard Mechanical Red Lines"));
  assert.ok(summary.includes("report-official"));
  assert.ok(summary.includes("report-mechanics"));
});
