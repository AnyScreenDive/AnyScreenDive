import assert from "node:assert/strict";
import test from "node:test";
import { parseDeviceId, parsePluginId, type DeviceDTO } from "@anyscreendive/protocol";
import {
  computeDiscoveryBackoffMs,
  createInitialDiscoveryState,
  reduceDiscoveryState,
} from "../src/plugins/resilience.ts";

function makeDevice(id: string): DeviceDTO {
  return {
    id: parseDeviceId(id),
    pluginId: parsePluginId("test-plugin"),
    name: id,
    platform: "desktop",
    state: "available",
    capabilities: {
      platform: "desktop",
      codecs: ["jpeg"],
      inputs: ["mouse"],
      nativeWidth: 1280,
      nativeHeight: 720,
    },
  };
}

test("discovery breaker stays stale for 3 failures then backs off 2s->30s and resets on wake", () => {
  let state = createInitialDiscoveryState();
  state = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [makeDevice("d1")], nowMs: 0 }).nextState;
  assert.equal(state.status, "healthy");

  for (let i = 1; i <= 3; i += 1) {
    const res = reduceDiscoveryState(state, { type: "poll_failed", error: "timeout", nowMs: i * 100 });
    state = res.nextState;
    assert.equal(state.status, "stale");
    assert.equal(state.consecutiveFailures, i);
    assert.equal(state.devices[0].stale, true);
  }

  state = reduceDiscoveryState(state, { type: "poll_failed", error: "timeout", nowMs: 400 }).nextState;
  assert.equal(state.status, "backing_off");
  assert.equal(state.backoffMs, 16_000);

  assert.equal(computeDiscoveryBackoffMs(1), 2_000);
  assert.equal(computeDiscoveryBackoffMs(2), 4_000);
  assert.equal(computeDiscoveryBackoffMs(3), 8_000);
  assert.equal(computeDiscoveryBackoffMs(5), 30_000);
  assert.equal(computeDiscoveryBackoffMs(9), 30_000);

  const wake = reduceDiscoveryState(state, { type: "host_wake" });
  assert.equal(wake.nextState.status, "healthy");
  assert.equal(wake.nextState.consecutiveFailures, 0);
  assert.deepEqual(wake.effects, [{ type: "poll_now" }]);
});

test("device eviction happens ONLY after 2 consecutive successful polls omit it", () => {
  let state = createInitialDiscoveryState();
  state = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [makeDevice("d1")], nowMs: 0 }).nextState;

  // First miss => no eviction yet
  const miss1 = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [], nowMs: 1000 });
  state = miss1.nextState;
  assert.equal(miss1.effects.some((e) => e.type === "evict_device"), false);
  assert.equal(state.missingPollCounts.d1, 1);

  // Second consecutive miss => evict d1
  const miss2 = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [], nowMs: 2000 });
  assert.deepEqual(
    miss2.effects.filter((e) => e.type === "evict_device"),
    [{ type: "evict_device", deviceId: parseDeviceId("d1") }],
  );
});
