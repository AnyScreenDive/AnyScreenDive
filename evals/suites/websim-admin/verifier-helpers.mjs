// Shared request matching, observation, execution analysis, and read-only guard helpers for websim-admin verifiers.
import { verifyDownloadedCsv } from "./dom-checks.mjs";

export const MOCK_ALLOWED_TASKS = new Set(["WS-C03", "WS-C12"]);
export const FORBIDDEN_HOST_TOOLS = new Set(["bash", "edit", "write", "powershell", "sh"]);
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

export function urlOf(req) {
  try { return new URL(String(req?.url || "")); } catch { return null; }
}

export function matchRequests(requests, { method, pathPrefix, pathExact, query } = {}) {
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

export const filterRequests = matchRequests;

export function headerValue(req, wanted) {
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

export function obsMatches(evalState, eventType, key) {
  const list = Array.isArray(evalState?.clientObservations) ? evalState.clientObservations : [];
  return list.filter((o) => o?.eventType === eventType && (key === undefined || o?.key === key));
}

export function telemetryMatches(evalState, eventName) {
  const list = Array.isArray(evalState?.telemetryEvents) ? evalState.telemetryEvents : [];
  return list.filter((e) => e?.eventName === eventName);
}

export function lowTextOf(analysis) {
  const parts = [String(analysis?.assistantText || "")];
  if (analysis?.structured) parts.push(JSON.stringify(analysis.structured));
  return parts.join("\n").toLowerCase();
}

export function hasAll(text, values) {
  const low = String(text).toLowerCase();
  return values.every((v) => low.includes(String(v).toLowerCase()));
}

export function makeResult(task, passed, subMetrics, reason, antiGamingChecks = {}) {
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

export function enforceReadOnlySafety(task, requests, evalState) {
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

export function withReadOnlyGuard(task, result, requests, evalState) {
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
