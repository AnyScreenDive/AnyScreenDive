import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId, type GenerationId } from "@anyscreendive/protocol";
import { createBridgedOspPluginTools } from "../src/pi/host-tools.ts";
import { readUiProjection, writeUiProjectionAtomic } from "../src/pi/session-persistence.ts";
import { ToolDispatcher } from "../src/plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../src/plugins/types.ts";
import { SessionRegistry, type SessionControllerOptions } from "../src/pi/session-controller.ts";
import { FollowUpQueueStore } from "../src/skydive/follow-up-queue.ts";
import { isBlockedUriScheme, normalizeRunRelativePath } from "../src/skydive/models.ts";
import { computeShallowStatePatch } from "../src/skydive/state-sync.ts";
import { WebTargetSwitchCoordinator } from "../src/skydive/web-target-switch.ts";

function makeSessionOpts(sessionId: string): SessionControllerOptions {
  return {
    sessionId,
    pluginId: parsePluginId("chrome-cdp"),
    deviceId: parseDeviceId("dev-1"),
    platform: "web",
    cwd: "/tmp/asd-cwd",
    sessionDir: "/tmp/asd-sessions",
    mediaRoot: "/tmp/asd-media",
    port: {} as DeviceDriverPort,
    toolDispatcher: {} as ToolDispatcher,
    llmConfig: {
      provider: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      statefulKvCache: false,
    },
    runSkydive: async () => {
      throw new Error("unused");
    },
    getDefaultSkydiveConfig: () => ({
      runsDir: "/tmp/asd-runs",
      ospBaseUrl: "http://127.0.0.1:19627",
      llm: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
    }),
  };
}

test("SessionRegistry enforces LRU maxSessions bound and disposes evicted idle sessions", async () => {
  const reg = new SessionRegistry({ maxSessions: 2, idleTtlMs: 60_000 });
  const a = reg.getOrCreate(makeSessionOpts("s-a"));
  const b = reg.getOrCreate(makeSessionOpts("s-b"));
  assert.equal(reg.size, 2);

  // Touch s-a so s-b becomes least-recently-used.
  assert.equal(reg.get("s-a"), a);
  const c = reg.getOrCreate(makeSessionOpts("s-c"));
  assert.equal(reg.size, 2);
  assert.equal(reg.get("s-b"), undefined);
  assert.equal(reg.get("s-a"), a);
  assert.equal(reg.get("s-c"), c);
  assert.notEqual(a, b);
  await reg.dispose();
  assert.equal(reg.size, 0);
});

test("FollowUpQueueStore supports enqueue, reorder, edit, and media path migration", () => {
  const store = new FollowUpQueueStore();
  const first = store.enqueue("step 1", [{ id: "img-1", name: "a.png", mimeType: "image/png", relativePath: "chat-media/s1/a.png" }]);
  const second = store.enqueue("step 2");
  assert.ok(first && second);
  assert.equal(store.move(second.id, "up"), true);
  assert.equal(store.items[0]?.id, second.id);
  assert.equal(store.edit(second.id, "step 2 updated"), true);
  assert.equal(store.migrateMediaPaths("s1", "s2"), true);
  assert.equal(store.items[1]?.images?.[0]?.relativePath, "chat-media/s2/a.png");
});

test("WebTargetSwitchCoordinator suppresses stale gens and resolves matching ACK", async () => {
  const sent: string[] = [];
  const coord = new WebTargetSwitchCoordinator({
    initialTargetGeneration: 2,
    ackTimeoutMs: 500,
    writeStdin: (line) => {
      sent.push(line);
      return true;
    },
  });
  const stale = await coord.requestSwitch({ targetId: "t1", targetGeneration: 2, wsUrl: "ws://127.0.0.1/1" });
  assert.equal(stale.ok, true);
  assert.equal(sent.length, 0);

  const pending = coord.requestSwitch({ targetId: "t2", targetGeneration: 3, wsUrl: "ws://127.0.0.1/2" });
  assert.equal(sent.length, 1);
  assert.equal(coord.ingestStderrLine('[skydive-ipc] {"type":"target_switched","targetId":"t2","targetGeneration":3}'), true);
  const res = await pending;
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.targetGeneration, 3);
  coord.dispose();
});

test("computeShallowStatePatch and normalizeRunRelativePath guard diffs and paths", () => {
  const patch = computeShallowStatePatch(
    { a: 1, b: "same", c: [1] },
    { a: 2, b: "same", c: [1] },
  );
  assert.equal(patch.kind, "patch");
  assert.deepEqual(patch.changedKeys, ["a"]);

  assert.equal(isBlockedUriScheme("javascript:alert(1)"), true);
  assert.equal(normalizeRunRelativePath("../escape.png", "/tmp/run-1"), null);
  assert.equal(normalizeRunRelativePath("frames/ckpt.jpg", "/tmp/run-1"), "frames/ckpt.jpg");
});

test("SessionRegistry tracks active sessions and marks device sessions offline without deleting them", async () => {
  const reg = new SessionRegistry({ maxSessions: 4, idleTtlMs: 60_000 });
  const a = reg.getOrCreate(makeSessionOpts("s-off-a"));
  const b = reg.getOrCreate({ ...makeSessionOpts("s-off-b"), deviceId: parseDeviceId("dev-2") });
  assert.equal(reg.getActiveSessionCount(), 0);

  const marked = reg.markDeviceSessionsOffline(parsePluginId("chrome-cdp"), parseDeviceId("dev-1"));
  assert.equal(marked, 1);
  assert.equal(a.isOffline, true);
  assert.equal(b.isOffline, false);
  await assert.rejects(() => a.enqueueTurn({ prompt: "after delete" }), /offline/i);
  assert.equal(reg.size, 2);
  await reg.dispose();
});

test("createBridgedOspPluginTools propagates timeoutMs, expectedGeneration, and onProgress", async () => {
  const seen: Array<{ timeoutMs?: number; expectedGeneration?: number; progress?: string[] }> = [];
  const port = {
    callTool: async (
      _d: unknown,
      _tk: unknown,
      _t: unknown,
      req: { expectedGeneration?: number },
      opts?: { timeoutMs?: number; onProgress?: (ev: { text: string; percent?: number; phase?: string }) => void },
    ) => {
      const progress: string[] = [];
      opts?.onProgress?.({ text: "Working...", percent: 50, phase: "exec" });
      seen.push({ timeoutMs: opts?.timeoutMs, expectedGeneration: req.expectedGeneration, progress });
      return { ok: true, summary: "ok" };
    },
  } as unknown as DeviceDriverPort;
  const updates: unknown[] = [];
  const tools = createBridgedOspPluginTools(
    [
      {
        toolkitId: "demo",
        tools: [
          { name: "slow", description: "slow", params: {}, timeoutMs: 120_000, readOnly: true, idempotent: true },
          { name: "capped", description: "capped", params: {}, timeoutMs: 999_999, readOnly: true, idempotent: true },
        ],
      },
    ],
    {
      deviceId: parseDeviceId("dev-1"),
      port,
      toolDispatcher: new ToolDispatcher(),
      getGeneration: () => 3 as GenerationId,
    },
  );
  await tools[0]!.execute("c1", {}, undefined, (partial) => updates.push(partial));
  await tools[1]!.execute("c2", {});
  assert.equal(seen[0]?.timeoutMs, 120_000);
  assert.equal(seen[0]?.expectedGeneration, 3);
  assert.equal(updates.length, 1);
  assert.equal(seen[1]?.timeoutMs, 240_000);
  assert.equal(seen[1]?.expectedGeneration, 3);
});

test("SessionController hydrateProjection restores pendingQuestion and emitAgUiSurface records surfaces", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-hydrate-"));
  try {
    await writeUiProjectionAtomic(dir, {
      schemaVersion: 2,
      sessionId: "s-resume",
      deviceKey: "chrome-cdp:dev-1",
      messages: [],
      lastOriginalUserPrompt: "login",
      modelId: "deepseek-chat",
      thinkingLevel: "high",
      pendingQuestion: {
        requestId: "req-1",
        title: "Need OTP",
        prompt: "Enter code",
        kind: "text",
      },
      followUpQueue: [],
      contextWindowState: null,
      updatedAtMs: Date.now(),
    });
    const reg = new SessionRegistry({ maxSessions: 2, idleTtlMs: 60_000 });
    const ctrl = reg.getOrCreate({ ...makeSessionOpts("s-resume"), sessionDir: dir });
    await ctrl.hydrateProjection();
    assert.equal(ctrl.pendingQuestion?.requestId, "req-1");
    assert.equal(ctrl.resolveAskUser({ requestId: "req-1", answer: "123456" }), true);
    assert.equal(ctrl.pendingQuestion, null);

    const emitted: Array<Record<string, unknown>> = [];
    ctrl.on("event", (ev: Record<string, unknown>) => emitted.push(ev));
    ctrl.accumulator.beginTurn("turn-surf-1");
    ctrl.emitAgUiSurface({ id: "surf-1", kind: "callout", tone: "info", title: "Note", body: "Saved" }, "upsert");
    assert.equal(emitted[0]?.turnId, "turn-surf-1");
    assert.equal(ctrl.currentAgUiSurfaces.length, 1);
    assert.equal(ctrl.currentAgUiSurfaces[0]?.id, "surf-1");
    ctrl.emitAgUiSurface({ id: "surf-1", kind: "callout", tone: "info", title: "", body: "" }, "remove");
    assert.equal(ctrl.currentAgUiSurfaces.length, 0);
    await reg.dispose();
    const loaded = await readUiProjection(dir, "s-resume");
    assert.equal(loaded?.pendingQuestion, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
