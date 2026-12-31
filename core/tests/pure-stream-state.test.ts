import assert from "node:assert/strict";
import test from "node:test";
import {
  DIRTY_RECT_CODEC,
  decodeFrameHeader,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
} from "@anyscreendive/protocol";
import {
  captureNetworkInterfaceSnapshot,
  diffNetworkInterfaceSnapshots,
} from "../src/media/network-recovery.ts";
import { detectWakeJump } from "../src/server/host-events.ts";
import {
  DEFAULT_WAKE_JUMP_THRESHOLD_MS,
  IdleWatchdog,
  type WakeJumpEvent,
} from "../src/server/sleep-watchdog.ts";
import { DeviceStreamHub } from "../src/media/stream-hub.ts";
import { CoalescingInputQueue } from "../src/media/pure-input-queue.ts";
import type { PluginRegistry } from "../src/plugins/registry.ts";
import { parseDeviceId, parsePluginId, type OspStreamSink } from "@anyscreendive/protocol";
import {
  STREAM_LIMITS,
  computeRefreshBackoffMs,
  createInitialStreamHubState,
  reduceStreamHubState,
} from "../src/media/pure-stream-state.ts";

function pushFrame(state: ReturnType<typeof createInitialStreamHubState>, rawPacket: Uint8Array, nowMs: number) {
  return reduceStreamHubState(state, {
    type: "frame",
    header: decodeFrameHeader(rawPacket),
    rawPacket,
    nowMs,
  });
}

test("dirty-rect late joiner replays full REFRESH batch + delta, while synced viewers skip REFRESH", () => {
  let state = createInitialStreamHubState();
  state = pushFrame(state, encodeSessionPacket(1280, 720), 0).nextState;

  const tile1 = encodeDirtyRectTilePacket({
    ptsUs: 1, x: 0, y: 0, width: 640, height: 720, codec: DIRTY_RECT_CODEC.JPEG,
    data: new Uint8Array([1, 2]), isRefresh: true, isBatchEnd: false,
  });
  const tile2 = encodeDirtyRectTilePacket({
    ptsUs: 2, x: 640, y: 0, width: 640, height: 720, codec: DIRTY_RECT_CODEC.JPEG,
    data: new Uint8Array([3, 4]), isRefresh: true, isBatchEnd: true,
  });
  const deltaTile = encodeDirtyRectTilePacket({
    ptsUs: 3, x: 10, y: 10, width: 32, height: 32, codec: DIRTY_RECT_CODEC.COPY_RECT,
    srcX: 0, srcY: 0, isBatchEnd: true,
  });

  state = pushFrame(state, tile1, 10).nextState;
  state = pushFrame(state, tile2, 11).nextState;
  state = pushFrame(state, deltaTile, 12).nextState;

  const join = reduceStreamHubState(state, {
    type: "viewer_joined", viewerId: "v1", bufferedAmount: 0, nowMs: 20,
  });
  state = join.nextState;
  assert.equal(state.viewers.v1.gate.phase, "synced");
  assert.equal(join.effects.filter((e) => e.type === "send").length, 4); // session + tile1 + tile2 + delta
  assert.equal(join.effects.filter((e) => e.type === "request_keyframe").length, 0);

  // New viewer v2 joins while v1 is synced; REFRESH goes to v2 only, NOT v1!
  state = pushFrame(state, encodeSessionPacket(1280, 720), 30).nextState;
  const r1 = pushFrame(state, tile1, 31);
  assert.equal(r1.effects.length, 1);
  assert.equal(r1.nextState.viewers.v1.gate.phase, "awaiting");
  const r2 = pushFrame(r1.nextState, tile2, 32);
  state = r2.nextState;
  assert.equal(state.viewers.v1.gate.phase, "synced");

  // Join v2 after refresh completes (synced), trip high-water, drain <=128KiB, then emit redundant REFRESH
  state = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "v2", bufferedAmount: 0, nowMs: 40 }).nextState;
  state = reduceStreamHubState(state, { type: "viewer_buffer", viewerId: "v2", bufferedAmount: STREAM_LIMITS.HIGH_WATER_BYTES + 1, nowMs: 45 }).nextState;
  assert.equal(state.viewers.v2.gate.phase, "awaiting");
  state = reduceStreamHubState(state, { type: "viewer_buffer", viewerId: "v2", bufferedAmount: STREAM_LIMITS.LOW_WATER_BYTES, nowMs: 48 }).nextState;
  const redundant = pushFrame(state, tile1, 50);
  const recipients = redundant.effects.filter((e) => e.type === "send").map((e) => e.viewerId);
  assert.deepEqual(recipients, ["v2"]);

  // Client-initiated resize (0x81) clears tileLog, marks all viewers awaiting, and forwards 0x81 byte
  const resized = pushFrame(redundant.nextState, encodeSessionPacket(2560, 1440, true), 60);
  assert.equal(resized.nextState.width, 2560);
  assert.equal(resized.nextState.height, 1440);
  assert.equal(resized.nextState.tileLog.length, 0);
  assert.equal(resized.nextState.viewers.v1.gate.phase, "awaiting");
  assert.equal(resized.nextState.viewers.v2.gate.phase, "awaiting");
  assert.equal(resized.effects.every((e) => e.type === "send" && e.packet[0] === 0x81), true);
});

test("upstream_reset clears caches while preserving all viewers in awaiting", () => {
  let state = createInitialStreamHubState();
  state = pushFrame(state, encodeSessionPacket(1280, 720), 0).nextState;
  state = pushFrame(state, encodeFramePacket("jpeg", 1, new Uint8Array([0xff, 0xd8])), 1).nextState;
  state = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "v1", bufferedAmount: 0, nowMs: 2 }).nextState;
  state = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "v2", bufferedAmount: 0, nowMs: 3 }).nextState;
  assert.equal(state.viewers.v1.gate.phase, "synced");
  assert.equal(state.viewers.v2.gate.phase, "synced");

  const reset = reduceStreamHubState(state, { type: "upstream_reset" });
  assert.equal(reset.nextState.width, 0);
  assert.equal(reset.nextState.height, 0);
  assert.equal(reset.nextState.latestJpegPacket, null);
  assert.equal(reset.nextState.tileLog.length, 0);
  assert.deepEqual(Object.keys(reset.nextState.viewers).sort(), ["v1", "v2"]);
  assert.equal(reset.nextState.viewers.v1.gate.phase, "awaiting");
  assert.equal(reset.nextState.viewers.v2.gate.phase, "awaiting");
});

test("JPEG stream enforces 512KiB/128KiB hysteresis before resuming awaiting viewer", () => {
  let state = createInitialStreamHubState();
  const jpeg = encodeFramePacket("jpeg", 1, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  state = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "j1", bufferedAmount: 0, nowMs: 0 }).nextState;
  state = pushFrame(state, jpeg, 10).nextState;
  assert.equal(state.viewers.j1.gate.phase, "synced");

  // Exceed high-water -> drop JPEG and enter awaiting
  state = reduceStreamHubState(state, {
    type: "viewer_buffer",
    viewerId: "j1",
    bufferedAmount: STREAM_LIMITS.HIGH_WATER_BYTES + 10,
    nowMs: 20,
  }).nextState;
  assert.equal(state.viewers.j1.gate.phase, "awaiting");

  // Still above low-water (300 KiB) -> MUST stay awaiting and drop JPEG
  state = reduceStreamHubState(state, {
    type: "viewer_buffer",
    viewerId: "j1",
    bufferedAmount: 300 * 1024,
    nowMs: 30,
  }).nextState;
  const droppedMid = pushFrame(state, jpeg, 40);
  assert.equal(droppedMid.effects.length, 0);
  assert.equal(droppedMid.nextState.viewers.j1.gate.phase, "awaiting");

  // Drain to <= 128 KiB -> resumes and clears awaiting
  state = reduceStreamHubState(droppedMid.nextState, {
    type: "viewer_buffer",
    viewerId: "j1",
    bufferedAmount: STREAM_LIMITS.LOW_WATER_BYTES,
    nowMs: 50,
  }).nextState;
  const resumed = pushFrame(state, jpeg, 60);
  assert.equal(resumed.effects.length, 1);
  assert.equal(resumed.nextState.viewers.j1.gate.phase, "synced");
});

test("tileLog truncation triggers awaiting + throttled request_keyframe", () => {
  let state = createInitialStreamHubState();
  state = pushFrame(state, encodeSessionPacket(800, 600), 0).nextState;

  // Overflow 600-tile cap
  for (let i = 0; i <= STREAM_LIMITS.TILE_LOG_MAX_TILES; i += 1) {
    const t = encodeDirtyRectTilePacket({
      ptsUs: i, x: 0, y: 0, width: 10, height: 10, codec: DIRTY_RECT_CODEC.JPEG,
      data: new Uint8Array([1]), isRefresh: i === 0, isBatchEnd: i === 0 || i === STREAM_LIMITS.TILE_LOG_MAX_TILES,
    });
    state = pushFrame(state, t, i).nextState;
  }
  assert.equal(state.tileLogTruncated, true);

  const j1 = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "a", bufferedAmount: 0, nowMs: 2_000 });
  assert.equal(j1.nextState.viewers.a.gate.phase, "awaiting");
  assert.equal(j1.effects.some((e) => e.type === "request_keyframe"), true);

  // Within 1000ms throttle window => coalesced (no duplicate request_keyframe)
  const j2 = reduceStreamHubState(j1.nextState, { type: "viewer_joined", viewerId: "b", bufferedAmount: 0, nowMs: 2_500 });
  assert.equal(j2.effects.some((e) => e.type === "request_keyframe"), false);
});

test("H.264 hysteresis drops deltas >512KiB and waits for <=128KiB with 1s->8s backoff", () => {
  let state = createInitialStreamHubState();
  const sps = encodeFramePacket("config", 1, new Uint8Array([0, 0, 0, 1, 0x67]));
  const idr = encodeFramePacket("keyframe", 2, new Uint8Array([0, 0, 0, 1, 0x65]));
  const pframe = encodeFramePacket("delta", 3, new Uint8Array([0, 0, 0, 1, 0x41]));

  state = reduceStreamHubState(state, { type: "viewer_joined", viewerId: "v", bufferedAmount: 0, nowMs: 1_000 }).nextState;
  state = pushFrame(state, sps, 1_010).nextState;
  state = pushFrame(state, idr, 1_020).nextState;
  assert.equal(state.viewers.v.gate.phase, "synced");

  state = reduceStreamHubState(state, { type: "viewer_buffer", viewerId: "v", bufferedAmount: STREAM_LIMITS.HIGH_WATER_BYTES + 100, nowMs: 1_100 }).nextState;
  assert.equal(state.viewers.v.gate.phase, "awaiting");
  const dropped = pushFrame(state, pframe, 1_110);
  assert.equal(dropped.effects.length, 0);

  // Still above 128 KiB => no refresh request
  const mid = reduceStreamHubState(dropped.nextState, { type: "viewer_buffer", viewerId: "v", bufferedAmount: STREAM_LIMITS.LOW_WATER_BYTES + 1, nowMs: 5_000 });
  assert.equal(mid.effects.length, 0);

  // Below 128 KiB after backoff elapsed => emits request_keyframe
  const low = reduceStreamHubState(mid.nextState, { type: "viewer_buffer", viewerId: "v", bufferedAmount: STREAM_LIMITS.LOW_WATER_BYTES, nowMs: 5_000 });
  assert.equal(low.effects.some((e) => e.type === "request_keyframe"), true);

  assert.equal(computeRefreshBackoffMs(1), 1_000);
  assert.equal(computeRefreshBackoffMs(2), 2_000);
  assert.equal(computeRefreshBackoffMs(3), 4_000);
  assert.equal(computeRefreshBackoffMs(4), 8_000);
  assert.equal(computeRefreshBackoffMs(10), 8_000);
});

test("pure stream guards cover hasUpstream, refresh backoff advance, mid-refresh abort, and 0x40 targeting", () => {
  let state = createInitialStreamHubState();
  const pre = reduceStreamHubState(state, {
    type: "viewer_joined",
    viewerId: "early",
    bufferedAmount: 0,
    nowMs: 5_000,
    hasUpstream: false,
  });
  assert.equal(pre.effects.some((e) => e.type === "request_keyframe"), false);
  assert.equal(pre.nextState.lastKeyframeRequestAtMs, -STREAM_LIMITS.KEYFRAME_THROTTLE_MS);

  // Mid-refresh incremental tile resets refreshInProgress and clears receivingRefresh.
  state = pushFrame(pre.nextState, encodeSessionPacket(640, 480), 5_100).nextState;
  const rStart = pushFrame(
    state,
    encodeDirtyRectTilePacket({
      ptsUs: 1, x: 0, y: 0, width: 320, height: 480, codec: DIRTY_RECT_CODEC.JPEG,
      data: new Uint8Array([1]), isRefresh: true, isBatchEnd: false,
    }),
    5_110,
  ).nextState;
  assert.equal(rStart.refreshInProgress, true);
  assert.equal(rStart.viewers.early.gate.phase, "awaiting");
  if (rStart.viewers.early.gate.phase === "awaiting") {
    assert.equal(rStart.viewers.early.gate.receivingRefresh, true);
  }
  const aborted = pushFrame(
    rStart,
    encodeDirtyRectTilePacket({
      ptsUs: 2, x: 1, y: 1, width: 4, height: 4, codec: DIRTY_RECT_CODEC.COPY_RECT,
      srcX: 0, srcY: 0, isBatchEnd: true,
    }),
    5_120,
  ).nextState;
  assert.equal(aborted.refreshInProgress, false);
  assert.equal(aborted.tileLogTruncated, true);
  if (aborted.viewers.early.gate.phase === "awaiting") {
    assert.equal(aborted.viewers.early.gate.receivingRefresh, false);
  }

  // 0x40 config sends immediately only to synced viewers.
  const syncedState = pushFrame(
    reduceStreamHubState(aborted, { type: "viewer_joined", viewerId: "s1", bufferedAmount: 0, nowMs: 6_000 }).nextState,
    encodeFramePacket("keyframe", 3, new Uint8Array([0, 0, 0, 1, 0x65])),
    6_010,
  ).nextState;
  const cfg = pushFrame(
    reduceStreamHubState(syncedState, { type: "viewer_joined", viewerId: "await", bufferedAmount: STREAM_LIMITS.HIGH_WATER_BYTES + 1, nowMs: 6_020 }).nextState,
    encodeFramePacket("config", 4, new Uint8Array([0, 0, 0, 1, 0x67])),
    6_030,
  );
  // Make "await" actually awaiting via buffer spike first, then send config.
  const spiked = reduceStreamHubState(cfg.nextState, {
    type: "viewer_buffer", viewerId: "await", bufferedAmount: STREAM_LIMITS.HIGH_WATER_BYTES + 1, nowMs: 6_040,
  });
  const cfg2 = pushFrame(spiked.nextState, encodeFramePacket("config", 5, new Uint8Array([0, 0, 0, 1, 0x67])), 6_050);
  assert.equal(cfg2.effects.some((e) => e.type === "send" && e.viewerId === "await"), false);
  assert.equal(cfg2.effects.some((e) => e.type === "send" && e.viewerId === "s1"), true);

  // viewer_buffer advances nextRefreshRequestAtMs when emitting request_keyframe.
  const rec = reduceStreamHubState(cfg2.nextState, {
    type: "viewer_buffer", viewerId: "await", bufferedAmount: 0, nowMs: 10_000,
  });
  assert.equal(rec.effects.some((e) => e.type === "request_keyframe"), true);
  assert.equal(rec.nextState.viewers.await.gate.nextRefreshRequestAtMs, 11_000);

  // network-recovery ignores fe80: and macOS utun*; win32 wake threshold filters 6s stalls.
  const baseNic = captureNetworkInterfaceSnapshot(
    {
      en0: [
        { address: "192.0.2.10", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null },
        { address: "fe80::1", netmask: "ffff::", family: "IPv6", mac: "", internal: false, cidr: null, scopeid: 0 },
      ],
      utun4: [{ address: "198.51.100.1", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
    },
    "darwin",
  );
  const churnNic = captureNetworkInterfaceSnapshot(
    {
      en0: [
        { address: "192.0.2.10", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null },
        { address: "fe80::99", netmask: "ffff::", family: "IPv6", mac: "", internal: false, cidr: null, scopeid: 0 },
      ],
      utun9: [{ address: "198.51.100.2", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
    },
    "darwin",
  );
  assert.equal(diffNetworkInterfaceSnapshots(baseNic, churnNic), null);
  assert.equal(detectWakeJump({ wallDeltaMs: 8_000, monoDeltaMs: 8_000, pollIntervalMs: 2_000, platform: "win32" }), null);
});

test("session frame clears stale config/IDR/JPEG caches and resets lastKeyframeRequestAtMs to 0", () => {
  let state = createInitialStreamHubState();
  state = reduceStreamHubState(state, {
    type: "viewer_joined",
    viewerId: "v1",
    bufferedAmount: 0,
    nowMs: 5_000,
  }).nextState;
  state = pushFrame(state, encodeFramePacket("config", 1, new Uint8Array([0, 0, 0, 1, 0x67])), 5_010).nextState;
  state = pushFrame(state, encodeFramePacket("keyframe", 2, new Uint8Array([0, 0, 0, 1, 0x65])), 5_020).nextState;
  state = pushFrame(state, encodeFramePacket("delta", 3, new Uint8Array([0, 0, 0, 1, 0x41])), 5_030).nextState;
  state = pushFrame(state, encodeFramePacket("jpeg", 4, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), 5_040).nextState;
  assert.equal(state.lastKeyframeRequestAtMs, 5_000);
  assert.ok(state.configPacket && state.keyframePacket && state.deltas.length === 1 && state.latestJpegPacket);

  const after = pushFrame(state, encodeSessionPacket(1024, 768), 5_100);
  assert.equal(after.nextState.configPacket, null);
  assert.equal(after.nextState.keyframePacket, null);
  assert.deepEqual(after.nextState.deltas, []);
  assert.equal(after.nextState.latestJpegPacket, null);
  assert.equal(after.nextState.lastKeyframeRequestAtMs, 0);
  assert.equal(after.nextState.viewers.v1.gate.phase, "awaiting");
});

test("IdleWatchdog starts for onWakeJump with idleTimeoutMs=0 and resets idleSinceMs on 7s jump", async () => {
  assert.equal(DEFAULT_WAKE_JUMP_THRESHOLD_MS, 7_000);
  const clock = [1_700_000_000_000, 1_700_000_000_250, 1_700_000_008_250];
  let idx = 0;
  const jumps: WakeJumpEvent[] = [];
  let shutdowns = 0;
  const watchdog = new IdleWatchdog({
    pollIntervalMs: 250,
    idleTimeoutMs: 0,
    now: () => clock[Math.min(idx++, clock.length - 1)]!,
    getActivity: () => ({ activeTasks: 0, activeLeases: 0, attachedClients: 0 }),
    onIdleShutdown: () => {
      shutdowns += 1;
    },
    onWakeJump: (ev) => jumps.push(ev),
  });
  watchdog.start();
  await new Promise((r) => setTimeout(r, 650));
  watchdog.stop();
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0]!.jumpMs, 8_000);
  assert.equal(jumps[0]!.detectedAt, "2023-11-14T22:13:28Z");
  assert.equal(shutdowns, 0);
  assert.equal(watchdog.getIdleSinceMs(), null);

  const idleClock = [1_700_000_010_000, 1_700_000_010_250, 1_700_000_018_250];
  let idleIdx = 0;
  const idleJumps: WakeJumpEvent[] = [];
  let idleShutdowns = 0;
  const idleWatchdog = new IdleWatchdog({
    pollIntervalMs: 250,
    idleTimeoutMs: 1_000,
    now: () => idleClock[Math.min(idleIdx++, idleClock.length - 1)]!,
    getActivity: () => ({ activeTasks: 0, activeLeases: 0, attachedClients: 0 }),
    onIdleShutdown: () => {
      idleShutdowns += 1;
    },
    onWakeJump: (ev) => idleJumps.push(ev),
  });
  idleWatchdog.start();
  await new Promise((r) => setTimeout(r, 650));
  idleWatchdog.stop();
  assert.equal(idleJumps.length, 1);
  assert.equal(idleShutdowns, 0);
  assert.equal(idleWatchdog.getIdleSinceMs(), null);
});

test("CoalescingInputQueue merges 30 scroll micro-steps and 20 hovers without dropping discrete events", async () => {
  const queue = new CoalescingInputQueue();
  const dispatched: Array<{ type: string; action?: string; deltaY?: number; key?: string }> = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((r) => {
    releaseFirst = r;
  });

  const dispatch = async (ev: Parameters<CoalescingInputQueue["enqueueJson"]>[0]) => {
    if (ev.type === "pointer" && ev.action === "down") await gate;
    if (ev.type === "scroll") dispatched.push({ type: "scroll", deltaY: ev.deltaY });
    else if (ev.type === "pointer") dispatched.push({ type: "pointer", action: ev.action });
    else if (ev.type === "key") dispatched.push({ type: "key", key: ev.key });
  };

  const tasks: Array<Promise<void>> = [];
  // Hold the queue busy with a discrete pointer down.
  tasks.push(queue.enqueueJson({ type: "pointer", action: "down", x: 0.1, y: 0.1, button: "left" }, dispatch));
  for (let i = 0; i < 30; i += 1) {
    tasks.push(queue.enqueueJson({ type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 5 }, dispatch));
  }
  for (let i = 0; i < 20; i += 1) {
    tasks.push(queue.enqueueJson({ type: "pointer", action: "hover", x: i / 20, y: 0.2 }, dispatch));
  }
  tasks.push(queue.enqueueJson({ type: "pointer", action: "up", x: 0.9, y: 0.2, button: "left" }, dispatch));
  tasks.push(queue.enqueueJson({ type: "key", key: "Enter", action: "press" }, dispatch));

  releaseFirst();
  await Promise.all(tasks);

  assert.deepEqual(dispatched, [
    { type: "pointer", action: "down" },
    { type: "scroll", deltaY: 150 },
    { type: "pointer", action: "hover" },
    { type: "pointer", action: "up" },
    { type: "key", key: "Enter" },
  ]);
});

test("DeviceStreamHub isolates control viewers from binary frames and toggles set_stream_mode on media demand", async () => {
  const modeCalls: string[] = [];
  let activeSink: OspStreamSink | null = null;
  const fakeRegistry = {
    getPlugin: () => ({
      providerKind: "in-process",
      openStream: async (_deviceId: string, sink: OspStreamSink) => {
        activeSink = sink;
        return {
          handleControl: async (msg: Record<string, unknown>) => {
            if (msg.type === "set_stream_mode" && typeof msg.mode === "string") {
              modeCalls.push(msg.mode);
              if (msg.mode === "media") {
                sink.sendBinary(encodeSessionPacket(1920, 1080, false));
                sink.sendBinary(encodeFramePacket("jpeg", 1_000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
              }
            }
          },
          close: async () => {
            activeSink = null;
          },
        };
      },
    }),
    hasFeature: (_pid: string, feature: string) => feature === "live-view",
  } as unknown as PluginRegistry;

  const hub = new DeviceStreamHub(fakeRegistry);
  const ctrlBin: Uint8Array[] = [];
  const ctrlJson: Array<Record<string, unknown>> = [];
  const detachCtrl = await hub.attachViewer(
    parsePluginId("chrome-cdp"),
    parseDeviceId("chrome-test"),
    { bufferedAmount: 0, sendBinary: (d) => ctrlBin.push(d), sendJson: (j) => ctrlJson.push(j), close: () => {} },
    { mode: "control" },
  );
  assert.deepEqual(modeCalls, ["control"]);
  assert.equal(ctrlBin.length, 0);

  const mediaBin: Uint8Array[] = [];
  const detachMedia = await hub.attachViewer(
    parsePluginId("chrome-cdp"),
    parseDeviceId("chrome-test"),
    { bufferedAmount: 0, sendBinary: (d) => mediaBin.push(d), sendJson: () => {}, close: () => {} },
    { mode: "media" },
  );
  assert.deepEqual(modeCalls, ["control", "media"]);
  assert.equal(mediaBin.length, 2);
  assert.equal(ctrlBin.length, 0);

  activeSink!.sendJson({ type: "visual_cue", kind: "tap", nx: 0.5, ny: 0.5 });
  assert.equal(ctrlJson.at(-1)?.type, "visual_cue");

  await detachMedia();
  assert.deepEqual(modeCalls, ["control", "media", "control"]);
  await detachCtrl();
  await hub.dispose();
});
