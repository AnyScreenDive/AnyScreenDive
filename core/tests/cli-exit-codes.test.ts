import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";
import { writeAppControl } from "../src/config/paths.ts";
import { EXIT_ERROR, EXIT_NEEDS_INPUT, EXIT_OK, EXIT_USAGE, runCli } from "../src/cli/index.ts";

let tmpDir = "";
let server: http.Server;
let mode: "pass" | "inconclusive" | "needs_input" | "stuck" = "pass";

async function invokeCli(args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    dataDir: tmpDir,
    configDir: tmpDir,
    ephemeral: true,
    versionInfo: { version: "0.1.0", build: "0.1.0" },
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-cli-"));
  server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/health") {
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          port: (server.address() as AddressInfo).port,
          channel: "release",
          version: "0.1.0",
          coreVersion: "0.1.0",
          build: "0.1.0",
          coreBuild: "0.1.0",
          startedAt: toIsoTimestampUtc(Date.now()),
          uptimeSec: 1,
          rssMB: 10,
          heapUsedMB: 5,
          piLoaded: false,
          activeTasks: 0,
          activeLeases: 0,
          activePlugins: 0,
          onlineDeviceCount: 0,
          attachedClients: 0,
          eventLoopDelayMs: { min: 0, mean: 0, max: 0, p50: 0, p95: 0, p99: 0 },
        }),
      );
      return;
    }
    if (req.url === "/api/v1/devices") {
      res.end(JSON.stringify({ ok: true, devices: [{ id: "dev-1", name: "Demo", platform: "web", state: "available" }] }));
      return;
    }
    if (req.url === "/api/v1/plugins") {
      res.end(JSON.stringify({ ok: true, plugins: [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/tasks") {
      if (mode === "needs_input") {
        res.statusCode = 202;
        res.end(
          JSON.stringify({
            ok: true,
            task: {
              taskId: "t-3",
              pluginId: "demo-plug",
              deviceId: "dev-1",
              sessionId: "sess-3",
              status: "needs_input",
              pendingQuestion: {
                requestId: "q-1",
                kind: "text",
                title: "OTP",
                prompt: "Enter verification code",
              },
              isTerminal: false,
            },
          }),
        );
        return;
      }
      res.statusCode = 202;
      res.end(
        JSON.stringify({
          ok: true,
          task: {
            taskId: mode === "pass" ? "t-0" : mode === "stuck" ? "t-stuck" : "t-1",
            pluginId: "demo-plug",
            deviceId: "dev-1",
            sessionId: "sess-1",
            status: mode === "pass" ? "completed" : mode === "stuck" ? "running" : "inconclusive",
            ...(mode === "stuck" ? {} : { outcome: mode === "pass" ? "pass" : "inconclusive" }),
            isTerminal: mode !== "stuck",
          },
        }),
      );
      return;
    }
    if (req.url === "/api/v1/tasks/t-stuck") {
      res.end(
        JSON.stringify({
          ok: true,
          task: { taskId: "t-stuck", pluginId: "demo-plug", deviceId: "dev-1", status: "running", isTerminal: false },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await writeAppControl(path.join(tmpDir, "app-control.json"), {
    pid: process.pid,
    port,
    bindHost: "127.0.0.1",
    token: "test-token",
    channel: "release",
    version: "0.1.0",
    coreVersion: "0.1.0",
    coreBuild: "0.1.0",
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmpDir, { recursive: true, force: true });
});

test("CLI returns exact exit codes 0, 1, 2, 3 with structured JSON", async () => {
  const okDevs = await invokeCli(["devices", "list", "--json"]);
  assert.equal(okDevs.code, EXIT_OK);
  assert.equal(JSON.parse(okDevs.stdout).devices[0].id, "dev-1");

  mode = "pass";
  const passRun = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--json"]);
  assert.equal(passRun.code, EXIT_OK);

  mode = "inconclusive";
  const incRun = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--json"]);
  assert.equal(incRun.code, EXIT_ERROR);

  const badUsage = await invokeCli(["devices", "add", "--plugin", "BAD:ID", "--config-json", "{", "--json"]);
  assert.equal(badUsage.code, EXIT_USAGE);

  mode = "needs_input";
  const needs = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--json"]);
  assert.equal(needs.code, EXIT_NEEDS_INPUT);
  const needsJson = JSON.parse(needs.stdout) as { status: string; sessionId: string; pendingQuestion: { title: string } };
  assert.equal(needsJson.status, "needs_input");
  assert.equal(needsJson.sessionId, "sess-3");
  assert.equal(needsJson.pendingQuestion.title, "OTP");

  mode = "stuck";
  const timedOut = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--timeout", "0.2", "--json"]);
  assert.equal(timedOut.code, EXIT_ERROR);
  const timeoutJson = JSON.parse(timedOut.stdout) as { ok: boolean; errorCode?: string; error?: string };
  assert.equal(timeoutJson.ok, false);
  assert.equal(timeoutJson.errorCode, "TASK_POLL_TIMEOUT");
  assert.match(timeoutJson.error ?? "", /Timed out/);

  const doc = await invokeCli(["doctor", "--json"]);
  const docJson = JSON.parse(doc.stdout) as { ok: boolean; checks: Array<{ id: string; ok: boolean }> };
  assert.equal(doc.code, docJson.ok ? EXIT_OK : EXIT_ERROR);
  assert.ok(docJson.checks.some((c) => c.id === "node"));
  assert.ok(docJson.checks.some((c) => c.id === "python"));
  assert.ok(docJson.checks.some((c) => c.id === "llm"));
});
