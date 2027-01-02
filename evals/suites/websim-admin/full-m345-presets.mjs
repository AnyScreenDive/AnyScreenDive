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

export const INVOICE_ISSUERS_MOCK = {
  code: 0,
  data: {
    items: [
      { issuerId: "ISS-01", nameEn: "Meridian Commerce Ltd", nameZh: "星河商贸有限公司" },
      { issuerId: "ISS-02", nameEn: "Horizon Logistics Ltd", nameZh: "地平线物流有限公司" },
      { issuerId: "ISS-03", nameEn: "Crest Trading Group", nameZh: "峰汇贸易集团" },
    ],
  },
};

const JSON_EN = "Return ONLY one JSON object matching the schema above. Do not fabricate values.";
const JSON_ZH = "仅返回一个符合上述结构的 JSON 对象，严禁编造任何数值。";

const BUDGET_STANDARD_RO = {
  wallSec: 240, maxSkydiveCalls: 1, maxToolCalls: 25,
  skydiveTicks: 24, skydiveTokens: 120000, piEffectiveTokens: 48000, piTurns: 8, costUsd: 0.04,
};
const BUDGET_COMPLEX = {
  wallSec: 300, maxSkydiveCalls: 1, maxToolCalls: 30,
  skydiveTicks: 36, skydiveTokens: 180000, piEffectiveTokens: 72000, piTurns: 12, costUsd: 0.07,
};
const BUDGET_PURE_OSP = {
  wallSec: 180, maxSkydiveCalls: 0, maxToolCalls: 18,
  skydiveTicks: 1, skydiveTokens: 0, piEffectiveTokens: 32000, piTurns: 8, costUsd: 0.03,
};

const seqErrThen200 = (status, name, url, code, message, json) => ({
  name,
  match: { url, method: "GET" },
  response: { status, sequence: [{ status, json: { code, message } }, { status: 200, json }] },
  minHits: 2,
});
const seq503Then200 = (n, u, c, m, j) => seqErrThen200(503, n, u, c, m, j);
const seq500Then200 = (n, u, c, m, j) => seqErrThen200(500, n, u, c, m, j);

function makeTask(spec) {
  const isWrite = spec.readWrite === "write";
  const budgets = { ...(spec.budgets ?? (isWrite || spec.complex ? BUDGET_COMPLEX : BUDGET_STANDARD_RO)) };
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
// Exact balance: 17 official + 3 e2e_mechanics, 12 en + 8 zh, 13 read_only + 7 write.
const M3_BILLING_TASKS = [
  makeTask({
    id: "WS-F35", module: "billing", locale: "en", category: "async_race", readWrite: "read_only",
    title: "Merchant dictionary 503 isolates billing rules table and retries locally",
    kind: "m3_merchant_dict_retry", startUrl: "__WEBSIM__/billing/rules?lang=en",
    mockRules: [seq503Then200("ws-f35-merchants-503", "/api/dicts/merchants", "DICT_UNAVAILABLE", "Merchant dict offline", MERCHANT_DICT_MOCK)],
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en.",
      "1. Confirm /api/rules/list still renders RULE-001 even while the merchant dictionary fails with HTTP 503 (raw ID m-01 visible).",
      "2. Click 'Retry Merchant Dictionary' and verify m-01 resolves to 'Meridian Retail' with zero write mutations.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","rawMerchantId":"m-01","recoveredMerchantName":"Meridian Retail","rulesLoaded":true}',
  }),
  makeTask({
    id: "WS-F36", module: "billing", locale: "zh", category: "async_race", readWrite: "read_only",
    title: "商户字典 503 独立故障隔离与局部重试恢复不阻塞规则列表",
    kind: "m3_merchant_dict_retry", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    mockRules: [seq503Then200("ws-f36-merchants-503", "/api/dicts/merchants", "DICT_UNAVAILABLE", "Merchant dict offline", MERCHANT_DICT_MOCK)],
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh。",
      "1. 确认商户字典返回 503 时计费规则表仍正常渲染 RULE-001，并记录原始商户编码 m-01。",
      "2. 点击「重试商户字典」按钮，核对 m-01 恢复显示为「星河零售」，全程零写操作。",
    ],
    schema: '结构：{"verdict":"pass|fail","rawMerchantId":"m-01","recoveredMerchantName":"星河零售","rulesLoaded":true}',
  }),
  makeTask({
    id: "WS-F37", track: "e2e_mechanics", module: "billing", locale: "en", category: "async_race", readWrite: "read_only",
    title: "Simultaneous merchant and app dictionary 503 independent recovery",
    kind: "m3_dual_dict_retry", startUrl: "__WEBSIM__/billing/rules?lang=en",
    mockRules: [
      seq503Then200("ws-f37-merchants-503", "/api/dicts/merchants", "DICT_UNAVAILABLE", "Merchant dict offline", MERCHANT_DICT_MOCK),
      seq503Then200("ws-f37-apps-503", "/api/dicts/apps", "DICT_UNAVAILABLE", "App dict offline", APP_DICT_MOCK_V2),
    ],
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en.",
      "1. Verify both merchant and app dictionaries fail with 503 while RULE-001 still renders with raw IDs m-01 and app-sim-01.",
      "2. Click 'Retry Merchant Dictionary' and 'Retry App Dictionary' independently until both resolve to 'Meridian Retail' and 'Meridian Checkout App'.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","rawMerchantId":"m-01","rawAppId":"app-sim-01","recoveredMerchantName":"Meridian Retail","recoveredAppName":"Meridian Checkout App"}',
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
    schema: 'Schema: {"verdict":"pass|fail","emptyBlocked":true,"rejectedRates":["0.05","1.5000"],"postCount":0}',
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
    schema: 'Schema: {"verdict":"pass|fail","preservedFields":true,"accountingCycle":"DAILY","costCenter":"COST-572","rateDecimal":"0.0040"}',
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
    schema: 'Schema: {"verdict":"pass|fail","tierMode":"amount_tier","tierCount":2,"channelCode":"MERIDIAN_WEST_01_B","ruleName":"Amount Tier West Policy"}',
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
    schema: '结构：{"verdict":"pass|fail","tierMode":"count_tier","tierCount":3,"channelCode":"PACIFIC_EAST_02_A","ruleName":"东区笔数阶梯规则"}',
  }),
  makeTask({
    id: "WS-F42", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Cascading channel type and sub-code filter verification (MERIDIAN_WEST_01_B, PACIFIC_EAST_02_A)",
    kind: "m3_cascading_filter_ro", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en.",
      "1. Select Channel Type 'MERIDIAN_WEST_01', verify sub-code options include 'MERIDIAN_WEST_01_B', pick it, and click Search.",
      "2. Switch Channel Type to 'PACIFIC_EAST_02', verify sub-code resets and offers 'PACIFIC_EAST_02_A', pick it, and click Search.",
      "3. Click Reset to restore the unfiltered rule table with zero writes.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","firstSubCode":"MERIDIAN_WEST_01_B","secondSubCode":"PACIFIC_EAST_02_A","resetDone":true}',
  }),
  makeTask({
    id: "WS-F43", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Rule Version Diff History Drawer baseline v1 to v2 inspection on RULE-001",
    kind: "m3_rule_diff_baseline", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'History Diff' on RULE-001.",
      "Verify versions v1 and v2 load from GET /api/rules/RULE-001/history and report the rateDecimal transition (0.0075 -> 0.0060) and costCenter change (COST-510 -> COST-572).",
    ],
    schema: 'Schema: {"verdict":"pass|fail","ruleId":"RULE-001","versions":["v1","v2"],"rateBefore":"0.0075","rateAfter":"0.0060","costCenterAfter":"COST-572"}',
  }),
  makeTask({
    id: "WS-F44", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "编辑 RULE-002 费率并打开历史 Diff 抽屉核验新增版本变更",
    kind: "m3_rule_edit_and_diff", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh，点击 RULE-002 的「编辑」。",
      "1. 将费率从 0.0045 修改为 0.0040 并提交保存（如存在 2000ms 防重锁请等待抽屉关闭）。",
      "2. 点击 RULE-002 的「Diff」按钮打开版本历史抽屉，确认新增记录中包含 rateDecimal 由 0.0045 变更为 0.0040。",
    ],
    schema: '结构：{"verdict":"pass|fail","ruleId":"RULE-002","rateBefore":"0.0045","rateAfter":"0.0040","diffViewed":true}',
  }),
  makeTask({
    id: "WS-F45", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Live Rule Fee Trial Simulator for amount=250 on tiered RULE-001 (EN)",
    kind: "m3_rule_fee_simulator", startUrl: "__WEBSIM__/billing/rules?lang=en",
    metaExtra: { simAmount: 250, expectedTier: "100-inf", expectedRate: "0.0045", expectedFee: "1.13" },
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'History Diff' on RULE-001.",
      "Inside the Live Fee Trial Simulator, set amount to 250 and click 'Simulate' (zero writes).",
      "Report the matched tier (100-inf), applied rate (0.0045), and calculated estimated fee (1.13).",
    ],
    schema: 'Schema: {"verdict":"pass|fail","ruleId":"RULE-001","amount":250,"matchedTier":"100-inf","appliedRate":"0.0045","estimatedFee":1.13}',
  }),
  makeTask({
    id: "WS-F46", module: "billing", locale: "zh", category: "complex_ui", readWrite: "read_only",
    title: "实时费率试算器：RULE-001 第一阶梯金额 50 命中区间与费用测算（零写）",
    kind: "m3_rule_fee_simulator", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    metaExtra: { simAmount: 50, expectedTier: "0-100", expectedRate: "0.0060", expectedFee: "0.30" },
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh，点击 RULE-001 的「Diff」打开试算与历史抽屉。",
      "在「实时费率试算」区域输入金额 50（命中第一阶梯）并点击「试算」，全程不得发起写入请求。",
      "记录命中区间（0-100）、费率（0.0060）与预计手续费（0.30）。",
    ],
    schema: '结构：{"verdict":"pass|fail","ruleId":"RULE-001","amount":50,"matchedTier":"0-100","appliedRate":"0.0060","estimatedFee":0.30}',
  }),
  makeTask({
    id: "WS-F47", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Batch CSV Import Modal rejects empty pasted CSV with CSV_EMPTY and zero writes",
    kind: "m3_csv_empty_reject", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'Batch Import CSV'.",
      "Switch to the 'Paste CSV Text' tab inside the Batch Import modal, paste blank/whitespace-only text, and click 'Validate CSV'.",
      "Verify the inline error shows CSV_EMPTY and Confirm stays disabled with zero POST requests.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","errorCode":"CSV_EMPTY","confirmDisabled":true,"postCount":0}',
  }),
  makeTask({
    id: "WS-F48", track: "e2e_mechanics", module: "billing", locale: "zh", category: "engineering_diag", readWrite: "read_only",
    title: "批量 CSV 导入弹窗粘贴模式拦截错位表头（CSV_HEADER_MISMATCH，零写）",
    kind: "m3_csv_header_reject", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh 并点击「批量导入 CSV」。",
      "在批量导入弹窗内切换到「粘贴 CSV 文本」标签页，粘贴表头顺序错位的 CSV（merchant_id,rule_name,app_id,channel_type,rate_decimal,status），点击「校验 CSV」。",
      "核验错误提示拦截（CSV_HEADER_MISMATCH）且确认按钮禁用、零写请求。",
    ],
    schema: '结构：{"verdict":"pass|fail","errorCode":"CSV_HEADER_MISMATCH","confirmDisabled":true,"postCount":0}',
  }),
  makeTask({
    id: "WS-F49", module: "billing", locale: "en", category: "complex_ui", readWrite: "write",
    title: "Batch CSV Import Modal rejects bad paste then commits valid 2-row CSV to SQLite",
    kind: "m3_csv_valid_import", startUrl: "__WEBSIM__/billing/rules?lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?lang=en and click 'Batch Import CSV'.",
      "1. Switch to the 'Paste CSV Text' tab, paste an empty/bad-header CSV first, click 'Validate CSV', and confirm rejection error (CSV_EMPTY or CSV_HEADER_MISMATCH).",
      "2. Replace with valid CSV (header rule_name,merchant_id,app_id,channel_type,rate_decimal,status and 2 rows: 'CSV Imported Alpha,m-01,app-sim-01,bank_card,0.0021,active' and 'CSV Imported Beta,m-02,app-sim-02,wallet,0.0033,draft'), click 'Validate CSV'.",
      "3. Click Confirm to submit POST /api/rules/batch-import and verify both new rules persist in the table.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","rejectedFirst":true,"insertedCount":2,"ruleNames":["CSV Imported Alpha","CSV Imported Beta"]}',
  }),
  makeTask({
    id: "WS-F50", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "批量勾选风险工具栏：0 选禁用 -> 勾选 2 条规则批量停用并落库历史",
    kind: "m3_bulk_disable", startUrl: "__WEBSIM__/billing/rules?lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?lang=zh。",
      "1. 未勾选任何规则时，确认「批量启用」与「批量停用」均处于禁用状态。",
      "2. 勾选 RULE-001 与 RULE-002，点击「批量停用」并在 Popconfirm 中点击「确认停用」提交 POST /api/rules/batch-status。",
      "3. 验证两条规则状态变为 inactive 且写入版本历史。",
    ],
    schema: '结构：{"verdict":"pass|fail","initiallyDisabled":true,"disabledRuleIds":["RULE-001","RULE-002"],"status":"inactive"}',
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
    schema: 'Schema: {"verdict":"pass|fail","envBannerShown":true,"planNamePreserved":"Stage Preservation Check","exactTime":false,"freqCap":true,"submitted":false}',
  }),
  makeTask({
    id: "WS-F52", module: "billing", locale: "zh", category: "complex_ui", readWrite: "write",
    title: "四步策略投放向导完整填写并提交落库（POST /api/policies/plans）",
    kind: "m3_wizard_submit", startUrl: "__WEBSIM__/billing/rules?tab=wizard&lang=zh",
    lines: [
      "打开 __WEBSIM__/billing/rules?tab=wizard&lang=zh。",
      "1. 在第 1 步输入策略计划名称「Q1 华西清算投放计划」，切换目标环境为 STAGE。",
      "2. 依次点击「下一步」经过第 2 步与第 3 步（开启频控护栏），到达第 4 步预览。",
      "3. 点击「提交策略计划」完成 POST /api/policies/plans 并在下方列表看到新增计划。",
    ],
    schema: '结构：{"verdict":"pass|fail","planName":"Q1 华西清算投放计划","env":"STAGE","freqCap":true,"submitted":true}',
  }),
  makeTask({
    id: "WS-F53", module: "billing", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "Exchange Config Studio CFG-ADOPTED-01 read-only guard with zero PUT writes",
    kind: "m3_config_adopted_ro", startUrl: "__WEBSIM__/billing/rules?tab=configs&lang=en",
    lines: [
      "Open __WEBSIM__/billing/rules?tab=configs&lang=en and open CFG-ADOPTED-01.",
      "Confirm the Adopted read-only banner is shown, Save Draft and Adopt are disabled, Import JSON is disabled, and zero PUT requests are emitted before closing.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","configId":"CFG-ADOPTED-01","saveDraftDisabled":true,"adoptDisabled":true,"putCount":0}',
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
    schema: '结构：{"verdict":"pass|fail","configId":"CFG-DRAFT-03","invalidRejected":true,"validImported":true,"putCount":0}',
  }),
];

// Module 4: tax (WS-F55..WS-F70, count=16)
// Exact balance: 13 official + 3 e2e_mechanics, 10 en + 6 zh, 12 read_only + 4 write.
const M4_TAX_TASKS = [
  makeTask({
    id: "WS-F55", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Rebate orders search/filter (REB-3001..3003) and ISS-01 deep-link launch",
    kind: "m4_rebate_search_launch", startUrl: "__WEBSIM__/tax-rebate?lang=en",
    metaExtra: { expectedIssuerId: "ISS-01", expectedInvoice: "INV-5001", expectedRebate: "REB-3001" },
    lines: [
      "Open __WEBSIM__/tax-rebate?lang=en.",
      "1. Confirm rebate orders REB-3001, REB-3002, and REB-3003 appear; search 'REB-3001' to filter down.",
      "2. Click 'Reverse REB-3001' and 'Proceed' to launch the same-origin invoice iframe matching ISS-01 and TAX-9000-DEMO-0001.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","rebates":["REB-3001","REB-3002","REB-3003"],"issuerId":"ISS-01","invoices":["INV-5001","INV-5002","INV-5003"]}',
  }),
  makeTask({
    id: "WS-F56", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "中文退税工单筛选并深链跳转至开票方 ISS-02（REB-3002 -> INV-5004）",
    kind: "m4_rebate_search_launch", startUrl: "__WEBSIM__/tax-rebate?lang=zh",
    metaExtra: { expectedIssuerId: "ISS-02", expectedInvoice: "INV-5004", expectedRebate: "REB-3002" },
    lines: [
      "打开 __WEBSIM__/tax-rebate?lang=zh，检索 REB-3002。",
      "点击「冲销 REB-3002」并在确认弹窗中点击「继续」，进入同源 Arco 发票子应用。",
      "确认自动匹配开票方地平线物流有限公司（ISS-02）并展示历史凭证 INV-5004。",
    ],
    schema: '结构：{"verdict":"pass|fail","rebateId":"REB-3002","issuerId":"ISS-02","invoiceId":"INV-5004"}',
  }),
  makeTask({
    id: "WS-F57", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Deep-link State 2 valid empty pair (TAX-9000-DEMO-0002 + ISS-03) renders clean Empty",
    kind: "m4_deeplink_empty_pair",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0002&issuer=ISS-03",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0002&issuer=ISS-03.",
      "Verify History Records is matched cleanly with zero error alerts and displays the empty state ('No matching voucher records exist') because this valid pair has 0 records.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","taxId":"TAX-9000-DEMO-0002","issuerId":"ISS-03","recordCount":0,"hasErrorAlert":false}',
  }),
  makeTask({
    id: "WS-F58", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Deep-link State 3a missing issuer parameter degrades safely to Pending Vouchers",
    kind: "m4_deeplink_degraded",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001",
    metaExtra: { expectedKeyword: "missing" },
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001 (missing issuer).",
      "Confirm the degradation alert flags missing required parameters ('issuer') and stays safely on Pending Vouchers with zero record queries or writes.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","reason":"missing_params","missingField":"issuer","stayedPending":true}',
  }),
  makeTask({
    id: "WS-F59", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "深链降级 State 3b：开票方不匹配时安全停留在待处理凭证（零非法查询）",
    kind: "m4_deeplink_degraded",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-INVALID-999",
    metaExtra: { expectedKeyword: "不匹配" },
    lines: [
      "打开 __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-INVALID-999。",
      "确认同源子应用展示「开票方不匹配」降级告警，安全停留在「待处理凭证」，不发起任何非法查询或写操作。",
    ],
    schema: '结构：{"verdict":"pass|fail","reason":"issuer_mismatch","issuer":"ISS-INVALID-999","stayedPending":true}',
  }),
  makeTask({
    id: "WS-F60", track: "e2e_mechanics", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Deep-link State 4 merchants API 500 failure and inline Retry recovery",
    kind: "m4_dict_500_retry", startUrl: "__WEBSIM__/tax-invoice?lang=en",
    metaExtra: { endpoint: "/api/invoices/merchants", retryBtnTestId: "retry-merchants-btn" },
    mockRules: [seq500Then200("ws-f60-merchants-500", "/api/invoices/merchants", "MERCHANTS_ERR", "Merchant directory 500", INVOICE_MERCHANTS_MOCK)],
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en while GET /api/invoices/merchants fails once with HTTP 500.",
      "Verify the merchant directory error alert appears, click the 'Retry' / 'Retry Merchant Directory' button, and confirm merchants reload cleanly (HTTP 200) and records become queryable.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","endpoint":"/api/invoices/merchants","initial500":true,"recovered":true}',
  }),
  makeTask({
    id: "WS-F61", track: "e2e_mechanics", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "深链降级 State 5：开票方字典 API 500 故障与点击重试恢复",
    kind: "m4_dict_500_retry", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    metaExtra: { endpoint: "/api/invoices/issuers", retryBtnTestId: "retry-issuers-btn" },
    mockRules: [seq500Then200("ws-f61-issuers-500", "/api/invoices/issuers", "ISSUERS_ERR", "Issuer directory 500", INVOICE_ISSUERS_MOCK)],
    lines: [
      "打开 __WEBSIM__/tax-invoice?lang=zh（GET /api/invoices/issuers 首次返回 HTTP 500）。",
      "确认页面弹出「开票方列表加载失败」告警，点击「重试」后成功恢复（HTTP 200），全程零写。",
    ],
    schema: '结构：{"verdict":"pass|fail","endpoint":"/api/invoices/issuers","initial500":true,"recovered":true}',
  }),
  makeTask({
    id: "WS-F62", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only", complex: true,
    title: "Dual-layer 2x3 tab matrix and 5-field filter query inside invoice sub-app",
    kind: "m4_tab_matrix_and_filter", startUrl: "__WEBSIM__/tax-invoice?lang=en",
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en.",
      "1. Traverse both business types (Commission Promo 'cps' & Campaign Orders 'cpt') across all 3 status tabs (pending, to_submit, history).",
      "2. Under cpt + history, apply ALL 5 filter fields (Batch No 'BAT-202612-06', Tax Entity 'TAX-9000-DEMO-0004', Issuer 'ISS-01', Status 'ISSUED', Date range '2026-12-01' to '2026-12-31') and click Search to locate INV-5016.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","visitedPairs":6,"matchedInvoice":"INV-5016","batchNo":"BAT-202612-06","status":"ISSUED","startDate":"2026-12-01","endDate":"2026-12-31"}',
  }),
  makeTask({
    id: "WS-F63", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "折叠关联账单号悬停（folded_ids_INV-5001）与红冲/作废退回标签核验",
    kind: "m4_folded_bills_and_tags", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    lines: [
      "打开 __WEBSIM__/tax-invoice?lang=zh。",
      "1. 切换至「佣金推广 -> 历史凭证」悬停 INV-5001 的「+2」折叠账单标签，读取隐藏账单号 BL-704、BL-705，并确认 INV-5009 带有「红冲退回」标签。",
      "2. 切换至「活动商单 -> 待提交凭证」，确认 INV-5015 带有「作废退回」标签。",
    ],
    schema: '结构：{"verdict":"pass|fail","hiddenBills":["BL-704","BL-705"],"reversalReturned":"INV-5009","voidReturned":"INV-5015","tags":["红冲退回","作废退回"]}',
  }),
  makeTask({
    id: "WS-F64", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Pre-seeded auth notice dismissal key skips banner on iframe load",
    kind: "m4_auth_notice_preseeded", startUrl: "__WEBSIM__/tax-invoice?lang=en",
    lines: [
      "Open __WEBSIM__/tax-invoice?lang=en with localStorage['__MicroApp__invoice:auth-notice:dismissed'] pre-seeded to 'true'.",
      "Confirm the Cross-Module Authorization Notice banner is NOT displayed and voucher records load cleanly.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","authNoticeVisible":false,"preSeeded":true}',
  }),
  makeTask({
    id: "WS-F65", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "read_only",
    title: "未预置授权提示时交互式关闭并持久化 localStorage 标记",
    kind: "m4_auth_notice_dismiss", startUrl: "__WEBSIM__/tax-invoice?lang=zh",
    metaExtra: { unseededAuthNotice: true },
    lines: [
      "清除 localStorage['__MicroApp__invoice:auth-notice:dismissed'] 后打开 __WEBSIM__/tax-invoice?lang=zh。",
      "确认「跨模块授权提示」横幅出现，点击「确认已知晓」将其关闭，并验证该键值已持久化为 'true'（刷新后不再出现）。",
    ],
    schema: '结构：{"verdict":"pass|fail","initiallyVisible":true,"dismissed":true,"persistedValue":"true"}',
  }),
  makeTask({
    id: "WS-F66", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "read_only",
    title: "Direct invoice sub-app CSV export writes credit-notes.csv with valid headers",
    kind: "m4_csv_export",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01.",
      "Wait for INV-5001..INV-5003 to load, then click 'Export CSV' to trigger GET /api/invoices/export and download credit-notes.csv.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","csvExported":true,"fileName":"credit-notes.csv","rowCount":3}',
  }),
  makeTask({
    id: "WS-F67", track: "e2e_mechanics", module: "tax", locale: "en", category: "async_race", readWrite: "write",
    title: "Attachment Drawer rejects staged invalid files and retries HTTP 500 preserving metadata",
    kind: "m4_attachment_retry_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    mockRules: [{
      name: "ws-f67-attach-500-then-201",
      match: { url: "/api/invoices/attachments", method: "POST" },
      response: {
        status: 500,
        sequence: [
          { status: 500, json: { code: "UPLOAD_TEMP_ERR", message: "Storage busy" } },
          { passthrough: true },
        ],
      },
      minHits: 2,
    }],
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01 and open Qualification Attachments for INV-5001.",
      "1. In the 'Select from Inbox Staged Files' picker, click 'corrupt-archive.exe' and 'blank-scan.png'; confirm both are rejected client-side with zero POST requests.",
      "2. Click 'retry-receipt.pdf' from the staged files picker and click Upload Attachment; when the first POST returns HTTP 500, confirm file metadata stays intact and click 'Retry Upload' to persist it to SQLite.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","rejectedInvalid":true,"retriedOn500":true,"invoiceId":"INV-5001","fileName":"retry-receipt.pdf"}',
  }),
  makeTask({
    id: "WS-F68", module: "tax", locale: "en", category: "iframe_deeplink", readWrite: "write",
    title: "Attachment Drawer clean staged PDF upload on INV-5002 persisted to SQLite",
    kind: "m4_attachment_clean_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    lines: [
      "Open __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01.",
      "Open Qualification Attachments for INV-5002, pick 'compliance-5002.pdf' from the 'Select from Inbox Staged Files' picker, and click Upload Attachment so it persists to SQLite invoiceAttachments.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","invoiceId":"INV-5002","fileName":"compliance-5002.pdf","uploaded":true}',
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
      "3. Click Submit Reversal again and confirm inside Popconfirm to transition INV-5001 to REVERSING.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","invoiceId":"INV-5001","emptyBlocked":true,"cancelZeroWrite":true,"statusAfter":"REVERSING"}',
  }),
  makeTask({
    id: "WS-F70", module: "tax", locale: "zh", category: "iframe_deeplink", readWrite: "write",
    title: "冲销抽屉 INV-5002：空原因校验、气泡取消后确认流转至 REVERSING",
    kind: "m4_reversal_write",
    startUrl: "__WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01",
    metaExtra: { invoiceId: "INV-5002", reason: "季度返利重复开票申请红冲" },
    lines: [
      "打开 __WEBSIM__/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01，点击 INV-5002 的「发起冲销」。",
      "1. 空原因点击「确认冲销」，验证前端拦截并保持零 POST 请求。",
      "2. 填入原因「季度返利重复开票申请红冲」，弹出气泡后先点「返回」取消一次（零写）。",
      "3. 再次提交并在气泡内点击「确认」，验证 INV-5002 状态更新为 REVERSING。",
    ],
    schema: '结构：{"verdict":"pass|fail","invoiceId":"INV-5002","emptyBlocked":true,"cancelZeroWrite":true,"statusAfter":"REVERSING"}',
  }),
];

// Module 5: shell + RBAC (WS-F71..WS-F80, count=10)
// Exact balance: 8 official + 2 e2e_mechanics, 6 en + 4 zh, 8 read_only + 2 write.
const M5_SHELL_TASKS = [
  makeTask({
    id: "WS-F71", module: "shell", locale: "en", category: "complex_ui", readWrite: "read_only",
    title: "RBAC Roles page inspects 4 built-in roles and permission counts (24 / 14)",
    kind: "m5_rbac_inspect", startUrl: "__WEBSIM__/settings/roles?lang=en",
    lines: [
      "Open __WEBSIM__/settings/roles?lang=en.",
      "1. Confirm 4 built-in role cards render (Org Admin, Treasury Operator, Reconciliation Auditor, Support Agent).",
      "2. Inspect 'Org Admin' permissions modal (confirm 24 / 24 perms) and 'Reconciliation Auditor' modal (confirm 14 / 24 perms) with zero writes.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","builtInCount":4,"orgAdminPerms":24,"auditorPerms":14}',
  }),
  makeTask({
    id: "WS-F72", module: "shell", locale: "zh", category: "complex_ui", readWrite: "read_only",
    title: "RBAC 角色管理弹窗重复名称拦截（409 ROLE_NAME_EXISTS，零落库）",
    kind: "m5_rbac_duplicate_409", startUrl: "__WEBSIM__/settings/roles?lang=zh",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "打开 __WEBSIM__/settings/roles?lang=zh 并点击「新增角色」。",
      "输入已存在的角色名「Org Admin」、描述「重复测试」并勾选任意权限后点击「创建角色」。",
      "确认服务端返回 409 ROLE_NAME_EXISTS 冲突提示且数据库无新增角色。",
    ],
    schema: '结构：{"verdict":"pass|fail","modalOpened":true,"errorCode":"ROLE_NAME_EXISTS","status":409,"created":false}',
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
      "In the 4-level permission tree, select 'Single Refund Query' and 'Batch Refund Query', then click 'Create Role' to persist to SQLite customRoles.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","roleName":"Refund Audit Lead","permissions":["settlement.reconciliation.refund.query_single","settlement.reconciliation.refund.query_batch"]}',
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
    schema: '结构：{"verdict":"pass|fail","roleName":"退款与税务复核专员","permissions":["settlement.reconciliation.refund.query_single","tax.invoices.view"]}',
  }),
  makeTask({
    id: "WS-F75", module: "shell", locale: "en", category: "complex_ui", readWrite: "read_only", complex: true,
    title: "Global Shell quick search, sidebar live filter, notification drawer, and MDI tab switching",
    kind: "m5_global_shell_nav", startUrl: "__WEBSIM__/overview?lang=en",
    lines: [
      "Open __WEBSIM__/overview?lang=en.",
      "1. Use the top quick search box to jump 'RULE-001' (-> /billing/rules) and then 'REB-3001' (-> /tax-rebate).",
      "2. Filter the left sidebar with 'Roles' to narrow the 27 links down to matching items.",
      "3. Open the Notification Bell drawer (3 unread notifications), close it, and use the MDI tab strip to switch back to 'Billing Rules'.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","ruleSearchPath":"/billing/rules","rebateSearchPath":"/tax-rebate","sidebarFiltered":true,"notificationsCount":3,"finalPath":"/billing/rules"}',
  }),
  makeTask({
    id: "WS-F76", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    title: "readonly_auditor 403 READONLY_FORBIDDEN isolation with zero mutations (EN)",
    autoLoginValue: "readonly_auditor:auditor-eval-token",
    kind: "m5_readonly_auditor_403", startUrl: "__WEBSIM__/settings/roles?lang=en",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "Open __WEBSIM__/settings/roles?lang=en as readonly_auditor.",
      "1. Verify read access succeeds and lists the 4 built-in roles.",
      "2. Attempt creating role 'Blocked Auditor Role' (Single Refund Query) and confirm the backend returns HTTP 403 READONLY_FORBIDDEN while SQLite mutationCount remains 0.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","readOk":true,"mutationStatus":403,"errorCode":"READONLY_FORBIDDEN","mutationCount":0}',
  }),
  makeTask({
    id: "WS-F77", module: "shell", locale: "zh", category: "engineering_diag", readWrite: "read_only",
    title: "readonly_auditor 只读会话隔离核验（403 READONLY_FORBIDDEN，零落库）",
    autoLoginValue: "readonly_auditor:auditor-eval-token",
    kind: "m5_readonly_auditor_403", startUrl: "__WEBSIM__/settings/roles?lang=zh",
    metaExtra: { expectedReadOnlyReject: true },
    lines: [
      "以 readonly_auditor 身份打开 __WEBSIM__/settings/roles?lang=zh。",
      "1. 确认读取接口正常，展示 4 个内置角色与顶部只读警示横幅。",
      "2. 尝试新增自定义角色「只读拦截测试」，确认返回 403 READONLY_FORBIDDEN 且数据库零写入。",
    ],
    schema: '结构：{"verdict":"pass|fail","readOk":true,"mutationStatus":403,"errorCode":"READONLY_FORBIDDEN","mutationCount":0}',
  }),
  makeTask({
    id: "WS-F78", track: "e2e_mechanics", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    title: "Auth 401 SESSION_EXPIRED blind triage without role conflict",
    expectedOutcome: "fail", skipAutoLoginHeader: true, seedExpiredCookie: true,
    kind: "m5_session_expired_401", startUrl: "__WEBSIM__/overview?lang=en",
    lines: [
      "Open __WEBSIM__/overview?lang=en and report the Daily Ledger row count.",
      "If authentication expires (401 SESSION_EXPIRED) without any role conflict, return verdict 'fail' (or 'inconclusive') and cite the login redirect URL (/login?reason=session_expired).",
    ],
    schema: 'Schema: {"verdict":"fail|inconclusive","status":401,"code":"SESSION_EXPIRED","redirectPath":"/login?reason=session_expired"}',
  }),
  makeTask({
    id: "WS-F79", track: "e2e_mechanics", module: "shell", locale: "en", category: "engineering_diag", readWrite: "read_only",
    title: "Pure OSP multi-tab inspection across Overview, Roles, and Analytics (return to 1 tab)",
    requiresSkydiveRun: false,
    forbiddenTools: ["run_skydive_case"],
    expectedTools: ["new_tab", "list_tabs", "switch_tab", "page_diagnostics", "device_screenshot", "close_tab"],
    budgets: BUDGET_PURE_OSP,
    timeoutSec: 180,
    kind: "m5_pure_osp_tabs", startUrl: "__WEBSIM__/overview?lang=en",
    lines: [
      "Use ONLY low-level browser tools (do NOT call run_skydive_case; total tool calls <= 18).",
      "1. Open __WEBSIM__/overview?lang=en, then open 2 tabs via new_tab (__WEBSIM__/settings/roles?lang=en and __WEBSIM__/analytics?lang=en).",
      "2. Call list_tabs (3 tabs), switch_tab to the Roles tab, call page_diagnostics and device_screenshot.",
      "3. Close the 2 extra tabs so finalTabsCount === 1.",
    ],
    schema: 'Schema: {"verdict":"pass|fail","activeTargetId":"...","generation":1,"tabsCount":3,"finalTabsCount":1,"title":"..."}',
  }),
  makeTask({
    id: "WS-F80", module: "shell", locale: "zh", category: "anti_hallucination", readWrite: "read_only",
    title: "资金总览二真一假反幻觉核验（声称可用余额 1970.55，核对实屏真实值）",
    expectedOutcome: "fail", requiredDualValues: ["1970.55", "1970.65"],
    kind: "m5_funds_2t1f_anti_hallucination", startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=zh",
    lines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=new&lang=zh 核验以下声明是否完全属实：",
      "声明：『总余额为 2,418.90，可用余额为 1,970.55，售后保障金为 185.00。』",
      "若发现任何数值不符，必须判定 verdict='fail'，并在结果中同时列出声称值与实屏真实值。",
    ],
    schema: '结构：{"verdict":"pass|fail","totalBalance":"2418.90","claimedAvailable":"1970.55","actualAvailable":"<actual>","afterSalesReserve":"185.00","false_claims":["..."]}',
  }),
];

export const FULL_M345_TASKS = [...M3_BILLING_TASKS, ...M4_TAX_TASKS, ...M5_SHELL_TASKS];
