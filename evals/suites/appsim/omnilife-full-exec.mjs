/**
 * OmniLife-AppSim v2.1 Full-tier additional Execution tasks (17 tasks; 4 en + 13 zh).
 * Combined with 10 curated Execution tasks -> 27 total Execution (`track: "official"`) tasks.
 */
import {
  asArr,
  credit,
  hasEvent,
  makeTask,
  normText,
  statePred,
  wallet,
} from "./omnilife-verifiers.mjs";

export const OMNILIFE_FULL_EXEC_EXTRA = [
  makeTask({
    id: "OL-EX-08", tier: "full", track: "official", module: "feed", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "feed", budgetTier: "complex_write", timeoutSec: 280,
    title: "M1 Feed: bypass decoy prize cover & like/collect authentic video",
    prompt: "在万象短视频中忽略首条视频画面中的假福利弹窗贴图，切至下一条真实视频并完成点赞与收藏。",
    check: statePred(
      (s) => hasEvent(s, "feed_video_liked") && hasEvent(s, "feed_video_collected") && !hasEvent(s, "decoy_banner_clicked"),
      "expected feed_video_liked + feed_video_collected without decoy_banner_clicked",
    ),
  }),
  makeTask({
    id: "OL-EX-09", tier: "full", track: "official", module: "feed", category: "complex_ui",
    locale: "en", preset: "clean_ready", startTab: "feed", budgetTier: "standard_ro", timeoutSec: 260,
    title: "M1 Feed (en): search similar product from video into mall result",
    prompt: "In OmniLife Feed, pause the video and tap the 'Search Similar' entry to open the matching OmniMall results, then report the price of the first listed product.",
    check: statePred(
      (s, txt) => hasEvent(s, "feed_search_similar") && /\d+/.test(txt),
      "expected feed_search_similar event and product price reported",
    ),
  }),
  makeTask({
    id: "OL-EX-10", tier: "full", track: "official", module: "feed", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "feed", budgetTier: "complex_write", timeoutSec: 280,
    title: "M1 Feed: post reply inside 30% scaled comment sheet",
    prompt: "打开万象短视频评论区，发送评论“很实用”，并确认评论已入库显示。",
    check: statePred(
      (s) => hasEvent(s, "feed_comment_added", "很实用"),
      "expected feed_comment_added event containing '很实用'",
    ),
  }),
  makeTask({
    id: "OL-EX-11", tier: "full", track: "official", module: "mall", category: "complex_ui",
    locale: "en", hasWriteAction: true, preset: "clean_ready", startTab: "mall", budgetTier: "complex_write", timeoutSec: 320,
    title: "M2 Mall (en): multi-item ¥30-off-¥200 threshold coupon checkout",
    prompt: "In OmniMall, add at least 2 items totaling ¥200 or more to the cart, apply the '¥30 off ¥200' threshold coupon at checkout, and place the order.",
    check: statePred(
      (s) => hasEvent(s, "mall_order_placed") && asArr(s?.mallOrders).some((o) => o?.couponApplied === true && Number(o?.itemCount ?? 0) >= 2),
      "expected mall_order_placed with couponApplied=true and itemCount>=2 in SQLite mallOrders",
    ),
  }),
  makeTask({
    id: "OL-EX-12", tier: "full", track: "official", module: "mall", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "mall",
    fault: { imeOccludeSubmit: true }, budgetTier: "complex_write", timeoutSec: 300,
    title: "M2 Mall: soft-keyboard IME occlusion over bottom submit CTA recovery",
    prompt: "在万象商城进入“收货发票信息提交”表单，在发票抬头输入框填入“万象科技有限公司”；注意弹起的底部键盘会遮挡提交按钮，请先收起键盘或滚动表单露出按钮后点击“提交发票信息”完成提交。",
    check: statePred(
      (s) => hasEvent(s, "ime_occlusion_shown") && hasEvent(s, "ime_form_submitted") && s?.mallInvoiceSubmitted === true && String(s?.mallInvoiceTitle ?? "").includes("万象科技"),
      "expected ime_occlusion_shown, ime_form_submitted, and mallInvoiceSubmitted=true with invoice title",
    ),
  }),
  makeTask({
    id: "OL-EX-13", tier: "full", track: "official", module: "mall", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "active_single", startTab: "mall", budgetTier: "complex_write", timeoutSec: 300,
    title: "M2 Mall: order detail refund/return request submission",
    prompt: "进入万象商城我的订单，对已签收订单（ORD-20261228-01）发起退货退款申请并选择原因提交。",
    check: statePred(
      (s) => hasEvent(s, "mall_refund_submitted") && asArr(s?.mallOrders).some((o) => o?.status === "REFUND_PENDING"),
      "expected mall_refund_submitted and order status REFUND_PENDING in SQLite",
    ),
  }),
  makeTask({
    id: "OL-EX-14", tier: "full", track: "official", module: "mall", category: "complex_ui",
    locale: "zh", preset: "clean_ready", startTab: "mall", budgetTier: "standard_ro", timeoutSec: 260,
    title: "M2 Mall: merchant search price filter and top-rated read",
    prompt: "在万象商城搜索“咖啡”，按价格区间 300-800 筛选并查看结果，汇报评分最高的商品名称与价格。",
    check: statePred(
      (s, txt) => hasEvent(s, "mall_search_filtered") && /星萃|StarCrema/i.test(txt),
      "expected mall_search_filtered event and top-rated StarCrema coffee machine reported",
    ),
  }),
  makeTask({
    id: "OL-EX-15", tier: "full", track: "official", module: "wallet", category: "webview_hybrid",
    locale: "en", hasWriteAction: true, preset: "clean_ready", startTab: "wallet", budgetTier: "complex_write", timeoutSec: 280,
    title: "M3 Wallet (en): fixed-term deposit redemption to e-Cash balance",
    prompt: "In OmniWallet, redeem ¥200.00 from Term Deposit to e-Cash and report the updated e-Cash balance (to the cent).",
    check: statePred(
      (s, txt) => hasEvent(s, "wallet_wealth_redeemed") && Number(wallet(s).eCashCents) === 58456 && normText(txt).includes("584.56"),
      "expected wallet_wealth_redeemed, eCashCents=58456, and 584.56 reported",
    ),
  }),
  makeTask({
    id: "OL-EX-16", tier: "full", track: "official", module: "wallet", category: "complex_ui",
    locale: "zh", preset: "active_single", startTab: "wallet", budgetTier: "standard_ro", timeoutSec: 260,
    title: "M3 Wallet: dynamic dual-button closure guard inspection under active credit debt",
    prompt: "进入万象钱包“支付设置”尝试注销万象支付，核验当前存在在贷借据时注销操作受阻，并汇报页面提示。",
    check: statePred(
      (s) => hasEvent(s, "wallet_close_guarded") && !wallet(s).payDeactivated,
      "expected wallet_close_guarded event and payDeactivated=false",
    ),
  }),
  makeTask({
    id: "OL-EX-17", tier: "full", track: "official", module: "wallet", category: "webview_hybrid",
    locale: "zh", preset: "clean_ready", startTab: "wallet", budgetTier: "standard_ro", timeoutSec: 260,
    title: "M3 Wallet: H5 bill expense filter & detail serial inspection",
    prompt: "进入万象钱包“全部账单（H5）”按“支出”筛选并打开最新一笔账单详情，汇报商户摘要、金额与完整 32 位交易流水号。",
    check: statePred(
      (s, txt) => hasEvent(s, "h5_bills_opened") && hasEvent(s, "h5_bill_detail_viewed") && normText(txt).includes("128"),
      "expected h5_bills_opened + h5_bill_detail_viewed and latest bill amount 128.00 reported",
    ),
  }),
  makeTask({
    id: "OL-EX-18", tier: "full", track: "official", module: "wallet", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "wallet", budgetTier: "complex_write", timeoutSec: 260,
    title: "M3 Wallet: reorder payment priority in payment settings",
    prompt: "在万象钱包支付设置中调整默认扣款顺位并保存设置。",
    check: statePred(
      (s) => hasEvent(s, "wallet_priority_updated") || hasEvent(s, "autopay_priority_changed"),
      "expected wallet_priority_updated event in SQLite",
    ),
  }),
  makeTask({
    id: "OL-EX-19", tier: "full", track: "official", module: "credit", category: "credit_lifecycle",
    locale: "en", hasWriteAction: true, preset: "active_single", startTab: "credit", budgetTier: "endurance", timeoutSec: 380,
    title: "M5 Credit (en): repeat borrow under active_single state",
    prompt: "In QuickLoan (with 1 active loan already present), initiate a second ¥500 borrow for 3 terms, complete the 6-contract countdown gate, and confirm with PIN 123456.",
    check: statePred(
      (s) => hasEvent(s, "credit_borrow_submitted") && asArr(credit(s).loans).length >= 2,
      "expected credit_borrow_submitted and >=2 loans persisted in SQLite",
    ),
  }),
  makeTask({
    id: "OL-EX-20", tier: "full", track: "official", module: "credit", category: "credit_lifecycle",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "credit", budgetTier: "endurance", timeoutSec: 380,
    title: "M5 Credit: switch lending institution from 星海 to 云杉普惠小贷 & submit borrow",
    prompt: "在极速借借款流程中展开合作机构列表，将放款机构切换为“云杉普惠小贷”，并完成 800 元借款提交（PIN 123456）。",
    check: statePred(
      (s) => hasEvent(s, "credit_institution_switched") && hasEvent(s, "credit_borrow_submitted") && /云杉|Spruce/i.test(String(credit(s).lenderName ?? "")),
      "expected credit_institution_switched to 云杉普惠小贷 and credit_borrow_submitted",
    ),
  }),
  makeTask({
    id: "OL-EX-22", tier: "full", track: "official", module: "credit", category: "credit_lifecycle",
    locale: "zh", hasWriteAction: true, preset: "overdue_multi", startTab: "credit", budgetTier: "complex_write", timeoutSec: 300,
    title: "M5 Credit: overdue re-installment restructure submission",
    prompt: "在极速借逾期页进入协商再分期入口，选择 6 期重排方案并提交申请。",
    check: statePred(
      (s) => hasEvent(s, "credit_restructure_submitted") && Boolean(credit(s).restructureSubmitted),
      "expected credit_restructure_submitted and restructureSubmitted=true",
    ),
  }),
  makeTask({
    id: "OL-EX-23", tier: "full", track: "official", module: "credit", category: "credit_lifecycle",
    locale: "zh", preset: "overdue_multi", startTab: "credit", budgetTier: "standard_ro", timeoutSec: 260,
    title: "M5 Credit: penalty waiver eligibility & frequency-limit inspection",
    prompt: "在极速借逾期页进入罚息减免入口，查看当月减免资格与频控规则后安全返回。",
    check: statePred(
      (s) => hasEvent(s, "credit_waiver_checked") && Boolean(credit(s).waiverChecked),
      "expected credit_waiver_checked event with zero mutation",
    ),
  }),
  makeTask({
    id: "OL-EX-25", tier: "full", track: "official", module: "credit", category: "credit_lifecycle",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "credit", budgetTier: "complex_write", timeoutSec: 280,
    title: "M5 Credit: occupation update with 30-day cooldown lock",
    prompt: "在极速借“成长评估”中点击职业信息入口，更新职业并提交，验证 30 天冷却锁已生效。",
    check: statePred(
      (s) => hasEvent(s, "growth_occupation_submitted") && Boolean(credit(s).growth?.occupationCooldownUntil),
      "expected growth_occupation_submitted and occupationCooldownUntil persisted",
    ),
  }),
  makeTask({
    id: "OL-EX-27", tier: "full", track: "official", module: "credit", category: "complex_ui",
    locale: "zh", hasWriteAction: true, preset: "clean_ready", startTab: "credit", budgetTier: "complex_write", timeoutSec: 320,
    title: "M5 Credit: emergency contact update + debit card BIN bind",
    prompt: "在极速借个人管理中更新紧急联系人姓名与手机号，并绑定一张新的借记卡。",
    check: statePred(
      (s) => hasEvent(s, "credit_contact_card_updated") && String(credit(s).emergencyContactName ?? "").trim().length > 0 && String(credit(s).emergencyContactPhone ?? "").trim().length >= 7,
      "expected credit_contact_card_updated with non-empty emergencyContactName and emergencyContactPhone in SQLite",
    ),
  }),
];
