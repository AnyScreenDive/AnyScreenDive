import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { toJsonSchema } from "@anyscreendive/protocol";
import {
  AskUserParamsSchema,
  DeviceControlParamsSchema,
  RenderUiParamsSchema,
  RunSkydiveCaseParamsSchema,
  normalizeToolParametersSchema,
} from "../src/pi/host-tools.ts";
import {
  applyAgUiSurfaceUpdate,
  createPersistedMessage,
  readUiProjection,
  writeUiProjectionAtomic,
} from "../src/pi/session-persistence.ts";
import { normalizePromptImages } from "../src/pi/pure-context-images.ts";
import { TurnEventAccumulator } from "../src/pi/session-events.ts";
import {
  classifyToolCategory,
  executeRenderUiParams,
  normalizeSurface,
  normalizeTokenUsage,
  synthesizeSurfacesForToolOutcome,
} from "../src/pi/pure-agui.ts";

test("classifyToolCategory and normalizeTokenUsage handle standard inputs", () => {
  assert.equal(classifyToolCategory("read"), "file");
  assert.equal(classifyToolCategory("run_skydive_case"), "automation");
  assert.equal(classifyToolCategory("ask_user"), "ui");
  assert.equal(classifyToolCategory("osp_chrome_navigate"), "device");
  assert.equal(classifyToolCategory("bash"), "shell");

  assert.deepEqual(
    normalizeTokenUsage({ prompt_tokens: 100.4, completion_tokens: 20.6, cache_read_input_tokens: 50 }),
    { input: 100, output: 21, cached: 50 },
  );
  assert.equal(normalizeTokenUsage(null), null);
});

test("normalizeSurface validates allowed kinds and executeRenderUiParams blocks reserved kinds", () => {
  const kv = normalizeSurface({
    kind: "key_value_table",
    rows: [{ key: "status", value: "ok", tone: "success" }],
  });
  assert.equal(kv.ok, true);

  const callout = normalizeSurface({ kind: "callout", tone: "warning", body: "Low disk" });
  assert.equal(callout.ok, true);
  if (callout.ok && callout.surface.kind === "callout") {
    assert.equal(callout.surface.title, "Warning");
  }

  const emitted: string[] = [];
  const blocked = executeRenderUiParams(
    { surface: { kind: "assertion_matrix", items: [{ label: "a", passed: true }] } },
    { emitSurface: (s) => emitted.push(s.id) },
  );
  assert.equal(blocked.details.ok, false);
  assert.deepEqual(blocked.details.blockedKinds, ["assertion_matrix"]);
  assert.equal(emitted.length, 0);

  const skipped = executeRenderUiParams(
    { surface: { kind: "metric_grid", items: [{ label: "m", value: "1" }] } },
    { emitSurface: (s) => emitted.push(s.id), hasActiveRunCard: () => true },
  );
  assert.equal(skipped.details.ok, true);
  assert.deepEqual(skipped.details.skippedRedundant, ["metric_grid"]);
});

test("synthesizeSurfacesForToolOutcome accumulates screenshot gallery up to 12", () => {
  let gallery: NonNullable<Parameters<typeof synthesizeSurfacesForToolOutcome>[0]>["existingGalleryItems"] = [];
  for (let i = 0; i < 14; i++) {
    const res = synthesizeSurfacesForToolOutcome({
      toolName: "device_screenshot",
      ok: true,
      result: {
        content: [{ type: "image", mimeType: "image/png", data: `data-${i}` }],
        details: { width: 800, height: 600 },
      },
      existingGalleryItems: gallery,
      timestampLabel: "12:00:00",
    });
    gallery = res.nextGalleryItems;
    assert.ok(res.surfaces.length === 1);
  }
  assert.equal(gallery.length, 12);
});

test("normalizeToolParametersSchema passes through JSON Schema objects and Zod host tool schemas", () => {
  const full = normalizeToolParametersSchema({
    type: "object",
    properties: {
      text: { type: "string" },
      paste: { type: "boolean", default: true },
      tags: { type: "array" },
    },
    required: ["text"],
  });
  assert.equal(full.type, "object");
  assert.deepEqual(full.required, ["text"]);
  const fullProps = full.properties as Record<string, Record<string, unknown>>;
  assert.equal(fullProps.text?.type, "string");
  assert.deepEqual(fullProps.paste, { type: "boolean", default: true });
  assert.deepEqual(fullProps.tags, { type: "array", items: { type: "object" } });

  const flat = normalizeToolParametersSchema({
    nested: { type: "string", enum: ["a", "b"] },
    rules: { type: "array" },
  });
  assert.equal(flat.type, "object");
  assert.deepEqual((flat.properties as Record<string, unknown>).nested, { type: "string", enum: ["a", "b"] });
  assert.deepEqual((flat.properties as Record<string, unknown>).rules, { type: "array", items: { type: "object" } });

  const runSchema = toJsonSchema(RunSkydiveCaseParamsSchema);
  assert.equal(runSchema.type, "object");
  assert.deepEqual(runSchema.required, ["prompt"]);

  const ctrlSchema = toJsonSchema(DeviceControlParamsSchema);
  assert.equal(ctrlSchema.type, "object");
  assert.deepEqual(ctrlSchema.required, ["action"]);
  const ctrlEvents = (ctrlSchema.properties as Record<string, Record<string, unknown>>).events;
  assert.equal(ctrlEvents?.type, "array");
  assert.ok(ctrlEvents?.items);

  const askSchema = toJsonSchema(AskUserParamsSchema);
  assert.equal(askSchema.type, "object");
  assert.deepEqual(askSchema.required, ["title", "prompt", "kind"]);

  const renderSchema = toJsonSchema(RenderUiParamsSchema);
  assert.equal(renderSchema.type, "object");
});

test("ui projection round-trips aguiSurfaces upsert/remove, tool progress, and runCard", async () => {
  const s1 = normalizeSurface({ id: "surf-1", kind: "callout", tone: "info", body: "Initial" });
  const s2 = normalizeSurface({ id: "surf-2", kind: "key_value_table", rows: [{ key: "k", value: "v" }] });
  assert.equal(s1.ok && s2.ok, true);
  if (!s1.ok || !s2.ok) return;

  let surfaces = applyAgUiSurfaceUpdate([], s1.surface, "upsert");
  surfaces = applyAgUiSurfaceUpdate(surfaces, s2.surface, "upsert");
  assert.equal(surfaces.length, 2);
  surfaces = applyAgUiSurfaceUpdate(surfaces, s1.surface, "remove");
  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0]?.id, "surf-2");

  const runCard = {
    runId: "r-1",
    title: "Check page",
    status: "passed" as const,
    outcome: "pass" as const,
    stagesPassed: 1,
    totalStages: 1,
    runDirectoryPath: "/tmp/r-1",
    hasReportFile: true,
    stages: [],
    ticks: [],
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-proj-"));
  try {
    await writeUiProjectionAtomic(dir, {
      schemaVersion: 2,
      sessionId: "sess-rt",
      deviceKey: "chrome-cdp:d1",
      messages: [
        createPersistedMessage("assistantTurn", {
          text: "done",
          aguiSurfaces: surfaces,
          runCard,
          toolCalls: [
            {
              id: "tc-1",
              toolName: "run_skydive_case",
              argsSummary: "Check",
              status: "done",
              progressText: "[S1/1] Done",
              stageIndex: 1,
              stageTotal: 1,
              phase: "audit",
              liveTailLines: ["[S1/1] Done"],
              runCard,
            },
          ],
        }),
      ],
      lastOriginalUserPrompt: "Check",
      modelId: "gpt-4o",
      thinkingLevel: "high",
      pendingQuestion: null,
      followUpQueue: [],
      contextWindowState: null,
      updatedAtMs: Date.now(),
    });
    const loaded = await readUiProjection(dir, "sess-rt");
    assert.equal(loaded?.messages[0]?.aguiSurfaces?.[0]?.id, "surf-2");
    assert.equal(loaded?.messages[0]?.runCard?.runId, "r-1");
    assert.equal(loaded?.messages[0]?.toolCalls?.[0]?.progressText, "[S1/1] Done");
    assert.equal(loaded?.messages[0]?.toolCalls?.[0]?.runCard?.status, "passed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TurnEventAccumulator attaches runCard on live TOOL_CALL_RESULT and normalizePromptImages parses data URLs", () => {
  const emitted: Array<Record<string, unknown>> = [];
  const acc = new TurnEventAccumulator({
    getThreadId: () => "sess-1",
    emit: (p) => emitted.push(p),
    emitStatus: () => {},
    onTurnFinalized: () => {},
    onCompactionEnd: () => {},
  });
  const card = { runId: "r-live", status: "passed" };
  acc.beginTurn("t-1");
  acc.handleSessionEvent({ type: "tool_execution_start", toolCallId: "tc-live", toolName: "run_skydive_case", args: { prompt: "go" } });
  acc.handleSessionEvent({
    type: "tool_execution_end",
    toolCallId: "tc-live",
    toolName: "run_skydive_case",
    isError: false,
    result: { content: [{ type: "text", text: "done" }], details: { runCard: card } },
  });
  const resultEvent = emitted.find(
    (e) => e.type === "agui" && (e.event as Record<string, unknown>)?.type === "TOOL_CALL_RESULT",
  )?.event as Record<string, unknown> | undefined;
  assert.deepEqual(resultEvent?.runCard, card);

  const imgs = normalizePromptImages([
    { url: "data:image/png;base64,QUJD" },
    { url: "http://127.0.0.1:19627/chat-media/s/a.png" },
    { dataBase64: "REVG", mimeType: "image/jpeg" },
  ]);
  assert.deepEqual(imgs, [
    { type: "image", data: "QUJD", mimeType: "image/png" },
    { type: "image", data: "REVG", mimeType: "image/jpeg" },
  ]);
});
