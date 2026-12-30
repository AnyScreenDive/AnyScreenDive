import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  await (await import("node:fs/promises")).mkdir(workbenchDir, { recursive: true });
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
