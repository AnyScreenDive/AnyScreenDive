// Layer 4 read-only terminal CDP DOM/URL/iframe/viewport checks.
// Pure ESM, Node 24 built-ins only.
import fs from "node:fs/promises";
import path from "node:path";

async function sendCdpCommandReadOnly({ coreUrl, token, target, method, params = {}, timeoutMs = 4_000 }) {
  if (!coreUrl || !target?.deviceId || !method) return null;
  const base = String(coreUrl).replace(/\/+$/, "");
  const pluginId = target.pluginId || "chrome-cdp";
  const deviceId = String(target.deviceId);
  const headers = token ? { Authorization: `Bearer ${token}`, "X-AnyScreenDive-Token": token } : {};

  let pageTarget = null;
  for (const url of [
    `${base}/api/v1/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/devtools/json/list`,
    `${base}/devtools/chrome/${encodeURIComponent(deviceId)}/json/list`,
  ]) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) continue;
      const body = await res.json().catch(() => null);
      const list = Array.isArray(body) ? body : Array.isArray(body?.targets) ? body.targets : [];
      const pages = list.filter((t) => t && (!t.type || t.type === "page") && t.webSocketDebuggerUrl);
      pageTarget =
        (target.pageTargetId ? pages.find((t) => t.id === target.pageTargetId) : null) ||
        pages.find((t) => typeof t.url === "string" && t.url !== "about:blank") ||
        pages[0] ||
        null;
      if (pageTarget) break;
    } catch {
      // Try fallback discovery URL.
    }
  }
  if (!pageTarget?.webSocketDebuggerUrl) return null;

  const core = new URL(base);
  const wsProto = core.protocol === "https:" ? "wss:" : "ws:";
  const parsedWs = new URL(pageTarget.webSocketDebuggerUrl, `${core.protocol}//${core.host}`);
  const subPath = parsedWs.pathname.startsWith("/devtools/chrome/")
    ? parsedWs.pathname.replace(/^\/devtools\/chrome\/[^/]+/, "")
    : parsedWs.pathname;
  const wsUrl =
    parsedWs.host === core.host && parsedWs.pathname.startsWith("/devtools/chrome/")
      ? parsedWs.toString()
      : `${wsProto}//${core.host}/devtools/chrome/${encodeURIComponent(deviceId)}${subPath}${parsedWs.search}`;

  const ws = token
    ? new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}`, "X-AnyScreenDive-Token": token } })
    : new WebSocket(wsUrl);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id !== 1) return;
        if (msg.error) return finish(null);
        finish(msg.result ?? {});
      } catch {
        finish(null);
      }
    });
    ws.addEventListener("error", () => finish(null));
    ws.addEventListener("close", () => finish(null));
  });
}

/**
 * Evaluates a read-only JS expression against the active Chrome page via Core's CDP proxy.
 * Uses only Node 24 global WebSocket. Fails softly with null when proxy/target is unavailable.
 */
export async function evalPageReadOnly({ coreUrl, token, target, expression, timeoutMs = 4_000 }) {
  if (!expression) return null;
  const res = await sendCdpCommandReadOnly({
    coreUrl,
    token,
    target,
    method: "Runtime.evaluate",
    params: { expression, returnByValue: true, awaitPromise: false },
    timeoutMs,
  });
  if (!res || res.exceptionDetails) return null;
  return res.result?.value ?? null;
}

/**
 * Clears Chromium's HTTP cache via Core's CDP proxy so cached assets cannot bypass HTTP mocks.
 * Fails softly with false when proxy/target is unavailable.
 */
export async function clearBrowserCacheReadOnly({ coreUrl, token, target, timeoutMs = 3_000 }) {
  const res = await sendCdpCommandReadOnly({
    coreUrl,
    token,
    target,
    method: "Network.clearBrowserCache",
    params: {},
    timeoutMs,
  });
  return res !== null;
}

export const TERMINAL_SNAPSHOT_EXPR = `(() => {
  const iframe = document.querySelector('iframe[data-testid="invoice-subapp-frame"], iframe');
  let iframeUrl = "";
  let iframeText = "";
  if (iframe) {
    try {
      iframeUrl = iframe.contentWindow ? iframe.contentWindow.location.href : iframe.getAttribute("src") || "";
      iframeText = iframe.contentDocument && iframe.contentDocument.body ? iframe.contentDocument.body.innerText.slice(0, 4000) : "";
    } catch {
      iframeUrl = iframe.getAttribute("src") || "";
    }
  }
  const crossBorderTable = document.querySelector('[data-testid="cross-border-table"]');
  const subsidyTable = document.querySelector('[data-testid="subsidy-ledger-table"]');
  const batchPayBtn = document.querySelector('[data-testid="batch-pay-btn"]');
  const saveDraftBtn = document.querySelector('[data-testid="save-draft-btn"]');
  const adoptBtn = document.querySelector('[data-testid="adopt-config-btn"]');
  const reportButtonStates = {};
  for (const btn of document.querySelectorAll('[data-testid^="download-report-"]')) {
    const id = (btn.getAttribute("data-testid") || "").slice("download-report-".length);
    if (!id) continue;
    reportButtonStates[id] = { present: true, disabled: Boolean(btn.disabled) };
  }
  return {
    href: location.href,
    origin: location.origin,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    title: document.title,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : true,
    bodyTextSample: document.body ? document.body.innerText.slice(0, 4000) : "",
    iframeSrc: iframe ? iframe.getAttribute("src") || "" : "",
    iframeUrl,
    iframeText,
    crossBorderPresent: Boolean(crossBorderTable),
    crossBorderCheckboxCount: crossBorderTable ? crossBorderTable.querySelectorAll('input[type="checkbox"]').length : 0,
    subsidyPresent: Boolean(subsidyTable),
    subsidyCheckboxCount: subsidyTable ? subsidyTable.querySelectorAll('input[type="checkbox"]').length : 0,
    batchPayBtnPresent: Boolean(batchPayBtn),
    batchPayBtnDisabled: batchPayBtn ? Boolean(batchPayBtn.disabled) : null,
    saveDraftDisabled: saveDraftBtn ? Boolean(saveDraftBtn.disabled) : null,
    adoptDisabled: adoptBtn ? Boolean(adoptBtn.disabled) : null,
    reportButtonStates,
    setupPageTitle: document.querySelector('[data-testid="setup-page-title"]')?.textContent?.trim() || "",
    committedEntityBadge: document.querySelector('[data-testid="committed-entity-badge"]')?.textContent?.trim() || "",
    authNoticeDismissed: (() => { try { return localStorage.getItem("__MicroApp__invoice:auth-notice:dismissed"); } catch { return null; } })(),
    opaqueVoucherFramePresent: Boolean(document.querySelector('[data-testid="opaque-voucher-frame"]')),
    analyticsTrendChartPresent: Boolean(document.querySelector('[data-testid="analytics-trend-chart"]')),
    maskLockedAlertPresent: Boolean(document.querySelector('[data-testid="mask-locked-alert"]')),
    ssoRequiredAlertPresent: Boolean(document.querySelector('[data-testid="sso-required-alert"]')),
  };
})()`;

/**
 * Parses CSV lines respecting simple RFC 4180 double-quoted fields.
 */
export function parseCsv(text) {
  const clean = String(text ?? "").replace(/^\uFEFF/, "").trim();
  if (!clean) return { headers: [], rows: [] };
  const parseLine = (line) => {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i += 1; }
          else inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const lines = clean.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = parseLine(lines[0]).map((h) => h.trim());
  const rows = lines.slice(1).map((line) => {
    const cols = parseLine(line);
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = (cols[idx] ?? "").trim(); });
    return obj;
  });
  return { headers, rows };
}

export function sanitizeDownloadSegment(value) {
  return String(value ?? "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "chrome";
}

/**
 * Layer 3 CSV download verifier: reads real CSV files from the controlled download directory
 * (ANYSCREENDIVE_CHROME_DOWNLOAD_DIR or explicit prepState.downloadDir) and validates headers/rows.
 * When deviceId is provided and a per-device subdir exists under downloadDir, searches ONLY that subdir.
 */
export async function verifyDownloadedCsv({
  downloadDir,
  deviceId = "",
  expectedHeaders,
  minRows = 1,
  startedAtMs = 0,
  expectedFilenamePattern = null,
}) {
  const rootDir = downloadDir || process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR || "";
  if (!rootDir) {
    return { ok: false, checked: false, reason: "no controlled download directory configured" };
  }
  const resolvedRoot = path.resolve(rootDir);
  let dir = resolvedRoot;
  const rawDeviceId = String(deviceId || "").trim();
  if (rawDeviceId) {
    const seg = sanitizeDownloadSegment(rawDeviceId);
    if (path.basename(resolvedRoot) !== seg) {
      const scopedDir = path.join(resolvedRoot, seg);
      const scopedStat = await fs.stat(scopedDir).catch(() => null);
      if (scopedStat?.isDirectory()) dir = scopedDir;
    }
  }
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    return { ok: false, checked: false, reason: `cannot read download dir: ${err.message}` };
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".crdownload") || entry.name.endsWith(".tmp")) continue;
    if (expectedFilenamePattern && !expectedFilenamePattern.test(entry.name)) {
      // Allow allowAndName GUID files (no extension) when CDP sets downloadBehavior="allowAndName".
      const isGuidLike = /^[0-9a-f-]{16,}$/i.test(entry.name);
      if (!isGuidLike && !entry.name.endsWith(".csv")) continue;
    }
    const fullPath = path.join(dir, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat || stat.size === 0) continue;
    if (startedAtMs > 0 && stat.mtimeMs + 1000 < startedAtMs) continue;
    candidates.push({ name: entry.name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of candidates) {
    const raw = await fs.readFile(file.fullPath, "utf8").catch(() => "");
    if (!raw.trim()) continue;
    const { headers, rows } = parseCsv(raw);
    const missingHeaders = (expectedHeaders || []).filter((h) => !headers.includes(h));
    if (missingHeaders.length === 0 && rows.length >= minRows) {
      return {
        ok: true,
        checked: true,
        fileName: file.name,
        byteSize: file.size,
        headers,
        rowCount: rows.length,
        sampleRow: rows[0] ?? null,
      };
    }
  }
  return {
    ok: false,
    checked: true,
    reason: candidates.length === 0 ? "no non-empty CSV file found in download dir" : "downloaded file headers or rowCount mismatch",
    candidateCount: candidates.length,
  };
}
