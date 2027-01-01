// Lightweight HAR 1.2 recorder via Core's Chrome DevTools Proxy (CDP Network domain).
// Only uses Node built-ins (WebSocket + tls-http helpers) and never leaks the WebSocket connection.
import { ensureTrustedCa, fetchJson, readCaCert, resolveCaCertPath } from "./tls-http.mjs";

const DISCOVERY_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_ENTRIES = 10_000;

function normalizeTargetList(body) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object" && Array.isArray(body.targets)) return body.targets;
  if (body && typeof body === "object" && body.webSocketDebuggerUrl) return [body];
  return [];
}

function isPageTarget(t) {
  if (!t || typeof t !== "object") return false;
  if (t.type && t.type !== "page") return false;
  const url = typeof t.url === "string" ? t.url : "";
  if (url.startsWith("devtools://") || url.startsWith("chrome-extension://")) return false;
  return typeof t.webSocketDebuggerUrl === "string" && t.webSocketDebuggerUrl.length > 0;
}

function pickPageTarget(targets, deviceId, preferredTargetId) {
  const pages = targets.filter(isPageTarget);
  if (!pages.length) return null;
  if (preferredTargetId) {
    const exact = pages.find((t) => t.id === preferredTargetId);
    if (exact) return exact;
  }
  const admin = pages.find((t) => typeof t.url === "string" && /\/admin(?:\/|$)/.test(t.url));
  if (admin) return admin;
  const named = pages.find((t) => t.id === deviceId);
  if (named) return named;
  const live = pages.find((t) => typeof t.url === "string" && t.url !== "about:blank");
  return live ?? pages[0];
}

function resolveWebSocketUrl(rawUrl, coreUrl, deviceId) {
  const core = new URL(coreUrl);
  const wsProto = core.protocol === "https:" ? "wss:" : "ws:";
  const proxyBase = `${wsProto}//${core.host}/devtools/chrome/${encodeURIComponent(deviceId)}`;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return `${proxyBase}/devtools/page`;
  let parsed;
  try {
    parsed = new URL(rawUrl, `${core.protocol}//${core.host}`);
  } catch {
    return `${proxyBase}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
  }
  if (parsed.host === core.host && parsed.pathname.startsWith("/devtools/chrome/")) {
    return parsed.toString();
  }
  const subPath = parsed.pathname.startsWith("/devtools/chrome/")
    ? parsed.pathname.replace(/^\/devtools\/chrome\/[^/]+/, "")
    : parsed.pathname;
  return `${proxyBase}${subPath.startsWith("/") ? subPath : `/${subPath}`}${parsed.search}`;
}

function headerValue(headers, wanted) {
  if (!headers || typeof headers !== "object") return "";
  const target = wanted.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === target) return String(value ?? "");
  }
  return "";
}

function normalizeHeaderEntries(headers) {
  const out = [];
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (!item || typeof item !== "object") continue;
      const name = String(item.name ?? item.key ?? "");
      if (!name || name.startsWith(":") || item.value === undefined || item.value === null) continue;
      out.push({ name, value: Array.isArray(item.value) ? item.value.join(", ") : String(item.value) });
    }
    return out;
  }
  if (typeof headers === "object") {
    for (const [name, value] of Object.entries(headers)) {
      if (!name || name.startsWith(":") || value === undefined || value === null) continue;
      out.push({ name, value: Array.isArray(value) ? value.join(", ") : String(value) });
    }
  }
  return out;
}

function toHarHeaders(headers) {
  return normalizeHeaderEntries(headers);
}

function mergeHarHeaders(base, extra) {
  const out = normalizeHeaderEntries(base);
  const index = new Map(out.map((header, i) => [header.name.toLowerCase(), i]));
  for (const header of normalizeHeaderEntries(extra)) {
    const key = header.name.toLowerCase();
    if (index.has(key)) {
      const i = index.get(key);
      out[i] = { name: out[i].name, value: header.value };
    } else {
      index.set(key, out.length);
      out.push(header);
    }
  }
  return out;
}

function parseQueryString(url) {
  const out = [];
  try {
    const parsed = new URL(url);
    for (const [name, value] of parsed.searchParams.entries()) out.push({ name, value });
  } catch {
    // Keep empty queryString for malformed URLs.
  }
  return out;
}

function decodePostDataEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return "";
  let text = "";
  for (const entry of entries) {
    if (!entry || typeof entry.bytes !== "string") continue;
    try {
      text += Buffer.from(entry.bytes, "base64").toString("utf8");
    } catch {
      // Ignore undecodable chunks.
    }
  }
  return text;
}

export async function startHarRecording({
  coreUrl,
  token,
  target,
  caCertPath,
  dataDir,
  env,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
}) {
  if (!coreUrl) throw new Error("startHarRecording requires coreUrl");
  if (!target || !target.deviceId) throw new Error("startHarRecording requires target.deviceId");
  const resolvedCaCertPath = resolveCaCertPath({ caCertPath, coreUrl, dataDir, env });
  const ca = readCaCert(resolvedCaCertPath);
  const base = String(coreUrl).replace(/\/+$/, "");
  const pluginId = target.pluginId || "chrome-cdp";
  const deviceId = String(target.deviceId);
  const discoveryUrls = [
    `${base}/api/v1/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/devtools/json/list`,
    `${base}/devtools/chrome/${encodeURIComponent(deviceId)}/json/list`,
  ];
  let pageTarget = null;
  const discoveryErrors = [];
  for (const url of discoveryUrls) {
    try {
      const res = await fetchJson(url, token, timeoutMs, ca);
      if (!res.ok) {
        discoveryErrors.push(`${url} -> HTTP ${res.status}`);
        continue;
      }
      pageTarget = pickPageTarget(normalizeTargetList(res.body), deviceId, target.pageTargetId);
      if (pageTarget) break;
      discoveryErrors.push(`${url} -> no page target`);
    } catch (err) {
      discoveryErrors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!pageTarget) {
    throw new Error(`Unable to discover Chrome page target via Core DevTools Proxy: ${discoveryErrors.join("; ")}`);
  }

  const wsUrl = resolveWebSocketUrl(pageTarget.webSocketDebuggerUrl, coreUrl, deviceId);
  if (wsUrl.startsWith("wss:")) ensureTrustedCa(resolvedCaCertPath);
  const wsHeaders = token
    ? { headers: { Authorization: `Bearer ${token}`, "X-AnyScreenDive-Token": token } }
    : undefined;
  let ws;
  try { ws = wsHeaders ? new WebSocket(wsUrl, wsHeaders) : new WebSocket(wsUrl); }
  catch { ws = new WebSocket(wsUrl); }

  const records = [];
  const byRequestId = new Map();
  const pendingRequestExtra = new Map();
  const pendingResponseExtra = new Map();
  const pendingCommands = new Map();
  const state = {
    stopped: false,
    closed: false,
    lastError: null,
    har: null,
    closeTimer: null,
  };
  let nextCommandId = 1;

  function settlePending(error) {
    for (const [, pending] of pendingCommands) {
      clearTimeout(pending.timer);
      if (error) pending.reject(error);
    }
    pendingCommands.clear();
  }

  function sendCommand(method, params = {}, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
    if (state.closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = nextCommandId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommands.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, commandTimeoutMs);
      pendingCommands.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingCommands.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function finalizeRecord(rec, status, extra = {}) {
    if (!rec) return;
    if (typeof status === "number" && Number.isFinite(status)) rec.status = status;
    if (extra.statusText !== undefined) rec.statusText = String(extra.statusText ?? "");
    if (extra.responseUrl !== undefined) rec.responseUrl = String(extra.responseUrl ?? "");
    if (extra.responseMimeType !== undefined) rec.responseMimeType = String(extra.responseMimeType ?? "");
    if (extra.failedText !== undefined) rec.failedText = String(extra.failedText ?? "");
    rec.endedAtMs = Date.now();
    rec.finished = true;
  }

  function pushRecord(rec) {
    records.push(rec);
    if (records.length > maxEntries) {
      const removed = records.splice(0, records.length - maxEntries);
      for (const item of removed) {
        if (byRequestId.get(item.requestId) === item) byRequestId.delete(item.requestId);
      }
    }
  }

  function applyPendingResponseExtra(rec, requestId) {
    if (!rec) return;
    const pending = pendingResponseExtra.get(requestId);
    if (!pending) return;
    pendingResponseExtra.delete(requestId);
    if (pending.headers) applyResponseExtra(rec, { headers: pending.headers, statusCode: pending.statusCode });
  }

  function applyResponseExtra(rec, extra) {
    if (!rec || !extra) return;
    if (extra.headers) {
      rec.responseExtraHeaders = mergeHarHeaders(rec.responseExtraHeaders ?? [], extra.headers);
    }
    rec.responseHeaders = mergeHarHeaders(rec.responseBaseHeaders ?? [], rec.responseExtraHeaders ?? []);
    if (extra.statusCode && !rec.status) rec.status = extra.statusCode;
  }

  function handleRequestWillBeSent(params) {
    const req = params?.request;
    const requestId = params?.requestId;
    if (!req || !requestId) return;
    const prev = byRequestId.get(requestId);
    if (prev) {
      if (params.redirectResponse) {
        finalizeRecord(prev, Number(params.redirectResponse.status) || 0, {
          statusText: params.redirectResponse.statusText,
          responseUrl: params.redirectResponse.url,
          responseMimeType: params.redirectResponse.mimeType,
        });
      } else if (!prev.finished) {
        finalizeRecord(prev, prev.status ?? 0);
      }
    }
    const url = typeof req.url === "string" ? req.url : "";
    if (!/^https?:\/\//i.test(url)) {
      byRequestId.delete(requestId);
      return;
    }
    let headers = toHarHeaders(req.headers);
    const pendingExtra = pendingRequestExtra.get(requestId);
    if (pendingExtra) {
      headers = mergeHarHeaders(headers, pendingExtra);
      pendingRequestExtra.delete(requestId);
    }
    const mimeType =
      headerValue(req.headers, "content-type") ||
      (req.postDataEntries ? "application/x-www-form-urlencoded" : "application/octet-stream");
    let postData = typeof req.postData === "string" && req.postData.length > 0 ? req.postData : null;
    if (!postData && Array.isArray(req.postDataEntries) && req.postDataEntries.length > 0) {
      const decoded = decodePostDataEntries(req.postDataEntries);
      if (decoded) postData = decoded;
    }
    const rec = {
      requestId,
      url,
      method: String(req.method || "GET").toUpperCase(),
      headers,
      responseHeaders: [],
      responseBaseHeaders: [],
      responseExtraHeaders: [],
      postData,
      postDataMimeType: mimeType,
      resourceType: String(params.type || params.initiator?.type || ""),
      startedAtMs: Date.now(),
      endedAtMs: null,
      status: 0,
      statusText: "",
      responseUrl: "",
      responseMimeType: "",
      failedText: "",
      finished: false,
      postDataPromise: null,
    };
    applyPendingResponseExtra(rec, requestId);
    if (!postData && req.hasPostData) {
      rec.postDataPromise = sendCommand("Network.getRequestPostData", { requestId })
        .then((result) => {
          if (typeof result?.postData === "string" && result.postData.length > 0 && !rec.postData) {
            rec.postData = result.postData;
          }
        })
        .catch(() => {});
    }
    pushRecord(rec);
    byRequestId.set(requestId, rec);
  }

  function handleResponseReceived(params) {
    const requestId = params?.requestId;
    const response = params?.response;
    if (!requestId || !response) return;
    let rec = byRequestId.get(requestId);
    if (!rec) {
      const url = typeof response.url === "string" ? response.url : "";
      if (!/^https?:\/\//i.test(url)) return;
      let headers = [];
      const pendingRequest = pendingRequestExtra.get(requestId);
      if (pendingRequest) {
        headers = mergeHarHeaders(headers, pendingRequest);
        pendingRequestExtra.delete(requestId);
      }
      rec = {
        requestId,
        url,
        method: "GET",
        headers,
        responseHeaders: [],
        responseBaseHeaders: [],
        responseExtraHeaders: [],
        postData: null,
        postDataMimeType: "application/octet-stream",
        resourceType: String(params.type || ""),
        startedAtMs: Date.now(),
        endedAtMs: null,
        status: 0,
        statusText: "",
        responseUrl: "",
        responseMimeType: "",
        failedText: "",
        finished: false,
        postDataPromise: null,
      };
      pushRecord(rec);
      byRequestId.set(requestId, rec);
    }
    rec.responseBaseHeaders = mergeHarHeaders(rec.responseBaseHeaders ?? [], response.headers);
    applyPendingResponseExtra(rec, requestId);
    rec.responseHeaders = mergeHarHeaders(rec.responseBaseHeaders, rec.responseExtraHeaders ?? []);
    rec.status = Number(response.status) || 0;
    rec.statusText = String(response.statusText ?? "");
    rec.responseUrl = typeof response.url === "string" ? response.url : rec.url;
    rec.responseMimeType = String(response.mimeType ?? "");
    rec.endedAtMs = Date.now();
    rec.finished = true;
  }

  function handleRequestWillBeSentExtraInfo(params) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const rec = byRequestId.get(requestId);
    if (rec) {
      rec.headers = mergeHarHeaders(rec.headers, params?.headers);
      return;
    }
    pendingRequestExtra.set(requestId, mergeHarHeaders(pendingRequestExtra.get(requestId), params?.headers));
  }

  function handleResponseReceivedExtraInfo(params) {
    const requestId = params?.requestId;
    if (!requestId) return;
    const extra = {
      headers: toHarHeaders(params?.headers),
      statusCode: Number(params?.statusCode) || 0,
    };
    const rec = byRequestId.get(requestId);
    if (rec) {
      applyResponseExtra(rec, extra);
      return;
    }
    const pending = pendingResponseExtra.get(requestId) ?? { headers: [], statusCode: 0 };
    pending.headers = mergeHarHeaders(pending.headers, extra.headers);
    if (extra.statusCode) pending.statusCode = extra.statusCode;
    pendingResponseExtra.set(requestId, pending);
  }

  function handleEvent(msg) {
    if (msg.method === "Network.requestWillBeSent") {
      handleRequestWillBeSent(msg.params);
    } else if (msg.method === "Network.requestWillBeSentExtraInfo") {
      handleRequestWillBeSentExtraInfo(msg.params);
    } else if (msg.method === "Network.responseReceived") {
      handleResponseReceived(msg.params);
    } else if (msg.method === "Network.responseReceivedExtraInfo") {
      handleResponseReceivedExtraInfo(msg.params);
    } else if (msg.method === "Network.loadingFailed") {
      const rec = byRequestId.get(msg.params?.requestId);
      if (rec) finalizeRecord(rec, rec.status || 0, { failedText: msg.params?.errorText ?? "" });
    }
  }

  function handleMessage(event) {
    let raw = event?.data;
    if (typeof raw !== "string") {
      try {
        if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString("utf8");
        else if (ArrayBuffer.isView(raw)) raw = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
        else raw = String(raw ?? "");
      } catch {
        return;
      }
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg && typeof msg.id === "number") {
      const pending = pendingCommands.get(msg.id);
      if (!pending) return;
      pendingCommands.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(`${pending.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (msg && typeof msg.method === "string") handleEvent(msg);
  }

  function waitForOpen() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { ws.close(); } catch {}
        reject(new Error(`CDP WebSocket open timeout after ${CONNECT_TIMEOUT_MS}ms`));
      }, CONNECT_TIMEOUT_MS);
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error("CDP WebSocket connection failed")); };
      const onClose = () => { cleanup(); reject(new Error("CDP WebSocket closed before open")); };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
    });
  }

  ws.addEventListener("message", handleMessage);
  ws.addEventListener("error", () => {
    state.lastError = new Error("CDP WebSocket error");
  });
  ws.addEventListener("close", () => {
    state.closed = true;
    settlePending(new Error("CDP WebSocket closed"));
  });

  try {
    await waitForOpen();
    try {
      await sendCommand("Network.enable", { maxPostDataSize: 5_000_000 }, 5_000);
    } catch {
      await sendCommand("Network.enable", {}, 5_000);
    }
  } catch (err) {
    state.closed = true;
    settlePending(err instanceof Error ? err : new Error(String(err)));
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    } catch {}
    throw err;
  }

  function snapshotRequests() {
    return records
      .slice()
      .sort((a, b) => a.startedAtMs - b.startedAtMs)
      .map((r) => ({
        requestId: r.requestId,
        url: r.url,
        method: r.method,
        status: r.status,
        headers: r.headers.map((h) => ({ ...h })),
        responseHeaders: (r.responseHeaders ?? []).map((h) => ({ ...h })),
        postData: r.postData,
        postDataMimeType: r.postDataMimeType,
        resourceType: r.resourceType,
        startedAtMs: r.startedAtMs,
        endedAtMs: r.endedAtMs,
        durationMs: Math.max(0, (r.endedAtMs ?? Date.now()) - r.startedAtMs),
      }));
  }

  function buildHar() {
    const entries = records
      .slice()
      .sort((a, b) => a.startedAtMs - b.startedAtMs)
      .map((r) => {
        const durationMs = Math.max(0, (r.endedAtMs ?? Date.now()) - r.startedAtMs);
        const requestHeaders = r.headers.length ? r.headers : [];
        const request = {
          method: r.method,
          url: r.url,
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: requestHeaders,
          queryString: parseQueryString(r.url),
          headersSize: -1,
          bodySize: r.postData ? Buffer.byteLength(r.postData) : 0,
        };
        if (r.postData) {
          request.postData = {
            mimeType: r.postDataMimeType || headerValue(Object.fromEntries(requestHeaders.map((h) => [h.name, h.value])), "content-type") || "application/octet-stream",
            text: r.postData,
          };
        }
        return {
          startedDateTime: new Date(r.startedAtMs).toISOString(),
          time: durationMs,
          request,
          response: {
            status: Number.isFinite(r.status) ? Math.trunc(r.status) : 0,
            statusText: r.statusText || "",
            httpVersion: "HTTP/1.1",
            cookies: [],
            headers: (r.responseHeaders ?? []).map((h) => ({ ...h })),
            content: { size: 0, mimeType: r.responseMimeType || "" },
            redirectURL: "",
            headersSize: -1,
            bodySize: -1,
          },
          cache: {},
          timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: durationMs, receive: 0 },
          ...(r.failedText ? { _failedText: r.failedText } : {}),
        };
      });
    return {
      log: {
        version: "1.2",
        creator: { name: "anyscreendive-har-recorder", version: "1.0" },
        entries,
      },
    };
  }

  async function waitForClose() {
    if (state.closed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.closed = true;
        resolve();
      }, CLOSE_TIMEOUT_MS);
      ws.addEventListener("close", () => {
        clearTimeout(timer);
        state.closed = true;
        resolve();
      }, { once: true });
    });
  }

  async function stopAndBuildHar() {
    if (state.stopped && state.har) return state.har;
    state.stopped = true;
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, "har stopped");
    } catch {}
    await waitForClose();
    settlePending(null);
    const pendingPostData = records.map((r) => r.postDataPromise).filter(Boolean);
    if (pendingPostData.length > 0) {
      await Promise.race([
        Promise.allSettled(pendingPostData),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 1_500);
          timer.unref?.();
        }),
      ]);
    }
    state.har = buildHar();
    return state.har;
  }

  return {
    target: { pluginId, deviceId, pageTargetUrl: pageTarget.url ?? "", wsUrl },
    getCapturedRequests: snapshotRequests,
    getHar: () => (state.har ? state.har : buildHar()),
    getError: () => state.lastError,
    stopAndBuildHar,
  };
}
