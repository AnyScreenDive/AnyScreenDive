import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  defaultContextWindowForModel,
  resolveEffectiveContextWindowState,
} from "../src/chat/lib/contextUsage.ts";
import type { ContextWindowState, SwiftChatMessage } from "../src/chat/types.ts";

function makeMessage(overrides: Partial<SwiftChatMessage>): SwiftChatMessage {
  return {
    id: "m1",
    role: "assistantTurn",
    text: "ok",
    createdAtMs: 1_000,
    ...overrides,
  };
}

describe("resolveEffectiveContextWindowState", () => {
  it("returns explicit state unchanged when usedTokens is present", () => {
    const explicit: ContextWindowState = {
      usedTokens: 12_345,
      contextWindow: 100_000,
      fillRatio: 0.12345,
      reserveTokens: 8_192,
      keepRecentTokens: 16_000,
      cacheHitRate: 0.5,
    };
    const result = resolveEffectiveContextWindowState(explicit, [], "custom-model", () => 50_000);
    assert.equal(result, explicit);
  });

  it("returns null for empty messages or messages without usable token usage", () => {
    assert.equal(resolveEffectiveContextWindowState(null, []), null);
    assert.equal(
      resolveEffectiveContextWindowState(undefined, [makeMessage({ tokenUsage: { input: 0, output: 0 } })]),
      null,
    );
  });

  it("uses defaultContextWindowForModel when no custom resolver is passed", () => {
    assert.equal(defaultContextWindowForModel("deepseek-chat"), 1_000_000);
    assert.equal(defaultContextWindowForModel("gemini-2.5-pro"), 1_000_000);
    assert.equal(defaultContextWindowForModel("kimi-k3"), 256_000);
    assert.equal(defaultContextWindowForModel("glm-5"), 200_000);
    assert.equal(defaultContextWindowForModel("qwen-plus"), 131_072);
    assert.equal(defaultContextWindowForModel("generic-model"), 128_000);

    const state = resolveEffectiveContextWindowState(
      null,
      [
        makeMessage({
          modelId: "qwen-plus",
          tokenUsage: { input: 60_000, output: 5_536, cached: 20_000 },
        }),
      ],
      "generic-model",
    );
    assert.deepEqual(state, {
      usedTokens: 65_536,
      contextWindow: 131_072,
      fillRatio: 0.5,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      cacheHitRate: 20_000 / 80_000,
    });
  });

  it("uses a custom resolveContextWindow hook for token usage messages", () => {
    const seen: (string | null | undefined)[] = [];
    const state = resolveEffectiveContextWindowState(
      { usedTokens: null, contextWindow: 128_000, fillRatio: null, reserveTokens: 16_384, keepRecentTokens: 20_000, cacheHitRate: null },
      [
        makeMessage({
          id: "m1",
          modelId: "acme-xl",
          tokenUsage: { input: 100_000, output: 25_000, cached: 0 },
        }),
      ],
      "fallback-model",
      (id) => {
        seen.push(id);
        return id === "acme-xl" ? 500_000 : 128_000;
      },
    );
    assert.deepEqual(seen, ["acme-xl"]);
    assert.deepEqual(state, {
      usedTokens: 125_000,
      contextWindow: 500_000,
      fillRatio: 0.25,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      cacheHitRate: null,
    });
  });

  it("uses a custom resolveContextWindow hook for compaction messages and falls back to null if tokensAfter is missing", () => {
    const seen: (string | null | undefined)[] = [];
    const compacted = resolveEffectiveContextWindowState(
      null,
      [
        makeMessage({ id: "older", tokenUsage: { input: 40_000, output: 1_000 } }),
        makeMessage({ id: "c1", kind: "compaction", tokensAfter: 25_000 }),
      ],
      "acme-compact",
      (id) => {
        seen.push(id);
        return id === "acme-compact" ? 250_000 : 128_000;
      },
    );
    assert.deepEqual(seen, ["acme-compact"]);
    assert.deepEqual(compacted, {
      usedTokens: 25_000,
      contextWindow: 250_000,
      fillRatio: 0.1,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      cacheHitRate: null,
    });

    assert.equal(
      resolveEffectiveContextWindowState(null, [
        makeMessage({ id: "older", tokenUsage: { input: 40_000, output: 1_000 } }),
        makeMessage({ id: "c2", role: "compaction" }),
      ]),
      null,
    );
  });
});
