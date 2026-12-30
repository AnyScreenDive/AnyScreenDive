import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
  ControlEventSchema,
  CORE_ERROR_CODES,
  parseDeviceId,
  parsePluginId,
  type ControlEvent,
  type DeviceDTO,
} from "@anyscreendive/protocol";
import sharp from "sharp";
import { resolveCorePaths } from "../src/config/paths.ts";
import { findChromeOrEdgeBinary } from "../src/cli/chrome-app.ts";
import { cropImageInWorker } from "../src/services/image-ops-client.ts";
import { parseSkillFrontmatter } from "../src/services/skills/skill-archive.ts";
import { startCoreServer, type CoreServerHandle } from "../src/server/index.ts";
import type { DeviceDriverPort } from "../src/plugins/types.ts";

let tmpDir = "";
let workbenchDir = "";
let handle: CoreServerHandle;

function makeDriver(pluginId: string, devices: DeviceDTO[], delayMs = 0): DeviceDriverPort {
  const pid = parsePluginId(pluginId);
  return {
    pluginId: pid,
    providerKind: "in-process",
    isLoopback: true,
    getManifest: async () => ({
      ospVersion: "1",
      pluginId: pid,
      name: pluginId,
      version: "1.0.0",
      providerKind: "in-process",
      features: [],
    }),
    listDevices: async ({ signal } = {}) => {
      if (delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          }, { once: true });
        });
      }
      return devices;
    },
    lease: async () => ({ ok: true, leaseId: "lease-1" }),
    releaseLease: async () => {},
    screenshot: async () => ({
      ok: true,
      mimeType: "image/jpeg",
      width: 100,
      height: 100,
      timestampMs: Date.now(),
      dataBase64: "",
    }),
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };
}

function rawHttpGet(port: number, reqPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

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

test("reports metadata & artifacts enforce containment and support HTTP 206 video range", async () => {
  const runId = "run-artifact-check";
  const runDir = path.join(handle.paths.runsDir, runId);
  const secretFile = path.join(tmpDir, "outside-secret.txt");
  await mkdir(path.join(runDir, "frames"), { recursive: true });
  await writeFile(secretFile, "top-secret", "utf8");
  await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ outcome: "pass", passed_stages: 1 }), "utf8");
  await writeFile(path.join(runDir, "run-card.json"), JSON.stringify({ runId, status: "passed" }), "utf8");
  await writeFile(
    path.join(runDir, "events.jsonl"),
    '{"type":"run_plan","stages":[]}\n{"type":"run_summary","ok":true}\n{"truncated',
    "utf8",
  );
  await writeFile(path.join(runDir, "digest.txt"), "ok digest", "utf8");
  await writeFile(path.join(runDir, "frames", "final.png"), Buffer.from([137, 80, 78, 71]));
  await writeFile(path.join(runDir, "recording.mp4"), Buffer.from("0123456789abcdef"));
  await symlink(secretFile, path.join(runDir, "escape.txt"));

  const metaResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(metaResp.status, 200);
  const meta = (await metaResp.json()) as {
    ok: boolean;
    hasVideo: boolean;
    videoUrl: string;
    events: unknown[];
    artifacts: string[];
    runCard: { status: string };
    digest: string;
  };
  assert.equal(meta.hasVideo, true);
  assert.equal(meta.videoUrl, `/api/v1/reports/${runId}/artifacts/recording.mp4`);
  assert.equal(meta.events.length, 2);
  assert.equal(meta.runCard.status, "passed");
  assert.equal(meta.digest, "ok digest");
  assert.ok(meta.artifacts.includes("frames/final.png"));
  assert.ok(!meta.artifacts.includes("escape.txt"));

  const rangeResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/recording.mp4`, {
    headers: { Authorization: `Bearer ${handle.token}`, Range: "bytes=2-7" },
  });
  assert.equal(rangeResp.status, 206);
  assert.equal(rangeResp.headers.get("content-range"), "bytes 2-7/16");
  assert.equal(await rangeResp.text(), "234567");

  const travResp = await rawHttpGet(handle.port, `/api/v1/reports/${runId}/artifacts/%2e%2e%2fsecret.txt`, {
    Authorization: `Bearer ${handle.token}`,
  });
  assert.ok(travResp.status === 403 || travResp.status === 404);

  const symResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/escape.txt`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(symResp.status, 403);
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

  await new Promise((r) => setTimeout(r, 80));
  chatWs.close();
  await handle.runtime.sessionRegistry.remove(sessionId);

  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "agui.surface" && e.value?.mode === "upsert"));
  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "tool_call_progress" && e.value?.toolCallId === "tc-1"));
  assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "ask_user_dismiss" && e.value?.requestId === "req-42"));
});

test("sessions list returns enriched metadata, compact enforces auth/status, skills includes description", async () => {
  await writeFile(
    path.join(handle.paths.piSessionsDir, "sess-meta-1.ui.json"),
    JSON.stringify({
      schemaVersion: 2,
      sessionId: "sess-meta-1",
      deviceKey: "web-plug:dev-1",
      pluginId: "web-plug",
      deviceId: "dev-1",
      platform: "web",
      title: "Checkout Check",
      messages: [
        { role: "user", text: "Run check", createdAt: "2026-01-01T00:00:00Z" },
        { role: "assistantTurn", text: "Done", createdAt: "2026-01-01T00:00:05Z", runCard: { runId: "r-1", status: "passed", outcome: "pass" } },
      ],
      lastOriginalUserPrompt: "Run check",
      modelId: "demo-model",
      thinkingLevel: "high",
      pendingQuestion: null,
      followUpQueue: [],
      contextWindowState: null,
      updatedAtMs: Date.now(),
    }),
  );

  const listResp = await fetch(`${handle.baseUrl}/api/v1/sessions?pluginId=web-plug&platform=web`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(listResp.status, 200);
  const listBody = (await listResp.json()) as {
    sessions: Array<{ sessionId: string; pluginId: string; deviceId: string; platform: string; title: string; messageCount: number; updatedAt: string; readOnly: boolean; lastOutcome: string }>;
  };
  assert.equal(listBody.sessions.length, 1);
  assert.equal(listBody.sessions[0]!.pluginId, "web-plug");
  assert.equal(listBody.sessions[0]!.platform, "web");
  assert.equal(listBody.sessions[0]!.lastOutcome, "pass");
  assert.equal(listBody.sessions[0]!.readOnly, false);
  assert.match(listBody.sessions[0]!.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  const compactMissing = await fetch(`${handle.baseUrl}/api/v1/sessions/no-such/compact`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(compactMissing.status, 404);

  const skillDriver = makeDriver("skill-plug", [], 0);
  skillDriver.getManifest = async () => ({
    ospVersion: "1",
    pluginId: parsePluginId("skill-plug"),
    name: "SkillPlug",
    version: "1.0.0",
    providerKind: "in-process",
    features: [],
    skills: [{ name: "demo-skill", markdown: "---\nname: demo-skill\ndescription: Inspect page layout cleanly\n---\nBody" }],
  });
  await handle.pluginRegistry.mountInProcessDriver(skillDriver);
  const skillResp = await fetch(`${handle.baseUrl}/api/v1/skills?pluginId=skill-plug`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(skillResp.status, 200);
  const skillBody = (await skillResp.json()) as {
    skills: Array<{ name: string; description: string; pluginId: string; source: string }>;
  };
  assert.equal(skillBody.skills[0]!.name, "demo-skill");
  assert.equal(skillBody.skills[0]!.description, "Inspect page layout cleanly");
  assert.equal(skillBody.skills[0]!.pluginId, "skill-plug");
  assert.equal(skillBody.skills[0]!.source, "plugin");

  // Skills Center lifecycle: import-dir -> list -> toggle -> remove dir; built-in DELETE -> 405.
  const extSkillsDir = path.join(tmpDir, "ext-skills");
  await mkdir(path.join(extSkillsDir, "custom-audit"), { recursive: true });
  await writeFile(
    path.join(extSkillsDir, "custom-audit", "SKILL.md"),
    "---\nname: custom-audit\ndescription: Custom external check\n---\nInstructions",
  );
  const addDir = await fetch(`${handle.baseUrl}/api/v1/skills/import-dir`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dirPath: extSkillsDir }),
  });
  assert.equal(addDir.status, 200);
  const addBody = (await addDir.json()) as {
    importDirs: string[];
    installed: Array<{ name: string; enabled: boolean; source: string }>;
  };
  assert.equal(addBody.importDirs.length, 1);
  assert.ok(addBody.installed.some((s) => s.name === "custom-audit" && s.enabled === true && s.source === "local"));

  const toggleOff = await fetch(`${handle.baseUrl}/api/v1/skills/custom-audit`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(toggleOff.status, 200);
  const afterToggle = (await (
    await fetch(`${handle.baseUrl}/api/v1/skills`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).json()) as { installed: Array<{ name: string; enabled: boolean }> };
  assert.equal(afterToggle.installed.find((s) => s.name === "custom-audit")?.enabled, false);

  const delBuiltin = await fetch(`${handle.baseUrl}/api/v1/skills/demo-skill`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(delBuiltin.status, 405);

  const delDir = await fetch(`${handle.baseUrl}/api/v1/skills/import-dir`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dirPath: extSkillsDir }),
  });
  assert.equal(delDir.status, 200);
  const afterDel = (await delDir.json()) as { importDirs: string[]; installed: unknown[] };
  assert.equal(afterDel.importDirs.length, 0);
  assert.equal(afterDel.installed.length, 0);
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
  assert.ok(elapsedMs < 2_500, `expected bulkhead isolation under 2.5s, got ${elapsedMs}ms`);
});

test("DELETE non-deletable device preserves stream; ControlEvent, Pi task needs_input/stop, storage/logs, images, sharp worker & yaml work", async () => {
  const pid = parsePluginId("del-plug");
  const keepId = parseDeviceId("keep-1");
  const dropId = parseDeviceId("drop-1");
  let streamClosedCount = 0;
  let deletedIds: string[] = [];
  const driver = makeDriver("del-plug", [
    {
      id: keepId,
      name: "Keep",
      platform: "desktop",
      state: "available",
      deletable: false,
      capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 64, nativeHeight: 64 },
    },
    {
      id: dropId,
      name: "Drop",
      platform: "desktop",
      state: "available",
      deletable: true,
      capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 64, nativeHeight: 64 },
    },
  ]);
  driver.deleteDevice = async (id) => {
    deletedIds.push(id);
  };
  driver.openStream = async () => ({
    close: async () => {
      streamClosedCount += 1;
    },
  });
  await handle.pluginRegistry.mountInProcessDriver(driver);

  const ctrlWs = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/control`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const controlEvents: ControlEvent[] = [];
  ctrlWs.on("message", (d) => {
    controlEvents.push(ControlEventSchema.parse(JSON.parse(d.toString())));
  });

  const keepStream = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/stream/del-plug/keep-1`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  await new Promise((r) => setTimeout(r, 60));

  const denyDel = await fetch(`${handle.baseUrl}/api/v1/devices/del-plug/keep-1`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(denyDel.status, 405);
  assert.equal((await denyDel.json()).errorCode, CORE_ERROR_CODES.NOT_DELETABLE);
  assert.equal(streamClosedCount, 0);
  assert.equal(deletedIds.length, 0);
  assert.equal(keepStream.readyState, WebSocket.OPEN);
  assert.ok(handle.runtime.getActiveLeaseCount() >= 1);

  const sessId = "sess-drop-1";
  const dropCtrl = handle.runtime.sessionRegistry.getOrCreate({
    sessionId: sessId,
    pluginId: pid,
    deviceId: dropId,
    platform: "desktop",
    cwd: tmpDir,
    sessionDir: handle.paths.piSessionsDir,
    mediaRoot: handle.paths.chatMediaDir,
    port: driver,
    toolDispatcher: handle.runtime.toolDispatcher,
    llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    interactionMode: "non_interactive",
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: handle.paths.runsDir,
      ospBaseUrl: handle.baseUrl,
      llm: { baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    }),
  });
  const okDel = await fetch(`${handle.baseUrl}/api/v1/devices/del-plug/drop-1`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(okDel.status, 200);
  assert.deepEqual(deletedIds, ["drop-1"]);
  assert.equal(dropCtrl.isOffline, true);

  // Trigger Pi task route with sessionId + pendingQuestion answer resume.
  const taskSessId = "sess-pi-task";
  const taskCtrl = handle.runtime.sessionRegistry.getOrCreate({
    sessionId: taskSessId,
    pluginId: pid,
    deviceId: keepId,
    platform: "desktop",
    cwd: tmpDir,
    sessionDir: handle.paths.piSessionsDir,
    mediaRoot: handle.paths.chatMediaDir,
    port: driver,
    toolDispatcher: handle.runtime.toolDispatcher,
    llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    interactionMode: "non_interactive",
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: handle.paths.runsDir,
      ospBaseUrl: handle.baseUrl,
      llm: { baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    }),
  });
  taskCtrl.askUserState.dispatch({
    type: "request",
    request: { requestId: "q-task", kind: "text", title: "Need key", prompt: "Enter value" },
    sessionId: taskSessId,
  });
  const taskResp = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pluginId: "del-plug", deviceId: "keep-1", sessionId: taskSessId, answer: "abc" }),
  });
  assert.equal(taskResp.status, 202);
  assert.equal(taskCtrl.pendingQuestion, null);

  const stopResp = await fetch(`${handle.baseUrl}/api/v1/tasks/stop`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: taskSessId }),
  });
  assert.equal(stopResp.status, 200);
  const stopBody = (await stopResp.json()) as { ok: boolean; abortedCount: number };
  assert.equal(stopBody.ok, true);
  assert.ok(stopBody.abortedCount >= 1);

  const tinyPng = await sharp({
    create: { width: 16, height: 12, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  const sendImg = await fetch(`${handle.baseUrl}/api/v1/sessions/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      pluginId: "del-plug",
      deviceId: "keep-1",
      sessionId: "sess-img-1",
      prompt: "inspect image",
      images: [{ data: `data:image/png;base64,${tinyPng.toString("base64")}`, mimeType: "image/png" }],
    }),
  });
  assert.equal(sendImg.status, 202);

  const patchResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ storage: { maxRuns: 42 } }),
  });
  assert.equal(patchResp.status, 200);
  assert.equal((await patchResp.json()).settings.storage.maxRuns, 42);

  const storageResp = await fetch(`${handle.baseUrl}/api/v1/storage`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(storageResp.status, 200);
  const storageBody = (await storageResp.json()) as { reportsCount: number; maxRuns: number; freeDiskBytes: number };
  assert.equal(storageBody.maxRuns, 42);
  assert.ok(storageBody.reportsCount >= 1);
  assert.ok(storageBody.freeDiskBytes > 0);

  const cleanupResp = await fetch(`${handle.baseUrl}/api/v1/storage/cleanup`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "reports" }),
  });
  assert.equal(cleanupResp.status, 200);
  assert.ok((await cleanupResp.json()).reclaimedBytes > 0);

  const logsResp = await fetch(`${handle.baseUrl}/api/v1/logs?limit=20`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(logsResp.status, 200);
  assert.ok(((await logsResp.json()).logs as unknown[]).length >= 1);

  const cropped = await cropImageInWorker({ inputBytes: tinyPng, crop: { x: 2, y: 2, w: 8, h: 6 }, outputFormat: "png" });
  assert.equal(cropped.ok, true);
  if (cropped.ok) {
    assert.equal(cropped.width, 8);
    assert.equal(cropped.height, 6);
    assert.equal(cropped.mimeType, "image/png");
  }

  const fm = parseSkillFrontmatter("---\nname: demo\ndescription: >\n  Multi-line\n  summary\nversion: '1.2.3'\n---\nBody");
  assert.deepEqual(fm, { name: "demo", description: "Multi-line summary", version: "1.2.3" });
  const fakeBin = path.join(tmpDir, "fake-chrome");
  await writeFile(fakeBin, "");
  assert.equal(findChromeOrEdgeBinary({ env: { ANYSCREENDIVE_BROWSER_BIN: fakeBin } }), fakeBin);

  await new Promise((r) => setTimeout(r, 120));
  keepStream.close();
  ctrlWs.close();
  await handle.runtime.sessionRegistry.remove(sessId);
  await handle.runtime.sessionRegistry.remove(taskSessId);
  await handle.runtime.sessionRegistry.remove("sess-img-1");

  assert.ok(controlEvents.some((e) => e.type === "devices_changed" && e.pluginId === "del-plug"));
  assert.ok(controlEvents.some((e) => e.type === "task_updated" && e.pluginId === "del-plug"));
});
