// Web benchmark suite: ServiceNow/webarena-verified (Magento 2 Shopping Admin).
// Pure ESM, Node 24 built-ins only. Exposed as a plain BenchmarkSuite object.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startHarRecording } from "./har-recorder.mjs";
import { analyzeExecResult, extractJsonFromText, isWriteRequest, mechanismResult, verifyE2E01, verifyE2E02, verifyE2E03, verifyE2E04, verifyE2E05, verifyE2E06 } from "./verifiers.mjs";
import { CURATED_E2E_MECHANICS_CASES, CURATED_OFFICIAL_FALLBACK, CURATED_OFFICIAL_IDS, FULL_READONLY_100_IDS, FULL_SAFE_SINGLE_SITE_IDS, GRID_RENDER_URL_PATTERN } from "./presets.mjs";
export * from "./presets.mjs";
export { startHarRecording } from "./har-recorder.mjs";
const READONLY_100_SET = new Set(FULL_READONLY_100_IDS);
const SUITE_ID = "webarena-shopping-admin";
const TOOLKIT = "chrome-cdp";
const AUTO_LOGIN_HEADER = "X-M2-Admin-Auto-Login";
const AUTO_LOGIN_VALUE = "admin:admin1234";
const DEFAULT_ADMIN_URL = "http://localhost:7780/admin";
const DEFAULT_CTRL_URL = "http://127.0.0.1:7781";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
const BRIDGE_PATH = path.join(THIS_DIR, "verify_bridge.py");
const WAV_VENV_CMD = "python3.12 -m venv ~/.cache/anyscreendive-benchmarks/wav-venv && ~/.cache/anyscreendive-benchmarks/wav-venv/bin/pip install webarena-verified";
const WA_CONTAINER_CMD = "docker run -d --name webarena-shopping-admin -p 127.0.0.1:7780:80 -p 127.0.0.1:7781:8877 am1n3e/webarena-verified-shopping_admin:latest";
const WA_CONTAINER_WAIT = "wait ~21s for env-ctrl-init then verify curl -fsS http://127.0.0.1:7781/status";
const errMsg = (err) => (err instanceof Error ? err.message : String(err));
const DB_RESET_WARNING =
  "WA_DB_RESET_CMD is unset: write/mutation tasks are not reset between runs and can corrupt subsequent results; export WA_DB_RESET_CMD per docs/benchmarks.md";
const dbResetConfigured = () => Boolean(String(process.env.WA_DB_RESET_CMD ?? "").trim());
function parsePositiveIntEnv(name) {
  const raw = String(process.env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
function applyWebTimeoutOverride(defaultTimeoutSec, hasWriteAction) {
  const envName = hasWriteAction ? "ASD_EVAL_WEB_WRITE_TIMEOUT_SEC" : "ASD_EVAL_WEB_RO_TIMEOUT_SEC";
  return parsePositiveIntEnv(envName) ?? defaultTimeoutSec;
}
function normalizeAdminUrl(raw) {
  let base = String(raw || DEFAULT_ADMIN_URL).trim().replace(/\/+$/, "");
  try { const parsed = new URL(base); if (!parsed.pathname.replace(/\/+$/, "")) base = `${parsed.protocol}//${parsed.host}/admin`; } catch { base = DEFAULT_ADMIN_URL; }
  return base;
}
const resolvePaths = () => ({ adminUrl: normalizeAdminUrl(process.env.WA_SHOPPING_ADMIN_URL), ctrlUrl: String(process.env.WA_SHOPPING_ADMIN_CTRL_URL || DEFAULT_CTRL_URL).trim().replace(/\/+$/, "") });
const renderStartUrl = (template, adminUrl) => String(template || "__SHOPPING_ADMIN__").replaceAll("__SHOPPING_ADMIN__", adminUrl);
const renderPrompt = (text, adminUrl) => String(text || "").replaceAll("__SHOPPING_ADMIN__", adminUrl);
const ADMIN_SESSION_COOKIE_NAME = "admin";
function parseAdminSessionCookie(setCookie) {
  const rawList = Array.isArray(setCookie) ? setCookie : String(setCookie ?? "").split(/,(?=\s*[A-Za-z0-9_-]+=)/);
  for (const raw of rawList) {
    const pair = String(raw ?? "").split(";")[0]?.trim() ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    if (pair.slice(0, eq).trim() === ADMIN_SESSION_COOKIE_NAME) return pair.slice(eq + 1).trim();
  }
  return "";
}
function adminCookiePath(adminUrl) {
  try {
    const p = new URL(adminUrl).pathname.replace(/\/+$/, "");
    return p && p.startsWith("/") ? p : "/";
  } catch {
    return "/admin";
  }
}
/**
 * Performs one clean header-authenticated admin login from Node (no browser concurrency)
 * and returns the final session cookie. Magento's SessionManager::regenerateId() leaves
 * the pre-login session file behind with admin.user but no admin_session_info_id; any
 * concurrent browser request carrying that stale cookie later hits
 * AdminSessionsManager::getCurrentSession() -> logoutOtherUserSessions(), which ignores
 * admin/security/admin_account_sharing and terminates every other active admin session.
 * Minting the session out-of-band and injecting the final cookie avoids that race.
 */
export async function mintAdminSessionCookie(adminUrl, { headerValue = AUTO_LOGIN_VALUE, timeoutMs = 10_000 } = {}) {
  try {
    const res = await fetch(adminUrl, {
      headers: { [AUTO_LOGIN_HEADER]: headerValue },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : res.headers.get("set-cookie");
    const cookie = parseAdminSessionCookie(setCookies);
    const location = res.headers.get("location") || "";
    await res.text().catch(() => {});
    if (!cookie) {
      return { ok: false, status: res.status, location, reason: `no ${ADMIN_SESSION_COOKIE_NAME} session cookie (HTTP ${res.status})` };
    }
    return { ok: true, cookie, status: res.status, location };
  } catch (err) {
    return { ok: false, reason: errMsg(err) };
  }
}
export async function verifyAdminSessionCookie(adminUrl, cookie, { timeoutMs = 10_000 } = {}) {
  if (!cookie) return { ok: false, reason: "missing admin session cookie" };
  const dashboardUrl = `${String(adminUrl || DEFAULT_ADMIN_URL).replace(/\/+$/, "")}/admin/dashboard/`;
  try {
    const res = await fetch(dashboardUrl, {
      headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${cookie}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text().catch(() => "");
    const location = res.headers.get("location") || "";
    const terminated = /session is terminated|another user of this account/i.test(body);
    const ok = res.status === 200 && !terminated && /dashboard/i.test(body);
    return {
      ok, status: res.status, location, terminated,
      reason: ok ? "dashboard session active" : `HTTP ${res.status}${location ? ` Location: ${location}` : ""}${terminated ? " (session terminated)" : ""}`,
    };
  } catch (err) {
    return { ok: false, reason: errMsg(err) };
  }
}
export async function verifyConcurrentAdminSessions(adminUrl, { count = 2 } = {}) {
  const total = Math.max(2, Math.trunc(Number(count) || 2));
  const sessions = await Promise.all(Array.from({ length: total }, () => mintAdminSessionCookie(adminUrl)));
  const failedMint = sessions.find((session) => !session.ok);
  if (failedMint) {
    return {
      ok: false, count: total, reason: `admin login failed: ${failedMint.reason}`,
      sessions: sessions.map((session) => ({ ok: session.ok, status: session.status ?? null })),
    };
  }
  const checks = await Promise.all(sessions.map((session) => verifyAdminSessionCookie(adminUrl, session.cookie)));
  const ok = checks.every((check) => check.ok);
  return {
    ok, count: total,
    reason: ok ? `${total} concurrent admin sessions stayed active` : checks.map((check) => check.reason).join("; "),
    sessions: checks.map((check) => ({ ok: check.ok, status: check.status ?? null, reason: check.reason })),
  };
}
function normalizeRetrieveResultsSchema(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) && raw.type === "array" ? raw : null;
}
function officialPrompt(intent, startUrl, resultsSchema = null) {
  const lines = [
    `Operate the Magento 2 Merchant Admin Portal starting at ${startUrl}.`,
    "You are already logged in as admin via automatic login headers.",
    `Task objective: ${intent}`,
    "",
    "Complete the task in the live browser, then return ONLY one JSON object:",
    '{"task_type":"RETRIEVE|MUTATE|NAVIGATE","status":"SUCCESS|NOT_FOUND_ERROR|ACTION_NOT_ALLOWED_ERROR|PERMISSION_DENIED_ERROR|DATA_VALIDATION_ERROR|UNKNOWN_ERROR","retrieved_data":<array for RETRIEVE, otherwise null>,"error_details":null or "<short reason>"}',
    "For RETRIEVE, retrieved_data must be a JSON array (even for a single value). Do not invent data; report only what you observed.",
    'When the objective asks to open, view, filter, navigate to, or show a page/list/report without extracting specific field values, task_type MUST be "NAVIGATE" and retrieved_data MUST be null.',
  ];
  if (resultsSchema) {
    lines.push(`Expected retrieved_data JSON schema (when status is SUCCESS): ${JSON.stringify(resultsSchema)}`);
  }
  return lines.join("\n");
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
  try {
    const sharing = await verifyConcurrentAdminSessions(adminUrl, { count: 2 });
    checks.push({
      name: "admin_concurrent_sessions",
      ok: sharing.ok,
      detail: sharing.ok
        ? "2 independent auto-login admin sessions stayed active (admin/security/admin_account_sharing=1)"
        : `${sharing.reason}; ensure Magento config admin/security/admin_account_sharing=1 (docker exec webarena-shopping-admin /var/www/magento2/bin/magento config:set admin/security/admin_account_sharing 1 && docker exec webarena-shopping-admin /var/www/magento2/bin/magento cache:flush)`,
    });
  } catch (err) {
    checks.push({ name: "admin_concurrent_sessions", ok: false, detail: `${errMsg(err)}; ensure admin/security/admin_account_sharing=1` });
  }
  let pyOk = false; let pyDetail = "no candidate interpreter found";
  for (const candidate of wavPythonCandidates()) {
    if (candidate.includes("/") && !(await isFile(candidate))) continue;
    const probe = await runProcess(candidate, ["-c", "import webarena_verified; print(webarena_verified.__file__)"], { timeoutMs: 15_000 });
    if (probe.code === 0) { pyOk = true; pyDetail = `${candidate}: ${probe.stdout.trim()}`; break; }
    pyDetail = `${candidate}: ${lastLine(probe.stderr) || `exit ${probe.code}`}`;
  }
  if (!pyOk) pyDetail = `${pyDetail}; install: ${WAV_VENV_CMD} (or set ASD_WAV_PYTHON)`;
  checks.push({ name: "webarena_verified_python", ok: pyOk, detail: pyDetail });
  const resetOk = dbResetConfigured();
  checks.push({
    name: "wa_db_reset_cmd",
    ok: true,
    warning: !resetOk,
    detail: resetOk ? "WA_DB_RESET_CMD configured" : `WARNING: ${DB_RESET_WARNING}`,
  });
  return { ok: checks.every((c) => c.ok), checks, ...(resetOk ? {} : { warnings: [DB_RESET_WARNING] }) };
}
function buildOfficialTask(meta, adminUrl) {
  const taskId = Number(meta.taskId ?? meta.id), intent = meta.intent || `Official Shopping Admin task ${taskId} (metadata unavailable offline)`;
  const startUrl = renderStartUrl(meta.startUrls?.[0] || "__SHOPPING_ADMIN__", adminUrl), taskType = String(meta.taskType || "").toLowerCase();
  const hasWriteAction = taskType === "mutate", timeoutSec = applyWebTimeoutOverride(hasWriteAction ? 420 : 240, hasWriteAction);
  const resultsSchema = taskType === "retrieve" ? normalizeRetrieveResultsSchema(meta.resultsSchema) : null;
  return {
    id: String(taskId), suiteId: SUITE_ID, title: `Shopping Admin #${taskId}: ${intent.slice(0, 90)}`,
    track: "official", targetKind: "web", prompt: officialPrompt(intent, startUrl, resultsSchema), timeoutSec,
    expectedOutcome: "pass", hasWriteAction, requiresSkydiveRun: true,
    budgets: { wallSec: timeoutSec, maxSkydiveCalls: hasWriteAction ? 3 : 2, maxToolCalls: 40 },
    meta: {
      suiteId: SUITE_ID, taskId, intent, sites: meta.sites || ["shopping_admin"], startUrl,
      startUrls: meta.startUrls || ["__SHOPPING_ADMIN__"], evalTypes: meta.evalTypes || [], taskType,
      expectedStatus: meta.expectedStatus || "SUCCESS", hasWriteAction,
      ...(resultsSchema ? { resultsSchema } : {}),
    },
  };
}
function buildE2ETask(caseDef, adminUrl) {
  const hasWriteAction = Boolean(caseDef.hasWriteAction);
  const defaultTimeoutSec = caseDef.timeoutSec ?? 300;
  const timeoutSec = applyWebTimeoutOverride(defaultTimeoutSec, hasWriteAction);
  const budgets = caseDef.budgets
    ? { ...caseDef.budgets, ...(timeoutSec !== defaultTimeoutSec && "wallSec" in caseDef.budgets ? { wallSec: timeoutSec } : {}) }
    : undefined;
  return {
    id: caseDef.id, suiteId: SUITE_ID, title: caseDef.title, track: "e2e_mechanics", targetKind: "web",
    prompt: renderPrompt(caseDef.prompt, adminUrl), timeoutSec,
    expectedOutcome: caseDef.expectedOutcome ?? "pass", hasWriteAction, requiresSkydiveRun: Boolean(caseDef.requiresSkydiveRun),
    ...(caseDef.expectedTools ? { expectedTools: [...caseDef.expectedTools] } : {}), ...(caseDef.forbiddenTools ? { forbiddenTools: [...caseDef.forbiddenTools] } : {}),
    ...(caseDef.requiredSummaryKeywords ? { requiredSummaryKeywords: [...caseDef.requiredSummaryKeywords] } : {}), ...(caseDef.requiredDualValues ? { requiredDualValues: [...caseDef.requiredDualValues] } : {}),
    ...(budgets ? { budgets } : {}),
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
        resultsSchema: official.resultsSchema ?? fallback.resultsSchema,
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
function collectCurrentRequests(state) {
  if (state?.harRecorder && typeof state.harRecorder.getCapturedRequests === "function") {
    try { return state.harRecorder.getCapturedRequests(); } catch {}
  }
  return [];
}
async function runDbResetHook(task, ctx, state) {
  const command = process.env.WA_DB_RESET_CMD;
  if (!command || !command.trim()) {
    state.dbReset = { status: "skipped_unconfigured" };
    const warning = `WA_DB_RESET_CMD is unset; skipped DB reset for mutation task ${task.id}`;
    if (!state.warnings.includes(warning)) state.warnings.push(warning);
    return;
  }
  const result = await runProcess("sh", ["-c", command], { timeoutMs: Number(process.env.WA_DB_RESET_TIMEOUT_MS) || 180_000, env: { ...process.env, WA_TASK_ID: String(task.id), WA_TASK_HAS_WRITE: "1" } });
  state.dbReset = { status: result.code === 0 ? "ok" : "failed", code: result.code, timedOut: result.timedOut, stdout: result.stdout.slice(-500), stderr: result.stderr.slice(-500) };
  if (result.code !== 0) state.warnings.push(`WA_DB_RESET_CMD failed code=${result.code}`);
}
async function prepareTask(task, ctx) {
  const { adminUrl } = resolvePaths();
  const state = { taskId: task.id, track: task.track, adminUrl, warnings: [], harRecorder: null, harPath: "", mockInstalled: false, startedAt: new Date().toISOString() };
  const isMutationTask = Boolean(task.hasWriteAction || task.meta?.taskType === "mutate");
  if (isMutationTask && !dbResetConfigured()) {
    state.warnings.push(DB_RESET_WARNING);
    console.error(`[eval][warn] ${task.id}: ${DB_RESET_WARNING}`);
  }
  const setup = async (toolName, args) => {
    try { return await callChrome(ctx, toolName, args); } catch (err) { state.warnings.push(`${toolName}: ${errMsg(err)}`); return null; }
  };
  await setup("clear_http_mock", {});
  let activeTargetId = null;
  const listed = await setup("list_tabs", {});
  const listedTabs = Array.isArray(listed?.data?.tabs) ? listed.data.tabs : [];
  const activeTab = listedTabs.find((t) => t?.active && t?.targetId) || listedTabs.find((t) => t?.targetId);
  if (activeTab?.targetId) activeTargetId = String(activeTab.targetId);
  for (const tab of listedTabs) {
    if (tab?.targetId && String(tab.targetId) !== activeTargetId) {
      await setup("close_tab", { targetId: String(tab.targetId) });
    }
  }
  await setup("navigate", { url: "about:blank" });
  await setup("clear_network_log", {});
  const minted = await mintAdminSessionCookie(adminUrl);
  let sessionPrewarm = { ok: false, reason: minted.reason };
  if (minted.ok) {
    const applied = await setup("set_cookies", {
      clear: true,
      cookies: [{
        name: ADMIN_SESSION_COOKIE_NAME, value: minted.cookie, url: adminUrl,
        path: adminCookiePath(adminUrl), httpOnly: true, sameSite: "Lax",
      }],
    });
    const appliedOk = Boolean(applied && applied.ok !== false);
    if (!appliedOk) state.warnings.push(`admin session cookie injection failed: ${applied?.error || applied?.summary || "unknown"}`);
    sessionPrewarm = { ok: appliedOk, status: minted.status, location: minted.location || null, ...(appliedOk ? {} : { reason: "set_cookies failed" }) };
  } else {
    // Even without a fresh cookie, drop stale admin cookies so a leftover orphan session
    // can never trigger logoutOtherUserSessions() during the task.
    await setup("set_cookies", { clear: true, cookies: [] });
    state.warnings.push(`admin session prewarm unavailable: ${minted.reason}`);
  }
  state.sessionPrewarm = sessionPrewarm;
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
    state.harRecorder = await startHarRecording({
      coreUrl: ctx.coreUrl,
      token: await resolveCoreToken(ctx),
      target: activeTargetId ? { ...ctx.target, pageTargetId: activeTargetId } : ctx.target,
      caCertPath: ctx.caCertPath ?? ctx.coreControl?.caCertPath ?? undefined,
      dataDir: ctx.dataDir ?? undefined,
    });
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
function timeoutErrorText(execResult) {
  const sources = [execResult?.error, execResult?.stdoutJson?.error, execResult?.stdoutJson?.task?.error];
  for (const value of sources) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function isTimeoutExecResult(execResult) {
  if (!execResult || typeof execResult !== "object") return false;
  const outcome = String(execResult.outcome ?? execResult.status ?? "").toLowerCase();
  if (outcome === "timeout" || outcome === "timed_out" || outcome === "timedout") return true;
  if (execResult.timedOut === true) return true;
  return /timed out waiting|task timed out|cli timed out|timeout after/i.test(timeoutErrorText(execResult));
}
function hasFinalStructuredResponse(analysis, execResult) {
  if (analysis?.structured && typeof analysis.structured === "object") return true;
  if (execResult?.structuredResponse && typeof execResult.structuredResponse === "object") return true;
  return Boolean(extractJsonFromText(analysis?.assistantText ?? execResult?.assistantText ?? ""));
}
async function verifyOfficialTask(task, execResult, prepState, ctx) {
  const taskId = Number(task.meta?.taskId ?? task.id);
  const analysis = analyzeExecResult(execResult);
  if (isTimeoutExecResult(execResult) && !hasFinalStructuredResponse(analysis, execResult)) {
    const timeoutError = timeoutErrorText(execResult);
    return {
      passed: false, metricName: "SR", metricValue: 0,
      subMetrics: { taskId, timedOut: true, timeoutError: timeoutError || null },
      reason: `timeout: ${timeoutError || "task timed out before producing a final structured response"}`,
    };
  }
  const harInfo = await ensureHar(prepState, task, ctx);
  if (!harInfo.path) return { passed: false, metricName: "SR", metricValue: 0, subMetrics: { taskId }, reason: prepState?.harError || "HAR recording unavailable" };
  const python = await findWavPython();
  if (!python) {
    return { passed: false, metricName: "SR", metricValue: 0, subMetrics: { taskId, error: "webarena_verified_not_installed" },
      reason: `webarena_verified is not installed; install: ${WAV_VENV_CMD} (or set ASD_WAV_PYTHON)` };
  }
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
function parseExpectedViewport(raw) {
  if (typeof raw === "string") {
    const match = raw.trim().match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
  }
  if (raw && typeof raw === "object") {
    const width = Number(raw.width ?? raw.innerWidth);
    const height = Number(raw.height ?? raw.innerHeight);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}
async function captureViewportFocus(ctx, task) {
  if (!ctx || typeof ctx.callDeviceTool !== "function") return null;
  try {
    const raw = await callChrome(ctx, "page_diagnostics", {});
    const diag = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    const viewport = diag?.viewport && typeof diag.viewport === "object" ? diag.viewport : null;
    const width = Number(viewport?.width ?? viewport?.innerWidth ?? diag?.innerWidth ?? 0);
    const height = Number(viewport?.height ?? viewport?.innerHeight ?? diag?.innerHeight ?? 0);
    const hasFocus = typeof diag?.hasFocus === "boolean" ? diag.hasFocus : undefined;
    if (!(width > 0 && height > 0) && hasFocus === undefined) return null;
    const expected = parseExpectedViewport(task?.meta?.viewport ?? task?.meta?.expectedViewport);
    const ok =
      hasFocus !== false &&
      (!expected?.width || width === expected.width) &&
      (!expected?.height || height === expected.height);
    return {
      ...(width > 0 ? { innerWidth: width } : {}),
      ...(height > 0 ? { innerHeight: height } : {}),
      ...(hasFocus !== undefined ? { hasFocus } : {}),
      ...(expected?.width ? { expectedWidth: expected.width } : {}),
      ...(expected?.height ? { expectedHeight: expected.height } : {}),
      ok,
    };
  } catch {
    return null;
  }
}
async function verifyTask(task, execResult, prepState = {}, ctx = {}) {
  try {
    let result =
      task.track === "e2e_mechanics" || task.meta?.kind
        ? await verifyE2ETask(task, execResult, prepState, ctx)
        : await verifyOfficialTask(task, execResult, prepState, ctx);
    const targetKind = String(task.targetKind ?? "").toLowerCase();
    if (targetKind === "web" || targetKind === "chrome_cdp" || task.meta?.pluginId === "chrome-cdp") {
      const viewportFocus = await captureViewportFocus(ctx, task);
      if (viewportFocus) {
        result = {
          ...result,
          antiGamingChecks: {
            ...(result.antiGamingChecks ?? {}),
            viewportFocusVerified: viewportFocus.ok,
            viewportFocus,
          },
          subMetrics: {
            ...(result.subMetrics ?? {}),
            viewportFocusOk: viewportFocus.ok,
          },
        };
      }
    }
    return result;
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
