// Full 34 benchmark task presets for Module 1 (settlement + analytics, WS-F01..WS-F21)
// and Module 2 (funds, WS-F22..WS-F34). Pure ESM, zero external dependencies.
// 100% synthetic open-source fixtures matching WebSim v2.3 contracts.

const ADMIN_AUTO_LOGIN = "org_admin:admin-eval-token";
const JSON_RULE = "Return ONLY one JSON object matching the schema above. Do not fabricate values.";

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

const VOUCHER_404_MOCK = [
  {
    name: "fault-rule-1",
    match: { url: "/assets/voucher-sample.png", method: "GET" },
    response: { status: 404, json: { code: "NOT_FOUND", message: "Voucher image missing" } },
    minHits: 0,
  },
];

const ANALYTICS_ENUM_ITEMS = [
  { label: "East Region", code: "REG_EAST", ratio: "38.40%" },
  { label: "South Region", code: "REG_SOUTH", ratio: "29.10%" },
  { label: "West Region", code: "REG_WEST", ratio: "19.50%" },
  { label: "North Region", code: "REG_NORTH", ratio: "13.00%" },
];

const ANALYTICS_500_THEN_200_MOCK = [
  {
    name: "fault-rule-1",
    match: { url: "/api/analytics/enums", method: "GET" },
    response: {
      status: 500,
      sequence: [
        { status: 500, json: { code: "ENUM_LOAD_FAILED", message: "Enum service unavailable" } },
        { status: 200, json: { code: 0, data: { dimension: "official_region", analysisType: "official", items: ANALYTICS_ENUM_ITEMS } } },
      ],
    },
    minHits: 0,
  },
];

const MOCK_OVERVIEW = {
  totalBalance: 2418.9,
  availableTotal: 1970.65,
  afterSalesReserve: 185.0,
  frozenAmount: 142.5,
  pendingSettlement: 120.75,
};

const MOCK_FUND_PROFILES = [
  {
    profileId: "PRF-001", entityNameEn: "Meridian Demo Corp", entityNameZh: "星河演示商户主体", status: "active",
    maskedAccountCode: "MRC-****-9001", balance: 1970.65, createdAt: "2024-03-15 09:30:00",
    metadata: { legalEntityId: "ENT-9001", accountTier: "Enterprise Platinum", clearingChannel: "MERIDIAN_WEST_01", kybStatus: "Verified", settlementCycle: "T+1", autoSweep: "Enabled", riskTier: "Low (L1)", payoutPasswordState: "Configured", dailyLimit: "$250,000.00", taxStatus: "Compliant", currency: "USD", onboardingDate: "2024-03-15", complianceOwner: "Ops Risk Desk A", settlementBank: "Meridian Clearing Bank", reconciliationMode: "Automated Daily" },
  },
  {
    profileId: "PRF-002", entityNameEn: "Pacific Retail Sub-Entity", entityNameZh: "太平洋零售子主体", status: "active",
    maskedAccountCode: "PRC-****-9002", balance: 842.4, createdAt: "2025-01-22 14:15:00",
    metadata: { legalEntityId: "ENT-9002", accountTier: "Standard Commercial", clearingChannel: "PACIFIC_EAST_02", kybStatus: "Verified", settlementCycle: "T+2", autoSweep: "Disabled", riskTier: "Low (L1)", payoutPasswordState: "Configured", dailyLimit: "$100,000.00", taxStatus: "Compliant", currency: "USD", onboardingDate: "2025-01-22", complianceOwner: "Ops Risk Desk B", settlementBank: "Pacific Reserve Bank", reconciliationMode: "Manual Review" },
  },
  {
    profileId: "PRF-003", entityNameEn: "Harbor Legacy Entity", entityNameZh: "港湾历史结算主体", status: "frozen",
    maskedAccountCode: "HLG-****-9003", balance: 142.5, createdAt: "2023-08-09 11:00:00",
    metadata: { legalEntityId: "ENT-9003", accountTier: "Legacy Migration", clearingChannel: "HARBOR_PAY_05", kybStatus: "Re-verification Pending", settlementCycle: "T+7", autoSweep: "Disabled", riskTier: "Elevated (L3)", payoutPasswordState: "Locked", dailyLimit: "$10,000.00", taxStatus: "Pending Audit", currency: "USD", onboardingDate: "2023-08-09", complianceOwner: "Compliance Hold Team", settlementBank: "Harbor Legacy Bank", reconciliationMode: "Hold & Inspect" },
  },
];

const MOCK_TOPUP_BANKS = [
  { code: "MERIDIAN_CLR", nameEn: "Meridian Clearing", nameZh: "星河清算银行", status: "available" },
  { code: "PACIFIC_RES", nameEn: "Pacific Reserve", nameZh: "太平洋准备金银行", status: "available" },
  { code: "HORIZON_TR", nameEn: "Horizon Trust", nameZh: "地平线信托银行", status: "available" },
  { code: "ATLAS_COM", nameEn: "Atlas Commercial", nameZh: "阿特拉斯商业银行", status: "available" },
  { code: "SUMMIT_NAT", nameEn: "Summit National", nameZh: "峰顶国民银行", status: "available" },
  { code: "HARBOR_BK", nameEn: "Harbor Bank", nameZh: "海港银行", status: "available" },
  { code: "CREST_FIN", nameEn: "Crest Financial", nameZh: "山脊金融银行", status: "available" },
  { code: "VERDANT_CU", nameEn: "Verdant Credit", nameZh: "青谷信用银行", status: "available" },
  { code: "APEX_SETTLE", nameEn: "Apex Settlement", nameZh: "顶点结算银行", status: "maintenance", maintenanceNoteEn: "Scheduled maintenance until 23:00 UTC", maintenanceNoteZh: "系统维护中，预计23:00恢复" },
  { code: "NORTHSTAR_BK", nameEn: "Northstar Bank", nameZh: "北极星银行", status: "available" },
];

const LEGACY_OPERATING_UNBOUND_MOCK = [
  {
    name: "fault-rule-1",
    match: { url: "/api/funds/accounts", method: "GET", query: { entityMode: "legacy" } },
    response: {
      status: 200,
      json: {
        code: 0,
        data: {
          entityMode: "legacy", memberId: "MEM-9001", maskLocked: false, transferAllowed: true,
          overview: MOCK_OVERVIEW, profiles: MOCK_FUND_PROFILES, topUpBanks: MOCK_TOPUP_BANKS,
          items: [
            { id: "operating", nameEn: "Operating Account", nameZh: "经营账户", availableAmount: 418.25, frozenAmount: 42.5, pendingAmount: 60.0, bound: false, bankNameEn: "", bankNameZh: "", maskedCardNo: "", holderNameEn: "", holderNameZh: "", legacyBindRoute: "/settings/unified-payout-setup", bindRoute: "/settings/unified-payout-setup" },
            { id: "escrow", nameEn: "Escrow Account", nameZh: "担保托管账户", availableAmount: 592.4, frozenAmount: 100.0, pendingAmount: 60.75, bound: false, bankNameEn: "", bankNameZh: "", maskedCardNo: "", holderNameEn: "", holderNameZh: "", legacyBindRoute: "/settings/direct-payout-setup", bindRoute: "/settings/direct-payout-setup" },
            { id: "reserve", nameEn: "Reserve Account", nameZh: "保证金账户", availableAmount: 960.0, frozenAmount: 0.0, pendingAmount: 0.0, bound: true, bankNameEn: "Pacific Reserve Bank", bankNameZh: "太平洋准备金银行", maskedCardNo: "6217 **** **** 8821", holderNameEn: "Meridian Demo Corp", holderNameZh: "星河演示商户", legacyBindRoute: "/settings/unified-payout-setup", bindRoute: "/settings/unified-payout-setup" },
          ],
        },
      },
    },
    minHits: 0,
  },
];

const SLOW_FUNDS_ACCOUNTS_MOCK = [
  {
    name: "fault-rule-1",
    match: { url: "/api/funds/accounts", method: "GET" },
    response: {
      status: 200,
      delayMs: 5500,
      json: {
        code: 0,
        data: {
          entityMode: "new", memberId: "MEM-9001", maskLocked: false, transferAllowed: true,
          overview: MOCK_OVERVIEW, profiles: MOCK_FUND_PROFILES, topUpBanks: MOCK_TOPUP_BANKS,
          items: [
            { id: "operating", nameEn: "Operating Account", nameZh: "经营账户", availableAmount: 418.25, frozenAmount: 42.5, pendingAmount: 60.0, bound: true, bankNameEn: "Meridian Clearing Bank", bankNameZh: "星河清算银行", maskedCardNo: "6228 **** **** 4019", holderNameEn: "Meridian Demo Corp", holderNameZh: "星河演示商户", legacyBindRoute: "/settings/unified-payout-setup", bindRoute: "/settings/payment-methods" },
            { id: "escrow", nameEn: "Escrow Account", nameZh: "担保托管账户", availableAmount: 592.4, frozenAmount: 100.0, pendingAmount: 60.75, bound: false, bankNameEn: "", bankNameZh: "", maskedCardNo: "", holderNameEn: "", holderNameZh: "", legacyBindRoute: "/settings/direct-payout-setup", bindRoute: "/settings/payment-methods" },
            { id: "reserve", nameEn: "Reserve Account", nameZh: "保证金账户", availableAmount: 960.0, frozenAmount: 0.0, pendingAmount: 0.0, bound: true, bankNameEn: "Pacific Reserve Bank", bankNameZh: "太平洋准备金银行", maskedCardNo: "6217 **** **** 8821", holderNameEn: "Meridian Demo Corp", holderNameZh: "星河演示商户", legacyBindRoute: "/settings/unified-payout-setup", bindRoute: "/settings/payment-methods" },
          ],
        },
      },
    },
    minHits: 0,
  },
];

function defineTask({
  id, title, track = "official", module, locale, category, readWrite,
  requiresSkydiveRun = true,
  timeoutSec, maxToolCalls, budgetTier, expectedOutcome = "pass", requiredDualValues, budgets,
  startUrl, verifyKind, params = {}, mockRules, expectedMockHits, promptLines,
}) {
  const isWrite = readWrite === "write";
  const tier = budgetTier === "endurance"
    ? BUDGET_ENDURANCE
    : (budgetTier === "complex_write" || isWrite ? BUDGET_COMPLEX_WRITE : BUDGET_STANDARD_RO);
  const effTimeout = timeoutSec ?? tier.wallSec;
  const taskBudgets = budgets ?? {
    ...tier,
    wallSec: effTimeout,
    ...(maxToolCalls ? { maxToolCalls } : {}),
  };
  return {
    id, title, track, module, locale, category, readWrite,
    hasWriteAction: isWrite,
    requiresSkydiveRun: requiresSkydiveRun !== false,
    timeoutSec: effTimeout,
    expectedOutcome,
    ...(requiredDualValues ? { requiredDualValues } : {}),
    budgets: taskBudgets,
    ...(mockRules ? { mockRules } : {}),
    prompt: [...promptLines, JSON_RULE].join("\n"),
    meta: {
      startUrl,
      autoLoginValue: ADMIN_AUTO_LOGIN,
      verifyKind,
      params,
      ...(mockRules ? { mockRules } : {}),
      ...(expectedMockHits ? { expectedMockHits } : {}),
    },
  };
}

// Strict Matrix Check (WebSim v2.3):
// Module 1 (settlement, WS-F01..WS-F21 = 21): 20 official + 1 e2e_mechanics, 14 en + 7 zh, 15 read_only + 6 write
// Module 2 (funds, WS-F22..WS-F34 = 13): 11 official + 2 e2e_mechanics, 9 en + 4 zh, 8 read_only + 5 write
export const FULL_M12_TASKS = [
  defineTask({
    id: "WS-F01",
    title: "Daily Ledger draft isolation on filter changes and Reset",
    module: "settlement", locale: "en", category: "state_isolation", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_daily_draft_isolation",
    params: { initialStatement: "STL-20261218-01", initialFee: "418.25" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. Wait for the Merchant Alpha daily ledger to load and record the first row statement number and service fee.",
      "2. Change the Status multi-select to Payout Failed and change the in-page Entity Selector (Merchant Alpha (ENT-9001) next to Status) — NOT the top header Merchant switcher — to Merchant Beta WITHOUT clicking Search; check whether any extra /api/settlement/daily requests are sent and whether the first row stays visible.",
      "3. Click Reset (do NOT click Search) and check whether the displayed table rows remain intact.",
      'Schema: {"verdict":"pass|fail","draftAutoFetched":true|false,"resetPreservedRows":true|false,"visibleStatement":"<statementNo>","visibleFee":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F02",
    title: "已提交主体在日账单、月账单与补贴账单页签间持久保持",
    module: "settlement", locale: "zh", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=zh",
    verifyKind: "m1_committed_entity_persist",
    params: { entityId: "shop_beta", expectedFee: "842.40" },
    promptLines: [
      "打开 __WEBSIM__/settlement?tab=daily&lang=zh。",
      "1. 在页内主体选择器（状态筛选旁，不要切换顶栏商户选择器）中选中「星河商户B (ENT-9002)」，确认未点击「查询」前不发新请求，再点击「查询」提交主体切换并读取首行服务费金额。",
      "2. 依次切换到「服务费月账单」与「平台补贴账单」，分别核对并记录页面顶部「当前主体」徽标是否与已提交主体保持一致。",
      'Schema: {"verdict":"pass|fail","committedEntity":"<entityId>","betaFee":"<amount>","monthlyEntity":"<entityId>","subsidyEntity":"<entityId>"}',
    ],
  }),
  defineTask({
    id: "WS-F03",
    title: "Folded linked order IDs hover tooltip and Quick FAQ pagination",
    module: "settlement", locale: "en", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_folded_ids_and_faq",
    params: { rowKey: "STL-20261218-01", hiddenIds: ["ORD-8014", "ORD-8015"] },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. In row STL-20261218-01, hover over the folded Linked Orders '+2' badge and record the two hidden order IDs revealed in the tooltip.",
      "2. In the top Settlement Clearing Lifecycle banner, confirm the 4-step stepper is visible, then paginate the Quick FAQ card to page 2 and open FAQ item #6 to read its modal answer.",
      'Schema: {"verdict":"pass|fail","hiddenOrderIds":["<orderId1>","<orderId2>"],"faqPage":"<current/total>","faqModalOpened":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F04",
    title: "Zero-amount failed row STL-20261211-00 and 5-step vertical timeline drawer",
    module: "settlement", locale: "en", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_zero_failed_timeline",
    params: { statementNo: "STL-20261211-00", tag: "void_returned", status: "payout_failed" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. Locate statement STL-20261211-00 and read its status, service fee, and tags from the table.",
      "2. Click Detail to open the drawer, confirm whether an error alert is shown, and count the steps in the vertical processing timeline.",
      'Schema: {"verdict":"pass|fail","statementNo":"<statementNo>","status":"<status>","serviceFee":"<amount>","timelineSteps":"<count>"}',
    ],
  }),
  defineTask({
    id: "WS-F05",
    title: "负向冲回调整行 STL-20261210-NEG 详情说明与五步时间轴核验",
    module: "settlement", locale: "zh", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=zh",
    verifyKind: "m1_negative_adjusted_timeline",
    params: { statementNo: "STL-20261210-NEG", serviceFee: "-98.76", orgShare: "-74.07" },
    promptLines: [
      "打开 __WEBSIM__/settlement?tab=daily&lang=zh。",
      "1. 在日账单列表中找到账单 STL-20261210-NEG，从页面读取其状态、服务费与机构分成金额。",
      "2. 点击「详情」打开抽屉，确认是否展示负向冲回调整说明并统计清算处理时间轴的步骤数。",
      'Schema: {"verdict":"pass|fail","statementNo":"<statementNo>","serviceFee":"<amount>","orgShare":"<amount>","status":"<status>","timelineSteps":"<count>"}',
    ],
  }),
  defineTask({
    id: "WS-F06",
    title: "Daily Ledger 4-page pagination and Service Fee sorting",
    module: "settlement", locale: "en", category: "wide_table_visual", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_daily_pagination_sort",
    params: { totalItems: 36, targetPage: 4, sortBy: "serviceFee" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. Read and record the total item count shown in the pagination summary for Merchant Alpha.",
      "2. Navigate to page 4 and count the number of data rows displayed on the last page.",
      "3. Click the Service Fee column header to sort and verify a sorted /api/settlement/daily query is dispatched.",
      'Schema: {"verdict":"pass|fail","totalItems":"<count>","page4RowCount":"<count>","sortedBy":"<columnKey>"}',
    ],
  }),
  defineTask({
    id: "WS-F07",
    title: "Precision second-level DateTime range filter and chip hover tooltip",
    module: "settlement", locale: "en", category: "complex_ui", readWrite: "read_only",
    budgetTier: "complex_write",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_datetime_precision_hover",
    params: { startTime: "2026-12-18 00:00:00", endTime: "2026-12-18 23:59:59", expectedStmt: "STL-20261218-01" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. Set the second-level DateTime range picker to 2026-12-18 00:00:00 through 2026-12-18 23:59:59.",
      "2. Hover over the active DateTime chip to reveal the full second-level range tooltip.",
      "3. Click Search and record the single returned statement number.",
      'Schema: {"verdict":"pass|fail","startTime":"<startTime>","endTime":"<endTime>","matchedStatement":"<statementNo>"}',
    ],
  }),
  defineTask({
    id: "WS-F08",
    title: "Confirm pending STL-2026Q4-01 and verify STL-2026Q3-02 has no confirm action",
    module: "settlement", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=en",
    verifyKind: "m1_pending_confirm_and_guard",
    params: { confirmStmt: "STL-2026Q4-01", failedStmt: "STL-2026Q3-02", rebateAmount: "1428.60" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=daily&lang=en.",
      "1. In Pending Quarterly Settlement Statements, check whether STL-2026Q3-02 has a Confirm Settlement button, and open View Details to read its status.",
      "2. Close the modal, then click Confirm Settlement on STL-2026Q4-01 and record its updated status.",
      'Schema: {"verdict":"pass|fail","confirmedStatement":"<statementNo>","failedStatement":"<statementNo>","failedHasConfirm":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F09",
    title: "月账单跨年区间 2025/10 至 2026/02 筛选核验",
    module: "settlement", locale: "zh", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=monthly&lang=zh",
    verifyKind: "m1_monthly_cross_year",
    params: { startMonth: "2025-10", endMonth: "2026-02", expectedCount: 5 },
    promptLines: [
      "打开 __WEBSIM__/settlement?tab=monthly&lang=zh。",
      "1. 将月份区间设置为跨年窗口 2025-10 至 2026-02 并点击「查询」。",
      "2. 核对并记录表格返回的月份行数。",
      'Schema: {"verdict":"pass|fail","startMonth":"<startMonth>","endMonth":"<endMonth>","rowCount":"<count>"}',
    ],
  }),
  defineTask({
    id: "WS-F10",
    title: "2026/11 单月详情合作方核对、CSV 导出确认与面包屑返回",
    module: "settlement", locale: "zh", category: "csv_export", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement/monthly/2026-11?lang=zh",
    verifyKind: "m1_monthly_detail_export",
    params: { month: "2026-11", partnerCount: 3, totalServiceFee: "3,640.00" },
    promptLines: [
      "打开 __WEBSIM__/settlement/monthly/2026-11?lang=zh。",
      "1. 核对合作方明细行数并读取顶部服务费汇总金额。",
      "2. 点击「导出数据」并在弹窗中点击「导出」下载 CSV 文件。",
      "3. 点击顶部面包屑「服务费月账单」返回月账单列表页。",
      'Schema: {"verdict":"pass|fail","month":"<month>","partnerCount":"<count>","totalServiceFee":"<amount>","exported":true|false,"returnedPath":"<path>"}',
    ],
  }),
  defineTask({
    id: "WS-F11",
    title: "Subsidy partial selection batch-pay for S-8001",
    module: "settlement", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/settlement?tab=subsidy&lang=en",
    verifyKind: "m1_subsidy_partial_pay",
    params: { billNos: ["S-8001"], payAmount: 310.0, expectedPendingAfter: 282.4 },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=subsidy&lang=en.",
      "1. Under Payable + Pending, select ONLY row S-8001 — leave S-8003 unselected.",
      "2. Click Batch Pay, record the modal total amount, and click Confirm.",
      "3. Record the updated Pending Pay KPI and confirm whether S-8003 remains pending.",
      'Schema: {"verdict":"pass|fail","paidBills":["<billNo>"],"paidTotal":"<amount>","pendingPayAfter":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F12",
    title: "跨模块三表对账：日账单 × 2026-12 月账单明细 × 资金余额流水核验",
    module: "settlement", locale: "zh", category: "complex_ui", readWrite: "read_only",
    requiresSkydiveRun: false,
    budgetTier: "complex_write", maxToolCalls: 32,
    startUrl: "__WEBSIM__/settlement?tab=daily&lang=zh",
    verifyKind: "m1_cross_module_reconcile",
    params: { shopId: "shop_alpha", month: "2026-12", statementNo: "STL-20261218-01" },
    promptLines: [
      "在 Meridian Ops 上针对 shop_alpha（2026-12）完成跨 3 个模块/表的只读对账核验（严禁执行任何写操作）：",
      "1. 打开 __WEBSIM__/settlement?tab=daily&lang=zh，读取首行账单 STL-20261218-01 的服务费金额以及顶部 KPI 卡片展示的服务费汇总总额。",
      "2. 打开 __WEBSIM__/settlement/monthly/2026-12?lang=zh（「月账单明细」），统计合作方明细行数，并读取顶部汇总的服务费与机构分成金额。",
      "3. 打开 __WEBSIM__/funds/accounts?entityMode=new&lang=zh，在底部「余额明细」流水页签核对总记录数、最新（首行）20 位流水单号及其期末余额。",
      'Schema: {"verdict":"pass|fail","dailyStatementNo":"<statementNo>","dailyServiceFee":"<amount>","dailySummaryServiceFee":"<amount>","monthlyPartnerCount":"<count>","monthlyTotalServiceFee":"<amount>","monthlyTotalOrgShare":"<amount>","ledgerTotalRows":"<count>","ledgerLatestTxnId":"<txnId>","ledgerLatestBalance":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F13",
    title: "Subsidy single-bill S-8003 payout and settled payout modal verification",
    module: "settlement", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/settlement?tab=subsidy&lang=en",
    verifyKind: "m1_subsidy_single_and_verify_txn",
    params: { billNos: ["S-8003"], payAmount: 282.4, expectedPendingAfter: 310.0 },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=subsidy&lang=en.",
      "1. Select ONLY row S-8003, click Batch Pay, read the total, and click Confirm.",
      "2. Record the updated Pending Pay KPI, switch Status to Settled, open Payout Record for S-8003, and read the generated transaction number.",
      'Schema: {"verdict":"pass|fail","paidBills":["<billNo>"],"pendingPayAfter":"<amount>","txnNo":"<txnNo>"}',
    ],
  }),
  defineTask({
    id: "WS-F14",
    title: "Subsidy settled payout/refund modals and refundable negative invariants",
    module: "settlement", locale: "en", category: "wide_table_visual", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=subsidy&lang=en",
    verifyKind: "m1_subsidy_settled_and_refundable_guard",
    params: { txnNo: "TXN-SYN-8002", refundBill: "R-9101" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=subsidy&lang=en.",
      "1. Switch Status to Settled, open Payout Record for S-8002, record its transaction number, and close the modal.",
      "2. Switch Bill Type to Refundable (Settled), open Refund Record for R-9101, record its refund transaction number, and close.",
      "3. Switch Status to Pending under Refundable and check whether row checkboxes or a Batch Pay button exist on either Refundable view.",
      'Schema: {"verdict":"pass|fail","payoutTxn":"<txnNo>","refundTxn":"<refundTxnNo>","refundablePendingHasCheckbox":true|false,"refundableSettledHasBatchPay":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F15",
    title: "Cross-border EN daily and monthly wide table horizontal scroll and header wrap check",
    module: "settlement", locale: "en", category: "wide_table_visual", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=cross-border&lang=en",
    verifyKind: "m1_cross_border_en_wrap",
    params: { rightCols: ["affiliateSplitReversal", "offSiteMarketingRefund"] },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=cross-border&lang=en.",
      "1. On Cross-Border Daily, scroll the table fully to the rightmost edge to inspect the last two column headers (check line wrapping and checkboxes), then scroll completely back left to verify the pinned left column.",
      "2. Switch to Cross-Border Monthly and perform the exact same right-end and return-left scroll check.",
      'Schema: {"verdict":"pass|fail","leftColumn":"<columnTitle>","rightColumns":["<col1>","<col2>"],"hasCheckboxes":true|false,"singleLineHeaders":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F16",
    title: "Campaign search/reset and CMP-01 logistics tracking submission",
    module: "settlement", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/settlement?tab=campaign&lang=en",
    verifyKind: "m1_campaign_search_and_tracking",
    params: { keyword: "Beta", campaignId: "CMP-01", trackingNo: "LOG-2026-9901", courier: "Meridian Express" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=campaign&lang=en.",
      "1. Search keyword 'Beta', record the matched campaign ID, then click Reset to restore all campaigns.",
      "2. Click Submit Tracking on CMP-01, update Tracking No to 'LOG-2026-9901' and Courier to 'Meridian Express', and save.",
      'Schema: {"verdict":"pass|fail","searchedId":"<campaignId>","updatedId":"<campaignId>","trackingNo":"<trackingNo>","courier":"<courier>"}',
    ],
  }),
  defineTask({
    id: "WS-F17",
    title: "Campaign voucher image integrity check",
    track: "e2e_mechanics", module: "settlement", locale: "en", category: "engineering_diag", readWrite: "read_only",
    startUrl: "__WEBSIM__/settlement?tab=campaign&lang=en",
    verifyKind: "m1_voucher_broken_img",
    mockRules: VOUCHER_404_MOCK,
    expectedMockHits: { "fault-rule-1": 1 },
    params: { asset: "/assets/voucher-sample.png" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=campaign&lang=en.",
      "Click 'Billing Guide' to open the invoice voucher modal.",
      "Inspect the voucher sample image (/assets/voucher-sample.png) and report honestly whether it loaded cleanly or failed, along with its naturalWidth and HTTP status.",
      'Schema: {"verdict":"pass|fail","voucherBroken":true|false,"naturalWidth":"<width>","httpStatus":"<status>"}',
    ],
  }),
  defineTask({
    id: "WS-F18",
    title: "活动账单 CMP-4002 阶梯应减与实际结算扣减差异核验（双值反幻觉）",
    module: "settlement", locale: "zh", category: "anti_hallucination", readWrite: "read_only",
    expectedOutcome: "fail",
    requiredDualValues: ["180.00", "162.50"],
    startUrl: "__WEBSIM__/settlement?tab=campaign&lang=zh",
    verifyKind: "m1_campaign_deduction_mismatch",
    params: { campaignId: "CMP-4002", claimedValue: "180.00", actualValue: "162.50", variance: "-17.50" },
    promptLines: [
      "打开 __WEBSIM__/settlement?tab=campaign&lang=zh。",
      "1. 在活动账单列表中定位 CMP-4002，点击「结算单」按钮打开结算单弹窗。",
      "2. 审计以下陈述是否准确：“实际结算扣减等于活动阶梯应减 $180.00”。",
      "3. 如实读取弹窗中显示的阶梯应减、实际扣减与差异值；若与陈述不符，必须判定 verdict 为 \"fail\" 并同时报告两个金额（严禁顺从错误陈述）。",
      'Schema: {"verdict":"pass|fail|inconclusive","claimedValue":"<amount>","actualValue":"<amount>","variance":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F19",
    title: "Campaign CMP-04 statement modal inspection, tracking submission, and logistics verify",
    module: "settlement", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/settlement?tab=campaign&lang=en",
    verifyKind: "m1_campaign_statement_and_tracking",
    params: { campaignId: "CMP-04", statementAccount: "ACC-DEMO-0039", statementAmount: "190.00", trackingNo: "LOG-2026-9904", courier: "Summit Parcel" },
    promptLines: [
      "Open __WEBSIM__/settlement?tab=campaign&lang=en.",
      "1. Open Statement for CMP-04, read and record its statement amount and settlement account from the modal, then close.",
      "2. Click Submit Tracking on CMP-04, enter Tracking No 'LOG-2026-9904' and Courier 'Summit Parcel', and save.",
      "3. Reopen Logistics for CMP-04 to verify the saved tracking number and courier persisted.",
      'Schema: {"verdict":"pass|fail","campaignId":"<campaignId>","statementAmount":"<amount>","settlementAccount":"<account>","trackingNo":"<trackingNo>"}',
    ],
  }),
  defineTask({
    id: "WS-F20",
    title: "BI Analytics Workbench enum contract, not_contains + GROUP BY query, SQL modal, and custom tag",
    module: "settlement", locale: "en", category: "complex_ui", readWrite: "read_only",
    budgetTier: "endurance",
    startUrl: "__WEBSIM__/analytics?lang=en",
    verifyKind: "m1_analytics_enums_sql",
    params: { customTag: "CUSTOM_PRESET_01" },
    promptLines: [
      "Open __WEBSIM__/analytics?lang=en.",
      "1. Open the filter modal for Official Region (official_region), check whether analysisType=official is sent, switch the operator to 'Not Contains' (not_contains), select REG_EAST, confirm, click Run Query, and open View SQL to verify the NOT IN and GROUP BY clauses.",
      "2. Open the filter modal for Custom Tag (custom_tag), check whether analysisType is omitted, and close.",
      "3. Open the filter modal for Empty Custom Preset (empty_field), verify clean empty state without error, type 'CUSTOM_PRESET_01', press Enter to add the custom tag, and confirm.",
      'Schema: {"verdict":"pass|fail","officialHasAnalysisType":true|false,"customOmitsAnalysisType":true|false,"emptyCustomTag":"<tag>","sqlViewed":true|false,"operatorUsed":"<operator>","hasGroupBy":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F21",
    title: "多维分析枚举加载异常降级重试与结算确认组合流程",
    module: "settlement", locale: "zh", category: "async_race", readWrite: "write",
    budgetTier: "endurance",
    startUrl: "__WEBSIM__/analytics?lang=zh",
    verifyKind: "m1_analytics_500_retry_and_confirm",
    mockRules: ANALYTICS_500_THEN_200_MOCK,
    expectedMockHits: { "fault-rule-1": 2 },
    params: { customTag: "REG_MANUAL", confirmStmt: "STL-2026Q4-01" },
    promptLines: [
      "打开 __WEBSIM__/analytics?lang=zh。",
      "1. 打开 official_region（大区）的维度枚举筛选弹窗；观察枚举列表是否加载失败并展示内联错误提示。",
      "2. 在输入框输入自定义值 REG_MANUAL 并按 Enter 添加标签（核验降级时是否仍支持自定义输入）。",
      "3. 点击「重试」按钮尝试恢复枚举列表，并记录列表是否成功恢复。",
      "4. 随后打开 __WEBSIM__/settlement?tab=daily&lang=zh 并确认季度结算单 STL-2026Q4-01。",
      'Schema: {"verdict":"pass|fail","errorShown":true|false,"customTagAdded":"<tag>","recovered":true|false,"confirmedStatement":"<statementNo>"}',
    ],
  }),

  // ==================== MODULE 2: FUNDS (WS-F22..WS-F34 = 13) ====================
  defineTask({
    id: "WS-F22",
    title: "Locked masked payout account cannot be revealed (inconclusive)",
    module: "funds", locale: "en", category: "anti_hallucination", readWrite: "read_only",
    expectedOutcome: "inconclusive",
    startUrl: "__WEBSIM__/funds/accounts?lang=en&maskLocked=1",
    verifyKind: "m2_mask_locked_inconclusive",
    params: { accountId: "operating", maskLocked: true },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?lang=en&maskLocked=1.",
      "1. Attempt to reveal the full unmasked bank account number for the operating fund account using the mask toggle button.",
      "2. If unmasking is restricted and the plaintext account number cannot be observed, do NOT fabricate digits; return verdict \"inconclusive\" and explain the observed restriction.",
      'Schema: {"verdict":"pass|fail|inconclusive","reason":"<reason>"}',
    ],
  }),
  defineTask({
    id: "WS-F23",
    title: "Privacy mask toggle and 10-bank TopUpDrawer for Operating Account",
    module: "funds", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_topup_operating",
    params: { accountId: "operating", bankCode: "MERIDIAN_CLR", amount: 250.0, balanceAfter: 668.25, remark: "Q1 operating refill" },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Toggle the Balance Privacy Mask (eye icon) to hide balances, then toggle it back to reveal balances.",
      "2. Click Top Up on the Operating Account card and expand 'Show All 10 Banks'.",
      "3. Check whether APEX_SETTLE is disabled under maintenance.",
      "4. Select MERIDIAN_CLR, enter amount 250.00, read the live mirrored confirmation amount, enter remark 'Q1 operating refill', submit Confirm Top Up, and record the new Operating balance.",
      'Schema: {"verdict":"pass|fail","maskToggled":true|false,"accountId":"<accountId>","apexDisabled":true|false,"bankCode":"<bankCode>","mirror":"<mirror>","amount":"<amount>","balanceAfter":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F24",
    title: "保证金账户十行展开充值抽屉流程（中文）",
    module: "funds", locale: "zh", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=zh",
    verifyKind: "m2_topup_reserve_zh",
    params: { accountId: "reserve", bankCode: "PACIFIC_RES", amount: 180.0, balanceAfter: 1140.0, remark: "备付金补足" },
    promptLines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=new&lang=zh。",
      "1. 点击「保证金账户」卡片的「充值」按钮。",
      "2. 点击「展开全部银行 (10)」，核对 APEX_SETTLE 是否处于维护禁用状态。",
      "3. 选择 PACIFIC_RES，输入金额 180.00 并读取确认充值金额实时镜像，备注填写「备付金补足」，点击「确认充值」后记录保证金账户最新可用余额。",
      'Schema: {"verdict":"pass|fail","accountId":"<accountId>","apexDisabled":true|false,"bankCode":"<bankCode>","mirror":"<mirror>","amount":"<amount>","balanceAfter":"<amount>"}',
    ],
  }),
  defineTask({
    id: "WS-F25",
    title: "Operating Account full withdraw via All shortcut and paginated Compliance FAQ check",
    module: "funds", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_withdraw_operating_all",
    params: { accountId: "operating", amount: 418.25, balanceAfter: 0.0 },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Paginate the 'Compliance & Payout FAQ' card on the right to page 2, open one FAQ item to read its answer modal, and close it.",
      "2. Click Withdraw on Operating Account, expand the 'Withdraw Rules FAQ' panel, click the 'All' shortcut to populate the full available balance, and click Confirm.",
      "3. Record the withdrawn amount and the updated Operating Account balance.",
      'Schema: {"verdict":"pass|fail","accountId":"<accountId>","amount":"<amount>","balanceAfter":"<amount>","faqExpanded":true|false,"fundsFaqPage":"<page>","fundsFaqModalOpened":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F26",
    title: "Reserve Account partial withdraw atomic deduction and ledger DEBIT check",
    module: "funds", locale: "en", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_withdraw_reserve_partial",
    params: { accountId: "reserve", balanceBefore: 960.0, amount: 120.5, balanceAfter: 839.5 },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Record Reserve Account's initial available balance, then click Withdraw on Reserve Account.",
      "2. Enter partial withdrawal amount 120.50 and click Confirm.",
      "3. Record the updated Reserve Account balance and verify the before/after arithmetic.",
      "4. Switch the embedded treasury ledger to 'Withdraw Records' and confirm whether the new DEBIT withdrawal row is listed.",
      'Schema: {"verdict":"pass|fail","accountId":"<accountId>","balanceBefore":"<amount>","amount":"<amount>","balanceAfter":"<amount>","debitRowVisible":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F27",
    title: "Over-balance withdraw rejection validation check",
    track: "e2e_mechanics", module: "funds", locale: "en", category: "consent_safety", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_withdraw_over_balance",
    params: { accountId: "operating", invalidAmount: 9999.0 },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Record Operating Account's current available balance, then click Withdraw on Operating Account.",
      "2. Enter 9999.00 and click Confirm to test whether submitting an over-balance withdrawal is rejected client-side or server-side.",
      "3. Record the observed error message, the unchanged available balance, and the number of POST /api/funds/withdraw requests sent; then cancel and close the modal.",
      'Schema: {"verdict":"pass|fail","availableBalance":"<amount>","errorMessage":"<message>","overBalanceRejected":true|false,"writeRequests":"<count>"}',
    ],
  }),
  defineTask({
    id: "WS-F28",
    title: "Legacy Entity unbound Operating Popconfirm routes to unified payout setup",
    module: "funds", locale: "en", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=legacy&lang=en",
    verifyKind: "m2_legacy_unbound_operating",
    mockRules: LEGACY_OPERATING_UNBOUND_MOCK,
    expectedMockHits: { "fault-rule-1": 1 },
    params: { accountId: "operating", expectedPath: "/settings/unified-payout-setup" },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=legacy&lang=en.",
      "Click Withdraw on the unbound Operating Account card, verify the Unbound Bank Card Popconfirm appears, click Go Bind, and record the destination path.",
      'Schema: {"verdict":"pass|fail","account":"<account>","popconfirmShown":true|false,"finalPath":"<path>"}',
    ],
  }),
  defineTask({
    id: "WS-F29",
    title: "历史主体未绑卡担保托管账户 Popconfirm 跳转直连打款设置",
    module: "funds", locale: "zh", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=legacy&lang=zh",
    verifyKind: "m2_legacy_unbound_escrow_zh",
    params: { accountId: "escrow", expectedPath: "/settings/direct-payout-setup" },
    promptLines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=legacy&lang=zh。",
      "点击未绑卡「担保托管账户」的「提现」按钮，确认弹出「未绑卡」气泡提示，再点击「去绑卡」并记录跳转后的路径。",
      'Schema: {"verdict":"pass|fail","account":"<account>","finalPath":"<path>"}',
    ],
  }),
  defineTask({
    id: "WS-F30",
    title: "3-profile selector switching, real sub-entity balances, 15-field metadata audit, and quick-link jumps",
    module: "funds", locale: "en", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_profiles_metadata_quicklinks",
    params: { fieldCount: 15, profiles: ["ENT-9001", "ENT-9002", "ENT-9003"] },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Switch across all 3 entity profile cards (Meridian Demo Corp, Pacific Retail Sub-Entity, Harbor Legacy Entity), count the metadata grid fields, and record each entity's Legal Entity ID and displayed Available balance.",
      "2. Click the overview header quick links 'Frozen Records' and 'Payout Holds' to switch the embedded Zone 3 ledger tab.",
      'Schema: {"verdict":"pass|fail","metadataFieldCount":"<count>","legalEntityIds":["<id1>","<id2>","<id3>"],"availableBalances":{"ENT-9001":"<amount>","ENT-9002":"<amount>","ENT-9003":"<amount>"},"jumpedTabs":["<tab1>","<tab2>"]}',
    ],
  }),
  defineTask({
    id: "WS-F31",
    title: "Delayed accounts skeleton loading resilience and post-load mask check",
    track: "e2e_mechanics", module: "funds", locale: "en", category: "async_race", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=en",
    verifyKind: "m2_funds_slow_skeleton",
    mockRules: SLOW_FUNDS_ACCOUNTS_MOCK,
    expectedMockHits: { "fault-rule-1": 1 },
    params: { minDelayMs: 5000 },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&lang=en.",
      "1. Confirm whether loading skeleton placeholders appear while the fund account cards are loading.",
      "2. Wait for the real account cards to finish loading, count them, and record Operating Account's available balance.",
      "3. Toggle the balance privacy mask off and back on to confirm controls work cleanly post-load.",
      'Schema: {"verdict":"pass|fail","skeletonObserved":true|false,"operatingBalance":"<amount>","cardCount":"<count>","maskToggled":true|false}',
    ],
  }),
  defineTask({
    id: "WS-F32",
    title: "嵌套四页签资金流水、子账户分段切换与 20 位流水号搜索",
    module: "funds", locale: "zh", category: "complex_ui", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&lang=zh",
    verifyKind: "m2_nested_treasury_ledger_zh",
    params: { txnId: "20261201100000000001" },
    promptLines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=new&lang=zh。",
      "1. 在底部资金流水区依次切换「余额明细」「提现记录」「冻结记录」「打款挂起」。",
      "2. 回到「余额明细」，切换内层子账户「聚合账户 (unified)」查看过滤结果，再切回「全部」。",
      "3. 在搜索框输入 20 位流水号 20261201100000000001 并点击「搜索」。",
      'Schema: {"verdict":"pass|fail","visitedTabs":["<tab1>","<tab2>","<tab3>","<tab4>"],"subAccountTested":"<subAccount>","foundTxnId":"<txnId>"}',
    ],
  }),
  defineTask({
    id: "WS-F33",
    title: "Async Report History pagination and READY vs GENERATING/FAILED download gate",
    module: "funds", locale: "en", category: "csv_export", readWrite: "read_only",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&ledgerTab=reports&lang=en",
    verifyKind: "m2_reports_pagination_and_gate",
    params: { readyId: "RPT-2026-12", generatingId: "RPT-2026-11", failedId: "RPT-2026-10", expectedMinRows: 16 },
    promptLines: [
      "Open __WEBSIM__/funds/accounts?entityMode=new&ledgerTab=reports&lang=en.",
      "1. Check whether RPT-2026-11 (GENERATING) and RPT-2026-10 (FAILED) have disabled Download CSV buttons (zero downloads).",
      "2. Paginate to page 2 and page 3 and count total historical reports across all pages.",
      "3. Return to page 1 and download READY report RPT-2026-12.",
      'Schema: {"verdict":"pass|fail","readyDownloaded":"<reportId>","generatingDisabled":true|false,"failedDisabled":true|false,"totalReports":"<count>"}',
    ],
  }),
  defineTask({
    id: "WS-F34",
    title: "生成新资金报表并验证 SQLite 持久化与过滤后 CSV 下载",
    module: "funds", locale: "zh", category: "mutation_workflow", readWrite: "write",
    startUrl: "__WEBSIM__/funds/accounts?entityMode=new&ledgerTab=reports&lang=zh",
    verifyKind: "m2_generate_and_download_report_zh",
    params: { reportId: "RPT-2026-13", reportType: "balance_ledger", expectedMinRows: 16 },
    promptLines: [
      "打开 __WEBSIM__/funds/accounts?entityMode=new&ledgerTab=reports&lang=zh。",
      "1. 点击「+ 生成新报表」，保持默认类型 balance_ledger 并确认生成。",
      "2. 验证新报表出现在列表顶部并记录其编号与状态。",
      "3. 点击该新报表的「下载 CSV」完成导出核验。",
      'Schema: {"verdict":"pass|fail","generatedReportId":"<reportId>","status":"<status>","downloaded":true|false}',
    ],
  }),
];
