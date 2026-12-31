import { z } from "zod";
import { BuildChannelSchema, HostArchSchema, HostOSSchema, PluginIdSchema } from "./common.ts";
import { InstanceConfigSchema, OspProviderKindSchema } from "./osp.ts";

export const HostFeaturesSchema = z.object({
  hasGuiDisplay: z.boolean(),
  plugins: z.record(z.string(), z.boolean()).optional(),
});
export type HostFeatures = z.infer<typeof HostFeaturesSchema>;

export const RuntimeReadinessSchema = z.object({
  nodeVersion: z.string().min(1),
  pythonReady: z.boolean(),
  ffmpegReady: z.boolean(),
  adbReady: z.boolean(),
  scrcpyServerReady: z.boolean(),
  chromeCount: z.number().int().nonnegative(),
});
export type RuntimeReadiness = z.infer<typeof RuntimeReadinessSchema>;

export const LoadedPluginStatusSchema = z.enum(["healthy", "degraded", "failed", "stopped"]);
export type LoadedPluginStatus = z.infer<typeof LoadedPluginStatusSchema>;

export const LoadedPluginSummarySchema = z.object({
  pluginId: PluginIdSchema,
  name: z.string().min(1),
  version: z.string().min(1),
  providerKind: OspProviderKindSchema,
  status: LoadedPluginStatusSchema,
  features: z.array(z.string()).default([]),
  deviceCount: z.number().int().nonnegative(),
  skillsCount: z.number().int().nonnegative().default(0),
  instanceConfigSchema: InstanceConfigSchema.optional(),
  lastError: z.string().optional(),
});
export type LoadedPluginSummary = z.infer<typeof LoadedPluginSummarySchema>;

export const CapabilitiesSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  coreVersion: z.string().min(1),
  coreBuild: z.string().min(1),
  channel: BuildChannelSchema,
  os: HostOSSchema,
  arch: HostArchSchema,
  pid: z.number().int().positive(),
  port: z.number().int().min(0).max(65535),
  bindHost: z.string().min(1),
  features: HostFeaturesSchema,
  runtimes: RuntimeReadinessSchema,
  plugins: z.array(LoadedPluginSummarySchema).default([]),
  allowedRemotePluginHosts: z.array(z.string()).default([]),
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type CapabilitiesSnapshot = z.infer<typeof CapabilitiesSnapshotSchema>;
