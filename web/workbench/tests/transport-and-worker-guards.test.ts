import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { CoreWSTransport } from "../src/chat/lib/coreWsTransport.ts";
import { createWebShellCapabilities, dispatchToShell } from "../src/chat/lib/hostShell.ts";
import { createMediaDecoderController } from "../src/workers/media-worker.ts";
import {
  deriveStreamStatus,
  INITIAL_STREAM_WATCHDOG_STATE,
  POST_FIRST_FRAME_STALL_MS,
  reduceStreamWatchdog,
  shouldArmDecodeStallTimer,
  STALL_RETRY_COOLDOWN_MS,
} from "../src/workers/media-worker-watchdog.ts";
import { encodeFramePacket } from "../src/lib/framing.ts";
import type { SwiftChatState } from "../src/chat/types.ts";

describe("Workbench transport, shell, and media-worker state guards", () => {
  it("steerActiveTurn preserves followUpQueue and aborts sendPrompt if /api/v1/tasks/stop fails", async () => {
    let sendCalls = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/api/v1/tasks/stop") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "stop failed" }));
        return;
      }
      if (req.url === "/api/v1/sessions/send") {
        sendCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sessionId: "sess-1" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: "sess-1",
      baseUrl: `http://127.0.0.1:${port}`,
      autoReconnect: false,
    });
    const states: SwiftChatState[] = [];
    transport.subscribeState((s) => states.push(s));
    try {
      const priv = transport as unknown as {
        currentState: SwiftChatState;
        emitState(s: SwiftChatState): void;
        steerActiveTurn(text: string): Promise<void>;
      };
      priv.emitState({
        ...priv.currentState,
        isRunning: true,
        followUpQueue: [{ id: "fq-1", text: "Keep this queued message", images: [] }],
      });
      await priv.steerActiveTurn("steer now");
      assert.equal(sendCalls, 0, "sendPrompt must NOT fire when /api/v1/tasks/stop fails");
      assert.equal(
        states.at(-1)?.followUpQueue.length,
        1,
        "followUpQueue must NOT be wiped by steering/failed stop",
      );
    } finally {
      transport.disconnect();
      server.close();
    }
  });

  it("hydrateFromHttp ignores stale response after session switch (sessionEpoch changed)", async () => {
    let releaseSettings!: () => void;
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/v1/settings") {
        await settingsGate;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ settings: { llm: { pi: { model: "stale-model", availableModels: ["stale-model"] } } } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: "sess-a",
      baseUrl: `http://127.0.0.1:${port}`,
      autoReconnect: false,
    });
    const states: SwiftChatState[] = [];
    transport.subscribeState((s) => states.push(s));
    try {
      const priv = transport as unknown as {
        hydrateFromHttp(): Promise<void>;
        sessionEpoch: number;
      };
      const p = priv.hydrateFromHttp();
      priv.sessionEpoch += 1;
      releaseSettings();
      await p;
      assert.equal(
        states.some((s) => (s.availablePiModels ?? []).includes("stale-model")),
        false,
        "Stale hydrateFromHttp response must not overwrite state after sessionEpoch increments",
      );
    } finally {
      transport.disconnect();
      server.close();
    }
  });

  it("early WS event with server canonical sessionId is not dropped while sendPrompt is in flight", async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const server = http.createServer(async (req, res) => {
      if (req.url === "/api/v1/sessions/send") {
        await sendGate;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sessionId: "server-canonical-sess" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: null,
      baseUrl: `http://127.0.0.1:${port}`,
      autoReconnect: false,
    });
    const deltas: string[] = [];
    transport.subscribeDelta((d) => {
      if (typeof d.textDelta === "string") deltas.push(d.textDelta);
    });
    try {
      const priv = transport as unknown as {
        sendPrompt(text: string): Promise<void>;
        handleInboundRaw(raw: string): void;
      };
      const sendP = priv.sendPrompt("hello");
      await new Promise((r) => setTimeout(r, 20));
      priv.handleInboundRaw(
        JSON.stringify({
          type: "TEXT_MESSAGE_CONTENT",
          sessionId: "server-canonical-sess",
          delta: "early-chunk",
        }),
      );
      releaseSend();
      await sendP;
      assert.equal(deltas.includes("early-chunk"), true, "Early WS event before sendPrompt HTTP reply must not be dropped");
    } finally {
      transport.disconnect();
      server.close();
    }
  });

  it("media-worker resets decodedFrames when switching codec to h264 or disconnecting", async () => {
    const fakeBitmap = { width: 100, height: 80, close() {} } as unknown as ImageBitmap;
    const ctrl = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: true,
      createImageBitmap: async () => fakeBitmap,
    });
    try {
      const jpegPkt = encodeFramePacket("jpeg", 1000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      ctrl.onBinaryMessage(jpegPkt);
      await new Promise((r) => setTimeout(r, 30));
      const beforeSwitch = ctrl.getTelemetry().decodedFrames;
      assert.ok(beforeSwitch >= 1, `Expected >=1 decoded JPEG frame before switch, got ${beforeSwitch}`);
      ctrl.handleMessage({ type: "setCodec", codec: "h264" });
      assert.equal(ctrl.getTelemetry().decodedFrames, 0, "decodedFrames must reset to 0 on setCodec('h264') so H.264 watchdog can arm");
    } finally {
      ctrl.dispose();
    }
  });

  it("dispatchToShell does not invoke local shell.openURL/openExternal when forwarded to embed host", () => {
    const forwardedMessages: unknown[] = [];
    let localOpenUrlCalls = 0;
    let localOpenExternalCalls = 0;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const fakeWindow = {
      __ANYSCREENDIVE_HOST__: { postMessage: (msg: unknown) => forwardedMessages.push(msg) },
      open: () => null,
      location: { origin: "http://127.0.0.1:4000", href: "http://127.0.0.1:4000/#/?embed=1", hash: "#/?embed=1" },
    };
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    try {
      const shell = {
        ...createWebShellCapabilities(),
        openURL: () => {
          localOpenUrlCalls += 1;
        },
        openExternal: () => {
          localOpenExternalCalls += 1;
        },
      };
      dispatchToShell(shell, { type: "openURL", url: "https://example.com" });
      dispatchToShell(shell, { type: "openExternal", url: "https://example.org" });
      assert.equal(forwardedMessages.length, 2, "Expected both actions forwarded to embed host");
      assert.equal(localOpenUrlCalls, 0, "local shell.openURL must not run when forwarded");
      assert.equal(localOpenExternalCalls, 0, "local shell.openExternal must not run when forwarded");
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
    }
  });

  it("decode-stall watchdog fires only when packets arrive post-first-frame, retries on cooldown, and clears on next frame", () => {
    let state = INITIAL_STREAM_WATCHDOG_STATE;
    state = reduceStreamWatchdog(state, { type: "connected", nowMs: 0 }).state;
    // Before first frame, incoming packets do not trigger post-first-frame decode_stalled.
    state = reduceStreamWatchdog(state, { type: "packet_received", nowMs: 100 }).state;
    assert.equal(shouldArmDecodeStallTimer(state), false);
    const preFirstTick = reduceStreamWatchdog(state, { type: "tick", nowMs: 10_000 });
    assert.equal(deriveStreamStatus(preFirstTick.state), null);
    assert.equal(preFirstTick.effects.length, 0);

    // First rendered frame establishes baseline; healthy static idle screen must not false-alarm.
    state = reduceStreamWatchdog(state, { type: "frame_rendered", nowMs: 500 }).state;
    assert.equal(shouldArmDecodeStallTimer(state), false);
    const idleTick = reduceStreamWatchdog(state, { type: "tick", nowMs: 20_000 });
    assert.equal(deriveStreamStatus(idleTick.state), null);
    assert.equal(idleTick.effects.length, 0);

    // Packets arriving without advancing rendered frames arm the stall timer.
    state = reduceStreamWatchdog(state, { type: "packet_received", nowMs: 1_000 }).state;
    assert.equal(shouldArmDecodeStallTimer(state), true);

    const earlyTick = reduceStreamWatchdog(state, { type: "tick", nowMs: 1_000 + POST_FIRST_FRAME_STALL_MS - 1 });
    assert.equal(deriveStreamStatus(earlyTick.state), null);
    assert.equal(earlyTick.effects.length, 0);

    const stalled = reduceStreamWatchdog(state, { type: "tick", nowMs: 1_000 + POST_FIRST_FRAME_STALL_MS });
    state = stalled.state;
    assert.equal(deriveStreamStatus(state), "decode_stalled");
    assert.deepEqual(stalled.effects, [
      { type: "status_changed", status: "decode_stalled" },
      { type: "request_keyframe" },
    ]);

    // Inside cooldown, duplicate request_keyframe is suppressed.
    const withinCooldown = reduceStreamWatchdog(state, {
      type: "tick",
      nowMs: 1_000 + POST_FIRST_FRAME_STALL_MS + STALL_RETRY_COOLDOWN_MS - 1,
    });
    assert.equal(withinCooldown.effects.length, 0);

    // After cooldown, another keyframe request fires without duplicating status_changed.
    const retryTick = reduceStreamWatchdog(state, {
      type: "tick",
      nowMs: 1_000 + POST_FIRST_FRAME_STALL_MS + STALL_RETRY_COOLDOWN_MS,
    });
    state = retryTick.state;
    assert.deepEqual(retryTick.effects, [{ type: "request_keyframe" }]);

    // Next rendered frame clears decode_stalled immediately.
    const recovered = reduceStreamWatchdog(state, { type: "frame_rendered", nowMs: 12_000 });
    state = recovered.state;
    assert.equal(deriveStreamStatus(state), null);
    assert.equal(shouldArmDecodeStallTimer(state), false);
    assert.deepEqual(recovered.effects, [{ type: "status_changed", status: null }]);
  });

  it("stream watchdog reports reconnecting post-first-frame and keeps protected_screen priority until frame renders", () => {
    let state = reduceStreamWatchdog(INITIAL_STREAM_WATCHDOG_STATE, { type: "connected", nowMs: 0 }).state;
    state = reduceStreamWatchdog(state, { type: "frame_rendered", nowMs: 100 }).state;

    const drop = reduceStreamWatchdog(state, { type: "disconnected", intentional: false });
    state = drop.state;
    assert.equal(deriveStreamStatus(state), "reconnecting");
    assert.deepEqual(drop.effects, [{ type: "status_changed", status: "reconnecting" }]);

    const prot = reduceStreamWatchdog(state, { type: "protected_screen" });
    state = prot.state;
    assert.equal(deriveStreamStatus(state), "protected_screen");
    assert.deepEqual(prot.effects, [{ type: "status_changed", status: "protected_screen" }]);

    // Subsequent disconnect preserves protected_screen priority.
    const dropWhileProtected = reduceStreamWatchdog(state, { type: "disconnected", intentional: false });
    state = dropWhileProtected.state;
    assert.equal(deriveStreamStatus(state), "protected_screen");
    assert.equal(dropWhileProtected.effects.length, 0);

    // Rendering a frame clears protected_screen and reconnecting together.
    const cleared = reduceStreamWatchdog(state, { type: "frame_rendered", nowMs: 2_000 });
    assert.equal(deriveStreamStatus(cleared.state), null);
    assert.deepEqual(cleared.effects, [{ type: "status_changed", status: null }]);
  });
});
