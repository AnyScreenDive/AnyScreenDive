import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OspPluginError, parseDeviceId, parsePluginId, type GenerationId, type ToolkitSpec } from "@anyscreendive/protocol";
import { dispatchDeviceTool } from "../src/pi/device-host-tools.ts";
import { createBridgedOspPluginTools, createHostTools, RunSkydiveCaseParamsSchema, type HostToolsContext } from "../src/pi/host-tools.ts";
import { loadPiRuntime } from "../src/pi/pi-chunk.ts";
import { buildSystemPrompt } from "../src/pi/prompt.ts";
import { createAskUserRuntimeState } from "../src/pi/pure-ask-user.ts";
import { formatBridgedToolResultContent, formatSkydiveResultSummary, MAX_SKYDIVE_SUMMARY_BYTES, serializedTextBlockBytes, SKYDIVE_SUMMARY_NOTE } from "../src/pi/pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "../src/pi/pure-write-action.ts";
import { createInitializedPiSession } from "../src/pi/session-runtime-builder.ts";
import { ToolDispatcher } from "../src/plugins/tool-dispatcher.ts";
import { PluginTimeoutError, type DeviceDriverPort } from "../src/plugins/types.ts";
import {
  createInitialPiSummaryReserveState,
  createPiSummaryReserveRuntime,
  evaluatePiSummaryReserveToolCall,
  reducePiSummaryReserveLatch,
  shouldEnterPiSummaryWrapUp,
} from "../src/skydive/budget.ts";
import { createInitialRunCard, reduceSkydiveEvent, type SkydiveRunCardState } from "../src/skydive/live-reducer.ts";
import type { SkydiveRunResult } from "../src/skydive/runner.ts";

const makeRunResult = (card: SkydiveRunCardState, patch: Partial<SkydiveRunResult> = {}): SkydiveRunResult => ({
  ok: card.status === "passed", runId: card.runId, status: card.status, outcome: card.outcome ?? "fail",
  failureKind: card.failureKind ?? null, inconclusiveCount: 0, hasWriteAction: card.hasWriteAction,
  attemptedWriteTools: [...(card.attemptedWriteTools ?? [])], stagesPassed: card.stagesPassed,
  totalStages: card.totalStages, wallSec: 5, totalWallSec: 6, exitCode: 0, error: card.errorText ?? null,
  runDirectoryPath: card.runDirectoryPath, hasVideo: false, card, ...patch,
});

const makeCtx = (runResult: SkydiveRunResult, patch: Record<string, unknown> = {}): HostToolsContext => ({
  sessionId: "sess-evidence", pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web",
  port: { listDevices: async () => [], listTools: async () => [] },
  toolDispatcher: new ToolDispatcher(), askUserState: createAskUserRuntimeState(),
  runSkydive: async () => runResult,
  getDefaultSkydiveConfig: () => ({ runsDir: "/tmp/runs", ospBaseUrl: "http://127.0.0.1:1", ospToken: "token", llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" }, repoRoot: "/tmp/repo", baseEnv: {} }),
  emitSurface: () => {}, ...patch,
} as unknown as HostToolsContext);

function makeEvidenceCard(): SkydiveRunCardState {
  let card = createInitialRunCard({ runId: "run-evidence", title: "Verify hotel page", runDirectoryPath: "/tmp/run-evidence" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open hotel page" }] });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome", stage_index: 1, status: "fail",
    audit: {
      verdict: "fail", ok: false, why: "Expected hotel title but screen shows home page", tier: 1,
      meta: { observed: "实际显示首页，未出现酒店预订标题" }, frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [{ point: "Hotel title visible", ok: false, verdict: "fail", observed: "实际显示首页", frame_path: "frames/ckpt_S01_settled.jpg" }],
      cross_stage_ledger: [{ key: "page_title", value: "酒店预订", stage_index: 1, frame_path: "frames/ckpt_S01_settled.jpg", source: "model", verified: false }],
    },
  });
  return reduceSkydiveEvent(card, { event_type: "run_summary", ok: false, outcome: "fail", wall_sec: 7.5, total_wall_sec: 16.2, failure_kind: "assertion_failed", attempted_write_tools: ["tap"], passed_stages: 0, total_stages: 1 });
}

test("run_skydive_case summary returns bounded evidence, default frameLimit=4, isError on ok:false, and run metadata", async () => {
  const runCardUpdates: unknown[] = [];
  const card = makeEvidenceCard();
  card.stages[0]!.framePaths = Array.from({ length: 12 }, (_, i) => `frames/tick_${i + 1}.jpg`);
  const runResult = makeRunResult(card, { ok: false, failureKind: "assertion_failed", attemptedWriteTools: ["tap"], wallSec: 7.5, totalWallSec: 16.2 });
  const ctx = makeCtx(runResult, { onRunCard: (callId: string, c: unknown) => runCardUpdates.push({ callId, c }) });
  const reply = await createHostTools(ctx).find((t) => t.name === "run_skydive_case")!.execute("call-evidence", { prompt: "Verify hotel page" });
  assert.equal(runCardUpdates.length, 1);
  assert.equal(reply.isError, true);
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  assert.ok(Buffer.byteLength(summaryText, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  assert.ok(serializedTextBlockBytes(summaryText) <= MAX_SKYDIVE_SUMMARY_BYTES + 64);
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  assert.deepEqual([parsed.summaryJsonPath, parsed.framesDir, parsed.failureKind, parsed.wallSec, parsed.totalWallSec], ["/tmp/run-evidence/summary.json", "/tmp/run-evidence/frames", "assertion_failed", 7.5, 16.2]);
  assert.deepEqual(parsed.attemptedWriteTools, ["tap"]);
  const stage = (parsed.stages as Array<Record<string, unknown>>)[0]!;
  assert.equal(stage.verificationState, "audited_fail");
  assert.ok(String(stage.observed).includes("实际显示首页"));
  assert.equal(Object.keys((stage.frames as Record<string, string>) ?? {}).length, 4);
  assert.equal((stage.assertions as Array<Record<string, unknown>>)[0]?.framePath, "/tmp/run-evidence/frames/ckpt_S01_settled.jpg");
  assert.equal((parsed.ledger as Array<Record<string, unknown>>)[0]?.verified, false);
  assert.deepEqual([(reply.details as Record<string, unknown>).failureKind, (reply.details as Record<string, unknown>).totalWallSec], ["assertion_failed", 16.2]);
});

test("run_skydive_case preserves superseded evidence, drops pending placeholders, and separates verified stages", async () => {
  let card = createInitialRunCard({ runId: "run-replan", title: "Replan", runDirectoryPath: "/tmp/run-replan" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Check count" }, { index: 2, action: "Check likes" }, { index: 3, action: "Summary" }] });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "skipped", audit: { verdict: "fail", ok: false, why: "count is 101 not 19", meta: { observed: "bottom shows 101 friends" }, frame_paths: ["frames/ckpt_S01_settled.jpg"], key_points_checked: [{ point: "count is 19", ok: false, observed: "101 friends" }] } });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 2, status: "pass", final_reflection: "final summary text" });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 4, status: "pass", audit: { verdict: "pass", ok: true, why: "14 likes", meta: { observed: "14 likes listed" }, frame_paths: ["frames/ckpt_S04_settled.jpg"], key_points_checked: [{ point: "likes 14", ok: true, observed: "14" }] } });
  card = reduceSkydiveEvent(card, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 3, total_stages: 3 });
  assert.equal(card.stages[0]?.isSuperseded, true);
  const reply = await createHostTools(makeCtx(makeRunResult(card, { wallSec: 10, totalWallSec: 12 }))).find((t) => t.name === "run_skydive_case")!.execute("call-replan", { prompt: "Verify" });
  const parsed = JSON.parse((reply.content[0]?.type === "text" ? reply.content[0].text : "").split("\n")[1]!) as Record<string, unknown>;
  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages.some((s) => s.stageIndex === 3 || s.status === "pending"), false);
  const [superseded, unverified] = [stages.find((s) => s.stageIndex === 1)!, stages.find((s) => s.stageIndex === 2)!];
  assert.deepEqual([superseded.superseded, superseded.outcome, superseded.evidenceFrame], [true, "fail", "/tmp/run-replan/frames/ckpt_S01_settled.jpg"]);
  assert.equal((superseded.assertions as Array<Record<string, unknown>>)[0]?.observed, "101 friends");
  assert.deepEqual([unverified.verificationState, unverified.outcome, unverified.finalReflection], ["executed_unverified", "executed_unverified", "final summary text"]);
  assert.deepEqual([parsed.stagesPassed, parsed.verifiedStages, parsed.executedUnverifiedStages], [1, 1, 1]);
  assert.equal((parsed.failedStages as Array<Record<string, unknown>>)[0]?.stageIndex, 1);
  assert.equal((parsed.reviewStages as Array<Record<string, unknown>>).some((s) => s.stageIndex === 1 && s.superseded === true), true);
});

test("formatSkydiveResultSummary trims redundant frames first, preserves body.error, keeps ledger/paths, and ignores lossless dedup", () => {
  // Frames trimmed BEFORE prose; body.error NEVER stripped even under heavy pressure.
  const heavyFrames = Object.fromEntries(Array.from({ length: 16 }, (_, j) => [`F${j + 1}`, `/tmp/runs/run-ab/frames/extra_${j}.jpg`]));
  const antiBlindText = formatSkydiveResultSummary({
    ok: false, runId: "run-ab", status: "failed", outcome: "fail", stagesPassed: 1, totalStages: 2,
    runDirectoryPath: "/tmp/runs/run-ab", error: "ROOT_CAUSE_TIMEOUT_DETAIL",
    stages: [{ stageIndex: 1, name: "Stage 1", status: "fail", outcome: "fail", verificationState: "audited_fail", observed: "Observed screen state preserved", evidenceFrame: "/tmp/runs/run-ab/frames/ckpt_S01_settled.jpg", frames: heavyFrames }],
  }, { maxBytes: 1200 });
  assert.ok(Buffer.byteLength(antiBlindText, "utf8") <= 1200);
  const antiBlind = JSON.parse(antiBlindText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(antiBlind.error, "ROOT_CAUSE_TIMEOUT_DETAIL");
  const abStage = (antiBlind.stages as Array<Record<string, unknown>>)[0]!;
  assert.equal(abStage.observed, "Observed screen state preserved");
  assert.ok(Object.keys((abStage.frames as Record<string, string>) ?? {}).length < 16);
  const tighterText = formatSkydiveResultSummary({
    ok: false, runId: "run-ab", status: "failed", outcome: "fail", stagesPassed: 1, totalStages: 2,
    runDirectoryPath: "/tmp/runs/run-ab", error: "ROOT_CAUSE_TIMEOUT_DETAIL",
    stages: [{ stageIndex: 1, name: "Stage 1", status: "fail", outcome: "fail", verificationState: "audited_fail", observed: "Observed screen state preserved", evidenceFrame: "/tmp/runs/run-ab/frames/ckpt_S01_settled.jpg", frames: heavyFrames }],
  }, { maxBytes: 780 });
  const tighter = JSON.parse(tighterText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(tighter.error, "ROOT_CAUSE_TIMEOUT_DETAIL");
  assert.equal((tighter.stages as Array<Record<string, unknown>>)[0]?.observed, "Observed screen state preserved");
  assert.equal((tighter.stages as Array<Record<string, unknown>>)[0]?.frames, undefined);

  // Preserves core stage fields over duplicate ledger entries with honest note.
  const stages = [1, 2].map((i) => ({
    stageIndex: i, name: `Stage ${i}`, status: "pass", outcome: "pass", verificationState: "audited_pass",
    evidence: "E".repeat(1200), observed: `Observed fact ${i}`, evidenceFrame: `frames/ckpt_S0${i}_settled.jpg`,
    frames: { F1: `frames/tick_0${i}.jpg` },
    assertions: [{ point: "Check", ok: true, verdict: "pass", evidence: "A".repeat(1000), observed: `Assertion observed ${i}` }],
  }));
  const dupLedger = Array.from({ length: 8 }, (_, i) => [{ key: `metric_${i}`, value: `value_${i}`, stageIndex: 1 }, { key: `Orders metric_${i}`, value: `value_${i}`, stageIndex: 2 }]).flat();
  const trimText = formatSkydiveResultSummary({ ok: true, runId: "run-trim", status: "passed", outcome: "pass", stagesPassed: 2, totalStages: 2, runDirectoryPath: "/tmp/run-trim", stages, ledger: dupLedger }, { maxBytes: 4000 });
  assert.match(trimText.split("\n")[2] ?? "", /Budget-trimmed summary/);
  const trimParsed = JSON.parse(trimText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal((trimParsed.stages as Array<Record<string, unknown>>)[0]?.observed, "Observed fact 1");
  assert.equal((trimParsed.ledger as unknown[]).length, 8);

  // Full 31-entry ledger & huge ledger fallback preserve summaryJsonPath/framesDir.
  const cartText = formatSkydiveResultSummary({
    ok: true, runId: "run-cart", status: "passed", outcome: "pass", stagesPassed: 4, totalStages: 4,
    runDirectoryPath: "/tmp/runs/run-cart", framesDir: "/tmp/runs/run-cart/frames", summaryJsonPath: "/tmp/runs/run-cart/summary.json",
    stages: [1, 2, 3, 4].map((i) => ({ stageIndex: i, name: `S${i}`, status: "pass", outcome: "pass", verificationState: "audited_pass", evidence: `Ev ${i} `.repeat(80), observed: `Obs ${i} `.repeat(40), finalReflection: `Ref ${i} `.repeat(60), evidenceFrame: `/tmp/runs/run-cart/frames/ckpt_S0${i}_settled.jpg`, frames: heavyFrames })),
    ledger: Array.from({ length: 31 }, (_, i) => ({ key: `item_${i}_name`, value: `Item ${i} price ${i}.99`, stageIndex: (i % 4) + 1, framePath: `/tmp/runs/run-cart/frames/ckpt_S0${(i % 4) + 1}_settled.jpg` })),
  });
  const cart = JSON.parse(cartText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal((cart.ledger as unknown[]).length, 31);
  assert.deepEqual([cart.summaryJsonPath, cart.framesDir, cart.observationsTrimmed], ["/tmp/runs/run-cart/summary.json", "/tmp/runs/run-cart/frames", true]);

  const huge = formatSkydiveResultSummary({ ok: false, runId: "run-huge", status: "failed", outcome: "fail", error: "FATAL_ERR", runDirectoryPath: "/tmp/runs/run-huge", ledger: Array.from({ length: 80 }, (_, i) => ({ key: `row_${i}`, value: `v_${i}_${"x".repeat(120)}`, stageIndex: 1 })) }, { maxBytes: 2500 });
  const parsedHuge = JSON.parse(huge.split("\n")[1]!) as Record<string, unknown>;
  assert.ok((parsedHuge.ledger as unknown[]).length > 0 && parsedHuge.error === "FATAL_ERR" && parsedHuge.observationsTrimmed === true);

  // Lossless dedup does not flag budget trimming.
  const dedup = formatSkydiveResultSummary({ ok: true, runId: "run-dedup", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1, runDirectoryPath: "/tmp/runs/d", ledger: [{ key: "cart_total", value: "¥5999", stageIndex: 1, verified: false }, { key: "S1 cart_total", value: "¥5999", stageIndex: 1, verified: true, framePath: "/tmp/runs/d/frames/f1.jpg" }, { key: "badge_count", value: "12", stageIndex: 1, verified: true }] }).split("\n");
  assert.equal(dedup[2], SKYDIVE_SUMMARY_NOTE);
  assert.equal(JSON.parse(dedup[1]!).observationsTrimmed, undefined);
  assert.equal((JSON.parse(dedup[1]!).ledger as Array<Record<string, unknown>>).length, 2);

  // Retry paths preserved under trimming.
  const retryTrim = JSON.parse(formatSkydiveResultSummary({
    ok: false, runId: "run-tl", status: "failed", outcome: "fail", stagesPassed: 0, totalStages: 2, runDirectoryPath: "/tmp/runs/run-tl",
    retryRunId: "run-tr", retryOutcome: "inconclusive", retryWallSec: 4.2,
    retryStages: [{ stageIndex: 1, name: "R", status: "pass", verificationState: "executed_unverified", outcome: "executed_unverified", evidence: "E".repeat(900), evidenceFrame: "/tmp/runs/run-tl/retries/run-tr/frames/s1.jpg" }],
    stages: [{ stageIndex: 1, name: "S1", status: "pass", outcome: "executed_unverified", verificationState: "executed_unverified", evidence: "E".repeat(1200), observed: "O".repeat(900), evidenceFrame: "/tmp/runs/run-tl/frames/s1.jpg", frames: { F1: "/tmp/runs/run-tl/frames/t1.jpg" } }],
  }, { maxBytes: 4000 }).split("\n")[1]!) as Record<string, unknown>;
  assert.deepEqual([retryTrim.retryRunId, retryTrim.retryOutcome, retryTrim.retryWallSec], ["run-tr", "inconclusive", 4.2]);
  assert.equal((retryTrim.retryStages as Array<Record<string, unknown>>)[0]?.evidenceFrame, "/tmp/runs/run-tl/retries/run-tr/frames/s1.jpg");
});

test("run_skydive_case clamps Pi budget, reserves summary time for >=120s, and refuses INSUFFICIENT_TASK_BUDGET with isError:true", async () => {
  const card = createInitialRunCard({ runId: "run-budget", title: "Budget", runDirectoryPath: "/tmp/run-budget" });
  let captured: Record<string, unknown> = {};
  let deadline = Date.now() + 60_000;
  let taskTimeoutSec: number | null = 60;
  const ctx = makeCtx(makeRunResult(card, { ok: true, status: "passed", outcome: "pass" }), {
    getTaskDeadlineMs: () => deadline,
    getTaskTimeoutSec: () => taskTimeoutSec,
    runSkydive: async (input: Record<string, unknown>) => { captured = input; return makeRunResult(card, { ok: true, status: "passed", outcome: "pass" }); },
  });
  const runTool = createHostTools(ctx).find((t) => t.name === "run_skydive_case")!;
  await runTool.execute("c1", { prompt: "Check", maxWallSec: 600 });
  assert.ok((captured.maxWallSec as number) <= 45 && (captured.maxWallSec as number) >= 40);
  assert.equal(captured.piOrchestrated, true);
  await runTool.execute("c2", { prompt: "Check", maxWallSec: 20 });
  assert.equal(captured.maxWallSec, 20);

  // 180s Pi-orchestrated task reserves 45s for final summary turn.
  deadline = Date.now() + 180_000;
  taskTimeoutSec = 180;
  await runTool.execute("c3", { prompt: "Check", maxWallSec: 600 });
  assert.ok((captured.maxWallSec as number) <= 135 && (captured.maxWallSec as number) >= 132);

  // Insufficient budget returns isError:true and skips runSkydive.
  let invoked = false;
  const refuseCtx = makeCtx(makeRunResult(card), {
    getTaskDeadlineMs: () => Date.now() + 10_000,
    runSkydive: async () => { invoked = true; throw new Error("must not run"); },
  });
  const refused = await createHostTools(refuseCtx).find((t) => t.name === "run_skydive_case")!.execute("c4", { prompt: "Check", maxWallSec: 600 });
  assert.equal(invoked, false);
  assert.equal(refused.isError, true);
  const parsed = JSON.parse(refused.content[0]?.type === "text" ? refused.content[0].text : "{}") as Record<string, unknown>;
  assert.deepEqual([parsed.ok, parsed.outcome, parsed.errorCode, parsed.minRequiredSec], [false, "inconclusive", "INSUFFICIENT_TASK_BUDGET", 35]);

  // validateHostToolCall guard rejection also sets isError:true.
  const guarded = await createHostTools(refuseCtx, undefined, { validateHostToolCall: () => ({ ok: false, code: "BLOCKED", error: "denied" }) }).find((t) => t.name === "run_skydive_case")!.execute("c5", { prompt: "Check" });
  assert.equal(guarded.isError, true);
  assert.equal(guarded.details.errorCode, "BLOCKED");
});

test("run_skydive_case relays live runCard, handles max_steps, unaudited stages, retry local paths, and capped fallback frames", async () => {
  let live = reduceSkydiveEvent(createInitialRunCard({ runId: "run-live", title: "Live", runDirectoryPath: "/tmp/run-live" }), { event_type: "run_plan", stages: [{ index: 1, action: "Apply filters" }] });
  const finalCard = reduceSkydiveEvent(live, { event_type: "run_summary", ok: false, outcome: "fail", failure_kind: "assertion_failed", stages: [{ stage_index: 1, status: "max_steps" }] });
  assert.equal(finalCard.failureKind, "max_steps");
  const pushedCards: Array<{ runId?: string }> = [];
  const updates: Array<Record<string, unknown>> = [];
  const liveCtx = makeCtx(makeRunResult(finalCard), {
    onRunCard: (_id: string, c: { runId?: string }) => pushedCards.push(c),
    runSkydive: async (_i: unknown, _s: unknown, _p: unknown, onCardUpdate: (c: SkydiveRunCardState) => void) => {
      onCardUpdate(live); onCardUpdate(finalCard); return makeRunResult(finalCard, { failureKind: "max_steps" });
    },
  });
  const liveReply = await createHostTools(liveCtx).find((t) => t.name === "run_skydive_case")!.execute("call-live", { prompt: "Check" }, undefined, (u) => updates.push(u as Record<string, unknown>));
  assert.ok(updates.some((u) => ((u.details as Record<string, unknown> | undefined)?.runCard as { status?: string } | undefined)?.status === "running"));
  assert.ok(pushedCards.length >= 2);
  const liveParsed = JSON.parse((liveReply.content[0]?.type === "text" ? liveReply.content[0].text : "").split("\n")[1]!) as Record<string, unknown>;
  assert.equal(liveParsed.failureKind, "max_steps");

  // Unaudited passing stage + capped fallback frames.
  let unCard = reduceSkydiveEvent(createInitialRunCard({ runId: "run-b1-b6", title: "B1", runDirectoryPath: "/tmp/runs/run-b1-b6" }), { event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Filter" }, { index: 3, action: "Count" }] });
  unCard = reduceSkydiveEvent(unCard, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  unCard = reduceSkydiveEvent(unCard, { event_type: "stage_outcome", stage_index: 2, status: "fail", audit: { verdict: "inconclusive", ok: false, why: "timeout", frame_paths: [] } });
  unCard = reduceSkydiveEvent(unCard, { event_type: "stage_outcome", stage_index: 3, status: "pass" });
  Object.assign(unCard.stages[0]!, { framePaths: [], tickFrames: Array.from({ length: 6 }, (_, i) => `frames/tick_00${i + 1}.jpg`) });
  unCard.ticks = [{ id: "T1", tick: 1, stage: 3, mode: "s1", verb: "wait", actionSummary: "wait", durationMs: 10, isSkip: false, frameRelativePath: "frames/s3_1.jpg" }];
  const unReply = await createHostTools(makeCtx(makeRunResult(unCard, { ok: false, status: "inconclusive", outcome: "inconclusive", inconclusiveCount: 1, stagesPassed: 2, totalStages: 3 }))).find((t) => t.name === "run_skydive_case")!.execute("c-b", { prompt: "Count" });
  const unParsed = JSON.parse((unReply.content[0]?.type === "text" ? unReply.content[0].text : "").split("\n")[1]!) as Record<string, unknown>;
  assert.deepEqual([unParsed.stagesPassed, unParsed.verifiedStages, unParsed.executedUnverifiedStages], [2, 0, 2]);
  assert.deepEqual((unParsed.stages as Array<Record<string, unknown>>)[0]?.frames, { F1: "/tmp/runs/run-b1-b6/frames/tick_001.jpg", F2: "/tmp/runs/run-b1-b6/frames/tick_003.jpg", F3: "/tmp/runs/run-b1-b6/frames/tick_004.jpg", F4: "/tmp/runs/run-b1-b6/frames/tick_006.jpg" });

  // Retry exposes local paths while preserving UI URLs on runCard.
  let pCard = reduceSkydiveEvent(createInitialRunCard({ runId: "run-parent", title: "Retry", runDirectoryPath: "/tmp/runs/run-parent" }), { event_type: "run_plan", stages: [{ index: 1, action: "Verify" }] });
  pCard = reduceSkydiveEvent(pCard, { event_type: "stage_outcome", stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false, why: "bad", frame_paths: ["frames/s1.jpg"], key_points_checked: [{ point: "check", ok: false, observed: "bad", frame_path: "frames/kp.jpg" }] } });
  pCard.stages[0]!.evidenceFrame = "/api/v1/reports/run-parent/artifacts/frames/s1.jpg";
  let rCard = reduceSkydiveEvent(createInitialRunCard({ runId: "run-retry", title: "Retry", runDirectoryPath: "/tmp/runs/run-parent/retries/run-retry" }), { event_type: "run_plan", stages: [{ index: 1, action: "R1" }] });
  rCard = reduceSkydiveEvent(rCard, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: { verdict: "inconclusive", ok: false, why: "unclear", frame_paths: ["frames/r1.jpg"] } });
  const rReply = await createHostTools(makeCtx(makeRunResult(pCard, {
    ok: false, status: "failed", outcome: "fail",
    retry: { retryRunId: "run-retry", retryOutcome: "inconclusive", retryStatus: "inconclusive", retryFailureKind: null, retryStagesPassed: 0, retryTotalStages: 1, retryInconclusiveCount: 1, retryWallSec: 5.5, retryTotalWallSec: 8.5, retryError: null, retryRunDirectoryPath: "/tmp/runs/run-parent/retries/run-retry", retryStages: rCard.stages },
  }))).find((t) => t.name === "run_skydive_case")!.execute("c-r", { prompt: "Verify" });
  const rText = rReply.content[0]?.type === "text" ? rReply.content[0].text : "";
  assert.equal(rText.includes("/api/v1/reports/"), false);
  const rParsed = JSON.parse(rText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal((rParsed.retryStages as Array<Record<string, unknown>>)[0]?.verificationState, "audited_inconclusive");
  assert.equal((rReply.details.runCard as { stages: Array<Record<string, unknown>> }).stages[0]?.evidenceFrame, "/api/v1/reports/run-parent/artifacts/frames/s1.jpg");
});

test("writeAction metadata, bridged OSP tools, dispatchDeviceTool, and OspPluginError preservation", async () => {
  for (const [spec, expected] of [
    [{ readOnly: false, writeAction: false }, false], [{ readOnly: true, writeAction: false }, false],
    [{ readOnly: true, writeAction: true }, true], [{ readOnly: false, writeAction: true }, true],
    [{ readOnly: false }, true], [{ readOnly: true }, false], [undefined, false],
  ] as const) assert.equal(resolveToolWriteAction(spec), expected);
  assert.deepEqual([didToolWriteAction({ ok: true }), didToolWriteAction({ ok: false, outcomeUnknown: true }), didToolWriteAction({ ok: false }), isOutcomeUnknownError({ outcomeUnknown: true }), isOutcomeUnknownError(new Error("x"))], [true, true, false, true, false]);

  const responses = new Map<string, { ok: boolean; summary?: string; outcomeUnknown?: boolean } | Error>();
  const port = { callTool: async (_d: unknown, _tk: unknown, name: string) => { const r = responses.get(name); if (r instanceof Error) throw r; return r ?? { ok: true, summary: "ok" }; } } as unknown as DeviceDriverPort;
  const latched: Array<string | undefined> = [];
  const tools = createBridgedOspPluginTools([{
    toolkitId: "demo",
    tools: [
      { name: "navigate", description: "n", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
      { name: "submit", description: "s", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "explicit_write", description: "w", params: {}, timeoutMs: 1000, readOnly: true, idempotent: false, writeAction: true },
      { name: "rejected", description: "r", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "stale", description: "st", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "timeout_unknown", description: "t", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "osp_err", description: "o", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
    ],
  }], { deviceId: parseDeviceId("dev-1"), port, toolDispatcher: new ToolDispatcher(), getGeneration: () => 2 as GenerationId, onWriteActionLatched: (n) => latched.push(n) });
  const byName = new Map(tools.map((t) => [t.name, t]));
  await byName.get("osp_demo_navigate")!.execute("c1", {});
  responses.set("rejected", { ok: false, summary: "invalid args" });
  assert.equal((await byName.get("osp_demo_rejected")!.execute("c2", {})).isError, true);
  responses.set("stale", Object.assign(new Error("stale generation"), { errorCode: "STALE_TARGET_GENERATION" }));
  await assert.rejects(() => byName.get("osp_demo_stale")!.execute("c3", {}), /stale generation/);
  assert.deepEqual(latched, []);
  await byName.get("osp_demo_submit")!.execute("c4", {});
  await byName.get("osp_demo_explicit_write")!.execute("c5", {});
  responses.set("timeout_unknown", Object.assign(new Error("timed out"), { outcomeUnknown: true }));
  await assert.rejects(() => byName.get("osp_demo_timeout_unknown")!.execute("c6", {}), /timed out/);
  responses.set("osp_err", new PluginTimeoutError("TOOL_TIMEOUT", "plugin timed out after 5s " + "x".repeat(5000)));
  const ospReply = await byName.get("osp_demo_osp_err")!.execute("c7", {});
  assert.equal(ospReply.isError, true);
  assert.equal(ospReply.details.errorCode, "TOOL_TIMEOUT");
  assert.equal(ospReply.details.outcomeUnknown, true);
  assert.match(ospReply.content[0]?.type === "text" ? ospReply.content[0].text : "", /^\[errorCode=TOOL_TIMEOUT outcomeUnknown=true\]/);
  assert.deepEqual(latched, ["submit", "explicit_write", "timeout_unknown", "osp_err"]);

  // device_screenshot catches OspPluginError cleanly too.
  const shotErrCtx = makeCtx(makeRunResult(createInitialRunCard({ runId: "r", title: "r", runDirectoryPath: "/tmp/r" })), {
    port: { listDevices: async () => [], listTools: async () => [], screenshot: async () => { throw new OspPluginError({ status: 503, errorCode: "OFFLINE", message: "device gone", outcomeUnknown: false }); } },
  });
  const shotReply = await createHostTools(shotErrCtx).find((t) => t.name === "device_screenshot")!.execute("cs", {});
  assert.equal(shotReply.isError, true);
  assert.match(shotReply.content[0]?.type === "text" ? shotReply.content[0].text : "", /^\[errorCode=OFFLINE outcomeUnknown=false\] device gone$/);

  // dispatchDeviceTool latches only on ok/outcomeUnknown.
  const tk: ToolkitSpec = { toolkitId: "browser", tools: [{ name: "navigate", description: "n", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false }, { name: "tap", description: "t", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false }] };
  let tapResp = { ok: false, summary: "rejected" };
  const dLatched: Array<string | undefined> = [];
  const dCtx = { pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web", toolDispatcher: new ToolDispatcher(), onWriteActionLatched: (n?: string) => dLatched.push(n), port: { pluginId: parsePluginId("chrome-cdp"), listTools: async () => [tk], callTool: async (_d: unknown, _t: unknown, name: string) => (name === "tap" ? tapResp : { ok: true }) } } as unknown as HostToolsContext;
  await dispatchDeviceTool(dCtx, ["navigate"], {});
  await dispatchDeviceTool(dCtx, ["tap"], {});
  assert.deepEqual(dLatched, []);
  tapResp = { ok: true, summary: "ok" };
  await dispatchDeviceTool(dCtx, ["tap"], {});
  assert.deepEqual(dLatched, ["tap"]);
});

test("host-tools enforce INVALID_ARGS, toolkit filtering, writeActionFrames, execObservation, and 0/0 retry promotion", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-wf-"));
  const loader = await import("../src/skydive/run-card-loader.ts");
  try {
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ has_write_action: true, attempted_write_tools: ["submit"], stages: [{ stage_index: 1, actions: [{ pre_frame_rel: "frames/pre.jpg", post_frame_rel: "frames/post.jpg" }] }] }));
    const card = { ...createInitialRunCard({ runId: "run-wf", title: "Write", runDirectoryPath: runDir }), hasWriteAction: true, stages: [{ index: 1, mode: "s1", act: "Submit", execDone: true, stageStatus: "pass", errorText: null }] } as SkydiveRunCardState;
    const disp = new ToolDispatcher();
    const dispatched: string[] = [];
    const orig = disp.dispatch.bind(disp);
    disp.dispatch = (opts) => { dispatched.push(`${opts.toolName}:${Boolean(opts.onProgress)}`); return orig(opts); };
    const ctx = makeCtx(makeRunResult(card, { ok: true, status: "passed", outcome: "pass", hasWriteAction: true }), { toolDispatcher: disp });
    const tk: ToolkitSpec = { toolkitId: "custom-tk", tools: [{ name: "list_tabs", description: "tabs", params: {}, timeoutMs: 7777, readOnly: false, idempotent: false }] };
    const androidEnum = (createHostTools({ ...ctx, platform: "android", pluginId: parsePluginId("usb-android"), toolkits: [] }).find((t) => t.name === "device_control")!.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum;
    assert.deepEqual([androidEnum.includes("reconnect"), androidEnum.includes("list_tabs")], [false, false]);
    const runTool = createHostTools(ctx).find((t) => t.name === "run_skydive_case")!;
    const bad = await runTool.execute("c-bad", { prompt: "x", viewport: "100x100" });
    assert.deepEqual([bad.isError, bad.details.errorCode], [true, "INVALID_ARGS"]);
    const wf = await runTool.execute("c-wf", { prompt: "Submit" });
    assert.deepEqual(wf.details.writeActionFrames, [{ preFrame: path.join(runDir, "frames/pre.jpg"), postFrame: path.join(runDir, "frames/post.jpg") }]);
    const ctrlCtx = { ...ctx, toolkits: [tk], port: { listDevices: async () => [], listTools: async () => [tk], callTool: async () => ({ ok: false, summary: "denied", error: "DENIED", fatal: false }) } as unknown as DeviceDriverPort };
    const ctrlRes = await createHostTools(ctrlCtx).find((t) => t.name === "device_control")!.execute("c-ctrl", { action: "list_tabs" });
    assert.deepEqual([ctrlRes.isError, ctrlRes.details.toolkitId, ctrlRes.details.timeoutMs], [true, "custom-tk", 7777]);
    await createBridgedOspPluginTools([tk], { deviceId: ctx.deviceId, port: ctrlCtx.port, toolDispatcher: disp })[0]!.execute("c-b", {}, undefined, () => {});
    assert.ok(dispatched.includes("list_tabs:true"));

    // 0/0 parent promotes retry stages + preserves execObservation.
    const parentCard = { ...createInitialRunCard({ runId: "p0", title: "Retry 0/0", runDirectoryPath: "/tmp/runs/p0" }), status: "interrupted" as const, outcome: "fail" as const };
    let retryCard = reduceSkydiveEvent(createInitialRunCard({ runId: "r2", title: "Retry", runDirectoryPath: "/tmp/runs/p0/retries/r2" }), { event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Filter" }] });
    retryCard = reduceSkydiveEvent(retryCard, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true, frame_paths: ["frames/s1.jpg"], meta: { observed: "opened" } } });
    retryCard = reduceSkydiveEvent(retryCard, { event_type: "stage_outcome", stage_index: 2, status: "pass", exec_observation: "Filter applied; 2 rows shown", frame_paths: ["frames/s2.jpg"] });
    const pReply = await createHostTools(makeCtx(makeRunResult(parentCard, {
      ok: false, status: "interrupted", outcome: "fail", failureKind: "timeout", stagesPassed: 0, totalStages: 0, error: "Splitter timeout",
      retry: { retryRunId: "r2", retryOutcome: "fail", retryStatus: "failed", retryFailureKind: "assertion_failed", retryStagesPassed: 1, retryTotalStages: 2, retryInconclusiveCount: 0, retryWallSec: 78.9, retryTotalWallSec: 82.1, retryError: "Stage 2 mismatch", retryRunDirectoryPath: "/tmp/runs/p0/retries/r2", retryStages: retryCard.stages },
    }))).find((t) => t.name === "run_skydive_case")!.execute("c-r0", { prompt: "Retry" });
    const [headline, bodyJson] = (pReply.content[0]?.type === "text" ? pReply.content[0].text : "").split("\n");
    assert.equal(headline, "Skydive retry r2 (parent p0): failed (outcome=fail, stages=1/2, verified=1, unverified=1, wallSec=78.9s)");
    const promoted = JSON.parse(bodyJson!) as Record<string, unknown>;
    assert.deepEqual([promoted.parentRunId, promoted.retryRunId, promoted.status, promoted.wallSec], ["p0", "r2", "failed", 78.9]);
    assert.equal((promoted.stages as Array<Record<string, unknown>>)[1]?.execObservation, "Filter applied; 2 rows shown");
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ run_id: "r-obs", outcome: "pass", stages: [{ stage_index: 1, goal: "Check", status: "pass", exec_observation: "Saw badge 7" }] }));
    const loaded = await loader.loadRunCardFromDirectory(runDir);
    assert.deepEqual([loaded?.stages[0]?.execObservation, loaded?.stages[0]?.verificationState], ["Saw badge 7", "executed_unverified"]);
  } finally { await rm(runDir, { recursive: true, force: true }); }
});

test("appCatalog resolves open_app/stop_app/run_skydive_case args and forwards CAPABILITY_UNSUPPORTED hints", async () => {
  const seenCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let seenRun: Record<string, unknown> | null = null;
  const catalog = [{ appId: "notes", aliases: ["memo"], packages: { android: "com.example.notes" } }];
  const tk: ToolkitSpec = {
    toolkitId: "android",
    tools: [
      { name: "open_app", description: "open", params: {}, timeoutMs: 5000, readOnly: false, idempotent: true },
      { name: "stop_app", description: "stop", params: {}, timeoutMs: 5000, readOnly: false, idempotent: true },
    ],
  };
  const ctx = makeCtx(makeRunResult(createInitialRunCard({ runId: "r-app", title: "App", runDirectoryPath: "/tmp/r-app" })), {
    platform: "android",
    appCatalog: catalog,
    toolkits: [tk],
    port: {
      listDevices: async () => [],
      listTools: async () => [tk],
      callTool: async (_d: string, _tk: string, name: string, req: { args: Record<string, unknown> }) => {
        seenCalls.push({ name, args: req.args });
        return { ok: true, summary: "ok" };
      },
    } as unknown as DeviceDriverPort,
    runSkydive: async (req: Record<string, unknown>) => {
      seenRun = req;
      return makeRunResult(createInitialRunCard({ runId: "r-app", title: "App", runDirectoryPath: "/tmp/r-app" }));
    },
  });
  const tools = createHostTools(ctx);
  await tools.find((t) => t.name === "device_control")!.execute("c1", { action: "open_app", app: "memo" });
  await tools.find((t) => t.name === "device_control")!.execute("c2", { action: "stop_app", appId: "notes" });
  assert.deepEqual(seenCalls, [
    { name: "open_app", args: { packageName: "com.example.notes" } },
    { name: "stop_app", args: { packageName: "com.example.notes" } },
  ]);
  await tools.find((t) => t.name === "run_skydive_case")!.execute("c3", { prompt: "check", targetApp: "memo", involvedApps: ["notes", "com.example.raw"], preOpenApp: true });
  assert.deepEqual([seenRun?.["targetPackage"], seenRun?.["involvedApps"], seenRun?.["preOpenApp"]], ["com.example.notes", ["com.example.notes", "com.example.raw"], true]);
  await tools.find((t) => t.name === "run_skydive_case")!.execute("c4", { prompt: "whole", targetPackage: "" });
  assert.equal(seenRun?.["targetPackage"], "");
  const capReply = formatBridgedToolResultContent(
    { ok: false, errorCode: "CAPABILITY_UNSUPPORTED", error: "no touch", hint: "use tap" },
    { toolkitId: "tk", toolName: "op", readOnly: true, idempotent: true, timeoutMs: 1000 },
  );
  const text = capReply.content[0]?.type === "text" ? capReply.content[0].text : "";
  assert.ok(text.includes("No write side effects occurred; visual fallback is safe."));
  assert.ok(text.includes("hint: use tap"));
  assert.equal(capReply.details.hint, "use tap");
});

test("shouldEnterPiSummaryWrapUp enforces [18, 30]s reserve and device_screenshot stores mediaUrl", async () => {
  assert.deepEqual(shouldEnterPiSummaryWrapUp(null, 120, 1_000), { active: false, remainingSec: Number.POSITIVE_INFINITY, reserveSec: 0 });
  assert.deepEqual(
    [60, 120, 180, 220, 250, 300].map((s) => shouldEnterPiSummaryWrapUp(1_000_000 + s * 1000, s, 1_000_000).reserveSec),
    [18, 18, 22, 26, 30, 30],
  );
  assert.equal(shouldEnterPiSummaryWrapUp(1_018_000, 120, 1_000_000).active, true);
  assert.equal(shouldEnterPiSummaryWrapUp(1_019_000, 120, 1_000_000).active, false);
  for (const tinySec of [2, 10, 30, 45]) {
    const res = shouldEnterPiSummaryWrapUp(1_000 + tinySec * 1000, tinySec, 1_000);
    assert.ok(res.reserveSec < tinySec * 0.4 && res.active === false, `tinySec=${tinySec} reserve=${res.reserveSec}`);
  }
  const seenBytes: number[] = [];
  const shotCtx = makeCtx(makeRunResult(createInitialRunCard({ runId: "r-img", title: "Img", runDirectoryPath: "/tmp/r-img" })), {
    port: { listDevices: async () => [], listTools: async () => [], screenshot: async () => ({ ok: true, mimeType: "image/jpeg", width: 100, height: 80, timestampMs: 1, generation: 1, dataBase64: Buffer.alloc(16, 7).toString("base64") }) },
    persistImage: async (bytes: Uint8Array) => { seenBytes.push(bytes.byteLength); return "/chat-media/sess-evidence/abc123.jpg"; },
  });
  const reply = await createHostTools(shotCtx).find((t) => t.name === "device_screenshot")!.execute("c-shot", {});
  assert.deepEqual([seenBytes, reply.details.mediaUrl, reply.content[1]?.type], [[16], "/chat-media/sess-evidence/abc123.jpg", "image"]);
});

test("SKYDIVE_SUMMARY_NOTE omits summary.json hint when untrimmed, includes it when trimmed, and keeps verdict", () => {
  const untrimmed = formatSkydiveResultSummary({
    ok: true, runId: "run-ok", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1,
    runDirectoryPath: "/tmp/runs/run-ok", summaryJsonPath: "/tmp/runs/run-ok/summary.json",
    stages: [{ stageIndex: 1, name: "Check", status: "pass", verdict: "pass", verificationState: "audited_pass", outcome: "pass", observed: "Visible", execObservation: "Clicked", evidenceFrame: "/tmp/runs/run-ok/frames/s1.jpg" }],
  });
  const untrimmedLines = untrimmed.split("\n");
  assert.equal(untrimmedLines[2], SKYDIVE_SUMMARY_NOTE);
  assert.match(untrimmedLines[2]!, /do not call read on summary\.json/i);
  assert.equal(JSON.parse(untrimmedLines[1]!).observationsTrimmed, undefined);

  const trimmed = formatSkydiveResultSummary({
    ok: false, runId: "run-big", status: "failed", outcome: "fail", stagesPassed: 0, totalStages: 2,
    runDirectoryPath: "/tmp/runs/run-big", summaryJsonPath: "/tmp/runs/run-big/summary.json",
    stages: [1, 2].map((i) => ({
      stageIndex: i, name: `Stage ${i}`, status: "fail", verdict: "fail", verificationState: "audited_fail",
      outcome: "fail", evidence: "E".repeat(1400), observed: `Obs ${i} ${"x".repeat(400)}`, execObservation: `Exec ${i}`,
      evidenceFrame: `/tmp/runs/run-big/frames/s${i}.jpg`,
    })),
  }, { maxBytes: 1800 });
  const trimmedLines = trimmed.split("\n");
  assert.match(trimmedLines[2]!, /use read \(not bash\) on \/tmp\/runs\/run-big\/summary\.json/i);
  const trimmedBody = JSON.parse(trimmedLines[1]!) as { observationsTrimmed?: boolean; stages?: Array<Record<string, unknown>> };
  assert.equal(trimmedBody.observationsTrimmed, true);
  assert.equal(trimmedBody.stages?.[0]?.verdict, "fail");
  assert.equal(trimmedBody.stages?.[0]?.verificationState, "audited_fail");
  assert.equal(trimmedBody.stages?.[0]?.evidenceFrame, "/tmp/runs/run-big/frames/s1.jpg");
});

test("real createAgentSession enforces hostToolsMode=artifacts-only and hostToolsMode=none sandbox", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-sandbox-"));
  const dataRoot = path.join(root, "data");
  const sessionDir = path.join(dataRoot, "pi-sessions");
  const mediaRoot = path.join(dataRoot, "chat-media");
  const runsDir = path.join(dataRoot, "skydive-runs");
  const allowedSkillDir = path.join(root, "plugins", "chrome-cdp", "skills");
  const allowedSkillFile = path.join(allowedSkillDir, "allowed-web", "SKILL.md");
  const siblingSkillFile = path.join(root, "plugins", "chrome-cdp", "SKILL.md");
  const pluginSrcFile = path.join(root, "plugins", "chrome-cdp", "src", "index.ts");
  const runDir = path.join(runsDir, "run-own");
  const retryDir = path.join(runDir, "retries", "r1");
  const otherRunDir = path.join(runsDir, "run-other");
  const secretFile = path.join(root, "secret.txt");
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await Promise.all([
    mkdir(path.dirname(allowedSkillFile), { recursive: true }),
    mkdir(path.dirname(pluginSrcFile), { recursive: true }),
    mkdir(path.join(retryDir, "frames"), { recursive: true }),
    mkdir(path.join(runDir, "frames"), { recursive: true }),
    mkdir(otherRunDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
    mkdir(mediaRoot, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(allowedSkillFile, "---\nname: allowed-web\ndescription: Allowed test skill\n---\n# Allowed\n"),
    writeFile(siblingSkillFile, "---\nname: sibling\ndescription: Sibling skill\n---\n# Forbidden\n"),
    writeFile(pluginSrcFile, "export const secret = true;\n"),
    writeFile(path.join(runDir, "summary.json"), JSON.stringify({ runId: "run-own", outcome: "pass" })),
    writeFile(path.join(retryDir, "summary.json"), JSON.stringify({ runId: "r1", outcome: "pass" })),
    writeFile(path.join(runDir, "frames", "s1.png"), pngBytes),
    writeFile(path.join(otherRunDir, "summary.json"), JSON.stringify({ runId: "run-other" })),
    writeFile(secretFile, "TOP_SECRET"),
  ]);
  await symlink(secretFile, path.join(runDir, "evil.txt"));

  const runtime = await loadPiRuntime();
  const buildForMode = async (mode: "artifacts-only" | "none", sessionId: string) => {
    const stack = new AsyncDisposableStack();
    const allowedArtifactDirs = new Set<string>([path.join(mediaRoot, sessionId)]);
    const card = createInitialRunCard({ runId: "run-own", title: "Own", runDirectoryPath: runDir });
    const built = await createInitializedPiSession({
      opts: {
        sessionId,
        pluginId: parsePluginId("chrome-cdp"),
        deviceId: parseDeviceId("dev-1"),
        platform: "web",
        port: { listDevices: async () => [], listTools: async () => [] } as unknown as DeviceDriverPort,
        cwd: dataRoot,
        sessionDir,
        mediaRoot,
        toolDispatcher: new ToolDispatcher(),
        llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "fixture", apiKey: "k", statefulKvCache: false },
        hostToolsMode: mode,
        hostEnv: {},
        getPluginSkills: async (pluginId) => ({ pluginId, skillsDir: allowedSkillDir }),
        runSkydive: async () => makeRunResult(card, { ok: true, status: "passed", outcome: "pass" }),
        getDefaultSkydiveConfig: () => ({ runsDir, ospBaseUrl: "http://127.0.0.1:9", ospToken: "t", llm: { baseUrl: "http://127.0.0.1:9/v1", model: "fixture" }, repoRoot: root, baseEnv: {} }),
      },
      runtime,
      stack,
      llmCfg: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "fixture", apiKey: "k", statefulKvCache: false },
      activeThinkingLevel: "off",
      activeLocale: "en",
      initialBinding: { pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web", port: { listDevices: async () => [], listTools: async () => [] } as unknown as DeviceDriverPort },
      jsonlPath: null,
      askUserState: createAskUserRuntimeState("non_interactive"),
      getCurrentBinding: () => ({ pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web", port: { listDevices: async () => [], listTools: async () => [] } as unknown as DeviceDriverPort }),
      getActiveTurnFixtures: () => null,
      getLastUserPrompt: () => "test",
      getActiveDeadlineMs: () => null,
      getActiveTaskTimeoutSec: () => null,
      getLastPriorRunId: () => undefined,
      hasActiveRunCard: () => false,
      rebindDevice: async () => {},
      promptAskUser: async () => ({ ok: false }),
      emitNeedsInput: () => {},
      emitSurface: () => {},
      onRunCard: (_id, c) => { allowedArtifactDirs.add(path.resolve(c.runDirectoryPath)); },
      onWriteActionLatched: () => {},
      onToolResultGuard: () => undefined,
      onSessionEvent: () => {},
      getStatefulKvCache: () => false,
      getAllowedArtifactDirs: () => allowedArtifactDirs,
      onArtifactDir: (d) => { if (d) allowedArtifactDirs.add(path.resolve(d)); },
    });
    return { stack, built, allowedArtifactDirs };
  };

  try {
    const ao = await buildForMode("artifacts-only", "sess-ao");
    const none = await buildForMode("none", "sess-none");
    try {
      const activeNames = (sess: unknown) => {
        const s = sess as { getActiveToolNames?: () => string[]; agent?: { state?: { tools?: Array<{ name: string }> } } };
        return s.getActiveToolNames ? s.getActiveToolNames() : (s.agent?.state?.tools ?? []).map((t) => t.name);
      };
      const aoNames = activeNames(ao.built.session);
      const noneNames = activeNames(none.built.session);
      for (const forbidden of ["bash", "edit", "write"]) {
        assert.equal(aoNames.includes(forbidden), false, `artifacts-only leaked ${forbidden}`);
        assert.equal(noneNames.includes(forbidden), false, `none leaked ${forbidden}`);
      }
      assert.equal(aoNames.includes("read"), true);
      assert.equal(aoNames.includes("run_skydive_case"), true);
      assert.equal(noneNames.includes("read"), false);
      assert.equal(noneNames.includes("run_skydive_case"), true);

      const tools = (ao.built.session as unknown as { agent: { state: { tools: Array<{ name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text?: string; mimeType?: string }> }> }> } } }).agent.state.tools;
      const runTool = tools.find((t) => t.name === "run_skydive_case")!;
      const readTool = tools.find((t) => t.name === "read")!;

      // Before run_skydive_case registers runDir, reading run-own is denied; after it runs, allowed.
      await assert.rejects(() => readTool.execute("r0", { path: path.join(runDir, "summary.json") }), /EACCES/);
      await runTool.execute("run1", { prompt: "Check own run" });

      const skillOut = await readTool.execute("r1", { path: allowedSkillFile });
      assert.match(skillOut.content[0]?.text ?? "", /allowed-web/);
      const sumOut = await readTool.execute("r2", { path: path.join(runDir, "summary.json") });
      assert.match(sumOut.content[0]?.text ?? "", /run-own/);
      const retryOut = await readTool.execute("r3", { path: path.join(retryDir, "summary.json") });
      assert.match(retryOut.content[0]?.text ?? "", /"r1"/);
      const imgOut = await readTool.execute("r4", { path: path.join(runDir, "frames", "s1.png") });
      assert.equal(imgOut.content[1]?.type, "image", `unexpected read image output: ${JSON.stringify(imgOut.content)}`);
      assert.equal(imgOut.content[1]?.mimeType, "image/png");

      for (const denied of [
        pluginSrcFile,
        siblingSkillFile,
        path.join(otherRunDir, "summary.json"),
        path.join(runDir, "..", "run-other", "summary.json"),
        path.join(runDir, "evil.txt"),
      ]) {
        await assert.rejects(() => readTool.execute("deny", { path: denied }), /EACCES/, `expected EACCES for ${denied}`);
      }

      assert.match(buildSystemPrompt({ hostToolsMode: "artifacts-only" }), /hostToolsMode=artifacts-only/);
      assert.match(buildSystemPrompt({ hostToolsMode: "none" }), /hostToolsMode=none/);

      const normEmpty = RunSkydiveCaseParamsSchema.parse({ goal: "check", appendToRunId: "", retryOfRunId: "   " });
      assert.equal(normEmpty.appendToRunId, undefined);
      assert.equal(normEmpty.retryOfRunId, undefined);
      assert.equal(RunSkydiveCaseParamsSchema.parse({ goal: "check", appendToRunId: " run-1 " }).appendToRunId, "run-1");
      assert.throws(() => RunSkydiveCaseParamsSchema.parse({ goal: "check", appendToRunId: "../bad" }));
    } finally {
      await ao.stack.disposeAsync();
      await none.stack.disposeAsync();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("summary-reserve latch reducer and real createInitializedPiSession tool_call hook close the 65s-22s dead zone", async () => {
  // Pure reducer transitions (zero mocks).
  let s = createInitialPiSummaryReserveState();
  assert.deepEqual(s, { phase: "inactive", skydiveRunCount: 0 });
  s = reducePiSummaryReserveLatch(s, { type: "skydive_completed", remainingSec: 90, taskTimeoutSec: 180 });
  assert.deepEqual(s, { phase: "inactive", skydiveRunCount: 1 });
  const dynHeavy = evaluatePiSummaryReserveToolCall(s, {
    toolName: "device_control", isReadOnlyProbe: false, deadlineMs: 1_040_000, taskTimeoutSec: 180, nowMs: 1_000_000,
  });
  assert.equal(dynHeavy.block, true);
  assert.match(dynHeavy.reason ?? "", /^TASK_SUMMARY_RESERVE_ACTIVE:/);
  assert.equal(dynHeavy.nextState.phase, "latched");
  const dynRead1 = evaluatePiSummaryReserveToolCall(dynHeavy.nextState, {
    toolName: "read", isReadOnlyProbe: true, deadlineMs: 1_040_000, taskTimeoutSec: 180, nowMs: 1_000_000,
  });
  assert.equal(dynRead1.block, false);
  const dynRead2 = evaluatePiSummaryReserveToolCall(dynRead1.nextState, {
    toolName: "device_screenshot", isReadOnlyProbe: true, deadlineMs: 1_040_000, taskTimeoutSec: 180, nowMs: 1_000_000,
  });
  assert.equal(dynRead2.block, true);
  assert.match(dynRead2.reason ?? "", /^TASK_SUMMARY_RESERVE_ACTIVE:/);
  assert.deepEqual(reducePiSummaryReserveLatch(dynRead2.nextState, { type: "reset_turn" }), { phase: "inactive", skydiveRunCount: 0 });
  const refused = reducePiSummaryReserveLatch(createInitialPiSummaryReserveState(), { type: "skydive_budget_refused" });
  assert.equal(evaluatePiSummaryReserveToolCall(refused, {
    toolName: "read", isReadOnlyProbe: true, deadlineMs: 1_020_000, taskTimeoutSec: 180, nowMs: 1_000_000,
  }).block, true);

  // Real createInitializedPiSession + Pi SDK tool_call / before_agent_start hooks.
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-latch-"));
  const dataRoot = path.join(root, "data");
  const sessionDir = path.join(dataRoot, "pi-sessions");
  const mediaRoot = path.join(dataRoot, "chat-media");
  const runsDir = path.join(dataRoot, "skydive-runs");
  await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(mediaRoot, { recursive: true }), mkdir(runsDir, { recursive: true })]);
  const runtime = await loadPiRuntime();
  const stack = new AsyncDisposableStack();
  const summaryReserveState = createPiSummaryReserveRuntime();
  let deadlineMs: number | null = Date.now() + 50_000;
  let taskTimeoutSec: number | null = 180;
  const toolkits: ToolkitSpec[] = [{
    toolkitId: "chrome-cdp",
    tools: [
      { name: "set_http_mock", description: "mock", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: true },
      { name: "navigate", description: "nav", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
      { name: "get_page_text", description: "text", params: {}, timeoutMs: 1000, readOnly: true, idempotent: true, writeAction: false },
    ],
  }];
  const port = { listDevices: async () => [], listTools: async () => toolkits, callTool: async () => ({ ok: true, summary: "ok" }) } as unknown as DeviceDriverPort;
  const card = createInitialRunCard({ runId: "run-latch", title: "Latch", runDirectoryPath: path.join(runsDir, "run-latch") });
  try {
    const built = await createInitializedPiSession({
      opts: {
        sessionId: "sess-latch",
        pluginId: parsePluginId("chrome-cdp"),
        deviceId: parseDeviceId("dev-1"),
        platform: "web",
        port, cwd: dataRoot, sessionDir, mediaRoot,
        toolDispatcher: new ToolDispatcher(),
        llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "fixture", apiKey: "k", statefulKvCache: false },
        hostToolsMode: "artifacts-only",
        hostEnv: {},
        runSkydive: async () => {
          // Simulate a 30s Skydive run leaving 40s (<= computePiSummaryReserveSec(180)=45s).
          deadlineMs = Date.now() + 40_000;
          return makeRunResult(card, { ok: true, status: "passed", outcome: "pass" });
        },
        getDefaultSkydiveConfig: () => ({ runsDir, ospBaseUrl: "http://127.0.0.1:9", ospToken: "t", llm: { baseUrl: "http://127.0.0.1:9/v1", model: "fixture" }, repoRoot: root, baseEnv: {} }),
      },
      runtime, stack,
      llmCfg: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "fixture", apiKey: "k", statefulKvCache: false },
      activeThinkingLevel: "off", activeLocale: "en",
      initialBinding: { pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web", port },
      jsonlPath: null,
      askUserState: createAskUserRuntimeState("interactive"),
      summaryReserveState,
      getCurrentBinding: () => ({ pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web", port }),
      getActiveTurnFixtures: () => null, getLastUserPrompt: () => "check",
      getActiveDeadlineMs: () => deadlineMs, getActiveTaskTimeoutSec: () => taskTimeoutSec,
      getLastPriorRunId: () => undefined, hasActiveRunCard: () => false,
      rebindDevice: async () => {}, promptAskUser: async () => ({ ok: false }),
      emitNeedsInput: () => {}, emitSurface: () => {}, onRunCard: () => {},
      onWriteActionLatched: () => {}, onToolResultGuard: () => undefined, onSessionEvent: () => {},
      getStatefulKvCache: () => false,
    });
    const session = built.session as unknown as {
      agent: {
        beforeToolCall: (ctx: { toolCall: { id: string; name: string }; args: Record<string, unknown> }) => Promise<{ block?: boolean; reason?: string } | undefined>;
        state: { tools: Array<{ name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> }> };
      };
      _extensionRunner?: { emitBeforeAgentStart: (ev: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown> };
    };
    const runTool = session.agent.state.tools.find((t) => t.name === "run_skydive_case")!;
    const callHook = (name: string) => session.agent.beforeToolCall({ toolCall: { id: `tc-${name}`, name }, args: {} });

    // (a) INSUFFICIENT_TASK_BUDGET in 31s-64s window (50s left of 180s task).
    const refusedRes = await runTool.execute("c-refuse", { prompt: "check" });
    assert.equal(refusedRes.isError, true);
    assert.match(refusedRes.content[0]?.text ?? "", /INSUFFICIENT_TASK_BUDGET/);
    for (const blocked of ["device_control", "run_skydive_case", "osp_chrome_cdp_set_http_mock", "osp_chrome_cdp_navigate", "bash", "ask_user"]) {
      const res = await callHook(blocked);
      assert.equal(res?.block, true, `expected ${blocked} blocked after refusal`);
      assert.match(res?.reason ?? "", /^TASK_SUMMARY_RESERVE_ACTIVE:/);
    }
    assert.equal(await callHook("record_run_review"), undefined);
    const secondRead = await callHook("device_screenshot");
    assert.equal(secondRead?.block, true);
    assert.match(secondRead?.reason ?? "", /^TASK_SUMMARY_RESERVE_ACTIVE:/);

    // (c) Starting a new user turn resets the latch via real before_agent_start hook (custom trigger does not).
    assert.ok(session._extensionRunner, "expected real Pi _extensionRunner");
    await session._extensionRunner.emitBeforeAgentStart({ type: "before_agent_start", messageType: "custom", message: { role: "custom", customType: "note", content: "hi", display: false, timestamp: 1 } }, { selectedTools: [] });
    assert.equal((await callHook("device_control"))?.block, true);
    await session._extensionRunner.emitBeforeAgentStart({ type: "before_agent_start", messageType: "user", prompt: "turn 2" }, { selectedTools: [] });
    assert.equal(await callHook("device_control"), undefined);

    // (b) Completed run_skydive_case finishes with 40s left (<= computePiSummaryReserveSec(180)=45s) and latches.
    deadlineMs = Date.now() + 70_000;
    const completedRes = await runTool.execute("c-complete", { prompt: "check" });
    assert.equal(completedRes.isError, undefined);
    assert.equal(summaryReserveState.getState().phase, "latched");
    assert.equal((await callHook("device_control"))?.block, true);
    assert.equal((await callHook("osp_chrome_cdp_set_http_mock"))?.block, true);
    assert.equal(await callHook("osp_chrome_cdp_get_page_text"), undefined);
    const readBlocked = await callHook("read");
    assert.equal(readBlocked?.block, true);
    assert.match(readBlocked?.reason ?? "", /^TASK_SUMMARY_RESERVE_ACTIVE:/);

    summaryReserveState.resetForTurn();
    deadlineMs = Date.now() + 180_000;
    assert.equal(await callHook("device_control"), undefined);
  } finally {
    await stack.disposeAsync();
    await rm(root, { recursive: true, force: true });
  }
});

test("run_skydive_case blocks fixture file args under hostToolsMode=artifacts-only/none and allows full", async () => {
  const card = createInitialRunCard({ runId: "run-sb", title: "Sandbox", runDirectoryPath: "/tmp/run-sb" });
  const okResult = makeRunResult(card, { ok: true, status: "passed", outcome: "pass" });
  for (const mode of ["artifacts-only", "none"] as const) {
    let runs = 0;
    const tool = createHostTools(makeCtx(okResult, {
      hostToolsMode: mode,
      runSkydive: async () => { runs += 1; return okResult; },
    })).find((t) => t.name === "run_skydive_case")!;
    for (const args of [
      { prompt: "Check", cookiesFile: "/etc/passwd" },
      { prompt: "Check", headersFile: "/tmp/h.json" },
      { prompt: "Check", httpMockFiles: ["/tmp/m.json"] },
    ]) {
      const reply = await tool.execute("c-deny", args);
      assert.equal(reply.isError, true);
      assert.equal(reply.details.errorCode, "SANDBOX_DENIED");
    }
    assert.equal(runs, 0);
    const emptyMocks = await tool.execute("c-empty", { prompt: "Check", httpMockFiles: [] });
    assert.equal(emptyMocks.isError, undefined);
    assert.equal(runs, 1);
  }
  let captured: Record<string, unknown> | null = null;
  const fullTool = createHostTools(makeCtx(okResult, {
    hostToolsMode: "full",
    runSkydive: async (input: Record<string, unknown>) => { captured = input; return okResult; },
  })).find((t) => t.name === "run_skydive_case")!;
  const fullReply = await fullTool.execute("c-full", {
    prompt: "Check", cookiesFile: "/tmp/c.json", headersFile: "/tmp/h.json", httpMockFiles: ["/tmp/m.json"],
  });
  assert.equal(fullReply.isError, undefined);
  assert.equal(captured?.["cookiesFile"], "/tmp/c.json");
  assert.equal(captured?.["headersFile"], "/tmp/h.json");
  assert.deepEqual(captured?.["httpMockFiles"], ["/tmp/m.json"]);
});
