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
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-dialog-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body style="margin:0"><button id="b" style="position:fixed;left:20px;top:20px;width:240px;height:100px" onclick="window.__dlg = window.confirm('Proceed?')">Trigger</button><script>console.warn("page-warn-only"); console.error("page-error-only");</script></body></html>`,
      );
    }));
    const device = await plugin.createDevice!({
      name: "Dialog guard",
      viewportWidth: 800,
      viewportHeight: 600,
      deviceScaleFactor: 1,
      headless: true,
    });
    await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/` } });
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 0.125, y: 0.1, button: "left" },
      { type: "pointer", action: "up", x: 0.125, y: 0.1, button: "left" },
    ]);
    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.width, 800);
    assert.equal(shot.height, 600);
    const located = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { x: 100, y: 60, coordSpace: "css" } });
    assert.equal(located.ok, true);
    const logs = await plugin.callTool(device.id, "chrome-cdp", "eval_console_errors", { args: {} });
    assert.equal(logs.ok, true);
    const entries = (logs.data?.errors as Array<{ text?: string; level?: string }> | undefined) ?? [];
    const warnings = (logs.data?.warnings as Array<{ text?: string; level?: string }> | undefined) ?? [];
    assert.ok(
      warnings.some((e) => (e.text ?? "").includes("[dialog:confirm] Proceed? (dismissed)")),
      `Expected dialog warning in console warnings, got: ${JSON.stringify(warnings)}`,
    );
    assert.ok(entries.some((e) => (e.text ?? "").includes("page-error-only")), `Expected console error, got: ${JSON.stringify(entries)}`);
    assert.ok(warnings.some((e) => (e.text ?? "").includes("page-warn-only")), `Expected console warning, got: ${JSON.stringify(warnings)}`);
    assert.equal(entries.some((e) => (e.text ?? "").includes("page-warn-only")), false);
    assert.equal(entries.some((e) => (e.text ?? "").includes("[dialog:confirm]")), false);
    assert.equal(logs.data?.count, entries.length);
    assert.equal(logs.data?.warningsCount, warnings.length);
    const diag = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    assert.equal(diag.data?.consoleErrorsCount, entries.length);
    assert.equal(diag.data?.consoleWarningsCount, warnings.length);
    await plugin.deleteDevice!(device.id);
  });

  it("reloads the current URL when navigate omits url and imports cookies through plugin.importCookies", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const hits: string[] = [];
    const baseUrl = await listenFixture(cleanup, http.createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body>${req.url}</body></html>`);
    }));
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-reload-");
    const device = await plugin.createDevice!({ name: "Reload fixture", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const nav = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/two` } });
    assert.ok(nav.ok && nav.data?.committed, nav.error ?? nav.summary);
    const beforeReload = hits.filter((u) => u === "/two").length;
    const reload = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { reload: true } });
    assert.equal(reload.ok, true, reload.error ?? reload.summary);
    assert.equal(reload.data?.url, `${baseUrl}/two`);
    assert.ok(hits.filter((u) => u === "/two").length > beforeReload);
    const imported = await plugin.importCookies!(device.id, [{ name: "sid", value: "abc", url: baseUrl }]);
    assert.equal(imported.importedCount, 1);
    await plugin.deleteDevice!(device.id);
  });

  it("captures the scrolled viewport at scale < 1 and invalidates cached frames on scroll", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-scroll-shot-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><head><style>
        html,body{margin:0;padding:0}
        .band{width:100%;height:1000px}
        #red{background:#ff0000}#green{background:#00ff00}#blue{background:#0000ff}#yellow{background:#ffff00}
      </style></head><body>
        <div id="red" class="band"></div><div id="green" class="band"></div>
        <div id="blue" class="band"></div><div id="yellow" class="band"></div>
      </body></html>`);
    }));
    const device = await plugin.createDevice!({ name: "Scroll fixture", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2, headless: true });
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);

    const endpoint = plugin.getDebugEndpoint(device.id);
    assert.ok(endpoint && endpoint.activeTargetId);
    const cdp = await CDP({ host: "127.0.0.1", port: endpoint.cdpPort, target: endpoint.activeTargetId, local: true });
    cleanup.defer(() => cdp.close());

    const setScroll = async (y: number) => {
      await cdp.Runtime.evaluate({
        expression: `window.scrollTo(0, ${y}); new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
        awaitPromise: true,
        returnByValue: true,
      });
    };
    const sampleScreenshot = async (dataBase64: string) => {
      const res = await cdp.Runtime.evaluate({
        expression: `(async()=>{
          const img=new Image();
          img.src="data:image/jpeg;base64,${dataBase64}";
          await img.decode();
          const canvas=document.createElement("canvas");
          canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
          const ctx=canvas.getContext("2d");
          ctx.drawImage(img,0,0);
          const px=(x,y)=>Array.from(ctx.getImageData(x,y,1,1).data);
          return {w:canvas.width,h:canvas.height,top:px(canvas.width>>1,20),mid:px(canvas.width>>1,canvas.height>>1),bottom:px(canvas.width>>1,canvas.height-20)};
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      return res.result?.value as { w: number; h: number; top: number[]; mid: number[]; bottom: number[] };
    };
    const assertColor = (rgb: number[], channel: "red" | "green" | "blue" | "yellow", label: string) => {
      const [r, g, b] = rgb as [number, number, number];
      if (channel === "red") assert.ok(r > 180 && g < 80 && b < 80, `${label} expected red, got ${rgb}`);
      else if (channel === "green") assert.ok(g > 180 && r < 80 && b < 80, `${label} expected green, got ${rgb}`);
      else if (channel === "blue") assert.ok(b > 180 && r < 80 && g < 80, `${label} expected blue, got ${rgb}`);
      else assert.ok(r > 180 && g > 180 && b < 80, `${label} expected yellow, got ${rgb}`);
    };

    await setScroll(0);
    const shot0 = await plugin.screenshot(device.id);
    assert.equal(shot0.width, 2560);
    assert.equal(shot0.height, 1440);
    assert.equal(shot0.meta?.scrollX, 0);
    assert.equal(shot0.meta?.scrollY, 0);
    const pixels0 = await sampleScreenshot(shot0.dataBase64);
    assertColor(pixels0.top, "red", "scroll=0 top");
    assertColor(pixels0.mid, "red", "scroll=0 mid");
    assertColor(pixels0.bottom, "green", "scroll=0 bottom");

    // Capture again at the same scroll offset: cache reuse is valid.
    const cached0 = await plugin.screenshot(device.id);
    assert.equal(cached0.dataBase64, shot0.dataBase64);

    // Scroll and capture immediately (<400ms cache window): scroll change must invalidate cache.
    await setScroll(1000);
    const shot1000 = await plugin.screenshot(device.id);
    assert.equal(shot1000.meta?.scrollX, 0);
    assert.equal(shot1000.meta?.scrollY, 1000);
    assert.notEqual(shot1000.dataBase64, shot0.dataBase64);
    const pixels1000 = await sampleScreenshot(shot1000.dataBase64);
    assertColor(pixels1000.top, "green", "scroll=1000 top");
    assertColor(pixels1000.mid, "green", "scroll=1000 mid");
    assertColor(pixels1000.bottom, "blue", "scroll=1000 bottom");

    await setScroll(2000);
    const shot2000 = await plugin.screenshot(device.id);
    assert.equal(shot2000.meta?.scrollY, 2000);
    const pixels2000 = await sampleScreenshot(shot2000.dataBase64);
    assertColor(pixels2000.top, "blue", "scroll=2000 top");
    assertColor(pixels2000.bottom, "yellow", "scroll=2000 bottom");

    await setScroll(0);
    const shotBack = await plugin.screenshot(device.id);
    assert.equal(shotBack.meta?.scrollY, 0);
    const pixelsBack = await sampleScreenshot(shotBack.dataBase64);
    assertColor(pixelsBack.top, "red", "scroll back top");
  });

  it("returns bounded, viewport-independent page text slices with selector scoping and errors", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-page-text-");
    const lines = Array.from({ length: 320 }, (_, i) => `Line ${String(i).padStart(4, "0")}: abcdefghijklmnopqrstuvwxyz0123456789`).join("\n");
    const baseUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Page Text Fixture</title></head><body>
        <div id="scope">Scoped Alpha Scoped Beta</div>
        <div id="outside">Outside Gamma</div>
        <pre id="long">${lines}</pre>
      </body></html>`);
    }));
    const device = await plugin.createDevice!({ name: "Page text fixture", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", "get_page_text", { args });
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);

    const defaultRes = await tool();
    assert.equal(defaultRes.ok, true, defaultRes.error ?? defaultRes.summary);
    const defaultData = defaultRes.data as {
      text: string; totalChars: number; offset: number; truncated: boolean; nextOffset: number; url: string; title: string;
    };
    assert.equal(defaultData.text.length, 4000);
    assert.equal(defaultData.offset, 0);
    assert.equal(defaultData.truncated, true);
    assert.equal(defaultData.nextOffset, 4000);
    assert.ok(defaultData.totalChars > 4000);
    assert.equal(defaultData.url, `${baseUrl}/`);
    assert.equal(defaultData.title, "Page Text Fixture");
    assert.ok(defaultData.text.includes("Scoped Alpha"));

    let offset = 0;
    let fullText = "";
    let totalChars = 0;
    for (let i = 0; i < 20; i += 1) {
      const chunkRes = await tool({ offset, maxChars: 6000 });
      assert.equal(chunkRes.ok, true, chunkRes.error ?? chunkRes.summary);
      const chunk = chunkRes.data as { text: string; totalChars: number; offset: number; truncated: boolean; nextOffset: number };
      assert.equal(chunk.offset, offset);
      fullText += chunk.text;
      totalChars = chunk.totalChars;
      assert.equal(chunk.nextOffset, offset + chunk.text.length);
      if (!chunk.truncated) break;
      offset = chunk.nextOffset;
    }
    assert.equal(fullText.length, totalChars);
    assert.ok(fullText.includes("Scoped Alpha"));
    assert.ok(fullText.includes("Outside Gamma"));
    assert.ok(fullText.includes("Line 0319"));

    const scopedRes = await tool({ selector: "#scope" });
    assert.equal(scopedRes.ok, true, scopedRes.error ?? scopedRes.summary);
    const scoped = scopedRes.data as { text: string; truncated: boolean; nextOffset: number };
    assert.equal(scoped.text.trim(), "Scoped Alpha Scoped Beta");
    assert.equal(scoped.text.includes("Outside Gamma"), false);
    assert.equal(scoped.truncated, false);
    assert.equal(scoped.nextOffset, scoped.text.length);

    const errorCases: Array<[Record<string, unknown>, string]> = [
      [{ selector: "[[" }, "INVALID_SELECTOR"],
      [{ selector: "#missing" }, "SELECTOR_NOT_FOUND"],
      [{ maxChars: 16_001 }, "INVALID_ARGS"],
      [{ offset: -1 }, "INVALID_ARGS"],
    ];
    for (const [args, errorCode] of errorCases) {
      const res = await tool(args);
      assert.equal(res.ok, false);
      assert.equal(res.error, errorCode);
    }

    const beforeScroll = await tool({ offset: 0, maxChars: 6000 });
    await plugin.sendInput(device.id, [{ type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 2500 }]);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    const afterScroll = await tool({ offset: 0, maxChars: 6000 });
    assert.equal(beforeScroll.ok, true);
    assert.equal(afterScroll.ok, true);
    assert.equal((afterScroll.data as { text: string }).text, (beforeScroll.data as { text: string }).text);
  });

  it("keeps Retina stream on canonical DIP dims across keyframes and navigation while screenshots stay 2K", { skip: !hasBrowser, timeout: 40_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-retina-");
    const baseUrl = await listenFixture(cleanup, http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const label = req.url === "/two" ? "two" : "one";
      res.end(`<body><p id="tick">${label}</p><script>setInterval(() => document.getElementById('tick').textContent = Date.now(), 40)</script></body>`);
    }));
    const device = await plugin.createDevice!({ name: "Retina stream", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2, headless: true });
    assert.equal(device.capabilities.nativeWidth, 1920);
    assert.equal(device.capabilities.nativeHeight, 1080);
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    const { stream, sessions, samples } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => samples.length >= 6), true, `Expected live frames, received ${samples.length}`);
    await stream.requestKeyframe();
    assert.equal(await waitUntil(() => samples.length >= 8), true);
    const nav2 = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/two` } });
    assert.ok(nav2.ok && nav2.data?.committed, nav2.error ?? nav2.summary);
    assert.equal(await waitUntil(() => samples.length >= 10, 4_000), true);
    for (const dims of sessions) assert.deepEqual(dims, { width: 1920, height: 1080, isClientResize: false });
    assert.equal(sessions.length, 1, "keyframe and navigation must not emit extra SESSION packets");
    for (const sample of samples) {
      assert.deepEqual(sample.session, { width: 1920, height: 1080 });
      assert.deepEqual(sample.image, { width: 1920, height: 1080 });
    }
    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.width, 2560);
    assert.equal(shot.height, 1440);
    assert.equal(shot.meta?.logicalWidth, 1920);
    assert.equal(shot.meta?.logicalHeight, 1080);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("emits one canonical SESSION per real resize and keeps live frames flowing", { skip: !hasBrowser, timeout: 45_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-resize-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<body><p id="tick"></p><script>setInterval(() => document.getElementById('tick').textContent = Date.now(), 40)</script></body>`);
    }));
    const device = await plugin.createDevice!({ name: "Resize stream", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2, headless: true });
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    const { stream, sessions, samples, frameCount } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => frameCount() >= 2), true, "expected initial frames");
    assert.deepEqual(sessions, [{ width: 1920, height: 1080, isClientResize: false }]);
    const resizeAndWait = async (width: number, height: number, expected: StreamDims, timeoutMs = 4_000) => {
      await plugin.sendInput(device.id, [{ type: "resize", width, height }]);
      const before = frameCount();
      const last = () => sessions.at(-1);
      assert.equal(
        await waitUntil(() => frameCount() >= before + 2 && last()?.width === expected.width && last()?.height === expected.height, timeoutMs),
        true,
        `expected frames after resize ${width}x${height}`,
      );
    };
    await resizeAndWait(1440, 900, { width: 1440, height: 900 });
    assert.equal(sessions.length, 2);
    assert.deepEqual(sessions[1], { width: 1440, height: 900, isClientResize: true });
    const after1440 = samples.slice(samples.findIndex((s) => s.session?.width === 1440));
    assert.ok(after1440.length >= 2);
    for (const sample of after1440) {
      assert.deepEqual(sample.session, { width: 1440, height: 900 });
      assert.deepEqual(sample.image, { width: 1440, height: 900 });
    }
    await resizeAndWait(1920, 1080, { width: 1920, height: 1080 });
    assert.equal(sessions.length, 3);
    assert.deepEqual(sessions[2], { width: 1920, height: 1080, isClientResize: true });
    // Same canonical stream dims (2560x1440@2 caps at 1920x1080): guard must not drop new frames.
    await resizeAndWait(2560, 1440, { width: 1920, height: 1080 }, 2_000);
    assert.equal(sessions.length, 4);
    assert.deepEqual(sessions[3], { width: 1920, height: 1080, isClientResize: true });
    for (const sample of samples) assert.deepEqual(sample.image, sample.session);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("keeps non-standard viewport stream canonical and screenshot clip at its fixed point", { skip: !hasBrowser, timeout: 35_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-nonstd-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<body><p id="tick"></p><script>setInterval(() => document.getElementById('tick').textContent = Date.now(), 40)</script></body>`);
    }));
    const device = await plugin.createDevice!({ name: "Non-standard stream", viewportWidth: 1366, viewportHeight: 768, deviceScaleFactor: 2, headless: true });
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    const { stream, sessions, samples } = await openCollectingStream(plugin, device.id);
    cleanup.defer(() => stream.close());
    assert.equal(await waitUntil(() => samples.length >= 4), true);
    await stream.requestKeyframe();
    assert.equal(await waitUntil(() => samples.length >= 6, 3_000), true);
    assert.deepEqual(sessions, [{ width: 1366, height: 768, isClientResize: false }]);
    for (const sample of samples) {
      assert.deepEqual(sample.session, { width: 1366, height: 768 });
      assert.deepEqual(sample.image, { width: 1366, height: 768 });
    }
    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.width, 2559);
    assert.equal(shot.height, 1439);
    assert.equal(shot.meta?.logicalWidth, 1366);
    assert.equal(shot.meta?.logicalHeight, 768);
    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("exposes generic form-control state via get_page_text and locate_elements without leaking secrets", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const { plugin } = await setupPlugin(cleanup, "asd-chrome-form-");
    const baseUrl = await listenFixture(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Form Fixture</title></head><body><form>
        <label for="fullname" style="position:fixed;left:20px;top:20px">Full name</label>
        <input id="fullname" name="fullname" type="text" value="Alpha" style="position:fixed;left:120px;top:20px;width:180px;height:30px">
        <label for="secret" style="position:fixed;left:20px;top:60px">Secret</label>
        <input id="secret" name="secret" type="password" value="hunter2" style="position:fixed;left:120px;top:60px;width:180px;height:30px">
        <input id="csrf" name="csrf" type="hidden" value="hidden-token">
        <textarea id="notes" name="notes" style="position:fixed;left:20px;top:100px;width:180px;height:40px">Line one</textarea>
        <select id="pick" name="pick" style="position:fixed;left:20px;top:150px;width:140px;height:30px">
          <option value="a">Alpha Option</option><option value="b" selected>Beta Option</option>
        </select>
        <div id="choices" style="position:fixed;left:20px;top:200px">
          <input id="choice-1" type="radio" name="choice" value="1" style="display:none"><label for="choice-1" style="display:inline-block;width:80px;height:24px">Choice One</label>
          <input id="choice-2" type="radio" name="choice" value="2" checked style="display:none"><label for="choice-2" style="display:inline-block;width:80px;height:24px">Choice Two</label>
        </div>
        <input id="agree" type="checkbox" checked style="position:fixed;left:20px;top:240px;width:20px;height:20px">
        <label for="agree" style="position:fixed;left:45px;top:240px;width:120px;height:20px">Agree</label>
        <div role="radio" aria-checked="true" aria-label="Aria Choice" style="position:fixed;left:20px;top:280px;width:100px;height:24px"></div>
        <div role="checkbox" aria-checked="false" aria-label="Aria Toggle" style="position:fixed;left:20px;top:310px;width:100px;height:24px"></div>
      </form></body></html>`);
    }));
    const device = await plugin.createDevice!({ name: "Form fixture", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    const navigation = await tool("navigate", { url: baseUrl });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    type ControlFact = { tag: string; type?: string; role?: string; id?: string; name?: string; label?: string; value?: string; checked?: boolean; selectedText?: string };
    const pageText = await tool("get_page_text");
    assert.equal(pageText.ok, true, pageText.error ?? pageText.summary);
    const controls = (pageText.data?.controls as ControlFact[] | undefined) ?? [];
    const byId = (id: string) => controls.find((c) => c.id === id);
    assert.equal(byId("fullname")?.value, "Alpha");
    assert.equal(byId("secret")?.type, "password");
    assert.equal(byId("secret")?.value, undefined);
    assert.equal(byId("csrf"), undefined);
    assert.equal(byId("notes")?.value, "Line one");
    assert.equal(byId("pick")?.value, "b");
    assert.equal(byId("pick")?.selectedText, "Beta Option");
    assert.equal(byId("choice-1")?.checked, false);
    assert.equal(byId("choice-2")?.checked, true);
    assert.equal(byId("choice-2")?.label, "Choice Two");
    assert.equal(byId("agree")?.checked, true);
    assert.ok(controls.some((c) => c.role === "radio" && c.label === "Aria Choice" && c.checked === true));
    assert.ok(controls.some((c) => c.role === "checkbox" && c.label === "Aria Toggle" && c.checked === false));
    const serializedControls = JSON.stringify(controls);
    assert.equal(serializedControls.includes("hunter2") || serializedControls.includes("hidden-token"), false);
    const inputText = await tool("get_page_text", { selector: "#fullname" });
    assert.equal((inputText.data?.controls as ControlFact[] | undefined)?.[0]?.value, "Alpha");
    const passwordText = await tool("get_page_text", { selector: "#secret" });
    assert.equal(JSON.stringify(passwordText.data).includes("hunter2"), false);
    const labelText = await tool("get_page_text", { selector: 'label[for="choice-2"]' });
    const labelControl = (labelText.data?.controls as ControlFact[] | undefined)?.[0];
    assert.deepEqual({ id: labelControl?.id, checked: labelControl?.checked }, { id: "choice-2", checked: true });
    type LocatedFact = { tag: string; text: string; checked?: boolean; selected?: boolean; value?: string };
    const locate = async (text: string) => {
      const res = await tool("locate_elements", { text });
      assert.equal(res.ok, true, res.error ?? res.summary);
      return ((res.data?.elements as LocatedFact[] | undefined) ?? []);
    };
    const choiceOne = (await locate("Choice One")).find((el) => el.tag === "label")!;
    assert.equal(choiceOne.checked, false);
    assert.equal(choiceOne.value, "1");
    const choiceTwo = (await locate("Choice Two")).find((el) => el.tag === "label")!;
    assert.equal(choiceTwo.checked, true);
    assert.equal(choiceTwo.value, "2");
    const fullnameLabel = (await locate("Full name")).find((el) => el.tag === "label")!;
    assert.equal(fullnameLabel.value, "Alpha");
    const secretLabel = (await locate("Secret")).find((el) => el.tag === "label")!;
    assert.equal(secretLabel.value, undefined);
    assert.equal(JSON.stringify(secretLabel).includes("hunter2"), false);
    const ariaChoice = (await locate("Aria Choice")).find((el) => el.text.includes("Aria Choice"))!;
    assert.equal(ariaChoice.checked, true);
    const ariaToggle = (await locate("Aria Toggle")).find((el) => el.text.includes("Aria Toggle"))!;
    assert.equal(ariaToggle.checked, false);
    await plugin.deleteDevice!(device.id);
  });
});
