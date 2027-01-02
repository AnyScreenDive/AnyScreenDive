import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";
import { readBundledCoreVersion, writeAppControl } from "../src/config/paths.ts";
import { resolveAdbEnvCandidates } from "../src/config/runtimes.ts";
import { EXIT_ERROR, EXIT_NEEDS_INPUT, EXIT_OK, EXIT_USAGE, runCli } from "../src/cli/index.ts";
import { DaemonClient, isTransientTransportError } from "../src/cli/daemon-client.ts";
import { formatPythonImportHint, probeBinary, resolveDoctorLlmStatus } from "../src/cli/commands/doctor.ts";

let tmpDir = "";
let server: http.Server;
let mode: "pass" | "inconclusive" | "needs_input" | "stuck" = "pass";
let stopHits = 0;
let lastSessionShowUrl = "";
let lastTaskPostBody: Record<string, unknown> | null = null;

function makeHealth(port: number) {
  return {
    ok: true,
    pid: process.pid,
    port,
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
  };
}

async function writeControl(dataDir: string, port: number, extra: Record<string, unknown> = {}) {
  await writeAppControl(path.join(dataDir, "app-control.json"), {
    pid: process.pid,
    port,
    bindHost: "127.0.0.1",
    token: "test-token",
    channel: "release",
    version: "0.1.0",
    coreVersion: "0.1.0",
    coreBuild: "0.1.0",
    ...extra,
  });
}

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
      res.end(JSON.stringify(makeHealth((server.address() as AddressInfo).port)));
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
    if (req.url?.startsWith("/api/v1/sessions/sess-media")) {
      lastSessionShowUrl = req.url;
      res.end(JSON.stringify({ ok: true, session: { sessionId: "sess-media", title: "Media" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/tasks") {
      let bodyText = "";
      req.on("data", (chunk) => { bodyText += String(chunk); });
      req.on("end", () => {
        try {
          lastTaskPostBody = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          lastTaskPostBody = null;
        }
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
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/tasks/stop") {
      stopHits += 1;
      res.end(JSON.stringify({ ok: true, wasRunning: true }));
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
  await writeControl(tmpDir, (server.address() as AddressInfo).port);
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
  assert.equal(JSON.parse(badUsage.stdout).ok, false);
  const st = await invokeCli(["status", "--json"]);
  assert.equal(st.code, EXIT_OK);
  assert.equal(JSON.parse(st.stdout).ok, true);
  assert.deepEqual(resolveAdbEnvCandidates({ ADB_PATH: "/1", ANYSCREENDIVE_ADB_PATH: "/2", ANDROID_ADB_BIN: "/3", ADB_BIN: "/4" }), ["/1", "/2", "/3", "/4"]);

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
  assert.equal(stopHits, 1);

  const doc = await invokeCli(["doctor", "--json"]);
  const docJson = JSON.parse(doc.stdout) as { ok: boolean; checks: Array<{ id: string; ok: boolean }> };
  assert.equal(doc.code, docJson.ok ? EXIT_OK : EXIT_ERROR);
  assert.ok(docJson.checks.some((c) => c.id === "node"));
  assert.ok(docJson.checks.some((c) => c.id === "python"));
  assert.ok(docJson.checks.some((c) => c.id === "llm"));
});

test("isTransientTransportError classifies timeouts and socket errors", () => {
  assert.equal(
    isTransientTransportError(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    true,
  );
  assert.equal(
    isTransientTransportError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" })),
    true,
  );
  assert.equal(
    isTransientTransportError(
      Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" }),
    ),
    true,
  );
  assert.equal(isTransientTransportError(new Error("bad request")), false);
});

test("DaemonClient tolerates slow (>1.5s) health checks and caches live endpoints without spawning", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-cli-slow-health-"));
  let healthHits = 0;
  let port = 0;
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/health") {
      healthHits += 1;
      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.end(JSON.stringify(makeHealth(port)));
      }, 2_000);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    if (req.url === "/api/v1/tasks/t-cached") {
      res.end(
        JSON.stringify({
          ok: true,
          task: { taskId: "t-cached", pluginId: "demo-plug", deviceId: "dev-1", status: "running", isTerminal: false },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
  try {
    await writeControl(tmpDir, port);
    const client = new DaemonClient({
      dataDir: tmpDir,
      configDir: tmpDir,
      channel: "release",
      preferredPort: 0,
      ephemeral: false,
      expectedCoreVersion: "0.1.0",
      expectedCoreBuild: "0.1.0",
    });

    // Optional timeoutMs is honored for callers that need a tighter bound.
    const timedOut = await client.fetchHealth(
      { bindHost: "127.0.0.1", port, protocol: "http" },
      { timeoutMs: 100 },
    );
    assert.equal(timedOut, null);
    healthHits = 0;

    const endpoint = await client.ensureCoreRunning();
    assert.equal(endpoint.pid, process.pid);
    assert.equal(endpoint.port, port);
    assert.equal(healthHits, 1);
    assert.equal(existsSync(path.join(tmpDir, "core-daemon.log")), false);

    // Cached live endpoint avoids repeated /api/v1/health probes during polling.
    const first = await client.requestJson<{ ok: boolean; task: { taskId: string } }>("GET", "/api/v1/tasks/t-cached");
    const second = await client.requestJson<{ ok: boolean; task: { taskId: string } }>("GET", "/api/v1/tasks/t-cached");
    assert.equal(first.task.taskId, "t-cached");
    assert.equal(second.task.taskId, "t-cached");
    assert.equal(healthHits, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("ensureCoreRunning preserves live remote/HTTPS endpoints when health probes fail", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-cli-remote-health-"));
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  try {
    await writeControl(tmpDir, closedPort, {
      bindHost: "0.0.0.0",
      protocol: "https",
      token: "remote-token",
    });
    const baseOpts = {
      dataDir: tmpDir,
      configDir: tmpDir,
      channel: "release" as const,
      preferredPort: 0,
      expectedCoreVersion: "0.1.0",
      expectedCoreBuild: "0.1.0",
    };

    const daemon = new DaemonClient({ ...baseOpts, ephemeral: false });
    const endpoint = await daemon.ensureCoreRunning();
    assert.equal(endpoint.pid, process.pid);
    assert.equal(endpoint.port, closedPort);
    assert.equal(endpoint.protocol, "https");
    assert.equal(endpoint.bindHost, "0.0.0.0");
    assert.equal(existsSync(path.join(tmpDir, "core-daemon.log")), false);

    const ephemeral = new DaemonClient({ ...baseOpts, ephemeral: true });
    const ephemeralEndpoint = await ephemeral.ensureCoreRunning();
    assert.equal(ephemeralEndpoint.pid, process.pid);
    assert.equal(ephemeralEndpoint.port, closedPort);
    assert.equal(existsSync(path.join(tmpDir, "core-daemon.log")), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("sessions show --no-media forwards includeMedia=false and CLI drains large piped JSON", async () => {
  const noMedia = await invokeCli(["sessions", "show", "sess-media", "--json", "--no-media"]);
  assert.equal(noMedia.code, EXIT_OK);
  assert.match(lastSessionShowUrl, /includeMedia=false/);
  const full = await invokeCli(["sessions", "show", "sess-media", "--json"]);
  assert.equal(full.code, EXIT_OK);
  assert.doesNotMatch(lastSessionShowUrl, /includeMedia/);

  const bigDir = await mkdtemp(path.join(os.tmpdir(), "asd-cli-drain-"));
  const versionInfo = readBundledCoreVersion();
  const drainServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/health") {
      res.end(
        JSON.stringify({
          ...makeHealth((drainServer.address() as AddressInfo).port),
          version: versionInfo.version,
          coreVersion: versionInfo.version,
          build: versionInfo.build,
          coreBuild: versionInfo.build,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/v1/sessions/sess-big")) {
      res.end(JSON.stringify({ ok: true, session: { sessionId: "sess-big", title: "Big", blob: "x".repeat(300_000) } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  await new Promise<void>((resolve) => drainServer.listen(0, "127.0.0.1", () => resolve()));
  const drainPort = (drainServer.address() as AddressInfo).port;
  try {
    await writeControl(bigDir, drainPort, {
      version: versionInfo.version,
      coreVersion: versionInfo.version,
      coreBuild: versionInfo.build,
    });
    const cliEntry = fileURLToPath(new URL("../src/cli/index.ts", import.meta.url));
    const child = spawn(process.execPath, [cliEntry, "sessions", "show", "sess-big", "--json", "--ephemeral"], {
      env: {
        ...process.env,
        ANYSCREENDIVE_DATA_DIR: bigDir,
        ANYSCREENDIVE_CONFIG_DIR: bigDir,
        ANYSCREENDIVE_CHANNEL: "release",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const stdout = Buffer.concat(chunks).toString("utf8");
    assert.equal(exitCode, 0, stderr);
    assert.ok(Buffer.byteLength(stdout, "utf8") > 300_000);
    const parsed = JSON.parse(stdout) as { session: { blob: string } };
    assert.equal(parsed.session.blob.length, 300_000);
  } finally {
    await new Promise<void>((resolve) => drainServer.close(() => resolve()));
    await rm(bigDir, { recursive: true, force: true });
  }
});

test("task run polling tolerates transient poll failures and completes cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-cli-poll-resilience-"));
  let healthHits = 0;
  let pollAttempts = 0;
  let port = 0;
  const taskBase = { taskId: "t-transient", pluginId: "demo-plug", deviceId: "dev-1", sessionId: "sess-1" };
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/health") {
      healthHits += 1;
      res.end(JSON.stringify(makeHealth(port)));
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/tasks") {
      res.statusCode = 202;
      res.end(JSON.stringify({ ok: true, task: { ...taskBase, status: "running", isTerminal: false } }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/tasks/t-transient") {
      pollAttempts += 1;
      if (pollAttempts === 1) {
        req.socket.destroy();
        return;
      }
      if (pollAttempts === 2) {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, error: "Core busy" }));
        return;
      }
      if (pollAttempts === 3) {
        res.end(JSON.stringify({ ok: true, task: { ...taskBase, status: "running", isTerminal: false } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, task: { ...taskBase, status: "completed", outcome: "pass", isTerminal: true } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
  try {
    await writeControl(tmpDir, port);
    let stdout = "";
    let stderr = "";
    const code = await runCli(
      ["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--json"],
      {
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
      },
    );
    assert.equal(code, EXIT_OK, stderr);
    const parsed = JSON.parse(stdout) as { ok: boolean; status: string; outcome?: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.outcome, "pass");
    assert.equal(pollAttempts, 4);
    assert.equal(healthHits, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CLI validates --host-tools and forwards hostToolsMode to POST /api/v1/tasks", async () => {
  const invalid = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--host-tools", "bogus", "--json"]);
  assert.equal(invalid.code, EXIT_USAGE);
  mode = "pass";
  lastTaskPostBody = null;
  const ok = await invokeCli(["task", "run", "--plugin", "demo-plug", "--device", "dev-1", "--prompt", "hi", "--host-tools", "artifacts-only", "--json"]);
  assert.equal(ok.code, EXIT_OK);
  assert.equal((lastTaskPostBody as Record<string, unknown> | null)?.hostToolsMode, "artifacts-only");
});

test("ensureCoreRunning rejects recycled-PID startToken immediately and refuses dead loopback endpoints", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "asd-cli-stale-token-"));
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  try {
    // 1. Mismatched startToken on live PID (PID reuse) must fail fast without 15.5s stall and clean stale control file.
    await writeControl(tmp, closedPort, { startToken: "stale-recycled-pid-token" });
    const staleClient = new DaemonClient({
      dataDir: tmp,
      configDir: tmp,
      channel: "release",
      preferredPort: 0,
      ephemeral: true,
      expectedCoreVersion: "0.1.0",
      expectedCoreBuild: "0.1.0",
    });
    const t0 = performance.now();
    assert.equal(await staleClient.discoverRunningCore(), null);
    await assert.rejects(() => staleClient.ensureCoreRunning(), /Core is not running/);
    assert.ok(performance.now() - t0 < 2_500, "recycled-PID startToken check must fail fast");
    assert.equal(existsSync(path.join(tmp, "app-control.json")), false);

    // 2. Unresponsive plain loopback HTTP endpoint (without startToken) must NOT be returned as healthy.
    await writeControl(tmp, closedPort);
    const deadLoopback = new DaemonClient({
      dataDir: tmp,
      configDir: tmp,
      channel: "release",
      preferredPort: 0,
      ephemeral: false,
      expectedCoreVersion: "0.1.0",
      expectedCoreBuild: "0.1.0",
    });
    await assert.rejects(() => deadLoopback.ensureCoreRunning(), /unresponsive/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("doctor helpers capture stderr/timeout/ENOENT, PEP-668 venv hints, and standard provider env vars", async () => {
  const missing = await probeBinary("definitely-not-a-real-binary-xyz-v14b", ["--version"]);
  assert.equal(missing.ok, false);
  assert.equal(missing.notFound, true);
  assert.equal(missing.timedOut, false);

  const failed = await probeBinary(process.execPath, ["-e", 'console.error("ModuleNotFoundError: No module named skydive_ext"); process.exit(1);']);
  assert.equal(failed.ok, false);
  assert.equal(failed.notFound, false);
  assert.equal(failed.timedOut, false);
  assert.match(failed.errorSummary ?? "", /ModuleNotFoundError: No module named skydive_ext/);

  const slow = await probeBinary(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], undefined, 150);
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true);

  assert.match(formatPythonImportHint("linux"), /python3 -m venv skydive\/\.venv && skydive\/\.venv\/bin\/pip install/);
  assert.match(formatPythonImportHint("win32"), /python -m venv skydive\\\.venv/);

  const openaiEnv = resolveDoctorLlmStatus(null, { OPENAI_API_KEY: "sk-test-demo", OPENAI_MODEL: "gpt-4o-mini" });
  assert.equal(openaiEnv.ok, true);
  assert.match(openaiEnv.detail, /env: OPENAI_API_KEY.*gpt-4o-mini/);

  const anthropicEnv = resolveDoctorLlmStatus(null, { ANTHROPIC_API_KEY: "sk-ant-demo" });
  assert.equal(anthropicEnv.ok, true);
  assert.match(anthropicEnv.detail, /anthropic.*ANTHROPIC_API_KEY/);

  const ollamaEnv = resolveDoctorLlmStatus(null, { OLLAMA_HOST: "http://127.0.0.1:11434" });
  assert.equal(ollamaEnv.ok, true);
  assert.match(ollamaEnv.detail, /OLLAMA_HOST/);

  const unconfigured = resolveDoctorLlmStatus(null, {});
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.detail, "not configured");

  // Running doctor with empty PATH (no fc-list) reports fc-list unavailable instead of false "not found".
  if (process.platform === "linux") {
    const emptyBinDir = await mkdtemp(path.join(os.tmpdir(), "asd-doctor-nofclist-"));
    try {
      let stdout = "";
      await runCli(["doctor", "--json"], {
        dataDir: emptyBinDir,
        configDir: emptyBinDir,
        ephemeral: true,
        platform: "linux",
        env: { PATH: emptyBinDir, OPENAI_API_KEY: "sk-test-demo" },
        stdout: (s) => { stdout += s; },
        stderr: () => {},
      });
      const parsed = JSON.parse(stdout) as { checks: Array<{ id: string; ok: boolean; detail: string }> };
      const zhFonts = parsed.checks.find((c) => c.id === "zh-fonts");
      const llm = parsed.checks.find((c) => c.id === "llm");
      assert.ok(zhFonts && /fc-list unavailable/i.test(zhFonts.detail), `unexpected zh-fonts detail: ${zhFonts?.detail}`);
      assert.ok(llm && llm.ok === true && /OPENAI_API_KEY/.test(llm.detail), `unexpected llm check: ${JSON.stringify(llm)}`);
    } finally {
      await rm(emptyBinDir, { recursive: true, force: true });
    }
  }
});

test("DaemonClient refuses SIGTERM when endpoint startToken is missing", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "asd-cli-notok-"));
  const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  let port = 0;
  const srv = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/health") {
      res.end(JSON.stringify({ ...makeHealth(port), pid: victim.pid, coreVersion: "0.0.1" }));
      return;
    }
    res.statusCode = 503;
    res.end(JSON.stringify({ ok: false, error: "busy" }));
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  port = (srv.address() as AddressInfo).port;
  try {
    await writeControl(tmp, port, { pid: victim.pid, coreVersion: "0.0.1" });
    const client = new DaemonClient({
      dataDir: tmp, configDir: tmp, channel: "release", preferredPort: 0,
      ephemeral: false, expectedCoreVersion: "0.1.0", expectedCoreBuild: "0.1.0",
    });
    assert.equal(await client.stopCore(), false);
    assert.equal(victim.exitCode, null);
    await assert.rejects(() => client.ensureCoreRunning(), /startToken/i);
    assert.equal(victim.exitCode, null);
  } finally {
    victim.kill("SIGKILL");
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  }
});
