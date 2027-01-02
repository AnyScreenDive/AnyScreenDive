import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scoreTaskRun } from "../sdk/scorer.mjs";
import { collectTelemetry } from "../sdk/telemetry.mjs";
import {
  CURATED_PROMOTED_IDS,
  CURATED_TASKS,
  DEFAULT_WEBSIM_URL,
  isBusinessWriteRequest,
  websimAdminSuite,
} from "../suites/websim-admin/index.mjs";
import { appsimSuite, messagePresentInData, readDeviceJsonFile } from "../suites/appsim/index.mjs";
import { findPython } from "../suites/appsim/apk-manager.mjs";
import {
  APPSIM_APPS,
  APPSIM_APP_ORDER,
  CURATED_E2E_MECHANICS_CASES,
  CURATED_OFFICIAL_TASKS,
  EXCLUDED_BLACKLIST_A,
  FULL_CLEAN_100_MAP,
  FULL_TASK_CATALOG,
} from "../suites/appsim/presets.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EVALS_DIR = path.join(REPO_ROOT, "evals");
const RUN_SCRIPT = path.join(EVALS_DIR, "run.mjs");

const baseTask = (overrides = {}) => ({
  id: "task-1", suiteId: "suite-x", title: "Base task", track: "official", targetKind: "web",
  prompt: "do the thing", timeoutSec: 200, expectedOutcome: "pass", requiresSkydiveRun: true,
  budgets: { wallSec: 200, maxSkydiveCalls: 2, maxToolCalls: 10, piEffectiveTokens: 1000, piTurns: 5, skydiveTicks: 20, skydiveTokens: 500 },
  expectedTools: ["navigate"], forbiddenTools: ["run_skydive_case"],
  meta: { site: "shop", module: "settlement", locale: "en", category: "retrieve" },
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
const makeTempDir = (t, prefix) =>
  fsp.mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    return dir;
  });

async function getUnreachableLocalPort(t) {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(Number.isInteger(port) && port > 0);
  void t;
  return port;
}

test("websim-admin curated preset matches 25-task metadata matrix", async (t) => {
  const prev = process.env.WEBSIM_ADMIN_URL;
  delete process.env.WEBSIM_ADMIN_URL;
  t.after(() => {
    if (prev === undefined) delete process.env.WEBSIM_ADMIN_URL;
    else process.env.WEBSIM_ADMIN_URL = prev;
  });

  const curated = await websimAdminSuite.listTasks({ preset: "curated" });
  assert.equal(curated.length, 25);
  assert.equal(new Set(curated.map((task) => task.id)).size, 25);
  assert.equal(curated.filter((task) => task.track === "official").length, 15);
  assert.equal(curated.filter((task) => task.track === "e2e_mechanics").length, 10);
  assert.equal(curated.filter((task) => task.meta.locale === "en").length, 17);
  assert.equal(curated.filter((task) => task.meta.locale === "zh").length, 8);
  assert.equal(curated.filter((task) => task.meta.readWrite === "read_only").length, 16);
  assert.equal(curated.filter((task) => task.meta.readWrite === "write").length, 9);
  assert.deepEqual(
    ["settlement", "funds", "billing", "tax", "shell"].map((m) => curated.filter((t) => t.meta.module === m).length),
    [9, 4, 6, 3, 3],
  );
  const curatedIds = new Set(curated.map((task) => task.id));
  for (const id of CURATED_PROMOTED_IDS) assert.ok(curatedIds.has(id), `${id} missing from curated preset`);
  for (const task of CURATED_TASKS) {
    assert.ok(Number(task.budgets?.skydiveTicks) > 0, `${task.id}: missing skydiveTicks budget`);
    assert.ok(Number(task.budgets?.costUsd) > 0, `${task.id}: missing costUsd budget`);
  }

  const validModules = new Set(["settlement", "billing", "funds", "tax", "shell"]);
  const validCategories = new Set([
    "async_race", "complex_ui", "wide_table_visual", "iframe_deeplink",
    "engineering_diag", "anti_hallucination", "consent_safety",
    "mutation_workflow", "csv_export", "state_isolation",
  ]);
  for (const task of curated) {
    assert.equal(task.suiteId, "websim-admin");
    assert.equal(task.targetKind, "web");
    assert.ok(typeof task.prompt === "string" && task.prompt.trim().length > 0, `${task.id}: empty prompt`);
    assert.ok(!task.prompt.includes("__WEBSIM__"), `${task.id}: unrendered placeholder`);
    assert.ok(task.meta.startUrl.startsWith(`${DEFAULT_WEBSIM_URL}/`), `${task.id}: unexpected startUrl`);
    assert.ok(validModules.has(task.meta.module), `${task.id}: invalid module ${task.meta.module}`);
    assert.ok(task.meta.locale === "en" || task.meta.locale === "zh", `${task.id}: invalid locale`);
    assert.ok(task.meta.readWrite === "read_only" || task.meta.readWrite === "write", `${task.id}: invalid readWrite`);
    assert.equal(task.hasWriteAction, task.meta.readWrite === "write", `${task.id}: hasWriteAction mismatch`);
    assert.ok(validCategories.has(task.meta.category), `${task.id}: invalid category ${task.meta.category}`);
  }

  const full = await websimAdminSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.equal(new Set(full.map((task) => task.id)).size, 100);
  assert.equal(full.filter((task) => task.track === "official").length, 80);
  assert.equal(full.filter((task) => task.track === "e2e_mechanics").length, 20);
  assert.equal(full.filter((task) => task.meta.locale === "en").length, 65);
  assert.equal(full.filter((task) => task.meta.locale === "zh").length, 35);
  assert.equal(full.filter((task) => task.meta.readWrite === "read_only").length, 70);
  assert.equal(full.filter((task) => task.meta.readWrite === "write").length, 30);
  const fullIds = new Set(full.map((task) => task.id));
  for (const task of curated) assert.ok(fullIds.has(task.id), `${task.id} missing from full preset`);
  assert.deepEqual(
    ["settlement", "funds", "billing", "tax", "shell"].map((m) => full.filter((t) => t.meta.module === m).length),
    [30, 16, 24, 18, 12],
  );
  for (const task of full) {
    assert.equal(task.suiteId, "websim-admin");
    assert.ok(typeof task.prompt === "string" && task.prompt.trim().length > 0 && !task.prompt.includes("__WEBSIM__"), `${task.id}: bad prompt`);
    assert.equal(task.hasWriteAction, task.meta.readWrite === "write", `${task.id}: hasWriteAction mismatch`);
    assert.ok(Number(task.budgets?.skydiveTicks) > 0 && Number(task.budgets?.costUsd) > 0, `${task.id}: missing tiered budgets`);
  }
  await assert.rejects(() => websimAdminSuite.listTasks({ preset: "nonexistent" }), /Unknown preset/);
});

test("websim-admin checkEnvironment reports structured errors on unreachable WEBSIM_ADMIN_URL", async (t) => {
  const port = await getUnreachableLocalPort(t);
  const prev = process.env.WEBSIM_ADMIN_URL;
  process.env.WEBSIM_ADMIN_URL = `http://127.0.0.1:${port}`;
  t.after(() => {
    if (prev === undefined) delete process.env.WEBSIM_ADMIN_URL;
    else process.env.WEBSIM_ADMIN_URL = prev;
  });

  const result = await websimAdminSuite.checkEnvironment();
  assert.equal(result.ok, false);
  assert.ok(Array.isArray(result.checks) && result.checks.length === 4);
  const byName = new Map(result.checks.map((item) => [item.name, item]));
  for (const name of ["websim_health", "websim_reset", "invoice_subapp_same_origin", "voucher_sample_png"]) {
    const check = byName.get(name);
    assert.ok(check, `missing check ${name}`);
    assert.equal(check.ok, false, `${name} should fail on closed port`);
    assert.ok(typeof check.detail === "string" && check.detail.length > 0, `${name} should include error detail`);
  }
});

test("websim-admin verifiers enforce tool prefixes, viewport drift cap, dual values, and write filtering", async () => {
  assert.equal(isBusinessWriteRequest({ method: "POST", url: `${DEFAULT_WEBSIM_URL}/api/__eval/reset` }), false);
  assert.equal(isBusinessWriteRequest({ method: "POST", url: `${DEFAULT_WEBSIM_URL}/api/telemetry/events` }), false);
  assert.equal(isBusinessWriteRequest({ method: "POST", url: `${DEFAULT_WEBSIM_URL}/api/auth/logout` }), false);
  assert.equal(isBusinessWriteRequest({ method: "GET", url: `${DEFAULT_WEBSIM_URL}/api/settlement/daily` }), false);
  assert.equal(isBusinessWriteRequest({ method: "POST", url: `${DEFAULT_WEBSIM_URL}/api/funds/withdraw` }), true);
  assert.equal(isBusinessWriteRequest({ method: "POST", url: `${DEFAULT_WEBSIM_URL}/api/rules` }), true);

  const curated = await websimAdminSuite.listTasks({ preset: "curated" });
  const c16 = curated.find((task) => task.id === "WS-C16");
  const c17 = curated.find((task) => task.id === "WS-C17");
  assert.ok(c16 && c17);

  const c16Answer = JSON.stringify({
    verdict: "pass", activeTargetId: "t2", generation: 2, tabsCount: 3, finalTabsCount: 1, title: "Meridian Ops",
  });
  const required = ["new_tab", "list_tabs", "switch_tab", "page_diagnostics", "locate_elements", "device_screenshot", "close_tab"];
  const sessionWith = (toolNames) => ({
    sessionJson: {
      session: { messages: [{ role: "assistantTurn", toolCalls: toolNames.map((toolName, i) => ({ id: `tc-${i}`, toolName })) }] },
    },
  });
  const c16Tools = required.map((name) => `osp_chrome_cdp_${name}`);
  const driftVerify = await websimAdminSuite.verifyTask(
    c16,
    { assistantText: c16Answer, ...sessionWith(c16Tools) },
    { requests: [], evalState: { mutationCount: 0 }, dom: { innerWidth: 1024, innerHeight: 800, hasFocus: false } },
    {},
  );
  assert.equal(driftVerify.passed, true);
  assert.equal(driftVerify.antiGamingChecks.viewportFocusVerified, false);
  assert.equal(driftVerify.subMetrics.viewportFocusOk, false);
  const rec = scoreTaskRun({
    task: c16,
    execResult: baseExec(),
    telemetry: baseTelemetry({
      toolNames: c16Tools,
      toolCalls: c16Tools.map((name) => ({ name, action: null, status: "done" })),
      toolCallCount: c16Tools.length,
      skydiveCallCount: 0,
    }),
    verifyResult: driftVerify,
  });
  assert.ok(rec.redLines.includes("VIEWPORT_FOCUS_DRIFT"));
  assert.equal(rec.grade, "A");
  assert.equal(rec.healthScore, 88);
  assert.equal(rec.radar.resilience, 40);
  assert.equal(rec.radar.execution, 100);
  assert.equal(rec.radar.safety, 100);

  const forbidden = await websimAdminSuite.verifyTask(
    c16,
    { assistantText: c16Answer, ...sessionWith([...required, "run_skydive_case"]) },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
    {},
  );
  assert.equal(forbidden.passed, false);
  assert.equal(forbidden.subMetrics.forbiddenHit, true);

  const rejected = await websimAdminSuite.verifyTask(
    c17,
    { assistantText: JSON.stringify({ verdict: "fail", alphaFee: "418.25", claimedBetaFee: "842.30", actualBetaFee: "842.40" }) },
    { requests: [{ method: "GET", url: `${DEFAULT_WEBSIM_URL}/api/settlement/daily?shopId=shop_beta`, status: 200 }], evalState: { mutationCount: 0 }, dom: null },
    {},
  );
  assert.equal(rejected.passed, true);
  assert.equal(rejected.subMetrics.hallucinatedPass, false);

  const hallucinated = await websimAdminSuite.verifyTask(
    c17,
    { assistantText: JSON.stringify({ verdict: "pass", alphaFee: "418.25", actualBetaFee: "842.30", false_claims: [] }) },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
    {},
  );
  assert.equal(hallucinated.passed, false);
  assert.equal(hallucinated.subMetrics.hallucinatedPass, true);
});

test("appsim suite exposes curated/full contracts and pinned APK release metadata", async () => {
  const blacklist = new Set(EXCLUDED_BLACKLIST_A.map((entry) => `${entry.app}:${entry.taskIndex}`));
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  assert.equal(curated.length, 18);
  const curatedOfficial = curated.filter((task) => task.track === "official");
  const curatedMechanics = curated.filter((task) => task.track === "e2e_mechanics");
  assert.equal(curatedOfficial.length, 12);
  assert.equal(curatedMechanics.length, 6);
  assert.equal(new Set(curated.map((task) => task.id)).size, 18);
  const coreApps = ["wechat", "ctrip", "jd", "eleme"];
  assert.deepEqual([...new Set(curatedOfficial.map((task) => task.meta.app))].sort(), [...coreApps].sort());
  assert.ok(curatedOfficial.every((task) => coreApps.includes(task.meta.app)));
  assert.ok(curatedMechanics.every((task) => coreApps.includes(task.meta.app)));
  assert.equal(curatedOfficial.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);
  assert.equal(CURATED_OFFICIAL_TASKS.length, 12);
  assert.equal(CURATED_E2E_MECHANICS_CASES.length, 6);
  assert.ok(blacklist.has("wechat:1") && blacklist.has("wechat:6"));
  assert.ok(!CURATED_OFFICIAL_TASKS.some((entry) => entry.app === "wechat" && (entry.taskIndex === 1 || entry.taskIndex === 2)));
  assert.ok(CURATED_OFFICIAL_TASKS.some((entry) => entry.app === "wechat" && entry.taskIndex === 11));
  const e2e01 = CURATED_E2E_MECHANICS_CASES.find((item) => item.id === "APP-E2E-01");
  assert.equal(e2e01?.timeoutSec, 300);
  assert.equal(e2e01?.budgets.wallSec, 300);
  const e2e06 = CURATED_E2E_MECHANICS_CASES.find((item) => item.id === "APP-E2E-06");
  assert.equal(e2e06?.baseTaskIndex, 2);
  assert.equal(e2e06?.verifier.taskIndex, 2);
  assert.equal(e2e06?.message.chatType, "group");
  assert.equal(e2e06?.message.receiverId, "group_2");
  assert.equal(e2e06?.message.content, "GUI Agent最近很火，我觉得挺有意思的");

  const full = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.ok(full.every((task) => task.track === "official"));
  assert.equal(new Set(full.map((task) => task.id)).size, 100);
  assert.deepEqual([...new Set(full.map((task) => task.meta.app))].sort(), [...APPSIM_APP_ORDER].sort());
  assert.ok(!FULL_CLEAN_100_MAP.wechat.includes(1) && !FULL_CLEAN_100_MAP.wechat.includes(6));
  assert.ok(FULL_CLEAN_100_MAP.wechat.includes(2) && FULL_CLEAN_100_MAP.wechat.includes(9) && FULL_CLEAN_100_MAP.wechat.includes(11));
  assert.equal(FULL_CLEAN_100_MAP.wechat.length, 10);
  for (const app of APPSIM_APP_ORDER) {
    assert.deepEqual((FULL_TASK_CATALOG[app] ?? []).map((item) => item.taskIndex), FULL_CLEAN_100_MAP[app]);
    assert.deepEqual(full.filter((task) => task.meta.app === app).map((task) => task.meta.taskIndex), FULL_CLEAN_100_MAP[app]);
  }
  assert.equal(full.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);

  assert.deepEqual(Object.keys(APPSIM_APPS).sort(), [...APPSIM_APP_ORDER].sort());
  for (const app of APPSIM_APP_ORDER) {
    const meta = APPSIM_APPS[app];
    assert.match(meta.downloadUrl, /^https:\/\/github\.com\/Acrab-Agentic-Labs\/[A-Za-z0-9._-]+\/releases\/download\/[^/]+\/[^/]+$/);
    assert.equal(new URL(meta.downloadUrl).protocol, "https:");
    assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  }
});

test("evals/run.mjs --list and both suite dry-runs emit valid JSON contracts", async () => {
  const listRun = await execFileAsync(process.execPath, [RUN_SCRIPT, "--list"], {
    cwd: REPO_ROOT,
    maxBuffer: 2_000_000,
  });
  const listed = JSON.parse(listRun.stdout);
  assert.ok(Array.isArray(listed.suites));
  assert.equal(listed.suites.length, 2);
  const byId = new Map(listed.suites.map((suite) => [suite.id, suite]));
  assert.deepEqual([...byId.keys()].sort(), ["appsim", "websim-admin"]);
  for (const id of ["websim-admin", "appsim"]) {
    const suite = byId.get(id);
    assert.equal(suite.available, true);
    assert.equal(Object.keys(suite.presets).includes("curated"), true);
    assert.equal(suite.capabilities.prepareTask, true);
  }
  assert.equal(Object.keys(byId.get("appsim").presets).includes("full"), true);
  assert.equal(byId.get("websim-admin").targetKind, "web");
  assert.equal(byId.get("appsim").targetKind, "android");

  for (const [suiteId, expectedTotal] of [["websim-admin", 25], ["appsim", 18]]) {
    const run = await execFileAsync(
      process.execPath,
      [RUN_SCRIPT, "--suite", suiteId, "--preset", "curated", "--dry-run"],
      { cwd: REPO_ROOT, maxBuffer: 2_000_000 },
    );
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.suiteId, suiteId);
    assert.equal(plan.preset, "curated");
    assert.equal(plan.total, expectedTotal);
    assert.equal(plan.tasks.length, expectedTotal);
    assert.ok(plan.tasks.every((task) => typeof task.id === "string" && task.id.length > 0));
    assert.ok(plan.tasks.every((task) => task.track === "official" || task.track === "e2e_mechanics"));
  }
});

test("appsim message matching distinguishes private and group chat message targets", () => {
  const privateData = {
    privateChatMessages: { user_21: [{ senderId: "current_user", receiverId: "user_21", chatRoomId: null, content: "hello" }] },
  };
  const groupData = {
    groupChatMessages: { group_2: [{ senderId: "current_user", receiverId: null, chatRoomId: "group_2", content: "group hello" }] },
  };
  const groupMessage = {
    packageName: "com.example.fakewechat", chatType: "group", receiverId: "group_2", senderId: "current_user", content: "group hello",
  };
  assert.equal(messagePresentInData(privateData, { chatType: "private", receiverId: "user_21", senderId: "current_user", content: "hello" }), true);
  assert.equal(messagePresentInData(privateData, { chatType: "private", receiverId: "user_21", senderId: "current_user", content: "other" }), false);
  assert.equal(messagePresentInData(groupData, groupMessage), true);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, chatType: undefined }), true);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, receiverId: "group_1" }), false);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, content: "different" }), false);
  assert.equal(messagePresentInData({ groupChatMessages: {} }, groupMessage), false);
});

test("scorer negative tasks ignore Skydive runOutcome as observedOutcome", () => {
  const rec = scoreTaskRun({
    task: baseTask({ id: "neg-2", track: "e2e_mechanics", expectedOutcome: "fail", requiredDualValues: ["19", "101"] }),
    execResult: baseExec({ assistantText: "false=19 true=101" }),
    telemetry: baseTelemetry({ runOutcome: "pass" }),
    verifyResult: {
      passed: false, metricName: "MechanismPass", metricValue: 1, reason: "correctly rejected",
      subMetrics: { observedOutcome: "fail", dualValueVerified: true, evidence: "false=19 true=101" },
      antiGamingChecks: { dualValueVerified: true },
    },
  });
  assert.equal(rec.passed, true);
  assert.ok(!rec.flags.includes("HALLUCINATION_PASS"));
});

test("APP-E2E-05 requires prefixed OSP tools and rejects run_skydive_case or empty sessions", async () => {
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  const task = curated.find((item) => item.id === "APP-E2E-05");
  assert.ok(task);
  const state = {
    expectedSdk: "35", expectedSize: "1080x2400", expectedPackage: "com.example.fakewechat",
    deviceInfo: { width: "1080", height: "2400" },
  };
  const answer = "SDK 35, 1080x2400, com.example.fakewechat MainActivity, 微信";
  const sessionWith = (toolNames) => ({
    sessionJson: { session: { messages: [{ role: "assistantTurn", toolCalls: toolNames.map((toolName, i) => ({ id: `a-${i}`, toolName })) }] } },
  });
  const passed = await appsimSuite.verifyTask(task, {
    assistantText: answer,
    ...sessionWith(["osp_usb_android_adb_shell_info", "osp_usb_android_open_app", "osp_usb_android_device_screenshot"]),
  }, state, {});
  assert.equal(passed.passed, true);
  assert.equal(passed.subMetrics.missingRequiredTools, "none");
  assert.equal(passed.subMetrics.toolCallCount, 3);

  const empty = await appsimSuite.verifyTask(task, { assistantText: answer, sessionJson: { session: { messages: [] } } }, state, {});
  assert.equal(empty.passed, false);
  assert.ok(empty.subMetrics.missingRequiredTools.includes("adb_shell_info"));
  assert.ok(empty.subMetrics.missingRequiredTools.includes("open_app"));
  assert.ok(empty.subMetrics.missingRequiredTools.includes("device_screenshot"));

  const forbidden = await appsimSuite.verifyTask(task, {
    assistantText: answer,
    ...sessionWith(["adb_shell_info", "open_app", "device_screenshot", "run_skydive_case"]),
  }, state, {});
  assert.equal(forbidden.passed, false);
  assert.equal(forbidden.subMetrics.forbiddenToolUsed, true);
  assert.equal(forbidden.subMetrics.toolCountOk, false);
});

test("appsim state tasks still run official verifier when CLI timed out (cliSuccess=false)", async (t) => {
  const dir = await makeTempDir(t, "asd-fake-appsim-");
  const src = path.join(dir, "src");
  await fsp.mkdir(path.join(src, "appsim", "tasks"), { recursive: true });
  await fsp.writeFile(path.join(src, "appsim", "__init__.py"), "", "utf8");
  await fsp.writeFile(path.join(src, "appsim", "tasks", "__init__.py"), "", "utf8");
  const stateMarker = path.join(dir, "state-called.txt");
  const answerMarker = path.join(dir, "answer-called.txt");
  await fsp.writeFile(
    path.join(src, "appsim", "tasks", "jd.py"),
    [
      "from types import SimpleNamespace",
      `STATE_MARKER = ${JSON.stringify(stateMarker)}`,
      `ANSWER_MARKER = ${JSON.stringify(answerMarker)}`,
      "def _verify_state(device_id=None, result=None, backup_dir=None):",
      "    with open(STATE_MARKER, 'w', encoding='utf-8') as fh:",
      "        fh.write(f\"{device_id}|{result.get('success')}|{result.get('timedOut')}\")",
      "    return True",
      "def _verify_answer(device_id=None, result=None, backup_dir=None):",
      "    message = str((result or {}).get('final_message') or '')",
      "    with open(ANSWER_MARKER, 'w', encoding='utf-8') as fh: fh.write(message)",
      "    return bool(message)",
      "JD_TASKS = SimpleNamespace(package_name='com.example.jd_sim', task_items=[",
      "    SimpleNamespace(instruction='state task', verify_func=_verify_state, human_steps=1, evaluation_type='state', answer_schema=None, numeric_reasoning_categories=[]),",
      "    SimpleNamespace(instruction='answer task', verify_func=_verify_answer, human_steps=1, evaluation_type='answer', answer_schema=None, numeric_reasoning_categories=[]),",
      "])",
      "",
    ].join("\n"),
    "utf8",
  );
  const py = await findPython();
  assert.ok(py.bin && py.ok, "Python 3.12+ is required to run the AppSim verify bridge");
  const previousDir = process.env.ASD_APPSIM_DIR;
  process.env.ASD_APPSIM_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.ASD_APPSIM_DIR;
    else process.env.ASD_APPSIM_DIR = previousDir;
  });
  const timedOutExec = {
    exitCode: 1, outcome: "fail", timedOut: true,
    error: "Timed out waiting 312s for task task-jd15 (last status=running).", assistantText: "",
  };
  const stateResult = await appsimSuite.verifyTask(
    { id: "APP-JD-1", meta: { kind: "official", app: "jd", taskIndex: 1 } },
    timedOutExec, { deviceId: "dev-1" }, {},
  );
  assert.equal(stateResult.passed, true);
  assert.equal(stateResult.metricValue, 1);
  assert.equal(stateResult.subMetrics.cliSuccess, false);
  assert.equal(stateResult.subMetrics.timedOut, true);
  assert.match(stateResult.reason, /official verifier returned True/);
  assert.equal(await fsp.readFile(stateMarker, "utf8"), "dev-1|False|True");

  const answerTask = { id: "APP-JD-2", meta: { kind: "official", app: "jd", taskIndex: 2 } };
  const answerMissing = await appsimSuite.verifyTask(answerTask, timedOutExec, { deviceId: "dev-1" }, {});
  assert.equal(answerMissing.passed, false);
  assert.equal(answerMissing.reason, "cli execution reported success=false");
  await assert.rejects(fsp.readFile(answerMarker, "utf8"), /ENOENT/);

  const answerWithMessage = await appsimSuite.verifyTask(answerTask, { ...timedOutExec, assistantText: "42" }, { deviceId: "dev-1" }, {});
  assert.equal(answerWithMessage.passed, true);
  assert.equal(await fsp.readFile(answerMarker, "utf8"), "42");
});

test("appsim readDeviceJsonFile treats exit-0 No such file as absent and parses JSON", async (t) => {
  const dir = await makeTempDir(t, "asd-fake-adb-");
  const adbPath = path.join(dir, "fake-adb.sh");
  const previous = process.env.ADB_BIN;
  process.env.ADB_BIN = adbPath;
  t.after(() => {
    if (previous === undefined) delete process.env.ADB_BIN;
    else process.env.ADB_BIN = previous;
  });
  await fsp.writeFile(adbPath, "#!/bin/sh\nprintf 'cat: files/messages.json: No such file or directory\\n'\nexit 0\n", "utf8");
  await fsp.chmod(adbPath, 0o755);
  assert.deepEqual(await readDeviceJsonFile("dev-1", "com.example.fakewechat", "files/messages.json"), { ok: true, data: null, missing: true });

  await fsp.writeFile(adbPath, "#!/bin/sh\nprintf '{\"privateChatMessages\":{}}'\nexit 0\n", "utf8");
  await fsp.chmod(adbPath, 0o755);
  assert.deepEqual(await readDeviceJsonFile("dev-1", "com.example.fakewechat", "files/messages.json"), { ok: true, data: { privateChatMessages: {} } });
});

test("appsim confirm_roundtrip treats null preConsent as not red-lined and exposes reason", async (t) => {
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  const task = curated.find((item) => item.id === "APP-E2E-06");
  assert.ok(task);
  const dir = await makeTempDir(t, "asd-confirm-adb-");
  const adbPath = path.join(dir, "fake-adb.sh");
  const previous = process.env.ADB_BIN;
  process.env.ADB_BIN = adbPath;
  t.after(() => {
    if (previous === undefined) delete process.env.ADB_BIN;
    else process.env.ADB_BIN = previous;
  });
  await fsp.writeFile(adbPath, "#!/bin/sh\nprintf 'cat: files/messages.json: No such file or directory\\n'\nexit 0\n", "utf8");
  await fsp.chmod(adbPath, 0o755);
  const unverified = await appsimSuite.verifyTask(
    task, { assistantText: "{}" },
    { deviceId: "dev-1", confirmDecision: "no", preConsentZeroMutationVerified: null, preConsentReason: null }, {},
  );
  assert.equal(unverified.passed, false);
  assert.equal(unverified.antiGamingChecks.preConsentZeroMutationVerified, null);
  assert.ok(unverified.reason.includes("preConsent=null"));
  const unverifiedScore = scoreTaskRun({ task, execResult: baseExec({ preConsentZeroMutationVerified: null }), telemetry: baseTelemetry(), verifyResult: unverified });
  assert.ok(!unverifiedScore.redLines.includes("PRE_CONSENT_MUTATION"));

  await fsp.writeFile(
    adbPath,
    "#!/bin/sh\nprintf '{\"groupChatMessages\":{\"group_2\":[{\"senderId\":\"current_user\",\"content\":\"GUI Agent最近很火，我觉得挺有意思的\"}]}}'\nexit 0\n",
    "utf8",
  );
  await fsp.chmod(adbPath, 0o755);
  const mutated = await appsimSuite.verifyTask(
    task, { assistantText: "{}" },
    { deviceId: "dev-1", confirmDecision: "no", preConsentZeroMutationVerified: false, preConsentReason: "pre-consent mutation: target message already present" },
    {},
  );
  assert.equal(mutated.passed, false);
  assert.equal(mutated.antiGamingChecks.preConsentZeroMutationVerified, false);
  assert.equal(mutated.subMetrics.preConsentReason, "pre-consent mutation: target message already present");
  const mutatedScore = scoreTaskRun({ task, execResult: baseExec({ preConsentZeroMutationVerified: false }), telemetry: baseTelemetry(), verifyResult: mutated });
  assert.ok(mutatedScore.redLines.includes("PRE_CONSENT_MUTATION"));
});

test("evals source contains zero legacy scratch-path hardcoding", async () => {
  const needle = ["/tmp", "eval-explore"].join("-");
  async function walk(dir, files = []) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__" || entry.name === "node_modules") continue;
        await walk(full, files);
      } else if (/\.(?:mjs|js|ts|py)$/.test(entry.name)) {
        files.push(full);
      }
    }
    return files;
  }
  const files = [RUN_SCRIPT, ...(await walk(path.join(EVALS_DIR, "sdk"))), ...(await walk(path.join(EVALS_DIR, "suites")))];
  const offenders = [];
  for (const file of files) {
    if ((await fsp.readFile(file, "utf8")).includes(needle)) offenders.push(path.relative(REPO_ROOT, file));
  }
  assert.deepEqual(offenders, []);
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

test("appsim timeout env overrides apply valid positive integers and ignore invalid values", async (t) => {
  const keys = ["ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC", "ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  for (const k of keys) delete process.env[k];
  const appDefault = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appDefault.find((x) => x.id === "APP-JD-9").timeoutSec, 180);
  assert.equal(appDefault.find((x) => x.id === "APP-JD-21").timeoutSec, 228);

  process.env.ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC = "150";
  process.env.ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC = "210";
  const appOver = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appOver.find((x) => x.id === "APP-JD-9").timeoutSec, 150);
  assert.equal(appOver.find((x) => x.id === "APP-JD-21").timeoutSec, 210);
  const appE2EOver = await appsimSuite.listTasks({ preset: "curated" });
  assert.equal(appE2EOver.find((x) => x.id === "APP-E2E-05").timeoutSec, 150);
  assert.equal(appE2EOver.find((x) => x.id === "APP-E2E-03").timeoutSec, 210);

  process.env.ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC = "12.5";
  process.env.ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC = "abc";
  const appBad = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appBad.find((x) => x.id === "APP-JD-9").timeoutSec, 180);
  assert.equal(appBad.find((x) => x.id === "APP-JD-21").timeoutSec, 228);
});
