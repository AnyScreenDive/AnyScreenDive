import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  encodeBinaryTextPacket,
  parseDeviceId,
  parsePluginId,
  type DeviceDTO,
  type DeviceInputEvent,
} from "@anyscreendive/protocol";
import { SettingsStore } from "../src/config/settings.ts";
import { DeviceStreamHub } from "../src/media/stream-hub.ts";
import { HttpOspPluginAdapter } from "../src/plugins/http-provider-adapter.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import {
  computeDiscoveryBackoffMs,
  createInitialDiscoveryState,
  reduceDiscoveryState,
  withDriverResilience,
} from "../src/plugins/resilience.ts";
import { OspHttpError, PluginTimeoutError, type DeviceDriverPort } from "../src/plugins/types.ts";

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
  assert.equal(state.devices.length, 0);

  const evictedOnBackoff = reduceDiscoveryState(
    reduceDiscoveryState(
      reduceDiscoveryState(
        reduceDiscoveryState(
          reduceDiscoveryState(createInitialDiscoveryState(), { type: "poll_succeeded", devices: [makeDevice("d9")], nowMs: 0 }).nextState,
          { type: "poll_failed", error: "e1", nowMs: 10 },
        ).nextState,
        { type: "poll_failed", error: "e2", nowMs: 20 },
      ).nextState,
      { type: "poll_failed", error: "e3", nowMs: 30 },
    ).nextState,
    { type: "poll_failed", error: "e4", nowMs: 40 },
  );
  assert.deepEqual(evictedOnBackoff.effects.filter((e) => e.type === "evict_device"), [
    { type: "evict_device", deviceId: parseDeviceId("d9") },
  ]);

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

function createStubDriver(overrides: Partial<DeviceDriverPort>): DeviceDriverPort {
  const pluginId = parsePluginId("stub-plugin");
  return {
    pluginId,
    providerKind: "in-process",
    isLoopback: true,
    getManifest: async () => ({
      ospVersion: "1",
      pluginId,
      name: "Stub",
      version: "1.0.0",
      features: [],
    }),
    listDevices: async () => [makeDevice("d1")],
    lease: async () => ({ ok: true, leaseId: "l1" }),
    releaseLease: async () => {},
    screenshot: async () => ({
      ok: true,
      mimeType: "image/jpeg",
      width: 1,
      height: 1,
      timestampMs: 0,
      dataBase64: "",
    }),
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
    ...overrides,
  };
}

test("uncooperative hung plugin times out even if it ignores AbortSignal, incl. openStream", async () => {
  const hung = createStubDriver({
    listDevices: () => new Promise(() => {}),
    openStream: () => new Promise(() => {}),
  });
  const resilient = withDriverResilience(hung, {
    listDevicesTimeoutMs: 60,
    openStreamTimeoutMs: 60,
  });

  await assert.rejects(
    () => resilient.listDevices(),
    (err: unknown) => err instanceof PluginTimeoutError && err.errorCode === "PLUGIN_TIMEOUT",
  );
  await assert.rejects(
    () =>
      resilient.openStream(parseDeviceId("d1"), {
        sendBinary() {},
        sendJson() {},
        close() {},
      }),
    (err: unknown) => err instanceof PluginTimeoutError && err.errorCode === "PLUGIN_TIMEOUT",
  );
});

test("singleflight listDevices aborts only the cancelled caller without breaking siblings", async () => {
  const driver = createStubDriver({
    listDevices: async () => {
      await new Promise((r) => setTimeout(r, 40));
      return [makeDevice("shared")];
    },
  });
  const resilient = withDriverResilience(driver, { listDevicesTimeoutMs: 500 });
  const ac = new AbortController();
  const cancelledCall = resilient.listDevices({ signal: ac.signal });
  const siblingCall = resilient.listDevices();
  ac.abort(new Error("caller-cancelled"));

  await assert.rejects(() => cancelledCall, /caller-cancelled/);
  const devices = await siblingCall;
  assert.equal(devices[0].id, "shared");
});

test("SettingsStore serializes concurrent writes, retains unknown fields, and fires onChange", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-settings-"));
  const file = path.join(dir, "settings.json");
  try {
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        llm: { default: { provider: "openai-compatible", baseUrl: "https://example.org/v1", model: "m1", statefulKvCache: false } },
        usePiHarness: true,
        allowedRemotePluginHosts: [],
        storage: { maxRuns: 200, maxBytes: 5_000_000_000, minFreeBytes: 1_000_000_000 },
        updatedAt: "2026-12-30T00:00:00Z",
        customExtensionFlag: { keep: true },
      }),
      "utf8",
    );
    const store = new SettingsStore(file);
    const seen: string[][] = [];
    const unsubscribe = store.onChange((next) => seen.push([...next.allowedRemotePluginHosts]));

    await Promise.all([
      store.patch({ usePiHarness: false }),
      store.patch({ allowedRemotePluginHosts: ["remote.example"] }),
    ]);
    unsubscribe();
    await store.patch({ usePiHarness: true });

    const reloaded = await new SettingsStore(file).load();
    assert.equal(reloaded.usePiHarness, true);
    assert.deepEqual(reloaded.allowedRemotePluginHosts, ["remote.example"]);
    assert.deepEqual(reloaded.customExtensionFlag, { keep: true });
    assert.equal(seen.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginRegistry rejects conflicting dynamic registration with 409 and StreamHub cleans failed attach", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-reg-"));
  try {
    const registry = new PluginRegistry({
      paths: {
        identity: { appName: "test", channel: "dev", port: 0, dataDirOverride: dir, configDirOverride: dir, extraPluginDirs: [] },
        channel: "dev",
        platform: process.platform,
        dataRoot: dir,
        configRoot: dir,
        cacheRoot: dir,
        coreLockFile: path.join(dir, "core.lock"),
        appControlFile: path.join(dir, "app-control.json"),
        settingsFile: path.join(dir, "settings.json"),
        pluginsConfigFile: path.join(dir, "plugins.json"),
        pluginsDataDir: path.join(dir, "plugins"),
        pluginLogsDir: path.join(dir, "logs"),
        spawnedDir: path.join(dir, "spawned"),
        runsDir: path.join(dir, "runs"),
        piAgentDir: path.join(dir, "pi"),
        piSessionsDir: path.join(dir, "sessions"),
        chatMediaDir: path.join(dir, "media"),
        webShellProfileDir: path.join(dir, "web"),
        pluginDataDir: (id) => path.join(dir, "plugins", id),
        pluginLogFile: (id) => path.join(dir, "logs", `${id}.log`),
      },
      repoRoot: dir,
      logger: { info() {}, warn() {}, error() {} },
      getAllowedRemoteHosts: () => [],
    });

    await registry.mountInProcessDriver(
      createStubDriver({
        openStream: async () => {
          throw new Error("boom");
        },
      }),
    );

    await assert.rejects(
      () =>
        registry.registerDynamicPlugin({
          ospVersion: "1",
          id: "stub-plugin",
          name: "Conflict",
          baseUrl: "http://127.0.0.1:19999",
        }),
      (err: unknown) => err instanceof OspHttpError && err.status === 409 && err.errorCode === "PLUGIN_ID_CONFLICT",
    );

    const hub = new DeviceStreamHub(registry);
    await assert.rejects(
      () =>
        hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
          bufferedAmount: 0,
          sendBinary() {},
          sendJson() {},
          close() {},
        }),
      /boom/,
    );
    assert.equal(hub.getActiveViewerCount(parsePluginId("stub-plugin"), parseDeviceId("d1")), 0);
    await registry.stopAll();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("callTool honors options.timeoutMs, leases are ref-counted, and binary text converts to JSON", async () => {
  const seenInputs: DeviceInputEvent[] = [];
  const driver = createStubDriver({
    providerKind: "http-provider",
    callTool: async (_id, _tk, _name, _req, opts) => {
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true, data: { timeoutMs: opts?.timeoutMs } };
    },
    sendInput: async (_id, events) => {
      seenInputs.push(...events);
      return { ok: true };
    },
  });
  const resilient = withDriverResilience(driver, { defaultToolTimeoutMs: 10 });
  // Without override it hits 10ms timeout; with options.timeoutMs=200 it succeeds.
  await assert.rejects(() => resilient.callTool(parseDeviceId("d1"), "tk", "t", { args: {} }));
  const ok = await resilient.callTool(parseDeviceId("d1"), "tk", "t", { args: {} }, { timeoutMs: 200 });
  assert.equal(ok.data?.timeoutMs, 200);

  await resilient.ensureLease(parseDeviceId("d1"));
  await resilient.ensureLease(parseDeviceId("d1"));
  assert.equal(resilient.getActiveLeaseCount(), 1);
  await resilient.releaseActiveLease(parseDeviceId("d1"));
  assert.equal(resilient.getActiveLeaseCount(), 1);
  await resilient.releaseActiveLease(parseDeviceId("d1"));
  assert.equal(resilient.getActiveLeaseCount(), 0);
  resilient.stopDiscoveryPolling();

  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-bin-"));
  try {
    const registry = new PluginRegistry({
      paths: {
        identity: { appName: "test", channel: "dev", port: 0, dataDirOverride: dir, configDirOverride: dir, extraPluginDirs: [] },
        channel: "dev",
        platform: process.platform,
        dataRoot: dir,
        configRoot: dir,
        cacheRoot: dir,
        coreLockFile: path.join(dir, "core.lock"),
        appControlFile: path.join(dir, "app-control.json"),
        settingsFile: path.join(dir, "settings.json"),
        pluginsConfigFile: path.join(dir, "plugins.json"),
        pluginsDataDir: path.join(dir, "plugins"),
        pluginLogsDir: path.join(dir, "logs"),
        spawnedDir: path.join(dir, "spawned"),
        runsDir: path.join(dir, "runs"),
        piAgentDir: path.join(dir, "pi"),
        piSessionsDir: path.join(dir, "sessions"),
        chatMediaDir: path.join(dir, "media"),
        webShellProfileDir: path.join(dir, "web"),
        pluginDataDir: (id) => path.join(dir, "plugins", id),
        pluginLogFile: (id) => path.join(dir, "logs", `${id}.log`),
      },
      repoRoot: dir,
      logger: { info() {}, warn() {}, error() {} },
      getAllowedRemoteHosts: () => [],
    });
    await registry.mountInProcessDriver(driver);
    const hub = new DeviceStreamHub(registry);
    await hub.forwardBinaryInput(parsePluginId("stub-plugin"), parseDeviceId("d1"), encodeBinaryTextPacket("abc"));
    assert.deepEqual(seenInputs, [{ type: "text", text: "abc" }]);
    await registry.stopAll();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HttpOspPluginAdapter.openStream rejects on WS handshake failure", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const adapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("ws-fail"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${port}`,
  });
  try {
    await assert.rejects(() =>
      adapter.openStream(parseDeviceId("missing"), {
        sendBinary() {},
        sendJson() {},
        close() {},
      }),
    );
  } finally {
    await adapter.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
