import assert from "node:assert/strict";
import test from "node:test";
import { LlmEndpointConfigSchema, parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { resolveRuntimeIdentity } from "../src/config/identity.ts";
import { resolveLlmEndpoint } from "../src/llm/registry.ts";
import { extractJsonObject } from "../src/llm/structured-llm.ts";
import { buildOspBridgeTarget } from "../src/media/osp-bridge.ts";
import {
  captureNetworkInterfaceSnapshot,
  diffNetworkInterfaceSnapshots,
  isIgnoredNetworkInterface,
} from "../src/media/network-recovery.ts";
import { normalizeNoProxyForNode, sanitizeNoProxyForPython } from "../src/shared/utils.ts";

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
      apiKeyEnv: "TEST_ANTH_KEY",
      statefulKvCache: true,
    }),
    { TEST_ANTH_KEY: "sk-ant-test" },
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

test("osp-bridge directs dirty-rect devices to /screenshot", () => {
  const target = buildOspBridgeTarget(
    "http://127.0.0.1:19627",
    {
      id: parseDeviceId("host:1"),
      name: "VNC",
      platform: "desktop",
      state: "available",
      capabilities: { platform: "desktop", codecs: ["dirty-rect", "jpeg"], inputs: ["mouse"], nativeWidth: 1920, nativeHeight: 1080 },
    },
    parsePluginId("vnc-remote-desktop"),
  );
  assert.equal(target.frameMode, "screenshot");
  assert.equal(target.wsStreamUrl, "ws://127.0.0.1:19627/ws/stream/vnc-remote-desktop/host%3A1");
});
