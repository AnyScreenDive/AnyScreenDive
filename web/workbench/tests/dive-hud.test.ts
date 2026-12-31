import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INITIAL_STATE, type SwiftChatState, type SwiftRunCard } from "../src/chat/types.ts";
import { deriveDiveHUDState, extractChatRunHint, isSameChatRunHint } from "../src/components/diveHudState.ts";

function makeState(overrides: Partial<SwiftChatState> = {}): SwiftChatState {
  return { ...INITIAL_STATE, ...overrides };
}

function makeRunCard(overrides: Partial<SwiftRunCard> = {}): SwiftRunCard {
  return {
    runId: "run-1",
    title: "Test run",
    runDirectoryPath: "/tmp/run-1",
    status: "running",
    statusLabel: "Running",
    isTerminal: false,
    stagesPassed: 0,
    totalStages: 5,
    stages: [],
    ticks: [],
    hasVideo: false,
    hasReportFile: false,
    ...overrides,
  };
}

describe("DiveHUD live intent derivation", () => {
  it("extracts active stage progress and latest action summary from live runCard", () => {
    const state = makeState({
      isRunning: true,
      activeTurnPhase: "calling_tool",
      harnessStatus: "Running Skydive",
      deviceKind: "browser",
      messages: [
        {
          id: "m1",
          role: "assistant",
          createdAtMs: 1000,
          text: "",
          toolCalls: [
            {
              id: "tc1",
              toolName: "run_skydive_case",
              argsSummary: "run",
              status: "running",
              runCard: makeRunCard({
                stagesPassed: 1,
                totalStages: 5,
                startedAtMs: 12345,
                ticks: [{ id: "t1", tick: 1, stage: 2, mode: "s1", verb: "tap", actionSummary: "Click Store Beta tab", durationMs: 120, isSkip: false }],
              }),
            },
          ],
        },
      ],
    });
    const hint = extractChatRunHint(state);
    assert.equal(isSameChatRunHint(hint, { ...hint }), true);
    assert.equal(hint.stagesPassed, 1);
    assert.equal(hint.totalStages, 5);
    assert.equal(hint.latestTickSummary, "Click Store Beta tab");
    assert.equal(hint.startedAtMs, 12345);

    const hud = deriveDiveHUDState(hint, 999);
    assert.equal(hud.isActive, true);
    assert.equal(hud.isDeviceUIAutomationRunning, true);
    assert.equal(hud.intentText, "Stage 2/5");
    assert.equal(hud.actionText, "Click Store Beta tab");
    assert.equal(hud.startedAtMs, 12345);
  });

  it("ignores terminal runCards and surfaces thinking, tool call, compiling, and pendingQuestion states", () => {
    const terminalCard = makeRunCard({ isTerminal: true, status: "passed", stagesPassed: 3, totalStages: 3 });
    const thinking = extractChatRunHint(makeState({
      isRunning: true,
      activeTurnPhase: "thinking",
      deviceKind: "desktop",
      messages: [{ id: "m1", role: "assistant", createdAtMs: 1, text: "", runCard: terminalCard }],
    }));
    assert.equal(thinking.totalStages, 0);
    assert.equal(deriveDiveHUDState(thinking, 50).intentText, "Agent thinking");

    const calling = extractChatRunHint(makeState({
      isRunning: true,
      activeTurnPhase: "calling_tool",
      harnessStatus: "Calling tool · inspect_dom",
    }));
    const callingHud = deriveDiveHUDState(calling, 50);
    assert.equal(callingHud.intentText, "Calling tool");
    assert.equal(callingHud.actionText, "inspect_dom");

    const compiling = extractChatRunHint(makeState({
      isRunning: true,
      harnessStatus: "Checking selectors",
      messages: [{
        id: "m2",
        role: "assistant",
        createdAtMs: 2,
        text: "",
        runCard: makeRunCard({ status: "compiling", compilingRepairRound: 2, compilingMaxRepairRounds: 5 }),
      }],
    }));
    const compHud = deriveDiveHUDState(compiling, 50);
    assert.equal(compHud.intentText, "Repairing plan 2/5");
    assert.equal(compHud.actionText, "Checking selectors");

    const waiting = extractChatRunHint(makeState({
      isRunning: true,
      pendingQuestion: { requestId: "q1", title: "Approve payout batch?", prompt: "Confirm", kind: "single_select" },
    }));
    const waitHud = deriveDiveHUDState(waiting, 50);
    assert.equal(waitHud.intentText, "Waiting for input");
    assert.equal(waitHud.actionText, "Approve payout batch?");
    assert.equal(waitHud.isDeviceUIAutomationRunning, false);

    const idle = deriveDiveHUDState(extractChatRunHint(makeState()), 50);
    assert.equal(idle.isActive, false);
    assert.equal(idle.intentText, "Ready");
  });

  it("reads live tool_call_progress stage and tail lines when runCard is not attached yet", () => {
    const hint = extractChatRunHint(makeState({
      isRunning: true,
      activeTurnPhase: "automating",
      deviceKind: "browser",
      messages: [
        {
          id: "m3",
          role: "assistant",
          createdAtMs: 3000,
          text: "",
          toolCalls: [
            {
              id: "tc2",
              toolName: "run_skydive_case",
              argsSummary: "run",
              status: "running",
              stageIndex: 2,
              stageTotal: 4,
              progressText: "Switching to Store Beta",
              liveTailLines: ["click 840 120"],
              startedAtMs: 5000,
            },
          ],
        },
      ],
    }));
    const hud = deriveDiveHUDState(hint, 1);
    assert.equal(hud.intentText, "Stage 2/4");
    assert.equal(hud.actionText, "click 840 120");
    assert.equal(hud.startedAtMs, 5000);
    assert.equal(hud.isDeviceUIAutomationRunning, true);
  });
});
