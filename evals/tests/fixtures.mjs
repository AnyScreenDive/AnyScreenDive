// Shared test fixtures and loopback helpers for evals/tests.
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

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


export async function makeTempDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function makeFakeCli(t) {
  const dir = await makeTempDir(t, "asd-fake-cli-");
  const cliEntry = path.join(dir, "fake-cli.mjs");
  await fsp.writeFile(cliEntry, FAKE_CLI, "utf8");
  return { cliEntry, dir };
}

export async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function getUnreachableLocalPort(t) {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(Number.isInteger(port) && port > 0);
  void t;
  return port;
}

export const baseTask = (overrides = {}) => ({
  id: "task-1", suiteId: "suite-x", title: "Base task", track: "official", targetKind: "web",
  prompt: "do the thing", timeoutSec: 200, expectedOutcome: "pass", requiresSkydiveRun: true,
  budgets: { wallSec: 200, maxSkydiveCalls: 2, maxToolCalls: 10, piEffectiveTokens: 1000, piTurns: 5, skydiveTicks: 20, skydiveTokens: 500 },
  expectedTools: ["navigate"], forbiddenTools: ["run_skydive_case"],
  meta: { site: "shop", module: "settlement", locale: "en", category: "retrieve" },
  ...overrides,
});
export const baseExec = (overrides = {}) => ({
  taskId: "task-1", exitCode: 0, outcome: "pass", wallMs: 15000, deviceBusyHit: false,
  preConsentZeroMutationVerified: null, assistantText: "navigated cleanly", turns: [], ...overrides,
});
export const baseTelemetry = (overrides = {}) => ({
  piInputTokens: 400, piOutputTokens: 100, piEffectiveTokens: 500, piTurns: 2, cacheRead: 400, cacheHitRate: 0.5,
  toolNames: ["chrome_cdp_navigate"], toolCalls: [{ name: "chrome_cdp_navigate", action: "navigate", status: "done" }],
  toolCallCount: 1, skydiveCallCount: 1, toolErrorCount: 0, maxToolResultBytes: 1024, totalSteps: 6,
  passedStages: 2, totalStages: 2, skydiveTokens: 100, nonDelayedStepLatenciesMs: [400, 800],
  hasValidFrames: true, hasValidRecording: true, artifacts: { summaryJson: true, reportHtml: true, recordingMp4: true },
  runOutcome: "pass", ...overrides,
});
export const baseVerify = (overrides = {}) => ({
  passed: true, metricName: "SR", metricValue: 1, reason: "verified",
  subMetrics: { observedOutcome: "pass", dualValueVerified: true },
  antiGamingChecks: { dualValueVerified: true }, ...overrides,
});
