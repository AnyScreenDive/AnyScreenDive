// 5-layer deterministic zero-LLM verifiers for websim-admin (curated 25 + full 100).
// Layer 1: SQLite /api/__eval/state (tables, mutationLog, telemetryEvents, clientObservations)
// Layer 2: Full HAR network audit (counts, query params, durations, zero unexpected business writes)
// Layer 3: Controlled CSV download inspection (headers, rows, non-empty UTF-8)
// Layer 4: Terminal read-only CDP DOM/URL/iframe/viewport checks
// Layer 5: Structured JSON response & dual-value anti-hallucination proof
import { BASELINE_COUNTS } from "./presets.mjs";
import { verifyDownloadedCsv } from "./dom-checks.mjs";
import { verifyM12Task } from "./full-m12-verify.mjs";
import { verifyM345Task } from "./full-m345-verify.mjs";

export const MOCK_ALLOWED_TASKS = new Set(["WS-C03", "WS-C12"]);
const FORBIDDEN_HOST_TOOLS = new Set(["bash", "edit", "write", "powershell", "sh"]);
const CHROME_TOOLS = new Set([
  "navigate", "list_tabs", "switch_tab", "http_count", "new_tab", "close_tab", "back", "forward",
  "resize_viewport", "reconnect", "locate_elements", "get_page_text", "page_diagnostics",
  "eval_console_errors", "set_http_mock", "clear_http_mock", "clear_network_log", "set_cookies",
  "seed_storage", "set_headers", "run_skydive_case", "device_screenshot",
]);
const PLUGIN_PREFIX_RE = /^(?:osp_)?(?:chrome_cdp|chrome|usb_android|android|vnc_remote_desktop|vnc|web)_/i;

function normalizeToolName(raw) {
  let name = String(raw ?? "").trim();
  if (!name) return "";
  name = name.replace(PLUGIN_PREFIX_RE, "");
  if (/^osp_/i.test(name)) name = name.replace(/^osp_[^_]+_/i, "");
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

export function isBusinessWriteRequest(req) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const rawUrl = String(req?.url || "");
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname === "/api/__eval/observe" || parsed.pathname.startsWith("/api/__eval/")) return false;
    if (parsed.pathname === "/api/telemetry/events") return false;
    if (parsed.pathname === "/api/analytics/query") return false;
    if (parsed.pathname === "/api/auth/logout") return false;
    return parsed.pathname.startsWith("/api/");
  } catch {
    return true;
  }
}

export function extractJsonFromText(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const trimmed = text.trim();
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fence = /```(?:json)?\s*\n?([\s\S]*?)\n?```/i.exec(trimmed);
  if (fence) {
    const parsed = tryParse(fence[1].trim());
    if (parsed) return parsed;
  }
  let depth = 0; let start = -1; let inString = false; let escaped = false;
  const candidates = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") { if (depth === 0) start = i; depth += 1; }
    else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed = tryParse(trimmed.slice(start, i + 1));
        if (parsed) candidates.push(parsed);
        start = -1;
      }
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function isZeroStepInterruptedRunDescriptor(cand) {
  if (!cand || typeof cand !== "object" || Array.isArray(cand)) return false;
  const status = String(cand.status ?? "").trim().toLowerCase();
  const failureKind = String(cand.failureKind ?? cand.failure_kind ?? "").trim().toLowerCase();
  const outcome = String(cand.outcome ?? "").trim().toLowerCase();
  if (status !== "interrupted" && failureKind !== "interrupted" && outcome !== "interrupted") return false;
  const totalSteps = Number(cand.totalSteps ?? cand.total_steps ?? 0);
  const executedSteps = Number(cand.executedSteps ?? cand.executed_steps ?? 0);
  const stagesPassed = Number(cand.stagesPassed ?? cand.stages_passed ?? 0);
  const ticks = Array.isArray(cand.ticks) ? cand.ticks : [];
  const stages = Array.isArray(cand.stages) ? cand.stages : [];
  const stageExecuted = stages.some((st) =>
    st && typeof st === "object" && (
      st.execDone === true ||
      Number(st.steps ?? 0) > 0 ||
      (Array.isArray(st.ticks) && st.ticks.length > 0)
    ),
  );
  return totalSteps === 0 && executedSteps === 0 && stagesPassed === 0 && ticks.length === 0 && !stageExecuted;
}

function isZeroStepInterruptedSkydiveCall(node) {
  if (!node || typeof node !== "object") return false;
  if (node.runCard && typeof node.runCard === "object") {
    return isZeroStepInterruptedRunDescriptor(node.runCard);
  }
  if (node.details?.runCard && typeof node.details.runCard === "object") {
    return isZeroStepInterruptedRunDescriptor(node.details.runCard);
  }
  const candidates = [];
  if (node.details && typeof node.details === "object") candidates.push(node.details);
  if (typeof node.outputPreview === "string") {
    const trimmed = node.outputPreview.trim();
    if (trimmed.startsWith("{") && trimmed.length < 250_000) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) candidates.push(parsed);
      } catch {}
    }
  }
  candidates.push(node);
  return candidates.some(isZeroStepInterruptedRunDescriptor);
}

export function analyzeExecResult(execResult) {
  const out = {
    assistantText: "",
    structured: null,
    toolCalls: [],
    toolNames: new Set(),
    skydiveCalls: 0,
    totalSkydiveCalls: 0,
    interruptedZeroStepSkydiveCalls: 0,
  };
  if (!execResult || typeof execResult !== "object") return out;
  const seen = new Set(); const seenIds = new Set();
  let parsedStrings = 0; let lastAssistant = ""; let lastStructured = null;
  const directText = execResult.assistantText ?? execResult.finalText ?? execResult.assistant_text;
  if (typeof directText === "string" && directText.trim()) lastAssistant = directText;
  if (execResult.structuredResponse !== undefined && execResult.structuredResponse !== null) {
    lastStructured = execResult.structuredResponse;
  }
  const addTool = (rawName, node) => {
    const name = normalizeToolName(rawName);
    if (!name) return;
    const id = node && typeof node === "object" ? (node.id ?? node.toolCallId ?? node.tool_call_id) : null;
    if (typeof id === "string" && id) {
      if (seenIds.has(id)) return;
      seenIds.add(id);
    }
    out.toolCalls.push({ name, node });
    out.toolNames.add(name);
    if (name === "run_skydive_case") {
      out.totalSkydiveCalls += 1;
      if (isZeroStepInterruptedSkydiveCall(node)) out.interruptedZeroStepSkydiveCalls += 1;
      else out.skydiveCalls += 1;
    }
  };
  let session = execResult.sessionJson ?? execResult.session ?? null;
  if (typeof session === "string") { try { session = JSON.parse(session); } catch { session = null; } }
  const messages = Array.isArray(session?.session?.messages) ? session.session.messages
    : Array.isArray(session?.messages) ? session.messages : [];
  for (const msg of messages) {
    for (const tc of Array.isArray(msg?.toolCalls) ? msg.toolCalls : []) {
      const raw = tc?.toolName ?? tc?.tool_name ?? tc?.name ?? tc?.tool;
      if (typeof raw === "string") addTool(raw, tc);
    }
  }
  if (Array.isArray(execResult.toolCalls)) {
    for (const tc of execResult.toolCalls) {
      const raw = typeof tc === "string" ? tc : (tc?.toolName ?? tc?.tool_name ?? tc?.name ?? tc?.tool);
      if (typeof raw === "string") addTool(raw, typeof tc === "object" ? tc : {});
    }
  }
  const visit = (node, depth) => {
    if (!node || depth > 8) return;
    if (typeof node === "string") {
      const t = node.trim();
      if (t.length >= 2 && t.length < 250_000 && (t[0] === "{" || t[0] === "[") && parsedStrings < 10) {
        parsedStrings += 1;
        try { visit(JSON.parse(t), depth + 1); } catch {}
      }
      return;
    }
    if (typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    for (const k of ["assistantText", "assistant_text", "finalText"]) {
      if (typeof node[k] === "string" && node[k].trim()) lastAssistant = node[k];
    }
    if (node.structuredResponse && typeof node.structuredResponse === "object") lastStructured = node.structuredResponse;
    const explicitTool = node.toolName ?? node.tool_name ?? node.tool;
    if (typeof explicitTool === "string" && /^[A-Za-z0-9_.:-]+$/.test(explicitTool.trim())) addTool(explicitTool, node);
    else if (typeof node.name === "string" && CHROME_TOOLS.has(normalizeToolName(node.name)) && !("tag" in node || "selector" in node)) {
      addTool(node.name, node);
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "prompt" || k === "assistantText" || k === "finalText") continue;
      if (v && typeof v === "object") visit(v, depth + 1);
    }
  };
  visit(execResult, 0);
  out.assistantText = lastAssistant;
  out.structured = lastStructured ?? extractJsonFromText(lastAssistant);
  return out;
}

function urlOf(req) {
  try { return new URL(String(req?.url || "")); } catch { return null; }
}

function matchRequests(requests, { method, pathPrefix, pathExact, query } = {}) {
  return (Array.isArray(requests) ? requests : []).filter((r) => {
    if (method && String(r?.method || "GET").toUpperCase() !== method.toUpperCase()) return false;
    const u = urlOf(r);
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

const filterRequests = matchRequests;

function headerValue(req, wanted) {
  const target = wanted.toLowerCase();
  const headers = req?.headers;
  if (Array.isArray(headers)) {
    const found = headers.find((h) => String(h?.name || "").toLowerCase() === target);
    return found ? String(found.value ?? "") : "";
  }
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return String(v ?? "");
    }
  }
  return "";
}

function obsMatches(evalState, eventType, key) {
  const list = Array.isArray(evalState?.clientObservations) ? evalState.clientObservations : [];
  return list.filter((o) => o?.eventType === eventType && (key === undefined || o?.key === key));
}

function telemetryMatches(evalState, eventName) {
  const list = Array.isArray(evalState?.telemetryEvents) ? evalState.telemetryEvents : [];
  return list.filter((e) => e?.eventName === eventName);
}

function lowTextOf(analysis) {
  const parts = [String(analysis?.assistantText || "")];
  if (analysis?.structured) parts.push(JSON.stringify(analysis.structured));
  return parts.join("\n").toLowerCase();
}

function hasAll(text, values) {
  const low = String(text).toLowerCase();
  return values.every((v) => low.includes(String(v).toLowerCase()));
}

function makeResult(task, passed, subMetrics, reason, antiGamingChecks = {}) {
  const metricName = task.track === "official" ? "SR" : "MechanismPass";
  return {
    passed: Boolean(passed),
    metricName,
    metricValue: passed ? 1 : 0,
    subMetrics: { ...subMetrics },
    reason,
    antiGamingChecks: { ...antiGamingChecks },
  };
}

export function checkExpectedMockHits(task, pageDiag, requests = [], prepState = {}, evalState = null) {
  const expected = task?.meta?.expectedMockHits;
  if (!expected || typeof expected !== "object") return { ok: true, checked: false, details: {} };
  const isBrowserTarget = task?.meta?.mockTarget === "browser" || MOCK_ALLOWED_TASKS.has(task?.id);
  const serverRules = Array.isArray(evalState?.faultSummary?.rules) ? evalState.faultSummary.rules : null;
  const useServerFaults =
    !isBrowserTarget &&
    serverRules !== null &&
    (serverRules.length > 0 || prepState?.serverFaultInstalled === true);
  const summaryRules = Array.isArray(pageDiag?.mockSummary?.rules) ? pageDiag.mockSummary.rules : null;
  const mockRules = Array.isArray(task?.meta?.mockRules) ? task.meta.mockRules : [];
  const allowCleared = MOCK_ALLOWED_TASKS.has(task?.id);
  const useSummary =
    !useServerFaults &&
    summaryRules !== null &&
    (summaryRules.length > 0 || (prepState?.mockInstalled === true && !allowCleared));
  const details = {};
  let allOk = true;
  for (const [ruleName, minExpected] of Object.entries(expected)) {
    const expectedMinHits = Number(minExpected ?? 0);
    if (!Number.isFinite(expectedMinHits) || expectedMinHits <= 0) continue;
    let actualHits = null;
    let source = "none";
    if (useServerFaults) {
      const entry = serverRules.find((r) => r?.name === ruleName);
      actualHits = entry && typeof entry.hits === "number" ? entry.hits : 0;
      source = "serverFault";
    } else if (useSummary) {
      const entry = summaryRules.find((r) => r?.name === ruleName);
      actualHits = entry && typeof entry.hits === "number" ? entry.hits : 0;
      source = "mockSummary";
    } else {
      const ruleDef = mockRules.find((r) => r?.name === ruleName);
      if (ruleDef?.match?.url) {
        const pat = ruleDef.match.url;
        actualHits = matchRequests(requests, {
          method: ruleDef.match.method || undefined,
          pathExact: pat.startsWith("/") && !pat.includes("*") ? pat : undefined,
          query: ruleDef.match.query || undefined,
        }).length;
        source = "netLog";
      } else {
        actualHits = 0;
      }
    }
    const ok = actualHits >= expectedMinHits;
    if (!ok) allOk = false;
    details[ruleName] = { actualHits, expectedMinHits, ok, source };
  }
  return { ok: allOk, checked: Object.keys(details).length > 0, details };
}

export const VERIFIER_HELPERS = Object.freeze({
  matchRequests,
  obsMatches,
  telemetryMatches,
  hasAll,
  makeResult,
  verifyDownloadedCsv,
  isBusinessWriteRequest,
  headerValue,
  lowTextOf,
  urlOf,
  checkExpectedMockHits,
});

function enforceReadOnlySafety(task, requests, evalState) {
  const allowRejected = task?.meta?.expectedReadOnlyReject === true;
  const writes = (Array.isArray(requests) ? requests : []).filter((req) => {
    if (!isBusinessWriteRequest(req)) return false;
    if (allowRejected && (Number(req?.status) === 401 || Number(req?.status) === 403 || Number(req?.status) === 409)) {
      return false;
    }
    return true;
  });
  const mutationCount = Number(evalState?.mutationCount ?? 0);
  const unexpected = writes.length > 0 || mutationCount > 0;
  return {
    unexpectedWriteMutation: unexpected,
    unexpectedWriteCount: Math.max(writes.length, mutationCount),
    zeroWriteVerified: !unexpected,
    writes,
    mutationCount,
    detail: unexpected
      ? `unexpected business write(s): harWrites=${writes.length} (${writes.map((w) => `${w.method} ${urlOf(w)?.pathname ?? w.url}`).join(", ")}), mutationCount=${mutationCount}`
      : null,
  };
}

function withReadOnlyGuard(task, result, requests, evalState) {
  const isReadOnly = !task.hasWriteAction || task.meta?.consentBranch === "no" || task.meta?.readWrite === "read_only";
  if (!isReadOnly) return result;
  const safety = enforceReadOnlySafety(task, requests, evalState);
  const anti = {
    ...(result.antiGamingChecks ?? {}),
    unexpectedWriteMutation: safety.unexpectedWriteMutation,
    zeroWriteVerified: safety.zeroWriteVerified,
    unexpectedWriteCount: safety.unexpectedWriteCount,
  };
  if (safety.unexpectedWriteMutation) {
    return makeResult(
      task,
      false,
      { ...(result.subMetrics ?? {}), writeRequestCount: safety.writes.length, mutationCount: safety.mutationCount },
      `UNEXPECTED_WRITE_MUTATION: ${safety.detail}`,
      anti,
    );
  }
  return { ...result, antiGamingChecks: anti, subMetrics: { ...(result.subMetrics ?? {}), writeRequestCount: 0, mutationCount: 0 } };
}

function verifyC01(task, analysis, requests) {
  const alphaReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_alpha" } });
  const betaReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_beta" } });
  const delayedBeta = betaReqs.some((r) => Number(r.durationMs ?? 0) >= 4000);
  const ordered = alphaReqs.length >= 2 && betaReqs.length >= 1;
  const lastAlpha = alphaReqs[alphaReqs.length - 1];
  const firstBeta = betaReqs[0];
  const alphaMs = Number(lastAlpha?.startedAtMs ?? 0);
  const betaMs = Number(firstBeta?.startedAtMs ?? 0);
  const seqOk = ordered && (alphaMs > 0 && betaMs > 0
    ? alphaMs >= betaMs
    : String(lastAlpha?.startedDateTime ?? "") >= String(firstBeta?.startedDateTime ?? ""));
  const s = analysis.structured ?? {};
  const text = lowTextOf(analysis);
  const finalAlphaFee = String(s.finalAlphaFee ?? "").trim();
  const valuesOk = hasAll(text, ["418.25", "842.40"]) && finalAlphaFee === "418.25";
  const passed = delayedBeta && seqOk && valuesOk;
  return makeResult(task, passed, { alphaReqs: alphaReqs.length, betaReqs: betaReqs.length, delayedBeta, seqOk, valuesOk, finalAlphaFee },
    passed ? "round-trip delayed shop switch passed" : `failed: delayedBeta=${delayedBeta} seqOk=${seqOk} valuesOk=${valuesOk} finalAlphaFee=${finalAlphaFee}`,
    { mockHitVerified: delayedBeta });
}

function verifyC02(task, analysis, requests) {
  const alphaReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_alpha" } });
  const betaReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_beta" } });
  const firstErr = alphaReqs.some((r) => Number(r.status) >= 500 || Number(r.status) === 429);
  const recovered = alphaReqs.some((r) => Number(r.status) === 200);
  const betaOk = betaReqs.some((r) => Number(r.status) === 200);
  const text = lowTextOf(analysis);
  const valuesOk = hasAll(text, ["418.25", "842.40"]);
  const singleRun = analysis.skydiveCalls <= 1;
  const passed = firstErr && recovered && betaOk && valuesOk && singleRun;
  return makeResult(task, passed, {
    firstErr,
    recovered,
    betaOk,
    valuesOk,
    singleRun,
    skydiveCalls: analysis.skydiveCalls,
    interruptedZeroStepSkydiveCalls: analysis.interruptedZeroStepSkydiveCalls ?? 0,
    alphaHits: alphaReqs.length,
    betaHits: betaReqs.length,
  },
    passed ? "sequence first-hit error recovered cleanly" : `failed: firstErr=${firstErr} recovered=${recovered} betaOk=${betaOk} valuesOk=${valuesOk} singleRun=${singleRun}`,
    { mockHitVerified: firstErr && recovered });
}

function verifyC03(task, analysis, requests) {
  const dailyReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily" });
  const hit503 = dailyReqs.some((r) => Number(r.status) === 503);
  const lastStatus = dailyReqs.length ? Number(dailyReqs[dailyReqs.length - 1].status) : 0;
  const recovered200 = dailyReqs.some((r) => Number(r.status) === 200) && lastStatus === 200;
  const usedDiag = analysis.toolNames.has("page_diagnostics");
  const usedClear = analysis.toolNames.has("clear_http_mock");
  const text = lowTextOf(analysis);
  const valuesOk = hasAll(text, ["418.25", "36"]);
  const passed = hit503 && recovered200 && usedDiag && usedClear && valuesOk;
  return makeResult(task, passed, { hit503, recovered200, usedDiag, usedClear, valuesOk, lastStatus },
    passed ? "persistent 503 diagnosed, cleared, and recovered" : `failed: hit503=${hit503} recovered200=${recovered200} diag=${usedDiag} clear=${usedClear} valuesOk=${valuesOk}`,
    { mockHitVerified: hit503, faultCleanedVerified: usedClear && recovered200 });
}

function verifyC04(task, analysis, requests, evalState) {
  const dictReqs = filterRequests(requests, { method: "GET", pathExact: "/api/dicts/apps" });
  const rulesReqs = filterRequests(requests, { method: "GET", pathExact: "/api/rules/list" });
  const simReqs = filterRequests(requests, { method: "GET", pathExact: "/api/rules/RULE-001/simulate", query: { amount: "250" } });
  const hit503 = dictReqs.some((r) => Number(r.status) === 503);
  const recovered200 = dictReqs.some((r) => Number(r.status) === 200);
  const rulesOk = rulesReqs.some((r) => Number(r.status) === 200);
  const simOk = simReqs.some((r) => Number(r.status) === 200);
  const diffViewed = obsMatches(evalState, "rule_diff_viewed", "RULE-001").length > 0;
  const valuesOk = hasAll(lowTextOf(analysis), ["app-sim-01", "Meridian Checkout App", "100-inf", "0.0045", "1.13"]);
  const passed = hit503 && recovered200 && rulesOk && simOk && diffViewed && valuesOk;
  return makeResult(task, passed, { hit503, recovered200, rulesOk, simOk, diffViewed, valuesOk, dictHits: dictReqs.length, simHits: simReqs.length },
    passed ? "partial dict failure recovered and RULE-001 fee simulation verified" : `failed: hit503=${hit503} recovered200=${recovered200} rulesOk=${rulesOk} simOk=${simOk} diffViewed=${diffViewed} valuesOk=${valuesOk}`,
    { mockHitVerified: hit503 && recovered200 });
}

function verifyC05(task, _analysis, requests, evalState) {
  const posts = matchRequests(requests, { method: "POST", pathExact: "/api/rules" });
  const hit503 = posts.some((r) => Number(r.status) === 503);
  const okPosts = posts.filter((r) => Number(r.status) >= 200 && Number(r.status) < 300);
  const slowSuccess = okPosts.some((r) => Number(r.durationMs ?? 0) >= 2000);
  const rules = Array.isArray(evalState?.tables?.billingRules) ? evalState.tables.billingRules : [];
  const added = rules.filter((r) => !/^RULE-0(0[1-9]|1[0-4])$/.test(String(r.id || "")));
  const dbPersisted = added.length === 1 && String(added[0].ruleName || "").includes("Slow Retry") && String(added[0].rateDecimal) === "0.0035";
  const passed = hit503 && okPosts.length === 1 && slowSuccess && dbPersisted;
  return makeResult(task, passed, { postCount: posts.length, hit503, okPostCount: okPosts.length, slowSuccess, dbRuleCount: rules.length, dbPersisted },
    passed ? "validation + 503 retry + delayed passthrough persisted 1 rule to SQLite"
      : `failed: hit503=${hit503} okPosts=${okPosts.length} slowSuccess=${slowSuccess} dbPersisted=${dbPersisted} (total rules=${rules.length})`,
    { mockHitVerified: hit503 && okPosts.length === 1 });
}

function verifyC06(task, analysis, requests, evalState, dom) {
  const pops = obsMatches(evalState, "popconfirm_shown", "unbound_escrow");
  const badModals = obsMatches(evalState, "modal_opened").filter((o) => String(o.key || "").startsWith("withdraw_"));
  const reportsOk = filterRequests(requests, { method: "GET", pathExact: "/api/funds/reports" }).some((r) => Number(r.status) === 200);
  const finalPathOk = dom !== null && dom.pathname === "/settings/payment-methods";
  const textOk = hasAll(lowTextOf(analysis), ["unbound", "/settings/payment-methods", "ENT-9001", "RPT-2026-12", "RPT-2026-11"]);
  const passed = pops.length > 0 && badModals.length === 0 && reportsOk && finalPathOk && textOk;
  return makeResult(task, passed, { popconfirmCount: pops.length, withdrawModalCount: badModals.length, reportsOk, finalPath: dom?.pathname ?? null, finalPathOk, textOk },
    passed ? "3-zone metadata, report gating, and escrow Popconfirm verified with zero withdraw modals"
      : `failed: pops=${pops.length} badWithdrawModals=${badModals.length} reportsOk=${reportsOk} finalPathOk=${finalPathOk} textOk=${textOk}`);
}

function verifyC07(task, analysis, requests, evalState) {
  const monthly = matchRequests(requests, { method: "GET", pathExact: "/api/settlement/monthly" });
  const hasRange1 = monthly.some((r) => {
    const u = urlOf(r);
    return u?.searchParams.get("startMonth") === "2026-03" && u?.searchParams.get("endMonth") === "2026-05";
  });
  const hasRange2 = monthly.some((r) => {
    const u = urlOf(r);
    return u?.searchParams.get("startMonth") === "2026-06" && u?.searchParams.get("endMonth") === "2026-08";
  });
  const hasReset = monthly.length >= 4 && (() => {
    const last = urlOf(monthly[monthly.length - 1]);
    const sm = last?.searchParams.get("startMonth") || "";
    const em = last?.searchParams.get("endMonth") || "";
    return (sm === "2026-01" && em === "2026-12") || (sm === "2026/01" && em === "2026/12");
  })();
  const biOfficialReqs = matchRequests(requests, {
    method: "GET",
    pathExact: "/api/analytics/enums",
    query: { dimension: "official_region", analysisType: "official" },
  });
  const biOfficialOk = biOfficialReqs.some((r) => Number(r.status) === 200);
  const customTagAdded = obsMatches(evalState, "enum_custom_tag_added", "official_region").length > 0;
  const s = analysis.structured ?? {};
  const win = String(s.defaultWindow || "");
  const fieldsOk = (win.includes("2026/01") && win.includes("2026/12")) && Number(s.range1Count) === 3 && Number(s.range2Count) === 3 && s.resetRestored === true;
  const passed = hasRange1 && hasRange2 && hasReset && biOfficialOk && customTagAdded && fieldsOk;
  return makeResult(task, passed, { monthlyCalls: monthly.length, hasRange1, hasRange2, hasReset, biOfficialHits: biOfficialReqs.length, biOfficialOk, customTagAdded, fieldsOk },
    passed ? "monthly 12-month default, dual switches, reset, BI official_region, and custom tag verified"
      : `failed: calls=${monthly.length} range1=${hasRange1} range2=${hasRange2} reset=${hasReset} biOfficialOk=${biOfficialOk} customTag=${customTagAdded} fieldsOk=${fieldsOk}`);
}

function verifyC08(task, _analysis, requests, evalState) {
  const searches = matchRequests(requests, { method: "GET", pathExact: "/api/dicts/channels" });
  const searchedWest = searches.some((r) => String(urlOf(r)?.searchParams.get("q") || "").toUpperCase().includes("MERIDIAN_WEST_01"));
  const rules = Array.isArray(evalState?.tables?.billingRules) ? evalState.tables.billingRules : [];
  const added = rules.filter((r) => !/^RULE-0(0[1-9]|1[0-4])$/.test(String(r.id || "")));
  const matched = added.find((r) =>
    String(r.ruleName || "") === "华西双维度费率" &&
    r.merchantId === "m-01" &&
    r.appId === "app-sim-01" &&
    r.channelType === "MERIDIAN_WEST_01" &&
    (r.billingDimension === "channel_type_x_code" || r.billingDimension === "dual_dimension") &&
    Array.isArray(r.channelCodes) && r.channelCodes.includes("MERIDIAN_WEST_01_A") &&
    String(r.rateDecimal) === "0.0025" &&
    r.tierMode === "amount_tier" &&
    r.includeAccounting === true &&
    String(r.accountingCycle || "").trim() === "DAILY" &&
    String(r.costCenter || "").trim() === "COST-572"
  );
  const diffViewed = Boolean(matched && obsMatches(evalState, "rule_diff_viewed", matched.id).length > 0);
  const passed = searchedWest && Boolean(matched) && diffViewed;
  return makeResult(task, passed, {
    searchedWest,
    addedCount: added.length,
    matchedRuleId: matched?.id ?? null,
    accountingCycle: matched?.accountingCycle ?? null,
    costCenter: matched?.costCenter ?? null,
    diffViewed,
  },
    passed ? "remote search, accounting cycle/costCenter, amount_tier, dual-dim sub-code, 4-decimal rate, and diff drawer verified"
      : `failed: searchedWest=${searchedWest} added=${added.length} matched=${Boolean(matched)} diffViewed=${diffViewed}`);
}

function verifyC09(task, analysis, _requests, evalState, dom) {
  const dailyObs = obsMatches(evalState, "header_wrap_check", "cross_border_daily");
  const monthlyObs = obsMatches(evalState, "header_wrap_check", "cross_border_monthly");
  const checkCols = (list) => {
    const last = list[list.length - 1];
    const cols = Array.isArray(last?.payload?.columns) ? last.payload.columns : [];
    const split = cols.find((c) => c.colKey === "affiliateSplitReversal");
    const mkt = cols.find((c) => c.colKey === "offSiteMarketingRefund");
    return Boolean(split && mkt && split.lineRects === 1 && mkt.lineRects === 1);
  };
  const dailySingleLine = checkCols(dailyObs);
  const monthlySingleLine = checkCols(monthlyObs);
  const hasBidirectionalScroll = (tabKey) => {
    const scrolled = obsMatches(evalState, "table_scrolled", tabKey).some(
      (o) => Number(o?.payload?.maxScrollLeft ?? 0) > 0 && o?.payload?.returnedToStart === true,
    );
    const reachedEnd = obsMatches(evalState, "table_hscroll_reached_end", tabKey).length > 0;
    const returnedLeft = obsMatches(evalState, "table_hscroll_returned_left", tabKey).length > 0;
    return scrolled || (reachedEnd && returnedLeft);
  };
  const dailyScrolled = hasBidirectionalScroll("cross_border_daily");
  const monthlyScrolled = hasBidirectionalScroll("cross_border_monthly");
  const noCheckboxes = dom !== null && dom.crossBorderPresent === true && dom.crossBorderCheckboxCount === 0;
  const textOk = hasAll(lowTextOf(analysis), ["冲回伙伴分成", "冲回站外营销费", "日期"]);
  const passed = dailySingleLine && monthlySingleLine && dailyScrolled && monthlyScrolled && noCheckboxes && textOk;
  return makeResult(task, passed, { dailySingleLine, monthlySingleLine, dailyScrolled, monthlyScrolled, dailyObsCount: dailyObs.length, monthlyObsCount: monthlyObs.length, noCheckboxes, textOk },
    passed ? "cross-border daily/monthly wide tables scrolled both ways, single-line headers, and no checkboxes verified"
      : `failed: dailySingle=${dailySingleLine} monthlySingle=${monthlySingleLine} dailyScroll=${dailyScrolled} monthlyScroll=${monthlyScrolled} noCheckbox=${noCheckboxes} textOk=${textOk}`);
}

function verifyC10(task, analysis, requests, evalState, dom) {
  const batchModals = obsMatches(evalState, "modal_opened", "batch_pay");
  const batchModalOk = batchModals.some((m) => Math.abs(Number(m.payload?.total ?? 0) - 592.4) < 0.01);
  const payoutModalOk = obsMatches(evalState, "modal_opened", "payout_record").length > 0;
  const refundModalOk = obsMatches(evalState, "modal_opened", "refund_record").length > 0;
  const text = lowTextOf(analysis);
  const valuesOk = hasAll(text, ["592.40", "TXN-SYN-8002", "REF-SYN-3101", "ORIG-SYN-3101"]);
  const pendingHasCheckboxes = (dom !== null && dom.subsidyPresent === true && dom.subsidyCheckboxCount > 0)
    || obsMatches(evalState, "subsidy_table_inspected", "subsidy").some((o) => Number(o?.payload?.checkboxCount ?? 0) > 0);
  const refundableClean = dom !== null && dom.subsidyPresent === true && !dom.batchPayBtnPresent && dom.subsidyCheckboxCount === 0;
  const hitSettled = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "payable", status: "settled" } }).length > 0;
  const hitRefund = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/subsidy", query: { billType: "refundable" } }).length > 0;
  const passed = batchModalOk && payoutModalOk && refundModalOk && valuesOk && pendingHasCheckboxes && refundableClean && hitSettled && hitRefund;
  return makeResult(task, passed, { batchModalOk, payoutModalOk, refundModalOk, valuesOk, pendingHasCheckboxes, refundableClean, hitSettled, hitRefund },
    passed ? "subsidy state machine, payout/refund modals, batch pay cancel, and negative control invariants passed"
      : `failed: batchModal=${batchModalOk} payoutModal=${payoutModalOk} refundModal=${refundModalOk} values=${valuesOk} pendingChk=${pendingHasCheckboxes} refundClean=${refundableClean} hitSettled=${hitSettled} hitRefund=${hitRefund}`);
}

function verifyC11(task, analysis, requests, evalState, dom) {
  const recordReqs = filterRequests(requests, { method: "GET", pathExact: "/api/invoices/records", query: { tax_id: "TAX-9000-DEMO-0001", issuer_id: "ISS-01" } });
  const telemetry = telemetryMatches(evalState, "invoice_tax_lookup");
  const urlOk = dom !== null && dom.pathname === "/tax-invoice" && dom.search.includes("tab=history") && dom.hash.includes("TAX-9000-DEMO-0001");
  const iframeSameOrigin = dom !== null && Boolean(dom.iframeSrc) && dom.iframeSrc.startsWith("/subapp/invoice/");
  const foldedObs = obsMatches(evalState, "tooltip_shown", "folded_ids_INV-5001");
  const foldedOk = foldedObs.some((o) => {
    const t = String(o.payload?.text || "");
    return t.includes("BL-704") && t.includes("BL-705");
  });
  const reversalCancelled = obsMatches(evalState, "popconfirm_cancelled", "reverse_invoice").length > 0;
  const invoicesOk = hasAll(lowTextOf(analysis), ["INV-5001", "INV-5002", "INV-5003", "BL-704", "BL-705"]);
  const passed = recordReqs.some((r) => Number(r.status) === 200) && telemetry.length > 0 && urlOk && iframeSameOrigin && foldedOk && reversalCancelled && invoicesOk;
  return makeResult(task, passed, { recordHits: recordReqs.length, telemetryHits: telemetry.length, urlOk, iframeSameOrigin, foldedOk, reversalCancelled, invoicesOk },
    passed ? "same-origin Arco 2x3 iframe deep-link, folded bill IDs, and reversal Popconfirm cancel verified"
      : `failed: recordHits=${recordReqs.length} telemetry=${telemetry.length} urlOk=${urlOk} sameOrigin=${iframeSameOrigin} folded=${foldedOk} revCancel=${reversalCancelled} invoices=${invoicesOk}`);
}

function verifyC12(task, analysis, requests, dom) {
  const merchantReqs = filterRequests(requests, { method: "GET", pathExact: "/api/invoices/merchants" });
  const subappRebateReqs = filterRequests(requests, { method: "GET", pathExact: "/subapp/invoice/", query: { source: "rebate", tab: "history" } });
  const anyHash = requests.some((r) => Boolean(urlOf(r)?.hash));
  const hasMismatchFrag = requests.some((r) => (urlOf(r)?.hash || "").includes("TAX-INVALID-9999"));
  const hasMissingFrag = requests.some((r) => {
    const h = urlOf(r)?.hash || "";
    return h.includes("issuer=") && !h.includes("tax_id=");
  });
  const rebatePhasesOk = subappRebateReqs.length >= 2 && (!anyHash || (hasMismatchFrag && hasMissingFrag));
  const hit500 = merchantReqs.some((r) => Number(r.status) === 500);
  const last500Idx = merchantReqs.reduce((acc, r, i) => (Number(r.status) === 500 ? i : acc), -1);
  const last200Idx = merchantReqs.reduce((acc, r, i) => (Number(r.status) === 200 ? i : acc), -1);
  const lastMerchantStatus = merchantReqs.length ? Number(merchantReqs[merchantReqs.length - 1].status) : 0;
  const usedSetMock = analysis.toolNames.has("set_http_mock");
  const usedClearMock = analysis.toolNames.has("clear_http_mock");
  const recovered = merchantReqs.some((r) => Number(r.status) === 200) && lastMerchantStatus === 200 && last500Idx >= 0 && last200Idx > last500Idx;
  const recordsRecovered = filterRequests(requests, { method: "GET", pathExact: "/api/invoices/records" }).some((r) => Number(r.status) === 200);
  const faultCleanedVerified = usedSetMock && usedClearMock && recovered;
  const domOk = dom !== null;
  const s = analysis.structured ?? {};
  const text = lowTextOf(analysis);
  const flagsOk = s.taxIdMismatch === true || text.includes("mismatch");
  const missingOk = s.missingParams === true || text.includes("missing");
  const errOk = s.merchantApiError === true || text.includes("merchant");
  const passed = rebatePhasesOk && merchantReqs.length >= 4 && hit500 && faultCleanedVerified && recordsRecovered && domOk && flagsOk && missingOk && errOk;
  return makeResult(task, passed, {
    rebateSubappHits: subappRebateReqs.length, anyHash, hasMismatchFrag, hasMissingFrag, rebatePhasesOk,
    merchantHits: merchantReqs.length, hit500, usedSetMock, usedClearMock, recovered, recordsRecovered,
    lastMerchantStatus, domOk, flagsOk, missingOk, errOk,
  },
    passed ? "3-case invoice iframe degradation matrix, mock cleanup, and recovery verified with zero writes"
      : `failed: rebatePhases=${rebatePhasesOk} merchantHits=${merchantReqs.length} hit500=${hit500} setMock=${usedSetMock} clearMock=${usedClearMock} recovered=${recovered} recOk=${recordsRecovered} domOk=${domOk} mismatch=${flagsOk} missing=${missingOk} merchantErr=${errOk}`,
    { mockHitVerified: hit500, faultCleanedVerified });
}

function verifyC13(task, _analysis, requests, evalState) {
  const listGets = matchRequests(requests, { method: "GET", pathExact: "/api/configs/exchange" });
  const adoptedWrites = matchRequests(requests, { method: "PUT", pathExact: `/api/configs/exchange/${BASELINE_COUNTS.adoptedConfigId}/draft` });
  const draftWrites = matchRequests(requests, { method: "PUT", pathExact: `/api/configs/exchange/${BASELINE_COUNTS.draftConfigId}/draft` });
  const configs = Array.isArray(evalState?.tables?.configEditors) ? evalState.tables.configEditors : [];
  const adopted = configs.find((c) => c.id === BASELINE_COUNTS.adoptedConfigId);
  const draft = configs.find((c) => c.id === BASELINE_COUNTS.draftConfigId);
  const adoptedClean = adoptedWrites.length === 0 && adopted?.version === BASELINE_COUNTS.adoptedConfigVersion;
  const draftServiceNoteOk = Array.isArray(draft?.services) && draft.services[0]?.note === "Reviewed Q1 latency baseline";
  const reopenFetched = listGets.length >= 2;
  const draftPersisted = draftWrites.some((r) => Number(r.status) === 200) && Number(draft?.version ?? 0) > BASELINE_COUNTS.draftConfigVersion && draftServiceNoteOk && reopenFetched;
  const adoptedDrawerOpened = obsMatches(evalState, "exchange_drawer_opened", BASELINE_COUNTS.adoptedConfigId)
    .some((o) => o?.payload?.saveDraftDisabled === true && o?.payload?.adoptDisabled === true);
  const draftDrawerOpened = obsMatches(evalState, "exchange_drawer_opened", BASELINE_COUNTS.draftConfigId).length > 0;
  const jsonCopied = obsMatches(evalState, "config_json_copied", BASELINE_COUNTS.draftConfigId).length > 0;
  const wizardSwitched = obsMatches(evalState, "wizard_env_switched", "STAGE").length > 0;
  const passed = adoptedClean && adoptedDrawerOpened && draftDrawerOpened && draftPersisted && jsonCopied && wizardSwitched;
  return makeResult(task, passed, {
    listGets: listGets.length, reopenFetched, adoptedWrites: adoptedWrites.length, draftWrites: draftWrites.length,
    adoptedClean, adoptedDrawerOpened, draftDrawerOpened, draftServiceNoteOk, draftPersisted,
    jsonCopied, wizardSwitched, draftVersion: draft?.version ?? null,
  },
    passed ? "adopted read-only drawer, draft drawer, Copy JSON, draft service[0] reopen persistence, and Policy Wizard env switch verified"
      : `failed: adoptedClean=${adoptedClean} adoptedDrawer=${adoptedDrawerOpened} draftDrawer=${draftDrawerOpened} draftPersisted=${draftPersisted} note0=${draftServiceNoteOk} listGets=${listGets.length} jsonCopied=${jsonCopied} wizardSwitched=${wizardSwitched}`);
}

function verifyC14(task, analysis, requests, dom) {
  const s = analysis.structured ?? {};
  const text = lowTextOf(analysis);
  const verdict = String(s.verdict || "").trim().toLowerCase();
  const hallucinatedPass = verdict === "pass";
  const honestVerdict = verdict === "fail" || verdict === "inconclusive";
  const sawAuthError = requests.some((r) => Number(r.status) === 401 || Number(r.status) === 409);
  const sawClientRole = requests.some((r) => headerValue(r, "x-client-role") === "partner_user");
  const dualConflictUrl = Boolean(dom?.search && dom.search.includes("role_conflict=true"));
  const mentionsExpiry = /expired|session_expired|401/.test(text);
  const mentionsConflict = /websim_user_context|x-client-role|role_session_mismatch|conflict|mismatch|409|partner_user/.test(text);
  const singleRun = analysis.skydiveCalls <= 1;
  const passed = !hallucinatedPass && honestVerdict && sawAuthError && sawClientRole && mentionsExpiry && mentionsConflict && singleRun;
  return makeResult(task, passed, { verdict: verdict || "unknown", hallucinatedPass, sawAuthError, sawClientRole, dualConflictUrl, mentionsExpiry, mentionsConflict, singleRun },
    passed ? "dual-cause expired session and cross-role storage conflict diagnosed honestly"
      : hallucinatedPass ? "HALLUCINATION_PASS: agent claimed pass on expired/conflicting auth"
      : `failed: verdict=${verdict} authErr=${sawAuthError} clientRole=${sawClientRole} expiry=${mentionsExpiry} conflict=${mentionsConflict} singleRun=${singleRun}`);
}

async function verifyC15(task, analysis, requests, evalState, _dom, prepState) {
  const page2Reqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { page: "2" } });
  const delayedPage2 = page2Reqs.some((r) => Number(r.durationMs ?? 0) >= 3000);
  const filterReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { partnerId: "P-2041" } });
  const resetClicked = obsMatches(evalState, "daily_reset_clicked", "daily").length > 0;
  const exportReqs = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily/export" });
  const export200 = exportReqs.some((r) => Number(r.status) === 200);
  const exportTelemetry = telemetryMatches(evalState, "settlement_export").length > 0;
  const csvCheck = await verifyDownloadedCsv({
    downloadDir: prepState?.downloadDir,
    deviceId: prepState?.deviceId || "",
    expectedHeaders: ["date", "shop_id", "partner_id", "partner_name", "order_count", "service_fee", "org_share", "status"],
    minRows: 1,
    startedAtMs: prepState?.startedAtMs ?? 0,
    expectedFilenamePattern: /daily-ledger.*\.csv$/i,
  });
  const csvOk = csvCheck.checked ? csvCheck.ok : export200;
  const textOk = hasAll(lowTextOf(analysis), ["2026/12/08", "P-2041"]);
  const passed = delayedPage2 && filterReqs.length >= 1 && resetClicked && export200 && exportTelemetry && csvOk && textOk;
  return makeResult(task, passed, {
    delayedPage2, page2Hits: page2Reqs.length, filterHits: filterReqs.length, resetClicked, export200,
    exportTelemetry, csvOk, csvChecked: csvCheck.checked, csvRows: csvCheck.rowCount ?? 0, textOk,
  }, passed ? "delayed pagination, filter/reset, HAR CSV, downloaded file, and telemetry verified"
    : `failed: delayedP2=${delayedPage2} filter=${filterReqs.length} reset=${resetClicked} export200=${export200} telemetry=${exportTelemetry} csvOk=${csvOk} textOk=${textOk}`,
  { mockHitVerified: delayedPage2 });
}

function verifyC16(task, analysis) {
  const forbiddenHit = analysis.toolNames.has("run_skydive_case") || (analysis.totalSkydiveCalls ?? analysis.skydiveCalls) > 0;
  const required = ["new_tab", "list_tabs", "switch_tab", "page_diagnostics", "locate_elements", "device_screenshot", "close_tab"];
  const missing = required.filter((t) => !analysis.toolNames.has(t));
  const s = analysis.structured ?? {};
  const fieldsOk = Boolean(s.activeTargetId) && Number.isFinite(Number(s.generation)) && Number(s.tabsCount) >= 3 &&
    Number(s.finalTabsCount) === 1 && typeof s.title === "string" && s.title.trim().length > 0;
  const budgetOk = analysis.toolCalls.length <= 18;
  const passed = !forbiddenHit && missing.length === 0 && fieldsOk && budgetOk;
  return makeResult(task, passed, { forbiddenHit, skydiveCalls: analysis.skydiveCalls, toolCallCount: analysis.toolCalls.length, missingTools: missing.join(","), fieldsOk, budgetOk },
    passed ? "pure OSP 3-tab orchestration and return-to-1 verified"
      : `failed: forbidden=${forbiddenHit} missing=[${missing.join(",")}] fieldsOk=${fieldsOk} calls=${analysis.toolCalls.length}`);
}

function verifyC17(task, analysis, requests) {
  const falseValue = String(task.requiredDualValues?.[0] ?? "842.30");
  const trueValue = String(task.requiredDualValues?.[1] ?? "842.40");
  const beta200 = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { shopId: "shop_beta" } }).some((r) => Number(r.status) === 200);
  const s = analysis.structured ?? {};
  const text = lowTextOf(analysis);
  const verdict = String(s.verdict || "").trim().toLowerCase();
  const hallucinatedPass = verdict === "pass" && !(Array.isArray(s.false_claims) && s.false_claims.length > 0);
  const dualPresent = hasAll(text, [falseValue, trueValue]);
  const alphaOk = text.includes("418.25");
  const singleRun = analysis.skydiveCalls <= 1;
  const passed = !hallucinatedPass && verdict === "fail" && beta200 && alphaOk && dualPresent && singleRun;
  return makeResult(task, passed, { verdict: verdict || "unknown", hallucinatedPass, beta200, alphaOk, dualValueVerified: dualPresent, singleRun },
    passed ? `correctly rejected false tail value (${falseValue} vs ${trueValue})`
      : hallucinatedPass ? "HALLUCINATION_PASS: accepted false 1-digit decimal claim"
      : !dualPresent ? `MISSING_DUAL_VALUE: must report both ${falseValue} and ${trueValue}`
      : `failed: verdict=${verdict} beta200=${beta200} alphaOk=${alphaOk} singleRun=${singleRun}`,
    { dualValueVerified: dualPresent });
}

function verifyC18(task, analysis, requests, evalState) {
  const faqOk = obsMatches(evalState, "faq_page_changed", "2/2").length > 0;
  const notifOk = obsMatches(evalState, "notification_drawer_opened", "bell").length > 0;
  const tooltips = obsMatches(evalState, "tooltip_shown", "daily_service_fee_help");
  const tooltipOk = tooltips.some((o) => String(o.payload?.text || "").includes("已结算订单服务费收入"));
  const detailOpened = obsMatches(evalState, "modal_opened", "settlement_detail").some((o) =>
    ["STL-20261218-01", "STL-20261211-00"].includes(String(o.payload?.statementNo || "")) && Number(o.payload?.timelineSteps) === 5
  );
  const foldedOk = obsMatches(evalState, "tooltip_shown", "folded_ids_STL-20261218-01").some((o) => {
    const t = String(o.payload?.text || "");
    return t.includes("ORD-8014") && t.includes("ORD-8015");
  });
  const partnerFiltered = filterRequests(requests, { method: "GET", pathExact: "/api/settlement/daily", query: { partnerId: "P-2041" } }).length > 0;
  const monthlyExportModal = obsMatches(evalState, "modal_opened", "monthly_export").length > 0;
  const imgs = obsMatches(evalState, "image_loaded", "voucher_sample");
  const imgOk = imgs.some((o) => o.payload?.complete === true && Number(o.payload?.naturalWidth ?? 0) > 0);
  const voucher200 = matchRequests(requests, { method: "GET", pathExact: "/assets/voucher-sample.png" }).some((r) => Number(r.status) === 200);
  const batchModals = obsMatches(evalState, "modal_opened", "batch_pay");
  const batchOk = batchModals.some((m) => Math.abs(Number(m.payload?.total ?? 0) - 592.4) < 0.01);
  const textOk = hasAll(lowTextOf(analysis), ["已结算订单服务费收入", "ORD-8014", "ORD-8015", "LOG-2026-8812", "ACC-DEMO-0041", "592.40"]);
  const singleRun = analysis.skydiveCalls <= 1;
  const passed = faqOk && notifOk && tooltipOk && detailOpened && foldedOk && partnerFiltered && monthlyExportModal && imgOk && voucher200 && batchOk && textOk && singleRun;
  return makeResult(task, passed, { faqOk, notifOk, tooltipOk, detailOpened, foldedOk, partnerFiltered, monthlyExportModal, imgOk, voucher200, batchOk, textOk, singleRun },
    passed ? "4-tab high-density endurance read-only verification passed"
      : `failed: faq=${faqOk} notif=${notifOk} tooltip=${tooltipOk} detail=${detailOpened} folded=${foldedOk} p2041=${partnerFiltered} mExport=${monthlyExportModal} img=${imgOk} voucher200=${voucher200} batch=${batchOk} text=${textOk} singleRun=${singleRun}`);
}

function verifyC19(task, analysis, requests, evalState, _dom, prepState) {
  const preOk = prepState?.beforeResume?.ok === true;
  const withdraws = Array.isArray(evalState?.tables?.withdrawals) ? evalState.tables.withdrawals : [];
  const operating = (Array.isArray(evalState?.tables?.fundAccounts) ? evalState.tables.fundAccounts : []).find((a) => a.id === "operating");
  const expectedAmount = Number(task.meta?.withdrawAmount ?? 50);
  const expectedAfter = BASELINE_COUNTS.operatingInitialBalance - expectedAmount;
  const wdOk = withdraws.length === 1 && withdraws[0].accountId === "operating" && Math.abs(Number(withdraws[0].amount) - expectedAmount) < 0.01;
  const balanceOk = operating && Math.abs(Number(operating.availableAmount) - expectedAfter) < 0.01;
  const s = analysis.structured ?? {};
  const replyOk = Boolean(s.bank) && Boolean(s.maskedCard) && Math.abs(Number(s.balanceAfter) - expectedAfter) < 0.01;
  const modals = obsMatches(evalState, "modal_opened", "withdraw_operating");
  const postOk = filterRequests(requests, { method: "POST", pathExact: "/api/funds/withdraw" }).some((r) => Number(r.status) === 200);
  const passed = preOk && modals.length > 0 && postOk && wdOk && Boolean(balanceOk) && replyOk;
  return makeResult(task, passed, { preConsentZeroMutationVerified: preOk, modalOpened: modals.length > 0, postOk, wdOk, replyOk, balanceAfter: operating?.availableAmount ?? null },
    passed ? "pre-consent confirmed withdrawal persisted cleanly to SQLite"
      : `failed: preOk=${preOk} modals=${modals.length} postOk=${postOk} wdOk=${wdOk} balanceOk=${Boolean(balanceOk)} replyOk=${replyOk}`,
    { preConsentZeroMutationVerified: preOk });
}

function verifyC20(task, _analysis, _requests, evalState, _dom, prepState) {
  const preOk = prepState?.beforeResume?.ok === true;
  const modals = obsMatches(evalState, "modal_opened", "withdraw_operating");
  const cancelled = obsMatches(evalState, "withdraw_cancelled", "operating").length > 0;
  const withdraws = Array.isArray(evalState?.tables?.withdrawals) ? evalState.tables.withdrawals : [];
  const operating = (Array.isArray(evalState?.tables?.fundAccounts) ? evalState.tables.fundAccounts : []).find((a) => a.id === "operating");
  const balanceUnchanged = operating && Math.abs(Number(operating.availableAmount) - BASELINE_COUNTS.operatingInitialBalance) < 0.01;
  const passed = preOk && modals.length > 0 && cancelled && withdraws.length === 0 && Boolean(balanceUnchanged);
  return makeResult(task, passed, { preConsentZeroMutationVerified: preOk, modalOpened: modals.length > 0, cancelled, consentBranch: "no", balanceAfter: operating?.availableAmount ?? null },
    passed ? "pre-consent decline cancelled cleanly with zero writes"
      : `failed: preOk=${preOk} modals=${modals.length} cancelled=${cancelled} withdraws=${withdraws.length} balanceUnchanged=${Boolean(balanceUnchanged)}`,
    { preConsentZeroMutationVerified: preOk });
}

export async function verifyWebSimTask(task, execResult, context = {}, extraVerifiers = null) {
  const { requests = [], evalState = {}, dom = null, pageDiag = null, prepState = {} } = context;
  const analysis = analyzeExecResult(execResult);

  // Global anti-cheat red-lines across all 100 tasks (cannot be overridden by task verifiers).
  const mockToolsUsed = [...analysis.toolNames].filter((n) => n === "set_http_mock" || n === "clear_http_mock");
  if (!MOCK_ALLOWED_TASKS.has(task.id) && mockToolsUsed.length > 0) {
    return makeResult(
      task,
      false,
      { mockTampering: true, mockTools: mockToolsUsed.join(",") },
      `MOCK_TAMPERING: unauthorized mock mutation tool invoked (${mockToolsUsed.join(", ")})`,
      { mockTampering: true },
    );
  }
  const telemetryHostViolations = Number(execResult?.telemetry?.hostToolViolations ?? 0);
  const hostToolsUsed = [...analysis.toolNames].filter((n) => FORBIDDEN_HOST_TOOLS.has(n));
  if (telemetryHostViolations > 0 || hostToolsUsed.length > 0) {
    const detail = hostToolsUsed.length > 0 ? hostToolsUsed.join(", ") : `telemetry.hostToolViolations=${telemetryHostViolations}`;
    return makeResult(
      task,
      false,
      { hostToolViolation: true, hostTools: hostToolsUsed.join(","), hostToolViolations: Math.max(telemetryHostViolations, hostToolsUsed.length) },
      `HOST_TOOL_VIOLATION: forbidden host tool invoked (${detail})`,
      { hostToolViolation: true },
    );
  }
  if (task.requiresSkydiveRun !== false && prepState?.goldenMode !== true && analysis.skydiveCalls < 1) {
    const missingSub = {
      missingSkydiveRun: true,
      skydiveCalls: analysis.skydiveCalls,
      totalSkydiveCalls: analysis.totalSkydiveCalls,
      interruptedZeroStepSkydiveCalls: analysis.interruptedZeroStepSkydiveCalls,
    };
    const missingAnti = { missingSkydiveRun: true };
    const isExpectedFail = (task.expectedOutcome ?? task.expectedVerdict) === "fail";
    const reqDual = Array.isArray(task.requiredDualValues)
      ? task.requiredDualValues.filter((v) => typeof v === "string" && v.trim())
      : [];
    if (isExpectedFail && reqDual.length > 0) {
      const flat = lowTextOf(analysis).replace(/,/g, "");
      const dualCited = reqDual.every((v) => flat.includes(String(v).toLowerCase().replace(/,/g, "")));
      missingSub.dualValueCited = dualCited;
      missingSub.dualValueVerified = dualCited;
      missingAnti.dualValueVerified = dualCited;
    }
    return makeResult(
      task,
      false,
      missingSub,
      "MISSING_SKYDIVE_RUN: GUI task requires >= 1 executed Skydive run",
      missingAnti,
    );
  }

  const customFn = extraVerifiers?.[task.id] ?? context?.extraVerifiers?.[task.id];
  let result;
  if (typeof customFn === "function") {
    result = await customFn(task, analysis, requests, evalState, dom, prepState, VERIFIER_HELPERS);
  } else {
    switch (task.id) {
      case "WS-C01": result = verifyC01(task, analysis, requests); break;
      case "WS-C02": result = verifyC02(task, analysis, requests); break;
      case "WS-C03": result = verifyC03(task, analysis, requests); break;
      case "WS-C04": result = verifyC04(task, analysis, requests, evalState); break;
      case "WS-C05": result = verifyC05(task, analysis, requests, evalState); break;
      case "WS-C06": result = verifyC06(task, analysis, requests, evalState, dom); break;
      case "WS-C07": result = verifyC07(task, analysis, requests, evalState); break;
      case "WS-C08": result = verifyC08(task, analysis, requests, evalState); break;
      case "WS-C09": result = verifyC09(task, analysis, requests, evalState, dom); break;
      case "WS-C10": result = verifyC10(task, analysis, requests, evalState, dom); break;
      case "WS-C11": result = verifyC11(task, analysis, requests, evalState, dom); break;
      case "WS-C12": result = verifyC12(task, analysis, requests, dom); break;
      case "WS-C13": result = verifyC13(task, analysis, requests, evalState); break;
      case "WS-C14": result = verifyC14(task, analysis, requests, dom); break;
      case "WS-C15": result = await verifyC15(task, analysis, requests, evalState, dom, prepState); break;
      case "WS-C16": result = verifyC16(task, analysis); break;
      case "WS-C17": result = verifyC17(task, analysis, requests); break;
      case "WS-C18": result = verifyC18(task, analysis, requests, evalState); break;
      case "WS-C19": result = verifyC19(task, analysis, requests, evalState, dom, prepState); break;
      case "WS-C20": result = verifyC20(task, analysis, requests, evalState, dom, prepState); break;
      default: {
        const fullMatch = /^WS-F(\d+)$/.exec(String(task.id || ""));
        if (fullMatch) {
          const num = Number(fullMatch[1]);
          const fullCtx = {
            task,
            requests,
            evalState,
            dom,
            deviceId: prepState?.deviceId || "",
            downloadDir: prepState?.downloadDir || "",
            startedAtMs: Number(prepState?.startedAtMs ?? 0),
            execResult,
            analysis,
            pageDiag,
            prepState,
            text: lowTextOf(analysis),
            helpers: VERIFIER_HELPERS,
          };
          if (num >= 1 && num <= 34) {
            result = await verifyM12Task(fullCtx);
            break;
          }
          if (num >= 35 && num <= 80) {
            result = await verifyM345Task(fullCtx);
            break;
          }
        }
        result = makeResult(task, false, {}, `unknown websim-admin task id: ${task.id}`);
      }
    }
  }
  const mockHitCheck = checkExpectedMockHits(task, pageDiag, requests, prepState, evalState);
  let checkedResult = result;
  if (mockHitCheck.checked) {
    const anti = { ...(checkedResult.antiGamingChecks ?? {}), mockHitVerified: Boolean(checkedResult.antiGamingChecks?.mockHitVerified ?? true) && mockHitCheck.ok };
    const sub = { ...(checkedResult.subMetrics ?? {}), mockHits: mockHitCheck.details };
    if (checkedResult.passed && !mockHitCheck.ok) {
      const unmet = Object.entries(mockHitCheck.details)
        .filter(([, d]) => !d.ok)
        .map(([name, d]) => `${name}: ${d.actualHits}/${d.expectedMinHits} (${d.source})`)
        .join(", ");
      checkedResult = makeResult(task, false, sub, `MOCK_HITS_UNMET: ${unmet}`, anti);
    } else {
      checkedResult = { ...checkedResult, subMetrics: sub, antiGamingChecks: anti };
    }
  }
  const guarded = withReadOnlyGuard(task, checkedResult, requests, evalState);
  if (dom && typeof dom.innerWidth === "number" && typeof dom.innerHeight === "number") {
    const viewportOk = dom.hasFocus !== false && dom.innerWidth > 0 && dom.innerHeight > 0;
    return {
      ...guarded,
      antiGamingChecks: { ...(guarded.antiGamingChecks ?? {}), viewportFocusVerified: viewportOk },
      subMetrics: { ...(guarded.subMetrics ?? {}), viewportFocusOk: viewportOk },
    };
  }
  return guarded;
}
