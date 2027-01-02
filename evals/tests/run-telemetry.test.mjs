import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { scoreTaskRun } from "../sdk/scorer.mjs";
import { collectTelemetry } from "../sdk/telemetry.mjs";
import { buildPerTaskSummary, buildTaskSummaries, extractTaskAppTransitions } from "../run.mjs";
import { baseExec, baseTask, baseTelemetry, baseVerify, makeTempDir } from "./fixtures.mjs";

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

test("collectTelemetry parses session, artifacts, MP4 ftyp, multi-run, fallbacks, and latency classification", async (t) => {
  const dataDir = await makeTempDir(t, "asd-telemetry-");
  const run1 = await writeRun(dataDir, "run-1", {
    steps: 2, passedStages: 1, totalStages: 2, tokens: 150,
    events: [
      { event_type: "tick", elapsed_ms: 1200, action_verb: "tap", frame_path: "frames/one.jpg" },
      { type: "tick", elapsed_ms: 9000, action_verb: "wait" },
      { event_type: "tick", elapsed_ms: 5000, action_verb: "tap", meta: { mode: "S2" } },
      { event_type: "tick", elapsed_ms: 4000, action_verb: "tap", meta: { injectedDelayMs: 50 } },
    ],
  });
  const run2 = await writeRun(dataDir, "run-2", {
    steps: 1, passedStages: 1, totalStages: 1, tokens: 50,
    events: [
      { event_type: "tick", elapsed_ms: 4470.77, action_verb: "click", before_url: "http://localhost/a/", after_url: "http://localhost/b/" },
      { event_type: "tick", elapsed_ms: 700, action_verb: "click", before_url: "http://localhost/b/", after_url: "http://localhost/b/" },
    ],
  });
  const runInterrupted = path.join(dataDir, "skydive-runs", "run-int");
  await fsp.mkdir(runInterrupted, { recursive: true });
  await fsp.writeFile(path.join(runInterrupted, "summary.json"), JSON.stringify({ ok: false, total_steps: 0, meta: { interrupted: true } }));
  await fsp.writeFile(path.join(runInterrupted, "events.jsonl"), "");
  const tel = await collectTelemetry({
    dataDir,
    sessionJson: {
      session: {
        sessionId: "sess-multi",
        messages: [{
          role: "assistantTurn",
          tokenUsage: { input: 400, output: 100, cached: 400 },
          toolCalls: [
            { id: "c1", toolName: "run_skydive_case", status: "done", outputPreview: "ok", runCard: { runId: "run-1", runDirectoryPath: run1 } },
            { id: "c1", toolName: "run_skydive_case", status: "done", outputPreview: "ok", runCard: { runId: "run-1", runDirectoryPath: run1 } },
            { id: "c2", toolName: "run_skydive_case", status: "done", runCard: { runId: "run-2", runDirectoryPath: run2 } },
            { id: "c3", toolName: "run_skydive_case", status: "done", runCard: { runId: "run-int", runDirectoryPath: runInterrupted } },
            { id: "d1", toolName: "osp_chrome_cdp_page_diagnostics", status: "error", outputPreview: JSON.stringify({ ok: true, data: { viewport: { width: 1024, height: 800 }, hasFocus: false } }) },
          ],
        }],
      },
    },
  });
  assert.deepEqual([tel.runIds, tel.runCount, tel.runId, tel.interruptedRunIds], [["run-1", "run-2", "run-int"], 3, "run-2", ["run-int"]]);
  assert.deepEqual([tel.toolCallCount, tel.skydiveCallCount, tel.toolErrorCount, tel.piEffectiveTokens, tel.cacheHitRate], [4, 3, 1, 500, 0.5]);
  assert.deepEqual([tel.totalSteps, tel.passedStages, tel.totalStages, tel.skydiveTokens], [3, 2, 3, 200]);
  assert.deepEqual([tel.nonDelayedStepLatenciesMs, tel.navigationStepLatenciesMs], [[1200, 700], [4470.77]]);
  assert.deepEqual([tel.hasValidFrames, tel.hasValidRecording, tel.viewportFocusVerified], [true, false, false]);
  assert.deepEqual(tel.runs.slice(0, 2).map((r) => r.hasValidRecording), [true, true]);
  assert.equal(tel.runs[2].hasValidRecording, false);
  assert.deepEqual(tel.viewport, { innerWidth: 1024, innerHeight: 800, hasFocus: false });

  // Valid MP4 ftyp vs invalid zero-filled MP4
  assert.equal((await collectTelemetry({ dataDir, runId: "run-1" })).hasValidRecording, true);
  const badMp4Dir = path.join(dataDir, "runs", "bad-mp4");
  await fsp.mkdir(badMp4Dir, { recursive: true });
  await fsp.writeFile(path.join(badMp4Dir, "recording.mp4"), Buffer.alloc(2048));
  assert.equal((await collectTelemetry({ dataDir, runId: "bad-mp4" })).hasValidRecording, false);

  // Raw .jsonl.ref fallback & ui.json preference on timeout
  const fbDir = await makeTempDir(t, "asd-fb-");
  const fbRun = await writeRun(fbDir, "run-fb", { steps: 1, passedStages: 1, totalStages: 1, tokens: 100, events: [{ event_type: "tick", elapsed_ms: 500, action_verb: "tap", frame_path: "frames/one.jpg" }] });
  const rawPath = path.join(fbDir, "raw.jsonl");
  await fsp.writeFile(rawPath, [
    { type: "message", message: { role: "assistant", usage: { input: 300, output: 50 }, content: [{ type: "toolCall", id: "x1", name: "run_skydive_case", arguments: {} }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "x1", toolName: "run_skydive_case", content: [{ type: "text", text: "ok" }], details: { runId: "run-fb", runDirectoryPath: fbRun } } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const piDir = path.join(fbDir, "pi-sessions");
  await fsp.mkdir(piDir, { recursive: true });
  await fsp.writeFile(path.join(piDir, "s-fb.jsonl.ref"), `${rawPath}\n`);
  const fb = await collectTelemetry({ dataDir: fbDir, sessionId: "s-fb", sessionError: "down" });
  assert.deepEqual([fb.sessionSource, fb.sessionAvailable, fb.totalSteps, fb.piEffectiveTokens], ["raw-jsonl-fallback", true, 1, 350]);

  await fsp.writeFile(path.join(piDir, "s-to.ui.json"), JSON.stringify({
    sessionId: "s-to",
    messages: [{ role: "assistant", tokenUsage: { input: 500, output: 100 }, toolCalls: [{ id: "t1", toolName: "osp_chrome_cdp_navigate" }, { id: "t2", toolName: "osp_chrome_cdp_click" }] }],
  }));
  const timeoutTel = await collectTelemetry({ dataDir: fbDir, sessionId: "s-to", sessionJson: { session: { sessionId: "s-to", messages: [] } }, execResult: { timedOut: true } });
  assert.deepEqual([timeoutTel.sessionSource, timeoutTel.toolCallCount, timeoutTel.piEffectiveTokens], ["ui-json-fallback", 2, 600]);

  // Missing session surfaces error cleanly
  const miss = await collectTelemetry({ dataDir: fbDir, sessionId: "nope", sessionError: "parse failed" });
  assert.deepEqual([miss.sessionAvailable, miss.telemetryAvailable, miss.sessionError], [false, false, "parse failed"]);

  // Skydive detailed token breakdown & legacy estimate
  const costRunDir = path.join(fbDir, "runs", "run-cost");
  await fsp.mkdir(costRunDir, { recursive: true });
  await fsp.writeFile(path.join(costRunDir, "summary.json"), JSON.stringify({ total_steps: 1, passed_stages: 1, total_stages: 1, meta: { token_usage: { input: 600, cached: 4000, output: 100 } } }));
  await fsp.writeFile(path.join(costRunDir, "events.jsonl"), `${JSON.stringify({ event_type: "tick", elapsed_ms: 100, action_verb: "click", model: "gateway/deepseek-v4.1-flash-1214" })}\n`);
  const costTel = await collectTelemetry({ dataDir: fbDir, runId: "run-cost", sessionJson: { session: { sessionId: "s-cost", modelId: "gateway/gpt-4.1", messages: [] } } });
  assert.deepEqual([costTel.model, costTel.skydiveModel, costTel.skydiveInputTokens, costTel.skydiveCacheReadTokens, costTel.skydiveOutputTokens, costTel.skydiveTokenUsageEstimated], ["gpt-4.1", "deepseek-v4.1-flash-1214", 600, 4000, 100, false]);

  // Stage-settled fallback classification for navigation vs interactive click
  await writeRun(fbDir, "run-stage", {
    steps: 3, passedStages: 1, totalStages: 1, tokens: 100,
    events: [
      { event_type: "tick", stage_index: 1, elapsed_ms: 708.54, action_verb: "click" },
      { event_type: "tick", stage_index: 1, elapsed_ms: 4760.78, action_verb: "click" },
      { event_type: "checkpoint", stage_index: 1, label: "stage_settled", data: { status: "pass", current_url: "http://localhost/b/", visited_urls: ["http://localhost/a/", "http://localhost/b/"] } },
    ],
  });
  const stageTel = await collectTelemetry({ dataDir: fbDir, runId: "run-stage" });
  assert.deepEqual([stageTel.navigationStepLatenciesMs, stageTel.nonDelayedStepLatenciesMs], [[4760.78], [708.54]]);
});

test("collectTelemetry extracts deduplicated appTransitions and distinctAppsVisited across Pi and Skydive", async (t) => {
  const dataDir = await makeTempDir(t, "asd-crossapp-tel-");
  const runDir = await writeRun(dataDir, "run-ma", {
    steps: 2, passedStages: 1, totalStages: 1, tokens: 80,
    events: [
      { event_type: "tick", elapsed_ms: 400, action_verb: "tap", note: "[Foreground changed: dev.omnilife.app -> com.example.fakewechat]" },
      { event_type: "tick", elapsed_ms: 450, action_verb: "tap", meta: { app_transitions: ["com.example.fakewechat", "dev.omnilife.app"] } },
    ],
  });
  const tel = await collectTelemetry({
    dataDir,
    sessionJson: {
      session: {
        sessionId: "sess-ma",
        messages: [{
          role: "assistantTurn",
          toolCalls: [
            { id: "m1", toolName: "osp_usb_android_open_app", argsJson: JSON.stringify({ packageName: "dev.omnilife.app" }), status: "done" },
            { id: "m2", toolName: "osp_usb_android_get_foreground_app", status: "done", outputPreview: JSON.stringify({ packageName: "dev.omnilife.app" }) },
            { id: "m3", toolName: "run_skydive_case", status: "done", runCard: { runId: "run-ma", runDirectoryPath: runDir } },
            { id: "m4", toolName: "osp_usb_android_adb_shell_info", status: "done", outputPreview: "mCurrentFocus=Window{abc u0 com.android.settings/.Settings}" },
            { id: "m5", toolName: "osp_usb_android_adb_shell_info", status: "done", outputPreview: "eval_state.json recording.mp4" },
          ],
        }],
      },
    },
  });
  assert.deepEqual(tel.appTransitions, ["dev.omnilife.app", "com.example.fakewechat", "dev.omnilife.app", "com.android.settings"]);
  assert.equal(tel.distinctAppsVisited, 3);
  assert.equal(tel.hostToolViolations, 0);
  assert.deepEqual(tel.hostToolViolationNames, []);
});

test("collectTelemetry counts hostToolViolations for forbidden host tools only", async () => {
  const tel = await collectTelemetry({
    sessionJson: {
      session: {
        sessionId: "sess-viol",
        messages: [{
          role: "assistantTurn",
          toolCalls: [
            { id: "v1", toolName: "bash", status: "done" },
            { id: "v2", toolName: "write", status: "done" },
            { id: "v3", toolName: "Edit", status: "done" },
            { id: "v4", toolName: "powershell", status: "done" },
            { id: "v5", toolName: "sh", status: "done" },
            { id: "v6", toolName: "bash", status: "done" },
            { id: "ok1", toolName: "read", status: "done" },
            { id: "ok2", toolName: "run_skydive_case", status: "done" },
            { id: "ok3", toolName: "osp_chrome_cdp_write_note", status: "done" },
          ],
        }],
      },
    },
  });
  assert.equal(tel.hostToolViolations, 6);
  assert.deepEqual(tel.hostToolViolationNames, ["bash", "write", "edit", "powershell", "sh"]);
});

test("evals/run.mjs exposes appTransitions and distinctAppsVisited cleanly with safe defaults", () => {
  assert.deepEqual(extractTaskAppTransitions({ taskId: "empty" }), { appTransitions: [], distinctAppsVisited: 0 });
  assert.deepEqual(
    buildPerTaskSummary(
      { taskId: "t-ma", passed: true, outcome: "pass" },
      { execResult: { stdoutJson: { summary: { app_transitions: ["a.b.c", "a.b.c", "x.y.z", "a.b.c"] } } } },
    ),
    {
      taskId: "t-ma",
      passed: true,
      outcome: "pass",
      appTransitions: ["a.b.c", "x.y.z", "a.b.c"],
      distinctAppsVisited: 2,
    },
  );
  assert.deepEqual(
    extractTaskAppTransitions({ telemetry: { appTransitions: ["com.one.app", "com.two.app"] } }),
    { appTransitions: ["com.one.app", "com.two.app"], distinctAppsVisited: 2 },
  );
});

test("scoreTaskRun persists appTransitions in telemetry and buildTaskSummaries skips disk rescan", async () => {
  const rec = scoreTaskRun({
    task: baseTask({ id: "t-inline" }),
    execResult: baseExec({ taskId: "t-inline", runId: "run-nonexistent" }),
    telemetry: baseTelemetry({ appTransitions: ["dev.omnilife.app", "com.example.fakewechat"], distinctAppsVisited: 2 }),
    verifyResult: baseVerify(),
  });
  assert.deepEqual(rec.telemetry.appTransitions, ["dev.omnilife.app", "com.example.fakewechat"]);
  assert.equal(rec.telemetry.distinctAppsVisited, 2);

  // Even if captured execResult carries contradictory sessionJson, inline record.telemetry wins without rescanning.
  const emptyRec = scoreTaskRun({
    task: baseTask({ id: "t-empty" }),
    execResult: baseExec({ taskId: "t-empty", runId: "run-skip" }),
    telemetry: baseTelemetry({ appTransitions: [], distinctAppsVisited: 0 }),
    verifyResult: baseVerify(),
  });
  const captured = new Map([
    ["t-empty", {
      dataDir: "/nonexistent-dir-should-not-be-read",
      execResult: {
        runId: "run-skip",
        sessionJson: { messages: [{ role: "assistant", toolCalls: [{ toolName: "osp_usb_android_open_app", args: { package: "should.not.scan" } }] }] },
      },
    }],
  ]);
  const summaries = await buildTaskSummaries([rec, emptyRec], captured);
  assert.deepEqual(summaries[0].appTransitions, ["dev.omnilife.app", "com.example.fakewechat"]);
  assert.equal(summaries[0].distinctAppsVisited, 2);
  assert.deepEqual(summaries[1].appTransitions, []);
  assert.equal(summaries[1].distinctAppsVisited, 0);
});

test("collectTelemetry excludes INSUFFICIENT_TASK_BUDGET refusals from skydiveCallCount and retry penalty", async (t) => {
  const refusal = JSON.stringify({
    ok: false, outcome: "inconclusive", errorCode: "INSUFFICIENT_TASK_BUDGET",
    taskRemainingSec: 16, minRequiredSec: 35, message: "Insufficient remaining task budget",
  });
  const realCard = { runId: "run-real-1", runDirectoryPath: "/nonexistent/run-real-1" };
  const sessionJson = {
    session: {
      sessionId: "sess-budget-refusal",
      messages: [{
        role: "assistantTurn",
        tokenUsage: { input: 100, output: 50 },
        toolCalls: [
          { id: "c1", toolName: "run_skydive_case", status: "done", runCard: realCard, outputPreview: "Skydive run run-real-1: inconclusive (INSUFFICIENT_TASK_BUDGET)" },
          { id: "c2", toolName: "run_skydive_case", status: "done", outputPreview: refusal },
          { id: "c3", toolName: "run_skydive_case", status: "done", outputPreview: refusal },
        ],
      }],
    },
  };
  const tel = await collectTelemetry({ sessionJson });
  assert.equal(tel.toolCallCount, 3);
  assert.equal(tel.skydiveCallCount, 1);
  assert.equal(tel.refusedSkydiveCallCount, 2);
  const scored = scoreTaskRun({
    task: baseTask({ budgets: { ...baseTask().budgets, maxSkydiveCalls: 2 }, forbiddenTools: [] }),
    execResult: baseExec(),
    telemetry: tel,
    verifyResult: { passed: true, metricName: "SR", metricValue: 1, reason: "ok", subMetrics: { observedOutcome: "pass" } },
  });
  assert.equal(scored.health.breakdown.retry.score, 40);
  assert.equal(scored.toolStats.skydiveCallCount, 1);
  assert.equal(scored.toolStats.refusedSkydiveCallCount, 2);

  const dataDir = await makeTempDir(t, "asd-refusal-jsonl-");
  const rawPath = path.join(dataDir, "raw.jsonl");
  await fsp.writeFile(rawPath, [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "run_skydive_case", arguments: {} }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "r1", isError: false, content: [{ type: "text", text: refusal }], details: { errorCode: "INSUFFICIENT_TASK_BUDGET" } } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  await fsp.mkdir(path.join(dataDir, "pi-sessions"), { recursive: true });
  await fsp.writeFile(path.join(dataDir, "pi-sessions", "s-raw.jsonl.ref"), `${rawPath}\n`, "utf8");
  const rawTel = await collectTelemetry({ dataDir, sessionId: "s-raw" });
  assert.equal(rawTel.skydiveCallCount, 0);
  assert.equal(rawTel.refusedSkydiveCallCount, 1);
});
