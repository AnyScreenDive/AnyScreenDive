import type { InstanceConfig } from "@anyscreendive/protocol/osp";

export type DeviceState = "available" | "leased" | "busy" | "offline" | string;
export type DeviceCodec = "h264" | "jpeg" | "dirty-rect" | string;
export type DeviceInputCapability =
  | "touch"
  | "mouse"
  | "hover"
  | "scroll"
  | "keyboard"
  | "shortcut"
  | "clipboard"
  | "system_keys"
  | string;

export interface DeviceCapabilitiesDTO {
  readonly platform: string;
  readonly codecs: readonly DeviceCodec[];
  readonly inputs: readonly DeviceInputCapability[];
  readonly nativeWidth: number;
  readonly nativeHeight: number;
  readonly logicalWidth?: number;
  readonly logicalHeight?: number;
  readonly scaleFactor?: number;
}

export interface DeviceLiveViewDTO {
  readonly path: string;
  readonly state: "ready" | "preparing" | "unavailable" | string;
  readonly error?: string;
}

export interface DeviceItemDTO {
  readonly pluginId: string;
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly state: DeviceState;
  readonly deletable?: boolean;
  readonly stale?: boolean;
  readonly liveView?: DeviceLiveViewDTO;
  readonly capabilities: DeviceCapabilitiesDTO;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface PluginManifestDTO {
  readonly ospVersion: string;
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly providerKind?: "in-process" | "spawn-provider" | "http-provider" | string;
  readonly status?: "healthy" | "degraded" | "failed" | "stopped" | string;
  readonly features?: readonly string[];
  readonly instanceConfigSchema?: InstanceConfig;
}

export interface CapabilitiesDTO {
  readonly coreVersion?: string;
  readonly coreBuild?: string;
  readonly version?: string;
  readonly channel?: "stable" | "dev" | string;
  readonly plugins?: readonly PluginManifestDTO[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface ToolSpecDTO {
  readonly name: string;
  readonly description: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly readOnly?: boolean;
  readonly idempotent?: boolean;
  readonly isSetupTool?: boolean;
}

export interface ToolkitDTO {
  readonly toolkitId: string;
  readonly promptInstructions?: string;
  readonly splitterHints?: readonly string[];
  readonly tools: readonly ToolSpecDTO[];
}

export interface ToolInvocationResultDTO {
  readonly ok: boolean;
  readonly summary?: string;
  readonly data?: unknown;
  readonly error?: string | null;
  readonly fatal?: boolean;
  readonly errorCode?: string;
  readonly outcomeUnknown?: boolean;
}

export interface LlmEndpointViewDTO {
  readonly provider?: "openai-compatible" | "openai-responses" | "anthropic" | "deepseek" | "ollama" | string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly hasApiKey?: boolean;
  readonly keyOptional?: boolean;
  readonly statefulKvCache?: boolean;
}

export interface LlmModelConfigDTO {
  readonly default?: LlmEndpointViewDTO;
  readonly pi?: LlmEndpointViewDTO & {
    readonly thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    readonly availableModels?: readonly string[];
  };
  readonly skydive?: LlmEndpointViewDTO & { readonly dialect?: "deepseek" | "qwen4" };
  // Convenience flat fallback if a server returns flattened fields
  readonly provider?: "openai-compatible" | "openai-responses" | "anthropic" | "deepseek" | "ollama" | string;
  readonly baseUrl?: string;
  readonly hasApiKey?: boolean;
  readonly keyOptional?: boolean;
  readonly statefulKvCache?: boolean;
  readonly piModel?: string;
  readonly piThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  readonly piConfigured?: boolean;
  readonly skydiveModel?: string;
  readonly skydiveBaseUrl?: string;
  readonly hasSkydiveApiKey?: boolean;
  readonly skydiveDialect?: "deepseek" | "qwen4";
  readonly skydiveConfigured?: boolean;
  readonly configured?: boolean;
}

export type LlmProbeErrorCode =
  | "MISSING_KEY"
  | "UNREACHABLE"
  | "AUTH_FAILED"
  | "MODEL_NOT_FOUND"
  | "VISION_UNSUPPORTED"
  | "QUOTA_EXCEEDED"
  | "BAD_REQUEST"
  | "TIMEOUT"
  | "UNKNOWN";

export interface LlmHealthTargetDTO {
  readonly configured: boolean;
  readonly status: "ok" | "unconfigured" | "unreachable" | "error";
  readonly host: string;
  readonly latencyMs: number;
  readonly code?: string;
  readonly message?: string;
}

export interface LlmHealthDTO {
  readonly configured: boolean;
  readonly pi: LlmHealthTargetDTO;
  readonly skydive: LlmHealthTargetDTO;
}

export interface LlmEndpointDraftDTO {
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKey?: string | null;
  readonly apiKeyEnv?: string | null;
  readonly target?: "pi" | "skydive";
}

export interface LlmListModelsResponseDTO {
  readonly ok: boolean;
  readonly models: string[];
  readonly latencyMs: number;
  readonly errorCode?: LlmProbeErrorCode;
  readonly detail?: string;
}

export interface LlmTestTargetDTO {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode?: LlmProbeErrorCode;
  readonly detail: string;
  readonly visionChecked?: boolean;
}

export interface LlmTestResponseDTO {
  readonly ok: boolean;
  readonly pi?: LlmTestTargetDTO;
  readonly skydive?: LlmTestTargetDTO;
}

export interface StorageQuotaDTO {
  readonly reportsBytes?: number;
  readonly reportsCount?: number;
  readonly chatMediaBytes?: number;
  readonly freeDiskBytes?: number;
  readonly maxRuns?: number;
  readonly maxBytes?: number;
  readonly minFreeBytes?: number;
  readonly maxReportsBytes?: number;
}

export interface WorkbenchSettingsDTO {
  readonly llm: LlmModelConfigDTO;
  readonly storage?: StorageQuotaDTO;
}

export interface LogEntryDTO {
  readonly id: number;
  readonly ts: string;
  readonly level: "info" | "success" | "warning" | "error";
  readonly category: string;
  readonly message: string;
}

export interface ReportSummaryDTO {
  readonly id: string;
  readonly title: string;
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly verdict: "pass" | "fail" | "inconclusive" | string;
  readonly passedStages?: number;
  readonly totalStages?: number;
  readonly durationMs?: number;
  readonly createdAt?: string;
  readonly htmlUrl?: string;
  readonly videoUrl?: string;
}

export interface AskUserFieldDTO {
  readonly key: string;
  readonly label: string;
  readonly secret?: boolean;
  readonly placeholder?: string;
  readonly defaultValue?: string;
}

export interface AskUserOptionDTO {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface AskUserRequestDTO {
  readonly requestId: string;
  readonly title: string;
  readonly prompt?: string;
  readonly kind: "single_select" | "multi_select" | "text" | "fields";
  readonly options?: readonly AskUserOptionDTO[];
  readonly fields?: readonly AskUserFieldDTO[];
}

export interface RunStageSummaryDTO {
  readonly name: string;
  readonly verdict: "pass" | "fail" | "inconclusive" | "skipped" | "pending";
  readonly detail?: string;
}

export interface RunCardDTO {
  readonly id: string;
  readonly title?: string;
  readonly status: "running" | "passed" | "failed" | "inconclusive" | string;
  readonly outcome?: "pass" | "fail" | "inconclusive" | null;
  readonly durationMs?: number;
  readonly reportId?: string;
  readonly reportUrl?: string;
  readonly stages?: readonly RunStageSummaryDTO[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface ChatMessageDTO {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text?: string;
  readonly thinking?: string;
  readonly isStreaming?: boolean;
  readonly toolCalls?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly input?: unknown;
    readonly output?: string;
    readonly isError?: boolean;
  }>;
  readonly runCard?: RunCardDTO;
  readonly createdAt?: string;
}

export interface ChatSessionStateDTO {
  readonly sessionId: string | null;
  readonly title?: string;
  readonly isRunning: boolean;
  readonly messages: readonly ChatMessageDTO[];
  readonly pendingQuestion: AskUserRequestDTO | null;
}

export interface ChatSessionSummaryDTO {
  readonly sessionId: string;
  readonly title: string;
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly platform?: string;
  readonly updatedAt?: string;
  readonly messageCount?: number;
  readonly status?: "running" | "needs_input" | "idle" | string;
  readonly isRunning?: boolean;
  readonly lastOutcome?: "pass" | "fail" | "inconclusive" | null;
  readonly lastRunOutcome?: "pass" | "fail" | "inconclusive" | null;
}

export type { ControlEvent, ControlEvent as ControlEventDTO } from "@anyscreendive/protocol/control-events";

export interface PluginSkillDTO {
  readonly name: string;
  readonly description: string;
  readonly pluginId?: string;
  readonly source: "plugin" | "builtin" | string;
  readonly enabled?: boolean;
  readonly sourcePath?: string;
  readonly bytes?: number;
}

export interface ExternalSkillDTO {
  readonly name: string;
  readonly description: string;
  readonly version?: string;
  readonly source: "installed" | "local" | string;
  readonly enabled: boolean;
  readonly directoryPath?: string;
  readonly installedAt?: string;
}

export interface SkillsInventoryDTO {
  readonly ok?: boolean;
  readonly skills: readonly PluginSkillDTO[];
  readonly byPlugin?: Readonly<Record<string, readonly PluginSkillDTO[]>>;
  readonly installed: readonly ExternalSkillDTO[];
  readonly importDirs: readonly string[];
}
