import assert from "node:assert/strict";
import test from "node:test";
import { CoreSettingsSchema, LlmEndpointConfigSchema, parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { resolveRuntimeIdentity } from "../src/config/identity.ts";
import { resolveRepoRoot } from "../src/config/paths.ts";
import { resolvePiModelConfig, resolveSkydiveModelConfig } from "../src/config/settings.ts";
import { resolveLlmEndpoint } from "../src/llm/registry.ts";
import { extractJsonObject } from "../src/llm/structured-llm.ts";
import {
  captureNetworkInterfaceSnapshot,
  diffNetworkInterfaceSnapshots,
  isIgnoredNetworkInterface,
} from "../src/media/network-recovery.ts";
import { abortableDelay, normalizeNoProxyForNode, sanitizeNoProxyForPython } from "../src/shared/utils.ts";

test("identity resolves ANYSCREENDIVE_* overrides and default ports", () => {
  const def = resolveRuntimeIdentity({ env: {} });
  assert.equal(def.appName, "anyscreendive");
  assert.equal(def.port, 19627);
  assert.equal(def.channel, "release");

  const custom = resolveRuntimeIdentity({
    env: {
      ANYSCREENDIVE_APP_NAME: "my-dive",
      ANYSCREENDIVE_CHANNEL: "dev",
      ANYSCREENDIVE_PORT: "20001",
      ANYSCREENDIVE_DATA_DIR: "/tmp/d",
      ANYSCREENDIVE_CONFIG_DIR: "/tmp/c",
      ANYSCREENDIVE_PLUGIN_DIRS: "/p1:/p2",
    },
    pathDelimiter: ":",
  });
  assert.equal(custom.appName, "my-dive");
  assert.equal(custom.port, 20001);
  assert.deepEqual(custom.extraPluginDirs, ["/p1", "/p2"]);
});

test("resolveLlmEndpoint never guesses statefulKvCache from 127.0.0.1 and supports Anthropic", () => {
  const local = resolveLlmEndpoint(
    LlmEndpointConfigSchema.parse({
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen",
    }),
    {},
  );
  assert.equal(local.statefulKvCache, false);
  assert.equal(local.endpointUrl, "http://127.0.0.1:11434/v1/chat/completions");

  const anth = resolveLlmEndpoint(
    LlmEndpointConfigSchema.parse({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "claude",
      apiKeyEnv: "ANTHROPIC_TEST_KEY",
      statefulKvCache: true,
    }),
    { ANTHROPIC_TEST_KEY: "sk-ant-test" },
  );
  assert.equal(anth.statefulKvCache, true);
  assert.equal(anth.endpointUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(anth.headers["x-api-key"], "sk-ant-test");
  assert.deepEqual(extractJsonObject("```json\n{\"ok\":true}\n```"), { ok: true });
});

test("NO_PROXY normalization brackets bare ::1 for Python only", () => {
  assert.equal(normalizeNoProxyForNode("example.org"), "example.org,127.0.0.1,localhost,::1");
  assert.equal(sanitizeNoProxyForPython("example.org,::1"), "example.org,[::1],127.0.0.1,localhost");
});

test("network interface snapshot ignores virtual/loopback NICs and detects changes", () => {
  assert.equal(isIgnoredNetworkInterface("lo0"), true);
  assert.equal(isIgnoredNetworkInterface("docker0"), true);
  assert.equal(isIgnoredNetworkInterface("vethabc"), true);
  assert.equal(isIgnoredNetworkInterface("awdl0"), true);
  assert.equal(isIgnoredNetworkInterface("en0"), false);

  const a = captureNetworkInterfaceSnapshot({
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: null }],
    en0: [{ address: "203.0.113.10", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
  });
  const b = captureNetworkInterfaceSnapshot({
    en0: [{ address: "203.0.113.20", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
  });
  assert.deepEqual(diffNetworkInterfaceSnapshots(a, b), { changedInterfaces: ["en0"] });
});

test("abortableDelay keeps event loop alive by default and resolveRepoRoot handles core/dist", async () => {
  await abortableDelay(5);
  assert.equal(resolveRepoRoot("file:///opt/app/core/dist/core.mjs"), "/opt/app");
  assert.equal(resolveRepoRoot("file:///opt/app/core/src/config/paths.ts"), "/opt/app");
});

test("resolvePiModelConfig and resolveSkydiveModelConfig inherit llm.default cleanly", () => {
  const settings = CoreSettingsSchema.parse({
    schemaVersion: 1,
    llm: {
      default: {
        provider: "deepseek",
        baseUrl: "http://127.0.0.1:19999/v1",
        model: "ds",
        apiKey: "sk-local",
        statefulKvCache: true,
      },
      pi: { thinkingLevel: "low" },
      skydive: { dialect: "qwen4" },
    },
    updatedAt: "2026-12-30T00:00:00Z",
  });
  const pi = resolvePiModelConfig(settings);
  const sky = resolveSkydiveModelConfig(settings);
  assert.equal(pi.baseUrl, "http://127.0.0.1:19999/v1");
  assert.equal(pi.model, "ds");
  assert.equal(pi.provider, "deepseek");
  assert.equal(pi.apiKey, "sk-local");
  assert.equal(pi.statefulKvCache, true);
  assert.equal(pi.thinkingLevel, "low");
  assert.equal(sky.baseUrl, "http://127.0.0.1:19999/v1");
  assert.equal(sky.model, "ds");
  assert.equal(sky.provider, "deepseek");
  assert.equal(sky.apiKey, "sk-local");
  assert.equal(sky.statefulKvCache, true);
  assert.equal(sky.dialect, "qwen4");
});

test("Ollama normalizes bare origin to /v1 and endpoint overrides isolate secrets across origins", () => {
  const bare = resolveLlmEndpoint(
    LlmEndpointConfigSchema.parse({
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      model: "llama3",
    }),
    {},
  );
  assert.equal(bare.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(bare.endpointUrl, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(bare.apiKey, null);

  const settings = CoreSettingsSchema.parse({
    schemaVersion: 1,
    llm: {
      default: {
        provider: "deepseek",
        baseUrl: "http://127.0.0.1:19999/v1",
        model: "ds",
        apiKey: "sk-default-secret",
        apiKeyEnv: "DEEPSEEK_TEST_API_KEY",
        headers: { "X-Tenant": "base" },
        statefulKvCache: true,
      },
      pi: {
        provider: "openai-compatible",
        baseUrl: "https://other.example/v1",
        model: "other-model",
      },
      skydive: {
        headers: { "X-Mode": "audit" },
        dialect: "qwen4",
      },
    },
    updatedAt: "2026-12-30T00:00:00Z",
  });
  const pi = resolvePiModelConfig(settings);
  assert.equal(pi.apiKey, undefined);
  assert.equal(pi.apiKeyEnv, undefined);
  assert.equal(pi.headers, undefined);

  const sky = resolveSkydiveModelConfig(settings);
  assert.equal(sky.apiKey, "sk-default-secret");
  assert.deepEqual(sky.headers, { "X-Tenant": "base", "X-Mode": "audit" });
});
