import { z } from "zod";
import {
  DeviceIdSchema,
  GenerationIdSchema,
  IsoTimestampUtcSchema,
  PlatformKindSchema,
  PluginIdSchema,
  type DeviceId,
  type GenerationId,
  type PluginId,
} from "./common.ts";

export const OSP_VERSION = "1" as const;

export const OSP_FEATURES = {
  INSTANCE_CRUD: "instance-crud",
  BINARY_INPUT: "binary-input",
} as const;

export const OSP_TIMEOUTS_MS = {
  MANIFEST: 3_000,
  LIST_DEVICES: 1_500,
  LEASE: 5_000,
  SCREENSHOT: 5_000,
  INPUT_BASE: 2_500,
  INPUT_OVERHEAD: 1_000,
  INPUT_PER_CHAR: 20,
  INPUT_MAX: 15_000,
  TOOL_DEFAULT: 30_000,
  TOOL_MAX: 240_000,
  TOOL_CLIENT_MARGIN: 5_000,
  SPAWN_READY_DEFAULT: 15_000,
  DEFAULT_LEASE_TTL_SECONDS: 120,
} as const;

export function computeInputTimeoutMs(textLength: number): number {
  const safeLen = Number.isFinite(textLength) ? Math.max(0, Math.trunc(textLength)) : 0;
  return Math.min(
    OSP_TIMEOUTS_MS.INPUT_MAX,
    OSP_TIMEOUTS_MS.INPUT_BASE +
      OSP_TIMEOUTS_MS.INPUT_OVERHEAD +
      OSP_TIMEOUTS_MS.INPUT_PER_CHAR * safeLen,
  );
}

// Flat instanceConfigSchema subset (no nested objects or arrays)

export const InstanceConfigFormatSchema = z.enum(["hostname", "uri", "secret"]);
export type InstanceConfigFormat = z.infer<typeof InstanceConfigFormatSchema>;

const InstanceConfigStringPropertySchema = z.object({
  type: z.literal("string"),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.string().optional(),
  enum: z.array(z.string()).min(1).optional(),
  format: InstanceConfigFormatSchema.optional(),
  "x-envAlternative": z.string().min(1).optional(),
  placeholder: z.string().optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().positive().optional(),
});

const InstanceConfigNumberPropertySchema = z.object({
  type: z.literal("number"),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.number().finite().optional(),
  enum: z.array(z.number().finite()).min(1).optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
});

const InstanceConfigBooleanPropertySchema = z.object({
  type: z.literal("boolean"),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.boolean().optional(),
  enum: z.array(z.boolean()).min(1).optional(),
});

export const InstanceConfigPropertySchema = z.discriminatedUnion("type", [
  InstanceConfigStringPropertySchema,
  InstanceConfigNumberPropertySchema,
  InstanceConfigBooleanPropertySchema,
]);
export type InstanceConfigProperty = z.infer<typeof InstanceConfigPropertySchema>;

export const InstanceConfigSchema = z.object({
  type: z.literal("object"),
  required: z.array(z.string().min(1)).optional(),
  properties: z.record(InstanceConfigPropertySchema),
});
export type InstanceConfig = z.infer<typeof InstanceConfigSchema>;

const HOSTNAME_REGEX = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/;
const ENV_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type InstanceConfigValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string> };

/** Validates runtime form values against a parsed flat InstanceConfig schema. */
export function validateInstanceConfig(
  schema: InstanceConfig,
  raw: unknown,
): InstanceConfigValidationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, fieldErrors: { _: "Expected JSON object" } };
  }
  const input = raw as Record<string, unknown>;
  const required = new Set(schema.required ?? []);
  const fieldErrors: Record<string, string> = {};
  const value: Record<string, unknown> = {};

  for (const [key, prop] of Object.entries(schema.properties)) {
    const envKey = prop.type === "string" ? prop["x-envAlternative"] : undefined;
    if (envKey && Object.hasOwn(input, envKey) && input[envKey] !== undefined && input[envKey] !== "") {
      if (typeof input[envKey] !== "string" || !ENV_NAME_REGEX.test(input[envKey])) {
        fieldErrors[envKey] = "Must be a valid environment variable name";
      } else {
        value[envKey] = input[envKey];
      }
    }
    const rawVal = input[key];
    if (rawVal === undefined || rawVal === "") {
      if (envKey && typeof value[envKey] === "string") continue;
      if (prop.default !== undefined) {
        value[key] = prop.default;
      } else if (required.has(key)) {
        fieldErrors[key] = "Required";
      }
      continue;
    }
    if (prop.type === "string") {
      if (typeof rawVal !== "string") {
        fieldErrors[key] = "Expected string";
      } else if (prop.enum && !prop.enum.includes(rawVal)) {
        fieldErrors[key] = `Must be one of: ${prop.enum.join(", ")}`;
      } else if (prop.minLength !== undefined && rawVal.length < prop.minLength) {
        fieldErrors[key] = `Minimum length is ${prop.minLength}`;
      } else if (prop.maxLength !== undefined && rawVal.length > prop.maxLength) {
        fieldErrors[key] = `Maximum length is ${prop.maxLength}`;
      } else if (prop.format === "hostname" && !HOSTNAME_REGEX.test(rawVal)) {
        fieldErrors[key] = "Invalid hostname or IP address";
      } else if (prop.format === "uri") {
        try {
          new URL(rawVal);
          value[key] = rawVal;
        } catch {
          fieldErrors[key] = "Invalid URI";
        }
      } else {
        value[key] = rawVal;
      }
    } else if (prop.type === "number") {
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        fieldErrors[key] = "Expected finite number";
      } else if (prop.enum && !prop.enum.includes(rawVal)) {
        fieldErrors[key] = `Must be one of: ${prop.enum.join(", ")}`;
      } else if (prop.minimum !== undefined && rawVal < prop.minimum) {
        fieldErrors[key] = `Minimum value is ${prop.minimum}`;
      } else if (prop.maximum !== undefined && rawVal > prop.maximum) {
        fieldErrors[key] = `Maximum value is ${prop.maximum}`;
      } else {
        value[key] = rawVal;
      }
    } else if (typeof rawVal !== "boolean") {
      fieldErrors[key] = "Expected boolean";
    } else if (prop.enum && !prop.enum.includes(rawVal)) {
      fieldErrors[key] = `Must be one of: ${prop.enum.join(", ")}`;
    } else {
      value[key] = rawVal;
    }
  }
  return Object.keys(fieldErrors).length > 0 ? { ok: false, fieldErrors } : { ok: true, value };
}

// Manifest, Device, Lease, Screenshot

export const OspSkillInlineSchema = z.object({
  name: z.string().min(1),
  markdown: z.string(),
});
export type OspSkillInline = z.infer<typeof OspSkillInlineSchema>;

export const OspProviderKindSchema = z.enum(["in-process", "spawn-provider", "http-provider"]);
export type OspProviderKind = z.infer<typeof OspProviderKindSchema>;

export const OspManifestSchema = z.object({
  ospVersion: z.literal(OSP_VERSION),
  pluginId: PluginIdSchema,
  name: z.string().min(1),
  version: z.string().min(1),
  providerKind: OspProviderKindSchema.optional(),
  features: z.array(z.string()).default([]),
  skillsDir: z.string().min(1).optional(),
  skills: z.array(OspSkillInlineSchema).optional(),
  instanceConfigSchema: InstanceConfigSchema.optional(),
});
export type OspManifest = z.infer<typeof OspManifestSchema>;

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

export const DeviceStateSchema = z.enum(["available", "leased", "busy", "offline"]);
export type DeviceState = z.infer<typeof DeviceStateSchema>;

export const DeviceCapabilitiesSchema = z.object({
  platform: PlatformKindSchema,
  codecs: z.array(DeviceCodecSchema).min(1),
  inputs: z.array(DeviceInputCapabilitySchema),
  nativeWidth: z.number().int().nonnegative(),
  nativeHeight: z.number().int().nonnegative(),
});
export type DeviceCapabilities = z.infer<typeof DeviceCapabilitiesSchema>;

export const DeviceTransportScopeSchema = z.enum(["local", "network"]);
export type DeviceTransportScope = z.infer<typeof DeviceTransportScopeSchema>;

export const DeviceDTOSchema = z.object({
  id: DeviceIdSchema,
  pluginId: PluginIdSchema.optional(),
  name: z.string().min(1),
  platform: PlatformKindSchema,
  state: DeviceStateSchema,
  transportScope: DeviceTransportScopeSchema.optional(),
  deletable: z.boolean().optional(),
  stale: z.boolean().optional(),
  capabilities: DeviceCapabilitiesSchema,
  meta: z.record(z.unknown()).optional(),
});
export type DeviceDTO = z.infer<typeof DeviceDTOSchema>;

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
]);
export type DeviceInputEvent = z.infer<typeof DeviceInputEventSchema>;

export const DeviceInputBatchRequestSchema = z.object({
  events: z.array(DeviceInputEventSchema).min(1),
  expectedGeneration: GenerationIdSchema.optional(),
});
export type DeviceInputBatchRequest = z.infer<typeof DeviceInputBatchRequestSchema>;

export const DeviceInputRequestSchema = z.union([
  DeviceInputBatchRequestSchema,
  DeviceInputEventSchema,
]);
export type DeviceInputRequest = z.infer<typeof DeviceInputRequestSchema>;

export const DeviceInputResponseSchema = z.object({
  ok: z.literal(true),
  generation: GenerationIdSchema.optional(),
  observedAlert: z.string().optional(),
});
export type DeviceInputResponse = z.infer<typeof DeviceInputResponseSchema>;

// Tools & Toolkits

export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  params: z.record(z.unknown()).default({}),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(OSP_TIMEOUTS_MS.TOOL_MAX)
    .default(OSP_TIMEOUTS_MS.TOOL_DEFAULT),
  readOnly: z.boolean().default(false),
  idempotent: z.boolean().default(false),
  isSetupTool: z.boolean().optional(),
  metaArgBindings: z.record(z.string()).optional(),
});
export type ToolSpec = z.infer<typeof ToolSpecSchema>;

export const ToolkitSpecSchema = z.object({
  toolkitId: z.string().min(1),
  promptInstructions: z.string().optional(),
  splitterHints: z.array(z.string()).optional(),
  tools: z.array(ToolSpecSchema),
});
export type ToolkitSpec = z.infer<typeof ToolkitSpecSchema>;

export const DeviceToolsResponseSchema = z.object({
  toolkits: z.array(ToolkitSpecSchema),
});
export type DeviceToolsResponse = z.infer<typeof DeviceToolsResponseSchema>;

export const ToolCallRequestSchema = z.object({
  args: z.record(z.unknown()).default({}),
  screenSize: z
    .object({
      width: z.number().int().nonnegative(),
      height: z.number().int().nonnegative(),
    })
    .optional(),
  generation: GenerationIdSchema.optional(),
});
export type ToolCallRequest = z.infer<typeof ToolCallRequestSchema>;

export const ToolCallResponseSchema = z.object({
  ok: z.boolean(),
  summary: z.string().optional(),
  data: z.record(z.unknown()).optional(),
  error: z.string().nullable().optional(),
  fatal: z.boolean().optional(),
});
export type ToolCallResponse = z.infer<typeof ToolCallResponseSchema>;

// Stream JSON control frames

export const StreamGenerationEventSchema = z.object({
  type: z.literal("generation"),
  generation: GenerationIdSchema,
  currentUrl: z.string().optional(),
});
export type StreamGenerationEvent = z.infer<typeof StreamGenerationEventSchema>;

export const StreamKeyframeRequestSchema = z.object({
  type: z.literal("request_keyframe"),
});
export type StreamKeyframeRequest = z.infer<typeof StreamKeyframeRequestSchema>;

export const StreamCodecControlSchema = z.object({
  type: z.literal("mode"),
  codec: DeviceCodecSchema,
});
export type StreamCodecControl = z.infer<typeof StreamCodecControlSchema>;

export const StreamVisualCueEventSchema = z.object({
  type: z.literal("visual_cue"),
  kind: z.enum(["tap", "swipe"]),
  x: z.number(),
  y: z.number(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  nx: z.number(),
  ny: z.number(),
  nx2: z.number().optional(),
  ny2: z.number().optional(),
  frameWidth: z.number().int().positive(),
  frameHeight: z.number().int().positive(),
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

export const SpawnProviderManifestSchema = z.object({
  ...BasePluginFileManifestFields,
  mode: z.literal("spawn-provider"),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  envPassthrough: z.array(z.string()).optional(),
  readyTimeoutMs: z.number().int().positive().default(OSP_TIMEOUTS_MS.SPAWN_READY_DEFAULT),
});
export type SpawnProviderManifest = z.infer<typeof SpawnProviderManifestSchema>;

export const HttpProviderManifestSchema = z.object({
  ...BasePluginFileManifestFields,
  mode: z.literal("http-provider"),
  baseUrl: z.string().url(),
  tokenEnv: z.string().min(1).optional(),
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
  baseUrl: z.string().url(),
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

// In-process plugin host contract (OSP v1 section 6.3)

export interface PluginLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface HostResumeEvent {
  reason: "wake" | "network_shift";
}

export interface InProcessPluginContext {
  readonly dataDir: string;
  readonly configDir: string;
  readonly logger: PluginLogger;
  readonly onHostResume?: (listener: (ev: HostResumeEvent) => Promise<void> | void) => () => void;
}

export interface OspPluginErrorOptions {
  status: number;
  errorCode: string;
  message: string;
  outcomeUnknown?: boolean;
  generation?: number;
  fieldErrors?: Record<string, string>;
}

/** Shared structured error across Core and in-process OSP v1 plugins. */
export class OspPluginError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly outcomeUnknown: boolean;
  readonly generation?: number;
  readonly fieldErrors?: Record<string, string>;

  constructor(opts: OspPluginErrorOptions) {
    super(opts.message);
    this.name = "OspPluginError";
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.outcomeUnknown = Boolean(opts.outcomeUnknown);
    this.generation = opts.generation;
    this.fieldErrors = opts.fieldErrors;
  }
}

export interface OspCallOptions {
  signal?: AbortSignal;
  /** Optional per-call timeout override in ms (clamped <= 240_000 for tools). */
  timeoutMs?: number;
}

export interface OspStreamSink {
  sendBinary(frame: Uint8Array): void;
  sendJson(message: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}

export interface OspStreamSession {
  handleInput?(event: DeviceInputEvent, options?: OspCallOptions): Promise<void> | void;
  handleBinaryInput?(packet: Uint8Array, options?: OspCallOptions): Promise<void> | void;
  handleControl?(message: Record<string, unknown>): Promise<void> | void;
  requestKeyframe?(): Promise<void> | void;
  close(): Promise<void> | void;
}

export interface OspDevicePlugin {
  readonly manifest: OspManifest;
  listDevices(options?: OspCallOptions): Promise<DeviceDTO[]>;
  lease(
    deviceId: DeviceId,
    req: DeviceLeaseRequest,
    options?: OspCallOptions,
  ): Promise<DeviceLeaseResponse>;
  releaseLease(deviceId: DeviceId, options?: OspCallOptions): Promise<void>;
  screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse>;
  createDevice?(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO>;
  deleteDevice?(deviceId: DeviceId, options?: OspCallOptions): Promise<void>;
  sendInput(
    deviceId: DeviceId,
    events: DeviceInputEvent[],
    expectedGeneration?: GenerationId,
    options?: OspCallOptions,
  ): Promise<DeviceInputResponse>;
  listTools(deviceId: DeviceId, options?: OspCallOptions): Promise<ToolkitSpec[]>;
  callTool(
    deviceId: DeviceId,
    toolkitId: string,
    toolName: string,
    req: ToolCallRequest,
    options?: OspCallOptions,
  ): Promise<ToolCallResponse>;
  openStream(
    deviceId: DeviceId,
    sink: OspStreamSink,
    options?: OspCallOptions,
  ): Promise<OspStreamSession>;
  stop(): Promise<void>;
}

export type CreateInProcessPlugin = (
  ctx: InProcessPluginContext,
) => Promise<OspDevicePlugin> | OspDevicePlugin;

export type OspDeviceKey = `${PluginId}:${DeviceId}`;
