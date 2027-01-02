import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveCoreControl, runCliTask, callDeviceTool } from "../sdk/cli-driver.mjs";
import { makeFakeCli, makeTempDir, waitFor } from "./fixtures.mjs";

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
