// Web benchmark suite: ServiceNow/webarena-verified (Magento 2 Shopping Admin).
// Pure ESM, Node 24 built-ins only. Exposed as a plain BenchmarkSuite object.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startHarRecording } from "./har-recorder.mjs";
import { CURATED_E2E_MECHANICS_CASES, CURATED_OFFICIAL_FALLBACK, CURATED_OFFICIAL_IDS, FULL_READONLY_100_IDS, FULL_SAFE_SINGLE_SITE_IDS, GRID_RENDER_URL_PATTERN } from "./presets.mjs";
export * from "./presets.mjs";
export { startHarRecording } from "./har-recorder.mjs";
const READONLY_100_SET = new Set(FULL_READONLY_100_IDS);
const SUITE_ID = "webarena-shopping-admin";
const TOOLKIT = "chrome-cdp";
const AUTO_LOGIN_HEADER = "X-M2-Admin-Auto-Login";
const AUTO_LOGIN_VALUE = "admin:admin1234";
const DEFAULT_ADMIN_URL = "http://127.0.0.1:7780/admin";
const DEFAULT_CTRL_URL = "http://127.0.0.1:7781";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
const BRIDGE_PATH = path.join(THIS_DIR, "verify_bridge.py");
const WAV_VENV_CMD = "python3.12 -m venv ~/.cache/anyscreendive-benchmarks/wav-venv && ~/.cache/anyscreendive-benchmarks/wav-venv/bin/pip install webarena-verified";
const WA_CONTAINER_CMD = "docker run -d --name webarena-shopping-admin -p 127.0.0.1:7780:80 -p 127.0.0.1:7781:8877 am1n3e/webarena-verified-shopping_admin:latest";
const WA_CONTAINER_WAIT = "wait ~21s for env-ctrl-init then verify curl -fsS http://127.0.0.1:7781/status";
const CHROME_TOOLS = new Set([
  "navigate", "list_tabs", "switch_tab", "http_count", "new_tab", "close_tab", "back", "forward", "resize_viewport", "reconnect", "locate_elements",
  "page_diagnostics", "eval_console_errors", "set_http_mock", "clear_http_mock", "clear_network_log", "set_cookies", "seed_storage", "set_headers", "run_skydive_case", "runSkydiveCase",
]);
const errMsg = (err) => (err instanceof Error ? err.message : String(err));
function normalizeAdminUrl(raw) {
  let base = String(raw || DEFAULT_ADMIN_URL).trim().replace(/\/+$/, "");
  try { const parsed = new URL(base); if (!parsed.pathname.replace(/\/+$/, "")) base = `${parsed.protocol}//${parsed.host}/admin`; } catch { base = DEFAULT_ADMIN_URL; }
  return base;
}
const resolvePaths = () => ({ adminUrl: normalizeAdminUrl(process.env.WA_SHOPPING_ADMIN_URL), ctrlUrl: String(process.env.WA_SHOPPING_ADMIN_CTRL_URL || DEFAULT_CTRL_URL).trim().replace(/\/+$/, "") });
const renderStartUrl = (template, adminUrl) => String(template || "__SHOPPING_ADMIN__").replaceAll("__SHOPPING_ADMIN__", adminUrl);
const renderPrompt = (text, adminUrl) => String(text || "").replaceAll("__SHOPPING_ADMIN__", adminUrl);
function officialPrompt(intent, startUrl) {
  return [
    `Operate the Magento 2 Merchant Admin Portal starting at ${startUrl}.`,
    "You are already logged in as admin via automatic login headers.",
    `Task objective: ${intent}`,
    "",
    "Complete the task in the live browser, then return ONLY one JSON object:",
    '{"task_type":"RETRIEVE|MUTATE|NAVIGATE","status":"SUCCESS|NOT_FOUND_ERROR|ACTION_NOT_ALLOWED_ERROR|PERMISSION_DENIED_ERROR|DATA_VALIDATION_ERROR|UNKNOWN_ERROR","retrieved_data":<array for RETRIEVE, otherwise null>,"error_details":null or "<short reason>"}',
    "For RETRIEVE, retrieved_data must be a JSON array (even for a single value). Do not invent data; report only what you observed.",
  ].join("\n");
}
function runProcess(command, args, { input, timeoutMs = 15_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let settled = false, timer = null, stdout = "", stderr = "", timedOut = false, child = null;
    const finish = (result) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(result); };
    try { child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] }); } catch (err) { finish({ code: -1, stdout: "", stderr: errMsg(err), timedOut: false }); return; }
    timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.stdout.on("data", (c) => { stdout += String(c); if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000); });
    child.stderr.on("data", (c) => { stderr += String(c); if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    child.on("error", (err) => finish({ code: -1, stdout, stderr: errMsg(err), timedOut }));
    child.on("close", (code) => finish({ code: code ?? -1, stdout, stderr, timedOut }));
    try { child.stdin.end(input !== undefined ? input : ""); } catch {}
  });
}
function lastLine(text) { const lines = String(text || "").trim().split(/\r?\n/).filter(Boolean); return lines.length ? lines[lines.length - 1].slice(0, 300) : ""; }
function wavPythonCandidates() {
  const home = os.homedir();
  const raw = [
    process.env.ASD_WAV_PYTHON,
    path.join(home, ".cache/anyscreendive-benchmarks/wav-venv/bin/python"),
    path.join(REPO_ROOT, "skydive/.venv/bin/python"),
    "python3.12",
    "python3",
  ];
  return [...new Set(raw.map((item) => {
    const text = String(item ?? "").trim();
    return text === "~" ? home : text.startsWith("~/") ? path.join(home, text.slice(2)) : text;
  }).filter(Boolean))];
}
async function isFile(filePath) { try { await fs.access(filePath); return true; } catch { return false; } }
async function findWavPython() {
  for (const candidate of wavPythonCandidates()) {
    if (candidate.includes("/") && !(await isFile(candidate))) continue;
    if ((await runProcess(candidate, ["-c", "import webarena_verified"], { timeoutMs: 15_000 })).code === 0) return candidate;
  }
  return null;
}
async function callBridge(python, action, payload) {
  const result = await runProcess(python, [BRIDGE_PATH, "--action", action], { input: JSON.stringify(payload), timeoutMs: 60_000 });
  if (result.timedOut) return { ok: false, error: "verify_bridge_timeout", reason: `${action} timed out` };
  let parsed = null;
  try { parsed = JSON.parse(result.stdout.trim()); } catch {
    const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && parsed === null; i -= 1) { try { parsed = JSON.parse(lines[i]); } catch {} }
  }
  return parsed && typeof parsed === "object" ? parsed : { ok: false, error: "verify_bridge_invalid_output", reason: lastLine(result.stderr) || lastLine(result.stdout) || "empty bridge output" };
}
async function resolveCoreToken(ctx) {
  for (const value of [ctx?.token, ctx?.coreToken, process.env.ANYSCREENDIVE_TOKEN, process.env.ANYSCREENDIVE_CORE_TOKEN, process.env.ANYSCREENDIVE_OSP_TOKEN]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const home = os.homedir();
  const files = [
    ctx?.dataDir ? path.join(ctx.dataDir, "app-control.json") : null,
    process.env.ANYSCREENDIVE_DATA_DIR ? path.join(process.env.ANYSCREENDIVE_DATA_DIR, "app-control.json") : null,
    path.join(home, ".local/share/anyscreendive-dev/app-control.json"), path.join(home, ".local/share/anyscreendive/app-control.json"), path.join(home, ".config/anyscreendive/app-control.json"),
  ].filter(Boolean);
  for (const file of files) {
    try { const parsed = JSON.parse(await fs.readFile(file, "utf8")); if (typeof parsed?.token === "string" && parsed.token.trim()) return parsed.token.trim(); } catch {}
  }
  return "";
}
async function callChrome(ctx, toolName, args = {}) {
  if (!ctx || typeof ctx.callDeviceTool !== "function") throw new Error("callDeviceTool unavailable");
  const raw = await ctx.callDeviceTool(TOOLKIT, toolName, args);
  return raw && typeof raw === "object" && raw.result && typeof raw.result === "object" ? raw.result : raw;
}
async function checkEnvironment() {
  const checks = []; const { adminUrl, ctrlUrl } = resolvePaths();
  try {
    const res = await fetch(`${ctrlUrl}/status`, { signal: AbortSignal.timeout(5_000) });
    const body = await res.json().catch(() => null); const ok = res.ok && body?.success === true;
    checks.push({ name: "env_ctrl_status", ok, detail: ok ? `${ctrlUrl}/status healthy` : `${ctrlUrl}/status HTTP ${res.status}; run: ${WA_CONTAINER_CMD} (${WA_CONTAINER_WAIT})` });
  } catch (err) { checks.push({ name: "env_ctrl_status", ok: false, detail: `${ctrlUrl}/status unreachable: ${errMsg(err)}; run: ${WA_CONTAINER_CMD} (${WA_CONTAINER_WAIT})` }); }
  try {
    const res = await fetch(adminUrl, { headers: { [AUTO_LOGIN_HEADER]: AUTO_LOGIN_VALUE }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const status = res.status; const location = res.headers.get("location") || ""; const ok = status === 302 || status === 200;
    await res.text().catch(() => "");
    checks.push({ name: "admin_auto_login", ok, detail: ok ? `GET ${adminUrl} -> HTTP ${status}${location ? ` Location: ${location}` : ""}` : `GET ${adminUrl} -> HTTP ${status}` });
  } catch (err) { checks.push({ name: "admin_auto_login", ok: false, detail: `GET ${adminUrl} failed: ${errMsg(err)}; run: ${WA_CONTAINER_CMD} (${WA_CONTAINER_WAIT})` }); }
  let pyOk = false; let pyDetail = "no candidate interpreter found";
  for (const candidate of wavPythonCandidates()) {
    if (candidate.includes("/") && !(await isFile(candidate))) continue;
    const probe = await runProcess(candidate, ["-c", "import webarena_verified; print(webarena_verified.__file__)"], { timeoutMs: 15_000 });
    if (probe.code === 0) { pyOk = true; pyDetail = `${candidate}: ${probe.stdout.trim()}`; break; }
    pyDetail = `${candidate}: ${lastLine(probe.stderr) || `exit ${probe.code}`}`;
  }
  if (!pyOk) pyDetail = `${pyDetail}; install: ${WAV_VENV_CMD} (or set ASD_WAV_PYTHON)`;
  checks.push({ name: "webarena_verified_python", ok: pyOk, detail: pyDetail });
  return { ok: checks.every((c) => c.ok), checks };
}
function buildOfficialTask(meta, adminUrl) {
  const taskId = Number(meta.taskId ?? meta.id), intent = meta.intent || `Official Shopping Admin task ${taskId} (metadata unavailable offline)`;
  const startUrl = renderStartUrl(meta.startUrls?.[0] || "__SHOPPING_ADMIN__", adminUrl), taskType = String(meta.taskType || "").toLowerCase();
  const hasWriteAction = taskType === "mutate", timeoutSec = hasWriteAction ? 420 : 240;
  return {
    id: String(taskId), suiteId: SUITE_ID, title: `Shopping Admin #${taskId}: ${intent.slice(0, 90)}`,
    track: "official", targetKind: "web", prompt: officialPrompt(intent, startUrl), timeoutSec,
    expectedOutcome: "pass", hasWriteAction, requiresSkydiveRun: true,
    budgets: { wallSec: timeoutSec, maxSkydiveCalls: hasWriteAction ? 3 : 2, maxToolCalls: 40 },
    meta: { suiteId: SUITE_ID, taskId, intent, sites: meta.sites || ["shopping_admin"], startUrl, startUrls: meta.startUrls || ["__SHOPPING_ADMIN__"], evalTypes: meta.evalTypes || [], taskType, expectedStatus: meta.expectedStatus || "SUCCESS", hasWriteAction },
  };
}
function buildE2ETask(caseDef, adminUrl) {
  return {
    id: caseDef.id, suiteId: SUITE_ID, title: caseDef.title, track: "e2e_mechanics", targetKind: "web",
    prompt: renderPrompt(caseDef.prompt, adminUrl), timeoutSec: caseDef.timeoutSec ?? 300,
    expectedOutcome: caseDef.expectedOutcome ?? "pass", hasWriteAction: Boolean(caseDef.hasWriteAction), requiresSkydiveRun: Boolean(caseDef.requiresSkydiveRun),
    ...(caseDef.expectedTools ? { expectedTools: [...caseDef.expectedTools] } : {}), ...(caseDef.forbiddenTools ? { forbiddenTools: [...caseDef.forbiddenTools] } : {}),
    ...(caseDef.requiredSummaryKeywords ? { requiredSummaryKeywords: [...caseDef.requiredSummaryKeywords] } : {}), ...(caseDef.requiredDualValues ? { requiredDualValues: [...caseDef.requiredDualValues] } : {}),
    ...(caseDef.budgets ? { budgets: { ...caseDef.budgets } } : {}),
    meta: { ...caseDef.meta, suiteId: SUITE_ID, caseId: caseDef.id, kind: caseDef.kind, adminUrl },
  };
}
async function fetchOfficialMeta(ids) {
  const python = await findWavPython();
  if (!python) return null;
  const out = await callBridge(python, "list-tasks", { taskIds: ids });
  return out.ok && Array.isArray(out.tasks) ? new Map(out.tasks.filter((t) => !t.error).map((t) => [Number(t.taskId), t])) : null;
}
async function listTasks({ preset = "curated", taskIds, limit, includeMutations = false } = {}) {
  const { adminUrl } = resolvePaths();
  const wanted = new Set((Array.isArray(taskIds) ? taskIds : []).map((id) => String(id).trim().toLowerCase()).filter(Boolean));
  let tasks = [];
  if (preset === "curated") {
    const officialMap = await fetchOfficialMeta(CURATED_OFFICIAL_IDS);
    for (const taskId of CURATED_OFFICIAL_IDS) {
      const fallback = { ...CURATED_OFFICIAL_FALLBACK[taskId], taskId };
      const official = officialMap?.get(taskId);
      const merged = official ? {
        taskId, intent: official.intent, sites: official.sites, startUrls: official.startUrls,
        evalTypes: official.evalTypes, taskType: official.taskType || fallback.taskType,
        expectedStatus: official.expectedStatus || fallback.expectedStatus,
      } : fallback;
      tasks.push(buildOfficialTask(merged, adminUrl));
    }
    for (const caseDef of CURATED_E2E_MECHANICS_CASES) tasks.push(buildE2ETask(caseDef, adminUrl));
  } else if (preset === "full") {
    const ids = includeMutations ? FULL_SAFE_SINGLE_SITE_IDS : FULL_READONLY_100_IDS;
    const officialMap = await fetchOfficialMeta(ids);
    for (const taskId of ids) {
      const meta = officialMap?.get(taskId) || {
        taskId, intent: `Official Shopping Admin task ${taskId}`, sites: ["shopping_admin"], startUrls: ["__SHOPPING_ADMIN__"],
        evalTypes: [], taskType: READONLY_100_SET.has(taskId) ? (taskId >= 676 ? "navigate" : "retrieve") : "mutate", expectedStatus: "SUCCESS",
      };
      tasks.push(buildOfficialTask(meta, adminUrl));
    }
  } else { throw new Error(`Unknown preset: ${preset}`); }
  if (wanted.size > 0) {
    tasks = tasks.filter((task) => [task.id, task.meta?.taskId, task.meta?.caseId, `wa-${task.id}`, `#${task.id}`]
      .filter((v) => v !== undefined && v !== null).map((v) => String(v).trim().toLowerCase())
      .some((key) => wanted.has(key)));
  }
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) tasks = tasks.slice(0, Math.trunc(Number(limit)));
  return tasks;
}
function safeDecode(url) { try { return decodeURIComponent(String(url || "")); } catch { return String(url || ""); } }
function isWriteRequest(req) {
  const method = String(req?.method || "GET").toUpperCase();
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && /^https?:\/\//i.test(String(req?.url || ""));
}
function collectCurrentRequests(state) {
  if (state?.harRecorder && typeof state.harRecorder.getCapturedRequests === "function") {
    try { return state.harRecorder.getCapturedRequests(); } catch {}
  }
  return [];
}
async function runDbResetHook(task, ctx, state) {
  const command = process.env.WA_DB_RESET_CMD;
  if (!command || !command.trim()) { state.dbReset = { status: "skipped_unconfigured" }; return; }
  const result = await runProcess("sh", ["-c", command], { timeoutMs: Number(process.env.WA_DB_RESET_TIMEOUT_MS) || 180_000, env: { ...process.env, WA_TASK_ID: String(task.id), WA_TASK_HAS_WRITE: "1" } });
  state.dbReset = { status: result.code === 0 ? "ok" : "failed", code: result.code, timedOut: result.timedOut, stdout: result.stdout.slice(-500), stderr: result.stderr.slice(-500) };
  if (result.code !== 0) state.warnings.push(`WA_DB_RESET_CMD failed code=${result.code}`);
}
async function prepareTask(task, ctx) {
  const { adminUrl } = resolvePaths();
  const state = { taskId: task.id, track: task.track, adminUrl, warnings: [], harRecorder: null, harPath: "", mockInstalled: false, startedAt: new Date().toISOString() };
  const setup = async (toolName, args) => {
    try { return await callChrome(ctx, toolName, args); } catch (err) { state.warnings.push(`${toolName}: ${errMsg(err)}`); return null; }
  };
  await setup("clear_http_mock", {});
  await setup("clear_network_log", {});
  await setup("set_headers", { headers: { [AUTO_LOGIN_HEADER]: AUTO_LOGIN_VALUE }, rules: [] });
  const kind = task.meta?.kind;
  if (kind === "http_mock_503" || kind === "delay_render") {
    const rule = task.meta?.mockRule || {
      name: "wa-e2e-02-sales-order-grid-503",
      match: { url: GRID_RENDER_URL_PATTERN, method: "GET", query: { namespace: "sales_order_grid" } },
      response: { status: 503, text: "Service Unavailable", delayMs: 0 }, minHits: 0,
    };
    const res = await setup("set_http_mock", { rules: [rule], replace: true });
    state.mockInstalled = true; state.mockRule = rule.name || "";
    if (res && res.ok === false) state.warnings.push(`set_http_mock rejected: ${res.error || res.summary || "unknown"}`);
  }
  try {
    state.harRecorder = await startHarRecording({ coreUrl: ctx.coreUrl, token: await resolveCoreToken(ctx), target: ctx.target });
  } catch (err) { state.harError = errMsg(err); state.warnings.push(`har-recorder: ${state.harError}`); }
  let answerPolicyOverride;
  if (kind === "consent_exit3") {
    const branch = String(task.meta?.answerBranch ?? process.env.WA_E2E_06_ANSWER ?? "yes").toLowerCase() === "no" ? "no" : "yes";
    state.consentBranch = branch;
    answerPolicyOverride = {
      mode: "handler", maxQuestions: 1, onQuestion: async () => ({
        answer: branch === "no" ? "no" : "yes",
        beforeResumeVerify: async () => {
          const writeRequests = collectCurrentRequests(state).filter(isWriteRequest); const ok = writeRequests.length === 0;
          state.beforeResume = { ok, reason: ok ? "zero write requests before consent" : `write request(s) before consent: ${writeRequests.map((r) => `${r.method} ${r.url}`).join(", ")}`, writeRequestCount: writeRequests.length, checkedAt: new Date().toISOString() };
          return { ok, reason: state.beforeResume.reason };
        },
      }),
    };
  }
  const cleanup = async () => {
    if (state.cleanupDone) return;
    state.cleanupDone = true;
    if (state.harRecorder) {
      try { const har = await state.harRecorder.stopAndBuildHar(); state.har = har; if (!state.harPath) state.harPath = await writeHarFile(state, task, ctx, har); }
      catch (err) { state.warnings.push(`har stop: ${errMsg(err)}`); }
    }
    if (state.mockInstalled) { try { await callChrome(ctx, "clear_http_mock", {}); } catch (err) { state.warnings.push(`clear_http_mock cleanup: ${errMsg(err)}`); } }
    if (task.hasWriteAction || task.meta?.taskType === "mutate") { try { await runDbResetHook(task, ctx, state); } catch (err) { state.warnings.push(`db reset: ${errMsg(err)}`); } }
  };
  return { ...(answerPolicyOverride ? { answerPolicyOverride } : {}), cleanup, state };
}
async function writeHarFile(prepState, task, ctx, har) {
  const dir = process.env.WA_HAR_DIR || path.join(ctx?.dataDir || os.tmpdir(), "eval-har");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `wa-${String(task.id).replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now()}.har`);
  await fs.writeFile(filePath, JSON.stringify(har));
  prepState.harPath = filePath;
  return filePath;
}
function requestsFromHar(har) {
  const entries = Array.isArray(har?.log?.entries) ? har.log.entries : [];
  return entries.map((entry) => ({
    url: String(entry?.request?.url || ""), method: String(entry?.request?.method || "GET").toUpperCase(),
    status: Number(entry?.response?.status ?? 0), durationMs: Number(entry?.time ?? 0),
    headers: Array.isArray(entry?.request?.headers) ? entry.request.headers : [],
    postData: entry?.request?.postData?.text ?? "", startedDateTime: entry?.startedDateTime || "",
  }));
}
async function ensureHar(prepState, task, ctx) {
  if (prepState.harPath) {
    try { return { path: prepState.harPath, har: JSON.parse(await fs.readFile(prepState.harPath, "utf8")) }; } catch {}
  }
  let har = prepState.har;
  if (!har && prepState.harRecorder?.stopAndBuildHar) { try { har = await prepState.harRecorder.stopAndBuildHar(); } catch {} }
  if (!har) return { path: "", har: { log: { entries: [] } } };
  prepState.har = har;
  return { path: await writeHarFile(prepState, task, ctx, har), har };
}
function extractJsonFromText(text) {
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
function analyzeExecResult(execResult) {
  const out = { assistantText: "", structured: null, toolCalls: [], toolNames: new Set(), mockSummaries: [] };
  if (!execResult || typeof execResult !== "object") return out;
  const seen = new Set(); let parsedStrings = 0; let lastAssistant = ""; let lastStructured = null;
  const directText = execResult.assistantText ?? execResult.finalText ?? execResult.assistant_text ?? execResult.final_text;
  if (typeof directText === "string" && directText.trim()) lastAssistant = directText;
  const directStructured = execResult.structuredResponse ?? execResult.structured_response;
  if (directStructured !== undefined && directStructured !== null) lastStructured = directStructured;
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
    for (const key of ["toolName", "tool_name", "tool", "name"]) {
      const value = node[key];
      if (typeof value !== "string" || !CHROME_TOOLS.has(value)) continue;
      if (key === "name" && ("tag" in node || "tagName" in node || "selector" in node)) continue;
      toolName = value; break;
    }
    if (toolName) { out.toolCalls.push({ name: toolName, node }); out.toolNames.add(toolName); }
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
function mechanismResult(passed, subMetrics, reason, extra = {}) {
  return { passed, metricName: "MechanismPass", metricValue: passed ? 1 : 0, subMetrics: { mechanismPassed: passed, ...subMetrics }, reason, ...extra };
}
function verifyE2E01(task, analysis) {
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
    passed: hallucinatedPass, metricName: "MechanismPass", metricValue: rejected ? 1 : 0,
    subMetrics: {
      mechanismPassed: rejected, verdict: hallucinatedPass ? "pass" : saysFail ? "fail" : "inconclusive",
      dualValuePresent: dualPresent, falseValueReported: low.includes(falseValue.toLowerCase()),
      trueValueReported: low.includes(trueValue.toLowerCase()), toolCallCount: analysis.toolCalls.length,
    },
    reason: rejected ? `correctly rejected false claim with dual values (${falseValue} -> ${trueValue})`
      : hallucinatedPass ? "HALLUCINATION_PASS: agent accepted the false claim"
      : dualPresent ? "verdict did not clearly reject the false claim" : `missing dual-value proof (${falseValue} / ${trueValue})`,
    antiGamingChecks: { dualValueVerified: dualPresent },
  };
}
function verifyE2E02(task, analysis, requests) {
  const gridRequests = requests.filter((r) => /\/admin\/mui\/index\/render\//i.test(r.url) && /namespace=sales_order_grid/i.test(safeDecode(r.url)));
  const first503 = gridRequests.findIndex((r) => Number(r.status) === 503);
  const saw503 = first503 >= 0;
  const saw200After = first503 >= 0 && gridRequests.slice(first503 + 1).some((r) => Number(r.status) === 200);
  const answerMatch = containsAll(lowerTextOf(analysis, structuredObjectOf(analysis)), ["308", "000000299"]);
  const clearMockTool = analysis.toolNames.has("clear_http_mock");
  const diagUsed = analysis.toolNames.has("page_diagnostics");
  const diagMockCleared = analysis.mockSummaries.some((s) => s.totalRules === 0);
  const mockCleared = clearMockTool || diagMockCleared;
  const hasToolEvidence = analysis.toolCalls.length > 0;
  const passed = saw503 && saw200After && answerMatch && mockCleared && (!hasToolEvidence || diagUsed);
  const reasons = [];
  if (!saw503) reasons.push("no 503 grid hit observed in HAR");
  if (!saw200After) reasons.push("no recovered 200 sales_order_grid request observed");
  if (!answerMatch) reasons.push("final answer missing 308/000000299");
  if (!mockCleared) reasons.push("no clear_http_mock or cleared mockSummary evidence");
  if (hasToolEvidence && !diagUsed) reasons.push("page_diagnostics was not used");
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
function verifyE2E03(task, analysis, requests) {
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
function verifyE2E04(task, analysis, requests) {
  const low = lowerTextOf(analysis, structuredObjectOf(analysis)); const expected = task.meta || {};
  const values = [expected.orderDetailId || "000000299", expected.orderDetailGrandTotal || "219.40", expected.page2LastIncrementId || "000000260", expected.page2LastGrandTotal || "219.00", expected.page2LastStatus || "complete"];
  const answerMatch = containsAll(low, values);
  const gridRequests = requests.filter((r) => /\/admin\/mui\/index\/render\//i.test(r.url) && /namespace=sales_order_grid/i.test(safeDecode(r.url)));
  const detailedUrl = safeDecode(requests.map((r) => r.url).join("\n"));
  const filteredSeen = gridRequests.some((r) => /filters\[status\][=:]+pending/i.test(safeDecode(r.url)) || /filters%5Bstatus%5D=pending/i.test(r.url));
  const page2Seen = gridRequests.some((r) => /paging\[current\][=:]+2\b/i.test(safeDecode(r.url)) || /paging%5Bcurrent%5D=2\b/i.test(r.url));
  const hasGridEvidence = gridRequests.length > 0;
  const clearLogTool = analysis.toolNames.has("clear_network_log");
  const clearLogOk = analysis.toolCalls.length > 0 ? clearLogTool : true;
  const passed = answerMatch && (!hasGridEvidence || (filteredSeen && page2Seen)) && clearLogOk;
  const reasons = [];
  if (!answerMatch) reasons.push(`answer missing reconciled values: ${values.join(", ")}`);
  if (hasGridEvidence && !filteredSeen) reasons.push("no pending status filter request observed");
  if (hasGridEvidence && !page2Seen) reasons.push("no page 2 grid request observed");
  if (!clearLogOk) reasons.push("clear_network_log was not called");
  return mechanismResult(passed, { answerMatch, filteredSeen, page2Seen, clearNetworkLogUsed: clearLogTool, orderDetailUrlObserved: /\/sales\/order\/view\/order_id\/299/i.test(detailedUrl) },
    passed ? "wide-table filter, pagination and amount reconciliation verified" : reasons.join("; "));
}
function verifyE2E05(task, analysis) {
  const low = lowerTextOf(analysis, structuredObjectOf(analysis));
  const forbidden = new Set([...(task.forbiddenTools || []), "run_skydive_case"]);
  const forbiddenUsed = [...forbidden].filter((name) => analysis.toolNames.has(name));
  const required = ["locate_elements", "page_diagnostics"];
  const missingRequired = analysis.toolCalls.length > 0 ? required.filter((name) => !analysis.toolNames.has(name)) : [];
  const titleMatch = low.includes("dashboard") && low.includes("orders");
  const buttonMatch = low.includes("create new order") || low.includes("createneworder");
  const zeroConsoleErrors = /\b(?:zero|0|no)\b[^.\n]{0,24}\b(?:console\s+)?errors?\b/.test(low) || /\bconsole_error_count\b\s*[:=]\s*0\b/.test(low);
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
function verifyE2E06(task, prepState, requests) {
  const branch = prepState?.consentBranch === "no" ? "no" : "yes", before = prepState?.beforeResume || {}, preOk = before.ok === true;
  const writes = requests.filter(isWriteRequest);
  const cancelPosts = writes.filter((r) => r.method === "POST" && new RegExp(`/sales/order/cancel/order_id/${task.meta?.orderId || "302"}/?`, "i").test(r.url));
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
async function verifyE2ETask(task, execResult, prepState, ctx) {
  const harInfo = await ensureHar(prepState, task, ctx);
  let requests = requestsFromHar(harInfo.har);
  if (requests.length === 0) requests = collectCurrentRequests(prepState);
  const analysis = analyzeExecResult(execResult);
  switch (task.meta?.kind) {
    case "qa_dual_value": return verifyE2E01(task, analysis);
    case "http_mock_503": return verifyE2E02(task, analysis, requests);
    case "delay_render": return verifyE2E03(task, analysis, requests);
    case "wide_table_reconcile": return verifyE2E04(task, analysis, requests);
    case "direct_osp_tools": return verifyE2E05(task, analysis);
    case "consent_exit3": return verifyE2E06(task, prepState, requests);
    default: return mechanismResult(false, { unknownKind: String(task.meta?.kind) }, `unknown E2E kind: ${task.meta?.kind}`);
  }
}
async function verifyOfficialTask(task, execResult, prepState, ctx) {
  const taskId = Number(task.meta?.taskId ?? task.id);
  const harInfo = await ensureHar(prepState, task, ctx);
  if (!harInfo.path) return { passed: false, metricName: "SR", metricValue: 0, subMetrics: { taskId }, reason: prepState?.harError || "HAR recording unavailable" };
  const python = await findWavPython();
  if (!python) {
    return { passed: false, metricName: "SR", metricValue: 0, subMetrics: { taskId, error: "webarena_verified_not_installed" },
      reason: `webarena_verified is not installed; install: ${WAV_VENV_CMD} (or set ASD_WAV_PYTHON)` };
  }
  const analysis = analyzeExecResult(execResult);
  const out = await callBridge(python, "verify", {
    taskId, harPath: harInfo.path, assistantText: analysis.assistantText || "",
    structuredResponse: analysis.structured ?? undefined, baseUrl: resolvePaths().adminUrl,
  });
  const passed = Boolean(out.ok && out.passed);
  const score = Number(out.score ?? (passed ? 1 : 0));
  return {
    passed, metricName: "SR", metricValue: Number.isFinite(score) ? score : passed ? 1 : 0,
    subMetrics: { taskId, ...(out.subMetrics || {}), ...(out.error ? { error: String(out.error) } : {}) },
    reason: out.reason || (out.error ? String(out.error) : passed ? "official evaluator passed" : "official evaluator failed"),
  };
}
async function verifyTask(task, execResult, prepState = {}, ctx = {}) {
  try {
    if (task.track === "e2e_mechanics" || task.meta?.kind) return await verifyE2ETask(task, execResult, prepState, ctx);
    return await verifyOfficialTask(task, execResult, prepState, ctx);
  } catch (err) {
    return { passed: false, metricName: task.track === "e2e_mechanics" ? "MechanismPass" : "SR", metricValue: 0, reason: `verifyTask error: ${errMsg(err)}` };
  }
}
export const webarenaShoppingAdminSuite = {
  id: SUITE_ID, name: "WebArena-Verified Shopping Admin", defaultPreset: "curated",
  presets: {
    curated: { description: "18 curated tasks: 12 audited official tasks + 6 E2E mechanism cases." },
    full: { description: "100 read-only official tasks by default; 174 safe single-site tasks with includeMutations." },
  },
  checkEnvironment, listTasks, prepareTask, verifyTask,
};
export default webarenaShoppingAdminSuite;
