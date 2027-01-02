import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import {
  applySkydiveEvent,
  applySkydiveSummarySnapshot,
  countInconclusiveStages,
  createInitialRunCard,
  deriveFailureKind,
  deriveVerificationState,
  extractVisualCueFromTickEvent,
  mergeCrossStageLedgerEntries,
  reduceSkydiveEvent,
  resolveRunStatus,
} from "../src/skydive/live-reducer.ts";
import { extractRunForensics, parseForensicsSummary } from "../src/skydive/forensics-summary.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto } from "../src/skydive/run-card-loader.ts";
import { buildSkydiveCliArgs, runSkydiveCase } from "../src/skydive/runner.ts";
import {
  MIN_VIABLE_SKYDIVE_WALL_SEC,
  resolveEffectiveSkydiveMaxWallSec,
} from "../src/skydive/budget.ts";

const makeCard = (runId: string, title = runId) =>
  createInitialRunCard({ runId, title, runDirectoryPath: `/tmp/${runId}` });

test("live-reducer preserves three-state verdicts and latches hasWriteAction", () => {
  let card = makeCard("r-1", "Check login flow");
  const progress: string[] = [];
  const ctx = { onProgress: (p: { text: string }) => progress.push(p.text) };
  card = reduceSkydiveEvent(
    card,
    { event_type: "run_plan", stages: [{ index: 1, act: "Open app" }, { index: 2, act: "Verify badge" }] },
    ctx,
  );
  assert.equal(card.status, "running");
  assert.equal(card.totalStages, 2);

  card = reduceSkydiveEvent(card, { event_type: "tool", tool_name: "navigate", read_only: false }, ctx);
  assert.equal(card.hasWriteAction, true);

  card = reduceSkydiveEvent(card, { event_type: "audit_result", stage_index: 1, verdict: "pass", passed: true }, ctx);
  card = reduceSkydiveEvent(
    card,
    { event_type: "audit_result", stage_index: 2, verdict: "inconclusive", reason: "Spinner obscured badge" },
    ctx,
  );
  assert.equal(card.stagesPassed, 1);
  assert.equal(countInconclusiveStages(card), 1);

  card = reduceSkydiveEvent(card, { event_type: "run_done", ok: true, outcome: "pass" }, ctx);
  assert.equal(card.status, "inconclusive");
  assert.equal(card.outcome, "inconclusive");
  assert.equal(progress.length, 5);
});

test("live-reducer keeps pending stages free of executed_unverified until execution completes", () => {
  let card = makeCard("r-pending", "Pending stages");
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [{ index: 1, action: "Open" }, { index: 2, action: "Verify" }],
  });
  assert.equal(card.stages.every((s) => !s.execDone && s.verificationState !== "executed_unverified"), true);
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  assert.equal(card.stages[0]?.execDone, true);
  assert.equal(card.stages[0]?.verificationState, "executed_unverified");
  assert.equal(card.stages[1]?.execDone, false);
  assert.notEqual(card.stages[1]?.verificationState, "executed_unverified");
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    passed_stages: 0,
    total_stages: 2,
  });
  assert.notEqual(card.stages[1]?.verificationState, "executed_unverified");
});

test("resolveRunStatus prefers fail over inconclusive when a stage explicitly fails", () => {
  assert.equal(resolveRunStatus({ ok: false, rawOutcome: "fail", reportedInconclusiveCount: 1 }), "failed");
  assert.equal(resolveRunStatus({ ok: true, rawOutcome: "pass" }), "passed");
});

test("budget helpers and CLI args always emit strict positive integer --max-wall-sec", () => {
  const fractional = resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 217.259 });
  assert.equal(fractional.effectiveMaxWallSec, 217);
  assert.equal(fractional.sufficient, true);
  const clamped = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: 600,
    deadlineMs: 1_059_987.4,
    nowMs: 1_000_000,
  });
  assert.equal(clamped.effectiveMaxWallSec, 44);
  assert.equal(Number.isInteger(clamped.effectiveMaxWallSec), true);
  assert.equal(clamped.sufficient, true);
  assert.equal(clamped.minRequiredSec, MIN_VIABLE_SKYDIVE_WALL_SEC + 15);
  const tiny = resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 0.2 });
  assert.equal(tiny.effectiveMaxWallSec, 1);
  assert.equal(tiny.sufficient, true);
  const doomed = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: 600,
    deadlineMs: 1_033_000,
    nowMs: 1_000_000,
  });
  assert.equal(doomed.sufficient, false);
  assert.equal(doomed.minRequiredSec, 35);
  assert.equal(doomed.remainingSec, 33);
  const justEnough = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: 600,
    deadlineMs: 1_035_000,
    nowMs: 1_000_000,
  });
  assert.equal(justEnough.sufficient, true);
  assert.equal(justEnough.effectiveMaxWallSec, 20);
  const customViable = resolveEffectiveSkydiveMaxWallSec({
    requestedMaxWallSec: 600,
    deadlineMs: 1_030_000,
    nowMs: 1_000_000,
    minViableWallSec: 10,
  });
  assert.equal(customViable.sufficient, true);
  assert.equal(customViable.effectiveMaxWallSec, 15);
  const baseReq = {
    prompt: "Check",
    runsDir: "/tmp/runs",
    ospBaseUrl: "http://127.0.0.1:19627",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    llm: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  };
  const args = buildSkydiveCliArgs({ ...baseReq, maxWallSec: 217.9 }, "/tmp/goal.txt", "r-int");
  const raw = args[args.indexOf("--max-wall-sec") + 1];
  assert.match(raw ?? "", /^\d+$/);
  assert.equal(Number(raw), 217);
});

test("live-reducer reads canonical run_plan stages[].action and run_summary meta fields", () => {
  let card = makeCard("r-2", "Canonical");
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open settings" }] });
  assert.equal(card.stages[0]?.act, "Open settings");
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    wall_ms: 2500,
    recording_path: "recording.mp4",
    meta: { token_usage: { prompt_tokens: 10, completion_tokens: 5 }, fatal_error: "wall_budget_exceeded" },
  });
  assert.equal(card.wallSec, 2.5);
  assert.equal(card.hasVideo, true);
  assert.deepEqual(card.tokenUsage, { input: 10, output: 5, cached: null });
  assert.equal(card.errorText, "wall_budget_exceeded");

  const baseReq = {
    prompt: "Check home",
    runsDir: "/tmp/runs",
    ospBaseUrl: "http://127.0.0.1:19627",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    llm: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  };
  assert.equal(buildSkydiveCliArgs(baseReq, "/tmp/goal.txt", "r-2").includes("--save-video"), true);
  assert.equal(buildSkydiveCliArgs({ ...baseReq, saveVideo: false }, "/tmp/goal.txt", "r-2").includes("--save-video"), false);
  const clampedArgs = buildSkydiveCliArgs(
    { ...baseReq, maxWallSec: 600, deadlineMs: 1_060_000 },
    "/tmp/goal.txt",
    "r-2",
    1_000_000,
  );
  assert.equal(Number(clampedArgs[clampedArgs.indexOf("--max-wall-sec") + 1]), 45);
});

test("forensics-summary collects setup_forensics, stages[], and nested supplement status/reason", () => {
  const nested = parseForensicsSummary(
    { path: "forensics/stage_2.json", supplement: { status: "partial", reason: "page_reloaded" } },
    2,
    "/tmp/run",
  );
  assert.equal(nested?.stageIndex, 2);
  assert.equal(nested?.supplementStatus, "partial");
  assert.equal(nested?.supplementReason, "page_reloaded");

  const extracted = extractRunForensics(
    {
      setup_forensics: { path: "forensics/stage_0.json", console_errors: ["boot warn"] },
      forensics: [{ stage_index: 2, path: "forensics/stage_2_old.json" }],
      stages: [
        {
          index: 2,
          forensics_path: "forensics/stage_2.json",
          forensics_summary: { console_errors: ["boom"], supplement: { status: "ok", reason: "captured" } },
        },
        { stage_index: 1, forensicsPath: "forensics/stage_1.json", forensicsSummary: { http_errors: ["500 /api"] } },
      ],
      forensics_summary: { stage_index: 9, path: "forensics/ignored.json" },
    },
    "/tmp/run",
  );
  assert.deepEqual(extracted.map((f) => f.stageIndex), [0, 1, 2]);
  assert.equal(extracted[0]?.path, "forensics/stage_0.json");
  assert.equal(extracted[1]?.path, "forensics/stage_1.json");
  assert.deepEqual(extracted[1]?.httpErrors, ["500 /api"]);
  assert.equal(extracted[2]?.path, "forensics/stage_2.json");
  assert.equal(extracted[2]?.supplementStatus, "ok");
  assert.equal(extracted[2]?.supplementReason, "captured");

  const fallbackOnly = extractRunForensics(
    {
      forensics_summary: { stage_index: 3, supplement_status: "top", supplement: { status: "nested", reason: "r1" } },
      forensics_path: "forensics/stage_3.json",
    },
    "/tmp/run",
  );
  assert.equal(fallbackOnly.length, 1);
  assert.equal(fallbackOnly[0]?.stageIndex, 3);
  assert.equal(fallbackOnly[0]?.supplementStatus, "top");
  assert.equal(fallbackOnly[0]?.supplementReason, "r1");
});

test("extractVisualCueFromTickEvent and applySkydiveEvent extension hooks work cleanly", () => {
  const tap = extractVisualCueFromTickEvent(
    { action: { verb: "tap", nx: 0.5, ny: 0.25 }, summary: "Tap login" },
    { width: 800, height: 1000 },
  );
  assert.deepEqual(tap, {
    type: "visual_cue",
    kind: "tap",
    x: 400,
    y: 250,
    nx: 0.5,
    ny: 0.25,
    frameWidth: 800,
    frameHeight: 1000,
    label: "Tap login",
  });
  const swipe = extractVisualCueFromTickEvent({ verb: "swipe", x: 0.1, y: 0.8, x2: 0.9, y2: 0.2 });
  assert.equal(swipe?.kind, "swipe");
  assert.equal(swipe?.frameWidth, 1080);
  assert.equal(extractVisualCueFromTickEvent({ verb: "wait" }), null);

  const pixelMeta = { coord_space: "pixel", frame_width: 1470, frame_height: 827 };
  const realClick = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_raw: "click 395 73",
    action_verb: "click",
    action_args: { x: 395, y: 73 },
    meta: pixelMeta,
  });
  assert.equal(realClick?.kind, "tap");
  assert.ok(realClick && Math.abs(realClick.nx - 395 / 1470) < 1e-6);
  assert.ok(realClick && Math.abs(realClick.ny - 73 / 827) < 1e-6);
  assert.equal(realClick?.frameWidth, 1470);
  assert.equal(realClick?.frameHeight, 827);

  const realDrag = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_raw: "drag 600 763 1160 763",
    action_verb: "drag",
    action_args: { x1: 600, y1: 763, x2: 1160, y2: 763 },
    meta: pixelMeta,
  });
  assert.equal(realDrag?.kind, "swipe");
  assert.ok(realDrag && Math.abs(realDrag.nx - 600 / 1470) < 1e-6);
  assert.ok(realDrag && Math.abs(realDrag.nx2! - 1160 / 1470) < 1e-6);

  const realLongPress = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_verb: "long_press",
    action_args: { x: 666, y: 469, duration_ms: 650 },
    meta: pixelMeta,
  });
  assert.equal(realLongPress?.kind, "tap");

  const norm1000 = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_verb: "tap",
    action_args: { x: 500, y: 250 },
    meta: { coord_space: "normalized" },
  });
  assert.equal(norm1000?.nx, 0.5);
  assert.equal(norm1000?.ny, 0.25);

  const cuesEmitted: Array<{ nx: number; ny: number }> = [];
  const cueCtx = { onVisualCue: (c: { nx: number; ny: number }) => cuesEmitted.push({ nx: c.nx, ny: c.ny }) };
  let cueCard = makeCard("r-cue", "Cue dedupe");
  cueCard = reduceSkydiveEvent(
    cueCard,
    { event_type: "action_cue", action_verb: "click", action_args: { x: 245, y: 143 }, meta: pixelMeta },
    cueCtx,
  );
  cueCard = reduceSkydiveEvent(
    cueCard,
    { event_type: "tick", action_verb: "click", action_args: { x: 245, y: 143 }, meta: pixelMeta },
    cueCtx,
  );
  assert.equal(cuesEmitted.length, 1);
  assert.equal(cueCard.ticks.length, 1);

  const customSeen: string[] = [];
  const progressSeen: string[] = [];
  const card = makeCard("r-hook", "Hooks");
  applySkydiveEvent(card, { event_type: "vendor_metric", note: "ok" }, {
    onCustomEvent: (_c, kind) => customSeen.push(kind),
  });
  applySkydiveEvent(card, { event_type: "run_done", ok: true, outcome: "pass" }, {
    resolveOutcome: () => "inconclusive",
    formatStatusLabel: (s) => `LABEL:${s}`,
    formatProgressText: (phase, text) => `[${phase}] ${text}`,
    onProgress: (u) => progressSeen.push(u.text),
  });
  assert.deepEqual(customSeen, ["vendor_metric"]);
  assert.equal(card.status, "inconclusive");
  assert.equal(card.outcome, "inconclusive");
  assert.deepEqual(progressSeen, ["[done] Run LABEL:inconclusive"]);
});

test("live-reducer counts audited passed stages only and reconciles pruned run_summary totals", () => {
  let card = makeCard("r-stage-fix", "Stage counts");
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Open URL" },
      { index: 2, action: "Verify metric" },
      { index: 3, action: "Optional extra" },
    ],
  });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: null });
  assert.equal(card.stages[0]?.verificationState, "executed_unverified");
  assert.equal(card.stagesPassed, 0);
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "pass",
    audit: { verdict: "pass", ok: true },
  });
  assert.equal(card.stagesPassed, 1);
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 3,
    status: "pass",
    audit: { verdict: "fail", ok: false },
  });
  assert.equal(card.stagesPassed, 1);
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: true,
    outcome: "pass",
    passed_stages: 2,
    total_stages: 2,
  });
  assert.equal(card.stagesPassed, 1);
  assert.equal(card.totalStages, 2);
});

test("live-reducer deduplicates ledger and propagates observed, verification, write tools, and failure metadata", () => {
  let card = makeCard("r-fidelity", "Evidence fidelity");
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Open hotel page" },
      { index: 2, action: "Verify booking facts" },
    ],
  });
  const titleLedger = {
    key: "page_title",
    value: "酒店预订",
    stage_index: 1,
    frame_path: "frames/ckpt_S01_settled.jpg",
    source: "model",
    verified: true,
  };
  const priceLedger = {
    key: "price",
    value: "¥55387",
    stage_index: 2,
    source: "model_visual",
    frame_path: "frames/ckpt_S02_settled.jpg",
    verified: false,
  };
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "pass",
    audit: {
      verdict: "pass",
      ok: true,
      why: "Hotel booking title and search controls are visible",
      tier: 1,
      meta: { observed: "Title 酒店预订 with domestic/overseas tabs and date fields" },
      frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [
        { point: "Hotel title visible", ok: true, observed: "酒店预订", frame_path: "frames/ckpt_S01_settled.jpg" },
      ],
    },
    ledger_entries: [titleLedger],
  });
  assert.equal(card.stages[0]?.auditObserved, "Title 酒店预订 with domestic/overseas tabs and date fields");
  assert.equal(card.stages[0]?.verificationState, "audited_pass");
  assert.deepEqual(card.stages[0]?.framePaths, ["frames/ckpt_S01_settled.jpg"]);
  assert.equal(card.stages[0]?.keyPoints?.[0]?.observed, "酒店预订");
  assert.equal(card.crossStageLedger.length, 1);

  card = reduceSkydiveEvent(card, {
    event_type: "audit_result",
    stage_index: 2,
    verdict: "inconclusive",
    why: "Spinner obscured the price",
    meta: { observed: "Loading spinner visible over totals" },
    frame_paths: ["frames/ckpt_S02_settled.jpg"],
    cross_stage_ledger: [titleLedger, priceLedger],
  });
  assert.equal(card.stages[1]?.verificationState, "audited_inconclusive");
  assert.equal(card.stages[1]?.auditObserved, "Loading spinner visible over totals");
  assert.equal(card.crossStageLedger.length, 2);

  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    wall_sec: 7.5,
    total_wall_sec: 16.25,
    failure_kind: "assertion_failed",
    attempted_write_tools: ["navigate", "navigate", "open_app"],
    passed_stages: 1,
    total_stages: 2,
    cross_stage_ledger: [titleLedger, priceLedger],
  });
  assert.equal(card.crossStageLedger.length, 2);
  assert.equal(card.crossStageLedger.find((e) => e.key === "page_title")?.verified, true);
  assert.equal(card.crossStageLedger.find((e) => e.key === "price")?.verified, false);
  assert.equal(card.totalWallSec, 16.25);
  assert.equal(card.failureKind, "assertion_failed");
  assert.deepEqual(card.attemptedWriteTools, ["navigate", "open_app"]);

  // Conflicting ledger values from different sources are both preserved.
  const conflicting = mergeCrossStageLedgerEntries(card.crossStageLedger, [
    { key: "page_title", value: "酒店预订", stageIndex: 1, framePath: null, source: "tool", verified: true },
  ]);
  assert.equal(conflicting.length, 3);

  const unaudited = reduceSkydiveEvent(makeCard("r-unaudited", "Unaudited"), {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "pass",
  });
  assert.equal(unaudited.stages[0]?.verificationState, "executed_unverified");
  assert.equal(
    deriveVerificationState({ auditPassed: null, auditVerdict: null, stageStatus: "pass" }),
    "executed_unverified",
  );

  const failed = reduceSkydiveEvent(makeCard("r-fail", "Fail"), {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    stages: [{ stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false, why: "wrong value" } }],
  });
  assert.equal(failed.failureKind, "assertion_failed");
  assert.equal(failed.stages[0]?.verificationState, "audited_fail");

  const maxSteps = reduceSkydiveEvent(makeCard("r-max-steps", "Max steps"), {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    failure_kind: "assertion_failed",
    stages: [{ stage_index: 1, status: "max_steps" }],
  });
  assert.equal(maxSteps.failureKind, "max_steps");
  assert.equal(maxSteps.isTerminal, true);

  const wallBudget = reduceSkydiveEvent(makeCard("r-wall-budget", "Wall budget"), {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    meta: { fatal_error: "wall_budget_exceeded" },
  });
  assert.equal(wallBudget.failureKind, "wall_budget_exceeded");

  const timedOut = reduceSkydiveEvent(makeCard("r-timeout", "Timeout"), {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    stages: [{ stage_index: 1, status: "timeout" }],
  });
  assert.equal(timedOut.failureKind, "timeout");

  const execError = reduceSkydiveEvent(makeCard("r-error", "Error"), {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    meta: { fatal_error: "planner crashed" },
  });
  assert.equal(execError.failureKind, "execution_error");
  assert.equal(
    deriveFailureKind({ status: "interrupted", errorText: null, stages: [], failureKind: null }),
    "interrupted",
  );

  const snapshotCard = makeCard("r-summary-snapshot", "Summary snapshot");
  applySkydiveSummarySnapshot(snapshotCard, {
    total_wall_sec: 21.5,
    failure_kind: "timeout",
    attempted_write_tools: ["tap"],
    stages: [
      {
        stage_index: 1,
        status: "fail",
        audit: { verdict: "fail", ok: false, why: "timed out", meta: { observed: "stuck spinner" } },
      },
    ],
  });
  assert.equal(snapshotCard.totalWallSec, 21.5);
  assert.equal(snapshotCard.failureKind, "timeout");
  assert.deepEqual(snapshotCard.attemptedWriteTools, ["tap"]);
  assert.equal(snapshotCard.stages[0]?.auditObserved, "stuck spinner");
  assert.equal(snapshotCard.stages[0]?.verificationState, "audited_fail");
});

test("loadRunCardFromDirectory falls back to summary.json preserving canonical fidelity fields", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-run-card-fidelity-"));
  try {
    await writeFile(
      path.join(runDir, "summary.json"),
      JSON.stringify({
        run_id: "run-summary-only",
        case_name: "Summary fallback",
        platform: "android",
        ok: false,
        outcome: "fail",
        passed_stages: 0,
        total_stages: 1,
        wall_ms: 12_000,
        has_write_action: true,
        total_wall_sec: 18.5,
        failure_kind: "assertion_failed",
        attempted_write_tools: ["open_app", "tap"],
        stages: [
          {
            stage_index: 1,
            goal: "Verify hotel page",
            status: "fail",
            audit: {
              verdict: "fail",
              ok: false,
              why: "Assertion mismatch",
              tier: 1,
              frame_paths: ["frames/ckpt_S01_settled.jpg"],
              key_points_checked: [
                { point: "Hotel title", ok: false, observed: "实际显示首页", frame_path: "frames/ckpt_S01_settled.jpg" },
              ],
              meta: { observed: "实际显示首页而非酒店预订页" },
            },
          },
        ],
        cross_stage_ledger: [
          {
            key: "page_title",
            value: "酒店预订",
            stage_index: 1,
            frame_path: "frames/ckpt_S01_settled.jpg",
            source: "model",
            verified: false,
          },
        ],
      }),
      "utf8",
    );

    const card = await loadRunCardFromDirectory(runDir);
    assert.ok(card);
    assert.equal(card.failureKind, "assertion_failed");
    assert.deepEqual(card.attemptedWriteTools, ["open_app", "tap"]);
    assert.equal(card.totalWallSec, 18.5);
    assert.equal(card.stages.length, 1);
    const stage = card.stages[0]!;
    assert.equal(stage.auditObserved, "实际显示首页而非酒店预订页");
    assert.equal(stage.verificationState, "audited_fail");
    assert.equal(stage.auditVerdict, "fail");
    assert.deepEqual(stage.framePaths, ["frames/ckpt_S01_settled.jpg"]);
    assert.equal(stage.frameRelativePath, "frames/ckpt_S01_settled.jpg");
    assert.equal(stage.keyPoints?.[0]?.observed, "实际显示首页");
    assert.equal(stage.keyPoints?.[0]?.framePath, "frames/ckpt_S01_settled.jpg");
    assert.equal(card.crossStageLedger?.[0]?.verified, false);
    assert.equal(card.crossStageLedger?.[0]?.framePath, "frames/ckpt_S01_settled.jpg");
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("loadRunCardFromDirectory and mergeCanonicalRunCardInto preserve canonical run-card fields", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-run-card-canonical-"));
  try {
    await writeFile(
      path.join(runDir, "run-card.json"),
      JSON.stringify({
        runId: "run-canonical",
        title: "Canonical card",
        status: "failed",
        outcome: "fail",
        failureKind: "execution_error",
        attemptedWriteTools: ["navigate"],
        totalWallSec: 27.4,
        hasWriteAction: false,
        stagesPassed: 0,
        totalStages: 1,
        runDirectoryPath: runDir,
        hasReportFile: false,
        stages: [
          {
            index: 1,
            mode: "s1",
            act: "Open page",
            execDone: true,
            stageStatus: "error",
            auditPassed: null,
            auditVerdict: null,
            frameRelativePath: "frames/ckpt_S01_settled.jpg",
            framePaths: ["frames/ckpt_S01_settled.jpg"],
            keyPoints: [],
            roiCrops: [],
            subActions: [],
          },
        ],
        ticks: [
          {
            id: "S1.T1",
            tick: 1,
            stage: 1,
            mode: "s1",
            verb: "click",
            actionSummary: "click 10 10",
            durationMs: 100,
            isSkip: false,
            frameRelativePath: "frames/tick_001.jpg",
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(runDir, "summary.json"),
      JSON.stringify({
        outcome: "fail",
        wall_ms: 20_000,
        meta: { setup_sec: 5.0, exec_wall_sec: 20.0 },
        stages: [
          {
            stage_index: 1,
            goal: "Open page",
            status: "error",
            audit: {
              verdict: "inconclusive",
              ok: false,
              why: "could not confirm",
              meta: { observed: "error dialog visible" },
            },
          },
        ],
      }),
      "utf8",
    );

    const card = await loadRunCardFromDirectory(runDir);
    assert.ok(card);
    assert.equal(card.failureKind, "execution_error");
    assert.deepEqual(card.attemptedWriteTools, ["navigate"]);
    assert.equal(card.totalWallSec, 27.4);
    assert.equal(card.stages[0]?.auditObserved, "error dialog visible");
    assert.equal(card.stages[0]?.verificationState, "audited_inconclusive");
    assert.equal(card.ticks[0]?.id, "S1.T1");

    const live = makeCard("run-canonical", "Live card");
    live.wallSec = 20;
    live.totalWallSec = null;
    live.hasLiveActionCues = true;
    live.stages = [
      {
        index: 1,
        mode: "s1",
        act: "Open page",
        assertText: null,
        execDone: true,
        stageStatus: "error",
        isSuperseded: false,
        auditPassed: null,
        auditVerdict: null,
        auditTier: null,
        auditReason: null,
        auditObserved: "live observed fallback",
        verificationState: "executed_unverified",
        frameRelativePath: "frames/ckpt_S01_settled.jpg",
        frameURLString: null,
        framePaths: ["frames/ckpt_S01_settled.jpg"],
        subActions: [],
        keyPoints: [],
        roiCrops: [],
        tStartSec: null,
        ckptTimeSec: null,
        tEndSec: null,
        errorText: "live stage error",
      },
    ];
    const merged = mergeCanonicalRunCardInto(live, card);
    assert.equal(merged.failureKind, "execution_error");
    assert.deepEqual(merged.attemptedWriteTools, ["navigate"]);
    assert.equal(merged.totalWallSec, 27.4);
    assert.equal(merged.ticks[0]?.id, "S1.T1");
    assert.equal(merged.stages[0]?.auditObserved, "error dialog visible");
    assert.equal(merged.stages[0]?.verificationState, "audited_inconclusive");
    assert.equal((merged.stages[0] as { errorText?: string | null }).errorText, "live stage error");
    assert.equal((merged as { wallSec?: number | null }).wallSec, 20);
    assert.equal((merged as { hasLiveActionCues?: boolean }).hasLiveActionCues, true);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("loadRunCardFromDirectory preserves canonical V2/V3 review fields, max_steps, and rewrites frame URLs", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-run-card-full-"));
  try {
    await mkdir(path.join(runDir, "frames"), { recursive: true });
    await writeFile(path.join(runDir, "frames", "ckpt_S01_settled.jpg"), Buffer.from([1, 2, 3]));
    await writeFile(path.join(runDir, "report.html"), "<html>ok</html>", "utf8");
    await writeFile(path.join(runDir, "recording.mp4"), Buffer.alloc(2048, 1));
    await writeFile(path.join(runDir, "pi-review.json"), JSON.stringify({
      verdict: "override_pass", overall_passed: true, outcome: "pass", inconclusive_count: 0, summary: "ok",
      stages: [{ stage_index: 2, original_passed: false, final_passed: true, disposition: "override_pass", reason: "confirmed", evidence_frames: ["frames/ckpt_S01_settled.jpg"], retry_video_path: "recording.mp4" }],
      retries: [{ retry_run_id: "retry-1", stage_indices: [2], passed: true, wall_sec: 2.5, video_path: "recording.mp4", summary: "retry ok" }],
    }));
    await writeFile(path.join(runDir, "strong-review.json"), JSON.stringify({
      status: "confirmed", model: "strong-m", summary: "agree", overall_correct: true,
      items: [{ stage_index: 2, reviewed_passed: true, agrees: true, reason: "ok", evidence_frames: [{ frame_path: "frames/ckpt_S01_settled.jpg", label: "S2" }] }],
    }));
    await writeFile(path.join(runDir, "run-segments.json"), JSON.stringify({
      segments: [{ segment_index: 2, segment_run_id: "seg-2", segment_label: "续段", stage_indices: [2], passed: true, wall_sec: 3.2, video_path: "recording.mp4" }],
    }));
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({
      outcome: "fail", wall_ms: 2000, total_wall_sec: 15.5, failure_kind: "assertion_failed",
      stages: [
        { stage_index: 1, goal: "Old attempt", status: "skipped", audit: { verdict: "fail", ok: false, why: "old" } },
        { stage_index: 2, goal: "Apply filters", status: "max_steps" },
      ],
    }));
    await writeFile(path.join(runDir, "run-card.json"), JSON.stringify({
      runId: "run-full", title: "Full card", status: "failed", outcome: "fail", failureKind: "assertion_failed",
      stagesPassed: 0, totalStages: 2, isTerminal: true, statusLabel: "未通过", wallSec: 2, totalWallSec: 15.5,
      inconclusiveCount: 0, attemptedWriteTools: ["click"], runDirectoryPath: runDir, hasReportFile: true,
      reportURLString: "report.html", videoURLString: "recording.mp4", posterURLString: "frames/ckpt_S01_settled.jpg",
      stages: [
        { index: 1, mode: "s1", act: "Old attempt", execDone: true, stageStatus: "skipped", isSuperseded: true, supersededByReplan: 1, auditVerdict: "fail", auditPassed: false, finalReflection: "old reflect", framePaths: [], subActions: [], keyPoints: [], roiCrops: [] },
        { index: 2, mode: "s1", act: "Apply filters", execDone: true, stageStatus: "fail", isSuperseded: false, auditPassed: null, auditVerdict: null, verificationState: "executed_unverified", auditObserved: "filters panel open", auditNeedsReview: true, auditReviewReason: "weak evidence", finalReflection: "step cap", frameRelativePath: "frames/ckpt_S01_settled.jpg", frameURLString: "frames/ckpt_S01_settled.jpg", framePaths: ["frames/ckpt_S01_settled.jpg"], keyPoints: [{ index: 1, stageIndex: 2, point: "filtered", ok: false, evidence: "e", framePath: "frames/ckpt_S01_settled.jpg", frameURLString: "frames/ckpt_S01_settled.jpg" }], roiCrops: [{ cropPath: "frames/crop.jpg", framePath: "frames/ckpt_S01_settled.jpg", boxNorm: [0, 0, 1, 1], scale: 1, purpose: "x" }], subActions: [] },
      ],
      ticks: [],
    }));
    const card = await loadRunCardFromDirectory(runDir, {
      buildRunFileUrl: (rid, rel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${rel}`,
    });
    assert.ok(card);
    assert.equal(card.isTerminal, true);
    assert.equal(card.statusLabel, "未通过");
    assert.equal(card.wallSec, 2);
    assert.equal(card.totalWallSec, 15.5);
    assert.equal(card.inconclusiveCount, 0);
    assert.equal(card.failureKind, "max_steps");
    assert.deepEqual(card.attemptedWriteTools, ["click"]);
    const stageOne = card.stages[0]!;
    assert.equal(stageOne.supersededByReplan, 1);
    assert.equal(stageOne.finalReflection, "old reflect");
    const stageTwo = card.stages[1]!;
    assert.equal(stageTwo.stageStatus, "max_steps");
    assert.equal(stageTwo.finalReflection, "step cap");
    assert.equal(stageTwo.auditObserved, "filters panel open");
    assert.equal(stageTwo.verificationState, "executed_unverified");
    assert.equal(stageTwo.auditNeedsReview, true);
    assert.equal(stageTwo.auditReviewReason, "weak evidence");
    const frameUrl = "/api/v1/reports/run-full/artifacts/frames/ckpt_S01_settled.jpg";
    assert.equal(stageTwo.frameURLString, frameUrl);
    assert.equal(stageTwo.evidenceFrame, frameUrl);
    assert.equal(stageTwo.keyPoints?.[0]?.frameURLString, frameUrl);
    assert.equal(card.posterURLString, frameUrl);
    assert.equal(card.reportURLString, "/api/v1/reports/run-full/artifacts/report.html");
    assert.equal(card.videoURLString, "/api/v1/reports/run-full/artifacts/recording.mp4");
    assert.equal(card.piReview?.stages[0]?.evidenceFrameURLs?.[0], frameUrl);
    assert.equal(card.piReview?.stages[0]?.retryVideoURLString, "/api/v1/reports/run-full/artifacts/recording.mp4");
    assert.equal(card.piReview?.retries[0]?.videoURLString, "/api/v1/reports/run-full/artifacts/recording.mp4");
    assert.equal(card.strongReview?.items[0]?.evidenceFrames?.[0]?.frameURLString, frameUrl);
    assert.equal(card.segments?.[0]?.videoURLString, "/api/v1/reports/run-full/artifacts/recording.mp4");
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("live-reducer marks skipped stages superseded and keeps canonical passed status over stale audit failure", () => {
  let card = makeCard("r-replan-status", "Replan status");
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Check A" },
      { index: 2, action: "Check B" },
    ],
  });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "skipped",
    audit: { verdict: "fail", ok: false, why: "mismatch", key_points_checked: [{ point: "A", ok: false, observed: "real value" }] },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "pass",
    audit: { verdict: "pass", ok: true, why: "ok" },
  });
  card = reduceSkydiveEvent(card, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 1, total_stages: 1 });
  assert.equal(card.stages[0]?.isSuperseded, true);
  assert.equal(card.stages[0]?.auditVerdict, "fail");
  assert.equal(card.status, "passed");
  assert.equal(card.outcome, "pass");
  assert.equal(card.failureKind, null);
  assert.equal(card.stagesPassed, 1);
});

test("runSkydiveCase prefers canonical passed run-card over stale live failed state", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-runner-canonical-"));
  try {
    const childScript = path.join(runsDir, "child.mjs");
    await writeFile(
      childScript,
      [
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        "const args = process.argv.slice(2);",
        'const runId = args[args.indexOf("--run-id") + 1];',
        'const dir = path.join(args[args.indexOf("--runs-dir") + 1], runId);',
        "const audit = { verdict: 'fail', ok: false, why: 'old assertion', meta: { observed: '101' }, frame_paths: ['frames/ckpt_S01_settled.jpg'], key_points_checked: [{ point: 'count 19', ok: false, observed: '101' }] };",
        "writeFileSync(path.join(dir, 'events.jsonl'), [",
        "  JSON.stringify({ event_type: 'run_plan', stages: [{ index: 1, action: 'Check facts' }, { index: 2, action: 'Recheck' }] }),",
        "  JSON.stringify({ event_type: 'stage_outcome', stage_index: 1, status: 'skipped', audit }),",
        "  JSON.stringify({ event_type: 'stage_outcome', stage_index: 2, status: 'pass', audit: { verdict: 'pass', ok: true, why: 'ok' } }),",
        "  JSON.stringify({ event_type: 'run_summary', ok: false, outcome: 'fail', failure_kind: 'assertion_failed', passed_stages: 0, total_stages: 2 }),",
        "].join('\\n') + '\\n');",
        "writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ run_id: runId, outcome: 'pass', passed_stages: 1, total_stages: 1, failure_kind: null, stages: [{ stage_index: 1, goal: 'Check facts', status: 'skipped', audit, final_reflection: 'old stage reflection' }, { stage_index: 2, goal: 'Recheck', status: 'pass', audit: { verdict: 'pass', ok: true, why: 'ok' } }] }));",
        "writeFileSync(path.join(dir, 'run-card.json'), JSON.stringify({ runId, title: 'Fixture', status: 'passed', outcome: 'pass', failureKind: null, stagesPassed: 1, totalStages: 1, runDirectoryPath: dir, hasReportFile: false, stages: [{ index: 1, mode: 's1', act: 'Check facts', execDone: true, stageStatus: 'skipped', isSuperseded: true, auditVerdict: 'skipped', auditPassed: null, frameRelativePath: 'frames/ckpt_S01_settled.jpg', framePaths: ['frames/ckpt_S01_settled.jpg'], keyPoints: [], roiCrops: [], subActions: [] }, { index: 2, mode: 's1', act: 'Recheck', execDone: true, stageStatus: 'pass', auditPassed: true, auditVerdict: 'pass', verificationState: 'audited_pass', frameRelativePath: null, framePaths: [], keyPoints: [], roiCrops: [], subActions: [] }], ticks: [] }));",
      ].join("\n"),
      "utf8",
    );
    const result = await runSkydiveCase({
      runsDir,
      pythonPath: process.execPath,
      runId: "run-canonical-pass",
      prompt: "Verify",
      platform: "web",
      ospBaseUrl: "http://127.0.0.1:1",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("dev-1"),
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      resolveLaunch: (req) => ({
        python: process.execPath,
        argv: [childScript, "--runs-dir", req.runsDir, "--run-id", req.runId],
      }),
    });
    assert.equal(result.status, "passed");
    assert.equal(result.outcome, "pass");
    assert.equal(result.failureKind, null);
    assert.equal(result.ok, true);
    assert.equal(result.card.failureKind, null);
    const stageOne = result.card.stages.find((stage) => stage.index === 1)!;
    assert.equal(stageOne.isSuperseded, true);
    assert.equal(stageOne.auditVerdict, "fail");
    assert.equal(stageOne.auditPassed, false);
    assert.equal(stageOne.keyPoints?.[0]?.observed, "101");
    assert.equal((stageOne as { finalReflection?: string | null }).finalReflection, "old stage reflection");
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("runSkydiveCase hydrates live card and result with canonical run-card fidelity fields", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-runner-fidelity-"));
  try {
    const childScript = path.join(runsDir, "child.mjs");
    await writeFile(
      childScript,
      [
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        "const args = process.argv.slice(2);",
        'const runId = args[args.indexOf("--run-id") + 1];',
        'const dir = path.join(args[args.indexOf("--runs-dir") + 1], runId);',
        "const stage = { stage_index: 1, goal: 'Verify facts', status: 'fail', audit: { verdict: 'fail', ok: false, why: 'mismatch', meta: { observed: 'screen says 101' }, frame_paths: ['frames/ckpt_S01_settled.jpg'] } };",
        "writeFileSync(path.join(dir, 'events.jsonl'), [",
        "  JSON.stringify({ event_type: 'run_plan', stages: [{ index: 1, action: 'Verify facts' }] }),",
        "  JSON.stringify({ event_type: 'stage_outcome', stage_index: 1, status: 'fail', audit: stage.audit }),",
        "  JSON.stringify({ event_type: 'run_summary', ok: false, outcome: 'fail', wall_ms: 2000, total_wall_sec: 12.5, failure_kind: 'assertion_failed', attempted_write_tools: ['tap'], passed_stages: 0, total_stages: 1 }),",
        "].join('\\n') + '\\n');",
        "writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ run_id: runId, platform: 'web', case_name: 'Fixture', ok: false, outcome: 'fail', wall_ms: 2000, total_wall_sec: 12.5, failure_kind: 'assertion_failed', attempted_write_tools: ['tap'], passed_stages: 0, total_stages: 1, stages: [stage], meta: { setup_sec: 4.0, exec_wall_sec: 2.0 } }));",
        "writeFileSync(path.join(dir, 'run-card.json'), JSON.stringify({ runId, title: 'Fixture', status: 'failed', outcome: 'fail', failureKind: 'assertion_failed', attemptedWriteTools: ['tap'], totalWallSec: 12.5, hasWriteAction: false, stagesPassed: 0, totalStages: 1, runDirectoryPath: dir, hasReportFile: false, stages: [{ index: 1, mode: 's1', act: 'Verify facts', execDone: true, stageStatus: 'fail', auditPassed: false, auditVerdict: 'fail', auditReason: 'mismatch', auditObserved: 'screen says 101', verificationState: 'audited_fail', frameRelativePath: 'frames/ckpt_S01_settled.jpg', framePaths: ['frames/ckpt_S01_settled.jpg'], keyPoints: [], roiCrops: [], subActions: [] }], ticks: [{ id: 'S1.T1', tick: 1, stage: 1, mode: 's1', verb: 'click', actionSummary: 'click 10 10', durationMs: 100, isSkip: false, frameRelativePath: 'frames/tick_001.jpg' }] }));",
      ].join("\n"),
      "utf8",
    );
    const result = await runSkydiveCase({
      runsDir,
      pythonPath: process.execPath,
      runId: "run-runner-fidelity",
      prompt: "Verify facts",
      platform: "web",
      ospBaseUrl: "http://127.0.0.1:1",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("dev-1"),
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      resolveLaunch: (req) => ({
        python: process.execPath,
        argv: [childScript, "--runs-dir", req.runsDir, "--run-id", req.runId],
      }),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.failureKind, "assertion_failed");
    assert.deepEqual(result.attemptedWriteTools, ["tap"]);
    assert.equal(result.totalWallSec, 12.5);
    assert.equal(result.card.failureKind, "assertion_failed");
    assert.deepEqual(result.card.attemptedWriteTools, ["tap"]);
    assert.equal(result.card.totalWallSec, 12.5);
    assert.equal(result.card.stages[0]?.auditObserved, "screen says 101");
    assert.equal(result.card.stages[0]?.verificationState, "audited_fail");
    assert.equal(result.card.ticks[0]?.id, "S1.T1");
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("runSkydiveCase preserves tick_frames/checkpoints when audit is null or empty", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-runner-b1-"));
  try {
    const childScript = path.join(runsDir, "child.mjs");
    await writeFile(
      childScript,
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        "const args = process.argv.slice(2);",
        'const runId = args[args.indexOf("--run-id") + 1];',
        'const dir = path.join(args[args.indexOf("--runs-dir") + 1], runId);',
        "mkdirSync(path.join(dir, 'frames'), { recursive: true });",
        "for (const f of ['tick_001.jpg', 'ckpt_S02_settled.jpg']) writeFileSync(path.join(dir, 'frames', f), 'jpg');",
        "writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ run_id: runId, outcome: 'inconclusive', passed_stages: 0, total_stages: 2, stages: [",
        "  { stage_index: 1, goal: 'S1', status: 'error', audit: null, tick_frames: ['frames/tick_001.jpg'] },",
        "  { stage_index: 2, goal: 'S2', status: 'fail', audit: { verdict: 'inconclusive', ok: false, frame_paths: [] }, checkpoints: [{ label: 'settled', frame_path: 'frames/ckpt_S02_settled.jpg' }] },",
        "] }));",
      ].join("\n"),
      "utf8",
    );
    const result = await runSkydiveCase({
      runsDir,
      pythonPath: process.execPath,
      runId: "run-b1-loader",
      prompt: "Check",
      platform: "web",
      ospBaseUrl: "http://127.0.0.1:1",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("dev-1"),
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      resolveLaunch: (req) => ({ python: process.execPath, argv: [childScript, "--runs-dir", req.runsDir, "--run-id", req.runId] }),
    });
    assert.deepEqual(result.card.stages[0]?.framePaths, ["frames/tick_001.jpg"]);
    assert.deepEqual(result.card.stages[1]?.framePaths, ["frames/ckpt_S02_settled.jpg"]);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});
