import type { Hono } from "hono";
import type {
  AppDescriptor,
  CapabilitiesSnapshot,
  CoreEndpointInfo,
  DeviceId,
  GenerationId,
  PluginId,
  TlsTier,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import type { SettingsStore } from "../config/settings.ts";
import type { HostToolDefinition, HostToolsContext } from "../pi/host-tools.ts";
import type { PluginExtensionRegistry } from "../plugins/registry.ts";
import type { CoreLogger } from "../shared/utils.ts";
import type { SkydiveLlmConfig } from "../skydive/runner.ts";
import type {
  ChatSocketTarget,
  CoreWsHub,
  CustomWsUpgradeContext,
  CustomWsUpgradeHandler,
  RegisterWsUpgradeOptions,
  SocketAuthMeta,
} from "./ws-hub.ts";

export type { CustomWsUpgradeContext, SocketAuthMeta };

export interface DeviceActivitySnapshot {
  readonly viewers: number;
  readonly tasks: number;
  readonly activeSessions: number;
}

/**
 * Narrow read-only context passed to server extension hooks.
 * Deliberately excludes pre-auth middleware hooks so auth remains fail-closed.
 */
export interface CoreExtensionContext {
  readonly paths: CorePaths;
  readonly pluginRegistry: PluginExtensionRegistry;
  readonly settingsStore: SettingsStore;
  readonly wsHub: CoreWsHub;
  readonly logger: CoreLogger;
  getEndpointInfo(): CoreEndpointInfo;
  getDeviceActivity(pluginId: string, deviceId: string): DeviceActivitySnapshot;
  triggerHostResume(reason: "wake" | "network_shift"): Promise<void>;
  getTlsStatus?(): {
    tlsEnabled: boolean;
    tlsTier: TlsTier;
    caAvailable: boolean;
    caFingerprintSha256: string | null;
    caPemSha256?: string | null;
    publicUrls: readonly string[];
  };
  getAuthFlags?(): { passwordConfigured: boolean; setupRequired: boolean };
  registerWsUpgrade(handler: CustomWsUpgradeHandler, opts?: RegisterWsUpgradeOptions): () => void;
}

export interface ResolvedDeviceAlias {
  readonly pluginId: string;
  readonly deviceId: string;
}

export interface WrappedSessionFetchHandle {
  readonly fetch: typeof fetch;
  readonly flush?: () => Promise<void> | void;
  readonly dispose?: () => Promise<void> | void;
}

export interface PiSessionFetchContext {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
}

export interface PiSystemPromptContext {
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly deviceName?: string;
  readonly locale?: string;
  readonly toolNames: readonly string[];
  readonly skillNames: readonly string[];
}

export type PiOutputTrimPolicy = (input: {
  readonly toolName: string;
  readonly command?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly text: string;
}) => string | null | undefined;

export interface CorePiExtensionHooks {
  wrapSessionFetch?(
    baseFetch: typeof fetch,
    ctx: PiSessionFetchContext,
  ): Promise<WrappedSessionFetchHandle> | WrappedSessionFetchHandle;
  buildSystemPromptAppendix?(ctx: PiSystemPromptContext): Promise<string> | string;
  registerHostTools?(ctx: HostToolsContext): Promise<readonly HostToolDefinition[]> | readonly HostToolDefinition[];
  extraDeviceControlActions?(ctx: HostToolsContext): readonly string[];
  handleDeviceControlAction?(params: Readonly<Record<string, unknown>>, ctx: HostToolsContext, signal?: AbortSignal):
    Promise<Awaited<ReturnType<HostToolDefinition["execute"]>> | null | undefined>;
  diagnoseDevice?(req: { scope?: "summary" | "dom" | "full"; forceRefresh?: boolean }, ctx: HostToolsContext, signal?: AbortSignal):
    Promise<Record<string, unknown> | null | undefined>;
  filterPluginTools?(ctx: HostToolsContext, toolName: string): boolean;
  filterSessionSkill?(skillName: string, ctx: { pluginId: PluginId; platform: string; source: "plugin" | "user" }): boolean;
  resolveBashEnv?(ctx: { sessionId: string; pluginId: PluginId; deviceId: DeviceId; platform: string }):
    Promise<Readonly<Record<string, string | undefined>> | null | undefined> | Readonly<Record<string, string | undefined>> | null | undefined;
  loadAgentsFiles?(ctx: { sessionId: string; pluginId: PluginId; deviceId: DeviceId; platform: string }):
    Promise<readonly { path: string; content: string }[] | null | undefined> | readonly { path: string; content: string }[] | null | undefined;
  validateHostToolCall?(toolName: string, params: Readonly<Record<string, unknown>>, ctx: HostToolsContext):
    { ok: true } | { ok: false; code: string; error: string } | null | undefined;
  readonly outputTrimPolicy?: PiOutputTrimPolicy;
}

export interface SkydiveWebFixtureContext {
  readonly url?: string;
  readonly viewport?: string;
  readonly cookiesFile?: string;
  readonly headersFile?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly httpMockFiles?: readonly string[];
  readonly targetGeneration?: GenerationId;
}

export interface SkydiveRunOptions extends SkydiveWebFixtureContext {
  readonly prependContext?: string;
  readonly allowWriteRetry?: boolean;
  readonly retryOfRunId?: string;
  readonly retryStageIndices?: readonly number[];
  readonly retryReason?: string;
  readonly appendToRunId?: string;
  readonly segmentLabel?: string;
  readonly completedSetupTools?: readonly string[];
  readonly targetPackage?: string;
  readonly targetApp?: string;
  readonly involvedApps?: readonly string[];
  readonly preOpenApp?: boolean;
  readonly appMode?: string;
}

export interface SkydiveLaunchRequest extends SkydiveRunOptions {
  readonly runId: string;
  readonly prompt: string;
  readonly goalFile: string;
  readonly runDir: string;
  readonly runsDir: string;
  readonly splitterCacheDir?: string;
  readonly repoRoot?: string;
  readonly skydiveDir?: string;
  readonly defaultPython: string;
  readonly defaultArgv: readonly string[];
  readonly defaultEnv: Readonly<Record<string, string>>;
  readonly ospBaseUrl: string;
  readonly ospToken?: string;
  readonly ospCaCertPath?: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly maxWallSec?: number;
  readonly maxSteps?: number;
  readonly hasWriteAction?: boolean;
  readonly noSidecarAudit?: boolean;
  readonly saveVideo?: boolean;
  readonly llm: SkydiveLlmConfig;
}

export interface SkydiveLaunchOverride {
  readonly python?: string;
  readonly module?: string;
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface CoreSkydiveExtensionHooks {
  resolveLaunch?(
    req: SkydiveLaunchRequest,
  ): Promise<SkydiveLaunchOverride | null | undefined> | SkydiveLaunchOverride | null | undefined;
}

export interface CoreWsExtensionHooks {
  resolveChatWsTarget?(
    rawSegment: string,
  ): Promise<ChatSocketTarget | null | undefined> | ChatSocketTarget | null | undefined;
}

export interface AuthStatusRequestInfo {
  readonly method: string;
  readonly path: string;
  readonly authenticated: boolean;
  readonly headers: Readonly<Record<string, string>>;
}

export interface CoreExtensionHooks {
  registerPlugins?(ctx: CoreExtensionContext): Promise<void> | void;
  /** Register authenticated compatibility routes before Core's runtime routes. */
  registerPreCoreRoutes?(app: Hono, ctx: CoreExtensionContext): void;
  registerRoutes?(app: Hono, ctx: CoreExtensionContext): void;
  onReady?(ctx: CoreExtensionContext): Promise<void> | void;
  onStop?(): Promise<void> | void;
  contributeAuthStatusExtensions?(
    req: AuthStatusRequestInfo,
    info: { readonly authenticated: boolean },
  ): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined;
  contributeCapabilitiesExtensions?(
    base: CapabilitiesSnapshot,
  ): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined;
  resolveDeviceAlias?(
    alias: string,
  ): Promise<ResolvedDeviceAlias | null | undefined> | ResolvedDeviceAlias | null | undefined;
  resolveMentionContext?():
    Promise<{ mentionSources?: Record<string, unknown> | null; goldenCases?: readonly unknown[] } | null | undefined>
    | { mentionSources?: Record<string, unknown> | null; goldenCases?: readonly unknown[] } | null | undefined;
  readonly piExtension?: CorePiExtensionHooks;
  readonly skydiveExtension?: CoreSkydiveExtensionHooks;
  readonly wsExtension?: CoreWsExtensionHooks;
  readonly appCatalog?: readonly AppDescriptor[];
}
