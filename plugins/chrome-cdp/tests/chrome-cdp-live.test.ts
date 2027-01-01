import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { decodeFrameHeader, encodeBinaryTextPacket, OSP_FEATURES, parseGenerationId, VIDEO_FRAME_HEADER } from "@anyscreendive/protocol";
import { BrowserInstanceStore, createPlugin, discoverBrowserBuilds, OspPluginError } from "../src/index.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";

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
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-cors-"));
    cleanup.defer(() => fs.rm(dataDir, { recursive: true, force: true }));
    const forwarded: string[] = [];
    const api = http.createServer((req, res) => {
      forwarded.push(`${req.method} ${req.url}`);
      res.writeHead(404).end();
    });
    const listen = async (server: http.Server) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanup.defer(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      });
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    const apiUrl = await listen(api);
    const { resolve: reportResult, promise: reported } = Promise.withResolvers<unknown>();
    const appUrl = await listen(http.createServer(async (req, res) => {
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
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: console });
    cleanup.defer(() => plugin.stop());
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
    const preflights = await plugin.callTool(device.id, "chrome-cdp", "http_count", {
      args: { urlPattern: `${apiUrl}/sequence`, method: "OPTIONS", status: 204, mocked: true, minCount: 1 },
    });
    assert.equal(preflights.ok, true, preflights.error ?? preflights.summary);
    const diag = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    const summary = diag.data?.mockSummary as { rules: { name: string; hits: number }[] };
    assert.equal(summary.rules.find((rule) => rule.name === "sequence")?.hits, 2);
  });

  it("keeps logs across new_tab, includes activeTargetId, handles explicit OPTIONS, and clamps locate screenSize", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-audit-"));
    cleanup.defer(() => fs.rm(dataDir, { recursive: true, force: true }));
    const listen = async (server: http.Server) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanup.defer(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      });
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    const apiUrl = await listen(http.createServer((_req, res) => {
      res.writeHead(404).end();
    }));
    const { resolve: resolveCors, promise: corsResult } = Promise.withResolvers<{ status: number; text: string }>();
    const appUrl = await listen(http.createServer(async (req, res) => {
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
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: console });
    cleanup.defer(() => plugin.stop());
    const device = await plugin.createDevice!({ name: "Audit fixes", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const jsonEvents: Array<Record<string, unknown>> = [];
    const stream = await plugin.openStream(device.id, {
      sendBinary() {},
      sendJson(ev) { jsonEvents.push(ev); },
      close() {},
    });
    cleanup.defer(() => stream.close());

    // Explicit OPTIONS rule overrides synthetic 204 preflight.
    await plugin.callTool(device.id, "chrome-cdp", "set_http_mock", {
      args: {
        rules: [
          { name: "opt_explicit", match: { url: `${apiUrl}/opt`, method: "OPTIONS" }, response: {
            status: 204,
            headers: {
              "Access-Control-Allow-Origin": appUrl,
              "Access-Control-Allow-Credentials": "true",
              "Access-Control-Allow-Methods": "POST",
              "Access-Control-Allow-Headers": "X-Custom",
            },
          } },
          { name: "opt_post", match: { url: `${apiUrl}/opt`, method: "POST" }, response: { text: "explicit-ok" } },
        ],
      },
    });
    const nav1 = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: appUrl } });
    assert.equal(nav1.ok, true, nav1.summary);
    assert.deepEqual(await corsResult, { status: 200, text: "explicit-ok" });
    const diagBefore = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    const mockSummary = diagBefore.data?.mockSummary as { rules: Array<{ name: string; hits: number }> } | undefined;
    const mockRulesBefore = mockSummary?.rules ?? [];
    assert.equal(mockRulesBefore.find((r) => r.name === "opt_explicit")?.hits, 1);
    assert.equal(mockRulesBefore.find((r) => r.name === "opt_post")?.hits, 1);

    const shot = await plugin.screenshot(device.id);
    assert.equal(shot.meta?.activeTargetId, diagBefore.data?.activeTargetId);
    assert.ok(jsonEvents.some((ev) => ev.type === "generation" && ev.activeTargetId === diagBefore.data?.activeTargetId));

    // Opening a new tab through about:blank must NOT wipe session network log or mock counts.
    const countBefore = Number((await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} })).data?.count ?? 0);
    assert.ok(countBefore >= 1);
    const tab = await plugin.callTool(device.id, "chrome-cdp", "new_tab", { args: { url: `${appUrl}/locate` } });
    assert.equal(tab.ok, true, tab.summary);
    assert.ok(jsonEvents.some((ev) => ev.type === "generation" && ev.activeTargetId === tab.data?.targetId));
    const countAfter = Number((await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} })).data?.count ?? 0);
    assert.ok(countAfter >= countBefore, `Expected logs preserved across new_tab (${countBefore} -> ${countAfter})`);

    // resize_viewport enforces aligned 320..3840 x 240..2160 bounds.
    const badResize = await plugin.callTool(device.id, "chrome-cdp", "resize_viewport", { args: { width: 100, height: 100 } });
    assert.equal(badResize.ok, false);

    // locate_elements computes fx/fy using explicit screenSize rather than frameWidth/frameHeight.
    const located = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", {
      args: { text: "AuditBtn" },
      screenSize: { width: 1600, height: 1200 },
    });
    assert.equal(located.ok, true);
    const elements = (located.data?.elements as Array<{ fx: number; fy: number }> | undefined) ?? [];
    const el = elements[0]!;
    assert.equal(el.fx, 900);
    assert.equal(el.fy, 640);

    // reconnect resolves live tab URL from CDP list.
    const reconnected = await plugin.callTool(device.id, "chrome-cdp", "reconnect", { args: {} });
    assert.equal(reconnected.ok, true);
    assert.equal(reconnected.data?.activeTargetId, tab.data?.targetId);
    assert.equal(reconnected.data?.currentUrl, `${appUrl}/locate`);
  });

  it("streams the whole Chrome viewport from the first JPEG", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-viewport-"));
    const server = http.createServer((_, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<p id="tick"></p><script>setInterval(() => document.getElementById('tick').textContent = Date.now(), 50)</script>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: console });
    const viewport = { width: 960, height: 640 };

    try {
      const device = await plugin.createDevice!({
        name: "Viewport stream",
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        deviceScaleFactor: 1,
        headless: true,
      });
      const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `http://127.0.0.1:${port}/` } });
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
      try {
        const deadline = Date.now() + 4_000;
        while (samples.length < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(samples.length >= 5, `Expected live frames, received ${samples.length}`);
        for (const sample of samples) assert.deepEqual(sample, { session: viewport, image: viewport });
      } finally {
        await stream.close();
      }
      await plugin.deleteDevice!(device.id);
    } finally {
      await plugin.stop?.();
      server.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("runs full lifecycle, mock, cookie/header, locate_elements, screenshot, stream, and generation guard", { skip: !hasBrowser, timeout: 60_000 }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-test-"));
    const receivedHeaders: Record<string, string | undefined> = {};
    const server = http.createServer((req, res) => {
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
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const plugin = await createPlugin({
      dataDir: tmpDir,
      configDir: tmpDir,
      logger: { info() {}, warn() {}, error() {} },
    });

    try {
      const device = await plugin.createDevice!({
        name: "Integration Chrome",
        viewportWidth: 1280,
        viewportHeight: 720,
        headless: true,
      });
      assert.equal(device.deletable, true);
      assert.ok(plugin.manifest.features?.includes(OSP_FEATURES.BINARY_INPUT));
      assert.ok(plugin.manifest.features?.includes(OSP_FEATURES.LIVE_VIEW));
      assert.equal(plugin.manifest.openStreamTimeoutMs, 15_000);
      assert.ok(device.capabilities.inputs.includes("resize"));
      assert.equal(device.meta?.streamBackend, "screencast");
      assert.equal(device.capabilities.nativeWidth, 2560);
      assert.equal(device.capabilities.nativeHeight, 1440);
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
      const mockRes = await plugin.callTool(device.id, "chrome-cdp", "set_http_mock", {
        args: { rules: [{ name: "mock_api", match: { url: "/api/mock" }, response: { status: 200, json: { mocked: 42 } } }] },
      });
      assert.equal(mockRes.ok, true);

      const hdrRes = await plugin.callTool(device.id, "chrome-cdp", "set_headers", {
        args: { rules: [{ match: "/api/real", headers: { "X-Test-Header": "osp-ok" } }] },
      });
      assert.equal(hdrRes.ok, true);

      const ckRes = await plugin.callTool(device.id, "chrome-cdp", "set_cookies", {
        args: { cookies: [{ name: "session_id", value: "xyz123", url: baseUrl }] },
      });
      assert.equal(ckRes.ok, true);
      assert.equal(ckRes.data?.applied, 1);

      const navRes = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: baseUrl } });
      assert.equal(navRes.ok, true);
      assert.equal(navRes.data?.committed, true, `navigate did not commit: ${JSON.stringify(navRes.data)}`);

      // Locate Submit button and click via normalized pointer coordinates.
      const locRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "Submit" } });
      assert.equal(locRes.ok, true);
      const elements = locRes.data?.elements as Array<{ cx: number; cy: number; text: string }>;
      if (elements.length < 1) {
        const diag = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} }).catch(() => null);
        assert.fail(`Expected >= 1 'Submit' element after navigate(${baseUrl}), got 0; diagnostics=${JSON.stringify(diag?.data ?? null)}`);
      }
      assert.equal(elements[0]?.text, "Submit");
      const strongRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "PAY-42" } });
      const strongEls = strongRes.data?.elements as Array<{ tag: string; text: string }>;
      assert.equal(strongEls[0]?.tag, "strong");
      assert.equal(strongEls[0]?.text, "PAY-42");
      const h2Res = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "Summary Title" } });
      const h2Els = h2Res.data?.elements as Array<{ tag: string }>;
      assert.equal(h2Els[0]?.tag, "h2");
      const shadowRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "ShadowBtn" } });
      const shadowEls = (shadowRes.data?.elements ?? []) as Array<{ text: string }>;
      assert.equal(shadowEls[0]?.text, "ShadowBtn");
      const frameRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "FrameBtn" } });
      const frameEls = (frameRes.data?.elements ?? []) as Array<{ text: string; cx: number; cy: number }>;
      assert.equal(frameEls[0]?.text, "FrameBtn");
      assert.ok(frameEls[0]!.cx >= 310 && frameEls[0]!.cy >= 260, `Expected offset iframe coords, got ${frameEls[0]!.cx},${frameEls[0]!.cy}`);
      const inertRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "InertBtn" } });
      assert.equal(((inertRes.data?.elements ?? []) as unknown[]).length, 0);
      const hiddenRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { text: "HiddenBtn" } });
      assert.equal(((hiddenRes.data?.elements ?? []) as unknown[]).length, 0);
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
      await assert.rejects(
        () => plugin.sendInput(device.id, [{ type: "pointer", action: "down", x: 0.1, y: 0.1 }], parseGenerationId(999)),
        (err: unknown) => err instanceof OspPluginError && err.status === 409 && err.errorCode === "STALE_TARGET_GENERATION",
      );
      await assert.rejects(
        () => plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` }, expectedGeneration: parseGenerationId(999) }),
        (err: unknown) => err instanceof OspPluginError && err.status === 409 && err.errorCode === "STALE_TARGET_GENERATION",
      );
      await assert.rejects(
        () => plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` }, generation: parseGenerationId(999) }),
        (err: unknown) => err instanceof OspPluginError && err.status === 409 && err.errorCode === "STALE_TARGET_GENERATION",
      );
      assert.equal((await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: "javascript:alert(1)" } })).ok, false);
      assert.equal((await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: "file:///etc/passwd" } })).ok, false);
      // Pre-aborted openStream must close sink with 1001 and reject.
      let preAbortCode = 0;
      await assert.rejects(
        () => plugin.openStream(device.id, { sendBinary() {}, sendJson() {}, close(code) { preAbortCode = code ?? 0; } }, { signal: AbortSignal.abort() }),
      );
      assert.equal(preAbortCode, 1001);

      // Pre-aborted signal must fail without dispatching.
      const aborted = AbortSignal.abort();
      await assert.rejects(
        () => plugin.sendInput(device.id, [{ type: "text", text: "nope" }], undefined, { signal: aborted }),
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

      const mockCount = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: "/api/mock", minCount: 1 } });
      assert.equal(mockCount.ok, true);
      assert.equal(mockCount.data?.count, 1);
      const mockCountFlag = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: "/api/mock", mocked: true, minCount: 1 } });
      assert.equal(mockCountFlag.ok, true);
      assert.equal(mockCountFlag.data?.count, 1);
      const realCount = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: "/api/real", minCount: 1 } });
      assert.equal(realCount.ok, true);

      const diag = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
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
      const inpRes = await plugin.callTool(device.id, "chrome-cdp", "locate_elements", { args: { x: 130, y: 116, coordSpace: "css" } });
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
      const nav2Res = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` } });
      assert.equal(nav2Res.ok, true);
      assert.ok(jsonEvents.some((e) => e.type === "generation" && e.currentUrl === `${baseUrl}/page2`));
      const browserTool = (name: string, args: Record<string, unknown> = {}) =>
        plugin.callTool(device.id, "chrome-cdp", name, { args });
      const back = await browserTool("back");
      assert.equal(back.data?.currentUrl, `${baseUrl}/`);
      assert.equal((await browserTool("forward")).data?.currentUrl, `${baseUrl}/page2`);
      const tab = await browserTool("new_tab", { url: `${baseUrl}/frame` });
      assert.equal(tab.ok, true, tab.summary);
      const tabs = await browserTool("list_tabs");
      assert.ok(tabs.summary?.includes(`[active] ${tab.data?.targetId}`));
      const locate = await browserTool("locate_elements", { text: "FrameBtn" });
      assert.match(locate.summary ?? "", /FrameBtn.*@\(\d+,\d+\)/);
      const resized = await browserTool("resize_viewport", { width: 960, height: 640 });
      assert.equal(resized.data?.width, 960);
      const reconnected = await browserTool("reconnect");
      assert.equal(reconnected.data?.activeTargetId, tab.data?.targetId);
      assert.equal((await browserTool("close_tab", { targetId: tab.data?.targetId })).data?.currentUrl, `${baseUrl}/page2`);

      // clear_network_log resets captured HTTP entries.
      const beforeClear = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} });
      assert.ok(Number(beforeClear.data?.count ?? 0) >= 1);
      const cleared = await plugin.callTool(device.id, "chrome-cdp", "clear_network_log", { args: {} });
      assert.equal(cleared.ok, true);
      assert.equal((await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} })).data?.count, 0);

      // Re-populate via navigation, then verify about:blank auto-clears logs.
      await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/page2` } });
      assert.ok(Number((await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} })).data?.count ?? 0) >= 1);
      await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: "about:blank" } });
      assert.equal((await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: {} })).data?.count, 0);

      await stream.close();

      await plugin.releaseLease(device.id);
      await plugin.deleteDevice!(device.id);
      // Idempotent delete.
      await plugin.deleteDevice!(device.id);
      assert.equal((await plugin.listDevices()).length, 0);
    } finally {
      await plugin.stop();
      server.close();
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("auto-handles blocking JS confirm dialogs without deadlocking CDP", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-dialog-"));
    const server = http.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body style="margin:0"><button id="b" style="position:fixed;left:20px;top:20px;width:240px;height:100px" onclick="window.__dlg = window.confirm('Proceed?')">Trigger</button></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: console });
    try {
      const device = await plugin.createDevice!({
        name: "Dialog guard",
        viewportWidth: 800,
        viewportHeight: 600,
        deviceScaleFactor: 1,
        headless: true,
      });
      await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `http://127.0.0.1:${port}/` } });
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
      const entries = (logs.data?.errors as Array<{ text?: string }> | undefined) ?? [];
      assert.ok(
        entries.some((e) => (e.text ?? "").includes("[dialog:confirm] Proceed? (dismissed)")),
        `Expected dialog warning in console logs, got: ${JSON.stringify(entries)}`,
      );
      await plugin.deleteDevice!(device.id);
    } finally {
      await plugin.stop?.();
      server.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("reloads the current URL when navigate omits url and imports cookies through plugin.importCookies", { skip: !hasBrowser, timeout: 25_000 }, async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-reload-"));
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><body>${req.url}</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: console });
    try {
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
    } finally {
      await plugin.stop?.();
      server.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
