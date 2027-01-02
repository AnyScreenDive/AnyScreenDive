import assert from "node:assert/strict";
import { stat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { resolveCorePaths, startCoreServer } from "../src/extension.ts";
import {
  applyActiveTurnRunCard,
  buildActiveTurnSnapshot,
  createActiveTurnState,
  reduceActiveTurnEvent,
  type ActiveTurnState,
} from "../src/pi/pure-active-turn.ts";
import { createPersistedMessage, readUiProjection, writeUiProjectionAtomic } from "../src/pi/session-persistence.ts";
import { TurnEventAccumulator } from "../src/pi/session-events.ts";

const agui = (event: Record<string, unknown>) => ({ type: "agui" as const, event });
const step = (state: ActiveTurnState, event: Record<string, unknown>, at: number) =>
  reduceActiveTurnEvent(state, agui(event), at);

test("active turn reducer accumulates thinking, text, tool states, and builds an in-flight snapshot", () => {
  const startedAtMs = 1_700_000_000_000;
  let state = createActiveTurnState(startedAtMs, "thinking");
  state = step(state, { type: "RUN_STARTED" }, startedAtMs + 10);
  state = step(state, { type: "THINKING_START" }, startedAtMs + 20);
  state = step(state, { type: "THINKING_CONTENT", delta: "Inspecting" }, startedAtMs + 30);
  state = step(state, { type: "THINKING_CONTENT", delta: " page" }, startedAtMs + 40);
  state = step(state, { type: "THINKING_END", durationMs: 1200 }, startedAtMs + 1220);
  state = step(state, { type: "TEXT_MESSAGE_CONTENT", delta: "Checking page." }, startedAtMs + 1300);
  state = step(
    state,
    {
      type: "TOOL_CALL_START",
      toolCallId: "tc-1",
      toolCallName: "run_skydive_case",
      category: "automation",
      argsSummary: "Verify button",
      precedingText: "Checking page.",
    },
    startedAtMs + 2000,
  );
  state = step(state, { type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: '{"prompt":"Verify button"}' }, startedAtMs + 2010);
  state = step(
    state,
    {
      type: "CUSTOM",
      name: "tool_call_progress",
      value: {
        toolCallId: "tc-1",
        text: "Stage 1/2 running",
        stageIndex: 1,
        stageTotal: 2,
        phase: "executing",
        liveTailLines: ["tap 10 20"],
      },
    },
    startedAtMs + 5000,
  );
  const runCard = {
    runId: "run-1",
    title: "Verify button",
    status: "running" as const,
    stagesPassed: 0,
    totalStages: 2,
    runDirectoryPath: "/tmp/run-1",
    hasReportFile: false,
    stages: [],
    ticks: [],
  };
  state = applyActiveTurnRunCard(state, "tc-1", runCard);
  state = step(state, { type: "TOOL_CALL_START", toolCallId: "tc-2", toolCallName: "read", argsSummary: "README" }, startedAtMs + 6000);
  state = step(state, { type: "TOOL_CALL_RESULT", toolCallId: "tc-1", ok: true, content: "Passed 2/2", elapsedMs: 4000 }, startedAtMs + 6500);
  state = step(state, { type: "STATE_SNAPSHOT", snapshot: { turnPhase: "automating", activeToolName: "run_skydive_case" } }, startedAtMs + 6600);

  const snapshot = buildActiveTurnSnapshot(state, { turnId: "turn-abc", nowMs: startedAtMs + 10_000 });
  assert.equal(snapshot.startedAtMs, startedAtMs);
  assert.equal(snapshot.phase, "automating");
  assert.equal(snapshot.assistantMessage.id, "asst-turn-abc");
  assert.equal(snapshot.assistantMessage.role, "assistantTurn");
  assert.equal(snapshot.assistantMessage.text, "");
  assert.equal(snapshot.assistantMessage.thinkingText, "Inspecting page");
  assert.equal(snapshot.assistantMessage.thinkingDurationMs, 1200);
  assert.equal(snapshot.assistantMessage.turnPhase, "automating");
  assert.equal(snapshot.assistantMessage.runCard?.runId, "run-1");
  assert.equal(snapshot.assistantMessage.toolCalls?.length, 2);
  const completed = snapshot.assistantMessage.toolCalls?.[0];
  assert.equal(completed?.id, "tc-1");
  assert.equal(completed?.status, "done");
  assert.equal(completed?.outputPreview, "Passed 2/2");
  assert.equal(completed?.elapsedMs, 4000);
  assert.equal(completed?.precedingText, "Checking page.");
  assert.equal(completed?.progressText, "Stage 1/2 running");
  assert.equal(completed?.stageIndex, 1);
  assert.equal(completed?.stageTotal, 2);
  assert.equal(completed?.phase, "executing");
  assert.deepEqual(completed?.liveTailLines, ["tap 10 20"]);
  assert.equal(completed?.argsJson, '{"prompt":"Verify button"}');
  assert.equal(completed?.runCard?.runId, "run-1");
  assert.equal(completed?.startedAtMs, startedAtMs + 2000);
  assert.equal(completed?.finishedAtMs, startedAtMs + 6500);
  const running = snapshot.assistantMessage.toolCalls?.[1];
  assert.equal(running?.id, "tc-2");
  assert.equal(running?.status, "running");
  assert.equal(running?.startedAtMs, startedAtMs + 6000);
});

test("active turn reducer tracks live thinking duration and final turn_end metrics", () => {
  const startedAtMs = 1_700_000_100_000;
  let state = createActiveTurnState(startedAtMs, "thinking");
  state = step(state, { type: "THINKING_CONTENT", delta: "Deep thought" }, startedAtMs + 100);
  const inFlight = buildActiveTurnSnapshot(state, { turnId: "turn-live", nowMs: startedAtMs + 5000 });
  assert.equal(inFlight.phase, "thinking");
  assert.equal(inFlight.assistantMessage.thinkingDurationMs, 4900);
  assert.equal(inFlight.assistantMessage.thinkingText, "Deep thought");

  state = reduceActiveTurnEvent(
    state,
    {
      type: "turn_end",
      text: "All done",
      trailingText: "All done",
      thinking: "Deep thought",
      thinkingDurationMs: 5100,
      turnDurationMs: 5200,
      tokenUsage: { input: 10, output: 4 },
    },
    startedAtMs + 5200,
  );
  assert.equal(state.thinkingStartedAtMs, null);
  assert.equal(state.totalThinkMs, 5100);
  assert.equal(state.turnDurationMs, 5200);
  assert.deepEqual(state.tokenUsage, { input: 10, output: 4 });
  const finalSnapshot = buildActiveTurnSnapshot(state, { turnId: "turn-live", nowMs: startedAtMs + 9000 });
  assert.equal(finalSnapshot.assistantMessage.text, "All done");
  assert.equal(finalSnapshot.assistantMessage.thinkingDurationMs, 5100);
  assert.equal(finalSnapshot.assistantMessage.turnDurationMs, 5200);
  assert.deepEqual(finalSnapshot.assistantMessage.tokenUsage, { input: 10, output: 4 });
});

test("distinct thinking blocks are separated by blank lines in live and persisted thinkingText", () => {
  const startedAtMs = 1_700_000_200_000;
  let state = createActiveTurnState(startedAtMs, "thinking");
  state = step(state, { type: "THINKING_START" }, startedAtMs + 10);
  state = step(state, { type: "THINKING_CONTENT", delta: "First block ends here." }, startedAtMs + 20);
  state = step(state, { type: "THINKING_END", durationMs: 50 }, startedAtMs + 60);
  state = step(state, { type: "THINKING_START" }, startedAtMs + 70);
  state = step(state, { type: "THINKING_CONTENT", delta: "Second block starts." }, startedAtMs + 80);
  assert.equal(state.thinking, "First block ends here.\n\nSecond block starts.");

  const emitted: Array<Record<string, unknown>> = [];
  const acc = new TurnEventAccumulator({
    getThreadId: () => "sess-think",
    emit: (payload) => emitted.push(payload),
    emitStatus: () => {},
    onTurnFinalized: () => {},
    onCompactionEnd: () => {},
  });
  acc.beginTurn("turn-think");
  const thinkingDelta = (delta: string) =>
    acc.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } });
  const thinkingEnd = (content: string) =>
    acc.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content } });
  thinkingDelta("Let me navigate to the admin portal first.");
  thinkingEnd("Let me navigate to the admin portal first.");
  acc.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Checking the dashboard." } });
  acc.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
  thinkingDelta("Now inspect the orders grid.");
  thinkingEnd("Now inspect the orders grid.");
  acc.handleSessionEvent({ type: "agent_end" });
  const turnEnd = emitted.find((payload) => payload.type === "turn_end");
  assert.equal(turnEnd?.thinking, "Let me navigate to the admin portal first.\n\nNow inspect the orders grid.");
  assert.equal(turnEnd?.text, "Checking the dashboard.");
});

test("GET /api/v1/sessions/:sessionId merges the in-flight assistant snapshot without duplicating after persistence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-active-snap-"));
  await using resources = new AsyncDisposableStack();
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(root, "data"), config: path.join(root, "config"), cache: path.join(root, "cache") },
  });
  const handle = await startCoreServer({ paths, port: 0, loadPlugins: false, writeAppControl: false, acquireLock: false });
  resources.defer(() => handle.stop());
  const headers = { Authorization: `Bearer ${handle.token}` };
  const sessionId = "sess-active-snap-1";
  await writeUiProjectionAtomic(handle.paths.piSessionsDir, {
    schemaVersion: 2,
    sessionId,
    deviceKey: "chrome-cdp:dev-1",
    pluginId: "chrome-cdp",
    deviceId: "dev-1",
    platform: "web",
    title: "Inspect",
    messages: [createPersistedMessage("user", { text: "Inspect the page" })],
    lastOriginalUserPrompt: "Inspect the page",
    modelId: "fixture-model",
    thinkingLevel: "high",
    pendingQuestion: null,
    followUpQueue: [],
    contextWindowState: null,
    updatedAtMs: Date.now(),
  });
  let releaseConfig!: () => void;
  const configGate = new Promise<void>((resolve) => {
    releaseConfig = resolve;
  });
  const ctrl = handle.runtime.sessionRegistry.getOrCreate({
    sessionId,
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    cwd: root,
    sessionDir: handle.paths.piSessionsDir,
    mediaRoot: handle.paths.chatMediaDir,
    port: { listDevices: async () => [], listTools: async () => [] } as never,
    toolDispatcher: {} as never,
    llmConfig: { provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "fixture-model", statefulKvCache: false },
    getLlmConfig: async () => {
      await configGate;
      throw new Error("stop turn");
    },
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: handle.paths.runsDir,
      ospBaseUrl: handle.baseUrl,
      llm: { baseUrl: "http://127.0.0.1:11434/v1", model: "fixture-model" },
    }),
  });
  const turn = ctrl.enqueueTurn({ turnId: "turn-snap-1", prompt: "Inspect the page" });
  const startedDeadline = Date.now() + 2_000;
  while (ctrl.activeTurnStartedAtMs === null && Date.now() < startedDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(ctrl.activeTurnStartedAtMs !== null);
  ctrl.accumulator.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Checking layout" } });
  ctrl.accumulator.handleSessionEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Opening page" } });
  ctrl.accumulator.handleSessionEvent({ type: "tool_execution_start", toolCallId: "tc-live-1", toolName: "run_skydive_case", args: { prompt: "Inspect" } });
  ctrl.accumulator.handleSessionEvent({
    type: "tool_execution_update",
    toolCallId: "tc-live-1",
    partialResult: {
      content: [{ type: "text", text: "Stage 1/2" }],
      details: { callId: "tc-live-1", stageIndex: 1, stageTotal: 2, phase: "executing", liveTailLines: ["tap 1 2"] },
    },
  });
  const fetchSession = async () => {
    const resp = await fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}`, { headers });
    assert.equal(resp.status, 200);
    return (await resp.json()) as {
      session: {
        isRunning: boolean;
        activeTurnStartedAtMs: number | null;
        activeTurnPhase: string | null;
        activeTurnMessageId: string | null;
        messages: Array<Record<string, unknown>>;
      };
    };
  };
  const runningSession = (await fetchSession()).session;
  assert.equal(runningSession.isRunning, true);
  assert.equal(runningSession.activeTurnStartedAtMs, ctrl.activeTurnStartedAtMs);
  assert.equal(runningSession.activeTurnPhase, "automating");
  assert.equal(runningSession.activeTurnMessageId, "asst-turn-snap-1");
  assert.equal(runningSession.messages.length, 2);
  const inFlight = runningSession.messages[1]!;
  assert.equal(inFlight.id, "asst-turn-snap-1");
  assert.equal(inFlight.role, "assistantTurn");
  assert.equal(inFlight.thinkingText, "Checking layout");
  assert.equal(inFlight.text, "");
  const toolCalls = inFlight.toolCalls as Array<Record<string, unknown>>;
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0]!.id, "tc-live-1");
  assert.equal(toolCalls[0]!.status, "running");
  assert.equal(toolCalls[0]!.progressText, "Stage 1/2");
  assert.equal(toolCalls[0]!.stageIndex, 1);
  assert.equal(toolCalls[0]!.stageTotal, 2);
  assert.deepEqual(toolCalls[0]!.liveTailLines, ["tap 1 2"]);
  assert.equal(toolCalls[0]!.precedingText, "Opening page");

  // Simulate the persist-before-snapshot-clear window: the route must not append a duplicate message.
  const persisted = await readUiProjection(handle.paths.piSessionsDir, sessionId);
  assert.ok(persisted);
  persisted.messages.push(
    createPersistedMessage("assistantTurn", {
      id: "asst-turn-snap-1",
      text: "",
      thinkingText: "Checking layout",
      toolCalls: [{ id: "tc-live-1", toolName: "run_skydive_case", argsSummary: "Inspect", status: "done" }],
    }),
  );
  await writeUiProjectionAtomic(handle.paths.piSessionsDir, persisted);
  const dedupSession = (await fetchSession()).session;
  assert.equal(dedupSession.activeTurnMessageId, "asst-turn-snap-1");
  assert.equal(dedupSession.messages.filter((m) => m.id === "asst-turn-snap-1").length, 1);
  assert.equal(dedupSession.messages.length, 2);

  releaseConfig();
  await assert.rejects(turn, /stop turn/);
  const settledDeadline = Date.now() + 2_000;
  while (ctrl.isTurnActive && Date.now() < settledDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const settledSession = (await fetchSession()).session;
  assert.equal(settledSession.isRunning, false);
  assert.equal(settledSession.activeTurnStartedAtMs, null);
  assert.equal(settledSession.activeTurnPhase, null);
  assert.equal(settledSession.activeTurnMessageId, null);
  assert.equal(settledSession.messages.filter((m) => m.id === "asst-turn-snap-1").length, 1);
  assert.equal(settledSession.messages.length, 2);
});

test("screenshot tool results persist bytes to chat-media and keep .ui.json under 10 KB", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-media-ui-"));
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") },
  });
  const handle = await startCoreServer({ port: 0, paths, loadPlugins: false, writeAppControl: false, acquireLock: false });
  try {
    const sessionId = "sess-media-slim";
    const ctrl = await handle.runtime.sessionRegistry.getOrCreate({
      sessionId, pluginId: parsePluginId("chrome-cdp"), deviceId: parseDeviceId("dev-1"), platform: "web",
      cwd: tmpDir, sessionDir: paths.piSessionsDir, mediaRoot: paths.chatMediaDir,
      port: { listDevices: async () => [], listTools: async () => [] } as never,
      toolDispatcher: {} as never,
      llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:19999/v1", model: "m", apiKey: "k", statefulKvCache: false },
      runSkydive: async () => { throw new Error("unused"); },
      getDefaultSkydiveConfig: () => ({ runsDir: paths.runsDir, ospBaseUrl: "http://127.0.0.1:19999", llm: { baseUrl: "http://127.0.0.1:19999/v1", model: "m" } }),
    });
    const emitted: Array<Record<string, unknown>> = [];
    ctrl.on("event", (ev) => emitted.push(ev as Record<string, unknown>));
    ctrl.accumulator.beginTurn("turn-img");
    for (let i = 0; i < 4; i += 1) {
      const bytes = Buffer.alloc(200_000, i + 1);
      const id = `tc-shot-${i}`;
      ctrl.accumulator.handleSessionEvent({ type: "tool_execution_start", toolCallId: id, toolName: "device_screenshot", args: {} });
      ctrl.accumulator.handleSessionEvent({
        type: "tool_execution_end", toolCallId: id, toolName: "device_screenshot",
        result: { content: [{ type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") }], details: { ok: true, width: 800, height: 600 } },
      });
    }
    ctrl.accumulator.finalizeTurn();
    const snap = ctrl.getActiveTurnSnapshot();
    const serializedEvents = JSON.stringify(emitted);
    assert.ok(serializedEvents.includes(`/chat-media/${sessionId}/`) && !serializedEvents.includes("data:image/"));
    await (ctrl as unknown as { persistAssistantTurn(t: string, m: Record<string, unknown>): Promise<void> }).persistAssistantTurn("Done", { id: "asst-turn-img" });
    const uiInfo = await stat(path.join(paths.piSessionsDir, `${sessionId}.ui.json`));
    assert.ok(uiInfo.size < 10_240, `Expected .ui.json < 10 KB, got ${uiInfo.size}`);
    const proj = await readUiProjection(paths.piSessionsDir, sessionId);
    const mediaUrl = proj?.messages[0]?.toolCalls?.[0]?.mediaUrl ?? "";
    assert.ok(mediaUrl.startsWith(`/chat-media/${sessionId}/`) && mediaUrl.endsWith(".jpg"));
    assert.equal((await stat(path.join(paths.chatMediaDir, mediaUrl.slice("/chat-media/".length)))).size, 200_000);
    assert.equal(snap, null);
  } finally {
    await handle.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
