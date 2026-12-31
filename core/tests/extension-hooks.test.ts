import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
  APP_CONTROL_TOKEN_HEADER,
  AuthStatusResponseSchema,
  CapabilitiesSnapshotSchema,
  CORE_ERROR_CODES,
  parseDeviceId,
  parseGenerationId,
  parsePluginId,
  RunCardSchema,
  SESSION_COOKIE_NAME,
  type DeviceDTO,
  type OspDevicePlugin,
} from "@anyscreendive/protocol";
import {
  createToolResultTrimHandler,
  EXIT_OK,
  normalizeCliArgvAliases,
  resolveCorePaths,
  resolveRuntimeIdentity,
  runCli,
  startCoreServer,
  type CoreExtensionHooks,
  type HostToolDefinition,
  type SkydiveLaunchRequest,
} from "../src/extension.ts";
import { SessionController } from "../src/pi/session-controller.ts";
import { buildSkydiveCliArgs, runSkydiveCase } from "../src/skydive/runner.ts";

function makeFixturePlugin(pluginId: string, devices: DeviceDTO[]): OspDevicePlugin {
  const pid = parsePluginId(pluginId);
  return {
    manifest: { ospVersion: "1", pluginId: pid, name: `Fixture ${pluginId}`, version: "1.0.0", providerKind: "in-process", features: [] },
    listDevices: async () => devices,
    lease: async () => ({ ok: true, leaseId: "lease-fixture" }),
    releaseLease: async () => {},
    screenshot: async () => ({ ok: true, mimeType: "image/jpeg", width: 64, height: 64, timestampMs: Date.now(), dataBase64: "" }),
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };
}

function makeDevice(pluginId: string, id: string, platform: string, aliases?: string[]): DeviceDTO {
  return {
    pluginId: parsePluginId(pluginId),
    id: parseDeviceId(id),
    name: `Device ${id}`,
    platform,
    state: "available",
    capabilities: { platform, codecs: ["jpeg"], inputs: ["touch", "mouse", "keyboard"], nativeWidth: 720, nativeHeight: 1280 },
    ...(aliases ? { meta: { aliases } } : {}),
  };
}

test("Core and CLI share custom identity, and pre-Core routes require authentication", async () => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-edition-hooks-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const workbenchDir = path.join(root, "workbench");
  await mkdir(workbenchDir);
  await writeFile(path.join(workbenchDir, "index.html"), "<main>Fixture</main>");
  await writeFile(path.join(workbenchDir, "public.txt"), "Public asset");

  const identity = resolveRuntimeIdentity({
    appName: "Fixture",
    env: {
      ANYSCREENDIVE_CHANNEL: "dev",
      ANYSCREENDIVE_PORT: "0",
      ANYSCREENDIVE_DATA_DIR: path.join(root, "data"),
      ANYSCREENDIVE_CONFIG_DIR: path.join(root, "config"),
    },
  });
  const taskRoute = "/api/v1/tasks/status";
  const handle = await startCoreServer({
    identity,
    appName: "Fallback",
    loadPlugins: false,
    staticDirs: { workbenchDir },
    extHooks: {
      registerPreCoreRoutes(app, ctx) {
        assert.equal(ctx.paths.identity, identity);
        app.get(taskRoute, (c) => c.json({ edition: ctx.paths.identity.appName }));
        app.get("/public.txt", (c) => c.text("Authenticated extension"));
      },
    },
  });
  cleanup.defer(() => handle.stop());
  assert.equal(handle.endpointInfo.channel, "dev");
  assert.equal(handle.paths.dataRoot, identity.dataDirOverride);
  assert.equal(handle.paths.configRoot, identity.configDirOverride);
  const request = (route: string, options?: RequestInit) => fetch(`${handle.baseUrl}${route}`, options);

  assert.equal((await request(taskRoute)).status, 401);
  assert.equal((await request("/public.txt")).status, 401);
  assert.equal((await request("/")).status, 200);
  const editionHeaders = { "X-Fixture-Token": handle.token };
  const status = await request(taskRoute, { headers: editionHeaders });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { edition: "Fixture" });

  const bootstrap = await request("/auth/bootstrap", { method: "POST", headers: editionHeaders });
  assert.equal(bootstrap.status, 200);
  const setCookie = bootstrap.headers.getSetCookie()[0]!;
  assert.match(setCookie, /^Fixture_session=/);
  assert.match(setCookie, /; HttpOnly(?:;|$)/i);
  const [cookie] = setCookie.split(";", 1);
  assert.equal((await request(taskRoute, { headers: { Cookie: cookie! } })).status, 200);
  const legacyCookie = cookie!.replace(/^Fixture_session=/, `${SESSION_COOKIE_NAME}=`);
  assert.equal((await request(taskRoute, { headers: { Cookie: legacyCookie } })).status, 401);
  assert.equal((await request(taskRoute, { headers: { [APP_CONTROL_TOKEN_HEADER]: handle.token } })).status, 200);

  const control = new WebSocket(`${handle.baseUrl.replace(/^http/, "ws")}/ws/control`, {
    headers: editionHeaders,
  });
  try {
    await once(control, "open");
  } finally {
    control.terminate();
  }

  let contextChecked = false;
  const exitCode = await runCli(["fixture-check"], {
    identity,
    ephemeral: true,
    cliExtension: {
      registerCliCommands(registry) {
        registry.register("fixture-check", async (_args, ctx) => {
          assert.equal(ctx.identity, identity);
          assert.equal(ctx.appName, "Fixture");
          assert.equal(ctx.channel, "dev");
          const health = await ctx.daemon.requestJson<{ channel: string }>("GET", "/api/v1/health");
          assert.equal(health.channel, "dev");
          contextChecked = true;
        });
      },
    },
  });
  assert.equal(exitCode, EXIT_OK);
  assert.equal(contextChecked, true);
});

const daemonBundle = new URL("../dist/core.mjs", import.meta.url);
test("built Core and CLI defer certificate libraries to TLS and ACME chunks", { skip: !existsSync(daemonBundle) }, async () => {
  const core = await readFile(daemonBundle, "utf8");
  const cli = await readFile(new URL("../dist/cli.mjs", import.meta.url), "utf8");
  for (const entry of [core, cli]) {
    assert.doesNotMatch(entry, /@peculiar\/x509|acme-client/);
    assert.match(entry, /import\(["']\.\/tls-chunk\.mjs["']\)/);
  }
  const tls = await readFile(new URL("../dist/tls-chunk.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(tls, /acme-client/);
  assert.match(tls, /import\(["']\.\/acme-chunk\.mjs["']\)/);
});

test("Protocol schemas accept optional extensions records on capabilities, authStatus, and RunCard", () => {
  const auth = AuthStatusResponseSchema.parse({
    ok: true, authenticated: false, tlsEnabled: false, tlsTier: "off", caAvailable: false, caCertUrl: null,
    extensions: { editionAuth: { enrolled: true } },
  });
  assert.deepEqual(auth.extensions, { editionAuth: { enrolled: true } });

  const card = RunCardSchema.parse({
    runId: "run-1", title: "Verify screen", status: "passed", outcome: "pass", stagesPassed: 1, totalStages: 1,
    runDirectoryPath: "/tmp/run-1", hasReportFile: true, stages: [], ticks: [],
    extensions: { shareUrl: "https://reports.invalid/r/run-1" },
  });
  assert.deepEqual(card.extensions, { shareUrl: "https://reports.invalid/r/run-1" });
});

test("Auth session GET/DELETE closes cookie WebSockets with 4001 and extensions never mutate authenticated", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-ext-auth-"));
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") },
  });
  let observedReqIsFrozen = false;
  let observedHasHonoJson = false;
  let allowDelayedChatResolve: (() => void) | null = null;
  const customWss = new WebSocketServer({ noServer: true });
  const handle = await startCoreServer({
    port: 0,
    paths,
    loadPlugins: false,
    writeAppControl: false,
    acquireLock: false,
    extHooks: {
      async registerPlugins(ctx) {
        await ctx.pluginRegistry.mountInProcessPlugin(
          makeFixturePlugin("fixture-mobile", [makeDevice("fixture-mobile", "mob-1", "android")]),
        );
      },
      registerRoutes(_app, ctx) {
        ctx.registerWsUpgrade((req, socket, head, pathname) => {
          if (!pathname.startsWith("/ws/stream/legacy-untracked/")) return false;
          customWss.handleUpgrade(req, socket, head, () => {});
          return true;
        });
        ctx.registerWsUpgrade((req, socket, head, pathname, wsCtx) => {
          if (!pathname.startsWith("/ws/stream/legacy-tracked/")) return false;
          customWss.handleUpgrade(req, socket, head, (ws) => {
            wsCtx?.trackAuthenticatedSocket(ws);
          });
          return true;
        });
      },
      wsExtension: {
        resolveChatWsTarget: async (seg) => {
          if (seg !== "delayed-alias") return null;
          await new Promise<void>((resolve) => {
            allowDelayedChatResolve = resolve;
          });
          return { pluginId: "fixture-mobile", deviceId: "mob-1" };
        },
      },
      contributeAuthStatusExtensions: async (req, info) => {
        observedReqIsFrozen = Object.isFrozen(req) && Object.isFrozen(req.headers);
        observedHasHonoJson = "json" in (req as unknown as Record<string, unknown>);
        return {
          authenticated: true,
          observedAuth: info.authenticated,
          observedPath: req.path,
          cloudEnrollment: { state: "ready" },
        };
      },
      contributeCapabilitiesExtensions: async (base) => {
        (base as { coreVersion: string }).coreVersion = "tampered-version";
        base.plugins.push({} as never);
        return { editionFeatures: { pluginCount: 1, extraPool: true } };
      },
    },
  });

  try {
    const unauthStatusRes = await fetch(`${handle.baseUrl}/api/v1/auth/status`);
    assert.equal(unauthStatusRes.status, 200);
    const unauthStatus = AuthStatusResponseSchema.parse(await unauthStatusRes.json());
    assert.equal(unauthStatus.authenticated, false);
    assert.equal(observedReqIsFrozen, true);
    assert.equal(observedHasHonoJson, false);
    assert.deepEqual(unauthStatus.extensions, {
      authenticated: true,
      observedAuth: false,
      observedPath: "/api/v1/auth/status",
      cloudEnrollment: { state: "ready" },
    });

    assert.equal((await fetch(`${handle.baseUrl}/api/v1/auth/session`)).status, 401);
    assert.equal((await fetch(`${handle.baseUrl}/api/v1/auth/session`, { method: "DELETE" })).status, 401);

    const capsRes = await fetch(`${handle.baseUrl}/api/v1/capabilities`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(capsRes.status, 200);
    const caps = CapabilitiesSnapshotSchema.parse(await capsRes.json());
    assert.notEqual(caps.coreVersion, "tampered-version");
    assert.equal(caps.plugins.length, 1);
    assert.deepEqual(caps.extensions, { editionFeatures: { pluginCount: 1, extraPool: true } });

    const loginA = await fetch(`${handle.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: handle.token }),
    });
    const loginB = await fetch(`${handle.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: handle.token }),
    });
    const loginC = await fetch(`${handle.baseUrl}/api/v1/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: handle.token }),
    });
    const cookiePair = (loginA.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const cookiePairB = (loginB.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const cookiePairC = (loginC.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(cookiePair.includes("=") && cookiePairB.includes("=") && cookiePairC.includes("="));

    const getSessRes = await fetch(`${handle.baseUrl}/api/v1/auth/session`, { headers: { Cookie: cookiePair } });
    assert.equal(getSessRes.status, 200);
    const getSessBody = (await getSessRes.json()) as Record<string, unknown>;
    assert.equal(getSessBody.authenticated, true);
    assert.equal(getSessBody.authKind, "cookie");
    assert.equal(getSessBody.authMethod, "cookie");
    assert.equal("sessionId" in getSessBody, false);

    // Bearer-only DELETE without ?all=1 must NOT revoke browser sessions or close cookie WebSockets.
    const bearerDelNoop = await fetch(`${handle.baseUrl}/api/v1/auth/session`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(bearerDelNoop.status, 200);
    const bearerDelBody = (await bearerDelNoop.json()) as { authenticated: boolean; revokedSessions: number; closedSockets: number };
    assert.equal(bearerDelBody.authenticated, true);
    assert.equal(bearerDelBody.revokedSessions, 0);
    assert.equal(bearerDelBody.closedSockets, 0);
    assert.equal((await fetch(`${handle.baseUrl}/api/v1/auth/session`, { headers: { Cookie: cookiePair } })).status, 200);

    // Async /ws/chat/:segment upgrade revalidates cookie if revoked mid-flight.
    const pendingChatStatus = new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/delayed-alias`, {
        headers: { Cookie: cookiePairC, Origin: handle.baseUrl },
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("error", reject);
    });
    for (let i = 0; i < 40 && !allowDelayedChatResolve; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(allowDelayedChatResolve);
    await fetch(`${handle.baseUrl}/api/v1/auth/session`, { method: "DELETE", headers: { Cookie: cookiePairC } });
    (allowDelayedChatResolve as () => void)();
    assert.equal(await pendingChatStatus, 401);

    const cookieWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/control`, {
      headers: { Cookie: cookiePair, Origin: handle.baseUrl },
    });
    const customTrackedWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/stream/legacy-tracked/dev-1`, {
      headers: { Cookie: cookiePair, Origin: handle.baseUrl },
    });
    const customUntrackedWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/stream/legacy-untracked/dev-1`, {
      headers: { Cookie: cookiePair, Origin: handle.baseUrl },
    });
    const otherCookieWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/control`, {
      headers: { Cookie: cookiePairB, Origin: handle.baseUrl },
    });
    const bearerWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/control`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    await Promise.all([
      once(cookieWs, "open"),
      once(customTrackedWs, "open"),
      once(customUntrackedWs, "open"),
      once(otherCookieWs, "open"),
      once(bearerWs, "open"),
    ]);

    const cookieClosedPromise = once(cookieWs, "close") as Promise<[number, Buffer]>;
    const trackedClosedPromise = once(customTrackedWs, "close") as Promise<[number, Buffer]>;
    const untrackedClosedPromise = once(customUntrackedWs, "close") as Promise<[number, Buffer]>;
    const delRes = await fetch(`${handle.baseUrl}/api/v1/auth/session`, {
      method: "DELETE",
      headers: { Cookie: cookiePair },
    });
    assert.equal(delRes.status, 200);
    assert.match(delRes.headers.get("set-cookie") ?? "", /Max-Age=0/i);

    assert.equal((await cookieClosedPromise)[0], 4001);
    assert.equal((await trackedClosedPromise)[0], 4001);
    assert.equal((await untrackedClosedPromise)[0], 4001);
    assert.equal(otherCookieWs.readyState, WebSocket.OPEN);
    assert.equal(bearerWs.readyState, WebSocket.OPEN);
    assert.equal((await fetch(`${handle.baseUrl}/api/v1/auth/session`, { headers: { Cookie: cookiePair } })).status, 401);

    // Explicit ?all=1 revokes remaining browser sessions and closes cookiePairB's WS with 4001.
    const otherClosedPromise = once(otherCookieWs, "close") as Promise<[number, Buffer]>;
    const delAllRes = await fetch(`${handle.baseUrl}/api/v1/auth/session?all=1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(delAllRes.status, 200);
    assert.equal((await otherClosedPromise)[0], 4001);
    assert.equal(bearerWs.readyState, WebSocket.OPEN);
    bearerWs.terminate();
  } finally {
    for (const c of customWss.clients) c.terminate();
    customWss.close();
    await handle.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("registerPlugins, device aliases, session guards, resolveLaunch, WS hooks, and CLI extensions", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-ext-pack-"));
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") },
  });
  const capturedLaunches: SkydiveLaunchRequest[] = [];
  const fakeLauncherScript = path.join(tmpDir, "fake-skydive-runner.mjs");
  await writeFile(
    fakeLauncherScript,
    [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      "const args = process.argv.slice(2);",
      'const runDir = path.join(args[args.indexOf("--runs-dir") + 1], args[args.indexOf("--run-id") + 1]);',
      "mkdirSync(runDir, { recursive: true });",
      'writeFileSync(path.join(runDir, "events.jsonl"), JSON.stringify({ event: "run_end", outcome: "pass" }) + "\\n");',
      'writeFileSync(path.join(runDir, "summary.json"), JSON.stringify({ outcome: "pass", wall_sec: 0.05, has_write_action: false }));',
      'writeFileSync(path.join(runDir, "report.html"), "<html>ok</html>");',
    ].join("\n"),
    "utf8",
  );

  const customStreamWss = new WebSocketServer({ noServer: true });
  let registerPluginsRanBeforeReady = false;
  let sawPluginsInOnReady = false;

  const extHooks: CoreExtensionHooks = {
    async registerPlugins(ctx) {
      registerPluginsRanBeforeReady = true;
      await ctx.pluginRegistry.mountInProcessPlugin(
        makeFixturePlugin("fixture-mobile", [
          makeDevice("fixture-mobile", "mob-1", "android", ["alias-alpha"]),
          makeDevice("fixture-mobile", "mob-2", "android", ["alias-beta"]),
        ]),
      );
      await ctx.pluginRegistry.mountInProcessPlugin(
        makeFixturePlugin("fixture-web", [makeDevice("fixture-web", "web-1", "web", ["alias-web"])]),
      );
    },
    onReady(ctx) {
      sawPluginsInOnReady = registerPluginsRanBeforeReady && ctx.pluginRegistry.listPluginSummaries().length === 2;
    },
    registerRoutes(_app, ctx) {
      ctx.registerWsUpgrade((req, socket, head, pathname) => {
        if (!pathname.startsWith("/ws/stream/legacy-pool/")) return false;
        customStreamWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({ handledBy: "legacy-pool", pathname }));
        });
        return true;
      });
    },
    resolveDeviceAlias: (alias) => (alias === "hook-web-alias" ? { pluginId: "fixture-web", deviceId: "web-1" } : null),
    skydiveExtension: {
      resolveLaunch: (req) => {
        capturedLaunches.push(req);
        return {
          python: process.execPath,
          argv: [fakeLauncherScript, "--runs-dir", req.runsDir, "--run-id", req.runId],
          env: { NO_PROXY: "::1,127.0.0.1" },
        };
      },
    },
    wsExtension: {
      resolveChatWsTarget: (rawSegment) =>
        rawSegment === "alias-alpha" ? { pluginId: "fixture-mobile", deviceId: "mob-1" } : null,
    },
  };

  const handle = await startCoreServer({
    port: 0,
    paths,
    loadPlugins: false,
    writeAppControl: true,
    acquireLock: false,
    extHooks,
  });

  try {
    assert.equal(sawPluginsInOnReady, true);
    const putSettingsRes = await fetch(`${handle.baseUrl}/api/v1/settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        usePiHarness: false,
        llm: { default: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:19999/v1", model: "fixture-model", apiKey: "sk-fixture", statefulKvCache: false } },
      }),
    });
    assert.equal(putSettingsRes.status, 200);

    const taskRes = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "alias-alpha",
        prompt: "Verify home screen",
        cookiesFile: "/tmp/cookies.json",
        headersFile: "/tmp/headers.json",
        headers: { "X-Fixture": "1" },
        httpMockFiles: ["/tmp/mock-a.json"],
        targetGeneration: parseGenerationId(7),
      }),
    });
    assert.equal(taskRes.status, 202);
    const taskCreated = (await taskRes.json()) as { taskId: string; task: { pluginId: string; deviceId: string } };
    assert.equal(taskCreated.task.pluginId, "fixture-mobile");
    assert.equal(taskCreated.task.deviceId, "mob-1");

    let completed = false;
    for (let i = 0; i < 40; i += 1) {
      const poll = (await (await fetch(`${handle.baseUrl}/api/v1/tasks/${taskCreated.taskId}`, { headers: { Authorization: `Bearer ${handle.token}` } })).json()) as { task: { isTerminal: boolean; outcome: string | null } };
      if (poll.task.isTerminal) {
        assert.equal(poll.task.outcome, "pass");
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    assert.equal(completed, true);
    assert.equal(capturedLaunches[0]?.pluginId, "fixture-mobile");
    assert.equal(capturedLaunches[0]?.deviceId, "mob-1");
    assert.equal(capturedLaunches[0]?.cookiesFile, "/tmp/cookies.json");
    assert.equal(capturedLaunches[0]?.headersFile, "/tmp/headers.json");
    assert.deepEqual(capturedLaunches[0]?.headers, { "X-Fixture": "1" });
    assert.deepEqual(capturedLaunches[0]?.httpMockFiles, ["/tmp/mock-a.json"]);
    assert.equal(capturedLaunches[0]?.targetGeneration, 7);

    const legacyDir = path.join(paths.piSessionsDir, "legacy-device");
    await mkdir(legacyDir);
    await writeFile(path.join(legacyDir, "sess-mobile-persisted.jsonl"), '{"type":"session","id":"sess-mobile-persisted"}\n');
    await writeFile(
      path.join(legacyDir, "sess-mobile-persisted.ui.json"),
      JSON.stringify({
        schemaVersion: 2, sessionId: "sess-mobile-persisted", deviceKey: "fixture-mobile:mob-1",
        pluginId: "fixture-mobile", deviceId: "mob-1", platform: "android", deviceLabel: "Device mob-1",
        title: "Mobile session", messages: [{ role: "user", text: "tap", createdAt: new Date().toISOString() }],
        lastOriginalUserPrompt: "tap", modelId: "fixture-model",
        thinkingLevel: "high", pendingQuestion: null, followUpQueue: [], updatedAtMs: Date.now(),
      }),
      "utf8",
    );

    const headers = { Authorization: `Bearer ${handle.token}` };
    const list = await fetch(`${handle.baseUrl}/api/v1/sessions`, { headers });
    assert.equal(list.status, 200);
    assert.ok((await list.json()).sessions.some((session: { sessionId: string }) => session.sessionId === "sess-mobile-persisted"));
    const detail = await fetch(`${handle.baseUrl}/api/v1/sessions/sess-mobile-persisted`, { headers });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).session.messages[0].text, "tap");

    const incompatRes = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "hook-web-alias", sessionId: "sess-mobile-persisted", prompt: "Resume mobile session on web" }),
    });
    assert.equal(incompatRes.status, 400);
    assert.equal(((await incompatRes.json()) as { errorCode: string }).errorCode, CORE_ERROR_CODES.INCOMPATIBLE_DEVICE_KIND);

    handle.runtime.tasks.running.set("task-active-hold", {
      taskId: "task-active-hold", pluginId: parsePluginId("fixture-mobile"), deviceId: parseDeviceId("mob-1"),
      sessionId: "sess-mobile-persisted", prompt: "hold", interactionMode: "non_interactive",
      startedAt: new Date().toISOString(), abortController: new AbortController(), status: "running",
      outcome: null, hasWriteAction: false, pendingQuestion: null, assistantText: null,
      error: null, errorCode: null, reportPath: null, videoPath: null, isTerminal: false,
    });
    const busyOtherRes = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "alias-beta", sessionId: "sess-mobile-persisted", prompt: "Concurrent attach" }),
    });
    assert.equal(busyOtherRes.status, 409);
    assert.equal(((await busyOtherRes.json()) as { errorCode: string }).errorCode, CORE_ERROR_CODES.SESSION_ACTIVE_ON_OTHER_DEVICE);
    handle.runtime.tasks.running.delete("task-active-hold");

    const aliasChatWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/alias-alpha`, { headers: { Authorization: `Bearer ${handle.token}` } });
    const sessionChatWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/sess-mobile-persisted`, { headers: { Authorization: `Bearer ${handle.token}` } });
    await Promise.all([once(aliasChatWs, "open"), once(sessionChatWs, "open")]);

    const snapshotMessage = once(aliasChatWs, "message", { signal: AbortSignal.timeout(3_000) });
    aliasChatWs.send(JSON.stringify({ type: "ready" }));
    const [snapshotFrame] = await snapshotMessage;
    const snapshot = JSON.parse(snapshotFrame.toString());
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.pluginId, "fixture-mobile");
    assert.equal(snapshot.deviceId, "mob-1");
    assert.equal(snapshot.state.activeSessionId, "sess-mobile-persisted");
    assert.equal(snapshot.state.messages[0].text, "tap");

    const aliasMsgPromise = once(aliasChatWs, "message") as Promise<[Buffer]>;
    handle.wsHub.broadcastChat({ type: "status", text: "device-targeted" }, { pluginId: "fixture-mobile", deviceId: "mob-1", sessionId: "other" });
    assert.equal(JSON.parse((await aliasMsgPromise)[0].toString()).text, "device-targeted");

    const sessMsgPromise = once(sessionChatWs, "message") as Promise<[Buffer]>;
    handle.wsHub.broadcastChat({ type: "status", text: "session-targeted" }, { pluginId: "fixture-mobile", deviceId: "mob-2", sessionId: "sess-mobile-persisted" });
    assert.equal(JSON.parse((await sessMsgPromise)[0].toString()).text, "session-targeted");
    aliasChatWs.terminate();
    sessionChatWs.terminate();

    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/stream/legacy-pool/dev-9`);
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("error", reject);
    });
    assert.equal(unauthStatus, 401);

    const authLegacyWs = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/stream/legacy-pool/dev-9`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    const [legacyMsg] = (await once(authLegacyWs, "message")) as [Buffer];
    assert.deepEqual(JSON.parse(legacyMsg.toString()), { handledBy: "legacy-pool", pathname: "/ws/stream/legacy-pool/dev-9" });
    authLegacyWs.terminate();

    assert.deepEqual(
      normalizeCliArgvAliases(["task", "run", "--unit", "alias-alpha", "--unit=alias-beta"], { "--unit": "--device" }),
      ["task", "run", "--device", "alias-alpha", "--device=alias-beta"],
    );

    const outChunks: string[] = [];
    const customCode = await runCli(["pool", "ping"], {
      dataDir: paths.dataRoot, configDir: paths.configRoot, ephemeral: true,
      stdout: (c) => outChunks.push(c), stderr: () => {},
      cliExtension: { registerCliCommands: (reg) => reg.register("pool", (args, ctx) => ctx.stdout(`pool:${args.join(",")}\n`)) },
    });
    assert.equal(customCode, EXIT_OK);
    assert.equal(outChunks.join("").trim(), "pool:ping");

    const cliTaskOut: string[] = [];
    const cliTaskCode = await runCli(["task", "run", "--target-alias", "alias-alpha", "--prompt", "CLI alias run", "--json"], {
      dataDir: paths.dataRoot, configDir: paths.configRoot, ephemeral: true,
      stdout: (c) => cliTaskOut.push(c), stderr: () => {},
      cliExtension: { flagAliases: { "--target-alias": "--device" } },
    });
    assert.equal(cliTaskCode, EXIT_OK);
    const cliTaskPayload = JSON.parse(cliTaskOut.join("")) as { ok: boolean; pluginId: string; deviceId: string; outcome: string };
    assert.equal(cliTaskPayload.ok, true);
    assert.equal(cliTaskPayload.pluginId, "fixture-mobile");
    assert.equal(cliTaskPayload.deviceId, "mob-1");
    assert.equal(cliTaskPayload.outcome, "pass");

    // Task stop resolves device aliases even when pluginId is explicitly provided.
    const holdAbort = new AbortController();
    handle.runtime.tasks.running.set("task-stop-alias", {
      taskId: "task-stop-alias",
      pluginId: parsePluginId("fixture-mobile"),
      deviceId: parseDeviceId("mob-1"),
      sessionId: "sess-stop-alias",
      prompt: "hold",
      interactionMode: "non_interactive",
      startedAt: new Date().toISOString(),
      abortController: holdAbort,
      status: "running",
      outcome: null,
      hasWriteAction: false,
      pendingQuestion: null,
      assistantText: null,
      error: null,
      errorCode: null,
      reportPath: null,
      videoPath: null,
      isTerminal: false,
    });
    const stopWithPluginRes = await fetch(`${handle.baseUrl}/api/v1/tasks/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pluginId: "fixture-mobile", deviceId: "alias-alpha" }),
    });
    assert.equal(stopWithPluginRes.status, 200);
    const stopWithPluginBody = (await stopWithPluginRes.json()) as { abortedTasks: number; deviceId: string };
    assert.equal(stopWithPluginBody.abortedTasks, 1);
    assert.equal(stopWithPluginBody.deviceId, "mob-1");
    assert.equal(holdAbort.signal.aborted, true);
    handle.runtime.tasks.running.delete("task-stop-alias");

    // Concurrent requests for the same sessionId across two devices deterministically serialize without race.
    const [raceA, raceB] = await Promise.all([
      fetch(`${handle.baseUrl}/api/v1/tasks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "alias-alpha", sessionId: "sess-mobile-persisted", prompt: "Race A" }),
      }),
      fetch(`${handle.baseUrl}/api/v1/tasks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "alias-beta", sessionId: "sess-mobile-persisted", prompt: "Race B" }),
      }),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort(), [202, 409]);
    for (let i = 0; i < 40 && handle.runtime.tasks.running.size > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // Default Pi task path (usePiHarness: true) forwards per-turn web fixtures + targetGeneration into run_skydive_case -> resolveLaunch.
    let piTurnStep = 0;
    const piServer = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        piTurnStep += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        if (piTurnStep === 1) {
          res.write(`data: ${JSON.stringify({ id: "p1", object: "chat.completion.chunk", created: 1, model: "fixture-pi", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_sky_1", type: "function", function: { name: "run_skydive_case", arguments: '{"prompt":"Execute web check"}' } }] }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "p1", object: "chat.completion.chunk", created: 1, model: "fixture-pi", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ id: "p2", object: "chat.completion.chunk", created: 2, model: "fixture-pi", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "p2", object: "chat.completion.chunk", created: 2, model: "fixture-pi", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => piServer.listen(0, "127.0.0.1", resolve));
    const piPort = (piServer.address() as AddressInfo).port;
    try {
      await fetch(`${handle.baseUrl}/api/v1/settings`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          usePiHarness: true,
          llm: { default: { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${piPort}/v1`, model: "fixture-pi", apiKey: "sk-pi", statefulKvCache: false } },
        }),
      });
      const beforeCount = capturedLaunches.length;
      const piTaskRes = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "hook-web-alias",
          prompt: "Check web via Pi",
          cookiesFile: "/tmp/pi-cookies.json",
          headersFile: "/tmp/pi-headers.json",
          headers: { "X-Pi-Fixture": "yes" },
          httpMockFiles: ["/tmp/pi-mock.json"],
          targetGeneration: parseGenerationId(11),
        }),
      });
      assert.equal(piTaskRes.status, 202);
      const piTask = (await piTaskRes.json()) as { taskId: string };
      for (let i = 0; i < 60; i += 1) {
        const poll = (await (await fetch(`${handle.baseUrl}/api/v1/tasks/${piTask.taskId}`, { headers: { Authorization: `Bearer ${handle.token}` } })).json()) as { task: { isTerminal: boolean } };
        if (poll.task.isTerminal) break;
        await new Promise((r) => setTimeout(r, 35));
      }
      const piLaunch = capturedLaunches[beforeCount];
      assert.ok(piLaunch);
      assert.equal(piLaunch.cookiesFile, "/tmp/pi-cookies.json");
      assert.equal(piLaunch.headersFile, "/tmp/pi-headers.json");
      assert.deepEqual(piLaunch.headers, { "X-Pi-Fixture": "yes" });
      assert.deepEqual(piLaunch.httpMockFiles, ["/tmp/pi-mock.json"]);
      assert.equal(piLaunch.targetGeneration, 11);
    } finally {
      await new Promise<void>((resolve) => piServer.close(() => resolve()));
    }
  } finally {
    for (const client of customStreamWss.clients) client.terminate();
    customStreamWss.close();
    await handle.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("piExtension hooks: wrapSessionFetch flush/dispose, buildSystemPromptAppendix, registerHostTools, and outputTrimPolicy", async () => {
  const trim = createToolResultTrimHandler({
    customPolicy: ({ toolName, text }) => (toolName === "fixture_tool" ? `trimmed:${text.slice(0, 5)}` : null),
  });
  assert.equal(trim({ toolName: "fixture_tool", content: [{ type: "text", text: "0123456789abcdef" }] })?.content[0]?.text, "trimmed:01234");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-pi-ext-"));
  let llmCallCount = 0;
  const seenSystemPrompts: string[] = [];
  const seenHeaders: string[] = [];
  let flushCount = 0;
  let throwSyncOnFlush = false;
  let onTurnEndCount = 0;
  let disposeCount = 0;
  let customToolCalls = 0;

  const llmServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      llmCallCount += 1;
      seenHeaders.push(String(req.headers["x-wrapped-session"] ?? ""));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string; content?: unknown }> };
      const sysMsg = body.messages?.find((m) => m.role === "system");
      if (typeof sysMsg?.content === "string") seenSystemPrompts.push(sysMsg.content);

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (llmCallCount === 1) {
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "fixture-pi", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_ext_1", type: "function", function: { name: "fixture_echo", arguments: '{"msg":"hello"}' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "fixture-pi", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 2, model: "fixture-pi", choices: [{ index: 0, delta: { role: "assistant", content: "All good." }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 2, model: "fixture-pi", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
  const llmPort = (llmServer.address() as AddressInfo).port;

  const plugin = makeFixturePlugin("fixture-mobile", [makeDevice("fixture-mobile", "mob-1", "android")]);
  const controller = new SessionController({
    sessionId: "sess-ext-pi",
    pluginId: parsePluginId("fixture-mobile"),
    deviceId: parseDeviceId("mob-1"),
    platform: "android",
    cwd: tmpDir,
    sessionDir: path.join(tmpDir, "sessions"),
    mediaRoot: path.join(tmpDir, "media"),
    port: {
      pluginId: parsePluginId("fixture-mobile"),
      providerKind: "in-process",
      isLoopback: true,
      getManifest: async () => plugin.manifest,
      listDevices: () => plugin.listDevices(),
      lease: (id, req) => plugin.lease(id, req),
      releaseLease: (id, lid) => plugin.releaseLease(id, lid),
      screenshot: (id) => plugin.screenshot(id),
      sendInput: (id, ev, gen) => plugin.sendInput(id, ev, gen),
      listTools: (id) => plugin.listTools(id),
      callTool: (id, tk, tn, args) => plugin.callTool(id, tk, tn, args),
      openStream: (id, sub) => plugin.openStream(id, sub),
      stop: () => plugin.stop(),
    },
    toolDispatcher: {} as never,
    llmConfig: { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: "fixture-pi", apiKey: "sk-local", statefulKvCache: false },
    runSkydive: async () => {
      throw new Error("unused");
    },
    onTurnEnd: () => {
      onTurnEndCount += 1;
    },
    getDefaultSkydiveConfig: () => ({ runsDir: tmpDir, ospBaseUrl: "http://127.0.0.1:19999", llm: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: "fixture-pi" } }),
    piExtension: {
      wrapSessionFetch: (baseFetch, ctx) => ({
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("x-wrapped-session", ctx.sessionId);
          return baseFetch(input, { ...init, headers });
        },
        flush: () => {
          flushCount += 1;
          if (throwSyncOnFlush) throw new Error("sync flush boom");
        },
        dispose: () => { disposeCount += 1; },
      }),
      buildSystemPromptAppendix: (ctx) => `Extension Appendix for ${ctx.pluginId}:${ctx.deviceId}`,
      registerHostTools: () => {
        const tool: HostToolDefinition = {
          name: "fixture_echo", label: "Fixture Echo", description: "Echoes a test message",
          parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
          execute: async (_id, params) => {
            customToolCalls += 1;
            return { content: [{ type: "text", text: `echoed:${String(params.msg ?? "")}` }], details: { ok: true } };
          },
        };
        return [tool];
      },
    },
  });

  try {
    await controller.enqueueTurn({ prompt: "Run fixture_echo" });
    assert.equal(customToolCalls, 1);
    assert.equal(flushCount, 1);
    assert.equal(onTurnEndCount, 1);
    assert.equal(disposeCount, 0);
    assert.ok(seenHeaders.every((h) => h === "sess-ext-pi"));
    assert.ok(seenSystemPrompts[0]?.includes("Extension Appendix for fixture-mobile:mob-1"));
    assert.ok(seenSystemPrompts[0]?.includes("fixture_echo"));

    // Synchronous flush() error must never skip onTurnEnd or leave isTurnActive stuck true.
    throwSyncOnFlush = true;
    await controller.enqueueTurn({ prompt: "Second turn with sync flush throw" });
    assert.equal(flushCount, 2);
    assert.equal(onTurnEndCount, 2);
    assert.equal(controller.isTurnActive, false);

    await controller.dispose();
    assert.equal(disposeCount, 1);
  } finally {
    await controller.dispose().catch(() => {});
    await new Promise<void>((resolve) => llmServer.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildSkydiveCliArgs forwards optional OSP web fixture and targetGeneration flags", () => {
  const argv = buildSkydiveCliArgs(
    {
      platform: "web",
      ospBaseUrl: "http://127.0.0.1:19627",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("web-1"),
      prompt: "Verify page",
      runsDir: "/tmp/runs",
      llm: { baseUrl: "http://127.0.0.1:8080/v1", model: "test-vlm" },
      cookiesFile: "/tmp/cookies.json",
      headersFile: "/tmp/headers.json",
      headers: { "X-Test": "1", "X-Env": "staging" },
      httpMockFiles: ["/tmp/mock1.json", "/tmp/mock2.json"],
      targetGeneration: parseGenerationId(4),
    },
    "/tmp/goal.txt",
    "run_1",
  );
  assert.ok(argv.includes("--cookies-file") && argv[argv.indexOf("--cookies-file") + 1] === "/tmp/cookies.json");
  assert.ok(argv.includes("--headers-file") && argv[argv.indexOf("--headers-file") + 1] === "/tmp/headers.json");
  assert.deepEqual(
    argv.filter((_, idx) => idx > 0 && argv[idx - 1] === "--header"),
    ["X-Test: 1", "X-Env: staging"],
  );
  assert.deepEqual(
    argv.filter((_, idx) => idx > 0 && argv[idx - 1] === "--http-mock"),
    ["/tmp/mock1.json", "/tmp/mock2.json"],
  );
  assert.ok(argv.includes("--target-generation") && argv[argv.indexOf("--target-generation") + 1] === "4");
});

test("runSkydiveCase rechecks abort signal after async resolveLaunch and skips spawning subprocess", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-abort-launch-"));
  const abortController = new AbortController();
  const markerFile = path.join(tmpDir, "spawned-marker.txt");
  const scriptPath = path.join(tmpDir, "should-not-run.mjs");
  await writeFile(scriptPath, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran");`, "utf8");
  try {
    const res = await runSkydiveCase({
      platform: "web",
      ospBaseUrl: "http://127.0.0.1:19627",
      pluginId: parsePluginId("chrome-cdp"),
      deviceId: parseDeviceId("web-1"),
      prompt: "Abort during resolveLaunch",
      runsDir: tmpDir,
      llm: { baseUrl: "http://127.0.0.1:8080/v1", model: "test-vlm" },
      signal: abortController.signal,
      resolveLaunch: async () => {
        abortController.abort();
        return { python: process.execPath, argv: [scriptPath] };
      },
    });
    assert.equal(res.status, "interrupted");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(markerFile), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
