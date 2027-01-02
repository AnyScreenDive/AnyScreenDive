import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import CDP from "chrome-remote-interface";
import { decodeFrameHeader, encodeBinaryTextPacket, OSP_FEATURES, parseGenerationId, VIDEO_FRAME_HEADER, type DeviceId } from "@anyscreendive/protocol";
import { BrowserInstanceStore, createPlugin, discoverBrowserBuilds, OspPluginError } from "../src/index.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";

const silentLogger = { info() {}, warn() {}, error() {} };

async function listenFixture(cleanup: AsyncDisposableStack, server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.defer(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function startFixture(
  cleanup: AsyncDisposableStack,
  prefix: string,
  handler: http.RequestListener,
  cfg: Record<string, unknown> = {},
  navigate = true,
) {
  const { dataDir, plugin } = await setupPlugin(cleanup, prefix);
  const baseUrl = await listenFixture(cleanup, http.createServer(handler));
  const device = await plugin.createDevice!({ name: prefix, viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true, ...cfg });
  const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
  if (navigate) {
    const nav = await tool("navigate", { url: baseUrl });
    assert.ok(nav.ok && nav.data?.committed, nav.error ?? nav.summary);
  }
  return { dataDir, plugin, baseUrl, device, tool };
}

async function setupPlugin(cleanup: AsyncDisposableStack, prefix: string) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup.defer(() => fs.rm(dataDir, { recursive: true, force: true }));
  const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: silentLogger });
  cleanup.defer(() => plugin.stop());
  return { dataDir, plugin };
}

type StreamDims = { width: number; height: number };
type StreamSample = { session: StreamDims | null; image: StreamDims | null };
type SessionEvent = StreamDims & { isClientResize: boolean };

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return predicate();
}

async function openCollectingStream(plugin: Awaited<ReturnType<typeof setupPlugin>>["plugin"], deviceId: DeviceId) {
  const sessions: SessionEvent[] = [];
  const samples: StreamSample[] = [];
  let session: StreamDims | null = null;
  let frames = 0;
  const stream = await plugin.openStream(deviceId, {
    sendBinary(packet) {
      const header = decodeFrameHeader(packet);
      if (header.kind === "session") { session = { width: header.width, height: header.height }; sessions.push({ ...session, isClientResize: header.isClientResize }); }
      if (header.kind === "jpeg") { frames += 1; samples.push({ session, image: parseImageDimensions(packet.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE)) }); }
    },
    sendJson() {},
    close() {},
  });
  return { stream, sessions, samples, frameCount: () => frames };
}

describe("chrome-cdp live headless integration", async () => {
  const prevBackend = process.env.ANYSCREENDIVE_CHROME_STREAM_BACKEND;
  before(() => {
    delete process.env.ANYSCREENDIVE_CHROME_STREAM_BACKEND;
  });
  after(() => {
    if (prevBackend === undefined) delete process.env.ANYSCREENDIVE_CHROME_STREAM_BACKEND;
    else process.env.ANYSCREENDIVE_CHROME_STREAM_BACKEND = prevBackend;
  });
  const builds = await discoverBrowserBuilds();
  const hasBrowser = builds.length > 0;

  it("fulfills credentialed cross-origin requests and preserves the mock sequence across preflights", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-cors-");
    const forwarded: string[] = [];
    const apiUrl = await listenFixture(cleanup, http.createServer((req, res) => {
      forwarded.push(`${req.method} ${req.url}`);
      res.writeHead(404).end();
    }));
    const { resolve: reportResult, promise: reported } = Promise.withResolvers<unknown>();
    const appUrl = await listenFixture(cleanup, http.createServer(async (req, res) => {
      if (req.url === "/result") {
        let body = "";
        for await (const chunk of req) body += chunk;
        reportResult(JSON.parse(body));
        res.writeHead(204).end();
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<script>
        const api = ${JSON.stringify(apiUrl)};
        async function request(path, init = {}) {
          const res = await fetch(api + path, { credentials: "include", ...init });
          return { status: res.status, text: await res.text(), vary: res.headers.get("vary") };
        }
        (async () => {
          const simple = await request("/simple");
          const post = { method: "POST", headers: { "X-Fixture": "value" } };
          const first = await request("/sequence", post);
          const second = await request("/sequence", post);
          const rejected = await request("/denied").then(() => false, () => true);
          const wrongOrigin = await request("/wrong-origin").then(() => false, () => true);
          return { simple, first, second, rejected, wrongOrigin };
        })().catch((error) => ({ error: String(error) })).then((result) =>
          fetch("/result", { method: "POST", body: JSON.stringify(result) })
        );
      </script>`);
    }));
    const device = await plugin.createDevice!({ name: "CORS fixtures", headless: true });
    const mock = await plugin.callTool(device.id, "chrome-cdp", "set_http_mock", {
      args: { rules: [
        { match: { url: `${apiUrl}/simple` }, response: { text: "simple", headers: { "Access-Control-Expose-Headers": "Vary" } } },
        { name: "sequence", match: { url: `${apiUrl}/sequence`, method: "POST" }, response: {
          sequence: ["first", "second"],
          headers: { "AcCeSs-CoNtRoL-AlLoW-OrIgIn": appUrl, "Access-Control-Expose-Headers": "Vary", VaRy: "Accept" },
        } },
        { match: { url: `${apiUrl}/denied` }, response: { text: "denied", headers: { "Access-Control-Allow-Credentials": "false" } } },
        { match: { url: `${apiUrl}/wrong-origin` }, response: { text: "denied", headers: { "Access-Control-Allow-Origin": "https://example.org" } } },
      ] },
    });
    assert.equal(mock.ok, true, mock.error ?? mock.summary);
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: appUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    const deadline = AbortSignal.timeout(5_000);
    const result = await Promise.race([
      reported,
      new Promise((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true })),
    ]);
    assert.deepEqual(result, {
      simple: { status: 200, text: "simple", vary: "Origin" },
      first: { status: 200, text: "first", vary: "Accept" },
      second: { status: 200, text: "second", vary: "Accept" },
      rejected: true,
      wrongOrigin: true,
    });
    assert.deepEqual(forwarded, []);
    const preflights = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: `${apiUrl}/sequence`, method: "OPTIONS", status: 204, mocked: true, minCount: 1 } });
    assert.equal(preflights.ok, true, preflights.error ?? preflights.summary);
    const diag = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    const summary = diag.data?.mockSummary as { rules: { name: string; hits: number }[] };
    assert.equal(summary.rules.find((rule) => rule.name === "sequence")?.hits, 2);
  });

  it("keeps logs across new_tab, includes activeTargetId, handles explicit OPTIONS, and clamps locate screenSize", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-audit-");
    const apiUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(404).end();
    }));
    const { resolve: resolveCors, promise: corsResult } = Promise.withResolvers<{ status: number; text: string }>();
    const appUrl = await listenFixture(cleanup, http.createServer(async (req, res) => {
      if (req.url === "/result") {
        let body = "";
        for await (const chunk of req) body += chunk;
        resolveCors(JSON.parse(body));
        res.writeHead(204).end();
        return;
      }
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/locate") {
        res.end(`<button style="position:fixed;left:400px;top:300px;width:100px;height:40px">AuditBtn</button>`);
        return;
      }
      res.end(`<script>
        fetch(${JSON.stringify(`${apiUrl}/opt`)}, {
          method: "POST",
          headers: { "X-Custom": "1" },
          credentials: "include",
        }).then(async (r) => ({ status: r.status, text: await r.text() }))
          .catch((e) => ({ status: -1, text: String(e) }))
          .then((out) => fetch("/result", { method: "POST", body: JSON.stringify(out) }));
      </script>`);
    }));
    const device = await plugin.createDevice!({ name: "Audit fixes", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    const jsonEvents: Array<Record<string, unknown>> = [];
    const stream = await plugin.openStream(device.id, {
      sendBinary() {},
      sendJson(ev) { jsonEvents.push(ev); },
      close() {},
    });
    cleanup.defer(() => stream.close());

    // Explicit OPTIONS rule overrides synthetic 204 preflight.
    await tool("set_http_mock", { rules: [
      { name: "opt_explicit", match: { url: `${apiUrl}/opt`, method: "OPTIONS" }, response: {
        status: 204,
        headers: { "Access-Control-Allow-Origin": appUrl, "Access-Control-Allow-Credentials": "true", "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "X-Custom" },
      } },
      { name: "opt_post", match: { url: `${apiUrl}/opt`, method: "POST" }, response: { text: "explicit-ok" } },
    ] });
    const nav1 = await tool("navigate", { url: appUrl });
    assert.equal(nav1.ok, true, nav1.summary);
    assert.deepEqual(await corsResult, { status: 200, text: "explicit-ok" });
    const diagBefore = await tool("page_diagnostics");
    const mockSummary = diagBefore.data?.mockSummary as { rules: Array<{ name: string; hits: number }> } | undefined;
    const mockRulesBefore = mockSummary?.rules ?? [];
    assert.equal(mockRulesBefore.find((r) => r.name === "opt_explicit")?.hits, 1);
    assert.equal(mockRulesBefore.find((r) => r.name === "opt_post")?.hits, 1);

    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.meta?.activeTargetId, diagBefore.data?.activeTargetId);
    assert.ok(jsonEvents.some((ev) => ev.type === "generation" && ev.activeTargetId === diagBefore.data?.activeTargetId));

    // Opening a new tab through about:blank must NOT wipe session network log or mock counts.
    const countBefore = Number((await tool("http_count")).data?.count ?? 0);
    assert.ok(countBefore >= 1);
    const tab = await tool("new_tab", { url: `${appUrl}/locate` });
    assert.equal(tab.ok, true, tab.summary);
    assert.ok(jsonEvents.some((ev) => ev.type === "generation" && ev.activeTargetId === tab.data?.targetId));
    const countAfter = Number((await tool("http_count")).data?.count ?? 0);
    assert.ok(countAfter >= countBefore, `Expected logs preserved across new_tab (${countBefore} -> ${countAfter})`);

    // resize_viewport enforces aligned 320..3840 x 240..2160 bounds.
    const badResize = await tool("resize_viewport", { width: 100, height: 100 });
    assert.equal(badResize.ok, false);

    // locate_elements computes fx/fy using explicit screenSize rather than frameWidth/frameHeight.
    const located = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "AuditBtn" }, screenSize: { width: 1600, height: 1200 } });
    assert.equal(located.ok, true);
    const elements = (located.data?.elements as Array<{ fx: number; fy: number }> | undefined) ?? [];
    const el = elements[0]!;
    assert.equal(el.fx, 900);
    assert.equal(el.fy, 640);

    // reconnect resolves live tab URL from CDP list.
    const reconnected = await tool("reconnect");
    assert.equal(reconnected.ok, true);
    assert.equal(reconnected.data?.activeTargetId, tab.data?.targetId);
    assert.equal(reconnected.data?.currentUrl, `${appUrl}/locate`);
  });

  it("streams the whole Chrome viewport from the first JPEG", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-viewport-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<p id="tick"></p><script>setInterval(() => document.getElementById('tick').textContent = Date.now(), 50)</script>`);
    }));
    const viewport = { width: 960, height: 640 };
    const device = await plugin.createDevice!({
      name: "Viewport stream",
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      deviceScaleFactor: 1,
      headless: true,
    });
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/` } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    const samples: Array<{ session: typeof viewport | null; image: typeof viewport | null }> = [];
    let session: typeof viewport | null = null;
    const stream = await plugin.openStream(device.id, {
      sendBinary(packet) {
        const header = decodeFrameHeader(packet);
        if (header.kind === "session") session = { width: header.width, height: header.height };
        if (header.kind === "jpeg") samples.push({ session, image: parseImageDimensions(packet.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE)) });
      },
      sendJson() {},
      close() {},
    });
    cleanup.defer(() => stream.close());
    const deadline = Date.now() + 4_000;
    while (samples.length < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(samples.length >= 5, `Expected live frames, received ${samples.length}`);
    for (const sample of samples) assert.deepEqual(sample, { session: viewport, image: viewport });
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("runs full lifecycle, mock, cookie/header, locate_elements, screenshot, stream, and generation guard", { skip: !hasBrowser, timeout: 60_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { dataDir: tmpDir, plugin } = await setupPlugin(cleanup, "asd-chrome-test-");
    const receivedHeaders: Record<string, string | undefined> = {};
    const baseUrl = await listenFixture(cleanup, http.createServer((req, res) => {
      if (req.url === "/api/real") {
        receivedHeaders["x-test-header"] = String(req.headers["x-test-header"] ?? "");
        receivedHeaders.cookie = String(req.headers.cookie ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ real: true }));
        return;
      }
      if (req.url === "/page2") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Page Two</h1><button id='b2'>Second</button></body></html>");
        return;
      }
      if (req.url === "/frame") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body style='margin:0'><button style='position:fixed;left:10px;top:10px;width:120px;height:30px'>FrameBtn</button></body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body>
          <button id="go" style="position:fixed;left:40px;top:40px;width:120px;height:40px">Submit</button>
          <input id="inp" style="position:fixed;left:40px;top:100px;width:180px;height:32px" />
          <p style="position:fixed;left:40px;top:150px">Order <strong>PAY-42</strong> ready</p>
          <h2 style="position:fixed;left:40px;top:200px">Summary Title</h2>
          <div id="shadow-host" style="position:fixed;left:40px;top:250px"></div>
          <button inert style="position:fixed;left:40px;top:310px">InertBtn</button>
          <button aria-hidden="true" style="position:fixed;left:40px;top:350px">HiddenBtn</button>
          <iframe id="sub" src="/frame" style="position:fixed;left:300px;top:250px;width:200px;height:80px;border:0"></iframe>
          <div id="out"></div>
          <script>
            const host = document.getElementById('shadow-host');
            const sr = host.attachShadow({ mode: 'open' });
            sr.innerHTML = '<button style="width:120px;height:32px">ShadowBtn</button>';
            document.getElementById('go').onclick = async () => {
              const r = await fetch('/api/mock').then(x => x.json());
              const r2 = await fetch('/api/real').then(x => x.json());
              document.getElementById('out').textContent = JSON.stringify({ mock: r, real: r2 });
            };
          </script>
        </body></html>`,
      );
    }));

    const device = await plugin.createDevice!({
      name: "Integration Chrome",
      viewportWidth: 1280,
      viewportHeight: 720,
      headless: true,
    });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    assert.equal(device.deletable, true);
    assert.ok(plugin.manifest.features?.includes(OSP_FEATURES.BINARY_INPUT));
    assert.ok(plugin.manifest.features?.includes(OSP_FEATURES.LIVE_VIEW));
    assert.equal(plugin.manifest.openStreamTimeoutMs, 15_000);
    assert.ok(device.capabilities.inputs.includes("resize"));
    assert.equal(device.meta?.streamBackend, "screencast");
    assert.equal(device.capabilities.nativeWidth, 1280);
    assert.equal(device.capabilities.nativeHeight, 720);
    assert.equal(device.capabilities.logicalWidth, 1280);
    assert.equal(device.capabilities.logicalHeight, 720);
    assert.equal(device.capabilities.scaleFactor, 2);
    assert.equal(device.meta?.deviceScaleFactor, 2);
    assert.equal(device.meta?.devtoolsPath, `/devtools/chrome/${encodeURIComponent(device.id)}/json/list`);
    assert.equal(device.liveView, undefined);
    assert.equal(device.meta?.quality, 85);
    assert.equal(device.meta?.generation, 1);
    assert.equal((await plugin.listDevices()).length, 1);

    const lease = await plugin.lease(device.id, { ttlSeconds: 120 });
    assert.equal(lease.ok, true);
    const leaseAgain = await plugin.lease(device.id, { ttlSeconds: 120 });
    assert.equal(leaseAgain.leaseId, lease.leaseId);

    // Install mock, header, and cookie before navigate.
    const mockRes = await tool("set_http_mock", {
      rules: [{ name: "mock_api", match: { url: "/api/mock" }, response: { status: 200, json: { mocked: 42 } } }],
    });
    assert.equal(mockRes.ok, true);
    const hdrRes = await tool("set_headers", {
      rules: [{ match: "/api/real", headers: { "X-Test-Header": "osp-ok" } }],
    });
    assert.equal(hdrRes.ok, true);
    const ckRes = await tool("set_cookies", {
      cookies: [{ name: "session_id", value: "xyz123", url: baseUrl }],
    });
    assert.equal(ckRes.ok, true);
    assert.equal(ckRes.data?.applied, 1);
    const navRes = await tool("navigate", { url: baseUrl });
    assert.equal(navRes.ok, true);
    assert.equal(navRes.data?.committed, true, `navigate did not commit: ${JSON.stringify(navRes.data)}`);

    // Locate Submit button and click via normalized pointer coordinates.
    const locRes = await tool("locate_elements", { text: "Submit" });
    assert.equal(locRes.ok, true);
    const elements = locRes.data?.elements as Array<{ cx: number; cy: number; text: string }>;
    if (elements.length < 1) {
      const diag = await tool("page_diagnostics").catch(() => null);
      assert.fail(`Expected >= 1 'Submit' element after navigate(${baseUrl}), got 0; diagnostics=${JSON.stringify(diag?.data ?? null)}`);
    }
    assert.equal(elements[0]?.text, "Submit");
    const locateText = async <T = { tag: string; text: string; cx: number; cy: number }>(text: string) =>
      ((await tool("locate_elements", { text })).data?.elements ?? []) as T[];
    const strongEls = await locateText("PAY-42");
    assert.equal(strongEls[0]?.tag, "strong");
    assert.equal(strongEls[0]?.text, "PAY-42");
    assert.equal((await locateText("Summary Title"))[0]?.tag, "h2");
    assert.equal((await locateText("ShadowBtn"))[0]?.text, "ShadowBtn");
    const frameEls = await locateText("FrameBtn");
    assert.equal(frameEls[0]?.text, "FrameBtn");
    assert.ok(frameEls[0]!.cx >= 310 && frameEls[0]!.cy >= 260, `Expected offset iframe coords, got ${frameEls[0]!.cx},${frameEls[0]!.cy}`);
    assert.equal((await locateText("InertBtn")).length, 0);
    assert.equal((await locateText("HiddenBtn")).length, 0);
    if (process.platform !== "win32") {
      const st = await fs.stat(path.join(tmpDir, "instances", device.id, "user-data"));
      assert.equal(st.mode & 0o777, 0o700);
    }

    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.ok, true);
    assert.equal(shot.mimeType, "image/jpeg");
    assert.equal(shot.width, 2560);
    assert.equal(shot.height, 1440);
    assert.equal(shot.generation, 1);
    assert.equal(shot.meta?.currentUrl, `${baseUrl}/`);
    assert.ok(shot.dataBase64.length > 100);

    // Wrong expectedGeneration must fail with 409 STALE_TARGET_GENERATION on input and stateful tools.
    const staleGeneration = (err: unknown) => err instanceof OspPluginError && err.status === 409 && err.errorCode === "STALE_TARGET_GENERATION";
    await assert.rejects(() => plugin.sendInput(device.id, [{ type: "pointer", action: "down", x: 0.1, y: 0.1 }], parseGenerationId(999)), staleGeneration);
    await assert.rejects(() => plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` }, expectedGeneration: parseGenerationId(999) }), staleGeneration);
    await assert.rejects(() => plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` }, generation: parseGenerationId(999) }), staleGeneration);
    assert.equal((await tool("navigate", { url: "javascript:alert(1)" })).ok, false);
    assert.equal((await tool("navigate", { url: "file:///etc/passwd" })).ok, false);
    // Pre-aborted openStream must close sink with 1001 and reject.
    let preAbortCode = 0;
    await assert.rejects(() => plugin.openStream(device.id, { sendBinary() {}, sendJson() {}, close(code) { preAbortCode = code ?? 0; } }, { signal: AbortSignal.abort() }));
    assert.equal(preAbortCode, 1001);

    // Pre-aborted signal must fail without dispatching.
    await assert.rejects(
      () => plugin.sendInput(device.id, [{ type: "text", text: "nope" }], undefined, { signal: AbortSignal.abort() }),
      (err: unknown) => err instanceof OspPluginError && err.errorCode === "PLUGIN_TIMEOUT",
    );

    // Click Submit button to trigger mocked + real fetch.
    const nx = elements[0]!.cx / 1280;
    const ny = elements[0]!.cy / 720;
    const clickRes = await plugin.sendInput(device.id, [
      { type: "pointer", action: "hover", x: nx, y: ny },
      { type: "pointer", action: "down", x: nx, y: ny, button: "left" },
      { type: "pointer", action: "up", x: nx, y: ny, button: "left" },
    ]);
    assert.equal(clickRes.ok, true);

    // Allow fetch round-trip.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(receivedHeaders["x-test-header"], "osp-ok");
    assert.ok(receivedHeaders.cookie?.includes("session_id=xyz123"));

    const httpCount = async (args: Record<string, unknown>) => {
      const res = await tool("http_count", args);
      assert.equal(res.ok, true, res.error ?? res.summary);
      return Number(res.data?.count ?? 0);
    };
    assert.equal(await httpCount({ urlPattern: "/api/mock", minCount: 1 }), 1);
    assert.equal(await httpCount({ urlPattern: "/api/mock", mocked: true, minCount: 1 }), 1);
    assert.ok((await httpCount({ urlPattern: "/api/real", minCount: 1 })) >= 1);

    const diag = await tool("page_diagnostics");
    assert.equal(diag.ok, true);
    assert.equal(diag.data?.readyState, "complete");

    // Stream check: must emit generation JSON + 0x80 Session + 0x10 JPEG frame + resize isClientResize: true.
    const frameKinds = new Set<string>();
    const jsonEvents: Array<Record<string, unknown>> = [];
    let clientResizeSeen = false;
    let streamClosedByAbort = false;
    const openAbort = new AbortController();
    const stream = await plugin.openStream(device.id, {
      sendBinary(frame) {
        const decoded = decodeFrameHeader(frame);
        frameKinds.add(decoded.kind);
        if (decoded.kind === "session" && decoded.isClientResize) clientResizeSeen = true;
      },
      sendJson(msg) {
        jsonEvents.push(msg);
      },
      close() {
        streamClosedByAbort = true;
      },
    }, { signal: openAbort.signal });
    const deadline = Date.now() + 5_000;
    while ((!frameKinds.has("session") || !frameKinds.has("jpeg")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(frameKinds.has("session"));
    assert.ok(frameKinds.has("jpeg"));
    assert.ok(jsonEvents.some((e) => e.type === "generation" && typeof e.generation === "number"));
    // Post-startup signal abort must NOT tear down an active stream.
    openAbort.abort();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(streamClosedByAbort, false);

    // Immediate unsubscribe must not trigger close/error.
    let ghostError = false;
    const ghostStream = await plugin.openStream(device.id, {
      sendBinary() {},
      sendJson() {},
      close() { ghostError = true; },
    });
    await ghostStream.close();
    assert.equal(ghostError, false);

    // Focus input and send binary 0x01 TYPE_TEXT + wait event.
    const inpRes = await tool("locate_elements", { x: 130, y: 116, coordSpace: "css" });
    assert.equal(inpRes.ok, true);
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 130 / 1280, y: 116 / 720, button: "left" },
      { type: "pointer", action: "up", x: 130 / 1280, y: 116 / 720, button: "left" },
      { type: "wait", durationMs: 60 },
    ]);
    await stream.handleBinaryInput?.(encodeBinaryTextPacket("hello-bin"));

    const genBeforeResize = jsonEvents
      .filter((e) => e.type === "generation" && typeof e.generation === "number")
      .at(-1)?.generation as number;
    const resizeRes = await plugin.sendInput(device.id, [{ type: "resize", width: 1440, height: 900 }]);
    assert.equal(resizeRes.ok, true);
    assert.equal(resizeRes.generation, genBeforeResize + 1);
    assert.equal(clientResizeSeen, true);
    assert.ok(jsonEvents.some((e) => e.type === "generation" && e.generation === genBeforeResize + 1));
    const resizedShot = await plugin.screenshot(device.id);
    assert.equal(resizedShot.width, 2304);
    assert.equal(resizedShot.height, 1440);
    assert.equal(resizedShot.meta?.logicalWidth, 1440);
    assert.equal(resizedShot.meta?.logicalHeight, 900);
    const persistedList = await plugin.listDevices();
    assert.equal(persistedList[0]?.meta?.logicalWidth, 1440);
    assert.equal(persistedList[0]?.meta?.logicalHeight, 900);
    const reloadedStore = await new BrowserInstanceStore(tmpDir).list();
    assert.equal(reloadedStore[0]?.viewportWidth, 1440);
    assert.equal(reloadedStore[0]?.viewportHeight, 900);

    // URL change must immediately broadcast generation JSON with new currentUrl.
    const nav2Res = await tool("navigate", { url: `${baseUrl}/page2` });
    assert.equal(nav2Res.ok, true);
    assert.ok(jsonEvents.some((e) => e.type === "generation" && e.currentUrl === `${baseUrl}/page2`));
    const back = await tool("back");
    assert.equal(back.data?.currentUrl, `${baseUrl}/`);
    assert.equal((await tool("forward")).data?.currentUrl, `${baseUrl}/page2`);
    const tab = await tool("new_tab", { url: `${baseUrl}/frame` });
    assert.equal(tab.ok, true, tab.summary);
    const tabs = await tool("list_tabs");
    assert.ok(tabs.summary?.includes(`[active] ${tab.data?.targetId}`));
    const locate = await tool("locate_elements", { text: "FrameBtn" });
    assert.match(locate.summary ?? "", /FrameBtn.*@\(\d+,\d+\)/);
    const resized = await tool("resize_viewport", { width: 960, height: 640 });
    assert.equal(resized.data?.width, 960);
    const reconnected = await tool("reconnect");
    assert.equal(reconnected.data?.activeTargetId, tab.data?.targetId);
    assert.equal((await tool("close_tab", { targetId: tab.data?.targetId })).data?.currentUrl, `${baseUrl}/page2`);

    // clear_network_log resets captured HTTP entries.
    assert.ok((await httpCount({})) >= 1);
    const cleared = await tool("clear_network_log");
    assert.equal(cleared.ok, true);
    assert.equal(await httpCount({}), 0);

    // Re-populate via navigation, then verify about:blank auto-clears logs.
    await tool("navigate", { url: `${baseUrl}/page2` });
    assert.ok((await httpCount({})) >= 1);
    await tool("navigate", { url: "about:blank" });
    assert.equal(await httpCount({}), 0);

    await stream.close();
    await plugin.releaseLease(device.id);
    await plugin.deleteDevice!(device.id);
    // Idempotent delete.
    await plugin.deleteDevice!(device.id);
    assert.equal((await plugin.listDevices()).length, 0);
  });

  it("auto-handles blocking JS confirm dialogs without deadlocking CDP", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, device, tool } = await startFixture(cleanup, "asd-chrome-dialog-", (_, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body style="margin:0"><button style="position:fixed;left:20px;top:20px;width:240px;height:100px" onclick="window.__dlg=confirm('Proceed?')">Trigger</button><script>console.warn("page-warn-only");console.error("page-error-only");</script></body></html>`);
    });
    await plugin.sendInput(device.id, [{ type: "pointer", action: "down", x: 0.125, y: 0.1, button: "left" }, { type: "pointer", action: "up", x: 0.125, y: 0.1, button: "left" }]);
    const shot = await plugin.screenshot(device.id);
    assert.deepEqual([shot.width, shot.height], [800, 600]);
    assert.equal((await tool("locate_elements", { x: 100, y: 60, coordSpace: "css" })).ok, true);
    const logs = await tool("eval_console_errors");
    const entries = (logs.data?.errors as Array<{ text?: string }>) ?? [];
    const warnings = (logs.data?.warnings as Array<{ text?: string }>) ?? [];
    assert.ok(warnings.some((e) => (e.text ?? "").includes("[dialog:confirm] Proceed? (dismissed)")));
    assert.ok(entries.some((e) => (e.text ?? "").includes("page-error-only")) && warnings.some((e) => (e.text ?? "").includes("page-warn-only")));
    assert.equal(entries.some((e) => /page-warn-only|\[dialog:confirm\]/.test(e.text ?? "")), false);
    assert.deepEqual([logs.data?.count, logs.data?.warningsCount], [entries.length, warnings.length]);
    const diag = await tool("page_diagnostics");
    assert.deepEqual([diag.data?.consoleErrorsCount, diag.data?.consoleWarningsCount], [entries.length, warnings.length]);
    await plugin.deleteDevice!(device.id);
  });

  it("reloads the current URL when navigate omits url and imports cookies through plugin.importCookies", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const hits: string[] = [];
    const { plugin, baseUrl, device, tool } = await startFixture(cleanup, "asd-chrome-reload-", (req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body>${req.url}</body></html>`);
    }, {}, false);
    const nav = await tool("navigate", { url: `${baseUrl}/two` });
    assert.ok(nav.ok && nav.data?.committed);
    const before = hits.filter((u) => u === "/two").length;
    const reload = await tool("navigate", { reload: true });
    assert.deepEqual([reload.ok, reload.data?.url], [true, `${baseUrl}/two`]);
    assert.ok(hits.filter((u) => u === "/two").length > before);
    assert.equal((await plugin.importCookies!(device.id, [{ name: "sid", value: "abc", url: baseUrl }])).importedCount, 1);
    await plugin.deleteDevice!(device.id);
  });

  it("captures the scrolled viewport at scale < 1 and invalidates cached frames on scroll", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, device } = await startFixture(cleanup, "asd-chrome-scroll-shot-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><style>html,body{margin:0}.b{height:1000px}</style><body><div class="b" style="background:#f00"></div><div class="b" style="background:#0f0"></div><div class="b" style="background:#00f"></div><div class="b" style="background:#ff0"></div></body></html>`);
    }, { viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    const ep = plugin.getDebugEndpoint(device.id)!;
    const cdp = await CDP({ host: "127.0.0.1", port: ep.cdpPort, target: ep.activeTargetId!, local: true });
    cleanup.defer(() => cdp.close());
    const setScroll = (y: number) => cdp.Runtime.evaluate({ expression: `window.scrollTo(0,${y});new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))`, awaitPromise: true });
    const sample = async (b64: string) => (await cdp.Runtime.evaluate({ expression: `(async()=>{const i=new Image();i.src="data:image/jpeg;base64,${b64}";await i.decode();const c=document.createElement("canvas");c.width=i.naturalWidth;c.height=i.naturalHeight;const g=c.getContext("2d");g.drawImage(i,0,0);const p=(x,y)=>Array.from(g.getImageData(x,y,1,1).data);return {top:p(c.width>>1,20),mid:p(c.width>>1,c.height>>1),bottom:p(c.width>>1,c.height-20)};})()`, awaitPromise: true, returnByValue: true })).result?.value as { top: number[]; mid: number[]; bottom: number[] };
    const isColor = ([r, g, b]: number[], ch: "r" | "g" | "b" | "y") => ch === "r" ? r! > 180 && g! < 80 && b! < 80 : ch === "g" ? g! > 180 && r! < 80 && b! < 80 : ch === "b" ? b! > 180 && r! < 80 && g! < 80 : r! > 180 && g! > 180 && b! < 80;
    await setScroll(0);
    const shot0 = await plugin.screenshot(device.id);
    assert.deepEqual([shot0.width, shot0.height, shot0.meta?.scrollX, shot0.meta?.scrollY], [2560, 1440, 0, 0]);
    const p0 = await sample(shot0.dataBase64);
    assert.ok(isColor(p0.top, "r") && isColor(p0.mid, "r") && isColor(p0.bottom, "g"));
    assert.equal((await plugin.screenshot(device.id)).dataBase64, shot0.dataBase64);
    await setScroll(1000);
    const shot1 = await plugin.screenshot(device.id);
    assert.deepEqual([shot1.meta?.scrollX, shot1.meta?.scrollY], [0, 1000]);
    assert.notEqual(shot1.dataBase64, shot0.dataBase64);
    const p1 = await sample(shot1.dataBase64);
    assert.ok(isColor(p1.top, "g") && isColor(p1.mid, "g") && isColor(p1.bottom, "b"));
    await setScroll(2000);
    const shot2 = await plugin.screenshot(device.id);
    const p2 = await sample(shot2.dataBase64);
    assert.ok(shot2.meta?.scrollY === 2000 && isColor(p2.top, "b") && isColor(p2.bottom, "y"));
    await setScroll(0);
    const back = await plugin.screenshot(device.id);
    assert.ok(back.meta?.scrollY === 0 && isColor((await sample(back.dataBase64)).top, "r"));
  });

  it("returns bounded, viewport-independent page text slices with selector scoping and errors", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const lines = Array.from({ length: 320 }, (_, i) => `Line ${String(i).padStart(4, "0")}: abcdefghijklmnopqrstuvwxyz0123456789`).join("\n");
    const { plugin, baseUrl, device, tool } = await startFixture(cleanup, "asd-chrome-page-text-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><head><title>Page Text Fixture</title></head><body><div id="scope">Scoped Alpha Scoped Beta</div><div id="outside">Outside Gamma</div><pre id="long">${lines}</pre></body></html>`);
    });
    const d0 = (await tool("get_page_text")).data as { text: string; totalChars: number; offset: number; truncated: boolean; nextOffset: number; url: string; title: string };
    assert.deepEqual([d0.text.length, d0.offset, d0.truncated, d0.nextOffset, d0.url, d0.title], [4000, 0, true, 4000, `${baseUrl}/`, "Page Text Fixture"]);
    assert.ok(d0.totalChars > 4000 && d0.text.includes("Scoped Alpha"));
    let offset = 0, full = "", total = 0;
    for (let i = 0; i < 20; i += 1) {
      const c = (await tool("get_page_text", { offset, maxChars: 6000 })).data as { text: string; totalChars: number; offset: number; truncated: boolean; nextOffset: number };
      assert.deepEqual([c.offset, c.nextOffset], [offset, offset + c.text.length]);
      full += c.text; total = c.totalChars;
      if (!c.truncated) break;
      offset = c.nextOffset;
    }
    assert.ok(full.length === total && full.includes("Scoped Alpha") && full.includes("Outside Gamma") && full.includes("Line 0319"));
    const scoped = (await tool("get_page_text", { selector: "#scope" })).data as { text: string; truncated: boolean; nextOffset: number };
    assert.deepEqual([scoped.text.trim(), scoped.text.includes("Outside Gamma"), scoped.truncated, scoped.nextOffset], ["Scoped Alpha Scoped Beta", false, false, scoped.text.length]);
    for (const [args, err] of [[{ selector: "[[" }, "INVALID_SELECTOR"], [{ selector: "#missing" }, "SELECTOR_NOT_FOUND"], [{ maxChars: 16_001 }, "INVALID_ARGS"], [{ offset: -1 }, "INVALID_ARGS"]] as const) {
      const res = await tool("get_page_text", args);
      assert.deepEqual([res.ok, res.error], [false, err]);
    }
    const before = await tool("get_page_text", { offset: 0, maxChars: 6000 });
    await plugin.sendInput(device.id, [{ type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 2500 }]);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await tool("get_page_text", { offset: 0, maxChars: 6000 })).data?.text, before.data?.text);
  });

  it("keeps Retina stream on canonical DIP dims across keyframes and navigation while screenshots stay 2K", { skip: !hasBrowser, timeout: 40_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, baseUrl, device, tool } = await startFixture(cleanup, "asd-chrome-retina-", (req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<body><p id="tick">${req.url === "/two" ? "two" : "one"}</p><script>setInterval(()=>tick.textContent=Date.now(),40)</script></body>`);
    }, { viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    assert.deepEqual([device.capabilities.nativeWidth, device.capabilities.nativeHeight], [1920, 1080]);
    const { stream, sessions, samples } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => samples.length >= 6), true);
    await stream.requestKeyframe();
    assert.equal(await waitUntil(() => samples.length >= 8), true);
    assert.ok((await tool("navigate", { url: `${baseUrl}/two` })).data?.committed);
    assert.equal(await waitUntil(() => samples.length >= 10, 4_000), true);
    assert.deepEqual(sessions, [{ width: 1920, height: 1080, isClientResize: false }]);
    for (const s of samples) assert.deepEqual([s.session, s.image], [{ width: 1920, height: 1080 }, { width: 1920, height: 1080 }]);
    const shot = await plugin.screenshot(device.id);
    assert.deepEqual([shot.width, shot.height, shot.meta?.logicalWidth, shot.meta?.logicalHeight], [2560, 1440, 1920, 1080]);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("emits one canonical SESSION per real resize and keeps live frames flowing", { skip: !hasBrowser, timeout: 45_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, device } = await startFixture(cleanup, "asd-chrome-resize-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<body><p id="tick"></p><script>setInterval(()=>tick.textContent=Date.now(),40)</script></body>`);
    }, { viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    const { stream, sessions, samples, frameCount } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => frameCount() >= 2), true);
    assert.deepEqual(sessions, [{ width: 1920, height: 1080, isClientResize: false }]);
    for (const [w, h, ew, eh] of [[1440, 900, 1440, 900], [1920, 1080, 1920, 1080], [2560, 1440, 1920, 1080]] as const) {
      await plugin.sendInput(device.id, [{ type: "resize", width: w, height: h }]);
      const before = frameCount();
      assert.equal(await waitUntil(() => frameCount() >= before + 2 && sessions.at(-1)?.width === ew && sessions.at(-1)?.height === eh, 4_000), true, `resize ${w}x${h}`);
      assert.deepEqual(sessions.at(-1), { width: ew, height: eh, isClientResize: true });
    }
    assert.equal(sessions.length, 4);
    for (const s of samples) assert.deepEqual(s.image, s.session);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("keeps non-standard viewport stream canonical and screenshot clip at its fixed point", { skip: !hasBrowser, timeout: 35_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, device } = await startFixture(cleanup, "asd-chrome-nonstd-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<body><p id="tick"></p><script>setInterval(()=>tick.textContent=Date.now(),40)</script></body>`);
    }, { viewportWidth: 1366, viewportHeight: 768, deviceScaleFactor: 2 });
    const { stream, sessions, samples } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => samples.length >= 4), true);
    await stream.requestKeyframe();
    assert.equal(await waitUntil(() => samples.length >= 6, 3_000), true);
    assert.deepEqual(sessions, [{ width: 1366, height: 768, isClientResize: false }]);
    for (const s of samples) assert.deepEqual([s.session, s.image], [{ width: 1366, height: 768 }, { width: 1366, height: 768 }]);
    const shot = await plugin.screenshot(device.id);
    assert.deepEqual([shot.width, shot.height, shot.meta?.logicalWidth, shot.meta?.logicalHeight], [2559, 1439, 1366, 768]);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("exposes generic form-control state via get_page_text and locate_elements without leaking secrets", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin, device, tool } = await startFixture(cleanup, "asd-chrome-form-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><head><title>Form Fixture</title></head><body><form>
        <label for="fullname" style="position:fixed;left:20px;top:20px">Full name</label><input id="fullname" name="fullname" type="text" value="Alpha" style="position:fixed;left:120px;top:20px;width:180px;height:30px">
        <label for="secret" style="position:fixed;left:20px;top:60px">Secret</label><input id="secret" name="secret" type="password" value="hunter2" style="position:fixed;left:120px;top:60px;width:180px;height:30px">
        <input id="csrf" name="csrf" type="hidden" value="hidden-token"><textarea id="notes" name="notes" style="position:fixed;left:20px;top:100px;width:180px;height:40px">Line one</textarea>
        <select id="pick" name="pick" style="position:fixed;left:20px;top:150px;width:140px;height:30px"><option value="a">Alpha Option</option><option value="b" selected>Beta Option</option></select>
        <div style="position:fixed;left:20px;top:200px"><input id="choice-1" type="radio" name="choice" value="1" style="display:none"><label for="choice-1" style="display:inline-block;width:80px;height:24px">Choice One</label><input id="choice-2" type="radio" name="choice" value="2" checked style="display:none"><label for="choice-2" style="display:inline-block;width:80px;height:24px">Choice Two</label></div>
        <input id="agree" type="checkbox" checked style="position:fixed;left:20px;top:240px;width:20px;height:20px"><label for="agree" style="position:fixed;left:45px;top:240px;width:120px;height:20px">Agree</label>
        <div role="radio" aria-checked="true" aria-label="Aria Choice" style="position:fixed;left:20px;top:280px;width:100px;height:24px"></div>
        <div role="checkbox" aria-checked="false" aria-label="Aria Toggle" style="position:fixed;left:20px;top:310px;width:100px;height:24px"></div>
      </form></body></html>`);
    });
    type ControlFact = { id?: string; type?: string; role?: string; label?: string; value?: string; checked?: boolean; selectedText?: string };
    const controls = ((await tool("get_page_text")).data?.controls as ControlFact[]) ?? [];
    const byId = (id: string) => controls.find((c) => c.id === id);
    assert.deepEqual([byId("fullname")?.value, byId("secret")?.type, byId("secret")?.value, byId("csrf"), byId("notes")?.value, byId("pick")?.value, byId("pick")?.selectedText, byId("choice-1")?.checked, byId("choice-2")?.checked, byId("choice-2")?.label, byId("agree")?.checked], ["Alpha", "password", undefined, undefined, "Line one", "b", "Beta Option", false, true, "Choice Two", true]);
    assert.ok(controls.some((c) => c.role === "radio" && c.label === "Aria Choice" && c.checked === true) && controls.some((c) => c.role === "checkbox" && c.label === "Aria Toggle" && c.checked === false));
    assert.equal(/hunter2|hidden-token/.test(JSON.stringify(controls)), false);
    assert.equal(((await tool("get_page_text", { selector: "#fullname" })).data?.controls as ControlFact[])?.[0]?.value, "Alpha");
    assert.equal(JSON.stringify((await tool("get_page_text", { selector: "#secret" })).data).includes("hunter2"), false);
    const lc = ((await tool("get_page_text", { selector: 'label[for="choice-2"]' })).data?.controls as ControlFact[])?.[0];
    assert.deepEqual({ id: lc?.id, checked: lc?.checked }, { id: "choice-2", checked: true });
    type LocatedFact = { tag: string; text: string; checked?: boolean; value?: string };
    const locate = async (text: string) => ((await tool("locate_elements", { text })).data?.elements as LocatedFact[]) ?? [];
    assert.deepEqual([(await locate("Choice One")).find((e) => e.tag === "label")?.checked, (await locate("Choice One")).find((e) => e.tag === "label")?.value], [false, "1"]);
    assert.deepEqual([(await locate("Choice Two")).find((e) => e.tag === "label")?.checked, (await locate("Choice Two")).find((e) => e.tag === "label")?.value], [true, "2"]);
    assert.equal((await locate("Full name")).find((e) => e.tag === "label")?.value, "Alpha");
    const secretLbl = (await locate("Secret")).find((e) => e.tag === "label")!;
    assert.ok(secretLbl.value === undefined && !JSON.stringify(secretLbl).includes("hunter2"));
    assert.deepEqual([(await locate("Aria Choice"))[0]?.checked, (await locate("Aria Toggle"))[0]?.checked], [true, false]);
    await plugin.deleteDevice!(device.id);
  });

  it("stages clipboard for paste shortcuts, retains long-placeholder textareas, and penetrates same-origin iframes", { skip: !hasBrowser, timeout: 35_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const longPlaceholder = `Enter detailed description here ${"alpha beta gamma ".repeat(8)}end`.trim();
    assert.ok(longPlaceholder.length > 130);
    const { plugin, device, tool } = await startFixture(cleanup, "asd-chrome-iframe-clip-", (req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/frame") {
        res.end(`<!doctype html><html><body style="margin:0"><textarea id="ftxt" style="position:fixed;left:10px;top:10px;width:240px;height:60px"></textarea><div id="scrollbox" style="position:fixed;left:10px;top:80px;width:240px;height:100px;overflow-y:overlay"><div id="inside-frame" style="height:480px">Iframe Inner Text</div></div><div id="clipped" style="position:absolute;left:10px;top:900px;width:100px;height:30px">OffscreenFrameBtn</div></body></html>`);
        return;
      }
      res.end(`<!doctype html><html><body style="margin:0"><textarea id="top-ta" placeholder="${longPlaceholder}" style="position:fixed;left:20px;top:20px;width:300px;height:80px"></textarea><iframe id="sub" src="/frame" style="position:fixed;left:20px;top:130px;width:300px;height:220px;border:4px solid #333;padding:6px"></iframe></body></html>`);
    });
    // Long placeholder textarea must be retained with truncated label (<= 120 chars).
    const tas = ((await tool("locate_elements", { tag: "textarea" })).data?.elements as Array<{ text: string; cx: number; cy: number }>) ?? [];
    assert.ok(tas.length >= 1 && tas[0]!.text.length <= 120 && tas[0]!.text.startsWith("Enter detailed description"));
    // Clipped offscreen iframe element must not appear.
    assert.equal((((await tool("locate_elements", { text: "OffscreenFrameBtn" })).data?.elements as unknown[]) ?? []).length, 0);
    // get_page_text(selector=...) finds selector inside same-origin iframe.
    const frameText = await tool("get_page_text", { selector: "#inside-frame" });
    assert.ok(frameText.ok && String(frameText.data?.text ?? "").includes("Iframe Inner Text"), frameText.summary);
    // Scroll inside same-origin iframe (with overflow-y: overlay) returns scrollMoved: true.
    const scrollRes = await plugin.sendInput(device.id, [{ type: "scroll", x: 150 / 800, y: 260 / 600, deltaX: 0, deltaY: 160 }]);
    assert.equal(scrollRes.ok, true);
    assert.equal(scrollRes.scrollMoved, true, scrollRes.scrollFeedback);
    assert.ok(!(scrollRes.scrollFeedback ?? "").includes("not_vertically_scrollable"));
    // clipboard(paste: false) + Ctrl+V pastes multi-line text into top-doc textarea.
    const multi = "line one\nline two\nline three";
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 100 / 800, y: 50 / 600, button: "left" },
      { type: "pointer", action: "up", x: 100 / 800, y: 50 / 600, button: "left" },
      { type: "clipboard", text: multi, paste: false },
      { type: "key", key: "v", modifiers: ["ctrl"], action: "press" },
    ]);
    assert.equal(((await tool("get_page_text", { selector: "#top-ta" })).data?.controls as Array<{ value?: string }>)?.[0]?.value, multi);
    // Focus iframe textarea -> activeInIframe reported + Paste key injects staged text.
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 100 / 800, y: 170 / 600, button: "left" },
      { type: "pointer", action: "up", x: 100 / 800, y: 170 / 600, button: "left" },
      { type: "key", key: "Paste", action: "press" },
    ]);
    assert.equal((await tool("page_diagnostics")).data?.activeInIframe, true);
    assert.equal(((await tool("get_page_text", { selector: "#ftxt" })).data?.controls as Array<{ value?: string }>)?.[0]?.value, multi);
    // clipboard(paste: true) also inserts into the focused iframe textarea.
    await plugin.sendInput(device.id, [{ type: "clipboard", text: "\nappended", paste: true }]);
    assert.equal(((await tool("get_page_text", { selector: "#ftxt" })).data?.controls as Array<{ value?: string }>)?.[0]?.value, `${multi}\nappended`);
    await plugin.deleteDevice!(device.id);
  });

  it("keeps active generation stable on popup open, surfaces recentOpenedTabs, and uploads via sandboxed set_file_input", { skip: !hasBrowser, timeout: 35_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { dataDir, plugin, device, tool } = await startFixture(cleanup, "asd-chrome-popup-upload-", (req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/popup") {
        res.end(`<!doctype html><html><head><title>PopupPage</title></head><body>Popup Content</body></html>`);
        return;
      }
      if (req.url === "/upframe") {
        res.end(`<!doctype html><html><body><input id="frame-file" type="file" /><div id="frame-picked"></div><script>document.getElementById("frame-file").onchange=(e)=>{document.getElementById("frame-picked").textContent=Array.from(e.target.files).map(f=>f.name+":"+f.size).join(",");};</script></body></html>`);
        return;
      }
      res.end(`<!doctype html><html><body><button id="open-pop" style="position:fixed;left:20px;top:20px;width:120px;height:36px" onclick="window.open('/popup','_blank')">OpenPop</button><input id="top-file" type="file" /><div id="top-picked"></div><div id="not-file">Plain</div><iframe src="/upframe" style="position:fixed;left:20px;top:80px;width:260px;height:120px"></iframe><script>document.getElementById("top-file").onchange=(e)=>{document.getElementById("top-picked").textContent=Array.from(e.target.files).map(f=>f.name+":"+f.size).join(",");};</script></body></html>`);
    });
    const diag0 = await tool("page_diagnostics");
    const gen0 = parseGenerationId(diag0.data?.generation as number);
    const active0 = diag0.data?.activeTargetId;
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 80 / 800, y: 38 / 600, button: "left" },
      { type: "pointer", action: "up", x: 80 / 800, y: 38 / 600, button: "left" },
    ], gen0);
    await new Promise((r) => setTimeout(r, 350));
    const afterPop = await plugin.sendInput(device.id, [{ type: "pointer", action: "hover", x: 0.5, y: 0.5 }], gen0);
    assert.equal(afterPop.generation, gen0);
    const diag1 = await tool("page_diagnostics");
    assert.equal(diag1.data?.activeTargetId, active0);
    assert.ok(Number(diag1.data?.openTabsCount) >= 2);
    const recent = (diag1.data?.recentOpenedTabs as Array<{ targetId: string; url: string; openerId?: string }>) ?? [];
    assert.ok(recent.some((t) => t.openerId === active0 && t.url.includes("/popup")), JSON.stringify(recent));
    assert.equal(JSON.stringify(diag1.data).length < 4096, true);
    await tool("clear_network_log");
    assert.deepEqual((await tool("page_diagnostics")).data?.recentOpenedTabs, []);

    const uploadsDir = path.join(dataDir, "uploads");
    await fs.mkdir(uploadsDir, { recursive: true });
    await fs.writeFile(path.join(uploadsDir, "sample.txt"), "hello-upload");
    const topRes = await tool("set_file_input", { selector: "#top-file", files: ["sample.txt"] });
    assert.equal(topRes.ok, true, topRes.error ?? topRes.summary);
    assert.deepEqual(topRes.data, { ok: true, count: 1, files: ["sample.txt"] });
    assert.equal(JSON.stringify(topRes).includes(dataDir), false);
    assert.ok(String((await tool("get_page_text", { selector: "#top-picked" })).data?.text ?? "").includes("sample.txt:12"));
    const frameRes = await tool("set_file_input", { selector: "#frame-file", files: [path.join(uploadsDir, "sample.txt")] });
    assert.deepEqual(frameRes.data, { ok: true, count: 1, files: ["sample.txt"] });
    assert.ok(String((await tool("get_page_text", { selector: "#frame-picked" })).data?.text ?? "").includes("sample.txt:12"));
    await assert.rejects(() => tool("set_file_input", { selector: "#not-file", files: ["sample.txt"] }), (e: unknown) => e instanceof OspPluginError && e.errorCode === "INVALID_FILE_INPUT");
    await plugin.deleteDevice!(device.id);
  });

  it("prevents horizontal overscroll navigation drift on wide tables", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const cells = Array.from({ length: 24 }, (_, i) => `<th style="min-width:160px;padding:12px">Col ${i}</th>`).join("");
    const { plugin, baseUrl, device, tool } = await startFixture(cleanup, "asd-chrome-overscroll-", (req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/wide-table") {
        res.end(`<!doctype html><html><body style="margin:0"><div id="wrap" style="width:100vw;overflow-x:auto"><table style="border-collapse:collapse"><thead><tr>${cells}</tr></thead></table></div></body></html>`);
        return;
      }
      res.end("<html><body>Start</body></html>");
    }, { viewportWidth: 800, viewportHeight: 600 }, false);
    assert.ok((await tool("navigate", { url: `${baseUrl}/wide-table` })).data?.committed);
    const ep = plugin.getDebugEndpoint(device.id)!;
    const cdp = await CDP({ host: "127.0.0.1", port: ep.cdpPort, target: ep.activeTargetId!, local: true });
    cleanup.defer(() => cdp.close());
    const histLen = (await cdp.Runtime.evaluate({ expression: "history.length", returnByValue: true })).result?.value as number;
    assert.ok(histLen >= 2, `Expected history entry behind /wide-table, got ${histLen}`);
    for (let i = 0; i < 10; i += 1) {
      await plugin.sendInput(device.id, [{ type: "scroll", x: 0.5, y: 0.05, deltaX: i % 2 === 0 ? -1200 : 1200, deltaY: 0 }]);
    }
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 0.1, y: 0.05, button: "left" },
      { type: "pointer", action: "move", x: 0.9, y: 0.05 },
      { type: "pointer", action: "up", x: 0.9, y: 0.05, button: "left" },
      { type: "pointer", action: "down", x: 0.9, y: 0.05, button: "left" },
      { type: "pointer", action: "move", x: 0.1, y: 0.05 },
      { type: "pointer", action: "up", x: 0.1, y: 0.05, button: "left" },
    ]);
    const href = (await cdp.Runtime.evaluate({ expression: "location.href", returnByValue: true })).result?.value;
    assert.equal(href, `${baseUrl}/wide-table`);
    await plugin.deleteDevice!(device.id);
  });

  it("scales screenshots natively via CDP clip.scale and applies requested quality", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const rows = Array.from({ length: 40 }, (_, r) => `<tr>${Array.from({ length: 10 }, (_, c) => `<td style="padding:8px;border:1px solid #cbd5e1;background:${(r + c) % 2 ? "#e2e8f0" : "#fff"}">R${r}C${c}</td>`).join("")}</tr>`).join("");
    const { plugin, device } = await startFixture(cleanup, "asd-chrome-scaled-shot-", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body style="margin:0;font-family:sans-serif"><table style="border-collapse:collapse">${rows}</table></body></html>`);
    }, { viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    const full = await plugin.screenshot(device.id);
    const s1280q60 = await plugin.screenshot(device.id, { maxEdge: 1280, quality: 60 });
    const s1280q90 = await plugin.screenshot(device.id, { maxEdge: 1280, quality: 90 });
    const s1024q60 = await plugin.screenshot(device.id, { maxEdge: 1024, quality: 60 });
    const noUpscale = await plugin.screenshot(device.id, { maxEdge: 4096 });
    assert.deepEqual([full.width, full.height], [2560, 1440]);
    assert.deepEqual([s1280q60.width, s1280q60.height, s1280q60.meta?.logicalWidth, s1280q60.meta?.logicalHeight], [1280, 720, 1920, 1080]);
    assert.deepEqual([s1024q60.width, s1024q60.height], [1024, 576]);
    assert.deepEqual([noUpscale.width, noUpscale.height], [2560, 1440]);
    assert.ok(s1280q60.dataBase64.length < full.dataBase64.length * 0.5, `Expected scaled shot <50% bytes (${s1280q60.dataBase64.length} vs ${full.dataBase64.length})`);
    assert.ok(s1280q90.dataBase64.length > s1280q60.dataBase64.length, "Expected q90 larger than q60");
    await plugin.deleteDevice!(device.id);
  });
});
