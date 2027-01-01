import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildPageDiagnosticsPayload } from "../src/cdp-targets.ts";
import { createPlugin, discoverBrowserBuilds } from "../src/index.ts";
import {
  buildFetchPatterns,
  matchHttpMock,
  MAX_NETWORK_LOG_ENTRIES,
  NetworkResponseLog,
  normalizeMockRules,
  partitionCookiesForCdp,
  resolveMockPayload,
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
});
