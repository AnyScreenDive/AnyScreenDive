import { z } from "zod";
import { IsoTimestampUtcSchema } from "./common.ts";

export const LlmProviderKindSchema = z.enum([
  "openai-compatible",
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
 * Standard multi-provider LLM endpoint configuration.
 * `statefulKvCache` MUST be opted into explicitly (never inferred from loopback IPs).
 */
export const LlmEndpointConfigSchema = z.object({
  provider: LlmProviderKindSchema.default("openai-compatible"),
  baseUrl: z.string().url().default("https://api.openai.com/v1"),
  model: z.string().min(1).default("gpt-4o"),
  apiKeyEnv: z.string().min(1).optional(),
  apiKey: z.string().optional(),
  statefulKvCache: z.boolean().default(false),
});
export type LlmEndpointConfig = z.infer<typeof LlmEndpointConfigSchema>;

export const PiModelConfigSchema = LlmEndpointConfigSchema.extend({
  thinkingLevel: PiThinkingLevelSchema.default("high"),
});
export type PiModelConfig = z.infer<typeof PiModelConfigSchema>;

export const SkydiveModelConfigSchema = LlmEndpointConfigSchema.extend({
  dialect: SkydiveDialectSchema.default("deepseek"),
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
