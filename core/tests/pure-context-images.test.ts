import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextWindowState,
  createTurnImageReadGuard,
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
    { role: "user", content: [{ type: "text", text: "turn 1" }, { type: "image", mimeType: "image/png", data: "old-img" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "text", text: "turn 2" }, { type: "image", mimeType: "image/jpeg", data: "latest-img" }] },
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

test("omitted screenshot placeholders preserve compact source provenance", () => {
  const messages = [
    { role: "user", timestamp: 1_700_000_000_000, content: [{ type: "image", mimeType: "image/png", data: "user-img" }] },
    {
      role: "toolResult",
      toolName: "device_control",
      toolCallId: "tc-7",
      timestamp: 1_700_000_005_000,
      content: [{ type: "image", mimeType: "image/jpeg", data: "t1" }],
    },
    {
      role: "toolResult",
      toolName: "run_skydive_case",
      toolCallId: "tc-8",
      timestamp: 1_700_000_010_000,
      details: { runId: "run-abc", runCard: { runId: "run-abc" } },
      content: [{ type: "image", mimeType: "image/jpeg", data: "t2", framePath: "frames/ckpt_S01_settled.jpg" }],
    },
    {
      role: "toolResult",
      toolName: "device_control",
      toolCallId: "tc-9",
      timestamp: 1_700_000_020_000,
      content: [{ type: "image", mimeType: "image/jpeg", data: "t3" }],
    },
  ];

  const inTurn = pruneInTurnScreenshots(messages, { statefulKvCache: false, keepRecentImages: 1 });
  assert.equal(inTurn.replacedCount, 2);
  const firstOmitted = inTurn.messages[1]!.content[0] as { type: string; text?: string };
  assert.equal(firstOmitted.type, "text");
  assert.ok(firstOmitted.text?.includes("already shown earlier in this conversation"));
  assert.ok(firstOmitted.text?.includes("tool=device_control"));
  assert.ok(firstOmitted.text?.includes("call=tc-7"));
  assert.ok(firstOmitted.text?.includes("at=2023-11-14T22:13:25.000Z"));
  const runOmitted = inTurn.messages[2]!.content[0] as { type: string; text?: string };
  assert.ok(runOmitted.text?.includes("tool=run_skydive_case"));
  assert.ok(runOmitted.text?.includes("run=run-abc"));
  assert.ok(runOmitted.text?.includes("frame=frames/ckpt_S01_settled.jpg"));

  // Never prune unseen parallel tool-result images returned after the latest assistant message.
  const parallel = pruneInTurnScreenshots(
    [
      { role: "user", content: "compare frames" },
      { role: "assistant", content: "reading old" },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "old" }] },
      { role: "assistant", content: "reading 4 frames" },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "f1" }] },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "f2" }] },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "f3" }] },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "f4" }] },
    ],
    { statefulKvCache: false, keepRecentImages: 2 },
  );
  assert.equal(parallel.replacedCount, 1);
  assert.equal((parallel.messages[2]!.content as Array<{ type: string }>)[0]?.type, "text");
  for (const idx of [4, 5, 6, 7]) {
    assert.equal((parallel.messages[idx]!.content as Array<{ type: string }>)[0]?.type, "image");
  }

  const historical = pruneHistoricalContextImages([messages[0]!], {
    statefulKvCache: false,
    keepRecentTurns: 0,
  });
  assert.equal(historical.replacedCount, 1);
  const historicalText = (historical.messages[0]!.content as Array<{ type: string; text?: string }>)[0]!;
  assert.equal(historicalText.type, "text");
  assert.ok(historicalText.text?.includes("historical image omitted: image/png"));
  assert.ok(historicalText.text?.includes("role=user"));
  assert.ok(historicalText.text?.includes("at=2023-11-14T22:13:20.000Z"));
  assert.ok(historicalText.text?.includes("already shown earlier in this conversation"));
});

test("pruneInTurnScreenshots extracts read image basename and createTurnImageReadGuard blocks 3rd identical read", () => {
  const pruned = pruneInTurnScreenshots(
    [
      { role: "assistant", content: "reading frames" },
      {
        role: "toolResult",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file /tmp/run-1/frames/tick_011.jpg [image/jpeg]" },
          { type: "image", mimeType: "image/jpeg", data: "aaa" },
        ],
      },
      { role: "assistant", content: "next" },
      { role: "toolResult", toolName: "read", content: [{ type: "image", mimeType: "image/jpeg", data: "bbb" }] },
    ],
    { statefulKvCache: false, keepRecentImages: 1 },
  );
  const omitted = (pruned.messages[1]!.content as Array<{ type: string; text?: string }>)[1]!;
  assert.equal(omitted.type, "text");
  assert.ok(omitted.text?.includes("frame=tick_011.jpg"));
  assert.ok(omitted.text?.includes("do not re-read unchanged frame"));

  const guard = createTurnImageReadGuard({ maxReadsPerImage: 2 });
  const makeEv = (data: string) => ({
    toolName: "read",
    input: { path: "/tmp/run-1/frames/tick_011.jpg" },
    content: [
      { type: "text", text: "Read image file /tmp/run-1/frames/tick_011.jpg [image/jpeg]" },
      { type: "image", mimeType: "image/jpeg", data },
    ],
  });
  assert.equal(guard.onToolResult(makeEv("img-v1")), undefined);
  assert.equal(guard.onToolResult(makeEv("img-v1")), undefined);
  const blocked = guard.onToolResult(makeEv("img-v1"));
  assert.ok(blocked && blocked.content[1]?.type === "text" && blocked.content[1].text?.includes("tick_011.jpg"));
  assert.equal(guard.onToolResult(makeEv("img-v2")), undefined);
  guard.reset();
  assert.equal(guard.onToolResult(makeEv("img-v1")), undefined);

  // Byte-identical repeated device_screenshot captures are deduplicated within a turn.
  const shotEv = (data: string) => ({
    toolName: "device_screenshot",
    content: [{ type: "text", text: "Captured 800x600 image/jpeg" }, { type: "image", mimeType: "image/jpeg", data }],
  });
  assert.equal(guard.onToolResult(shotEv("same-shot")), undefined);
  const dupShot = guard.onToolResult(shotEv("same-shot"));
  assert.ok(dupShot && dupShot.content[1]?.type === "text" && dupShot.content[1].text?.includes("Duplicate screenshot skipped"));
  assert.equal(guard.onToolResult(shotEv("new-shot")), undefined);
  guard.reset();
  assert.equal(guard.onToolResult(shotEv("same-shot")), undefined);
});
