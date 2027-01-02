import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CdpDownloadManager, MAX_DOWNLOAD_RECORDS, resolveDownloadDirTarget } from "../src/cdp-downloads.ts";
import { buildPageDiagnosticsPayload } from "../src/cdp-targets.ts";
import { createPlugin, discoverBrowserBuilds } from "../src/index.ts";
import {
  buildFetchPatterns,
  matchHttpMock,
  MAX_NETWORK_LOG_ENTRIES,
  MockSequenceStepSchema,
  NetworkResponseLog,
  normalizeMockRules,
  partitionCookiesForCdp,
  resolveMockPayload,
  resolveMockStep,
  urlMatchesPattern,
  WebNetworkState,
} from "../src/web-network.ts";

describe("NetworkResponseLog", () => {
  it("caps stored entries at 2,000 by default and evicts oldest entries", () => {
    const log = new NetworkResponseLog();
    assert.equal(log.maxRecords, MAX_NETWORK_LOG_ENTRIES);
    for (let i = 0; i < 2_050; i++) {
      log.record({ url: `http://127.0.0.1/api/item/${i}`, method: "GET", status: 200, resourceType: "Fetch", mocked: i % 2 === 0, tsMs: i });
    }
    assert.equal(log.size, 2_000);
    assert.equal(log.count({ urlPattern: "/api/item/0" }), 0);
    assert.equal(log.count({ urlPattern: "/api/item/50" }), 1);
    assert.equal(log.count({ mocked: true }), 1_000);
  });

  it("filters by urlPattern, method, status, and mocked flag", () => {
    const log = new NetworkResponseLog(10);
    log.record({ url: "https://example.org/v1/users?page=1", method: "GET", status: 200, resourceType: "XHR", mocked: false, tsMs: 1 });
    log.record({ url: "https://example.org/v1/users", method: "POST", status: 201, resourceType: "Fetch", mocked: true, tsMs: 2 });
    log.record({ url: "https://example.org/v1/health", method: "GET", status: 503, resourceType: "Fetch", mocked: false, tsMs: 3 });
    assert.equal(log.count({ urlPattern: "/v1/users", method: "post" }), 1);
    assert.equal(log.count({ status: 503 }), 1);
    assert.equal(log.count({ mocked: true }), 1);
  });
});

describe("URL matching and HTTP mock selection", () => {
  it("matches exact URLs, path prefixes, and host-scoped wildcards", () => {
    assert.equal(urlMatchesPattern("https://api.example.org/v1/items?a=1", "/v1/items"), true);
    assert.equal(urlMatchesPattern("https://sub.example.org/api/x", "https://*.example.org/api/*"), true);
    assert.equal(urlMatchesPattern("https://a.b.example.org/api/x", "https://*.example.org/api/*"), true);
    assert.equal(urlMatchesPattern("https://example.org/foo", "/bar"), false);
  });

  it("prefers more specific mock rules (query > body > url length > order)", () => {
    const rules = normalizeMockRules([
      { name: "broad", match: { url: "/api/items", method: "POST" }, response: { status: 200, json: { which: "broad" }, delayMs: 0, abort: false }, minHits: 0 },
      { name: "body", match: { url: "/api/items", method: "POST", body: { mode: "dry" } }, response: { status: 200, json: { which: "body" }, delayMs: 0, abort: false }, minHits: 0 },
      { name: "query", match: { url: "/api/items", method: "POST", query: { env: "test" } }, response: { status: 201, json: { which: "query" }, delayMs: 0, abort: false }, minHits: 1 },
    ]);
    const hitBody = matchHttpMock(rules, { url: "https://example.org/api/items", method: "POST", postData: '{"mode":"dry","extra":1}' });
    assert.equal(hitBody?.name, "body");
    const hitQuery = matchHttpMock(rules, { url: "https://example.org/api/items?env=test", method: "POST", postData: '{"mode":"dry"}' });
    assert.equal(hitQuery?.name, "query");
  });

  it("resolves sequence mock payloads and clamps at the last item", () => {
    const [rule] = normalizeMockRules([
      { name: "seq", match: { url: "/poll" }, response: { status: 200, sequence: [{ step: 1 }, "done"], delayMs: 0, abort: false }, minHits: 0 },
    ]);
    assert.deepEqual(resolveMockPayload(rule!, 1), { body: '{"step":1}', contentType: "application/json; charset=utf-8" });
    assert.deepEqual(resolveMockPayload(rule!, 2), { body: "done", contentType: "text/plain; charset=utf-8" });
    assert.deepEqual(resolveMockPayload(rule!, 99), { body: "done", contentType: "text/plain; charset=utf-8" });
  });

  it("distinguishes strict sequence step envelopes from plain JSON bodies", () => {
    const [rule] = normalizeMockRules([
      {
        name: "mixed_seq",
        match: { url: "/retry" },
        response: {
          status: 200,
          headers: { "X-Base": "1", "X-Step": "base" },
          json: { fallback: true },
          delayMs: 5,
          abort: false,
          sequence: [
            { status: 503, delayMs: 25, headers: { "X-Step": "s1" }, json: { err: "busy" } },
            { abort: true, delayMs: 10 },
            { status: 201 },
            { status: 42901, message: "temp error" },
            { status: 42901 },
            { status: 200, message: "ok" },
            { text: 123 },
            {},
          ],
        },
        minHits: 0,
      },
    ]);
    assert.deepEqual(resolveMockStep(rule!, 1), {
      status: 503,
      delayMs: 25,
      abort: false,
      passthrough: false,
      headers: { "X-Base": "1", "X-Step": "s1" },
      body: '{"err":"busy"}',
      contentType: "application/json; charset=utf-8",
    });
    assert.equal(resolveMockStep(rule!, 2).abort, true);
    assert.equal(resolveMockStep(rule!, 2).delayMs, 10);
    assert.equal(resolveMockStep(rule!, 3).status, 201);
    assert.equal(resolveMockStep(rule!, 3).body, '{"fallback":true}');
    for (const [hit, expected] of [
      [4, '{"status":42901,"message":"temp error"}'],
      [5, '{"status":42901}'],
      [6, '{"status":200,"message":"ok"}'],
      [7, '{"text":123}'],
      [8, "{}"],
    ] as const) {
      const resolved = resolveMockStep(rule!, hit);
      assert.equal(resolved.status, 200);
      assert.equal(resolved.delayMs, 5);
      assert.equal(resolved.abort, false);
      assert.equal(resolved.passthrough, false);
      assert.equal(resolved.body, expected);
    }
    const [ptRule] = normalizeMockRules([{
      name: "pt_seq", match: { url: "/api/rules", method: "POST" },
      response: { status: 503, delayMs: 5, abort: true, sequence: [{ passthrough: true, delayMs: 80 }, { passthrough: true }, { passthrough: true, message: "plain" }, { passthrough: true, status: 503 }] }, minHits: 0,
    }]);
    assert.deepEqual([1, 2, 3, 4].map((h) => { const s = resolveMockStep(ptRule!, h); return [s.passthrough, s.abort, s.delayMs]; }), [[true, false, 80], [true, false, 5], [false, true, 5], [false, true, 5]]);
    for (const [input, ok] of [[{ passthrough: true }, true], [{ passthrough: true, delayMs: 2500 }, true], [{ passthrough: true, status: 503 }, false], [{ passthrough: true, abort: true }, false], [{ passthrough: true, headers: { "X-A": "1" } }, false], [{ passthrough: true, json: { ok: 1 } }, false], [{ passthrough: true, text: "x" }, false]] as const) {
      assert.equal(MockSequenceStepSchema.safeParse(input).success, ok);
    }
  });

  it("preserves full >350-char URLs internally for query matching and truncates only diagnostics", () => {
    const pad = "a".repeat(340);
    const urlA = `http://127.0.0.1/api/ledger?pad=${pad}&shop=alpha&tag=x&tag=y`;
    const urlB = `http://127.0.0.1/api/ledger?pad=${pad}&shop=beta&tag=x`;
    const state = new WebNetworkState();
    state.markMockedResponse(urlA, "GET", 1_000);
    state.recordRequestWillBeSent({ requestId: "ra", type: "Fetch", request: { url: urlA, method: "GET" } });
    state.recordResponseReceived({ requestId: "ra", type: "Fetch", response: { url: urlA, status: 200 } }, 1_010);
    state.recordRequestWillBeSent({ requestId: "rb", type: "Fetch", request: { url: urlB, method: "GET" } });
    state.recordResponseReceived({ requestId: "rb", type: "Fetch", response: { url: urlB, status: 503 } }, 1_020);
    assert.equal(state.networkLog.count({ urlPattern: "/api/ledger", query: { shop: "beta", tag: "x" } }), 1);
    assert.equal(state.networkLog.count({ urlPattern: "/api/ledger", query: { shop: "alpha", tag: "y" } }), 0);
    const diag = buildPageDiagnosticsPayload({ href: "http://127.0.0.1/", ready: "complete", len: 10, links: 1, title: "T" }, state, "http://127.0.0.1/", 1);
    const httpErrors = diag.httpErrors as Array<{ url: string }>;
    assert.ok(httpErrors[0]!.url.length <= 300);
    assert.equal(state.networkLog.query({ status: 503 })[0]?.url, urlB);
  });

  it("bounds download records, strips savedPath/url in diagnostics, and preserves external download dir", async () => {
    const extDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-ext-dl-"));
    const prev = process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR;
    process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR = extDir;
    try {
      const mgr = new CdpDownloadManager("dev/1");
      const expectedDir = path.join(path.resolve(extDir), "dev_1");
      assert.equal(await mgr.ensureDir(), expectedDir);
      assert.deepEqual(resolveDownloadDirTarget("dev/1", expectedDir), { dir: expectedDir, owned: false });
      for (let i = 0; i < MAX_DOWNLOAD_RECORDS + 4; i += 1) {
        mgr.recordWillBegin({ guid: `g-${i}`, suggestedFilename: `f-${i}.csv`, url: `http://127.0.0.1/d/${i}?tok=${"z".repeat(200)}` });
        mgr.recordProgress({ guid: `g-${i}`, state: "completed", receivedBytes: i + 10, totalBytes: i + 10 });
      }
      assert.equal(mgr.count, MAX_DOWNLOAD_RECORDS);
      const summary = mgr.getDiagnosticSummary(5);
      assert.equal(summary.length, 5);
      assert.deepEqual(Object.keys(summary[0]!).sort(), ["receivedBytes", "state", "suggestedFilename"]);
      assert.equal(summary[4]?.suggestedFilename, `f-${MAX_DOWNLOAD_RECORDS + 3}.csv`);
      assert.ok(mgr.getRecords().at(-1)?.savedPath?.startsWith(expectedDir));
      mgr.clear();
      assert.equal(mgr.count, 0);
      await mgr.cleanup();
      assert.equal((await fs.stat(extDir)).isDirectory(), true);
    } finally {
      if (prev === undefined) delete process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR;
      else process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR = prev;
      await fs.rm(extDir, { recursive: true, force: true });
    }
  });

  it("probes mock preflights by URL, method, and query without recording a sequence hit", () => {
    const state = new WebNetworkState();
    const url = "https://example.org/sequence?fixture=1";
    state.setMocks(normalizeMockRules([{
      name: "sequence",
      match: { url: "/sequence", method: "POST", query: { fixture: "1" } },
      response: { status: 200, sequence: ["first", "second"], delayMs: 0, abort: false },
      minHits: 1,
    }, {
      match: { url: "/body-specific", method: "POST", body: { fixture: true } },
      response: { status: 200, delayMs: 0, abort: false },
      minHits: 0,
    }]));
    assert.equal(state.matchesMockPreflight(url, "POST"), true);
    assert.equal(state.matchesMockPreflight(url, "DELETE"), false);
    assert.equal(state.matchesMockPreflight("https://example.org/sequence?fixture=0", "POST"), false);
    assert.equal(state.matchesMockPreflight("https://example.org/body-specific", "POST"), false);
    assert.equal(state.getMockSummary().totalHits, 0);
    assert.equal(state.matchMockAndRecord(url, "POST")?.hitIndex, 1);
  });

  it("deduplicates Fetch.enable patterns and merges scoped headers case-insensitively", () => {
    const rules = normalizeMockRules([
      { name: "m1", match: { url: "/api/v1" }, response: { status: 200, delayMs: 0, abort: false }, minHits: 0 },
    ]);
    const patterns = buildFetchPatterns(rules, [{ matchPatterns: ["/api/v1"], headers: { "X-Env": "1" } }], false);
    assert.deepEqual(patterns, [{ urlPattern: "*/api/v1*", requestStage: "Request" }]);

    const state = new WebNetworkState();
    state.setHeaders({ "X-Global": "on" }, [{ matchPatterns: ["/api/"], headers: { "x-global": "override", "X-Scope": "api" } }]);
    const merged = state.computeMergedHeaders("https://example.org/api/data", { Accept: "application/json" });
    assert.deepEqual(merged, [
      { name: "Accept", value: "application/json" },
      { name: "x-global", value: "override" },
      { name: "X-Scope", value: "api" },
    ]);
  });
});

describe("partitionCookiesForCdp", () => {
  it("separates valid, expired, and invalid cookies and strips SameSite=None without secure", () => {
    const res = partitionCookiesForCdp(
      [
        { name: "sid", value: "abc", domain: "example.org", secure: true, sameSite: "none", expires: 2_000 },
        { name: "insecure_none", value: "xyz", domain: "example.org", secure: false, sameSite: "None" },
        { name: "old", value: "1", domain: "example.org", expires: 500 },
        { name: "no_scope", value: "2" },
      ],
      { nowSec: 1_000 },
    );
    assert.equal(res.valid.length, 2);
    assert.equal(res.valid[0]?.sameSite, "None");
    assert.equal(res.valid[1]?.sameSite, undefined);
    assert.deepEqual(res.expired.map((c) => c.name), ["old"]);
    assert.equal(res.invalid.length, 1);
  });

  it("deduplicates Network.responseReceived for fulfilled mocks without suppressing real requests", () => {
    const state = new WebNetworkState();
    state.markMockedResponse("http://127.0.0.1/api/mock", "GET", 1_000);
    state.networkLog.record({ url: "http://127.0.0.1/api/mock", method: "GET", status: 200, resourceType: "Fetch", mocked: true, tsMs: 1_000 });
    state.recordRequestWillBeSent({ requestId: "r1", type: "Fetch", request: { url: "http://127.0.0.1/api/mock", method: "GET" } });
    state.recordResponseReceived({ requestId: "r1", type: "Fetch", response: { url: "http://127.0.0.1/api/mock", status: 200 } }, 1_050);
    assert.equal(state.networkLog.count({ urlPattern: "/api/mock" }), 1);
    assert.equal(state.networkLog.count({ urlPattern: "/api/mock", mocked: true }), 1);
    assert.equal(state.networkLog.count({ urlPattern: "/api/mock", mocked: false }), 0);

    // Subsequent unmocked request to the same URL is recorded normally.
    state.recordRequestWillBeSent({ requestId: "r2", type: "Fetch", request: { url: "http://127.0.0.1/api/mock", method: "GET" } });
    state.recordResponseReceived({ requestId: "r2", type: "Fetch", response: { url: "http://127.0.0.1/api/mock", status: 200 } }, 1_100);
    assert.equal(state.networkLog.count({ urlPattern: "/api/mock" }), 2);
    assert.equal(state.networkLog.count({ urlPattern: "/api/mock", mocked: false }), 1);

    // Expired mock markers are ignored.
    state.markMockedResponse("http://127.0.0.1/api/old", "GET", 1_000);
    state.recordRequestWillBeSent({ requestId: "r3", type: "Fetch", request: { url: "http://127.0.0.1/api/old", method: "GET" } });
    state.recordResponseReceived({ requestId: "r3", type: "Fetch", response: { url: "http://127.0.0.1/api/old", status: 200 } }, 15_000);
    assert.equal(state.networkLog.count({ urlPattern: "/api/old", mocked: false }), 1);
  });

  it("reports minHits=0 mock rules without unmet expectations and preserves rule facts", () => {
    const state = new WebNetworkState();
    state.setMocks(normalizeMockRules([
      {
        name: "no_expectation",
        match: { url: "/api/optional", method: "GET", query: { env: "test" } },
        response: { status: 200, delayMs: 0, abort: false },
        minHits: 0,
      },
      {
        name: "expect_two",
        match: { url: "/api/required", method: "POST" },
        response: { status: 503, delayMs: 25, abort: false },
        minHits: 2,
      },
    ]));
    const initial = state.getMockSummary();
    assert.equal(initial.totalRules, 2);
    assert.equal(initial.totalHits, 0);
    assert.equal(initial.fetchEnabled, true);
    const optional = initial.rules.find((r) => r.name === "no_expectation");
    assert.equal(optional?.hits, 0);
    assert.equal(optional?.minHits, 0);
    assert.equal(optional?.satisfied, true);
    assert.equal(optional?.expectationMet, null);
    assert.deepEqual(optional?.match, { url: "/api/optional", method: "GET", query: { env: "test" } });
    assert.deepEqual(optional?.response, { status: 200, delayMs: 0, abort: false });
    const required = initial.rules.find((r) => r.name === "expect_two");
    assert.equal(required?.satisfied, false);
    assert.equal(required?.expectationMet, false);

    state.matchMockAndRecord("https://example.org/api/required", "POST");
    const partial = state.getMockSummary();
    assert.equal(partial.totalHits, 1);
    assert.equal(partial.rules.find((r) => r.name === "expect_two")?.satisfied, false);
    assert.equal(partial.rules.find((r) => r.name === "expect_two")?.expectationMet, false);
    assert.equal(partial.rules.find((r) => r.name === "no_expectation")?.satisfied, true);

    state.matchMockAndRecord("https://example.org/api/required", "POST");
    const met = state.getMockSummary();
    assert.equal(met.totalHits, 2);
    assert.equal(met.rules.find((r) => r.name === "expect_two")?.satisfied, true);
    assert.equal(met.rules.find((r) => r.name === "expect_two")?.expectationMet, true);
    assert.equal(met.rules.find((r) => r.name === "no_expectation")?.expectationMet, null);
  });

  it("keeps console warnings separate from console errors in state and page diagnostics", () => {
    const state = new WebNetworkState();
    state.recordConsoleApi({ type: "warning", args: [{ value: "moment deprecation" }] }, 10);
    state.recordConsoleApi({ type: "error", args: [{ value: "boom" }] }, 20);
    state.recordConsoleApi({ type: "assert", args: [{ value: "assert failed" }] }, 30);
    state.recordException({ exceptionDetails: { text: "ReferenceError" } }, 40);

    assert.deepEqual(state.consoleWarnings.map((e) => e.level), ["warning"]);
    assert.deepEqual(state.consoleErrors.map((e) => e.level), ["error", "assert", "exception"]);
    const diag = buildPageDiagnosticsPayload(
      { href: "https://example.org/", ready: "complete", len: 100, links: 1, title: "Test" },
      state,
      "https://example.org/",
      1,
    );
    assert.equal(diag.consoleErrorsCount, 3);
    assert.equal(diag.consoleWarningsCount, 1);
    assert.equal((diag.consoleWarnings as Array<{ text: string }>)[0]?.text, "moment deprecation");
    assert.equal((diag.consoleErrors as Array<{ text: string }>).some((e) => e.text === "moment deprecation"), false);

    state.clearAll();
    assert.equal(state.consoleErrors.length, 0);
    assert.equal(state.consoleWarnings.length, 0);
  });

  it("clears network log, console errors, failed requests, and inflight tracking via clearAll()", () => {
    const state = new WebNetworkState();
    state.recordRequestWillBeSent({ requestId: "r1", type: "Fetch", request: { url: "http://127.0.0.1/api/a", method: "GET" } });
    state.recordResponseReceived({ requestId: "r1", type: "Fetch", response: { url: "http://127.0.0.1/api/a", status: 500 } }, 10);
    state.recordLoadingFailed({ requestId: "r1", type: "Fetch", errorText: "net::ERR_FAILED" }, 20);
    state.recordConsoleApi({ type: "error", args: [{ value: "boom" }] }, 30);
    state.recordException({ exceptionDetails: { text: "ReferenceError" } }, 40);
    state.markMockedResponse("http://127.0.0.1/api/m", "GET", 50);
    state.recordRequestWillBeSent({ requestId: "r2", type: "XHR", request: { url: "http://127.0.0.1/api/b", method: "GET" } });

    state.clearAll();
    assert.equal(state.networkLog.size, 0);
    assert.equal(state.consoleErrors.length, 0);
    assert.equal(state.uncaughtExceptions.length, 0);
    assert.equal(state.failedRequests.length, 0);
    assert.equal(state.inflight.size, 0);
    // Cleared pending mock marker must not swallow a fresh request.
    state.recordRequestWillBeSent({ requestId: "r3", type: "Fetch", request: { url: "http://127.0.0.1/api/m", method: "GET" } });
    state.recordResponseReceived({ requestId: "r3", type: "Fetch", response: { url: "http://127.0.0.1/api/m", status: 200 } }, 60);
    assert.equal(state.networkLog.size, 1);
  });
});

describe("chrome-cdp startup ordering", async () => {
  const hasBrowser = (await discoverBrowserBuilds()).length > 0;
  const setupPlugin = async (cleanup: AsyncDisposableStack, prefix: string) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanup.defer(() => fs.rm(dataDir, { recursive: true, force: true }));
    const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: { info() {}, warn() {}, error() {} } });
    cleanup.defer(() => plugin.stop());
    return plugin;
  };
  const listen = async (cleanup: AsyncDisposableStack, server: http.Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.defer(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };

  it("does not auto-navigate to persisted lastURL and installs HTTP mocks before explicit navigation", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const hits: string[] = [];
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>real</body></html>");
    }));
    const initialUrl = `${baseUrl}/should-not-auto-load`;
    const plugin = await setupPlugin(cleanup, "asd-chrome-startup-mock-");
    const device = await plugin.createDevice!({ name: "Startup race mock", initialUrl, viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    assert.equal((await plugin.listDevices())[0]?.meta?.currentUrl, initialUrl);

    const mock = await plugin.callTool(device.id, "chrome-cdp", "set_http_mock", {
      args: { rules: [{ name: "initial_mock", match: { url: "/should-not-auto-load" }, response: { status: 200, text: "mocked-initial" } }] },
    });
    assert.equal(mock.ok, true, mock.error ?? mock.summary);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(hits, [], "ensureStarted must not navigate to persisted lastURL");
    const beforeNav = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: "/should-not-auto-load" } });
    assert.equal(beforeNav.data?.count, 0);
    const diagBefore = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    assert.equal(String(diagBefore.data?.url ?? "").includes("/should-not-auto-load"), false);

    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: initialUrl } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    assert.deepEqual(hits, [], "initial document request must be fulfilled by the pre-installed mock");
    const mocked = await plugin.callTool(device.id, "chrome-cdp", "http_count", { args: { urlPattern: "/should-not-auto-load", mocked: true, minCount: 1 } });
    assert.equal(mocked.ok, true, mocked.error ?? mocked.summary);
    assert.equal(mocked.data?.count, 1);
    const diagAfter = await plugin.callTool(device.id, "chrome-cdp", "page_diagnostics", { args: {} });
    const summary = diagAfter.data?.mockSummary as {
      totalRules: number;
      totalHits: number;
      fetchEnabled: boolean;
      rules: Array<{
        name: string;
        hits: number;
        minHits: number;
        satisfied: boolean;
        expectationMet: boolean | null;
        match: { url: string; method: string };
        response: { status: number };
      }>;
    };
    assert.equal(summary.totalRules, 1);
    assert.equal(summary.totalHits, 1);
    assert.equal(summary.fetchEnabled, true);
    const rule = summary.rules[0]!;
    assert.deepEqual(
      { name: rule.name, hits: rule.hits, minHits: rule.minHits, satisfied: rule.satisfied, expectationMet: rule.expectationMet, url: rule.match.url, status: rule.response.status },
      { name: "initial_mock", hits: 1, minHits: 0, satisfied: true, expectationMet: null, url: "/should-not-auto-load", status: 200 },
    );
  });

  it("installs header rules before starting the browser without implicit navigation", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const hits: string[] = [];
    let receivedHeader = "";
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/header-check") receivedHeader = String(req.headers["x-before-start"] ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>headers</body></html>");
    }));
    const initialUrl = `${baseUrl}/should-not-auto-load`;
    const plugin = await setupPlugin(cleanup, "asd-chrome-startup-headers-");
    const device = await plugin.createDevice!({ name: "Startup race headers", initialUrl, viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const headers = await plugin.callTool(device.id, "chrome-cdp", "set_headers", {
      args: { rules: [{ match: "/header-check", headers: { "X-Before-Start": "yes" } }] },
    });
    assert.equal(headers.ok, true, headers.error ?? headers.summary);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(hits, [], "set_headers must not trigger implicit navigation");
    const navigation = await plugin.callTool(device.id, "chrome-cdp", "navigate", { args: { url: `${baseUrl}/header-check` } });
    assert.ok(navigation.ok && navigation.data?.committed, navigation.error ?? navigation.summary);
    assert.equal(receivedHeader, "yes");
    assert.deepEqual(hits, ["/header-check"]);
  });

  it("hardens reload against stale urls, exposes forward history, and bounds page text controls/select options", { skip: !hasBrowser, timeout: 35_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const hits: string[] = [];
    const longLines = Array.from({ length: 400 }, (_, i) => `Row ${String(i).padStart(4, "0")}: ${"abcdefghij".repeat(4)}`).join("\n");
    const optionHtml = Array.from({ length: 30 }, (_, i) =>
      `<option value="opt-${i}"${i === 7 ? " selected" : ""}>${i === 1 ? `VeryLongOptionName${"Z".repeat(80)}` : `Option ${i}`}</option>`).join("");
    const manyInputs = Array.from({ length: 60 }, (_, i) => `<input name="field_${i}" value="v${i}">`).join("");
    const rowChecks = Array.from({ length: 20 }, (_, i) => `<input type="checkbox" name="row_ids[]" value="${i}">`).join("");
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/two") {
        res.end("<!doctype html><html><body><h1>Two</h1></body></html>");
        return;
      }
      res.end(`<!doctype html><html><head><title>Budget Fixture</title></head><body>
        <button id="save-btn" type="button"><span>Save Order</span></button>
        <label for="from-date">From</label><input id="from-date" name="from" type="text" value="5/1/2022">
        ${rowChecks}
        <label for="status">Status</label>
        <select id="status" name="status">${optionHtml}</select>
        <select id="multi" name="multi" multiple>
          <option value="m1" selected>Multi One</option><option value="m2" selected>Multi Two</option>
        </select>
        ${manyInputs}
        <pre id="long">${longLines}</pre>
      </body></html>`);
    }));
    const plugin = await setupPlugin(cleanup, "asd-chrome-v4w2-");
    const device = await plugin.createDevice!({ name: "V4W2 fixture", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    const nav = await tool("navigate", { url: `${baseUrl}/one` });
    assert.ok(nav.ok && nav.data?.committed, nav.error ?? nav.summary);

    const oneHits = () => hits.filter((h) => h === "/one").length;
    const beforeReload = oneHits();
    const reload = await tool("navigate", { url: "about:blank", reload: true });
    assert.equal(reload.ok, true, reload.error ?? reload.summary);
    assert.equal(reload.data?.url, `${baseUrl}/one`);
    assert.ok(oneHits() > beforeReload);
    const emptyReload = await tool("navigate", { url: "", reload: true });
    assert.equal(emptyReload.ok, true, emptyReload.error ?? emptyReload.summary);
    assert.equal(emptyReload.data?.url, `${baseUrl}/one`);

    const nav2 = await tool("navigate", { url: `${baseUrl}/two` });
    assert.ok(nav2.ok && nav2.data?.committed, nav2.error ?? nav2.summary);
    assert.equal((await tool("back")).data?.currentUrl, `${baseUrl}/one`);
    assert.equal((await tool("forward")).data?.currentUrl, `${baseUrl}/two`);
    assert.equal((await tool("back")).data?.currentUrl, `${baseUrl}/one`);
    await plugin.sendInput(device.id, [{ type: "system_key", key: "forward" } as never]);
    let forwardedUrl = "";
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const diag = await tool("page_diagnostics");
      forwardedUrl = String(diag.data?.url ?? "");
      if (forwardedUrl === `${baseUrl}/two`) break;
    }
    assert.equal(forwardedUrl, `${baseUrl}/two`);
    assert.equal((await tool("back")).data?.currentUrl, `${baseUrl}/one`);
    assert.equal((await tool("history_forward")).data?.currentUrl, `${baseUrl}/two`);

    const navBack = await tool("navigate", { url: `${baseUrl}/one` });
    assert.ok(navBack.ok && navBack.data?.committed, navBack.error ?? navBack.summary);
    type ControlFact = { tag: string; id?: string; value?: string; selectedText?: string; options?: Array<{ text: string; value?: string; selected?: boolean }>; optionsTruncated?: boolean };
    const page = await tool("get_page_text", { offset: 0, maxChars: 16000 });
    assert.equal(page.ok, true, page.error ?? page.summary);
    const data = page.data as { text: string; nextOffset: number; controls?: ControlFact[]; controlsTruncated?: boolean };
    assert.ok(data.text.length > 1000);
    assert.ok(JSON.stringify(data).length <= 16000, `serialized get_page_text must fit maxChars, got ${JSON.stringify(data).length}`);
    assert.ok(data.controls && data.controls.length <= 40);
    assert.equal(data.controlsTruncated, true);
    const status = data.controls?.find((c) => c.id === "status");
    assert.equal(status?.tag, "select");
    assert.equal(status?.value, "opt-7");
    assert.equal(status?.selectedText, "Option 7");
    assert.equal(status?.options?.length, 25);
    assert.equal(status?.optionsTruncated, true);
    assert.equal(status?.options?.[1]?.text.length, 60);
    assert.equal(status?.options?.[7]?.selected, true);
    const multi = data.controls?.find((c) => c.id === "multi");
    assert.equal(multi?.selectedText, "Multi One, Multi Two");
    assert.deepEqual(multi?.options?.filter((o) => o.selected).map((o) => o.text), ["Multi One", "Multi Two"]);

    const nextPage = await tool("get_page_text", { offset: data.nextOffset, maxChars: 16000 });
    assert.equal(nextPage.ok, true, nextPage.error ?? nextPage.summary);
    assert.equal((nextPage.data as { controls?: unknown }).controls, undefined);
    const forcedControls = await tool("get_page_text", { offset: data.nextOffset, maxChars: 4000, includeControls: true });
    assert.ok(Array.isArray((forcedControls.data as { controls?: unknown }).controls));
    assert.ok(JSON.stringify(forcedControls.data).length <= 4000);
    const omittedControls = await tool("get_page_text", { offset: 0, maxChars: 4000, includeControls: false });
    assert.equal((omittedControls.data as { controls?: unknown }).controls, undefined);
    assert.equal((omittedControls.data as { text: string }).text.length, 4000);

    const located = await tool("locate_elements", { tag: "select" });
    assert.equal(located.ok, true, located.error ?? located.summary);
    const elements = (located.data?.elements as Array<{ tag: string; value?: string; selectedText?: string; options?: unknown[]; optionsTruncated?: boolean }> | undefined) ?? [];
    const statusEl = elements.find((el) => el.tag === "select" && el.selectedText === "Option 7");
    assert.ok(statusEl, `Expected select with selectedText/value, got ${JSON.stringify(elements)}`);
    assert.equal(statusEl?.value, "opt-7");
    assert.equal(statusEl?.options?.length, 25);
    assert.equal(statusEl?.optionsTruncated, true);
    const saveBtn = await tool("locate_elements", { tag: "button", text: "Save Order" });
    assert.ok((saveBtn.data?.elements as Array<{ tag: string }> | undefined)?.some((el) => el.tag === "button"));
    const fromInput = await tool("locate_elements", { tag: "input", text: "From" });
    const fromEl = (fromInput.data?.elements as Array<{ text: string; value?: string; nx: number; ny: number }> | undefined)?.[0];
    assert.equal(fromEl?.value, "5/1/2022");
    assert.equal(fromEl?.text, "From");
    const densePage = await tool("get_page_text", { offset: 0, maxChars: 4000 });
    const denseData = densePage.data as { text: string; controls?: Array<{ name?: string }> };
    assert.ok(denseData.text.length >= 2000, `text starved by controls: ${denseData.text.length}`);
    assert.ok((denseData.controls?.filter((c) => c.name === "row_ids[]").length ?? 0) <= 3);
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: fromEl!.nx, y: fromEl!.ny, button: "left" },
      { type: "pointer", action: "up", x: fromEl!.nx, y: fromEl!.ny, button: "left" },
      { type: "clipboard", text: "-OK", paste: true },
    ]);
    const pasted = await tool("get_page_text", { selector: "#from-date" });
    assert.ok((pasted.data?.controls as ControlFact[] | undefined)?.[0]?.value?.includes("-OK"));
  });

  it("supports per-step sequence status/delay and long >350-char URL http_count query matching", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const pad = "p".repeat(360);
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      if (req.url?.startsWith("/api/long")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<script>
        (async () => {
          const t0 = performance.now();
          const r1 = await fetch('/api/seq');
          const dt = performance.now() - t0;
          const r2 = await fetch('/api/seq');
          const r3 = await fetch('/api/biz');
          await fetch('/api/long?pad=${pad}&shop=alpha&env=prod');
          window.__seq = {
            s1: r1.status, h1: r1.headers.get('x-step'), b1: await r1.json(), dt,
            s2: r2.status, b2: await r2.json(),
            s3: r3.status, b3: await r3.json(),
          };
        })();
      </script>`);
    }));
    const plugin = await setupPlugin(cleanup, "asd-chrome-seq-long-");
    const device = await plugin.createDevice!({ name: "Seq and long URL", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    await tool("set_http_mock", {
      rules: [
        {
          name: "seq_retry",
          match: { url: "/api/seq" },
          response: { sequence: [{ status: 503, delayMs: 120, headers: { "X-Step": "retry" }, json: { err: "busy" } }, { status: 200, json: { ok: true } }] },
        },
        { name: "biz_body", match: { url: "/api/biz" }, response: { sequence: [{ status: 42901, message: "temp error" }] } },
      ],
    });
    const nav = await tool("navigate", { url: baseUrl });
    assert.ok(nav.ok && nav.data?.committed, nav.error ?? nav.summary);
    let hit = await tool("http_count", { urlPattern: "/api/long", query: { shop: "alpha", env: "prod" }, minCount: 1 });
    for (let i = 0; i < 40 && !hit.ok; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      hit = await tool("http_count", { urlPattern: "/api/long", query: { shop: "alpha", env: "prod" }, minCount: 1 });
    }
    assert.equal(hit.data?.count, 1);
    const hitRecs = hit.data?.records as Array<{ url: string }>;
    assert.ok(hitRecs[0]!.url.length <= 200 && JSON.stringify(hit.data).length <= 4_096);
    assert.equal((await tool("http_count", { urlPattern: "/api/long", query: { shop: "beta" } })).data?.count, 0);
    assert.equal((await tool("http_count", { urlPattern: "/api/seq", status: 503 })).data?.count, 1);
    assert.equal((await tool("http_count", { urlPattern: "/api/seq", status: 200 })).data?.count, 1);
    assert.equal((await tool("http_count", { urlPattern: "/api/biz", status: 200 })).data?.count, 1);
    const dbg = plugin.getDebugEndpoint(device.id)!;
    const CDP = (await import("chrome-remote-interface")).default;
    const client = await CDP({ host: "127.0.0.1", port: dbg.cdpPort, target: dbg.activeTargetId!, local: true });
    cleanup.defer(() => client.close().catch(() => {}));
    const evalRes = await client.Runtime.evaluate({ expression: "window.__seq", returnByValue: true });
    const seq = evalRes.result.value as { s1: number; h1: string; b1: unknown; dt: number; s2: number; b2: unknown; s3: number; b3: unknown };
    assert.equal(seq.s1, 503);
    assert.equal(seq.h1, "retry");
    assert.deepEqual(seq.b1, { err: "busy" });
    assert.ok(seq.dt >= 100, `Expected step 1 delay >= 100ms, got ${seq.dt}`);
    assert.equal(seq.s2, 200);
    assert.deepEqual(seq.b2, { ok: true });
    assert.equal(seq.s3, 200);
    assert.deepEqual(seq.b3, { status: 42901, message: "temp error" });
  });

  const waitUntil = async (fn: () => boolean, timeoutMs: number): Promise<boolean> => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
  };

  it("observes controlled file downloads across tabs and cleans up owned dir on stop", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const plugin = await setupPlugin(cleanup, "asd-chrome-dl-");
    const csvPayload = "id,amount\n1,418.25\n";
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      if (req.url === "/download") {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="report.csv"' });
        res.end(csvPayload);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<a id="dl" href="/download" style="position:fixed;left:20px;top:20px;width:120px;height:40px">Export CSV</a>`);
    }));
    const device = await plugin.createDevice!({ name: "Download fixture", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    assert.ok((await tool("navigate", { url: baseUrl })).ok);
    await plugin.sendInput(device.id, [
      { type: "pointer", action: "down", x: 0.1, y: 0.06, button: "left" },
      { type: "pointer", action: "up", x: 0.1, y: 0.06, button: "left" },
    ]);
    assert.equal(await waitUntil(() => plugin.getDebugEndpoint(device.id)?.downloads?.some((d) => d.state === "completed") === true, 8_000), true);
    const dbg = plugin.getDebugEndpoint(device.id)!;
    assert.ok(dbg.downloadDir);
    if (process.platform !== "win32") assert.equal((await fs.stat(dbg.downloadDir)).mode & 0o777, 0o700);
    const dl = dbg.downloads![0]!;
    assert.equal(dl.suggestedFilename, "report.csv");
    assert.ok(dl.savedPath && (await fs.readFile(dl.savedPath, "utf8")) === csvPayload);

    const diag = await tool("page_diagnostics");
    const serialized = JSON.stringify(diag.data);
    assert.ok(serialized.length <= 4_096 && !serialized.includes("savedPath") && !serialized.includes(dbg.downloadDir));
    assert.deepEqual(diag.data?.downloads, [{ suggestedFilename: "report.csv", state: "completed", receivedBytes: Buffer.byteLength(csvPayload) }]);

    await tool("new_tab", { url: "about:blank" });
    assert.equal((await fs.stat(dbg.downloadDir)).isDirectory(), true);
    await tool("clear_network_log");
    assert.equal((await tool("page_diagnostics")).data?.downloadsCount, 0);
    await plugin.deleteDevice!(device.id);
    await assert.rejects(() => fs.stat(dbg.downloadDir));
  });

  it("extracts text and form controls recursively from same-origin iframes in get_page_text", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const plugin = await setupPlugin(cleanup, "asd-chrome-iframe-text-");
    const crossUrl = await listen(cleanup, http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end("<body>Cross Origin Secret</body>");
    }));
    const baseUrl = await listen(cleanup, http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/nested") { res.end("<body><p>Nested Leaf</p></body>"); return; }
      if (req.url === "/hidden") { res.end("<body><p>Hidden Frame</p></body>"); return; }
      if (req.url === "/sub") {
        res.end(`<body><h2>SubApp Header</h2><input id="sub-inp" value="TAX-01"><select id="sub-sel"><option value="h" selected>History</option></select><iframe src="/nested"></iframe></body>`);
        return;
      }
      res.end(`<body><p>Main Shell</p><iframe id="sub" src="/sub"></iframe><iframe src="/hidden" style="display:none"></iframe><iframe src="${crossUrl}"></iframe></body>`);
    }));
    const device = await plugin.createDevice!({ name: "Iframe text", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    assert.ok((await tool("navigate", { url: baseUrl })).ok);
    await new Promise((r) => setTimeout(r, 250));
    const page = await tool("get_page_text", { maxChars: 4_000 });
    assert.equal(page.ok, true, page.error ?? page.summary);
    const text = String(page.data?.text ?? "");
    assert.ok(text.includes("Main Shell") && text.includes("SubApp Header") && text.includes("Nested Leaf"), text);
    assert.equal(text.includes("Hidden Frame") || text.includes("Cross Origin Secret"), false);
    const controls = (page.data?.controls as Array<{ id?: string; value?: string; selectedText?: string }> | undefined) ?? [];
    assert.equal(controls.find((c) => c.id === "sub-inp")?.value, "TAX-01");
    assert.equal(controls.find((c) => c.id === "sub-sel")?.selectedText, "History");
    assert.ok(String((await tool("get_page_text", { selector: "#sub", maxChars: 4_000 })).data?.text ?? "").includes("SubApp Header"));
    await plugin.deleteDevice!(device.id);
  });

  it("forwards passthrough sequence steps to the live origin after prior mocked failures", { skip: !hasBrowser, timeout: 30_000 }, async () => {
    await using cleanup = new AsyncDisposableStack();
    const plugin = await setupPlugin(cleanup, "asd-chrome-passthrough-");
    const originHits: Array<{ hdr: string; body: string }> = [];
    const baseUrl = await listen(cleanup, http.createServer(async (req, res) => {
      if (req.url === "/api/rules" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        originHits.push({ hdr: String(req.headers["x-eval-hdr"] ?? ""), body });
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ saved: true, id: "RULE-015" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" }).end(`<script>(async()=>{const p=()=>fetch("/api/rules",{method:"POST",headers:{"content-type":"application/json"},body:'{"id":"RULE-015"}'});const r1=await p(),t0=performance.now(),r2=await p();window.__pt={s1:r1.status,b1:await r1.json(),s2:r2.status,b2:await r2.json(),dt:performance.now()-t0};})();</script>`);
    }));
    const device = await plugin.createDevice!({ name: "Passthrough", viewportWidth: 800, viewportHeight: 600, deviceScaleFactor: 1, headless: true });
    const tool = (name: string, args: Record<string, unknown> = {}) => plugin.callTool(device.id, "chrome-cdp", name, { args });
    await tool("set_headers", { headers: { "X-Eval-Hdr": "ok" }, rules: [] });
    await tool("set_http_mock", { rules: [{ name: "pt", match: { url: "/api/rules", method: "POST" }, response: { sequence: [{ status: 503, json: { error: "busy" } }, { passthrough: true, delayMs: 80 }] } }] });
    assert.ok((await tool("navigate", { url: baseUrl })).ok && (await waitUntil(() => originHits.length === 1, 5_000)));
    assert.equal((await tool("http_count", { urlPattern: "/api/rules", method: "POST", status: 503, mocked: true })).data?.count, 1);
    let hit201 = await tool("http_count", { urlPattern: "/api/rules", method: "POST", status: 201, mocked: false, minCount: 1 });
    for (let i = 0; i < 40 && !hit201.ok; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      hit201 = await tool("http_count", { urlPattern: "/api/rules", method: "POST", status: 201, mocked: false, minCount: 1 });
    }
    assert.equal(hit201.data?.count, 1);
    const dbg = plugin.getDebugEndpoint(device.id)!;
    const CDP = (await import("chrome-remote-interface")).default;
    const client = await CDP({ host: "127.0.0.1", port: dbg.cdpPort, target: dbg.activeTargetId!, local: true });
    cleanup.defer(() => client.close().catch(() => {}));
    const pt = (await client.Runtime.evaluate({
      expression: "new Promise((res,rej)=>{const end=Date.now()+4000;const poll=()=>window.__pt?res(window.__pt):Date.now()>end?rej(new Error('__pt timeout')):setTimeout(poll,25);poll();})",
      awaitPromise: true,
      returnByValue: true,
    })).result.value as { s1: number; b1: unknown; s2: number; b2: unknown; dt: number };
    assert.deepEqual({ s1: pt.s1, b1: pt.b1, s2: pt.s2, b2: pt.b2 }, { s1: 503, b1: { error: "busy" }, s2: 201, b2: { saved: true, id: "RULE-015" } });
    assert.ok(pt.dt >= 60 && originHits[0]?.hdr === "ok" && originHits[0]?.body.includes("RULE-015"));
    const mockSummary = (await tool("page_diagnostics")).data?.mockSummary as { rules?: Array<{ hits: number }> } | undefined;
    assert.equal(mockSummary?.rules?.[0]?.hits, 2);
  });
});
