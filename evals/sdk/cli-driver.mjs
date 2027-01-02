/**
 * AnyScreenDive evaluation CLI driver: Core control discovery, OSP device tool calls,
 * and multi-turn `task run` execution with exit-code 3 answer policies.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP_CONTROL_TOKEN_HEADER = "X-AnyScreenDive-Token";
const DEFAULT_CORE_PORT = 19627;

function expandPath(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return text;
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2));
  return path.resolve(text);
}

/** Mirrors core/src/config/paths.ts env-paths layout for the default data directory. */
export function defaultDataDir(env = process.env) {
  const rawName = String(env.ANYSCREENDIVE_APP_NAME ?? "").trim();
  const appName = /^[A-Za-z0-9._-]+$/.test(rawName) ? rawName : "anyscreendive";
  const channel = String(env.ANYSCREENDIVE_CHANNEL ?? "").trim().toLowerCase();
  const dirName = channel === "dev" || channel === "development" ? `${appName}-dev` : appName;
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = String(env.LOCALAPPDATA ?? "").trim() || path.join(home, "AppData", "Local");
    return path.join(base, dirName, "Data");
  }
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", dirName);
  const base = String(env.XDG_DATA_HOME ?? "").trim() || path.join(home, ".local", "share");
  return path.join(base, dirName);
}

function normalizeBaseUrl(raw) {
  let text = String(raw ?? "").trim();
  if (!text) throw new Error("Core URL is empty");
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`Invalid Core URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported Core URL protocol: ${parsed.protocol}`);
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

function formatLoopbackHost(host) {
  const raw = String(host ?? "").trim();
  if (!raw || raw === "0.0.0.0" || raw === "::") return "127.0.0.1";
  if (raw === "::1") return "[::1]";
  return raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
}

/** Resolves the CLI entrypoint (`core/dist/cli.mjs` preferred, dev TS fallback). */
export function resolveCliEntry(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return expandPath(explicit);
  const envEntry = String(process.env.ANYSCREENDIVE_CLI_ENTRY ?? "").trim();
  if (envEntry) return expandPath(envEntry);
  const built = path.join(REPO_ROOT, "core", "dist", "cli.mjs");
  if (fs.existsSync(built)) return built;
  const source = path.join(REPO_ROOT, "core", "src", "cli", "index.ts");
  return fs.existsSync(source) ? source : built;
}

function readControlFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { control: null, error: null };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
      return { control: null, error: `Invalid app-control.json at ${filePath}` };
    }
    return { control: parsed, error: null };
  } catch (err) {
    return { control: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Discovers the running Core endpoint from explicit args, environment variables, or
 * `<dataDir>/app-control.json`. Synchronous so callers can read it before spawning.
 */
export function resolveCoreControl(opts = {}) {
  const env = opts.env ?? process.env;
  const explicitUrl = typeof opts.coreUrl === "string" && opts.coreUrl.trim() ? opts.coreUrl.trim() : "";
  const envUrl = String(env.ANYSCREENDIVE_CORE_URL ?? "").trim();
  const explicitDataDir = typeof opts.dataDir === "string" && opts.dataDir.trim() ? expandPath(opts.dataDir) : "";
  const envDataDir = String(env.ANYSCREENDIVE_DATA_DIR ?? "").trim();
  const dataDir = explicitDataDir || (envDataDir ? expandPath(envDataDir) : defaultDataDir(env));
  const controlFile = path.join(dataDir, "app-control.json");
  const { control, error } = readControlFile(controlFile);

  let baseUrl;
  let source;
  let protocol = "http";
  let caCertPath =
    typeof opts.caCertPath === "string" && opts.caCertPath.trim() ? expandPath(opts.caCertPath) : null;
  if (explicitUrl || envUrl) {
    baseUrl = normalizeBaseUrl(explicitUrl || envUrl);
    source = explicitUrl ? "arg" : "env";
    protocol = baseUrl.startsWith("https://") ? "https" : "http";
    if (!caCertPath && typeof control?.caCertPath === "string" && control.caCertPath) caCertPath = control.caCertPath;
  } else if (control) {
    protocol = control.protocol === "https" ? "https" : "http";
    baseUrl = `${protocol}://${formatLoopbackHost(control.bindHost || "127.0.0.1")}:${control.port}`;
    if (!caCertPath && typeof control.caCertPath === "string" && control.caCertPath) caCertPath = control.caCertPath;
    source = "control-file";
  } else {
    const parsedPort = Number.parseInt(String(env.ANYSCREENDIVE_PORT ?? "").trim(), 10);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : DEFAULT_CORE_PORT;
    baseUrl = `http://127.0.0.1:${port}`;
    source = "default";
  }
  const explicitToken = typeof opts.token === "string" && opts.token.trim() ? opts.token.trim() : "";
  const envToken = String(env.ANYSCREENDIVE_TOKEN ?? "").trim();
  const token = explicitToken || envToken || (typeof control?.token === "string" ? control.token : "");
  return {
    baseUrl, url: baseUrl, token, dataDir, controlFile, hasControlFile: Boolean(control), control,
    protocol, caCertPath, source, cliEntry: resolveCliEntry(opts.cliEntry), error: error ?? null,
  };
}

function httpJsonRequest({ url, method = "GET", headers = {}, body, timeoutMs = 30_000, caCertPath, signal }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const reqHeaders = { ...headers, ...(payload !== undefined ? { "content-length": String(Buffer.byteLength(payload)) } : {}) };
    let ca;
    if (target.protocol === "https:" && caCertPath) {
      try {
        ca = fs.readFileSync(caCertPath);
      } catch {
        ca = undefined;
      }
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const onAbort = () => req.destroy(new Error("Request aborted"));
    const req = transport.request(target, { method, headers: reqHeaders, ...(ca ? { ca } : {}) }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => finish(resolve, { status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", (err) => finish(reject, err));
    });
    const timer = timeoutMs > 0 ? setTimeout(() => req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs) : null;
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("error", (err) => finish(reject, err));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Calls an OSP v1 device tool exposed through Core HTTP JSON-RPC. */
export async function callDeviceTool(ctrl, target, toolkitId, toolName, args = {}, signal) {
  if (!ctrl?.baseUrl) throw new Error("Core control is not resolved (missing baseUrl)");
  if (!target?.pluginId || !target?.deviceId) throw new Error("callDeviceTool requires target { pluginId, deviceId }");
  const base = String(ctrl.baseUrl).replace(/\/+$/, "");
  const url =
    `${base}/api/v1/devices/${encodeURIComponent(target.pluginId)}/${encodeURIComponent(target.deviceId)}` +
    `/tools/${encodeURIComponent(toolkitId)}/${encodeURIComponent(toolName)}`;
  const headers = { "content-type": "application/json; charset=utf-8", accept: "application/json" };
  if (ctrl.token) {
    headers.authorization = `Bearer ${ctrl.token}`;
    headers[APP_CONTROL_TOKEN_HEADER] = ctrl.token;
  }
  let res;
  try {
    res = await httpJsonRequest({
      url,
      method: "POST",
      headers,
      body: { args: args && typeof args === "object" ? args : {} },
      timeoutMs: 245_000,
      caCertPath: ctrl.caCertPath ?? null,
      signal,
    });
  } catch (err) {
    throw new Error(
      `Device tool ${toolkitId}/${toolName} failed for ${target.pluginId}/${target.deviceId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed = null;
  try {
    parsed = res.text.trim() ? JSON.parse(res.text) : null;
  } catch {
    parsed = null;
  }
  if (res.status < 200 || res.status >= 300) {
    const detail = (parsed && typeof parsed === "object" && (parsed.error ?? parsed.errorCode)) || res.text.trim().slice(0, 300) || `HTTP ${res.status}`;
    const error = new Error(`Device tool ${toolkitId}/${toolName} HTTP ${res.status}: ${detail}`);
    error.status = res.status;
    error.code = parsed && typeof parsed === "object" ? parsed.errorCode : undefined;
    error.body = parsed;
    throw error;
  }
  if (parsed === null) throw new Error(`Device tool ${toolkitId}/${toolName} returned a non-JSON response`);
  return parsed;
}

function parseJsonLoose(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Fall through to line/brace scanning.
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith("{")) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(text.slice(first, last + 1));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Ignore malformed payload.
    }
  }
  return null;
}

function parseJsonStrict(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { ok: false, error: "empty stdout" };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, error: `expected JSON object, got ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const GRACEFUL_KILL_WAIT_MS = 4_000;
const STOP_REQUEST_TIMEOUT_MS = 2_000;

function requestBestEffortTaskStop({ baseUrl, token, caCertPath, target, sessionId, taskId }) {
  if (!baseUrl) return Promise.resolve();
  const body = {};
  if (target?.pluginId) body.pluginId = target.pluginId;
  if (target?.deviceId) body.deviceId = target.deviceId;
  if (sessionId) body.sessionId = sessionId;
  if (taskId) body.taskId = taskId;
  if (!body.sessionId && !body.deviceId && !body.taskId) return Promise.resolve();
  const headers = { "content-type": "application/json; charset=utf-8", accept: "application/json" };
  if (token) {
    headers.authorization = `Bearer ${token}`;
    headers[APP_CONTROL_TOKEN_HEADER] = token;
  }
  const url = `${String(baseUrl).replace(/\/+$/, "")}/api/v1/tasks/stop`;
  return httpJsonRequest({
    url,
    method: "POST",
    headers,
    body,
    timeoutMs: STOP_REQUEST_TIMEOUT_MS,
    caCertPath: caCertPath ?? null,
  }).catch(() => {});
}

function runProcess(command, args, { env, cwd, timeoutMs, signal, onTerminate }) {
  return new Promise((resolve) => {
    let settled = false;
    let terminating = false;
    let timedOut = false;
    let killedBySignal = false;
    let escalateTimer = null;
    let child;
    try {
      child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ code: 2, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, timedOut: false, killedBySignal: false, signal: null, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const terminateChild = () => {
      if (terminating || settled) return;
      terminating = true;
      try { onTerminate?.(); } catch { /* best-effort */ }
      try { child.kill("SIGTERM"); } catch { /* process already exited */ }
      escalateTimer = setTimeout(() => {
        if (settled) return;
        try { child.kill("SIGKILL"); } catch { /* process already exited */ }
      }, GRACEFUL_KILL_WAIT_MS);
      escalateTimer.unref?.();
    };
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; terminateChild(); }, timeoutMs) : null;
    const onAbort = () => { killedBySignal = true; terminateChild(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const finish = (code, sig, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const result = { code: typeof code === "number" ? code : error ? 2 : 1, stdout, stderr, stdoutBytes: Buffer.byteLength(stdout, "utf8"), stderrBytes: Buffer.byteLength(stderr, "utf8"), timedOut, killedBySignal, signal: sig ?? null, error: error ? error.message ?? String(error) : null };
      resolve(result);
    };
    child.on("error", (err) => finish(null, null, err));
    child.on("close", (code, sig) => finish(code, sig, null));
  });
}

function extractRunId(payload) {
  if (!payload || typeof payload !== "object") return null;
  const direct = payload.runId ?? payload.task?.runId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const list = Array.isArray(payload.runIds) ? payload.runIds : Array.isArray(payload.task?.runIds) ? payload.task.runIds : [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  const paths = [payload.reportPath, payload.task?.reportPath, payload.runDirectoryPath, payload.task?.runDirectoryPath].filter(
    (value) => typeof value === "string" && value.trim(),
  );
  for (const raw of paths) {
    const parts = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
    if (parts.length >= 2 && /\.(?:html?|mp4)$/i.test(parts[parts.length - 1])) return parts[parts.length - 2] || null;
    const last = parts[parts.length - 1];
    if (last && !last.includes(".")) return last;
  }
  return null;
}

function extractAssistantText(payload) {
  if (!payload || typeof payload !== "object") return "";
  for (const candidate of [payload.assistantText, payload.task?.assistantText, payload.text, payload.summary]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}

function detectDeviceBusy(payload, stdout, stderr) {
  const fields = [payload?.errorCode, payload?.error, payload?.task?.errorCode, payload?.task?.error]
    .filter((value) => typeof value === "string" && value)
    .join(" ");
  if (/\bDEVICE_BUSY\b/i.test(fields)) return true;
  if (/\bDEVICE_BUSY\b/i.test(stderr ?? "") || /\bDEVICE_BUSY\b/i.test(stdout ?? "")) return true;
  if (/\b409\b/.test(fields) && /busy/i.test(fields)) return true;
  return /\bHTTP 409\b/i.test(stderr ?? "") && /device.*busy|busy.*device/i.test(stderr ?? "");
}

function maxQuestionsFor(policy) {
  return typeof policy?.maxQuestions === "number" && Number.isInteger(policy.maxQuestions) && policy.maxQuestions >= 0
    ? policy.maxQuestions
    : 5;
}

function deriveOutcome(exitCode, stdoutJson, unresolved) {
  const semantic = stdoutJson?.outcome ?? stdoutJson?.task?.outcome;
  if (exitCode === 3) return "needs_input";
  if (exitCode === 2) return "error";
  if (exitCode === 0) {
    if (semantic === "fail" || semantic === "inconclusive") return semantic;
    return unresolved ? "needs_input" : "pass";
  }
  if (semantic === "inconclusive" || semantic === "needs_input") return semantic;
  return semantic === "pass" ? "pass" : "fail";
}

async function fetchSessionShow({ cliEntry, sessionId, env, cwd, timeoutMs, signal }) {
  const run = (extraArgs) =>
    runProcess(process.execPath, [cliEntry, "sessions", "show", sessionId, "--json", ...extraArgs], {
      env,
      cwd,
      timeoutMs,
      signal,
    });
  let show = await run(["--no-media"]);
  if (show.code === 2) {
    show = await run([]);
  }
  return show;
}

const TIMEOUT_FLUSH_MAX_ATTEMPTS = 5;
const TIMEOUT_FLUSH_INTERVAL_MS = 200;
const TIMEOUT_STABLE_READS_REQUIRED = 2;

function countSessionActivity(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  let toolCalls = 0;
  let tokens = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (Array.isArray(msg.toolCalls)) toolCalls += msg.toolCalls.length;
    const usage = msg.tokenUsage ?? msg.usage;
    if (usage && typeof usage === "object") {
      tokens +=
        (Number(usage.input ?? usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens) || 0) +
        (Number(usage.output ?? usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens) || 0) +
        (Number(usage.cached ?? usage.cacheRead ?? usage.cache_read ?? usage.cache_read_input_tokens ?? usage.cached_tokens) || 0);
    }
  }
  return { toolCalls, tokens, messages: messages.length };
}

function isRicherSession(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const next = countSessionActivity(candidate);
  const prev = countSessionActivity(current);
  if (next.toolCalls !== prev.toolCalls) return next.toolCalls > prev.toolCalls;
  if (next.tokens !== prev.tokens) return next.tokens > prev.tokens;
  return next.messages > prev.messages;
}

function isAtLeastAsRich(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const next = countSessionActivity(candidate);
  const prev = countSessionActivity(current);
  return next.toolCalls >= prev.toolCalls && next.tokens >= prev.tokens && next.messages >= prev.messages;
}

function isUiFlushInFlight(session) {
  if (!session || typeof session !== "object") return false;
  if (session.isTurnActive === true) return true;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.toolCalls)) continue;
    if (msg.toolCalls.some((tc) => tc && String(tc.status ?? "").toLowerCase() === "running")) return true;
  }
  return false;
}

async function readLocalUiSessionSnapshot({ dataDir, sessionId }) {
  if (!dataDir || !sessionId) return null;
  const filePath = path.join(expandPath(dataDir), "pi-sessions", `${sessionId}.ui.json`);
  try {
    const stat = await fsp.stat(filePath);
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return { session: parsed.session ?? parsed, mtimeMs: stat.mtimeMs, size: stat.size, raw };
    }
  } catch {
    // Local UI projection fallback is best-effort.
  }
  return null;
}

const delayMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one evaluation task through the public CLI contract, handling exit-code 3
 * `needs_input` pauses according to the task's AnswerPolicy, then fetches `sessions show`.
 */
export async function runCliTask(task = {}, opts = {}) {
  const startedAtMs = Date.now();
  const target = opts.target ?? {
    pluginId: opts.pluginId ?? task?.pluginId ?? task?.target?.pluginId,
    deviceId: opts.deviceId ?? task?.deviceId ?? task?.target?.deviceId,
  };
  if (!target?.pluginId || !target?.deviceId) throw new Error("runCliTask requires opts.target { pluginId, deviceId }");
  const cliEntry = resolveCliEntry(opts.cliEntry);
  const prompt = typeof opts.prompt === "string" ? opts.prompt : typeof task?.prompt === "string" ? task.prompt : "";
  const timeoutSec =
    typeof opts.timeoutSec === "number" && opts.timeoutSec > 0
      ? opts.timeoutSec
      : typeof task?.timeoutSec === "number" && task.timeoutSec > 0
        ? task.timeoutSec
        : 180;
  const hostToolsMode =
    typeof opts.hostToolsMode === "string" && opts.hostToolsMode.trim()
      ? opts.hostToolsMode.trim()
      : typeof task?.hostToolsMode === "string" && task.hostToolsMode.trim()
        ? task.hostToolsMode.trim()
        : "artifacts-only";
  const policy = opts.answerPolicy ?? task?.answerPolicy ?? { mode: "forbid_ask" };
  const maxQuestions = maxQuestionsFor(policy);
  const env = { ...process.env, ...(opts.env ?? {}) };
  if (opts.dataDir) env.ANYSCREENDIVE_DATA_DIR = opts.dataDir;
  const coreControl = resolveCoreControl({
    coreUrl: opts.coreUrl,
    token: opts.token,
    dataDir: opts.dataDir,
    cliEntry: opts.cliEntry,
    env,
  });
  const stopBaseUrl =
    coreControl.baseUrl && (coreControl.source !== "default" || Boolean(coreControl.token))
      ? coreControl.baseUrl
      : null;
  const envDataDir =
    typeof opts.env?.ANYSCREENDIVE_DATA_DIR === "string" && opts.env.ANYSCREENDIVE_DATA_DIR.trim()
      ? expandPath(opts.env.ANYSCREENDIVE_DATA_DIR)
      : null;
  const resolvedDataDir =
    typeof opts.dataDir === "string" && opts.dataDir.trim() ? expandPath(opts.dataDir) : envDataDir ?? coreControl.dataDir;
  const resolvedCaCertPath =
    (typeof opts.caCertPath === "string" && opts.caCertPath.trim() ? expandPath(opts.caCertPath) : null) ??
    coreControl.caCertPath;
  if (resolvedCaCertPath) {
    const explicitExtraCa = typeof opts.env?.NODE_EXTRA_CA_CERTS === "string" ? opts.env.NODE_EXTRA_CA_CERTS.trim() : "";
    env.NODE_EXTRA_CA_CERTS = explicitExtraCa || resolvedCaCertPath;
  }
  const safetyTimeoutMs = Math.max(30_000, timeoutSec * 1000 + 120_000);
  const turns = [];
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "asd-eval-"));
  const promptFile = path.join(tmpDir, "prompt.txt");
  const baseArgs = ["task", "run", "--plugin", target.pluginId, "--device", target.deviceId];
  let sessionId = null;
  let runId = null;
  let stdoutJson = null;
  let deviceBusyHit = false;
  let lastAssistant = "";
  let lastStderr = "";
  let unresolved = false;
  let errorMessage = null;
  let preConsent = null;
  let answered = 0;
  let finalExitCode = 1;
  let cliTaskId = null;
  let lastRes = null;
  let stopRequestPromise = null;
  const triggerBestEffortStop = () => {
    if (stopRequestPromise) return;
    let activeBaseUrl = stopBaseUrl;
    let activeToken = coreControl.token;
    let activeCaCertPath = resolvedCaCertPath;
    if (!activeBaseUrl) {
      // Cold-start first run: Core may have written app-control.json after runCliTask started.
      const fresh = resolveCoreControl({
        coreUrl: opts.coreUrl,
        token: opts.token,
        dataDir: opts.dataDir,
        cliEntry: opts.cliEntry,
        env,
      });
      if (fresh.baseUrl && (fresh.source !== "default" || Boolean(fresh.token))) {
        activeBaseUrl = fresh.baseUrl;
        activeToken = fresh.token;
        activeCaCertPath =
          (typeof opts.caCertPath === "string" && opts.caCertPath.trim() ? expandPath(opts.caCertPath) : null) ??
          fresh.caCertPath;
      }
    }
    if (!activeBaseUrl) return;
    stopRequestPromise = requestBestEffortTaskStop({
      baseUrl: activeBaseUrl,
      token: activeToken,
      caCertPath: activeCaCertPath,
      target,
      sessionId,
      taskId: cliTaskId,
    });
  };

  const recordTurn = (res, index) => {
    const json = parseJsonLoose(res.stdout);
    if (json) stdoutJson = json;
    const sid = (typeof json?.sessionId === "string" && json.sessionId) || (typeof json?.task?.sessionId === "string" && json.task.sessionId) || null;
    if (sid) sessionId = sid;
    const turnRunId = extractRunId(json);
    if (turnRunId) runId = turnRunId;
    if (typeof json?.taskId === "string" && json.taskId) cliTaskId = json.taskId;
    else if (typeof json?.task?.taskId === "string" && json.task.taskId) cliTaskId = json.task.taskId;
    if (detectDeviceBusy(json, res.stdout, res.stderr)) deviceBusyHit = true;
    const assistant = extractAssistantText(json);
    if (assistant) lastAssistant = assistant;
    const stderrTail = res.stderr.length > 4000 ? res.stderr.slice(-4000) : res.stderr;
    lastStderr = stderrTail;
    if (res.timedOut) errorMessage = `CLI timed out after ${timeoutSec}s`;
    else if (res.error && !errorMessage) errorMessage = res.error;
    const pendingQuestion = json?.pendingQuestion ?? json?.task?.pendingQuestion ?? null;
    const turn = { index, exitCode: res.code, sessionId: sid ?? sessionId, runId: turnRunId ?? runId, pendingQuestion, assistantText: assistant, answer: null, stdoutJson: json, stderrTail, timedOut: res.timedOut, error: res.error ?? null };
    turns.push(turn);
    return turn;
  };

  try {
    await fsp.writeFile(promptFile, prompt, "utf8");
    const firstArgs = [
      ...baseArgs,
      "--prompt-file",
      promptFile,
      "--new-session",
      "--force",
      "--timeout",
      String(timeoutSec),
      "--host-tools",
      hostToolsMode,
      "--json",
    ];
    let res = await runProcess(process.execPath, [cliEntry, ...firstArgs], {
      env,
      cwd: REPO_ROOT,
      timeoutMs: safetyTimeoutMs,
      signal: opts.signal,
      onTerminate: triggerBestEffortStop,
    });
    lastRes = res;
    recordTurn(res, 0);
    finalExitCode = res.code;

    while (finalExitCode === 3) {
      const mode = policy?.mode;
      if ((mode !== "static" && mode !== "handler") || answered >= maxQuestions) {
        unresolved = true;
        break;
      }
      const current = turns[turns.length - 1];
      let answer = "";
      let beforeResumeVerify;
      if (mode === "static") {
        answer = String(policy.answer ?? "");
      } else {
        let decision;
        try {
          decision = await policy.onQuestion({
            turnIndex: answered,
            sessionId: sessionId ?? current.sessionId ?? "",
            pendingQuestion: current.pendingQuestion,
            signal: opts.signal,
          });
        } catch (err) {
          errorMessage = `onQuestion failed: ${err instanceof Error ? err.message : String(err)}`;
          unresolved = true;
          break;
        }
        answer = String(decision?.answer ?? "");
        beforeResumeVerify = decision?.beforeResumeVerify;
      }
      if (typeof beforeResumeVerify === "function") {
        let ok = false;
        let reason;
        try {
          const verified = await beforeResumeVerify();
          ok = Boolean(verified?.ok);
          reason = verified?.reason;
        } catch (err) {
          ok = false;
          reason = err instanceof Error ? err.message : String(err);
        }
        current.beforeResumeVerified = { ok, ...(typeof reason === "string" && reason ? { reason } : {}) };
        preConsent = preConsent === false ? false : ok;
      }
      if (!sessionId) {
        errorMessage = "Exit code 3 did not include sessionId";
        unresolved = true;
        break;
      }
      const answerFile = path.join(tmpDir, `answer-${answered}.txt`);
      await fsp.writeFile(answerFile, answer, "utf8");
      current.answer = answer;
      answered += 1;
      const resumeArgs = [
        ...baseArgs,
        "--session-id",
        sessionId,
        "--answer-file",
        answerFile,
        "--timeout",
        String(timeoutSec),
        "--host-tools",
        hostToolsMode,
        "--json",
      ];
      res = await runProcess(process.execPath, [cliEntry, ...resumeArgs], {
        env,
        cwd: REPO_ROOT,
        timeoutMs: safetyTimeoutMs,
        signal: opts.signal,
        onTerminate: triggerBestEffortStop,
      });
      lastRes = res;
      recordTurn(res, turns.length);
      finalExitCode = res.code;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  if (unresolved && !errorMessage) {
    errorMessage = answered >= maxQuestions ? `Maximum questions (${maxQuestions}) reached` : "Unanswered needs_input";
  }

  const lastJson = turns.length ? turns[turns.length - 1].stdoutJson : null;
  const semanticTimeout =
    ["timeout", "timed_out", "timedout"].includes(String(lastJson?.outcome ?? lastJson?.status ?? "").toLowerCase()) ||
    /timed out waiting|task timed out|cli timed out|timeout after/i.test(String(lastJson?.error ?? lastJson?.task?.error ?? ""));
  const isTimedOut = turns.some((turn) => turn.timedOut) || Boolean(lastRes?.timedOut) || semanticTimeout;
  if (isTimedOut && !stopRequestPromise) triggerBestEffortStop();
  if (stopRequestPromise) await stopRequestPromise;
  let sessionJson = null;
  let sessionError = null;
  let sessionSource = null;
  let sessionStdoutBytes = 0;
  let sessionParseError = null;
  if (sessionId) {
    const show = await fetchSessionShow({
      cliEntry,
      sessionId,
      env,
      cwd: REPO_ROOT,
      timeoutMs: 30_000,
      signal: opts.signal,
    });
    sessionStdoutBytes = typeof show.stdoutBytes === "number" ? show.stdoutBytes : Buffer.byteLength(show.stdout ?? "", "utf8");
    const stderrTail = String(show.stderr ?? "").trim().slice(-300);
    const parsed = parseJsonStrict(show.stdout);
    if (show.code === 0 && parsed.ok) {
      const payload = parsed.value;
      if (payload.ok === false) {
        const detail = payload.error?.message ?? payload.error ?? payload.reason ?? "unknown error";
        sessionError = `sessions show returned error: ${String(detail).slice(0, 400)}`;
      } else {
        sessionJson = payload.session ?? payload;
        sessionSource = "cli";
      }
    } else if (show.code === 0) {
      sessionParseError = parsed.error;
      sessionError =
        `sessions show JSON parse failed: ${parsed.error} (exit=0, stdoutBytes=${sessionStdoutBytes}` +
        `${stderrTail ? `, stderrTail=${stderrTail}` : ""})`;
    } else {
      sessionError =
        `sessions show exited ${show.code}${show.timedOut ? " (timed out)" : ""}: ` +
        `${show.error || stderrTail || parsed.error || "no output"}`;
    }
    const shouldCheckUiFallback =
      !sessionJson || isTimedOut || ((a) => a.toolCalls === 0 && a.tokens === 0)(countSessionActivity(sessionJson));
    let lastUiSnap = null;
    if (shouldCheckUiFallback) {
      lastUiSnap = await readLocalUiSessionSnapshot({ dataDir: resolvedDataDir, sessionId });
      if (lastUiSnap && isRicherSession(lastUiSnap.session, sessionJson)) {
        sessionJson = lastUiSnap.session;
        sessionSource = "ui-json-fallback";
      }
    }
    // On CLI timeout, Core may still be flushing `.ui.json` (including multi-turn runs that already
    // have Turn 1 activity); wait for mtime/size/content stability within the bounded poll window.
    if (isTimedOut && resolvedDataDir && !opts.signal?.aborted) {
      let stableReads = 0;
      for (let attempt = 0; attempt < TIMEOUT_FLUSH_MAX_ATTEMPTS; attempt += 1) {
        await delayMs(TIMEOUT_FLUSH_INTERVAL_MS);
        const nextSnap = await readLocalUiSessionSnapshot({ dataDir: resolvedDataDir, sessionId });
        if (!nextSnap) {
          stableReads = 0;
          continue;
        }
        const changed =
          !lastUiSnap ||
          nextSnap.mtimeMs !== lastUiSnap.mtimeMs ||
          nextSnap.size !== lastUiSnap.size ||
          nextSnap.raw !== lastUiSnap.raw;
        if (
          isRicherSession(nextSnap.session, sessionJson) ||
          (changed && isAtLeastAsRich(nextSnap.session, sessionJson))
        ) {
          sessionJson = nextSnap.session;
          sessionSource = "ui-json-fallback";
        }
        lastUiSnap = nextSnap;
        if (!changed && !isUiFlushInFlight(nextSnap.session)) {
          stableReads += 1;
          if (stableReads >= TIMEOUT_STABLE_READS_REQUIRED) break;
        } else {
          stableReads = 0;
        }
      }
    }
  }

  const outcome = deriveOutcome(finalExitCode, lastJson ?? stdoutJson, unresolved);
  if (!errorMessage && (finalExitCode === 1 || finalExitCode === 2)) {
    const errText = lastJson?.error ?? lastJson?.task?.error ?? (lastStderr.trim().slice(-500) || null);
    errorMessage = typeof errText === "string" && errText ? errText : null;
  }

  return {
    taskId: typeof task?.id === "string" ? task.id : null, target, cliEntry, exitCode: finalExitCode, finalExitCode, outcome,
    status: lastJson?.status ?? stdoutJson?.status ?? null, sessionId, runId, cliTaskId, assistantText: lastAssistant,
    turns, stdoutJson, sessionJson, sessionError, sessionAvailable: Boolean(sessionJson), sessionSource, sessionStdoutBytes, sessionParseError, deviceBusyHit, needsInputUnresolved: unresolved,
    preConsentZeroMutationVerified: preConsent, answerPolicyMode: policy?.mode ?? "forbid_ask",
    wallMs: Date.now() - startedAtMs, startedAtMs, timedOut: isTimedOut,
    error: errorMessage, stderrTail: lastStderr,
  };
}
