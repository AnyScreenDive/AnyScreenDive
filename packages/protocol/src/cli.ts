import { z } from "zod";
import { CapabilitiesSnapshotSchema } from "./capabilities.ts";
import { AskUserRequestSchema, InteractionModeSchema, RunOutcomeSchema } from "./chat.ts";
import { BuildChannelSchema, DeviceIdSchema, GenerationIdSchema, PluginIdSchema } from "./common.ts";

/** Frozen CLI exit codes (synced with `skills/anyscreendive/SKILL.md`). */
export const CLI_EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  NEEDS_INPUT: 3,
} as const;
export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export const HostToolsModeSchema = z.enum(["full", "artifacts-only", "none"]);
export type HostToolsMode = z.infer<typeof HostToolsModeSchema>;

export const TaskStatusSchema = z.enum([
  "idle",
  "running",
  "completed",
  "failed",
  "inconclusive",
  "cancelled",
  "needs_input",
  "error",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const SESSION_ID_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
export const SessionIdSchema = z
  .string()
  .regex(SESSION_ID_REGEX, "Expected sessionId matching ^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$")
  .refine(
    (value) => !value.includes("..") && !value.includes("/") && !value.includes("\\"),
    "sessionId must not contain '..' or path separators",
  );
export type SessionId = z.infer<typeof SessionIdSchema>;

export const TaskRunRequestSchema = z.object({
  pluginId: PluginIdSchema.optional(),
  deviceId: DeviceIdSchema.optional(),
  prompt: z.string().optional(),
  url: z.string().optional(),
  sessionId: SessionIdSchema.optional(),
  answer: z.string().optional(),
  newSession: z.boolean().optional(),
  force: z.boolean().optional(),
  async: z.boolean().optional(),
  timeoutSec: z.number().positive().optional(),
  interactionMode: InteractionModeSchema.default("non_interactive"),
  hostToolsMode: HostToolsModeSchema.optional(),
  cookiesFile: z.string().min(1).optional(),
  headersFile: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  httpMockFiles: z.array(z.string().min(1)).optional(),
  targetGeneration: GenerationIdSchema.optional(),
});
export type TaskRunRequest = z.infer<typeof TaskRunRequestSchema>;

export const TaskRunResultSchema = z.object({
  ok: z.boolean(),
  status: TaskStatusSchema,
  outcome: RunOutcomeSchema.nullable().optional(),
  sessionId: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  pluginId: PluginIdSchema.nullable().optional(),
  deviceId: DeviceIdSchema.nullable().optional(),
  summary: z.string().nullable().optional(),
  pendingQuestion: AskUserRequestSchema.nullable().optional(),
  errorCode: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
});
export type TaskRunResult = z.infer<typeof TaskRunResultSchema>;

export const CliStatusReportSchema = z.object({
  ok: z.boolean(),
  channel: BuildChannelSchema,
  coreRunning: z.boolean(),
  coreVersion: z.string(),
  coreBuild: z.string(),
  runtimes: z.object({
    nodePath: z.string().nullable(),
    pythonPath: z.string().nullable(),
    adbPath: z.string().nullable(),
  }),
  capabilities: CapabilitiesSnapshotSchema.optional(),
});
export type CliStatusReport = z.infer<typeof CliStatusReportSchema>;
