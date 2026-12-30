import assert from "node:assert/strict";
import test from "node:test";
import {
  CLI_EXIT_CODES,
  DeviceDTOSchema,
  DeviceInputCapabilitySchema,
  DeviceInputEventSchema,
  InstanceConfigSchema,
  LlmEndpointConfigSchema,
  MentionSourcesSchema,
  OSP_FEATURES,
  OspManifestSchema,
  OspPluginError,
  PluginRegisterRequestSchema,
  SkydiveBackendSchema,
  ToolSpecSchema,
  computeInputTimeoutMs,
  parseDeviceId,
  parseGenerationId,
  parseIsoTimestampUtc,
  parsePluginId,
  parsePts53,
  toIsoTimestampUtc,
  toJsonSchema,
  validateInstanceConfig,
} from "../src/index.ts";

test("branded types parse valid inputs and reject invalid boundaries", () => {
  assert.equal(parsePluginId("vnc-remote-desktop"), "vnc-remote-desktop");
  assert.throws(() => parsePluginId("bad:colon"));
  assert.throws(() => parsePluginId("-leading-dash"));
  assert.throws(() => parsePluginId("UpperCase"));

  assert.equal(parseDeviceId("192.0.2.10:5555"), "192.0.2.10:5555");
  assert.throws(() => parseDeviceId("bad id with spaces"));

  assert.equal(parsePts53(0), 0);
  assert.equal(parsePts53(0x001f_ffff_ffff_ffff), 0x001f_ffff_ffff_ffff);
  assert.throws(() => parsePts53(-1));
  assert.throws(() => parsePts53(0x0020_0000_0000_0000));

  assert.equal(parseGenerationId(0), 0);
  assert.throws(() => parseGenerationId(-1));
  assert.throws(() => parseGenerationId(1.5));

  assert.equal(parseIsoTimestampUtc("2026-12-30T12:34:56Z"), "2026-12-30T12:34:56Z");
  assert.throws(() => parseIsoTimestampUtc("2026-12-30T12:34:56.123Z"));
  assert.throws(() => parseIsoTimestampUtc("2026-02-30T00:00:00Z"));
  assert.equal(toIsoTimestampUtc("2026-12-30T12:34:56.987Z"), "2026-12-30T12:34:56Z");
});

test("protocol boundaries ignore unknown fields for forward compatibility", () => {
  const manifest = OspManifestSchema.parse({
    ospVersion: "1",
    pluginId: "vnc-remote-desktop",
    name: "VNC Remote Desktop",
    version: "1.0.0",
    features: ["instance-crud"],
    futureCapability: { nested: true },
  });
  assert.equal("futureCapability" in manifest, false);

  const device = DeviceDTOSchema.parse({
    id: "ubuntu-01",
    name: "Ubuntu Desktop",
    platform: "desktop",
    state: "available",
    deletable: true,
    extraField: "ignored",
    capabilities: {
      platform: "desktop",
      codecs: ["dirty-rect", "jpeg"],
      inputs: ["mouse", "keyboard"],
      nativeWidth: 1920,
      nativeHeight: 1080,
      extraCap: 42,
    },
  });
  assert.equal(device.deletable, true);
  assert.equal("extraField" in device, false);
  assert.equal("extraCap" in device.capabilities, false);
});

test("PluginRegisterRequest enforces ospVersion 1 and rejects mode/command", () => {
  const valid = PluginRegisterRequestSchema.parse({
    ospVersion: "1",
    id: "ext-provider",
    name: "External Provider",
    baseUrl: "http://127.0.0.1:19700",
    unknownFutureField: "ok",
  });
  assert.equal(valid.ttlSeconds, 30);
  assert.equal("unknownFutureField" in valid, false);

  assert.equal(
    PluginRegisterRequestSchema.safeParse({
      ospVersion: "2",
      id: "ext-provider",
      name: "External Provider",
      baseUrl: "http://127.0.0.1:19700",
    }).success,
    false,
  );
  assert.equal(
    PluginRegisterRequestSchema.safeParse({
      ospVersion: "1",
      id: "ext-provider",
      name: "External Provider",
      baseUrl: "http://127.0.0.1:19700",
      mode: "spawn-provider",
    }).success,
    false,
  );
  assert.equal(
    PluginRegisterRequestSchema.safeParse({
      ospVersion: "1",
      id: "ext-provider",
      name: "External Provider",
      baseUrl: "http://127.0.0.1:19700",
      command: "/bin/sh",
    }).success,
    false,
  );
  assert.equal(
    PluginRegisterRequestSchema.safeParse({
      ospVersion: "1",
      id: "ext-provider",
      name: "External Provider",
      baseUrl: "http://127.0.0.1:19700",
      mode: undefined,
    }).success,
    false,
  );
});

test("ToolSpec applies safe defaults and enforces 240000ms hard max", () => {
  const tool = ToolSpecSchema.parse({
    name: "navigate",
    description: "Navigate to URL",
    isSetupTool: true,
    metaArgBindings: { url: "target_url" },
  });
  assert.equal(tool.timeoutMs, 30_000);
  assert.equal(tool.readOnly, false);
  assert.equal(tool.idempotent, false);
  assert.equal(tool.isSetupTool, true);

  assert.equal(
    ToolSpecSchema.safeParse({ name: "slow", description: "too slow", timeoutMs: 240_001 }).success,
    false,
  );
  assert.equal(computeInputTimeoutMs(0), 3_500);
  assert.equal(computeInputTimeoutMs(100), 5_500);
  assert.equal(computeInputTimeoutMs(10_000), 15_000);
});

test("instanceConfigSchema enforces flat subset and validates values", () => {
  assert.equal(
    InstanceConfigSchema.safeParse({
      type: "object",
      properties: { nested: { type: "object", properties: {} } },
    }).success,
    false,
  );
  assert.equal(
    InstanceConfigSchema.safeParse({
      type: "object",
      properties: { email: { type: "string", format: "email" } },
    }).success,
    false,
  );

  const schema = InstanceConfigSchema.parse({
    type: "object",
    required: ["name", "host", "password"],
    properties: {
      name: { type: "string", title: "Display Name" },
      host: { type: "string", format: "hostname" },
      port: { type: "number", default: 5900, minimum: 1, maximum: 65535 },
      url: { type: "string", format: "uri" },
      password: { type: "string", format: "secret", "x-envAlternative": "passwordEnv" },
    },
  });

  const viaEnv = validateInstanceConfig(schema, {
    name: "Lab",
    host: "localhost",
    url: "https://example.org/",
    passwordEnv: "VNC_PASS",
  });
  assert.deepEqual(viaEnv, {
    ok: true,
    value: {
      name: "Lab",
      host: "localhost",
      port: 5900,
      url: "https://example.org/",
      passwordEnv: "VNC_PASS",
    },
  });

  const bad = validateInstanceConfig(schema, {
    name: "Lab",
    host: "bad host!",
    url: "not-a-uri",
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.fieldErrors.host);
    assert.ok(bad.fieldErrors.url);
    assert.ok(bad.fieldErrors.password);
  }
});

test("LLM config defaults statefulKvCache to false and CLI exit codes are frozen", () => {
  const endpoint = LlmEndpointConfigSchema.parse({
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen",
  });
  assert.equal(endpoint.statefulKvCache, false);
  assert.deepEqual(CLI_EXIT_CODES, { OK: 0, ERROR: 1, USAGE: 2, NEEDS_INPUT: 3 });
});

test("resize capability and input event enforce bounds and ignore unknown fields", () => {
  assert.equal(DeviceInputCapabilitySchema.parse("resize"), "resize");
  const ev = DeviceInputEventSchema.parse({ type: "resize", width: 2560, height: 1440, extra: true });
  assert.deepEqual(ev, { type: "resize", width: 2560, height: 1440 });
  assert.equal(DeviceInputEventSchema.safeParse({ type: "resize", width: 63, height: 720 }).success, false);
  assert.equal(DeviceInputEventSchema.safeParse({ type: "resize", width: 7681, height: 720 }).success, false);
  assert.equal(DeviceInputEventSchema.safeParse({ type: "resize", width: 1280, height: 4321 }).success, false);
  assert.equal(OSP_FEATURES.BINARY_INPUT, "binary-input");
  const err = new OspPluginError({ status: 409, errorCode: "STALE_TARGET_GENERATION", message: "stale", generation: 2 });
  assert.equal(err.status, 409);
  assert.equal(err.generation, 2);
  const reg = PluginRegisterRequestSchema.parse({
    ospVersion: "1",
    id: "ext-inline",
    name: "Inline",
    baseUrl: "http://127.0.0.1:19800",
    skills: [{ name: "demo", markdown: "# Demo" }],
  });
  assert.equal(reg.skills?.length, 1);
  const netDev = DeviceDTOSchema.parse({
    id: "vnc-1",
    name: "VNC",
    platform: "desktop",
    state: "available",
    transportScope: "network",
    capabilities: { platform: "desktop", codecs: ["dirty-rect"], inputs: ["mouse"], nativeWidth: 1280, nativeHeight: 720 },
  });
  assert.equal(netDev.transportScope, "network");

  assert.equal(SkydiveBackendSchema.parse("deepseek"), "deepseek");
  assert.deepEqual(MentionSourcesSchema.parse({}), { deeplinks: [], runs: [], devices: [], caseFiles: [] });
  const js = toJsonSchema(ToolSpecSchema.pick({ name: true, readOnly: true }));
  assert.equal(js.type, "object");
  assert.equal("additionalProperties" in js, false);
  assert.ok(js.properties && typeof js.properties === "object" && "name" in js.properties);
});
