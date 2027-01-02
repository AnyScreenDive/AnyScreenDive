import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { computePiSummaryReserveSec, MIN_VIABLE_SKYDIVE_WALL_SEC, resolveEffectiveSkydiveMaxWallSec } from "../src/skydive/budget.ts";
import { extractRunForensics, parseForensicsSummary } from "../src/skydive/forensics-summary.ts";
import {
  applySkydiveEvent, applySkydiveSummarySnapshot, countInconclusiveStages, createInitialRunCard,
  deriveFailureKind, deriveVerificationState, extractVisualCueFromTickEvent, mergeCrossStageLedgerEntries,
  reduceSkydiveEvent, resolveRunStatus,
} from "../src/skydive/live-reducer.ts";
import { listRunHistory } from "../src/skydive/report-history.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto } from "../src/skydive/run-card-loader.ts";
import { hasValidMp4MoovBox } from "../src/skydive/runner-process.ts";
import { buildSkydiveCliArgs, runSkydiveCase } from "../src/skydive/runner.ts";

const makeCard = (runId: string, title = runId) => createInitialRunCard({ runId, title, runDirectoryPath: `/tmp/${runId}` });
const baseCliReq = {
  prompt: "Check home", runsDir: "/tmp/runs", ospBaseUrl: "http://127.0.0.1:19627",
  pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web",
  llm: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
};

async function runFixtureChild(prefix: string, runId: string, scriptLines: string[]) {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const child = path.join(runsDir, "child.mjs");
  await writeFile(child, scriptLines.join("\n"), "utf8");
  try {
    return await runSkydiveCase({
      ...baseCliReq, runsDir, pythonPath: process.execPath, runId,
      resolveLaunch: (req) => ({ python: process.execPath, argv: [child, "--runs-dir", req.runsDir, "--run-id", req.runId] }),
    });
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
}

test("live-reducer preserves three-state verdicts, pending states, replans, and latches hasWriteAction", () => {
  const progress: string[] = [];
  const ctx = { onProgress: (p: { text: string }) => progress.push(p.text) };
  let card = reduceSkydiveEvent(makeCard("r-1", "Login"), { event_type: "run_plan", stages: [{ index: 1, act: "Open app" }, { index: 2, act: "Verify badge" }] }, ctx);
  card = reduceSkydiveEvent(card, { event_type: "tool", tool_name: "navigate", read_only: false }, ctx);
  card = reduceSkydiveEvent(card, { event_type: "audit_result", stage_index: 1, verdict: "pass", passed: true }, ctx);
  card = reduceSkydiveEvent(card, { event_type: "audit_result", stage_index: 2, verdict: "inconclusive", reason: "Spinner" }, ctx);
  assert.deepEqual([card.hasWriteAction, card.stagesPassed, countInconclusiveStages(card)], [true, 1, 1]);
  card = reduceSkydiveEvent(card, { event_type: "run_done", ok: true, outcome: "pass" }, ctx);
  assert.deepEqual([card.status, card.outcome, progress.length], ["inconclusive", "inconclusive", 5]);

  assert.equal(resolveRunStatus({ ok: false, rawOutcome: "fail", reportedInconclusiveCount: 1 }), "failed");
  assert.equal(resolveRunStatus({ ok: true, rawOutcome: "pass" }), "passed");

  // Pending stages stay free of executed_unverified until execution completes.
  let pending = reduceSkydiveEvent(makeCard("r-pending"), { event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Verify" }] });
  assert.equal(pending.stages.every((s) => !s.execDone && s.verificationState !== "executed_unverified"), true);
  pending = reduceSkydiveEvent(pending, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  pending = reduceSkydiveEvent(pending, { event_type: "run_summary", ok: false, outcome: "fail", passed_stages: 0, total_stages: 2 });
  assert.deepEqual([pending.stages[0]?.verificationState, pending.stages[1]?.verificationState], ["executed_unverified", undefined]);

  // Skipped stages are superseded without masking canonical passed status.
  let replan = reduceSkydiveEvent(makeCard("r-replan"), { event_type: "run_plan", stages: [{ index: 1, action: "A" }, { index: 2, action: "B" }] });
  replan = reduceSkydiveEvent(replan, { event_type: "stage_outcome", stage_index: 1, status: "skipped", audit: { verdict: "fail", ok: false, why: "mismatch" } });
  replan = reduceSkydiveEvent(replan, { event_type: "stage_outcome", stage_index: 2, status: "pass", audit: { verdict: "pass", ok: true, why: "ok" } });
  replan = reduceSkydiveEvent(replan, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 1, total_stages: 1 });
  assert.deepEqual([replan.stages[0]?.isSuperseded, replan.status, replan.failureKind, replan.stagesPassed], [true, "passed", null, 1]);

  // Stage counts count audited passes only and reconcile pruned run_summary totals.
  let counted = reduceSkydiveEvent(makeCard("r-cnt"), { event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Verify" }, { index: 3, action: "Extra" }] });
  counted = reduceSkydiveEvent(counted, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: null });
  counted = reduceSkydiveEvent(counted, { event_type: "stage_outcome", stage_index: 2, status: "pass", audit: { verdict: "pass", ok: true } });
  counted = reduceSkydiveEvent(counted, { event_type: "stage_outcome", stage_index: 3, status: "pass", audit: { verdict: "fail", ok: false } });
  counted = reduceSkydiveEvent(counted, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 2, total_stages: 2 });
  assert.deepEqual([counted.stages[0]?.verificationState, counted.stagesPassed, counted.totalStages], ["executed_unverified", 1, 2]);
});

test("budget helpers reserve Pi summary headroom and always emit strict positive integer --max-wall-sec", () => {
  assert.equal(resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 217.259 }).effectiveMaxWallSec, 217);
  const clamped = resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_059_987.4, nowMs: 1_000_000 });
  assert.deepEqual([clamped.effectiveMaxWallSec, clamped.sufficient, clamped.minRequiredSec], [44, true, MIN_VIABLE_SKYDIVE_WALL_SEC + 15]);
  assert.equal(resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 0.2 }).effectiveMaxWallSec, 1);
  assert.deepEqual(
    [resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_033_000, nowMs: 1_000_000 }).sufficient,
     resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_035_000, nowMs: 1_000_000 }).effectiveMaxWallSec,
     resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_030_000, nowMs: 1_000_000, minViableWallSec: 10 }).effectiveMaxWallSec],
    [false, 20, 15],
  );
  // Pi-orchestrated reserve scales cleanly: 15s (<=60s), 30s (120s), 38s (150s), 45s (>=180s).
  assert.deepEqual([30, 60, 120, 150, 180, 300].map(computePiSummaryReserveSec), [15, 15, 30, 38, 45, 45]);
  const pi120 = resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_120_000, nowMs: 1_000_000, piOrchestrated: true });
  const pi180 = resolveEffectiveSkydiveMaxWallSec({ requestedMaxWallSec: 600, deadlineMs: 1_180_000, nowMs: 1_000_000, piOrchestrated: true, taskTimeoutSec: 180 });
  assert.deepEqual([pi120.effectiveMaxWallSec, pi120.minRequiredSec, pi180.effectiveMaxWallSec], [90, 50, 135]);

  const args = buildSkydiveCliArgs({ ...baseCliReq, maxWallSec: 217.9 }, "/tmp/goal.txt", "r-int");
  assert.equal(args[args.indexOf("--max-wall-sec") + 1], "217");
  assert.equal(buildSkydiveCliArgs(baseCliReq, "/tmp/goal.txt", "r-2").includes("--save-video"), true);
  assert.equal(buildSkydiveCliArgs({ ...baseCliReq, saveVideo: false }, "/tmp/goal.txt", "r-2").includes("--save-video"), false);
  assert.equal(buildSkydiveCliArgs({ ...baseCliReq, maxWallSec: 600, deadlineMs: 1_060_000 }, "/tmp/goal.txt", "r-2", 1_000_000).at(buildSkydiveCliArgs({ ...baseCliReq, maxWallSec: 600, deadlineMs: 1_060_000 }, "/tmp/goal.txt", "r-2", 1_000_000).indexOf("--max-wall-sec") + 1), "45");
  const multiArgs = buildSkydiveCliArgs({ ...baseCliReq, targetPackage: "com.example.a", involvedApps: ["com.example.a", "com.example.b"], preOpenApp: true }, "/tmp/goal.txt", "r-m");
  assert.equal(multiArgs[multiArgs.indexOf("--package") + 1], "com.example.a");
  assert.equal(multiArgs[multiArgs.indexOf("--involved-apps") + 1], "com.example.a,com.example.b");
  assert.equal(multiArgs.includes("--pre-open-app"), true);
  assert.equal(buildSkydiveCliArgs({ ...baseCliReq, preOpenApp: false }, "/tmp/goal.txt", "r-np").includes("--no-pre-open-app"), true);
  assert.equal(buildSkydiveCliArgs({ ...baseCliReq, targetPackage: "" }, "/tmp/goal.txt", "r-w").includes("--package"), false);
});

test("canonical run_plan/meta fields, forensics-summary, visual cues, and extension hooks work cleanly", () => {
  let metaCard = reduceSkydiveEvent(makeCard("r-2"), { event_type: "run_plan", stages: [{ index: 1, action: "Open settings" }] });
  metaCard = reduceSkydiveEvent(metaCard, { event_type: "run_summary", ok: false, outcome: "fail", wall_ms: 2500, recording_path: "recording.mp4", meta: { token_usage: { prompt_tokens: 10, completion_tokens: 5 }, fatal_error: "wall_budget_exceeded" } });
  assert.deepEqual([metaCard.stages[0]?.act, metaCard.wallSec, metaCard.hasVideo, metaCard.errorText], ["Open settings", 2.5, true, "wall_budget_exceeded"]);
  assert.deepEqual(metaCard.tokenUsage, { input: 10, output: 5, cached: null });

  const nested = parseForensicsSummary({ path: "forensics/stage_2.json", supplement: { status: "partial", reason: "page_reloaded" } }, 2, "/tmp/run");
  assert.deepEqual([nested?.stageIndex, nested?.supplementStatus, nested?.supplementReason], [2, "partial", "page_reloaded"]);
  const extracted = extractRunForensics({
    setup_forensics: { path: "forensics/stage_0.json", console_errors: ["boot warn"] },
    forensics: [{ stage_index: 2, path: "forensics/stage_2_old.json" }],
    stages: [{ index: 2, forensics_path: "forensics/stage_2.json", forensics_summary: { console_errors: ["boom"], supplement: { status: "ok", reason: "captured" } } }, { stage_index: 1, forensicsPath: "forensics/stage_1.json", forensicsSummary: { http_errors: ["500 /api"] } }],
    forensics_summary: { stage_index: 9, path: "forensics/ignored.json" },
  }, "/tmp/run");
  assert.deepEqual(extracted.map((f) => f.stageIndex), [0, 1, 2]);
  assert.deepEqual([extracted[1]?.httpErrors, extracted[2]?.supplementStatus], [["500 /api"], "ok"]);
  assert.equal(extractRunForensics({ forensics_summary: { stage_index: 3, supplement_status: "top", supplement: { status: "nested", reason: "r1" } }, forensics_path: "forensics/stage_3.json" }, "/tmp/run")[0]?.supplementReason, "r1");

  const pixelMeta = { coord_space: "pixel", frame_width: 1470, frame_height: 827 };
  assert.deepEqual(extractVisualCueFromTickEvent({ action: { verb: "tap", nx: 0.5, ny: 0.25 }, summary: "Tap login" }, { width: 800, height: 1000 }), { type: "visual_cue", kind: "tap", x: 400, y: 250, nx: 0.5, ny: 0.25, frameWidth: 800, frameHeight: 1000, label: "Tap login" });
  assert.equal(extractVisualCueFromTickEvent({ verb: "wait" }), null);
  const click = extractVisualCueFromTickEvent({ event_type: "tick", action_verb: "click", action_args: { x: 395, y: 73 }, meta: pixelMeta });
  const drag = extractVisualCueFromTickEvent({ event_type: "tick", action_verb: "drag", action_args: { x1: 600, y1: 763, x2: 1160, y2: 763 }, meta: pixelMeta });
  const norm = extractVisualCueFromTickEvent({ event_type: "tick", action_verb: "tap", action_args: { x: 500, y: 250 }, meta: { coord_space: "normalized" } });
  assert.ok(click && Math.abs(click.nx - 395 / 1470) < 1e-6 && drag?.kind === "swipe" && norm?.nx === 0.5 && norm?.ny === 0.25);

  const cues: unknown[] = [];
  const cueCtx = { onVisualCue: (c: unknown) => cues.push(c) };
  let cueCard = reduceSkydiveEvent(makeCard("r-cue"), { event_type: "action_cue", action_verb: "click", action_args: { x: 245, y: 143 }, meta: pixelMeta }, cueCtx);
  cueCard = reduceSkydiveEvent(cueCard, { event_type: "tick", action_verb: "click", action_args: { x: 245, y: 143 }, meta: pixelMeta }, cueCtx);
  assert.deepEqual([cues.length, cueCard.ticks.length], [1, 1]);

  const customSeen: string[] = [];
  const progressSeen: string[] = [];
  const hookCard = makeCard("r-hook");
  applySkydiveEvent(hookCard, { event_type: "vendor_metric" }, { onCustomEvent: (_c, k) => customSeen.push(k) });
  applySkydiveEvent(hookCard, { event_type: "run_done", ok: true, outcome: "pass" }, { resolveOutcome: () => "inconclusive", formatStatusLabel: (s) => `LABEL:${s}`, formatProgressText: (p, t) => `[${p}] ${t}`, onProgress: (u) => progressSeen.push(u.text) });
  assert.deepEqual([customSeen, hookCard.status, progressSeen], [["vendor_metric"], "inconclusive", ["[done] Run LABEL:inconclusive"]]);
});

test("live-reducer deduplicates ledger and classifies failure kinds accurately", () => {
  const titleLedger = { key: "page_title", value: "酒店预订", stage_index: 1, frame_path: "frames/ckpt_S01_settled.jpg", source: "model", verified: true };
  const priceLedger = { key: "price", value: "¥55387", stage_index: 2, source: "model_visual", frame_path: "frames/ckpt_S02_settled.jpg", verified: false };
  let card = reduceSkydiveEvent(makeCard("r-fid"), { event_type: "run_plan", stages: [{ index: 1, action: "Open" }, { index: 2, action: "Verify" }] });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true, why: "ok", meta: { observed: "Title 酒店预订" }, frame_paths: ["frames/ckpt_S01_settled.jpg"], key_points_checked: [{ point: "title", ok: true, observed: "酒店预订", frame_path: "frames/ckpt_S01_settled.jpg" }] }, ledger_entries: [titleLedger] });
  card = reduceSkydiveEvent(card, { event_type: "audit_result", stage_index: 2, verdict: "inconclusive", why: "Spinner", meta: { observed: "Loading" }, frame_paths: ["frames/ckpt_S02_settled.jpg"], cross_stage_ledger: [titleLedger, priceLedger] });
  card = reduceSkydiveEvent(card, { event_type: "run_summary", ok: false, outcome: "fail", wall_sec: 7.5, total_wall_sec: 16.25, failure_kind: "assertion_failed", attempted_write_tools: ["navigate", "navigate", "open_app"], passed_stages: 1, total_stages: 2, cross_stage_ledger: [titleLedger, priceLedger] });
  assert.deepEqual([card.crossStageLedger.length, card.totalWallSec, card.failureKind, card.attemptedWriteTools], [2, 16.25, "assertion_failed", ["navigate", "open_app"]]);
  assert.equal(mergeCrossStageLedgerEntries(card.crossStageLedger, [{ key: "page_title", value: "酒店预订", stageIndex: 1, framePath: null, source: "tool", verified: true }]).length, 3);
  assert.equal(deriveVerificationState({ auditPassed: null, auditVerdict: null, stageStatus: "pass" }), "executed_unverified");

  const cases: Array<[Record<string, unknown>, string | null]> = [
    [{ stages: [{ stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false } }] }, "assertion_failed"],
    [{ failure_kind: "assertion_failed", stages: [{ stage_index: 1, status: "max_steps" }] }, "max_steps"],
    [{ meta: { fatal_error: "wall_budget_exceeded" } }, "wall_budget_exceeded"],
    [{ stages: [{ stage_index: 1, status: "timeout" }] }, "timeout"],
    [{ meta: { fatal_error: "planner crashed" } }, "execution_error"],
  ];
  for (const [ev, expected] of cases) {
    assert.equal(reduceSkydiveEvent(makeCard("r-k"), { event_type: "run_summary", ok: false, outcome: "fail", ...ev }).failureKind, expected);
  }
  assert.equal(deriveFailureKind({ status: "interrupted", errorText: null, stages: [], failureKind: null }), "interrupted");

  const snap = applySkydiveSummarySnapshot(makeCard("r-snap"), { total_wall_sec: 21.5, failure_kind: "timeout", attempted_write_tools: ["tap"], stages: [{ stage_index: 1, status: "fail", audit: { verdict: "fail", ok: false, why: "t", meta: { observed: "spinner" } } }] });
  assert.deepEqual([snap.totalWallSec, snap.failureKind, snap.attemptedWriteTools, snap.stages[0]?.auditObserved], [21.5, "timeout", ["tap"], "spinner"]);
});

test("loadRunCardFromDirectory preserves summary fallback, canonical V2/V3 review fields, max_steps, and URL rewrites", async () => {
  const sumDir = await mkdtemp(path.join(os.tmpdir(), "asd-rc-sum-"));
  const fullDir = await mkdtemp(path.join(os.tmpdir(), "asd-rc-full-"));
  try {
    await writeFile(path.join(sumDir, "summary.json"), JSON.stringify({
      run_id: "r-sum", outcome: "fail", ok: false, passed_stages: 0, total_stages: 1, wall_ms: 12_000, has_write_action: true, total_wall_sec: 18.5, failure_kind: "assertion_failed", attempted_write_tools: ["open_app", "tap"],
      stages: [{ stage_index: 1, goal: "Hotel", status: "fail", audit: { verdict: "fail", ok: false, why: "mismatch", frame_paths: ["frames/ckpt_S01_settled.jpg"], key_points_checked: [{ point: "Hotel", ok: false, observed: "home", frame_path: "frames/ckpt_S01_settled.jpg" }], meta: { observed: "home page" } } }],
      cross_stage_ledger: [{ key: "page_title", value: "Hotel", stage_index: 1, frame_path: "frames/ckpt_S01_settled.jpg", source: "model", verified: false }],
    }));
    const sCard = await loadRunCardFromDirectory(sumDir);
    assert.deepEqual([sCard?.failureKind, sCard?.attemptedWriteTools, sCard?.totalWallSec, sCard?.stages[0]?.auditObserved, sCard?.crossStageLedger?.[0]?.verified], ["assertion_failed", ["open_app", "tap"], 18.5, "home page", false]);

    await mkdir(path.join(fullDir, "frames"), { recursive: true });
    await writeFile(path.join(fullDir, "frames", "ckpt_S01_settled.jpg"), Buffer.from([1, 2, 3]));
    await writeFile(path.join(fullDir, "report.html"), "<html>ok</html>");
    await writeFile(path.join(fullDir, "recording.mp4"), Buffer.alloc(2048, 1));
    await writeFile(path.join(fullDir, "pi-review.json"), JSON.stringify({ verdict: "override_pass", overall_passed: true, outcome: "pass", inconclusive_count: 0, summary: "ok", stages: [{ stage_index: 2, original_passed: false, final_passed: true, disposition: "override_pass", reason: "ok", evidence_frames: ["frames/ckpt_S01_settled.jpg"], retry_video_path: "recording.mp4" }], retries: [{ retry_run_id: "retry-1", stage_indices: [2], passed: true, wall_sec: 2.5, video_path: "recording.mp4", summary: "ok" }] }));
    await writeFile(path.join(fullDir, "strong-review.json"), JSON.stringify({ status: "confirmed", model: "strong-m", summary: "agree", overall_correct: true, items: [{ stage_index: 2, reviewed_passed: true, agrees: true, reason: "ok", evidence_frames: [{ frame_path: "frames/ckpt_S01_settled.jpg", label: "S2" }] }] }));
    await writeFile(path.join(fullDir, "run-segments.json"), JSON.stringify({ segments: [{ segment_index: 2, segment_run_id: "seg-2", segment_label: "Part 2", stage_indices: [2], passed: true, wall_sec: 3.2, video_path: "recording.mp4" }] }));
    await writeFile(path.join(fullDir, "summary.json"), JSON.stringify({ outcome: "fail", wall_ms: 2000, total_wall_sec: 15.5, failure_kind: "assertion_failed", stages: [{ stage_index: 1, goal: "Old", status: "skipped", audit: { verdict: "fail", ok: false } }, { stage_index: 2, goal: "Filter", status: "max_steps" }] }));
    await writeFile(path.join(fullDir, "run-card.json"), JSON.stringify({
      runId: "run-full", title: "Full", status: "failed", outcome: "fail", failureKind: "assertion_failed", stagesPassed: 0, totalStages: 2, isTerminal: true, statusLabel: "Failed", wallSec: 2, totalWallSec: 15.5, attemptedWriteTools: ["click"], runDirectoryPath: fullDir, hasReportFile: true, reportURLString: "report.html", videoURLString: "recording.mp4", posterURLString: "frames/ckpt_S01_settled.jpg", ticks: [{ id: "S1.T1", tick: 1, stage: 1, mode: "s1", verb: "click", actionSummary: "c", durationMs: 10, isSkip: false, frameRelativePath: "frames/ckpt_S01_settled.jpg" }],
      stages: [{ index: 1, mode: "s1", act: "Old", execDone: true, stageStatus: "skipped", isSuperseded: true, supersededByReplan: 1, finalReflection: "old", framePaths: [], subActions: [], keyPoints: [], roiCrops: [] }, { index: 2, mode: "s1", act: "Filter", execDone: true, stageStatus: "fail", verificationState: "executed_unverified", auditObserved: "panel open", auditNeedsReview: true, auditReviewReason: "weak", finalReflection: "cap", frameRelativePath: "frames/ckpt_S01_settled.jpg", frameURLString: "frames/ckpt_S01_settled.jpg", framePaths: ["frames/ckpt_S01_settled.jpg"], keyPoints: [{ index: 1, stageIndex: 2, point: "f", ok: false, evidence: "e", framePath: "frames/ckpt_S01_settled.jpg", frameURLString: "frames/ckpt_S01_settled.jpg" }], roiCrops: [], subActions: [] }],
    }));
    const fCard = await loadRunCardFromDirectory(fullDir, { buildRunFileUrl: (rid, rel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${rel}` });
    const frameUrl = "/api/v1/reports/run-full/artifacts/frames/ckpt_S01_settled.jpg";
    assert.deepEqual([fCard?.failureKind, fCard?.stages[0]?.supersededByReplan, fCard?.stages[1]?.stageStatus, fCard?.stages[1]?.frameURLString, fCard?.piReview?.retries[0]?.videoURLString, fCard?.strongReview?.items[0]?.evidenceFrames?.[0]?.frameURLString, fCard?.segments?.[0]?.videoURLString], ["max_steps", 1, "max_steps", frameUrl, "/api/v1/reports/run-full/artifacts/recording.mp4", frameUrl, "/api/v1/reports/run-full/artifacts/recording.mp4"]);

    const live = makeCard("run-full"); live.wallSec = 20; live.hasLiveActionCues = true;
    const merged = mergeCanonicalRunCardInto(live, fCard!);
    assert.deepEqual([merged.outcome, merged.failureKind, merged.ticks[0]?.id, (merged as { wallSec?: number }).wallSec, (merged as { hasLiveActionCues?: boolean }).hasLiveActionCues], ["pass", null, "S1.T1", 2, true]);
  } finally {
    await Promise.all([rm(sumDir, { recursive: true, force: true }), rm(fullDir, { recursive: true, force: true })]);
  }
});

test("runSkydiveCase honors canonical run-card status, fidelity fields, and fallback tick_frames/checkpoints", async () => {
  const passRes = await runFixtureChild("asd-rc-pass-", "run-canonical-pass", [
    'import { writeFileSync } from "node:fs"; import path from "node:path";',
    'const args = process.argv.slice(2); const runId = args[args.indexOf("--run-id") + 1]; const dir = path.join(args[args.indexOf("--runs-dir") + 1], runId);',
    'const audit = { verdict: "fail", ok: false, why: "old", meta: { observed: "101" }, frame_paths: ["frames/s1.jpg"], key_points_checked: [{ point: "count", ok: false, observed: "101" }] };',
    'writeFileSync(path.join(dir, "events.jsonl"), [JSON.stringify({ event_type: "run_plan", stages: [{ index: 1, action: "A" }, { index: 2, action: "B" }] }), JSON.stringify({ event_type: "stage_outcome", stage_index: 1, status: "skipped", audit }), JSON.stringify({ event_type: "run_summary", ok: false, outcome: "fail", failure_kind: "assertion_failed" })].join("\\n") + "\\n");',
    'writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ run_id: runId, outcome: "pass", passed_stages: 1, total_stages: 1, stages: [{ stage_index: 1, goal: "A", status: "skipped", audit, final_reflection: "old ref" }, { stage_index: 2, goal: "B", status: "pass", audit: { verdict: "pass", ok: true } }] }));',
    'writeFileSync(path.join(dir, "run-card.json"), JSON.stringify({ runId, title: "F", status: "passed", outcome: "pass", failureKind: null, stagesPassed: 1, totalStages: 1, runDirectoryPath: dir, hasReportFile: false, stages: [{ index: 1, mode: "s1", act: "A", execDone: true, stageStatus: "skipped", isSuperseded: true, framePaths: ["frames/s1.jpg"], keyPoints: [], roiCrops: [], subActions: [] }, { index: 2, mode: "s1", act: "B", execDone: true, stageStatus: "pass", auditPassed: true, auditVerdict: "pass", verificationState: "audited_pass", framePaths: [], keyPoints: [], roiCrops: [], subActions: [] }], ticks: [] }));',
  ]);
  assert.deepEqual([passRes.status, passRes.outcome, passRes.failureKind, passRes.ok], ["passed", "pass", null, true]);
  assert.equal((passRes.card.stages[0] as { finalReflection?: string | null }).finalReflection, "old ref");

  const b1Res = await runFixtureChild("asd-rc-b1-", "run-b1-loader", [
    'import { mkdirSync, writeFileSync } from "node:fs"; import path from "node:path";',
    'const args = process.argv.slice(2); const runId = args[args.indexOf("--run-id") + 1]; const dir = path.join(args[args.indexOf("--runs-dir") + 1], runId);',
    'mkdirSync(path.join(dir, "frames"), { recursive: true }); for (const f of ["tick_001.jpg", "ckpt_S02_settled.jpg"]) writeFileSync(path.join(dir, "frames", f), "jpg");',
    'writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ run_id: runId, outcome: "inconclusive", total_wall_sec: 12.5, attempted_write_tools: ["tap"], total_stages: 2, stages: [{ stage_index: 1, goal: "S1", status: "error", audit: null, tick_frames: ["frames/tick_001.jpg"] }, { stage_index: 2, goal: "S2", status: "fail", audit: { verdict: "inconclusive", ok: false, frame_paths: [] }, checkpoints: [{ label: "settled", frame_path: "frames/ckpt_S02_settled.jpg" }] }] }));',
  ]);
  assert.deepEqual([b1Res.totalWallSec, b1Res.attemptedWriteTools, b1Res.card.stages[0]?.framePaths, b1Res.card.stages[1]?.framePaths], [12.5, ["tap"], ["frames/tick_001.jpg"], ["frames/ckpt_S02_settled.jpg"]]);
});

test("replan clears stale errors/durations, hasValidMp4MoovBox checks ftyp+moov, and listRunHistory stays accurate", async () => {
  // Replan cleanliness
  let card = reduceSkydiveEvent(makeCard("r-rp"), { event_type: "run_plan", stages: [{ index: 1, action: "Old A" }, { index: 2, action: "Old B" }] });
  card.errorText = "stale error";
  card.stages[0]!.errorText = "s1 boom";
  card.stages[0]!.tEndSec = 9.5;
  card.stages[1]!.tStartSec = 9.5;
  card = reduceSkydiveEvent(card, { event_type: "run_plan", replan_index: 2, stages: [{ index: 1, action: "New A" }, { index: 3, action: "New C" }] });
  assert.deepEqual([card.errorText, card.totalStages, card.stages.find((s) => s.index === 1)?.errorText, card.stages.find((s) => s.index === 1)?.tEndSec], [null, 2, null, null]);
  const oldS2 = card.stages.find((s) => s.index === 2);
  assert.deepEqual([oldS2?.isSuperseded, oldS2?.supersededByReplan, oldS2?.errorText, oldS2?.tStartSec], [true, 2, null, null]);

  // Real MP4 box validation (including 64-bit largesize mdat)
  const makeBox = (type: string, payloadLen: number, large = false): Buffer => {
    if (!large) {
      const b = Buffer.alloc(8 + payloadLen);
      b.writeUInt32BE(b.length, 0);
      b.write(type, 4, "ascii");
      return b;
    }
    const b = Buffer.alloc(16 + payloadLen);
    b.writeUInt32BE(1, 0);
    b.write(type, 4, "ascii");
    b.writeBigUInt64BE(BigInt(b.length), 8);
    return b;
  };
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-mp4-hist-"));
  try {
    const fValid = path.join(tmpDir, "valid.mp4");
    const fLarge = path.join(tmpDir, "large.mp4");
    const fNoMoov = path.join(tmpDir, "nomoov.mp4");
    const fEmptyMoov = path.join(tmpDir, "empty-moov.mp4");
    const fGarbage = path.join(tmpDir, "garbage.mp4");
    await writeFile(fValid, Buffer.concat([makeBox("ftyp", 16), makeBox("mdat", 32), makeBox("moov", 24)]));
    await writeFile(fLarge, Buffer.concat([makeBox("ftyp", 16), makeBox("mdat", 32, true), makeBox("moov", 24)]));
    await writeFile(fNoMoov, Buffer.concat([makeBox("ftyp", 16), makeBox("mdat", 32)]));
    await writeFile(fEmptyMoov, Buffer.concat([makeBox("ftyp", 16), makeBox("moov", 0)]));
    await writeFile(fGarbage, Buffer.alloc(2048, 1));
    assert.deepEqual(
      await Promise.all([fValid, fLarge, fNoMoov, fEmptyMoov, fGarbage].map(hasValidMp4MoovBox)),
      [true, true, false, false, false],
    );

    // Report history accuracy
    const runsDir = path.join(tmpDir, "runs");
    const rPass = path.join(runsDir, "run-action-pass");
    const rInt = path.join(runsDir, "run-interrupted");
    await mkdir(rPass, { recursive: true });
    await mkdir(rInt, { recursive: true });
    await writeFile(path.join(rPass, "goal.txt"), "Complete full checkout flow\n", "utf8");
    await writeFile(path.join(rPass, "summary.json"), JSON.stringify({
      outcome: "pass", wall_ms: 10_000, total_wall_sec: 14.5, serial: "127.0.0.1:5561",
      meta: { setup_sec: 4.5 },
      stages: [1, 2, 3, 4].map((i) => ({ stage_index: i, goal: `Partial stage ${i}`, status: "pass" })),
    }));
    await writeFile(path.join(rInt, "summary.json"), JSON.stringify({
      outcome: "fail", wall_ms: 5_000, total_wall_ms: 7_200, serial: "localhost:5555",
      meta: { status: "interrupted" },
      stages: [{ stage_index: 1, status: "fail" }],
    }));
    const list = await listRunHistory(runsDir, 10);
    const passEntry = list.find((e) => e.runId === "run-action-pass")!;
    const intEntry = list.find((e) => e.runId === "run-interrupted")!;
    assert.deepEqual([passEntry.title, passEntry.stagesPassed, passEntry.totalStages, passEntry.verifiedStages, passEntry.executedUnverifiedStages], ["Complete full checkout flow", 4, 4, 0, 4]);
    assert.deepEqual([passEntry.durationMs, passEntry.totalWallMs, passEntry.setupWallMs, passEntry.execWallMs, passEntry.pluginId, passEntry.deviceId], [14_500, 14_500, 4_500, 10_000, null, "127.0.0.1:5561"]);
    assert.deepEqual([intEntry.status, intEntry.outcome, intEntry.stagesPassed, intEntry.durationMs, intEntry.pluginId, intEntry.deviceId], ["interrupted", "fail", 0, 7_200, null, "localhost:5555"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
