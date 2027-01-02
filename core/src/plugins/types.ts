import { z } from "zod";
import {
  OspPluginError,
  PluginFileManifestSchema,
  PluginIdSchema,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceLiveView,
  type DeviceLiveViewState,
  type DeviceScreenshotResponse,
  type GenerationId,
  type HostResumeEvent,
  type LoadedPluginStatus,
  type OspCallOptions,
  type OspImportProfilesResponse,
  type OspInstanceProfile,
  type OspListProfilesResponse,
  type OspLiveViewEndpoint,
  type OspManifest,
  type OspPluginErrorOptions,
  type OspProfileFieldOption,
  type OspProfileImportInput,
  type OspResolveLiveViewOptions,
  type OspStreamSession,
  type OspUpdateProfileRequest,
  type OspUpdateProfileResponse,
  type OspStreamSink,
  type PluginId,
  type ScreenshotOptions,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";

export { OspPluginError };
export type {
  DeviceDTO,
  DeviceId,
  DeviceInputEvent,
  DeviceInputResponse,
  DeviceLeaseRequest,
  DeviceLeaseResponse,
  DeviceLiveView,
  DeviceLiveViewState,
  DeviceScreenshotResponse,
  GenerationId,
  HostResumeEvent,
  LoadedPluginStatus,
  OspCallOptions,
  OspImportProfilesResponse,
  OspInstanceProfile,
  OspListProfilesResponse,
  OspLiveViewEndpoint,
  OspManifest,
  OspPluginErrorOptions,
  OspProfileFieldOption,
  OspProfileImportInput,
  OspResolveLiveViewOptions,
  OspStreamSession,
  OspUpdateProfileRequest,
  OspUpdateProfileResponse,
  OspStreamSink,
  PluginId,
  ScreenshotOptions,
  ToolCallRequest,
  ToolCallResponse,
  ToolkitSpec,
};

/** Optional loopback-only debug target metadata exposed by local browser drivers. */
export interface LoopbackDebugEndpoint {
  readonly cdpPort: number;
  readonly activeTargetId: string | null;
  readonly isScreencasting: boolean;
}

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
  getLoopbackDebugEndpoint?(deviceId: DeviceId): LoopbackDebugEndpoint | null;
  notifyHostResume?(ev: HostResumeEvent): Promise<void>;
  stop(): Promise<void>;
}

export class OspHttpError extends OspPluginError {
  constructor(opts: OspPluginErrorOptions) {
    super(opts);
    this.name = "OspHttpError";
  }
}

export class PluginTimeoutError extends OspHttpError {
  constructor(errorCode: "PLUGIN_TIMEOUT" | "TOOL_TIMEOUT", message: string) {
    super({ status: 504, errorCode, message, outcomeUnknown: true });
    this.name = "PluginTimeoutError";
  }
}

export const PLUGIN_ID_CONFLICT_ERROR_CODE = "PLUGIN_ID_CONFLICT" as const;
export const DEVICE_NOT_READY_ERROR_CODE = "DEVICE_NOT_READY" as const;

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
  onReadyAfterRestart?(pluginId: PluginId): void;
  onPluginUnregistered?(pluginId: PluginId): void;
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
