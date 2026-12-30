import { z } from "zod";
import { DeviceIdSchema, PluginIdSchema } from "./common.ts";
import { LoadedPluginStatusSchema } from "./capabilities.ts";

/** Discriminated union of incremental control events pushed over `WS /ws/control`. */
export const ControlEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("capabilities_changed") }),
  z.object({
    type: z.literal("devices_changed"),
    pluginId: PluginIdSchema.optional(),
  }),
  z.object({
    type: z.literal("plugins_changed"),
    pluginId: PluginIdSchema.optional(),
    status: LoadedPluginStatusSchema.optional(),
  }),
  z.object({ type: z.literal("skills_changed") }),
  z.object({
    type: z.literal("reports_changed"),
    runId: z.string().optional(),
    pluginId: PluginIdSchema.optional(),
    deviceId: DeviceIdSchema.optional(),
  }),
  z.object({
    type: z.literal("task_updated"),
    pluginId: PluginIdSchema,
    deviceId: DeviceIdSchema,
    taskId: z.string().nullable(),
    status: z.string(),
    isTerminal: z.boolean(),
    isDeviceUIAutomationRunning: z.boolean(),
    intentText: z.string().nullable(),
    actionText: z.string().nullable(),
    harnessStatus: z.string().nullable(),
    stagesPassed: z.number().int(),
    totalStages: z.number().int(),
    tickCount: z.number().int(),
    startedAtMs: z.number().nullable(),
    busyDeviceKeys: z.array(z.string()),
  }),
  z.object({
    type: z.literal("control_snapshot"),
    busyDeviceKeys: z.array(z.string()),
  }),
  z.object({
    type: z.literal("busy_devices_changed"),
    busyDeviceKeys: z.array(z.string()),
  }),
  z.object({
    type: z.literal("host_wake_jump"),
    reason: z.enum(["wake", "network_shift"]).default("wake"),
    jumpMs: z.number().optional(),
    detectedAt: z.string().optional(),
  }),
  z.object({
    type: z.literal("log"),
    category: z.string(),
    level: z.enum(["info", "warn", "error"]),
    message: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("custom"),
    event: z.string().min(1),
    data: z.record(z.unknown()).optional(),
  }),
]);
export type ControlEvent = z.infer<typeof ControlEventSchema>;
