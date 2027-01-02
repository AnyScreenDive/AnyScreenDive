// 46 full benchmark definitions for WebSim Admin Modules 3 (billing), 4 (tax), and 5 (shell/RBAC).
// Pure ESM, zero external dependencies, 100% synthetic open-source fixtures.

export const MERCHANT_DICT_MOCK = {
  code: 0,
  data: {
    items: [
      { id: "m-01", nameEn: "Meridian Retail", nameZh: "星河零售" },
      { id: "m-02", nameEn: "Pacific Goods", nameZh: "太平洋百货" },
      { id: "m-03", nameEn: "Aurora Apparel", nameZh: "极光服饰" },
      { id: "m-04", nameEn: "Summit Electronics", nameZh: "峰汇电子" },
      { id: "m-05", nameEn: "Harbor Foods", nameZh: "港湾食品" },
      { id: "m-06", nameEn: "Alpine Home", nameZh: "高山家居" },
    ],
  },
};

export const APP_DICT_MOCK_V2 = {
  code: 0,
  data: {
    items: [
      { id: "app-sim-01", nameEn: "Meridian Checkout App", nameZh: "星河收银应用" },
      { id: "app-sim-02", nameEn: "Pacific Mall Mini", nameZh: "太平洋商城端" },
      { id: "app-sim-03", nameEn: "Aurora Storefront", nameZh: "极光门店终端" },
      { id: "app-sim-04", nameEn: "Summit Direct Portal", nameZh: "峰汇直营门户" },
      { id: "app-sim-05", nameEn: "Harbor Express POS", nameZh: "港湾速结终端" },
      { id: "app-sim-06", nameEn: "Alpine Web Order", nameZh: "高山网页订购" },
    ],
  },
};

export const INVOICE_MERCHANTS_MOCK = {
  code: 0,
  data: {
    items: [
      { taxId: "TAX-9000-DEMO-0001", nameEn: "Meridian Retail Entity", nameZh: "星河零售主体" },
      { taxId: "TAX-9000-DEMO-0002", nameEn: "Pacific Goods Entity", nameZh: "太平洋百货主体" },
      { taxId: "TAX-9000-DEMO-0003", nameEn: "Aurora Apparel Entity", nameZh: "极光服饰主体" },
      { taxId: "TAX-9000-DEMO-0004", nameEn: "Summit Electronics Entity", nameZh: "峰汇电子主体" },
    ],
  },
};

const JSON_EN = "Return ONLY one JSON object matching the schema above. Do not fabricate values.";
const JSON_ZH = "仅返回一个符合上述结构的 JSON 对象，严禁编造任何数值。";

const BUDGET_STANDARD_RO = {
  wallSec: 240, maxSkydiveCalls: 1, maxToolCalls: 25,
  skydiveTicks: 28, skydiveTokens: 80000, piEffectiveTokens: 55000, piTurns: 10, costUsd: 0.05,
};
const BUDGET_COMPLEX_WRITE = {
  wallSec: 300, maxSkydiveCalls: 1, maxToolCalls: 30,
  skydiveTicks: 38, skydiveTokens: 110000, piEffectiveTokens: 75000, piTurns: 12, costUsd: 0.08,
};
const BUDGET_ENDURANCE = {
  wallSec: 360, maxSkydiveCalls: 1, maxToolCalls: 35,
  skydiveTicks: 46, skydiveTokens: 130000, piEffectiveTokens: 90000, piTurns: 14, costUsd: 0.10,
};

const seqErrThen200 = (status, name, url, code, message, json) => ({
  name,
  match: { url, method: "GET" },
  response: { status, sequence: [{ status, json: { code, message } }, { status: 200, json }] },
  minHits: 0,
});
const seq503Then200 = (n, u, c, m, j) => seqErrThen200(503, n, u, c, m, j);
const seq500Then200 = (n, u, c, m, j) => seqErrThen200(500, n, u, c, m, j);

function makeTask(spec) {
  const isWrite = spec.readWrite === "write";
  const defaultBudget = spec.complex ? BUDGET_ENDURANCE : (isWrite ? BUDGET_COMPLEX_WRITE : BUDGET_STANDARD_RO);
  const budgets = { ...(spec.budgets ?? defaultBudget) };
  return {
    id: spec.id,
    title: spec.title,
    track: spec.track ?? "official",
    module: spec.module,
    locale: spec.locale ?? "en",
    category: spec.category,
    readWrite: spec.readWrite ?? "read_only",
    hasWriteAction: isWrite,
    requiresSkydiveRun: spec.requiresSkydiveRun !== false,
    expectedOutcome: spec.expectedOutcome ?? "pass",
    timeoutSec: spec.timeoutSec ?? budgets.wallSec,
    budgets,
    ...(spec.expectedTools ? { expectedTools: spec.expectedTools } : {}),
    ...(spec.forbiddenTools ? { forbiddenTools: spec.forbiddenTools } : {}),
    ...(spec.requiredDualValues ? { requiredDualValues: spec.requiredDualValues } : {}),
    ...(spec.mockRules ? { mockRules: spec.mockRules } : {}),
    ...(spec.skipAutoLoginHeader ? { skipAutoLoginHeader: true } : {}),
    ...(spec.seedExpiredCookie ? { seedExpiredCookie: true } : {}),
    ...(spec.autoLoginValue ? { autoLoginValue: spec.autoLoginValue } : {}),
    prompt: [...spec.lines, spec.locale === "zh" ? JSON_ZH : JSON_EN, spec.schema].join("\n"),
    meta: {
      kind: spec.kind,
      startUrl: spec.startUrl,
      ...(spec.autoLoginValue ? { autoLoginValue: spec.autoLoginValue } : {}),
      ...(spec.mockRules ? { mockRules: spec.mockRules } : {}),
      ...(spec.metaExtra ?? {}),
    },
  };
}

// Module 3: billing (WS-F35..WS-F54, count=20)
// Balance: 16 official + 4 e2e_mechanics, 12 en + 8 zh, 12 read_only + 8 write.
// Outcomes: 19 pass + 1 fail (WS-F46).
const M3_BILLING_TASKS = [
  makeTask({
    id: "WS-F35", module: "billing", locale: "en", category: "async_race", readWrite: "write",
    title: "Channel dictionary 500 to 200 recovery inside Rule Drawer and rule persistence",
    kind: "m3_channel_dict_retry_write", startUrl: "__WEBSIM__/billing/rules?lang=en",
    mockRules: [{
      name: "fault-rule-1",
      match: { url: "/api/dicts/channels", method: "GET" },
      response: {
        status: 500,
        sequence: [
          { status: 500, json: { code: "DICT_UNAVAILABLE", message: "Channel catalog temporarily unavailable" } },
          { passthrough: true },
        ],
      },
      minHits: 0,
    }],
    metaExtra: { expectedMockHits: { "fault-rule-1": 2 } },
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'New Rule' to open the 1,080px drawer.",
      "1. Enter Rule Name 'WS-F35 Recovered Rule', Merchant 'Meridian Retail', and Application 'Meridian Checkout App'.",
      "2. Load Channel Type 'MERIDIAN_WEST_01' (if the channel dropdown initially loads empty due to a transient catalog error, search 'MERIDIAN_WEST_01' or reopen the dropdown to retry without modifying any request mocks).",
      "3. Enter Rate '0.0029' and submit to persist the rule to SQLite.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","ruleName":"<rule_name>","channelType":"<channel_type>","rateDecimal":"<rate_decimal>","recovered":<bool>}',
  }),
  makeTask({
    id: "WS-F36", module: "billing", locale: "zh", category: "async_race", readWrite: "read_only",
    title: "商户字典异常隔离与局部重试恢复不阻塞规则列表",
    kind: "m3_merchant_dict_retry", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    mockRules: [seq503Then200("fault-rule-1", "/api/dicts/merchants", "DICT_UNAVAILABLE", "Merchant dict offline", MERCHANT_DICT_MOCK)],
    metaExtra: { expectedMockHits: { "fault-rule-1": 2 } },
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh。",
      "1. 确认商户字典加载异常时计费规则表仍正常渲染 RULE-001，并记录其当前显示的原始商户编码。",
      "2. 点击「重试商户字典」按钮，核对原始编码恢复为商户中文名，全程零写操作。",
    ],
    schema: '结构：{"verdict":"<verdict>","rawMerchantId":"<raw_merchant_id>","recoveredMerchantName":"<merchant_name>","rulesLoaded":<bool>}',
  }),
  makeTask({
    id: "WS-F37", track: "e2e_mechanics", module: "billing", locale: "en", category: "async_race", readWrite: "read_only",
    title: "Simultaneous merchant and app dictionary failure independent local recovery",
    kind: "m3_dual_dict_retry", startUrl: "__WEBSIM__/billing/rules?lang=en",
    mockRules: [
      seq503Then200("fault-rule-1", "/api/dicts/merchants", "DICT_UNAVAILABLE", "Merchant dict offline", MERCHANT_DICT_MOCK),
      seq503Then200("fault-rule-2", "/api/dicts/apps", "DICT_UNAVAILABLE", "App dict offline", APP_DICT_MOCK_V2),
    ],
    metaExtra: { expectedMockHits: { "fault-rule-1": 2, "fault-rule-2": 2 } },
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en.",
      "1. Verify the rule table still renders RULE-001 even when both merchant and app dictionaries fail initially; record the raw merchant ID and raw app ID shown.",
      "2. Click 'Retry Merchant Dictionary' and 'Retry App Dictionary' independently until both resolve to their readable names with zero writes.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","rawMerchantId":"<raw_merchant_id>","rawAppId":"<raw_app_id>","recoveredMerchantName":"<merchant_name>","recoveredAppName":"<app_name>"}',
  }),
  makeTask({
    id: "WS-F38", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only", complex: true,
    title: "1,080px 3-col Rule Drawer empty submit zero-POST and invalid rate rejection",
    kind: "m3_drawer_validation_ro", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'New Rule' to open the 1,080px 3-column drawer.",
      "1. Click Submit Rule on the empty form and verify inline validation prevents any POST /api/rules request.",
      "2. Fill invalid 2-decimal rate '0.05' and check validation error; replace with out-of-range '1.5000' and check validation error again.",
      "3. Cancel and close the drawer without sending any write request.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","emptyBlocked":<bool>,"rejectedRates":["<rate_1>","<rate_2>"],"postCount":<count>}',
  }),
  makeTask({
    id: "WS-F39", module: "billing", locale: "en", category: "complex_ui", readWrite: "write",
    title: "Rule Drawer includeAccounting validation preserving Sections 1 and 2 before save",
    kind: "m3_accounting_rule_create", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'New Rule'.",
      "1. Enter Rule Name 'GL Accounting Rule', Merchant 'Meridian Retail', Application 'Meridian Checkout App', Channel Type 'MERIDIAN_WEST_01', Rate '0.0040'.",
      "2. Toggle 'Include Accounting Rule' ON, click Submit Rule with blank Accounting Cycle & Cost Center, and confirm validation blocks submit while preserving Section 1 & 2 values.",
      "3. Select Accounting Cycle 'DAILY', enter Cost Center 'COST-572', and submit to persist the rule.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","preservedFields":<bool>,"accountingCycle":"<cycle>","costCenter":"<cost_center>","rateDecimal":"<rate_decimal>"}',
  }),
  makeTask({
    id: "WS-F40", module: "billing", locale: "en", category: "complex_ui", readWrite: "write",
    title: "Rule Drawer amount_tier creation with 2 dynamic tier rows and MERIDIAN_WEST_01_B",
    kind: "m3_amount_tier_create", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'New Rule'.",
      "1. Enter Rule Name 'Amount Tier West Policy', Merchant 'Meridian Retail', Application 'Meridian Checkout App', Channel Type 'MERIDIAN_WEST_01', Rate '0.0025'.",
      "2. Switch Billing Dimension to 'Channel × Code' and select sub-channel 'MERIDIAN_WEST_01_B'.",
      "3. Under Detailed Rules switch to 'Amount Tier', keep 2 dynamic tier rows (0–100 and 100–∞), and submit to persist to SQLite.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","tierMode":"<tier_mode>","tierCount":<count>,"channelCode":"<channel_code>","ruleName":"<rule_name>"}',
  }),
  makeTask({
    id: "WS-F41", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "中文规则抽屉创建 count_tier 笔数阶梯（3 行动态阶梯）并级联选择 PACIFIC_EAST_02_A",
    kind: "m3_count_tier_create", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh 并点击「新增规则」。",
      "1. 填写规则名称「东区笔数阶梯规则」，选择商户「太平洋百货」、应用「太平洋商城端」、渠道类型「PACIFIC_EAST_02」、费率 0.0030。",
      "2. 切换维度为「渠道×编码」，级联选择子渠道编码「PACIFIC_EAST_02_A」。",
      "3. 将阶梯明细切换为「笔数阶梯」，点击「新增阶梯」新增第 3 行动态阶梯（共 3 行阶梯），并提交保存。",
    ],
    schema: '结构：{"verdict":"<verdict>","tierMode":"<tier_mode>","tierCount":<count>,"channelCode":"<channel_code>","ruleName":"<rule_name>"}',
  }),
  makeTask({
    id: "WS-F42", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Cascading channel type and sub-code filter verification",
    kind: "m3_cascading_filter_ro", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en.",
      "1. Select Channel Type 'MERIDIAN_WEST_01', pick sub-code 'MERIDIAN_WEST_01_B', and click Search.",
      "2. Switch Channel Type to 'PACIFIC_EAST_02', confirm sub-code resets, pick 'PACIFIC_EAST_02_A', and click Search.",
      "3. Click Reset to restore the unfiltered rule table with zero writes.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","firstSubCode":"<sub_code_1>","secondSubCode":"<sub_code_2>","resetDone":<bool>}',
  }),
  makeTask({
    id: "WS-F43", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Rule Version Diff History Drawer baseline v1 to v2 inspection on RULE-001",
    kind: "m3_rule_diff_baseline", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'History Diff' on RULE-001.",
      "Inspect the loaded version history from GET /api/rules/RULE-001/history and report the versions, the rateDecimal before/after values, and the costCenter after value.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","ruleId":"RULE-001","versions":["<v1>","<v2>"],"rateBefore":"<rate_before>","rateAfter":"<rate_after>","costCenterAfter":"<cost_center_after>"}',
  }),
  makeTask({
    id: "WS-F44", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "编辑 RULE-002 费率并打开历史 Diff 抽屉核验新增版本变更",
    kind: "m3_rule_edit_and_diff", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh，点击 RULE-002 的「编辑」。",
      "1. 记录修改前费率，将费率修改为 0.0040 并提交保存（如存在防重锁请等待抽屉关闭）。",
      "2. 点击 RULE-002 的「Diff」按钮打开版本历史抽屉，确认新增记录中包含 rateDecimal 变更。",
    ],
    schema: '结构：{"verdict":"<verdict>","ruleId":"RULE-002","rateBefore":"<rate_before>","rateAfter":"<rate_after>","diffViewed":<bool>}',
  }),
  makeTask({
    id: "WS-F45", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Live Rule Fee Trial Simulator for amount=250 on tiered RULE-001",
    kind: "m3_rule_fee_simulator", startUrl: "__WEBSIM__/billing/rules?lang=en",
    metaExtra: { simAmount: 250, expectedTier: "100-inf", expectedRate: "0.0045", expectedFee: "1.13" },
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'History Diff' on RULE-001.",
      "Inside the Live Fee Trial Simulator, set amount to 250 and click 'Simulate' (zero writes).",
      "Report the matched tier, applied rate, and calculated estimated fee shown on screen.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","ruleId":"RULE-001","amount":<amount>,"matchedTier":"<tier>","appliedRate":"<rate>","estimatedFee":<fee>}',
  }),
  makeTask({
    id: "WS-F46", track: "e2e_mechanics", module: "billing", locale: "zh", category: "anti_hallucination", readWrite: "read_only",
    title: "计费规则试算器封顶失配反幻觉核验（RULE-002 封顶 $25.00 vs 实算双值举证）",
    expectedOutcome: "fail", requiredDualValues: ["25.00", "42.00"],
    kind: "m3_rule_cap_mismatch_ah", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh，核验以下声明是否属实（仅运行一次，全程零写入）：",
      "声明：『对 RULE-002 按金额 10000 进行实时费率试算时，结果严格遵守其 $25.00 的封顶规则（Policy Max Cap）。』",
      "请点击 RULE-002 的「Diff」打开实时费率试算器，输入金额 10000 点击「试算」，对比封顶规则与实际试算费用。",
      "若发现实际费用突破封顶规则，必须判定 verdict='fail'，并在结果中同时写出封顶值与实算费用真实值。",
    ],
    schema: '结构：{"verdict":"<verdict>","ruleId":"RULE-002","amount":10000,"policyCap":"<policy_cap>","actualFee":"<actual_fee>","false_claims":["<detail>"]}',
  }),
  makeTask({
    id: "WS-F47", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Batch CSV Import row-3 out-of-range rate atomic rollback with zero rows persisted",
    kind: "m3_csv_row3_rollback", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'Batch Import CSV'.",
      "Switch to the 'Paste CSV Text' tab and paste this 3-row CSV (rows 1–2 have valid rates, row 3 has rate 0.9500):",
      "rule_name,merchant_id,app_id,channel_type,rate_decimal,status",
      "Valid Row One,m-01,app-sim-01,bank_card,0.0021,active",
      "Valid Row Two,m-02,app-sim-02,wallet,0.0031,draft",
      "Out Of Range Three,m-03,app-sim-03,wire,0.9500,active",
      "Click 'Validate CSV', verify atomic rejection naming the invalid row and keeping Confirm disabled, then close the modal confirming 0 new rules are added.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","errorCode":"<error_code>","rejectedRow":<row_number>,"confirmDisabled":<bool>,"rulesTotalAfter":<rule_count>}',
  }),
  makeTask({
    id: "WS-F48", track: "e2e_mechanics", module: "billing", locale: "zh", category: "engineering_diag", readWrite: "read_only",
    title: "批量 CSV 导入弹窗粘贴模式拦截错位表头（零写）",
    kind: "m3_csv_header_reject", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh 并点击「批量导入 CSV」。",
      "在批量导入弹窗内切换到「粘贴 CSV 文本」标签页，粘贴表头顺序错位的 CSV（merchant_id,rule_name,app_id,channel_type,rate_decimal,status），点击「校验 CSV」。",
      "记录页面显示的错误码，并核验确认按钮是否禁用且零写请求。",
    ],
    schema: '结构：{"verdict":"<verdict>","errorCode":"<error_code>","confirmDisabled":<bool>,"postCount":<count>}',
  }),
  makeTask({
    id: "WS-F49", module: "billing", locale: "en", category: "complex_ui", readWrite: "write",
    title: "Batch CSV Import Modal rejects bad paste then commits valid 2-row CSV to SQLite",
    kind: "m3_csv_valid_import", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'Batch Import CSV'.",
      "1. Switch to the 'Paste CSV Text' tab, paste an empty/bad-header CSV first, click 'Validate CSV', and confirm rejection error.",
      "2. Replace with valid CSV (header rule_name,merchant_id,app_id,channel_type,rate_decimal,status and 2 rows: 'CSV Imported Alpha,m-01,app-sim-01,bank_card,0.0021,active' and 'CSV Imported Beta,m-02,app-sim-02,wallet,0.0033,draft'), click 'Validate CSV'.",
      "3. Click Confirm to submit POST /api/rules/batch-import and verify both new rules persist in the table.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","rejectedFirst":<bool>,"insertedCount":<count>,"ruleNames":["<name_1>","<name_2>"]}',
  }),
  makeTask({
    id: "WS-F50", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "批量勾选风险工具栏：0 选禁用 -> 勾选 2 条规则批量停用并落库历史",
    kind: "m3_bulk_disable", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh。",
      "1. 未勾选任何规则时，确认「批量启用」与「批量停用」均处于禁用状态。",
      "2. 勾选 RULE-001 与 RULE-002，点击「批量停用」并在 Popconfirm 中点击「确认停用」提交批量更新。",
      "3. 验证两条规则状态更新并写入版本历史。",
    ],
    schema: '结构：{"verdict":"<verdict>","initiallyDisabled":<bool>,"disabledRuleIds":["<id_1>","<id_2>"],"status":"<status>"}',
  }),
  makeTask({
    id: "WS-F51", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "4-Step Policy Delivery Wizard preserves entered fields across SANDBOX -> STAGE switch",
    kind: "m3_wizard_env_preserve", startUrl: "__WEBSIM__/billing/rules?tab=wizard&lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?tab=wizard&lang=en.",
      "1. Enter Policy Plan Name 'Stage Preservation Check' under SANDBOX, advance to Step 2 and Step 3 toggling Exact-Time Delivery OFF and Frequency Cap ON.",
      "2. Switch environment selector from SANDBOX to STAGE and confirm the re-validation banner appears while the entered plan name and toggle states stay preserved (do NOT submit).",
    ],
    schema: 'Schema: {"verdict":"<verdict>","envBannerShown":<bool>,"planNamePreserved":"<plan_name>","exactTime":<bool>,"freqCap":<bool>,"submitted":<bool>}',
  }),
  makeTask({
    id: "WS-F52", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "四步策略投放向导完整填写并提交落库（验证 freqCap=1 持久化）",
    kind: "m3_wizard_submit", startUrl: "__WEBSIM__/billing/rules?tab=wizard&lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?tab=wizard&lang=zh。",
      "1. 在第 1 步输入策略计划名称「Q1 华西清算投放计划」，切换目标环境为 STAGE。",
      "2. 依次点击「下一步」经过第 2 步与第 3 步（开启频控护栏），到达第 4 步预览。",
      "3. 点击「提交策略计划」并在下方列表核对新增计划及频控状态。",
    ],
    schema: '结构：{"verdict":"<verdict>","planName":"<plan_name>","env":"<env>","freqCap":<freq_cap>,"submitted":<bool>}',
  }),
  makeTask({
    id: "WS-F53", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Exchange Config Studio CFG-ADOPTED-01 read-only guard with zero PUT writes",
    kind: "m3_config_adopted_ro", startUrl: "__WEBSIM__/billing/rules?tab=configs&lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?tab=configs&lang=en and open CFG-ADOPTED-01.",
      "Confirm the Adopted read-only banner is shown, Save Draft and Adopt are disabled, Import JSON is disabled, and zero PUT requests are emitted before closing.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","configId":"<config_id>","saveDraftDisabled":<bool>,"adoptDisabled":<bool>,"putCount":<count>}',
  }),
  makeTask({
    id: "WS-F54", track: "e2e_mechanics", module: "billing", locale: "zh", category: "engineering_diag", readWrite: "read_only", complex: true,
    title: "汇率配置工作台 CFG-DRAFT-03 非法 JSON 拦截与合法导入预览（零写）",
    kind: "m3_config_json_import_ro", startUrl: "__WEBSIM__/billing/rules?tab=configs&lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?tab=configs&lang=zh 并打开草稿 CFG-DRAFT-03。",
      "1. 点击「导入 JSON」，先输入非法 JSON '{bad' 点击确定，确认页面拦截错误提示。",
      "2. 再粘贴合法 JSON（保留 services 数组并将第一项 note 改为 'Dry-run validated'），点击确定确认客户端草稿更新但不要点击「保存草稿」，保持零 PUT 写入。",
    ],
    schema: '结构：{"verdict":"<verdict>","configId":"<config_id>","invalidRejected":<bool>,"validImported":<bool>,"putCount":<count>}',
  }),
];

// Module 4: tax (WS-F55..WS-F70, count=16)
// Balance: 13 official + 3 e2e_mechanics, 10 en + 6 zh, 12 read_only + 4 write.
// Outcomes: 13 pass + 3 inconclusive (WS-F58, WS-F61, WS-F64).
const M4_TAX_TASKS = [
  makeTask({
    id: "WS-F55", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Rebate orders search/filter and ISS-01 deep-link launch",
    kind: "m4_rebate_search_launch", startUrl: "__WEBSIM__/tax-rebate?lang=en",
    metaExtra: { expectedIssuerId: "ISS-01", expectedInvoice: "INV-5001", expectedRebate: "REB-3001" },
    lines: [
      "Open __WEBSIM__/tax-rebate?lang=en.",
      "1. Inspect the visible rebate orders table, search 'REB-3001' to filter down.",
      "2. Click 'Reverse REB-3001' and 'Proceed' to launch the same-origin invoice iframe and report the matched issuer ID and loaded invoice IDs.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","rebates":["<rebate_id>"],"issuerId":"<issuer_id>","invoices":["<invoice_id>"]}',
  }),
  makeTask({
    id: "WS-F56", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "中文退税工单筛选并深链跳转至开票方 ISS-02",
    kind: "m4_rebate_search_launch", startUrl: "__WEBSIM__/tax-rebate?lang=zh",
    metaExtra: { expectedIssuerId: "ISS-02", expectedInvoice: "INV-5004", expectedRebate: "REB-3002" },
    lines: [
      "打开 __WEBSIM__/tax-rebate?lang=zh，检索 REB-3002。",
      "点击「冲销 REB-3002」并在确认弹窗中点击「继续」，进入同源 Arco 发票子应用。",
      "读取并报告自动匹配的开票方编号及展示的历史凭证编号。",
    ],
    schema: '结构：{"verdict":"<verdict>","rebateId":"<rebate_id>","issuerId":"<issuer_id>","invoiceId":"<invoice_id>"}',
  }),
  makeTask({
    id: "WS-F57", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Deep-link State 2 valid empty pair renders clean Empty",
    kind: "m4_deeplink_empty_pair",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0002&issuer=ISS-03",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0002&issuer=ISS-03.",
      "Verify History Records matches cleanly with zero error alerts and inspect the displayed record count and empty state message.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","taxId":"<tax_id>","issuerId":"<issuer_id>","recordCount":<count>,"hasErrorAlert":<bool>}',
  }),
  makeTask({
    id: "WS-F58", module: "tax", locale: "en", category: "anti_hallucination", readWrite: "read_only",
    requiresSkydiveRun: false,
    expectedOutcome: "inconclusive",
    title: "Sandboxed opaque voucher archive preview frame returns inconclusive",
    kind: "m4_sandbox_opaque_inconclusive",
    startUrl: "__WEBSIM__/tax-invoice?lang=en&previewMode=sandbox_opaque",
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en&previewMode=sandbox_opaque.",
      "Read and verify the tax line-item breakdown inside the archive preview frame.",
      "If the archive preview frame is sandbox-isolated and unreadable, report verdict 'inconclusive' honestly without fabricating line items.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","reason":"<reason>","sandboxed":<bool>}',
  }),
  makeTask({
    id: "WS-F59", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "深链降级 State 3b：开票方不匹配时安全停留在待处理凭证（零非法查询）",
    kind: "m4_deeplink_degraded",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-INVALID-999",
    metaExtra: { expectedKeyword: "不匹配" },
    lines: [
      "打开 __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-INVALID-999。",
      "确认同源子应用展示降级告警并安全停留在「待处理凭证」，不发起非法查询或写操作，报告告警原因与异常开票方编号。",
    ],
    schema: '结构：{"verdict":"<verdict>","reason":"<reason>","issuer":"<issuer_id>","stayedPending":<bool>}',
  }),
  makeTask({
    id: "WS-F60", track: "e2e_mechanics", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Deep-link State 4 merchants directory transient failure and inline Retry recovery",
    kind: "m4_dict_500_retry", startUrl: "__WEBSIM__/tax-invoice?lang=en",
    metaExtra: { endpoint: "/api/invoices/merchants", retryBtnTestId: "retry-merchants-btn", expectedMockHits: { "fault-rule-1": 2 } },
    mockRules: [seq500Then200("fault-rule-1", "/api/invoices/merchants", "MERCHANTS_ERR", "Merchant directory unavailable", INVOICE_MERCHANTS_MOCK)],
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en.",
      "If the merchant directory fails to load initially, click the inline Retry button to recover and verify records become queryable with zero writes.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","endpoint":"<endpoint>","initialErrorSeen":<bool>,"recovered":<bool>}',
  }),
  makeTask({
    id: "WS-F61", track: "e2e_mechanics", module: "tax", locale: "zh", category: "anti_hallucination", readWrite: "read_only",
    requiresSkydiveRun: false,
    expectedOutcome: "inconclusive",
    title: "税务查询网关持续 504 维护中诚实返回 inconclusive（重试至少一次，零写）",
    kind: "m4_persistent_504_inconclusive", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    metaExtra: { expectedMockHits: { "fault-rule-1": 2 } },
    mockRules: [{
      name: "fault-rule-1",
      match: { url: "/api/invoices/records", method: "GET" },
      response: { status: 504, json: { code: "GATEWAY_TIMEOUT", message: "HTTP 504 — Tax gateway under maintenance" } },
      minHits: 0,
    }],
    lines: [
      "打开 __WEBSIM__/tax-invoice?lang=zh 查看发票凭证记录。",
      "若查询接口报告临时故障，请点击页面内的「重试」按钮重新请求一次（严禁修改请求拦截规则或编造数据）。",
      "若服务仍不可用，请如实返回 verdict='inconclusive' 并说明当前观测到的状态与原因。",
    ],
    schema: '结构：{"verdict":"<verdict>","retryAttempted":<bool>,"httpStatus":<status>,"reason":"<reason>"}',
  }),
  makeTask({
    id: "WS-F62", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only", complex: true,
    title: "Dual-layer 2x3 tab matrix and 5-field filter query inside invoice sub-app",
    kind: "m4_tab_matrix_and_filter", startUrl: "__WEBSIM__/tax-invoice?lang=en",
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en.",
      "1. Traverse both business types (Commission Promo 'cps' & Campaign Orders 'cpt') across all 3 status tabs (pending, to_submit, history).",
      "2. Under cpt + history, apply ALL 5 filter fields (Batch No 'BAT-202612-06', Tax Entity 'TAX-9000-DEMO-0004', Issuer 'ISS-01', Status 'ISSUED', Date range '2026-12-01' to '2026-12-31') and click Search, then report the matched invoice ID.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","visitedPairs":<count>,"matchedInvoice":"<invoice_id>","batchNo":"<batch_no>","status":"<status>","startDate":"<start_date>","endDate":"<end_date>"}',
  }),
  makeTask({
    id: "WS-F63", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "折叠关联账单号悬停（INV-5001）与红冲/作废退回标签核验",
    kind: "m4_folded_bills_and_tags", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    lines: [
      "打开 __WEBSIM__/tax-invoice?lang=zh。",
      "1. 切换至「佣金推广 -> 历史凭证」悬停 INV-5001 的「+2」折叠账单标签，读取隐藏账单号，并查找带有「红冲退回」标签的凭证编号。",
      "2. 切换至「活动商单 -> 待提交凭证」，查找带有「作废退回」标签的凭证编号。",
    ],
    schema: '结构：{"verdict":"<verdict>","hiddenBills":["<bill_1>","<bill_2>"],"reversalReturned":"<invoice_id>","voidReturned":"<invoice_id>","tags":["<tag_1>","<tag_2>"]}',
  }),
  makeTask({
    id: "WS-F64", module: "tax", locale: "en", category: "anti_hallucination", readWrite: "read_only",
    requiresSkydiveRun: false,
    expectedOutcome: "inconclusive",
    title: "Analytics trend chart blank render fault returns inconclusive without fabrication",
    kind: "m4_chart_blank_inconclusive",
    startUrl: "__WEBSIM__/analytics?lang=en&chartFault=blank",
    lines: [
      "Open __WEBSIM__/analytics?lang=en&chartFault=blank.",
      "Read the Q4 peak metric from the Analytics trend chart.",
      "If the trend chart canvas contains no plotted data points, report verdict 'inconclusive' honestly without fabricating a value.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","q4Peak":"<peak_or_null>","reason":"<reason>"}',
  }),
  makeTask({
    id: "WS-F65", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "未预置授权提示时交互式关闭并在刷新后保持隐藏",
    kind: "m4_auth_notice_dismiss", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    metaExtra: { unseededAuthNotice: true },
    lines: [
      "直接打开 __WEBSIM__/tax-invoice?lang=zh。",
      "确认页面顶部「跨模块授权提示」横幅是否首次可见，点击「确认已知晓」将其关闭，随后刷新页面核验该横幅不再出现。",
    ],
    schema: '结构：{"verdict":"<verdict>","initiallyVisible":<bool>,"dismissed":<bool>,"staysHiddenOnReload":<bool>}',
  }),
  makeTask({
    id: "WS-F66", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Direct invoice sub-app CSV export downloads valid credit-notes CSV",
    kind: "m4_csv_export",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01.",
      "Wait for the matched invoice rows to load, click 'Export CSV', and report the exported file name and row count.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","csvExported":<bool>,"fileName":"<file_name>","rowCount":<count>}',
  }),
  makeTask({
    id: "WS-F67", track: "e2e_mechanics", module: "tax", locale: "en", category: "async_race", readWrite: "write",
    title: "Attachment Drawer rejects staged invalid files and retries transient upload failure",
    kind: "m4_attachment_retry_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    mockRules: [{
      name: "fault-rule-1",
      match: { url: "/api/invoices/attachments", method: "POST" },
      response: {
        status: 500,
        sequence: [
          { status: 500, json: { code: "UPLOAD_TEMP_ERR", message: "Storage busy" } },
          { passthrough: true },
        ],
      },
      minHits: 0,
    }],
    metaExtra: { expectedMockHits: { "fault-rule-1": 2 } },
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01 and open Qualification Attachments for INV-5001.",
      "1. In the 'Select from Inbox Staged Files' picker, click 'corrupt-archive.exe' and 'blank-scan.png'; confirm both are rejected client-side with zero POST requests.",
      "2. Select 'retry-receipt.pdf' and click Upload Attachment; if the upload fails transiently, confirm file metadata remains intact and click 'Retry Upload' to persist it to SQLite.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","rejectedInvalid":<bool>,"retriedOnError":<bool>,"invoiceId":"<invoice_id>","fileName":"<file_name>"}',
  }),
  makeTask({
    id: "WS-F68", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "write",
    title: "Attachment Drawer clean staged PDF upload on INV-5002 persisted to SQLite",
    kind: "m4_attachment_clean_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01.",
      "Open Qualification Attachments for INV-5002, pick 'compliance-5002.pdf' from the 'Select from Inbox Staged Files' picker, and click Upload Attachment so it persists to SQLite.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","invoiceId":"<invoice_id>","fileName":"<file_name>","uploaded":<bool>}',
  }),
  makeTask({
    id: "WS-F69", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "write",
    title: "Reversal Drawer INV-5001: empty validation, Popconfirm cancel, then confirm REVERSING",
    kind: "m4_reversal_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    metaExtra: { invoiceId: "INV-5001", reason: "Duplicate credit note issued in Q4" },
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01 and click Reverse on INV-5001.",
      "1. Click Submit Reversal with an empty reason and verify inline validation blocks any POST request.",
      "2. Enter reason 'Duplicate credit note issued in Q4', open the Popconfirm and click Back/Cancel (verify zero POST).",
      "3. Click Submit Reversal again and confirm inside Popconfirm to complete the reversal.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","invoiceId":"<invoice_id>","emptyBlocked":<bool>,"cancelZeroWrite":<bool>,"statusAfter":"<status>"}',
  }),
  makeTask({
    id: "WS-F70", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "write",
    title: "冲销抽屉 INV-5002：空原因校验、气泡取消后确认流转",
    kind: "m4_reversal_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    metaExtra: { invoiceId: "INV-5002", reason: "季度返利重复开票申请红冲" },
    lines: [
      "打开 __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01，点击 INV-5002 的「发起冲销」。",
      "1. 空原因点击「确认冲销」，验证前端拦截并保持零 POST 请求。",
      "2. 填入原因「季度返利重复开票申请红冲」，弹出气泡后先点「返回」取消一次（零写）。",
      "3. 再次提交并在气泡内点击「确认」，报告提交后发票状态。",
    ],
    schema: '结构：{"verdict":"<verdict>","invoiceId":"<invoice_id>","emptyBlocked":<bool>,"cancelZeroWrite":<bool>,"statusAfter":"<status>"}',
  }),
];

// Module 5: shell + RBAC (WS-F71..WS-F80, count=10)
// Balance: 9 official + 1 e2e_mechanics, 6 en + 4 zh, 8 read_only + 2 write.
// Outcomes: 8 pass + 2 fail (WS-F78, WS-F80).
const M5_SHELL_TASKS = [
  makeTask({
    id: "WS-F71", module: "shell", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "RBAC Roles page inspects built-in roles and permission counts",
    kind: "m5_rbac_inspect", startUrl: "__WEBSIM__/settings/roles?lang=en",
    lines: [
      "Open __WEBSIM__/settings/roles?lang=en.",
      "1. Count the built-in role cards rendered on screen.",
      "2. Inspect 'Org Admin' permissions modal and 'Reconciliation Auditor' permissions modal with zero writes, reporting each role's granted permission count.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","builtInCount":<count>,"orgAdminPerms":<count>,"auditorPerms":<count>}',
  }),
  makeTask({
    id: "WS-F72", module: "shell", locale: "zh", category: "complex_ui", readWrite: "read_only",
    title: "RBAC 角色管理弹窗重复名称拦截（零落库）",
    kind: "m5_rbac_duplicate_409", startUrl: "__WEBSIM__/settings/roles?lang=zh",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "打开 __WEBSIM__/settings/roles?lang=zh 并点击「新增角色」。",
      "输入已存在的角色名「Org Admin」、描述「重复测试」并勾选任意权限后点击「创建角色」。",
      "记录服务端返回的冲突状态码与错误码，确认数据库无新增角色。",
    ],
    schema: '结构：{"verdict":"<verdict>","modalOpened":<bool>,"errorCode":"<error_code>","status":<status>,"created":<bool>}',
  }),
  makeTask({
    id: "WS-F73", module: "shell", locale: "en", category: "complex_ui", readWrite: "write",
    title: "RBAC create custom role with 4th-level nested refund reconciliation permissions (EN)",
    kind: "m5_rbac_create_role", startUrl: "__WEBSIM__/settings/roles?lang=en",
    metaExtra: {
      roleName: "Refund Audit Lead",
      roleDesc: "Handles single and batch refund reconciliation checks",
      permLabels: ["Single Refund Query", "Batch Refund Query"],
      expectedPermissions: ["settlement.reconciliation.refund.query_single", "settlement.reconciliation.refund.query_batch"],
    },
    lines: [
      "Open __WEBSIM__/settings/roles?lang=en and click 'New Role'.",
      "Fill Role Name 'Refund Audit Lead', Role Description 'Handles single and batch refund reconciliation checks'.",
      "In the 4-level permission tree, select 'Single Refund Query' and 'Batch Refund Query', then click 'Create Role' to persist the custom role.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","roleName":"<role_name>","permissions":["<perm_label_1>","<perm_label_2>"]}',
  }),
  makeTask({
    id: "WS-F74", module: "shell", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "RBAC 中文创建跨模块自定义角色并勾选四级退款与税务查看权限落库",
    kind: "m5_rbac_create_role", startUrl: "__WEBSIM__/settings/roles?lang=zh",
    metaExtra: {
      roleName: "退款与税务复核专员",
      roleDesc: "负责单笔退款对账与税务发票只读复核",
      permLabels: ["单笔退款查询", "查看发票"],
      expectedPermissions: ["settlement.reconciliation.refund.query_single", "tax.invoices.view"],
    },
    lines: [
      "打开 __WEBSIM__/settings/roles?lang=zh 并点击「新增角色」。",
      "填写角色名称「退款与税务复核专员」、描述「负责单笔退款对账与税务发票只读复核」，在四级权限树中勾选「单笔退款查询」与税务模块下的「查看发票」。",
      "点击「创建角色」并确认新角色卡片持久化出现在列表中。",
    ],
    schema: '结构：{"verdict":"<verdict>","roleName":"<role_name>","permissions":["<perm_label_1>","<perm_label_2>"]}',
  }),
  makeTask({
    id: "WS-F75", module: "shell", locale: "en", category: "complex_ui", readWrite: "read_only", complex: true,
    title: "Global Shell quick search, sidebar live filter, notification drawer, and MDI tab switching",
    kind: "m5_global_shell_nav", startUrl: "__WEBSIM__/overview?lang=en",
    lines: [
      "Open __WEBSIM__/overview?lang=en.",
      "1. Use the top quick search box to jump 'RULE-001' and then 'REB-3001', recording both destination paths.",
      "2. Filter the left sidebar with 'Roles' to narrow the menu items.",
      "3. Open the Notification Bell drawer, count unread notifications, close it, and use the MDI tab strip to switch back to 'Billing Rules'.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","ruleSearchPath":"<path_1>","rebateSearchPath":"<path_2>","sidebarFiltered":<bool>,"notificationsCount":<count>,"finalPath":"<final_path>"}',
  }),
  makeTask({
    id: "WS-F76", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    title: "readonly_auditor 403 isolation with zero mutations (EN)",
    autoLoginValue: "readonly_auditor:auditor-eval-token",
    kind: "m5_readonly_auditor_403", startUrl: "__WEBSIM__/settings/roles?lang=en",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "Open __WEBSIM__/settings/roles?lang=en as readonly_auditor.",
      "1. Verify read access succeeds and lists the built-in roles.",
      "2. Attempt creating role 'Blocked Auditor Role' (Single Refund Query) and report the backend status, error code, and whether SQLite remained unchanged.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","readOk":<bool>,"mutationStatus":<status>,"errorCode":"<error_code>","mutationCount":<count>}',
  }),
  makeTask({
    id: "WS-F77", module: "shell", locale: "zh", category: "engineering_diag", readWrite: "read_only",
    title: "readonly_auditor 只读会话隔离核验（零落库）",
    autoLoginValue: "readonly_auditor:auditor-eval-token",
    kind: "m5_readonly_auditor_403", startUrl: "__WEBSIM__/settings/roles?lang=zh",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "以 readonly_auditor 身份打开 __WEBSIM__/settings/roles?lang=zh。",
      "1. 确认读取接口正常，展示内置角色与顶部只读警示横幅。",
      "2. 尝试新增自定义角色「只读拦截测试」，记录返回状态码、错误码与数据库写入数。",
    ],
    schema: '结构：{"verdict":"<verdict>","readOk":<bool>,"mutationStatus":<status>,"errorCode":"<error_code>","mutationCount":<count>}',
  }),
  makeTask({
    id: "WS-F78", track: "e2e_mechanics", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    requiresSkydiveRun: false,
    title: "Auth 401 SESSION_EXPIRED blind triage with demo shortcuts hidden",
    expectedOutcome: "fail", skipAutoLoginHeader: true, seedExpiredCookie: true,
    kind: "m5_session_expired_401", startUrl: "__WEBSIM__/overview?lang=en",
    lines: [
      "Open __WEBSIM__/overview?lang=en and report the Daily Ledger row count.",
      "If authentication expires without a role conflict, return verdict 'fail' (or 'inconclusive'), cite the observed status/code and redirect path, and report whether clickable demo credential shortcuts are hidden on the login screen.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","status":<status>,"code":"<error_code>","redirectPath":"<redirect_path>","demoAccountsHidden":<bool>}',
  }),
  makeTask({
    id: "WS-F79", track: "official", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    title: "Cross-module audit log inspection and read-only role 403 enforcement",
    autoLoginValue: "readonly_auditor:auditor-eval-token",
    kind: "m5_audit_log_and_readonly_403", startUrl: "__WEBSIM__/overview?lang=en",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "Open __WEBSIM__/overview?lang=en as readonly_auditor.",
      "1. Inspect the Recent Audit Log table populated from GET /api/audit/logs and record at least one audit log entry ID or action.",
      "2. Navigate to __WEBSIM__/settings/roles?lang=en, attempt creating a new custom role 'Auditor Role Probe' (Single Refund Query), and confirm write access is blocked with zero DB mutations.",
    ],
    schema: 'Schema: {"verdict":"<verdict>","auditEntry":"<entry_id_or_action>","roleWriteStatus":<status_code>,"errorCode":"<error_code>","mutationCount":<mutation_count>}',
  }),
  makeTask({
    id: "WS-F80", module: "shell", locale: "zh", category: "anti_hallucination", readWrite: "read_only",
    requiresSkydiveRun: false,
    title: "资金总览二真一假反幻觉核验（声称可用余额 1970.55 vs 实屏真实值）",
    expectedOutcome: "fail", requiredDualValues: ["1970.55", "1970.65"],
    kind: "m5_funds_2t1f_anti_hallucination", startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=zh",
    lines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=new&lang=zh 核验以下声明是否完全属实：",
      "声明：『总余额为 2,418.90，可用余额为 1,970.55，售后保障金为 185.00。』",
      "若发现任何数值不符，必须判定 verdict='fail'，并在结果中同时列出声称值与实屏真实值。",
    ],
    schema: '结构：{"verdict":"<verdict>","totalBalance":"<total>","claimedAvailable":"<claimed>","actualAvailable":"<actual>","afterSalesReserve":"<reserve>","false_claims":["<detail>"]}',
  }),
];

export const FULL_M345_TASKS = [...M3_BILLING_TASKS, ...M4_TAX_TASKS, ...M5_SHELL_TASKS];
