// Minimal headless Chromium CDP helper for golden-sanity.mjs.
// Pure ESM, Node 24 built-ins only (uses global WebSocket & fetch).
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export function findChromeBin() {
  const candidates = [
    process.env.CHROME_BIN,
    path.join(os.homedir(), ".cache/ms-playwright/chromium-1223/chrome-linux64/chrome"),
    path.join(os.homedir(), ".cache/ms-playwright/chromium-1181/chrome-linux/chrome"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No Chromium binary found. Set CHROME_BIN.");
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForJson(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (res.ok) return res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    this.ws.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result ?? {});
      } else if (typeof msg.method === "string") {
        const key = `${msg.sessionId || ""}:${msg.method}`;
        const exact = this.listeners.get(key) ?? [];
        const wild = this.listeners.get(`*:${msg.method}`) ?? [];
        for (const fn of [...exact, ...wild]) {
          try { fn(msg.params ?? {}, msg.sessionId); } catch {}
        }
      }
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("CDP socket closed")); }
      this.pending.clear();
    });
  }

  async open() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP open timeout")), 5_000);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP error")); }, { once: true });
    });
  }

  on(method, fn, sessionId = "*") {
    const key = `${sessionId}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
    return () => {
      const list = this.listeners.get(key);
      if (list) this.listeners.set(key, list.filter((x) => x !== fn));
    };
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP closed before ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  async close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

export async function launchHeadlessChrome({ downloadDir }) {
  const chromeBin = findChromeBin();
  const port = await getFreePort();
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "websim-golden-chrome-"));
  const proc = spawn(chromeBin, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1440,900",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let browserWsUrl;
  try {
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`, 12_000);
    browserWsUrl = version.webSocketDebuggerUrl;
  } catch (err) {
    proc.kill("SIGKILL");
    await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const browser = new CdpConnection(browserWsUrl);
  await browser.open();
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath: downloadDir,
    eventsEnabled: true,
  });

  return {
    port,
    browser,
    async newPage() {
      const targets = await browser.send("Target.getTargets");
      const existing = (targets.targetInfos || []).find((t) => t.type === "page");
      const targetId = existing ? existing.targetId : (await browser.send("Target.createTarget", { url: "about:blank" })).targetId;
      const list = await waitForJson(`http://127.0.0.1:${port}/json/list`, 5_000);
      const pageInfo = list.find((t) => t.id === targetId) || list.find((t) => t.type === "page");
      const cdp = new CdpConnection(pageInfo.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send("Page.enable");
      await cdp.send("Network.enable", { maxPostDataSize: 2_000_000 });
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      return { targetId, cdp };
    },
    async close() {
      await browser.close().catch(() => {});
      proc.kill("SIGKILL");
      await new Promise((r) => { proc.once("exit", r); setTimeout(r, 2_000); });
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function evalJs(cdp, expression, awaitPromise = false) {
  const res = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
  if (res.exceptionDetails) {
    throw new Error(`JS error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails.exception)}`);
  }
  return res.result?.value;
}

export async function waitFor(fn, { timeoutMs = 12_000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

export async function clickSel(cdp, selector) {
  await waitFor(() => evalJs(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({block:"center"}); el.click(); return true; })()`), { label: `click ${selector}` });
}

export async function setInputValue(cdp, selector, value) {
  await waitFor(() => evalJs(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, ${JSON.stringify(String(value))});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`), { label: `set ${selector}` });
}

export async function hoverElement(cdp, selector) {
  const box = await waitFor(() => evalJs(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`), { label: `hover ${selector}` });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
}

export async function clearBrowserCache(cdp) {
  await cdp.send("Network.clearBrowserCache").catch(() => {});
}

export async function waitText(cdp, needle, timeoutMs = 12_000) {
  await waitFor(() => evalJs(cdp, `document.body && document.body.innerText.includes(${JSON.stringify(needle)})`), { timeoutMs, label: `text "${needle}"` });
}

export function attachNetworkRecorder(cdp) {
  const byId = new Map();
  const requests = [];
  const offReq = cdp.on("Network.requestWillBeSent", (p) => {
    const rawUrl = p.request?.url || "";
    if (!/^https?:\/\//i.test(rawUrl)) return;
    const url = typeof p.request?.urlFragment === "string" && p.request.urlFragment && !rawUrl.includes("#")
      ? `${rawUrl}${p.request.urlFragment}`
      : rawUrl;
    const rec = {
      requestId: p.requestId,
      url,
      method: String(p.request.method || "GET").toUpperCase(),
      headers: Object.entries(p.request.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
      postData: p.request.postData || "",
      startedAtMs: Date.now(),
      startedDateTime: new Date().toISOString(),
      durationMs: 0,
      status: 0,
    };
    byId.set(p.requestId, rec);
    requests.push(rec);
  });
  const offExtra = cdp.on("Network.requestWillBeSentExtraInfo", (p) => {
    const rec = byId.get(p.requestId);
    if (!rec || !p.headers) return;
    const map = new Map(rec.headers.map((h) => [h.name.toLowerCase(), h]));
    for (const [name, value] of Object.entries(p.headers)) map.set(name.toLowerCase(), { name, value: String(value) });
    rec.headers = [...map.values()];
  });
  const offRes = cdp.on("Network.responseReceived", (p) => {
    const rec = byId.get(p.requestId);
    if (!rec) return;
    rec.status = Number(p.response?.status || 0);
    rec.durationMs = Date.now() - rec.startedAtMs;
  });
  return {
    getRequests: () => requests.slice(),
    clear: () => { byId.clear(); requests.length = 0; },
    detach: () => { offReq(); offExtra(); offRes(); },
  };
}

export async function installFetchInterceptor(cdp, handler) {
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  const off = cdp.on("Fetch.requestPaused", async (params) => {
    try {
      await handler(params, {
        fulfill: async (status, body, contentType = "application/json; charset=utf-8") => {
          const text = typeof body === "string" ? body : JSON.stringify(body);
          await cdp.send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: status,
            responseHeaders: [{ name: "content-type", value: contentType }],
            body: Buffer.from(text, "utf8").toString("base64"),
          }).catch(() => {});
        },
        continueReq: async (extraHeaders = null) => {
          const reqHeaders = Object.entries({ ...(params.request?.headers || {}), ...(extraHeaders || {}) })
            .map(([name, value]) => ({ name, value: String(value) }));
          await cdp.send("Fetch.continueRequest", {
            requestId: params.requestId,
            ...(extraHeaders ? { headers: reqHeaders } : {}),
          }).catch(() => {});
        },
      });
    } catch {
      await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
    }
  });
  return async () => {
    off();
    await cdp.send("Fetch.disable").catch(() => {});
  };
}
