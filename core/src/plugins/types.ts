import { z } from "zod";
import {
  PluginFileManifestSchema,
  PluginIdSchema,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type LoadedPluginStatus,
  type OspCallOptions,
  type OspManifest,
  type OspStreamSession,
  type OspStreamSink,
  type PluginId,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";

export type {
  DeviceDTO,
  DeviceId,
  DeviceInputEvent,
  DeviceInputResponse,
  DeviceLeaseRequest,
  DeviceLeaseResponse,
  DeviceScreenshotResponse,
  GenerationId,
  LoadedPluginStatus,
  OspCallOptions,
  OspManifest,
  OspStreamSession,
  OspStreamSink,
  PluginId,
  ToolCallRequest,
  ToolCallResponse,
  ToolkitSpec,
};

/**
 * Uniform L3 driver port implemented identically by `in-process`, `spawn-provider`,
 * and `http-provider` plugins (1:1 with the 4 OSP v1 primitives).
 */
export interface DeviceDriverPort {
  readonly pluginId: PluginId;
  readonly providerKind: "in-process" | "spawn-provider" | "http-provider";
  readonly isLoopback: boolean;
  getManifest(options?: OspCallOptions): Promise<OspManifest>;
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

export class OspHttpError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly outcomeUnknown: boolean;
  readonly generation?: number;
  readonly fieldErrors?: Record<string, string>;

  constructor(opts: {
    status: number;
    errorCode: string;
    message: string;
    outcomeUnknown?: boolean;
    generation?: number;
    fieldErrors?: Record<string, string>;
  }) {
    super(opts.message);
    this.name = "OspHttpError";
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.outcomeUnknown = Boolean(opts.outcomeUnknown);
    this.generation = opts.generation;
    this.fieldErrors = opts.fieldErrors;
  }
}

export class PluginTimeoutError extends OspHttpError {
  constructor(errorCode: "PLUGIN_TIMEOUT" | "TOOL_TIMEOUT", message: string) {
    super({ status: 504, errorCode, message, outcomeUnknown: true });
    this.name = "PluginTimeoutError";
  }
}

export interface SpawnedChildRecord {
  readonly pid: number;
  readonly pgid: number | null;
  readonly startToken: string;
  readonly cmdHash: string;
  readonly kind: "spawn-provider";
  readonly pluginId: PluginId;
}

export interface PluginLifecycleHooks {
  onChildSpawned?(record: SpawnedChildRecord): Promise<void> | void;
  onChildExited?(pid: number): Promise<void> | void;
  onDeviceEvicted?(pluginId: PluginId, deviceId: DeviceId): void;
  onDevicesUpdated?(pluginId: PluginId, devices: DeviceDTO[], stale: boolean): void;
  onPluginStatusChanged?(pluginId: PluginId, status: LoadedPluginStatus, error?: string): void;
}

export interface PluginSkillDocument {
  readonly name: string;
  readonly markdown: string;
  readonly sourcePath?: string;
}

export const PluginsConfigFileSchema = z.object({
  plugins: z.array(
    z.union([
      z.object({ dir: z.string().min(1) }),
      PluginFileManifestSchema,
    ]),
  ),
});
export type PluginsConfigFile = z.infer<typeof PluginsConfigFileSchema>;

export const VerifiedPluginIdSchema = PluginIdSchema;
