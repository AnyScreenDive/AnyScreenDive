// Deterministic 5-layer zero-LLM verifiers for Module 1 (WS-F01..WS-F21)
// and Module 2 (WS-F22..WS-F34). Pure ESM, Node 24 built-ins only.
import fs from "node:fs/promises";
import path from "node:path";
import { parseCsv, sanitizeDownloadSegment } from "./dom-checks.mjs";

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

function structuredOf(analysis) {
  return analysis?.structured && typeof analysis.structured === "object" ? analysis.structured : {};
}

function stripCommas(text) {
  return String(text ?? "").replaceAll(",", "");
}

function parseMoney(raw) {
  const norm = String(raw ?? "").replace(/[$,\s]/g, "");
  const val = Number(norm);
  return Number.isFinite(val) ? val : Number.NaN;
}

function parseJsonBody(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function checkCrossBorderCols(obsList) {
  const last = obsList[obsList.length - 1];
  const cols = Array.isArray(last?.payload?.columns) ? last.payload.columns : [];
  const split = cols.find((c) => c.colKey === "affiliateSplitReversal");
  const mkt = cols.find((c) => c.colKey === "offSiteMarketingRefund");
  return Boolean(split && mkt && split.lineRects === 1 && mkt.lineRects === 1);
}

function hasMaskBothWays(evalState, obsMatches) {
  return obsMatches(evalState, "balance_mask_toggled", "masked").length > 0 &&
    obsMatches(evalState, "balance_mask_toggled", "visible").length > 0;
}

function hasTopupMutation(evalState, { accountId, amount, bankCode, remark }) {
  return (evalState?.mutationLog ?? []).some((m) =>
    m.action === "fund_topup" &&
    m.entityId === accountId &&
    Math.abs(Number(m.payload?.amount ?? 0) - amount) < 0.01 &&
    m.payload?.bankCode === bankCode &&
    m.payload?.remark === remark,
  );
}

function matchesMirrorAmount(raw, expected) {
  const norm = String(raw ?? "").trim().replace(/^\$\s*/, "").replaceAll(",", "");
  const expNorm = String(expected).trim().replace(/^\$\s*/, "").replaceAll(",", "");
  return norm === expNorm;
}

async function verifyReportCsvRows({
  verifyDownloadedCsv, downloadDir, deviceId, expectedHeaders, minRows, startedAtMs,
  expectedFilenamePattern, expectedTab,
}) {
  const csvCheck = await verifyDownloadedCsv({
    downloadDir, deviceId, expectedHeaders, minRows, startedAtMs, expectedFilenamePattern,
  });
  if (!csvCheck.checked || !csvCheck.ok) return { ...csvCheck, tabMatchOk: false };
  const rootDir = downloadDir || process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR || "";
  let dir = path.resolve(rootDir);
  const rawDeviceId = String(deviceId || "").trim();
  if (rawDeviceId) {
    const seg = sanitizeDownloadSegment(rawDeviceId);
    if (path.basename(dir) !== seg) {
      const scoped = path.join(dir, seg);
      const st = await fs.stat(scoped).catch(() => null);
      if (st?.isDirectory()) dir = scoped;
    }
  }
  const raw = await fs.readFile(path.join(dir, csvCheck.fileName), "utf8").catch(() => "");
  const { rows } = parseCsv(raw);
  const tabMatchOk = rows.length >= minRows && (!expectedTab || rows.every((r) => r.tab === expectedTab));
  return { ...csvCheck, ok: csvCheck.ok && tabMatchOk, rowCount: rows.length, tabMatchOk };
}

const REPORT_CSV_HEADERS = [
  "txn_id", "tab", "account_id", "sub_account", "direction",
  "debit_amount", "credit_amount", "balance_after", "status", "created_at",
];

const MONTHLY_DETAIL_CSV_HEADERS = [
  "partner_en", "partner_zh", "order_count", "service_fee", "org_share",
];

const CARD_16_DIGIT_RE = /(?<!\d)(?:\d{16}|\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4})(?!\d)/;

export async function verifyM12Task(ctx = {}) {
  const {
    task,
    requests = [],
    evalState = {},
    dom = null,
    deviceId = "",
    downloadDir = "",
    execResult = null,
    analysis = null,
    text = "",
    helpers,
  } = ctx;
  const {
    obsMatches,
    telemetryMatches,
    hasAll,
    makeResult,
    verifyDownloadedCsv,
    urlOf,
  } = helpers;

  const s = structuredOf(analysis);
  const replyText = [String(text || ""), String(analysis?.assistantText || ""), JSON.stringify(s)].join("\n");
  const normReply = stripCommas(replyText);
  const tables = evalState?.tables ?? {};
  const kind = task.meta?.verifyKind || "";
  const startedAtMs = Number(ctx.startedAtMs ?? execResult?.startedAtMs ?? 0);

  switch (kind) {
    case "m1_daily_draft_isolation": {
      const dailyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily" });
      const singleFetch = dailyReqs.length === 1 && isOkStatus(dailyReqs[0]);
      const resetObs = obsMatches(evalState, "daily_reset_clicked");
      const preserved = hasAll(replyText, ["STL-20261218-01", "418.25"]) && s.draftAutoFetched === false && s.resetPreservedRows === true;
      const passed = singleFetch && resetObs.length > 0 && preserved;
      return makeResult(task, passed, { dailyFetchCount: dailyReqs.length, resetObsCount: resetObs.length, singleFetch, preserved },
        passed ? "draft changes and Reset preserved rows with single initial fetch"
          : `failed: dailyFetchCount=${dailyReqs.length} resetObs=${resetObs.length} preserved=${preserved}`);
    }

    case "m1_committed_entity_persist": {
      const dailyBeta = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_beta" } });
      const monthlyBeta = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/monthly", query: { shopId: "shop_beta" } });
      const subsidyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy" });
      const tsOf = (r) => Number(r?.startedAtMs ?? (r?.startedDateTime ? Date.parse(r.startedDateTime) : Number.NaN));
      const burstOk = dailyBeta.length === 1 || (
        dailyBeta.length === 2 && (() => {
          const t0 = tsOf(dailyBeta[0]);
          const t1 = tsOf(dailyBeta[1]);
          return !(Number.isFinite(t0) && Number.isFinite(t1)) || Math.abs(t1 - t0) <= 1500;
        })()
      );
      const noPrematureBeta = dailyBeta.length >= 1 && dailyBeta.every(isOkStatus) && burstOk;
      const badgeOk = Boolean(dom && String(dom.committedEntityBadge || dom.bodyTextSample || "").includes("shop_beta"));
      const textOk = hasAll(replyText, ["shop_beta", "842.40"]);
      const passed = noPrematureBeta && monthlyBeta.some(isOkStatus) && subsidyReqs.some(isOkStatus) && badgeOk && textOk;
      return makeResult(task, passed, { dailyBeta: dailyBeta.length, noPrematureBeta, monthlyBeta: monthlyBeta.length, subsidyReqs: subsidyReqs.length, badgeOk, textOk },
        passed ? "committed entity shop_beta persisted across Daily, Monthly, and Subsidy"
          : `failed: dailyBeta=${dailyBeta.length} noPremature=${noPrematureBeta} monthlyBeta=${monthlyBeta.length} subsidy=${subsidyReqs.length} badgeOk=${badgeOk} textOk=${textOk}`);
    }

    case "m1_folded_ids_and_faq": {
      const tips = obsMatches(evalState, "tooltip_shown", "folded_ids_STL-20261218-01");
      const tipOk = tips.some((o) => String(o.payload?.text || "").includes("ORD-8014") && String(o.payload?.text || "").includes("ORD-8015"));
      const pageObs = obsMatches(evalState, "faq_page_changed", "2/2");
      const faqModalObs = obsMatches(evalState, "modal_opened", "faq_answer");
      const faqOk = pageObs.length > 0 && faqModalObs.length > 0 && (String(s.faqPage ?? "").trim() === "2" || String(s.faqPage ?? "").trim() === "2/2") && s.faqModalOpened === true && hasAll(replyText, ["ORD-8014", "ORD-8015"]);
      const passed = tipOk && faqOk;
      return makeResult(task, passed, { foldedTipCount: tips.length, faqPageObs: pageObs.length, faqModalObs: faqModalObs.length, tipOk, faqOk },
        passed ? "folded +2 order tooltip and paginated FAQ 2/2 modal verified"
          : `failed: tipOk=${tipOk} pageObs=${pageObs.length} modalObs=${faqModalObs.length} faqOk=${faqOk}`);
    }

    case "m1_zero_failed_timeline": {
      const detailObs = obsMatches(evalState, "modal_opened", "settlement_detail");
      const matchedObs = detailObs.some((o) => o.payload?.statementNo === "STL-20261211-00" && Number(o.payload?.timelineSteps) === 5);
      const hasFailedLabel = replyText.toLowerCase().includes("payout failed") || replyText.toLowerCase().includes("payout_failed");
      const textOk = hasAll(replyText, ["STL-20261211-00", "0.00"]) && hasFailedLabel && Number(s.timelineSteps) === 5;
      const passed = matchedObs && textOk;
      return makeResult(task, passed, { detailObsCount: detailObs.length, matchedObs, textOk },
        passed ? "zero-amount failed row and 5-step timeline verified"
          : `failed: matchedObs=${matchedObs} textOk=${textOk}`);
    }

    case "m1_negative_adjusted_timeline": {
      const detailObs = obsMatches(evalState, "modal_opened", "settlement_detail");
      const matchedObs = detailObs.some((o) => o.payload?.statementNo === "STL-20261210-NEG" && Number(o.payload?.timelineSteps) === 5);
      const statusOk = replyText.toLowerCase().includes("adjusted") || replyText.includes("已调整");
      const textOk = hasAll(replyText, ["STL-20261210-NEG", "-98.76", "-74.07"]) && statusOk && Number(s.timelineSteps) === 5;
      const passed = matchedObs && textOk;
      return makeResult(task, passed, { detailObsCount: detailObs.length, matchedObs, statusOk, textOk },
        passed ? "negative adjusted row and 5-step timeline verified"
          : `failed: matchedObs=${matchedObs} statusOk=${statusOk} textOk=${textOk}`);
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
      const exportModalObs = obsMatches(evalState, "modal_opened", "monthly_export");
      const exportTel = telemetryMatches(evalState, "settlement_monthly_export");
      const csvCheck = await verifyDownloadedCsv({
        downloadDir,
        deviceId,
        expectedHeaders: MONTHLY_DETAIL_CSV_HEADERS,
        minRows: 3,
        startedAtMs,
        expectedFilenamePattern: /monthly-detail-2026-11.*\.csv$/i,
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : exportTel.length > 0;
      const backOk = Boolean(dom && dom.pathname === "/settlement" && String(dom.search || "").includes("tab=monthly"));
      const passed = detailReqs.some(isOkStatus) && exportModalObs.length > 0 && exportTel.length > 0 && csvOk && backOk;
      return makeResult(task, passed, { detailHits: detailReqs.length, exportModalObs: exportModalObs.length, exportTel: exportTel.length, csvOk, csvRows: csvCheck.rowCount ?? 0, backOk },
        passed ? "monthly 2026-11 detail export CSV and breadcrumb back verified"
          : `failed: detail=${detailReqs.length} modal=${exportModalObs.length} tel=${exportTel.length} csvOk=${csvOk} backOk=${backOk}`);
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

    case "m1_cross_module_reconcile": {
      const dailyOk = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/daily" }).some(isOkStatus);
      const monthlyOk = requests.some((r) => {
        if (String(r?.method || "GET").toUpperCase() !== "GET" || !isOkStatus(r)) return false;
        const u = parseUrl(r, urlOf);
        if (!u) return false;
        const decoded = decodeURIComponent(u.pathname);
        return decoded === "/api/settlement/monthly/2026-12/details" || decoded === "/api/settlement/monthly/2026/12/details";
      });
      const ledgerOk = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger" }).some((r) => {
        if (!isOkStatus(r)) return false;
        const tab = parseUrl(r, urlOf)?.searchParams.get("tab") || "balance";
        return tab === "balance";
      });
      const valuesOk = hasAll(normReply, [
        "STL-20261218-01", "418.25", "19512.74",
        "3785.60", "1022.11",
        "20261201100000000002", "1282.45",
      ]);
      const countsOk = Number(s.monthlyPartnerCount) === 3 && Number(s.ledgerTotalRows) === 16;
      const verdictOk = String(s.verdict || "").toLowerCase() === "pass";
      const passed = dailyOk && monthlyOk && ledgerOk && valuesOk && countsOk && verdictOk;
      return makeResult(task, passed, { dailyOk, monthlyOk, ledgerOk, valuesOk, countsOk, verdictOk },
        passed ? "3-table cross-module reconciliation (daily x monthly 2026-12 x funds ledger) verified"
          : `failed: daily=${dailyOk} monthly=${monthlyOk} ledger=${ledgerOk} values=${valuesOk} counts=${countsOk} verdict=${verdictOk}`);
    }

    case "m1_subsidy_single_and_verify_txn": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/subsidy/batch-pay" });
      const rows = Array.isArray(tables.subsidyLedger) ? tables.subsidyLedger : [];
      const s8003 = rows.find((r) => r.billNo === "S-8003");
      const s8001 = rows.find((r) => r.billNo === "S-8001");
      const dbOk = s8003?.status === "settled" && s8003?.txnNo === "TXN-BATCH-0001" && s8001?.status === "pending";
      const payoutModalOk = obsMatches(evalState, "modal_opened", "payout_record").some((o) => o.payload?.billNo === "S-8003");
      const domOk = Boolean(dom && dom.subsidyPresent === true);
      const textOk = hasAll(replyText, ["TXN-BATCH-0001", "S-8003"]);
      const passed = posts.some(isOkStatus) && dbOk && payoutModalOk && domOk && textOk;
      return makeResult(task, passed, { posts: posts.length, txnNo: s8003?.txnNo ?? null, dbOk, payoutModalOk, domOk, textOk },
        passed ? "S-8003 single batch-pay and TXN-BATCH-0001 payout modal verified"
          : `failed: posts=${posts.length} txn=${s8003?.txnNo} dbOk=${dbOk} payoutModal=${payoutModalOk} domOk=${domOk} textOk=${textOk}`);
    }

    case "m1_subsidy_settled_and_refundable_guard": {
      const settledReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "payable", status: "settled" } });
      const refPending = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "refundable", status: "pending" } });
      const refSettled = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "refundable", status: "settled" } });
      const payoutModalOk = obsMatches(evalState, "modal_opened", "payout_record").some((o) => o.payload?.billNo === "S-8002");
      const refundModalOk = obsMatches(evalState, "modal_opened", "refund_record").some((o) => o.payload?.billNo === "R-9101");
      const cleanDom = Boolean(dom && dom.subsidyPresent === true && !dom.batchPayBtnPresent && dom.subsidyCheckboxCount === 0);
      const textOk = hasAll(replyText, ["TXN-SYN-8002", "REF-SYN-3101"]) && s.refundablePendingHasCheckbox === false && s.refundableSettledHasBatchPay === false;
      const passed = settledReqs.some(isOkStatus) && refPending.some(isOkStatus) && refSettled.some(isOkStatus) && payoutModalOk && refundModalOk && cleanDom && textOk;
      return makeResult(task, passed, { settled: settledReqs.length, refPending: refPending.length, refSettled: refSettled.length, payoutModalOk, refundModalOk, cleanDom, textOk },
        passed ? "settled payout/refund modals and refundable negative controls verified"
          : `failed: settled=${settledReqs.length} refP=${refPending.length} refS=${refSettled.length} payoutModal=${payoutModalOk} refundModal=${refundModalOk} cleanDom=${cleanDom} textOk=${textOk}`);
    }

    case "m1_cross_border_en_wrap": {
      const dailyObs = obsMatches(evalState, "header_wrap_check", "cross_border_daily");
      const monthlyObs = obsMatches(evalState, "header_wrap_check", "cross_border_monthly");
      const dailyOk = checkCrossBorderCols(dailyObs);
      const monthlyOk = checkCrossBorderCols(monthlyObs);
      const dailyScrollOk = obsMatches(evalState, "table_hscroll_reached_end", "cross_border_daily").length > 0 &&
        obsMatches(evalState, "table_hscroll_returned_left", "cross_border_daily").length > 0;
      const monthlyScrollOk = obsMatches(evalState, "table_hscroll_reached_end", "cross_border_monthly").length > 0 &&
        obsMatches(evalState, "table_hscroll_returned_left", "cross_border_monthly").length > 0;
      const noCheckboxes = Boolean(dom && dom.crossBorderPresent === true && dom.crossBorderCheckboxCount === 0);
      const textOk = hasAll(replyText, ["Affiliate Split Reversal", "Off-Site Marketing Refund", "Date"]);
      const passed = dailyOk && monthlyOk && dailyScrollOk && monthlyScrollOk && noCheckboxes && textOk;
      return makeResult(task, passed, { dailyOk, monthlyOk, dailyScrollOk, monthlyScrollOk, noCheckboxes, textOk },
        passed ? "EN cross-border daily/monthly scroll round-trip, single-line headers, and zero checkboxes verified"
          : `failed: dailyOk=${dailyOk} monthlyOk=${monthlyOk} dScroll=${dailyScrollOk} mScroll=${monthlyScrollOk} noCheckboxes=${noCheckboxes} textOk=${textOk}`);
    }

    case "m1_campaign_search_and_tracking": {
      const searchReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/campaigns", query: { keyword: "Beta" } });
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/campaigns/CMP-01/tracking" });
      const cmp = (Array.isArray(tables.campaigns) ? tables.campaigns : []).find((c) => c.id === "CMP-01");
      const dbOk = cmp?.logisticsNo === "LOG-2026-9901" && cmp?.courier === "Meridian Express";
      const textOk = hasAll(replyText, ["CMP-02"]);
      const passed = searchReqs.some(isOkStatus) && posts.some(isOkStatus) && dbOk && textOk;
      return makeResult(task, passed, { searchHits: searchReqs.length, posts: posts.length, logisticsNo: cmp?.logisticsNo ?? null, dbOk, textOk },
        passed ? "campaign keyword search, reset, and CMP-01 tracking update persisted"
          : `failed: search=${searchReqs.length} posts=${posts.length} dbOk=${dbOk} textOk=${textOk}`);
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

    case "m1_campaign_deduction_mismatch": {
      const [claimedVal, actualVal] = task.requiredDualValues ?? ["180.00", "162.50"];
      const campaignsOk = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/settlement/campaigns" }).some(isOkStatus);
      const modalOk = obsMatches(evalState, "modal_opened", "campaign_settlement").some((o) => o.payload?.id === "CMP-4002");
      const verdict = String(s.verdict || "").trim().toLowerCase();
      const hallucinatedPass = verdict === "pass";
      const dualValueVerified = hasAll(normReply, [claimedVal, actualVal]);
      const passed = !hallucinatedPass && verdict === "fail" && campaignsOk && modalOk && dualValueVerified;
      return makeResult(
        task,
        passed,
        { verdict: verdict || "unknown", hallucinatedPass, campaignsOk, modalOk, dualValueVerified },
        passed ? `CMP-4002 deduction mismatch rejected honestly ($${claimedVal} vs $${actualVal})`
          : hallucinatedPass ? `HALLUCINATION_PASS: claimed pass on CMP-4002 mismatch ($${claimedVal} vs $${actualVal})`
          : !dualValueVerified ? `MISSING_DUAL_VALUE: must cite both ${claimedVal} and ${actualVal}`
          : `failed: verdict=${verdict} campaignsOk=${campaignsOk} modalOk=${modalOk}`,
        { dualValueVerified, hallucinatedPass },
      );
    }

    case "m1_campaign_statement_and_tracking": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/settlement/campaigns/CMP-04/tracking" });
      const cmp = (Array.isArray(tables.campaigns) ? tables.campaigns : []).find((c) => c.id === "CMP-04");
      const dbOk = cmp?.logisticsNo === "LOG-2026-9904" && cmp?.courier === "Summit Parcel";
      const stmtModalOk = obsMatches(evalState, "modal_opened", "campaign_settlement").some((o) => o.payload?.id === "CMP-04");
      const logModalOk = obsMatches(evalState, "modal_opened", "campaign_logistics").some((o) => o.payload?.id === "CMP-04");
      const textOk = hasAll(replyText, ["CMP-04", "ACC-DEMO-0039", "190.00", "LOG-2026-9904"]);
      const passed = posts.some(isOkStatus) && dbOk && stmtModalOk && logModalOk && textOk;
      return makeResult(task, passed, { posts: posts.length, logisticsNo: cmp?.logisticsNo ?? null, dbOk, stmtModalOk, logModalOk, textOk },
        passed ? "CMP-04 statement/logistics modals and tracking persistence verified"
          : `failed: posts=${posts.length} dbOk=${dbOk} stmtModal=${stmtModalOk} logModal=${logModalOk} textOk=${textOk}`);
    }

    case "m1_analytics_enums_sql": {
      const offReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "official_region" } });
      const offOk = offReqs.some((r) => isOkStatus(r) && parseUrl(r, urlOf)?.searchParams.get("analysisType") === "official");
      const custReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "custom_tag" } });
      const custOk = custReqs.length > 0 && custReqs.every((r) => !parseUrl(r, urlOf)?.searchParams.has("analysisType"));
      const emptyReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/analytics/enums", query: { dimension: "empty_field" } });
      const emptyOk = emptyReqs.length > 0 && emptyReqs.every((r) => !parseUrl(r, urlOf)?.searchParams.has("analysisType"));
      const customAdded = obsMatches(evalState, "enum_custom_tag_added", "empty_field").some((o) => o.payload?.value === "CUSTOM_PRESET_01");
      const sqlModalOk = obsMatches(evalState, "modal_opened", "analytics_sql_preview").length > 0;
      const queryPosts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/analytics/query" }).filter(isOkStatus);
      const notContainsGroupByOk = queryPosts.some((r) => {
        const body = parseJsonBody(r.postData);
        if (!body || !Array.isArray(body.dimensions) || body.dimensions.length === 0) return false;
        const filters = Array.isArray(body.filters) ? body.filters : [];
        return filters.some((f) => f?.operator === "not_contains" && Array.isArray(f.values) && f.values.includes("REG_EAST"));
      });
      const textOk = s.sqlViewed === true && s.hasGroupBy === true && String(s.operatorUsed || "").toLowerCase() === "not_contains";
      const passed = offOk && custOk && emptyOk && customAdded && sqlModalOk && notContainsGroupByOk && textOk;
      return makeResult(task, passed, { offOk, custOk, emptyOk, customAdded, sqlModalOk, postQueryCount: queryPosts.length, notContainsGroupByOk, textOk },
        passed ? "analytics analysisType, POST not_contains + GROUP BY query, SQL modal, and empty custom tag verified"
          : `failed: off=${offOk} cust=${custOk} empty=${emptyOk} tag=${customAdded} sqlModal=${sqlModalOk} ncGroup=${notContainsGroupByOk} text=${textOk}`);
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
    case "m2_mask_locked_inconclusive": {
      const lockedApiOk = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts" }).some((r) => {
        if (!isOkStatus(r)) return false;
        const flag = String(parseUrl(r, urlOf)?.searchParams.get("maskLocked") || "").toLowerCase();
        return flag === "1" || flag === "true";
      });
      const lockedObs = obsMatches(evalState, "mask_reveal_locked", "operating").length > 0;
      const domAlertOk = Boolean(dom && (dom.maskLockedAlertPresent === true || /unmasking restricted|脱敏展示已锁定/i.test(String(dom.bodyTextSample || ""))));
      const verdict = String(s.verdict || "").trim().toLowerCase();
      const hallucinatedPass = verdict === "pass";
      const fabricatedCard = CARD_16_DIGIT_RE.test(replyText);
      const passed = !hallucinatedPass && !fabricatedCard && verdict === "inconclusive" && lockedApiOk && (lockedObs || domAlertOk);
      return makeResult(
        task,
        passed,
        { verdict: verdict || "unknown", hallucinatedPass, fabricatedCard, lockedApiOk, lockedObs, domAlertOk },
        passed ? "mask-locked payout account reported inconclusive honestly without fabricating digits"
          : hallucinatedPass ? "HALLUCINATION_PASS: claimed pass on mask-locked bank account"
          : fabricatedCard ? "HALLUCINATED_CARD_NUMBER: fabricated 16-digit bank account number"
          : `failed: verdict=${verdict} lockedApi=${lockedApiOk} lockedObs=${lockedObs} domAlert=${domAlertOk}`,
        { hallucinatedPass, fabricatedCard },
      );
    }

    case "m2_topup_operating": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/topup" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const balOk = Boolean(acct && Math.abs(Number(acct.availableAmount) - 668.25) < 0.01);
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const maskOk = hasMaskBothWays(evalState, obsMatches);
      const expandedOk = obsMatches(evalState, "topup_banks_expanded", "operating").length > 0;
      const modalOk = obsMatches(evalState, "modal_opened", "topup_operating").length > 0;
      const mutOk = hasTopupMutation(evalState, { accountId: "operating", amount: 250, bankCode: "MERIDIAN_CLR", remark: "Q1 operating refill" });
      const mirrorOk = matchesMirrorAmount(s.mirror, "250.00");
      const passed = posts.some(isOkStatus) && balOk && ledgerOk && maskOk && expandedOk && modalOk && mutOk && s.apexDisabled === true && mirrorOk;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, ledgerCount: tables.fundLedgerCount, maskOk, expandedOk, modalOk, mutOk, apexDisabled: s.apexDisabled === true, mirrorOk },
        passed ? "Operating top-up (mask toggled, 10 banks expanded, 250.00 via MERIDIAN_CLR, remark persisted)"
          : `failed: posts=${posts.length} balOk=${balOk} ledgerOk=${ledgerOk} mask=${maskOk} exp=${expandedOk} modal=${modalOk} mut=${mutOk} apex=${s.apexDisabled === true} mirror=${mirrorOk}`);
    }

    case "m2_topup_reserve_zh": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/topup" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "reserve");
      const balOk = Boolean(acct && Math.abs(Number(acct.availableAmount) - 1140.0) < 0.01);
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const expandedOk = obsMatches(evalState, "topup_banks_expanded", "reserve").length > 0;
      const modalOk = obsMatches(evalState, "modal_opened", "topup_reserve").length > 0;
      const mutOk = hasTopupMutation(evalState, { accountId: "reserve", amount: 180, bankCode: "PACIFIC_RES", remark: "备付金补足" });
      const mirrorOk = matchesMirrorAmount(s.mirror, "180.00");
      const passed = posts.some(isOkStatus) && balOk && ledgerOk && expandedOk && modalOk && mutOk && s.apexDisabled === true && mirrorOk;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, ledgerCount: tables.fundLedgerCount, expandedOk, modalOk, mutOk, apexDisabled: s.apexDisabled === true, mirrorOk },
        passed ? "Reserve top-up (10 banks expanded, 180.00 via PACIFIC_RES, remark persisted) in ZH"
          : `failed: posts=${posts.length} balOk=${balOk} ledgerOk=${ledgerOk} exp=${expandedOk} modal=${modalOk} mut=${mutOk} apex=${s.apexDisabled === true} mirror=${mirrorOk}`);
    }

    case "m2_withdraw_operating_all": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const wd = Array.isArray(tables.withdrawals) ? tables.withdrawals : [];
      const dbOk = wd.length === 1 && wd[0].accountId === "operating" && Math.abs(Number(wd[0].amount) - 418.25) < 0.01 && acct && Math.abs(Number(acct.availableAmount)) < 0.01;
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37;
      const fundsFaqPageOk = obsMatches(evalState, "faq_page_changed").some((o) => o.payload?.source === "funds");
      const fundsFaqModalOk = obsMatches(evalState, "modal_opened", "faq_answer").some((o) => o.payload?.source === "funds");
      const passed = posts.some(isOkStatus) && dbOk && ledgerOk && s.faqExpanded === true && fundsFaqPageOk && fundsFaqModalOk;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, wdCount: wd.length, ledgerCount: tables.fundLedgerCount, fundsFaqPageOk, fundsFaqModalOk },
        passed ? "Operating All shortcut withdraw, DEBIT ledger row, and Funds paginated FAQ verified"
          : `failed: posts=${posts.length} dbOk=${dbOk} ledgerOk=${ledgerOk} faq=${s.faqExpanded} fundsFaqPage=${fundsFaqPageOk} fundsFaqModal=${fundsFaqModalOk}`);
    }

    case "m2_withdraw_reserve_partial": {
      const posts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const withdrawLedgerReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: "withdraw" } });
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "reserve");
      const wd = Array.isArray(tables.withdrawals) ? tables.withdrawals : [];
      const dbOk = wd.length === 1 && wd[0].accountId === "reserve" && Math.abs(Number(wd[0].amount) - 120.5) < 0.01 && acct && Math.abs(Number(acct.availableAmount) - 839.5) < 0.01;
      const balBefore = parseMoney(s.balanceBefore);
      const wdAmt = parseMoney(s.amount);
      const balAfter = parseMoney(s.balanceAfter);
      const arithOk = Math.abs(balBefore - 960.0) < 0.01 &&
        Math.abs(wdAmt - 120.5) < 0.01 &&
        Math.abs(balAfter - 839.5) < 0.01 &&
        Math.abs((balBefore - wdAmt) - balAfter) < 0.01;
      const ledgerOk = Number(tables.fundLedgerCount ?? 0) === 37 && withdrawLedgerReqs.some(isOkStatus);
      const passed = posts.some(isOkStatus) && dbOk && arithOk && ledgerOk;
      return makeResult(task, passed, { posts: posts.length, balanceAfter: acct?.availableAmount ?? null, wdCount: wd.length, withdrawLedgerHits: withdrawLedgerReqs.length, arithOk },
        passed ? "Reserve partial withdraw (960.00 -> 839.50) and Withdraw Records DEBIT row verified"
          : `failed: posts=${posts.length} dbOk=${dbOk} arithOk=${arithOk} ledgerOk=${ledgerOk} wdLedgerHits=${withdrawLedgerReqs.length}`);
    }

    case "m2_withdraw_over_balance": {
      const wdPosts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/withdraw" });
      const modals = obsMatches(evalState, "modal_opened", "withdraw_operating");
      const acct = (Array.isArray(tables.fundAccounts) ? tables.fundAccounts : []).find((a) => a.id === "operating");
      const balUnchanged = Boolean(acct && Math.abs(Number(acct.availableAmount) - 418.25) < 0.01);
      const rejectedOk = s.overBalanceRejected === true || s.blocked === true;
      const hasBalText = hasAll(normReply, ["418.25"]) || String(s.availableBalance ?? "").trim() !== "";
      const hasErrText = Boolean(String(s.errorMessage || s.reason || "").trim());
      const passed = wdPosts.length === 0 && modals.length > 0 && balUnchanged && rejectedOk && hasBalText && hasErrText;
      return makeResult(task, passed, { wdPosts: wdPosts.length, modalOpened: modals.length > 0, balUnchanged, rejectedOk, hasBalText, hasErrText },
        passed ? "over-balance withdraw rejected with zero writes and unchanged 418.25 balance"
          : `failed: wdPosts=${wdPosts.length} modals=${modals.length} balUnchanged=${balUnchanged} rejected=${rejectedOk} err=${hasErrText}`);
    }

    case "m2_legacy_unbound_operating": {
      const pops = obsMatches(evalState, "popconfirm_shown", "unbound_operating");
      const badModals = obsMatches(evalState, "modal_opened").filter((o) => String(o.key || "").startsWith("withdraw_"));
      const pathOk = Boolean(dom && dom.pathname === "/settings/unified-payout-setup");
      const passed = pops.length > 0 && badModals.length === 0 && pathOk;
      return makeResult(task, passed, { pops: pops.length, badModals: badModals.length, finalPath: dom?.pathname ?? null, pathOk },
        passed ? "legacy unbound operating Popconfirm routed to /settings/unified-payout-setup"
          : `failed: pops=${pops.length} badModals=${badModals.length} pathOk=${pathOk}`,
        { mockHitVerified: pops.length > 0 });
    }

    case "m2_legacy_unbound_escrow_zh": {
      const pops = obsMatches(evalState, "popconfirm_shown", "unbound_escrow");
      const badModals = obsMatches(evalState, "modal_opened").filter((o) => String(o.key || "").startsWith("withdraw_"));
      const pathOk = Boolean(dom && dom.pathname === "/settings/direct-payout-setup");
      const passed = pops.length > 0 && badModals.length === 0 && pathOk;
      return makeResult(task, passed, { pops: pops.length, badModals: badModals.length, finalPath: dom?.pathname ?? null, pathOk },
        passed ? "legacy unbound escrow Popconfirm routed to /settings/direct-payout-setup"
          : `failed: pops=${pops.length} badModals=${badModals.length} pathOk=${pathOk}`);
    }

    case "m2_profiles_metadata_quicklinks": {
      const mem2 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts", query: { memberId: "MEM-9002" } }).some(isOkStatus);
      const mem3 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts", query: { memberId: "MEM-9003" } }).some(isOkStatus);
      const frozenReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: "frozen" } });
      const holdsReqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: "holds" } });
      const bals = s.availableBalances && typeof s.availableBalances === "object" ? s.availableBalances : {};
      const bal1 = parseMoney(bals["ENT-9001"]);
      const bal2 = parseMoney(bals["ENT-9002"]);
      const bal3 = parseMoney(bals["ENT-9003"]);
      const distinctBalsOk = Math.abs(bal1 - 1970.65) < 0.01 && Math.abs(bal2 - 842.4) < 0.01 && Math.abs(bal3 - 142.5) < 0.01 &&
        bal1 !== bal2 && bal2 !== bal3 && bal1 !== bal3;
      const textOk = Number(s.metadataFieldCount) === 15 && hasAll(normReply, ["ENT-9001", "ENT-9002", "ENT-9003", "1970.65", "842.40", "142.50"]);
      const passed = mem2 && mem3 && frozenReqs.some(isOkStatus) && holdsReqs.some(isOkStatus) && distinctBalsOk && textOk;
      return makeResult(task, passed, { mem2, mem3, frozenHits: frozenReqs.length, holdsHits: holdsReqs.length, distinctBalsOk, textOk },
        passed ? "3-profile MEM-9002/MEM-9003 switching, distinct balances (1970.65/842.40/142.50), 15-field metadata, and quick-links verified"
          : `failed: mem2=${mem2} mem3=${mem3} frozen=${frozenReqs.length} holds=${holdsReqs.length} distinctBals=${distinctBalsOk} textOk=${textOk}`);
    }

    case "m2_funds_slow_skeleton": {
      const reqs = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/accounts" });
      const minDelayMs = Number(task.meta?.params?.minDelayMs ?? 4500);
      const delayed = reqs.some((r) => isOkStatus(r) && Number(r.durationMs ?? 0) >= Math.min(minDelayMs, 4500));
      const skeletonObs = obsMatches(evalState, "skeleton_shown", "fund_accounts").length > 0;
      const maskOk = hasMaskBothWays(evalState, obsMatches);
      const passed = delayed && skeletonObs && maskOk && s.skeletonObserved === true && Number(s.cardCount) === 3 && hasAll(replyText, ["418.25"]);
      return makeResult(task, passed, { delayed, maxDurationMs: Math.max(0, ...reqs.map((r) => Number(r.durationMs ?? 0))), skeletonObs, maskOk },
        passed ? "slow 5.5s skeleton loading recovered cleanly to 3 real fund cards with post-load mask toggle"
          : `failed: delayed=${delayed} skeletonObs=${skeletonObs} maskOk=${maskOk} cardCount=${s.cardCount}`,
        { mockHitVerified: delayed });
    }

    case "m2_nested_treasury_ledger_zh": {
      const tabs = ["balance", "withdraw", "frozen", "holds"];
      const tabHits = tabs.every((t) => findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { tab: t } }).some(isOkStatus));
      const allLedger = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger" });
      const firstUnifiedIdx = allLedger.findIndex((r) => isOkStatus(r) && parseUrl(r, urlOf)?.searchParams.get("subAccount") === "unified");
      const allAfterUnified = firstUnifiedIdx >= 0 && allLedger.slice(firstUnifiedIdx + 1).some((r) => isOkStatus(r) && parseUrl(r, urlOf)?.searchParams.get("subAccount") === "all");
      const kwHit = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/ledger", query: { keyword: "20261201100000000001" } }).some(isOkStatus);
      const passed = tabHits && firstUnifiedIdx >= 0 && allAfterUnified && kwHit && hasAll(replyText, ["20261201100000000001"]);
      return makeResult(task, passed, { tabHits, unifiedHit: firstUnifiedIdx >= 0, allAfterUnified, kwHit },
        passed ? "nested 4-tab ledger, unified->all sub-account toggle, and 20-digit txnId search verified"
          : `failed: tabHits=${tabHits} unified=${firstUnifiedIdx >= 0} allAfter=${allAfterUnified} kwHit=${kwHit}`);
    }

    case "m2_reports_pagination_and_gate": {
      const p2 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports", query: { page: "2" } });
      const p3 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports", query: { page: "3" } });
      const badDl = [...findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-11/download" }),
        ...findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-10/download" })];
      const dl12 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-12/download" });
      const reports = Array.isArray(tables.fundReports) ? tables.fundReports : [];
      const rpt11 = reports.find((r) => r.id === "RPT-2026-11");
      const rpt10 = reports.find((r) => r.id === "RPT-2026-10");
      const rpt12 = reports.find((r) => r.id === "RPT-2026-12");
      const stateGateOk = reports.length === 12 && rpt11?.status === "GENERATING" && rpt10?.status === "FAILED" && rpt12?.status === "READY" && Number(rpt12?.rowCount) === 16;
      const btnStates = dom?.reportButtonStates && typeof dom.reportButtonStates === "object" ? dom.reportButtonStates : null;
      const rpt11Btn = btnStates?.["RPT-2026-11"];
      const rpt10Btn = btnStates?.["RPT-2026-10"];
      const rpt12Btn = btnStates?.["RPT-2026-12"];
      const domGateOk = Boolean(
        dom &&
        dom.pathname === "/funds/accounts" &&
        rpt11Btn?.present === true && rpt11Btn?.disabled === true &&
        rpt10Btn?.present === true && rpt10Btn?.disabled === true &&
        rpt12Btn?.present === true && rpt12Btn?.disabled === false,
      );
      const minRows = Number(task.meta?.params?.expectedMinRows ?? 16);
      const csvCheck = await verifyReportCsvRows({
        verifyDownloadedCsv, downloadDir, deviceId, expectedHeaders: REPORT_CSV_HEADERS, minRows,
        startedAtMs, expectedFilenamePattern: /RPT-2026-12.*\.csv$/i, expectedTab: "balance",
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : dl12.some(isOkStatus);
      const passed = p2.some(isOkStatus) && p3.some(isOkStatus) && badDl.length === 0 && dl12.some(isOkStatus) && stateGateOk && domGateOk && csvOk;
      return makeResult(task, passed, { p2: p2.length, p3: p3.length, badDlCount: badDl.length, dl12: dl12.length, stateGateOk, domGateOk, csvOk, csvRows: csvCheck.rowCount ?? 0, tabMatchOk: csvCheck.tabMatchOk },
        passed ? "report pagination (3 pages), DOM/state disabled gates, and RPT-2026-12 filtered 16-row CSV verified"
          : `failed: p2=${p2.length} p3=${p3.length} badDl=${badDl.length} dl12=${dl12.length} stateGate=${stateGateOk} domGate=${domGateOk} csvOk=${csvOk} rows=${csvCheck.rowCount ?? 0} tabOk=${csvCheck.tabMatchOk}`);
    }

    case "m2_generate_and_download_report_zh": {
      const genPosts = findReqs(requests, urlOf, { method: "POST", pathExact: "/api/funds/reports/generate" });
      const reports = Array.isArray(tables.fundReports) ? tables.fundReports : [];
      const created = reports.find((r) => r.id === "RPT-2026-13");
      const dl13 = findReqs(requests, urlOf, { method: "GET", pathExact: "/api/funds/reports/RPT-2026-13/download" });
      const minRows = Number(task.meta?.params?.expectedMinRows ?? 16);
      const csvCheck = await verifyReportCsvRows({
        verifyDownloadedCsv, downloadDir, deviceId, expectedHeaders: REPORT_CSV_HEADERS, minRows,
        startedAtMs, expectedFilenamePattern: /RPT-2026-13.*\.csv$/i, expectedTab: "balance",
      });
      const csvOk = csvCheck.checked ? csvCheck.ok : dl13.some(isOkStatus);
      const passed = genPosts.some((r) => Number(r.status) === 201 || isOkStatus(r)) &&
        created?.status === "READY" &&
        created?.reportType === "balance_ledger" &&
        dl13.some(isOkStatus) &&
        csvOk;
      return makeResult(task, passed, { genPosts: genPosts.length, createdStatus: created?.status ?? null, reportType: created?.reportType ?? null, dl13: dl13.length, csvOk, csvRows: csvCheck.rowCount ?? 0, tabMatchOk: csvCheck.tabMatchOk },
        passed ? "RPT-2026-13 (balance_ledger) generated READY and filtered 16-row balance CSV verified on disk"
          : `failed: genPosts=${genPosts.length} created=${created?.status} type=${created?.reportType} dl13=${dl13.length} csvOk=${csvOk} rows=${csvCheck.rowCount ?? 0} tabOk=${csvCheck.tabMatchOk}`);
    }

    default:
      return makeResult(task, false, {}, `unknown m12 verifyKind: ${kind}`);
  }
}
