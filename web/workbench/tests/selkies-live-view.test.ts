import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifySelkiesProbeResponse,
  getSelkiesStoragePrefix,
  initialSelkiesViewState,
  sanitizeLiveViewError,
} from "../src/components/useSelkiesLiveView.ts";

describe("useSelkiesLiveView pure helpers", () => {
  it("normalizes trailing slash when deriving Selkies localStorage prefix", () => {
    const withSlash = getSelkiesStoragePrefix("/stream/selkies/chrome-abc/", "https://host.local:19627");
    const withoutSlash = getSelkiesStoragePrefix("/stream/selkies/chrome-abc", "https://host.local:19627");
    assert.equal(withoutSlash, withSlash);
    assert.equal(withSlash, "https___host.local_19627_stream_selkies_chrome-abc_");
    assert.notEqual(
      getSelkiesStoragePrefix("/stream/selkies/chrome-1", "https://host.local:19627"),
      getSelkiesStoragePrefix("/stream/selkies/chrome-10", "https://host.local:19627"),
    );
  });

  it("maps initial meta.liveViewState conservatively", () => {
    assert.equal(initialSelkiesViewState("preparing"), "preparing");
    assert.equal(initialSelkiesViewState("unavailable"), "unavailable");
    assert.equal(initialSelkiesViewState("unauthorized"), "unauthorized");
    assert.equal(initialSelkiesViewState("ready"), "ready");
    assert.equal(initialSelkiesViewState(null), "ready");
  });

  it("classifies probe HTTP statuses without masking auth/404/unavailable errors", () => {
    assert.deepEqual(classifySelkiesProbeResponse(200), {
      nextState: "ready",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifySelkiesProbeResponse(401), {
      nextState: "unauthorized",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifySelkiesProbeResponse(404), {
      nextState: "unavailable",
      refreshDevices: true,
      retry: false,
    });
    assert.deepEqual(classifySelkiesProbeResponse(503, { preparing: true }), {
      nextState: "preparing",
      refreshDevices: false,
      retry: true,
    });
    assert.deepEqual(classifySelkiesProbeResponse(503, { preparing: false }), {
      nextState: "unavailable",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifySelkiesProbeResponse(502), {
      nextState: "unavailable",
      refreshDevices: false,
      retry: false,
    });
  });

  it("sanitizes liveViewError control chars and caps excessive length", () => {
    assert.equal(sanitizeLiveViewError("  bad\n\tmsg\u0007  "), "bad msg");
    assert.equal(sanitizeLiveViewError("   "), null);
    assert.equal(sanitizeLiveViewError(42), null);
    const long = sanitizeLiveViewError("x".repeat(300));
    assert.ok(long && long.length === 241 && long.endsWith("…"));
  });
});
