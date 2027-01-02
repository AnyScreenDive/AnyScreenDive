import crypto from "node:crypto";
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  applyAgUiEventToState,
  buildAskUserHttpPayload,
  CoreWSTransport,
  normalizePersistedMessage,
} from "../src/chat/lib/coreWsTransport.ts";
import { createWebShellCapabilities, dispatchToShell } from "../src/chat/lib/hostShell.ts";
import { buildProcessTimeline, formatProcessFailureSummary, isExploratoryTool } from "../src/chat/lib/processSummary.ts";
import { formatActionLabel } from "../src/chat/lib/runCardFormatters.ts";
import { safeChatUrl, safeImageUrl } from "../src/chat/lib/safeUrl.ts";
import { getPlatformStarterPrompts } from "../src/chat/lib/starterPrompts.ts";
import { resolveStepLabel } from "../src/chat/components/setupStepFormatters.ts";
import {
  describeProbeFallback,
  extractSafeFileName,
  extractToolImageUrl,
  formatHumanOspTool,
  formatUserReplyDisplay,
  isAskUserConfirmationPause,
  isNoisyRawToolOutput,
  isReadOnlyOspProbeTool,
  parseSingleLineJsonObject,
  stripHostFilesystemPaths,
  stripToolErrorMetadataPrefix,
} from "../src/chat/lib/toolSummaryFormatters.ts";
import { formatSessionTitle } from "../src/components/sessionHelpers.ts";
import { i18n, setAppLanguage } from "../src/i18n/index.ts";
import { INITIAL_STATE, type SwiftChatState } from "../src/chat/types.ts";

it("forwards direct and dispatched report, settings, and transcript actions once to the embedded host", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const messages: unknown[] = [];
  const fallbackCalls: unknown[] = [];
  const shell = createWebShellCapabilities({
    openReport: (report) => fallbackCalls.push(report),
    openSettings: () => fallbackCalls.push("settings"),
    exportTranscript: (markdown) => fallbackCalls.push(markdown),
  });
  const report = { runId: "run-1", url: "/runs/run-1/report.html", runDirectoryPath: "/tmp/run-1" };
  const host = { postMessage(message: unknown) { messages.push(message); } };
  const browserWindow: Pick<Window, "__ANYSCREENDIVE_HOST__"> = { __ANYSCREENDIVE_HOST__: host };
  Object.defineProperty(globalThis, "window", { configurable: true, value: browserWindow });
  try {
    shell.openReport(report);
    shell.openSettings();
    shell.exportTranscript("# Direct");
    dispatchToShell(shell, { type: "openReport", ...report });
    dispatchToShell(shell, { type: "openSettings" });
    dispatchToShell(shell, { type: "exportTranscript", markdown: "# Dispatched" });
    shell.openReport({ ...report, url: "file:///tmp/run-1/report.html" });
    assert.deepEqual(messages, [
      { type: "openReport", ...report },
      { type: "openSettings" },
      { type: "exportTranscript", markdown: "# Direct" },
      { type: "openReport", ...report },
      { type: "openSettings" },
      { type: "exportTranscript", markdown: "# Dispatched" },
    ]);
    assert.deepEqual(fallbackCalls, []);

    delete browserWindow.__ANYSCREENDIVE_HOST__;
    shell.openReport(report);
    shell.openSettings();
    shell.exportTranscript("# Browser");
    assert.deepEqual(fallbackCalls, [report, "settings", "# Browser"]);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

describe("chat transport AG-UI reducer and persistence", () => {
  it("handles CUSTOM agui.surface upsert/remove and surface alias", () => {
    const surface = { id: "surf-1", kind: "callout", tone: "info", title: "Note", body: "Hello" };
    let r = applyAgUiEventToState(INITIAL_STATE, null, { type: "RUN_STARTED" }, "t1", 1000);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "CUSTOM",
      name: "agui.surface",
      value: { mode: "upsert", surface },
    }, "t1", 1001);
    assert.equal(r.state.messages[0]?.aguiSurfaces?.length, 1);
    assert.equal(r.state.messages[0]?.aguiSurfaces?.[0]?.id, "surf-1");

    // Alias `surface` updates in place.
    const updated = { ...surface, body: "Updated" };
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "CUSTOM",
      name: "surface",
      value: { mode: "upsert", surface: updated },
    }, "t1", 1002);
    assert.equal(r.state.messages[0]?.aguiSurfaces?.length, 1);
    const first = r.state.messages[0]?.aguiSurfaces?.[0];
    assert.equal(first?.kind === "callout" && first.body, "Updated");

    // `mode: "remove"` clears the surface by ID.
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "CUSTOM",
      name: "agui.surface",
      value: { mode: "remove", surface: { id: "surf-1" } },
    }, "t1", 1003);
    assert.equal(r.state.messages[0]?.aguiSurfaces?.length, 0);
  });

  it("updates matching tool call on CUSTOM tool_call_progress and attaches runCard on TOOL_CALL_RESULT", () => {
    let r = applyAgUiEventToState(INITIAL_STATE, null, {
      type: "TOOL_CALL_START",
      toolCallId: "tc-run-1",
      toolCallName: "run_skydive_case",
      argsSummary: "Verify button",
    }, "t2", 2000);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "CUSTOM",
      name: "tool_call_progress",
      value: {
        toolCallId: "tc-run-1",
        text: "Stage 2/3 running",
        stageIndex: 2,
        stageTotal: 3,
        phase: "executing",
        liveTailLines: ["click Activate", "wait settle"],
      },
    }, "t2", 2001);
    const tcProgress = r.state.messages[0]?.toolCalls?.[0];
    assert.equal(tcProgress?.progressText, "Stage 2/3 running");
    assert.equal(tcProgress?.stageIndex, 2);
    assert.equal(tcProgress?.stageTotal, 3);
    assert.equal(tcProgress?.phase, "executing");
    assert.deepEqual(tcProgress?.liveTailLines, ["click Activate", "wait settle"]);

    const runCard = { runId: "run-42", status: "passed", isTerminal: true, stagesPassed: 3, totalStages: 3, stages: [], ticks: [] };
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "TOOL_CALL_RESULT",
      toolCallId: "tc-run-1",
      content: "Passed 3/3",
      ok: true,
      elapsedMs: 4200,
      runCard,
    }, "t2", 2002);
    const tcDone = r.state.messages[0]?.toolCalls?.[0];
    assert.equal(tcDone?.status, "done");
    assert.equal(tcDone?.runCard?.runId, "run-42");
    assert.equal(r.state.messages[0]?.runCard?.runId, "run-42");
  });

  it("handles CUSTOM ask_user and ask_user_dismiss events", () => {
    const req = { requestId: "ask-1", title: "Confirm", prompt: "Continue?", kind: "text" as const };
    let r = applyAgUiEventToState(INITIAL_STATE, null, {
      type: "CUSTOM",
      name: "ask_user",
      value: { request: req, sessionId: "sess-1" },
    }, "t3", 3000);
    assert.equal(r.state.pendingQuestion?.requestId, "ask-1");
    assert.equal(r.runStatus, "needs_input");

    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "CUSTOM",
      name: "ask_user_dismiss",
      value: { requestId: "ask-1", cancelled: false },
    }, "t3", 3001);
    assert.equal(r.state.pendingQuestion, null);
  });

  it("preserves aguiSurfaces, toolCalls, and runCard in normalizePersistedMessage", () => {
    const surface = { id: "s1", kind: "callout", tone: "success", title: "OK", body: "Done" };
    const runCard = { runId: "r1", status: "passed", stages: [], ticks: [] };
    const msg = normalizePersistedMessage({
      id: "m1",
      role: "assistantTurn",
      createdAtMs: 1234,
      text: "Completed",
      aguiSurfaces: [surface],
      runCard,
      toolCalls: [{ id: "tc-1", toolName: "run_skydive_case", argsSummary: "s", status: "done", stageIndex: 1, stageTotal: 2, runCard }],
    }, 0);
    assert.deepEqual(msg.aguiSurfaces, [surface]);
    assert.equal(msg.runCard?.runId, "r1");
    assert.equal(msg.toolCalls?.[0]?.runCard?.runId, "r1");
    assert.equal(msg.toolCalls?.[0]?.stageIndex, 1);
  });

  it("normalizes replay RunCards and preserves caseCheckRejected fields in normalizePersistedMessage", () => {
    const runCard = {
      runId: "run-replay",
      title: "Replay",
      status: "failed",
      stagesPassed: 0,
      totalStages: 1,
      runDirectoryPath: "/tmp/run-replay",
      hasReportFile: true,
      posterURLString: "frames/ckpt_S01_settled.jpg",
      stages: [{ index: 1, mode: "s1", act: "Check", execDone: true, frameURLString: "frames/ckpt_S01_settled.jpg" }],
      ticks: [],
    };
    const msg = normalizePersistedMessage({
      id: "m-run",
      role: "assistantTurn",
      text: "",
      runCard,
      toolCalls: [{ id: "tc-run", toolName: "run_skydive_case", argsSummary: "s", status: "done", runCard }],
    }, 0);
    assert.equal(msg.runCard?.isTerminal, true);
    assert.equal(msg.runCard?.statusLabel, "Failed");
    assert.equal(msg.runCard?.posterURLString, "/api/v1/reports/run-replay/artifacts/frames/ckpt_S01_settled.jpg");
    assert.equal(msg.runCard?.stages[0]?.frameURLString, "/api/v1/reports/run-replay/artifacts/frames/ckpt_S01_settled.jpg");
    assert.equal(msg.toolCalls?.[0]?.runCard?.isTerminal, true);

    const rejected = normalizePersistedMessage({
      id: "m-rej",
      role: "caseCheckRejected",
      text: "Case check failed",
      checkTitle: "Missing assertion",
      checkIssues: ["No verification point", "Unclear target"],
      checkSuggestion: "Add an assertion",
      originalPrompt: "Run the flow",
    }, 1);
    assert.equal(rejected.role, "caseCheckRejected");
    assert.equal(rejected.checkTitle, "Missing assertion");
    assert.deepEqual(rejected.checkIssues, ["No verification point", "Unclear target"]);
    assert.equal(rejected.checkSuggestion, "Add an assertion");
    assert.equal(rejected.originalPrompt, "Run the flow");
  });

  it("maps submitAskUser action cleanly to HTTP payload and localizes starter prompts", () => {
    assert.deepEqual(buildAskUserHttpPayload({
      type: "submitAskUser",
      requestId: "q1",
      status: "submitted",
      text: "yes",
    }), { requestId: "q1", answer: "yes" });
    assert.deepEqual(buildAskUserHttpPayload({
      type: "submitAskUser",
      requestId: "q2",
      status: "skipped",
    }), { requestId: "q2", cancelled: true });
    assert.deepEqual(buildAskUserHttpPayload({
      type: "submitAskUser",
      requestId: "q3",
      status: "submitted",
      fieldValues: { user: "demo" },
    }), { requestId: "q3", answers: { user: "demo" } });
    assert.deepEqual(buildAskUserHttpPayload({
      type: "submitAskUser",
      requestId: "q4",
      status: "submitted",
      selectedIds: ["opt-a", "opt-b"],
    }), { requestId: "q4", selectedIds: ["opt-a", "opt-b"] });
    assert.deepEqual(buildAskUserHttpPayload({
      type: "submitAskUser",
      requestId: "q5",
      status: "submitted",
      selectedIds: ["opt-a"],
    }), { requestId: "q5", answer: "opt-a", selectedIds: ["opt-a"] });

    const enWeb = getPlatformStarterPrompts("web", (en) => en);
    const zhWeb = getPlatformStarterPrompts("web", (_en, zh) => zh);
    assert.equal(enWeb.length, 4);
    assert.equal(zhWeb.length, 4);
    assert.equal(enWeb[0]?.title, "Open & Diagnose Page");
    assert.equal(zhWeb[0]?.title, "打开并诊断页面");
    const enDesktop = getPlatformStarterPrompts("desktop", (en) => en);
    const zhDesktop = getPlatformStarterPrompts("desktop", (_en, zh) => zh);
    assert.equal(enDesktop.length, 4);
    assert.equal(zhDesktop[0]?.title, "检查桌面状态");
  });

  it("inserts paragraph break after tool call across thinking and captures RUN_FINISHED metrics and cluster wallMs", () => {
    let r = applyAgUiEventToState(INITIAL_STATE, null, { type: "RUN_STARTED" }, "t4", 1000);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TEXT_MESSAGE_CONTENT", delta: "Checking now." }, "t4", 1100);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_START", toolCallId: "tc-a", toolCallName: "read", argsSummary: "a" }, "t4", 1200);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_RESULT", toolCallId: "tc-a", ok: true, elapsedMs: 13 }, "t4", 1213);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_START", toolCallId: "tc-b", toolCallName: "read", argsSummary: "b" }, "t4", 5000);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_RESULT", toolCallId: "tc-b", ok: true, elapsedMs: 12 }, "t4", 5400);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "THINKING_CONTENT", delta: "Done checking." }, "t4", 5500);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TEXT_MESSAGE_CONTENT", delta: "## Verdict: PASS" }, "t4", 5600);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, {
      type: "RUN_FINISHED",
      durationMs: 4600,
      usage: { input: 100, output: 20, cached: 50 },
    }, "t4", 5650);

    const msg = r.state.messages[0]!;
    assert.equal(msg.toolCalls?.[0]?.precedingText, "Checking now.");
    assert.equal(msg.text, "## Verdict: PASS");
    assert.equal(msg.needsParagraphBreak, false);
    assert.equal(msg.turnDurationMs, 4600);
    assert.deepEqual(msg.tokenUsage, { input: 100, output: 20, cached: 50 });

    const tl = buildProcessTimeline(msg.toolCalls ?? []);
    assert.equal(tl.entries.length, 1);
    assert.equal(tl.entries[0]?.kind, "cluster");
    if (tl.entries[0]?.kind === "cluster") {
      assert.equal(tl.entries[0].cluster.wallMs, 4200);
      assert.equal(tl.entries[0].cluster.totalMs, 4200);
    }
  });

  it("keeps PiReviewCard data when duplicate tool calls share a runId", () => {
    const baseCard = {
      runId: "run-dup",
      title: "Duplicate run",
      runDirectoryPath: "/tmp/run-dup",
      status: "failed",
      outcome: "fail",
      isTerminal: true,
      stagesPassed: 0,
      totalStages: 1,
      stages: [],
      ticks: [],
      hasReportFile: false,
      hasVideo: false,
    };
    const piReview = {
      verdict: "retry_failed",
      overallPassed: false,
      outcome: "fail",
      summary: "retry failed",
      stages: [],
      retries: [],
    };
    const toolCalls = [
      { id: "tc-0", toolName: "run_skydive_case", argsSummary: "first", status: "done", runCard: { ...baseCard, piReview: null } },
      { id: "tc-2", toolName: "run_skydive_case", argsSummary: "second", status: "done", runCard: { ...baseCard, piReview } },
    ];
    const tl = buildProcessTimeline(toolCalls as never);
    const singles = tl.entries.filter((entry) => entry.kind === "single");
    assert.equal(singles.length, 1);
    const single = singles[0];
    assert.equal(single?.kind === "single" ? single.item.runCard?.piReview?.verdict : null, "retry_failed");
  });

  it("allows raster base64 data URLs only in safeImageUrl and blocks svg/html/data links", () => {
    const pngData = "data:image/png;base64,iVBORw0KGgo=";
    const webpData = "data:image/webp;base64,UklGRh4=";
    const svgData = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const htmlData = "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=";

    assert.equal(safeImageUrl(pngData), pngData);
    assert.equal(safeImageUrl(webpData), webpData);
    assert.equal(safeImageUrl("/runs/demo/frame.png"), "/runs/demo/frame.png");
    assert.equal(safeImageUrl("https://example.org/shot.jpg"), "https://example.org/shot.jpg");
    assert.equal(safeImageUrl(svgData), null);
    assert.equal(safeImageUrl(htmlData), null);
    assert.equal(safeImageUrl("javascript:alert(1)"), null);

    assert.equal(safeChatUrl(pngData), null);
    assert.equal(safeChatUrl(svgData), null);
    assert.equal(safeChatUrl("/api/v1/reports/r1/artifacts/report.html"), "/api/v1/reports/r1/artifacts/report.html");
  });

  it("posts submitAskUser to HTTP route and forwards model/thinkingLevel on send (loopback)", async () => {
    const received: Array<{ method?: string; url?: string; body: Record<string, unknown> }> = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      received.push({ method: req.method, url: req.url, body });
      res.writeHead(req.url === "/api/v1/sessions/send" ? 202 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessionId: "sess-loop-1" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: "sess-loop-1",
      baseUrl,
      autoReconnect: false,
    });
    const seenStates: SwiftChatState[] = [];
    transport.subscribeState((s) => seenStates.push(s));
    try {
      transport.dispatch({ type: "setPiModel", model: "qwen4-test" });
      transport.dispatch({ type: "setPiThinkingLevel", level: "high" });
      transport.dispatch({ type: "send", text: "Check page" });
      transport.dispatch({
        type: "submitAskUser",
        requestId: "req-loop-1",
        status: "submitted",
        text: "Proceed",
      });
      transport.dispatch({ type: "compactContext" });

      const deadline = Date.now() + 2_000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const sendReq = received.find((r) => r.url === "/api/v1/sessions/send");
      const askReq = received.find((r) => r.url === "/api/v1/sessions/sess-loop-1/ask-user");
      const compactReq = received.find((r) => r.url === "/api/v1/sessions/sess-loop-1/compact");
      assert.ok(sendReq);
      assert.equal(sendReq.method, "POST");
      assert.equal(sendReq.body.model, "qwen4-test");
      assert.equal(sendReq.body.thinkingLevel, "high");
      assert.ok(askReq);
      assert.equal(askReq.method, "POST");
      assert.deepEqual(askReq.body, { requestId: "req-loop-1", answer: "Proceed" });
      assert.ok(compactReq);
      assert.equal(compactReq.method, "POST");
      assert.ok(seenStates.length > 0);
    } finally {
      transport.disconnect();
      server.close();
    }
  });

  it("reconciles running session snapshot on WebSocket reconnect when run finishes offline (loopback)", async () => {
    const sendWsText = (socket: import("node:stream").Duplex, text: string) => {
      const payload = Buffer.from(text, "utf8");
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    let serverRunning = true;
    let wsConnCount = 0;
    const requestedSessionUrls: string[] = [];
    const sockets = new Set<import("node:stream").Duplex>();
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/api/v1/sessions/sess-recon-1")) {
        requestedSessionUrls.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          session: {
            sessionId: "sess-recon-1",
            isRunning: serverRunning,
            messages: serverRunning
              ? [{ id: "m1", role: "user", text: "Check status" }]
              : [
                  { id: "m1", role: "user", text: "Check status" },
                  { id: "m2", role: "assistant", text: "Completed while WS was offline!" },
                ],
          },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessions: [] }));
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
      wsConnCount += 1;
      if (wsConnCount === 1) {
        sendWsText(socket, JSON.stringify({ type: "RUN_STARTED", sessionId: "sess-recon-1" }));
        setTimeout(() => {
          serverRunning = false;
          socket.destroy();
        }, 100);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: "sess-recon-1",
      baseUrl: `http://127.0.0.1:${port}`,
      autoReconnect: true,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 100,
    });
    const states: SwiftChatState[] = [];
    transport.subscribeState((s) => states.push(s));
    try {
      transport.connect();
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const cur = states.at(-1);
        if (wsConnCount >= 2 && cur && !cur.isRunning && cur.messages.at(-1)?.text === "Completed while WS was offline!") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(wsConnCount >= 2, `Expected reconnect, got ${wsConnCount}`);
      assert.ok(requestedSessionUrls.length > 0 && requestedSessionUrls.every((u) => u === "/api/v1/sessions/sess-recon-1?includeMedia=false"));
      assert.ok(states.some((s) => s.isRunning), "Expected running state before disconnect");
      assert.equal(states.at(-1)?.isRunning, false);
      assert.equal(states.at(-1)?.messages.at(-1)?.text, "Completed while WS was offline!");
    } finally {
      transport.disconnect();
      for (const s of sockets) s.destroy();
      server.close();
    }
  });

  it("sends exactly one ready frame on initial open after early dispatch and resends on reconnect (loopback)", async () => {
    const decodeClientTextFrames = (buf: Buffer): { messages: string[]; rest: Buffer } => {
      const messages: string[] = [];
      let offset = 0;
      while (offset + 2 <= buf.length) {
        const opcode = buf[offset]! & 0x0f;
        const masked = (buf[offset + 1]! & 0x80) !== 0;
        let len = buf[offset + 1]! & 0x7f;
        let headerLen = 2;
        if (len === 126) {
          if (offset + 4 > buf.length) break;
          len = buf.readUInt16BE(offset + 2);
          headerLen = 4;
        } else if (len === 127) {
          if (offset + 10 > buf.length) break;
          len = Number(buf.readBigUInt64BE(offset + 2));
          headerLen = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (offset + headerLen + maskLen + len > buf.length) break;
        const maskStart = offset + headerLen;
        const dataStart = maskStart + maskLen;
        const payload = Buffer.from(buf.subarray(dataStart, dataStart + len));
        if (masked) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= buf[maskStart + (i & 3)]!;
        }
        if (opcode === 1) messages.push(payload.toString("utf8"));
        offset = dataStart + len;
      }
      return { messages, rest: buf.subarray(offset) };
    };

    const messagesByConn: string[][] = [];
    const sockets = new Set<import("node:stream").Duplex>();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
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
      const bucket: string[] = [];
      const connIdx = messagesByConn.push(bucket);
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        const decoded = decodeClientTextFrames(pending);
        pending = decoded.rest;
        bucket.push(...decoded.messages);
      });
      socket.on("close", () => sockets.delete(socket));
      if (connIdx === 1) {
        setTimeout(() => socket.destroy(), 120);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    let shellReadyCalls = 0;
    const transport = new CoreWSTransport({
      serial: "chrome-cdp/dev-1",
      pluginId: "chrome-cdp",
      deviceId: "dev-1",
      sessionId: "sess-ready-1",
      baseUrl: `http://127.0.0.1:${port}`,
      shell: createWebShellCapabilities({ ready: () => { shellReadyCalls += 1; } }),
      autoReconnect: true,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 100,
    });
    try {
      transport.connect();
      // Dispatch immediately while WebSocket is still CONNECTING (readyState === 0).
      transport.dispatch({ type: "ready" });
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && (messagesByConn.length < 2 || (messagesByConn[1]?.length ?? 0) < 1)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(shellReadyCalls, 1);
      assert.deepEqual(messagesByConn[0], ['{"type":"ready"}']);
      assert.deepEqual(messagesByConn[1], ['{"type":"ready"}']);

      // Explicit ready while OPEN should still transmit immediately.
      assert.equal(transport.isConnected, true);
      transport.dispatch({ type: "ready" });
      const openDeadline = Date.now() + 1_000;
      while (Date.now() < openDeadline && (messagesByConn[1]?.length ?? 0) < 2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepEqual(messagesByConn[1], ['{"type":"ready"}', '{"type":"ready"}']);
    } finally {
      transport.disconnect();
      for (const s of sockets) s.destroy();
      server.close();
    }
  });

  it("formats clean session titles, human tool labels, ask_user pauses, cross-turn run dedup, and JSON summaries", async () => {
    assert.equal(
      formatSessionTitle("https://example.org/orders?tab=all\nCheck payout ledger balance. Extra details here.", "sess-1", "New"),
      "Check payout ledger balance.",
    );
    assert.equal(
      formatSessionTitle("Verify multi-word truncation boundary never slices inside finalwordtoken", "sess-2", "New"),
      "Verify multi-word truncation boundary never…",
    );
    assert.equal(formatSessionTitle("https://example.org/dashboard", "sess-3", "New"), "example.org/dashboard");

    // W2-02: Cross-turn runId never clones a duplicate RunCard onto Turn 2.
    const card = { runId: "run-cross", status: "passed", isTerminal: true, stagesPassed: 1, totalStages: 1, stages: [], ticks: [] };
    let r = applyAgUiEventToState(INITIAL_STATE, null, { type: "TOOL_CALL_START", toolCallId: "tc-1", toolCallName: "run_skydive_case" }, "turn-1", 100);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_RESULT", toolCallId: "tc-1", ok: true, runCard: card }, "turn-1", 200);
    r = applyAgUiEventToState(r.state, null, { type: "RUN_FINISHED" }, "turn-1", 210);
    r = applyAgUiEventToState(r.state, null, { type: "TOOL_CALL_START", toolCallId: "tc-2", toolCallName: "record_run_review" }, "turn-2", 300);
    r = applyAgUiEventToState(r.state, r.activeAssistantMsgId, { type: "TOOL_CALL_RESULT", toolCallId: "tc-2", ok: true, runCard: card }, "turn-2", 400);
    assert.equal(r.state.messages[0]?.runCard?.runId, "run-cross");
    assert.equal(r.state.messages[1]?.runCard, undefined);
    assert.equal(r.state.messages[1]?.toolCalls?.[0]?.runCard, undefined);
    const suppressedTl = buildProcessTimeline(
      [{ id: "tc-dup", toolName: "record_run_review", argsSummary: "review", status: "done", runCard: card }] as never,
      { suppressedRunIds: new Set(["run-cross"]) },
    );
    assert.equal(suppressedTl.entries[0]?.kind, "cluster");

    // W2-03: ask_user NEEDS_INPUT exit=3 is a confirmation pause, not an error.
    let askState = applyAgUiEventToState(INITIAL_STATE, null, { type: "TOOL_CALL_START", toolCallId: "tc-ask", toolCallName: "ask_user" }, "t-ask", 10);
    askState = applyAgUiEventToState(askState.state, askState.activeAssistantMsgId, {
      type: "TOOL_CALL_RESULT",
      toolCallId: "tc-ask",
      ok: false,
      content: "NEEDS_INPUT: waiting for caller via --session-id and --answer",
      details: { ok: false, status: "needs_input", exitCode: 3 },
    }, "t-ask", 20);
    const askTc = askState.state.messages[0]?.toolCalls?.[0]!;
    assert.equal(askTc.status, "done");
    assert.equal(askTc.phase, "needs_input");
    assert.equal(isAskUserConfirmationPause(askTc), true);
    assert.equal(formatProcessFailureSummary({ items: [{ ...askTc, status: "error" }] }), null);

    try {
      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(formatUserReplyDisplay("User answered: yes"), "用户回复：是");
      assert.equal(formatUserReplyDisplay("User answered: no"), "用户回复：否");
      assert.deepEqual(
        formatHumanOspTool("osp_chrome_cdp_locate_elements", "limit, text", JSON.stringify({ text: "Entity Selector", limit: 5 })),
        { label: '定位元素 "Entity Selector"', summary: "" },
      );
      assert.deepEqual(formatHumanOspTool("device_control", "input", "{}"), { label: "点击 / 输入文本", summary: "" });
      assert.deepEqual(formatHumanOspTool("osp_chrome_cdp_get_page_text", "", "{}"), { label: "读取页面文本", summary: "" });
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }

    assert.equal(stripHostFilesystemPaths("Saved [image/jpeg] /opt/runner/shots/frame_01.jpg"), "Saved frame_01.jpg");
    assert.equal(extractToolImageUrl({ outputPreview: "Image: /chat-media/abc123.jpg" }), "/chat-media/abc123.jpg");
    assert.equal(extractToolImageUrl({ outputPreview: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }), null);
    assert.deepEqual(parseSingleLineJsonObject('{"verdict":"pass","count":2}'), { verdict: "pass", count: 2 });
    assert.equal(parseSingleLineJsonObject("Plain summary text"), null);
  });

  it("treats read-only OSP probes as calm fallbacks and localizes multi-app/Android primitives", async () => {
    assert.equal(isReadOnlyOspProbeTool("osp_usb_android_get_clipboard"), true);
    assert.equal(isReadOnlyOspProbeTool("osp_usb_android_list_installed_apps"), true);
    assert.equal(isReadOnlyOspProbeTool("osp_usb_android_adb_shell_info"), true);
    assert.equal(isReadOnlyOspProbeTool("osp_chrome_cdp_page_diagnostics"), true);
    assert.equal(isReadOnlyOspProbeTool("osp_usb_android_set_clipboard"), false);
    assert.equal(isExploratoryTool("osp_usb_android_get_clipboard"), true);

    const clipMiss = {
      id: "tc-clip",
      toolName: "osp_usb_android_get_clipboard",
      argsSummary: "{}",
      status: "error" as const,
      outputPreview: "[errorCode=CLIPBOARD_UNAVAILABLE outcomeUnknown=false] Clipboard unavailable. hint: inspect screen text instead.",
    };
    const capMiss = {
      id: "tc-cap",
      toolName: "osp_chrome_cdp_page_diagnostics",
      argsSummary: "{}",
      status: "error" as const,
      outputPreview: "[errorCode=CAPABILITY_UNSUPPORTED outcomeUnknown=false] Not supported on target.",
    };
    const unknownOutcome = {
      ...clipMiss,
      outputPreview: "[errorCode=CLIPBOARD_UNAVAILABLE outcomeUnknown=true] Timeout.",
    };

    try {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      assert.equal(describeProbeFallback(clipMiss)?.label, "Clipboard empty, falling back to screen");
      assert.equal(describeProbeFallback(capMiss)?.label, "Capability unsupported, using screen flow");
      assert.equal(describeProbeFallback(unknownOutcome), null);
      assert.equal(stripToolErrorMetadataPrefix("[errorCode=CLIPBOARD_UNAVAILABLE outcomeUnknown=false] hint: inspect screen"), "inspect screen");
      assert.equal(isNoisyRawToolOutput("mCurrentFocus=Window{a1b2 u0 com.example/.Main}"), true);
      assert.equal(isNoisyRawToolOutput("ActivityRecord{9c1 u0 com.example/.Main}"), true);
      assert.equal(isNoisyRawToolOutput('{"package":"com.example"}'), true);
      assert.equal(isNoisyRawToolOutput("ok"), false);

      assert.equal(formatHumanOspTool("osp_usb_android_get_foreground_app", "", "{}")?.label, "Check foreground app");
      assert.equal(formatHumanOspTool("osp_usb_android_get_clipboard", "", "{}")?.label, "Read clipboard");
      assert.equal(formatHumanOspTool("osp_usb_android_set_clipboard", "", "{}")?.label, "Write clipboard");
      assert.equal(formatHumanOspTool("osp_usb_android_open_app", "", "{}")?.label, "Open app");
      assert.equal(formatHumanOspTool("osp_usb_android_stop_app", "", "{}")?.label, "Close app");
      assert.equal(formatHumanOspTool("osp_usb_android_list_installed_apps", "", "{}")?.label, "List installed apps");
      assert.equal(formatHumanOspTool("osp_usb_android_adb_shell_info", "", "{}")?.label, "Read device info");
      assert.equal(formatActionLabel("app_tool", "app_tool get_foreground_app"), "Check foreground app");
      assert.equal(formatActionLabel("app_tool", "app_tool custom_unknown_tool"), "Using app tool");

      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      assert.equal(describeProbeFallback(clipMiss)?.label, "剪贴板暂无同步内容，已回退视觉读取");
      assert.equal(describeProbeFallback(capMiss)?.label, "该能力暂不支持，已回退视觉操作");
      assert.equal(formatHumanOspTool("osp_usb_android_get_foreground_app", "", "{}")?.label, "检查前台应用");
      assert.equal(formatHumanOspTool("osp_usb_android_get_clipboard", "", "{}")?.label, "读取剪贴板");
      assert.equal(formatHumanOspTool("osp_usb_android_set_clipboard", "", "{}")?.label, "写入剪贴板");
      assert.equal(formatHumanOspTool("osp_usb_android_open_app", "", "{}")?.label, "打开应用");
      assert.equal(formatHumanOspTool("osp_usb_android_stop_app", "", "{}")?.label, "关闭应用");
      assert.equal(formatHumanOspTool("osp_usb_android_list_installed_apps", "", "{}")?.label, "查询已装应用");
      assert.equal(formatHumanOspTool("osp_usb_android_adb_shell_info", "", "{}")?.label, "读取设备信息");
      assert.equal(formatActionLabel("app_tool", "app_tool get_foreground_app"), "检查前台应用");
      assert.equal(formatActionLabel("app_tool", "app_tool custom_unknown_tool"), "调用应用工具");
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }

    const tl = buildProcessTimeline([clipMiss, capMiss], { isFailedTurn: true });
    assert.equal(tl.entries.length, 1);
    assert.equal(tl.entries[0]?.kind, "cluster");
    if (tl.entries[0]?.kind === "cluster") {
      assert.equal(tl.entries[0].cluster.hasError, false);
      assert.equal(tl.entries[0].cluster.errorCount, 0);
    }
    assert.equal(formatProcessFailureSummary({ items: [clipMiss, capMiss] }), null);
  });

  it("localizes install_app and all remaining plugin OSP tools across formatters, RunCard, and setup steps", async () => {
    assert.equal(isReadOnlyOspProbeTool("osp_chrome_cdp_http_count"), true);
    assert.equal(isReadOnlyOspProbeTool("http_count"), true);
    assert.equal(isReadOnlyOspProbeTool("page_diagnostics"), true);
    assert.equal(isReadOnlyOspProbeTool("osp_chrome_cdp_clear_network_log"), false);
    assert.equal(isReadOnlyOspProbeTool("osp_usb_android_install_app"), false);
    assert.equal(isReadOnlyOspProbeTool("osp_vnc_remote_desktop_send_shortcut"), false);

    assert.equal(extractSafeFileName("/opt/builds/demo-app.apk"), "demo-app.apk");
    assert.equal(extractSafeFileName("/tmp/demo.apk"), "demo.apk");
    assert.equal(extractSafeFileName("C:\\uploads\\invoice.pdf"), "invoice.pdf");

    const cases: ReadonlyArray<{
      readonly tool: string;
      readonly bare: string;
      readonly argsJson: string;
      readonly enLabel: string;
      readonly zhLabel: string;
      readonly enSummary: string;
      readonly zhSummary: string;
      readonly enSetupRun: string;
      readonly zhSetupRun: string;
      readonly enSetupDone: string;
      readonly zhSetupDone: string;
    }> = [
      {
        tool: "osp_usb_android_install_app",
        bare: "install_app",
        argsJson: JSON.stringify({ apkPath: "/opt/builds/demo-app.apk" }),
        enLabel: "Install app",
        zhLabel: "安装应用",
        enSummary: "demo-app.apk",
        zhSummary: "demo-app.apk",
        enSetupRun: "Installing app",
        zhSetupRun: "安装应用中",
        enSetupDone: "App installed",
        zhSetupDone: "已安装应用",
      },
      {
        tool: "osp_chrome_cdp_http_count",
        bare: "http_count",
        argsJson: JSON.stringify({ method: "get", urlPattern: "/api/v1/orders", status: 200 }),
        enLabel: "Count HTTP requests",
        zhLabel: "统计 HTTP 请求",
        enSummary: "GET /api/v1/orders 200",
        zhSummary: "GET /api/v1/orders 200",
        enSetupRun: "Counting HTTP requests",
        zhSetupRun: "统计 HTTP 请求中",
        enSetupDone: "HTTP requests checked",
        zhSetupDone: "已校验 HTTP 请求",
      },
      {
        tool: "osp_chrome_cdp_clear_network_log",
        bare: "clear_network_log",
        argsJson: "{}",
        enLabel: "Clear network log",
        zhLabel: "清空网络日志",
        enSummary: "",
        zhSummary: "",
        enSetupRun: "Clearing network log",
        zhSetupRun: "清空网络日志中",
        enSetupDone: "Network log cleared",
        zhSetupDone: "已清空网络日志",
      },
      {
        tool: "osp_chrome_cdp_seed_storage",
        bare: "seed_storage",
        argsJson: JSON.stringify({ origins: [{ origin: "https://demo.example.com", localStorage: [{ name: "token", value: "secret-val" }] }] }),
        enLabel: "Seed web storage",
        zhLabel: "预置浏览器存储",
        enSummary: "https://demo.example.com",
        zhSummary: "https://demo.example.com",
        enSetupRun: "Seeding web storage",
        zhSetupRun: "预置浏览器存储中",
        enSetupDone: "Web storage seeded",
        zhSetupDone: "已预置浏览器存储",
      },
      {
        tool: "osp_chrome_cdp_set_headers",
        bare: "set_headers",
        argsJson: JSON.stringify({ headers: { Authorization: "Bearer super-secret", "X-Test": "1" } }),
        enLabel: "Set request headers",
        zhLabel: "设置请求头",
        enSummary: "2 headers",
        zhSummary: "2 项请求头",
        enSetupRun: "Setting request headers",
        zhSetupRun: "注入请求头中",
        enSetupDone: "Headers configured",
        zhSetupDone: "已注入请求头",
      },
      {
        tool: "osp_chrome_cdp_set_file_input",
        bare: "set_file_input",
        argsJson: JSON.stringify({ selector: "input[type=file]", files: ["/var/uploads/report.csv", "/var/uploads/notes.txt"] }),
        enLabel: "Upload file",
        zhLabel: "上传文件",
        enSummary: "report.csv (+1)",
        zhSummary: "report.csv (+1)",
        enSetupRun: "Uploading file",
        zhSetupRun: "上传文件中",
        enSetupDone: "File attached",
        zhSetupDone: "已上传文件",
      },
      {
        tool: "osp_chrome_cdp_page_diagnostics",
        bare: "page_diagnostics",
        argsJson: "{}",
        enLabel: "Check page diagnostics",
        zhLabel: "诊断页面环境",
        enSummary: "",
        zhSummary: "",
        enSetupRun: "Checking page",
        zhSetupRun: "诊断页面环境",
        enSetupDone: "Page ready",
        zhSetupDone: "页面环境就绪",
      },
      {
        tool: "osp_vnc_remote_desktop_clipboard_paste",
        bare: "clipboard_paste",
        argsJson: JSON.stringify({ text: "hello world" }),
        enLabel: "Paste clipboard text",
        zhLabel: "粘贴剪贴板文本",
        enSummary: '"hello world"',
        zhSummary: '"hello world"',
        enSetupRun: "Pasting clipboard text",
        zhSetupRun: "粘贴剪贴板文本中",
        enSetupDone: "Clipboard pasted",
        zhSetupDone: "已粘贴剪贴板文本",
      },
      {
        tool: "osp_vnc_remote_desktop_send_shortcut",
        bare: "send_shortcut",
        argsJson: JSON.stringify({ shortcut: "Ctrl+Shift+T" }),
        enLabel: "Send shortcut",
        zhLabel: "发送快捷键",
        enSummary: "Ctrl+Shift+T",
        zhSummary: "Ctrl+Shift+T",
        enSetupRun: "Sending shortcut",
        zhSetupRun: "发送快捷键中",
        enSetupDone: "Shortcut sent",
        zhSetupDone: "已发送快捷键",
      },
      {
        tool: "osp_vnc_remote_desktop_reconnect",
        bare: "reconnect",
        argsJson: "{}",
        enLabel: "Reconnect device",
        zhLabel: "重连设备",
        enSummary: "",
        zhSummary: "",
        enSetupRun: "Reconnecting device",
        zhSetupRun: "重连设备中",
        enSetupDone: "Device reconnected",
        zhSetupDone: "已重连设备",
      },
      {
        tool: "osp_chrome_cdp_history_back",
        bare: "history_back",
        argsJson: "{}",
        enLabel: "Go back",
        zhLabel: "返回上一页",
        enSummary: "",
        zhSummary: "",
        enSetupRun: "Going back",
        zhSetupRun: "返回上一页中",
        enSetupDone: "Went back",
        zhSetupDone: "已返回上一页",
      },
      {
        tool: "osp_chrome_cdp_history_forward",
        bare: "history_forward",
        argsJson: "{}",
        enLabel: "Go forward",
        zhLabel: "前进下一页",
        enSummary: "",
        zhSummary: "",
        enSetupRun: "Going forward",
        zhSetupRun: "前进下一页中",
        enSetupDone: "Went forward",
        zhSetupDone: "已前进下一页",
      },
      {
        tool: "osp_chrome_cdp_resize_viewport",
        bare: "resize_viewport",
        argsJson: JSON.stringify({ width: 1280, height: 720 }),
        enLabel: "Resize viewport",
        zhLabel: "调整视口尺寸",
        enSummary: "1280×720",
        zhSummary: "1280×720",
        enSetupRun: "Resizing viewport",
        zhSetupRun: "调整视口尺寸中",
        enSetupDone: "Viewport resized",
        zhSetupDone: "已调整视口尺寸",
      },
    ];

    try {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
      for (const tc of cases) {
        assert.deepEqual(formatHumanOspTool(tc.tool, "", tc.argsJson), { label: tc.enLabel, summary: tc.enSummary });
        assert.deepEqual(formatHumanOspTool(tc.bare, "", tc.argsJson), { label: tc.enLabel, summary: tc.enSummary });
        assert.equal(formatActionLabel("app_tool", `app_tool ${tc.bare}`), tc.enLabel);
        assert.equal(formatActionLabel("app_tool", `app_tool ${tc.tool}`), tc.enLabel);
        assert.equal(formatActionLabel(tc.bare, tc.bare), tc.enLabel);
        assert.equal(resolveStepLabel({ id: "s1", tool: tc.tool, label: "", status: "running" }), tc.enSetupRun);
        assert.equal(resolveStepLabel({ id: "s1", tool: tc.bare, label: "", status: "done" }), tc.enSetupDone);
      }

      setAppLanguage("zh-CN");
      await i18n.changeLanguage("zh-CN");
      for (const tc of cases) {
        assert.deepEqual(formatHumanOspTool(tc.tool, "", tc.argsJson), { label: tc.zhLabel, summary: tc.zhSummary });
        assert.deepEqual(formatHumanOspTool(tc.bare, "", tc.argsJson), { label: tc.zhLabel, summary: tc.zhSummary });
        assert.equal(formatActionLabel("app_tool", `app_tool ${tc.bare}`), tc.zhLabel);
        assert.equal(formatActionLabel("app_tool", `app_tool ${tc.tool}`), tc.zhLabel);
        assert.equal(formatActionLabel(tc.bare, tc.bare), tc.zhLabel);
        assert.equal(resolveStepLabel({ id: "s1", tool: tc.tool, label: "", status: "running" }), tc.zhSetupRun);
        assert.equal(resolveStepLabel({ id: "s1", tool: tc.bare, label: "", status: "done" }), tc.zhSetupDone);
      }
    } finally {
      setAppLanguage("en");
      await i18n.changeLanguage("en");
    }
  });
});
