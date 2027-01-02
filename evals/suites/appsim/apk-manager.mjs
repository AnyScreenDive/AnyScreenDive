/**
 * AppSim APK cache/download/install manager (Node 24 ESM, `node:*` only).
 * Delegates adb, Python discovery, and bridge invocation to `./adb-bridge.mjs`.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, rename, stat, unlink } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import { APPSIM_APPS, APPSIM_APP_ORDER, APPSIM_DEFAULT_APK_CACHE, normalizeAppSlug } from "./presets.mjs";
import {
  APPSIM_SETUP_CMD, BRIDGE_PATH, callBridge, expandHome, findAppsimDir, findPython,
  isPackageDebuggable, listInstalledPackages, runAdb, runBridgeProcess, runProcess,
} from "./adb-bridge.mjs";

export {
  APPSIM_SETUP_CMD, BRIDGE_PATH, callBridge, expandHome, findAppsimDir, findPython,
  isPackageDebuggable, listInstalledPackages, runAdb, runBridgeProcess, runProcess,
};

export const resolveCacheDir = (cacheDir) => expandHome(cacheDir || APPSIM_DEFAULT_APK_CACHE);

/** Resolves local APK overrides from env (`ASD_APPSIM_LOCAL_APK_<SLUG_UPPER>`) and explicit CLI/options entries. */
export function parseLocalApkOverrides(input, env = process.env) {
  const overrides = {};
  if (env && typeof env === "object") {
    for (const slug of Object.keys(APPSIM_APPS)) {
      const raw = String(env[`ASD_APPSIM_LOCAL_APK_${slug.toUpperCase()}`] ?? "").trim();
      if (raw) overrides[slug] = expandHome(raw);
    }
  }
  const addPair = (rawSlug, rawPath) => {
    const slug = normalizeAppSlug(rawSlug);
    const trimmed = String(rawPath ?? "").trim();
    if (!slug || !APPSIM_APPS[slug]) throw new Error(`Unknown app slug in --local-apk: '${rawSlug}'`);
    if (!trimmed) throw new Error(`Missing APK path in --local-apk for '${rawSlug}'`);
    overrides[slug] = expandHome(trimmed);
  };
  const addSpec = (spec) => {
    for (const token of String(spec ?? "").split(",")) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0 || eq === trimmed.length - 1) throw new Error(`Invalid --local-apk '${trimmed}'; expected <slug>=<path>`);
      addPair(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  };
  if (typeof input === "string") addSpec(input);
  else if (Array.isArray(input)) for (const item of input) addSpec(item);
  else if (input && typeof input === "object") {
    for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== null && String(v).trim()) addPair(k, v);
  }
  return overrides;
}

export function resolveLocalApkPath(meta, { localApks, env = process.env } = {}) {
  const slug = typeof meta === "string" ? normalizeAppSlug(meta) : meta?.slug;
  return slug ? parseLocalApkOverrides(localApks, env)[slug] ?? null : null;
}

export function resolveAppMeta(app) {
  if (app && typeof app === "object" && app.packageName) return app;
  const slug = normalizeAppSlug(typeof app === "object" ? app?.slug || app?.app : app);
  if (!slug || !APPSIM_APPS[slug]) throw new Error(`Unknown AppSim app: ${String(app)}`);
  return APPSIM_APPS[slug];
}

export function resolveAppList(apps) {
  if (!apps || (Array.isArray(apps) && apps.length === 0)) return APPSIM_APP_ORDER.map((slug) => APPSIM_APPS[slug]);
  const raw = Array.isArray(apps) ? apps : String(apps).split(",");
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item === "string" && !item.trim()) continue;
    const meta = resolveAppMeta(item);
    if (!seen.has(meta.slug)) { seen.add(meta.slug); out.push(meta); }
  }
  return out;
}

export function resolveApkDownloadUrl(meta, env = process.env) {
  const baseUrl = meta.downloadUrl;
  const mirror = String(env.GITHUB_MIRROR ?? "").trim();
  if (!mirror) return baseUrl;
  if (mirror.includes("{url}")) return mirror.replaceAll("{url}", baseUrl);
  if (mirror.includes("{repo}")) {
    return mirror.replaceAll("{repo}", meta.repo).replaceAll("{tag}", meta.releaseTag).replaceAll("{file}", meta.apkFileName);
  }
  return `${mirror.replace(/\/+$/, "")}/${baseUrl}`;
}

function normalizeProxyUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`); } catch { return null; }
}

function bypassProxyFor(hostname, env = process.env) {
  const raw = String(env.NO_PROXY ?? env.no_proxy ?? "").trim();
  if (!raw) return false;
  const host = String(hostname ?? "").toLowerCase();
  for (const entry of raw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)) {
    if (entry === "*") return true;
    const clean = entry.replace(/^\./, "");
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

function proxyForUrl(url, env = process.env) {
  if (bypassProxyFor(url.hostname, env)) return null;
  if (url.protocol === "https:") {
    return normalizeProxyUrl(env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy);
  }
  return normalizeProxyUrl(env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy);
}

const basicProxyAuth = (proxy) =>
  proxy.username ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` : null;

function connectViaProxy(proxy, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80) });
    let settled = false;
    let buffer = Buffer.alloc(0);
    const onAbort = () => fail(new Error("download aborted"));
    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    };
    const succeed = (tlsSocket) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(tlsSocket);
    };
    if (signal) {
      if (signal.aborted) return fail(new Error("download aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
    socket.setTimeout(30_000, () => fail(new Error("proxy CONNECT timed out")));
    socket.on("error", fail);
    socket.on("connect", () => {
      const auth = basicProxyAuth(proxy);
      socket.write([`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`, "Proxy-Connection: keep-alive", ...(auth ? [`Proxy-Authorization: ${auth}`] : []), "", ""].join("\r\n"));
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buffer.subarray(0, idx).toString("latin1");
      const rest = buffer.subarray(idx + 4);
      if (!/^HTTP\/\d(?:\.\d)?\s+200\b/i.test(head)) return fail(new Error(`proxy CONNECT rejected: ${head.split("\r\n")[0]}`));
      socket.removeAllListeners("data");
      socket.setTimeout(0);
      if (rest.length > 0) socket.unshift(rest);
      const tlsSocket = tls.connect({ socket, servername: targetHost, ALPNProtocols: ["http/1.1"] });
      tlsSocket.once("secureConnect", () => succeed(tlsSocket));
      tlsSocket.once("error", fail);
    });
  });
}

function requestWithSignal(start, signal) {
  return new Promise((resolve, reject) => {
    const req = start(resolve);
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) req.destroy(new Error("download aborted"));
      else signal.addEventListener("abort", () => req.destroy(new Error("download aborted")), { once: true });
    }
    req.end();
  });
}

async function openDownloadStream(urlString, { signal, redirects = 5, env = process.env } = {}) {
  const url = new URL(urlString);
  const proxy = proxyForUrl(url, env);
  const headers = { "user-agent": "anyscreendive-appsim-apk-manager/1.0", accept: "*/*" };
  const isHttps = url.protocol === "https:";
  let responsePromise;
  if (!proxy) {
    responsePromise = requestWithSignal((resolve) => (isHttps ? https : http).request(url, { method: "GET", headers }, (res) => resolve({ res, cleanup: () => {} })), signal);
  } else if (isHttps) {
    const tunnel = await connectViaProxy(proxy, url.hostname, Number(url.port) || 443, signal);
    responsePromise = requestWithSignal((resolve) => https.request(url, { method: "GET", headers, agent: false, createConnection: () => tunnel }, (res) => resolve({ res, cleanup: () => tunnel.destroy() })), signal);
  } else {
    const auth = basicProxyAuth(proxy);
    const targetHeaders = { ...headers, Host: url.host, ...(auth ? { "Proxy-Authorization": auth } : {}) };
    responsePromise = requestWithSignal((resolve) => http.request({ host: proxy.hostname, port: Number(proxy.port) || 80, method: "GET", path: url.href, headers: targetHeaders }, (res) => resolve({ res, cleanup: () => {} })), signal);
  }
  const { res, cleanup } = await responsePromise;
  const status = res.statusCode ?? 0;
  if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
    res.resume();
    cleanup();
    if (redirects <= 0) throw new Error(`Too many redirects downloading ${urlString}`);
    return openDownloadStream(new URL(res.headers.location, url).href, { signal, redirects: redirects - 1, env });
  }
  if (status !== 200) {
    res.resume();
    cleanup();
    throw new Error(`HTTP ${status} downloading ${urlString}`);
  }
  return { res, cleanup };
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

export async function ensureCachedApk(meta, { cacheDir, signal, env = process.env, verifySha = true } = {}) {
  const dir = resolveCacheDir(cacheDir);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, meta.apkFileName);
  try {
    const st = await stat(target);
    if (st.isFile() && st.size > 0 && (!verifySha || !meta.sha256 || (await sha256File(target)) === meta.sha256)) {
      return { path: target, cached: true, size: st.size, sha256: meta.sha256 ?? null };
    }
    if (st.isFile()) await unlink(target).catch(() => {});
  } catch { /* cache miss */ }
  const part = `${target}.part`;
  await unlink(part).catch(() => {});
  const url = resolveApkDownloadUrl(meta, env);
  const { res, cleanup } = await openDownloadStream(url, { signal, env });
  try {
    await pipeline(res, createWriteStream(part, { mode: 0o644 }), { signal });
  } catch (err) {
    cleanup();
    await unlink(part).catch(() => {});
    throw new Error(`Failed downloading ${meta.apkFileName}: ${err instanceof Error ? err.message : String(err)}`);
  }
  cleanup();
  await chmod(part, 0o644).catch(() => {});
  const digest = await sha256File(part);
  if (verifySha && meta.sha256 && digest !== meta.sha256) {
    await unlink(part).catch(() => {});
    throw new Error(`SHA-256 mismatch for ${meta.apkFileName}: expected ${meta.sha256}, got ${digest}`);
  }
  await rename(part, target);
  return { path: target, cached: false, size: (await stat(target)).size, sha256: digest, downloadUrl: url };
}

function toolCallSucceeded(result) {
  if (result === true) return true;
  if (!result || typeof result !== "object") return false;
  if (result.ok === false || (result.ok !== true && result.error)) return false;
  if (result.data && typeof result.data === "object" && result.data.ok === false) return false;
  return result.ok === true || typeof result.summary === "string" || typeof result.data === "object";
}

function toolCallError(result, fallback) {
  if (!result) return fallback;
  if (typeof result === "string") return result;
  return result.error || result.data?.error || result.summary || fallback;
}

export async function installApk({ deviceId, apkPath, packageName, callDeviceTool, signal, adbBin, env }) {
  let method = "adb";
  let toolError = null;
  let installed = false;
  if (typeof callDeviceTool === "function") {
    try {
      const result = await callDeviceTool("usb-android", "install_app", { apkPath, replace: true });
      if (toolCallSucceeded(result)) { installed = true; method = "osp"; }
      else toolError = toolCallError(result, "usb-android install_app returned failure");
    } catch (err) {
      toolError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!installed) {
    const res = await runAdb(deviceId, ["install", "-r", apkPath], { timeoutMs: 180_000, signal, adbBin, env });
    installed = res.code === 0 && !/Failure \[|\bINSTALL_FAILED/i.test(`${res.stdout}\n${res.stderr}`);
    if (!installed) {
      return { ok: false, packageName, method: "adb", error: (res.stderr || res.stdout || `adb install exited ${res.code}`).trim(), ...(toolError ? { toolError } : {}) };
    }
  }
  const debug = await isPackageDebuggable(deviceId, packageName, { adbBin, env, signal });
  return { ok: debug.debuggable, packageName, method, debuggable: debug.debuggable, detail: debug.detail, ...(toolError ? { toolError } : {}), ...(debug.debuggable ? {} : { error: "installed APK is not debuggable" }) };
}

export async function ensureApksInstalled({ deviceId, apps, cacheDir, callDeviceTool, force = false, signal, adbBin, env = process.env, localApks } = {}) {
  if (!deviceId) throw new Error("ensureApksInstalled requires deviceId");
  const appList = resolveAppList(apps);
  const dir = resolveCacheDir(cacheDir);
  const localOverrides = parseLocalApkOverrides(localApks, env);
  let installedPackages;
  try {
    installedPackages = await listInstalledPackages(deviceId, { adbBin, env, signal });
  } catch (err) {
    return {
      ok: false, error: err instanceof Error ? err.message : String(err), cacheDir: dir,
      installed: [], skipped: [], failed: appList.map((app) => ({ app: app.slug, packageName: app.packageName, error: "device query failed" })), results: [],
    };
  }
  const results = [];
  const installedSlugs = [];
  const skippedSlugs = [];
  const failed = [];
  for (const app of appList) {
    const localPath = localOverrides[app.slug] ?? null;
    if (installedPackages.has(app.packageName) && !force && !localPath) {
      skippedSlugs.push(app.slug);
      results.push({ app: app.slug, packageName: app.packageName, status: "skipped", reason: "already installed" });
      continue;
    }
    let cached;
    try {
      if (localPath) {
        const st = await stat(localPath);
        if (!st.isFile() || st.size <= 0) throw new Error(`Local APK is not a non-empty file: ${localPath}`);
        cached = { path: localPath, cached: true, size: st.size, source: "local" };
      } else {
        cached = await ensureCachedApk(app, { cacheDir: dir, signal, env });
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      failed.push({ app: app.slug, packageName: app.packageName, error });
      results.push({ app: app.slug, packageName: app.packageName, status: "failed", ...(localPath ? { source: "local" } : {}), error });
      continue;
    }
    const install = await installApk({ deviceId, apkPath: cached.path, packageName: app.packageName, callDeviceTool, signal, adbBin, env });
    const entry = { app: app.slug, packageName: app.packageName, apkPath: cached.path, cached: cached.cached, source: cached.source ?? "release", method: install.method };
    if (install.ok) {
      installedSlugs.push(app.slug);
      results.push({ ...entry, status: "installed", debuggable: true });
    } else {
      const error = install.error || install.detail || "install failed";
      failed.push({ app: app.slug, packageName: app.packageName, error });
      results.push({ ...entry, status: "failed", error });
    }
  }
  return {
    ok: failed.length === 0, cacheDir: dir, installed: installedSlugs, skipped: skippedSlugs, failed, results,
    detail: failed.length === 0
      ? `installed ${installedSlugs.length} APK(s), skipped ${skippedSlugs.length} already-installed`
      : `failed to install ${failed.length} APK(s): ${failed.map((item) => item.app).join(", ")}`,
  };
}

export default ensureApksInstalled;
