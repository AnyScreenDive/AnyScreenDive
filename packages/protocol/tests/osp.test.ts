import assert from "node:assert/strict";
import test from "node:test";
import {
  AuthSessionRequestSchema,
  AuthStatusResponseSchema,
  CLI_EXIT_CODES,
  CHAT_MEDIA_RELATIVE_PATH_RE,
  CHAT_MEDIA_URL_PREFIX,
  ControlEventSchema,
  CoreEndpointInfoSchema,
  DeviceDTOSchema,
  DeviceInputBatchRequestSchema,
  DeviceInputCapabilitySchema,
  DeviceInputEventSchema,
  DeviceInputResponseSchema,
  OSP_TOOL_ERROR_CODES,
  AppDescriptorSchema,
  resolveAppDescriptor,
  DeviceStateSchema,
  HostResumeEventSchema,
  HostToolsModeSchema,
  InstanceConfigSchema,
  LlmConfigSchema,
  LlmEndpointConfigSchema,
  LlmEndpointOverrideSchema,
  MentionSourcesSchema,
  ReviewEvidenceFrameSchema,
  RunCardSchema,
  RunHistoryEntrySchema,
  OSP_FEATURES,
  OSP_PROFILE_AVATAR_MAX_CHARS,
  OSP_TIMEOUTS_MS,
  OspImportProfilesRequestSchema,
  OspImportProfilesResponseSchema,
  OspInstanceProfileSchema,
  OspInstanceSchemaResponseSchema,
  OspListProfilesResponseSchema,
  OspManifestSchema,
  OspPluginError,
  OspUpdateProfileRequestSchema,
  OspUpdateProfileResponseSchema,
  PluginRegisterRequestSchema,
  SessionIdSchema,
  SkydiveBackendSchema,
  SpawnProviderManifestSchema,
  StreamErrorEventSchema,
  StreamVisualCueEventSchema,
  TaskRunRequestSchema,
  ToolCallRequestSchema,
  ToolCallResponseSchema,
  ToolContentBlockSchema,
  normalizeScreenshotOptions,
  ToolDiagnosticRoleSchema,
  ToolProgressEventSchema,
  ToolSpecSchema,
  ToolWebFixtureRoleSchema,
  computeInputTimeoutMs,
  isSafeChatMediaRelativeUrl,
  isSafeSecretEnvName,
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
  assert.equal(parseDeviceId("[fe80::1]:5555"), "[fe80::1]:5555");
  assert.throws(() => parseDeviceId("bad id with spaces"));

  assert.equal(parsePts53(0), 0);
  assert.equal(parsePts53(0x001f_ffff_ffff_ffff), 0x001f_ffff_ffff_ffff);
  assert.throws(() => parsePts53(-1));
  assert.throws(() => parsePts53(0x0020_0000_0000_0000));

  assert.equal(parseGenerationId(0), 0);
  assert.throws(() => parseGenerationId(-1));
  assert.throws(() => parseGenerationId(1.5));

  assert.equal(parseIsoTimestampUtc("2026-12-30T12:34:56Z"), "2026-12-30T12:34:56Z");
  assert.equal(parseIsoTimestampUtc("2026-12-30T12:34:56.123Z"), "2026-12-30T12:34:56Z");
  assert.equal(parseIsoTimestampUtc("2026-12-30T12:34:56.123456+00:00"), "2026-12-30T12:34:56Z");
  assert.throws(() => parseIsoTimestampUtc("2026-12-30T12:34:56+08:00"));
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

  const cfg = LlmConfigSchema.parse({
    default: { baseUrl: "http://127.0.0.1:19999/v1", model: "ds" },
    skydive: { dialect: "deepseek" },
    pi: { thinkingLevel: "low" },
  });
  assert.equal(cfg.default.baseUrl, "http://127.0.0.1:19999/v1");
  assert.equal(cfg.skydive?.baseUrl, undefined);
  assert.equal(cfg.skydive?.model, undefined);
  assert.equal(cfg.skydive?.provider, undefined);
  assert.equal(cfg.skydive?.statefulKvCache, undefined);
  assert.equal(cfg.pi?.baseUrl, undefined);
  assert.equal(cfg.pi?.model, undefined);
  assert.equal(cfg.pi?.provider, undefined);
  assert.equal(cfg.pi?.statefulKvCache, undefined);
  assert.deepEqual(LlmEndpointOverrideSchema.parse({ model: "only-model" }), { model: "only-model" });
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

test("v1.0 freeze additions validate aliases, 7-state fallback, wait timeout, tools, and events", () => {
  assert.equal(OSP_FEATURES.DEVICE_EVENTS, "device-events");
  assert.equal(OSP_FEATURES.HOST_RESUME, "host-resume");
  assert.equal(OSP_TIMEOUTS_MS.LIST_DEVICES, 3_000);
  assert.equal(OSP_TIMEOUTS_MS.LIST_DEVICES_MAX, 5_000);
  assert.equal(OSP_TIMEOUTS_MS.CREATE_DEVICE, 120_000);
  assert.equal(OSP_TIMEOUTS_MS.DELETE_DEVICE, 30_000);

  const m = OspManifestSchema.parse({
    ospVersion: "1",
    id: "alias-plugin",
    name: "Alias Plugin",
    version: "1.0.0",
    listDevicesTimeoutMs: 4_500,
    createDeviceTimeoutMs: 180_000,
  });
  assert.equal(m.pluginId, "alias-plugin");
  assert.equal(m.listDevicesTimeoutMs, 4_500);
  assert.equal(
    OspManifestSchema.safeParse({ ospVersion: "1", id: "bad", name: "x", version: "1", listDevicesTimeoutMs: 5_001 }).success,
    false,
  );
  assert.equal(SpawnProviderManifestSchema.parse({
    ospVersion: "1", id: "py-plug", name: "Py", mode: "spawn-provider", runtime: "python", command: "./run.py",
  }).runtime, "python");

  assert.equal(DeviceStateSchema.parse("provisioning"), "provisioning");
  assert.equal(DeviceStateSchema.parse("future-unknown-state"), "offline");
  const dto = DeviceDTOSchema.parse({
    id: "d1", name: "D1", platform: "desktop", state: "provisioning", statusMessage: "Booting", progress: 42, skills: ["demo"],
    capabilities: { codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 2560, nativeHeight: 1440, logicalWidth: 1280, logicalHeight: 720, scaleFactor: 2 },
  });
  assert.equal(dto.capabilities.platform, "desktop");
  assert.equal(dto.capabilities.scaleFactor, 2);

  assert.deepEqual(DeviceInputEventSchema.parse({ type: "wait", durationMs: 500 }), { type: "wait", durationMs: 500 });
  assert.equal(computeInputTimeoutMs(10, 2_000), 5_700);
  assert.equal(DeviceInputBatchRequestSchema.parse({
    events: [{ type: "wait", durationMs: 100 }], idempotencyKey: "k1", requestId: "r1",
  }).idempotencyKey, "k1");

  const toolReq = ToolCallRequestSchema.parse({ args: {}, expectedGeneration: 2, idempotencyKey: "tk1", requestId: "tr1" });
  assert.equal(toolReq.expectedGeneration, 2);
  const block = ToolContentBlockSchema.parse({ type: "artifact", name: "log.txt", mimeType: "text/plain", byteSize: 12 });
  assert.equal(block.type, "artifact");
  assert.equal(ToolProgressEventSchema.parse({ text: "Installing", percent: 50, phase: "push" }).percent, 50);
  const toolResp = ToolCallResponseSchema.parse({ ok: false, errorCode: "BAD_ARG", error: "bad", content: [block], ledgerEntries: [{ k: "v" }], outcomeUnknown: false });
  assert.equal(toolResp.errorCode, "BAD_ARG");

  const cue = StreamVisualCueEventSchema.parse({ type: "visual_cue", kind: "tap", nx: 0.5, ny: 0.25, x: 999, frameWidth: 1920 });
  assert.equal("x" in cue, false);
  assert.equal(StreamErrorEventSchema.parse({ type: "error", errorCode: "DROPPED", message: "lost", recoverable: true }).recoverable, true);
  assert.equal(HostResumeEventSchema.parse({ reason: "network_shift" }).reason, "network_shift");
  assert.equal(OspInstanceSchemaResponseSchema.parse({ instanceConfigSchema: null }).instanceConfigSchema, null);
  assert.equal(ControlEventSchema.parse({ type: "custom", event: "my_ext", data: { n: 1 } }).type, "custom");
  assert.equal(LlmEndpointConfigSchema.parse({ contextWindow: 128000, maxTokens: 4096, headers: { "X-Test": "1" } }).contextWindow, 128000);

  // Security freeze guards: SessionIdSchema, HttpUrlSchema, and SafeSecretEnvNameSchema.
  assert.equal(SessionIdSchema.safeParse("sess-123_ok.v1").success, true);
  assert.equal(SessionIdSchema.safeParse("../escape").success, false);
  assert.equal(SessionIdSchema.safeParse("a..b").success, false);
  assert.equal(SessionIdSchema.safeParse("a/b").success, false);
  assert.equal(SessionIdSchema.safeParse("a\\b").success, false);
  assert.equal(SessionIdSchema.safeParse("x").success, true);
  assert.equal(SessionIdSchema.safeParse("").success, false);
  assert.equal(SessionIdSchema.safeParse("-bad").success, false);
  assert.equal(SessionIdSchema.safeParse("a".repeat(129)).success, false);
  assert.equal(PluginRegisterRequestSchema.safeParse({
    ospVersion: "1", id: "ext-file", name: "File", baseUrl: "file:///etc/passwd",
  }).success, false);
  assert.equal(LlmEndpointConfigSchema.safeParse({ baseUrl: "file:///etc/passwd" }).success, false);
  assert.equal(isSafeSecretEnvName("OPENAI_API_KEY"), true);
  assert.equal(isSafeSecretEnvName("VNC_PASS"), true);
  assert.equal(isSafeSecretEnvName("MY_CUSTOM_API_KEY"), true);
  assert.equal(isSafeSecretEnvName("AWS_SECRET_ACCESS_KEY"), false);
  assert.equal(isSafeSecretEnvName("GITHUB_TOKEN"), false);
  assert.equal(isSafeSecretEnvName("HOME"), false);
  assert.equal(isSafeSecretEnvName("RANDOM_VAR"), false);
  assert.equal(LlmEndpointConfigSchema.safeParse({ apiKeyEnv: "AWS_SECRET_ACCESS_KEY" }).success, false);
  // Input timeout scroll budget, cumulative wait clamp, and batch size limit.
  assert.equal(computeInputTimeoutMs(0, 0, 1), 8_000);
  assert.equal(computeInputTimeoutMs(0, 0, 3), 9_000);
  assert.equal(computeInputTimeoutMs(0, 999_999, 0), 63_500);
  assert.equal(
    DeviceInputBatchRequestSchema.safeParse({
      events: Array.from({ length: 65 }, () => ({ type: "wait", durationMs: 10 })),
    }).success,
    false,
  );
  // Remote auto-HTTPS endpoint metadata and auth session/status schemas.
  const baseEndpoint = {
    pid: 42,
    port: 19627,
    token: "tok",
    version: "0.1.0",
    coreVersion: "0.1.0",
    coreBuild: "0.1.0",
    channel: "release",
    startedAt: "2026-12-31T00:00:00Z",
  };
  assert.equal(CoreEndpointInfoSchema.parse(baseEndpoint).protocol, undefined);
  const httpsEndpoint = CoreEndpointInfoSchema.parse({
    ...baseEndpoint,
    bindHost: "0.0.0.0",
    protocol: "https",
    caCertPath: "/tmp/ca.pem",
    publicUrls: ["https://203.0.113.10:19627"],
    tlsTier: "local-ca",
  });
  assert.equal(httpsEndpoint.protocol, "https");
  assert.equal(httpsEndpoint.tlsTier, "local-ca");
  assert.deepEqual(httpsEndpoint.publicUrls, ["https://203.0.113.10:19627"]);
  assert.equal(CoreEndpointInfoSchema.safeParse({ ...baseEndpoint, tlsTier: "self-signed" }).success, false);
  assert.deepEqual(AuthSessionRequestSchema.parse({ token: "secret-tok" }), { token: "secret-tok" });
  assert.equal(AuthSessionRequestSchema.safeParse({ token: "" }).success, false);
  assert.equal(
    AuthStatusResponseSchema.parse({
      ok: true,
      authenticated: false,
      tlsEnabled: true,
      tlsTier: "acme",
      caAvailable: false,
      caCertUrl: null,
    }).tlsTier,
    "acme",
  );
});

test("OSP instance-profiles schemas validate avatars, payloads, and reject SVG or oversized data URLs", () => {
  assert.equal(OSP_FEATURES.INSTANCE_PROFILES, "instance-profiles");
  const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const prof = OspInstanceProfileSchema.parse({
    id: "imp-abc",
    name: "work.example",
    avatarDataUrl: tinyPng,
    source: "imported",
    deletable: true,
    updatedAt: "2026-12-31T10:00:00Z",
    meta: { cookieCount: 4 },
  });
  assert.equal(prof.source, "imported");
  assert.equal(
    OspInstanceProfileSchema.safeParse({
      id: "bad-svg",
      name: "bad",
      avatarDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
      source: "imported",
    }).success,
    false,
  );
  assert.equal(
    OspInstanceProfileSchema.safeParse({
      id: "too-big",
      name: "big",
      avatarDataUrl: `data:image/png;base64,${"A".repeat(OSP_PROFILE_AVATAR_MAX_CHARS)}`,
      source: "imported",
    }).success,
    false,
  );
  assert.equal(
    OspListProfilesResponseSchema.parse({
      profiles: [prof],
      fieldOptions: { browserPath: [{ value: "/usr/bin/chrome", label: "Chrome" }] },
    }).fieldOptions?.browserPath?.[0]?.value,
    "/usr/bin/chrome",
  );
  assert.equal(
    OspImportProfilesRequestSchema.parse({
      profiles: [{ name: "work.example", cookies: [{ name: "sid", value: "1" }] }],
    }).profiles.length,
    1,
  );
  assert.equal(
    OspImportProfilesResponseSchema.parse({ ok: true, profiles: [prof], importedCount: 1, skippedCount: 0 }).importedCount,
    1,
  );
  const blank = OspInstanceProfileSchema.parse({
    id: "builtin:blank",
    name: "Blank",
    source: "builtin",
    editable: true,
    deletable: false,
    defaultConfig: { initialUrl: "about:blank", viewportWidth: 1920, viewportHeight: 1080 },
  });
  assert.equal(blank.source, "builtin");
  assert.equal(
    OspListProfilesResponseSchema.parse({
      profiles: [prof, blank],
      profileConfigSchema: { type: "object", properties: { initialUrl: { type: "string" } } },
    }).profileConfigSchema?.type,
    "object",
  );
  const patch = OspUpdateProfileRequestSchema.parse({ name: "My Blank", avatarDataUrl: null, defaultConfig: { viewportWidth: 1440 } });
  assert.equal(patch.avatarDataUrl, null);
  assert.equal(OspUpdateProfileResponseSchema.parse({ ok: true, profile: { ...blank, name: "My Blank" } }).profile.name, "My Blank");
});

test("RunCardSchema preserves V2/V3 review, failure, and terminal fields without stripping", () => {
  const card = RunCardSchema.parse({
    runId: "run-1",
    title: "Verify",
    status: "failed",
    statusLabel: "Failed",
    isTerminal: true,
    failureKind: "max_steps",
    wallSec: 12.5,
    totalWallSec: 20,
    inconclusiveCount: 1,
    attemptedWriteTools: ["click"],
    runDirectoryPath: "/tmp/run-1",
    hasReportFile: false,
    hasVideo: true,
    stagesPassed: 0,
    totalStages: 1,
    stages: [{
      index: 1,
      mode: "s1",
      act: "Open",
      execDone: true,
      stageStatus: "max_steps",
      isSuperseded: true,
      supersededByReplan: 2,
      finalReflection: "capped",
      auditNeedsReview: true,
      auditReviewReason: "weak",
      auditObserved: "panel open",
      verificationState: "executed_unverified",
      evidenceFrame: "frames/ckpt_S01_settled.jpg",
    }],
    piReview: {
      verdict: "override_pass",
      overallPassed: true,
      outcome: "pass",
      summary: "ok",
      stages: [{ stageIndex: 1, finalPassed: true, disposition: "override_pass", reason: "confirmed", evidenceFrameURLs: ["/api/v1/reports/run-1/artifacts/frames/a.jpg"] }],
      retries: [{ retryRunId: "retry-1", stageIndices: [1], passed: true, videoURLString: "/api/v1/reports/run-1/artifacts/recording.mp4", summary: "ok" }],
    },
    strongReview: {
      status: "confirmed",
      model: "strong",
      summary: "agree",
      items: [{ stageIndex: 1, reviewedPassed: true, agrees: true, reason: "ok" }],
    },
    segments: [{ segmentIndex: 2, segmentRunId: "seg-2", segmentLabel: "续段", stageIndices: [1], passed: true }],
  });
  assert.equal(card.isTerminal, true);
  assert.equal(card.failureKind, "max_steps");
  assert.equal(card.wallSec, 12.5);
  assert.equal(card.inconclusiveCount, 1);
  assert.equal(card.stages[0]?.supersededByReplan, 2);
  assert.equal(card.stages[0]?.finalReflection, "capped");
  assert.equal(card.stages[0]?.auditNeedsReview, true);
  assert.equal(card.stages[0]?.evidenceFrame, "frames/ckpt_S01_settled.jpg");
  assert.equal(card.piReview?.stages[0]?.evidenceFrameURLs?.[0], "/api/v1/reports/run-1/artifacts/frames/a.jpg");
  assert.equal(card.strongReview?.items.length, 1);
  assert.equal(card.segments?.[0]?.segmentLabel, "续段");
});

test("DeviceInputResponseSchema preserves scrollFeedback, scrollMoved, and foreground state", () => {
  const parsed = DeviceInputResponseSchema.parse({
    ok: true,
    generation: 2,
    observedAlert: "none",
    scrollFeedback: "scrolled +240px inside #sub-frame",
    scrollMoved: true,
    foreground: {
      packageName: "dev.omnilife.app",
      activity: "dev.omnilife.android.MainActivity",
      appId: "omnilife",
      isKeyguardShowing: false,
      isSecureWindow: false,
      imeShown: true,
    },
  });
  assert.equal(parsed.scrollFeedback, "scrolled +240px inside #sub-frame");
  assert.equal(parsed.scrollMoved, true);
  assert.equal(parsed.foreground?.packageName, "dev.omnilife.app");
  assert.equal(parsed.foreground?.imeShown, true);
  assert.deepEqual(DeviceInputResponseSchema.parse({ ok: true }), { ok: true });
});

test("AppCatalog resolves appId, aliases, reverse package lookup, and passes through unknown packages", () => {
  const catalog = [
    AppDescriptorSchema.parse({
      appId: "omnilife",
      aliases: ["万象生活", "OmniLife"],
      packages: { android: "dev.omnilife.app", ios: "dev.omnilife.ios" },
      schemes: ["omnilife"],
      capabilities: ["payments", "shopping"],
    }),
  ];
  assert.equal(resolveAppDescriptor(catalog, "omnilife", "android").packageName, "dev.omnilife.app");
  assert.equal(resolveAppDescriptor(catalog, "万象生活", "ios").packageName, "dev.omnilife.ios");
  const rev = resolveAppDescriptor(catalog, "dev.omnilife.app", "android");
  assert.equal(rev.matched, true);
  assert.equal(rev.appId, "omnilife");
  const raw = resolveAppDescriptor(catalog, "com.example.unknown", "android");
  assert.equal(raw.matched, false);
  assert.equal(raw.packageName, "com.example.unknown");

  const toolErr = ToolCallResponseSchema.parse({
    ok: false,
    errorCode: OSP_TOOL_ERROR_CODES.CAPABILITY_UNSUPPORTED,
    error: "clipboard unavailable",
    hint: "No write occurred; continue with visual grounding.",
  });
  assert.equal(toolErr.errorCode, "CAPABILITY_UNSUPPORTED");
  assert.equal(toolErr.hint, "No write occurred; continue with visual grounding.");

  assert.deepEqual(normalizeScreenshotOptions({ maxEdge: "1080", quality: 65 }), { maxEdge: 1080, quality: 65 });
  assert.deepEqual(normalizeScreenshotOptions({ maxEdge: 99999, quality: 3 }), { maxEdge: 4096, quality: 10 });
  assert.deepEqual(normalizeScreenshotOptions({ maxEdge: "bad", quality: -5 }), {});

  assert.equal(HostToolsModeSchema.parse("artifacts-only"), "artifacts-only");
  assert.equal(HostToolsModeSchema.parse("none"), "none");
  assert.equal(HostToolsModeSchema.parse("full"), "full");
  assert.throws(() => HostToolsModeSchema.parse("invalid"));
  assert.equal(TaskRunRequestSchema.parse({ prompt: "hi", hostToolsMode: "artifacts-only" }).hostToolsMode, "artifacts-only");
  assert.equal(TaskRunRequestSchema.parse({ prompt: "hi" }).hostToolsMode, undefined);
});

test("single-source RunCard, RunHistoryEntry, chat-media URL guard, and ToolSpec roles validate cleanly", () => {
  const sanitized = RunCardSchema.parse({
    runId: "run-min", status: "failed", outcome: "fail", failureKind: "custom_ext_failure",
    stagesPassed: 0, totalStages: 1, hasReportFile: false,
    appTransitions: ["com.a -> com.b"], recordingError: "encoder stopped",
    strongReview: { items: [{ stageIndex: 1, evidenceFrames: [{ label: "final" }] }] },
  });
  assert.deepEqual([sanitized.title, sanitized.runDirectoryPath, sanitized.failureKind], ["", "", "custom_ext_failure"]);
  assert.deepEqual([sanitized.appTransitions, sanitized.recordingError], [["com.a -> com.b"], "encoder stopped"]);
  assert.equal(sanitized.strongReview?.items[0]?.evidenceFrames?.[0]?.framePath, "");
  assert.equal(ReviewEvidenceFrameSchema.parse({ label: "x" }).framePath, "");

  const history = RunHistoryEntrySchema.parse({
    runId: "run-1", title: "Smoke", platform: "web", pluginId: "chrome-cdp", deviceId: "dev-1",
    mtimeMs: 100, createdAtMs: 90, updatedAt: "2026-12-31T00:00:00Z", sizeBytes: 1024,
    outcome: "pass", status: "passed", isTerminal: true, stagesPassed: 2, verifiedStages: 2,
    executedUnverifiedStages: 0, totalStages: 2, wallSec: 4.5, totalWallSec: 6, durationMs: 6000,
    hasVideo: true, hasReport: true,
  });
  assert.equal(history.runDir, undefined);
  assert.equal(RunHistoryEntrySchema.parse({ ...history, runDir: "/runs/run-1" }).runDir, "/runs/run-1");

  assert.equal(CHAT_MEDIA_URL_PREFIX, "/chat-media/");
  assert.equal(CHAT_MEDIA_RELATIVE_PATH_RE.test("/chat-media/s1/a.webp"), true);
  assert.equal(isSafeChatMediaRelativeUrl("/chat-media/s1/img-1.PNG"), true);
  for (const bad of ["/chat-media/../a.png", "/chat-media/s1/a..b.jpg", "/chat-media/s1//a.jpg", "//chat-media/s1/a.jpg", "/chat-media/./a.jpg", "/chat-media/s1/a.svg"]) {
    assert.equal(isSafeChatMediaRelativeUrl(bad), false, bad);
  }

  const tool = ToolSpecSchema.parse({
    name: "locate", description: "Locate DOM nodes", acceptsScreenSize: true,
    diagnosticRole: "dom_locate", webFixtureRole: "http_mock",
  });
  assert.deepEqual([tool.acceptsScreenSize, tool.diagnosticRole, tool.webFixtureRole], [true, "dom_locate", "http_mock"]);
  assert.equal(ToolDiagnosticRoleSchema.safeParse("unknown").success, false);
  assert.equal(ToolWebFixtureRoleSchema.safeParse("unknown").success, false);
  assert.equal(isSafeSecretEnvName("MY_VNC_PASSWORD"), true);
  assert.equal(isSafeSecretEnvName("CUSTOM_PASSWORD"), true);
});
