import assert from "node:assert/strict";
import test from "node:test";
import { normalizeToolParametersSchema } from "../src/pi/host-tools.ts";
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

test("normalizeToolParametersSchema converts shorthand plugin params into valid JSON Schema", () => {
  const schema = normalizeToolParametersSchema({
    url: "string",
    reload: "boolean?",
    timeoutMs: "number?",
    rules: "HttpMockRule[]",
    headers: "Record<string,string>?",
    nested: { type: "string", enum: ["a", "b"] },
  });
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.required, ["url", "rules"]);
  const props = schema.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.url?.type, "string");
  assert.equal(props.reload?.type, "boolean");
  assert.equal(props.timeoutMs?.type, "number");
  assert.equal(props.rules?.type, "array");
  assert.deepEqual(props.rules?.items, { type: "object" });
  assert.equal(props.headers?.type, "object");
  assert.deepEqual(props.nested, { type: "string", enum: ["a", "b"] });
});
