import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { pickPageTarget as pickSdkTarget, startHarRecording } from "../sdk/har-recorder.mjs";
import { makeTempDir, waitFor } from "./fixtures.mjs";

const TARGET = { pluginId: "chrome-cdp", deviceId: "dev-1" };

function wsFrame(opcode, payload) {
  const data = Buffer.from(payload);
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length]);
  else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  }
  return Buffer.concat([header, data]);
}

function attachWsClient(socket, onText) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        mask = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + len) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + len));
      buffer = buffer.subarray(offset + len);
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      if (opcode === 0x8) {
        socket.write(wsFrame(0x8, Buffer.alloc(0)));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(wsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) onText(payload.toString("utf8"));
    }
  });
}


function makeSelfSignedCert(dir) {
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "pipe" });
  return { keyPath, certPath };
}

async function startHarCdpServer(t, { httpsOptions, pageUrl, discoveryRequests, upgrades, events }) {
  const sockets = [];
  let port = 0;
  const handler = (req, res) => {
    discoveryRequests.push({ url: req.url, headers: req.headers });
    if (req.url.includes("/devtools/chrome/") && req.url.endsWith("/json/list")) {
      const scheme = httpsOptions ? "wss" : "ws";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{
        type: "page", id: "page-1", url: pageUrl,
        webSocketDebuggerUrl: `${scheme}://127.0.0.1:${port}/devtools/page/page-1`,
      }]));
      return;
    }
    res.writeHead(404);
    res.end();
  };
  const server = httpsOptions ? https.createServer(httpsOptions, handler) : http.createServer(handler);
  server.on("upgrade", (req, socket) => {
    upgrades.push({ url: req.url, headers: req.headers });
    sockets.push(socket);
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    attachWsClient(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.method !== "Network.enable") return;
      socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
      setTimeout(() => {
        for (const event of events) socket.write(wsFrame(0x1, JSON.stringify(event)));
      }, 10);
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return port;
}

test("har-recorder captures long URLs, headers, POST body and 302 redirect into HAR 1.2", async (t) => {
  const discoveryRequests = [];
  const upgrades = [];
  const longUrl = `http://127.0.0.1:7890/long?q=${"a".repeat(360)}`;
  const postBody = '{"ruleId":"RULE-015"}';
  const events = [
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: longUrl, method: "GET", headers: { Accept: "text/html", "X-Trace-Id": "trace-123" } } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: longUrl, status: 200, statusText: "OK", mimeType: "text/html" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r2", type: "XHR", request: { url: "http://127.0.0.1:7890/api/rules", method: "POST", headers: { "Content-Type": "application/json" }, postData: postBody } } },
    { method: "Network.responseReceived", params: { requestId: "r2", type: "XHR", response: { url: "http://127.0.0.1:7890/api/rules", status: 200, statusText: "OK", mimeType: "application/json" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", request: { url: "http://127.0.0.1:7890/settlement", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", redirectResponse: { status: 302, statusText: "Found", url: "http://127.0.0.1:7890/settlement?tab=daily", mimeType: "text/html" }, request: { url: "http://127.0.0.1:7890/settlement?tab=daily", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.responseReceived", params: { requestId: "r3", type: "Document", response: { url: "http://127.0.0.1:7890/settlement?tab=daily", status: 200, statusText: "OK", mimeType: "text/html" } } },
  ];
  const port = await startHarCdpServer(t, { pageUrl: "http://127.0.0.1:7890/settlement", discoveryRequests, upgrades, events });
  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${port}`, token: "har-token", target: TARGET, preferredUrlPattern: "/settlement" });
  assert.equal(recorder.target.pluginId, "chrome-cdp");
  assert.equal(recorder.target.deviceId, "dev-1");
  assert.ok(recorder.target.wsUrl.endsWith("/devtools/chrome/dev-1/devtools/page/page-1"));
  assert.equal(discoveryRequests.length, 1);
  assert.equal(discoveryRequests[0].url, "/devtools/chrome/dev-1/json/list");
  assert.equal(discoveryRequests[0].headers.authorization, "Bearer har-token");
  assert.equal(discoveryRequests[0].headers["x-anyscreendive-token"], "har-token");
  assert.equal(upgrades.length, 1);
  await waitFor(() => {
    const snap = recorder.getCapturedRequests();
    const r3 = snap.filter((r) => r.requestId === "r3");
    return snap.length === 4 && snap.find((r) => r.requestId === "r1")?.status === 200 &&
      snap.find((r) => r.requestId === "r2")?.status === 200 &&
      r3.some((r) => r.status === 302) && r3.some((r) => r.status === 200);
  });
  const har = await recorder.stopAndBuildHar();
  assert.equal(await recorder.stopAndBuildHar(), har);
  assert.equal(har.log.version, "1.2");
  assert.equal(har.log.creator.name, "anyscreendive-har-recorder");
  assert.equal(har.log.entries.length, 4);
  for (const entry of har.log.entries) {
    assert.ok(!Number.isNaN(Date.parse(entry.startedDateTime)));
    assert.equal(typeof entry.time, "number");
    assert.ok(Array.isArray(entry.request.headers) && Array.isArray(entry.request.queryString) && Array.isArray(entry.response.headers));
    assert.equal(entry.request.httpVersion, "HTTP/1.1");
    assert.equal(entry.request.headersSize, -1);
    assert.equal(entry.response.httpVersion, "HTTP/1.1");
    assert.equal(typeof entry.timings.wait, "number");
  }
  const longEntry = har.log.entries.find((entry) => entry.request.url === longUrl);
  assert.ok(longEntry && longEntry.request.url.length > 350);
  assert.equal(longEntry.request.headers.find((h) => h.name.toLowerCase() === "x-trace-id").value, "trace-123");
  assert.equal(longEntry.request.queryString[0].name, "q");
  assert.equal(longEntry.request.queryString[0].value.length, 360);
  assert.equal(longEntry.response.status, 200);
  const postEntry = har.log.entries.find((entry) => entry.request.method === "POST");
  assert.equal(postEntry?.request.postData.mimeType, "application/json");
  assert.equal(postEntry?.request.postData.text, postBody);
  assert.equal(postEntry?.request.bodySize, Buffer.byteLength(postBody));
  const redirectEntry = har.log.entries.find((entry) => entry.response.status === 302);
  assert.equal(redirectEntry?.response.statusText, "Found");
  assert.ok(har.log.entries.some((entry) => entry.response.status === 200 && entry.request.url === "http://127.0.0.1:7890/settlement?tab=daily"));
});

test("har-recorder uses app-control caCertPath for HTTPS discovery and WSS CDP", async (t) => {
  const dir = await makeTempDir(t, "asd-har-tls-");
  let cert;
  try {
    cert = makeSelfSignedCert(dir);
  } catch {
    t.skip("openssl is unavailable; skipping TLS HAR recorder test");
    return;
  }
  const key = await fsp.readFile(cert.keyPath);
  const certificate = await fsp.readFile(cert.certPath);
  const dataDir = path.join(dir, "data");
  await fsp.mkdir(dataDir, { recursive: true });
  const upgrades = [];
  const discoveryRequests = [];
  const events = [
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: "https://127.0.0.1/settlement", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: "https://127.0.0.1/settlement", status: 200, statusText: "OK", mimeType: "text/html" } } },
  ];
  const port = await startHarCdpServer(t, { httpsOptions: { key, cert: certificate }, pageUrl: "https://127.0.0.1/settlement", discoveryRequests, upgrades, events });
  await fsp.writeFile(path.join(dataDir, "app-control.json"), JSON.stringify({
    port, bindHost: "127.0.0.1", protocol: "https", token: "core-token", caCertPath: cert.certPath,
  }));
  const recorder = await startHarRecording({ coreUrl: `https://127.0.0.1:${port}`, token: "har-token", target: TARGET, dataDir, preferredUrlPattern: "/settlement" });
  assert.ok(recorder.target.wsUrl.startsWith("wss://"));
  assert.equal(discoveryRequests.length, 1);
  assert.equal(discoveryRequests[0].headers.authorization, "Bearer har-token");
  assert.equal(upgrades.length, 1);
  await waitFor(() => {
    const snapshot = recorder.getCapturedRequests();
    return snapshot.length === 1 && snapshot[0].status === 200;
  });
  const snapshot = recorder.getCapturedRequests();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].status, 200);
  const har = await recorder.stopAndBuildHar();
  assert.equal(har.log.entries.length, 1);
});

test("har-recorder merges out-of-order ExtraInfo request and response headers into HAR", async (t) => {
  const discoveryRequests = [];
  const upgrades = [];
  const pageUrl = "http://127.0.0.1:7890/settlement?tab=daily";
  const xhrUrl = "http://127.0.0.1:7890/api/settlement/daily?shopId=shop_alpha";
  const events = [
    { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r1", headers: { ":authority": "127.0.0.1:7890", ":path": "/settlement?tab=daily", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-User": "?1" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: pageUrl, method: "GET", headers: { Accept: "*/*", Referer: "http://127.0.0.1:7890/billing/rules", "User-Agent": "UA" } } } },
    { method: "Network.responseReceivedExtraInfo", params: { requestId: "r1", statusCode: 200, headers: { ":status": "200", "content-type": "text/html; charset=UTF-8", "x-response-extra": "yes" } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: pageUrl, status: 200, statusText: "OK", mimeType: "text/html", headers: { "content-type": "text/html", "x-response-base": "base" } } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r2", type: "XHR", request: { url: xhrUrl, method: "GET", headers: { Accept: "text/plain", "X-Trace-Id": "trace-xhr" } } } },
    { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r2", headers: { ":method": "GET", Accept: "application/json", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" } } },
    { method: "Network.responseReceived", params: { requestId: "r2", type: "XHR", response: { url: xhrUrl, status: 200, statusText: "OK", mimeType: "application/json", headers: { "content-type": "application/json" } } } },
    { method: "Network.responseReceivedExtraInfo", params: { requestId: "r2", statusCode: 200, headers: { "x-after": "late", ":status": "200" } } },
  ];
  const port = await startHarCdpServer(t, { pageUrl, discoveryRequests, upgrades, events });
  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${port}`, token: "har-token", target: TARGET, preferredUrlPattern: /\/settlement/ });
  await waitFor(() => {
    const snap = recorder.getCapturedRequests();
    const r1 = snap.find((r) => r.requestId === "r1");
    const r2 = snap.find((r) => r.requestId === "r2");
    return snap.length === 2 && r1?.status === 200 && r2?.status === 200 &&
      r1.responseHeaders?.some((h) => h.name.toLowerCase() === "x-response-extra") &&
      r2.responseHeaders?.some((h) => h.name.toLowerCase() === "x-after");
  });
  const har = await recorder.stopAndBuildHar();
  const navEntry = har.log.entries.find((entry) => entry.request.url === pageUrl);
  assert.ok(navEntry);
  const navHeaders = new Map(navEntry.request.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(navHeaders.get("accept"), "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
  assert.equal(navHeaders.get("sec-fetch-dest"), "document");
  assert.equal(navHeaders.get("sec-fetch-mode"), "navigate");
  assert.equal(navHeaders.get("sec-fetch-user"), "?1");
  assert.equal(navHeaders.get("referer"), "http://127.0.0.1:7890/billing/rules");
  assert.equal(navHeaders.get("user-agent"), "UA");
  assert.equal(navEntry.request.headers.filter((h) => h.name.toLowerCase() === "accept").length, 1);
  assert.ok(navEntry.request.headers.every((h) => !h.name.startsWith(":")));
  const navResponseHeaders = new Map(navEntry.response.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(navResponseHeaders.get("content-type"), "text/html; charset=UTF-8");
  assert.equal(navResponseHeaders.get("x-response-extra"), "yes");
  assert.equal(navResponseHeaders.get("x-response-base"), "base");
  assert.ok(navEntry.response.headers.every((h) => !h.name.startsWith(":")));

  const xhrEntry = har.log.entries.find((entry) => entry.request.url === xhrUrl);
  assert.ok(xhrEntry);
  const xhrHeaders = new Map(xhrEntry.request.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(xhrHeaders.get("accept"), "application/json");
  assert.equal(xhrHeaders.get("sec-fetch-dest"), "empty");
  assert.equal(xhrHeaders.get("sec-fetch-mode"), "cors");
  assert.equal(xhrHeaders.get("x-trace-id"), "trace-xhr");
  assert.ok(xhrEntry.request.headers.every((h) => !h.name.startsWith(":")));
  const xhrResponseHeaders = new Map(xhrEntry.response.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(xhrResponseHeaders.get("x-after"), "late");
  assert.equal(xhrResponseHeaders.get("content-type"), "application/json");
});

test("har-recorder auto-attaches child page targets and merges mutations without requestId collision", async (t) => {
  const closedUrls = [];
  const server = http.createServer((req, res) => {
    if (req.url.includes("/devtools/chrome/") && req.url.endsWith("/json/list")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ type: "page", id: "page-1", url: "http://127.0.0.1:7890/billing/rules", webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/page-1` }]));
      return;
    }
    res.writeHead(404); res.end();
  });
  const sockets = [];
  server.on("upgrade", (req, socket) => {
    sockets.push(socket);
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("close", () => closedUrls.push(req.url));
    socket.on("error", () => {});
    attachWsClient(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.method === "Network.enable") {
        socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
        if (req.url.endsWith("/page-1")) {
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: "http://127.0.0.1:7890/billing/rules", method: "GET", headers: {} } } })));
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: "http://127.0.0.1:7890/billing/rules", status: 200, statusText: "OK", headers: {} } } })));
        } else if (req.url.endsWith("/page-2")) {
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.requestWillBeSent", params: { requestId: "r1", type: "XHR", request: { url: "http://127.0.0.1:7890/api/rules", method: "POST", headers: { "Content-Type": "application/json" }, postData: '{"rate":"0.0025"}' } } })));
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.responseReceived", params: { requestId: "r1", type: "XHR", response: { url: "http://127.0.0.1:7890/api/rules", status: 201, statusText: "Created", headers: {} } } })));
        }
      } else if (msg.method === "Target.setDiscoverTargets") {
        socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
        socket.write(wsFrame(0x1, JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "page-1", type: "page", url: "http://127.0.0.1:7890/billing/rules" } } })));
        socket.write(wsFrame(0x1, JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "page-2", type: "page", url: "http://127.0.0.1:7890/billing/rules?drawer=new" } } })));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const s of sockets) s.destroy(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${server.address().port}`, token: "tok", target: TARGET, preferredUrlPattern: "/billing/rules" });
  await waitFor(() => recorder.getCapturedRequests().length === 2);
  const har = await recorder.stopAndBuildHar();
  assert.equal(har.log.entries.length, 2);
  const childPost = har.log.entries.find((e) => e.request.method === "POST");
  assert.ok(childPost && childPost.request.url.endsWith("/api/rules") && childPost.request.postData.text === '{"rate":"0.0025"}');
  await waitFor(() => closedUrls.some((u) => u.endsWith("/page-1")) && closedUrls.some((u) => u.endsWith("/page-2")));
});

test("har-recorder pickPageTarget parameterizes preferredUrlPattern with zero hardcoded routes", () => {
  const mk = (id, url, type = "page") => ({ id, type, url, webSocketDebuggerUrl: `ws://127.0.0.1/devtools/page/${id}` });
  const targets = [
    mk("ext", "chrome-extension://abc/bg.html"),
    mk("blank", "about:blank"),
    mk("first-page", "http://127.0.0.1:7890/overview"),
    mk("dev-1", "http://127.0.0.1:7890/settlement?lang=en"),
    mk("sub", "http://127.0.0.1:7890/subapp/invoice/?source=rebate"),
  ];
  // Default SDK priority: preferredTargetId -> deviceId -> first non-about:blank -> pages[0]
  assert.equal(pickSdkTarget(targets, "dev-1", "sub").id, "sub");
  assert.equal(pickSdkTarget(targets, "dev-1").id, "dev-1");
  assert.equal(pickSdkTarget(targets, "missing").id, "first-page");
  assert.equal(pickSdkTarget([mk("b1", "about:blank"), mk("s1", "http://127.0.0.1:7890/home")], "none").id, "s1");
  assert.equal(pickSdkTarget([mk("b1", "about:blank")], "none").id, "b1");
  // Regex (with /g flag) and literal query-bearing string patterns
  const globalRe = /\/subapp\/invoice/g;
  assert.equal(pickSdkTarget(targets, "dev-1", undefined, globalRe).id, "sub");
  assert.equal(pickSdkTarget(targets, "dev-1", undefined, globalRe).id, "sub");
  assert.equal(pickSdkTarget(targets, "missing", undefined, "?source=rebate").id, "sub");
});
