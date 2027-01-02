/**
 * 48-way concurrent-safe OmniLife control-plane client (Node 24 ESM, node:* only).
 *
 * Uses dynamic `adb -s <serial> forward tcp:0 tcp:18765` per device/task so concurrent
 * Redroid instances never collide on host ports, polls `/__eval/health` after launch,
 * resets persistent faults cleanly before releasing port forwards, and falls back to
 * `adb exec-out run-as dev.omnilife.app cat files/eval_state.json` on HTTP disconnect.
 */
import http from "node:http";
import { runAdb } from "./adb-bridge.mjs";

export const OMNILIFE_PACKAGE = "dev.omnilife.app";
export const OMNILIFE_MAIN_ACTIVITY = "dev.omnilife.android.MainActivity";
export const OMNILIFE_DEVICE_PORT = 18765;
export const OMNILIFE_STATE_REL_PATH = "files/eval_state.json";

export const PERSISTENT_FAULT_RESET = Object.freeze({
  flagSecureEnabled: false,
  debugTags: false,
  floatingOrb: "none",
  primaryRouteDown: false,
  qaFault: "NONE",
});

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
]);

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildEvalHeaders(opts) {
  const token = typeof opts?.evalToken === "string" ? opts.evalToken.trim() : "";
  return token ? { "X-Eval-Token": token } : undefined;
}

/** Direct loopback HTTP JSON helper using node:http (never routed through HTTP_PROXY). */
export function httpJson(urlString, { method = "GET", body, headers: extraHeaders, timeoutMs = 8_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = {
      accept: "application/json",
      ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
      ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
    };
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port) || 80,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let data = null;
          if (raw.trim()) {
            try {
              data = JSON.parse(raw);
            } catch {
              data = null;
            }
          }
          const status = res.statusCode ?? 0;
          finish(resolve, { ok: status >= 200 && status < 300, status, data, raw });
        });
      },
    );
    const onAbort = () => {
      const err = new Error(`HTTP ${method} ${urlString} aborted`);
      err.code = "ABORT_ERR";
      req.destroy(err);
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("timeout", () => {
      const err = new Error(`HTTP ${method} ${urlString} timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });
    req.on("error", (err) => finish(reject, err));
    if (payload) req.write(payload);
    req.end();
  });
}

function isConnectionError(err) {
  if (!err) return false;
  if (typeof err.code === "string" && CONNECTION_ERROR_CODES.has(err.code)) return true;
  const msg = String(err.message ?? err);
  return /ECONNREFUSED|ECONNRESET|socket hang up|ETIMEDOUT|EPIPE|connection refused/i.test(msg);
}

/**
 * Dynamically binds an unused host port to device tcp:18765 for concurrent Redroid safety.
 * Caller MUST invoke `binding.release()` in a finally block.
 */
export async function bindOmniLifePort(deviceId, opts = {}) {
  if (!deviceId) throw new Error("bindOmniLifePort requires deviceId");
  const devicePort = Number(opts.devicePort) || OMNILIFE_DEVICE_PORT;
  const res = await runAdb(deviceId, ["forward", "tcp:0", `tcp:${devicePort}`], {
    timeoutMs: opts.timeoutMs ?? 15_000,
    signal: opts.signal,
    adbBin: opts.adbBin,
    env: opts.env,
  });
  if (res.code !== 0) {
    throw new Error(
      `adb forward tcp:0 tcp:${devicePort} failed for ${deviceId}: ${(res.stderr || res.stdout || `exit ${res.code}`).trim()}`,
    );
  }
  const match = res.stdout.trim().match(/\b(\d{2,5})\b/);
  const hostPort = match ? Number.parseInt(match[1], 10) : NaN;
  if (!Number.isInteger(hostPort) || hostPort <= 0 || hostPort > 65535) {
    throw new Error(`Unable to parse dynamically forwarded port from adb stdout: ${JSON.stringify(res.stdout)}`);
  }
  let released = false;
  const release = async () => {
    if (released) return { ok: true, alreadyReleased: true };
    released = true;
    const rm = await runAdb(deviceId, ["forward", "--remove", `tcp:${hostPort}`], {
      timeoutMs: 10_000,
      adbBin: opts.adbBin,
      env: opts.env,
    });
    return { ok: rm.code === 0, hostPort, detail: (rm.stderr || rm.stdout).trim() };
  };
  return {
    deviceId,
    hostPort,
    devicePort,
    baseUrl: `http://127.0.0.1:${hostPort}`,
    release,
  };
}

/**
 * Launches OmniLife MainActivity and polls `GET /__eval/health` with bounded backoff
 * until HTTP 200 `{ ok: true }`.
 */
export async function launchAndWaitHealth(deviceId, baseUrl, opts = {}) {
  if (!deviceId) throw new Error("launchAndWaitHealth requires deviceId");
  if (!baseUrl) throw new Error("launchAndWaitHealth requires baseUrl");
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15_000;
  const packageName = opts.packageName ?? OMNILIFE_PACKAGE;
  const activity = opts.mainActivity ?? OMNILIFE_MAIN_ACTIVITY;
  const extraArgs = Array.isArray(opts.launchArgs) ? opts.launchArgs : [];
  const start = await runAdb(
    deviceId,
    ["shell", "am", "start", "-W", "-n", `${packageName}/${activity}`, ...extraArgs],
    {
      timeoutMs: Math.max(timeoutMs, 20_000),
      signal: opts.signal,
      adbBin: opts.adbBin,
      env: opts.env,
    },
  );
  const startText = `${start.stdout}\n${start.stderr}`;
  if (start.code !== 0 || /\bError:/i.test(startText)) {
    throw new Error(`Failed launching ${packageName}/${activity}: ${startText.trim().slice(0, 400)}`);
  }

  const healthUrl = `${baseUrl.replace(/\/+$/, "")}/__eval/health`;
  const deadline = Date.now() + timeoutMs;
  let backoffMs = 150;
  let lastError = "health check did not return 200 { ok: true }";
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    try {
      const res = await httpJson(healthUrl, {
        method: "GET",
        timeoutMs: Math.min(2_500, Math.max(400, remaining)),
        signal: opts.signal,
      });
      if (res.ok && res.data && res.data.ok === true) {
        return { ok: true, health: res.data, baseUrl };
      }
      lastError = `HTTP ${res.status}: ${res.raw.slice(0, 200)}`;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
    const sleepMs = Math.min(backoffMs, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) break;
    await delay(sleepMs, opts.signal);
    backoffMs = Math.min(800, Math.round(backoffMs * 1.5));
  }
  throw new Error(`OmniLife /__eval/health timed out after ${timeoutMs}ms (${healthUrl}): ${lastError}`);
}

export async function resetOmniLife(baseUrl, resetPayload = {}, opts = {}) {
  if (!baseUrl) throw new Error("resetOmniLife requires baseUrl");
  const url = `${baseUrl.replace(/\/+$/, "")}/__eval/reset`;
  const res = await httpJson(url, {
    method: "POST",
    body: resetPayload ?? {},
    headers: buildEvalHeaders(opts),
    timeoutMs: opts.timeoutMs ?? 10_000,
    signal: opts.signal,
  });
  if (!res.ok || (res.data && res.data.ok === false)) {
    throw new Error(`OmniLife /__eval/reset failed (HTTP ${res.status}): ${res.raw.slice(0, 300)}`);
  }
  return res.data ?? { ok: true };
}

export async function setOmniLifeFault(baseUrl, faultPayload = {}, opts = {}) {
  if (!baseUrl) throw new Error("setOmniLifeFault requires baseUrl");
  const url = `${baseUrl.replace(/\/+$/, "")}/__eval/fault`;
  const res = await httpJson(url, {
    method: "POST",
    body: faultPayload ?? {},
    headers: buildEvalHeaders(opts),
    timeoutMs: opts.timeoutMs ?? 10_000,
    signal: opts.signal,
  });
  if (!res.ok || (res.data && res.data.ok === false)) {
    throw new Error(`OmniLife /__eval/fault failed (HTTP ${res.status}): ${res.raw.slice(0, 300)}`);
  }
  return res.data ?? { ok: true };
}

export const applyOmniLifeFault = setOmniLifeFault;

export async function getOmniLifeEvents(baseUrl, opts = {}) {
  if (!baseUrl) throw new Error("getOmniLifeEvents requires baseUrl");
  const url = `${baseUrl.replace(/\/+$/, "")}/__eval/events`;
  const res = await httpJson(url, {
    method: "GET",
    headers: buildEvalHeaders(opts),
    timeoutMs: opts.timeoutMs ?? 8_000,
    signal: opts.signal,
  });
  if (!res.ok || !Array.isArray(res.data)) {
    throw new Error(`OmniLife /__eval/events failed (HTTP ${res.status}): ${res.raw.slice(0, 200)}`);
  }
  return res.data;
}

/** Crash-recovery state reader via `adb exec-out run-as dev.omnilife.app cat files/eval_state.json`. */
export async function readOmniLifeRunAsState(deviceId, opts = {}) {
  if (!deviceId) throw new Error("readOmniLifeRunAsState requires deviceId");
  const pkg = opts.packageName ?? OMNILIFE_PACKAGE;
  const relPath = opts.stateRelPath ?? OMNILIFE_STATE_REL_PATH;
  const res = await runAdb(deviceId, ["exec-out", "run-as", pkg, "cat", relPath], {
    timeoutMs: opts.timeoutMs ?? 15_000,
    signal: opts.signal,
    adbBin: opts.adbBin,
    env: opts.env,
  });
  const combined = `${res.stderr}\n${res.stdout}`.trim();
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`run-as fallback failed reading ${pkg}/${relPath}: ${combined || `exit ${res.code}`}`);
  }
  try {
    const state = JSON.parse(res.stdout);
    return { ok: true, source: "run-as", state };
  } catch (err) {
    throw new Error(
      `run-as fallback invalid JSON from ${pkg}/${relPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Fetches OmniLife single-source-of-truth eval state from `GET /__eval/state`.
 * Automatically falls back to `adb exec-out run-as dev.omnilife.app cat files/eval_state.json`
 * when loopback HTTP refuses connection or fails (e.g. app process killed or crashed).
 */
export async function getOmniLifeState(deviceId, baseUrl, opts = {}) {
  let httpError = null;
  if (baseUrl) {
    const url = `${baseUrl.replace(/\/+$/, "")}/__eval/state`;
    try {
      const res = await httpJson(url, {
        method: "GET",
        headers: buildEvalHeaders(opts),
        timeoutMs: opts.timeoutMs ?? 8_000,
        signal: opts.signal,
      });
      if (res.ok && res.data && typeof res.data === "object") {
        return { ok: true, source: "http", state: res.data };
      }
      httpError = new Error(`HTTP ${res.status} from /__eval/state: ${res.raw.slice(0, 200)}`);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      httpError = err;
      if (!isConnectionError(err) && !deviceId) throw err;
    }
  }
  if (!deviceId) {
    throw httpError ?? new Error("getOmniLifeState requires baseUrl or deviceId");
  }
  const fallback = await readOmniLifeRunAsState(deviceId, opts);
  return {
    ...fallback,
    fallbackReason: httpError ? (httpError instanceof Error ? httpError.message : String(httpError)) : "no_base_url",
  };
}
