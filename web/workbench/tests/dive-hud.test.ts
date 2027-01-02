import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatActionLabel, formatHudActionSummary } from "../src/chat/lib/runCardFormatters.ts";
import { INITIAL_STATE, type SwiftChatState, type SwiftRunCard } from "../src/chat/types.ts";
import { deriveDiveHUDState, extractChatRunHint, isSameChatRunHint } from "../src/components/diveHudState.ts";
import { i18n, setAppLanguage } from "../src/i18n/index.ts";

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
    assert.equal(hud.actionText, "Tap coordinates");
    assert.equal(hud.startedAtMs, 5000);
    assert.equal(hud.isDeviceUIAutomationRunning, true);
  });

  it("sanitizes raw coordinates, app_tool prefixes, done payloads, and compiling 0/0 echoes", async () => {
    try {
      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      const compilingHint = extractChatRunHint(makeState({
        isRunning: true,
        harnessStatus: "Run compiling · 0/0 stage(s)",
        messages: [{ id: "m1", role: "assistant", createdAtMs: 1, text: "", runCard: makeRunCard({ status: "compiling", totalStages: 0 }) }],
      }));
      const compHud = deriveDiveHUDState(compilingHint, 1);
      assert.equal(compHud.intentText, "Planning task");
      assert.equal(compHud.actionText, null);

      const appToolHint = extractChatRunHint(makeState({
        isRunning: true,
        messages: [{
          id: "m2",
          role: "assistant",
          createdAtMs: 2,
          text: "",
          runCard: makeRunCard({
            stagesPassed: 0,
            totalStages: 3,
            ticks: [{ id: "t1", tick: 1, stage: 1, mode: "s1", verb: "app_tool", actionSummary: "app_tool locate_elements x=0.85 y=0.2", durationMs: 240, isSkip: false }],
          }),
        }],
      }));
      const toolHud = deriveDiveHUDState(appToolHint, 1);
      assert.equal(toolHud.actionText, "定位页面元素");

      const doneHint = extractChatRunHint(makeState({
        isRunning: true,
        messages: [{
          id: "m3",
          role: "assistant",
          createdAtMs: 3,
          text: "",
          runCard: makeRunCard({
            stagesPassed: 0,
            totalStages: 2,
            ticks: [{ id: "t2", tick: 2, stage: 1, mode: "s1", verb: "done", actionSummary: "done \"ok\"", durationMs: 100, isSkip: false }],
          }),
        }],
      }));
      assert.equal(deriveDiveHUDState(doneHint, 1).actionText, "确认步骤完成");

      const coordsTailHint = extractChatRunHint(makeState({
        isRunning: true,
        messages: [{
          id: "m4",
          role: "assistant",
          createdAtMs: 4,
          text: "",
          toolCalls: [{
            id: "tc3",
            toolName: "run_skydive_case",
            argsSummary: "run",
            status: "running",
            stageIndex: 1,
            stageTotal: 2,
            liveTailLines: ["click 1390 287"],
          }],
        }],
      }));
      assert.equal(deriveDiveHUDState(coordsTailHint, 1).actionText, "点击页面元素");

      const thinkingSynced = extractChatRunHint(
        makeState({
          isRunning: true,
          activeTurnPhase: "thinking",
          activeTurnStartedAtMs: 1000,
        }),
        "browser",
        29000,
      );
      assert.equal(deriveDiveHUDState(thinkingSynced, 1000).startedAtMs, 29000);
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("localizes the live run progress caption for zh-CN and en", async () => {
    const hint = extractChatRunHint(makeState({
      isRunning: true,
      harnessStatus: "Run running · 0/2 stage(s) · 15 tick(s)",
    }));
    try {
      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      const zhHud = deriveDiveHUDState(hint, 1);
      assert.equal(zhHud.intentText, "执行中");
      assert.equal(zhHud.actionText, "0/2 阶段 · 15 次操作");

      setAppLanguage("en");
      await i18n.changeLanguage("en");
      const enHud = deriveDiveHUDState(hint, 1);
      assert.equal(enHud.intentText, "Running");
      assert.equal(enHud.actionText, "0/2 stage(s) · 15 tick(s)");
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("translates scroll/swipe/drag vectors, wait ms, and strips reflect debug tokens", async () => {
    try {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      assert.equal(formatActionLabel("type", 'type "2026-12-01"'), 'Type "2026-12-01"');
      assert.equal(formatHudActionSummary('type "2026-12-01"'), 'Type "2026-12-01"');
      assert.equal(formatActionLabel("reflect", 'reflect: type "2026-12-01"'), 'Reflect: Type "2026-12-01"');
      assert.equal(formatActionLabel("scroll", "scroll 800 620 -400 0"), "Scroll left");
      assert.equal(formatActionLabel("scroll", "scroll 800 620 400 0"), "Scroll right");
      assert.equal(formatActionLabel("scroll", "scroll 500 500 0 320"), "Scroll down");
      assert.equal(formatActionLabel("scroll", "scroll 500 500 0 -240"), "Scroll up");
      assert.equal(formatHudActionSummary("scroll 800 620 -400 0"), "Scroll left");
      assert.equal(formatActionLabel("swipe", "swipe 500 1200 500 300"), "Swipe up");
      assert.equal(formatActionLabel("drag", "drag 100 200 400 500"), "Drag");
      assert.equal(formatActionLabel("wait", "wait 600"), "Wait 0.6s");
      assert.equal(formatHudActionSummary("wait 600"), "Wait 0.6s");
      assert.equal(formatActionLabel("reflect", "reflect: check button (652,929) page_changed=false"), "Reflect: check button");
      assert.equal(formatActionLabel("reflect", "reflect: drag 420 1050 420 850"), "Reflect: Drag");

      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(formatActionLabel("type", 'type "2026-12-01"'), '输入 "2026-12-01"');
      assert.equal(formatHudActionSummary('type "2026-12-01"'), '输入 "2026-12-01"');
      assert.equal(formatActionLabel("type", '输入 "2026-12-01"'), '输入 "2026-12-01"');
      assert.equal(formatActionLabel("reflect", 'reflect: type "2026-12-01"'), '反思：输入 "2026-12-01"');
      assert.equal(formatActionLabel("scroll", "scroll 800 620 -400 0"), "向左滚动表格");
      assert.equal(formatActionLabel("scroll", "scroll 500 500 0 320"), "向下滚动列表");
      assert.equal(formatActionLabel("swipe", "swipe up"), "向上滑动");
      assert.equal(formatActionLabel("swipe", "swipe down"), "向下滑动");
      assert.equal(formatActionLabel("swipe", "swipe left"), "向左滑动");
      assert.equal(formatActionLabel("swipe", "swipe right"), "向右滑动");
      assert.equal(formatActionLabel("wait", "wait 600"), "等待页面稳定 0.6s");
      assert.equal(formatActionLabel("reflect", "reflect: 检查弹窗 (652,929) page_changed=false"), "反思：检查弹窗");
      assert.equal(formatActionLabel("reflect", "reflect: drag 420 1050 420 850"), "反思：拖拽操作");
      assert.equal(formatHudActionSummary("reflect: drag 420 1050 420 850"), "反思：拖拽操作");
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });

  it("derives active stage index from card.stages instead of regressing to stagesPassed + 1", () => {
    const sevenStages = Array.from({ length: 7 }, (_, i) => {
      const idx = i + 1;
      return {
        index: idx,
        mode: "s1",
        act: `Step ${idx}`,
        execDone: idx <= 6,
        auditPassed: idx <= 2 ? true : null,
        verificationState: idx <= 2 ? "audited_pass" as const : idx <= 6 ? "executed_unverified" as const : undefined,
      };
    });
    const runningHint = extractChatRunHint(makeState({
      isRunning: true,
      activeTurnPhase: "automating",
      messages: [{
        id: "m-7",
        role: "assistant",
        createdAtMs: 100,
        text: "",
        runCard: makeRunCard({
          stagesPassed: 2,
          totalStages: 7,
          stages: sevenStages,
          ticks: [{ id: "t7", tick: 7, stage: 7, mode: "s1", verb: "tap", actionSummary: "Tap submit", durationMs: 100, isSkip: false }],
        }),
      }],
    }));
    assert.equal(runningHint.activeStageIndex, 7);
    assert.equal(deriveDiveHUDState(runningHint, 1).intentText, "Stage 7/7");

    // Also holds when all 7 stages are executed and stages 3..7 are still pending audit.
    const pendingAuditStages = sevenStages.map((s) => ({
      ...s,
      execDone: true,
      verificationState: s.index <= 2 ? "audited_pass" as const : "executed_unverified" as const,
    }));
    const pendingHint = extractChatRunHint(makeState({
      isRunning: true,
      messages: [{
        id: "m-7b",
        role: "assistant",
        createdAtMs: 200,
        text: "",
        runCard: makeRunCard({ stagesPassed: 2, totalStages: 7, stages: pendingAuditStages }),
      }],
    }));
    assert.equal(pendingHint.activeStageIndex, 7);
    assert.equal(deriveDiveHUDState(pendingHint, 1).intentText, "Stage 7/7");
    assert.equal(isSameChatRunHint(pendingHint, { ...pendingHint, activeStageIndex: 3 }), false);
  });
});
