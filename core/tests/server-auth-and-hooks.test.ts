import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
  CORE_ERROR_CODES,
  parseDeviceId,
  parsePluginId,
  type DeviceDTO,
} from "@anyscreendive/protocol";
import { resolveCorePaths } from "../src/config/paths.ts";
import { startCoreServer, type CoreServerHandle } from "../src/server/index.ts";
import { makeDriver, rawHttpGet } from "./test-helpers.ts";

let tmpDir = "";
let workbenchDir = "";
let handle: CoreServerHandle;

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-srv-auth-"));
  workbenchDir = path.join(tmpDir, "wb");
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") },
  });
  await mkdir(workbenchDir, { recursive: true });
  await writeFile(path.join(workbenchDir, "index.html"), "<!doctype html><title>wb</title>", "utf8");

  handle = await startCoreServer({
    port: 0,
    paths,
    loadPlugins: false,
    writeAppControl: false,
    acquireLock: false,
    staticDirs: { workbenchDir, runsDir: paths.runsDir, chatMediaDir: paths.chatMediaDir },
    extHooks: {
      registerRoutes(app, ctx) {
        assert.equal(typeof ctx.pluginRegistry.mountInProcessPlugin, "function");
        assert.equal("stopAll" in ctx.pluginRegistry, false);
        assert.equal("unregisterPlugin" in ctx.pluginRegistry, false);
        app.get("/api/v1/ext/secret", (c) => c.json({ ok: true, plugins: ctx.pluginRegistry.listPluginSummaries().length }));
        app.get("/ext/outside-api", (c) => c.json({ ok: true }));
        const extWss = new WebSocketServer({ noServer: true });
        ctx.registerWsUpgrade((req, socket, head, pathname) => {
          if (pathname !== "/ws/ext-echo") return false;
          extWss.handleUpgrade(req, socket, head, (ws) => {
            ws.on("message", (d) => ws.send(`echo:${d.toString()}`));
          });
          return true;
        });
        ctx.registerWsUpgrade(
          (req, socket, head, pathname) => {
            extWss.handleUpgrade(req, socket, head, (ws) => {
              ws.on("message", (d) => ws.send(`alias:${pathname}:${d.toString()}`));
            });
            return true;
          },
          { role: "control", aliasPaths: ["/ws/ext-alias"] },
        );
      },
    },
  });
});

after(async () => {
  await handle.stop();
  await rm(tmpDir, { recursive: true, force: true });
});

test("default-deny auth protects core and extension routes while allowlisting health/static", async () => {
  for (const allow of ["/health", "/api/v1/health", "/favicon.ico", "/"]) {
    const res = await fetch(`${handle.baseUrl}${allow}`);
    assert.equal(res.status, 200, `${allow} should be allowlisted`);
  }
  for (const denied of ["/api/v1/devices", "/api/v1/ext/secret", "/ext/outside-api"]) {
    const res = await fetch(`${handle.baseUrl}${denied}`);
    assert.equal(res.status, 401, `${denied} must require auth`);
  }

  const badHost = await rawHttpGet(handle.port, "/health", { Host: "evil.example.com" });
  assert.equal(badHost.status, 403);
  assert.equal(JSON.parse(badHost.body).errorCode, CORE_ERROR_CODES.INVALID_HOST);

  const badOrigin = await fetch(`${handle.baseUrl}/api/v1/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json()).errorCode, CORE_ERROR_CODES.FORBIDDEN_ORIGIN);

  const ticketResp = await fetch(`${handle.baseUrl}/api/v1/auth/ticket`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ redirectTo: "/" }),
  });
  assert.equal(ticketResp.status, 200);
  const { bootstrapPath } = (await ticketResp.json()) as { bootstrapPath: string };

  const boot = await fetch(`${handle.baseUrl}${bootstrapPath}`, { redirect: "manual" });
  assert.equal(boot.status, 302);
  const setCookie = boot.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookiePair = setCookie.split(";")[0]!;

  const replay = await fetch(`${handle.baseUrl}${bootstrapPath}`, { redirect: "manual" });
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).errorCode, CORE_ERROR_CODES.INVALID_TICKET);

  const authed = await fetch(`${handle.baseUrl}/ext/outside-api`, { headers: { Cookie: cookiePair } });
  assert.equal(authed.status, 200);

  const unauthWs = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/ext-echo`);
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
  });
  assert.equal(unauthWs, 401);

  const echoed = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/ext-echo`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.once("open", () => ws.send("ping"));
    ws.once("message", (d) => {
      ws.close();
      resolve(d.toString());
    });
    ws.once("error", reject);
  });
  assert.equal(echoed, "echo:ping");

  const unauthAlias = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/ext-alias`);
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
  });
  assert.equal(unauthAlias, 401);

  const aliasEchoed = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/ext-alias`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.once("open", () => ws.send("ok"));
    ws.once("message", (d) => {
      ws.close();
      resolve(d.toString());
    });
    ws.once("error", reject);
  });
  assert.equal(aliasEchoed, "alias:/ws/ext-alias:ok");

  const unknownWs = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/ext-other`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
  });
  assert.equal(unknownWs, 404);
});

test("plugins/register enforces ospVersion, rejects mode/command, restricts remote host", async () => {
  const postReg = (body: Record<string, unknown>) =>
    fetch(`${handle.baseUrl}/api/v1/plugins/register`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const withCmd = await postReg({
    ospVersion: "1",
    id: "bad-cmd",
    name: "Bad",
    baseUrl: "http://127.0.0.1:19999",
    mode: "spawn-provider",
    command: "/bin/sh",
  });
  assert.equal(withCmd.status, 400);
  assert.equal((await withCmd.json()).errorCode, CORE_ERROR_CODES.FORBIDDEN_PLUGIN_FIELD);

  const badVer = await postReg({
    ospVersion: "2",
    id: "bad-ver",
    name: "BadVer",
    baseUrl: "http://127.0.0.1:19999",
  });
  assert.equal(badVer.status, 400);
  assert.equal((await badVer.json()).errorCode, CORE_ERROR_CODES.UNSUPPORTED_OSP_VERSION);

  const remote = await postReg({
    ospVersion: "1",
    id: "remote-x",
    name: "Remote",
    baseUrl: "http://remote.example.com:19999",
  });
  assert.equal(remote.status, 403);
  assert.equal((await remote.json()).errorCode, CORE_ERROR_CODES.REMOTE_PLUGIN_HOST_NOT_ALLOWED);

  // Dynamic settings update must immediately refresh allowedRemotePluginHosts (no stale cache).
  const putSettings = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ allowedRemotePluginHosts: ["allowed-probe.invalid"] }),
  });
  assert.equal(putSettings.status, 200);
  const allowedRemote = await postReg({
    ospVersion: "1",
    id: "remote-y",
    name: "RemoteAllowed",
    baseUrl: "http://allowed-probe.invalid:19999",
  });
  // Passes SSRF allowlist (fails later trying to reach unreachable host, NOT 403 REMOTE_PLUGIN_HOST_NOT_ALLOWED).
  assert.notEqual(allowedRemote.status, 403);

  // Direct SettingsStore.patch (bypassing HTTP) must also trigger onChange allowlist refresh.
  await handle.runtime.settingsStore.patch({ allowedRemotePluginHosts: ["direct-patch.invalid"] });
  const directRemote = await postReg({
    ospVersion: "1",
    id: "remote-z",
    name: "RemoteDirect",
    baseUrl: "http://direct-patch.invalid:19999",
  });
  assert.notEqual(directRemote.status, 403);

  // Registering a loopback plugin whose /manifest omits pluginId must return 400 BAD_REQUEST (never 500 ZodError).
  const badManifestSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ospVersion: "1", name: "NoId", version: "1.0.0" }));
  });
  await new Promise<void>((resolve) => badManifestSrv.listen(0, "127.0.0.1", resolve));
  try {
    const port = (badManifestSrv.address() as { port: number }).port;
    const badManifestResp = await postReg({
      ospVersion: "1",
      id: "bad-manifest-plug",
      name: "BadManifest",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(badManifestResp.status, 400);
    assert.equal((await badManifestResp.json()).errorCode, CORE_ERROR_CODES.BAD_REQUEST);
  } finally {
    badManifestSrv.close();
  }

  // Registering over an existing non-dynamic plugin ID must return 409 PLUGIN_ID_CONFLICT.
  await handle.pluginRegistry.mountInProcessDriver(makeDriver("conflict-plug", [], 0));
  const conflict = await postReg({
    ospVersion: "1",
    id: "conflict-plug",
    name: "Hijack",
    baseUrl: "http://127.0.0.1:19999",
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).errorCode, "PLUGIN_ID_CONFLICT");
});

test("in-process plugin errors preserve status, errorCode, and generation", async () => {
  const errDriver = makeDriver("err-plug", [], 0);
  errDriver.sendInput = async () => {
    const err = Object.assign(new Error("stale gen"), {
      errorCode: CORE_ERROR_CODES.STALE_TARGET_GENERATION,
      statusCode: 409,
      generation: 7,
    });
    throw err;
  };
  await handle.pluginRegistry.mountInProcessDriver(errDriver);
  const resp = await fetch(`${handle.baseUrl}/api/v1/devices/err-plug/dev-1/input`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ events: [{ type: "text", text: "x" }], expectedGeneration: 999 }),
  });
  assert.equal(resp.status, 409);
  const payload = (await resp.json()) as { errorCode: string; generation: number };
  assert.equal(payload.errorCode, CORE_ERROR_CODES.STALE_TARGET_GENERATION);
  assert.equal(payload.generation, 7);
});

test("input and tool routes preserve structured plugin errors and diagnostic messages", async () => {
  const structuredDriver = makeDriver("structured-err-plug", [], 0);
  structuredDriver.sendInput = async () => {
    throw Object.assign(new Error("clipboard unavailable on device"), {
      errorCode: "CLIPBOARD_UNAVAILABLE",
    });
  };
  await handle.pluginRegistry.mountInProcessDriver(structuredDriver);
  const structuredResp = await fetch(`${handle.baseUrl}/api/v1/devices/structured-err-plug/dev-1/input`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ events: [{ type: "text", text: "你好" }] }),
  });
  assert.equal(structuredResp.status, 502);
  const structuredPayload = (await structuredResp.json()) as {
    ok: boolean;
    errorCode: string;
    error: string;
    message: string;
  };
  assert.equal(structuredPayload.ok, false);
  assert.equal(structuredPayload.errorCode, "CLIPBOARD_UNAVAILABLE");
  assert.equal(structuredPayload.error, "clipboard unavailable on device");
  assert.equal(structuredPayload.message, "clipboard unavailable on device");

  const rawErrDriver = makeDriver("raw-err-plug", [], 0);
  rawErrDriver.sendInput = async () => {
    throw new TypeError("Cannot read properties of undefined (reading 'serializeSetClipboardControlMessage')");
  };
  await handle.pluginRegistry.mountInProcessDriver(rawErrDriver);
  const rawResp = await fetch(`${handle.baseUrl}/api/v1/devices/raw-err-plug/dev-1/input`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ events: [{ type: "clipboard", text: "hello" }] }),
  });
  assert.equal(rawResp.status, 502);
  const rawPayload = (await rawResp.json()) as { errorCode: string; error: string; message: string };
  assert.equal(rawPayload.errorCode, CORE_ERROR_CODES.INTERNAL_ERROR);
  assert.ok(rawPayload.error.includes("serializeSetClipboardControlMessage"));
  assert.ok(rawPayload.message.includes("serializeSetClipboardControlMessage"));

  const toolErrDriver = makeDriver("tool-err-plug", [], 0);
  toolErrDriver.listTools = async () => [
    {
      toolkitId: "demo",
      tools: [
        {
          name: "do_thing",
          description: "demo tool",
          params: {},
          timeoutMs: 1_000,
          readOnly: true,
          idempotent: true,
        },
      ],
    },
  ];
  toolErrDriver.callTool = async () => {
    throw Object.assign(new Error("tool exploded"), {
      errorCode: "TOOL_EXPLODED",
      statusCode: 409,
      outcomeUnknown: true,
    });
  };
  await handle.pluginRegistry.mountInProcessDriver(toolErrDriver);
  const toolResp = await fetch(
    `${handle.baseUrl}/api/v1/devices/tool-err-plug/dev-1/tools/demo/do_thing`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ args: {} }),
    },
  );
  assert.equal(toolResp.status, 409);
  const toolPayload = (await toolResp.json()) as {
    errorCode: string;
    error: string;
    message: string;
    outcomeUnknown: boolean;
  };
  assert.equal(toolPayload.errorCode, "TOOL_EXPLODED");
  assert.equal(toolPayload.error, "tool exploded");
  assert.equal(toolPayload.message, "tool exploded");
  assert.equal(toolPayload.outcomeUnknown, true);
});

test("WS /ws/chat/:pluginId/:deviceId scopes events per device and enforces auth", async () => {
  const unauthStatus = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/demo-plug/dev-1`);
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
  });
  assert.equal(unauthStatus, 401);

  const openWs = (p: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}${p}`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

  const targetWs = await openWs("/ws/chat/demo-plug/dev%3A1");
  const otherWs = await openWs("/ws/chat/demo-plug/dev-2");
  const receivedTarget: string[] = [];
  const receivedOther: string[] = [];
  targetWs.on("message", (d) => receivedTarget.push(d.toString()));
  otherWs.on("message", (d) => receivedOther.push(d.toString()));

  handle.wsHub.broadcastChat(
    { type: "TEXT_MESSAGE_CONTENT", delta: "hi-dev1" },
    { pluginId: "demo-plug", deviceId: "dev:1", sessionId: "sess-a" },
  );
  handle.wsHub.broadcastChat(
    { type: "TEXT_MESSAGE_CONTENT", delta: "hi-dev2" },
    { pluginId: "demo-plug", deviceId: "dev-2", sessionId: "sess-b" },
  );

  await new Promise((r) => setTimeout(r, 80));
  targetWs.close();
  otherWs.close();

  assert.equal(receivedTarget.length, 1);
  assert.equal(JSON.parse(receivedTarget[0]!).delta, "hi-dev1");
  assert.equal(receivedOther.length, 1);
  assert.equal(JSON.parse(receivedOther[0]!).delta, "hi-dev2");
});

test("POST /api/v1/sessions/:sessionId/ask-user resolves pending prompt and broadcasts CUSTOM events verbatim", async () => {
  const unauth = await fetch(`${handle.baseUrl}/api/v1/sessions/missing-sess/ask-user`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "q-1", answer: "yes" }),
  });
  assert.equal(unauth.status, 401);

  const missing = await fetch(`${handle.baseUrl}/api/v1/sessions/missing-sess/ask-user`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "q-1", answer: "yes" }),
  });
  assert.equal(missing.status, 404);

  const sessionId = "sess-ask-test";
  const pluginId = parsePluginId("ask-plug");
  const deviceId = parseDeviceId("dev-ask");
  const driver = makeDriver("ask-plug", [], 0);
  await handle.pluginRegistry.mountInProcessDriver(driver);
  const ctrl = handle.runtime.sessionRegistry.getOrCreate({
    sessionId,
    pluginId,
    deviceId,
    platform: "web",
    cwd: tmpDir,
    sessionDir: handle.paths.piSessionsDir,
    mediaRoot: handle.paths.chatMediaDir,
    port: driver,
    toolDispatcher: handle.runtime.toolDispatcher,
    llmConfig: {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "demo",
      statefulKvCache: false,
    },
    interactionMode: "interactive",
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: handle.paths.runsDir,
      ospBaseUrl: handle.baseUrl,
      llm: { baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    }),
  });

  const chatWs = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/ask-plug/dev-ask`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const received: Array<{ type?: string; name?: string; value?: Record<string, unknown> }> = [];
  chatWs.on("message", (d) => received.push(JSON.parse(d.toString())));

  // Verify CUSTOM agui.surface and tool_call_progress broadcast verbatim without stripping name/value.
  handle.wsHub.broadcastChat(
    {
      pluginId: "ask-plug",
      deviceId: "dev-ask",
      sessionId,
      type: "CUSTOM",
      name: "agui.surface",
      value: { mode: "upsert", surface: { id: "s1", kind: "metrics" } },
    },
    { pluginId: "ask-plug", deviceId: "dev-ask", sessionId },
  );
  handle.wsHub.broadcastChat(
    {
      pluginId: "ask-plug",
      deviceId: "dev-ask",
      sessionId,
      type: "CUSTOM",
      name: "tool_call_progress",
      value: { toolCallId: "tc-1", text: "step 1", stageIndex: 1, stageTotal: 2, phase: "run", liveTailLines: ["ok"] },
    },
    { pluginId: "ask-plug", deviceId: "dev-ask", sessionId },
  );

  // Trigger a pending interactive ask_user request on the real controller state machine.
  ctrl.askUserState.dispatch({
    type: "request",
    request: { requestId: "req-42", kind: "text", title: "Confirm", prompt: "Proceed?" },
    sessionId,
  });

  const okResp = await fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}/ask-user`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-42", answer: "yes" }),
  });
  assert.equal(okResp.status, 200);
  const okBody = (await okResp.json()) as { ok: boolean; requestId: string; cancelled: boolean };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.requestId, "req-42");
  assert.equal(okBody.cancelled, false);
  assert.equal(ctrl.pendingQuestion, null);

  // Multi-select answers preserve structured selectedIds and do not flatten into fieldValues.
  ctrl.askUserState.dispatch({
    type: "request",
    request: {
      requestId: "req-43",
      kind: "multi_select",
      title: "Pick targets",
      prompt: "Choose all",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
    },
    sessionId,
  });
  const multiResp = await fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}/ask-user`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-43", selectedIds: ["a", "b"], answers: { selectedIds: ["a", "b"], note: "x" } }),
  });
  assert.equal(multiResp.status, 200);
  const answered = ctrl.askUserState.getState();
  assert.equal(answered.phase, "answered");
  if (answered.phase === "answered") {
    assert.deepEqual(answered.response.selectedIds, ["a", "b"]);
    assert.equal(answered.response.text, "a, b");
    assert.deepEqual(answered.response.fieldValues, { note: "x" });
  }

  await new Promise((r) => setTimeout(r, 80));
  chatWs.close();
  await handle.runtime.sessionRegistry.remove(sessionId);

  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "agui.surface" && e.value?.mode === "upsert"));
  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "tool_call_progress" && e.value?.toolCallId === "tc-1"));
  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "ask_user_dismiss" && e.value?.requestId === "req-42"));
});

test("GET /api/v1/devices returns healthy devices despite a hung plugin", async () => {
  const goodDevice: DeviceDTO = {
    id: parseDeviceId("dev-1"),
    name: "Fast Device",
    platform: "web",
    state: "available",
    capabilities: { platform: "web", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 800, nativeHeight: 600 },
  };
  await handle.pluginRegistry.mountInProcessDriver(makeDriver("fast-plug", [goodDevice], 0));
  await handle.pluginRegistry.mountInProcessDriver(makeDriver("hung-plug", [], 8_000));

  const t0 = Date.now();
  const resp = await fetch(`${handle.baseUrl}/api/v1/devices`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  const elapsedMs = Date.now() - t0;
  assert.equal(resp.status, 200);
  const body = (await resp.json()) as { devices: Array<{ id: string }> };
  assert.ok(body.devices.some((d) => d.id === "dev-1"));
  assert.ok(elapsedMs < 4_500, `expected bulkhead isolation under 4.5s, got ${elapsedMs}ms`);
});

test("auth/status strips authorization/cookie headers for extension hook and appCatalog validates via Zod", async () => {
  const secDir = await mkdtemp(path.join(os.tmpdir(), "asd-srv-sec-hook-"));
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(secDir, "data"), config: path.join(secDir, "cfg"), cache: path.join(secDir, "cache") },
  });
  let observedHeaders: Readonly<Record<string, string>> | null = null;
  let srv: CoreServerHandle | null = null;
  try {
    await assert.rejects(
      () => startCoreServer({
        port: 0, paths, loadPlugins: false, writeAppControl: false, acquireLock: false,
        extHooks: { appCatalog: [{ appId: "", packages: {} }] },
      }),
      (err: unknown) => err instanceof Error && err.name === "ZodError",
    );
    srv = await startCoreServer({
      port: 0, paths, loadPlugins: false, writeAppControl: false, acquireLock: false,
      extHooks: {
        appCatalog: [{ appId: "demo-app", packages: { android: "com.demo.app" } }],
        contributeAuthStatusExtensions(req) {
          observedHeaders = req.headers;
          return { probe: req.headers["x-custom-probe"] ?? null };
        },
      },
    });
    const res = await fetch(`${srv.baseUrl}/api/v1/auth/status`, {
      headers: { Authorization: `Bearer ${srv.token}`, Cookie: "anyscreendive_session=secret", "X-Custom-Probe": "ok" },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).extensions?.probe, "ok");
    assert.ok(observedHeaders && Object.isFrozen(observedHeaders));
    const lowerKeys = Object.keys(observedHeaders).map((k) => k.toLowerCase());
    assert.equal(lowerKeys.includes("authorization") || lowerKeys.includes("cookie"), false);
    assert.equal(lowerKeys.includes("x-custom-probe"), true);
  } finally {
    await srv?.stop();
    await rm(secDir, { recursive: true, force: true });
  }
});
