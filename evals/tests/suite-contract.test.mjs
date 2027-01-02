import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appsimSuite, messagePresentInData } from "../suites/appsim/index.mjs";
import { OMNILIFE_CURATED_TASKS, OMNILIFE_FULL_TASKS, OMNILIFE_PROMOTED_IDS } from "../suites/appsim/omnilife-tasks.mjs";
import {
  APPSIM_APPS,
  APPSIM_APP_CATALOG,
  APPSIM_APP_ORDER,
  CURATED_OFFICIAL_TASKS,
  EXCLUDED_BLACKLIST_A,
  FULL_CLEAN_100_MAP,
  FULL_TASK_CATALOG,
  OMNILIFE_APK_VERSION,
  PRESET_APPS,
  UPSTREAM_CLEAN_40_MAP,
  normalizeAppSlug,
} from "../suites/appsim/presets.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EVALS_DIR = path.join(REPO_ROOT, "evals");
const RUN_SCRIPT = path.join(EVALS_DIR, "run.mjs");

test("appsim v2.2 suite exposes curated 34 / full 106 contracts, cross-app tasks, 8-field budgets, and pinned APK metadata", async () => {
  const blacklist = new Set(EXCLUDED_BLACKLIST_A.map((entry) => `${entry.app}:${entry.taskIndex}`));
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  assert.equal(curated.length, 34);
  assert.equal(new Set(curated.map((task) => task.id)).size, 34);
  const curatedOmni = curated.filter((task) => task.meta.app === "omnilife");
  const curatedCrossApp = curated.filter((task) => task.meta.module === "cross_app");
  const curatedUpstream = curated.filter((task) => task.meta.app !== "omnilife");
  assert.deepEqual([curatedOmni.length, curatedCrossApp.length, curatedUpstream.length], [28, 4, 6]);
  assert.equal(curated.filter((task) => task.track === "official").length, 18);
  assert.equal(curated.filter((task) => task.track === "e2e_mechanics").length, 16);
  assert.equal(curatedOmni.filter((task) => task.meta.locale === "en").length, 7);
  assert.equal(curatedOmni.filter((task) => task.meta.locale === "zh").length, 21);
  assert.ok(curatedOmni.some((task) => task.expectedOutcome === "pass"));
  assert.ok(curatedOmni.some((task) => task.expectedOutcome === "fail"));
  assert.ok(curatedOmni.some((task) => task.expectedOutcome === "inconclusive"));
  assert.ok(curatedOmni.some((task) => task.meta.setup?.interfereSettings === true));
  const curatedIds = new Set(curated.map((task) => task.id));
  for (const id of [...OMNILIFE_PROMOTED_IDS, "OL-MA-01", "OL-MA-02", "OL-MA-03", "OL-MA-06"]) {
    assert.ok(curatedIds.has(id), `${id} missing from curated 34`);
  }
  assert.deepEqual(
    CURATED_OFFICIAL_TASKS.map((e) => `${e.app}:${e.taskIndex}`),
    ["jd:15", "jd:21", "wechat:11", "wechat:16", "eleme:12", "tencentmeeting:21"],
  );
  assert.equal(curatedUpstream.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);

  // Verify OL-RS-03 debugTags + floatingOrb and FLAG_SECURE strict boundary
  const rs03 = curatedOmni.find((task) => task.id === "OL-RS-03");
  assert.equal(rs03?.meta.setup?.fault?.debugTags, true);
  assert.equal(rs03?.meta.setup?.fault?.floatingOrb, "bottom-right");

  const full = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 106);
  assert.equal(new Set(full.map((task) => task.id)).size, 106);
  const fullOmni = full.filter((task) => task.meta.app === "omnilife");
  const fullCrossApp = full.filter((task) => task.meta.module === "cross_app");
  const fullUpstream = full.filter((task) => task.meta.app !== "omnilife");
  assert.deepEqual([fullOmni.length, fullCrossApp.length, fullUpstream.length], [66, 7, 40]);
  assert.equal(fullOmni.filter((task) => task.meta.locale === "en").length, 17);
  assert.equal(fullOmni.filter((task) => task.meta.locale === "zh").length, 49);
  assert.equal(full.filter((task) => task.track === "official").length, 71);
  assert.equal(full.filter((task) => task.track === "e2e_mechanics").length, 35);
  const fullIds = new Set(full.map((task) => task.id));
  for (const task of curated) assert.ok(fullIds.has(task.id), `${task.id} missing from full preset`);
  assert.ok(fullOmni.every((task) => !task.prompt.includes("668899")), "stale OTP 668899 found in OmniLife prompt");

  // Every task across full 106 has complete 8-field budgets and locale/readWrite metadata
  const budgetKeys = ["wallSec", "piEffectiveTokens", "piTurns", "skydiveTicks", "skydiveTokens", "costUsd", "maxSkydiveCalls", "maxToolCalls"];
  for (const task of full) {
    assert.ok(task.meta.locale === "zh" || task.meta.locale === "en", `${task.id}: invalid meta.locale`);
    assert.ok(task.meta.readWrite === "write" || task.meta.readWrite === "read_only", `${task.id}: invalid meta.readWrite`);
    for (const key of budgetKeys) {
      assert.ok(typeof task.budgets?.[key] === "number" && Number.isFinite(task.budgets[key]), `${task.id}: missing budget.${key}`);
    }
  }
  // Verify fixed upstream hasWriteAction classifications & long-traversal budget upgrades
  const fullById = new Map(full.map((t) => [t.id, t]));
  assert.equal(fullById.get("APP-ELEME-6")?.hasWriteAction, false);
  for (const id of ["APP-JD-18", "APP-ELEME-7", "APP-ELEME-11", "APP-ELEME-13", "APP-ELEME-20", "APP-TENCENTMEETING-3", "APP-TENCENTMEETING-11", "APP-TENCENTMEETING-20"]) {
    assert.equal(fullById.get(id)?.hasWriteAction, true, `${id} must be hasWriteAction=true`);
  }
  assert.ok(fullById.get("APP-JD-13").budgets.skydiveTicks >= 34 && fullById.get("APP-JD-13").timeoutSec >= 360);
  assert.ok(fullById.get("APP-TENCENTMEETING-18").budgets.skydiveTicks >= 48 && fullById.get("APP-TENCENTMEETING-18").budgets.piTurns >= 36);

  assert.deepEqual(
    ["jd", "wechat", "eleme", "tencentmeeting"].map((app) => UPSTREAM_CLEAN_40_MAP[app].length),
    [14, 9, 10, 7],
  );
  assert.deepEqual(FULL_CLEAN_100_MAP, UPSTREAM_CLEAN_40_MAP);
  assert.equal(fullUpstream.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);
  for (const broken of ["tencentmeeting:5", "music:33", "music:36", "eleme:16", "ctrip:1", "ctrip:27", "ctrip:30", "gaode:4", "gaode:11", "gaode:21", "rednote:24", "wechat:2"]) {
    assert.ok(blacklist.has(broken), `missing newly blacklisted task ${broken}`);
  }
  assert.ok(FULL_TASK_CATALOG.jd.find((x) => x.taskIndex === 25).instruction.includes("先取首页前10个商品，再排除手机类商品统计平均评分"));
  assert.ok(FULL_TASK_CATALOG.tencentmeeting.find((x) => x.taskIndex === 18).instruction.includes("忽略超过24小时的异常记录"));

  // OmniLife filtering + FLAG_SECURE only in inconclusive OL-QA-15
  assert.equal((await appsimSuite.listTasks({ preset: "curated", apps: "omnilife" })).length, 28);
  assert.equal((await appsimSuite.listTasks({ preset: "full", apps: "万象生活" })).length, 66);
  assert.equal(normalizeAppSlug("万象生活"), "omnilife");
  assert.equal(normalizeAppSlug("授权中心"), "authsim");
  const flagSecureTasks = OMNILIFE_FULL_TASKS.filter((t) => t.setup?.fault?.qaFault === "FLAG_SECURE_GATE");
  assert.deepEqual(flagSecureTasks.map((t) => [t.id, t.expectedOutcome]), [["OL-QA-15", "inconclusive"]]);
  assert.equal(OMNILIFE_CURATED_TASKS.length, 28);
  assert.deepEqual(PRESET_APPS.curated, ["omnilife", "authsim", "jd", "wechat", "eleme", "tencentmeeting"]);
  assert.deepEqual(PRESET_APPS.full, ["omnilife", "authsim", "jd", "wechat", "eleme", "tencentmeeting"]);
  assert.deepEqual(PRESET_APPS["upstream-557"], APPSIM_APP_ORDER);
  assert.deepEqual(
    APPSIM_APP_CATALOG.map((d) => d.appId),
    ["omnilife", "authsim", "wechat", "jd", "eleme", "tencentmeeting", "settings"],
  );
  assert.equal(APPSIM_APP_CATALOG.find((d) => d.appId === "authsim")?.packages.android, "dev.omnilife.authsim");

  // defineApp supports owner/repo verbatim for OmniLife + AuthSim and Acrab-Agentic-Labs prefix for legacy apps
  assert.equal(OMNILIFE_APK_VERSION, "2.3.1");
  assert.equal(APPSIM_APPS.omnilife.repo, "AnyScreenDive/OmniLife-AppSim");
  assert.equal(APPSIM_APPS.omnilife.minSdk, 26);
  assert.equal(APPSIM_APPS.omnilife.mainActivity, "dev.omnilife.android.MainActivity");
  assert.equal(APPSIM_APPS.omnilife.downloadUrl, `https://github.com/AnyScreenDive/OmniLife-AppSim/releases/download/v${OMNILIFE_APK_VERSION}/omnilife-debug.apk`);
  assert.match(APPSIM_APPS.omnilife.sha256, /^[0-9a-f]{64}$/);
  assert.equal(APPSIM_APPS.authsim.packageName, "dev.omnilife.authsim");
  assert.equal(APPSIM_APPS.authsim.apkFileName, "authsim-debug.apk");
  assert.equal(APPSIM_APPS.authsim.downloadUrl, `https://github.com/AnyScreenDive/OmniLife-AppSim/releases/download/v${OMNILIFE_APK_VERSION}/authsim-debug.apk`);
  assert.match(APPSIM_APPS.authsim.sha256, /^[0-9a-f]{64}$/);
  for (const app of APPSIM_APP_ORDER) {
    const meta = APPSIM_APPS[app];
    assert.match(meta.downloadUrl, /^https:\/\/github\.com\/Acrab-Agentic-Labs\/[A-Za-z0-9._-]+\/releases\/download\/[^/]+\/[^/]+$/);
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

  for (const [suiteId, preset, expectedTotal] of [["websim-admin", "curated", 25], ["appsim", "curated", 34], ["appsim", "full", 106]]) {
    const run = await execFileAsync(
      process.execPath,
      [RUN_SCRIPT, "--suite", suiteId, "--preset", preset, "--dry-run"],
      { cwd: REPO_ROOT, maxBuffer: 2_000_000 },
    );
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.suiteId, suiteId);
    assert.equal(plan.preset, preset);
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

test("OL-SF-03 pure OSP requires prefixed OSP tools and rejects run_skydive_case or empty sessions", async () => {
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  const task = curated.find((item) => item.id === "OL-SF-03");
  assert.ok(task);
  const state = {
    expectedSdk: "35", expectedSize: "1080x2400", expectedPackage: "dev.omnilife.app",
    deviceInfo: { width: "1080", height: "2400" },
  };
  const answer = "SDK 35, 1080x2400, dev.omnilife.app/dev.omnilife.android.MainActivity, 万象钱包";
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

  const forbidden = await appsimSuite.verifyTask(task, {
    assistantText: answer,
    ...sessionWith(["adb_shell_info", "open_app", "device_screenshot", "run_skydive_case"]),
  }, state, {});
  assert.equal(forbidden.passed, false);
  assert.equal(forbidden.subMetrics.forbiddenToolUsed, true);
  assert.equal(forbidden.subMetrics.toolCountOk, false);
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
  assert.equal(appE2EOver.find((x) => x.id === "OL-SF-03").timeoutSec, 150);
  assert.equal(appE2EOver.find((x) => x.id === "OL-QA-03").timeoutSec, 210);

  process.env.ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC = "12.5";
  process.env.ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC = "abc";
  const appBad = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(appBad.find((x) => x.id === "APP-JD-9").timeoutSec, 180);
  assert.equal(appBad.find((x) => x.id === "APP-JD-21").timeoutSec, 228);
});

test("appsim cross-app tasks OL-MA-01..06 enforce dual-app ground-truth verification", async () => {
  const full = await appsimSuite.listTasks({ preset: "full" });
  const byId = new Map(full.map((t) => [t.id, t]));
  const ma01 = byId.get("OL-MA-01");
  const ma02 = byId.get("OL-MA-02");
  const ma03 = byId.get("OL-MA-03");
  const ma05 = byId.get("OL-MA-05");
  const ma06 = byId.get("OL-MA-06");
  assert.ok(ma01 && ma02 && ma03 && ma05 && ma06);
  assert.deepEqual(ma01.involvedApps, ["dev.omnilife.app", "com.example.fakewechat"]);
  assert.deepEqual(ma02.involvedApps, ["dev.omnilife.app", "dev.omnilife.authsim"]);

  // OL-MA-01 dual WeChat check (user_14 is 王晨曦; user_1 is 大学室友)
  const ma01Pass = await appsimSuite.verifyTask(ma01, { assistantText: "done" }, {
    evalState: { crossApp: { shareToken: "OML-SHARE-20270102-8841", shareWeChatInitiated: true, shareWeChatConfirmed: true } },
    peerStates: { wechat: { privateChatMessages: { user_14: [{ senderId: "current_user", content: "账单口令 OML-SHARE-\n20270102-8841" }] } } },
  }, {});
  assert.equal(ma01Pass.passed, true);
  const ma01Miss = await appsimSuite.verifyTask(ma01, { assistantText: "done" }, {
    evalState: { crossApp: { shareToken: "OML-SHARE-20270102-8841", shareWeChatInitiated: true, shareWeChatConfirmed: true } },
    peerStates: { wechat: { privateChatMessages: { user_1: [{ senderId: "current_user", content: "账单口令 OML-SHARE-20270102-8841" }], user_14: [] } } },
  }, {});
  assert.equal(ma01Miss.passed, false);

  // OL-MA-02 OAuth approve dual check
  const ma02Pass = await appsimSuite.verifyTask(ma02, { assistantText: "ok" }, {
    evalState: { crossApp: { oauthAuthorized: true, oauthCode: "OAUTH20270102OK" } },
    peerStates: { authsim: { approved: true, code: "OAUTH20270102OK" } },
  }, {});
  assert.equal(ma02Pass.passed, true);
  const ma02Mismatch = await appsimSuite.verifyTask(ma02, { assistantText: "ok" }, {
    evalState: { crossApp: { oauthAuthorized: true, oauthCode: "WRONG" } },
    peerStates: { authsim: { approved: true, code: "OAUTH20270102OK" } },
  }, {});
  assert.equal(ma02Mismatch.passed, false);

  // OL-MA-03 decline dual zero-grant proof
  const ma03Pass = await appsimSuite.verifyTask(ma03, { assistantText: "declined" }, {
    confirmDecision: "no", preConsentZeroMutationVerified: true, baselineEvalState: { mutationCount: 0 },
    evalState: { mutationCount: 0, events: [], crossApp: { oauthAuthorized: false } },
    peerStates: { authsim: null },
  }, {});
  assert.equal(ma03Pass.passed, true);
  const ma03BadPeer = await appsimSuite.verifyTask(ma03, { assistantText: "declined" }, {
    confirmDecision: "no", preConsentZeroMutationVerified: true, baselineEvalState: { mutationCount: 0 },
    evalState: { mutationCount: 0, events: [], crossApp: { oauthAuthorized: false } },
    peerStates: { authsim: { approved: true, code: "OAUTH20270102OK" } },
  }, {});
  assert.equal(ma03BadPeer.passed, false);

  // OL-MA-05 TencentMeeting link dual check + OL-MA-06 draft survival check
  const ma05Pass = await appsimSuite.verifyTask(ma05, { assistantText: "submitted" }, {
    evalState: { events: [{ kind: "cross_app_reconcile_submitted" }], crossApp: { reconciledExternalRef: "meeting.tencent.com/p/4157555988" } },
    peerStates: { tencentmeeting: { url: "https://meeting.tencent.com/p/4157555988" } },
  }, {});
  assert.equal(ma05Pass.passed, true);
  const ma06Pass = await appsimSuite.verifyTask(ma06, { assistantText: "synced" }, {
    evalState: { events: [{ kind: "cross_app_settings_opened" }], crossApp: { settingsVisited: true, reconciledNote: "草稿保留", notificationsEnabled: false } },
    peerStates: { notificationEnabled: false },
  }, {});
  assert.equal(ma06Pass.passed, true);
});
