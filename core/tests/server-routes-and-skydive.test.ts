import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import {
  ControlEventSchema,
  CORE_ERROR_CODES,
  OSP_FEATURES,
  parseDeviceId,
  parsePluginId,
  type ControlEvent,
} from "@anyscreendive/protocol";
import sharp from "sharp";
import { findChromeOrEdgeBinary } from "../src/cli/chrome-app.ts";
import { resolveCorePaths } from "../src/config/paths.ts";
import { resolveSkydiveModelConfig } from "../src/config/settings.ts";
import { startCoreServer, type CoreServerHandle } from "../src/server/index.ts";
import { cropImageInWorker, parseSkillFrontmatter } from "@anyscreendive/core/services";
import { createInitialRunCard } from "../src/skydive/live-reducer.ts";
import { rewriteRunCardUrls } from "../src/skydive/run-card-loader.ts";
import { buildSkydiveCliArgs, buildSkydiveEnv } from "../src/skydive/runner.ts";
import { makeDriver, rawHttpGet } from "./test-helpers.ts";

let tmpDir = "";
let workbenchDir = "";
let handle: CoreServerHandle;

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-srv-routes-"));
  workbenchDir = path.join(tmpDir, "wb");
  const paths = resolveCorePaths({
    baseDirs: { data: path.join(tmpDir, "data"), config: path.join(tmpDir, "cfg"), cache: path.join(tmpDir, "cache") },
  });
  await mkdir(workbenchDir, { recursive: true });
  await writeFile(path.join(workbenchDir, "index.html"), "<!doctype html><title>wb</title>", "utf8");
  handle = await startCoreServer({
    port: 0,
    paths,
    loadPlugins: false,
    writeAppControl: false,
    acquireLock: false,
    staticDirs: { workbenchDir, runsDir: paths.runsDir, chatMediaDir: paths.chatMediaDir },
  });
});

after(async () => {
  await handle.stop();
  await rm(tmpDir, { recursive: true, force: true });
});

test("reports metadata & artifacts enforce containment and support HTTP 206 video range", async () => {
  const runId = "run-artifact-check";
  const runDir = path.join(handle.paths.runsDir, runId);
  const secretFile = path.join(tmpDir, "outside-secret.txt");
  await mkdir(path.join(runDir, "frames"), { recursive: true });
  await writeFile(secretFile, "top-secret", "utf8");
  await writeFile(path.join(runDir, "summary.json"), JSON.stringify({ outcome: "pass", passed_stages: 1 }), "utf8");
  await writeFile(path.join(runDir, "run-card.json"), JSON.stringify({ runId, status: "passed" }), "utf8");
  await writeFile(
    path.join(runDir, "events.jsonl"),
    '{"type":"run_plan","stages":[]}\n{"type":"run_summary","ok":true}\n{"truncated',
    "utf8",
  );
  await writeFile(path.join(runDir, "digest.txt"), "ok digest", "utf8");
  await writeFile(path.join(runDir, "frames", "final.png"), Buffer.from([137, 80, 78, 71]));
  await writeFile(path.join(runDir, "recording.mp4"), Buffer.from("0123456789abcdef"));
  let symlinkCreated = false;
  try {
    await symlink(secretFile, path.join(runDir, "escape.txt"), "file");
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }

  const metaResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(metaResp.status, 200);
  const meta = (await metaResp.json()) as {
    ok: boolean;
    hasVideo: boolean;
    videoUrl: string;
    events: unknown[];
    artifacts: string[];
    runCard: { status: string };
    digest: string;
  };
  assert.equal(meta.hasVideo, true);
  assert.equal(meta.videoUrl, `/api/v1/reports/${runId}/artifacts/recording.mp4`);
  assert.equal(meta.events.length, 2);
  assert.equal(meta.runCard.status, "passed");
  assert.equal(meta.digest, "ok digest");
  assert.ok(meta.artifacts.includes("frames/final.png"));
  assert.ok(!meta.artifacts.includes("escape.txt"));

  const rangeResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/recording.mp4`, {
    headers: { Authorization: `Bearer ${handle.token}`, Range: "bytes=2-7" },
  });
  assert.equal(rangeResp.status, 206);
  assert.equal(rangeResp.headers.get("content-range"), "bytes 2-7/16");
  assert.equal(await rangeResp.text(), "234567");

  const travResp = await rawHttpGet(handle.port, `/api/v1/reports/${runId}/artifacts/%2e%2e%2fsecret.txt`, {
    Authorization: `Bearer ${handle.token}`,
  });
  assert.ok(travResp.status === 403 || travResp.status === 404);

  if (symlinkCreated) {
    const symResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/escape.txt`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(symResp.status, 403);
  }
});

test("sessions list returns enriched metadata, compact enforces auth/status, skills includes description", async () => {
  const shotData = "data:image/jpeg;base64,QUJD";
  await writeFile(
    path.join(handle.paths.piSessionsDir, "sess-meta-1.ui.json"),
    JSON.stringify({
      schemaVersion: 2, sessionId: "sess-meta-1", deviceKey: "web-plug:dev-1", pluginId: "web-plug", deviceId: "dev-1", platform: "web", title: "Checkout Check",
      messages: [
        { role: "user", text: "Run check", createdAt: "2026-01-01T00:00:00Z" },
        {
          role: "assistantTurn", text: "Done", createdAt: "2026-01-01T00:00:05Z",
          runCard: { runId: "r-1", status: "passed", outcome: "pass", stages: [{ index: 1, mode: "s1", act: "Open page", execDone: true, stageStatus: "pass", frameRelativePath: "frames/ckpt_S01_settled.jpg", frameURLString: "frames/ckpt_S01_settled.jpg" }] },
          toolCalls: [{ id: "tc-1", toolName: "device_screenshot", argsSummary: "", status: "done", mediaUrl: shotData }],
          aguiSurfaces: [{ id: "s-1", kind: "screenshot_gallery", items: [{ label: "shot", imageUrl: shotData }] }],
        },
      ],
      lastOriginalUserPrompt: "Run check", modelId: "demo-model", thinkingLevel: "high", pendingQuestion: null, followUpQueue: [], contextWindowState: null, updatedAtMs: Date.now(),
    }),
  );

  const listResp = await fetch(`${handle.baseUrl}/api/v1/sessions?pluginId=web-plug&platform=web`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(listResp.status, 200);
  const listBody = (await listResp.json()) as {
    sessions: Array<{ sessionId: string; pluginId: string; deviceId: string; platform: string; title: string; messageCount: number; updatedAt: string; readOnly: boolean; lastOutcome: string }>;
  };
  assert.equal(listBody.sessions.length, 1);
  assert.equal(listBody.sessions[0]!.pluginId, "web-plug");
  assert.equal(listBody.sessions[0]!.platform, "web");
  assert.equal(listBody.sessions[0]!.lastOutcome, "pass");
  assert.equal(listBody.sessions[0]!.readOnly, false);
  assert.match(listBody.sessions[0]!.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  const fullSession = (await (
    await fetch(`${handle.baseUrl}/api/v1/sessions/sess-meta-1`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
  ).json()) as { session: { messages: Array<Record<string, unknown>> } };
  assert.match(JSON.stringify(fullSession.session.messages), /data:image\/jpeg;base64/);
  const normalizedCard = fullSession.session.messages[1]?.runCard as {
    isTerminal?: boolean;
    stages?: Array<{ frameURLString?: string }>;
  } | undefined;
  assert.equal(normalizedCard?.isTerminal, true);
  assert.equal(normalizedCard?.stages?.[0]?.frameURLString, "/api/v1/reports/r-1/artifacts/frames/ckpt_S01_settled.jpg");

  await writeFile(
    path.join(handle.paths.piSessionsDir, "sess-orphan-1.jsonl"),
    '{"type":"session","id":"sess-orphan-1"}\n',
    "utf8",
  );
  const pageResp = await fetch(`${handle.baseUrl}/api/v1/sessions?limit=1&offset=0`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(pageResp.status, 200);
  const pageBody = (await pageResp.json()) as {
    total: number;
    sessions: Array<{ sessionId: string; status: string; isRunning: boolean }>;
  };
  assert.equal(pageBody.total, 1);
  assert.equal(pageBody.sessions.length, 1);
  assert.equal(pageBody.sessions[0]?.sessionId, "sess-meta-1");
  assert.equal(pageBody.sessions[0]?.status, "idle");
  assert.equal(pageBody.sessions[0]?.isRunning, false);
  assert.equal(pageBody.sessions.some((s) => s.sessionId === "sess-orphan-1"), false);
  const lightSession = (await (
    await fetch(`${handle.baseUrl}/api/v1/sessions/sess-meta-1?includeMedia=false`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
  ).json()) as {
    session: {
      mediaOmitted: boolean;
      messages: Array<{
        toolCalls?: Array<{ mediaUrl?: string | null }>;
        aguiSurfaces?: Array<{ items?: Array<{ imageUrl?: string }> }>;
      }>;
    };
  };
  assert.equal(lightSession.session.mediaOmitted, true);
  assert.doesNotMatch(JSON.stringify(lightSession.session.messages), /data:image\/jpeg;base64/);
  assert.equal(lightSession.session.messages[1]?.toolCalls?.[0]?.mediaUrl, null);
  assert.equal(lightSession.session.messages[1]?.aguiSurfaces?.[0]?.items?.[0]?.imageUrl, "[omitted-inline-media]");

  const compactMissing = await fetch(`${handle.baseUrl}/api/v1/sessions/no-such/compact`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(compactMissing.status, 404);

  const skillDriver = makeDriver("skill-plug", []);
  skillDriver.getManifest = async () => ({
    ospVersion: "1",
    pluginId: parsePluginId("skill-plug"),
    name: "SkillPlug",
    version: "1.0.0",
    providerKind: "in-process",
    features: [],
    skills: [{ name: "demo-skill", markdown: "---\nname: demo-skill\ndescription: Inspect page layout cleanly\n---\nBody" }],
  });
  await handle.pluginRegistry.mountInProcessDriver(skillDriver);
  const skillResp = await fetch(`${handle.baseUrl}/api/v1/skills?pluginId=skill-plug`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(skillResp.status, 200);
  const skillBody = (await skillResp.json()) as {
    skills: Array<{ name: string; description: string; pluginId: string; source: string }>;
  };
  assert.equal(skillBody.skills[0]!.name, "demo-skill");
  assert.equal(skillBody.skills[0]!.description, "Inspect page layout cleanly");
  assert.equal(skillBody.skills[0]!.pluginId, "skill-plug");
  assert.equal(skillBody.skills[0]!.source, "plugin");

  const extSkillsDir = path.join(tmpDir, "ext-skills");
  await mkdir(path.join(extSkillsDir, "custom-audit"), { recursive: true });
  await writeFile(
    path.join(extSkillsDir, "custom-audit", "SKILL.md"),
    "---\nname: custom-audit\ndescription: Custom external check\n---\nInstructions",
  );
  const addDir = await fetch(`${handle.baseUrl}/api/v1/skills/import-dir`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dirPath: extSkillsDir }),
  });
  assert.equal(addDir.status, 200);
  const addBody = (await addDir.json()) as {
    importDirs: string[];
    installed: Array<{ name: string; enabled: boolean; source: string }>;
  };
  assert.equal(addBody.importDirs.length, 1);
  assert.ok(addBody.installed.some((s) => s.name === "custom-audit" && s.enabled === true && s.source === "local"));

  const toggleOff = await fetch(`${handle.baseUrl}/api/v1/skills/custom-audit`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(toggleOff.status, 200);
  const afterToggle = (await (
    await fetch(`${handle.baseUrl}/api/v1/skills`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).json()) as { installed: Array<{ name: string; enabled: boolean }> };
  assert.equal(afterToggle.installed.find((s) => s.name === "custom-audit")?.enabled, false);

  const delBuiltin = await fetch(`${handle.baseUrl}/api/v1/skills/demo-skill`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(delBuiltin.status, 405);

  const delDir = await fetch(`${handle.baseUrl}/api/v1/skills/import-dir`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dirPath: extSkillsDir }),
  });
  assert.equal(delDir.status, 200);
  const afterDel = (await delDir.json()) as { importDirs: string[]; installed: unknown[] };
  assert.equal(afterDel.importDirs.length, 0);
  assert.equal(afterDel.installed.length, 0);
});

test("DELETE non-deletable device preserves stream; ControlEvent, Pi task needs_input/stop, storage/logs, images, sharp worker & yaml work", async () => {
  const pid = parsePluginId("del-plug");
  const keepId = parseDeviceId("keep-1");
  const dropId = parseDeviceId("drop-1");
  let streamClosedCount = 0;
  let deletedIds: string[] = [];
  const driver = makeDriver("del-plug", [
    { id: keepId, name: "Keep", platform: "desktop", state: "available", deletable: false, capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 64, nativeHeight: 64 } },
    { id: dropId, name: "Drop", platform: "desktop", state: "available", deletable: true, capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 64, nativeHeight: 64 } },
  ]);
  driver.getManifest = async () => ({ ospVersion: "1", pluginId: pid, name: "del-plug", version: "1.0.0", providerKind: "in-process", features: [OSP_FEATURES.INSTANCE_CRUD] });
  driver.deleteDevice = async (id) => { deletedIds.push(id); };
  driver.openStream = async () => ({ close: async () => { streamClosedCount += 1; } });
  await handle.pluginRegistry.mountInProcessDriver(driver);

  const openWs = (p: string) => new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}${p}`, { headers: { Authorization: `Bearer ${handle.token}` } });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const ctrlWs = await openWs("/ws/control");
  const controlEvents: ControlEvent[] = [];
  ctrlWs.on("message", (d) => { controlEvents.push(ControlEventSchema.parse(JSON.parse(d.toString()))); });
  const keepStream = await openWs("/ws/stream/del-plug/keep-1");
  await new Promise((r) => setTimeout(r, 60));

  const denyDel = await fetch(`${handle.baseUrl}/api/v1/devices/del-plug/keep-1`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(denyDel.status, 405);
  assert.equal((await denyDel.json()).errorCode, CORE_ERROR_CODES.NOT_DELETABLE);
  assert.equal(streamClosedCount, 0);
  assert.equal(deletedIds.length, 0);
  assert.equal(keepStream.readyState, WebSocket.OPEN);
  assert.ok(handle.runtime.getActiveLeaseCount() >= 1);

  const mkCtrl = (sessionId: string, deviceId: typeof dropId) => handle.runtime.sessionRegistry.getOrCreate({
    sessionId, pluginId: pid, deviceId, platform: "desktop", cwd: tmpDir,
    sessionDir: handle.paths.piSessionsDir, mediaRoot: handle.paths.chatMediaDir,
    port: driver, toolDispatcher: handle.runtime.toolDispatcher,
    llmConfig: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false },
    interactionMode: "non_interactive",
    runSkydive: async () => { throw new Error("unused"); },
    getDefaultSkydiveConfig: () => ({ runsDir: handle.paths.runsDir, ospBaseUrl: handle.baseUrl, llm: { baseUrl: "http://127.0.0.1:9/v1", model: "demo", statefulKvCache: false } }),
  });
  const sessId = "sess-drop-1";
  const dropCtrl = mkCtrl(sessId, dropId);
  const okDel = await fetch(`${handle.baseUrl}/api/v1/devices/del-plug/drop-1`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(okDel.status, 200);
  assert.deepEqual(deletedIds, ["drop-1"]);
  assert.equal(dropCtrl.isOffline, true);

  const taskSessId = "sess-pi-task";
  const taskCtrl = mkCtrl(taskSessId, keepId);
  taskCtrl.askUserState.dispatch({
    type: "request",
    request: { requestId: "q-task", kind: "text", title: "Need key", prompt: "Enter value" },
    sessionId: taskSessId,
  });
  const taskResp = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pluginId: "del-plug", deviceId: "keep-1", sessionId: taskSessId, answer: "abc" }),
  });
  assert.equal(taskResp.status, 202);
  const taskJson = (await taskResp.json()) as { taskId: string; sessionId: string; task: { taskId: string; sessionId: string } };
  assert.equal(taskJson.taskId, taskJson.task.taskId);
  assert.equal(taskJson.sessionId, taskSessId);
  assert.equal(taskCtrl.pendingQuestion, null);

  const stopResp = await fetch(`${handle.baseUrl}/api/v1/tasks/stop`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: taskSessId }),
  });
  assert.equal(stopResp.status, 200);
  const stopBody = (await stopResp.json()) as { ok: boolean; abortedCount: number };
  assert.equal(stopBody.ok, true);
  assert.ok(stopBody.abortedCount >= 1);

  const collideResp = await fetch(`${handle.baseUrl}/api/v1/sessions/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      pluginId: "del-plug",
      deviceId: "keep-1",
      sessionId: "sess-img-collide",
      prompt: "should collide while active",
    }),
  });
  // Per-device turn exclusivity rejects concurrent cross-session sends with 409 DEVICE_BUSY if previous turn is still unwinding.
  if (taskCtrl.isTurnActive) {
    assert.equal(collideResp.status, 409);
  } else if (collideResp.status === 202) {
    await handle.runtime.sessionRegistry.remove("sess-img-collide");
  }
  await handle.runtime.sessionRegistry.remove(taskSessId);
  await new Promise((r) => setTimeout(r, 40));

  const tinyPng = await sharp({
    create: { width: 16, height: 12, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  const sendImg = await fetch(`${handle.baseUrl}/api/v1/sessions/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      pluginId: "del-plug",
      deviceId: "keep-1",
      sessionId: "sess-img-1",
      prompt: "inspect image",
      images: [{ data: `data:image/png;base64,${tinyPng.toString("base64")}`, mimeType: "image/png" }],
    }),
  });
  assert.equal(sendImg.status, 202);

  const patchResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ storage: { maxRuns: 42 } }),
  });
  assert.equal(patchResp.status, 200);
  assert.equal((await patchResp.json()).settings.storage.maxRuns, 42);

  const storageResp = await fetch(`${handle.baseUrl}/api/v1/storage`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(storageResp.status, 200);
  const storageBody = (await storageResp.json()) as { reportsCount: number; maxRuns: number; freeDiskBytes: number };
  assert.equal(storageBody.maxRuns, 42);
  assert.ok(storageBody.reportsCount >= 1);
  assert.ok(storageBody.freeDiskBytes > 0);

  const cleanupResp = await fetch(`${handle.baseUrl}/api/v1/storage/cleanup`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "reports" }),
  });
  assert.equal(cleanupResp.status, 200);
  assert.ok((await cleanupResp.json()).reclaimedBytes > 0);

  const logsResp = await fetch(`${handle.baseUrl}/api/v1/logs?limit=20`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(logsResp.status, 200);
  assert.ok(((await logsResp.json()).logs as unknown[]).length >= 1);

  const cropped = await cropImageInWorker({ inputBytes: tinyPng, crop: { x: 2, y: 2, w: 8, h: 6 }, outputFormat: "png" });
  assert.equal(cropped.ok, true);
  if (cropped.ok) {
    assert.equal(cropped.width, 8);
    assert.equal(cropped.height, 6);
    assert.equal(cropped.mimeType, "image/png");
  }

  const fm = parseSkillFrontmatter("---\nname: demo\ndescription: >\n  Multi-line\n  summary\nversion: '1.2.3'\n---\nBody");
  assert.deepEqual(fm, { name: "demo", description: "Multi-line summary", version: "1.2.3" });
  const fakeBin = path.join(tmpDir, "fake-chrome");
  await writeFile(fakeBin, "");
  assert.equal(findChromeOrEdgeBinary({ env: { ANYSCREENDIVE_BROWSER_BIN: fakeBin } }), fakeBin);

  await new Promise((r) => setTimeout(r, 120));
  keepStream.close();
  ctrlWs.close();
  await handle.runtime.sessionRegistry.remove(sessId);
  await handle.runtime.sessionRegistry.remove("sess-img-collide");
  await handle.runtime.sessionRegistry.remove("sess-img-1");

  assert.ok(controlEvents.some((e) => e.type === "devices_changed" && e.pluginId === "del-plug"));
  assert.ok(controlEvents.some((e) => e.type === "task_updated" && e.pluginId === "del-plug"));
});

test("SPA fallback guard, report pagination, logger tee, plugin schema/refresh/202, and Skydive env allowlist", async () => {
  const api404 = await fetch(`${handle.baseUrl}/api/v1/does-not-exist`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(api404.status, 404);
  assert.match(api404.headers.get("content-type") ?? "", /application\/json/);

  const asset401 = await fetch(`${handle.baseUrl}/assets/missing-chunk.js`);
  assert.equal(asset401.status, 401);
  const asset404 = await fetch(`${handle.baseUrl}/assets/missing-chunk.js`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(asset404.status, 404);

  const health = (await (await fetch(`${handle.baseUrl}/api/v1/health`)).json()) as { pluginsReady?: boolean };
  assert.equal(health.pluginsReady, true);

  const pgRunId = "run-paginate";
  const pgDir = path.join(handle.paths.runsDir, pgRunId);
  await mkdir(pgDir, { recursive: true });
  await writeFile(
    path.join(pgDir, "summary.json"),
    JSON.stringify({
      goal: "Verify Checkout",
      platform: "web",
      plugin_id: "chrome-cdp",
      device_id: "chrome-1",
      wall_sec: 12.5,
      started_at_ms: 1700000000000,
    }),
    "utf8",
  );
  await writeFile(path.join(pgDir, "events.jsonl"), '{"n":1}\n{"n":2}\n{"n":3}\n', "utf8");
  const reportsList = (await (
    await fetch(`${handle.baseUrl}/api/v1/reports`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).json()) as { reports: Array<Record<string, unknown>> };
  const pgMeta = reportsList.reports.find((r) => r.runId === pgRunId);
  assert.equal(pgMeta?.title, "Verify Checkout");
  assert.equal(pgMeta?.platform, "web");
  assert.equal(pgMeta?.pluginId, "chrome-cdp");
  assert.equal(pgMeta?.deviceId, "chrome-1");
  assert.equal(pgMeta?.wallSec, 12.5);
  assert.equal(pgMeta?.durationMs, 12500);
  assert.equal(pgMeta?.createdAtMs, 1700000000000);
  assert.ok(typeof pgMeta?.sizeBytes === "number" && pgMeta.sizeBytes > 0);

  const serialRunId = "run-serial-fallback";
  const serialDir = path.join(handle.paths.runsDir, serialRunId);
  await mkdir(serialDir, { recursive: true });
  await writeFile(
    path.join(serialDir, "summary.json"),
    JSON.stringify({ case_name: "adhoc", platform: "web", serial: "chrome-cdp:chrome-ddd9f658", wall_ms: 8444.4 }),
    "utf8",
  );
  const caseRunId = "run-case-name";
  const caseDir = path.join(handle.paths.runsDir, caseRunId);
  await mkdir(caseDir, { recursive: true });
  await writeFile(
    path.join(caseDir, "summary.json"),
    JSON.stringify({ case_name: "checkout_smoke", platform: "web", serial: "chrome-cdp:chrome-2" }),
    "utf8",
  );
  const fallbackList = (await (
    await fetch(`${handle.baseUrl}/api/v1/reports`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).json()) as { reports: Array<Record<string, unknown>> };
  const serialMeta = fallbackList.reports.find((r) => r.runId === serialRunId);
  assert.equal(serialMeta?.title, serialRunId);
  assert.equal(serialMeta?.pluginId, "chrome-cdp");
  assert.equal(serialMeta?.deviceId, "chrome-ddd9f658");
  assert.equal(serialMeta?.durationMs, 8444);
  const caseMeta = fallbackList.reports.find((r) => r.runId === caseRunId);
  assert.equal(caseMeta?.title, "checkout_smoke");
  assert.equal(caseMeta?.pluginId, "chrome-cdp");
  assert.equal(caseMeta?.deviceId, "chrome-2");
  const pgResp = await fetch(`${handle.baseUrl}/api/v1/reports/${pgRunId}?offset=1&limit=1`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(pgResp.status, 200);
  const pgBody = (await pgResp.json()) as { events: Array<{ n: number }>; eventsTotal: number; eventsOffset: number };
  assert.equal(pgBody.eventsTotal, 3);
  assert.equal(pgBody.eventsOffset, 1);
  assert.deepEqual(pgBody.events, [{ n: 2 }]);

  const provDriver = makeDriver("prov-plug", []);
  provDriver.getManifest = async () => ({
    ospVersion: "1",
    pluginId: parsePluginId("prov-plug"),
    name: "ProvPlug",
    version: "1.0.0",
    providerKind: "in-process",
    features: [OSP_FEATURES.INSTANCE_CRUD],
    instanceConfigSchema: { type: "object", properties: { label: { type: "string" } } },
  });
  provDriver.createDevice = async () => ({
    id: parseDeviceId("prov-1"),
    name: "Provisioning",
    platform: "desktop",
    state: "provisioning",
    capabilities: { platform: "desktop", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 64, nativeHeight: 64 },
  });
  await handle.pluginRegistry.mountInProcessDriver(provDriver);

  const schemaResp = await fetch(`${handle.baseUrl}/api/v1/plugins/prov-plug/instance-schema`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(schemaResp.status, 200);
  assert.equal((await schemaResp.json()).instanceConfigSchema.properties.label.type, "string");

  const noSchemaDriver = makeDriver("no-schema-plug", []);
  noSchemaDriver.getManifest = async () => ({
    ospVersion: "1",
    pluginId: parsePluginId("no-schema-plug"),
    name: "NoSchemaPlug",
    version: "1.0.0",
    providerKind: "in-process",
    features: [],
  });
  await handle.pluginRegistry.mountInProcessDriver(noSchemaDriver);
  const noSchemaResp = await fetch(`${handle.baseUrl}/api/v1/plugins/no-schema-plug/instance-schema`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(noSchemaResp.status, 200);
  assert.deepEqual(await noSchemaResp.json(), {
    ok: true,
    pluginId: "no-schema-plug",
    instanceConfigSchema: null,
  });
  const missingPlugSchema = await fetch(`${handle.baseUrl}/api/v1/plugins/does-not-exist/instance-schema`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(missingPlugSchema.status, 404);

  const refreshResp = await fetch(`${handle.baseUrl}/api/v1/plugins/prov-plug/refresh`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(refreshResp.status, 200);

  const provResp = await fetch(`${handle.baseUrl}/api/v1/devices/prov-plug`, {
    method: "POST",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label: "demo" }),
  });
  assert.equal(provResp.status, 202);
  assert.equal((await provResp.json()).device.state, "provisioning");

  handle.runtime.logger.warn("ring-probe-warning");
  const logsJson = (await (
    await fetch(`${handle.baseUrl}/api/v1/logs?limit=50`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
  ).json()) as { logs: Array<{ level: string; message: string }> };
  assert.ok(logsJson.logs.some((l) => l.level === "warning" && l.message.includes("ring-probe-warning")));

  const skyReq = {
    prompt: "long goal text",
    runsDir: tmpDir,
    skydiveDir: "/opt/custom-skydive",
    ospBaseUrl: "http://127.0.0.1:19627",
    pluginId: parsePluginId("prov-plug"),
    deviceId: parseDeviceId("prov-1"),
    platform: "web",
    llm: { baseUrl: "http://127.0.0.1:9/v1", model: "demo", apiKey: "sk-sky-test", headers: { "X-Custom": "abc" } },
    baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-host-leak", SECRET_UNRELATED_HOST_VAR: "nope", NO_PROXY: "::1" },
  };
  const cliArgs = buildSkydiveCliArgs(skyReq, "/tmp/goal.txt", "run-1");
  assert.ok(cliArgs.includes("--goal-file"));
  assert.ok(!cliArgs.includes("--goal"));
  const apiKeyEnvIdx = cliArgs.indexOf("--api-key-env");
  assert.ok(apiKeyEnvIdx >= 0);
  assert.equal(cliArgs[apiKeyEnvIdx + 1], "ANYSCREENDIVE_LLM_API_KEY");
  const skyEnv = buildSkydiveEnv(skyReq);
  assert.equal(skyEnv.SECRET_UNRELATED_HOST_VAR, undefined);
  assert.equal(skyEnv.OPENAI_API_KEY, undefined);
  assert.equal(skyEnv.ANYSCREENDIVE_LLM_API_KEY, "sk-sky-test");
  assert.equal(skyEnv.ANYSCREENDIVE_LLM_HEADERS_JSON, JSON.stringify({ "X-Custom": "abc" }));
  assert.ok(skyEnv.PYTHONPATH?.includes("/opt/custom-skydive"));
  assert.ok(skyEnv.NO_PROXY?.includes("[::1]"));

  const putKeyResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      llm: {
        default: {
          baseUrl: "http://127.0.0.1:19999/v1",
          model: "custom-local-model",
          apiKey: "sk-secret-keep-me",
          statefulKvCache: true,
        },
        skydive: { dialect: "deepseek" },
      },
    }),
  });
  assert.equal(putKeyResp.status, 200);
  const putRaw = await putKeyResp.text();
  assert.ok(!putRaw.includes("sk-secret-keep-me"));
  const putParsed = JSON.parse(putRaw) as { settings: { llm: { default: { hasApiKey: boolean }; hasApiKey: boolean } } };
  assert.equal(putParsed.settings.llm.default.hasApiKey, true);
  assert.equal(putParsed.settings.llm.hasApiKey, true);

  const blankPatchResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ llm: { default: { apiKey: "", model: "updated-model" } } }),
  });
  assert.equal(blankPatchResp.status, 200);
  assert.ok(!(await blankPatchResp.text()).includes("sk-secret-keep-me"));
  const storedAfter = await handle.runtime.settingsStore.load();
  assert.equal(storedAfter.llm.default.apiKey, "sk-secret-keep-me");
  assert.equal(storedAfter.llm.default.baseUrl, "http://127.0.0.1:19999/v1");
  assert.equal(storedAfter.llm.default.model, "updated-model");
  assert.equal(storedAfter.llm.default.statefulKvCache, true);
  const resolvedSkyAfter = resolveSkydiveModelConfig(storedAfter);
  assert.equal(resolvedSkyAfter.baseUrl, "http://127.0.0.1:19999/v1");
  assert.equal(resolvedSkyAfter.model, "updated-model");
  assert.equal(resolvedSkyAfter.apiKey, "sk-secret-keep-me");
  assert.equal(resolvedSkyAfter.statefulKvCache, true);
  assert.equal(resolvedSkyAfter.dialect, "deepseek");

  await writeFile(path.join(pgDir, "report.html"), "<html>ok</html>", "utf8");
  await writeFile(path.join(pgDir, "recording.mp4"), Buffer.alloc(1024, 1));
  const card = await rewriteRunCardUrls(
    createInitialRunCard({ runId: pgRunId, title: "Demo", runDirectoryPath: pgDir, startedAtMs: Date.now() }),
    pgDir,
    { buildRunFileUrl: (rid, rel) => `/api/v1/reports/${encodeURIComponent(rid)}/artifacts/${rel}` },
  );
  assert.equal(card.hasReportFile, true);
  assert.equal(card.reportURLString, `/api/v1/reports/${pgRunId}/artifacts/report.html`);
  assert.equal(card.videoURLString, `/api/v1/reports/${pgRunId}/artifacts/recording.mp4`);
});

test("security headers, strict report.html CSP nonce, PUT/origin secret clearing, and dynamic skillsDir guard", async () => {
  for (const method of ["GET", "HEAD"] as const) {
    const h = await fetch(`${handle.baseUrl}/api/v1/health`, { method });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("x-content-type-options"), "nosniff");
    assert.equal(h.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(h.headers.get("referrer-policy"), "no-referrer");
  }
  const unauth = await fetch(`${handle.baseUrl}/api/v1/settings`);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("x-content-type-options"), "nosniff");
  assert.equal(unauth.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.equal(unauth.headers.get("referrer-policy"), "no-referrer");

  const runId = "run-csp-check";
  const runDir = path.join(handle.paths.runsDir, runId);
  await mkdir(path.join(runDir, "sub"), { recursive: true });
  const validHtml =
    '<!doctype html><html><body><script id="data" type="application/json">{}</script>' +
    '<script>alert(1)</script><script data-asd-viewer="1">window.__OK__=1;</script></body></html>';
  await writeFile(path.join(runDir, "report.html"), validHtml, "utf8");
  await writeFile(path.join(runDir, "sub", "report.html"), validHtml, "utf8");

  for (const url of [
    `${handle.baseUrl}/runs/${runId}/report.html`,
    `${handle.baseUrl}/api/v1/reports/${runId}/artifacts/report.html`,
  ]) {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${handle.token}` } });
    assert.equal(resp.status, 200);
    const csp = resp.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce, `expected nonce CSP for ${url}: ${csp}`);
    assert.equal(resp.headers.get("content-disposition"), null);
    const body = await resp.text();
    assert.ok(body.includes(`<script nonce="${nonce}" data-asd-viewer="1">`));
    assert.ok(body.includes("<script>alert(1)</script>"));
    assert.ok(!body.includes(`<script nonce="${nonce}">alert(1)</script>`));
  }

  // Nested path must downgrade to sandbox + attachment download.
  const nestedResp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/sub/report.html`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(nestedResp.status, 200);
  assert.equal(nestedResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal(nestedResp.headers.get("content-disposition"), "attachment");

  // Duplicate data-asd-viewer="1" tag must downgrade to sandbox + attachment download.
  const dupRunId = "run-csp-dup";
  const dupDir = path.join(handle.paths.runsDir, dupRunId);
  await mkdir(dupDir, { recursive: true });
  await writeFile(
    path.join(dupDir, "report.html"),
    '<script data-asd-viewer="1">1</script><script data-asd-viewer="1">2</script>',
    "utf8",
  );
  const dupResp = await fetch(`${handle.baseUrl}/runs/${dupRunId}/report.html`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(dupResp.status, 200);
  assert.equal(dupResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal(dupResp.headers.get("content-disposition"), "attachment");

  // Missing data-asd-viewer="1" tag must downgrade to sandbox + attachment download.
  await writeFile(path.join(dupDir, "report.html"), "<script>alert(2)</script>", "utf8");
  const missingResp = await fetch(`${handle.baseUrl}/runs/${dupRunId}/report.html`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(missingResp.status, 200);
  assert.equal(missingResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
  assert.equal(missingResp.headers.get("content-disposition"), "attachment");

  // Inherited default.baseUrl origin change must clear pi apiKey/headers, and PUT omitting pi/skydive must clear both.
  const seedResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      llm: {
        default: { baseUrl: "http://127.0.0.1:19999/v1", model: "base-m", apiKey: "sk-base" },
        pi: { apiKey: "sk-pi-inherit", headers: { "X-Pi": "1" } },
        skydive: { dialect: "deepseek" },
      },
    }),
  });
  assert.equal(seedResp.status, 200);

  const shiftResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ llm: { pi: { baseUrl: "https://other.example.com/v1" } } }),
  });
  assert.equal(shiftResp.status, 200);
  const afterShift = await handle.runtime.settingsStore.load();
  assert.equal(afterShift.llm.pi?.apiKey, undefined);
  assert.equal(afterShift.llm.pi?.headers, undefined);

  const putClearResp = await fetch(`${handle.baseUrl}/api/v1/settings`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ llm: { default: { baseUrl: "http://127.0.0.1:19999/v1", model: "base-m" } } }),
  });
  assert.equal(putClearResp.status, 200);
  const afterPutClear = await handle.runtime.settingsStore.load();
  assert.equal(afterPutClear.llm.pi, undefined);
  assert.equal(afterPutClear.llm.skydive, undefined);

  // Dynamic loopback plugin registration rejects root/system and world-writable skillsDir.
  const { createServer } = await import("node:http");
  const { chmod } = await import("node:fs/promises");
  const stubServer = createServer((req, res) => {
    if (req.url === "/manifest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ospVersion: "1",
          pluginId: "dyn-sec-plug",
          name: "DynSec",
          version: "1.0.0",
          providerKind: "http-provider",
          features: [],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
  const stubAddr = stubServer.address();
  const stubPort = typeof stubAddr === "object" && stubAddr ? stubAddr.port : 0;
  try {
    const sysDirResp = await fetch(`${handle.baseUrl}/api/v1/plugins/register`, {
      method: "POST",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ospVersion: "1",
        id: "dyn-sec-plug",
        baseUrl: `http://127.0.0.1:${stubPort}`,
        skillsDir: "/tmp",
      }),
    });
    assert.equal(sysDirResp.status, 400);

    if (process.platform !== "win32") {
      const wwDir = path.join(tmpDir, "ww-skills");
      await mkdir(wwDir, { recursive: true });
      await chmod(wwDir, 0o777);
      const wwResp = await fetch(`${handle.baseUrl}/api/v1/plugins/register`, {
        method: "POST",
        headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          ospVersion: "1",
          id: "dyn-sec-plug",
          baseUrl: `http://127.0.0.1:${stubPort}`,
          skillsDir: wwDir,
        }),
      });
      assert.equal(wwResp.status, 400);
    }
  } finally {
    stubServer.close();
  }
});

test("static MIME types include .webmanifest, .avif, .log, .md and keep nosniff", async () => {
  const runId = "run-mime-check";
  const runDir = path.join(handle.paths.runsDir, runId);
  await mkdir(runDir, { recursive: true });
  const cases = [["app.webmanifest", '{"name":"demo"}', "application/manifest+json; charset=utf-8"], ["shot.avif", "avif", "image/avif"], ["trace.log", "line1\n", "text/plain; charset=utf-8"], ["notes.md", "# hi\n", "text/markdown; charset=utf-8"]] as const;
  for (const [name, content, expectedMime] of cases) {
    await writeFile(path.join(runDir, name), content, "utf8");
    const resp = await fetch(`${handle.baseUrl}/api/v1/reports/${runId}/artifacts/${name}`, { headers: { Authorization: `Bearer ${handle.token}` } });
    assert.equal(resp.status, 200, name);
    assert.equal(resp.headers.get("content-type"), expectedMime, name);
    assert.equal(resp.headers.get("x-content-type-options"), "nosniff", name);
  }
});

test("CoreRuntime.triggerHostResume coalesces concurrent wakes with 3s cooldown without dropping network_shift", async () => {
  const ctrlWs = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws/control`, { headers: { Authorization: `Bearer ${handle.token}` } });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
  const hostEvents: Array<{ type: string; reason?: string; jumpMs?: number }> = [];
  ctrlWs.on("message", (raw) => { const msg = JSON.parse(raw.toString()) as { type: string; reason?: string; jumpMs?: number }; if (msg.type === "host_wake_jump") hostEvents.push(msg); });
  try {
    await Promise.all([handle.runtime.triggerHostResume("wake", 9_100), handle.runtime.triggerHostResume("wake", 9_200)]);
    await handle.runtime.triggerHostResume("wake", 9_300);
    await handle.runtime.triggerHostResume("network_shift");
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(hostEvents.map((e) => e.reason), ["wake", "network_shift"]);
    assert.equal(hostEvents[0]?.jumpMs, 9_100);
  } finally { ctrlWs.close(); }
});

test("screenshot route forwards bounded maxEdge/quality through resilience and http adapter", async () => {
  const seenUrls: string[] = [];
  const stub = http.createServer((req, res) => {
    seenUrls.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/manifest") return void res.end(JSON.stringify({ ospVersion: "1", pluginId: "shot-plug", name: "Shot", version: "1.0.0", providerKind: "http-provider", features: [] }));
    if (req.url === "/devices") return void res.end(JSON.stringify({ devices: [] }));
    res.end(JSON.stringify({ ok: true, mimeType: "image/jpeg", width: 800, height: 600, timestampMs: 1, dataBase64: "AA==" }));
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const port = (stub.address() as { port: number }).port;
  const pluginId = parsePluginId("shot-plug");
  try {
    await handle.runtime.pluginRegistry.registerDynamicPlugin({ ospVersion: "1", id: pluginId, name: "Shot", baseUrl: `http://127.0.0.1:${port}` });
    const resp = await fetch(`${handle.baseUrl}/api/v1/devices/shot-plug/dev-1/screenshot?maxEdge=800&quality=70`, { headers: { Authorization: `Bearer ${handle.token}` } });
    assert.equal(resp.status, 200);
    assert.ok(seenUrls.includes("/devices/dev-1/screenshot?maxEdge=800&quality=70"), `got ${JSON.stringify(seenUrls)}`);
  } finally {
    await handle.runtime.pluginRegistry.unregisterPlugin(pluginId);
    stub.close();
  }
});

test("GET /api/v1/reports and /:runId strip host directory paths and keep resolved summary aligned", async () => {
  const rescueRunId = "run-detail-rescued";
  const rescueDir = path.join(handle.paths.runsDir, rescueRunId);
  const retryDir = path.join(rescueDir, "retries", "rt-pass-1");
  await mkdir(retryDir, { recursive: true });
  // Empty root recording.mp4 must not spoof hasVideo when rescued retry video is the real non-empty recording.
  await writeFile(path.join(rescueDir, "recording.mp4"), Buffer.alloc(0));
  await writeFile(path.join(rescueDir, "summary.json"), JSON.stringify({
    run_id: rescueRunId, outcome: "fail", status: "timeout", total_stages: 0, passed_stages: 0, stages: [],
  }), "utf8");
  await writeFile(path.join(rescueDir, "run-card.json"), JSON.stringify({
    runId: rescueRunId,
    status: "passed",
    runDirectoryPath: rescueDir,
    retryRunDirectoryPath: retryDir,
  }), "utf8");
  await writeFile(path.join(rescueDir, "pi-review.json"), JSON.stringify({
    verdict: "retry_passed", overall_passed: true,
    retries: [{ retry_run_id: "rt-pass-1", passed: true, retry_outcome: "pass", stage_indices: [1] }],
  }), "utf8");
  await writeFile(path.join(retryDir, "summary.json"), JSON.stringify({
    run_id: "rt-pass-1", outcome: "pass", total_stages: 1, passed_stages: 1,
    stages: [{ stage_index: 1, goal: "Complete rescued check", status: "pass", audit: { verdict: "pass", ok: true } }],
  }), "utf8");
  await writeFile(path.join(retryDir, "recording.mp4"), Buffer.from("retry-mp4-bytes"));

  const listRaw = await (
    await fetch(`${handle.baseUrl}/api/v1/reports`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).text();
  const listJson = JSON.parse(listRaw) as { reports: Array<Record<string, unknown>> };
  const listMatch = listJson.reports.find((r) => r.runId === rescueRunId);
  assert.ok(listMatch);
  assert.equal("runDir" in listMatch, false);
  const runsDirNeedle = JSON.stringify(handle.paths.runsDir).slice(1, -1);
  assert.equal(listRaw.includes('"runDir"'), false);
  assert.equal(listRaw.includes(runsDirNeedle), false);

  const detailResp = await fetch(`${handle.baseUrl}/api/v1/reports/${rescueRunId}`, {
    headers: { Authorization: `Bearer ${handle.token}` },
  });
  assert.equal(detailResp.status, 200);
  const detailRaw = await detailResp.text();
  const detail = JSON.parse(detailRaw) as {
    runCard: Record<string, unknown>;
    resolved: Record<string, unknown>;
    hasVideo: boolean;
    videoUrl: string | null;
  };
  assert.equal("runDir" in detail.resolved, false);
  assert.equal("runDirectoryPath" in detail.runCard, false);
  assert.equal("retryRunDirectoryPath" in detail.runCard, false);
  assert.equal(detail.runCard.status, "passed");
  assert.equal(detailRaw.includes('"runDir"'), false);
  assert.equal(detailRaw.includes('"runDirectoryPath"'), false);
  assert.equal(detailRaw.includes('"retryRunDirectoryPath"'), false);
  assert.equal(detailRaw.includes(runsDirNeedle), false);
  assert.deepEqual(detail.resolved, listMatch);
  assert.equal(detail.resolved.outcome, "pass");
  assert.equal(detail.resolved.status, "passed");
  assert.equal(detail.resolved.totalStages, 1);
  assert.equal(detail.resolved.stagesPassed, 1);
  assert.equal(detail.hasVideo, true);
  assert.equal(detail.videoUrl, `/api/v1/reports/${rescueRunId}/artifacts/retries/rt-pass-1/recording.mp4`);

  const customRunId = "run-detail-custom-video";
  const customDir = path.join(handle.paths.runsDir, customRunId);
  await mkdir(path.join(customDir, "media"), { recursive: true });
  await writeFile(path.join(customDir, "summary.json"), JSON.stringify({
    run_id: customRunId, outcome: "pass", total_stages: 1, passed_stages: 1, recording_path: "media/cap.mp4",
  }), "utf8");
  await writeFile(path.join(customDir, "media", "cap.mp4"), Buffer.from("custom-mp4-bytes"));
  const customRaw = await (
    await fetch(`${handle.baseUrl}/api/v1/reports/${customRunId}`, { headers: { Authorization: `Bearer ${handle.token}` } })
  ).text();
  const customDetail = JSON.parse(customRaw) as { resolved: Record<string, unknown>; hasVideo: boolean; videoUrl: string | null };
  assert.equal("runDir" in customDetail.resolved, false);
  assert.equal(customRaw.includes(runsDirNeedle), false);
  assert.equal(customDetail.hasVideo, true);
  assert.equal(customDetail.videoUrl, `/api/v1/reports/${customRunId}/artifacts/media/cap.mp4`);
});
