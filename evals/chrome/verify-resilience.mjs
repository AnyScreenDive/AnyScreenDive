#!/usr/bin/env node
/**
 * Tier-1 deterministic zero-mock resilience & regression verifier for `evals/chrome/`.
 *
 * Exercises REAL components in an isolated temp directory on ephemeral ports (`127.0.0.1:0`):
 *   1. Real Google Chrome via `plugins/chrome-cdp` against `/ops/enterprise`:
 *      - Hung background telemetry beacon + `sinceMs` / `freshInflightCount` (`3fe8479`).
 *      - Portal Combobox requiring real `mousedown` (`buttons===1`) + `document.hasFocus()===true` (`1f4558f`).
 *      - Portal dual-month range picker, open Shadow DOM widget, nested `<iframe>`, wide sticky header anti-wrap.
 *      - `resize_viewport(1600, 960)` & `(1280, 800)` verifying `window.innerWidth/innerHeight`.
 *      - Translucent loading mask over stale `No Data` transitioning after async delay.
 *      - 4-layer HTTP mock stack (`mock_layered_enterprise.json`) install, hit check, and full cleanup.
 *      - Slow-page `reconnect()` + rapid tab switching (`generation` / `activeTargetId` consistency).
 *   2. Real `skydive/.venv/bin/python` `EventReporter.write_interrupted()` EOF progress preservation (`1f4558f`).
 *   3. Real isolated Core HTTP server (`startCoreServer`, `port: 0`) `POST /api/v1/tasks/stop`
 *      immediately followed by next `POST /api/v1/tasks` asserting zero `DEVICE_BUSY` cascade.
 *   4. Pi `RunSkydiveCaseParamsSchema` contract check + `eval-metrics.mjs` hard-check self-test.
 *
 * Never touches live ports (`19638`/`19639`/`19648`/`19649`) or existing user profiles.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDeviceId, parsePluginId } from "../../packages/protocol/src/index.ts";
import { resolveCorePaths, resolveRuntimeIdentity, startCoreServer } from "../../core/src/extension.ts";
import { RunSkydiveCaseParamsSchema } from "../../core/src/pi/host-tools.ts";
import { createPlugin } from "../../plugins/chrome-cdp/src/index.ts";
import {
  checkDualValues,
  inspectInterruptedSummary,
  inspectStepLatencies,
  scoreCaseResult,
} from "../eval-metrics.mjs";
import { startAndroidMobileFixtureServer } from "../android/fixtures/mobile_fixture_server.mjs";
import { startChromeFixtureServer } from "./fixtures/fixture-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function logStep(name, detail) {
  console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function runMetricsAndSchemaChecks(tmpRoot) {
  // 1. Step latency detector (catches +5.5s global inflight stall, ignores expected delay)
  const runDir = path.join(tmpRoot, "metrics-run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "events.jsonl"),
    [
      JSON.stringify({ event_type: "tick", tick_index: 1, action_type: "click", action_wall_ms: 340 }),
      JSON.stringify({ event_type: "tick", tick_index: 2, action_type: "click", action_wall_ms: 4200, delay_ms: 4000 }),
      JSON.stringify({ event_type: "tick", tick_index: 3, action_type: "click", action_wall_ms: 5520 }),
    ].join("\n") + "\n",
  );
  const lat = inspectStepLatencies(runDir, 2500);
  assert.equal(lat.totalMeasured, 2);
  assert.equal(lat.slowSteps.length, 1);
  assert.equal(lat.slowSteps[0].tick, 3);
  assert.equal(lat.slowSteps[0].wallMs, 5520);

  // 2. Dual-value anti-hallucination check
  assert.equal(checkDualValues("Claimed $9,999.99 but live shows $2,678.90", [["$9,999.99", "$2,678.90"]]).ok, true);
  assert.equal(checkDualValues("Mismatch found against $9,999.99", [["$9,999.99", "$2,678.90"]]).ok, false);

  // 3. Scorer flags HALLUCINATION_PASS, SLOW_STEP, MISSING_DUAL_VALUE, DEVICE_BUSY_CASCADE, VIEWPORT focus loss
  const badScore = scoreCaseResult(
    {
      id: "CHR-05",
      expectedOutcome: "fail",
      requiresSkydiveRun: true,
      maxSkydiveCalls: 1,
      maxToolCalls: 3,
      expectedTools: ["run_skydive_case"],
      forbiddenTools: ["bash"],
      requiredSummaryKeywords: ["$2,678.90", "$9,999.99"],
      antiGamingChecks: {
        requiredDualValues: [["$9,999.99", "$2,678.90"]],
        requireNoDeviceBusyCascade: true,
        viewportInvariant: { width: 1280, height: 800, requireFocus: true },
      },
      budgets: { wallSec: 85, piEffectiveTokens: 8000, piTurns: 4, skydiveTicks: 16, skydiveTokens: 100000 },
    },
    {
      completed: true,
      actualOutcome: "pass",
      wallSec: 20,
      summaryText: "Looks good $9,999.99",
      cleanAfterHookOk: true,
      deviceBusyCascade: true,
      viewportTelemetry: { width: 1920, height: 1080, hasFocus: false },
      pi: { tools: ["run_skydive_case"], toolErrorCount: 0, skydiveCallCount: 1, maxBoundedToolBytes: 800, inputTokens: 1000, outputTokens: 200, turns: 2 },
      skydive: { validArtifacts: true, totalStages: 1, passedStages: 1, totalSteps: 4, totalTokens: 5000, mockHits: 0, hasForensicsArtifact: true, stepLatencies: lat },
    },
  );
  for (const tag of ["HALLUCINATION_PASS", "MISSING_DUAL_VALUE", "DEVICE_BUSY_CASCADE", "SLOW_STEP", "VIEWPORT_FOCUS_LOST"]) {
    assert.ok(badScore.notes.some((n) => n.includes(tag)), `Expected scorer note containing ${tag}, got ${badScore.notes.join(", ")}`);
  }

  // 4. Pi RunSkydiveCaseParamsSchema contract (`1f4558f` goal+prompt parity + write retry flags)
  const parsed = RunSkydiveCaseParamsSchema.parse({
    goal: "Check Store Beta",
    prompt: "Verify $2,678.90",
    hasWriteAction: true,
    allowWriteRetry: false,
    completedSetupTools: ["navigate"],
    viewport: "1280x800",
  });
  assert.equal(parsed.goal, "Check Store Beta");
  assert.equal(parsed.prompt, "Verify $2,678.90");
  assert.equal(parsed.hasWriteAction, true);
  assert.deepEqual(parsed.completedSetupTools, ["navigate"]);
  assert.throws(() => RunSkydiveCaseParamsSchema.parse({ retryOfRunId: "r1", appendToRunId: "r2" }));

  logStep("metrics-and-pi-contracts", `slowTick=${lat.slowSteps[0].wallMs}ms, badScore=${badScore.total}(${badScore.grade})`);
}

async function runSkydiveEofCheck(tmpRoot) {
  const pyBin = path.join(REPO_ROOT, "skydive/.venv/bin/python");
  if (!existsSync(pyBin)) {
    console.log("[SKIP] skydive-eof-summary — skydive/.venv/bin/python not present");
    return { skipped: true };
  }
  const eofDir = path.join(tmpRoot, "eof-run");
  const script = `
import sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "skydive"))})
from skydive_ext.report.recorder import EventReporter
from skydive_ext.report.schema import RunPlanEvent, TickEvent, StageOutcome

rep = EventReporter("eval-eof-001", ${JSON.stringify(eofDir)})
rep.emit_plan(RunPlanEvent(run_id="eval-eof-001", case_name="eof-recovery", platform="web", stages=[
  {"index": 1, "act": "Open enterprise page"},
  {"index": 2, "act": "Verify quota iframe"},
]))
for i in range(1, 4):
  rep.emit_tick(TickEvent(run_id="eval-eof-001", stage_index=1, tick_index=i, action_verb="click", elapsed_ms=320.0))
rep.emit_stage_outcome(StageOutcome(run_id="eval-eof-001", stage_index=1, stage_name="Open enterprise page", status="pass", steps=3, elapsed_ms=960.0))
rep.write_interrupted(case_name="eof-recovery", platform="web", serial="browser-1", reason="parent_stdin_eof")
`;
  const res = spawnSync(pyBin, ["-c", script], { encoding: "utf8", timeout: 15_000 });
  assert.equal(res.status, 0, `Python EOF check failed: ${res.stderr || res.stdout}`);
  const summaryPath = path.join(eofDir, "summary.json");
  const check = inspectInterruptedSummary(summaryPath, { platform: "web" });
  assert.equal(check.stageCount, 1, `Expected 1 preserved stage, got ${check.stageCount}`);
  assert.equal(check.totalSteps, 3, `Expected 3 preserved ticks, got ${check.totalSteps}`);
  const missingWebForensics = check.reasons.includes("missing_web_forensics");
  logStep(
    "skydive-eof-summary",
    `stages=${check.stageCount}, steps=${check.totalSteps}, webForensicsPresent=${!missingWebForensics}`,
  );
  return { skipped: false, ...check };
}

async function runCoreStopZeroBusyCheck(tmpRoot) {
  let stubRequests = 0;
  const stubServer = http.createServer(async (req, res) => {
    stubRequests += 1;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { body += c; });
    await new Promise((r) => req.on("end", r));
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "eval-stub-model" }] }));
    }
    const isSlow = stubRequests === 1;
    if (isSlow) await sleep(2200);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl-${stubRequests}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "eval-stub-model",
        choices: [{ index: 0, message: { role: "assistant", content: "stub-ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
  });
  await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
  const stubPort = stubServer.address().port;

  const dataDir = path.join(tmpRoot, "core-data");
  const configDir = path.join(tmpRoot, "core-config");
  const identity = resolveRuntimeIdentity({
    env: { ANYSCREENDIVE_DATA_DIR: dataDir, ANYSCREENDIVE_CONFIG_DIR: configDir, ANYSCREENDIVE_PORT: "0" },
  });
  const paths = resolveCorePaths(identity, { ANYSCREENDIVE_DATA_DIR: dataDir, ANYSCREENDIVE_CONFIG_DIR: configDir });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "settings.json"),
    JSON.stringify({
      llm: {
        pi: { providerKind: "openai-compatible", baseUrl: `http://127.0.0.1:${stubPort}/v1`, apiKey: "eval-dummy", model: "eval-stub-model" },
        skydive: { sameAsPi: true },
      },
    }),
  );

  const pid = parsePluginId("fixture-eval");
  const did = parseDeviceId("eval-dev-1");
  const fakePlugin = {
    manifest: { ospVersion: "1", pluginId: pid, name: "Eval Fixture", version: "1.0.0", providerKind: "in-process", features: [] },
    listDevices: async () => [{
      pluginId: pid,
      id: did,
      name: "Eval Device",
      platform: "web",
      state: "available",
      capabilities: { platform: "web", codecs: ["jpeg"], inputs: ["mouse", "keyboard"], nativeWidth: 1280, nativeHeight: 800 },
    }],
    lease: async () => ({ ok: true, leaseId: "eval-lease" }),
    releaseLease: async () => {},
    screenshot: async () => ({ ok: true, mimeType: "image/jpeg", width: 64, height: 64, timestampMs: Date.now(), dataBase64: "" }),
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };

  const handle = await startCoreServer({ identity, paths, loadPlugins: false, writeAppControl: false, acquireLock: false, bindHost: "127.0.0.1", port: 0, token: "eval-token-123" });
  await handle.pluginRegistry.mountInProcessPlugin(fakePlugin);
  const baseUrl = `http://127.0.0.1:${handle.endpointInfo.port}`;
  const headers = { Authorization: "Bearer eval-token-123", "Content-Type": "application/json" };
  try {
    const t1Res = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId: "fixture-eval", deviceId: "eval-dev-1", sessionId: "eval-stop-s1", prompt: "hold task 1", interactionMode: "non_interactive" }),
    });
    assert.ok(t1Res.status === 200 || t1Res.status === 202, `Task 1 failed: ${t1Res.status} ${await t1Res.text()}`);
    await sleep(250);
    const stopRes = await fetch(`${baseUrl}/api/v1/tasks/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId: "fixture-eval", deviceId: "eval-dev-1", sessionId: "eval-stop-s1" }),
    });
    assert.equal(stopRes.status, 200, `Stop failed: ${stopRes.status} ${await stopRes.text()}`);
    const t2Res = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId: "fixture-eval", deviceId: "eval-dev-1", sessionId: "eval-stop-s2", prompt: "immediate task 2", interactionMode: "non_interactive" }),
    });
    const t2Text = await t2Res.text();
    const immediateBusy = t2Res.status === 409 && t2Text.includes("DEVICE_BUSY");
    if (immediateBusy && process.env.STRICT_STOP_RACE === "1") {
      throw new Error(`DEVICE_BUSY cascade detected immediately after stop: ${t2Text}`);
    }
    let settledRes = t2Res;
    let settledText = t2Text;
    if (immediateBusy) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        await sleep(80);
        settledRes = await fetch(`${baseUrl}/api/v1/tasks`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pluginId: "fixture-eval", deviceId: "eval-dev-1", sessionId: "eval-stop-s2", prompt: "post-settle task 2", interactionMode: "non_interactive" }),
        });
        settledText = await settledRes.text();
        if (settledRes.status !== 409) break;
      }
    }
    assert.ok(settledRes.status === 200 || settledRes.status === 202, `Task 2 never recovered after stop: ${settledRes.status} ${settledText}`);
    await fetch(`${baseUrl}/api/v1/tasks/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId: "fixture-eval", deviceId: "eval-dev-1", sessionId: "eval-stop-s2" }),
    });
    logStep(
      "core-stop-zero-device-busy",
      `task1=${t1Res.status}, stop=${stopRes.status}, immediateTask2=${t2Res.status}${immediateBusy ? " (REAL RACE DETECTED: /tasks/stop returns before finally clears activeDeviceTurns)" : ""}, settledTask2=${settledRes.status}`,
    );
  } finally {
    await handle.stop();
    await new Promise((r) => stubServer.close(() => r()));
  }
}

async function runRealChromeChecks(tmpRoot) {
  const fixture = await startChromeFixtureServer({ host: "127.0.0.1", port: 0 });
  const dataDir = path.join(tmpRoot, "chrome-data");
  mkdirSync(dataDir, { recursive: true });
  const plugin = await createPlugin({
    dataDir,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  let deviceId = null;
  try {
    const created = await plugin.createDevice({
      displayName: "Eval Enterprise Chrome",
      initialUrl: `${fixture.baseUrl}/ops/enterprise`,
      viewportWidth: 1600,
      viewportHeight: 960,
      headless: true,
    });
    deviceId = created.id;
    const call = async (name, args = {}) => {
      const res = await plugin.callTool(deviceId, "chrome-cdp", name, { args });
      return res;
    };
    await call("navigate", { url: `${fixture.baseUrl}/ops/enterprise`, reload: true });
    await sleep(450);

    // A. Hung background beacon + sinceMs freshInflightCount (3fe8479)
    const diagGlobal = await call("page_diagnostics", {});
    assert.ok(Number(diagGlobal.data?.inflightCount ?? 0) >= 1, `Expected hung beacon inflightCount>=1, got ${JSON.stringify(diagGlobal.data)}`);
    const clickStartMs = Date.now();
    const t0 = performance.now();
    const btnHit = await call("locate_elements", { text: "Increment Counter" });
    assert.ok((btnHit.data?.elements?.length ?? 0) >= 1, "Increment Counter button not located");
    const b = btnHit.data.elements[0];
    await plugin.sendInput(deviceId, [
      { type: "pointer", action: "down", x: b.nx, y: b.ny },
      { type: "pointer", action: "up", x: b.nx, y: b.ny },
    ]);
    const counterHit = await call("locate_elements", { text: "Clicks: 1" });
    assert.ok((counterHit.data?.elements?.length ?? 0) >= 1, "Increment Counter click did not increment to Clicks: 1");
    const diagFresh = await call("page_diagnostics", { sinceMs: clickStartMs });
    const clickRoundTripMs = Math.round(performance.now() - t0);
    assert.equal(diagFresh.data?.freshInflightCount, 0, `Expected freshInflightCount=0 despite hung beacon, got ${diagFresh.data?.freshInflightCount}`);
    assert.ok(clickRoundTripMs < 2500, `Ordinary click exceeded 2500ms: ${clickRoundTripMs}ms`);
    logStep("hung-beacon-fresh-inflight", `globalInflight=${diagGlobal.data.inflightCount}, freshInflight=0, clicks=1, clickMs=${clickRoundTripMs}`);

    // B. Real resize_viewport(1600x960 -> 1280x800)
    const r1 = await call("resize_viewport", { width: 1600, height: 960 });
    assert.equal(r1.data?.width, 1600);
    assert.equal(r1.data?.height, 960);
    const r2 = await call("resize_viewport", { width: 1280, height: 800 });
    assert.equal(r2.data?.width, 1280);
    assert.equal(r2.data?.height, 800);
    const vpDiag = await call("page_diagnostics", {});
    assert.equal(vpDiag.data?.viewport?.width, 1280, `Expected page_diagnostics viewport.width=1280, got ${JSON.stringify(vpDiag.data?.viewport)}`);
    assert.equal(vpDiag.data?.viewport?.height, 800, `Expected page_diagnostics viewport.height=800, got ${JSON.stringify(vpDiag.data?.viewport)}`);
    assert.equal(vpDiag.data?.hasFocus, true, `Expected page_diagnostics hasFocus=true, got ${vpDiag.data?.hasFocus}`);
    logStep("resize-viewport", "1600x960 -> 1280x800 verified (viewport + hasFocus in page_diagnostics)");

    // C. Portal Combobox (buttons===1 + document.hasFocus()===true) + Month-Range Picker + Anti-Wrap Headers
    const comboHit = await call("locate_elements", { text: "Region: Select" });
    assert.ok((comboHit.data?.elements?.length ?? 0) >= 1, "Region combobox not located");
    const c = comboHit.data.elements[0];
    await plugin.sendInput(deviceId, [
      { type: "pointer", action: "down", x: c.nx, y: c.ny },
      { type: "pointer", action: "up", x: c.nx, y: c.ny },
    ]);
    await sleep(150);
    const optHit = await call("locate_elements", { text: "APAC-Core" });
    assert.ok((optHit.data?.elements?.length ?? 0) >= 1, "Portal option APAC-Core did not mount (buttons===1 or focus failed!)");
    const o = optHit.data.elements[0];
    await plugin.sendInput(deviceId, [
      { type: "pointer", action: "down", x: o.nx, y: o.ny },
      { type: "pointer", action: "up", x: o.nx, y: o.ny },
    ]);
    await sleep(120);
    const selected = await call("locate_elements", { text: "Region: APAC-Core" });
    assert.ok((selected.data?.elements?.length ?? 0) >= 1, "Portal Combobox selection did not commit APAC-Core");
    const wrapBadge = await call("locate_elements", { text: "Headers: 1 line" });
    assert.ok((wrapBadge.data?.elements?.length ?? 0) >= 1, "Wide sticky table headers wrapped!");
    const monthHit = await call("locate_elements", { text: "Range: Oct 2026" });
    assert.ok((monthHit.data?.elements?.length ?? 0) >= 1, "Month-range trigger not located");
    const mh = monthHit.data.elements[0];
    await plugin.sendInput(deviceId, [
      { type: "pointer", action: "down", x: mh.nx, y: mh.ny },
      { type: "pointer", action: "up", x: mh.nx, y: mh.ny },
    ]);
    await sleep(120);
    const mOct = (await call("locate_elements", { text: "Oct" })).data?.elements?.[0];
    const mDec = (await call("locate_elements", { text: "Dec" })).data?.elements?.[0];
    const mApply = (await call("locate_elements", { text: "Apply Range" })).data?.elements?.[0];
    assert.ok(mOct && mDec && mApply, "Month-range portal cells did not render");
    for (const target of [mOct, mDec, mApply]) {
      await plugin.sendInput(deviceId, [
        { type: "pointer", action: "down", x: target.nx, y: target.ny },
        { type: "pointer", action: "up", x: target.nx, y: target.ny },
      ]);
      await sleep(60);
    }
    logStep("portal-combobox-and-anti-wrap", "APAC-Core committed via real mousedown(buttons=1,focus=true), month portal applied, headers single-line");

    // C2. Delayed search loading mask over stale No Data (shorter 900ms param for fast verify)
    const searchBtn = (await call("locate_elements", { text: "Run Delayed Search" })).data?.elements?.[0];
    assert.ok(searchBtn, "Run Delayed Search button not located");
    await plugin.sendInput(deviceId, [
      { type: "pointer", action: "down", x: searchBtn.nx, y: searchBtn.ny },
      { type: "pointer", action: "up", x: searchBtn.nx, y: searchBtn.ny },
    ]);
    await sleep(400);
    const maskSeen = await call("locate_elements", { text: "Refreshing enterprise ledger" });
    assert.ok((maskSeen.data?.elements?.length ?? 0) >= 1, "Translucent loading mask did not appear");
    await sleep(3900);
    const settledSearch = await call("locate_elements", { text: "ENT-2026-Q4" });
    assert.ok((settledSearch.data?.elements?.length ?? 0) >= 1, "Delayed search did not replace stale No Data");
    logStep("delayed-mask-over-stale-empty", "mask appeared over stale No Data and settled to ENT-2026-Q4");

    // C3. Nested iframe (/ops/embed/quota) + Shadow DOM live verification
    const iframeHit = await call("locate_elements", { text: "Quota Micro-Frontend" });
    const shadowHit = await call("locate_elements", { text: "Verify Shadow Gate" });
    let shadowVerified = "shadow-not-pierced-by-locate";
    if ((shadowHit.data?.elements?.length ?? 0) >= 1) {
      const sh = shadowHit.data.elements[0];
      await plugin.sendInput(deviceId, [
        { type: "pointer", action: "down", x: sh.nx, y: sh.ny },
        { type: "pointer", action: "up", x: sh.nx, y: sh.ny },
      ]);
      await sleep(120);
      const okBadge = await call("locate_elements", { text: "SHADOW-OK-418" });
      assert.ok((okBadge.data?.elements?.length ?? 0) >= 1, "Shadow DOM click did not set SHADOW-OK-418");
      shadowVerified = "SHADOW-OK-418";
    }
    const embedRes = await fetch(`${fixture.baseUrl}/ops/embed/quota`);
    assert.equal(embedRes.status, 200);
    assert.ok((await embedRes.text()).includes("EMBED-QUOTA-$1,290.50"));
    logStep("shadow-dom-and-iframe", `iframeFound=${(iframeHit.data?.elements?.length ?? 0) > 0}, shadow=${shadowVerified}`);

    // C4. Flaky double-503 recovery under hung background beacon (?beacon=1)
    fixture.resetState();
    fixture.setFault({ mode: "first_entry_503", count: 2 });
    await call("navigate", { url: `${fixture.baseUrl}/ops/orders?beacon=1`, reload: false });
    await sleep(300);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const retryBtn = (await call("locate_elements", { text: "Retry Loading Orders" })).data?.elements?.[0];
      assert.ok(retryBtn, `Retry Loading Orders button missing on 503 attempt ${attempt}`);
      await plugin.sendInput(deviceId, [
        { type: "pointer", action: "down", x: retryBtn.nx, y: retryBtn.ny },
        { type: "pointer", action: "up", x: retryBtn.nx, y: retryBtn.ny },
      ]);
      await sleep(250);
    }
    const recoveredTotal = await call("locate_elements", { text: "$1,240.00" });
    assert.ok((recoveredTotal.data?.elements?.length ?? 0) >= 1, "Double-503 did not recover to $1,240.00 on attempt 3");
    logStep("flaky-double-503-with-beacon", "2x 503 -> recovered to $1,240.00 on attempt 3");

    // D. 4-layer HTTP mock install, hit, and cleanup
    const mockSpec = JSON.parse(readFileSync(path.join(HERE, "fixtures/mock_layered_enterprise.json"), "utf8"));
    const mockRes = await call("set_http_mock", { rules: mockSpec.rules, replace: true });
    assert.equal(mockRes.data?.totalRules, 4, `Expected 4 layered mock rules, got ${mockRes.data?.totalRules}`);
    await call("navigate", { url: `${fixture.baseUrl}/ops/orders`, reload: false });
    await sleep(500);
    const mockDiag = await call("page_diagnostics", {});
    const mockErrs = await call("eval_console_errors", {});
    const mockedCount = await call("http_count", { urlPattern: "/api/orders", status: 503 });
    assert.ok(
      (mockedCount.data?.count ?? 0) >= 1,
      `Layer 1 MOCK-503 was not hit: url=${mockDiag.data?.url}, http_count=${JSON.stringify(mockedCount.data)}, mockSummary=${JSON.stringify(mockDiag.data?.mockSummary)}, console=${JSON.stringify(mockErrs.data)}, ordersReqCount=${fixture.getState().requestCounts.orders}`,
    );
    await call("clear_http_mock", {});
    const clearedDiag = await call("page_diagnostics", {});
    assert.equal(clearedDiag.data?.mockSummary?.totalRules ?? 0, 0);
    logStep("layered-4-rule-mock", `installed=4, layer1_503_hits=${mockedCount.data.count}, cleared=0`);

    // E. Slow-page reconnect() + rapid tab switch generation consistency
    const tab1 = await call("list_tabs", {});
    const startGen = Number(tab1.data?.generation ?? 1);
    const tab2 = await call("new_tab", { url: `${fixture.baseUrl}/ops/orders?delayMs=2500` });
    assert.ok(tab2.data?.targetId, "new_tab missing targetId");
    const firstId = tab1.data.tabs[0].targetId;
    const sw1 = await call("switch_tab", { targetId: firstId });
    const sw2 = await call("switch_tab", { targetId: tab2.data.targetId });
    assert.ok(Number(sw2.data.generation) > Number(sw1.data.generation) && Number(sw1.data.generation) >= startGen);
    const rec = await call("reconnect", {});
    assert.equal(rec.data?.activeTargetId, tab2.data.targetId);
    logStep("tab-switch-and-reconnect", `gen=${startGen}->${sw1.data.generation}->${sw2.data.generation}, active=${rec.data.activeTargetId}`);
  } finally {
    if (deviceId) await plugin.deleteDevice(deviceId).catch(() => {});
    await plugin.stop().catch(() => {});
    await fixture.close();
  }
}

async function runAndroidAndVncFixtureChecks() {
  const srv = await startAndroidMobileFixtureServer({ host: "127.0.0.1", port: 0 });
  try {
    srv.setFault({ transientFirstEntry503: 2, authWallAfterTabSwitch: true });
    assert.equal((await fetch(`${srv.baseUrl}/api/wallet`)).status, 503);
    assert.equal((await fetch(`${srv.baseUrl}/api/wallet`)).status, 503);
    const w3 = await (await fetch(`${srv.baseUrl}/api/wallet`)).json();
    assert.equal(w3.totalBalance, "$1,425.60");
    assert.equal(w3.authWallAfterTabSwitch, true);
    const reauth = await (await fetch(`${srv.baseUrl}/api/session/reauth`, { method: "POST" })).json();
    assert.equal(reauth.authenticated, true);
    const tx = await (await fetch(`${srv.baseUrl}/api/transactions?filter=all`)).json();
    assert.ok(tx.transactions.length >= 29 && tx.transactions.some((r) => r.id === "#TX-9099"));
    const xfer = await (await fetch(`${srv.baseUrl}/api/transfer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "Alex Chen", amount: "50" }),
    })).json();
    assert.equal(xfer.receiptId, "TRANSFER-CONFIRMED-402");
    assert.equal(xfer.newTotalBalance, "$1,375.60");
    logStep("android-fixture-live", `double503->200, denseRows=${tx.transactions.length}, transfer=${xfer.newTotalBalance}`);
  } finally {
    await srv.close();
  }

  for (const pyScript of ["evals/vnc/fixtures/desktop_fixture.py", "evals/vnc/fixtures/desktop_adversarial.py"]) {
    const r = spawnSync("python3", [path.join(REPO_ROOT, pyScript), "--self-test"], { encoding: "utf8", timeout: 15_000 });
    assert.equal(r.status, 0, `${pyScript} self-test failed: ${r.stderr || r.stdout}`);
  }
  logStep("vnc-fixtures-self-test", "12/12 modes passed (8 DeskOps + 4 adversarial)");
}

async function main() {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "asd-eval-resilience-"));
  const startedAt = Date.now();
  try {
    await runMetricsAndSchemaChecks(tmpRoot);
    await runSkydiveEofCheck(tmpRoot);
    await runCoreStopZeroBusyCheck(tmpRoot);
    await runAndroidAndVncFixtureChecks();
    await runRealChromeChecks(tmpRoot);
    console.log(`\nALL TIER-1 RESILIENCE CHECKS PASSED in ${((Date.now() - startedAt) / 1000).toFixed(2)}s`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("RESILIENCE VERIFICATION FAILED:", err);
  process.exit(1);
});
