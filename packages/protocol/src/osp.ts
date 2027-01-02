import { z } from "zod";
import {
  DeviceIdSchema,
  GenerationIdSchema,
  HttpUrlSchema,
  IsoTimestampUtcSchema,
  PlatformKindSchema,
  PluginIdSchema,
  isSafeSecretEnvName,
  type DeviceId,
  type PluginId,
} from "./common.ts";
import { DeviceLiveViewSchema, InstanceConfigSchema } from "./osp-extensions.ts";
import { OSP_TOOL_DEFAULT_TIMEOUT_MS, OSP_TOOL_MAX_TIMEOUT_MS } from "./osp-tools.ts";

export * from "./app-catalog.ts";
export * from "./osp-tools.ts";
export * from "./osp-extensions.ts";

export const OSP_VERSION = "1" as const;

export const OSP_FEATURES = {
  INSTANCE_CRUD: "instance-crud",
  INSTANCE_PROFILES: "instance-profiles",
  LIVE_VIEW: "live-view",
  BINARY_INPUT: "binary-input",
  DEVICE_EVENTS: "device-events",
  HOST_RESUME: "host-resume",
} as const;

export const OSP_TIMEOUTS_MS = {
  MANIFEST: 3_000,
  LIST_DEVICES: 3_000,
  LIST_DEVICES_MAX: 5_000,
  CREATE_DEVICE: 120_000,
  DELETE_DEVICE: 30_000,
  LEASE: 5_000,
  SCREENSHOT: 15_000,
  OPEN_STREAM: 5_000,
  OPEN_STREAM_MAX: 30_000,
  LIVE_VIEW_RESOLVE: 60_000,
  INPUT_BASE: 2_500,
  INPUT_OVERHEAD: 1_000,
  INPUT_PER_CHAR: 20,
  INPUT_MAX: 15_000,
  INPUT_SCROLL_MIN: 8_000,
  INPUT_SCROLL_STEP: 500,
  INPUT_WAIT_MAX: 60_000,
  INPUT_MAX_BATCH_EVENTS: 64,
  TOOL_DEFAULT: OSP_TOOL_DEFAULT_TIMEOUT_MS,
  TOOL_MAX: OSP_TOOL_MAX_TIMEOUT_MS,
  TOOL_CLIENT_MARGIN: 5_000,
  SPAWN_READY_DEFAULT: 15_000,
  DEFAULT_LEASE_TTL_SECONDS: 120,
} as const;

export function computeInputTimeoutMs(textLength: number, waitMs = 0, scrollCount = 0): number {
  const safeLen = Number.isFinite(textLength) ? Math.max(0, Math.trunc(textLength)) : 0;
  const safeWait = Number.isFinite(waitMs)
    ? Math.min(OSP_TIMEOUTS_MS.INPUT_WAIT_MAX, Math.max(0, Math.trunc(waitMs)))
    : 0;
  const safeScrolls = Number.isFinite(scrollCount) ? Math.max(0, Math.trunc(scrollCount)) : 0;
  const textBudget = Math.min(
    OSP_TIMEOUTS_MS.INPUT_MAX,
    OSP_TIMEOUTS_MS.INPUT_BASE +
      OSP_TIMEOUTS_MS.INPUT_OVERHEAD +
      OSP_TIMEOUTS_MS.INPUT_PER_CHAR * safeLen,
  );
  const scrollBudget =
    safeScrolls > 0
      ? Math.min(
          OSP_TIMEOUTS_MS.INPUT_MAX,
          OSP_TIMEOUTS_MS.INPUT_SCROLL_MIN + (safeScrolls - 1) * OSP_TIMEOUTS_MS.INPUT_SCROLL_STEP,
        )
      : 0;
  return Math.min(OSP_TIMEOUTS_MS.TOOL_MAX, Math.max(textBudget, scrollBudget) + safeWait);
}

// Manifest, Device, Lease, Screenshot

export const OspSkillInlineSchema = z.object({
  name: z.string().min(1),
  markdown: z.string(),
});
export type OspSkillInline = z.infer<typeof OspSkillInlineSchema>;

export const OspProviderKindSchema = z.enum(["in-process", "spawn-provider", "http-provider"]);
export type OspProviderKind = z.infer<typeof OspProviderKindSchema>;

const OspManifestObjectSchema = z.object({
  ospVersion: z.literal(OSP_VERSION),
  pluginId: PluginIdSchema,
  name: z.string().min(1),
  version: z.string().min(1),
  providerKind: OspProviderKindSchema.optional(),
  features: z.array(z.string()).default([]),
  skillsDir: z.string().min(1).optional(),
  skills: z.array(OspSkillInlineSchema).optional(),
  instanceConfigSchema: InstanceConfigSchema.optional(),
  listDevicesTimeoutMs: z.number().int().positive().max(OSP_TIMEOUTS_MS.LIST_DEVICES_MAX).optional(),
  createDeviceTimeoutMs: z.number().int().positive().max(OSP_TIMEOUTS_MS.TOOL_MAX).optional(),
  openStreamTimeoutMs: z.number().int().positive().max(OSP_TIMEOUTS_MS.OPEN_STREAM_MAX).optional(),
});

export const OspManifestSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.pluginId === undefined && typeof obj.id === "string") {
    return { ...obj, pluginId: obj.id };
  }
  return obj;
}, OspManifestObjectSchema);
export type OspManifest = z.infer<typeof OspManifestObjectSchema>;

export const DeviceCodecSchema = z.enum(["h264", "jpeg", "dirty-rect"]);
export type DeviceCodec = z.infer<typeof DeviceCodecSchema>;

export const DeviceInputCapabilitySchema = z.enum([
  "touch",
  "mouse",
  "hover",
  "scroll",
  "keyboard",
  "shortcut",
  "clipboard",
  "system_keys",
  "resize",
]);
export type DeviceInputCapability = z.infer<typeof DeviceInputCapabilitySchema>;

export const DEVICE_STATES = [
  "provisioning",
  "available",
  "leased",
  "busy",
  "offline",
  "deleting",
  "error",
] as const;
export const DeviceStateSchema = z.preprocess(
  (value) =>
    typeof value === "string" && (DEVICE_STATES as readonly string[]).includes(value)
      ? value
      : "offline",
  z.enum(DEVICE_STATES),
);
export type DeviceState = (typeof DEVICE_STATES)[number];

export const DeviceCapabilitiesSchema = z.object({
  platform: PlatformKindSchema.optional(),
  codecs: z.array(DeviceCodecSchema).min(1),
  inputs: z.array(DeviceInputCapabilitySchema),
  nativeWidth: z.number().int().nonnegative(),
  nativeHeight: z.number().int().nonnegative(),
  logicalWidth: z.number().int().nonnegative().optional(),
  logicalHeight: z.number().int().nonnegative().optional(),
  scaleFactor: z.number().positive().optional(),
});
export type DeviceCapabilities = z.infer<typeof DeviceCapabilitiesSchema>;

export const DeviceTransportScopeSchema = z.enum(["local", "network"]);
export type DeviceTransportScope = z.infer<typeof DeviceTransportScopeSchema>;

const DeviceDTOObjectSchema = z.object({
  id: DeviceIdSchema,
  pluginId: PluginIdSchema.optional(),
  name: z.string().min(1),
  platform: PlatformKindSchema,
  state: DeviceStateSchema,
  statusMessage: z.string().optional(),
  progress: z.number().min(0).max(100).optional(),
  skills: z.array(z.string()).optional(),
  transportScope: DeviceTransportScopeSchema.optional(),
  deletable: z.boolean().optional(),
  stale: z.boolean().optional(),
  capabilities: DeviceCapabilitiesSchema,
  liveView: DeviceLiveViewSchema.optional(),
  meta: z.record(z.unknown()).optional(),
});

export const DeviceDTOSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const caps = obj.capabilities;
  if (
    typeof caps === "object" &&
    caps !== null &&
    !Array.isArray(caps) &&
    (caps as Record<string, unknown>).platform === undefined &&
    typeof obj.platform === "string"
  ) {
    return { ...obj, capabilities: { ...(caps as Record<string, unknown>), platform: obj.platform } };
  }
  return obj;
}, DeviceDTOObjectSchema);
export type DeviceDTO = z.infer<typeof DeviceDTOObjectSchema>;

export const DeviceListResponseSchema = z.object({
  devices: z.array(DeviceDTOSchema),
});
export type DeviceListResponse = z.infer<typeof DeviceListResponseSchema>;

export const CreateDeviceResponseSchema = z.object({
  ok: z.literal(true),
  device: DeviceDTOSchema,
});
export type CreateDeviceResponse = z.infer<typeof CreateDeviceResponseSchema>;

export const DeleteDeviceResponseSchema = z.object({
  ok: z.literal(true),
});
export type DeleteDeviceResponse = z.infer<typeof DeleteDeviceResponseSchema>;

export const DeviceLeaseRequestSchema = z.object({
  ttlSeconds: z.number().int().positive().default(OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS),
  meta: z.record(z.unknown()).optional(),
});
export type DeviceLeaseRequest = z.infer<typeof DeviceLeaseRequestSchema>;

export const DeviceLeaseResponseSchema = z.object({
  ok: z.literal(true),
  leaseId: z.string().min(1),
  expiresAt: IsoTimestampUtcSchema.optional(),
});
export type DeviceLeaseResponse = z.infer<typeof DeviceLeaseResponseSchema>;

export const DeviceReleaseResponseSchema = z.object({
  ok: z.literal(true),
});
export type DeviceReleaseResponse = z.infer<typeof DeviceReleaseResponseSchema>;

export const DeviceScreenshotResponseSchema = z.object({
  ok: z.literal(true),
  mimeType: z.string().min(1),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  timestampMs: z.number().nonnegative(),
  generation: GenerationIdSchema.optional(),
  meta: z.record(z.unknown()).optional(),
  dataBase64: z.string(),
});
export type DeviceScreenshotResponse = z.infer<typeof DeviceScreenshotResponseSchema>;

// Input events

export const DeviceInputEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pointer"),
    action: z.enum(["down", "move", "up", "hover"]),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    button: z.enum(["left", "middle", "right"]).optional(),
    pointerId: z.number().int().nonnegative().optional(),
    modifiers: z.array(z.enum(["ctrl", "alt", "shift", "meta"])).optional(),
  }),
  z.object({
    type: z.literal("scroll"),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    deltaX: z.number().finite(),
    deltaY: z.number().finite(),
  }),
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("key"),
    key: z.string().min(1),
    action: z.enum(["down", "up", "press"]).optional(),
    modifiers: z.array(z.enum(["ctrl", "alt", "shift", "meta"])).optional(),
  }),
  z.object({
    type: z.literal("system_key"),
    key: z.enum(["home", "back", "enter", "escape", "backspace", "app_switch"]),
  }),
  z.object({
    type: z.literal("clipboard"),
    text: z.string(),
    paste: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("resize"),
    width: z.number().int().min(64).max(7680),
    height: z.number().int().min(64).max(4320),
  }),
  z.object({
    type: z.literal("wait"),
    durationMs: z.number().int().min(1).max(10_000),
  }),
]);
export type DeviceInputEvent = z.infer<typeof DeviceInputEventSchema>;

export const DeviceInputBatchRequestSchema = z.object({
  events: z.array(DeviceInputEventSchema).min(1).max(OSP_TIMEOUTS_MS.INPUT_MAX_BATCH_EVENTS),
  expectedGeneration: GenerationIdSchema.optional(),
  idempotencyKey: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});
export type DeviceInputBatchRequest = z.infer<typeof DeviceInputBatchRequestSchema>;

export const DeviceInputRequestSchema = z.union([
  DeviceInputBatchRequestSchema,
  DeviceInputEventSchema,
]);
export type DeviceInputRequest = z.infer<typeof DeviceInputRequestSchema>;

export const DeviceForegroundStateSchema = z.object({
  packageName: z.string().min(1),
  activity: z.string().optional(),
  appId: z.string().optional(),
  isKeyguardShowing: z.boolean().optional(),
  isSecureWindow: z.boolean().optional(),
  imeShown: z.boolean().optional(),
});
export type DeviceForegroundState = z.infer<typeof DeviceForegroundStateSchema>;

export const DeviceInputResponseSchema = z.object({
  ok: z.literal(true),
  generation: GenerationIdSchema.optional(),
  observedAlert: z.string().optional(),
  scrollFeedback: z.string().optional(),
  scrollMoved: z.boolean().optional(),
  foreground: DeviceForegroundStateSchema.optional(),
});
export type DeviceInputResponse = z.infer<typeof DeviceInputResponseSchema>;

// Stream JSON control frames

export const StreamGenerationEventSchema = z.object({
  type: z.literal("generation"),
  generation: GenerationIdSchema,
  currentUrl: z.string().optional(),
  navigatingUrl: z.string().optional(),
  navigationState: z.enum(["loading", "idle", "failed"]).optional(),
  navigationError: z.string().optional(),
});
export type StreamGenerationEvent = z.infer<typeof StreamGenerationEventSchema>;

export const StreamKeyframeRequestSchema = z.object({
  type: z.literal("request_keyframe"),
});
export type StreamKeyframeRequest = z.infer<typeof StreamKeyframeRequestSchema>;

export const StreamErrorEventSchema = z.object({
  type: z.literal("error"),
  errorCode: z.string().min(1),
  message: z.string(),
  recoverable: z.boolean().optional(),
});
export type StreamErrorEvent = z.infer<typeof StreamErrorEventSchema>;

export const StreamVisualCueEventSchema = z.object({
  type: z.literal("visual_cue"),
  kind: z.enum(["tap", "swipe"]),
  nx: z.number().min(0).max(1),
  ny: z.number().min(0).max(1),
  nx2: z.number().min(0).max(1).optional(),
  ny2: z.number().min(0).max(1).optional(),
  durationMs: z.number().int().positive().optional(),
  label: z.string().optional(),
});
export type StreamVisualCueEvent = z.infer<typeof StreamVisualCueEventSchema>;

// Plugin disk manifest (anyscreendive-plugin.json) & dynamic registration

const BasePluginFileManifestFields = {
  ospVersion: z.literal(OSP_VERSION),
  id: PluginIdSchema,
  name: z.string().min(1),
  version: z.string().min(1).optional(),
  skillsDir: z.string().min(1).optional(),
};

export const InProcessPluginManifestSchema = z.object({
  ...BasePluginFileManifestFields,
  mode: z.literal("in-process"),
  entry: z.string().min(1),
});
export type InProcessPluginManifest = z.infer<typeof InProcessPluginManifestSchema>;

export const SpawnProviderRuntimeSchema = z.enum(["binary", "python", "node"]);
export type SpawnProviderRuntime = z.infer<typeof SpawnProviderRuntimeSchema>;

export const SpawnProviderManifestSchema = z.object({
  ...BasePluginFileManifestFields,
  mode: z.literal("spawn-provider"),
  runtime: SpawnProviderRuntimeSchema.optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  envPassthrough: z.array(z.string()).optional(),
  readyTimeoutMs: z.number().int().positive().default(OSP_TIMEOUTS_MS.SPAWN_READY_DEFAULT),
});
export type SpawnProviderManifest = z.infer<typeof SpawnProviderManifestSchema>;

export const HttpProviderManifestSchema = z.object({
  ...BasePluginFileManifestFields,
  mode: z.literal("http-provider"),
  baseUrl: HttpUrlSchema,
  tokenEnv: z
    .string()
    .min(1)
    .refine(isSafeSecretEnvName, "tokenEnv must be an uppercase env var name (^[A-Z_][A-Z0-9_]*$)")
    .optional(),
});
export type HttpProviderManifest = z.infer<typeof HttpProviderManifestSchema>;

export const PluginFileManifestSchema = z.discriminatedUnion("mode", [
  InProcessPluginManifestSchema,
  SpawnProviderManifestSchema,
  HttpProviderManifestSchema,
]);
export type PluginFileManifest = z.infer<typeof PluginFileManifestSchema>;

export const SpawnReadyLineSchema = z.object({
  osp: z.literal("ready"),
  port: z.number().int().min(1).max(65535),
});
export type SpawnReadyLine = z.infer<typeof SpawnReadyLineSchema>;

const PluginRegisterBodySchema = z.object({
  ospVersion: z.literal(OSP_VERSION),
  id: PluginIdSchema,
  name: z.string().min(1),
  baseUrl: HttpUrlSchema,
  token: z.string().min(1).optional(),
  skillsDir: z.string().min(1).optional(),
  skills: z.array(OspSkillInlineSchema).optional(),
  ttlSeconds: z.number().int().positive().default(30),
});

/** Rejects `mode` and `command` while stripping all other unknown fields. */
export const PluginRegisterRequestSchema = z
  .custom<Record<string, unknown>>(
    (val) => typeof val === "object" && val !== null && !Array.isArray(val),
    { message: "Expected JSON object" },
  )
  .superRefine((raw, ctx) => {
    for (const forbidden of ["mode", "command"] as const) {
      if (Object.hasOwn(raw, forbidden)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [forbidden],
          message: `Field '${forbidden}' is forbidden on dynamic plugin registration`,
        });
      }
    }
  })
  .pipe(PluginRegisterBodySchema);
export type PluginRegisterRequest = z.infer<typeof PluginRegisterBodySchema>;

export type OspDeviceKey = `${PluginId}:${DeviceId}`;
