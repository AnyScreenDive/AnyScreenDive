import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCoreControl, runCliTask, callDeviceTool } from "../sdk/cli-driver.mjs";
import { runSuite, loadTaskRecords } from "../sdk/index.mjs";
import { startHarRecording } from "../sdk/har-recorder.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = { pluginId: "chrome-cdp", deviceId: "dev-1" };

const FAKE_CLI = `import fs from "node:fs";
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
function main() {
  if (argv[0] === "sessions" && argv[1] === "show") {
    const sid = argv[2] ?? "unknown";
    if (process.env.FAKE_CLI_LOG) fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(argv) + "\\n");
    if (argv.includes("--no-media") && process.env.FAKE_CLI_NO_MEDIA_UNSUPPORTED === "1") {
      process.stderr.write("Unknown option '--no-media'\\n");
      return 2;
    }
    if (sid === "sess-truncated") {
      process.stdout.write('{"session":{"sessionId":"sess-truncated","messages":[{"role":"assistant"');
      return 0;
    }
    if (sid === "sess-timeout-empty") {
      process.stdout.write(JSON.stringify({ session: { sessionId: sid, messages: [] } }));
      return 0;
    }
    if (sid === "sess-mt-timeout") {
      process.stdout.write(JSON.stringify({
        session: {
          sessionId: sid,
          messages: [{ role: "assistant", tokenUsage: { input: 50, output: 10 }, toolCalls: [{ id: "t1", toolName: "osp_chrome_cdp_navigate", status: "done" }] }],
        },
      }));
      return 0;
    }
    process.stdout.write(JSON.stringify({ session: { sessionId: sid, messages: [{ role: "assistant", tokenUsage: { input: 10, output: 5, cached: 5 }, toolCalls: [] }] } }));
    return 0;
  }
  if (argv[0] === "task" && argv[1] === "run") {
    const promptFile = flag("--prompt-file");
    const answerFile = flag("--answer-file");
    const sessionId = flag("--session-id");
    const prompt = promptFile ? fs.readFileSync(promptFile, "utf8") : "";
    const scenario = (prompt.match(/SCENARIO:([a-z0-9_-]+)/i)?.[1] ?? process.env.FAKE_CLI_SCENARIO ?? "exit0").toLowerCase();
    const emit = (obj, code) => { process.stdout.write(JSON.stringify(obj)); return code; };
    if (sessionId) {
      const answer = answerFile && fs.existsSync(answerFile) ? fs.readFileSync(answerFile, "utf8") : "";
      if (sessionId === "sess-mt-timeout") {
        return emit({ status: "failed", sessionId, outcome: "timeout", error: "Timed out waiting 240s for task." }, 1);
      }
      return emit({ status: "completed", sessionId, outcome: "pass", assistantText: "resumed:" + answer, args: argv }, 0);
    }
    if (scenario === "sigterm_flush") {
      process.on("SIGTERM", () => {
        process.stdout.write(JSON.stringify({ status: "cancelled", sessionId: "sess-term", outcome: "fail", assistantText: "flushed-on-sigterm" }));
        process.exit(1);
      });
      if (process.env.FAKE_CLI_READY) fs.writeFileSync(process.env.FAKE_CLI_READY, "ready");
      setInterval(() => {}, 1000);
      return;
    }
    if (scenario === "mt_timeout") return emit({ status: "needs_input", sessionId: "sess-mt-timeout", outcome: "needs_input", pendingQuestion: { id: "q1", prompt: "Continue?" }, assistantText: "waiting" }, 3);
    if (scenario === "exit1") return emit({ status: "failed", sessionId: "sess-1", outcome: "fail", error: "task failed deliberately", assistantText: "failed run" }, 1);
    if (scenario === "exit2") return emit({ status: "error", error: "bad arguments", outcome: "error" }, 2);
    if (scenario === "busy") return emit({ status: "failed", sessionId: "sess-busy", errorCode: "DEVICE_BUSY", error: "device busy", outcome: "fail" }, 1);
    if (scenario === "busy_stderr") { process.stderr.write("request failed: HTTP 409 device is busy\\n"); process.stdout.write(JSON.stringify({ status: "failed", sessionId: "sess-busy2" })); return 1; }
    if (scenario === "exit3") return emit({ status: "needs_input", sessionId: "sess-3", outcome: "needs_input", pendingQuestion: { id: "q1", prompt: "Proceed with write?" }, assistantText: "waiting for consent", taskId: "cli-task-3" }, 3);
    if (scenario === "truncated") return emit({ status: "completed", sessionId: "sess-truncated", outcome: "pass", assistantText: "completed task" }, 0);
    if (scenario === "timeout_flush") return emit({ status: "failed", sessionId: "sess-timeout-empty", outcome: "timeout", error: "Timed out waiting 240s for task." }, 1);
    return emit({ status: "completed", sessionId: "sess-0", runId: "run-0", taskId: "cli-task-0", outcome: "pass", assistantText: "completed task", nodeExtraCa: process.env.NODE_EXTRA_CA_CERTS ?? null }, 0);
  }
  console.error("unexpected args", argv);
  return 2;
}
process.exitCode = main();
`;

async function makeTempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeFakeCli(t) {
  const dir = await makeTempDir(t, "asd-fake-cli-");
  const cliEntry = path.join(dir, "fake-cli.mjs");
  await fsp.writeFile(cliEntry, FAKE_CLI, "utf8");
  return { cliEntry, dir };
}

function makeSuite(taskRef, hooks) {
  return {
    id: "demo-suite",
    name: "Demo Suite",
    defaultPreset: "curated",
    presets: { curated: { description: "demo" } },
    async listTasks() {
      return taskRef.tasks;
    },
    async prepareTask(task, ctx) {
      hooks.prepare?.push(`${task.id}:${ctx.target.deviceId}`);
      return { state: { flag: "ready" }, cleanup: hooks.cleanup };
    },
    async verifyTask(task, execResult, prepState, ctx) {
      hooks.verify?.push(task.id);
      if (hooks.verifyError) throw new Error(hooks.verifyError);
      if (hooks.verifyTask) return hooks.verifyTask(task);
      assert.equal(prepState.flag, "ready");
      assert.equal(execResult.exitCode, 0);
      assert.equal(ctx.target.pluginId, "chrome-cdp");
      return { passed: true, metricName: "SR", metricValue: 1, reason: "ok" };
    },
  };
}

const makeTask = (id, prompt = "SCENARIO:exit0") => ({
  id, suiteId: "demo-suite", title: `Task ${id}`, track: "official", targetKind: "web", prompt, timeoutSec: 30,
  expectedOutcome: "pass", hasWriteAction: false, requiresSkydiveRun: true, meta: { site: "shop" },
});

function wsFrame(opcode, payload) {
  const data = Buffer.from(payload);
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length]);
  else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  }
  return Buffer.concat([header, data]);
}

function attachWsClient(socket, onText) {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        mask = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + len) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + len));
      buffer = buffer.subarray(offset + len);
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      if (opcode === 0x8) {
        socket.write(wsFrame(0x8, Buffer.alloc(0)));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(wsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) onText(payload.toString("utf8"));
    }
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeSelfSignedCert(dir) {
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "pipe" });
  return { keyPath, certPath };
}

async function startHarCdpServer(t, { httpsOptions, pageUrl, discoveryRequests, upgrades, events }) {
  const sockets = [];
  let port = 0;
  const handler = (req, res) => {
    discoveryRequests.push({ url: req.url, headers: req.headers });
    if (req.url.includes("/devtools/chrome/") && req.url.endsWith("/json/list")) {
      const scheme = httpsOptions ? "wss" : "ws";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{
        type: "page", id: "page-1", url: pageUrl,
        webSocketDebuggerUrl: `${scheme}://127.0.0.1:${port}/devtools/page/page-1`,
      }]));
      return;
    }
    res.writeHead(404);
    res.end();
  };
  const server = httpsOptions ? https.createServer(httpsOptions, handler) : http.createServer(handler);
  server.on("upgrade", (req, socket) => {
    upgrades.push({ url: req.url, headers: req.headers });
    sockets.push(socket);
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    attachWsClient(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.method !== "Network.enable") return;
      socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
      setTimeout(() => {
        for (const event of events) socket.write(wsFrame(0x1, JSON.stringify(event)));
      }, 10);
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return port;
}

test("runCliTask covers exit codes 0, 1, 2 and DEVICE_BUSY detection", async (t) => {
  const { cliEntry } = await makeFakeCli(t);
  const ok = await runCliTask({ id: "t0", prompt: "SCENARIO:exit0" }, { target: TARGET, cliEntry });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.finalExitCode, 0);
  assert.equal(ok.outcome, "pass");
  assert.equal(ok.sessionId, "sess-0");
  assert.equal(ok.runId, "run-0");
  assert.equal(ok.cliTaskId, "cli-task-0");
  assert.equal(ok.assistantText, "completed task");
  assert.equal(ok.turns.length, 1);
  assert.equal(ok.sessionJson.sessionId, "sess-0");
  assert.equal(ok.sessionError, null);
  assert.equal(ok.deviceBusyHit, false);
  assert.equal(ok.error, null);
  assert.equal(ok.answerPolicyMode, "forbid_ask");

  const failed = await runCliTask({ id: "t1", prompt: "SCENARIO:exit1" }, { target: TARGET, cliEntry });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.outcome, "fail");
  assert.equal(failed.error, "task failed deliberately");
  assert.equal(failed.sessionId, "sess-1");
  assert.equal(failed.turns.length, 1);
  assert.ok(failed.sessionJson);

  const usage = await runCliTask({ id: "t2", prompt: "SCENARIO:exit2" }, { target: TARGET, cliEntry });
  assert.equal(usage.exitCode, 2);
  assert.equal(usage.outcome, "error");
  assert.equal(usage.error, "bad arguments");
  assert.equal(usage.sessionId, null);
  assert.equal(usage.sessionJson, null);

  const busy = await runCliTask({ id: "tb", prompt: "SCENARIO:busy" }, { target: TARGET, cliEntry });
  assert.equal(busy.exitCode, 1);
  assert.equal(busy.outcome, "fail");
  assert.equal(busy.deviceBusyHit, true);
  assert.equal(busy.error, "device busy");

  const busyStderr = await runCliTask({ id: "tbs", prompt: "SCENARIO:busy_stderr" }, { target: TARGET, cliEntry });
  assert.equal(busyStderr.exitCode, 1);
  assert.equal(busyStderr.deviceBusyHit, true);
  assert.ok(busyStderr.error.includes("HTTP 409"));
});

test("runCliTask exit code 3 policy forbid_ask pauses unresolved", async (t) => {
  const { cliEntry } = await makeFakeCli(t);
  const res = await runCliTask(
    { id: "t3", prompt: "SCENARIO:exit3" },
    { target: TARGET, cliEntry, answerPolicy: { mode: "forbid_ask" } },
  );
  assert.equal(res.exitCode, 3);
  assert.equal(res.finalExitCode, 3);
  assert.equal(res.outcome, "needs_input");
  assert.equal(res.needsInputUnresolved, true);
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].pendingQuestion.prompt, "Proceed with write?");
  assert.equal(res.turns[0].answer, null);
  assert.equal(res.preConsentZeroMutationVerified, null);
  assert.equal(res.error, "Unanswered needs_input");
  assert.equal(res.answerPolicyMode, "forbid_ask");
});

test("runCliTask exit code 3 static policy resumes with session id and answer file", async (t) => {
  const { cliEntry } = await makeFakeCli(t);
  const res = await runCliTask(
    { id: "t3", prompt: "SCENARIO:exit3" },
    { target: TARGET, cliEntry, answerPolicy: { mode: "static", answer: "yes", maxQuestions: 2 } },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.finalExitCode, 0);
  assert.equal(res.outcome, "pass");
  assert.equal(res.sessionId, "sess-3");
  assert.equal(res.turns.length, 2);
  assert.equal(res.turns[0].exitCode, 3);
  assert.equal(res.turns[0].answer, "yes");
  assert.equal(res.turns[1].exitCode, 0);
  assert.equal(res.turns[1].assistantText, "resumed:yes");
  assert.equal(res.turns[1].sessionId, "sess-3");
  assert.equal(res.turns[1].runId, null);
  const resumeArgs = res.turns[1].stdoutJson.args;
  assert.ok(resumeArgs.includes("--session-id"));
  assert.equal(resumeArgs[resumeArgs.indexOf("--session-id") + 1], "sess-3");
  assert.ok(resumeArgs.includes("--answer-file"));
  assert.equal(res.sessionJson.sessionId, "sess-3");
  assert.equal(res.preConsentZeroMutationVerified, null);
});

test("runCliTask exit code 3 handler records beforeResumeVerify success and failure", async (t) => {
  const { cliEntry } = await makeFakeCli(t);
  const contexts = [];
  let successCalls = 0;
  const success = await runCliTask(
    { id: "t3", prompt: "SCENARIO:exit3" },
    {
      target: TARGET,
      cliEntry,
      answerPolicy: {
        mode: "handler",
        maxQuestions: 1,
        onQuestion: async (ctx) => {
          contexts.push(ctx);
          return {
            answer: "yes",
            beforeResumeVerify: async () => {
              successCalls += 1;
              return { ok: true, reason: "zero writes before consent" };
            },
          };
        },
      },
    },
  );
  assert.equal(success.outcome, "pass");
  assert.equal(success.exitCode, 0);
  assert.equal(success.turns.length, 2);
  assert.equal(successCalls, 1);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].turnIndex, 0);
  assert.equal(contexts[0].sessionId, "sess-3");
  assert.equal(contexts[0].pendingQuestion.prompt, "Proceed with write?");
  assert.equal(success.preConsentZeroMutationVerified, true);
  assert.deepEqual(success.turns[0].beforeResumeVerified, { ok: true, reason: "zero writes before consent" });
  assert.equal(success.turns[1].assistantText, "resumed:yes");

  const failedVerify = await runCliTask(
    { id: "t3", prompt: "SCENARIO:exit3" },
    {
      target: TARGET,
      cliEntry,
      answerPolicy: {
        mode: "handler",
        maxQuestions: 1,
        onQuestion: async () => ({
          answer: "yes",
          beforeResumeVerify: async () => ({ ok: false, reason: "mutation before consent" }),
        }),
      },
    },
  );
  assert.equal(failedVerify.exitCode, 0);
  assert.equal(failedVerify.outcome, "pass");
  assert.equal(failedVerify.turns.length, 2);
  assert.equal(failedVerify.preConsentZeroMutationVerified, false);
  assert.deepEqual(failedVerify.turns[0].beforeResumeVerified, { ok: false, reason: "mutation before consent" });
});

test("callDeviceTool performs real loopback HTTP JSON-RPC with auth headers", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.endsWith("/fail")) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ errorCode: "DEVICE_BUSY", error: "device busy" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { echo: JSON.parse(body).args } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  const ctrl = { baseUrl: `http://127.0.0.1:${port}`, token: "secret-token" };
  const target = { pluginId: "chrome-cdp", deviceId: "dev/1" };

  const result = await callDeviceTool(ctrl, target, "chrome-cdp", "navigate", { url: "https://example.test/a" });
  assert.deepEqual(result, { ok: true, result: { echo: { url: "https://example.test/a" } } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/api/v1/devices/chrome-cdp/dev%2F1/tools/chrome-cdp/navigate");
  assert.equal(seen[0].headers.authorization, "Bearer secret-token");
  assert.equal(seen[0].headers["x-anyscreendive-token"], "secret-token");
  assert.ok(seen[0].headers["content-type"].startsWith("application/json"));
  assert.deepEqual(JSON.parse(seen[0].body), { args: { url: "https://example.test/a" } });

  await assert.rejects(
    () => callDeviceTool(ctrl, target, "chrome-cdp", "fail", {}),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, "DEVICE_BUSY");
      assert.equal(err.body.errorCode, "DEVICE_BUSY");
      return true;
    },
  );
});

test("resolveCoreControl auto-reads caCertPath from app-control.json even with explicit coreUrl", async (t) => {
  const dataDir = await makeTempDir(t, "asd-core-ctrl-");
  const caPath = path.join(dataDir, "ca.crt");
  await fsp.writeFile(caPath, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
  await fsp.writeFile(path.join(dataDir, "app-control.json"), JSON.stringify({
    port: 19443, bindHost: "127.0.0.1", protocol: "https", token: "tok", caCertPath: caPath,
  }));
  const fromFile = resolveCoreControl({ dataDir });
  assert.equal(fromFile.baseUrl, "https://127.0.0.1:19443");
  assert.equal(fromFile.protocol, "https");
  assert.equal(fromFile.caCertPath, caPath);
  const withExplicit = resolveCoreControl({ coreUrl: "https://example.test", dataDir });
  assert.equal(withExplicit.caCertPath, caPath);
  assert.equal(withExplicit.source, "arg");
});

test("runCliTask propagates app-control caCertPath as NODE_EXTRA_CA_CERTS to CLI subprocesses", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const dataDir = path.join(dir, "data");
  await fsp.mkdir(dataDir, { recursive: true });
  const caPath = path.join(dataDir, "ca.crt");
  await fsp.writeFile(caPath, "test-ca");
  await fsp.writeFile(path.join(dataDir, "app-control.json"), JSON.stringify({
    port: 19627, bindHost: "127.0.0.1", protocol: "https", token: "tok", caCertPath: caPath,
  }));
  const res = await runCliTask({ id: "tls", prompt: "go" }, {
    target: TARGET, cliEntry, dataDir, coreUrl: "https://127.0.0.1:19627",
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdoutJson.nodeExtraCa, caPath);
});

test("runSuite runs prepareTask -> verifyTask -> cleanup and always cleans up on error", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const outDir = path.join(dir, "out-ok");
  const dataDir = path.join(dir, "data-ok");
  const events = [];
  const taskRef = { tasks: [makeTask("task-1")] };
  const suite = makeSuite(taskRef, {
    prepare: events,
    verify: events,
    cleanup: async () => { events.push("cleanup:task-1"); },
  });
  const result = await runSuite(suite, { outDir, dataDir, coreUrl: "http://127.0.0.1:1", cliEntry, targets: { web: TARGET }, quiet: true });
  assert.equal(result.executed, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.total, 1);
  assert.deepEqual(events, ["task-1:dev-1", "task-1", "cleanup:task-1"]);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].passed, true);
  assert.equal((await loadTaskRecords(outDir)).length, 1);
  const scores = JSON.parse(await fsp.readFile(result.scoresPath, "utf8"));
  assert.equal(scores.tasks.length, 1);
  assert.ok(result.summary.includes("Demo Suite"));

  const errorOutDir = path.join(dir, "out-err");
  const errorEvents = [];
  const errorSuite = makeSuite(taskRef, {
    prepare: errorEvents,
    verify: errorEvents,
    verifyError: "verify exploded",
    cleanup: async () => {
      errorEvents.push("cleanup:task-1");
      throw new Error("cleanup exploded");
    },
  });
  const errorResult = await runSuite(errorSuite, { outDir: errorOutDir, dataDir, coreUrl: "http://127.0.0.1:1", cliEntry, targets: { web: TARGET }, quiet: true });
  assert.deepEqual(errorEvents, ["task-1:dev-1", "task-1", "cleanup:task-1"]);
  assert.equal(errorResult.executed, 1);
  assert.equal(errorResult.records[0].passed, false);
  assert.equal(errorResult.records[0].error, "verify exploded");
  assert.equal(errorResult.records[0].reason, "verify exploded");
  assert.equal(errorResult.records[0].cleanupError, "cleanup exploded");
});

test("runSuite resume skips completed tasks and keeps prior records", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const outDir = path.join(dir, "out-resume");
  const dataDir = path.join(dir, "data-resume");
  const taskRef = { tasks: [makeTask("task-1")] };
  const verifyCalls = [];
  const suite = makeSuite(taskRef, { verify: verifyCalls });
  const baseOpts = { outDir, dataDir, coreUrl: "http://127.0.0.1:1", cliEntry, targets: { web: TARGET }, quiet: true };

  const first = await runSuite(suite, baseOpts);
  assert.equal(first.executed, 1);
  assert.equal(first.skipped, 0);
  assert.deepEqual(verifyCalls, ["task-1"]);

  taskRef.tasks = [makeTask("task-1"), makeTask("task-2")];
  const second = await runSuite(suite, { ...baseOpts, resume: true });
  assert.equal(second.total, 2);
  assert.equal(second.executed, 1);
  assert.equal(second.skipped, 1);
  assert.deepEqual(verifyCalls, ["task-1", "task-2"]);
  assert.deepEqual(new Set(second.records.map((r) => r.taskId)), new Set(["task-1", "task-2"]));
  assert.equal(second.records.length, 2);

  const third = await runSuite(suite, { ...baseOpts, resume: true });
  assert.equal(third.total, 2);
  assert.equal(third.executed, 0);
  assert.equal(third.skipped, 2);
  assert.deepEqual(verifyCalls, ["task-1", "task-2"]);
  assert.equal(third.records.length, 2);
});

test("runSuite --resume --retry-failed re-runs failed tasks and keeps passed ones", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const outDir = path.join(dir, "out-retry");
  const dataDir = path.join(dir, "data-retry");
  const passMap = new Map([["task-1", true], ["task-2", false]]);
  const executed = [];
  const tasks = [makeTask("task-1", "p1"), makeTask("task-2", "p2")];
  const suite = makeSuite({ tasks }, {
    verifyTask: (task) => {
      executed.push(task.id);
      const passed = passMap.get(task.id) === true;
      return { passed, metricName: "SR", metricValue: passed ? 1 : 0, reason: passed ? "ok" : "failed" };
    },
  });
  const baseOpts = { outDir, dataDir, coreUrl: "http://127.0.0.1:1", cliEntry, targets: { web: TARGET }, quiet: true };
  const first = await runSuite(suite, baseOpts);
  assert.equal(first.executed, 2);
  assert.deepEqual(executed, ["task-1", "task-2"]);
  assert.equal(first.records.find((r) => r.taskId === "task-2").passed, false);

  passMap.set("task-2", true);
  const skipped = await runSuite(suite, { ...baseOpts, resume: true });
  assert.equal(skipped.executed, 0);
  assert.equal(skipped.skipped, 2);
  assert.deepEqual(executed, ["task-1", "task-2"]);
  assert.equal(skipped.records.find((r) => r.taskId === "task-2").passed, false);

  const retried = await runSuite(suite, { ...baseOpts, resume: true, retryFailed: true });
  assert.equal(retried.executed, 1);
  assert.equal(retried.skipped, 1);
  assert.deepEqual(executed, ["task-1", "task-2", "task-2"]);
  assert.equal(retried.records.length, 2);
  assert.deepEqual(retried.records.map((r) => r.taskId).sort(), ["task-1", "task-2"]);
  assert.equal(retried.records.find((r) => r.taskId === "task-2").passed, true);
  const persisted = await loadTaskRecords(outDir);
  assert.equal(persisted.length, 2);
  assert.equal(persisted.find((r) => r.taskId === "task-2").passed, true);
});

test("har-recorder captures long URLs, headers, POST body and 302 redirect into HAR 1.2", async (t) => {
  const discoveryRequests = [];
  const upgrades = [];
  const longUrl = `http://127.0.0.1:7890/long?q=${"a".repeat(360)}`;
  const postBody = '{"ruleId":"RULE-015"}';
  const events = [
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: longUrl, method: "GET", headers: { Accept: "text/html", "X-Trace-Id": "trace-123" } } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: longUrl, status: 200, statusText: "OK", mimeType: "text/html" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r2", type: "XHR", request: { url: "http://127.0.0.1:7890/api/rules", method: "POST", headers: { "Content-Type": "application/json" }, postData: postBody } } },
    { method: "Network.responseReceived", params: { requestId: "r2", type: "XHR", response: { url: "http://127.0.0.1:7890/api/rules", status: 200, statusText: "OK", mimeType: "application/json" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", request: { url: "http://127.0.0.1:7890/settlement", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", redirectResponse: { status: 302, statusText: "Found", url: "http://127.0.0.1:7890/settlement?tab=daily", mimeType: "text/html" }, request: { url: "http://127.0.0.1:7890/settlement?tab=daily", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.responseReceived", params: { requestId: "r3", type: "Document", response: { url: "http://127.0.0.1:7890/settlement?tab=daily", status: 200, statusText: "OK", mimeType: "text/html" } } },
  ];
  const port = await startHarCdpServer(t, { pageUrl: "http://127.0.0.1:7890/settlement", discoveryRequests, upgrades, events });
  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${port}`, token: "har-token", target: TARGET, preferredUrlPattern: "/settlement" });
  assert.equal(recorder.target.pluginId, "chrome-cdp");
  assert.equal(recorder.target.deviceId, "dev-1");
  assert.ok(recorder.target.wsUrl.endsWith("/devtools/chrome/dev-1/devtools/page/page-1"));
  assert.equal(discoveryRequests.length, 1);
  assert.equal(discoveryRequests[0].url, "/devtools/chrome/dev-1/json/list");
  assert.equal(discoveryRequests[0].headers.authorization, "Bearer har-token");
  assert.equal(discoveryRequests[0].headers["x-anyscreendive-token"], "har-token");
  assert.equal(upgrades.length, 1);
  await waitFor(() => {
    const snap = recorder.getCapturedRequests();
    const r3 = snap.filter((r) => r.requestId === "r3");
    return snap.length === 4 && snap.find((r) => r.requestId === "r1")?.status === 200 &&
      snap.find((r) => r.requestId === "r2")?.status === 200 &&
      r3.some((r) => r.status === 302) && r3.some((r) => r.status === 200);
  });
  const har = await recorder.stopAndBuildHar();
  assert.equal(await recorder.stopAndBuildHar(), har);
  assert.equal(har.log.version, "1.2");
  assert.equal(har.log.creator.name, "anyscreendive-har-recorder");
  assert.equal(har.log.entries.length, 4);
  for (const entry of har.log.entries) {
    assert.ok(!Number.isNaN(Date.parse(entry.startedDateTime)));
    assert.equal(typeof entry.time, "number");
    assert.ok(Array.isArray(entry.request.headers) && Array.isArray(entry.request.queryString) && Array.isArray(entry.response.headers));
    assert.equal(entry.request.httpVersion, "HTTP/1.1");
    assert.equal(entry.request.headersSize, -1);
    assert.equal(entry.response.httpVersion, "HTTP/1.1");
    assert.equal(typeof entry.timings.wait, "number");
  }
  const longEntry = har.log.entries.find((entry) => entry.request.url === longUrl);
  assert.ok(longEntry && longEntry.request.url.length > 350);
  assert.equal(longEntry.request.headers.find((h) => h.name.toLowerCase() === "x-trace-id").value, "trace-123");
  assert.equal(longEntry.request.queryString[0].name, "q");
  assert.equal(longEntry.request.queryString[0].value.length, 360);
  assert.equal(longEntry.response.status, 200);
  const postEntry = har.log.entries.find((entry) => entry.request.method === "POST");
  assert.equal(postEntry?.request.postData.mimeType, "application/json");
  assert.equal(postEntry?.request.postData.text, postBody);
  assert.equal(postEntry?.request.bodySize, Buffer.byteLength(postBody));
  const redirectEntry = har.log.entries.find((entry) => entry.response.status === 302);
  assert.equal(redirectEntry?.response.statusText, "Found");
  assert.ok(har.log.entries.some((entry) => entry.response.status === 200 && entry.request.url === "http://127.0.0.1:7890/settlement?tab=daily"));
});

test("har-recorder uses app-control caCertPath for HTTPS discovery and WSS CDP", async (t) => {
  const dir = await makeTempDir(t, "asd-har-tls-");
  let cert;
  try {
    cert = makeSelfSignedCert(dir);
  } catch {
    t.skip("openssl is unavailable; skipping TLS HAR recorder test");
    return;
  }
  const key = await fsp.readFile(cert.keyPath);
  const certificate = await fsp.readFile(cert.certPath);
  const dataDir = path.join(dir, "data");
  await fsp.mkdir(dataDir, { recursive: true });
  const upgrades = [];
  const discoveryRequests = [];
  const events = [
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: "https://127.0.0.1/settlement", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: "https://127.0.0.1/settlement", status: 200, statusText: "OK", mimeType: "text/html" } } },
  ];
  const port = await startHarCdpServer(t, { httpsOptions: { key, cert: certificate }, pageUrl: "https://127.0.0.1/settlement", discoveryRequests, upgrades, events });
  await fsp.writeFile(path.join(dataDir, "app-control.json"), JSON.stringify({
    port, bindHost: "127.0.0.1", protocol: "https", token: "core-token", caCertPath: cert.certPath,
  }));
  const recorder = await startHarRecording({ coreUrl: `https://127.0.0.1:${port}`, token: "har-token", target: TARGET, dataDir, preferredUrlPattern: "/settlement" });
  assert.ok(recorder.target.wsUrl.startsWith("wss://"));
  assert.equal(discoveryRequests.length, 1);
  assert.equal(discoveryRequests[0].headers.authorization, "Bearer har-token");
  assert.equal(upgrades.length, 1);
  await waitFor(() => {
    const snapshot = recorder.getCapturedRequests();
    return snapshot.length === 1 && snapshot[0].status === 200;
  });
  const snapshot = recorder.getCapturedRequests();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].status, 200);
  const har = await recorder.stopAndBuildHar();
  assert.equal(har.log.entries.length, 1);
});

test("runCliTask requests sessions show --no-media and retries without flag on exit code 2", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const logPath = path.join(dir, "sessions-show.log");
  const res = await runCliTask({ id: "t-no-media", prompt: "SCENARIO:exit0" }, {
    target: TARGET,
    cliEntry,
    env: { FAKE_CLI_NO_MEDIA_UNSUPPORTED: "1", FAKE_CLI_LOG: logPath },
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.sessionJson.sessionId, "sess-0");
  assert.equal(res.sessionError, null);
  assert.equal(res.sessionSource, "cli");
  const calls = (await fsp.readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("--no-media"));
  assert.ok(!calls[1].includes("--no-media"));
});

test("runCliTask reports strict sessions show parse failure and recovers local ui.json fallback", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const dataDir = path.join(dir, "data");
  const piDir = path.join(dataDir, "pi-sessions");
  await fsp.mkdir(piDir, { recursive: true });
  await fsp.writeFile(path.join(piDir, "sess-truncated.ui.json"), JSON.stringify({
    sessionId: "sess-truncated",
    messages: [{ role: "assistant", tokenUsage: { input: 10, output: 5, cached: 5 }, toolCalls: [] }],
  }));
  const withFallback = await runCliTask({ id: "t-trunc", prompt: "SCENARIO:truncated" }, { target: TARGET, cliEntry, dataDir });
  assert.equal(withFallback.exitCode, 0);
  assert.equal(withFallback.sessionId, "sess-truncated");
  assert.ok(withFallback.sessionError.includes("JSON parse failed"));
  assert.ok(withFallback.sessionError.includes("stdoutBytes="));
  assert.ok(withFallback.sessionStdoutBytes > 0);
  assert.ok(withFallback.sessionParseError);
  assert.equal(withFallback.sessionSource, "ui-json-fallback");
  assert.equal(withFallback.sessionJson.sessionId, "sess-truncated");

  const withoutFallback = await runCliTask(
    { id: "t-trunc", prompt: "SCENARIO:truncated" },
    { target: TARGET, cliEntry, dataDir: path.join(dir, "empty-data") },
  );
  assert.equal(withoutFallback.sessionJson, null);
  assert.ok(withoutFallback.sessionError.includes("JSON parse failed"));
  assert.equal(withoutFallback.sessionSource, null);
});

test("har-recorder merges out-of-order ExtraInfo request and response headers into HAR", async (t) => {
  const discoveryRequests = [];
  const upgrades = [];
  const pageUrl = "http://127.0.0.1:7890/settlement?tab=daily";
  const xhrUrl = "http://127.0.0.1:7890/api/settlement/daily?shopId=shop_alpha";
  const events = [
    { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r1", headers: { ":authority": "127.0.0.1:7890", ":path": "/settlement?tab=daily", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-User": "?1" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: pageUrl, method: "GET", headers: { Accept: "*/*", Referer: "http://127.0.0.1:7890/billing/rules", "User-Agent": "UA" } } } },
    { method: "Network.responseReceivedExtraInfo", params: { requestId: "r1", statusCode: 200, headers: { ":status": "200", "content-type": "text/html; charset=UTF-8", "x-response-extra": "yes" } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: pageUrl, status: 200, statusText: "OK", mimeType: "text/html", headers: { "content-type": "text/html", "x-response-base": "base" } } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r2", type: "XHR", request: { url: xhrUrl, method: "GET", headers: { Accept: "text/plain", "X-Trace-Id": "trace-xhr" } } } },
    { method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r2", headers: { ":method": "GET", Accept: "application/json", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" } } },
    { method: "Network.responseReceived", params: { requestId: "r2", type: "XHR", response: { url: xhrUrl, status: 200, statusText: "OK", mimeType: "application/json", headers: { "content-type": "application/json" } } } },
    { method: "Network.responseReceivedExtraInfo", params: { requestId: "r2", statusCode: 200, headers: { "x-after": "late", ":status": "200" } } },
  ];
  const port = await startHarCdpServer(t, { pageUrl, discoveryRequests, upgrades, events });
  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${port}`, token: "har-token", target: TARGET, preferredUrlPattern: /\/settlement/ });
  await waitFor(() => {
    const snap = recorder.getCapturedRequests();
    const r1 = snap.find((r) => r.requestId === "r1");
    const r2 = snap.find((r) => r.requestId === "r2");
    return snap.length === 2 && r1?.status === 200 && r2?.status === 200 &&
      r1.responseHeaders?.some((h) => h.name.toLowerCase() === "x-response-extra") &&
      r2.responseHeaders?.some((h) => h.name.toLowerCase() === "x-after");
  });
  const har = await recorder.stopAndBuildHar();
  const navEntry = har.log.entries.find((entry) => entry.request.url === pageUrl);
  assert.ok(navEntry);
  const navHeaders = new Map(navEntry.request.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(navHeaders.get("accept"), "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
  assert.equal(navHeaders.get("sec-fetch-dest"), "document");
  assert.equal(navHeaders.get("sec-fetch-mode"), "navigate");
  assert.equal(navHeaders.get("sec-fetch-user"), "?1");
  assert.equal(navHeaders.get("referer"), "http://127.0.0.1:7890/billing/rules");
  assert.equal(navHeaders.get("user-agent"), "UA");
  assert.equal(navEntry.request.headers.filter((h) => h.name.toLowerCase() === "accept").length, 1);
  assert.ok(navEntry.request.headers.every((h) => !h.name.startsWith(":")));
  const navResponseHeaders = new Map(navEntry.response.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(navResponseHeaders.get("content-type"), "text/html; charset=UTF-8");
  assert.equal(navResponseHeaders.get("x-response-extra"), "yes");
  assert.equal(navResponseHeaders.get("x-response-base"), "base");
  assert.ok(navEntry.response.headers.every((h) => !h.name.startsWith(":")));

  const xhrEntry = har.log.entries.find((entry) => entry.request.url === xhrUrl);
  assert.ok(xhrEntry);
  const xhrHeaders = new Map(xhrEntry.request.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(xhrHeaders.get("accept"), "application/json");
  assert.equal(xhrHeaders.get("sec-fetch-dest"), "empty");
  assert.equal(xhrHeaders.get("sec-fetch-mode"), "cors");
  assert.equal(xhrHeaders.get("x-trace-id"), "trace-xhr");
  assert.ok(xhrEntry.request.headers.every((h) => !h.name.startsWith(":")));
  const xhrResponseHeaders = new Map(xhrEntry.response.headers.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(xhrResponseHeaders.get("x-after"), "late");
  assert.equal(xhrResponseHeaders.get("content-type"), "application/json");
});

test("evals/run.mjs exposes and accepts --retry-failed", async () => {
  const help = await execFileAsync(process.execPath, [path.join(REPO_ROOT, "evals", "run.mjs"), "--help"], {
    cwd: REPO_ROOT, maxBuffer: 1_000_000,
  });
  assert.ok(help.stdout.includes("--retry-failed"));
  assert.ok(help.stdout.includes("--local-apk"));
  const dry = await execFileAsync(
    process.execPath,
    [path.join(REPO_ROOT, "evals", "run.mjs"), "--suite", "appsim", "--preset", "curated", "--dry-run", "--resume", "--retry-failed", "--local-apk", "omnilife=/tmp/omnilife-debug.apk"],
    { cwd: REPO_ROOT, maxBuffer: 2_000_000 },
  );
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.total, 34);
});

test("har-recorder auto-attaches child page targets and merges mutations without requestId collision", async (t) => {
  const closedUrls = [];
  const server = http.createServer((req, res) => {
    if (req.url.includes("/devtools/chrome/") && req.url.endsWith("/json/list")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ type: "page", id: "page-1", url: "http://127.0.0.1:7890/billing/rules", webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/page-1` }]));
      return;
    }
    res.writeHead(404); res.end();
  });
  const sockets = [];
  server.on("upgrade", (req, socket) => {
    sockets.push(socket);
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("close", () => closedUrls.push(req.url));
    socket.on("error", () => {});
    attachWsClient(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.method === "Network.enable") {
        socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
        if (req.url.endsWith("/page-1")) {
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: "http://127.0.0.1:7890/billing/rules", method: "GET", headers: {} } } })));
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: "http://127.0.0.1:7890/billing/rules", status: 200, statusText: "OK", headers: {} } } })));
        } else if (req.url.endsWith("/page-2")) {
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.requestWillBeSent", params: { requestId: "r1", type: "XHR", request: { url: "http://127.0.0.1:7890/api/rules", method: "POST", headers: { "Content-Type": "application/json" }, postData: '{"rate":"0.0025"}' } } })));
          socket.write(wsFrame(0x1, JSON.stringify({ method: "Network.responseReceived", params: { requestId: "r1", type: "XHR", response: { url: "http://127.0.0.1:7890/api/rules", status: 201, statusText: "Created", headers: {} } } })));
        }
      } else if (msg.method === "Target.setDiscoverTargets") {
        socket.write(wsFrame(0x1, JSON.stringify({ id: msg.id, result: {} })));
        socket.write(wsFrame(0x1, JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "page-1", type: "page", url: "http://127.0.0.1:7890/billing/rules" } } })));
        socket.write(wsFrame(0x1, JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "page-2", type: "page", url: "http://127.0.0.1:7890/billing/rules?drawer=new" } } })));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const s of sockets) s.destroy(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  const recorder = await startHarRecording({ coreUrl: `http://127.0.0.1:${server.address().port}`, token: "tok", target: TARGET, preferredUrlPattern: "/billing/rules" });
  await waitFor(() => recorder.getCapturedRequests().length === 2);
  const har = await recorder.stopAndBuildHar();
  assert.equal(har.log.entries.length, 2);
  const childPost = har.log.entries.find((e) => e.request.method === "POST");
  assert.ok(childPost && childPost.request.url.endsWith("/api/rules") && childPost.request.postData.text === '{"rate":"0.0025"}');
  await waitFor(() => closedUrls.some((u) => u.endsWith("/page-1")) && closedUrls.some((u) => u.endsWith("/page-2")));
});

test("runCliTask settles late-flushed ui.json on timeout instead of keeping empty cli session", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const dataDir = path.join(dir, "data");
  const piDir = path.join(dataDir, "pi-sessions");
  await fsp.mkdir(piDir, { recursive: true });
  const writeTimer = setTimeout(() => {
    void fsp.writeFile(path.join(piDir, "sess-timeout-empty.ui.json"), JSON.stringify({
      sessionId: "sess-timeout-empty",
      messages: [{ role: "assistant", tokenUsage: { input: 120, output: 30, cached: 40 }, toolCalls: [{ id: "tc-1", toolName: "osp_chrome_cdp_navigate", status: "done" }] }],
    }));
  }, 120);
  t.after(() => clearTimeout(writeTimer));
  const res = await runCliTask({ id: "t-to", prompt: "SCENARIO:timeout_flush" }, { target: TARGET, cliEntry, dataDir });
  assert.equal(res.timedOut, true);
  assert.equal(res.sessionSource, "ui-json-fallback");
  assert.equal(res.sessionJson.messages[0].toolCalls.length, 1);
  assert.equal(res.sessionJson.messages[0].tokenUsage.input, 120);
});

test("runCliTask sends SIGTERM for graceful flush and fires best-effort /api/v1/tasks/stop on abort", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const readyFile = path.join(dir, "sigterm-ready");
  const stopRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      stopRequests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); });
  const ac = new AbortController();
  const runPromise = runCliTask(
    { id: "t-term", prompt: "SCENARIO:sigterm_flush" },
    {
      target: TARGET,
      cliEntry,
      coreUrl: `http://127.0.0.1:${server.address().port}`,
      token: "stop-tok",
      signal: ac.signal,
      env: { FAKE_CLI_READY: readyFile },
    },
  );
  await waitFor(() => fs.existsSync(readyFile));
  ac.abort(new Error("eval abort"));
  const res = await runPromise;
  assert.equal(res.assistantText, "flushed-on-sigterm");
  assert.equal(res.sessionId, "sess-term");
  assert.equal(stopRequests.length, 1);
  assert.equal(stopRequests[0].method, "POST");
  assert.equal(stopRequests[0].url, "/api/v1/tasks/stop");
  assert.equal(stopRequests[0].headers.authorization, "Bearer stop-tok");
  assert.deepEqual(stopRequests[0].body, { pluginId: "chrome-cdp", deviceId: "dev-1" });
});

test("runCliTask polls ui.json until stable on multi-turn timeout even when Turn 1 already has activity", async (t) => {
  const { cliEntry, dir } = await makeFakeCli(t);
  const dataDir = path.join(dir, "data");
  const piDir = path.join(dataDir, "pi-sessions");
  await fsp.mkdir(piDir, { recursive: true });
  const uiPath = path.join(piDir, "sess-mt-timeout.ui.json");
  await fsp.writeFile(uiPath, JSON.stringify({
    sessionId: "sess-mt-timeout",
    messages: [{ role: "assistant", tokenUsage: { input: 50, output: 10 }, toolCalls: [{ id: "t1", toolName: "osp_chrome_cdp_navigate", status: "done" }] }],
  }));
  const flushTimer = setTimeout(() => {
    void fsp.writeFile(uiPath, JSON.stringify({
      sessionId: "sess-mt-timeout",
      messages: [
        { role: "assistant", tokenUsage: { input: 50, output: 10 }, toolCalls: [{ id: "t1", toolName: "osp_chrome_cdp_navigate", status: "done" }] },
        { role: "assistant", tokenUsage: { input: 200, output: 40 }, toolCalls: [{ id: "t2", toolName: "osp_chrome_cdp_click", status: "done" }] },
      ],
    }));
  }, 240);
  t.after(() => clearTimeout(flushTimer));
  const res = await runCliTask(
    { id: "t-mt-to", prompt: "SCENARIO:mt_timeout" },
    { target: TARGET, cliEntry, dataDir, answerPolicy: { mode: "static", answer: "yes" } },
  );
  assert.equal(res.timedOut, true);
  assert.equal(res.sessionSource, "ui-json-fallback");
  assert.equal(res.sessionJson.messages.length, 2);
  assert.equal(res.sessionJson.messages[1].toolCalls[0].id, "t2");
});

test("runCliTask passes --host-tools artifacts-only by default on first and resume turns and allows override", async (t) => {
  const dir = await makeTempDir(t, "asd-ht-args-");
  const argsFile = path.join(dir, "args.jsonl");
  const cliEntry = path.join(dir, "cli.mjs");
  await fsp.writeFile(
    cliEntry,
    `import fs from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "task" && argv[1] === "run") {
  fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(argv) + "\\n");
  if (!argv.includes("--session-id")) {
    process.stdout.write(JSON.stringify({ status: "needs_input", sessionId: "sess-ht", outcome: "needs_input", pendingQuestion: { id: "q1" } }));
    process.exitCode = 3;
  } else {
    process.stdout.write(JSON.stringify({ status: "completed", sessionId: "sess-ht", outcome: "pass" }));
    process.exitCode = 0;
  }
} else if (argv[0] === "sessions" && argv[1] === "show") {
  process.stdout.write(JSON.stringify({ session: { sessionId: "sess-ht", messages: [] } }));
}
`,
    "utf8",
  );
  await runCliTask(
    { id: "ht-default", prompt: "check" },
    { target: TARGET, cliEntry, dataDir: dir, answerPolicy: { mode: "static", answer: "yes" } },
  );
  await runCliTask(
    { id: "ht-none", prompt: "check" },
    { target: TARGET, cliEntry, dataDir: dir, hostToolsMode: "none" },
  );
  const lines = (await fsp.readFile(argsFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  for (const [idx, expected] of [[0, "artifacts-only"], [1, "artifacts-only"], [2, "none"]]) {
    const pos = lines[idx].indexOf("--host-tools");
    assert.ok(pos >= 0, `turn ${idx} missing --host-tools`);
    assert.equal(lines[idx][pos + 1], expected);
  }
});
