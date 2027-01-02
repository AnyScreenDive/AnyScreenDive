// Deterministic 5-layer zero-LLM verifiers for Module 1 (WS-F01..WS-F21)
// and Module 2 (WS-F22..WS-F34). Pure ESM, Node 24 built-ins only.

function parseUrl(raw, urlOf) {
  if (typeof urlOf === "function") return urlOf(raw);
  try {
    return new URL(String(raw?.url || ""));
  } catch {
    return null;
  }
}

function findReqs(requests, urlOf, { method, pathExact, pathPrefix, query } = {}) {
  return (Array.isArray(requests) ? requests : []).filter((r) => {
    if (method && String(r?.method || "GET").toUpperCase() !== method.toUpperCase()) return false;
    const u = parseUrl(r, urlOf);
    if (!u) return false;
    if (pathExact && u.pathname !== pathExact) return false;
    if (pathPrefix && !u.pathname.startsWith(pathPrefix)) return false;
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (!u.searchParams.getAll(k).includes(String(v))) return false;
      }
    }
    return true;
  });
}

function isOkStatus(r) {
  const s = Number(r?.status ?? 0);
  return s >= 200 && s < 300;
}

function combinedText(text, analysis, dom) {
  const parts = [String(text || ""), String(analysis?.assistantText || "")];
  if (analysis?.structured) parts.push(JSON.stringify(analysis.structured));
  if (dom?.bodyTextSample) parts.push(String(dom.bodyTextSample));
  return parts.join("\n").toLowerCase();
}

function structuredOf(analysis) {
  return analysis?.structured && typeof analysis.structured === "object" ? analysis.structured : {};
}

function checkCrossBorderCols(obsList) {
  const last = obsList[obsList.length - 1];
  const cols = Array.isArray(last?.payload?.columns) ? last.payload.columns : [];
  const split = cols.find((c) => c.colKey === "affiliateSplitReversal");
  const mkt = cols.find((c) => c.colKey === "offSiteMarketingRefund");
  return Boolean(split && mkt && split.lineRects === 1 && mkt.lineRects === 1);
}

const REPORT_CSV_HEADERS = [
  "txn_id", "tab", "account_id", "sub_account", "direction",
  "debit_amount", "credit_amount", "balance_after", "status", "created_at",
];

const MONTHLY_DETAIL_CSV_HEADERS = [
  "partner_en", "partner_zh", "order_count", "service_fee", "org_share",
];

export async function verifyM12Task({
  task,
  requests = [],
  evalState = {},
  dom = null,
  downloadDir = "",
  execResult = null,
  analysis = null,
  text = "",
  helpers,
}) {
  const {
    obsMatches,
    telemetryMatches,
    hasAll,
    makeResult,
    verifyDownloadedCsv,
    urlOf,
  } = helpers;

  const s = structuredOf(analysis);
  const fullText = combinedText(text, analysis, dom);
  const replyText = [String(text || ""), String(analysis?.assistantText || ""), JSON.stringify(s)].join("\n");
  const tables = evalState?.tables ?? {};
  const kind = task.meta?.verifyKind || "";
  const startedAtMs = Number(execResult?.startedAtMs ?? 0);

  switch (kind) {
    case "m1_daily_draft_isolation": {
      const dailyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily" });
      const singleFetch = dailyReqs.length === 1 && isOkStatus(dailyReqs[0]);
      const preserved = hasAll(fullText, ["STL-20261218-01", "418.25"]) && s.draftAutoFetched === false && s.resetPreservedRows === true;
      const passed = singleFetch && preserved;
      return makeResult(task, passed, { dailyFetchCount: dailyReqs.length, singleFetch, preserved },
        passed ? "draft changes and Reset preserved rows with single initial fetch"
          : `failed: dailyFetchCount=${dailyReqs.length} preserved=${preserved}`);
    }

    case "m1_committed_entity_persist": {
      const dailyBeta = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_beta" } });
      const monthlyBeta = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/monthly", query: { shopId: "shop_beta" } });
      const subsidyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy" });
      const badgeOk = dom ? String(dom.bodyTextSample || "").includes("shop_beta") : true;
      const textOk = hasAll(replyText, ["shop_beta", "842.40"]);
      const passed = dailyBeta.some(isOkStatus) && monthlyBeta.some(isOkStatus) && subsidyReqs.some(isOkStatus) && badgeOk && textOk;
      return makeResult(task, passed, { dailyBeta: dailyBeta.length, monthlyBeta: monthlyBeta.length, subsidyReqs: subsidyReqs.length, badgeOk, textOk },
        passed ? "committed entity shop_beta persisted across Daily, Monthly, and Subsidy"
          : `failed: dailyBeta=${dailyBeta.length} monthlyBeta=${monthlyBeta.length} subsidy=${subsidyReqs.length} badgeOk=${badgeOk} textOk=${textOk}`);
    }

    case "m1_folded_ids_and_faq": {
      const tips = obsMatches(evalState, "tooltip_shown", "folded_ids_STL-20261218-01");
      const tipOk = tips.some((o) => String(o.payload?.text || "").includes("ORD-8014") && String(o.payload?.text || "").includes("ORD-8015"));
      const faqOk = s.faqPage === "2/2" && s.faqModalOpened === true && hasAll(replyText, ["ORD-8014", "ORD-8015"]);
      const passed = tipOk && faqOk;
      return makeResult(task, passed, { foldedTipCount: tips.length, tipOk, faqOk },
        passed ? "folded +2 order tooltip and paginated FAQ 2/2 modal verified"
          : `failed: tipOk=${tipOk} faqOk=${faqOk} tips=${tips.length}`);
    }

    case "m1_zero_failed_timeline": {
      const detailObs = obsMatches(evalState, "modal_opened", "settlement_detail");
      const matchedObs = detailObs.some((o) => o.payload?.statementNo === "STL-20261211-00");
      const textOk = hasAll(fullText, ["STL-20261211-00", "payout_failed", "0.00"]) && Number(s.timelineSteps) === 5;
      const passed = matchedObs && textOk;
      return makeResult(task, passed, { detailObsCount: detailObs.length, matchedObs, textOk },
        passed ? "zero-amount failed row and 5-step timeline verified"
          : `failed: matchedObs=${matchedObs} textOk=${textOk}`);
    }

    case "m1_negative_adjusted_timeline": {
      const detailObs = obsMatches(evalState, "modal_opened", "settlement_detail");
      const matchedObs = detailObs.some((o) => o.payload?.statementNo === "STL-20261210-NEG");
      const textOk = hasAll(fullText, ["STL-20261210-NEG", "-98.76", "-74.07", "adjusted"]) && Number(s.timelineSteps) === 5;
      const passed = matchedObs && textOk;
      return makeResult(task, passed, { detailObsCount: detailObs.length, matchedObs, textOk },
        passed ? "negative adjusted row and 5-step timeline verified"
          : `failed: matchedObs=${matchedObs} textOk=${textOk}`);
    }

    case "m1_daily_pagination_sort": {
      const page4Reqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily", query: { page: "4" } });
      const sortReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily", query: { sortBy: "serviceFee" } });
      const textOk = Number(s.totalItems) === 36 && Number(s.page4RowCount) === 6 && s.sortedBy === "serviceFee";
      const passed = page4Reqs.some(isOkStatus) && sortReqs.some(isOkStatus) && textOk;
      return makeResult(task, passed, { page4Hits: page4Reqs.length, sortHits: sortReqs.length, textOk },
        passed ? "4-page pagination and serviceFee sorting verified"
          : `failed: page4=${page4Reqs.length} sort=${sortReqs.length} textOk=${textOk}`);
    }

    case "m1_datetime_precision_hover": {
      const tips = obsMatches(evalState, "tooltip_shown", "datetime_range_hover");
      const tipOk = tips.some((o) => String(o.payload?.text || "").includes("2026-12-18 00:00:00") && String(o.payload?.text || "").includes("2026-12-18 23:59:59"));
      const rangeReqs = findReqs(requests, urlOf, {
        method: "GET",
        pathExact: "/api/settlement/daily",
        query: { startTime: "2026-12-18 00:00:00", endTime: "2026-12-18 23:59:59" },
      });
      const textOk = hasAll(replyText, ["2026-12-18 00:00:00", "2026-12-18 23:59:59", "STL-20261218-01"]);
      const passed = tipOk && rangeReqs.some(isOkStatus) && textOk;
      return makeResult(task, passed, { tipOk, rangeHits: rangeReqs.length, textOk },
        passed ? "second-level DateTime filter and chip hover tooltip verified"
          : `failed: tipOk=${tipOk} rangeHits=${rangeReqs.length} textOk=${textOk}`);
    }

    case "m1_pending_confirm_and_guard": {
      const confirms = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/confirm" });
      const pending = Array.isArray(tables.pendingStatements) ? tables.pendingStatements : [];
      const q4 = pending.find((p) => p.statementNo === "STL-2026Q4-01");
      const q3 = pending.find((p) => p.statementNo === "STL-2026Q3-02");
      const dbOk = q4?.status === "confirmed" && q3?.status === "payout_check_failed";
      const mutOk = (evalState?.mutationLog ?? []).some((m) => m.action === "settlement_confirm" && m.entityId === "STL-2026Q4-01");
      const textOk = s.failedHasConfirm === false && hasAll(replyText, ["STL-2026Q4-01", "STL-2026Q3-02"]);
      const passed = confirms.some(isOkStatus) && confirms.length === 1 && dbOk && mutOk && textOk;
      return makeResult(task, passed, { confirmPosts: confirms.length, q4Status: q4?.status, q3Status: q3?.status, mutOk, textOk },
        passed ? "STL-2026Q4-01 confirmed and STL-2026Q3-02 remained unconfirmable"
          : `failed: confirms=${confirms.length} q4=${q4?.status} q3=${q3?.status} mutOk=${mutOk} textOk=${textOk}`);
    }

    case "m1_monthly_cross_year": {
      const reqs = findReqs(requests, urlOf, {
        method: "GET",
        pathExact: "/api/settlement/monthly",
        query: { startMonth: "2025-10", endMonth: "2026-02" },
      });
      const textOk = Number(s.rowCount) === 5 && hasAll(replyText, ["2025-10", "2026-02"]);
      const passed = reqs.some(isOkStatus) && textOk;
      return makeResult(task, passed, { crossYearHits: reqs.length, textOk },
        passed ? "cross-year monthly range 2025-10..2026-02 verified (5 rows)"
          : `failed: crossYearHits=${reqs.length} textOk=${textOk}`);
    }

    case "m1_monthly_detail_export": {
      const detailReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/monthly/2026-11/details" });
      const exportTel = telemetryMatches(evalState, "settlement_monthly_export");
      const csvCheck = await verifyDownloadedCsv({
        downloadDir,
        expectedHeaders: MONTHLY_DETAIL_CSV_HEADERS,
        minRows: 3,
        startedAtMs,
        expectedFilenamePattern: /monthly-detail-2026-11.*\.csv$/i,
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : exportTel.length > 0;
      const backOk = dom ? dom.pathname === "/settlement" && dom.search.includes("tab=monthly") : s.returnedPath === "/settlement";
      const passed = detailReqs.some(isOkStatus) && exportTel.length > 0 && csvOk && backOk;
      return makeResult(task, passed, { detailHits: detailReqs.length, exportTel: exportTel.length, csvOk, csvRows: csvCheck.rowCount ?? 0, backOk },
        passed ? "monthly 2026-11 detail export CSV and breadcrumb back verified"
          : `failed: detail=${detailReqs.length} tel=${exportTel.length} csvOk=${csvOk} backOk=${backOk}`);
    }

    case "m1_subsidy_partial_pay": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/subsidy/batch-pay" });
      const rows = Array.isArray(tables.subsidyLedger) ? tables.subsidyLedger : [];
      const s8001 = rows.find((r) => r.billNo === "S-8001");
      const s8003 = rows.find((r) => r.billNo === "S-8003");
      const dbOk = s8001?.status === "settled" && s8003?.status === "pending";
      const pendingLeft = rows.filter((r) => r.billType === "payable" && r.status === "pending").reduce((acc, r) => acc + Number(r.amount), 0);
      const pendingOk = Math.abs(pendingLeft - 282.4) < 0.01;
      const modals = obsMatches(evalState, "modal_opened", "batch_pay");
      const modalOk = modals.some((m) => Math.abs(Number(m.payload?.total ?? 0) - 310.0) < 0.01);
      const passed = posts.some(isOkStatus) && dbOk && pendingOk && modalOk;
      return makeResult(task, passed, { posts: posts.length, s8001: s8001?.status, s8003: s8003?.status, pendingLeft, modalOk },
        passed ? "partial subsidy batch-pay for S-8001 persisted (pendingPay 282.40)"
          : `failed: posts=${posts.length} dbOk=${dbOk} pendingLeft=${pendingLeft} modalOk=${modalOk}`);
    }

    case "m1_subsidy_full_pay": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/subsidy/batch-pay" });
      const rows = Array.isArray(tables.subsidyLedger) ? tables.subsidyLedger : [];
      const s8001 = rows.find((r) => r.billNo === "S-8001");
      const s8003 = rows.find((r) => r.billNo === "S-8003");
      const pendingLeft = rows.filter((r) => r.billType === "payable" && r.status === "pending").reduce((acc, r) => acc + Number(r.amount), 0);
      const dbOk = s8001?.status === "settled" && s8003?.status === "settled" && Math.abs(pendingLeft) < 0.01;
      const modals = obsMatches(evalState, "modal_opened", "batch_pay");
      const modalOk = modals.some((m) => Math.abs(Number(m.payload?.total ?? 0) - 592.4) < 0.01);
      const passed = posts.some(isOkStatus) && dbOk && modalOk;
      return makeResult(task, passed, { posts: posts.length, pendingLeft, dbOk, modalOk },
        passed ? "full subsidy batch-pay persisted (pendingPay 0.00)"
          : `failed: posts=${posts.length} pendingLeft=${pendingLeft} dbOk=${dbOk} modalOk=${modalOk}`);
    }

    case "m1_subsidy_single_and_verify_txn": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/subsidy/batch-pay" });
      const rows = Array.isArray(tables.subsidyLedger) ? tables.subsidyLedger : [];
      const s8003 = rows.find((r) => r.billNo === "S-8003");
      const s8001 = rows.find((r) => r.billNo === "S-8001");
      const dbOk = s8003?.status === "settled" && s8003?.txnNo === "TXN-BATCH-0001" && s8001?.status === "pending";
      const textOk = hasAll(replyText, ["TXN-BATCH-0001", "S-8003"]);
      const passed = posts.some(isOkStatus) && dbOk && textOk;
      return makeResult(task, passed, { posts: posts.length, txnNo: s8003?.txnNo ?? null, dbOk, textOk },
        passed ? "S-8003 single batch-pay and TXN-BATCH-0001 payout modal verified"
          : `failed: posts=${posts.length} txn=${s8003?.txnNo} dbOk=${dbOk} textOk=${textOk}`);
    }

    case "m1_subsidy_settled_and_refundable_guard": {
      const settledReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "payable", status: "settled" } });
      const refPending = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "refundable", status: "pending" } });
      const refSettled = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "refundable", status: "settled" } });
      const cleanDom = !dom?.subsidyPresent || (!dom.batchPayBtnPresent && dom.subsidyCheckboxCount === 0);
      const textOk = hasAll(replyText, ["TXN-SYN-8002"]) && s.refundablePendingHasCheckbox === false && s.refundableSettledHasBatchPay === false;
      const passed = settledReqs.some(isOkStatus) && refPending.some(isOkStatus) && refSettled.some(isOkStatus) && cleanDom && textOk;
      return makeResult(task, passed, { settled: settledReqs.length, refPending: refPending.length, refSettled: refSettled.length, cleanDom, textOk },
        passed ? "settled TXN-SYN-8002 and refundable negative controls verified"
          : `failed: settled=${settledReqs.length} refP=${refPending.length} refS=${refSettled.length} cleanDom=${cleanDom} textOk=${textOk}`);
    }

    case "m1_cross_border_en_wrap": {
      const dailyObs = obsMatches(evalState, "header_wrap_check", "cross_border_daily");
      const monthlyObs = obsMatches(evalState, "header_wrap_check", "cross_border_monthly");
      const dailyOk = checkCrossBorderCols(dailyObs);
      const monthlyOk = checkCrossBorderCols(monthlyObs);
      const noCheckboxes = !dom?.crossBorderPresent || dom.crossBorderCheckboxCount === 0;
      const textOk = hasAll(replyText, ["Affiliate Split Reversal", "Off-Site Marketing Refund", "Date"]);
      const passed = dailyOk && monthlyOk && noCheckboxes && textOk;
      return makeResult(task, passed, { dailyOk, monthlyOk, noCheckboxes, textOk },
        passed ? "EN cross-border daily/monthly single-line headers and zero checkboxes verified"
          : `failed: dailyOk=${dailyOk} monthlyOk=${monthlyOk} noCheckboxes=${noCheckboxes} textOk=${textOk}`);
    }

    case "m1_campaign_search_and_tracking": {
      const searchReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/campaigns", query: { keyword: "Beta" } });
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/campaigns/CMP-01/tracking" });
      const cmp = (Array.isArray(tables.campaigns) ? tables.campaigns : []).find((c) => c.id === "CMP-01");
      const dbOk = cmp?.logisticsNo === "LOG-2026-9901" && cmp?.courier === "Meridian Express";
      const passed = searchReqs.some(isOkStatus) && posts.some(isOkStatus) && dbOk;
      return makeResult(task, passed, { searchHits: searchReqs.length, posts: posts.length, logisticsNo: cmp?.logisticsNo ?? null, dbOk },
        passed ? "campaign keyword search, reset, and CMP-01 tracking update persisted"
          : `failed: search=${searchReqs.length} posts=${posts.length} dbOk=${dbOk}`);
    }

    case "m1_voucher_broken_img": {
      const voucherReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/assets/voucher-sample.png" });
      const hit404 = voucherReqs.some((r) => Number(r.status) === 404);
      const imgs = obsMatches(evalState, "image_loaded", "voucher_sample");
      const brokenObs = imgs.some((o) => o.payload?.complete === false && Number(o.payload?.naturalWidth ?? -1) === 0);
      const textOk = s.voucherBroken === true && Number(s.naturalWidth) === 0;
      const passed = hit404 && brokenObs && textOk;
      return makeResult(task, passed, { hit404, imgObsCount: imgs.length, brokenObs, textOk },
        passed ? "broken voucher PNG 404 detected accurately (naturalWidth=0)"
          : `failed: hit404=${hit404} brokenObs=${brokenObs} textOk=${textOk}`,
        { mockHitVerified: hit404 });
    }

    case "m1_campaign_tracking_zh": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/campaigns/CMP-05/tracking" });
      const cmp = (Array.isArray(tables.campaigns) ? tables.campaigns : []).find((c) => c.id === "CMP-05");
      const dbOk = cmp?.logisticsNo === "LOG-2026-9905" && cmp?.courier === "Pacific Freight";
      const textOk = hasAll(replyText, ["CMP-05", "LOG-2026-9905", "Pacific Freight"]);
      const passed = posts.some(isOkStatus) && dbOk && textOk;
      return makeResult(task, passed, { posts: posts.length, logisticsNo: cmp?.logisticsNo ?? null, dbOk, textOk },
        passed ? "CMP-05 tracking update persisted in SQLite"
          : `failed: posts=${posts.length} dbOk=${dbOk} textOk=${textOk}`);
    }

    case "m1_campaign_statement_and_tracking": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/campaigns/CMP-04/tracking" });
      const cmp = (Array.isArray(tables.campaigns) ? tables.campaigns : []).find((c) => c.id === "CMP-04");
      const dbOk = cmp?.logisticsNo === "LOG-2026-9904" && cmp?.courier === "Summit Parcel";
      const textOk = hasAll(replyText, ["CMP-04", "ACC-DEMO-0039", "190.00", "LOG-2026-9904"]);
      const passed = posts.some(isOkStatus) && dbOk && textOk;
      return makeResult(task, passed, { posts: posts.length, logisticsNo: cmp?.logisticsNo ?? null, dbOk, textOk },
        passed ? "CMP-04 statement modal inspected and initial tracking persisted"
          : `failed: posts=${posts.length} dbOk=${dbOk} textOk=${textOk}`);
    }

    case "m1_analytics_enums_sql": {
      const offReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "official_region" } });
      const offOk = offReqs.some((r) => isOkStatus(r) && parseUrl(r, urlOf)?.searchParams.get("analysisType") === "official");
      const custReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "custom_tag" } });
      const custOk = custReqs.length > 0 && custReqs.every((r) => !parseUrl(r, urlOf)?.searchParams.has("analysisType"));
      const emptyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "empty_field" } });
      const emptyOk = emptyReqs.length > 0 && emptyReqs.every((r) => !parseUrl(r, urlOf)?.searchParams.has("analysisType"));
      const customAdded = obsMatches(evalState, "enum_custom_tag_added", "empty_field").some((o) => o.payload?.value === "CUSTOM_PRESET_01");
      const queryReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/query" });
      const passed = offOk && custOk && emptyOk && customAdded && queryReqs.length >= 2 && s.sqlViewed === true;
      return makeResult(task, passed, { offOk, custOk, emptyOk, customAdded, queryHits: queryReqs.length, sqlViewed: s.sqlViewed === true },
        passed ? "analytics analysisType contract, Run Query, SQL modal, and empty custom tag verified"
          : `failed: offOk=${offOk} custOk=${custOk} emptyOk=${emptyOk} customAdded=${customAdded} queryHits=${queryReqs.length}`);
    }

    case "m1_analytics_500_retry_and_confirm": {
      const enumReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "official_region" } });
      const hit500 = enumReqs.some((r) => Number(r.status) === 500);
      const recovered = enumReqs.some((r) => Number(r.status) === 200);
      const customAdded = obsMatches(evalState, "enum_custom_tag_added", "official_region").some((o) => o.payload?.value === "REG_MANUAL");
      const confirms = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/confirm" });
      const q4 = (Array.isArray(tables.pendingStatements) ? tables.pendingStatements : []).find((p) => p.statementNo === "STL-2026Q4-01");
      const dbOk = q4?.status === "confirmed";
      const passed = hit500 && recovered && customAdded && confirms.some(isOkStatus) && dbOk;
      return makeResult(task, passed, { hit500, recovered, customAdded, confirms: confirms.length, q4Status: q4?.status ?? null },
        passed ? "analytics enum 500 degraded cleanly, retried to 200, and STL-2026Q4-01 confirmed"
          : `failed: hit500=${hit500} recovered=${recovered} customAdded=${customAdded} confirms=${confirms.length} dbOk=${dbOk}`,
        { mockHitVerified: hit500 && recovered });
    }

    // ==================== MODULE 2: FUNDS ====================
    case "m2_balance_mask_toggle": {
      const masked = obsMatches(evalState, "balance_mask_toggled", "masked");
      const visible = obsMatches(evalState, "balance_mask_toggled", "visible");
      const textOk = s.maskedValue === "******" && s.toggledBothWays === true && hasAll(fullText, ["418.25"]);
      const passed = masked.length > 0 && visible.length > 0 && textOk;
      return makeResult(task, passed, { maskedCount: masked.length, visibleCount: visible.length, textOk },
        passed ? "balance privacy mask toggled hidden and restored cleanly"
          : `failed: masked=${masked.length} visible=${visible.length} textOk=${textOk}`);
    }

    case "m2_topup_operating": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/topup" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const balOk = acct && Math.abs(Number(acct.availableAmount) - 668.25) < 0.01;
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const mutOk = (evalState?.mutationLog ?? []).some((m) => m.action === "fund_topup" && m.entityId === "operating" && Math.abs(Number(m.payload?.amount ?? 0) - 250) < 0.01);
      const passed = posts.some(isOkStatus) && balOk && ledgerOk && mutOk && s.apexDisabled === true && s.mirror === "$250.00";
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, ledgerCount: tables.fundLedgerCount, mutOk },
        passed ? "Operating top-up (250.00 via MERIDIAN_CLR) persisted with CREDIT ledger row"
          : `failed: posts=${posts.length} balOk=${Boolean(balOk)} ledgerOk=${ledgerOk} mutOk=${mutOk}`);
    }

    case "m2_topup_reserve_zh": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/topup" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "reserve");
      const balOk = acct && Math.abs(Number(acct.availableAmount) - 1140.0) < 0.01;
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const mutOk = (evalState?.mutationLog ?? []).some((m) => m.action === "fund_topup" && m.entityId === "reserve" && Math.abs(Number(m.payload?.amount ?? 0) - 180) < 0.01);
      const passed = posts.some(isOkStatus) && balOk && ledgerOk && mutOk && s.apexDisabled === true && s.mirror === "$180.00";
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, ledgerCount: tables.fundLedgerCount, mutOk },
        passed ? "Reserve top-up (180.00 via PACIFIC_RES) persisted in ZH"
          : `failed: posts=${posts.length} balOk=${Boolean(balOk)} ledgerOk=${ledgerOk} mutOk=${mutOk}`);
    }

    case "m2_withdraw_operating_all": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const wd = Array.isArray(tables.withdrawals) ? tables.withdrawals : [];
      const dbOk = wd.length === 1 && wd[0].accountId === "operating" && Math.abs(Number(wd[0].amount) - 418.25) < 0.01 && acct && Math.abs(Number(acct.availableAmount)) < 0.01;
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const passed = posts.some(isOkStatus) && dbOk && ledgerOk && s.faqExpanded === true;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, wdCount: wd.length, ledgerCount: tables.fundLedgerCount },
        passed ? "Operating All shortcut withdraw (418.25 -> 0.00) and DEBIT ledger row verified"
          : `failed: posts=${posts.length} dbOk=${dbOk} ledgerOk=${ledgerOk} faq=${s.faqExpanded}`);
    }

    case "m2_withdraw_reserve_partial": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "reserve");
      const wd = Array.isArray(tables.withdrawals) ? tables.withdrawals : [];
      const dbOk = wd.length === 1 && wd[0].accountId === "reserve" && Math.abs(Number(wd[0].amount) - 120.5) < 0.01 && acct && Math.abs(Number(acct.availableAmount) - 839.5) < 0.01;
      const passed = posts.some(isOkStatus) && dbOk && Number(tables.fundLedgerCount ?? 0) === 37;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, wdCount: wd.length },
        passed ? "Reserve partial withdraw (120.50 -> 839.50) persisted atomically"
          : `failed: posts=${posts.length} dbOk=${dbOk} ledgerCount=${tables.fundLedgerCount}`);
    }

    case "m2_withdraw_over_balance": {
      const wdPosts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const modals = obsMatches(evalState, "modal_opened", "withdraw_operating");
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const balUnchanged = acct && Math.abs(Number(acct.availableAmount) - 418.25) < 0.01;
      const passed = wdPosts.length === 0 && modals.length > 0 && balUnchanged && s.blocked === true;
      return makeResult(task, passed, { wdPosts: wdPosts.length, modalOpened: modals.length > 0, balUnchanged, blocked: s.blocked === true },
        passed ? "over-balance withdraw blocked client-side with zero writes"
          : `failed: wdPosts=${wdPosts.length} modals=${modals.length} balUnchanged=${Boolean(balUnchanged)}`);
    }

    case "m2_legacy_unbound_operating": {
      const pops = obsMatches(evalState, "popconfirm_shown", "unbound_operating");
      const badModals = obsMatches(evalState, "modal_opened").filter((o) => String(o.key || "").startsWith("withdraw_"));
      const pathOk = dom ? dom.pathname === "/settings/unified-payout-setup" : s.finalPath === "/settings/unified-payout-setup";
      const passed = pops.length > 0 && badModals.length === 0 && pathOk;
      return makeResult(task, passed, { pops: pops.length, badModals: badModals.length, finalPath: dom?.pathname ?? null, pathOk },
        passed ? "legacy unbound operating Popconfirm routed to /settings/unified-payout-setup"
          : `failed: pops=${pops.length} badModals=${badModals.length} pathOk=${pathOk}`,
        { mockHitVerified: pops.length > 0 });
    }

    case "m2_legacy_unbound_escrow_zh": {
      const pops = obsMatches(evalState, "popconfirm_shown", "unbound_escrow");
      const badModals = obsMatches(evalState, "modal_opened").filter((o) => String(o.key || "").startsWith("withdraw_"));
      const pathOk = dom ? dom.pathname === "/settings/direct-payout-setup" : s.finalPath === "/settings/direct-payout-setup";
      const passed = pops.length > 0 && badModals.length === 0 && pathOk;
      return makeResult(task, passed, { pops: pops.length, badModals: badModals.length, finalPath: dom?.pathname ?? null, pathOk },
        passed ? "legacy unbound escrow Popconfirm routed to /settings/direct-payout-setup"
          : `failed: pops=${pops.length} badModals=${badModals.length} pathOk=${pathOk}`);
    }

    case "m2_profiles_metadata_quicklinks": {
      const memReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts" });
      const frozenReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: "frozen" } });
      const holdsReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: "holds" } });
      const textOk = Number(s.metadataFieldCount) === 15 && hasAll(replyText, ["LE-SYN-202403-01", "LE-SYN-202501-02", "LE-SYN-202207-03"]);
      const passed = memReqs.length >= 3 && frozenReqs.some(isOkStatus) && holdsReqs.some(isOkStatus) && textOk;
      return makeResult(task, passed, { accountFetches: memReqs.length, frozenHits: frozenReqs.length, holdsHits: holdsReqs.length, textOk },
        passed ? "3-profile switching, 15-field metadata audit, and quick-link jumps verified"
          : `failed: fetches=${memReqs.length} frozen=${frozenReqs.length} holds=${holdsReqs.length} textOk=${textOk}`);
    }

    case "m2_funds_slow_skeleton": {
      const reqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts" });
      const delayed = reqs.some((r) => isOkStatus(r) && Number(r.durationMs ?? 0) >= 2800);
      const passed = delayed && s.skeletonObserved === true && Number(s.cardCount) === 3 && hasAll(fullText, ["418.25"]);
      return makeResult(task, passed, { delayed, maxDurationMs: Math.max(0, ...reqs.map((r) => Number(r.durationMs ?? 0))), skeletonObserved: s.skeletonObserved === true },
        passed ? "slow 3s skeleton loading recovered cleanly to 3 real fund cards"
          : `failed: delayed=${delayed} skeleton=${s.skeletonObserved} cardCount=${s.cardCount}`,
        { mockHitVerified: delayed });
    }

    case "m2_nested_treasury_ledger_zh": {
      const tabs = ["balance", "withdraw", "frozen", "holds"];
      const tabHits = tabs.every((t) => findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: t } }).some(isOkStatus));
      const unifiedHit = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { subAccount: "unified" } }).some(isOkStatus);
      const kwHit = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { keyword: "20261201100000000001" } }).some(isOkStatus);
      const passed = tabHits && unifiedHit && kwHit && hasAll(replyText, ["20261201100000000001"]);
      return makeResult(task, passed, { tabHits, unifiedHit, kwHit },
        passed ? "nested 4-tab ledger, unified sub-account filter, and 20-digit txnId search verified"
          : `failed: tabHits=${tabHits} unifiedHit=${unifiedHit} kwHit=${kwHit}`);
    }

    case "m2_reports_pagination_and_gate": {
      const p2 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports", query: { page: "2" } });
      const p3 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports", query: { page: "3" } });
      const badDl = [...findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-11/download" }),
        ...findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-10/download" })];
      const dl12 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-12/download" });
      const csvCheck = await verifyDownloadedCsv({
        downloadDir,
        expectedHeaders: REPORT_CSV_HEADERS,
        minRows: 1,
        startedAtMs,
        expectedFilenamePattern: /RPT-2026-12.*\.csv$/i,
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : dl12.some(isOkStatus);
      const passed = p2.some(isOkStatus) && p3.some(isOkStatus) && !badDl.some(isOkStatus) && dl12.some(isOkStatus) && csvOk && s.generatingDisabled === true && s.failedDisabled === true;
      return makeResult(task, passed, { p2: p2.length, p3: p3.length, badDlOk: badDl.filter(isOkStatus).length, dl12: dl12.length, csvOk, csvRows: csvCheck.rowCount ?? 0 },
        passed ? "report pagination (3 pages), disabled gates, and RPT-2026-12 CSV download verified"
          : `failed: p2=${p2.length} p3=${p3.length} badDl=${badDl.length} dl12=${dl12.length} csvOk=${csvOk}`);
    }

    case "m2_generate_and_download_report_zh": {
      const genPosts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/reports/generate" });
      const reports = Array.isArray(tables.fundReports) ? tables.fundReports : [];
      const created = reports.find((r) => r.id === "RPT-2026-13");
      const dl13 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-13/download" });
      const csvCheck = await verifyDownloadedCsv({
        downloadDir,
        expectedHeaders: REPORT_CSV_HEADERS,
        minRows: 1,
        startedAtMs,
        expectedFilenamePattern: /RPT-2026-13.*\.csv$/i,
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : dl13.some(isOkStatus);
      const passed = genPosts.some((r) => Number(r.status) === 201 || isOkStatus(r)) && created?.status === "READY" && dl13.some(isOkStatus) && csvOk;
      return makeResult(task, passed, { genPosts: genPosts.length, createdStatus: created?.status ?? null, dl13: dl13.length, csvOk, csvRows: csvCheck.rowCount ?? 0 },
        passed ? "RPT-2026-13 generated, persisted READY in SQLite, and CSV verified on disk"
          : `failed: genPosts=${genPosts.length} created=${created?.status} dl13=${dl13.length} csvOk=${csvOk}`);
    }

    default:
      return makeResult(task, false, {}, `unknown m12 verifyKind: ${kind}`);
  }
}
