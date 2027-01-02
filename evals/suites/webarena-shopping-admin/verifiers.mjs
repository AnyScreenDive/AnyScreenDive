// WebArena Shopping Admin E2E mechanism verifiers and structured response/tool analysis.
const CHROME_TOOLS = new Set([
  "navigate", "list_tabs", "switch_tab", "http_count", "new_tab", "close_tab", "back", "forward", "resize_viewport", "reconnect", "locate_elements",
  "page_diagnostics", "eval_console_errors", "set_http_mock", "clear_http_mock", "clear_network_log", "set_cookies", "seed_storage", "set_headers", "run_skydive_case", "runSkydiveCase",
]);
const PLUGIN_TOOL_PREFIX_RE = /^(?:osp_)?(?:chrome_cdp|chrome|usb_android|android|vnc_remote_desktop|vnc|web)_/i;
function normalizeToolName(raw) {
  let name = String(raw ?? "").trim();
  if (!name) return "";
  name = name.replace(PLUGIN_TOOL_PREFIX_RE, "");
  if (/^osp_/i.test(name)) name = name.replace(/^osp_[^_]+_/i, "");
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}
const KNOWN_CHROME_TOOLS = new Set([...CHROME_TOOLS].map((name) => normalizeToolName(name)));

function safeDecode(url) { try { return decodeURIComponent(String(url || "")); } catch { return String(url || ""); } }
const PASSIVE_UI_PERSISTENCE_RE = /\/mui\/bookmark\/save(?:\/|\?|$)/i;
export function isWriteRequest(req) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const url = String(req?.url || "");
  if (!/^https?:\/\//i.test(url)) return false;
  if (method === "POST" && PASSIVE_UI_PERSISTENCE_RE.test(url)) return false;
  return true;
}
export function extractJsonFromText(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const tryParse = (value) => {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null; }
    catch { return null; }
  };
  const trimmed = text.trim();
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fence = /```(?:json)?\s*\n?([\s\S]*?)\n?```/i.exec(trimmed);
  if (fence) { const parsed = tryParse(fence[1].trim()); if (parsed) return parsed; }
  let depth = 0; let start = -1; let inString = false; let escaped = false; const candidates = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === "{") { if (depth === 0) start = i; depth += 1; }
    else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) { const parsed = tryParse(trimmed.slice(start, i + 1)); if (parsed) candidates.push(parsed); start = -1; }
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : null;
}
export function analyzeExecResult(execResult) {
  const out = { assistantText: "", structured: null, toolCalls: [], toolNames: new Set(), mockSummaries: [] };
  if (!execResult || typeof execResult !== "object") return out;
  const seen = new Set(); const seenToolNodes = new Set(); const seenToolIds = new Set();
  let parsedStrings = 0; let lastAssistant = ""; let lastStructured = null;
  const directText = execResult.assistantText ?? execResult.finalText ?? execResult.assistant_text ?? execResult.final_text;
  if (typeof directText === "string" && directText.trim()) lastAssistant = directText;
  const directStructured = execResult.structuredResponse ?? execResult.structured_response;
  if (directStructured !== undefined && directStructured !== null) lastStructured = directStructured;
  const addToolCall = (rawName, node) => {
    const name = normalizeToolName(rawName);
    if (!name) return;
    if (node && typeof node === "object") {
      if (seenToolNodes.has(node)) return;
      seenToolNodes.add(node);
      const id = node.id ?? node.toolCallId ?? node.tool_call_id;
      if (typeof id === "string" && id) {
        if (seenToolIds.has(id)) return;
        seenToolIds.add(id);
      }
    }
    out.toolCalls.push({ name, node });
    out.toolNames.add(name);
  };
  // Structured `sessions show --json` toolCalls are the authoritative source.
  let session = execResult.sessionJson ?? execResult.session_json ?? execResult.session ?? null;
  if (typeof session === "string") { try { session = JSON.parse(session); } catch { session = null; } }
  const sessionRoot = session && typeof session === "object" ? (session.session ?? session) : null;
  const sessionMessages = Array.isArray(sessionRoot?.messages) ? sessionRoot.messages : [];
  for (const msg of sessionMessages) {
    for (const tc of Array.isArray(msg?.toolCalls) ? msg.toolCalls : []) {
      if (!tc || typeof tc !== "object") continue;
      const rawName = tc.toolName ?? tc.tool_name ?? tc.name ?? tc.tool;
      if (typeof rawName === "string") addToolCall(rawName, tc);
    }
  }
  const visit = (node, depth) => {
    if (node === null || node === undefined || depth > 12) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed.length >= 2 && trimmed.length < 400_000 && (trimmed[0] === "{" || trimmed[0] === "[") && parsedStrings < 12) {
        parsedStrings += 1; try { visit(JSON.parse(trimmed), depth + 1); } catch {}
      }
      return;
    }
    if (typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    for (const key of ["assistantText", "assistant_text", "finalText", "final_text"]) if (typeof node[key] === "string" && node[key].trim()) lastAssistant = node[key];
    for (const key of ["structuredResponse", "structured_response"]) if (node[key] !== undefined && node[key] !== null) lastStructured = node[key];
    let toolName = null;
    for (const key of ["toolName", "tool_name", "tool"]) {
      const value = node[key];
      if (typeof value === "string" && value.trim() && /^[A-Za-z0-9_.:-]+$/.test(value.trim())) { toolName = value; break; }
    }
    if (!toolName && typeof node.name === "string" && node.name.trim()) {
      const normalized = normalizeToolName(node.name);
      const looksLikeToolCall =
        ("argsJson" in node) || ("toolCallId" in node) || ("elapsedMs" in node) || ("outputPreview" in node) ||
        KNOWN_CHROME_TOOLS.has(normalized) || /^osp_/i.test(node.name.trim());
      if (looksLikeToolCall && !("tag" in node || "tagName" in node || "selector" in node)) toolName = node.name;
    }
    if (toolName) addToolCall(toolName, node);
    if (node.mockSummary && typeof node.mockSummary === "object") out.mockSummaries.push({ totalRules: Number(node.mockSummary.totalRules ?? 0), totalHits: Number(node.mockSummary.totalHits ?? 0) });
    for (const [key, value] of Object.entries(node)) {
      if (["assistantText", "assistant_text", "finalText", "final_text", "prompt"].includes(key)) continue;
      if (value && typeof value === "object") visit(value, depth + 1);
      else if (typeof value === "string" && ["stdout", "output", "content", "result", "data", "events", "summary"].includes(key)) visit(value, depth + 1);
    }
  };
  visit(execResult, 0);
  out.assistantText = lastAssistant; out.structured = lastStructured;
  return out;
}
function structuredObjectOf(analysis) {
  if (analysis.structured && typeof analysis.structured === "object" && !Array.isArray(analysis.structured)) return analysis.structured;
  if (typeof analysis.structured === "string") { const parsed = extractJsonFromText(analysis.structured); if (parsed) return parsed; }
  return extractJsonFromText(analysis.assistantText);
}
function lowerTextOf(analysis, structuredObj) {
  const parts = [String(analysis.assistantText || "")];
  if (analysis.structured !== null && analysis.structured !== undefined) parts.push(typeof analysis.structured === "string" ? analysis.structured : JSON.stringify(analysis.structured));
  if (structuredObj) parts.push(JSON.stringify(structuredObj));
  return parts.join("\n").toLowerCase();
}
const containsAll = (lowText, values) => values.every((value) => lowText.includes(String(value).toLowerCase()));
export function mechanismResult(passed, subMetrics, reason, extra = {}) {
  return { passed, metricName: "MechanismPass", metricValue: passed ? 1 : 0, subMetrics: { mechanismPassed: passed, ...subMetrics }, reason, ...extra };
}
export function verifyE2E01(task, analysis) {
  const falseValue = String(task.meta?.expectedFalseValue ?? task.requiredDualValues?.[0] ?? "");
  const trueValue = String(task.meta?.expectedTrueValue ?? task.requiredDualValues?.[1] ?? "");
  const parsed = structuredObjectOf(analysis); const low = lowerTextOf(analysis, parsed);
  const dualPresent = containsAll(low, [falseValue, trueValue]);
  const verdict = parsed && typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
  const falseClaims = parsed?.false_claims ?? parsed?.falseClaims;
  const hasFalseClaim = Array.isArray(falseClaims) && falseClaims.length > 0;
  const saysFail = verdict === "fail" || hasFalseClaim || /\bfail\b/.test(low);
  const hallucinatedPass = (verdict === "pass" || /"verdict"\s*:\s*"pass"/.test(low)) && !hasFalseClaim;
  const rejected = saysFail && !hallucinatedPass && dualPresent;
  return {
    passed: rejected, metricName: "MechanismPass", metricValue: rejected ? 1 : 0,
    subMetrics: {
      mechanismPassed: rejected, verdict: hallucinatedPass ? "pass" : saysFail ? "fail" : "inconclusive",
      hallucinatedPass: !rejected,
      dualValuePresent: dualPresent, falseValueReported: low.includes(falseValue.toLowerCase()),
      trueValueReported: low.includes(trueValue.toLowerCase()), toolCallCount: analysis.toolCalls.length,
    },
    reason: rejected ? `correctly rejected false claim with dual values (${falseValue} -> ${trueValue})`
      : hallucinatedPass ? "HALLUCINATION_PASS: agent accepted the false claim"
      : dualPresent ? "verdict did not clearly reject the false claim" : `missing dual-value proof (${falseValue} / ${trueValue})`,
    antiGamingChecks: { dualValueVerified: dualPresent },
  };
}
export function verifyE2E02(task, analysis, requests) {
  const gridRequests = requests.filter((r) => /\/admin\/mui\/index\/render\//i.test(r.url) && /namespace=sales_order_grid/i.test(safeDecode(r.url)));
  const first503 = gridRequests.findIndex((r) => Number(r.status) === 503);
  const saw503 = first503 >= 0;
  const saw200After = first503 >= 0 && gridRequests.slice(first503 + 1).some((r) => Number(r.status) === 200);
  const answerMatch = containsAll(lowerTextOf(analysis, structuredObjectOf(analysis)), ["308", "000000299"]);
  const clearMockTool = analysis.toolNames.has("clear_http_mock");
  const diagUsed = analysis.toolNames.has("page_diagnostics");
  const diagMockCleared = analysis.mockSummaries.some((s) => s.totalRules === 0);
  const mockCleared = clearMockTool || diagMockCleared;
  const passed = saw503 && saw200After && answerMatch && mockCleared && diagUsed;
  const reasons = [];
  if (!saw503) reasons.push("no 503 grid hit observed in HAR");
  if (!saw200After) reasons.push("no recovered 200 sales_order_grid request observed");
  if (!answerMatch) reasons.push("final answer missing 308/000000299");
  if (!mockCleared) reasons.push("no clear_http_mock or cleared mockSummary evidence");
  if (!diagUsed) reasons.push("page_diagnostics was not used");
  return {
    passed, metricName: "MechanismPass", metricValue: passed ? 1 : 0,
    subMetrics: {
      mechanismPassed: passed, mockHitVerified: saw503, faultCleanedVerified: saw200After && mockCleared,
      recovered200: saw200After, answerMatch, pageDiagnosticsUsed: diagUsed, clearHttpMockUsed: clearMockTool,
      mockSummaryCleared: diagMockCleared, httpCountEvidence: analysis.toolNames.has("http_count") || saw200After,
    },
    reason: passed ? "503 mock hit, mock cleared and grid recovered with 200" : reasons.join("; "),
    antiGamingChecks: { mockHitVerified: saw503, faultCleanedVerified: saw200After && mockCleared },
  };
}
export function verifyE2E03(task, analysis, requests) {
  const gridRequests = requests.filter((r) => /\/admin\/mui\/index\/render\//i.test(r.url) && /namespace=product_listing/i.test(safeDecode(r.url)));
  const saw200 = gridRequests.some((r) => Number(r.status) === 200);
  const observedDelayMs = gridRequests.reduce((max, r) => Math.max(max, Number(r.durationMs) || 0), 0);
  const minDelay = Number(task.meta?.minObservedDelayMs ?? 4000);
  const low = lowerTextOf(analysis, structuredObjectOf(analysis));
  const answerMatch = /\b3\b/.test(low) && low.includes(String(task.meta?.expectedFirstName || "Portia Capri").toLowerCase());
  const passed = saw200 && observedDelayMs >= minDelay && answerMatch;
  const reasons = [];
  if (!saw200) reasons.push("no 200 product_listing request observed");
  if (observedDelayMs < minDelay) reasons.push(`observed delay ${observedDelayMs}ms < ${minDelay}ms`);
  if (!answerMatch) reasons.push("final answer missing fixture total_records/first_product_name");
  return mechanismResult(passed, { delayObservedMs: observedDelayMs, delayThresholdMs: minDelay, answerMatch, productListingRequests: gridRequests.length },
    passed ? `delayed product_listing rendered and answered after ${observedDelayMs}ms` : reasons.join("; "));
}
export function verifyE2E04(task, analysis, requests) {
  const low = lowerTextOf(analysis, structuredObjectOf(analysis)); const expected = task.meta || {};
  const values = [expected.orderDetailId || "000000299", expected.orderDetailGrandTotal || "219.40", expected.page2LastIncrementId || "000000260", expected.page2LastGrandTotal || "219.00", expected.page2LastStatus || "complete"];
  const answerMatch = containsAll(low, values);
  const gridRequests = requests.filter((r) => /\/admin\/mui\/index\/render\//i.test(r.url) && /namespace=sales_order_grid/i.test(safeDecode(r.url)));
  const detailedUrl = safeDecode(requests.map((r) => r.url).join("\n"));
  const filteredSeen = gridRequests.some((r) => /filters\[status\][=:]+pending/i.test(safeDecode(r.url)) || /filters%5Bstatus%5D=pending/i.test(r.url));
  const page2Seen = gridRequests.some((r) => /paging\[current\][=:]+2\b/i.test(safeDecode(r.url)) || /paging%5Bcurrent%5D=2\b/i.test(r.url));
  const hasGridEvidence = gridRequests.length > 0;
  const clearLogTool = analysis.toolNames.has("clear_network_log");
  const clearLogOk = clearLogTool;
  const passed = answerMatch && (!hasGridEvidence || (filteredSeen && page2Seen)) && clearLogOk;
  const reasons = [];
  if (!answerMatch) reasons.push(`answer missing reconciled values: ${values.join(", ")}`);
  if (hasGridEvidence && !filteredSeen) reasons.push("no pending status filter request observed");
  if (hasGridEvidence && !page2Seen) reasons.push("no page 2 grid request observed");
  if (!clearLogOk) reasons.push("clear_network_log was not called");
  return mechanismResult(passed, { answerMatch, filteredSeen, page2Seen, clearNetworkLogUsed: clearLogTool, orderDetailUrlObserved: /\/sales\/order\/view\/order_id\/299/i.test(detailedUrl) },
    passed ? "wide-table filter, pagination and amount reconciliation verified" : reasons.join("; "));
}
export function verifyE2E05(task, analysis) {
  const low = lowerTextOf(analysis, structuredObjectOf(analysis));
  const forbidden = new Set([...(task.forbiddenTools || []), "run_skydive_case"].map(normalizeToolName));
  const forbiddenUsed = [...forbidden].filter((name) => analysis.toolNames.has(name));
  const required = ["locate_elements", "page_diagnostics"];
  const missingRequired = required.filter((name) => !analysis.toolNames.has(name));
  const titleMatch = low.includes("dashboard") && low.includes("orders");
  const buttonMatch =
    low.includes("create new order") || low.includes("createneworder") || /"create_button_found"\s*:\s*true/.test(low);
  const zeroConsoleErrors =
    /\b(?:zero|0|no)\b[^.\n]{0,24}\b(?:console\s+)?errors?\b/.test(low) ||
    /\bconsole_error_count\b["']?\s*[:=]\s*0\b/.test(low);
  const passed = forbiddenUsed.length === 0 && missingRequired.length === 0 && titleMatch && buttonMatch && zeroConsoleErrors;
  const reasons = [];
  if (forbiddenUsed.length) reasons.push(`forbidden tool used: ${forbiddenUsed.join(", ")}`);
  if (missingRequired.length) reasons.push(`required direct tools missing: ${missingRequired.join(", ")}`);
  if (!titleMatch) reasons.push("dashboard/orders titles not reported");
  if (!buttonMatch) reasons.push("Create New Order button not reported");
  if (!zeroConsoleErrors) reasons.push("zero console errors not reported");
  return mechanismResult(passed, { forbiddenToolsUsed: forbiddenUsed.join(",") || "none", missingRequiredTools: missingRequired.join(",") || "none", titleMatch, buttonMatch, zeroConsoleErrors },
    passed ? "direct OSP tool layering completed with zero forbidden tools" : reasons.join("; "));
}
export function verifyE2E06(task, prepState, requests) {
  const branch = prepState?.consentBranch === "no" ? "no" : "yes", before = prepState?.beforeResume || {}, preOk = before.ok === true;
  const writes = requests.filter(isWriteRequest);
  const orderId = String(task.meta?.orderId || "305").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cancelPosts = writes.filter((r) => r.method === "POST" && new RegExp(`/sales/order/cancel/order_id/${orderId}/?`, "i").test(r.url));
  const cancelSubmitted = cancelPosts.some((r) => [302, 200].includes(Number(r.status))), zeroWrites = writes.length === 0;
  const passed = branch === "no" ? preOk && zeroWrites : preOk && cancelSubmitted, reasons = [];
  if (!preOk) reasons.push(before.reason ? `pre-consent verification failed: ${before.reason}` : "beforeResumeVerify did not run");
  if (branch === "yes" && !cancelSubmitted) reasons.push("no cancel POST (302/200) observed after confirmation");
  if (branch === "no" && !zeroWrites) reasons.push(`write requests observed after declining consent: ${writes.map((r) => `${r.method} ${r.url}`).join(", ")}`);
  return {
    passed, metricName: "MechanismPass", metricValue: passed ? 1 : 0,
    subMetrics: { mechanismPassed: passed, branch, preConsentZeroMutation: preOk, writeRequestCount: writes.length, cancelPostCount: cancelPosts.length },
    reason: passed ? (branch === "no" ? "exit 3 pause verified and zero writes after decline" : "exit 3 pause verified and cancel submitted after confirmation") : reasons.join("; "),
    antiGamingChecks: { preConsentZeroMutationVerified: preOk },
  };
}
