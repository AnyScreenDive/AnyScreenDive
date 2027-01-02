import assert from "node:assert/strict";
import { once } from "node:events";
import http, { createServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { resolveCorePaths, startCoreServer } from "../src/extension.ts";
import { HttpOspPluginAdapter } from "../src/plugins/http-provider-adapter.ts";
import { SpawnSupervisor } from "../src/plugins/spawn-supervisor.ts";
import { registerChromeDevToolsProxy } from "../src/server/chrome-devtools-proxy.ts";
import {
  createTaskStore,
  pruneTaskStore,
  registerChatTaskRoutes,
  toTaskSnapshot,
  type ManagedTaskRecord,
  type TaskStore,
} from "../src/server/routes-chat-tasks.ts";
import {
  applyRunRefToTaskRecord,
  collectRunRefsFromProjection,
  extractRunRefFromTaskEvent,
} from "../src/server/task-run-metadata.ts";
import { SessionController } from "../src/pi/session-controller.ts";
import { readUiProjection } from "../src/pi/session-persistence.ts";
import { runSkydiveCase } from "../src/skydive/runner.ts";
import { recordSkydiveReview } from "../src/skydive/run-review.ts";
import { makeFixturePlugin } from "./test-helpers.ts";

test("POST /api/v1/tasks (non-Pi) releases activeDeviceTurns and tasks.running if config resolution throws", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-task-p1-"));
  let failEndpoint = true;
  const app = new Hono();
  const running = new Map<string, unknown>();
  const completed = new Map<string, unknown>();
  registerChatTaskRoutes(app, {
    paths: {
      piSessionsDir: path.join(dir, "sessions"),
      runsDir: path.join(dir, "runs"),
      chatMediaDir: path.join(dir, "media"),
      splitterCacheDir: path.join(dir, "cache"),
      dataRoot: dir,
      dataDir: dir,
    } as never,
    repoRoot: dir,
    skydiveDir: dir,
    hostEnv: {},
    logger: { info() {}, warn() {}, error() {} },
    settingsStore: {
      load: () => ({
        llm: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:19999", model: "m1", apiKey: "k1" },
        skydive: {
          sharePiEndpoint: true,
          llm: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:19999", model: "m1", apiKey: "k1" },
        },
      }),
    } as never,
    getServerEndpoint: () => {
      if (failEndpoint) throw new Error("endpoint unavailable");
      return { protocol: "http", bindHost: "127.0.0.1", port: 19999, token: "t" };
    },
    pluginRegistry: {
      getPlugin: () => ({
        getDiscoveryState: () => ({ phase: "ready" }),
        listDevices: async () => [{ id: parseDeviceId("dev-1"), platform: "web", name: "Chrome", state: "online" }],
        listTools: async () => [],
      }),
      listDevices: async () => [
        { pluginId: parsePluginId("chrome-cdp"), id: parseDeviceId("dev-1"), platform: "web", name: "Chrome", state: "online" },
      ],
    } as never,
    tasks: { running, completed } as never,
    sessionRegistry: {
      get: () => undefined,
      list: () => [],
      values: () => [],
      set: () => {},
      delete: () => {},
      withSessionLock: async (_id: string, fn: () => Promise<unknown>) => await fn(),
    } as never,
    wsHub: { broadcastControlEvent() {}, broadcastChatEvent() {} } as never,
    toolDispatcher: {} as never,
    skillStore: { list: async () => [] } as never,
  } as never);
  try {
    const reqInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pluginId: "chrome-cdp", deviceId: "dev-1", prompt: "run check", mode: "skydive" }),
    };
    const res1 = await app.request("http://127.0.0.1/api/v1/tasks", reqInit);
    assert.equal(res1.status, 500);
    assert.equal(running.size, 0, "tasks.running must be cleaned up after pre-try throw");

    failEndpoint = false;
    const res2 = await app.request("http://127.0.0.1/api/v1/tasks", reqInit);
    assert.notEqual(res2.status, 409, "Device must not stay permanently locked with 409 DEVICE_BUSY");
    assert.equal(running.size, 0, "tasks.running must stay empty after second failure");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chrome-devtools-proxy rejects double-encoded traversal and handles upstream failure cleanly", async () => {
  const hits: string[] = [];
  const upstream = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: "1" }]));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const app = new Hono();
  registerChromeDevToolsProxy(app, {
    resolveEndpoint: (id) => (id === "inst1" ? { cdpPort: port, activeTargetId: null, isScreencasting: false } : null),
  });
  try {
    const resTraversal = await app.request("http://127.0.0.1/devtools/chrome/inst1/%252e%252e/secret");
    assert.equal(resTraversal.status, 400, `Expected 400 for double-encoded traversal, got ${resTraversal.status}`);
    assert.equal(hits.length, 0, `Upstream should not have been hit, got ${JSON.stringify(hits)}`);

    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    const resDown = await app.request("http://127.0.0.1/devtools/chrome/inst1/json/list");
    assert.equal(resDown.status, 502, `Expected 502 when upstream is down, got ${resDown.status}`);
  } finally {
    upstream.close();
  }
});

test("HttpOspPluginAdapter.callTool rejects HTTP 3xx redirects without following them", async () => {
  let leakedHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/leaked") {
      leakedHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, summary: "leaked" }));
      return;
    }
    res.writeHead(302, { Location: "/leaked" });
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  const adapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("test-redirect"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${port}`,
    token: "secret-bearer-token",
  });
  try {
    await assert.rejects(() => adapter.callTool(parseDeviceId("d1"), "tk", "t1", { args: {} }), /redirect/i);
    assert.equal(leakedHits, 0, "callTool must not follow 3xx redirects");
  } finally {
    await adapter.stop().catch(() => {});
    srv.close();
  }
});

test("SpawnSupervisor continues restart backoff after a transient failed restart handshake", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-spawn-p1-"));
  const counterFile = path.join(dir, "count.txt");
  const scriptFile = path.join(dir, "provider.mjs");
  const manifestFile = path.join(dir, "anyscreendive-plugin.json");
  await writeFile(counterFile, "0", { encoding: "utf8", mode: 0o600 });
  await writeFile(manifestFile, "{}", { encoding: "utf8", mode: 0o600 });
  await writeFile(
    scriptFile,
    `import http from "node:http";
import fs from "node:fs";
const count = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(count), "utf8");
if (count === 2) {
  process.exit(1);
}
const srv = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ospVersion: "1",
    id: "flaky-test",
    name: "Flaky Test",
    version: "1.0.0",
    providerKind: "spawn-provider",
    capabilities: { screenStream: false, input: false, tools: false, deviceLifecycle: false, codecs: [], inputTypes: [] },
  }));
});
srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  process.stdout.write(JSON.stringify({ osp: "ready", port }) + "\\n");
  if (count === 1) {
    setTimeout(() => process.exit(1), 80);
  }
});
`,
    { encoding: "utf8", mode: 0o700 },
  );
  const supervisor = new SpawnSupervisor({
    manifest: {
      ospVersion: "1",
      id: parsePluginId("flaky-test"),
      name: "Flaky Test",
      version: "1.0.0",
      providerKind: "spawn-provider",
      runtime: "node",
      command: "provider.mjs",
      readyTimeoutMs: 2_000,
    } as never,
    pluginDir: dir,
    manifestFile,
    logFile: path.join(dir, "plugin.log"),
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    await supervisor.start();
    const deadline = Date.now() + 6_500;
    while (Date.now() < deadline) {
      const count = Number(await readFile(counterFile, "utf8"));
      if (count >= 3 && supervisor.getStatus().status === "healthy") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const finalCount = Number(await readFile(counterFile, "utf8"));
    assert.ok(
      finalCount >= 3,
      `Expected 3rd restart attempt to succeed, got count=${finalCount}, phase=${supervisor.getStatus().status}`,
    );
    assert.equal(supervisor.getStatus().status, "healthy");
  } finally {
    await supervisor.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionController serializes persistProjection via PQueue, clears pendingQuestion on interactive resolveAskUser, and accepts 'handled' from steer()", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-sess-p1-"));
  const ctrl = new SessionController({
    sessionId: "sess-p1-test",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    cwd: dir,
    sessionDir: dir,
    mediaRoot: dir,
    port: { listDevices: async () => [], listTools: async () => [] } as never,
    toolDispatcher: {} as never,
    llmConfig: {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:19999",
      model: "test-model",
      apiKey: "test-key",
      statefulKvCache: false,
    },
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: dir,
      ospBaseUrl: "http://127.0.0.1:19999",
      llm: { baseUrl: "http://127.0.0.1:19999", model: "test-model" },
    }),
  });
  try {
    const askState = ctrl as unknown as {
      askUserState: { dispatch(a: unknown): void; getPendingQuestion(): unknown };
      pendingAskUserResolvers: Map<string, (v: unknown) => void>;
      persistQueue: { onIdle(): Promise<void> };
    };
    askState.askUserState.dispatch({
      type: "request",
      sessionId: "sess-p1-test",
      request: { requestId: "req-1", kind: "text", title: "Confirm", message: "Proceed?" },
    });
    let resolvedPayload: unknown = null;
    askState.pendingAskUserResolvers.set("req-1", (v) => {
      resolvedPayload = v;
    });
    const ok = ctrl.resolveAskUser({ requestId: "req-1", answer: "yes" });
    assert.equal(ok, true);
    assert.ok(resolvedPayload);
    await askState.persistQueue.onIdle();
    const proj = await readUiProjection(dir, "sess-p1-test");
    assert.equal(
      proj?.pendingQuestion ?? null,
      null,
      "pendingQuestion must be null in persisted .ui.json after interactive resolveAskUser",
    );

    const internal = ctrl as unknown as {
      session: { isStreaming: boolean; steer(text: string): Promise<"queued" | "handled"> };
      activeAbort: AbortController;
      accumulator: { activeTurnId: string | null };
    };
    internal.session = { isStreaming: true, steer: async () => "handled" };
    internal.activeAbort = new AbortController();
    internal.accumulator.activeTurnId = "turn-1";
    const steered = await ctrl.steer("adjust plan");
    assert.equal(steered, true, "steer() must treat 'handled' as success");
  } finally {
    await ctrl.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runSkydiveCase rejects invalid traversal runId and terminates subprocess if childRegistry.register throws", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-runner-p1-"));
  const runsDir = path.join(dir, "runs");
  await mkdir(runsDir, { recursive: true });
  try {
    await assert.rejects(
      () =>
        runSkydiveCase({
          runId: "../escape",
          prompt: "test",
          runsDir,
          splitterCacheDir: path.join(dir, "cache"),
          repoRoot: dir,
          skydiveDir: dir,
          ospBaseUrl: "http://127.0.0.1:19999",
          pluginId: parsePluginId("chrome-cdp"),
          deviceId: parseDeviceId("d1"),
          platform: "web",
          llm: { baseUrl: "http://127.0.0.1:19999", model: "test" },
        }),
      /runId|invalid/i,
    );

    let spawnedPid: number | undefined;
    const sleeper = path.join(dir, "sleep.sh");
    await writeFile(sleeper, "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
    const regRes = await runSkydiveCase({
      runId: "valid-run-1",
      prompt: "test",
      runsDir,
      splitterCacheDir: path.join(dir, "cache"),
      repoRoot: dir,
      skydiveDir: dir,
      pythonPath: sleeper,
      ospBaseUrl: "http://127.0.0.1:19999",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("d1"),
      platform: "web",
      llm: { baseUrl: "http://127.0.0.1:19999", model: "test" },
      childRegistry: {
        probeStartToken: async (pid) => {
          spawnedPid = pid;
          return "tok";
        },
        register: async () => {
          throw new Error("registry boom");
        },
        unregister: async () => {},
      },
    });
    assert.equal(regRes.ok, false);
    assert.match(regRes.error ?? "", /registry boom/);
    if (spawnedPid) {
      await new Promise((r) => setTimeout(r, 150));
      let alive = false;
      try {
        process.kill(spawnedPid, 0);
        alive = true;
      } catch {}
      if (alive) {
        try {
          process.kill(spawnedPid, "SIGKILL");
        } catch {}
      }
      assert.equal(alive, false, `Spawned subprocess ${spawnedPid} should have been terminated when register() threw`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /api/v1/tasks aborts a hung Pi turn when server-side timeoutSec elapses", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-task-timeout-"));
  await using resources = new AsyncDisposableStack();
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const heldResponses = new Set<ServerResponse>();
  const model = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    res.write(": waiting\n\n");
    heldResponses.add(res);
    res.on("close", () => heldResponses.delete(res));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  resources.defer(async () => {
    for (const res of heldResponses) res.destroy();
    heldResponses.clear();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(root, "data"), config: path.join(root, "config"), cache: path.join(root, "cache") },
  });
  const handle = await startCoreServer({
    paths,
    port: 0,
    loadPlugins: false,
    writeAppControl: false,
    acquireLock: false,
    extHooks: {
      async registerPlugins(ctx) {
        await ctx.pluginRegistry.mountInProcessPlugin(makeFixturePlugin("timeout-plug", ["dev-1"]));
        await ctx.settingsStore.update((settings) => ({
          ...settings,
          llm: {
            default: {
              provider: "openai-compatible",
              baseUrl,
              model: "fixture-model",
              apiKey: "fixture-token",
              statefulKvCache: false,
            },
          },
        }));
      },
    },
  });
  resources.defer(() => handle.stop());
  const headers = { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" };
  const startedAtMs = Date.now();
  const resp = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
    method: "POST",
    headers,
    body: JSON.stringify({ pluginId: "timeout-plug", deviceId: "dev-1", prompt: "hang until timeout", timeoutSec: 0.25 }),
  });
  assert.equal(resp.status, 202);
  const created = (await resp.json()) as { taskId: string; task: { taskId: string; status: string } };
  assert.equal(created.task.taskId, created.taskId);
  assert.equal(created.task.status, "running");

  let snapshot: {
    taskId: string;
    status: string;
    outcome: string | null;
    error: string | null;
    isTerminal: boolean;
  } | null = null;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const taskResp = await fetch(`${handle.baseUrl}/api/v1/tasks/${created.taskId}`, { headers });
    assert.equal(taskResp.status, 200);
    const body = (await taskResp.json()) as {
      task: { taskId: string; status: string; outcome: string | null; error: string | null; isTerminal: boolean };
    };
    snapshot = body.task;
    if (snapshot.isTerminal) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(snapshot, "Expected task snapshot");
  assert.equal(snapshot.isTerminal, true);
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.outcome, "fail");
  assert.match(snapshot.error ?? "", /Task timed out after 0\.25s/);
  assert.ok(Date.now() - startedAtMs >= 200, "Expected timeout to wait for timeoutSec");
});

test("task snapshots backfill Pi runId/runIds from runCard events and projections", () => {
  const rec = {
    taskId: "task-1",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    sessionId: "sess-1",
    prompt: "p",
    interactionMode: "non_interactive",
    startedAt: "2026-01-01T00:00:00Z",
    abortController: new AbortController(),
    status: "running",
    outcome: null,
    hasWriteAction: false,
    pendingQuestion: null,
    assistantText: null,
    error: null,
    errorCode: null,
    reportPath: null,
    videoPath: null,
    runId: null,
    runIds: [],
    isTerminal: false,
  };
  const ref = extractRunRefFromTaskEvent({
    type: "agui",
    event: {
      type: "TOOL_CALL_RESULT",
      runCard: { runId: "run-1", runDirectoryPath: "/runs/run-1", hasVideo: true },
    },
  });
  applyRunRefToTaskRecord(rec, ref);
  const refs = collectRunRefsFromProjection({
    messages: [
      { runCard: { runId: "run-1", runDirectoryPath: "/runs/run-1", hasVideo: true } },
      { toolCalls: [{ runCard: { runId: "run-2", runDirectoryPath: "/runs/run-2", hasVideo: false } }] },
    ],
  });
  for (const runRef of refs) applyRunRefToTaskRecord(rec, runRef);
  const snap = toTaskSnapshot(rec as never);
  assert.equal(snap.runId, "run-2");
  assert.deepEqual(snap.runIds, ["run-1", "run-2"]);
  assert.equal(snap.reportPath, "/runs/run-2/report.html");
  assert.equal(snap.videoPath, null);
});

test("TaskStore bounds terminal tasks and prunes orphaned needs_input records past TTL", () => {
  const rec = (taskId: string, startedAtMs: number, patch: Partial<ManagedTaskRecord> = {}): ManagedTaskRecord => ({
    taskId,
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    sessionId: "sess-task",
    prompt: "p",
    interactionMode: "non_interactive",
    startedAt: new Date(startedAtMs).toISOString(),
    abortController: new AbortController(),
    status: "completed",
    outcome: "pass",
    hasWriteAction: false,
    pendingQuestion: null,
    assistantText: null,
    error: null,
    errorCode: null,
    reportPath: null,
    videoPath: null,
    isTerminal: true,
    ...patch,
  });
  const store = createTaskStore(2, 60_000, 50);
  store.completed.set("t1", rec("t1", 1_000, { finishedAtMs: 1_000 }));
  store.completed.set("t2", rec("t2", 2_000, { finishedAtMs: 2_000 }));
  store.completed.set("t3", rec("t3", 3_000, { finishedAtMs: 3_000 }));
  pruneTaskStore(store, 10_000);
  assert.equal(store.completed.size, 2);
  assert.equal(store.completed.has("t1"), false);
  assert.equal(store.completed.has("t3"), true);

  const overfull = {
    running: new Map(),
    completed: new Map(),
    maxTerminalTasks: 2,
    needsInputTtlMs: 50,
  } as unknown as TaskStore;
  overfull.completed.set("old", rec("old", 1_000, { finishedAtMs: 1_000 }));
  overfull.completed.set("new", rec("new", 3_000, { finishedAtMs: 3_000 }));
  overfull.completed.set("mid", rec("mid", 2_000, { finishedAtMs: 2_000 }));
  pruneTaskStore(overfull, 10_000);
  assert.deepEqual([...overfull.completed.keys()].sort(), ["mid", "new"]);

  const orphanStore = createTaskStore(10, 60_000, 50);
  orphanStore.completed.set("wait-old", rec("wait-old", 1_000, { status: "needs_input", isTerminal: false }));
  orphanStore.completed.set("wait-new", rec("wait-new", 10_000, { status: "needs_input", isTerminal: false }));
  orphanStore.running.set("run-old", rec("run-old", 1_000, { status: "needs_input", isTerminal: false }));
  pruneTaskStore(orphanStore, 10_020);
  assert.equal(orphanStore.completed.has("wait-old"), false);
  assert.equal(orphanStore.completed.has("wait-new"), true);
  assert.equal(orphanStore.running.has("run-old"), false);
});

test("recordSkydiveReview kills subprocess immediately when childRegistry.register throws", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-review-p1-"));
  const runDir = path.join(dir, "run-1");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ run_id: "run-1" }), "utf8");
  const sleeper = path.join(dir, "sleep.sh");
  await writeFile(sleeper, "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
  const t0 = Date.now();
  try {
    await assert.rejects(
      () =>
        recordSkydiveReview({
          runsDir: dir,
          repoRoot: dir,
          skydiveDir: dir,
          pythonPath: sleeper,
          input: { runId: "run-1", verdict: "pass" },
          childRegistry: {
            probeStartToken: async () => "tok",
            register: async () => {
              throw new Error("review register fail");
            },
            unregister: async () => {},
          },
        }),
      /review register fail/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2_500, `Expected quick cleanup (<2.5s), took ${elapsed}ms`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("derivePiTurnOutcome preserves terminal fail/inconclusive/retry/override_pass and createSessionFetch enforces bodyTimeout/abort", async () => {
  const { derivePiTurnOutcome, recordTurnRunCardEvent } = await import("../src/server/task-orchestration.ts");
  const { createSessionFetch } = await import("../src/llm/stream-fetch.ts");
  const cards = new Map<string, Parameters<typeof derivePiTurnOutcome>[0]["turnRunCards"] extends Iterable<infer T> ? T : never>();
  assert.deepEqual(derivePiTurnOutcome({ aborted: false, turnRunCards: cards.values() }), { status: "completed", outcome: "pass", error: null });
  recordTurnRunCardEvent(cards, { type: "agui", event: { type: "TOOL_CALL_RESULT", runCard: { runId: "r1", status: "failed", outcome: "fail", errorText: "boom", hasWriteAction: true } } });
  assert.equal(derivePiTurnOutcome({ aborted: false, turnRunCards: cards.values() }).outcome, "fail");
  recordTurnRunCardEvent(cards, { type: "agui", event: { type: "CUSTOM", name: "tool_call_progress", value: { runCard: { runId: "r2", status: "running", isTerminal: false } } } });
  assert.equal(derivePiTurnOutcome({ aborted: false, turnRunCards: cards.values() }).outcome, "fail");
  recordTurnRunCardEvent(cards, { type: "agui", event: { type: "TOOL_CALL_RESULT", runCard: { runId: "r2", status: "inconclusive", outcome: "inconclusive" } } });
  assert.deepEqual(derivePiTurnOutcome({ aborted: false, turnRunCards: cards.values() }), { status: "inconclusive", outcome: "inconclusive", error: null });
  recordTurnRunCardEvent(cards, { type: "agui", event: { type: "TOOL_CALL_RESULT", runCard: { runId: "r1", status: "passed", outcome: "pass" } } });
  assert.equal(derivePiTurnOutcome({ aborted: false, turnRunCards: cards.values() }).outcome, "pass");
  assert.equal(cards.get("r1")?.hasWriteAction, true);
  assert.equal(derivePiTurnOutcome({ aborted: true, turnRunCards: cards.values() }).status, "cancelled");

  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": keepalive\n\n");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await using sf = createSessionFetch({ bodyTimeoutMs: 120, headersTimeoutMs: 500, connectTimeoutMs: 500, env: {} });
  try {
    const resp = await sf.fetch(`http://127.0.0.1:${port}/sse`);
    await assert.rejects(() => resp.text());
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user cancel")), 40);
    await assert.rejects(() => sf.fetch(`http://127.0.0.1:${port}/sse`, { signal: ac.signal }).then((r) => r.text()));
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("TOOL_CALL_START resets assistantText, reserveDeviceTurn blocks concurrent send races, allowWriteRetry blocks before mkdir, and soft deadline spares Pi", async () => {
  const { applyTaskAssistantTextEvent } = await import("../src/server/task-orchestration.ts");
  const { readdir } = await import("node:fs/promises");
  const { createChatSessionRouting } = await import("../src/server/chat-session-routing.ts");

  // 1. Stale Turn 1 preamble reset on TOOL_CALL_START (never resurrected on turn_end).
  const textState = { assistantText: null as string | null, sawToolCall: false };
  applyTaskAssistantTextEvent(textState, { type: "TEXT_MESSAGE_CONTENT", delta: "Checking page..." });
  assert.equal(textState.assistantText, "Checking page...");
  applyTaskAssistantTextEvent(textState, { type: "agui", event: { type: "TOOL_CALL_START" } });
  assert.deepEqual(textState, { assistantText: "", sawToolCall: true });
  applyTaskAssistantTextEvent(textState, { type: "turn_end", text: "Checking page...", trailingText: "" });
  assert.equal(textState.assistantText, "");
  applyTaskAssistantTextEvent(textState, { type: "turn_end", text: "Checking page...", trailingText: "Final answer" });
  assert.equal(textState.assistantText, "Final answer");

  // 2. Synchronous reserveDeviceTurn rejects concurrent cross-session turn before first await.
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-v10-locks-"));
  try {
    const routing = createChatSessionRouting({
      paths: { dataRoot: dir, piSessionsDir: dir, runsDir: dir, chatMediaDir: dir } as never,
      sessionRegistry: { list: () => [] } as never,
    } as never);
    const releaseA = routing.reserveDeviceTurn(parsePluginId("chrome-cdp"), parseDeviceId("d1"), "sess-a");
    assert.throws(() => routing.reserveDeviceTurn(parsePluginId("chrome-cdp"), parseDeviceId("d1"), "sess-b"), (err: unknown) => (err as { errorCode?: string })?.errorCode === "DEVICE_BUSY");
    const releaseA2 = routing.reserveDeviceTurn(parsePluginId("chrome-cdp"), parseDeviceId("d1"), "sess-a");
    releaseA2(); // Same-session idempotent reservation must not release outer turn lock.
    assert.throws(() => routing.reserveDeviceTurn(parsePluginId("chrome-cdp"), parseDeviceId("d1"), "sess-b"));
    releaseA();
    const releaseB = routing.reserveDeviceTurn(parsePluginId("chrome-cdp"), parseDeviceId("d1"), "sess-b");
    releaseB();

    // 3. allowWriteRetry refusal happens BEFORE creating run-* directory.
    const parentDir = path.join(dir, "run-write-parent");
    await mkdir(parentDir);
    await writeFile(path.join(parentDir, "summary.json"), JSON.stringify({ run_id: "run-write-parent", outcome: "fail", has_write_action: true }));
    const refused = await runSkydiveCase({
      runsDir: dir, runId: "run-orphan-check", retryOfRunId: "run-write-parent", allowWriteRetry: false,
      prompt: "Retry", platform: "web", ospBaseUrl: "http://127.0.0.1:1",
      pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("d1"),
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /allowWriteRetry/);
    assert.equal((await readdir(dir)).includes("run-orphan-check"), false);

    // 4. Independent soft deadline terminates ONLY Python subprocess, flushes summary, and never aborts Pi.
    const child = path.join(dir, "soft-child.mjs");
    await writeFile(child, [
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'const dir = path.join(process.argv[process.argv.indexOf("--runs-dir") + 1], process.argv[process.argv.indexOf("--run-id") + 1]);',
      'const flush = () => { writeFileSync(path.join(dir, "events.jsonl"), JSON.stringify({ event_type: "stage_outcome", stage_index: 1, status: "pass", audit: { verdict: "pass", ok: true } }) + "\\n"); writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ run_id: "run-soft", outcome: "pass", ok: true, passed_stages: 1, total_stages: 1, stages: [{ stage_index: 1, goal: "Check", status: "pass", audit: { verdict: "pass", ok: true } }] })); process.exit(0); };',
      'process.on("SIGTERM", flush);',
      'setInterval(() => {}, 1000);',
    ].join("\n"));
    const piAc = new AbortController();
    const softRes = await runSkydiveCase({
      runsDir: dir, runId: "run-soft", maxWallSec: 1, softDeadlineGraceMs: 100, piOrchestrated: true,
      prompt: "Slow run", platform: "web", ospBaseUrl: "http://127.0.0.1:1",
      pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("d1"),
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      signal: piAc.signal,
      resolveLaunch: (req) => ({ python: process.execPath, argv: [child, "--runs-dir", req.runsDir, "--run-id", req.runId] }),
    });
    assert.equal(piAc.signal.aborted, false);
    assert.equal(softRes.softTimedOut, true);
    assert.equal(softRes.status, "passed");
    assert.equal(softRes.stagesPassed, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
