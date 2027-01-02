import type { AppDescriptor, DeviceCapabilities, DeviceId, GenerationId, HostToolsMode, LlmEndpointConfig, PluginId } from "@anyscreendive/protocol";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../plugins/types.ts";
import type { CorePiExtensionHooks, SkydiveWebFixtureContext } from "../server/extension-types.ts";
import type { SkydiveRunCardState } from "../skydive/live-reducer.ts";
import type { SkydiveRunRequest, SkydiveRunResult } from "../skydive/runner.ts";
import type { SessionDeviceTarget } from "./host-tools.ts";
import type { AskUserRequest, InteractionMode } from "./pure-ask-user.ts";
import type { PluginSkillsBundle } from "./session-skills.ts";

export interface SessionDeviceBinding extends SessionDeviceTarget {
  readonly platform: string;
  readonly port: DeviceDriverPort;
  readonly deviceName?: string;
  readonly deviceCapabilities?: DeviceCapabilities;
  readonly deviceEnv?: Readonly<Record<string, string | undefined>>;
  readonly getGeneration?: () => GenerationId | undefined;
}

export interface SessionControllerOptions extends SessionDeviceBinding {
  readonly sessionId: string;
  readonly isNewSession?: boolean;
  readonly appCatalog?: readonly AppDescriptor[];
  readonly cwd: string;
  readonly bashCwd?: string;
  readonly sessionDir: string;
  readonly mediaRoot: string;
  readonly toolDispatcher: ToolDispatcher;
  readonly llmConfig: LlmEndpointConfig & { readonly availableModels?: readonly string[] };
  /** Optional per-turn settings hook so hot model/context/endpoint updates apply without recreating sessions. */
  readonly getLlmConfig?: () =>
    | Promise<LlmEndpointConfig & { readonly availableModels?: readonly string[] }>
    | (LlmEndpointConfig & { readonly availableModels?: readonly string[] });
  readonly thinkingLevel?: string;
  readonly interactionMode?: InteractionMode;
  readonly hostToolsMode?: HostToolsMode;
  /** Explicit host env snapshot supplied by Core server (never read from `process.env` inside `core/src/pi/`). */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowedDeviceEnvKeys?: readonly string[];
  /** Device-scoped skill provider queried strictly for `pluginId`. */
  readonly getPluginSkills?: (pluginId: PluginId) => PluginSkillsBundle | null | Promise<PluginSkillsBundle | null>;
  readonly runSkydive: (
    input: Omit<SkydiveRunRequest, "pluginId" | "deviceId" | "platform" | "signal" | "onProgress">,
    signal?: AbortSignal,
    onProgress?: (text: string, stageIndex?: number | null, stageTotal?: number | null, phase?: string) => void,
    binding?: SessionDeviceBinding,
    onCardUpdate?: (card: SkydiveRunCardState) => void,
  ) => Promise<SkydiveRunResult>;
  readonly getDefaultSkydiveConfig: () => Pick<
    SkydiveRunRequest,
    "runsDir" | "ospBaseUrl" | "ospToken" | "llm" | "repoRoot" | "pythonPath" | "baseEnv"
  > &
    SkydiveWebFixtureContext;
  readonly promptAskUser?: (
    request: AskUserRequest,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  readonly onWriteActionLatched?: () => void;
  readonly diagnoseDevice?: (binding: SessionDeviceBinding, input: { scope?: "summary" | "dom" | "full"; forceRefresh?: boolean }, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  readonly recordRunReview?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  readonly rebindDevice?: (
    target: SessionDeviceTarget,
    signal: AbortSignal,
    turnId: string,
    commit: (binding: SessionDeviceBinding) => void,
  ) => Promise<void>;
  readonly onTurnStart?: (pluginId: PluginId, deviceId: DeviceId, turnId: string) => Promise<void> | void;
  readonly onTurnEnd?: (pluginId: PluginId, deviceId: DeviceId) => Promise<void> | void;
  readonly piExtension?: CorePiExtensionHooks;
}
