import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeChatMessage,
  normalizeChatState,
  normalizeToolCallItem,
} from "../src/chat/components/aguiNormalizer.ts";
import { INITIAL_STATE, type SwiftChatState } from "../src/chat/types.ts";

describe("aguiNormalizer", () => {
  it("preserves tool call timing and stage progress fields used by processSummary and reducers", () => {
    const item = normalizeToolCallItem({
      id: "tc-1",
      toolName: "run_skydive_case",
      argsSummary: "Verify screen",
      status: "running",
      startedAtMs: 1_700_000_001_000,
      finishedAtMs: 1_700_000_005_500,
      stageIndex: 2,
      stageTotal: 4,
      phase: "executing",
      progressText: "Step 2/4",
      liveTailLines: ["line 1", "line 2"],
    });

    assert.equal(item.startedAtMs, 1_700_000_001_000);
    assert.equal(item.finishedAtMs, 1_700_000_005_500);
    assert.equal(item.stageIndex, 2);
    assert.equal(item.stageTotal, 4);
    assert.equal(item.phase, "executing");
    assert.equal(item.progressText, "Step 2/4");
    assert.deepEqual(item.liveTailLines, ["line 1", "line 2"]);

    const minimal = normalizeToolCallItem({ id: "tc-2", toolName: "bash", status: "done" });
    assert.equal("startedAtMs" in minimal, false);
    assert.equal("finishedAtMs" in minimal, false);
    assert.equal("stageIndex" in minimal, false);
    assert.equal("stageTotal" in minimal, false);
    assert.equal("phase" in minimal, false);
  });

  it("preserves needsParagraphBreak boolean values on chat messages", () => {
    const needsBreak = normalizeChatMessage({
      id: "m-1",
      role: "assistantTurn",
      text: "Before tool",
      needsParagraphBreak: true,
    });
    assert.equal(needsBreak.needsParagraphBreak, true);

    const cleared = normalizeChatMessage({
      id: "m-2",
      role: "assistantTurn",
      text: "After text",
      needsParagraphBreak: false,
    });
    assert.equal(cleared.needsParagraphBreak, false);

    const omitted = normalizeChatMessage({
      id: "m-3",
      role: "assistantTurn",
      text: "Plain",
    });
    assert.equal("needsParagraphBreak" in omitted, false);
  });

  it("preserves deviceKind desktop in normalizeChatState", () => {
    const desktop = normalizeChatState({ ...INITIAL_STATE, deviceKind: "desktop", platform: "desktop" });
    assert.equal(desktop.deviceKind, "desktop");

    const browser = normalizeChatState({ ...INITIAL_STATE, deviceKind: "browser" });
    assert.equal(browser.deviceKind, "browser");

    const mobile = normalizeChatState({ ...INITIAL_STATE, deviceKind: "mobile" });
    assert.equal(mobile.deviceKind, "mobile");

    const unknown = normalizeChatState({ ...INITIAL_STATE, deviceKind: "console" as unknown as SwiftChatState["deviceKind"] });
    assert.equal(unknown.deviceKind, undefined);
  });

  it("supports optional normalizeExtraState hook with structural reuse", () => {
    type ExtendedState = SwiftChatState & { hostTag?: string; extraMeta?: { label: string } };
    const first = normalizeChatState<ExtendedState>(
      { ...INITIAL_STATE, deviceKind: "desktop", hostTag: "  custom-host  ", extraMeta: { label: "v1" } },
      null,
      {
        normalizeExtraState: (raw) => ({
          hostTag: typeof raw.hostTag === "string" ? raw.hostTag.trim() : undefined,
          extraMeta:
            raw.extraMeta && typeof raw.extraMeta === "object"
              ? { label: String((raw.extraMeta as { label?: unknown }).label ?? "") }
              : undefined,
        }),
      },
    );
    assert.equal(first.deviceKind, "desktop");
    assert.equal(first.hostTag, "custom-host");
    assert.deepEqual(first.extraMeta, { label: "v1" });

    const second = normalizeChatState<ExtendedState>(
      { ...INITIAL_STATE, deviceKind: "desktop", hostTag: "custom-host", extraMeta: { label: "v1" } },
      first,
      {
        normalizeExtraState: (raw) => ({
          hostTag: typeof raw.hostTag === "string" ? raw.hostTag.trim() : undefined,
          extraMeta:
            raw.extraMeta && typeof raw.extraMeta === "object"
              ? { label: String((raw.extraMeta as { label?: unknown }).label ?? "") }
              : undefined,
        }),
      },
    );
    assert.equal(second, first);
    assert.equal(second.extraMeta, first.extraMeta);
  });
});
