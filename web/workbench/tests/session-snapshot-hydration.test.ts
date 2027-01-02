import crypto from "node:crypto";
import http from "node:http";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyAgUiEventToState,
  hydrateSessionSnapshotState,
  reconcileSessionSnapshotState,
  resolveSessionSnapshotActiveAssistantMsgId,
  type SessionSnapshotDTO,
} from "../src/chat/lib/coreWsEventReducer.ts";
import { CoreWSTransport } from "../src/chat/lib/coreWsTransport.ts";
import { advanceThinkingTimer } from "../src/chat/lib/thinkingTimer.ts";
import { extractChatRunHint } from "../src/components/diveHudState.ts";
import { INITIAL_STATE } from "../src/chat/types.ts";

describe("late-joiner Pi session live snapshot hydration", () => {
  it("hydrates active turn timing, phase, and in-flight assistant message then merges live WS events without duplicating", () => {
    const startedAtMs = 1_700_000_000_000;
    const snapshot: SessionSnapshotDTO = {
      isRunning: true,
      activeTurnStartedAtMs: startedAtMs,
      activeTurnPhase: "automating",
      activeTurnMessageId: "asst-turn-1",
      messages: [
        { id: "u1", role: "user", text: "Run check", createdAtMs: startedAtMs - 100 },
        {
          id: "asst-turn-1",
          role: "assistantTurn",
          createdAtMs: startedAtMs,
          text: "",
          thinkingText: "Inspecting the page",
          thinkingDurationMs: 4200,
          turnPhase: "automating",
          toolCalls: [
            {
              id: "tc-1",
              toolName: "run_skydive_case",
              argsSummary: "Check",
              status: "running",
              precedingText: "Opening page",
              progressText: "Stage 1/2",
              stageIndex: 1,
              stageTotal: 2,
              phase: "executing",
              startedAtMs: startedAtMs + 100,
            },
            {
              id: "tc-0",
              toolName: "read",
              argsSummary: "README",
              status: "done",
              elapsedMs: 50,
              startedAtMs: startedAtMs + 20,
              finishedAtMs: startedAtMs + 70,
            },
          ],
        },
      ],
    };

    let state = hydrateSessionSnapshotState(INITIAL_STATE, snapshot);
    assert.equal(state.isRunning, true);
    assert.equal(state.activeTurnStartedAtMs, startedAtMs);
    assert.equal(state.activeTurnPhase, "automating");
    assert.equal(state.activeThinkingDurationMs, 4200);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.id, "asst-turn-1");
    assert.equal(state.messages[1]?.thinkingText, "Inspecting the page");
    assert.equal(state.messages[1]?.toolCalls?.length, 2);

    const activeId = resolveSessionSnapshotActiveAssistantMsgId(snapshot, state.messages);
    assert.equal(activeId, "asst-turn-1");

    let reduced = applyAgUiEventToState(
      state,
      activeId,
      {
        type: "CUSTOM",
        name: "tool_call_progress",
        value: {
          toolCallId: "tc-1",
          text: "Stage 2/2",
          stageIndex: 2,
          stageTotal: 2,
          liveTailLines: ["tap 20 30"],
        },
      },
      "turn-1",
      startedAtMs + 5000,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    const progressed = state.messages[1]?.toolCalls?.find((t) => t.id === "tc-1");
    assert.equal(progressed?.progressText, "Stage 2/2");
    assert.equal(progressed?.stageIndex, 2);
    assert.deepEqual(progressed?.liveTailLines, ["tap 20 30"]);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "TOOL_CALL_RESULT", toolCallId: "tc-1", ok: true, content: "Passed 2/2", elapsedMs: 1200 },
      "turn-1",
      startedAtMs + 6000,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.toolCalls?.length, 2);
    const finishedTool = state.messages[1]?.toolCalls?.find((t) => t.id === "tc-1");
    assert.equal(finishedTool?.status, "done");
    assert.equal(finishedTool?.outputPreview, "Passed 2/2");
    assert.equal(finishedTool?.elapsedMs, 1200);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "TEXT_MESSAGE_CONTENT", delta: "Verification complete." },
      "turn-1",
      startedAtMs + 6100,
    );
    state = reduced.state;
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.text, "Verification complete.");
    assert.equal(state.messages[1]?.toolCalls?.length, 2);

    reduced = applyAgUiEventToState(
      state,
      reduced.activeAssistantMsgId,
      { type: "RUN_FINISHED", durationMs: 7000, usage: { input: 10, output: 2 } },
      "turn-1",
      startedAtMs + 7000,
    );
    state = reduced.state;
    assert.equal(state.isRunning, false);
    assert.equal(state.activeTurnStartedAtMs, null);
    assert.equal(state.activeTurnPhase, "idle");
    assert.equal(reduced.activeAssistantMsgId, null);
    assert.equal(state.messages.length, 2);
    assert.equal(state.messages[1]?.turnDurationMs, 7000);
  });

  it("records activeTurnStartedAtMs on live RUN_STARTED and feeds elapsed anchors to thinking timer and HUD", () => {
    const eventTimestamp = 1_700_000_200_000;
    const reduced = applyAgUiEventToState(
      INITIAL_STATE,
      null,
      { type: "RUN_STARTED", timestamp: eventTimestamp },
      "turn-2",
      1234,
    );
    assert.equal(reduced.state.isRunning, true);
    assert.equal(reduced.state.activeTurnStartedAtMs, eventTimestamp);

    const timer = advanceThinkingTimer(null, {
      key: "sess:asst-turn-2",
      pendingKey: "sess:__pending__",
      isTurnRunning: true,
      isThinking: true,
      baselineDurationMs: 600_000,
      nowMs: eventTimestamp + 600_500,
    });
    assert.equal(timer?.startedAtMs, eventTimestamp + 500);

    const externalTimer = advanceThinkingTimer(null, {
      key: "sess:asst-turn-2",
      pendingKey: "sess:__pending__",
      isTurnRunning: true,
      isThinking: true,
      baselineDurationMs: 0,
      nowMs: eventTimestamp + 60_000,
      externalStartedAtMs: eventTimestamp,
    });
    assert.equal(externalTimer?.startedAtMs, eventTimestamp);

    const hint = extractChatRunHint({
      ...INITIAL_STATE,
      isRunning: true,
      activeTurnPhase: "thinking",
      activeTurnStartedAtMs: eventTimestamp,
    });
    assert.equal(hint.startedAtMs, eventTimestamp);
  });

  it("merges HTTP snapshot when WS tool_call_progress arrives before fetchSessionSnapshot resolves", async () => {
    // Pure reducer check: shell assistant turn inserted by early WS progress never discards snapshot.
    const early = applyAgUiEventToState(
      INITIAL_STATE,
      null,
      { type: "TOOL_CALL_PROGRESS", toolCallId: "tc-live", text: "Stage 2/3", stageIndex: 2, stageTotal: 3 },
      "turn-race",
      5000,
    );
    const snapshot: SessionSnapshotDTO = {
      isRunning: true,
      activeTurnStartedAtMs: 4000,
      activeTurnPhase: "automating",
      activeTurnMessageId: "asst-turn-race",
      messages: [
        { id: "u-race", role: "user", text: "Run checkout check", createdAtMs: 3900 },
        {
          id: "asst-turn-race",
          role: "assistantTurn",
          createdAtMs: 4000,
          text: "Running verification.",
          toolCalls: [{ id: "tc-live", toolName: "run_skydive_case", argsSummary: "Checkout", status: "running", stageIndex: 1, stageTotal: 3 }],
        },
      ],
    };
    const reconciled = reconcileSessionSnapshotState(early.state, early.activeAssistantMsgId, snapshot);
    assert.equal(reconciled.state.messages.length, 2);
    assert.equal(reconciled.state.messages[0]?.text, "Run checkout check");
    assert.equal(reconciled.state.messages[1]?.text, "Running verification.");
    assert.equal(reconciled.state.messages[1]?.toolCalls?.[0]?.toolName, "run_skydive_case");

    // Loopback CoreWSTransport check reproducing the exact WS-before-HTTP race.
    const sendWsText = (socket: import("node:stream").Duplex, text: string) => {
      const payload = Buffer.from(text, "utf8");
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    const sockets = new Set<import("node:stream").Duplex>();
    const seenUrls: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/api/v1/sessions/sess-race")) {
        seenUrls.push(req.url);
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ session: snapshot }));
        }, 120);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    server.on("upgrade", (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      sendWsText(socket, JSON.stringify({
        type: "CUSTOM",
        sessionId: "sess-race",
        turnId: "turn-race",
        name: "tool_call_progress",
        value: { toolCallId: "tc-live", text: "Stage 2/3 live", stageIndex: 2, stageTotal: 3 },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const transport = new CoreWSTransport({
      serial: "usb-android/dev-r",
      pluginId: "usb-android",
      deviceId: "dev-r",
      sessionId: "sess-race",
      baseUrl: `http://127.0.0.1:${port}`,
      autoReconnect: false,
    });
    let latest = INITIAL_STATE;
    transport.subscribeState((s) => { latest = s; });
    try {
      transport.connect();
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && latest.messages.length < 2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(latest.messages.length, 2);
      assert.equal(latest.messages[0]?.text, "Run checkout check");
      assert.equal(latest.messages[1]?.toolCalls?.[0]?.toolName, "run_skydive_case");
      assert.equal(latest.isRunning, true);
      assert.ok(seenUrls.length > 0 && seenUrls.every((u) => u === "/api/v1/sessions/sess-race?includeMedia=false"));
    } finally {
      transport.disconnect();
      for (const s of sockets) s.destroy();
      server.close();
    }
  });
});
