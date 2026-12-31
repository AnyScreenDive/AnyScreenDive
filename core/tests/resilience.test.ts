import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DIRTY_RECT_CODEC,
  decodeFrameHeader,
  encodeBinaryTextPacket,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
  parseDeviceId,
  parsePluginId,
  type DeviceDTO,
  type DeviceInputEvent,
} from "@anyscreendive/protocol";
import { WebSocketServer } from "ws";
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

function makeTestPaths(dir: string) {
  return {
    identity: { appName: "test", channel: "dev" as const, port: 0, dataDirOverride: dir, configDirOverride: dir, extraPluginDirs: [] },
    channel: "dev" as const,
    platform: process.platform,
    dataRoot: dir, configRoot: dir, cacheRoot: dir,
    coreLockFile: path.join(dir, "core.lock"), appControlFile: path.join(dir, "app-control.json"),
    settingsFile: path.join(dir, "settings.json"), pluginsConfigFile: path.join(dir, "plugins.json"),
    pluginsDataDir: path.join(dir, "plugins"), pluginLogsDir: path.join(dir, "logs"),
    spawnedDir: path.join(dir, "spawned"), runsDir: path.join(dir, "runs"), piAgentDir: path.join(dir, "pi"),
    piSessionsDir: path.join(dir, "sessions"), chatMediaDir: path.join(dir, "media"),
    scratchDir: path.join(dir, "scratch"), webShellProfileDir: path.join(dir, "web"),
    pluginDataDir: (id: string) => path.join(dir, "plugins", id),
    pluginLogFile: (id: string) => path.join(dir, "logs", `${id}.log`),
  };
}

test("PluginRegistry rejects conflicting dynamic registration with 409 and StreamHub cleans failed attach", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-reg-"));
  try {
    const registry = new PluginRegistry({
      paths: makeTestPaths(dir),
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
      paths: makeTestPaths(dir),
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

test("resilience suppresses unchanged snapshots, guards active devices, and caches listTools", async () => {
  const d1 = makeDevice("d1");
  let state = createInitialDiscoveryState();
  state = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [d1], nowMs: 0 }).nextState;
  const unchanged = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [d1], nowMs: 100 });
  assert.equal(unchanged.effects.some((e) => e.type === "emit_devices"), false);

  // Active device stays stale instead of evicting after 2 misses.
  const active = new Set(["d1"]);
  state = reduceDiscoveryState(unchanged.nextState, { type: "poll_succeeded", devices: [], nowMs: 200, activeDeviceIds: active }).nextState;
  const miss2 = reduceDiscoveryState(state, { type: "poll_succeeded", devices: [], nowMs: 300, activeDeviceIds: active });
  assert.equal(miss2.effects.some((e) => e.type === "evict_device"), false);
  assert.equal(miss2.nextState.devices[0]?.stale, true);

  let listToolsCalls = 0;
  let released = 0;
  const driver = createStubDriver({
    listTools: async () => {
      listToolsCalls += 1;
      return [{ toolkitId: "tk", tools: [] }];
    },
    releaseLease: async () => {
      released += 1;
    },
  });
  const resilient = withDriverResilience(driver, { toolsCacheTtlMs: 30_000, createDeviceTimeoutMs: 120_000 });
  await resilient.listTools(parseDeviceId("d1"));
  await resilient.listTools(parseDeviceId("d1"));
  assert.equal(listToolsCalls, 1);
  resilient.invalidateToolsCache(parseDeviceId("d1"));
  await resilient.listTools(parseDeviceId("d1"));
  assert.equal(listToolsCalls, 2);

  await resilient.ensureLease(parseDeviceId("d1"));
  assert.equal(resilient.getActiveLeaseCount(), 1);
  resilient.stopDiscoveryPolling();
  assert.equal(resilient.getActiveLeaseCount(), 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(released, 1);
});

test("HttpOspPluginAdapter handles NDJSON progress, non-2xx tool summary/fatal, 202 create, 404/501 fallbacks, and WS 4404", async () => {
  const seenProgress: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/devices" && req.method === "POST") {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, device: { ...makeDevice("prov-1"), state: "provisioning" } }));
      return;
    }
    if (req.url === "/devices/d1/lease" || req.url === "/devices/d1/tools") {
      res.writeHead(501, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, errorCode: "NOT_IMPLEMENTED", error: "unsupported" }));
      return;
    }
    if (req.url === "/instance-schema") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url === "/manifest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ospVersion: "1",
          pluginId: "http-ext",
          name: "HTTP Ext",
          version: "1.0.0",
          instanceConfigSchema: { type: "object", properties: { host: { type: "string" } } },
        }),
      );
      return;
    }
    if (req.url === "/devices/d1/tools/tk/stream") {
      assert.match(String(req.headers.accept), /application\/x-ndjson/);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ type: "progress", text: "step 1", percent: 50 })}\n`);
      res.end(`${JSON.stringify({ ok: true, summary: "done" })}\n`);
      return;
    }
    if (req.url === "/devices/d1/tools/tk/fail") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          summary: "device crashed",
          fatal: true,
          errorCode: "DEVICE_ERR",
          outcomeUnknown: true,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/devices/d1/stream" });
  wss.on("connection", (ws) => {
    ws.send(Buffer.from([0x10, 0x00]), { binary: true }); // short corrupt frame (dropped)
    ws.send(encodeFramePacket("jpeg", 1, new Uint8Array([0xff, 0xd8])), { binary: true });
    setTimeout(() => ws.close(4404, "gone"), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const adapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("http-ext"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${port}`,
  });

  try {
    const created = await adapter.createDevice({});
    assert.equal(created.id, "prov-1");
    assert.equal(created.state, "provisioning");
    assert.equal((await adapter.lease(parseDeviceId("d1"), { ttlSeconds: 60 })).leaseId, "noop");
    await adapter.releaseLease(parseDeviceId("d1"));
    assert.deepEqual(await adapter.listTools(parseDeviceId("d1")), []);
    assert.deepEqual(await adapter.getInstanceSchema(), { type: "object", properties: { host: { type: "string" } } });

    const okRes = await adapter.callTool(
      parseDeviceId("d1"),
      "tk",
      "stream",
      { args: {} },
      { onProgress: (ev) => seenProgress.push(ev.text) },
    );
    assert.equal(okRes.summary, "done");
    assert.deepEqual(seenProgress, ["step 1"]);

    const failRes = await adapter.callTool(parseDeviceId("d1"), "tk", "fail", { args: {} });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.summary, "device crashed");
    assert.equal(failRes.fatal, true);
    assert.equal(failRes.errorCode, "DEVICE_ERR");
    assert.equal(failRes.outcomeUnknown, true);

    const gotFrames: number[] = [];
    const closedCode = await new Promise<number | undefined>((resolve, reject) => {
      void adapter
        .openStream(parseDeviceId("d1"), {
          sendBinary: (bytes) => gotFrames.push(bytes.byteLength),
          sendJson: () => {},
          close: (code) => resolve(code),
        })
        .catch(reject);
    });
    assert.equal(closedCode, 4404);
    assert.deepEqual(gotFrames, [14]);
  } finally {
    await adapter.stop();
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  }
});

test("StreamHub enforces binary-input feature uniformly and aborts openStream if viewer leaves during attach", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-hub-gate-"));
  let binaryCalls = 0;
  let closedLate = 0;
  let resolveOpen!: () => void;
  const openGate = new Promise<void>((r) => {
    resolveOpen = r;
  });
  const inputs: DeviceInputEvent[] = [];
  const driver = createStubDriver({
    providerKind: "in-process",
    sendInput: async (_id, evs) => {
      inputs.push(...evs);
      return { ok: true };
    },
    openStream: async () => {
      await openGate;
      return {
        handleBinaryInput: () => {
          binaryCalls += 1;
        },
        close: async () => {
          closedLate += 1;
        },
      };
    },
  });
  try {
    const registry = new PluginRegistry({
      paths: makeTestPaths(dir),
      repoRoot: dir,
      logger: { info() {}, warn() {}, error() {} },
      getAllowedRemoteHosts: () => [],
    });
    await registry.mountInProcessDriver(driver);
    const hub = new DeviceStreamHub(registry);
    const sock = { bufferedAmount: 0, sendBinary() {}, sendJson() {}, close() {} };

    const attachPromise = hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), sock);
    await new Promise((r) => setTimeout(r, 15));
    // Open completes with 1 viewer -> attach succeeds; without binary-input feature, binary falls back to JSON.
    resolveOpen();
    const detach = await attachPromise;
    await hub.forwardBinaryInput(parsePluginId("stub-plugin"), parseDeviceId("d1"), encodeBinaryTextPacket("xyz"));
    assert.equal(binaryCalls, 0);
    assert.deepEqual(inputs, [{ type: "text", text: "xyz" }]);
    await detach();
    await hub.evictDevice(parsePluginId("stub-plugin"), parseDeviceId("d1"));

    // Second attach: viewer leaves while queued behind a pending openStream -> ensureUpstream closes/skips.
    let resolveGate2!: () => void;
    const gate2 = new Promise<void>((r) => {
      resolveGate2 = r;
    });
    let openedLate = 0;
    let closedLate2 = 0;
    await registry.mountInProcessDriver(
      createStubDriver({
        openStream: async () => {
          openedLate += 1;
          await gate2;
          return {
            close: async () => {
              closedLate2 += 1;
            },
          };
        },
      }),
    );
    const p1 = hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), sock);
    await new Promise((r) => setTimeout(r, 15));
    const evictP = hub.evictDevice(parsePluginId("stub-plugin"), parseDeviceId("d1"));
    resolveGate2();
    const d1 = await p1;
    await evictP;
    await d1();
    assert.equal(openedLate, 1);
    assert.equal(closedLate2, 1);
    await registry.stopAll();
    assert.equal(closedLate, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("StreamHub routes binary-input fallback to POST /devices/:id/input for external HTTP plugins", async () => {
  const httpInputs: unknown[] = [];
  const wsMessages: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/manifest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ospVersion: "1",
          pluginId: "http-no-bin",
          name: "HTTP No Binary",
          version: "1.0.0",
          features: [],
        }),
      );
      return;
    }
    if (req.url === "/devices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ devices: [{ ...makeDevice("d1"), pluginId: "http-no-bin" }] }));
      return;
    }
    if (req.url === "/devices/d1/input" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      httpInputs.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/devices/d1/stream" });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => wsMessages.push(data.toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-http-fb-"));
  const registry = new PluginRegistry({
    paths: makeTestPaths(dir),
    repoRoot: dir,
    logger: { info() {}, warn() {}, error() {} },
    getAllowedRemoteHosts: () => [],
  });
  const hub = new DeviceStreamHub(registry);
  try {
    await registry.registerDynamicPlugin({
      ospVersion: "1",
      id: "http-no-bin",
      name: "HTTP No Binary",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    const detach = await hub.attachViewer(parsePluginId("http-no-bin"), parseDeviceId("d1"), {
      bufferedAmount: 0,
      sendBinary() {},
      sendJson() {},
      close() {},
    });
    await hub.forwardBinaryInput(parsePluginId("http-no-bin"), parseDeviceId("d1"), encodeBinaryTextPacket("hello"));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(wsMessages, []);
    assert.deepEqual(httpInputs, [{ events: [{ type: "text", text: "hello" }] }]);
    await detach();
    await hub.dispose();
    await registry.stopAll();
  } finally {
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
    await rm(dir, { recursive: true, force: true });
  }
});

test("openStream cancels startup timer on resolve, detaches post-open abort, and closes 1001 on pre-open abort", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: "/devices/d1/stream" });
  wss.on("connection", (ws) => {
    ws.send(encodeFramePacket("jpeg", 1, new Uint8Array([0xff, 0xd8])), { binary: true });
    const later = setTimeout(() => {
      if (ws.readyState === ws.OPEN) {
        ws.send(encodeFramePacket("jpeg", 2, new Uint8Array([0xff, 0xd9])), { binary: true });
      }
    }, 300);
    ws.once("close", () => clearTimeout(later));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const adapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("long-stream"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${port}`,
  });

  let capturedSignal: AbortSignal | undefined;
  const wrappedInner = createStubDriver({
    pluginId: parsePluginId("long-stream"),
    providerKind: "http-provider",
    openStream: (id, sink, opts) => {
      capturedSignal = opts?.signal;
      return adapter.openStream(id, sink, opts);
    },
  });
  const resilient = withDriverResilience(wrappedInner, { openStreamTimeoutMs: 120 });
  const callerAc = new AbortController();
  const gotFrames: number[] = [];
  let closedCode: number | undefined;

  try {
    const session = await resilient.openStream(
      parseDeviceId("d1"),
      {
        sendBinary: (bytes) => gotFrames.push(bytes.byteLength),
        sendJson: () => {},
        close: (code) => {
          closedCode = code;
        },
      },
      { signal: callerAc.signal },
    );
    assert.equal(capturedSignal?.aborted, false);
    // Abort caller signal after startup resolves -> detached listener must NOT kill live stream.
    callerAc.abort(new Error("late-caller-abort"));
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(capturedSignal?.aborted, false);
    assert.equal(closedCode, undefined);
    assert.deepEqual(gotFrames, [14, 14]);
    await session.close();

    // Pre-open abort closes sink with 1001.
    const preAc = new AbortController();
    let preCloseCode: number | undefined;
    preAc.abort(new Error("pre-open-abort"));
    await assert.rejects(() =>
      adapter.openStream(
        parseDeviceId("d1"),
        {
          sendBinary: () => {},
          sendJson: () => {},
          close: (code) => {
            preCloseCode = code;
          },
        },
        { signal: preAc.signal },
      ),
    );
    assert.equal(preCloseCode, 1001);
  } finally {
    await adapter.stop();
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  }
});

test("StreamHub buffers synchronous 0x80 Session, dirty-rect, and JSON emitted inside openStream", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-hub-sync-"));
  const registry = new PluginRegistry({
    paths: makeTestPaths(dir),
    repoRoot: dir,
    logger: { info() {}, warn() {}, error() {} },
    getAllowedRemoteHosts: () => [],
  });
  const hub = new DeviceStreamHub(registry);
  const v1Frames: Uint8Array[] = [];
  const v1Json: Record<string, unknown>[] = [];
  const v2Frames: Uint8Array[] = [];
  const v2Json: Record<string, unknown>[] = [];
  const failFrames: Uint8Array[] = [];

  try {
    await registry.mountInProcessDriver(
      createStubDriver({
        openStream: async (_id, sink) => {
          sink.sendBinary(encodeSessionPacket(1280, 720));
          sink.sendBinary(
            encodeDirtyRectTilePacket({
              ptsUs: 1, x: 0, y: 0, width: 1280, height: 720,
              codec: DIRTY_RECT_CODEC.JPEG, data: new Uint8Array([0xff, 0xd8]),
              isRefresh: true, isBatchEnd: true,
            }),
          );
          sink.sendJson({ type: "generation", generation: 1, currentUrl: "https://example.org" });
          return { close: async () => {} };
        },
      }),
    );

    const d1 = await hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
      bufferedAmount: 0,
      sendBinary: (b) => v1Frames.push(b),
      sendJson: (m) => v1Json.push(m),
      close() {},
    });
    assert.equal(v1Frames.length, 2);
    const hdr1 = decodeFrameHeader(v1Frames[0]);
    assert.equal(hdr1.kind, "session");
    assert.equal(hdr1.width, 1280);
    assert.equal(hdr1.height, 720);
    assert.equal(decodeFrameHeader(v1Frames[1]).kind, "dirty-rect");
    assert.deepEqual(v1Json, [{ type: "generation", generation: 1, currentUrl: "https://example.org" }]);

    // Late joiner must also receive the cached 0x80 session + dirty-rect + generation.
    const d2 = await hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
      bufferedAmount: 0,
      sendBinary: (b) => v2Frames.push(b),
      sendJson: (m) => v2Json.push(m),
      close() {},
    });
    assert.equal(v2Frames.length, 2);
    assert.equal(decodeFrameHeader(v2Frames[0]).kind, "session");
    assert.equal(decodeFrameHeader(v2Frames[1]).kind, "dirty-rect");
    assert.deepEqual(v2Json, [{ type: "generation", generation: 1, currentUrl: "https://example.org" }]);
    await d1();
    await d2();
    await hub.dispose();

    // Failed openStream must discard buffered synchronous packets instead of leaking them.
    await registry.mountInProcessDriver(
      createStubDriver({
        openStream: async (_id, sink) => {
          sink.sendBinary(encodeSessionPacket(800, 600));
          throw new Error("sync-emit-then-fail");
        },
      }),
    );
    await assert.rejects(
      () =>
        hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
          bufferedAmount: 0,
          sendBinary: (b) => failFrames.push(b),
          sendJson() {},
          close() {},
        }),
      /sync-emit-then-fail/,
    );
    assert.equal(failFrames.length, 0);
    await registry.stopAll();
  } finally {
    await hub.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("single-flight ensureLease, deleteDevice cleanup, non-timeout AbortError passthrough, and StreamHub socket isolation", async () => {
  let leaseCalls = 0;
  const driver = createStubDriver({
    lease: async () => {
      leaseCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, leaseId: "l1" };
    },
    deleteDevice: async () => {},
    sendInput: async () => {
      throw new DOMException("inner-abort", "AbortError");
    },
  });
  const resilient = withDriverResilience(driver, { defaultToolTimeoutMs: 500 });
  await Promise.all([resilient.ensureLease(parseDeviceId("d1")), resilient.ensureLease(parseDeviceId("d1"))]);
  assert.equal(leaseCalls, 1);
  assert.equal(resilient.getActiveLeaseCount(), 1);
  await resilient.deleteDevice!(parseDeviceId("d1"));
  assert.equal(resilient.getActiveLeaseCount(), 0);
  await assert.rejects(
    () => resilient.sendInput(parseDeviceId("d1"), [{ type: "text", text: "a" }]),
    (err: unknown) => !(err instanceof PluginTimeoutError),
  );
  await resilient.stop();

  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-hub-iso-"));
  const registry = new PluginRegistry({
    paths: makeTestPaths(dir),
    repoRoot: dir, logger: { info() {}, warn() {}, error() {} }, getAllowedRemoteHosts: () => [],
  });
  const hub = new DeviceStreamHub(registry);
  let goodMsgs = 0;
  let badClosed = 0;
  let overClosed = 0;
  try {
    let kfThrows = 0;
    await registry.mountInProcessDriver(
      createStubDriver({
        openStream: async () => ({
          requestKeyframe: () => {
            kfThrows += 1;
            throw new Error("sync-kf-throw");
          },
          close: async () => {},
        }),
      }),
    );
    await hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
      bufferedAmount: 0, sendBinary() {}, sendJson() { goodMsgs += 1; }, close() {},
    });
    await hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
      bufferedAmount: 0, sendBinary() {}, sendJson() { throw new Error("boom"); }, close(c) { badClosed = c ?? 0; },
    });
    await hub.attachViewer(parsePluginId("stub-plugin"), parseDeviceId("d1"), {
      bufferedAmount: 17 * 1024 * 1024, sendBinary() {}, sendJson() {}, close(c) { overClosed = c ?? 0; },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(kfThrows >= 1);
    hub.broadcastJson(parsePluginId("stub-plugin"), parseDeviceId("d1"), { type: "ping" });
    assert.equal(goodMsgs, 1);
    assert.equal(badClosed, 1011);
    assert.equal(overClosed, 1009);
    assert.equal(hub.getActiveViewerCount(parsePluginId("stub-plugin"), parseDeviceId("d1")), 1);
    await registry.stopAll();
  } finally {
    await hub.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("StreamHub clears cached lastGeneration on STREAM_RECONNECTING, upstream close, and resetChannels", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-hub-gen-"));
  const registry = new PluginRegistry({
    paths: makeTestPaths(dir),
    repoRoot: dir,
    logger: { info() {}, warn() {}, error() {} },
    getAllowedRemoteHosts: () => [],
  });
  const hub = new DeviceStreamHub(registry);
  let activeSink: { sendJson(m: Record<string, unknown>): void; close(code?: number, reason?: string): void } | null = null;
  const joinAndRead = async (pid: ReturnType<typeof parsePluginId>, did: ReturnType<typeof parseDeviceId>) => {
    const seen: Record<string, unknown>[] = [];
    const detach = await hub.attachViewer(pid, did, { bufferedAmount: 0, sendBinary() {}, sendJson: (m) => seen.push(m), close() {} });
    return { seen, detach };
  };
  try {
    await registry.mountInProcessDriver(
      createStubDriver({ openStream: async (_id, sink) => ((activeSink = sink), { close: async () => {} }) }),
    );
    const pid = parsePluginId("stub-plugin");
    const did = parseDeviceId("d1");
    const detaches: Array<() => Promise<void>> = [];
    const v1 = await joinAndRead(pid, did);
    detaches.push(v1.detach);
    activeSink!.sendJson({ type: "generation", generation: 3, currentUrl: "https://example.org/a" });
    const v2 = await joinAndRead(pid, did);
    detaches.push(v2.detach);
    assert.deepEqual(v2.seen, [{ type: "generation", generation: 3, currentUrl: "https://example.org/a" }]);

    activeSink!.sendJson({ type: "error", errorCode: "STREAM_RECONNECTING" });
    const v3 = await joinAndRead(pid, did);
    detaches.push(v3.detach);
    assert.deepEqual(v3.seen, []);

    activeSink!.sendJson({ type: "generation", generation: 4, currentUrl: "https://example.org/b" });
    await hub.resetChannels({ pluginId: "stub-plugin" });
    const v4 = await joinAndRead(pid, did);
    detaches.push(v4.detach);
    assert.deepEqual(v4.seen, []);

    activeSink!.sendJson({ type: "generation", generation: 5, currentUrl: "https://example.org/c" });
    activeSink!.close(1011, "drop");
    const v5 = await joinAndRead(pid, did);
    detaches.push(v5.detach);
    assert.deepEqual(v5.seen, []);

    for (const d of detaches) await d();
    await registry.stopAll();
  } finally {
    await hub.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
