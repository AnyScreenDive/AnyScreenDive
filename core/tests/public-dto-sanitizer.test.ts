import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { resolveCorePaths } from "../src/config/paths.ts";
import { classifySessionDeviceKind } from "../src/server/device-target-guard.ts";
import { startCoreServer } from "../src/server/index.ts";
import { sanitizePublicDto } from "../src/server/public-dto-sanitizer.ts";
import { toTaskSnapshot, type ManagedTaskRecord } from "../src/server/routes-chat-tasks.ts";
import { makeDriver, rawHttpGet } from "./test-helpers.ts";

test("sanitizePublicDto strips nested host paths without mutating input and preserves safe URLs", () => {
  const input = {
    runCard: {
      runId: "r-1", runDir: "/tmp/runs/r-1", runDirectoryPath: "/Users/dev/runs/r-1",
      retryRunDirectoryPath: "/Users/dev/runs/r-1/retries/rt-1", reportPath: "/Users/dev/runs/r-1/report.html",
      videoPath: "C:\\Users\\dev\\runs\\r-1\\recording.mp4", reportURLString: "/api/v1/reports/r-1/artifacts/report.html",
      stages: [{
        index: 1, frameRelativePath: "frames/s1.jpg", framePaths: ["/tmp/abs.jpg", "frames/s1.jpg"],
        keyPoints: [{ framePath: "/tmp/kp.jpg", frameURLString: "/api/v1/reports/r-1/artifacts/frames/kp.jpg" }],
      }],
      activeRetry: { retryRunId: "rt-1", runDirectoryPath: "/tmp/rt-1", videoPath: "/tmp/rt-1/rec.mp4" },
      segments: [
        { segmentRunId: "seg-1", runDir: "/tmp/seg-1", videoPath: "segments/seg-1/recording.mp4" },
        { segmentRunId: "seg-2", videoPath: "/tmp/seg-2/recording.mp4" },
      ],
      piReview: {
        retries: [{ retryRunId: "rt-1", videoPath: "file:///tmp/rt-1/rec.mp4", videoURLString: "/api/v1/reports/r-1/artifacts/retries/rt-1/rec.mp4" }],
        stages: [{
          stageIndex: 1, retryVideoPath: "/Users/dev/rt-1/rec.mp4",
          evidenceFrames: [
            "/tmp/e1.jpg", "frames/e2.jpg",
            { framePath: "/tmp/e3.jpg", frameURLString: "/api/v1/reports/r-1/artifacts/frames/e3.jpg", label: "S1" },
            { framePath: "frames/e4.jpg", label: "S2" },
          ],
        }],
      },
    },
    summary: { run_dir: "/tmp/r-1", recording_path: "/var/data/r-1/rec.mp4", meta: { frames_dir: "/tmp/r-1/frames" } },
  };
  const before = JSON.stringify(input);
  const out = sanitizePublicDto(input);
  assert.equal(JSON.stringify(input), before);
  const raw = JSON.stringify(out);
  for (const needle of ["/tmp/", "/Users/dev", "C:\\\\Users", "/var/data", "file://", '"runDir"', '"runDirectoryPath"', '"retryRunDirectoryPath"', '"frames_dir"']) {
    assert.equal(raw.includes(needle), false, `unexpected leak: ${needle}`);
  }
  assert.equal(out.runCard.reportURLString, "/api/v1/reports/r-1/artifacts/report.html");
  assert.equal(out.runCard.stages[0]?.frameRelativePath, "frames/s1.jpg");
  assert.deepEqual(out.runCard.stages[0]?.framePaths, ["frames/s1.jpg"]);
  assert.equal(out.runCard.segments[0]?.videoPath, "segments/seg-1/recording.mp4");
  assert.equal("videoPath" in out.runCard.segments[1]!, false);
  assert.deepEqual(out.runCard.piReview.stages[0]?.evidenceFrames, [
    "frames/e2.jpg",
    { frameURLString: "/api/v1/reports/r-1/artifacts/frames/e3.jpg", label: "S1" },
    { framePath: "frames/e4.jpg", label: "S2" },
  ]);
});

test("toTaskSnapshot sanitizes host paths to safe artifact URLs without mutating record", () => {
  const rec: ManagedTaskRecord = {
    taskId: "t-1", pluginId: parsePluginId("demo-plug"), deviceId: parseDeviceId("dev-1"), sessionId: "s-1",
    prompt: "p", interactionMode: "non_interactive", startedAt: "2026-01-01T00:00:00Z", abortController: new AbortController(),
    status: "completed", outcome: "pass", hasWriteAction: false, pendingQuestion: null, assistantText: null,
    error: null, errorCode: null, runId: "run-7", runIds: ["run-7"], isTerminal: true,
    reportPath: "/Users/dev/runs/run-7/report.html", videoPath: "/Users/dev/runs/run-7/retries/rt-1/recording.mp4",
  };
  const snap = toTaskSnapshot(rec);
  assert.equal(snap.reportPath, "/api/v1/reports/run-7/artifacts/report.html");
  assert.equal(snap.videoPath, "/api/v1/reports/run-7/artifacts/retries/rt-1/recording.mp4");
  assert.equal(rec.reportPath, "/Users/dev/runs/run-7/report.html");
  assert.equal(toTaskSnapshot({ ...rec, runId: null, runIds: [], reportPath: "/report.html", videoPath: null }).reportPath, null);
});

test("classifySessionDeviceKind prioritizes platform before plugin-ID heuristics", () => {
  const cases: ReadonlyArray<readonly [string | undefined, string | undefined, string]> = [
    ["android", "chrome-cdp", "mobile"], ["ios", "custom-plug", "mobile"], ["web", "usb-android", "browser"],
    ["desktop", "custom-plug", "desktop"], ["macos", "opaque-plug", "desktop"], ["unknown", "chrome-cdp", "browser"],
    [undefined, "custom-playwright", "browser"], [undefined, "vnc-remote-desktop", "desktop"],
    [undefined, "usb-android", "mobile"], [undefined, "cloud-ios-pool", "mobile"], [undefined, "opaque-plug", "unknown"],
  ];
  for (const [platform, pluginId, expected] of cases) assert.equal(classifySessionDeviceKind(platform, pluginId), expected);
});

test("HTTP/WS session sanitization, loopback-only plain-HTTP profile push, and generic DevTools lookup", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-san-routes-"));
  const paths = resolveCorePaths({ baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") } });
  const cdpStub = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("[]"); });
  await new Promise<void>((resolve) => cdpStub.listen(0, "127.0.0.1", resolve));
  const cdpPort = (cdpStub.address() as AddressInfo).port;
  const handle = await startCoreServer({
    port: 0, paths, loadPlugins: false, writeAppControl: false, acquireLock: false, extraAllowedHosts: ["remote.example.test"],
  });
  try {
    const driver = makeDriver("custom-browser", [{
      id: parseDeviceId("dev-1"), name: "Browser", platform: "web", state: "available",
      capabilities: { platform: "web", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 800, nativeHeight: 600 },
    }], 0);
    driver.getLoopbackDebugEndpoint = () => ({ cdpPort, activeTargetId: null, isScreencasting: false });
    await handle.pluginRegistry.mountInProcessDriver(driver);
    const dtRes = await fetch(`${handle.baseUrl}/devtools/chrome/dev-1/json/list`, { headers: { Authorization: `Bearer ${handle.token}` } });
    assert.equal(dtRes.status, 200);
    assert.deepEqual(await dtRes.json(), []);

    for (const scriptPath of ["/profiles/push.sh", "/profiles/push.ps1"]) {
      assert.equal((await fetch(`${handle.baseUrl}${scriptPath}`)).status, 200);
      assert.equal((await rawHttpGet(handle.port, scriptPath, { Host: `localhost:${handle.port}` })).status, 200);
      const remotePlain = await rawHttpGet(handle.port, scriptPath, { Host: `remote.example.test:${handle.port}` });
      assert.equal(remotePlain.status, 403);
      assert.equal(JSON.parse(remotePlain.body).errorCode, "HTTPS_REQUIRED");
    }

    await writeFile(path.join(paths.piSessionsDir, "sess-san.ui.json"), JSON.stringify({
      schemaVersion: 2, sessionId: "sess-san", deviceKey: "custom-browser:dev-1", pluginId: "custom-browser",
      deviceId: "dev-1", platform: "web", title: "Sanitize", lastOriginalUserPrompt: "go", modelId: "m",
      thinkingLevel: null, pendingQuestion: null, followUpQueue: [], contextWindowState: null, updatedAtMs: Date.now(),
      messages: [{ role: "assistantTurn", text: "ok", createdAt: "2026-01-01T00:00:00Z", runCard: { runId: "r-9", status: "passed", stagesPassed: 1, totalStages: 1, hasReportFile: true, runDirectoryPath: "/tmp/secret-dir", activeRetry: { retryRunId: "rt-9", status: "passed", runDirectoryPath: "/tmp/rt-secret" }, stages: [], ticks: [] } }],
    }), "utf8");
    const sessRaw = await (await fetch(`${handle.baseUrl}/api/v1/sessions/sess-san`, { headers: { Authorization: `Bearer ${handle.token}` } })).text();
    assert.equal(sessRaw.includes("/tmp/secret-dir") || sessRaw.includes("/tmp/rt-secret"), false);

    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/chat/sess-san`, { headers: { Authorization: `Bearer ${handle.token}` } });
    await once(ws, "open");
    const frames: string[] = [];
    ws.on("message", (d) => frames.push(d.toString()));
    ws.send(JSON.stringify({ type: "ready" }));
    await fetch(`${handle.baseUrl}/api/v1/sessions/send`, {
      method: "POST", headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pluginId: "custom-browser", deviceId: "dev-1", sessionId: "sess-san", prompt: "hi" }),
    });
    const liveCard = { runId: "r-live", runDirectoryPath: "/tmp/live-secret", activeRetry: { retryRunId: "rt-l", runDirectoryPath: "/tmp/rt-live" } };
    handle.runtime.sessionRegistry.get("sess-san")?.emit("event", { type: "agui", event: { type: "TOOL_CALL_RESULT", runCard: liveCard } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(liveCard.runDirectoryPath, "/tmp/live-secret");
    assert.ok(frames.some((f) => f.includes('"type":"snapshot"') && !f.includes("/tmp/secret-dir")));
    assert.ok(frames.some((f) => f.includes('"r-live"') && !f.includes("/tmp/live-secret") && !f.includes("/tmp/rt-live")));
    ws.close();
  } finally {
    await handle.stop();
    await new Promise<void>((resolve) => cdpStub.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
