import { z } from "zod";
import { CapabilitiesSnapshotSchema } from "./capabilities.ts";
import { AskUserRequestSchema, InteractionModeSchema, RunOutcomeSchema } from "./chat.ts";
import { BuildChannelSchema, DeviceIdSchema, PluginIdSchema } from "./common.ts";

/** Frozen CLI exit codes (synced with `skills/anyscreendive/SKILL.md`). */
export const CLI_EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  NEEDS_INPUT: 3,
} as const;
export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export const TaskStatusSchema = z.enum([
  "idle",
  "running",
  "passed",
  "failed",
  "inconclusive",
  "stopped",
  "needs_input",
  "error",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskRunRequestSchema = z.object({
  pluginId: PluginIdSchema.optional(),
  deviceId: DeviceIdSchema.optional(),
  prompt: z.string().optional(),
  url: z.string().optional(),
  sessionId: z.string().optional(),
  answer: z.string().optional(),
  newSession: z.boolean().optional(),
  force: z.boolean().optional(),
  async: z.boolean().optional(),
  timeoutSec: z.number().positive().optional(),
  interactionMode: InteractionModeSchema.default("non_interactive"),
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
