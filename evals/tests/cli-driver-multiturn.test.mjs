import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCliTask, callDeviceTool } from "../sdk/cli-driver.mjs";
import { runSuite, loadTaskRecords } from "../sdk/index.mjs";
import { startHarRecording } from "../suites/webarena-shopping-admin/har-recorder.mjs";

const FAKE_CLI = `import fs from "node:fs";
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
function main() {
  if (argv[0] === "sessions" && argv[1] === "show") {
    const sid = argv[2] ?? "unknown";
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
      return emit({ status: "completed", sessionId, outcome: "pass", assistantText: "resumed:" + answer, args: argv }, 0);
    }
    if (scenario === "exit1") return emit({ status: "failed", sessionId: "sess-1", outcome: "fail", error: "task failed deliberately", assistantText: "failed run" }, 1);
    if (scenario === "exit2") return emit({ status: "error", error: "bad arguments", outcome: "error" }, 2);
    if (scenario === "busy") return emit({ status: "failed", sessionId: "sess-busy", errorCode: "DEVICE_BUSY", error: "device busy", outcome: "fail" }, 1);
    if (scenario === "busy_stderr") { process.stderr.write("request failed: HTTP 409 device is busy\\n"); process.stdout.write(JSON.stringify({ status: "failed", sessionId: "sess-busy2" })); return 1; }
    if (scenario === "exit3") return emit({ status: "needs_input", sessionId: "sess-3", outcome: "needs_input", pendingQuestion: { id: "q1", prompt: "Proceed with write?" }, assistantText: "waiting for consent", taskId: "cli-task-3" }, 3);
    return emit({ status: "completed", sessionId: "sess-0", runId: "run-0", taskId: "cli-task-0", outcome: "pass", assistantText: "completed task" }, 0);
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

const TARGET = { pluginId: "chrome-cdp", deviceId: "dev-1" };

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

function wsFrame(opcode, payload) {
  const data = Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else {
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

test("har-recorder captures long URLs, headers, POST body and 302 redirect into HAR 1.2", async (t) => {
  const httpRequests = [];
  const upgrades = [];
  const sockets = [];
  let port = 0;
  const longUrl = `http://127.0.0.1:7780/long?q=${"a".repeat(360)}`;
  const sendEvent = (socket, payload) => socket.write(wsFrame(0x1, JSON.stringify(payload)));
  const events = [
    { method: "Network.requestWillBeSent", params: { requestId: "r1", type: "Document", request: { url: longUrl, method: "GET", headers: { Accept: "text/html", "X-Trace-Id": "trace-123" } } } },
    { method: "Network.responseReceived", params: { requestId: "r1", type: "Document", response: { url: longUrl, status: 200, statusText: "OK", mimeType: "text/html" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r2", type: "XHR", request: { url: "http://127.0.0.1:7780/admin/order/save", method: "POST", headers: { "Content-Type": "application/json" }, postData: '{"orderId":"302"}' } } },
    { method: "Network.responseReceived", params: { requestId: "r2", type: "XHR", response: { url: "http://127.0.0.1:7780/admin/order/save", status: 200, statusText: "OK", mimeType: "application/json" } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", request: { url: "http://127.0.0.1:7780/admin", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.requestWillBeSent", params: { requestId: "r3", type: "Document", redirectResponse: { status: 302, statusText: "Found", url: "http://127.0.0.1:7780/admin/dashboard", mimeType: "text/html" }, request: { url: "http://127.0.0.1:7780/admin/dashboard", method: "GET", headers: { Accept: "text/html" } } } },
    { method: "Network.responseReceived", params: { requestId: "r3", type: "Document", response: { url: "http://127.0.0.1:7780/admin/dashboard", status: 200, statusText: "OK", mimeType: "text/html" } } },
  ];

  const server = http.createServer((req, res) => {
    httpRequests.push({ url: req.url, headers: req.headers });
    if (req.url.includes("/devtools/json/list")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ type: "page", id: "page-1", url: "http://127.0.0.1:7780/admin", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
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
        for (const event of events) sendEvent(socket, event);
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

  const recorder = await startHarRecording({
    coreUrl: `http://127.0.0.1:${port}`,
    token: "har-token",
    target: { pluginId: "chrome-cdp", deviceId: "dev-1" },
  });
  assert.equal(recorder.target.pluginId, "chrome-cdp");
  assert.equal(recorder.target.deviceId, "dev-1");
  assert.ok(recorder.target.wsUrl.endsWith("/devtools/chrome/dev-1/devtools/page/page-1"));
  assert.equal(httpRequests.length, 1);
  assert.ok(httpRequests[0].url.includes("/api/v1/devices/chrome-cdp/dev-1/devtools/json/list"));
  assert.equal(httpRequests[0].headers.authorization, "Bearer har-token");
  assert.equal(httpRequests[0].headers["x-anyscreendive-token"], "har-token");
  assert.equal(upgrades.length, 1);

  await waitFor(() => {
    const snap = recorder.getCapturedRequests();
    const r1 = snap.find((r) => r.requestId === "r1");
    const r2 = snap.find((r) => r.requestId === "r2");
    const r3 = snap.filter((r) => r.requestId === "r3");
    return snap.length === 4 && r1?.status === 200 && r2?.status === 200 &&
      r3.some((r) => r.status === 302) && r3.some((r) => r.status === 200);
  });

  const har = await recorder.stopAndBuildHar();
  const again = await recorder.stopAndBuildHar();
  assert.equal(again, har);
  assert.equal(har.log.version, "1.2");
  assert.equal(har.log.creator.name, "anyscreendive-har-recorder");
  assert.equal(har.log.entries.length, 4);
  for (const entry of har.log.entries) {
    assert.ok(!Number.isNaN(Date.parse(entry.startedDateTime)));
    assert.equal(typeof entry.time, "number");
    assert.ok(Array.isArray(entry.request.headers));
    assert.equal(entry.request.httpVersion, "HTTP/1.1");
    assert.ok(Array.isArray(entry.request.queryString));
    assert.equal(entry.request.headersSize, -1);
    assert.equal(entry.response.httpVersion, "HTTP/1.1");
    assert.ok(Array.isArray(entry.response.headers));
    assert.equal(typeof entry.timings.wait, "number");
  }

  const longEntry = har.log.entries.find((entry) => entry.request.url === longUrl);
  assert.ok(longEntry);
  assert.ok(longEntry.request.url.length > 350);
  assert.equal(longEntry.request.headers.find((h) => h.name.toLowerCase() === "x-trace-id").value, "trace-123");
  assert.equal(longEntry.request.queryString[0].name, "q");
  assert.equal(longEntry.request.queryString[0].value.length, 360);
  assert.equal(longEntry.response.status, 200);

  const postEntry = har.log.entries.find((entry) => entry.request.method === "POST");
  assert.ok(postEntry);
  assert.equal(postEntry.request.postData.mimeType, "application/json");
  assert.equal(postEntry.request.postData.text, '{"orderId":"302"}');
  assert.equal(postEntry.request.bodySize, 17);

  const redirectEntry = har.log.entries.find((entry) => entry.response.status === 302);
  assert.ok(redirectEntry);
  assert.equal(redirectEntry.response.statusText, "Found");
  assert.ok(har.log.entries.some((entry) => entry.response.status === 200 && entry.request.url === "http://127.0.0.1:7780/admin/dashboard"));
});
