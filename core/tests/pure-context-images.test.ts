import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextWindowState,
  defaultContextWindowForModel,
  isStatefulKvCacheEnabled,
  pruneHistoricalContextImages,
  pruneInTurnScreenshots,
} from "../src/pi/pure-context-images.ts";

test("isStatefulKvCacheEnabled strictly requires explicit true flag", () => {
  assert.equal(isStatefulKvCacheEnabled(), false);
  assert.equal(isStatefulKvCacheEnabled({ statefulKvCache: false }), false);
  assert.equal(isStatefulKvCacheEnabled({ statefulKvCache: true }), true);
});

test("pruneHistoricalContextImages strips older images only when statefulKvCache is false", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "turn 1" },
        { type: "image", mimeType: "image/png", data: "old-img" },
      ],
    },
    { role: "assistant", content: "ok" },
    {
      role: "user",
      content: [
        { type: "text", text: "turn 2" },
        { type: "image", mimeType: "image/jpeg", data: "latest-img" },
      ],
    },
  ];

  const stateless = pruneHistoricalContextImages(messages, { statefulKvCache: false, keepRecentTurns: 1 });
  assert.equal(stateless.replacedCount, 1);
  assert.equal((stateless.messages[0]!.content as Array<{ type: string }>)[1]?.type, "text");
  assert.equal((stateless.messages[2]!.content as Array<{ type: string }>)[1]?.type, "image");

  const stateful = pruneHistoricalContextImages(messages, { statefulKvCache: true, keepRecentTurns: 1 });
  assert.equal(stateful.replacedCount, 0);
  assert.equal((stateful.messages[0]!.content as Array<{ type: string }>)[1]?.type, "image");
});

test("buildContextWindowState computes fill ratio and cache hit rate", () => {
  const state = buildContextWindowState({
    session: {
      model: { id: "deepseek-chat", contextWindow: 100_000 },
      getContextUsage: () => ({ tokens: 25_000, contextWindow: 100_000 }),
      getSessionStats: () => ({ tokens: { input: 200, cacheRead: 800 } }),
    },
  });
  assert.equal(state.contextWindow, 100_000);
  assert.equal(state.usedTokens, 25_000);
  assert.equal(state.fillRatio, 0.25);
  assert.equal(state.cacheHitRate, 0.8);
  assert.equal(defaultContextWindowForModel("deepseek-chat"), 128_000);
  assert.equal(defaultContextWindowForModel("deepseek-r1:7b"), 128_000);
});

test("pruneInTurnScreenshots keeps recent tool screenshots and respects statefulKvCache", () => {
  const messages = [
    { role: "user", content: [{ type: "image", mimeType: "image/png", data: "user-img" }] },
    { role: "toolResult", content: [{ type: "image", mimeType: "image/png", data: "t1" }] },
    { role: "toolResult", content: [{ type: "image", mimeType: "image/png", data: "t2" }] },
    { role: "toolResult", content: [{ type: "image", mimeType: "image/png", data: "t3" }] },
  ];
  const stateless = pruneInTurnScreenshots(messages, { statefulKvCache: false, keepRecentImages: 2 });
  assert.equal(stateless.replacedCount, 1);
  assert.equal((stateless.messages[0]!.content as Array<{ type: string }>)[0]?.type, "image");
  assert.equal((stateless.messages[1]!.content as Array<{ type: string }>)[0]?.type, "text");
  assert.equal((stateless.messages[2]!.content as Array<{ type: string }>)[0]?.type, "image");
  assert.equal((stateless.messages[3]!.content as Array<{ type: string }>)[0]?.type, "image");

  const stateful = pruneInTurnScreenshots(messages, { statefulKvCache: true, keepRecentImages: 2 });
  assert.equal(stateful.replacedCount, 0);
});
