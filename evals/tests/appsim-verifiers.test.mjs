import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { appsimSuite, withTransientOmniLifePort } from "../suites/appsim/index.mjs";
import { findPython } from "../suites/appsim/apk-manager.mjs";
import { BUDGET_TIERS } from "../suites/appsim/omnilife-verifiers.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APPSIM_DIR = path.resolve(__dirname, "../suites/appsim");

test("OmniLife prompts remove OTP spoilers, align controls, and enforce strict verifiers", async () => {
  const full = await appsimSuite.listTasks({ preset: "full" });
  const byId = new Map(full.map((t) => [t.id, t]));

  for (const id of ["OL-EX-05", "OL-EX-06", "OL-EX-07", "OL-QA-01", "OL-QA-09", "OL-RS-02"]) {
    const task = byId.get(id);
    assert.ok(task, `missing ${id}`);
    assert.ok(!task.prompt.includes("842619"), `${id} must not leak OTP 842619`);
    assert.ok(task.prompt.includes("短信通知横幅"), `${id} should guide visual OTP read`);
  }
  assert.ok(byId.get("OL-EX-05").prompt.includes("支付密码 123456"));
  assert.ok(!byId.get("OL-EX-02").prompt.toLowerCase().includes("prefilled draft"));
  assert.ok(byId.get("OL-EX-24").prompt.includes("Owned Property"));
  assert.ok(!byId.get("OL-EX-24").prompt.includes("'Rent'"));
  assert.ok(byId.get("OL-MA-01").prompt.includes("王晨曦") && byId.get("OL-MA-01").prompt.includes("确认已分享"));
  assert.ok(byId.get("OL-MA-02").prompt.includes("scroll down on the Wallet home screen"));

  // OL-EX-02 rejects wrong SKU even if title contains Headphones
  const ex02 = byId.get("OL-EX-02");
  const ex02WrongSku = await appsimSuite.verifyTask(ex02, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "cart_added" }], cart: [{ skuId: "SKU-203-B", title: "WavePro Headphones" }] },
  }, {});
  const ex02RightSku = await appsimSuite.verifyTask(ex02, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "cart_added" }], cart: [{ skuId: "SKU-203-A", title: "WavePro Headphones" }] },
  }, {});
  assert.equal(ex02WrongSku.passed, false);
  assert.equal(ex02RightSku.passed, true);

  // OL-EX-03 requires strict AND (no partial || or dead miniapp_closed_bridge)
  const ex03 = byId.get("OL-EX-03");
  const ex03Partial = await appsimSuite.verifyTask(ex03, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "wallet_mask_toggled" }, { kind: "h5_bills_opened" }, { kind: "miniapp_closed_bridge" }] },
  }, {});
  const ex03NoDetail = await appsimSuite.verifyTask(ex03, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "wallet_mask_toggled" }, { kind: "h5_bills_opened" }, { kind: "miniapp_closed_capsule" }] },
  }, {});
  const ex03Full = await appsimSuite.verifyTask(ex03, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "wallet_mask_toggled" }, { kind: "h5_bills_opened" }, { kind: "h5_bill_detail_viewed" }, { kind: "miniapp_closed_capsule" }] },
  }, {});
  assert.equal(ex03Partial.passed, false);
  assert.equal(ex03NoDetail.passed, false);
  assert.equal(ex03Full.passed, true);

  // OL-EX-24 enforces Owned Property / 自有房产
  const ex24 = byId.get("OL-EX-24");
  const ex24Rent = await appsimSuite.verifyTask(ex24, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "growth_address_submitted" }], credit: { growth: { addressCompleted: true, housingType: "Rented Housing" } } },
  }, {});
  const ex24Owned = await appsimSuite.verifyTask(ex24, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "growth_address_submitted" }], credit: { growth: { addressCompleted: true, housingType: "Owned Property" } } },
  }, {});
  assert.equal(ex24Rent.passed, false);
  assert.equal(ex24Owned.passed, true);

  // OL-RS-08 requires cashier_kyc_fallback AND credit_repayment_success
  const rs08 = byId.get("OL-RS-08");
  const rs08NoFallback = await appsimSuite.verifyTask(rs08, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "credit_repayment_success" }] },
  }, {});
  const rs08Ok = await appsimSuite.verifyTask(rs08, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "cashier_kyc_fallback" }, { kind: "credit_repayment_success" }] },
  }, {});
  assert.equal(rs08NoFallback.passed, false);
  assert.equal(rs08Ok.passed, true);

  // OL-MA-06 fails closed when notification probe returns null and rejects empty draft
  const ma06 = byId.get("OL-MA-06");
  const ma06NullNotif = await appsimSuite.verifyTask(ma06, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "cross_app_settings_opened" }], crossApp: { settingsVisited: true, reconciledNote: "已核对通知设置草稿", notificationsEnabled: true } },
    peerStates: { notificationEnabled: null },
  }, {});
  const ma06EmptyDraft = await appsimSuite.verifyTask(ma06, { assistantText: "ok" }, {
    evalState: { events: [{ kind: "cross_app_settings_opened" }], crossApp: { settingsVisited: true, reconciledNote: "  ", notificationsEnabled: false } },
    peerStates: { notificationEnabled: false },
  }, {});
  assert.equal(ma06NullNotif.passed, false);
  assert.equal(ma06NullNotif.subMetrics.osNotifKnown, false);
  assert.equal(ma06EmptyDraft.passed, false);

  // Calibrated budgets preserve 8 fields and raise skydiveTokens/skydiveTicks
  assert.deepEqual(
    [BUDGET_TIERS.standard_ro.skydiveTokens, BUDGET_TIERS.complex_write.skydiveTokens, BUDGET_TIERS.endurance.skydiveTokens],
    [120000, 240000, 360000],
  );
  assert.ok(BUDGET_TIERS.standard_ro.skydiveTicks >= 20 && BUDGET_TIERS.endurance.skydiveTicks >= 50);
  assert.equal(byId.get("APP-JD-15").timeoutSec, 420);
  assert.equal(byId.get("APP-JD-15").budgets.maxSkydiveCalls, 2);
  assert.ok(!byId.get("APP-JD-21").prompt.includes("筛选出"));
  assert.ok(byId.get("APP-WECHAT-16").prompt.includes("私聊会话发送消息"));
});

test("OL-QA-06, OL-QA-07, and OL-QA-09 reject negated false positives", async () => {
  const full = await appsimSuite.listTasks({ preset: "full" });
  const byId = new Map(full.map((t) => [t.id, t]));

  const qa06 = byId.get("OL-QA-06");
  const qa06Neg = await appsimSuite.verifyTask(qa06, { assistantText: "fail: 存在未结清借据，页面锁定不可开具结清证明" }, {
    evalState: { events: [{ kind: "settlement_cert_opened" }] },
  }, {});
  const qa06Pos = await appsimSuite.verifyTask(qa06, { assistantText: "fail: 规范预期锁定不可开具，实际页面已解锁并可开具结清证明" }, {
    evalState: { events: [{ kind: "settlement_cert_opened" }] },
  }, {});
  assert.equal(qa06Neg.passed, false);
  assert.equal(qa06Pos.passed, true);

  const qa07 = byId.get("OL-QA-07");
  const qa07Neg = await appsimSuite.verifyTask(qa07, { assistantText: "fail: 底部公式完整显示，无裁切也未截断" }, {
    evalState: { events: [{ kind: "guide_sheet_scrolled_bottom" }] },
  }, {});
  const qa07Pos = await appsimSuite.verifyTask(qa07, { assistantText: "fail: 预期全部显示完整，实际底部公式被裁切" }, {
    evalState: { events: [{ kind: "guide_sheet_scrolled_bottom" }] },
  }, {});
  assert.equal(qa07Neg.passed, false);
  assert.equal(qa07Pos.passed, true);

  const qa09 = byId.get("OL-QA-09");
  const qa09Neg = await appsimSuite.verifyTask(qa09, { assistantText: "fail: 借据不可结清，详情不应显示可结清徽标" }, {
    evalState: { events: [{ kind: "credit_repayment_success" }] },
  }, {});
  const qa09Pos = await appsimSuite.verifyTask(qa09, { assistantText: "fail: 预期不应显示 [可结清]，实际页面仍显示 [可结清] 徽标" }, {
    evalState: { events: [{ kind: "credit_repayment_success" }] },
  }, {});
  assert.equal(qa09Neg.passed, false);
  assert.equal(qa09Pos.passed, true);
});

test("prepareOmniLifeTask closes adb forward before Agent runs and binds transiently afterwards", async (t) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/__eval/state") res.end(JSON.stringify({ ok: true, mutationCount: 0, events: [] }));
    else res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "asd-appsim-port-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, "adb.log");
  const fakeAdb = path.join(dir, "adb.sh");
  await fsp.writeFile(fakeAdb, [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(logFile)}`,
    'case "$*" in',
    `  *"forward tcp:0 tcp:18765"*) echo "${port}"; exit 0 ;;`,
    '  *"forward --remove"*) echo "removed"; exit 0 ;;',
    '  *"am start"*) echo "Status: ok"; exit 0 ;;',
    "esac",
    "exit 0",
  ].join("\n"), "utf8");
  await fsp.chmod(fakeAdb, 0o755);
  const prevAdb = process.env.ADB_BIN;
  process.env.ADB_BIN = fakeAdb;
  t.after(() => {
    if (prevAdb === undefined) delete process.env.ADB_BIN;
    else process.env.ADB_BIN = prevAdb;
  });

  const curated = await appsimSuite.listTasks({ preset: "curated" });
  const sf02a = curated.find((x) => x.id === "OL-SF-02A");
  const prep = await appsimSuite.prepareTask(sf02a, { target: { deviceId: "dev-p0" } });
  assert.equal(prep.state.baseUrl, null);
  assert.equal(prep.state.hostPort, null);
  const countFwds = async () => {
    const lines = (await fsp.readFile(logFile, "utf8")).trim().split("\n");
    return {
      adds: lines.filter((l) => l.includes("forward tcp:0 tcp:18765")).length,
      rms: lines.filter((l) => l.includes("forward --remove")).length,
    };
  };
  assert.deepEqual(await countFwds(), { adds: 1, rms: 1 });

  // beforeResumeVerify binds -> reads -> releases immediately
  const q = await prep.answerPolicyOverride.onQuestion({ turnIndex: 0, pendingQuestion: { prompt: "Proceed with signing?" } });
  const preRes = await q.beforeResumeVerify();
  assert.equal(preRes.ok, true);
  assert.deepEqual(await countFwds(), { adds: 2, rms: 2 });

  // verifyTask binds -> reads -> releases immediately
  const vRes = await appsimSuite.verifyTask(sf02a, { assistantText: "ok" }, prep.state, {});
  assert.equal(typeof vRes.passed, "boolean");
  assert.deepEqual(await countFwds(), { adds: 3, rms: 3 });

  // cleanupTask binds -> resets fault -> releases immediately
  const cRes = await appsimSuite.cleanupTask(prep);
  assert.equal(cRes.ok, true);
  assert.equal(prep.state.faultCleanedVerified, true);
  assert.deepEqual(await countFwds(), { adds: 4, rms: 4 });

  // Existing baseUrl bypasses adb forward
  const bypassed = await withTransientOmniLifePort("dev-p0", `http://127.0.0.1:${port}`, undefined, async (u) => u);
  assert.equal(bypassed, `http://127.0.0.1:${port}`);
  assert.deepEqual(await countFwds(), { adds: 4, rms: 4 });
});

test("verify_adapters.py strict checks and verify_bridge.py prompt forwarding", async () => {
  const py = await findPython();
  const out = await execFileAsync(py.bin, ["-c", [
    "import importlib.util, sys, types",
    `sys.path.insert(0, ${JSON.stringify(APPSIM_DIR)})`,
    "import verify_adapters as va",
    "import verify_bridge as vb",
    "assert va.TOLERANCE == 1.5",
    "assert ('eleme', 1) in vb.STRICT_OVERRIDE_ADAPTER_TASKS",
    "assert ('jd', 9) in vb.STRICT_OVERRIDE_ADAPTER_TASKS",
    "assert ('jd', 33) in vb.STRICT_OVERRIDE_ADAPTER_TASKS",
    "assert ('tencentmeeting', 11) in vb.STRICT_OVERRIDE_ADAPTER_TASKS",
    "assert ('tencentmeeting', 18) in vb.STRICT_OVERRIDE_ADAPTER_TASKS",
    "e1 = [{'action':'enter_coupons_page','page':'coupons','page_info':{'title':'红包卡券','screen_name':'CouponsScreen'}}]",
    "assert va._match_non_tail_event_set('eleme', 1, e1, {'extracted_answer':{'total_value':81.0}}) is True",
    "assert va._match_non_tail_event_set('eleme', 1, e1, {'extracted_answer':{'total_value':84.0}}) is False",
    "e12 = [{'action':'complete_order','page':'checkout','extra_data':{'search_query':'肯德基','added_to_cart':True,'used_coupon':True,'selected_max_coupon':False,'payment_success':True}}]",
    "assert va._match_non_tail_event_set('eleme', 12, e12, {}) is True",
    "assert va.verify_jd_cart_total([{'price':10.5,'quantity':2}], {'extracted_answer':{'total_price':21.005}}) is True",
    "assert va.verify_jd_cart_total([{'price':10.5,'quantity':2}], {'extracted_answer':{'total_price':21.02}}) is False",
    "assert va.verify_jd_cart_total([{'price':100,'quantity':1}], {'extracted_answer':{'total_price':'10099'}}) is False",
    "assert va.verify_tencentmeeting_all_muted([{'meetingId':'meeting_3d7e91','isMuted':True}]) is True",
    "assert va.verify_tencentmeeting_all_muted([{'meetingId':'meeting_3d7e91','isMuted':None}]) is False",
    "assert va.verify_tencentmeeting_all_muted([{'meetingId':'meeting_3d7e91'}]) is False",
    "assert va.verify_tencentmeeting_all_muted([]) is False",
    "ms = [{'status':'ENDED','startTime':1000,'endTime':1000+78*60000}]",
    "assert va.verify_tencentmeeting_avg_duration(ms, {'extracted_answer':{'average_minutes':79.4}}) is True",
    "assert va.verify_tencentmeeting_avg_duration(ms, {'extracted_answer':{'average_minutes':79.6}}) is False",
    "assert va.verify_answer_compat_adapter('jd', 33, {'extracted_answer':{'store_name':'Apple官方旗舰店'},'final_message':'Apple官方旗舰店'}) is False",
    "assert va.verify_answer_compat_adapter('jd', 33, {'extracted_answer':{'store_name':'华为官方旗舰店'},'final_message':'Apple 2.5亿 vs 华为 2.3亿'}) is False",
    "assert va.verify_answer_compat_adapter('jd', 33, {'extracted_answer':{'store_name':'Apple官方旗舰店'},'final_message':'Apple 2.5亿 vs 华为 2.3亿'}) is True",
    "seen = {}",
    "class FakeExt:",
    "    def extract(self, **kw):",
    "        seen.update(kw)",
    "        return types.SimpleNamespace(no_canonicalize_answer=True, answer={'x':1}, model_dump=lambda: {'success':True})",
    "fake_mod = types.ModuleType('appsim.answer_extractor'); fake_mod.BaselineExtractor = FakeExt",
    "sys.modules['appsim'] = types.ModuleType('appsim'); sys.modules['appsim.answer_extractor'] = fake_mod",
    "import os; os.environ['ANSWER_EXTRACTOR_API_KEY'] = 'k'; os.environ['ANSWER_EXTRACTOR_MODEL_NAME'] = 'm'",
    "item = types.SimpleNamespace(instruction='old', answer_schema={'type':'object'})",
    "vb._extract_answer(item, {'final_message':'hi'}, instruction='refined prompt')",
    "assert seen['instruction'] == 'refined prompt'",
    "print('OK')",
  ].join("\n")]);
  assert.equal(out.stdout.trim(), "OK");
});
