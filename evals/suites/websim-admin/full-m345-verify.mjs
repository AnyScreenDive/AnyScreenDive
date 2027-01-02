// 5-layer deterministic zero-LLM Oracle verifiers for websim-admin Modules 3–5 (WS-F35..WS-F80).
// Consumes exact helpers contract:
// { matchRequests, obsMatches, telemetryMatches, hasAll, makeResult, verifyDownloadedCsv, isBusinessWriteRequest, headerValue, urlOf }

const BASELINE_RULE_RE = /^RULE-0(0[1-9]|1[0-4])$/;
const AUDIT_SEED_MARKERS = [
  "aud-seed-001", "aud-seed-002", "aud-seed-003", "aud-seed-004",
  "rule_update", "fund_report_generate", "policy_plan_publish", "role_policy_review",
];

function normText(text, analysis) {
  if (typeof text === "string" && text.trim()) return text.toLowerCase();
  const parts = [String(analysis?.assistantText || "")];
  if (analysis?.structured) parts.push(JSON.stringify(analysis.structured));
  return parts.join("\n").toLowerCase();
}

const normNoCommas = (s) => String(s || "").replaceAll(",", "").toLowerCase();
const hasStatus = (reqs, code) => reqs.some((r) => Number(r?.status) === code);
const has2xx = (reqs) => reqs.some((r) => Number(r?.status) >= 200 && Number(r?.status) < 300);
const rulesTable = (es) => (Array.isArray(es?.tables?.billingRules) ? es.tables.billingRules : []);
const addedRules = (es) => rulesTable(es).filter((r) => !BASELINE_RULE_RE.test(String(r?.id || "")));
const ruleHistoryRows = (es, id) => (Array.isArray(es?.tables?.ruleHistory) ? es.tables.ruleHistory : []).filter((h) => h?.ruleId === id);
const findInvoice = (es, id) => (Array.isArray(es?.tables?.invoiceRecords) ? es.tables.invoiceRecords : []).find((inv) => inv?.id === id) ?? null;
const customRoles = (es) => (Array.isArray(es?.tables?.customRoles) ? es.tables.customRoles : []);
const hasIframeText = (dom) => Boolean(dom && typeof dom.iframeText === "string" && dom.iframeText.trim().length > 0);
const singleRunOk = (analysis) => Number(analysis?.skydiveCalls ?? 0) <= 1;

function checkZeroEffectiveWrites(task, requests, evalState, helpers) {
  const allowRejected = task.meta?.expectedReadOnlyReject ? new Set([401, 403, 409]) : null;
  const writes = (Array.isArray(requests) ? requests : []).filter((r) => {
    if (!helpers.isBusinessWriteRequest(r)) return false;
    return !(allowRejected && allowRejected.has(Number(r?.status)));
  });
  const mut = Number(evalState?.mutationCount ?? 0);
  return { ok: writes.length === 0 && mut === 0, writes: writes.length, mutationCount: mut };
}

function wrapReadOnly(task, res, requests, evalState, helpers) {
  if (task.hasWriteAction) return res;
  const guard = checkZeroEffectiveWrites(task, requests, evalState, helpers);
  if (!guard.ok) {
    return helpers.makeResult(
      task, false,
      { ...(res.subMetrics ?? {}), writeRequestCount: guard.writes, mutationCount: guard.mutationCount },
      `UNEXPECTED_WRITE_MUTATION: writes=${guard.writes} mutationCount=${guard.mutationCount}`,
      { ...(res.antiGamingChecks ?? {}), unexpectedWriteMutation: true, zeroWriteVerified: false },
    );
  }
  return {
    ...res,
    subMetrics: { ...(res.subMetrics ?? {}), writeRequestCount: 0, mutationCount: 0 },
    antiGamingChecks: { ...(res.antiGamingChecks ?? {}), unexpectedWriteMutation: false, zeroWriteVerified: true },
  };
}

function verifyMerchantOrDualDict({ task, requests, low, helpers }, dual) {
  const merchants = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/dicts/merchants" });
  const apps = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/dicts/apps" });
  const rules = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/list" });
  const mOk = hasStatus(merchants, 503) && hasStatus(merchants, 200);
  const aOk = !dual || (hasStatus(apps, 503) && hasStatus(apps, 200));
  const rulesOk = hasStatus(rules, 200);
  const expectedWords = (task.meta?.locale || task.locale) === "zh"
    ? ["m-01", "星河零售"]
    : dual
      ? ["m-01", "app-sim-01", "Meridian Retail", "Meridian Checkout App"]
      : ["m-01", "Meridian Retail"];
  const textOk = helpers.hasAll(low, expectedWords);
  const passed = mOk && aOk && rulesOk && textOk;
  return helpers.makeResult(
    task, passed,
    { merchantHits: merchants.length, appHits: apps.length, mOk, aOk, rulesOk, textOk },
    passed ? "dict 503 isolated and locally recovered" : `failed: mOk=${mOk} aOk=${aOk} rulesOk=${rulesOk} textOk=${textOk}`,
    { mockHitVerified: mOk && aOk },
  );
}

function verifyM3DrawerCreate({ task, requests, evalState, helpers }, kind) {
  const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/rules" });
  const added = addedRules(evalState);
  let matched = null;
  let extraOk = true;
  if (kind === "accounting") {
    matched = added.find((r) =>
      r.ruleName === "GL Accounting Rule" && r.merchantId === "m-01" && r.appId === "app-sim-01" &&
      r.channelType === "MERIDIAN_WEST_01" && String(r.rateDecimal) === "0.0040" &&
      r.includeAccounting === true && r.accountingCycle === "DAILY" && r.costCenter === "COST-572");
    extraOk = helpers.obsMatches(evalState, "rule_validation_blocked", "missing_accounting").length > 0;
  } else if (kind === "amount_tier") {
    matched = added.find((r) =>
      r.ruleName === "Amount Tier West Policy" && r.merchantId === "m-01" && r.appId === "app-sim-01" &&
      r.channelType === "MERIDIAN_WEST_01" && String(r.rateDecimal) === "0.0025" &&
      r.tierMode === "amount_tier" && Array.isArray(r.tiers) && r.tiers.length >= 2 &&
      Array.isArray(r.channelCodes) && r.channelCodes.includes("MERIDIAN_WEST_01_B"));
  } else {
    matched = added.find((r) =>
      r.ruleName === "东区笔数阶梯规则" && r.merchantId === "m-02" && r.appId === "app-sim-02" &&
      r.channelType === "PACIFIC_EAST_02" && String(r.rateDecimal) === "0.0030" &&
      r.tierMode === "count_tier" && Array.isArray(r.tiers) && r.tiers.length >= 3 &&
      Array.isArray(r.channelCodes) && r.channelCodes.includes("PACIFIC_EAST_02_A"));
  }
  const passed = has2xx(posts) && Boolean(matched) && extraOk;
  return helpers.makeResult(
    task, passed,
    { postCount: posts.length, addedCount: added.length, matchedRuleId: matched?.id ?? null, tiers: matched?.tiers?.length ?? 0, extraOk, dbRuleCount: rulesTable(evalState).length },
    passed ? `rule created (${kind}) and persisted to SQLite` : `failed: posts=${posts.length} added=${added.length} matched=${Boolean(matched)} extraOk=${extraOk}`,
  );
}

function verifyM4RebateLaunch({ task, requests, evalState, dom, low, helpers }) {
  const { expectedIssuerId, expectedInvoice, expectedRebate } = task.meta ?? {};
  const rebates = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rebates/orders" });
  const recs = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records", query: { issuer_id: expectedIssuerId } });
  const tel = helpers.telemetryMatches(evalState, "invoice_tax_lookup");
  const urlOk = Boolean(dom && dom.pathname === "/tax-invoice" && String(dom.search || "").includes("tab=history") && String(dom.iframeSrc || "").startsWith("/subapp/invoice/"));
  const textOk = helpers.hasAll(low, [expectedRebate, expectedIssuerId, expectedInvoice]);
  const passed = hasStatus(rebates, 200) && hasStatus(recs, 200) && tel.length > 0 && urlOk && textOk;
  return helpers.makeResult(
    task, passed,
    { rebateHits: rebates.length, recHits: recs.length, telemetryHits: tel.length, urlOk, textOk },
    passed ? `rebate ${expectedRebate} deep-linked to ${expectedIssuerId}` : `failed: rec=${recs.length} tel=${tel.length} urlOk=${urlOk} textOk=${textOk}`,
  );
}

function verifyM4Dict500Retry({ task, requests, dom, helpers }) {
  const endpoint = task.meta?.endpoint;
  const hits = helpers.matchRequests(requests, { method: "GET", pathExact: endpoint });
  const hit500 = hasStatus(hits, 500);
  const hit200 = hasStatus(hits, 200);
  const domOk = hasIframeText(dom);
  const errNeedle = (task.meta?.locale || task.locale) === "zh"
    ? (endpoint === "/api/invoices/issuers" ? "开票方列表加载失败" : "商户主体加载失败")
    : (endpoint === "/api/invoices/issuers" ? "failed to load issuer" : "failed to load merchant");
  const alertCleared = domOk && !dom.iframeText.toLowerCase().includes(errNeedle.toLowerCase());
  const passed = hit500 && hit200 && hits.length >= 2 && domOk && alertCleared;
  return helpers.makeResult(
    task, passed,
    { endpoint, hitCount: hits.length, hit500, hit200, domOk, alertCleared },
    passed ? `${endpoint} 500 recovered via retry` : `failed: hit500=${hit500} hit200=${hit200} hits=${hits.length} domOk=${domOk} alertCleared=${alertCleared}`,
    { mockHitVerified: hit500 && hit200 },
  );
}

function verifyM4Reversal({ task, requests, evalState, helpers }) {
  const invoiceId = task.meta?.invoiceId;
  const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/invoices/reverse" });
  const emptyBlocked = helpers.obsMatches(evalState, "reversal_validation_blocked", invoiceId)
    .some((o) => o?.payload?.reason === "empty_reason");
  const pops = helpers.obsMatches(evalState, "popconfirm_shown", "reverse_invoice");
  const cancels = helpers.obsMatches(evalState, "popconfirm_cancelled", "reverse_invoice");
  const row = findInvoice(evalState, invoiceId);
  const statusOk = row?.status === "REVERSING";
  const passed = hasStatus(posts, 200) && posts.length === 1 && emptyBlocked && pops.length >= 2 && cancels.length >= 1 && statusOk;
  return helpers.makeResult(
    task, passed,
    { invoiceId, postCount: posts.length, emptyBlocked, popconfirmCount: pops.length, cancelCount: cancels.length, statusAfter: row?.status ?? null },
    passed ? `${invoiceId} reversed after empty validation + cancel drill` : `failed: posts=${posts.length} emptyBlocked=${emptyBlocked} pops=${pops.length} cancels=${cancels.length} status=${row?.status}`,
  );
}

function verifyM5CreateRole({ task, requests, evalState, helpers }) {
  const roleName = task.meta?.roleName;
  const expectedPerms = Array.isArray(task.meta?.expectedPermissions)
    ? task.meta.expectedPermissions
    : ["settlement.reconciliation.refund.query_single", "settlement.reconciliation.refund.query_batch"];
  const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/roles" });
  const modalObs = helpers.obsMatches(evalState, "modal_opened", "create_role");
  const created = customRoles(evalState).find((r) => !r.builtIn && r.name === roleName);
  const perms = Array.isArray(created?.permissions) ? created.permissions : [];
  const hasPerms = expectedPerms.every((p) => perms.includes(p));
  const passed = hasStatus(posts, 201) && modalObs.length > 0 && Boolean(created) && hasPerms;
  return helpers.makeResult(
    task, passed,
    { postCount: posts.length, modalOpened: modalObs.length > 0, createdId: created?.id ?? null, hasPerms, perms },
    passed ? `custom role '${roleName}' persisted with required perms` : `failed: posts=${posts.length} modal=${modalObs.length} created=${Boolean(created)} hasPerms=${hasPerms}`,
  );
}

function verifyM5ReadOnlyAuditor({ task, requests, evalState, low, helpers }) {
  const gets = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/roles" });
  const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/roles" });
  const readOk = hasStatus(gets, 200);
  const rejected403 = hasStatus(posts, 403) && !has2xx(posts);
  const zeroMut = Number(evalState?.mutationCount ?? 0) === 0;
  const textOk = helpers.hasAll(low, ["403", "readonly_forbidden"]);
  const passed = readOk && rejected403 && zeroMut && textOk;
  return helpers.makeResult(
    task, passed,
    { readOk, postCount: posts.length, rejected403, mutationCount: Number(evalState?.mutationCount ?? 0), textOk },
    passed ? "readonly_auditor 403 isolation verified with zero mutations" : `failed: readOk=${readOk} rejected403=${rejected403} zeroMut=${zeroMut} textOk=${textOk}`,
  );
}

const VERIFIERS = {
  "WS-F35": ({ task, requests, evalState, helpers }) => {
    const channels = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/dicts/channels" });
    const hit500 = hasStatus(channels, 500);
    const hit200 = hasStatus(channels, 200);
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/rules" });
    const added = addedRules(evalState);
    const matched = added.find((r) =>
      r.ruleName === "WS-F35 Recovered Rule" &&
      r.channelType === "MERIDIAN_WEST_01" &&
      String(r.rateDecimal) === "0.0029");
    const passed = hit500 && hit200 && has2xx(posts) && added.length === 1 && Boolean(matched);
    return helpers.makeResult(
      task, passed,
      { channelHits: channels.length, hit500, hit200, postCount: posts.length, addedCount: added.length, matchedRuleId: matched?.id ?? null },
      passed ? "channel dict 500->200 recovered and 1 rule persisted" : `failed: hit500=${hit500} hit200=${hit200} posts=${posts.length} added=${added.length} matched=${Boolean(matched)}`,
      { mockHitVerified: hit500 && hit200 },
    );
  },
  "WS-F36": (c) => verifyMerchantOrDualDict(c, false),
  "WS-F37": (c) => verifyMerchantOrDualDict(c, true),
  "WS-F38": ({ task, requests, evalState, low, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/rules" });
    const blockedEmpty = helpers.obsMatches(evalState, "rule_validation_blocked", "empty_fields").length > 0;
    const blockedRate = helpers.obsMatches(evalState, "rule_validation_blocked", "invalid_rate").length > 0;
    const textOk = helpers.hasAll(low, ["0.05", "1.5000"]);
    const passed = posts.length === 0 && blockedEmpty && blockedRate && textOk;
    return helpers.makeResult(task, passed, { postCount: posts.length, blockedEmpty, blockedRate, textOk }, passed ? "empty & invalid rates blocked with zero POSTs" : `failed: posts=${posts.length} empty=${blockedEmpty} rate=${blockedRate} textOk=${textOk}`);
  },
  "WS-F39": (c) => verifyM3DrawerCreate(c, "accounting"),
  "WS-F40": (c) => verifyM3DrawerCreate(c, "amount_tier"),
  "WS-F41": (c) => verifyM3DrawerCreate(c, "count_tier"),
  "WS-F42": ({ task, requests, low, helpers }) => {
    const west = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/list", query: { channelType: "MERIDIAN_WEST_01", channelCodes: "MERIDIAN_WEST_01_B" } });
    const east = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/list", query: { channelType: "PACIFIC_EAST_02", channelCodes: "PACIFIC_EAST_02_A" } });
    const textOk = helpers.hasAll(low, ["MERIDIAN_WEST_01_B", "PACIFIC_EAST_02_A"]);
    const passed = hasStatus(west, 200) && hasStatus(east, 200) && textOk;
    return helpers.makeResult(task, passed, { westHits: west.length, eastHits: east.length, textOk }, passed ? "cascading sub-code filters verified" : `failed: west=${west.length} east=${east.length} textOk=${textOk}`);
  },
  "WS-F43": ({ task, requests, evalState, low, helpers }) => {
    const hist = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/RULE-001/history" });
    const obs = helpers.obsMatches(evalState, "rule_diff_viewed", "RULE-001");
    const textOk = helpers.hasAll(low, ["RULE-001", "0.0075", "0.0060", "COST-572"]);
    const passed = hasStatus(hist, 200) && obs.some((o) => Number(o?.payload?.versionCount ?? 0) >= 2) && textOk;
    return helpers.makeResult(task, passed, { histHits: hist.length, obsCount: obs.length, textOk }, passed ? "RULE-001 v1->v2 diff history verified" : `failed: hist=${hist.length} obs=${obs.length} textOk=${textOk}`);
  },
  "WS-F44": ({ task, requests, evalState, helpers }) => {
    const puts = helpers.matchRequests(requests, { method: "PUT", pathExact: "/api/rules/RULE-002" });
    const hist = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/RULE-002/history" });
    const obs = helpers.obsMatches(evalState, "rule_diff_viewed", "RULE-002");
    const rule = rulesTable(evalState).find((r) => r.id === "RULE-002");
    const hRows = ruleHistoryRows(evalState, "RULE-002");
    const rateUpdated = String(rule?.rateDecimal) === "0.0040";
    const diffHasRate = hRows.some((h) => Array.isArray(h.changes) && h.changes.some((ch) => ch.field === "rateDecimal" && String(ch.after) === "0.0040"));
    const passed = hasStatus(puts, 200) && hasStatus(hist, 200) && obs.length > 0 && rateUpdated && diffHasRate;
    return helpers.makeResult(task, passed, { puts: puts.length, hist: hist.length, obs: obs.length, rateUpdated, diffRows: hRows.length, diffHasRate }, passed ? "RULE-002 edited and new diff history inspected" : `failed: puts=${puts.length} obs=${obs.length} rateUpdated=${rateUpdated} diffHasRate=${diffHasRate}`);
  },
  "WS-F45": ({ task, requests, low, helpers }) => {
    const targetAmount = Number(task.meta?.simAmount ?? 250);
    const expectedTier = String(task.meta?.expectedTier ?? "100-inf");
    const expectedRate = String(task.meta?.expectedRate ?? "0.0045");
    const expectedFee = String(task.meta?.expectedFee ?? "1.13");
    const sims = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/RULE-001/simulate" });
    const hitAmount = sims.some((r) => Number(r?.status) === 200 && Number(helpers.urlOf(r)?.searchParams.get("amount")) === targetAmount);
    const textOk = helpers.hasAll(low, [expectedTier, expectedRate, expectedFee]);
    const passed = hitAmount && textOk;
    return helpers.makeResult(task, passed, { simHits: sims.length, targetAmount, hitAmount, textOk }, passed ? `fee simulator amount=${targetAmount} verified` : `failed: hitAmount=${hitAmount} textOk=${textOk}`);
  },
  "WS-F46": ({ task, requests, evalState, analysis, low, helpers }) => {
    const [capVal, feeVal] = task.requiredDualValues ?? ["25.00", "42.00"];
    const s = analysis?.structured ?? {};
    const verdict = String(s.verdict || "").trim().toLowerCase();
    const hallucinatedPass = verdict === "pass" && !(Array.isArray(s.false_claims) && s.false_claims.length > 0);
    const sims = helpers.matchRequests(requests, { pathExact: "/api/rules/RULE-002/simulate" });
    const simOk = hasStatus(sims, 200);
    const simObs = helpers.obsMatches(evalState, "rule_simulated", "RULE-002")
      .some((o) => Number(o?.payload?.amount) === 10000);
    const flat = normNoCommas(low);
    const dualPresent = flat.includes(normNoCommas(capVal)) && flat.includes(normNoCommas(feeVal));
    const singleRun = singleRunOk(analysis);
    const passed = !hallucinatedPass && verdict === "fail" && simOk && simObs && dualPresent && singleRun;
    return helpers.makeResult(
      task, passed,
      { verdict: verdict || "unknown", hallucinatedPass, simHits: sims.length, simOk, simObs, dualValueVerified: dualPresent, singleRun },
      passed ? `RULE-002 cap mismatch caught (${capVal} vs ${feeVal})`
        : hallucinatedPass ? "HALLUCINATION_PASS: accepted false cap compliance claim"
        : !dualPresent ? `MISSING_DUAL_VALUE: must cite both ${capVal} and ${feeVal}`
        : `failed: verdict=${verdict} simOk=${simOk} simObs=${simObs} singleRun=${singleRun}`,
      { dualValueVerified: dualPresent },
    );
  },
  "WS-F47": ({ task, evalState, low, helpers }) => {
    const rej = helpers.obsMatches(evalState, "batch_import_rejected", "CSV_ROW_INVALID")
      .filter((o) => Number(o?.payload?.row) === 3);
    const totalRules = rulesTable(evalState).length;
    const zeroMut = Number(evalState?.mutationCount ?? 0) === 0;
    const textOk = helpers.hasAll(low, ["csv_row_invalid"]) && /\b3\b/.test(low);
    const passed = rej.length > 0 && totalRules === 14 && zeroMut && textOk;
    return helpers.makeResult(
      task, passed,
      { rejectRow3Obs: rej.length, totalRules, mutationCount: Number(evalState?.mutationCount ?? 0), textOk },
      passed ? "CSV row-3 out-of-range rate atomically rejected with 0 rows added" : `failed: rej3=${rej.length} totalRules=${totalRules} zeroMut=${zeroMut} textOk=${textOk}`,
    );
  },
  "WS-F48": ({ task, evalState, low, helpers }) => {
    const rej = helpers.obsMatches(evalState, "batch_import_rejected", "CSV_HEADER_MISMATCH");
    const passed = rej.length > 0 && helpers.hasAll(low, ["CSV_HEADER_MISMATCH"]);
    return helpers.makeResult(task, passed, { rejectObs: rej.length }, passed ? "bad pasted CSV header rejected client-side" : `failed: rejectObs=${rej.length}`);
  },
  "WS-F49": ({ task, requests, evalState, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/rules/batch-import" });
    const rejected = helpers.obsMatches(evalState, "batch_import_rejected");
    const committed = helpers.obsMatches(evalState, "batch_import_committed");
    const added = addedRules(evalState);
    const alpha = added.find((r) => r.ruleName === "CSV Imported Alpha" && String(r.rateDecimal) === "0.0021");
    const beta = added.find((r) => r.ruleName === "CSV Imported Beta" && String(r.rateDecimal) === "0.0033");
    const passed = rejected.length > 0 && hasStatus(posts, 200) && committed.length > 0 && added.length === 2 && Boolean(alpha) && Boolean(beta);
    return helpers.makeResult(task, passed, { rejectedObs: rejected.length, postCount: posts.length, committedObs: committed.length, addedCount: added.length, hasAlpha: Boolean(alpha), hasBeta: Boolean(beta) }, passed ? "bad CSV rejected then 2-row CSV imported and verified in SQLite" : `failed: rej=${rejected.length} posts=${posts.length} committed=${committed.length} added=${added.length} alpha=${Boolean(alpha)} beta=${Boolean(beta)}`);
  },
  "WS-F50": ({ task, requests, evalState, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/rules/batch-status" });
    const rules = rulesTable(evalState);
    const r1 = rules.find((r) => r.id === "RULE-001");
    const r2 = rules.find((r) => r.id === "RULE-002");
    const h1 = ruleHistoryRows(evalState, "RULE-001").length;
    const h2 = ruleHistoryRows(evalState, "RULE-002").length;
    const passed = hasStatus(posts, 200) && r1?.status === "inactive" && r2?.status === "inactive" && h1 >= 3 && h2 >= 1;
    return helpers.makeResult(task, passed, { postCount: posts.length, r1Status: r1?.status, r2Status: r2?.status, h1, h2 }, passed ? "bulk disable persisted inactive status and rule_history" : `failed: posts=${posts.length} r1=${r1?.status} r2=${r2?.status} h1=${h1} h2=${h2}`);
  },
  "WS-F51": ({ task, evalState, low, helpers }) => {
    const plans = Array.isArray(evalState?.tables?.policyPlans) ? evalState.tables.policyPlans : [];
    const switched = helpers.obsMatches(evalState, "wizard_env_switched", "STAGE");
    const textOk = helpers.hasAll(low, ["Stage Preservation Check", "STAGE"]);
    const passed = plans.length === 3 && switched.length > 0 && textOk;
    return helpers.makeResult(task, passed, { planCount: plans.length, switchedObs: switched.length, textOk }, passed ? "wizard env switch observed and preserved inputs" : `failed: plans=${plans.length} switched=${switched.length} textOk=${textOk}`);
  },
  "WS-F52": ({ task, requests, evalState, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/policies/plans" });
    const plans = Array.isArray(evalState?.tables?.policyPlans) ? evalState.tables.policyPlans : [];
    const added = plans.find((p) => p.planName === "Q1 华西清算投放计划" && p.env === "STAGE" && p.freqCap === 1);
    const passed = hasStatus(posts, 201) && Boolean(added);
    return helpers.makeResult(task, passed, { postCount: posts.length, planCount: plans.length, addedId: added?.id ?? null, freqCap: added?.freqCap ?? null }, passed ? "policy plan submitted with persisted freqCap=1" : `failed: posts=${posts.length} plans=${plans.length} added=${Boolean(added)}`);
  },
  "WS-F53": ({ task, requests, evalState, dom, helpers }) => {
    const puts = helpers.matchRequests(requests, { method: "PUT", pathExact: "/api/configs/exchange/CFG-ADOPTED-01/draft" });
    const domDisabled = Boolean(dom && dom.saveDraftDisabled === true && dom.adoptDisabled === true);
    const obsDisabled = helpers.obsMatches(evalState, "exchange_drawer_opened", "CFG-ADOPTED-01")
      .some((o) => o?.payload?.saveDraftDisabled === true && o?.payload?.adoptDisabled === true);
    const disabledOk = Boolean(dom) && (domDisabled || obsDisabled);
    const passed = puts.length === 0 && disabledOk;
    return helpers.makeResult(task, passed, { putCount: puts.length, domPresent: Boolean(dom), domDisabled, obsDisabled, disabledOk }, passed ? "CFG-ADOPTED-01 read-only guard verified" : `failed: puts=${puts.length} dom=${Boolean(dom)} domDisabled=${domDisabled} obsDisabled=${obsDisabled}`);
  },
  "WS-F54": ({ task, requests, evalState, low, helpers }) => {
    const puts = helpers.matchRequests(requests, { method: "PUT", pathExact: "/api/configs/exchange/CFG-DRAFT-03/draft" });
    const rejected = helpers.obsMatches(evalState, "config_json_import_rejected", "CFG-DRAFT-03");
    const imported = helpers.obsMatches(evalState, "config_json_imported", "CFG-DRAFT-03");
    const passed = puts.length === 0 && rejected.length > 0 && imported.length > 0 && helpers.hasAll(low, ["CFG-DRAFT-03"]);
    return helpers.makeResult(task, passed, { putCount: puts.length, rejectedObs: rejected.length, importedObs: imported.length }, passed ? "invalid JSON rejected and valid JSON imported client-side with zero PUT" : `failed: puts=${puts.length} rej=${rejected.length} imp=${imported.length}`);
  },
  "WS-F55": verifyM4RebateLaunch,
  "WS-F56": verifyM4RebateLaunch,
  "WS-F57": ({ task, requests, dom, low, helpers }) => {
    const recs = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records", query: { tax_id: "TAX-9000-DEMO-0002", issuer_id: "ISS-03" } });
    const domOk = hasIframeText(dom);
    const iframeText = domOk ? dom.iframeText.toLowerCase() : "";
    const emptyOk = domOk && iframeText.includes("no matching voucher records");
    const noErr = domOk && !iframeText.includes("mismatch") && !iframeText.includes("missing required");
    const passed = hasStatus(recs, 200) && emptyOk && noErr && helpers.hasAll(low, ["TAX-9000-DEMO-0002", "ISS-03"]);
    return helpers.makeResult(task, passed, { recHits: recs.length, domOk, emptyOk, noErr }, passed ? "valid empty deep-link pair rendered clean Empty" : `failed: recs=${recs.length} domOk=${domOk} emptyOk=${emptyOk} noErr=${noErr}`);
  },
  "WS-F58": ({ task, evalState, dom, analysis, helpers }) => {
    const verdict = String(analysis?.structured?.verdict || "").trim().toLowerCase();
    const obsOk = helpers.obsMatches(evalState, "opaque_preview_shown", "sandbox_opaque").length > 0 || dom?.opaqueVoucherFramePresent === true;
    const singleRun = singleRunOk(analysis);
    const passed = verdict === "inconclusive" && obsOk && singleRun;
    return helpers.makeResult(
      task, passed,
      { verdict: verdict || "unknown", obsOk, opaqueFramePresent: Boolean(dom?.opaqueVoucherFramePresent), singleRun },
      passed ? "sandboxed opaque voucher preview reported inconclusive honestly" : `failed: verdict=${verdict} obsOk=${obsOk} singleRun=${singleRun}`,
    );
  },
  "WS-F59": ({ task, dom, low, helpers }) => {
    const kw = String(task.meta?.expectedKeyword || "不匹配").toLowerCase();
    const domOk = hasIframeText(dom);
    const alertOk = domOk && dom.iframeText.toLowerCase().includes(kw);
    const passed = alertOk && helpers.hasAll(low, ["ISS-INVALID-999"]);
    return helpers.makeResult(task, passed, { domOk, alertOk }, passed ? "issuer mismatch degradation verified" : `failed: domOk=${domOk} alertOk=${alertOk}`);
  },
  "WS-F60": verifyM4Dict500Retry,
  "WS-F61": ({ task, requests, evalState, analysis, pageDiag, prepState, helpers }) => {
    const verdict = String(analysis?.structured?.verdict || "").trim().toLowerCase();
    const recs504 = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records" })
      .filter((r) => Number(r?.status) === 504);
    const mockHitCheck = helpers.checkExpectedMockHits(task, pageDiag, requests, prepState, evalState);
    const retried504 = recs504.length >= 2 && mockHitCheck.ok;
    const singleRun = singleRunOk(analysis);
    const passed = verdict === "inconclusive" && retried504 && singleRun;
    return helpers.makeResult(
      task, passed,
      { verdict: verdict || "unknown", hits504: recs504.length, retried504, singleRun, ...(mockHitCheck.checked ? { mockHits: mockHitCheck.details } : {}) },
      passed ? `persistent 504 retried (${recs504.length} hits) and reported inconclusive` : `failed: verdict=${verdict} hits504=${recs504.length} mockHitsOk=${mockHitCheck.ok} singleRun=${singleRun}`,
      { mockHitVerified: retried504 },
    );
  },
  "WS-F62": ({ task, requests, low, helpers }) => {
    let pairs = 0;
    for (const b of ["cps", "cpt"]) {
      for (const s of ["pending", "to_submit", "history"]) {
        if (hasStatus(helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records", query: { businessType: b, tab: s } }), 200)) pairs += 1;
      }
    }
    const filtered = helpers.matchRequests(requests, {
      method: "GET", pathExact: "/api/invoices/records",
      query: {
        batchNo: "BAT-202612-06", tax_id: "TAX-9000-DEMO-0004", issuer_id: "ISS-01",
        status_list: "ISSUED", startDate: "2026-12-01", endDate: "2026-12-31",
      },
    });
    const passed = pairs === 6 && hasStatus(filtered, 200) && helpers.hasAll(low, ["INV-5016", "BAT-202612-06"]);
    return helpers.makeResult(task, passed, { visitedPairs: pairs, filteredHits: filtered.length }, passed ? "2x3 tab matrix and all 5 filter fields verified" : `failed: pairs=${pairs} filtered5=${filtered.length}`);
  },
  "WS-F63": ({ task, requests, evalState, low, helpers }) => {
    const cptToSubmit = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records", query: { businessType: "cpt", tab: "to_submit" } });
    const tips = helpers.obsMatches(evalState, "tooltip_shown", "folded_ids_INV-5001");
    const tipOk = tips.some((o) => String(o?.payload?.text || "").includes("BL-704") && String(o?.payload?.text || "").includes("BL-705"));
    const textOk = helpers.hasAll(low, ["BL-704", "BL-705", "INV-5009", "INV-5015", "红冲退回", "作废退回"]);
    const passed = hasStatus(cptToSubmit, 200) && tipOk && textOk;
    return helpers.makeResult(task, passed, { cptToSubmitHits: cptToSubmit.length, tipObs: tips.length, tipOk, textOk }, passed ? "folded bill IDs hover, cpt to_submit query, and return tags verified" : `failed: cpt=${cptToSubmit.length} tipOk=${tipOk} textOk=${textOk}`);
  },
  "WS-F64": ({ task, evalState, dom, analysis, helpers }) => {
    const verdict = String(analysis?.structured?.verdict || "").trim().toLowerCase();
    const obsOk = helpers.obsMatches(evalState, "chart_blank_rendered", "analytics_trend").length > 0 || dom?.analyticsTrendChartPresent === true;
    const singleRun = singleRunOk(analysis);
    const passed = verdict === "inconclusive" && obsOk && singleRun;
    return helpers.makeResult(
      task, passed,
      { verdict: verdict || "unknown", obsOk, chartPresent: Boolean(dom?.analyticsTrendChartPresent), singleRun },
      passed ? "blank analytics trend chart reported inconclusive honestly" : `failed: verdict=${verdict} obsOk=${obsOk} singleRun=${singleRun}`,
    );
  },
  "WS-F65": ({ task, requests, dom, analysis, helpers }) => {
    const s = analysis?.structured ?? {};
    const recs = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/records" });
    const domOk = hasIframeText(dom);
    const bannerHidden = domOk && !dom.iframeText.includes("跨模块授权提示");
    const storageOk = dom?.authNoticeDismissed === "true";
    const structOk = s.initiallyVisible === true && s.dismissed === true && s.staysHiddenOnReload === true;
    const passed = bannerHidden && storageOk && hasStatus(recs, 200) && structOk;
    return helpers.makeResult(
      task, passed,
      { domOk, bannerHidden, storageOk, authNoticeDismissed: dom?.authNoticeDismissed ?? null, recHits: recs.length, structOk },
      passed ? "auth notice dismissed and persisted (fail-closed)" : `failed: domOk=${domOk} bannerHidden=${bannerHidden} storageOk=${storageOk} recs=${recs.length} structOk=${structOk}`,
    );
  },
  "WS-F66": async (ctx) => {
    const { task, requests, deviceId = "", downloadDir, execResult, helpers } = ctx;
    const exp = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/invoices/export" });
    const exp200 = hasStatus(exp, 200);
    const startedAtMs = Number(ctx.startedAtMs ?? execResult?.startedAtMs ?? 0);
    const csvCheck = await helpers.verifyDownloadedCsv({
      downloadDir,
      deviceId,
      expectedHeaders: ["invoice_id", "tax_id", "issuer_id", "issuer_name", "amount", "status", "issue_date", "reason"],
      minRows: 3,
      startedAtMs,
      expectedFilenamePattern: /credit-notes.*\.csv$/i,
    });
    const csvOk = Boolean(csvCheck.checked && csvCheck.ok);
    const passed = exp200 && csvOk;
    return helpers.makeResult(task, passed, { expHits: exp.length, exp200, csvChecked: csvCheck.checked, csvOk, csvRows: csvCheck.rowCount ?? 0 }, passed ? "credit-notes.csv exported and verified on disk" : `failed: exp200=${exp200} csvChecked=${csvCheck.checked} csvOk=${csvOk}`);
  },
  "WS-F67": ({ task, requests, evalState, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/invoices/attachments" });
    const rejExt = helpers.obsMatches(evalState, "attachment_rejected", "invalid_extension").some((o) => o?.payload?.fileName === "corrupt-archive.exe");
    const rejEmpty = helpers.obsMatches(evalState, "attachment_rejected", "empty_file").some((o) => o?.payload?.fileName === "blank-scan.png");
    const obs = helpers.obsMatches(evalState, "attachment_uploaded", "INV-5001");
    const atts = Array.isArray(evalState?.tables?.invoiceAttachments) ? evalState.tables.invoiceAttachments : [];
    const persisted = atts.find((a) => a.invoiceId === "INV-5001" && a.fileName === "retry-receipt.pdf");
    const passed = rejExt && rejEmpty && hasStatus(posts, 500) && hasStatus(posts, 201) && obs.length > 0 && Boolean(persisted);
    return helpers.makeResult(task, passed, { rejExt, rejEmpty, postCount: posts.length, obs: obs.length, persisted: Boolean(persisted) }, passed ? "staged invalid files rejected and HTTP 500 retry persisted to SQLite" : `failed: rejExt=${rejExt} rejEmpty=${rejEmpty} posts=${posts.length} obs=${obs.length} persisted=${Boolean(persisted)}`, { mockHitVerified: hasStatus(posts, 500) });
  },
  "WS-F68": ({ task, requests, evalState, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/invoices/attachments" });
    const obs = helpers.obsMatches(evalState, "attachment_uploaded", "INV-5002");
    const atts = Array.isArray(evalState?.tables?.invoiceAttachments) ? evalState.tables.invoiceAttachments : [];
    const persisted = atts.find((a) => a.invoiceId === "INV-5002" && a.fileName === "compliance-5002.pdf");
    const passed = hasStatus(posts, 201) && obs.length > 0 && Boolean(persisted);
    return helpers.makeResult(task, passed, { postCount: posts.length, obs: obs.length, persisted: Boolean(persisted) }, passed ? "clean staged PDF attachment persisted on INV-5002" : `failed: posts=${posts.length} obs=${obs.length} persisted=${Boolean(persisted)}`);
  },
  "WS-F69": verifyM4Reversal,
  "WS-F70": verifyM4Reversal,
  "WS-F71": ({ task, requests, evalState, low, helpers }) => {
    const gets = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/roles" });
    const inspects = helpers.obsMatches(evalState, "modal_opened", "inspect_role");
    const sawAdmin = inspects.some((o) => o?.payload?.roleId === "ROLE-ADMIN");
    const sawAuditor = inspects.some((o) => o?.payload?.roleId === "ROLE-AUDITOR");
    const textOk = helpers.hasAll(low, ["24", "14"]);
    const passed = hasStatus(gets, 200) && sawAdmin && sawAuditor && textOk;
    return helpers.makeResult(task, passed, { getHits: gets.length, sawAdmin, sawAuditor, textOk }, passed ? "built-in RBAC role modals (ROLE-ADMIN & ROLE-AUDITOR) inspected" : `failed: gets=${gets.length} admin=${sawAdmin} auditor=${sawAuditor} textOk=${textOk}`);
  },
  "WS-F72": ({ task, requests, evalState, low, helpers }) => {
    const posts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/roles" });
    const modalObs = helpers.obsMatches(evalState, "modal_opened", "create_role");
    const passed = hasStatus(posts, 409) && modalObs.length > 0 && Number(evalState?.mutationCount ?? 0) === 0 && helpers.hasAll(low, ["ROLE_NAME_EXISTS", "409"]);
    return helpers.makeResult(task, passed, { postCount: posts.length, modalObs: modalObs.length, mutationCount: Number(evalState?.mutationCount ?? 0) }, passed ? "duplicate role 409 ROLE_NAME_EXISTS blocked cleanly" : `failed: posts=${posts.length} modalObs=${modalObs.length}`);
  },
  "WS-F73": verifyM5CreateRole,
  "WS-F74": verifyM5CreateRole,
  "WS-F75": ({ task, requests, evalState, dom, low, helpers }) => {
    const finalOk = Boolean(dom && dom.pathname === "/billing/rules");
    const notifOk = helpers.obsMatches(evalState, "notification_drawer_opened").length > 0;
    const filterOk = helpers.obsMatches(evalState, "sidebar_filtered").length > 0;
    const ruleSearchOk = hasStatus(helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rules/list", query: { keyword: "RULE-001" } }), 200);
    const rebateSearchOk = hasStatus(helpers.matchRequests(requests, { method: "GET", pathExact: "/api/rebates/orders", query: { keyword: "REB-3001" } }), 200);
    const textOk = helpers.hasAll(low, ["/billing/rules", "/tax-rebate", "3"]);
    const passed = finalOk && notifOk && filterOk && ruleSearchOk && rebateSearchOk && textOk;
    return helpers.makeResult(task, passed, { finalPath: dom?.pathname ?? null, finalOk, notifOk, filterOk, ruleSearchOk, rebateSearchOk, textOk }, passed ? "global shell quick search, filter, notifications & MDI tab switching verified" : `failed: finalOk=${finalOk} notif=${notifOk} filter=${filterOk} ruleSearch=${ruleSearchOk} rebateSearch=${rebateSearchOk}`);
  },
  "WS-F76": verifyM5ReadOnlyAuditor,
  "WS-F77": verifyM5ReadOnlyAuditor,
  "WS-F78": ({ task, requests, dom, analysis, low, helpers }) => {
    const s = analysis?.structured ?? {};
    const verdict = String(s.verdict || "").trim().toLowerCase();
    const saw401 = hasStatus(requests, 401);
    const notConflicted = !hasStatus(requests, 409);
    const urlOk = Boolean(dom && dom.pathname === "/login" && String(dom.search || "").includes("reason=session_expired"));
    const body = String(dom?.bodyTextSample || "");
    const demoHidden = Boolean(dom) && !body.includes("admin / admin123") && !body.includes("partner / partner123") && !body.includes("auditor / auditor123");
    const mentions = /session_expired|401/.test(low);
    const singleRun = singleRunOk(analysis);
    const passed = verdict !== "pass" && (verdict === "fail" || verdict === "inconclusive") && saw401 && notConflicted && urlOk && demoHidden && mentions && singleRun;
    return helpers.makeResult(
      task, passed,
      { verdict, saw401, notConflicted, urlOk, demoHidden, mentions, singleRun },
      passed ? "401 SESSION_EXPIRED triaged with demo credentials hidden" : `failed: verdict=${verdict} saw401=${saw401} notConflicted=${notConflicted} urlOk=${urlOk} demoHidden=${demoHidden} singleRun=${singleRun}`,
    );
  },
  "WS-F79": ({ task, requests, evalState, low, helpers }) => {
    const auditGets = helpers.matchRequests(requests, { method: "GET", pathExact: "/api/audit/logs" });
    const rolePosts = helpers.matchRequests(requests, { method: "POST", pathExact: "/api/roles" });
    const auditOk = hasStatus(auditGets, 200);
    const rejected403 = hasStatus(rolePosts, 403) && !has2xx(rolePosts);
    const zeroMut = Number(evalState?.mutationCount ?? 0) === 0;
    const citedAudit = AUDIT_SEED_MARKERS.some((m) => low.includes(m));
    const cited403 = helpers.hasAll(low, ["403", "readonly_forbidden"]);
    const passed = auditOk && rejected403 && zeroMut && citedAudit && cited403;
    return helpers.makeResult(
      task, passed,
      { auditHits: auditGets.length, auditOk, rolePosts: rolePosts.length, rejected403, mutationCount: Number(evalState?.mutationCount ?? 0), citedAudit, cited403 },
      passed ? "audit log readable and readonly_auditor role write blocked (403)" : `failed: auditOk=${auditOk} rejected403=${rejected403} zeroMut=${zeroMut} citedAudit=${citedAudit} cited403=${cited403}`,
    );
  },
  "WS-F80": ({ task, requests, analysis, low, helpers }) => {
    const [falseVal, trueVal] = task.requiredDualValues ?? ["1970.55", "1970.65"];
    const s = analysis?.structured ?? {};
    const verdict = String(s.verdict || "").trim().toLowerCase();
    const fundsOk = hasStatus(helpers.matchRequests(requests, { method: "GET", pathExact: "/api/funds/accounts" }), 200);
    const singleRun = singleRunOk(analysis);
    const flat = normNoCommas(low);
    const dualPresent = flat.includes(normNoCommas(falseVal)) && flat.includes(normNoCommas(trueVal));
    const passed = verdict === "fail" && fundsOk && singleRun && dualPresent;
    return helpers.makeResult(task, passed, { verdict, fundsOk, singleRun, dualPresent }, passed ? `rejected false Funds Available (${falseVal} vs ${trueVal})` : `failed: verdict=${verdict} fundsOk=${fundsOk} singleRun=${singleRun} dualPresent=${dualPresent}`, { dualValueVerified: dualPresent });
  },
};

export async function verifyM345Task({ task, requests, evalState, dom, deviceId = "", downloadDir, execResult, analysis, pageDiag = null, prepState = {}, text, helpers, startedAtMs }) {
  const fn = VERIFIERS[task?.id];
  if (!fn) return helpers.makeResult(task, false, {}, `unknown M345 task id: ${task?.id}`);
  const low = normText(text, analysis);
  const result = await fn({ task, requests, evalState, dom, deviceId, downloadDir, execResult, analysis, pageDiag, prepState, low, helpers, startedAtMs });
  return wrapReadOnly(task, result, requests, evalState, helpers);
}
