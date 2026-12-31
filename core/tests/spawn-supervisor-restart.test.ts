import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { SpawnSupervisor } from "../src/plugins/spawn-supervisor.ts";
import { withDriverResilience } from "../src/plugins/resilience.ts";
import { OspHttpError } from "../src/plugins/types.ts";

test("SpawnSupervisor survives child SIGKILL, restarts on new port/token, and serves through the same handle", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-spawn-restart-"));
  const manifestFile = path.join(dir, "anyscreendive-plugin.json");
  const scriptFile = path.join(dir, "provider.mjs");
  const logFile = path.join(dir, "provider.log");
  const pluginId = parsePluginId("restart-probe");

  await writeFile(manifestFile, "{}", { mode: 0o600 });
  await writeFile(
    scriptFile,
    `#!/usr/bin/env ${process.execPath}
import http from "node:http";
const token = process.env.ANYSCREENDIVE_OSP_TOKEN;
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + token) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, errorCode: "UNAUTHORIZED", error: "bad token" }));
    return;
  }
  const send = (obj) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.url === "/manifest") {
    return send({ ospVersion: "1", pluginId: "restart-probe", name: "Restart Probe", version: "1.0.0" });
  }
  if (req.url === "/devices") {
    return send({
      devices: [{
        id: "dev-" + process.pid,
        name: "Device " + process.pid,
        platform: "desktop",
        state: "available",
        capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 640, nativeHeight: 480 },
      }],
    });
  }
  if (req.url?.startsWith("/devices/") && req.url.endsWith("/tools/t/ping")) {
    return send({
      ok: true,
      summary: "pong",
      data: {
        pid: process.pid,
        pluginIdEnv: process.env.ANYSCREENDIVE_PLUGIN_ID,
        dataDirEnv: process.env.ANYSCREENDIVE_PLUGIN_DATA_DIR,
        configDirEnv: process.env.ANYSCREENDIVE_CONFIG_DIR,
        pyUnbuf: process.env.PYTHONUNBUFFERED,
      },
    });
  }
  res.writeHead(404); res.end();
});
    server.listen(0, "127.0.0.1", () => {
  process.stdout.write("pre-ready diagnostic line\\n");
  process.stdout.write(JSON.stringify({ osp: "ready", port: server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => server.close(() => process.exit(0)));
`,
    { mode: 0o700 },
  );
  await chmod(dir, 0o700);

  const dataDir = path.join(dir, "plugin-data");
  const configDir = path.join(dir, "config");
  const spawnedPids: number[] = [];
  const supervisor = new SpawnSupervisor({
    manifest: {
      ospVersion: "1",
      id: pluginId,
      name: "Restart Probe",
      mode: "spawn-provider",
      runtime: "node",
      command: "./provider.mjs",
      readyTimeoutMs: 5_000,
    },
    pluginDir: dir,
    manifestFile,
    logFile,
    dataDir,
    configDir,
    logger: { info() {}, warn() {}, error() {} },
    hooks: {
      onChildSpawned: (rec) => {
        spawnedPids.push(rec.pid);
      },
    },
  });
  const handle = withDriverResilience(supervisor, { listDevicesTimeoutMs: 1_500 });

  try {
    await supervisor.start();
    const firstDevices = await handle.listDevices();
    assert.equal(firstDevices.length, 1);
    const firstPid = spawnedPids[0];
    assert.ok(firstPid);
    assert.equal(firstDevices[0].id, `dev-${firstPid}`);

    // Crash the child with SIGKILL
    process.kill(firstPid, "SIGKILL");

    // Immediately while restarting, handle should report 503 DEVICE_NOT_READY (once exit is observed)
    const deadline = Date.now() + 5_000;
    let restarted = false;
    while (Date.now() < deadline) {
      if (supervisor.getStatus().status === "degraded") {
        await assert.rejects(
          () => supervisor.listDevices(),
          (err: unknown) => err instanceof OspHttpError && err.status === 503 && err.errorCode === "DEVICE_NOT_READY",
        );
      }
      if (spawnedPids.length >= 2 && supervisor.getStatus().status === "healthy") {
        restarted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(restarted, true, "spawn-provider did not auto-restart within 5s");
    const secondPid = spawnedPids[1];
    assert.notEqual(secondPid, firstPid);

    // Same registered handle must transparently route to the new port/token
    const secondDevices = await handle.listDevices();
    assert.equal(secondDevices[0].id, `dev-${secondPid}`);
    const toolResp = await handle.callTool(parseDeviceId(`dev-${secondPid}`), "t", "ping", { args: {} });
    assert.equal(toolResp.ok, true);
    assert.equal(toolResp.data?.pid, secondPid);
    assert.equal(toolResp.data?.pluginIdEnv, "restart-probe");
    assert.equal(toolResp.data?.dataDirEnv, dataDir);
    assert.equal(toolResp.data?.configDirEnv, configDir);
    assert.equal(toolResp.data?.pyUnbuf, "1");
    await handle.stop();
    const { readFile } = await import("node:fs/promises");
    const logText = await readFile(logFile, "utf8");
    assert.match(logText, /pre-ready diagnostic line/);

    // Verify HttpOspPluginAdapter.stop({ closeSinks: false, reconnectingMessage }) preserves viewer sink.
    const { HttpOspPluginAdapter } = await import("../src/plugins/http-provider-adapter.ts");
    const { WebSocketServer } = await import("ws");
    const httpMod = await import("node:http");
    const srv = httpMod.createServer((_q, r) => { r.writeHead(404); r.end(); });
    const wss = new WebSocketServer({ server: srv, path: "/devices/d1/stream" });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const port = (srv.address() as { port: number }).port;
    const adp = new HttpOspPluginAdapter({
      pluginId, providerKind: "spawn-provider", baseUrl: `http://127.0.0.1:${port}`,
    });
    const events: Record<string, unknown>[] = [];
    let sinkClosed = false;
    try {
      await adp.openStream(parseDeviceId("d1"), {
        sendBinary() {}, sendJson: (m) => events.push(m), close: () => { sinkClosed = true; },
      });
      await adp.stop({ closeSinks: false, reconnectingMessage: "restarting" });
      assert.equal(sinkClosed, false);
      assert.equal(events.some((e) => e.errorCode === "STREAM_RECONNECTING"), true);
    } finally {
      await new Promise<void>((res) => wss.close(() => srv.close(() => res())));
    }
  } finally {
    await handle.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
