import { z } from "zod";
import { HttpUrlSchema, IsoTimestampUtcSchema, SafeSecretEnvNameSchema } from "./common.ts";

export const LlmProviderKindSchema = z.enum([
  "openai-compatible",
  "openai-responses",
  "anthropic",
  "deepseek",
  "ollama",
]);
export type LlmProviderKind = z.infer<typeof LlmProviderKindSchema>;

export const SkydiveDialectSchema = z.enum(["deepseek", "qwen4"]);
export type SkydiveDialect = z.infer<typeof SkydiveDialectSchema>;

export const PiThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
export type PiThinkingLevel = z.infer<typeof PiThinkingLevelSchema>;

/**
 * Partial endpoint override with zero `.default()` values so nested `llm.pi` /
 * `llm.skydive` (and HTTP PATCH payloads) inherit `llm.default` cleanly.
 */
export const LlmEndpointOverrideSchema = z.object({
  provider: LlmProviderKindSchema.optional(),
  baseUrl: HttpUrlSchema.optional(),
  model: z.string().optional(),
  apiKeyEnv: SafeSecretEnvNameSchema.optional(),
  apiKey: z.string().optional(),
  statefulKvCache: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  headers: z.record(z.string()).optional(),
});
export type LlmEndpointOverride = z.infer<typeof LlmEndpointOverrideSchema>;

/**
 * Standard multi-provider LLM endpoint configuration.
 * `statefulKvCache` MUST be opted into explicitly (never inferred from loopback IPs).
 */
export const LlmEndpointConfigSchema = z.object({
  provider: LlmProviderKindSchema.default("openai-compatible"),
  baseUrl: HttpUrlSchema.default("https://api.openai.com/v1"),
  model: z.string().default(""),
  apiKeyEnv: SafeSecretEnvNameSchema.optional(),
  apiKey: z.string().optional(),
  statefulKvCache: z.boolean().default(false),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  headers: z.record(z.string()).optional(),
});
export type LlmEndpointConfig = z.infer<typeof LlmEndpointConfigSchema>;

export const PiModelConfigSchema = LlmEndpointOverrideSchema.extend({
  thinkingLevel: PiThinkingLevelSchema.optional(),
  availableModels: z.array(z.string().min(1)).max(200).optional(),
});
export type PiModelConfig = z.infer<typeof PiModelConfigSchema>;

export const SkydiveModelConfigSchema = LlmEndpointOverrideSchema.extend({
  dialect: SkydiveDialectSchema.optional(),
});
export type SkydiveModelConfig = z.infer<typeof SkydiveModelConfigSchema>;

export const LlmConfigSchema = z.object({
  default: LlmEndpointConfigSchema,
  pi: PiModelConfigSchema.optional(),
  skydive: SkydiveModelConfigSchema.optional(),
});
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

export const StorageQuotaConfigSchema = z.object({
  maxRuns: z.number().int().positive().default(200),
  maxBytes: z
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024 * 1024),
  minFreeBytes: z
    .number()
    .int()
    .positive()
    .default(1024 * 1024 * 1024),
});
export type StorageQuotaConfig = z.infer<typeof StorageQuotaConfigSchema>;

export const CoreSettingsSchema = z.object({
  schemaVersion: z.literal(1),
  llm: LlmConfigSchema,
  usePiHarness: z.boolean().default(true),
  allowedRemotePluginHosts: z.array(z.string()).default([]),
  storage: StorageQuotaConfigSchema.default({}),
  updatedAt: IsoTimestampUtcSchema,
});
export type CoreSettings = z.infer<typeof CoreSettingsSchema>;
