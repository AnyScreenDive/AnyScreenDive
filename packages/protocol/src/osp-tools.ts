import { z } from "zod";
import { GenerationIdSchema } from "./common.ts";

export const OSP_TOOL_DEFAULT_TIMEOUT_MS = 30_000;
export const OSP_TOOL_MAX_TIMEOUT_MS = 240_000;

export const ToolDiagnosticRoleSchema = z.enum(["dom_locate", "device_info", "foreground_app"]);
export type ToolDiagnosticRole = z.infer<typeof ToolDiagnosticRoleSchema>;

export const ToolWebFixtureRoleSchema = z.enum(["cookies", "storage", "headers", "http_mock"]);
export type ToolWebFixtureRole = z.infer<typeof ToolWebFixtureRoleSchema>;

export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  params: z.record(z.unknown()).default({}),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(OSP_TOOL_MAX_TIMEOUT_MS)
    .default(OSP_TOOL_DEFAULT_TIMEOUT_MS),
  readOnly: z.boolean().default(false),
  idempotent: z.boolean().default(false),
  writeAction: z.boolean().optional(),
  isSetupTool: z.boolean().optional(),
  metaArgBindings: z.record(z.string()).optional(),
  acceptsScreenSize: z.boolean().optional(),
  diagnosticRole: ToolDiagnosticRoleSchema.optional(),
  webFixtureRole: ToolWebFixtureRoleSchema.optional(),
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
  expectedGeneration: GenerationIdSchema.optional(),
  idempotencyKey: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});
export type ToolCallRequest = z.infer<typeof ToolCallRequestSchema>;

export const ToolContentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    mimeType: z.string().min(1),
    dataBase64: z.string(),
    label: z.string().optional(),
  }),
  z.object({
    type: z.literal("artifact"),
    name: z.string().min(1),
    mimeType: z.string().min(1),
    path: z.string().optional(),
    uri: z.string().optional(),
    byteSize: z.number().int().nonnegative().optional(),
  }),
]);
export type ToolContentBlock = z.infer<typeof ToolContentBlockSchema>;

export const ToolProgressEventSchema = z.object({
  text: z.string(),
  percent: z.number().min(0).max(100).optional(),
  phase: z.string().optional(),
});
export type ToolProgressEvent = z.infer<typeof ToolProgressEventSchema>;

export const OSP_TOOL_ERROR_CODES = {
  CAPABILITY_UNSUPPORTED: "CAPABILITY_UNSUPPORTED",
} as const;
export type OspToolErrorCode = (typeof OSP_TOOL_ERROR_CODES)[keyof typeof OSP_TOOL_ERROR_CODES];

export const ToolCallResponseSchema = z.object({
  ok: z.boolean(),
  summary: z.string().optional(),
  data: z.record(z.unknown()).optional(),
  content: z.array(ToolContentBlockSchema).optional(),
  ledgerEntries: z.array(z.record(z.unknown())).optional(),
  errorCode: z.string().min(1).optional(),
  error: z.string().nullable().optional(),
  hint: z.string().optional(),
  outcomeUnknown: z.boolean().optional(),
  fatal: z.boolean().optional(),
});
export type ToolCallResponse = z.infer<typeof ToolCallResponseSchema>;
