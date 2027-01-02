import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId, type GenerationId } from "@anyscreendive/protocol";
import { createBridgedOspPluginTools } from "../src/pi/host-tools.ts";
import {
  ChatMediaAssetStore,
  DebouncedProjectionWriter,
  readUiProjection,
  summarizeJsonlEntries,
  walkEntryBranch,
  writeUiProjectionAtomic,
} from "../src/pi/session-persistence.ts";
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
  await assert.rejects(() => a.enqueueTurn({ prompt: "after delete" }), Error);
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
    const fresh = reg.getOrCreate({ ...makeSessionOpts("s-resume"), sessionDir: dir, isNewSession: true });
    await fresh.hydrateProjection({ isNewSession: true });
    assert.equal(fresh.pendingQuestion, null);
    await reg.remove("s-resume");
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

test("SessionRegistry evicts and disposes idle controllers beyond maxIdleSessions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-idle-cap-"));
  const reg = new SessionRegistry({ maxSessions: 8, maxIdleSessions: 2, idleTtlMs: 60_000 });
  try {
    const opts = (id: string) => ({ ...makeSessionOpts(id), sessionDir: dir, mediaRoot: dir, cwd: dir });
    const a = reg.getOrCreate(opts("s-cap-a"));
    const b = reg.getOrCreate(opts("s-cap-b"));
    const c = reg.getOrCreate(opts("s-cap-c"));
    assert.equal(reg.size, 2);
    assert.equal(reg.get("s-cap-a"), undefined);
    assert.equal(reg.get("s-cap-b"), b);
    assert.equal(reg.get("s-cap-c"), c);
    assert.equal(a.listenerCount("turn_idle"), 0);
    await reg.dispose();
    assert.equal(reg.size, 0);
    assert.equal(b.listenerCount("turn_idle"), 0);
    assert.equal(c.listenerCount("pending_question_changed"), 0);
  } finally {
    await reg.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionRegistry protects active turns and pending questions from idle eviction", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-idle-protect-"));
  const reg = new SessionRegistry({ maxSessions: 8, maxIdleSessions: 1, idleTtlMs: 60_000 });
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const opts = (id: string) => ({ ...makeSessionOpts(id), sessionDir: dir, mediaRoot: dir, cwd: dir });
    const active = reg.getOrCreate({
      ...opts("s-protect-active"),
      getLlmConfig: async () => {
        await gate;
        throw new Error("turn stopped");
      },
    });
    const turn = active.enqueueTurn({ prompt: "hold" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(active.isTurnActive, true);
    const pending = reg.getOrCreate(opts("s-protect-pending"));
    pending.askUserState.dispatch({
      type: "request",
      request: { requestId: "req-protect", title: "T", prompt: "P", kind: "text" },
      sessionId: pending.sessionId,
    });
    assert.ok(pending.pendingQuestion);
    const idle1 = reg.getOrCreate(opts("s-protect-idle1"));
    const idle2 = reg.getOrCreate(opts("s-protect-idle2"));
    assert.equal(reg.get("s-protect-idle1"), undefined);
    assert.equal(reg.get("s-protect-active"), active);
    assert.equal(reg.get("s-protect-pending"), pending);
    assert.equal(reg.get("s-protect-idle2"), idle2);
    assert.equal(idle1.listenerCount("turn_idle"), 0);
    release();
    await Promise.allSettled([turn]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(active.isTurnActive, false);
    assert.equal(reg.get("s-protect-active"), active);
    assert.equal(reg.get("s-protect-pending"), pending);
    await reg.dispose();
    assert.equal(active.listenerCount("turn_idle"), 0);
    assert.equal(pending.listenerCount("pending_question_changed"), 0);
  } finally {
    await reg.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionRegistry idle TTL sweep disposes idle controllers but keeps pending questions until orphan TTL", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-idle-ttl-"));
  const reg = new SessionRegistry({
    maxSessions: 8,
    maxIdleSessions: 8,
    idleTtlMs: 50,
    orphanTtlMs: 120,
    sweepIntervalMs: 20,
  });
  try {
    const opts = (id: string) => ({ ...makeSessionOpts(id), sessionDir: dir, mediaRoot: dir, cwd: dir });
    const idle = reg.getOrCreate(opts("s-ttl-idle"));
    const pending = reg.getOrCreate(opts("s-ttl-pending"));
    pending.askUserState.dispatch({
      type: "request",
      request: { requestId: "req-ttl", title: "T", prompt: "P", kind: "text" },
      sessionId: pending.sessionId,
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reg.get("s-ttl-idle"), undefined);
    assert.equal(reg.get("s-ttl-pending"), pending);
    assert.equal(idle.listenerCount("turn_idle"), 0);
    reg.markDeviceSessionsOffline(parsePluginId("chrome-cdp"), parseDeviceId("dev-1"));
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(reg.get("s-ttl-pending"), undefined);
    await reg.dispose();
  } finally {
    await reg.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("walkEntryBranch, summarizeJsonlEntries, DebouncedProjectionWriter, and ChatMediaAssetStore hashLength", async () => {
  const tree = [
    { id: "r", type: "session" },
    { id: "m1", parentId: "r", type: "message", message: { role: "user", content: [{ type: "text", text: "Open home" }] } },
    { id: "mc", parentId: "m1", type: "model_change", modelId: "gpt-4.1" },
    { id: "tk", parentId: "mc", type: "thinking_level_change", thinkingLevel: "medium" },
    { id: "side", parentId: "r", type: "message", message: { role: "user", content: "abandoned branch" } },
    { id: "m2", parentId: "tk", type: "message", message: { role: "assistant", content: "done" } },
  ];
  assert.deepEqual(walkEntryBranch(tree, "m2").map((e) => e.id), ["r", "m1", "mc", "tk", "m2"]);

  const cyclic = [
    { id: "a", parentId: "b", type: "message" },
    { id: "b", parentId: "a", type: "message" },
  ];
  assert.equal(walkEntryBranch(cyclic, "a").length, 2);
  assert.equal(walkEntryBranch([{ type: "message" }, { type: "message" }]).length, 2);

  const summary = summarizeJsonlEntries(tree);
  assert.equal(summary.entryCount, 6);
  assert.equal(summary.messageCount, 3);
  assert.equal(summary.firstUserPrompt, "Open home");
  assert.equal(summary.leafId, "m2");
  assert.equal(summary.modelId, "gpt-4.1");
  assert.equal(summary.thinkingLevel, "medium");

  const written: number[] = [];
  const writer = new DebouncedProjectionWriter<number>({
    debounceMs: 25,
    write: async (v) => {
      written.push(v);
    },
  });
  writer.schedule(1);
  writer.schedule(2);
  writer.schedule(3);
  await writer.flush();
  assert.deepEqual(written, [3]);
  writer.schedule(4);
  writer.cancel();
  await writer.dispose();
  assert.deepEqual(written, [3]);

  const mediaDir = await mkdtemp(path.join(os.tmpdir(), "asd-media-hash-"));
  try {
    const defStore = new ChatMediaAssetStore(mediaDir);
    const fullStore = new ChatMediaAssetStore(mediaDir, { hashLength: 64 });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const defAsset = await defStore.putImage("s1", bytes, "image/png");
    const fullAsset = await fullStore.putImage("s1", bytes, "image/png");
    assert.equal(defAsset.assetId?.length, 24);
    assert.equal(fullAsset.assetId?.length, 64);
  } finally {
    await rm(mediaDir, { recursive: true, force: true });
  }
});

test("SessionRegistry protects pinned sessions during concurrent startup and evicts them once unpinned", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-pinned-startup-"));
  const reg = new SessionRegistry({ maxSessions: 32, maxIdleSessions: 4, idleTtlMs: 60_000 });
  try {
    const opts = (id: string) => ({ ...makeSessionOpts(id), sessionDir: dir, mediaRoot: dir, cwd: dir });
    const releases: Array<() => void> = [];
    const controllers = [];
    for (let i = 0; i < 12; i += 1) {
      const id = `s-pin-${i}`;
      releases.push(reg.pin(id));
      controllers.push(reg.getOrCreate(opts(id)));
    }
    assert.equal(reg.list().length, 12);
    assert.equal(reg.size, 12);
    assert.ok(controllers.every((ctrl) => ctrl.listenerCount("turn_idle") === 1));
    for (const release of releases) release();
    releases[0]!();
    assert.equal(reg.size, 4);
    assert.equal(reg.list().length, 4);
    for (let i = 0; i < 8; i += 1) assert.equal(controllers[i]!.listenerCount("turn_idle"), 0);
    for (let i = 8; i < 12; i += 1) assert.equal(controllers[i]!.listenerCount("turn_idle"), 1);
    await reg.dispose();
    assert.equal(reg.size, 0);
  } finally {
    await reg.dispose().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionRegistry enforces hostToolsMode privilege isolation (409 HOST_TOOLS_MODE_MISMATCH)", async () => {
  const reg = new SessionRegistry({ maxSessions: 4, idleTtlMs: 60_000 });
  try {
    const full = reg.getOrCreate({ ...makeSessionOpts("s-priv"), hostToolsMode: "full" });
    assert.equal(full.hostToolsMode, "full");
    assert.throws(
      () => reg.getOrCreate({ ...makeSessionOpts("s-priv"), hostToolsMode: "artifacts-only" }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { status?: number }).status === 409 &&
        (err as { errorCode?: string }).errorCode === "HOST_TOOLS_MODE_MISMATCH",
    );
    assert.throws(
      () => reg.getOrCreate({ ...makeSessionOpts("s-priv"), hostToolsMode: "none" }),
      (err: unknown) => (err as { errorCode?: string }).errorCode === "HOST_TOOLS_MODE_MISMATCH",
    );
    const ao = reg.getOrCreate({ ...makeSessionOpts("s-ao"), hostToolsMode: "artifacts-only" });
    assert.equal(reg.getOrCreate({ ...makeSessionOpts("s-ao"), hostToolsMode: "artifacts-only" }), ao);
    assert.throws(
      () => reg.getOrCreate({ ...makeSessionOpts("s-ao"), hostToolsMode: "none" }),
      (err: unknown) => (err as { errorCode?: string }).errorCode === "HOST_TOOLS_MODE_MISMATCH",
    );
  } finally {
    await reg.dispose();
  }
});
