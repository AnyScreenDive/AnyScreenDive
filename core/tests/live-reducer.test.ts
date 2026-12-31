import assert from "node:assert/strict";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import {
  countInconclusiveStages,
  createInitialRunCard,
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
