import { z } from "zod";

export const ANYSCREENDIVE_APP_NAME = "anyscreendive" as const;

export const DEFAULT_PORTS = {
  release: 19627,
  dev: 19628,
} as const;

export const APP_CONTROL_TOKEN_HEADER = "X-AnyScreenDive-Token" as const;
export const SESSION_COOKIE_NAME = "anyscreendive_session" as const;
export const OSP_TOKEN_ENV = "ANYSCREENDIVE_OSP_TOKEN" as const;
export const PARENT_WATCHDOG_ENV = "ANYSCREENDIVE_PARENT_WATCHDOG" as const;

export const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PluginIdSchema = z
  .string()
  .regex(PLUGIN_ID_REGEX, "Expected pluginId matching ^[a-z0-9][a-z0-9-]{0,62}$")
  .brand<"PluginId">();
export type PluginId = z.infer<typeof PluginIdSchema>;

export function parsePluginId(value: string): PluginId {
  return PluginIdSchema.parse(value);
}

export const DEVICE_ID_REGEX = /^[A-Za-z0-9._:[\]-]+$/;
export const DeviceIdSchema = z
  .string()
  .regex(DEVICE_ID_REGEX, "Expected deviceId matching ^[A-Za-z0-9._:[\\]-]+$")
  .brand<"DeviceId">();
export type DeviceId = z.infer<typeof DeviceIdSchema>;

export function parseDeviceId(value: string): DeviceId {
  return DeviceIdSchema.parse(value);
}

export const PTS_53_MASK = 0x001f_ffff_ffff_ffffn;
export const PTS_53_MAX = 0x001f_ffff_ffff_ffff;

export const Pts53Schema = z
  .number()
  .int()
  .min(0)
  .max(PTS_53_MAX, "Expected 53-bit unsigned safe integer PTS")
  .brand<"Pts53">();
export type Pts53 = z.infer<typeof Pts53Schema>;

export function parsePts53(value: number): Pts53 {
  return Pts53Schema.parse(value);
}

export const GenerationIdSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .brand<"GenerationId">();
export type GenerationId = z.infer<typeof GenerationIdSchema>;

export function parseGenerationId(value: number): GenerationId {
  return GenerationIdSchema.parse(value);
}

export const WHOLE_SECOND_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const RFC3339_UTC_ISO_REGEX =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|\+00:00)$/;

export const IsoTimestampUtcSchema = z
  .string()
  .regex(
    RFC3339_UTC_ISO_REGEX,
    "Expected RFC 3339 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.frac](Z|+00:00))",
  )
  .transform((value) => `${value.slice(0, 19)}Z`)
  .refine((value) => {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return false;
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z") === value;
  }, "Expected valid calendar UTC ISO8601 timestamp")
  .brand<"IsoTimestampUtc">();
export type IsoTimestampUtc = z.infer<typeof IsoTimestampUtcSchema>;

export function parseIsoTimestampUtc(value: string): IsoTimestampUtc {
  return IsoTimestampUtcSchema.parse(value);
}

export function toIsoTimestampUtc(input: Date | number | string = new Date()): IsoTimestampUtc {
  const date = input instanceof Date ? input : new Date(input);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid date input for toIsoTimestampUtc: ${String(input)}`);
  }
  const truncatedMs = Math.floor(ms / 1000) * 1000;
  return new Date(truncatedMs).toISOString().replace(/\.\d{3}Z$/, "Z") as IsoTimestampUtc;
}

export const BuildChannelSchema = z.enum(["release", "dev"]);
export type BuildChannel = z.infer<typeof BuildChannelSchema>;

export const HostOSSchema = z.enum(["darwin", "win32", "linux"]);
export type HostOS = z.infer<typeof HostOSSchema>;

export const HostArchSchema = z.enum(["arm64", "x64"]);
export type HostArch = z.infer<typeof HostArchSchema>;

export const STANDARD_PLATFORMS = ["android", "ios", "harmony", "web", "desktop"] as const;
export const StandardPlatformSchema = z.enum(STANDARD_PLATFORMS);
export type StandardPlatform = z.infer<typeof StandardPlatformSchema>;

/** Open platform string per OSP v1; recommended values are in STANDARD_PLATFORMS. */
export const PlatformKindSchema = z.string().min(1);
export type PlatformKind = z.infer<typeof PlatformKindSchema>;

export const CORE_ERROR_CODES = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN_ORIGIN: "FORBIDDEN_ORIGIN",
  INVALID_HOST: "INVALID_HOST",
  INVALID_TICKET: "INVALID_TICKET",
  NOT_FOUND: "NOT_FOUND",
  BAD_REQUEST: "BAD_REQUEST",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  DEVICE_BUSY: "DEVICE_BUSY",
  DISK_LOW: "DISK_LOW",
  UNSUPPORTED_OSP_VERSION: "UNSUPPORTED_OSP_VERSION",
  INVALID_INSTANCE_CONFIG: "INVALID_INSTANCE_CONFIG",
  NOT_DELETABLE: "NOT_DELETABLE",
  PLUGIN_TIMEOUT: "PLUGIN_TIMEOUT",
  TOOL_TIMEOUT: "TOOL_TIMEOUT",
  STALE_TARGET_GENERATION: "STALE_TARGET_GENERATION",
  FORBIDDEN_PLUGIN_FIELD: "FORBIDDEN_PLUGIN_FIELD",
  REMOTE_PLUGIN_HOST_NOT_ALLOWED: "REMOTE_PLUGIN_HOST_NOT_ALLOWED",
  PLUGIN_ID_CONFLICT: "PLUGIN_ID_CONFLICT",
  DEVICE_NOT_READY: "DEVICE_NOT_READY",
  BROWSER_NOT_FOUND: "BROWSER_NOT_FOUND",
  PLUGIN_NOT_FOUND: "PLUGIN_NOT_FOUND",
  DEVICE_NOT_FOUND: "DEVICE_NOT_FOUND",
  INCOMPATIBLE_DEVICE_KIND: "INCOMPATIBLE_DEVICE_KIND",
  SESSION_ACTIVE_ON_OTHER_DEVICE: "SESSION_ACTIVE_ON_OTHER_DEVICE",
} as const;
export type CoreErrorCode = (typeof CORE_ERROR_CODES)[keyof typeof CORE_ERROR_CODES];

export const SAFE_ENV_NAME_SYNTAX_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const DENIED_ENV_NAME_RE =
  /^(?:AWS_|GITHUB_|GH_|GITLAB_|NPM_|DOCKER_|KUBE|SSH_|GCP_|GOOGLE_APPLICATION_CREDENTIALS|AZURE_CLIENT_|STRIPE_|SLACK_|DATABASE_|PGPASSWORD|MYSQL_|REDIS_|HOME$|PATH$|USER$|SHELL$|TOKEN$)/;
export const ALLOWED_ENV_NAME_PREFIX_RE =
  /^(?:ANYSCREENDIVE_|ASD_|OPENAI_|ANTHROPIC_|DEEPSEEK_|OLLAMA_|GEMINI_|GOOGLE_|OPENROUTER_|AZURE_OPENAI_|LLM_|VNC_)/;
export const ALLOWED_ENV_NAME_SUFFIX_RE = /(?:_API_KEY|_PASSWORD)$/;

export function isSafeSecretEnvName(name: string): boolean {
  if (!SAFE_ENV_NAME_SYNTAX_RE.test(name)) return false;
  if (DENIED_ENV_NAME_RE.test(name)) return false;
  return ALLOWED_ENV_NAME_PREFIX_RE.test(name) || ALLOWED_ENV_NAME_SUFFIX_RE.test(name);
}

export const SafeSecretEnvNameSchema = z
  .string()
  .refine(
    isSafeSecretEnvName,
    "Environment variable name must match safe secret naming rules (e.g. *_API_KEY, *_PASSWORD) and must not reference host credentials",
  );

export const HttpUrlSchema = z
  .string()
  .url()
  .refine((raw) => {
    try {
      const protocol = new URL(raw).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Expected http:// or https:// URL");

export const TlsTierSchema = z.enum(["custom", "acme", "tailscale", "local-ca", "off"]);
export type TlsTier = z.infer<typeof TlsTierSchema>;

export const CoreEndpointInfoSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  version: z.string().min(1),
  coreVersion: z.string().min(1),
  coreBuild: z.string().min(1),
  channel: BuildChannelSchema,
  bindHost: z.string().min(1).default("127.0.0.1"),
  protocol: z.enum(["http", "https"]).optional(),
  caCertPath: z.string().min(1).optional(),
  publicUrls: z.array(z.string().min(1)).optional(),
  tlsTier: TlsTierSchema.optional(),
  startToken: z.string().min(1).optional(),
  startedAt: IsoTimestampUtcSchema,
});
export type CoreEndpointInfo = z.infer<typeof CoreEndpointInfoSchema>;

export const AuthSessionRequestSchema = z
  .object({
    password: z.string().min(1).optional(),
    token: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.password || v.token), {
    message: "Either password or token is required.",
  });
export type AuthSessionRequest = z.infer<typeof AuthSessionRequestSchema>;

export const SetupPasswordRequestSchema = z.object({
  password: z.string(),
  confirmPassword: z.string(),
});
export type SetupPasswordRequest = z.infer<typeof SetupPasswordRequestSchema>;

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string(),
  confirmPassword: z.string(),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const AuthStatusResponseSchema = z.object({
  ok: z.literal(true),
  authenticated: z.boolean(),
  tlsEnabled: z.boolean(),
  tlsTier: TlsTierSchema,
  caAvailable: z.boolean(),
  caCertUrl: z.string().nullable(),
  caFingerprintSha256: z.string().nullable().optional(),
  passwordConfigured: z.boolean().optional(),
  setupRequired: z.boolean().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;

export const EventLoopDelayStatsSchema = z.object({
  min: z.number().nonnegative(),
  mean: z.number().nonnegative(),
  max: z.number().nonnegative(),
  p50: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  p99: z.number().nonnegative(),
});
export type EventLoopDelayStats = z.infer<typeof EventLoopDelayStatsSchema>;

export const CoreHealthResponseSchema = z.object({
  ok: z.literal(true),
  pid: z.number().int().positive(),
  port: z.number().int().min(0).max(65535),
  channel: BuildChannelSchema,
  version: z.string().min(1),
  coreVersion: z.string().min(1),
  build: z.string().min(1),
  coreBuild: z.string().min(1),
  startedAt: IsoTimestampUtcSchema,
  uptimeSec: z.number().nonnegative(),
  rssMB: z.number().nonnegative(),
  heapUsedMB: z.number().nonnegative(),
  piLoaded: z.boolean(),
  activeTasks: z.number().int().nonnegative(),
  activeLeases: z.number().int().nonnegative(),
  attachedClients: z.number().int().nonnegative(),
  activePlugins: z.number().int().nonnegative(),
  onlineDeviceCount: z.number().int().nonnegative(),
  eventLoopDelayMs: EventLoopDelayStatsSchema,
});
export type CoreHealthResponse = z.infer<typeof CoreHealthResponseSchema>;

export const ApiErrorResponseSchema = z.object({
  ok: z.literal(false),
  errorCode: z.string().min(1),
  error: z.string().min(1),
  outcomeUnknown: z.boolean().optional(),
  generation: GenerationIdSchema.optional(),
  fieldErrors: z.record(z.string()).optional(),
  details: z.unknown().optional(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
