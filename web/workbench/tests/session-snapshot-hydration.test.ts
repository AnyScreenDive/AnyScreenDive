import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyAgUiEventToState,
  hydrateSessionSnapshotState,
  resolveSessionSnapshotActiveAssistantMsgId,
  type SessionSnapshotDTO,
} from "../src/chat/lib/coreWsEventReducer.ts";
import { advanceThinkingTimer } from "../src/chat/lib/thinkingTimer.ts";
import { extractChatRunHint } from "../src/components/diveHudState.ts";
import { INITIAL_STATE } from "../src/chat/types.ts";

describe("late-joiner Pi session live snapshot hydration", () => {
  it("hydrates active turn timing, phase, and in-flight assistant message then merges live WS events without duplicating", () => {
    const startedAtMs = 1_700_000_000_000;
    const snapshot: SessionSnapshotDTO = {
      isRunning: true,
      activeTurnStartedAtMs: startedAtMs,
      activeTurnPhase: "automating",
      activeTurnMessageId: "asst-turn-1",
      messages: [
        { id: "u1", role: "user", text: "Run check", createdAtMs: startedAtMs - 100 },
        {
          id: "asst-turn-1",
          role: "assistantTurn",
          createdAtMs: startedAtMs,
          text: "",
          thinkingText: "Inspecting the page",
          thinkingDurationMs: 4200,
          turnPhase: "automating",
          toolCalls: [
            {
              id: "tc-1",
              toolName: "run_skydive_case",
              argsSummary: "Check",
              status: "running",
              precedingText: "Opening page",
              progressText: "Stage 1/2",
              stageIndex: 1,
              stageTotal: 2,
              phase: "executing",
              startedAtMs: startedAtMs + 100,
            },
            {
              id: "tc-0",
              toolName: "read",
              argsSummary: "README",
              status: "done",
              elapsedMs: 50,
              startedAtMs: startedAtMs + 20,
              finishedAtMs: startedAtMs + 70,
            },
          ],
        },
      ],
    };

    let state = hydrateSessionSnapshotState(INITIAL_STATE, snapshot);
    assert.equal(state.isRunning, true);
    assert.equal(state.activeTurnStartedAtMs, startedAtMs);
    assert.equal(state.activeTurnPhase, "automating");
    assert.equal(state.activeThinkingDurationMs, 4200);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.id, "asst-turn-1");
    assert.equal(state.messages[1]?.thinkingText, "Inspecting the page");
    assert.equal(state.messages[1]?.toolCalls?.length, 2);

    const activeId = resolveSessionSnapshotActiveAssistantMsgId(snapshot, state.messages);
    assert.equal(activeId, "asst-turn-1");

    let reduced = applyAgUiEventToState(
      state,
      activeId,
      {
        type: "CUSTOM",
        name: "tool_call_progress",
        value: {
          toolCallId: "tc-1",
          text: "Stage 2/2",
          stageIndex: 2,
          stageTotal: 2,
          liveTailLines: ["tap 20 30"],
        },
      },
      "turn-1",
      startedAtMs + 5000,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    const progressed = state.messages[1]?.toolCalls?.find((t) => t.id === "tc-1");
    assert.equal(progressed?.progressText, "Stage 2/2");
    assert.equal(progressed?.stageIndex, 2);
    assert.deepEqual(progressed?.liveTailLines, ["tap 20 30"]);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "TOOL_CALL_RESULT", toolCallId: "tc-1", ok: true, content: "Passed 2/2", elapsedMs: 1200 },
      "turn-1",
      startedAtMs + 6000,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.toolCalls?.length, 2);
    const finishedTool = state.messages[1]?.toolCalls?.find((t) => t.id === "tc-1");
    assert.equal(finishedTool?.status, "done");
    assert.equal(finishedTool?.outputPreview, "Passed 2/2");
    assert.equal(finishedTool?.elapsedMs, 1200);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "TEXT_MESSAGE_CONTENT", delta: "Verification complete." },
      "turn-1",
      startedAtMs + 6100,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.text, "Verification complete.");
    assert.equal(state.messages[1]?.toolCalls?.length, 2);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "RUN_FINISHED", durationMs: 7000, usage: { input: 10, output: 2 } },
      "turn-1",
      startedAtMs + 7000,
    );
    state = reduced.state;
    assert.equal(state.isRunning, false);
    assert.equal(state.activeTurnStartedAtMs, null);
    assert.equal(state.activeTurnPhase, "idle");
    assert.equal(reduced.activeAssistantMsgId, null);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.turnDurationMs, 7000);
  });

  it("records activeTurnStartedAtMs on live RUN_STARTED and feeds elapsed anchors to thinking timer and HUD", () => {
    const eventTimestamp = 1_700_000_200_000;
    const reduced = applyAgUiEventToState(
      INITIAL_STATE,
      null,
      { type: "RUN_STARTED", timestamp: eventTimestamp },
      "turn-2",
      1234,
    );
    assert.equal(reduced.state.isRunning, true);
    assert.equal(reduced.state.activeTurnStartedAtMs, eventTimestamp);

    const timer = advanceThinkingTimer(null, {
      key: "sess:asst-turn-2",
      pendingKey: "sess:__pending__",
      isTurnRunning: true,
      isThinking: true,
      baselineDurationMs: 600_000,
      nowMs: eventTimestamp + 600_500,
    });
    assert.equal(timer?.startedAtMs, eventTimestamp + 500);

    const externalTimer = advanceThinkingTimer(null, {
      key: "sess:asst-turn-2",
      pendingKey: "sess:__pending__",
      isTurnRunning: true,
      isThinking: true,
      baselineDurationMs: 0,
      nowMs: eventTimestamp + 60_000,
      externalStartedAtMs: eventTimestamp,
    });
    assert.equal(externalTimer?.startedAtMs, eventTimestamp);

    const hint = extractChatRunHint({
      ...INITIAL_STATE,
      isRunning: true,
      activeTurnPhase: "thinking",
      activeTurnStartedAtMs: eventTimestamp,
    });
    assert.equal(hint.startedAtMs, eventTimestamp);
  });
});
