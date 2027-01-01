import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
