/**
 * Optional Host Capabilities & in-process host adapter contracts for OSP v1.
 *
 * These schemas and interfaces cover optional host-level extensions
 * (`instanceConfigSchema` forms, `live-view`, `instance-profiles`, host resume
 * hooks, and the `OspDevicePlugin` adapter interface) rather than the four core
 * OSP v1 device primitives (lifecycle/manifest, stream/screenshot, input, tools).
 */

import { z } from "zod";
import {
  HttpUrlSchema,
  IsoTimestampUtcSchema,
  isSafeSecretEnvName,
  type DeviceId,
  type GenerationId,
} from "./common.ts";
import type {
  DeviceDTO,
  DeviceInputEvent,
  DeviceInputResponse,
  DeviceLeaseRequest,
  DeviceLeaseResponse,
  DeviceScreenshotResponse,
  OspManifest,
} from "./osp.ts";
import type { ToolCallRequest, ToolCallResponse, ToolProgressEvent, ToolkitSpec } from "./osp-tools.ts";

// Optional host extension: flat instanceConfigSchema subset (no nested objects or arrays)

export const InstanceConfigFormatSchema = z.enum(["hostname", "uri", "secret"]);
export type InstanceConfigFormat = z.infer<typeof InstanceConfigFormatSchema>;

const InstanceConfigStringPropertySchema = z.object({
  type: z.literal("string"),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.string().optional(),
  enum: z.array(z.string()).min(1).optional(),
  enumLabels: z.array(z.string()).optional(),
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
  enumLabels: z.array(z.string()).optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
});

const InstanceConfigBooleanPropertySchema = z.object({
  type: z.literal("boolean"),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.boolean().optional(),
  enum: z.array(z.boolean()).min(1).optional(),
  enumLabels: z.array(z.string()).optional(),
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

export const OspInstanceSchemaResponseSchema = z.object({
  ok: z.literal(true).optional(),
  instanceConfigSchema: InstanceConfigSchema.nullable(),
});
export type OspInstanceSchemaResponse = z.infer<typeof OspInstanceSchemaResponseSchema>;

const HOSTNAME_REGEX = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/;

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
      if (typeof input[envKey] !== "string" || !isSafeSecretEnvName(input[envKey])) {
        fieldErrors[envKey] = "Must be an allowed secret environment variable name (e.g. *_API_KEY, *_PASSWORD)";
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

// Optional host extension: live-view

export const DeviceLiveViewStateSchema = z.enum(["ready", "preparing", "unavailable"]);
export type DeviceLiveViewState = z.infer<typeof DeviceLiveViewStateSchema>;

export const DeviceLiveViewSchema = z.object({
  path: z.string().min(1),
  state: DeviceLiveViewStateSchema,
  error: z.string().max(240).optional(),
});
export type DeviceLiveView = z.infer<typeof DeviceLiveViewSchema>;

export const OspLiveViewEndpointSchema = z.object({
  state: DeviceLiveViewStateSchema,
  upstreamOrigin: HttpUrlSchema.optional(),
  basePath: z.string().min(1).optional(),
  injectHeadHtml: z.string().max(16_384).optional(),
  error: z.string().max(240).optional(),
});
export type OspLiveViewEndpoint = z.infer<typeof OspLiveViewEndpointSchema>;

// Optional host extension: instance-profiles

export const OSP_PROFILE_AVATAR_MAX_CHARS = 140_000;
const PROFILE_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export const OspProfileAvatarDataUrlSchema = z
  .string()
  .max(OSP_PROFILE_AVATAR_MAX_CHARS, `Avatar data URL exceeds ${OSP_PROFILE_AVATAR_MAX_CHARS} chars`)
  .regex(PROFILE_AVATAR_DATA_URL_RE, "Avatar must be a base64 PNG, JPEG, or WebP data URL");

export const OspInstanceProfileSchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  subtitle: z.string().max(240).optional(),
  avatarDataUrl: OspProfileAvatarDataUrlSchema.optional(),
  source: z.enum(["builtin", "host", "imported"]),
  editable: z.boolean().optional(),
  deletable: z.boolean().optional(),
  defaultConfig: z.record(z.unknown()).optional(),
  updatedAt: IsoTimestampUtcSchema.optional(),
  meta: z.record(z.unknown()).optional(),
});
export type OspInstanceProfile = z.infer<typeof OspInstanceProfileSchema>;

export const OspProfileFieldOptionSchema = z.object({
  value: z.string(),
  label: z.string().min(1),
  description: z.string().optional(),
});
export type OspProfileFieldOption = z.infer<typeof OspProfileFieldOptionSchema>;

export const OspListProfilesResponseSchema = z.object({
  profiles: z.array(OspInstanceProfileSchema),
  fieldOptions: z.record(z.array(OspProfileFieldOptionSchema)).optional(),
  profileConfigSchema: InstanceConfigSchema.optional(),
});
export type OspListProfilesResponse = z.infer<typeof OspListProfilesResponseSchema>;

export const OspUpdateProfileRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  subtitle: z.string().max(240).optional(),
  avatarDataUrl: z.union([OspProfileAvatarDataUrlSchema, z.null()]).optional(),
  defaultConfig: z.record(z.unknown()).optional(),
});
export type OspUpdateProfileRequest = z.infer<typeof OspUpdateProfileRequestSchema>;

export const OspUpdateProfileResponseSchema = z.object({
  ok: z.literal(true),
  profile: OspInstanceProfileSchema,
});
export type OspUpdateProfileResponse = z.infer<typeof OspUpdateProfileResponseSchema>;

export const OspProfileImportInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  directoryName: z.string().trim().min(1).max(64).optional(),
  accountEmail: z.string().trim().max(200).optional(),
  avatarDataUrl: OspProfileAvatarDataUrlSchema.optional(),
  sourceHost: z.string().trim().max(160).optional(),
  cookies: z.array(z.record(z.unknown())),
});
export type OspProfileImportInput = z.infer<typeof OspProfileImportInputSchema>;

export const OspImportProfilesRequestSchema = z.object({
  profiles: z.array(OspProfileImportInputSchema).min(1).max(64),
});
export type OspImportProfilesRequest = z.infer<typeof OspImportProfilesRequestSchema>;

export const OspImportProfilesResponseSchema = z.object({
  ok: z.literal(true),
  profiles: z.array(OspInstanceProfileSchema),
  importedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
});
export type OspImportProfilesResponse = z.infer<typeof OspImportProfilesResponseSchema>;

// In-process plugin host contract (OSP v1 section 6.3)

export interface PluginLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export const HostResumeEventSchema = z.object({
  reason: z.enum(["wake", "network_shift"]),
});
export type HostResumeEvent = z.infer<typeof HostResumeEventSchema>;

export interface InProcessPluginContext {
  readonly dataDir: string;
  readonly configDir: string;
  readonly logger: PluginLogger;
  readonly onHostResume?: (listener: (ev: HostResumeEvent) => Promise<void> | void) => () => void;
  readonly notifyDevicesChanged?: () => void;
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
  /** Optional streaming progress callback for long-running tool calls. */
  onProgress?: (ev: ToolProgressEvent) => void;
}

export interface OspResolveLiveViewOptions extends OspCallOptions {
  readonly ensureStarted?: boolean;
}

export interface ScreenshotOptions extends OspCallOptions {
  /** Optional target maximum edge in pixels (clamped 64..4096) for direct driver downscaling. */
  readonly maxEdge?: number;
  /** Optional target JPEG quality (clamped 10..100) for direct driver encoding. */
  readonly quality?: number;
}

export function normalizeScreenshotOptions(raw?: {
  readonly maxEdge?: unknown;
  readonly quality?: unknown;
}): { readonly maxEdge?: number; readonly quality?: number } {
  if (!raw) return {};
  const parseBoundedInt = (val: unknown, min: number, max: number): number | undefined => {
    const n = typeof val === "number" ? val : typeof val === "string" && val.trim() ? Number(val) : Number.NaN;
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const maxEdge = parseBoundedInt(raw.maxEdge, 64, 4096);
  const quality = parseBoundedInt(raw.quality, 10, 100);
  return {
    ...(maxEdge !== undefined ? { maxEdge } : {}),
    ...(quality !== undefined ? { quality } : {}),
  };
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
  screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse>;
  createDevice?(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO>;
  deleteDevice?(deviceId: DeviceId, options?: OspCallOptions): Promise<void>;
  listProfiles?(options?: OspCallOptions): Promise<OspListProfilesResponse>;
  importProfiles?(
    profiles: readonly OspProfileImportInput[],
    options?: OspCallOptions,
  ): Promise<OspImportProfilesResponse>;
  updateProfile?(
    profileId: string,
    patch: OspUpdateProfileRequest,
    options?: OspCallOptions,
  ): Promise<OspUpdateProfileResponse>;
  deleteProfile?(profileId: string, options?: OspCallOptions): Promise<void>;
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
  resolveLiveView?(
    deviceId: DeviceId,
    options?: OspResolveLiveViewOptions,
  ): Promise<OspLiveViewEndpoint | null>;
  onHostResume?(ev: HostResumeEvent): Promise<void> | void;
  stop(): Promise<void>;
}

export type CreateInProcessPlugin = (
  ctx: InProcessPluginContext,
) => Promise<OspDevicePlugin> | OspDevicePlugin;
