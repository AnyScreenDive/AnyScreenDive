import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseDeviceId, parseGenerationId, parsePluginId, type ToolkitSpec } from "@anyscreendive/protocol";
import { GlobalSessionIndex, isAskUserReplyText } from "../src/pi/global-session-index.ts";
import { createHostTools, resolveSkydivePrompt, RunSkydiveCaseParamsSchema, type HostToolsContext } from "../src/pi/host-tools.ts";
import { createAskUserRuntimeState } from "../src/pi/pure-ask-user.ts";
import {
  formatSkydiveResultSummary,
  MAX_SKYDIVE_SUMMARY_BYTES,
  serializedTextBlockBytes,
  summarizeToolArgs,
} from "../src/pi/pure-output-trim.ts";
import { resolveSessionSkills } from "../src/pi/session-skills.ts";
import { ToolDispatcher } from "../src/plugins/tool-dispatcher.ts";
import { createInitialRunCard, reduceSkydiveEvent, applySkydiveSummarySnapshot } from "../src/skydive/live-reducer.ts";
import { listRunHistory } from "../src/skydive/report-history.ts";
import { recordSkydiveReview, assertWriteRetryAllowed, resolveReviewRun } from "../src/skydive/run-review.ts";
import { loadRunCardFromDirectory, mergeCanonicalRunCardInto, refreshPersistedRunCardsFromDisk } from "../src/skydive/run-card-loader.ts";
import { runSkydiveCase } from "../src/skydive/runner.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pythonPath = path.join(repoRoot, "skydive", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const hasPython = await access(pythonPath).then(() => true, () => false);

test("Skydive writes the review and reloads the updated run card", { skip: !hasPython }, async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-review-"));
  try {
    const dir = path.join(runsDir, "run-fixture");
    await mkdir(dir);
    const summaryPath = path.join(dir, "summary.json");
    await writeFile(summaryPath, JSON.stringify({
      run_id: "run-fixture", platform: "web", case_name: "Fixture", ok: false, outcome: "fail",
      has_write_action: true, total_stages: 1, stages: [{ stage_index: 1, goal: "Check fixture", status: "fail" }],
    }));
    await assert.rejects(assertWriteRetryAllowed(runsDir, "run-fixture"));
    await assertWriteRetryAllowed(runsDir, "run-fixture", true);
    const result = await recordSkydiveReview({
      runsDir, repoRoot, pythonPath,
      input: {
        runId: "run-fixture", verdict: "override_pass", summary: "Fixture verified",
        stages: [{ stage_index: 1, final_passed: true, disposition: "override_pass" }],
      },
    });
    assert.equal(result.outcome, "pass");
    assert.equal((result.card as { status: string }).status, "passed");
    assert.equal(JSON.parse(await readFile(summaryPath, "utf8")).outcome, "pass");

    // Merging a write-action retry or continuation segment latches has_write_action=true onto parent summary.
    const primaryDir = path.join(runsDir, "run-primary");
    const retryDir = path.join(runsDir, "run-retry-write");
    const segDir = path.join(runsDir, "run-seg-write");
    await mkdir(primaryDir);
    await mkdir(retryDir);
    await mkdir(segDir);
    await writeFile(path.join(primaryDir, "summary.json"), JSON.stringify({
      run_id: "run-primary", platform: "web", case_name: "Primary", ok: false, outcome: "fail",
      has_write_action: false, wall_ms: 1000, total_stages: 1,
      stages: [{ stage_index: 1, goal: "Check page", status: "fail" }],
    }));
    await writeFile(path.join(retryDir, "summary.json"), JSON.stringify({
      run_id: "run-retry-write", platform: "web", case_name: "Retry", ok: true, outcome: "pass",
      has_write_action: true, wall_ms: 500, total_stages: 1,
      stages: [{ stage_index: 1, goal: "Check page", status: "pass" }],
    }));
    await recordSkydiveReview({
      runsDir, repoRoot, pythonPath,
      input: { runId: "run-primary", retryRunId: "run-retry-write", stage_indices: [1] },
    });
    assert.equal(JSON.parse(await readFile(path.join(primaryDir, "summary.json"), "utf8")).has_write_action, true);
    await assert.rejects(assertWriteRetryAllowed(runsDir, "run-primary"));

    const primarySegDir = path.join(runsDir, "run-primary-seg");
    await mkdir(primarySegDir);
    await writeFile(path.join(primarySegDir, "summary.json"), JSON.stringify({
      run_id: "run-primary-seg", platform: "web", case_name: "PrimarySeg", ok: true, outcome: "pass",
      has_write_action: false, wall_ms: 1000, total_stages: 1,
      stages: [{ stage_index: 1, goal: "Step 1", status: "pass" }],
    }));
    await writeFile(path.join(segDir, "summary.json"), JSON.stringify({
      run_id: "run-seg-write", platform: "web", case_name: "Seg", ok: true, outcome: "pass",
      has_write_action: true, wall_ms: 800, total_stages: 1,
      stages: [{ stage_index: 1, goal: "Step 2", status: "pass" }],
    }));
    await recordSkydiveReview({
      runsDir, repoRoot, pythonPath,
      input: { runId: "run-primary-seg", segmentRunId: "run-seg-write", segment_label: "Part 2" },
    });
    assert.equal(JSON.parse(await readFile(path.join(primarySegDir, "summary.json"), "utf8")).has_write_action, true);

    // runSkydiveCase retry merge preserves write latch, wallSec, inconclusiveCount, and hasVideo.
    const runnerParent = path.join(runsDir, "run-runner-parent");
    await mkdir(runnerParent);
    await writeFile(path.join(runnerParent, "recording.mp4"), Buffer.alloc(1200, 1));
    await writeFile(path.join(runnerParent, "summary.json"), JSON.stringify({
      run_id: "run-runner-parent", platform: "web", case_name: "Parent", ok: false, outcome: "inconclusive",
      has_write_action: false, inconclusive_count: 1, wall_ms: 4200, total_stages: 1,
      recording_path: "recording.mp4",
      stages: [{ stage_index: 1, goal: "Verify", status: "impossible" }],
    }));
    const childScript = path.join(runsDir, "child.mjs");
    await writeFile(childScript, [
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      "const args = process.argv.slice(2);",
      'const dir = path.join(args[args.indexOf("--runs-dir") + 1], args[args.indexOf("--run-id") + 1]);',
      'writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ run_id: args[args.indexOf("--run-id") + 1], platform: "web", case_name: "Child", ok: true, outcome: "pass", has_write_action: true, wall_ms: 900, total_stages: 1, stages: [{ stage_index: 1, goal: "Verify", status: "pass" }] }));',
    ].join("\n"));
    const mergedRun = await runSkydiveCase({
      runsDir, repoRoot, pythonPath, runId: "run-runner-child", retryOfRunId: "run-runner-parent", retryStageIndices: [1],
      prompt: "Retry verify", platform: "web", ospBaseUrl: "http://127.0.0.1:19627",
      pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("web-1"),
      llm: { baseUrl: "http://127.0.0.1:19999/v1", model: "fixture" },
      resolveLaunch: (req) => ({ python: process.execPath, argv: [childScript, "--runs-dir", req.runsDir, "--run-id", req.runId] }),
    });
    assert.equal(mergedRun.hasWriteAction, true);
    assert.equal(mergedRun.hasVideo, true);
    assert.equal(mergedRun.wallSec, 4.2);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("device_control precedence, enum deduplication, non-web back fallback, bridged data, and compact summaries", async () => {
  const sentInputs: unknown[] = [];
  let activePlatform = "android";
  let extraDynamic = ["open_url", "custom_action"];
  let extensionCalled = "";
  const webToolkits: ToolkitSpec[] = [{
    toolkitId: "chrome-cdp",
    tools: [{ name: "list_tabs", description: "List tabs", params: { type: "object", properties: {} }, timeoutMs: 5000, readOnly: true, idempotent: true }],
  }];
  const makeCtx = (): HostToolsContext => ({
    sessionId: "sess-audit",
    pluginId: parsePluginId(activePlatform === "web" ? "chrome-cdp" : "usb-android"),
    deviceId: parseDeviceId("dev-1"),
    get platform() { return activePlatform; },
    toolDispatcher: new ToolDispatcher(),
    askUserState: createAskUserRuntimeState("non_interactive"),
    getGeneration: () => parseGenerationId(3),
    port: {
      pluginId: parsePluginId(activePlatform === "web" ? "chrome-cdp" : "usb-android"),
      providerKind: "in-process",
      isLoopback: true,
      getManifest: async () => ({ ospVersion: "1", pluginId: parsePluginId("usb-android"), name: "Fixture", version: "1.0.0", providerKind: "in-process", features: [] }),
      listDevices: async () => [],
      lease: async () => ({ ok: true, leaseId: "l1" }),
      releaseLease: async () => {},
      screenshot: async () => ({ ok: true, mimeType: "image/jpeg", width: 10, height: 10, timestampMs: 1, dataBase64: "" }),
      sendInput: async (_id, events) => { sentInputs.push(events); return { ok: true }; },
      listTools: async () => (activePlatform === "web" ? webToolkits : []),
      callTool: async () => ({
        ok: true,
        summary: "1 tab",
        data: { tabs: [{ targetId: "tab-99", active: true }], generation: 7 },
        error: null,
        fatal: false,
      }),
      openStream: async () => ({ close: async () => {} }),
      stop: async () => {},
    },
    runSkydive: async () => { throw new Error("unused"); },
    getDefaultSkydiveConfig: () => ({ runsDir: "/tmp", ospBaseUrl: "http://127.0.0.1:1", llm: { baseUrl: "http://127.0.0.1:1", model: "m" } }),
    recordRunReview: async () => ({
      ok: true,
      verdict: "override_pass",
      outcome: "pass",
      pi_review: { verdict: "override_pass", summary: "ok", stages: [{ big: "x".repeat(5000) }], retries: [{ r: 1 }] },
      card: {
        runId: "r-1", title: "Run 1", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1,
        runDirectoryPath: "/tmp/r-1", hasReportFile: true, stages: [], ticks: [],
      },
    }),
    emitSurface: () => {},
  });

  const ext = {
    extraDeviceControlActions: () => extraDynamic,
    handleDeviceControlAction: async (params: Readonly<Record<string, unknown>>) => {
      extensionCalled = String(params.action);
      return { content: [{ type: "text" as const, text: `ext:${extensionCalled}` }], details: { ok: true, fromExt: true } };
    },
  };

  // Non-web hides tab actions, deduplicates open_url, runs extension handler first, and falls back back -> system_key.
  const androidTools = createHostTools(makeCtx(), undefined, ext);
  const androidCtrl = androidTools.find((t) => t.name === "device_control")!;
  const androidEnum = ((androidCtrl.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum);
  assert.equal(new Set(androidEnum).size, androidEnum.length);
  assert.equal(androidEnum.includes("list_tabs"), false);
  assert.equal(androidEnum.includes("new_tab"), false);

  const extReply = await androidCtrl.execute("c1", { action: "open_url", url: "https://example.test" });
  assert.equal(extensionCalled, "open_url");
  assert.equal(extReply.details.fromExt, true);

  extraDynamic = ["after_rebind_action"];
  const dynReply = await androidCtrl.execute("c2", { action: "after_rebind_action" });
  assert.equal(extensionCalled, "after_rebind_action");
  assert.equal(dynReply.details.fromExt, true);

  const backReply = await androidCtrl.execute("c3", { action: "back" });
  assert.equal(backReply.details.ok, true);
  assert.deepEqual(sentInputs[0], [{ type: "system_key", key: "back" }]);

  // Web exposes tab actions and includes response.data JSON inside content[0].text.
  activePlatform = "web";
  const webTools = createHostTools(makeCtx(), undefined, ext);
  const webCtrl = webTools.find((t) => t.name === "device_control")!;
  const webEnum = ((webCtrl.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum);
  assert.equal(webEnum.includes("list_tabs"), true);
  const tabsReply = await webCtrl.execute("c4", { action: "list_tabs" });
  assert.equal(tabsReply.content[0]?.type, "text");
  if (tabsReply.content[0]?.type === "text") {
    assert.ok(tabsReply.content[0].text.includes("tab-99"));
    assert.ok(tabsReply.content[0].text.includes('"generation":7'));
  }

  // record_run_review strips card and bulky pi_review arrays from reply.
  const reviewTool = webTools.find((t) => t.name === "record_run_review")!;
  const revReply = await reviewTool.execute("c5", { verdict: "override_pass", summary: "checked" });
  assert.equal("card" in revReply.details, false);
  const pr = revReply.details.pi_review as Record<string, unknown>;
  assert.equal("stages" in pr, false);
  assert.equal("retries" in pr, false);

  // Viewport bounds, summarizeToolArgs(goal), empty forensics omission, and trim order keeping runDirectoryPath.
  assert.equal(RunSkydiveCaseParamsSchema.safeParse({ prompt: "x", viewport: "100x100" }).success, false);
  assert.equal(RunSkydiveCaseParamsSchema.safeParse({ prompt: "x", viewport: "1280x720" }).success, true);
  assert.equal(summarizeToolArgs("run_skydive_case", { goal: "Verify checkout" }), "Verify checkout");

  const emptyTrim = JSON.parse(formatSkydiveResultSummary({
    ok: true, runId: "r-clean", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1,
    runDirectoryPath: "/tmp/r-clean", failedStages: [], forensics: [],
  }).split("\n")[1]!);
  assert.equal("failedStages" in emptyTrim, false);
  assert.equal("forensics" in emptyTrim, false);

  const bigForensics = JSON.parse(formatSkydiveResultSummary({
    ok: false, runId: "r-for", status: "failed", outcome: "fail", stagesPassed: 0, totalStages: 1,
    runDirectoryPath: "/tmp/r-for",
    forensics: [{ stageIndex: 1, http_errors: ["x".repeat(4500)] }],
    ledger: [{ key: "id", value: "ORD-9", stageIndex: 1 }],
  }, { maxBytes: 4000 }).split("\n")[1]!);
  assert.equal(bigForensics.runDirectoryPath, "/tmp/r-for");
  assert.equal("forensics" in bigForensics, false);
  assert.deepEqual(bigForensics.ledger, [{ key: "id", value: "ORD-9", stageIndex: 1 }]);

  // When both short goal and detailed prompt are passed, resolveSkydivePrompt preserves full assertions.
  assert.equal(
    resolveSkydivePrompt({
      goal: "Verify three claims on Store Beta",
      prompt: "Switch to Store Beta and assert Gross Total == $9,999.99",
    }),
    "Verify three claims on Store Beta\n\nSwitch to Store Beta and assert Gross Total == $9,999.99",
  );
  assert.equal(
    resolveSkydivePrompt({
      goal: "Switch to Store Beta",
      prompt: "Switch to Store Beta and assert Gross Total == $9,999.99",
    }),
    "Switch to Store Beta and assert Gross Total == $9,999.99",
  );
  assert.equal(resolveSkydivePrompt({ goal: "Only goal" }), "Only goal");
  // Explicit goal/prompt always takes precedence over useOriginalUserPrompt; original is fallback only.
  assert.equal(
    resolveSkydivePrompt({ goal: "Short", prompt: "Detailed", useOriginalUserPrompt: true }, "Original user prompt"),
    "Short\n\nDetailed",
  );
  assert.equal(
    resolveSkydivePrompt({ useOriginalUserPrompt: true }, "Original user prompt"),
    "Original user prompt",
  );

  // Serialized [{ type: "text", text }] payload for multi-stage JSON-heavy Skydive runs never exceeds the summary budget.
  const multiStageHeavy = formatSkydiveResultSummary({
    ok: true,
    runId: "run-heavy-quotes",
    status: "passed",
    outcome: "pass",
    stagesPassed: 5,
    totalStages: 5,
    runDirectoryPath: "/home/mv/.local/share/anyscreendive/skydive-runs/run-heavy-quotes",
    stages: Array.from({ length: 5 }, (_, idx) => ({
      stageIndex: idx + 1,
      name: `Stage ${idx + 1} with "quoted" UI target and tooltip check`,
      status: "pass",
      outcome: "pass",
      evidence: `Observed tooltip "Includes 2.5% gateway settlement fee" and badge "PENDING-BATCH-901" on row ${idx + 1}. `.repeat(3),
      assertions: [
        {
          point: `Verify row ${idx + 1} "Gross Total" and "Invoice Ref"`,
          ok: true,
          verdict: "pass",
          evidence: `Matched "$1,240.00" and "#INV-401${idx}" verbatim on screen.`,
        },
      ],
    })),
    ledger: Array.from({ length: 8 }, (_, idx) => ({
      key: `metric_${idx}`,
      value: `"$2,678.90" / "TRK-2026-884${idx}"`,
      stageIndex: (idx % 5) + 1,
    })),
  });
  assert.ok(Buffer.byteLength(multiStageHeavy, "utf8") <= MAX_SKYDIVE_SUMMARY_BYTES);
  assert.ok(serializedTextBlockBytes(multiStageHeavy) <= MAX_SKYDIVE_SUMMARY_BYTES + 64);
  assert.equal(JSON.parse(multiStageHeavy.split("\n")[1]!).runId, "run-heavy-quotes");
});

test("assertWriteRetryAllowed handles interrupted runs without summary.json and host-tools inherits goal.txt", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-retry-goal-"));
  try {
    const dir = path.join(runsDir, "run-crashed");
    await mkdir(dir);
    await writeFile(path.join(dir, "goal.txt"), "验证钱包首页总资产\n", "utf8");
    await assert.rejects(resolveReviewRun(runsDir, "run-crashed"), /Completed run not found/);
    await assertWriteRetryAllowed(runsDir, "run-crashed", false);
    await writeFile(path.join(dir, "events.jsonl"), JSON.stringify({ event_type: "run_plan", has_write_action: true }) + "\n", "utf8");
    await assert.rejects(assertWriteRetryAllowed(runsDir, "run-crashed", false), /allowWriteRetry/);
    await assertWriteRetryAllowed(runsDir, "run-crashed", true);

    let captured: { prompt?: unknown; prependContext?: unknown } = {};
    const ctx = {
      sessionId: "s-1",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("d-1"),
      platform: "web",
      port: { listDevices: async () => [], listTools: async () => [] },
      toolDispatcher: new ToolDispatcher(),
      askUserState: createAskUserRuntimeState(),
      getDefaultSkydiveConfig: () => ({ runsDir, ospBaseUrl: "http://127.0.0.1:1", ospToken: "t", llm: { baseUrl: "http://127.0.0.1:1", model: "m" }, repoRoot, baseEnv: {} }),
      runSkydive: async (input: Record<string, unknown>) => {
        captured = input;
        return { ok: true, runId: "run-new", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1, hasWriteAction: false, card: { runId: "run-new", status: "passed", outcome: "pass", stages: [] } };
      },
      emitSurface: () => {},
    } as unknown as HostToolsContext;
    const runTool = createHostTools(ctx).find((t) => t.name === "run_skydive_case")!;
    await runTool.execute("c-1", { retryOfRunId: "run-crashed", prependContext: "先刷新页面" });
    assert.equal(captured.prompt, "验证钱包首页总资产");
    assert.equal(captured.prependContext, "先刷新页面");
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("loadRunCardFromDirectory replaces retryReason-derived errorText with parent original failure", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "asd-retry-error-"));
  try {
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({
      run_id: "run-parent", outcome: "fail", ok: false, has_write_action: true, wall_ms: 77237,
      stages: [{ stage_index: 1, goal: "Check", status: "error", error: "Fast action LLM request timed out (TimeoutError)" }],
    }));
    await writeFile(path.join(runDir, "pi-review.json"), JSON.stringify({
      verdict: "retry_failed", overall_passed: false, outcome: "fail", summary: "定向补跑仍未通过",
      root_cause: "上一轮超时，重试执行。",
      stages: [],
      retries: [{ retry_run_id: "run-retry", stage_indices: [1], passed: false, wall_sec: 46.34, summary: "retry failed" }],
    }));
    await writeFile(path.join(runDir, "run-card.json"), JSON.stringify({
      runId: "run-parent", title: "Parent", status: "failed", outcome: "fail", failureKind: "execution_error",
      errorText: "上一轮超时，重试执行。", stagesPassed: 0, totalStages: 1, runDirectoryPath: runDir,
      hasReportFile: false, hasVideo: false, stages: [], ticks: [],
    }));
    const card = await loadRunCardFromDirectory(runDir);
    assert.ok(card);
    assert.equal(card.errorText, "Fast action LLM request timed out (TimeoutError)");
    assert.equal(card.piReview?.retries[0]?.retryRunId, "run-retry");
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("resolveSessionSkills applies filterSessionSkill to plugin, inline, and user skills", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-skill-filter-"));
  try {
    const userDir = path.join(root, "skills", "active", "keep-user");
    const dropDir = path.join(root, "skills", "active", "drop-user");
    await mkdir(userDir, { recursive: true });
    await mkdir(dropDir, { recursive: true });
    await writeFile(path.join(userDir, "SKILL.md"), "---\nname: keep-user\n---\n# keep\n", "utf8");
    await writeFile(path.join(dropDir, "SKILL.md"), "---\nname: drop-user\n---\n# drop\n", "utf8");
    const fakeRuntime = {
      loadSkillsFromDir: ({ dir }: { dir: string }) => ({
        skills: dir.includes("_inline-skills")
          ? [{ name: "inline-keep" }]
          : [{ name: "keep-user" }, { name: "drop-user" }],
      }),
    } as unknown as Parameters<typeof resolveSessionSkills>[0]["runtime"];
    const res = await resolveSessionSkills({
      runtime: fakeRuntime,
      sessionDir: root,
      dataRoot: root,
      sessionId: "s1",
      pluginId: parsePluginId("chrome-cdp"),
      platform: "web",
      bundle: { pluginId: parsePluginId("chrome-cdp"), skills: [{ name: "inline-keep", markdown: "# ok" }, { name: "inline-drop", markdown: "# no" }] },
      filterSessionSkill: (name, ctx) => ctx.platform === "web" && !name.includes("drop"),
    });
    assert.deepEqual(res.skillNames.sort(), ["inline-keep", "keep-user"]);
    await assert.rejects(access(path.join(res.inlineSkillDir!, "inline-drop")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listRunHistory marks running/unwritten runs, resolves goal titles, wall totals, and audited counts", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-hist-"));
  try {
    const runningDir = path.join(runsDir, "run-active");
    const doneDir = path.join(runsDir, "run-done");
    const stageOnlyDir = path.join(runsDir, "run-stage-title");
    await Promise.all([mkdir(runningDir), mkdir(doneDir), mkdir(stageOnlyDir)]);
    await writeFile(path.join(runningDir, "goal.txt"), "Check wallet balance\nSecond line", "utf8");
    await writeFile(path.join(doneDir, "summary.json"), JSON.stringify({
      run_id: "run-done", case_name: "adhoc", outcome: "pass", passed_stages: 2, total_stages: 3, wall_ms: 5457,
      meta: { setup_sec: 33.37, exec_wall_sec: 5.457 },
      stages: [
        { stage_index: 0, status: "pass" },
        { stage_index: 1, goal: "Open page", status: "pass" },
        { stage_index: 2, goal: "Verify total", status: "pass", audit: { verdict: "pass", ok: true } },
        { stage_index: 3, goal: "Wait load", status: "timeout" },
      ],
    }));
    await writeFile(path.join(stageOnlyDir, "summary.json"), JSON.stringify({
      run_id: "run-stage-title", case_name: "adhoc", outcome: "fail", total_stages: 1,
      stages: [{ stage_index: 1, goal: "Submit order form", status: "fail" }],
    }));
    const list = await listRunHistory(runsDir, 20, { activeRunIds: new Set(["run-done"]) });
    const byId = new Map(list.map((r) => [r.runId, r]));
    assert.equal(byId.get("run-active")?.status, "running");
    assert.equal(byId.get("run-active")?.outcome, null);
    assert.equal(byId.get("run-active")?.isTerminal, false);
    assert.equal(byId.get("run-active")?.title, "Check wallet balance");
    assert.equal(byId.get("run-done")?.status, "running");
    assert.equal(byId.get("run-done")?.isTerminal, false);
    assert.equal(byId.get("run-done")?.title, "Open page");
    assert.equal(byId.get("run-done")?.stagesPassed, 2);
    assert.equal(byId.get("run-done")?.verifiedStages, 1);
    assert.equal(byId.get("run-done")?.executedUnverifiedStages, 1);
    assert.equal(byId.get("run-done")?.durationMs, 38827);
    assert.equal(byId.get("run-done")?.wallSec, 5.457);
    assert.equal(byId.get("run-done")?.totalWallSec, 38.827);
    assert.equal(byId.get("run-stage-title")?.title, "Submit order form");
    const doneTerm = (await listRunHistory(runsDir, 20)).find((r) => r.runId === "run-done")!;
    assert.equal(doneTerm.isTerminal, true);
    assert.equal(doneTerm.outcome, "pass");

    // 0-step timeout parent rescued by retry_passed aggregates pass outcome and retry stage counts.
    const rescueDir = path.join(runsDir, "run-zero-rescued");
    const retrySubDir = path.join(rescueDir, "retries", "rt-pass-1");
    await mkdir(retrySubDir, { recursive: true });
    await writeFile(path.join(rescueDir, "summary.json"), JSON.stringify({
      run_id: "run-zero-rescued", outcome: "fail", status: "timeout", total_stages: 0, passed_stages: 0, stages: [],
    }));
    await writeFile(path.join(rescueDir, "pi-review.json"), JSON.stringify({
      verdict: "retry_passed", overall_passed: true,
      retries: [{ retry_run_id: "rt-pass-1", passed: true, retry_outcome: "pass", stage_indices: [1, 2] }],
    }));
    await writeFile(path.join(retrySubDir, "summary.json"), JSON.stringify({
      run_id: "rt-pass-1", outcome: "pass", total_stages: 2, passed_stages: 2,
      stages: [
        { stage_index: 1, goal: "Open checkout", status: "pass", audit: { verdict: "pass", ok: true } },
        { stage_index: 2, goal: "Verify receipt", status: "pass", audit: { verdict: "pass", ok: true } },
      ],
    }));
    const rescued = (await listRunHistory(runsDir, 20)).find((r) => r.runId === "run-zero-rescued")!;
    assert.equal(rescued.outcome, "pass");
    assert.equal(rescued.status, "passed");
    assert.equal(rescued.totalStages, 2);
    assert.equal(rescued.stagesPassed, 2);
    assert.equal(rescued.verifiedStages, 2);
    assert.equal(rescued.title, "Open checkout");
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("override_pass and retry_passed clear stale failures, sync replay cards, and drop Stage 0", async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-replay-sync-"));
  try {
    const dir = path.join(runsDir, "run-ov");
    await mkdir(dir);
    await writeFile(path.join(dir, "summary.json"), JSON.stringify({
      run_id: "run-ov", outcome: "pass", ok: true, passed_stages: 1, total_stages: 1,
      meta: { pi_review_verdict: "override_pass", pi_review_overall_passed: true },
      stages: [{ stage_index: 0, goal: "Stage 0" }, { stage_index: 1, goal: "Verify", status: "pass", audit: { verdict: "pass", ok: true } }],
    }));
    await writeFile(path.join(dir, "run-card.json"), JSON.stringify({
      runId: "run-ov", title: "OV", status: "failed", statusLabel: "未通过", outcome: "fail",
      failureKind: "assertion_failed", errorText: "stale error", errorCode: "E_OLD",
      stagesPassed: 0, totalStages: 1, runDirectoryPath: dir, hasReportFile: false, ticks: [],
      stages: [{ index: 0, mode: "s1", act: "Stage 0", execDone: false, framePaths: [], keyPoints: [], roiCrops: [], subActions: [] }],
    }));
    const canonical = await loadRunCardFromDirectory(dir);
    assert.ok(canonical);
    assert.equal(canonical.status, "passed");
    assert.equal(canonical.outcome, "pass");
    assert.equal(canonical.statusLabel, "Passed");
    assert.equal(canonical.failureKind, null);
    assert.equal(canonical.errorText, null);
    assert.equal(canonical.errorCode, null);
    assert.deepEqual(canonical.stages.map((s) => s.index), [1]);

    const staleLive = createInitialRunCard({ runId: "run-ov", title: "OV", runDirectoryPath: dir });
    staleLive.status = "failed";
    staleLive.failureKind = "assertion_failed";
    staleLive.errorText = "stale live error";
    const merged = mergeCanonicalRunCardInto(staleLive, canonical);
    assert.equal(merged.outcome, "pass");
    assert.equal(merged.failureKind, null);
    assert.equal(merged.errorText, null);

    const refreshed = await refreshPersistedRunCardsFromDisk([{ runCard: staleLive, toolCalls: [{ id: "tc-1", runCard: staleLive }] }], runsDir);
    assert.equal(refreshed[0]?.runCard?.outcome, "pass");
    assert.equal(refreshed[0]?.runCard?.failureKind, null);
    assert.equal(refreshed[0]?.toolCalls?.[0]?.runCard?.outcome, "pass");

    let liveCard = createInitialRunCard({ runId: "r0", title: "No Stage 0", runDirectoryPath: dir });
    liveCard = reduceSkydiveEvent(liveCard, { event_type: "run_plan", stages: [{ index: 0, action: "meta" }, { index: 1, action: "real" }] });
    liveCard = reduceSkydiveEvent(liveCard, { event_type: "stage_outcome", stage_index: 0, status: "pass" });
    liveCard = reduceSkydiveEvent(liveCard, { event_type: "audit_result", stage_index: 0, verdict: "pass" });
    applySkydiveSummarySnapshot(liveCard, { stages: [{ stage_index: 0, goal: "meta" }] });
    assert.deepEqual(liveCard.stages.map((s) => s.index), [1]);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});

test("GlobalSessionIndex preserves initial prompt title over ask_user reply follow-ups", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-idx-title-"));
  try {
    assert.equal(isAskUserReplyText("User answered: yes"), true);
    assert.equal(isAskUserReplyText("用户回复：确定"), true);
    assert.equal(isAskUserReplyText("Check Magento order status"), false);
    await writeFile(path.join(dir, "sess-ask.ui.json"), JSON.stringify({
      schemaVersion: 2, sessionId: "sess-ask", deviceKey: "p:d", title: "User answered: yes", updatedAtMs: 1000,
      lastOriginalUserPrompt: "User answered: yes",
      messages: [
        { role: "user", text: "Check Magento order status", createdAt: "2027-01-01T00:00:00Z", createdAtMs: 100 },
        { role: "user", text: "User answered: yes", createdAt: "2027-01-01T00:01:00Z", createdAtMs: 200 },
      ],
    }));
    const [item] = await new GlobalSessionIndex(dir).scan();
    assert.equal(item?.title, "Check Magento order status");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recordSkydiveReview spawns detached process group and registers pgid", { skip: process.platform === "win32" }, async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-review-pgid-"));
  try {
    const runDir = path.join(runsDir, "run-pgid");
    const shim = path.join(runsDir, "fake-py.sh");
    await mkdir(runDir);
    await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ run_id: "run-pgid", outcome: "pass", stages: [] }));
    await writeFile(shim, "#!/bin/sh\npgid=$(ps -o pgid= -p $$ | tr -d ' ')\nprintf '{\"ok\":true,\"pgid\":%s}\\n' \"$pgid\"\n", { mode: 0o755 });
    const regs: Array<{ pid: number; pgid?: number }> = [];
    const unreg: number[] = [];
    const out = await recordSkydiveReview({
      runsDir, pythonPath: shim, input: { runId: "run-pgid", verdict: "override_pass" },
      childRegistry: { register: (e) => { regs.push(e); }, unregister: (pid) => { unreg.push(pid); } },
    });
    assert.ok(regs[0] && regs[0].pid > 1 && regs[0].pgid === regs[0].pid && out.pgid === regs[0].pid);
    assert.deepEqual(unreg, [regs[0].pid]);
  } finally { await rm(runsDir, { recursive: true, force: true }); }
});
