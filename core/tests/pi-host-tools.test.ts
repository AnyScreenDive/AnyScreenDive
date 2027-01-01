import assert from "node:assert/strict";
import test from "node:test";
import { parseDeviceId, parsePluginId, type GenerationId, type ToolkitSpec } from "@anyscreendive/protocol";
import { dispatchDeviceTool } from "../src/pi/device-host-tools.ts";
import { createBridgedOspPluginTools, createHostTools, type HostToolsContext } from "../src/pi/host-tools.ts";
import { createAskUserRuntimeState } from "../src/pi/pure-ask-user.ts";
import { serializedTextBlockBytes } from "../src/pi/pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "../src/pi/pure-write-action.ts";
import { ToolDispatcher } from "../src/plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../src/plugins/types.ts";
import { createInitialRunCard, reduceSkydiveEvent, type SkydiveRunCardState } from "../src/skydive/live-reducer.ts";
import type { SkydiveRunResult } from "../src/skydive/runner.ts";

function makeEvidenceCard(): SkydiveRunCardState {
  let card = createInitialRunCard({ runId: "run-evidence", title: "Verify hotel page", runDirectoryPath: "/tmp/run-evidence" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open hotel page" }] });
  card = reduceSkydiveEvent(card, {
    event_type: "stage_outcome",
    stage_index: 1,
    status: "fail",
    audit: {
      verdict: "fail",
      ok: false,
      why: "Expected hotel title but screen shows home page",
      tier: 1,
      meta: { observed: "实际显示首页，未出现酒店预订标题" },
      frame_paths: ["frames/ckpt_S01_settled.jpg"],
      key_points_checked: [
        { point: "Hotel title visible", ok: false, verdict: "fail", observed: "实际显示首页", frame_path: "frames/ckpt_S01_settled.jpg" },
      ],
      cross_stage_ledger: [
        { key: "page_title", value: "酒店预订", stage_index: 1, frame_path: "frames/ckpt_S01_settled.jpg", source: "model", verified: false },
      ],
    },
  });
  card = reduceSkydiveEvent(card, {
    event_type: "run_summary",
    ok: false,
    outcome: "fail",
    wall_sec: 7.5,
    total_wall_sec: 16.2,
    failure_kind: "assertion_failed",
    attempted_write_tools: ["tap"],
    passed_stages: 0,
    total_stages: 1,
  });
  return card;
}

function makeCtx(runResult: SkydiveRunResult): HostToolsContext {
  return {
    sessionId: "sess-evidence",
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    port: { listDevices: async () => [], listTools: async () => [] },
    toolDispatcher: new ToolDispatcher(),
    askUserState: createAskUserRuntimeState(),
    runSkydive: async () => runResult,
    getDefaultSkydiveConfig: () => ({
      runsDir: "/tmp/runs",
      ospBaseUrl: "http://127.0.0.1:1",
      ospToken: "token",
      llm: { baseUrl: "http://127.0.0.1:1/v1", model: "fixture" },
      repoRoot: "/tmp/repo",
      baseEnv: {},
    }),
    emitSurface: () => {},
  } as unknown as HostToolsContext;
}

test("run_skydive_case summary returns bounded observed evidence, frame map, verification state, and run metadata", async () => {
  const runCardUpdates: unknown[] = [];
  const runResult: SkydiveRunResult = {
    ok: false,
    runId: "run-evidence",
    status: "failed",
    outcome: "fail",
    failureKind: "assertion_failed",
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: ["tap"],
    stagesPassed: 0,
    totalStages: 1,
    wallSec: 7.5,
    totalWallSec: 16.2,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-evidence",
    hasVideo: false,
    card: makeEvidenceCard(),
    forensics: [],
  };
  const ctx = makeCtx(runResult);
  (ctx as { onRunCard?: (callId: string, card: unknown) => void }).onRunCard = (callId, c) =>
    runCardUpdates.push({ callId, c });
  const runTool = createHostTools(ctx).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-evidence", { prompt: "Verify hotel page" });
  assert.equal(runCardUpdates.length, 1);
  const textPart = reply.content[0];
  assert.equal(textPart?.type, "text");
  const summaryText = textPart && textPart.type === "text" ? textPart.text : "";
  assert.ok(Buffer.byteLength(summaryText, "utf8") <= 4000);
  assert.ok(serializedTextBlockBytes(summaryText) <= 4096);
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  assert.equal(parsed.failureKind, "assertion_failed");
  assert.deepEqual(parsed.attemptedWriteTools, ["tap"]);
  assert.equal(parsed.totalWallSec, 16.2);
  assert.equal(parsed.wallSec, 7.5);

  const stages = parsed.stages as Array<Record<string, unknown>>;
  assert.equal(stages.length, 1);
  const stage = stages[0]!;
  assert.equal(stage.verificationState, "audited_fail");
  assert.ok(String(stage.observed).includes("实际显示首页"));
  assert.equal(stage.evidenceFrame, "frames/ckpt_S01_settled.jpg");
  assert.deepEqual(stage.frames, { F1: "frames/ckpt_S01_settled.jpg" });
  const assertions = stage.assertions as Array<Record<string, unknown>>;
  assert.equal(assertions[0]?.observed, "实际显示首页");
  assert.equal(assertions[0]?.framePath, "frames/ckpt_S01_settled.jpg");

  const ledger = parsed.ledger as Array<Record<string, unknown>>;
  assert.equal(ledger[0]?.framePath, "frames/ckpt_S01_settled.jpg");
  assert.equal(ledger[0]?.source, "model");
  assert.equal(ledger[0]?.verified, false);

  const details = reply.details as Record<string, unknown>;
  assert.equal(details.failureKind, "assertion_failed");
  assert.deepEqual(details.attemptedWriteTools, ["tap"]);
  assert.equal(details.totalWallSec, 16.2);
});

test("run_skydive_case marks unaudited passing stages as executed_unverified", async () => {
  let card = createInitialRunCard({ runId: "run-unaudited", title: "Unaudited stage", runDirectoryPath: "/tmp/run-unaudited" });
  card = reduceSkydiveEvent(card, { event_type: "run_plan", stages: [{ index: 1, action: "Open app" }] });
  card = reduceSkydiveEvent(card, { event_type: "stage_outcome", stage_index: 1, status: "pass" });
  card = reduceSkydiveEvent(card, { event_type: "run_summary", ok: true, outcome: "pass", passed_stages: 1, total_stages: 1 });
  const runResult: SkydiveRunResult = {
    ok: true,
    runId: "run-unaudited",
    status: "passed",
    outcome: "pass",
    failureKind: null,
    inconclusiveCount: 0,
    hasWriteAction: false,
    attemptedWriteTools: [],
    stagesPassed: 1,
    totalStages: 1,
    wallSec: 3,
    totalWallSec: 5,
    exitCode: 0,
    error: null,
    runDirectoryPath: "/tmp/run-unaudited",
    hasVideo: false,
    card,
  };
  const runTool = createHostTools(makeCtx(runResult)).find((tool) => tool.name === "run_skydive_case")!;
  const reply = await runTool.execute("call-unaudited", { prompt: "Open app" });
  const summaryText = reply.content[0]?.type === "text" ? reply.content[0].text : "";
  const parsed = JSON.parse(summaryText.split("\n")[1]!) as Record<string, unknown>;
  const stage = (parsed.stages as Array<Record<string, unknown>>)[0]!;
  assert.equal(stage.verificationState, "executed_unverified");
  assert.equal(parsed.failureKind, undefined);
  assert.equal(parsed.totalWallSec, 5);
});

test("resolveToolWriteAction respects explicit writeAction and falls back to !readOnly", () => {
  assert.equal(resolveToolWriteAction({ readOnly: false, writeAction: false }), false);
  assert.equal(resolveToolWriteAction({ readOnly: true, writeAction: false }), false);
  assert.equal(resolveToolWriteAction({ readOnly: true, writeAction: true }), true);
  assert.equal(resolveToolWriteAction({ readOnly: false, writeAction: true }), true);
  assert.equal(resolveToolWriteAction({ readOnly: false }), true);
  assert.equal(resolveToolWriteAction({ readOnly: true }), false);
  assert.equal(resolveToolWriteAction(undefined), false);

  assert.equal(didToolWriteAction({ ok: true }), true);
  assert.equal(didToolWriteAction({ ok: false, outcomeUnknown: true }), true);
  assert.equal(didToolWriteAction({ ok: false }), false);
  assert.equal(didToolWriteAction(undefined), false);
  assert.equal(isOutcomeUnknownError({ outcomeUnknown: true }), true);
  assert.equal(isOutcomeUnknownError(new Error("validation failed")), false);
});

test("bridged OSP tools latch write actions only after actual execution", async () => {
  const responses = new Map<string, { ok: boolean; summary?: string; outcomeUnknown?: boolean } | Error>();
  const port = {
    callTool: async (_deviceId: unknown, _toolkitId: unknown, toolName: string) => {
      const outcome = responses.get(toolName);
      if (outcome instanceof Error) throw outcome;
      return outcome ?? { ok: true, summary: "ok" };
    },
  } as unknown as DeviceDriverPort;
  const latched: Array<string | undefined> = [];
  const tools = createBridgedOspPluginTools(
    [
      {
        toolkitId: "demo",
        tools: [
          { name: "navigate", description: "nav", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
          { name: "open_app", description: "open", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
          { name: "submit", description: "submit", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "explicit_write", description: "write", params: {}, timeoutMs: 1000, readOnly: true, idempotent: false, writeAction: true },
          { name: "rejected", description: "rejected", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "stale", description: "stale", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
          { name: "timeout_unknown", description: "timeout", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
        ],
      },
    ],
    {
      deviceId: parseDeviceId("dev-1"),
      port,
      toolDispatcher: new ToolDispatcher(),
      getGeneration: () => 2 as GenerationId,
      onWriteActionLatched: (name) => latched.push(name),
    },
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  await byName.get("osp_demo_navigate")!.execute("c1", {});
  await byName.get("osp_demo_open_app")!.execute("c2", {});
  assert.deepEqual(latched, []);

  responses.set("rejected", { ok: false, summary: "invalid args" });
  await byName.get("osp_demo_rejected")!.execute("c3", {});
  assert.deepEqual(latched, []);

  responses.set("stale", Object.assign(new Error("stale generation"), { errorCode: "STALE_TARGET_GENERATION" }));
  await assert.rejects(() => byName.get("osp_demo_stale")!.execute("c4", {}), /stale generation/);
  assert.deepEqual(latched, []);

  await byName.get("osp_demo_submit")!.execute("c5", {});
  await byName.get("osp_demo_explicit_write")!.execute("c6", {});
  assert.deepEqual(latched, ["submit", "explicit_write"]);

  responses.set("timeout_unknown", Object.assign(new Error("timed out"), { outcomeUnknown: true }));
  await assert.rejects(() => byName.get("osp_demo_timeout_unknown")!.execute("c7", {}), /timed out/);
  assert.deepEqual(latched, ["submit", "explicit_write", "timeout_unknown"]);
});

test("dispatchDeviceTool follows writeAction metadata and skips pre-dispatch latching", async () => {
  const toolkit: ToolkitSpec = {
    toolkitId: "browser",
    tools: [
      { name: "navigate", description: "nav", params: {}, timeoutMs: 1000, readOnly: false, idempotent: true, writeAction: false },
      { name: "tap", description: "tap", params: {}, timeoutMs: 1000, readOnly: false, idempotent: false },
      { name: "read_dom", description: "read", params: {}, timeoutMs: 1000, readOnly: true, idempotent: true },
    ],
  };
  let tapResponse: { ok: boolean; summary?: string } = { ok: false, summary: "rejected" };
  const port = {
    pluginId: parsePluginId("chrome-cdp"),
    listTools: async () => [toolkit],
    callTool: async (_deviceId: unknown, _toolkitId: unknown, toolName: string) =>
      toolName === "tap" ? tapResponse : { ok: true, summary: "ok" },
  } as unknown as DeviceDriverPort;
  const latched: Array<string | undefined> = [];
  const ctx = {
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    port,
    toolDispatcher: new ToolDispatcher(),
    onWriteActionLatched: (name?: string) => latched.push(name),
  } as unknown as HostToolsContext;

  await dispatchDeviceTool(ctx, ["navigate"], {});
  await dispatchDeviceTool(ctx, ["read_dom"], {});
  assert.deepEqual(latched, []);

  await dispatchDeviceTool(ctx, ["tap"], {});
  assert.deepEqual(latched, []);

  tapResponse = { ok: true, summary: "tapped" };
  await dispatchDeviceTool(ctx, ["tap"], {});
  assert.deepEqual(latched, ["tap"]);
});
