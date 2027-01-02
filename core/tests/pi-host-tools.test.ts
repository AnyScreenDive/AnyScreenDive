import assert from "node:assert/strict";
import test from "node:test";
import { parseDeviceId, parsePluginId, type GenerationId, type ToolkitSpec } from "@anyscreendive/protocol";
import { dispatchDeviceTool } from "../src/pi/device-host-tools.ts";
import { createBridgedOspPluginTools, createHostTools, type HostToolsContext } from "../src/pi/host-tools.ts";
import { createAskUserRuntimeState } from "../src/pi/pure-ask-user.ts";
import {
  formatSkydiveResultSummary,
  MAX_SKYDIVE_SUMMARY_BYTES,
  serializedTextBlockBytes,
  SKYDIVE_SUMMARY_NOTE,
} from "../src/pi/pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "../src/pi/pure-write-action.ts";
import { ToolDispatcher } from "../src/plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../src/plugins/types.ts";
import { createInitialRunCard, reduceSkydiveEvent, type SkydiveRunCardState } from "../src/skydive/live-reducer.ts";
import type { SkydiveRunResult } from "../src/skydive/runner.ts";

function makeEvidenceCard(): SkydiveRunCardState {
  let card = createInitialRunCard({ runId: "run-evidence", title: "Verify hotel page", runDirectoryPath: "/tmp/run-evidence" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open hotel page" }] });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "fail",
    audit: {
      verdict: "fail",
      ok: false,
      why: "Expected hotel title but screen shows home page",
      tier: 1,
      meta: { observed: "实际显示首页，未出现酒店预订标题" },
      frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [
        { point: "Hotel title visible", ok: false, verdict: "fail", observed: "实际显示首页", frame_path: "frames/ckpt_S01_settled.jpg" },
      ],
      cross_stage_ledger: [
        { key: "page_title", value: "酒店预订", stage_index: 1, frame_path: "frames/ckpt_S01_settled.jpg", source: "model", verified: false },
      ],
    },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    wall_sec: 7.5,
    total_wall_sec: 16.2,
    failure_kind: "assertion_failed",
    attempted_write_tools: ["tap"],
    passed_stages: 0,
    total_stages: 1,
  });
  return card;
}

function makeCtx(runResult: SkydiveRunResult): HostToolsContext {
  return {
    sessionId: "sess-evidence",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    port: { listDevices: async () => [], listTools: async () => [] },
    toolDispatcher: new ToolDispatcher(),
    askUserState: createAskUserRuntimeState(),
    runSkydive: async () => runResult,
    getDefaultSkydiveConfig: () => ({
      runsDir: "/tmp/runs",
      ospBaseUrl: "http://127.0.0.1:1",
      ospToken: "token",
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      repoRoot: "/tmp/repo",
      baseEnv: {},
    }),
    emitSurface: () => {},
  } as unknown as HostToolsContext;
}

test("run_skydive_case summary returns bounded observed evidence, frame map, verification state, and run metadata", async () => {
  const runCardUpdates: unknown[] = [];
  const runResult: SkydiveRunResult = {
    ok: false,
    runId: "run-evidence",
    status: "failed",
    outcome: "fail",
    failureKind: "assertion_failed",
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: ["tap"],
    stagesPassed: 0,
    totalStages: 1,
    wallSec: 7.5,
    totalWallSec: 16.2,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-evidence",
    hasVideo: false,
    card: makeEvidenceCard(),
    forensics: [],
  };
  const ctx = makeCtx(runResult);
  (ctx as { onRunCard?: (callId: string, card: unknown) => void }).onRunCard = (callId, c) =>
    runCardUpdates.push({ callId, c });
  const runTool = createHostTools(ctx).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-evidence", { prompt: "Verify hotel page" });
  assert.equal(runCardUpdates.length, 1);
  const textPart = reply.content[0];
  assert.equal(textPart?.type, "text");
  const summaryText = textPart && textPart.type === "text" ? textPart.text : "";
  assert.ok(Buffer.byteLength(summaryText, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  assert.ok(serializedTextBlockBytes(summaryText) <= MAX_SKYDIVE_SUMMARY_BYTES + 64);
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.summaryJsonPath, "/tmp/run-evidence/summary.json");
  assert.equal(parsed.framesDir, "/tmp/run-evidence/frames");
  assert.equal(parsed.failureKind, "assertion_failed");
  assert.deepEqual(parsed.attemptedWriteTools, ["tap"]);
  assert.equal(parsed.totalWallSec, 16.2);
  assert.equal(parsed.wallSec, 7.5);

  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages.length, 1);
  const stage = stages[0]!;
  assert.equal(stage.verificationState, "audited_fail");
  assert.ok(String(stage.observed).includes("实际显示首页"));
  assert.equal(stage.evidenceFrame, "/tmp/run-evidence/frames/ckpt_S01_settled.jpg");
  assert.deepEqual(stage.frames, { F1: "/tmp/run-evidence/frames/ckpt_S01_settled.jpg" });
  const assertions = stage.assertions as Array<Record<string, unknown>>;
  assert.equal(assertions[0]?.observed, "实际显示首页");
  assert.equal(assertions[0]?.framePath, "/tmp/run-evidence/frames/ckpt_S01_settled.jpg");

  const ledger = parsed.ledger as Array<Record<string, unknown>>;
  assert.equal(ledger[0]?.framePath, "/tmp/run-evidence/frames/ckpt_S01_settled.jpg");
  assert.equal(ledger[0]?.source, "model");
  assert.equal(ledger[0]?.verified, false);

  const details = reply.details as Record<string, unknown>;
  assert.equal(details.failureKind, "assertion_failed");
  assert.deepEqual(details.attemptedWriteTools, ["tap"]);
  assert.equal(details.totalWallSec, 16.2);
});

test("run_skydive_case preserves superseded audit evidence, drops pending placeholders, and separates verified stages", async () => {
  let card = createInitialRunCard({ runId: "run-replan", title: "Replan", runDirectoryPath: "/tmp/run-replan" });
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Check count" },
      { index: 2, action: "Check likes" },
      { index: 3, action: "Summary" },
    ],
  });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "skipped",
    audit: {
      verdict: "fail",
      ok: false,
      why: "count is 101 not 19",
      meta: { observed: "bottom shows 101 friends" },
      frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [{ point: "count is 19", ok: false, observed: "101 friends" }],
    },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "pass",
    final_reflection: "final summary text",
  });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 4,
    status: "pass",
    audit: {
      verdict: "pass",
      ok: true,
      why: "14 likes",
      meta: { observed: "14 likes listed" },
      frame_paths: ["frames/ckpt_S04_settled.jpg"],
      key_points_checked: [{ point: "likes 14", ok: true, observed: "14" }],
    },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: true,
    outcome: "pass",
    passed_stages: 3,
    total_stages: 3,
  });
  assert.equal(card.stages[0]?.isSuperseded, true);
  const runResult: SkydiveRunResult = {
    ok: true,
    runId: "run-replan",
    status: "passed",
    outcome: "pass",
    failureKind: null,
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: card.stagesPassed,
    totalStages: card.totalStages,
    wallSec: 10,
    totalWallSec: 12,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-replan",
    hasVideo: false,
    card,
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-replan", { prompt: "Verify" });
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  assert.ok(Buffer.byteLength(summaryText, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages.some((stage) => stage.stageIndex === 3 || stage.status === "pending"), false);
  const superseded = stages.find((stage) => stage.stageIndex === 1)!;
  assert.equal(superseded.superseded, true);
  assert.equal(superseded.outcome, "fail");
  assert.equal(superseded.evidenceFrame, "/tmp/run-replan/frames/ckpt_S01_settled.jpg");
  assert.equal((superseded.assertions as Array<Record<string, unknown>>)[0]?.observed, "101 friends");
  const unverified = stages.find((stage) => stage.stageIndex === 2)!;
  assert.equal(unverified.verificationState, "executed_unverified");
  assert.equal(unverified.outcome, "executed_unverified");
  assert.equal(unverified.finalReflection, "final summary text");
  assert.equal(parsed.stagesPassed, 1);
  assert.equal(parsed.verifiedStages, 1);
  assert.equal(parsed.executedUnverifiedStages, 1);
  const failedStages = parsed.failedStages as Array<Record<string, unknown>>;
  assert.equal(failedStages[0]?.stageIndex, 1);
  const reviewStages = parsed.reviewStages as Array<Record<string, unknown>>;
  assert.equal(reviewStages.some((stage) => stage.stageIndex === 1 && stage.superseded === true), true);
});

test("formatSkydiveResultSummary preserves stage core fields over duplicate ledger entries with an honest note", () => {
  const stages = [1, 2].map((i) => ({
    stageIndex: i,
    name: `Stage ${i}`,
    status: "pass",
    outcome: "pass",
    verificationState: "audited_pass",
    evidence: "E".repeat(1200),
    observed: `Observed fact ${i}`,
    evidenceFrame: `frames/ckpt_S0${i}_settled.jpg`,
    frames: { F1: `frames/tick_0${i}.jpg` },
    assertions: [{ point: "Check", ok: true, verdict: "pass", evidence: "A".repeat(1000), observed: `Assertion observed ${i}` }],
  }));
  const ledger = Array.from({ length: 8 }, (_, i) => [
    { key: `metric_${i}`, value: `value_${i}`, stageIndex: 1 },
    { key: `Orders metric_${i}`, value: `value_${i}`, stageIndex: 2 },
  ]).flat();
  const text = formatSkydiveResultSummary({
    ok: true,
    runId: "run-trim",
    status: "passed",
    outcome: "pass",
    stagesPassed: 2,
    totalStages: 2,
    runDirectoryPath: "/tmp/run-trim",
    stages,
    ledger,
  }, { maxBytes: 4000 });
  assert.ok(Buffer.byteLength(text, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  const lines = text.split("\n");
  assert.notEqual(lines[2], SKYDIVE_SUMMARY_NOTE);
  assert.match(lines[2] ?? "", /Budget-trimmed summary/);
  const parsed = JSON.parse(lines[1]!) as Record<string, unknown>;
  const parsedStages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(parsedStages.length, 2);
  assert.equal(parsedStages[0]?.verificationState, "audited_pass");
  assert.equal(parsedStages[0]?.outcome, "pass");
  assert.equal(parsedStages[0]?.observed, "Observed fact 1");
  assert.equal(parsedStages[0]?.evidenceFrame, "frames/ckpt_S01_settled.jpg");
  assert.equal((parsed.ledger as unknown[]).length, 8);
});

test("run_skydive_case clamps maxWallSec to remaining task deadline with a safety margin", async () => {
  const card = createInitialRunCard({ runId: "run-budget", title: "Budget", runDirectoryPath: "/tmp/run-budget" });
  const runResult: SkydiveRunResult = {
    ok: true,
    runId: "run-budget",
    status: "passed",
    outcome: "pass",
    failureKind: null,
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 0,
    totalStages: 0,
    wallSec: 1,
    totalWallSec: 2,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-budget",
    hasVideo: false,
    card,
  };
  const ctx = makeCtx(runResult);
  let captured: Record<string, unknown> = {};
  (ctx as { getTaskDeadlineMs?: () => number | null }).getTaskDeadlineMs = () => Date.now() + 60_000;
  (ctx as { runSkydive: HostToolsContext["runSkydive"] }).runSkydive = async (input) => {
    captured = input as Record<string, unknown>;
    return runResult;
  };
  const runTool = createHostTools(ctx).find((tool) => tool.name === "run_skydive_case")!;
  await runTool.execute("call-budget", { prompt: "Check", maxWallSec: 600 });
  const clamped = captured.maxWallSec as number;
  assert.ok(clamped <= 45 && clamped >= 40, `expected clamped maxWallSec near 45, got ${clamped}`);
  await runTool.execute("call-budget-2", { prompt: "Check", maxWallSec: 20 });
  assert.equal(captured.maxWallSec, 20);
});

test("run_skydive_case relays live runCard progress and reports max_steps without folding", async () => {
  let live = createInitialRunCard({ runId: "run-live", title: "Live", runDirectoryPath: "/tmp/run-live" });
  live = reduceSkydiveEvent(live, { event_type: "run_plan", stages: [{ index: 1, action: "Apply filters" }] });
  const finalCard = reduceSkydiveEvent(live, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    failure_kind: "assertion_failed",
    stages: [{ stage_index: 1, status: "max_steps" }],
  });
  assert.equal(finalCard.failureKind, "max_steps");
  const runResult: SkydiveRunResult = {
    ok: false,
    runId: "run-live",
    status: "failed",
    outcome: "fail",
    failureKind: "max_steps",
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 0,
    totalStages: 1,
    wallSec: 90,
    totalWallSec: 104,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-live",
    hasVideo: false,
    card: finalCard,
  };
  const ctx = makeCtx(runResult);
  const pushedCards: Array<{ runId?: string }> = [];
  (ctx as { onRunCard?: (callId: string, card: { runId?: string }) => void }).onRunCard = (_id, card) =>
    pushedCards.push(card);
  (ctx as { runSkydive: HostToolsContext["runSkydive"] }).runSkydive = async (_input, _signal, _progress, onCardUpdate) => {
    onCardUpdate?.(live);
    onCardUpdate?.(finalCard);
    return runResult;
  };
  const runTool = createHostTools(ctx).find((tool) => tool.name === "run_skydive_case")!;
  const updates: Array<Record<string, unknown>> = [];
  const reply = await runTool.execute("call-live", { prompt: "Check" }, undefined, (partial) => {
    updates.push(partial as Record<string, unknown>);
  });
  const liveDetails = updates
    .map((u) => u.details as Record<string, unknown> | undefined)
    .find((d) => d && d.runCard && (d.runCard as { status?: string }).status === "running");
  assert.ok(liveDetails, "expected a live tool_call_progress update carrying runCard");
  assert.equal((liveDetails.runCard as { runId?: string } | undefined)?.runId, "run-live");
  assert.ok(pushedCards.length >= 2);
  assert.equal(pushedCards.at(-1)?.runId, "run-live");
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.failureKind, "max_steps");
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages[0]?.status, "max_steps");
  const failedStages = parsed.failedStages as Array<Record<string, unknown>>;
  assert.equal(failedStages[0]?.stageIndex, 1);
});

test("run_skydive_case marks unaudited passing stages as executed_unverified", async () => {
  let card = createInitialRunCard({ runId: "run-unaudited", title: "Unaudited stage", runDirectoryPath: "/tmp/run-unaudited" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open app" }] });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  card = reduceSkydiveEvent(card, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 1, total_stages: 1 });
  const runResult: SkydiveRunResult = {
    ok: true,
    runId: "run-unaudited",
    status: "passed",
    outcome: "pass",
    failureKind: null,
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 1,
    totalStages: 1,
    wallSec: 3,
    totalWallSec: 5,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-unaudited",
    hasVideo: false,
    card,
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-unaudited", { prompt: "Open app" });
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  const stage = (parsed.stages as Array<Record<string, unknown>>)[0]!;
  assert.equal(stage.verificationState, "executed_unverified");
  assert.equal(parsed.failureKind, undefined);
  assert.equal(parsed.totalWallSec, 5);
});

test("run_skydive_case exposes local frame paths and honest retry facts while keeping runCard URLs", async () => {
  let card = createInitialRunCard({ runId: "run-parent", title: "Retry", runDirectoryPath: "/tmp/runs/run-parent" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Verify" }] });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "fail",
    audit: {
      verdict: "fail",
      ok: false,
      why: "retry failed",
      frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [{ point: "check", ok: false, observed: "bad", frame_path: "frames/kp_S01.jpg" }],
    },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    failure_kind: "assertion_failed",
    passed_stages: 0,
    total_stages: 1,
  });
  card.stages[0]!.evidenceFrame = "/api/v1/reports/run-parent/artifacts/frames/ckpt_S01_settled.jpg";
  card.crossStageLedger = [{ key: "order", value: "42", stageIndex: 1, framePath: "frames/ledger.jpg", source: "model" }];
  let retryCard = createInitialRunCard({
    runId: "run-retry",
    title: "Retry",
    runDirectoryPath: "/tmp/runs/run-parent/retries/run-retry",
  });
  retryCard = reduceSkydiveEvent(retryCard, {
    event_type: "run_plan",
    stages: [{ index: 1, action: "Retry verify" }, { index: 2, action: "Retry verify 2" }],
  });
  retryCard = reduceSkydiveEvent(retryCard, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "pass",
    audit: { verdict: "pass", ok: true, why: "ok", frame_paths: ["frames/retry_S01.jpg"] },
  });
  retryCard = reduceSkydiveEvent(retryCard, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "pass",
    audit: { verdict: "inconclusive", ok: false, why: "cannot verify", frame_paths: ["frames/retry_S02.jpg"] },
  });
  retryCard = reduceSkydiveEvent(retryCard, {
    event_type: "run_summary",
    ok: false,
    outcome: "inconclusive",
    passed_stages: 1,
    total_stages: 2,
  });
  retryCard.stages[1]!.evidenceFrame = "/api/v1/reports/run-retry/artifacts/frames/retry_S02.jpg";
  const runResult: SkydiveRunResult = {
    ok: false,
    runId: "run-parent",
    status: "failed",
    outcome: "fail",
    failureKind: "assertion_failed",
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 0,
    totalStages: 1,
    wallSec: 12,
    totalWallSec: 20,
    exitCode: 0,
    error: "Original parent error",
    runDirectoryPath: "/tmp/runs/run-parent",
    hasVideo: false,
    card,
    retry: {
      retryRunId: "run-retry",
      retryOutcome: "inconclusive",
      retryStatus: "inconclusive",
      retryFailureKind: null,
      retryStagesPassed: 1,
      retryTotalStages: 2,
      retryInconclusiveCount: 1,
      retryWallSec: 5.5,
      retryTotalWallSec: 8.5,
      retryError: null,
      retryRunDirectoryPath: "/tmp/runs/run-parent/retries/run-retry",
      retryStages: retryCard.stages,
    },
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-retry", { prompt: "Verify" });
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  assert.equal(summaryText.includes("/api/v1/reports/"), false);
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.runDirectoryPath, "/tmp/runs/run-parent");
  assert.equal(parsed.framesDir, "/tmp/runs/run-parent/frames");
  assert.equal(parsed.retryRunId, "run-retry");
  assert.equal(parsed.retryOutcome, "inconclusive");
  assert.equal(parsed.retryWallSec, 5.5);
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages[0]?.evidenceFrame, "/tmp/runs/run-parent/frames/ckpt_S01_settled.jpg");
  assert.equal((stages[0]?.frames as Record<string, string> | undefined)?.F1, "/tmp/runs/run-parent/frames/ckpt_S01_settled.jpg");
  assert.equal((stages[0]?.assertions as Array<Record<string, unknown>> | undefined)?.[0]?.framePath, "/tmp/runs/run-parent/frames/kp_S01.jpg");
  assert.equal((parsed.ledger as Array<Record<string, unknown>>)[0]?.framePath, "/tmp/runs/run-parent/frames/ledger.jpg");
  const retryStages = parsed.retryStages as Array<Record<string, unknown>>;
  assert.equal(retryStages.length, 2);
  assert.equal(retryStages[1]?.verificationState, "audited_inconclusive");
  assert.equal(retryStages[1]?.evidenceFrame, "/tmp/runs/run-parent/retries/run-retry/frames/retry_S02.jpg");
  const details = reply.details as Record<string, unknown>;
  assert.equal(details.retryOutcome, "inconclusive");
  const uiCard = details.runCard as { stages: Array<Record<string, unknown>> };
  assert.equal(uiCard.stages[0]?.evidenceFrame, "/api/v1/reports/run-parent/artifacts/frames/ckpt_S01_settled.jpg");
});

test("formatSkydiveResultSummary preserves local evidence paths and retry fields under budget trimming", () => {
  const text = formatSkydiveResultSummary({
    ok: false,
    runId: "run-trim-local",
    status: "failed",
    outcome: "fail",
    stagesPassed: 0,
    totalStages: 2,
    runDirectoryPath: "/tmp/runs/run-trim-local",
    framesDir: "/tmp/runs/run-trim-local/frames",
    retryRunId: "run-trim-retry",
    retryOutcome: "inconclusive",
    retryWallSec: 4.2,
    retryStages: [{
      stageIndex: 1,
      name: "Retry stage",
      status: "pass",
      verificationState: "executed_unverified",
      outcome: "executed_unverified",
      evidence: "E".repeat(900),
      evidenceFrame: "/tmp/runs/run-trim-local/retries/run-trim-retry/frames/ckpt_S01_settled.jpg",
    }],
    stages: [
      {
        stageIndex: 1,
        name: "Stage 1",
        status: "pass",
        outcome: "executed_unverified",
        verificationState: "executed_unverified",
        evidence: "E".repeat(1200),
        observed: "O".repeat(900),
        evidenceFrame: "/tmp/runs/run-trim-local/frames/ckpt_S01_settled.jpg",
        frames: { F1: "/tmp/runs/run-trim-local/frames/tick_001.jpg" },
      },
      {
        stageIndex: 2,
        name: "Stage 2",
        status: "fail",
        outcome: "fail",
        verificationState: "audited_fail",
        evidence: "F".repeat(1200),
        evidenceFrame: "/tmp/runs/run-trim-local/frames/ckpt_S02_settled.jpg",
      },
    ],
  }, { maxBytes: 4000 });
  assert.ok(Buffer.byteLength(text, "utf8") <= 4000);
  const parsed = JSON.parse(text.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.retryRunId, "run-trim-retry");
  assert.equal(parsed.retryOutcome, "inconclusive");
  assert.equal(parsed.retryWallSec, 4.2);
  assert.equal(parsed.framesDir, "/tmp/runs/run-trim-local/frames");
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.ok(stages.some((s) => s.evidenceFrame === "/tmp/runs/run-trim-local/frames/ckpt_S01_settled.jpg"));
  const retryStages = parsed.retryStages as Array<Record<string, unknown>>;
  assert.equal(retryStages[0]?.evidenceFrame, "/tmp/runs/run-trim-local/retries/run-trim-retry/frames/ckpt_S01_settled.jpg");
});

test("resolveToolWriteAction respects explicit writeAction and falls back to !readOnly", () => {
  assert.equal(resolveToolWriteAction({ readOnly: false, writeAction: false }), false);
  assert.equal(resolveToolWriteAction({ readOnly: true, writeAction: false }), false);
  assert.equal(resolveToolWriteAction({ readOnly: true, writeAction: true }), true);
  assert.equal(resolveToolWriteAction({ readOnly: false, writeAction: true }), true);
  assert.equal(resolveToolWriteAction({ readOnly: false }), true);
  assert.equal(resolveToolWriteAction({ readOnly: true }), false);
  assert.equal(resolveToolWriteAction(undefined), false);

  assert.equal(didToolWriteAction({ ok: true }), true);
  assert.equal(didToolWriteAction({ ok: false, outcomeUnknown: true }), true);
  assert.equal(didToolWriteAction({ ok: false }), false);
  assert.equal(didToolWriteAction(undefined), false);
  assert.equal(isOutcomeUnknownError({ outcomeUnknown: true }), true);
  assert.equal(isOutcomeUnknownError(new Error("validation failed")), false);
});

test("bridged OSP tools latch write actions only after actual execution", async () => {
  const responses = new Map<string, { ok: boolean; summary?: string; outcomeUnknown?: boolean } | Error>();
  const port = {
    callTool: async (_deviceId: unknown, _toolkitId: unknown, toolName: string) => {
      const outcome = responses.get(toolName);
      if (outcome instanceof Error) throw outcome;
      return outcome ?? { ok: true, summary: "ok" };
    },
  } as unknown as DeviceDriverPort;
  const latched: Array<string | undefined> = [];
  const tools = createBridgedOspPluginTools(
    [
      {
        toolkitId: "demo",
        tools: [
          { name: "navigate", description: "nav", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
          { name: "open_app", description: "open", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
          { name: "submit", description: "submit", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "explicit_write", description: "write", params: {}, timeoutMs: 1000, readOnly: true, idempotent: false, writeAction: true },
          { name: "rejected", description: "rejected", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "stale", description: "stale", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "timeout_unknown", description: "timeout", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
        ],
      },
    ],
    {
      deviceId: parseDeviceId("dev-1"),
      port,
      toolDispatcher: new ToolDispatcher(),
      getGeneration: () => 2 as GenerationId,
      onWriteActionLatched: (name) => latched.push(name),
    },
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  await byName.get("osp_demo_navigate")!.execute("c1", {});
  await byName.get("osp_demo_open_app")!.execute("c2", {});
  assert.deepEqual(latched, []);

  responses.set("rejected", { ok: false, summary: "invalid args" });
  await byName.get("osp_demo_rejected")!.execute("c3", {});
  assert.deepEqual(latched, []);

  responses.set("stale", Object.assign(new Error("stale generation"), { errorCode: "STALE_TARGET_GENERATION" }));
  await assert.rejects(() => byName.get("osp_demo_stale")!.execute("c4", {}), /stale generation/);
  assert.deepEqual(latched, []);

  await byName.get("osp_demo_submit")!.execute("c5", {});
  await byName.get("osp_demo_explicit_write")!.execute("c6", {});
  assert.deepEqual(latched, ["submit", "explicit_write"]);

  responses.set("timeout_unknown", Object.assign(new Error("timed out"), { outcomeUnknown: true }));
  await assert.rejects(() => byName.get("osp_demo_timeout_unknown")!.execute("c7", {}), /timed out/);
  assert.deepEqual(latched, ["submit", "explicit_write", "timeout_unknown"]);
});

test("dispatchDeviceTool follows writeAction metadata and skips pre-dispatch latching", async () => {
  const toolkit: ToolkitSpec = {
    toolkitId: "browser",
    tools: [
      { name: "navigate", description: "nav", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
      { name: "tap", description: "tap", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "read_dom", description: "read", params: {}, timeoutMs: 1000, readOnly: true, idempotent: true },
    ],
  };
  let tapResponse: { ok: boolean; summary?: string } = { ok: false, summary: "rejected" };
  const port = {
    pluginId: parsePluginId("chrome-cdp"),
    listTools: async () => [toolkit],
    callTool: async (_deviceId: unknown, _toolkitId: unknown, toolName: string) =>
      toolName === "tap" ? tapResponse : { ok: true, summary: "ok" },
  } as unknown as DeviceDriverPort;
  const latched: Array<string | undefined> = [];
  const ctx = {
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    port,
    toolDispatcher: new ToolDispatcher(),
    onWriteActionLatched: (name?: string) => latched.push(name),
  } as unknown as HostToolsContext;

  await dispatchDeviceTool(ctx, ["navigate"], {});
  await dispatchDeviceTool(ctx, ["read_dom"], {});
  assert.deepEqual(latched, []);

  await dispatchDeviceTool(ctx, ["tap"], {});
  assert.deepEqual(latched, []);

  tapResponse = { ok: true, summary: "tapped" };
  await dispatchDeviceTool(ctx, ["tap"], {});
  assert.deepEqual(latched, ["tap"]);
});

test("formatSkydiveResultSummary preserves full ledger, frames, and summaryJsonPath under trimming", () => {
  const stages = [1, 2, 3, 4].map((i) => ({
    stageIndex: i,
    name: `Stage ${i}`,
    status: "pass",
    outcome: "pass",
    verificationState: "audited_pass",
    evidence: `Evidence ${i} `.repeat(80),
    observed: `Observed fact ${i} `.repeat(40),
    finalReflection: `Reflection ${i} `.repeat(60),
    evidenceFrame: `/tmp/runs/run-cart/frames/ckpt_S0${i}_settled.jpg`,
    frames: Object.fromEntries(
      Array.from({ length: 16 }, (_, j) => [`F${j + 1}`, `/tmp/runs/run-cart/frames/tick_${i}_${j}.jpg`]),
    ),
    assertions: [{
      point: `Check ${i}`,
      ok: true,
      verdict: "pass",
      evidence: "Observed fact",
      observed: `Observed fact ${i} `.repeat(10),
      framePath: `/tmp/runs/run-cart/frames/ckpt_S0${i}_settled.jpg`,
    }],
  }));
  const ledger = Array.from({ length: 31 }, (_, i) => ({
    key: `item_${i}_name`,
    value: `Item ${i} price ${i}.99`,
    stageIndex: (i % 4) + 1,
    framePath: `/tmp/runs/run-cart/frames/ckpt_S0${(i % 4) + 1}_settled.jpg`,
  }));
  const text = formatSkydiveResultSummary({
    ok: true,
    runId: "run-cart",
    status: "passed",
    outcome: "pass",
    stagesPassed: 4,
    totalStages: 4,
    runDirectoryPath: "/tmp/runs/run-cart",
    framesDir: "/tmp/runs/run-cart/frames",
    summaryJsonPath: "/tmp/runs/run-cart/summary.json",
    stages,
    ledger,
  });
  assert.ok(Buffer.byteLength(text, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  const parsed = JSON.parse(text.split("\n")[1]!) as Record<string, unknown>;
  assert.equal((parsed.ledger as unknown[]).length, 31);
  assert.equal(parsed.summaryJsonPath, "/tmp/runs/run-cart/summary.json");
  assert.equal(parsed.framesDir, "/tmp/runs/run-cart/frames");
  assert.equal(parsed.observationsTrimmed, true);
  const parsedStages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(parsedStages.length, 4);
  assert.equal(parsedStages[3]?.outcome, "pass");
  assert.equal(parsedStages[3]?.evidenceFrame, "/tmp/runs/run-cart/frames/ckpt_S04_settled.jpg");
  assert.ok(String(parsedStages[3]?.observed).includes("Observed fact 4"));

  const huge = formatSkydiveResultSummary({
    ok: false,
    runId: "run-huge",
    status: "failed",
    outcome: "fail",
    runDirectoryPath: "/tmp/runs/run-huge",
    framesDir: "/tmp/runs/run-huge/frames",
    summaryJsonPath: "/tmp/runs/run-huge/summary.json",
    ledger: Array.from({ length: 80 }, (_, i) => ({ key: `row_${i}`, value: `value_${i}_${"x".repeat(120)}`, stageIndex: 1 })),
  }, { maxBytes: 2500 });
  assert.ok(Buffer.byteLength(huge, "utf8") <= 2500);
  const parsedHuge = JSON.parse(huge.split("\n")[1]!) as Record<string, unknown>;
  assert.ok((parsedHuge.ledger as unknown[]).length > 0);
  assert.equal(parsedHuge.observationsTrimmed, true);
  assert.equal(parsedHuge.summaryJsonPath, "/tmp/runs/run-huge/summary.json");
  assert.equal(parsedHuge.framesDir, "/tmp/runs/run-huge/frames");
});

test("run_skydive_case keeps summaryJsonPath and framesDir when observations are trimmed", async () => {
  const card = {
    ...createInitialRunCard({ runId: "run-trim-host", title: "Trim", runDirectoryPath: "/tmp/runs/run-trim-host" }),
    crossStageLedger: Array.from({ length: 80 }, (_, i) => ({
      key: `row_${i}`,
      value: `value_${i}_${"y".repeat(120)}`,
      stageIndex: 1,
      source: "model",
    })),
  } as SkydiveRunCardState;
  const runResult: SkydiveRunResult = {
    ok: true,
    runId: "run-trim-host",
    status: "passed",
    outcome: "pass",
    failureKind: null,
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 1,
    totalStages: 1,
    wallSec: 5,
    totalWallSec: 5,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/runs/run-trim-host",
    hasVideo: false,
    card,
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-trim-host", { prompt: "Check" });
  const text = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  const parsed = JSON.parse(text.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.summaryJsonPath, "/tmp/runs/run-trim-host/summary.json");
  assert.equal(parsed.framesDir, "/tmp/runs/run-trim-host/frames");
  assert.equal(parsed.observationsTrimmed, true);
  assert.ok((parsed.ledger as unknown[]).length > 0);
  assert.equal((reply.details as Record<string, unknown>).summaryJsonPath, "/tmp/runs/run-trim-host/summary.json");
});

test("run_skydive_case refuses to start when remaining task budget is below minimum viable", async () => {
  let invoked = false;
  const ctx = makeCtx({} as SkydiveRunResult);
  (ctx as { getTaskDeadlineMs?: () => number | null }).getTaskDeadlineMs = () => Date.now() + 10_000;
  (ctx as { runSkydive: HostToolsContext["runSkydive"] }).runSkydive = async () => {
    invoked = true;
    throw new Error("runSkydive must not be invoked");
  };
  const runTool = createHostTools(ctx).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-budget-refuse", { prompt: "Check", maxWallSec: 600 });
  assert.equal(invoked, false);
  const text = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.equal(parsed.ok, false);
  assert.equal(parsed.outcome, "inconclusive");
  assert.equal(parsed.errorCode, "INSUFFICIENT_TASK_BUDGET");
  assert.equal(parsed.minRequiredSec, 35);
  assert.ok(typeof parsed.taskRemainingSec === "number" && parsed.taskRemainingSec > 0 && parsed.taskRemainingSec <= 10.5);
  assert.ok(String(parsed.message).includes("Insufficient remaining task budget"));
  assert.equal((reply.details as Record<string, unknown>).errorCode, "INSUFFICIENT_TASK_BUDGET");
});

test("formatSkydiveResultSummary does not mark lossless ledger dedup as budget-trimmed", () => {
  const text = formatSkydiveResultSummary({
    ok: true,
    runId: "run-dedup-only",
    status: "passed",
    outcome: "pass",
    stagesPassed: 1,
    totalStages: 1,
    runDirectoryPath: "/tmp/runs/run-dedup-only",
    ledger: [
      { key: "cart_total", value: "¥5999", stageIndex: 1, verified: false },
      { key: "S1 cart_total", value: "¥5999", stageIndex: 1, verified: true, framePath: "/tmp/runs/run-dedup-only/frames/f1.jpg" },
      { key: "badge_count", value: "12", stageIndex: 1, verified: true },
    ],
  });
  const lines = text.split("\n");
  const parsed = JSON.parse(lines[1]!) as Record<string, unknown>;
  assert.equal(parsed.observationsTrimmed, undefined);
  assert.equal(lines[2], SKYDIVE_SUMMARY_NOTE);
  assert.equal((parsed.ledger as Array<Record<string, unknown>>).length, 2);
  assert.equal((parsed.ledger as Array<Record<string, unknown>>)[0]?.verified, true);
});

test("run_skydive_case surfaces capped local frames for unaudited/cancelled stages and aligns stagesPassed", async () => {
  let card = createInitialRunCard({ runId: "run-b1-b6", title: "JD-21", runDirectoryPath: "/tmp/runs/run-b1-b6" });
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Open shop" },
      { index: 2, action: "Filter" },
      { index: 3, action: "Count" },
    ],
  });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "fail",
    audit: { verdict: "inconclusive", ok: false, why: "wall-budget timeout", frame_paths: [] },
  });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 3, status: "pass" });
  Object.assign(card.stages[0]!, {
    framePaths: [],
    tickFrames: Array.from({ length: 6 }, (_, i) => `frames/tick_00${i + 1}.jpg`),
  });
  Object.assign(card.stages[1]!, {
    framePaths: [],
    frames: { a: "/api/v1/reports/run-b1-b6/artifacts/frames/s2_1.jpg", b: "frames/s2_2.jpg" },
  });
  card.ticks = [
    { id: "S3.T1", tick: 1, stage: 3, mode: "s1", verb: "wait", actionSummary: "wait", durationMs: 10, isSkip: false, frameRelativePath: "frames/s3_1.jpg" },
    { id: "S3.T2", tick: 2, stage: 3, mode: "s1", verb: "done", actionSummary: "done", durationMs: 10, isSkip: true, frameRelativePath: "frames/s3_2.jpg" },
  ];
  const runResult: SkydiveRunResult = {
    ok: false,
    runId: "run-b1-b6",
    status: "inconclusive",
    outcome: "inconclusive",
    failureKind: null,
    inconclusiveCount: 1,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 2,
    totalStages: 3,
    wallSec: 50,
    totalWallSec: 60,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/runs/run-b1-b6",
    hasVideo: false,
    card,
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-b1-b6", { prompt: "Count" });
  const text = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  assert.match(text.split("\n")[0] ?? "", /stages=2\/3/);
  const parsed = JSON.parse(text.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.stagesPassed, 2);
  assert.equal(parsed.verifiedStages, 0);
  assert.equal(parsed.executedUnverifiedStages, 2);
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.deepEqual(stages[0]?.frames, {
    F1: "/tmp/runs/run-b1-b6/frames/tick_001.jpg",
    F2: "/tmp/runs/run-b1-b6/frames/tick_003.jpg",
    F3: "/tmp/runs/run-b1-b6/frames/tick_004.jpg",
    F4: "/tmp/runs/run-b1-b6/frames/tick_006.jpg",
  });
  assert.deepEqual(stages[1]?.frames, {
    F1: "/tmp/runs/run-b1-b6/frames/s2_1.jpg",
    F2: "/tmp/runs/run-b1-b6/frames/s2_2.jpg",
  });
  assert.deepEqual(stages[2]?.frames, {
    F1: "/tmp/runs/run-b1-b6/frames/s3_1.jpg",
    F2: "/tmp/runs/run-b1-b6/frames/s3_2.jpg",
  });
});

test("host-tools enforce INVALID_ARGS, toolkit filtering, declared spec metadata, isError, dispatcher routing, and writeActionFrames", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-wf-"));
  try {
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({
      has_write_action: true, attempted_write_tools: ["submit"],
      stages: [{ stage_index: 1, actions: [{ pre_frame_rel: "frames/pre.jpg", post_frame_rel: "frames/post.jpg" }] }],
    }));
    const card = createInitialRunCard({ runId: "run-wf", title: "Write", runDirectoryPath: runDir });
    const ctx = makeCtx({ ok: true, runId: "run-wf", status: "passed", outcome: "pass", failureKind: null, inconclusiveCount: 0, hasWriteAction: true, attemptedWriteTools: ["submit"], stagesPassed: 1, totalStages: 1, wallSec: 1, totalWallSec: 1, exitCode: 0, error: null, runDirectoryPath: runDir, hasVideo: false, card: { ...card, hasWriteAction: true, stages: [{ index: 1, mode: "s1", act: "Submit", execDone: true, stageStatus: "pass", errorText: null }] } });
    const dispatched: string[] = [];
    const disp = new ToolDispatcher();
    const orig = disp.dispatch.bind(disp);
    disp.dispatch = (opts) => { dispatched.push(`${opts.toolName}:${Boolean(opts.onProgress)}`); return orig(opts); };
    const tk: ToolkitSpec = { toolkitId: "custom-tk", tools: [{ name: "list_tabs", description: "tabs", params: {}, timeoutMs: 7777, readOnly: false, idempotent: false }] };
    const androidTools = createHostTools({ ...ctx, platform: "android", pluginId: parsePluginId("usb-android"), toolkits: [], toolDispatcher: disp });
    const androidEnum = (androidTools.find((t) => t.name === "device_control")!.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum;
    assert.equal(androidEnum.includes("reconnect"), false);
    assert.equal(androidEnum.includes("list_tabs"), false);

    const runTool = createHostTools(ctx).find((t) => t.name === "run_skydive_case")!;
    const bad = await runTool.execute("c-bad", { prompt: "x", viewport: "100x100" });
    assert.equal(bad.isError, true);
    assert.equal(bad.details.errorCode, "INVALID_ARGS");
    assert.ok(Array.isArray(bad.details.issues) && bad.details.issues.length > 0);
    const wf = await runTool.execute("c-wf", { prompt: "Submit" });
    assert.equal(wf.details.verificationState, "executed_unverified");
    assert.deepEqual(wf.details.writeActionFrames, [{ preFrame: path.join(runDir, "frames/pre.jpg"), postFrame: path.join(runDir, "frames/post.jpg") }]);

    const ctrlCtx = { ...ctx, toolkits: [tk], toolDispatcher: disp, port: { listDevices: async () => [], listTools: async () => [tk], callTool: async () => ({ ok: false, summary: "denied", error: "DENIED", fatal: false }) } as unknown as DeviceDriverPort };
    const ctrl = createHostTools(ctrlCtx).find((t) => t.name === "device_control")!;
    const ctrlRes = await ctrl.execute("c-ctrl", { action: "list_tabs" });
    assert.equal(ctrlRes.isError, true);
    assert.equal(ctrlRes.details.toolkitId, "custom-tk");
    assert.equal(ctrlRes.details.readOnly, false);
    assert.equal(ctrlRes.details.idempotent, false);
    assert.equal(ctrlRes.details.timeoutMs, 7777);

    const bridged = createBridgedOspPluginTools([tk], { deviceId: ctx.deviceId, port: ctrlCtx.port, toolDispatcher: disp })[0]!;
    await bridged.execute("c-b", {}, undefined, () => {});
    assert.ok(dispatched.includes("list_tabs:true"));
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("execObservation plumbing and 0/0-parent retry promotion preserve executed_unverified and retry headline", async () => {
  const [{ mkdtemp, rm, writeFile }, os, path, loader] = await Promise.all([
    import("node:fs/promises"), import("node:os"), import("node:path"), import("../src/skydive/run-card-loader.ts"),
  ]);
  const parentCard = { ...createInitialRunCard({ runId: "p0", title: "Retry 0/0", runDirectoryPath: "/tmp/runs/p0" }), status: "interrupted" as const, outcome: "fail" as const };
  let retryCard = reduceSkydiveEvent(createInitialRunCard({ runId: "r2", title: "Retry 0/0", runDirectoryPath: "/tmp/runs/p0/retries/r2" }), {
    event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Filter" }, { index: 3, action: "Check" }, { index: 4, action: "Submit" }],
  });
  retryCard = reduceSkydiveEvent(retryCard, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true, frame_paths: ["frames/s1.jpg"], meta: { observed: "opened" } } });
  retryCard = reduceSkydiveEvent(retryCard, { event_type: "stage_outcome", stage_index: 2, status: "pass", exec_observation: "Filter applied; 2 rows shown", frame_paths: ["frames/s2.jpg"] });
  assert.deepEqual([retryCard.stages[1]?.execObservation, retryCard.stages[1]?.auditObserved, retryCard.stages[1]?.verificationState], ["Filter applied; 2 rows shown", null, "executed_unverified"]);
  const runTool = createHostTools(makeCtx({
    ok: false, runId: "p0", status: "interrupted", outcome: "fail", failureKind: "timeout", inconclusiveCount: 0, hasWriteAction: false, attemptedWriteTools: [], stagesPassed: 0, totalStages: 0, wallSec: 45.9, totalWallSec: 46.5, exitCode: 0, error: "Splitter timeout", runDirectoryPath: "/tmp/runs/p0", hasVideo: false, card: parentCard,
    retry: { retryRunId: "r2", retryOutcome: "fail", retryStatus: "failed", retryFailureKind: "assertion_failed", retryStagesPassed: 2, retryTotalStages: 4, retryInconclusiveCount: 0, retryWallSec: 78.9, retryTotalWallSec: 82.1, retryError: "Stage 3 mismatch", retryRunDirectoryPath: "/tmp/runs/p0/retries/r2", retryStages: retryCard.stages },
  })).find((t) => t.name === "run_skydive_case")!;
  const reply = await runTool.execute("c-r0", { prompt: "Retry" });
  const [headline, bodyJson] = (reply.content[0]?.type === "text" ? reply.content[0].text : "").split("\n");
  assert.equal(headline, "Skydive retry r2 (parent p0): failed (outcome=fail, stages=2/4, verified=1, unverified=1, wallSec=78.9s)");
  const parsed = JSON.parse(bodyJson!) as Record<string, unknown>;
  assert.deepEqual([parsed.runId, parsed.parentRunId, parsed.retryRunId, parsed.status, parsed.stagesPassed, parsed.totalStages, parsed.wallSec], ["p0", "p0", "r2", "failed", 2, 4, 78.9]);
  assert.deepEqual([parsed.runDirectoryPath, parsed.summaryJsonPath, parsed.framesDir, parsed.retrySummaryJsonPath], ["/tmp/runs/p0/retries/r2", "/tmp/runs/p0/retries/r2/summary.json", "/tmp/runs/p0/retries/r2/frames", "/tmp/runs/p0/retries/r2/summary.json"]);
  const st2 = (parsed.stages as Array<Record<string, unknown>>)[1]!;
  assert.deepEqual([st2.verificationState, st2.outcome, st2.execObservation, (st2.frames as Record<string, string>).F1], ["executed_unverified", "executed_unverified", "Filter applied; 2 rows shown", "/tmp/runs/p0/retries/r2/frames/s2.jpg"]);
  assert.deepEqual([(reply.details.runCard as { runId: string; totalStages: number }).runId, (reply.details.runCard as { totalStages: number }).totalStages], ["p0", 0]);
  assert.ok(formatSkydiveResultSummary({ ...parsed, stages: [{ ...st2, evidence: "E".repeat(2500), execObservation: "Exec fact kept" }] }, { maxBytes: 1800 }).includes("Exec fact kept"));
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-execobs-"));
  try {
    await writeFile(path.join(dir, "summary.json"), JSON.stringify({ run_id: "r-obs", outcome: "pass", stages: [{ stage_index: 1, goal: "Check", status: "pass", exec_observation: "Saw badge 7" }] }));
    const loaded = await loader.loadRunCardFromDirectory(dir);
    assert.deepEqual([loaded?.stages[0]?.execObservation, loaded?.stages[0]?.verificationState], ["Saw badge 7", "executed_unverified"]);
    assert.equal(loader.mergeCanonicalRunCardInto(createInitialRunCard({ runId: "r-obs", title: "T", runDirectoryPath: dir }), loaded!).stages[0]?.execObservation, "Saw badge 7");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
