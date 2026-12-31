import assert from "node:assert/strict";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import {
  applySkydiveEvent,
  countInconclusiveStages,
  createInitialRunCard,
  extractVisualCueFromTickEvent,
  reduceSkydiveEvent,
  resolveRunStatus,
} from "../src/skydive/live-reducer.ts";
import { extractRunForensics, parseForensicsSummary } from "../src/skydive/forensics-summary.ts";
import { buildSkydiveCliArgs } from "../src/skydive/runner.ts";

test("live-reducer preserves three-state verdicts and latches hasWriteAction", () => {
  let card = createInitialRunCard({
    runId: "r-1",
    title: "Check login flow",
    runDirectoryPath: "/tmp/r-1",
  });
  const progress: string[] = [];

  const ctx = { onProgress: (p: { text: string }) => progress.push(p.text) };
  card = reduceSkydiveEvent(
    card,
    {
      event_type: "run_plan",
      stages: [
        { index: 1, act: "Open app" },
        { index: 2, act: "Verify badge" },
      ],
    },
    ctx,
  );
  assert.equal(card.status, "running");
  assert.equal(card.totalStages, 2);

  card = reduceSkydiveEvent(card, { event_type: "tool", tool_name: "navigate", read_only: false }, ctx);
  assert.equal(card.hasWriteAction, true);

  card = reduceSkydiveEvent(card, { event_type: "audit_result", stage_index: 1, verdict: "pass", passed: true }, ctx);
  card = reduceSkydiveEvent(
    card,
    {
      event_type: "audit_result",
      stage_index: 2,
      verdict: "inconclusive",
      reason: "Spinner obscured badge",
    },
    ctx,
  );
  assert.equal(card.stagesPassed, 1);
  assert.equal(countInconclusiveStages(card), 1);

  card = reduceSkydiveEvent(card, { event_type: "run_done", ok: true, outcome: "pass" }, ctx);
  assert.equal(card.status, "inconclusive");
  assert.equal(card.outcome, "inconclusive");
  assert.equal(progress.length, 5);
});

test("resolveRunStatus prefers fail over inconclusive when a stage explicitly fails", () => {
  assert.equal(
    resolveRunStatus({
      ok: false,
      rawOutcome: "fail",
      reportedInconclusiveCount: 1,
    }),
    "failed",
  );
  assert.equal(resolveRunStatus({ ok: true, rawOutcome: "pass" }), "passed");
});

test("live-reducer reads canonical run_plan stages[].action and run_summary meta fields", () => {
  let card = createInitialRunCard({ runId: "r-2", title: "Canonical", runDirectoryPath: "/tmp/r-2" });
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [{ index: 1, action: "Open settings" }],
  });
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
  assert.equal(
    buildSkydiveCliArgs({ ...baseReq, saveVideo: false }, "/tmp/goal.txt", "r-2").includes("--save-video"),
    false,
  );
});

test("forensics-summary collects setup_forensics, stages[], and nested supplement status/reason", () => {
  const nested = parseForensicsSummary(
    {
      path: "forensics/stage_2.json",
      supplement: { status: "partial", reason: "page_reloaded" },
    },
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
        {
          stage_index: 1,
          forensicsPath: "forensics/stage_1.json",
          forensicsSummary: { http_errors: ["500 /api"] },
        },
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

  const realClick = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_raw: "click 395 73",
    action_verb: "click",
    action_args: { x: 395, y: 73 },
    meta: { coord_space: "pixel", frame_width: 1470, frame_height: 827 },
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
    meta: { coord_space: "pixel", frame_width: 1470, frame_height: 827 },
  });
  assert.equal(realDrag?.kind, "swipe");
  assert.ok(realDrag && Math.abs(realDrag.nx - 600 / 1470) < 1e-6);
  assert.ok(realDrag && Math.abs(realDrag.nx2! - 1160 / 1470) < 1e-6);

  const realLongPress = extractVisualCueFromTickEvent({
    event_type: "tick",
    action_verb: "long_press",
    action_args: { x: 666, y: 469, duration_ms: 650 },
    meta: { coord_space: "pixel", frame_width: 1470, frame_height: 827 },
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
  let cueCard = createInitialRunCard({ runId: "r-cue", title: "Cue dedupe", runDirectoryPath: "/tmp/r-cue" });
  cueCard = reduceSkydiveEvent(
    cueCard,
    {
      event_type: "action_cue",
      action_verb: "click",
      action_args: { x: 245, y: 143 },
      meta: { coord_space: "pixel", frame_width: 1470, frame_height: 827 },
    },
    { onVisualCue: (c) => cuesEmitted.push({ nx: c.nx, ny: c.ny }) },
  );
  cueCard = reduceSkydiveEvent(
    cueCard,
    {
      event_type: "tick",
      action_verb: "click",
      action_args: { x: 245, y: 143 },
      meta: { coord_space: "pixel", frame_width: 1470, frame_height: 827 },
    },
    { onVisualCue: (c) => cuesEmitted.push({ nx: c.nx, ny: c.ny }) },
  );
  assert.equal(cuesEmitted.length, 1);
  assert.equal(cueCard.ticks.length, 1);

  const customSeen: string[] = [];
  const progressSeen: string[] = [];
  const card = createInitialRunCard({ runId: "r-hook", title: "Hooks", runDirectoryPath: "/tmp/r-hook" });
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

test("live-reducer counts action-only passed stages and reconciles pruned run_summary totals", () => {
  let card = createInitialRunCard({ runId: "r-stage-fix", title: "Stage counts", runDirectoryPath: "/tmp/r-stage-fix" });
  card = reduceSkydiveEvent(card, {
    event_type: "run_plan",
    stages: [
      { index: 1, action: "Open URL" },
      { index: 2, action: "Verify metric" },
      { index: 3, action: "Optional extra" },
    ],
  });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: null });
  assert.equal(card.stagesPassed, 1);
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 2,
    status: "pass",
    audit: { verdict: "pass", ok: true },
  });
  assert.equal(card.stagesPassed, 2);
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 3,
    status: "pass",
    audit: { verdict: "fail", ok: false },
  });
  assert.equal(card.stagesPassed, 2);
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: true,
    outcome: "pass",
    passed_stages: 2,
    total_stages: 2,
  });
  assert.equal(card.stagesPassed, 2);
  assert.equal(card.totalStages, 2);
});
