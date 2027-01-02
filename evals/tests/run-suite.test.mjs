import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadTaskRecords, runCliTask, runSuite } from "../sdk/index.mjs";
import { websimAdminSuite } from "../suites/websim-admin/index.mjs";
import { makeFakeCli } from "./fixtures.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = { pluginId: "chrome-cdp", deviceId: "dev-1" };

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

test("runSuite aborts cleanly with cleanup, supports standalone retryFailed, and forwards hostToolsMode & onQuestion signal", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "asd-v14c-"));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const dataDir = path.join(tmpDir, "data");
  await fsp.mkdir(dataDir, { recursive: true });
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  const argsLog = path.join(tmpDir, "args.jsonl");
  await fsp.writeFile(
    fakeCli,
    `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "sessions") {
  console.log(JSON.stringify({ ok: true, session: { id: "s1", messages: [] } }));
  process.exit(0);
}
if (args.includes("--answer-file")) {
  console.log(JSON.stringify({ ok: true, status: "done", sessionId: "s1", assistantText: "confirmed" }));
  process.exit(0);
}
const pf = args[args.indexOf("--prompt-file") + 1];
const prompt = fs.readFileSync(pf, "utf8");
if (prompt === "ASK_ME") {
  console.log(JSON.stringify({ ok: true, status: "needs_input", sessionId: "s1", pendingQuestion: { prompt: "ok?" } }));
  process.exit(3);
}
if (prompt === "COLD_STOP") {
  // Simulate cold-start Core writing app-control.json AFTER runCliTask started
  fs.writeFileSync(
    process.env.TEST_CONTROL_FILE,
    JSON.stringify({ bindHost: "127.0.0.1", port: Number(process.env.TEST_STOP_PORT), protocol: "http", token: "cold-tok" }),
  );
  setTimeout(() => process.exit(0), 10000);
} else {
  console.log(JSON.stringify({ ok: true, status: "done", sessionId: "s1", assistantText: prompt }));
  process.exit(0);
}
`,
    "utf8",
  );

  // 1. Cold-start timeout/abort re-reads app-control.json and fires /api/v1/tasks/stop
  let stopHits = 0;
  let stopAuth = "";
  let cleanupToolHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/api/v1/tasks/stop" && req.method === "POST") {
      stopHits += 1;
      stopAuth = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/devices/chrome-cdp/d1/tools/chrome-cdp/clear_http_mock" && req.method === "POST") {
      cleanupToolHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { cleared: true } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const stopPort = srv.address().port;
  const controlFile = path.join(dataDir, "app-control.json");
  const acCold = new AbortController();
  const coldPromise = runCliTask(
    { id: "cold-1", prompt: "COLD_STOP", timeoutSec: 5 },
    {
      target: { pluginId: "chrome-cdp", deviceId: "d1" },
      cliEntry: fakeCli,
      dataDir,
      signal: acCold.signal,
      env: { TEST_CONTROL_FILE: controlFile, TEST_STOP_PORT: String(stopPort) },
    },
  );
  for (let i = 0; i < 60; i += 1) {
    try {
      await fsp.access(controlFile);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  acCold.abort(new Error("stop now"));
  await coldPromise;
  assert.equal(stopHits, 1);
  assert.equal(stopAuth, "Bearer cold-tok");

  // 2. onQuestion receives signal + task.hostToolsMode overrides opts.hostToolsMode + abort stops scheduling with cleanup
  const seenQuestionSignals = [];
  const cleaned = [];
  const started = [];
  const acSuite = new AbortController();
  const outDir = path.join(tmpDir, "out");
  const suite = {
    id: "v14c-suite",
    name: "V14C Test",
    defaultPreset: "curated",
    presets: { curated: { description: "test" } },
    async listTasks() {
      return [
        {
          id: "T1", suiteId: "v14c-suite", title: "T1", track: "official", targetKind: "web",
          prompt: "ASK_ME", timeoutSec: 15, requiresSkydiveRun: false, hostToolsMode: "none",
          answerPolicy: {
            mode: "handler",
            async onQuestion(qCtx) {
              seenQuestionSignals.push(qCtx.signal);
              return { answer: "yes" };
            },
          },
          meta: {},
        },
        {
          id: "T2", suiteId: "v14c-suite", title: "T2", track: "official", targetKind: "web",
          prompt: "SHOULD_NOT_RUN", timeoutSec: 15, requiresSkydiveRun: false, meta: {},
        },
      ];
    },
    async prepareTask(task, ctx) {
      started.push(task.id);
      return {
        cleanup: async () => {
          cleaned.push(task.id);
          acSuite.abort(new Error("halt after T1"));
          await ctx.callDeviceTool("chrome-cdp", "clear_http_mock", {});
        },
      };
    },
    async verifyTask(task) {
      return { passed: task.id === "T1", metricName: "SR", metricValue: task.id === "T1" ? 1 : 0 };
    },
  };
  const res1 = await runSuite(suite, {
    preset: "curated",
    targets: { web: { pluginId: "chrome-cdp", deviceId: "d1" } },
    outDir,
    cliEntry: fakeCli,
    dataDir,
    hostToolsMode: "full",
    signal: acSuite.signal,
    quiet: true,
  });
  assert.deepEqual(started, ["T1"]);
  assert.deepEqual(cleaned, ["T1"]);
  assert.equal(cleanupToolHits, 1);
  assert.equal(seenQuestionSignals.length, 1);
  assert.equal(seenQuestionSignals[0], acSuite.signal);
  assert.equal(res1.executed, 1);
  const loggedArgs = (await fsp.readFile(argsLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const t1Args = loggedArgs.filter((a) => a[0] === "task" && a.includes("--host-tools"));
  assert.ok(t1Args.some((a) => a[a.indexOf("--host-tools") + 1] === "none"));

  // 3. Standalone retryFailed (without resume: true) preserves passed T1 and runs only remaining T2
  started.length = 0;
  const res2 = await runSuite(suite, {
    preset: "curated",
    targets: { web: { pluginId: "chrome-cdp", deviceId: "d1" } },
    outDir,
    cliEntry: fakeCli,
    dataDir,
    retryFailed: true,
    quiet: true,
  });
  assert.deepEqual(started, ["T2"]);
  assert.equal(res2.executed, 1);
  assert.equal(res2.skipped, 1);

  // 4. evals/run.mjs CLI: --host-tools validation, device-less --check-env, and websimAdminSuite.listTasks({ websimUrl })
  const badHostTools = await execFileAsync(
    process.execPath,
    [path.join(REPO_ROOT, "evals", "run.mjs"), "--suite", "websim-admin", "--dry-run", "--host-tools", "bogus"],
  ).then(() => null, (err) => err);
  assert.equal(badHostTools?.code, 2);

  const wsTasks = await websimAdminSuite.listTasks({ preset: "curated", limit: 1, websimUrl: "http://127.0.0.1:49999" });
  assert.ok(wsTasks[0].meta.baseUrl === "http://127.0.0.1:49999");

  const checkEnvRes = await execFileAsync(
    process.execPath,
    [path.join(REPO_ROOT, "evals", "run.mjs"), "--suite", "websim-admin", "--check-env"],
    { env: { ...process.env, WEBSIM_ADMIN_URL: "http://127.0.0.1:1" } },
  ).then((r) => ({ code: 0, stdout: r.stdout }), (err) => ({ code: err.code, stdout: err.stdout }));
  assert.equal(checkEnvRes.code, 1);
  const parsedEnv = JSON.parse(checkEnvRes.stdout);
  assert.equal(parsedEnv.ok, false);
  assert.ok(Array.isArray(parsedEnv.checks) && parsedEnv.checks.some((c) => c.name === "websim_health"));
});
