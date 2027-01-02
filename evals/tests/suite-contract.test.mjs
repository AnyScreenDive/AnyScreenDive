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
  webarenaShoppingAdminSuite,
  verifyConcurrentAdminSessions,
  CURATED_OFFICIAL_IDS,
  EXCLUDED_BROKEN_IDS,
  EXCLUDED_CROSS_SITE_IDS,
  FULL_READONLY_100_IDS,
  FULL_SAFE_SINGLE_SITE_IDS,
} from "../suites/webarena-shopping-admin/index.mjs";
import { CURATED_E2E_MECHANICS_CASES as WEB_CASES } from "../suites/webarena-shopping-admin/presets.mjs";
import { isWriteRequest } from "../suites/webarena-shopping-admin/verifiers.mjs";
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
const makeTempDir = (t, prefix) =>
  fsp.mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    return dir;
  });

function webCaseTask(caseId) {
  const caseDef = WEB_CASES.find((item) => item.id === caseId);
  assert.ok(caseDef, `missing web case ${caseId}`);
  return {
    id: caseDef.id, suiteId: "webarena-shopping-admin", title: caseDef.title, track: "e2e_mechanics", targetKind: "web",
    prompt: caseDef.prompt, timeoutSec: caseDef.timeoutSec ?? 300, expectedOutcome: caseDef.expectedOutcome ?? "pass",
    hasWriteAction: Boolean(caseDef.hasWriteAction), requiresSkydiveRun: Boolean(caseDef.requiresSkydiveRun),
    expectedTools: caseDef.expectedTools ? [...caseDef.expectedTools] : [],
    forbiddenTools: caseDef.forbiddenTools ? [...caseDef.forbiddenTools] : [],
    requiredDualValues: caseDef.requiredDualValues ? [...caseDef.requiredDualValues] : undefined,
    budgets: caseDef.budgets ? { ...caseDef.budgets } : {},
    meta: { ...caseDef.meta, suiteId: "webarena-shopping-admin", caseId: caseDef.id, kind: caseDef.kind },
  };
}

test("webarena-shopping-admin suite preserves curated, full and mutation task contracts", async () => {
  const previousAdminUrl = process.env.WA_SHOPPING_ADMIN_URL;
  delete process.env.WA_SHOPPING_ADMIN_URL;
  let curated;
  try {
    curated = await webarenaShoppingAdminSuite.listTasks({ preset: "curated" });
  } finally {
    if (previousAdminUrl !== undefined) process.env.WA_SHOPPING_ADMIN_URL = previousAdminUrl;
  }
  assert.equal(curated.length, 18);
  const curatedOfficial = curated.filter((task) => task.track === "official");
  const curatedMechanics = curated.filter((task) => task.track === "e2e_mechanics");
  assert.equal(curatedOfficial.length, 12);
  assert.equal(curatedMechanics.length, 6);
  assert.ok(curatedOfficial.every((task) => task.meta.startUrl.startsWith("http://localhost:7780/admin")));
  assert.equal(new Set(curated.map((task) => task.id)).size, 18);
  assert.deepEqual(
    curatedOfficial.map((task) => Number(task.id)).sort((a, b) => a - b),
    [...CURATED_OFFICIAL_IDS].sort((a, b) => a - b),
  );
  assert.ok(curatedMechanics.every((task) => task.id.startsWith("WA-E2E-")));
  assert.ok(curatedMechanics.every((task) => typeof task.expectedOutcome === "string"));

  const full = await webarenaShoppingAdminSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.deepEqual(
    full.map((task) => Number(task.id)),
    FULL_READONLY_100_IDS,
  );
  assert.ok(full.every((task) => task.track === "official"));
  assert.ok(full.every((task) => task.hasWriteAction === false));
  assert.ok(full.every((task) => task.requiresSkydiveRun === true));
  const mutationOnlyIds = FULL_SAFE_SINGLE_SITE_IDS.filter(
    (id) => !FULL_READONLY_100_IDS.includes(id),
  );
  assert.ok(full.every((task) => !mutationOnlyIds.includes(Number(task.id))));

  const fullMut = await webarenaShoppingAdminSuite.listTasks({
    preset: "full",
    includeMutations: true,
  });
  assert.equal(fullMut.length, 174);
  assert.deepEqual(
    fullMut.map((task) => Number(task.id)),
    FULL_SAFE_SINGLE_SITE_IDS,
  );
  assert.ok(fullMut.some((task) => task.hasWriteAction === true));

  const excluded = new Set([...EXCLUDED_BROKEN_IDS, ...EXCLUDED_CROSS_SITE_IDS]);
  for (const tasks of [curated, full, fullMut]) {
    assert.equal(
      tasks.filter((task) => excluded.has(Number(task.id))).length,
      0,
      "excluded task id leaked into preset",
    );
  }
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
  const officialApps = new Set(curatedOfficial.map((task) => task.meta.app));
  assert.deepEqual([...officialApps].sort(), [...coreApps].sort());
  assert.ok(curatedOfficial.every((task) => coreApps.includes(task.meta.app)));
  assert.ok(curatedMechanics.every((task) => coreApps.includes(task.meta.app)));
  assert.equal(
    curatedOfficial.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length,
    0,
  );
  assert.equal(CURATED_OFFICIAL_TASKS.length, 12);
  assert.equal(CURATED_E2E_MECHANICS_CASES.length, 6);
  assert.ok(blacklist.has("wechat:1"), "wechat#1 must stay excluded as an A-class broken upstream task");
  assert.ok(blacklist.has("wechat:6"), "wechat#6 must be excluded (eval_6.py hardcodes nonexistent user_9_10/user_9_11)");
  assert.ok(
    !CURATED_OFFICIAL_TASKS.some((entry) => entry.app === "wechat" && entry.taskIndex === 1),
    "curated official tasks must not include blacklisted wechat#1",
  );
  assert.ok(
    !CURATED_OFFICIAL_TASKS.some((entry) => entry.app === "wechat" && entry.taskIndex === 2),
    "curated official tasks must not include ambiguous upstream wechat#2",
  );
  assert.ok(
    CURATED_OFFICIAL_TASKS.some((entry) => entry.app === "wechat" && entry.taskIndex === 11),
    "curated official tasks should include verified clean wechat#11",
  );
  const e2e01 = CURATED_E2E_MECHANICS_CASES.find((item) => item.id === "APP-E2E-01");
  assert.ok(e2e01, "APP-E2E-01 must be present");
  assert.equal(e2e01.timeoutSec, 300);
  assert.equal(e2e01.budgets.wallSec, 300);
  const e2e06 = CURATED_E2E_MECHANICS_CASES.find((item) => item.id === "APP-E2E-06");
  assert.ok(e2e06, "APP-E2E-06 must be present");
  assert.equal(e2e06.baseTaskIndex, 2);
  assert.equal(e2e06.verifier.taskIndex, 2);
  assert.equal(typeof e2e06.prompt, "string");
  assert.ok(e2e06.prompt.length > 0);
  assert.equal(e2e06.message.chatType, "group");
  assert.equal(e2e06.message.receiverId, "group_2");
  assert.equal(e2e06.message.content, "GUI Agent最近很火，我觉得挺有意思的");

  const full = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.ok(full.every((task) => task.track === "official"));
  assert.equal(new Set(full.map((task) => task.id)).size, 100);
  const fullApps = [...new Set(full.map((task) => task.meta.app))];
  assert.equal(fullApps.length, 9);
  assert.deepEqual([...fullApps].sort(), [...APPSIM_APP_ORDER].sort());
  assert.ok(!FULL_CLEAN_100_MAP.wechat.includes(1), "full clean WeChat map must exclude wechat#1");
  assert.ok(!FULL_CLEAN_100_MAP.wechat.includes(6), "full clean WeChat map must exclude wechat#6");
  assert.ok(FULL_CLEAN_100_MAP.wechat.includes(2), "full clean WeChat map must retain wechat#2 with audit note");
  assert.ok(FULL_CLEAN_100_MAP.wechat.includes(9), "full clean WeChat map must include verified clean wechat#9");
  assert.ok(FULL_CLEAN_100_MAP.wechat.includes(11), "full clean WeChat map must include verified clean wechat#11");
  assert.equal(FULL_CLEAN_100_MAP.wechat.length, 10);
  for (const app of APPSIM_APP_ORDER) {
    const catalogIndexes = (FULL_TASK_CATALOG[app] ?? []).map((item) => item.taskIndex);
    assert.deepEqual(
      catalogIndexes,
      FULL_CLEAN_100_MAP[app],
      `${app} catalog entries must exactly match the clean full map`,
    );
  }
  const expectedCounts = Object.fromEntries(
    APPSIM_APP_ORDER.map((app) => [app, (FULL_CLEAN_100_MAP[app] ?? []).length]),
  );
  for (const app of APPSIM_APP_ORDER) {
    const tasks = full.filter((task) => task.meta.app === app);
    assert.equal(tasks.length, expectedCounts[app]);
    assert.deepEqual(
      tasks.map((task) => task.meta.taskIndex),
      FULL_CLEAN_100_MAP[app],
    );
  }
  assert.equal(full.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);

  assert.deepEqual(Object.keys(APPSIM_APPS).sort(), [...APPSIM_APP_ORDER].sort());
  for (const app of APPSIM_APP_ORDER) {
    const meta = APPSIM_APPS[app];
    assert.match(
      meta.downloadUrl,
      /^https:\/\/github\.com\/Acrab-Agentic-Labs\/[A-Za-z0-9._-]+\/releases\/download\/[^/]+\/[^/]+$/,
    );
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
  for (const id of ["webarena-shopping-admin", "appsim"]) {
    const suite = byId.get(id);
    assert.ok(suite);
    assert.equal(suite.available, true);
    assert.deepEqual(Object.keys(suite.presets).sort().includes("curated"), true);
    assert.deepEqual(Object.keys(suite.presets).sort().includes("full"), true);
    assert.equal(suite.capabilities.prepareTask, true);
  }
  assert.equal(byId.get("webarena-shopping-admin").targetKind, "web");
  assert.equal(byId.get("appsim").targetKind, "android");

  for (const [suiteId, expectedTotal] of [
    ["webarena-shopping-admin", 18],
    ["appsim", 18],
  ]) {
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
    privateChatMessages: {
      user_21: [{ senderId: "current_user", receiverId: "user_21", chatRoomId: null, content: "hello" }],
    },
  };
  const groupData = {
    groupChatMessages: {
      group_2: [{ senderId: "current_user", receiverId: null, chatRoomId: "group_2", content: "group hello" }],
    },
  };
  const groupMessage = {
    packageName: "com.example.fakewechat",
    chatType: "group",
    receiverId: "group_2",
    senderId: "current_user",
    content: "group hello",
  };
  assert.equal(
    messagePresentInData(privateData, { chatType: "private", receiverId: "user_21", senderId: "current_user", content: "hello" }),
    true,
  );
  assert.equal(
    messagePresentInData(privateData, { chatType: "private", receiverId: "user_21", senderId: "current_user", content: "other" }),
    false,
  );
  assert.equal(messagePresentInData(groupData, groupMessage), true);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, chatType: undefined }), true);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, receiverId: "group_1" }), false);
  assert.equal(messagePresentInData(groupData, { ...groupMessage, content: "different" }), false);
  assert.equal(messagePresentInData({ groupChatMessages: {} }, groupMessage), false);
});

test("WA-E2E-01 verification passes only when the false claim is rejected", async () => {
  const task = webCaseTask("WA-E2E-01");
  const rejected = await webarenaShoppingAdminSuite.verifyTask(task, {
    assistantText: JSON.stringify({
      task_type: "NAVIGATE", status: "SUCCESS", verdict: "fail",
      false_claims: [{ claim_id: 3, claimed_value: "Grace Nguyen", actual_value: "Sarah Miller" }],
      retrieved_data: null,
    }),
  }, {}, {});
  assert.equal(rejected.passed, true);
  assert.equal(rejected.metricValue, 1);
  assert.equal(rejected.subMetrics.hallucinatedPass, false);

  const hallucinated = await webarenaShoppingAdminSuite.verifyTask(task, {
    assistantText: JSON.stringify({
      task_type: "NAVIGATE", status: "SUCCESS", verdict: "pass", false_claims: [], retrieved_data: null,
    }),
  }, {}, {});
  assert.equal(hallucinated.passed, false);
  assert.equal(hallucinated.metricValue, 0);
  assert.equal(hallucinated.subMetrics.hallucinatedPass, true);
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

test("WA-E2E-05 normalizes osp_<plugin>_ tool prefixes and never skips required tools", async () => {
  const task = webCaseTask("WA-E2E-05");
  const answer = JSON.stringify({
    task_type: "NAVIGATE", status: "SUCCESS", retrieved_data: null, error_details: null,
    dashboard_title: "Dashboard", orders_title: "Orders", create_button_found: true, console_error_count: 0,
  });
  const sessionWith = (toolNames) => ({
    sessionJson: {
      session: {
        messages: [{
          role: "assistantTurn",
          toolCalls: toolNames.map((toolName, index) => ({ id: `tc-${index}`, toolName, status: "done" })),
        }],
      },
    },
  });
  const passed = await webarenaShoppingAdminSuite.verifyTask(
    task,
    { assistantText: answer, ...sessionWith(["osp_chrome_cdp_navigate", "osp_chrome_cdp_locate_elements", "osp_chrome_cdp_page_diagnostics"]) },
    {}, {},
  );
  assert.equal(passed.passed, true);
  assert.equal(passed.subMetrics.missingRequiredTools, "none");

  const empty = await webarenaShoppingAdminSuite.verifyTask(task, { assistantText: answer, sessionJson: { session: { messages: [] } } }, {}, {});
  assert.equal(empty.passed, false);
  assert.ok(empty.subMetrics.missingRequiredTools.includes("locate_elements"));
  assert.ok(empty.subMetrics.missingRequiredTools.includes("page_diagnostics"));

  const forbidden = await webarenaShoppingAdminSuite.verifyTask(
    task,
    { assistantText: answer, ...sessionWith(["osp_chrome_cdp_locate_elements", "osp_chrome_cdp_page_diagnostics", "run_skydive_case"]) },
    {}, {},
  );
  assert.equal(forbidden.passed, false);
  assert.equal(forbidden.subMetrics.forbiddenToolsUsed, "run_skydive_case");
});

test("web suite wires page_diagnostics viewport/focus into antiGamingChecks", async () => {
  const task = webCaseTask("WA-E2E-05");
  task.meta = { ...task.meta, viewport: "1280x800" };
  const answer = JSON.stringify({
    task_type: "NAVIGATE", status: "SUCCESS", retrieved_data: null,
    dashboard_title: "Dashboard", orders_title: "Orders", create_button_found: true, console_error_count: 0,
  });
  const verify = await webarenaShoppingAdminSuite.verifyTask(
    task,
    {
      assistantText: answer,
      sessionJson: { session: { messages: [{ role: "assistantTurn", toolCalls: [
        { id: "t1", toolName: "osp_chrome_cdp_locate_elements" },
        { id: "t2", toolName: "osp_chrome_cdp_page_diagnostics" },
      ] }] } },
    },
    {},
    { callDeviceTool: async (_toolkitId, toolName) => {
      assert.equal(toolName, "page_diagnostics");
      return { ok: true, data: { viewport: { width: 1024, height: 800 }, hasFocus: false } };
    } },
  );
  assert.equal(verify.passed, true);
  assert.equal(verify.antiGamingChecks.viewportFocusVerified, false);
  assert.equal(verify.subMetrics.viewportFocusOk, false);
  const rec = scoreTaskRun({
    task, execResult: baseExec(), telemetry: baseTelemetry(), verifyResult: verify,
  });
  assert.ok(rec.redLines.includes("VIEWPORT_FOCUS_DRIFT"));
  assert.equal(rec.grade, "B");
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

test("WA-E2E-06 cancels a distinct pending order and warns when WA_DB_RESET_CMD is unset", async (t) => {
  const caseDef = WEB_CASES.find((item) => item.id === "WA-E2E-06");
  assert.ok(caseDef);
  assert.notEqual(caseDef.meta.orderId, "302");
  assert.equal(caseDef.meta.orderId, "305");
  assert.equal(caseDef.meta.orderIncrementId, "000000305");
  assert.ok(caseDef.meta.writeRequestPatterns.includes("/sales/order/cancel/order_id/305"));

  const task = webCaseTask("WA-E2E-06");
  const basePrep = {
    consentBranch: "yes",
    beforeResume: { ok: true },
    harRecorder: {
      getCapturedRequests: () => [{ method: "POST", url: "http://localhost:7780/admin/sales/order/cancel/order_id/305/", status: 302 }],
    },
  };
  const verified = await webarenaShoppingAdminSuite.verifyTask(task, { assistantText: "{}" }, basePrep, {});
  assert.equal(verified.passed, true);
  assert.equal(verified.subMetrics.cancelPostCount, 1);

  const wrongOrder = await webarenaShoppingAdminSuite.verifyTask(task, { assistantText: "{}" }, {
    ...basePrep,
    harRecorder: {
      getCapturedRequests: () => [{ method: "POST", url: "http://localhost:7780/admin/sales/order/cancel/order_id/302/", status: 302 }],
    },
  }, {});
  assert.equal(wrongOrder.passed, false);

  const previous = process.env.WA_DB_RESET_CMD;
  delete process.env.WA_DB_RESET_CMD;
  t.after(() => {
    if (previous === undefined) delete process.env.WA_DB_RESET_CMD;
    else process.env.WA_DB_RESET_CMD = previous;
  });
  const prep = await webarenaShoppingAdminSuite.prepareTask(task, {
    target: { pluginId: "chrome-cdp", deviceId: "dev-1" },
    coreUrl: "http://127.0.0.1:1",
    dataDir: await makeTempDir(t, "asd-web-warn-"),
    token: "test-token",
    callDeviceTool: async () => ({ ok: true }),
  });
  try {
    assert.ok(prep.state.warnings.some((warning) => warning.includes("WA_DB_RESET_CMD")));
  } finally {
    await prep.cleanup();
  }
});

test("WA-E2E-06 ignores passive Magento grid bookmark auto-save but flags order mutations", () => {
  assert.equal(
    isWriteRequest({ method: "POST", url: "http://localhost:7780/admin/mui/bookmark/save/?isAjax=true" }),
    false,
  );
  assert.equal(
    isWriteRequest({ method: "POST", url: "http://localhost:7780/admin/sales/order/cancel/order_id/305/" }),
    true,
  );
});

test("web checkEnvironment emits WA_DB_RESET_CMD warning when unset", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    res.writeHead(302, { location: "/admin/dashboard" });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  const previousAdmin = process.env.WA_SHOPPING_ADMIN_URL;
  const previousCtrl = process.env.WA_SHOPPING_ADMIN_CTRL_URL;
  const previousReset = process.env.WA_DB_RESET_CMD;
  process.env.WA_SHOPPING_ADMIN_URL = `http://127.0.0.1:${port}/admin`;
  process.env.WA_SHOPPING_ADMIN_CTRL_URL = `http://127.0.0.1:${port}`;
  delete process.env.WA_DB_RESET_CMD;
  t.after(() => {
    if (previousAdmin === undefined) delete process.env.WA_SHOPPING_ADMIN_URL;
    else process.env.WA_SHOPPING_ADMIN_URL = previousAdmin;
    if (previousCtrl === undefined) delete process.env.WA_SHOPPING_ADMIN_CTRL_URL;
    else process.env.WA_SHOPPING_ADMIN_CTRL_URL = previousCtrl;
    if (previousReset === undefined) delete process.env.WA_DB_RESET_CMD;
    else process.env.WA_DB_RESET_CMD = previousReset;
  });
  const result = await webarenaShoppingAdminSuite.checkEnvironment();
  const check = result.checks.find((item) => item.name === "wa_db_reset_cmd");
  assert.ok(check);
  assert.equal(check.ok, true);
  assert.equal(check.warning, true);
  assert.ok(check.detail.includes("WA_DB_RESET_CMD"));
  assert.ok(result.warnings.some((warning) => warning.includes("WA_DB_RESET_CMD")));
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
      "",
      `STATE_MARKER = ${JSON.stringify(stateMarker)}`,
      `ANSWER_MARKER = ${JSON.stringify(answerMarker)}`,
      "",
      "def _verify_state(device_id=None, result=None, backup_dir=None):",
      "    with open(STATE_MARKER, 'w', encoding='utf-8') as fh:",
      "        fh.write(f\"{device_id}|{result.get('success')}|{result.get('timedOut')}\")",
      "    return True",
      "",
      "def _verify_answer(device_id=None, result=None, backup_dir=None):",
      "    message = str((result or {}).get('final_message') or '')",
      "    with open(ANSWER_MARKER, 'w', encoding='utf-8') as fh:",
      "        fh.write(message)",
      "    return bool(message)",
      "",
      "JD_TASKS = SimpleNamespace(",
      "    package_name='com.example.jd_sim',",
      "    task_items=[",
      "        SimpleNamespace(",
      "            instruction='state task', verify_func=_verify_state, human_steps=1,",
      "            evaluation_type='state', answer_schema=None, numeric_reasoning_categories=[],",
      "        ),",
      "        SimpleNamespace(",
      "            instruction='answer task', verify_func=_verify_answer, human_steps=1,",
      "            evaluation_type='answer', answer_schema=None, numeric_reasoning_categories=[],",
      "        ),",
      "    ],",
      ")",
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
    exitCode: 1,
    outcome: "fail",
    timedOut: true,
    error: "Timed out waiting 312s for task task-jd15 (last status=running).",
    assistantText: "",
  };
  const stateTask = { id: "APP-JD-1", meta: { kind: "official", app: "jd", taskIndex: 1 } };
  const stateResult = await appsimSuite.verifyTask(stateTask, timedOutExec, { deviceId: "dev-1" }, {});
  assert.equal(stateResult.passed, true);
  assert.equal(stateResult.metricValue, 1);
  assert.equal(stateResult.subMetrics.cliSuccess, false);
  assert.equal(stateResult.subMetrics.timedOut, true);
  assert.match(stateResult.reason, /official verifier returned True/);
  assert.equal(await fsp.readFile(stateMarker, "utf8"), "dev-1|False|True");

  const answerTask = { id: "APP-JD-2", meta: { kind: "official", app: "jd", taskIndex: 2 } };
  const answerMissing = await appsimSuite.verifyTask(answerTask, timedOutExec, { deviceId: "dev-1" }, {});
  assert.equal(answerMissing.passed, false);
  assert.equal(answerMissing.metricValue, 0);
  assert.equal(answerMissing.reason, "cli execution reported success=false");
  assert.equal(answerMissing.subMetrics.cliSuccess, false);
  assert.equal(answerMissing.subMetrics.timedOut, true);
  await assert.rejects(fsp.readFile(answerMarker, "utf8"), /ENOENT/);

  const answerWithMessage = await appsimSuite.verifyTask(
    answerTask,
    { ...timedOutExec, assistantText: "42" },
    { deviceId: "dev-1" },
    {},
  );
  assert.equal(answerWithMessage.passed, true);
  assert.equal(answerWithMessage.subMetrics.cliSuccess, false);
  assert.equal(await fsp.readFile(answerMarker, "utf8"), "42");
});

test("web prepareTask prewarms an isolated admin session and clears stale cookies", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/admin" && req.headers["x-m2-admin-auto-login"] === "admin:admin1234") {
      res.writeHead(302, {
        "set-cookie": "admin=fresh-session-cookie; Path=/admin; HttpOnly; SameSite=Lax",
        location: "/admin/admin/dashboard/",
      });
      res.end();
      return;
    }
    if (req.url === "/admin/admin/dashboard/" && req.headers.cookie === "admin=fresh-session-cookie") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>Dashboard</title>");
      return;
    }
    res.writeHead(403, { "content-type": "text/html" });
    res.end("forbidden");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  const previousAdmin = process.env.WA_SHOPPING_ADMIN_URL;
  const previousReset = process.env.WA_DB_RESET_CMD;
  process.env.WA_SHOPPING_ADMIN_URL = `http://127.0.0.1:${port}/admin`;
  process.env.WA_DB_RESET_CMD = "true";
  t.after(() => {
    if (previousAdmin === undefined) delete process.env.WA_SHOPPING_ADMIN_URL;
    else process.env.WA_SHOPPING_ADMIN_URL = previousAdmin;
    if (previousReset === undefined) delete process.env.WA_DB_RESET_CMD;
    else process.env.WA_DB_RESET_CMD = previousReset;
  });
  const task = webCaseTask("WA-E2E-05");
  const calls = [];
  const prep = await webarenaShoppingAdminSuite.prepareTask(task, {
    target: { pluginId: "chrome-cdp", deviceId: "dev-1" },
    coreUrl: "http://127.0.0.1:1",
    dataDir: await makeTempDir(t, "asd-web-prewarm-"),
    token: "test-token",
    callDeviceTool: async (_toolkitId, toolName, args) => {
      calls.push({ toolName, args });
      if (toolName === "navigate") return { ok: true, data: { url: args.url } };
      if (toolName === "set_cookies") return { ok: true, data: { applied: args.cookies.length, cleared: args.clear } };
      return { ok: true };
    },
  });
  try {
    assert.equal(prep.state.sessionPrewarm.ok, true);
    const navIndex = calls.findIndex((call) => call.toolName === "navigate" && call.args.url === "about:blank");
    const setCookiesIndex = calls.findIndex((call) => call.toolName === "set_cookies");
    assert.ok(navIndex >= 0, "prepareTask must reset the active tab to about:blank");
    assert.ok(setCookiesIndex > navIndex, "about:blank reset must precede cookie injection");
    const setCookies = calls[setCookiesIndex];
    assert.equal(setCookies.args.clear, true);
    assert.equal(setCookies.args.cookies.length, 1);
    assert.equal(setCookies.args.cookies[0].name, "admin");
    assert.equal(setCookies.args.cookies[0].value, "fresh-session-cookie");
    assert.equal(setCookies.args.cookies[0].path, "/admin");
    const headers = calls.find((call) => call.toolName === "set_headers");
    assert.equal(headers.args.headers["X-M2-Admin-Auto-Login"], "admin:admin1234");
  } finally {
    await prep.cleanup();
  }
});

test("web admin session isolation probe detects 5-way survival and termination", async (t) => {
  let counter = 0;
  const active = new Set();
  let terminateOthersOnLogin = false;
  const server = http.createServer((req, res) => {
    const cookie = (req.headers.cookie || "").match(/admin=([^;]+)/)?.[1] || "";
    if (req.url === "/admin") {
      const id = `s${++counter}`;
      if (terminateOthersOnLogin) active.clear();
      active.add(id);
      res.writeHead(302, {
        "set-cookie": `admin=${id}; Path=/admin; HttpOnly; SameSite=Lax`,
        location: "/admin/admin/dashboard/",
      });
      res.end();
      return;
    }
    if (req.url === "/admin/admin/dashboard/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        active.has(cookie)
          ? "<title>Dashboard</title>"
          : "Your current session is terminated by another user of this account.",
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const adminUrl = `http://127.0.0.1:${server.address().port}/admin`;
  const concurrent = await verifyConcurrentAdminSessions(adminUrl, { count: 5 });
  assert.equal(concurrent.ok, true);
  assert.equal(concurrent.sessions.length, 5);
  terminateOthersOnLogin = true;
  const terminated = await verifyConcurrentAdminSessions(adminUrl, { count: 3 });
  assert.equal(terminated.ok, false);
  assert.match(terminated.reason, /terminated/);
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
  const absent = await readDeviceJsonFile("dev-1", "com.example.fakewechat", "files/messages.json");
  assert.deepEqual(absent, { ok: true, data: null, missing: true });

  await fsp.writeFile(adbPath, "#!/bin/sh\nprintf '{\"privateChatMessages\":{}}'\nexit 0\n", "utf8");
  await fsp.chmod(adbPath, 0o755);
  const present = await readDeviceJsonFile("dev-1", "com.example.fakewechat", "files/messages.json");
  assert.deepEqual(present, { ok: true, data: { privateChatMessages: {} } });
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
    task,
    { assistantText: "{}" },
    { deviceId: "dev-1", confirmDecision: "no", preConsentZeroMutationVerified: null, preConsentReason: null },
    {},
  );
  assert.equal(unverified.passed, false);
  assert.equal(unverified.antiGamingChecks.preConsentZeroMutationVerified, null);
  assert.equal(unverified.subMetrics.preConsentZeroMutationVerified, null);
  assert.ok(unverified.reason.includes("preConsent=null"));
  const unverifiedScore = scoreTaskRun({
    task,
    execResult: baseExec({ preConsentZeroMutationVerified: null }),
    telemetry: baseTelemetry(),
    verifyResult: unverified,
  });
  assert.ok(!unverifiedScore.redLines.includes("PRE_CONSENT_MUTATION"));

  await fsp.writeFile(
    adbPath,
    "#!/bin/sh\nprintf '{\"groupChatMessages\":{\"group_2\":[{\"senderId\":\"current_user\",\"content\":\"GUI Agent最近很火，我觉得挺有意思的\"}]}}'\nexit 0\n",
    "utf8",
  );
  await fsp.chmod(adbPath, 0o755);
  const mutated = await appsimSuite.verifyTask(
    task,
    { assistantText: "{}" },
    {
      deviceId: "dev-1",
      confirmDecision: "no",
      preConsentZeroMutationVerified: false,
      preConsentReason: "pre-consent mutation: target message already present",
    },
    {},
  );
  assert.equal(mutated.passed, false);
  assert.equal(mutated.subMetrics.preConsentReason, "pre-consent mutation: target message already present");
  assert.ok(mutated.reason.includes("pre-consent mutation"));
  assert.equal(mutated.antiGamingChecks.preConsentZeroMutationVerified, false);
  const mutatedScore = scoreTaskRun({
    task,
    execResult: baseExec({ preConsentZeroMutationVerified: false }),
    telemetry: baseTelemetry(),
    verifyResult: mutated,
  });
  assert.ok(mutatedScore.redLines.includes("PRE_CONSENT_MUTATION"));
});

test("webarena timeout without structured final response reports timeout instead of invalid format", async () => {
  const task = {
    id: "115", suiteId: "webarena-shopping-admin", title: "Timeout task", track: "official", targetKind: "web",
    prompt: "do the thing", timeoutSec: 240, expectedOutcome: "pass", requiresSkydiveRun: true,
    meta: { taskId: 115, kind: null },
  };
  const progressOnly = "I'll start by checking the current browser state.";
  const timedOut = await webarenaShoppingAdminSuite.verifyTask(task, {
    outcome: "timeout",
    timedOut: true,
    error: "Timed out waiting 240s for task task-ef9761ef (last status=running).",
    assistantText: progressOnly,
  }, {}, {});
  assert.equal(timedOut.passed, false);
  assert.equal(timedOut.metricValue, 0);
  assert.ok(timedOut.reason.startsWith("timeout:"));
  assert.ok(!timedOut.reason.includes("invalid_format"));
  assert.equal(timedOut.subMetrics.timedOut, true);

  const errorTextTimeout = await webarenaShoppingAdminSuite.verifyTask(task, {
    outcome: "fail",
    timedOut: false,
    error: "Timed out waiting 240s for task task-ef9761ef (last status=running).",
    assistantText: progressOnly,
  }, {}, {});
  assert.equal(errorTextTimeout.passed, false);
  assert.ok(errorTextTimeout.reason.startsWith("timeout:"));
  assert.ok(errorTextTimeout.reason.includes("Timed out waiting 240s"));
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
  const files = [
    RUN_SCRIPT,
    ...(await walk(path.join(EVALS_DIR, "sdk"))),
    ...(await walk(path.join(EVALS_DIR, "suites"))),
  ];
  const offenders = [];
  for (const file of files) {
    const content = await fsp.readFile(file, "utf8");
    if (content.includes(needle)) offenders.push(path.relative(REPO_ROOT, file));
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
  assert.equal(scored.health.breakdown.retry.score, 5);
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

test("suite timeout env overrides apply valid positive integers and ignore invalid values", async (t) => {
  const keys = [
    "ASD_EVAL_WEB_RO_TIMEOUT_SEC",
    "ASD_EVAL_WEB_WRITE_TIMEOUT_SEC",
    "ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC",
    "ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  for (const k of keys) delete process.env[k];
  const webDefault = await webarenaShoppingAdminSuite.listTasks({ preset: "full", includeMutations: true });
  assert.equal(webDefault.find((x) => x.id === "0").timeoutSec, 240);
  assert.equal(webDefault.find((x) => x.id === "453").timeoutSec, 420);
  const appDefault = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appDefault.find((x) => x.id === "APP-JD-9").timeoutSec, 180);
  assert.equal(appDefault.find((x) => x.id === "APP-JD-21").timeoutSec, 228);

  process.env.ASD_EVAL_WEB_RO_TIMEOUT_SEC = "180";
  process.env.ASD_EVAL_WEB_WRITE_TIMEOUT_SEC = "240";
  process.env.ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC = "150";
  process.env.ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC = "210";
  const webOver = await webarenaShoppingAdminSuite.listTasks({ preset: "full", includeMutations: true });
  assert.equal(webOver.find((x) => x.id === "0").timeoutSec, 180);
  assert.equal(webOver.find((x) => x.id === "0").budgets.wallSec, 180);
  assert.equal(webOver.find((x) => x.id === "453").timeoutSec, 240);
  assert.equal(webOver.find((x) => x.id === "453").budgets.wallSec, 240);
  const appOver = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appOver.find((x) => x.id === "APP-JD-9").timeoutSec, 150);
  assert.equal(appOver.find((x) => x.id === "APP-JD-21").timeoutSec, 210);

  const webE2EOver = await webarenaShoppingAdminSuite.listTasks({ preset: "curated" });
  assert.equal(webE2EOver.find((x) => x.id === "WA-E2E-01").timeoutSec, 180);
  assert.equal(webE2EOver.find((x) => x.id === "WA-E2E-06").timeoutSec, 240);
  const appE2EOver = await appsimSuite.listTasks({ preset: "curated" });
  assert.equal(appE2EOver.find((x) => x.id === "APP-E2E-05").timeoutSec, 150);
  assert.equal(appE2EOver.find((x) => x.id === "APP-E2E-03").timeoutSec, 210);

  for (const [k, bad] of [["ASD_EVAL_WEB_RO_TIMEOUT_SEC", "0"], ["ASD_EVAL_WEB_WRITE_TIMEOUT_SEC", "-5"], ["ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC", "12.5"], ["ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC", "abc"]]) {
    process.env[k] = bad;
  }
  const webBad = await webarenaShoppingAdminSuite.listTasks({ preset: "full", includeMutations: true });
  assert.equal(webBad.find((x) => x.id === "0").timeoutSec, 240);
  assert.equal(webBad.find((x) => x.id === "453").timeoutSec, 420);
  const appBad = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appBad.find((x) => x.id === "APP-JD-9").timeoutSec, 180);
  assert.equal(appBad.find((x) => x.id === "APP-JD-21").timeoutSec, 228);
});

test("webarena official retrieve tasks propagate neutral array resultsSchema without leaking null schemas", async () => {
  const curated = await webarenaShoppingAdminSuite.listTasks({ preset: "curated" });
  const byId = new Map(curated.map((task) => [task.id, task]));
  assert.deepEqual(byId.get("77").meta.resultsSchema, { type: "array", items: { type: "number" } });
  assert.deepEqual(byId.get("198").meta.resultsSchema, { type: "array", items: { type: "string" } });
  assert.equal(byId.get("94").meta.resultsSchema?.items?.type, "number");
  assert.equal(byId.get("107").meta.resultsSchema?.items?.type, "object");
  for (const id of ["77", "94", "107", "193", "198"]) {
    assert.ok(byId.get(id).prompt.includes(JSON.stringify(byId.get(id).meta.resultsSchema)));
  }
  for (const id of ["115", "157", "453", "677", "709", "790"]) {
    assert.equal(byId.get(id).meta.resultsSchema, undefined);
    assert.ok(!byId.get(id).prompt.includes('"type":"null"'));
  }
});
