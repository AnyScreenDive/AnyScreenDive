import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyLlmError,
  formatProbeError,
  inferSkydiveDialect,
  isAdaptedSkydiveModel,
  mapPiProviderForSkydive,
  PI_RECOMMENDED_PRESETS,
  shouldDedupeToast,
  SKYDIVE_RECOMMENDED_PRESETS,
} from "../src/lib/llmCatalog.ts";
import { canUseLlm } from "../src/store/llmProvider.ts";

test("2026 recommended presets cover required Pi and Skydive models", () => {
  const piModels = new Set(PI_RECOMMENDED_PRESETS.map((p) => p.model));
  for (const m of [
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "claude-sonnet-5-6",
    "claude-opus-5-6",
    "gemini-4-neon",
    "gemini-4-carbon",
    "deepseek-v4-pro",
    "deepseek-flash",
    "qwen3",
  ]) {
    assert.ok(piModels.has(m), `Missing Pi preset ${m}`);
  }
  assert.equal(SKYDIVE_RECOMMENDED_PRESETS[0]?.model, "deepseek-flash");
  assert.equal(SKYDIVE_RECOMMENDED_PRESETS[0]?.recommended, true);
  assert.ok(SKYDIVE_RECOMMENDED_PRESETS.some((p) => p.model === "kimi-k3"));
  assert.ok(SKYDIVE_RECOMMENDED_PRESETS.some((p) => p.model === "qwen3-vl-plus"));
  assert.ok(SKYDIVE_RECOMMENDED_PRESETS.some((p) => p.model === "qwen4-vl"));
});

test("isAdaptedSkydiveModel and inferSkydiveDialect classify models accurately", () => {
  assert.equal(isAdaptedSkydiveModel("deepseek-flash"), true);
  assert.equal(isAdaptedSkydiveModel("kimi-k3"), true);
  assert.equal(isAdaptedSkydiveModel("Qwen3-VL-Plus"), true);
  assert.equal(isAdaptedSkydiveModel("gpt-6.2-sol"), false);
  assert.equal(isAdaptedSkydiveModel("claude-sonnet-5-6"), false);

  assert.equal(inferSkydiveDialect("qwen4-vl"), "qwen4");
  assert.equal(inferSkydiveDialect("deepseek-flash"), "deepseek");
  assert.equal(inferSkydiveDialect("kimi-k3"), "deepseek");
  assert.equal(mapPiProviderForSkydive("openai-responses"), "openai-compatible");
  assert.equal(mapPiProviderForSkydive("deepseek"), "deepseek");
});

test("classifyLlmError produces actionable human copy for zh-CN and en", () => {
  const connZh = classifyLlmError("Connection error: ECONNREFUSED http://127.0.0.1:18123/v1/chat/completions", "zh-CN");
  assert.equal(connZh.isModelError, true);
  assert.equal(connZh.code, "UNREACHABLE");
  assert.ok(connZh.title.includes("127.0.0.1:18123"));

  const connEn = classifyLlmError("fetch failed 127.0.0.1:18123", "en");
  assert.equal(connEn.isModelError, true);
  assert.ok(connEn.title.includes("127.0.0.1:18123"));

  assert.equal(classifyLlmError("401 Incorrect API key provided", "zh-CN").code, "AUTH_FAILED");
  assert.equal(classifyLlmError("429 insufficient_quota", "zh-CN").code, "QUOTA_EXCEEDED");
  assert.equal(classifyLlmError("404 model_not_found", "en").code, "MODEL_NOT_FOUND");
  assert.equal(classifyLlmError("400 vision not supported for image input", "zh-CN").code, "VISION_UNSUPPORTED");
  assert.equal(classifyLlmError("Device disconnected unexpectedly", "zh-CN").isModelError, false);

  assert.ok(formatProbeError({ ok: false, latencyMs: 12, errorCode: "VISION_UNSUPPORTED", detail: "no" }, "zh-CN").includes("Skydive"));
});

test("shouldDedupeToast suppresses duplicates inside window and canUseLlm honors configured flag", () => {
  const prev = { key: "error:UNREACHABLE:fail", at: 1000 };
  assert.equal(shouldDedupeToast(prev, "error:UNREACHABLE:fail", 2500), true);
  assert.equal(shouldDedupeToast(prev, "error:UNREACHABLE:fail", 4000), false);
  assert.equal(shouldDedupeToast(prev, "error:AUTH_FAILED:bad", 1500), false);

  assert.equal(canUseLlm({ configured: false, hasApiKey: true }), false);
  assert.equal(canUseLlm({ configured: true, hasApiKey: false }), true);
  assert.equal(canUseLlm({ default: { hasApiKey: false } }), false);
});
