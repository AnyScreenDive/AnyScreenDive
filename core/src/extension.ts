/**
 * Frozen public runtime and extension API for downstream AnyScreenDive editions.
 * Editions should import Core extension primitives exclusively through `@anyscreendive/core/extension`.
 */

export {
  buildCapabilitiesSnapshot,
  createCoreApp,
  detectRuntimes,
  runStandaloneDaemon,
  serveStaticFile,
  startCoreServer,
  type CoreExtensionContext,
  type CoreExtensionHooks,
  type CoreServerHandle,
  type DeviceActivitySnapshot,
  type StartCoreServerOptions,
} from "./server/index.ts";
export type {
  AuthStatusRequestInfo,
  CoreAppRuntime,
  CorePiExtensionHooks,
  CoreSkydiveExtensionHooks,
  CoreStaticDirs,
  CoreWsExtensionHooks,
  CustomWsUpgradeContext,
  PiOutputTrimPolicy,
  PiSessionFetchContext,
  PiSystemPromptContext,
  ResolvedDeviceAlias,
  SkydiveLaunchOverride,
  SkydiveLaunchRequest,
  SkydiveWebFixtureContext,
  SocketAuthMeta,
  WrappedSessionFetchHandle,
} from "./server/app.ts";
export {
  assertSessionTargetCompatible,
  classifySessionDeviceKind,
  resolveTargetDevice,
  type ResolvedTargetDevice,
  type SessionDeviceKind,
} from "./server/device-target-guard.ts";

export {
  HttpRouteError,
  installRouteErrorHandler,
  jsonError,
  jsonValidator,
  parseDecodedParam,
  parseDeviceParam,
  parsePluginParam,
} from "./server/route-helpers.ts";

export {
  createLiveViewWsUpgradeHandler,
  injectHtmlHeadSnippet,
  registerLiveViewProxy,
  toSafeWsCloseCode,
  validateLoopbackUpstreamOrigin,
  type LiveViewProxyDeps,
} from "./server/live-view-proxy.ts";

export {
  createDevToolsWsUpgradeHandler,
  registerChromeDevToolsProxy,
  rewriteDevToolsHtml,
  rewriteDevToolsJsonPayload,
  shouldSwallowStopScreencast,
  type ChromeDebugEndpointInfo,
  type ChromeDevToolsProxyDeps,
} from "./server/chrome-devtools-proxy.ts";

export {
  bufferWsUntilReady,
  CoreWsHub,
  type BufferedWsMessage,
  type ChatSocketTarget,
  type CoreWsHandlers,
  type CoreWsHubOptions,
  type CustomWsUpgradeHandler,
  type RegisterWsUpgradeOptions,
  type WsMessageBuffer,
  type WsRole,
} from "./server/ws-hub.ts";

export {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PasswordStore,
  PasswordStoreError,
} from "./server/password-store.ts";

export {
  buildProfilePushCommands,
  ProfilePushTicketStore,
  renderProfilePushPowerShellScript,
  renderProfilePushShellScript,
} from "./server/profile-push.ts";
export { PROFILE_PUSH_TICKET_HEADER, registerPluginProfileRoutes } from "./server/routes-plugin-profiles.ts";
export { extractSetupHostAndPort, renderLocalCaSetupHtml } from "./server/setup-page.ts";
export { EventLoopMonitor, IdleWatchdog } from "./server/sleep-watchdog.ts";
export { ChildRegistry, probeProcessStartToken } from "./server/child-registry.ts";
export { HostEventsDetector } from "./server/host-events.ts";

export {
  CliExitError,
  EXIT_ERROR,
  EXIT_NEEDS_INPUT,
  EXIT_OK,
  EXIT_USAGE,
  normalizeCliArgvAliases,
  runCli,
  SUPPORTED_CLI_FLAGS,
  type CliCommandHandler,
  type CliCommandRegistry,
  type CliContext,
  type CliExitCode,
  type CoreCliExtension,
  type RegisteredCliCommand,
} from "./cli/index.ts";
export {
  cliBinName,
  emitResult,
  expandTilde,
  findInDirs,
  isPathInsideDir,
  pathDirs,
  writeErr,
  writeOut,
} from "./cli/cli-io.ts";
export {
  buildChromeAppArgs,
  findChromeOrEdgeBinary,
  launchChromeApp,
  resolveWebShellProfileDir,
  WEB_SHELL_PROFILE_DIR_NAME,
  type ChromeAppLaunchOptions,
  type ChromeAppLaunchResult,
} from "./cli/chrome-app.ts";

export {
  PluginRegistry,
  type PluginExtensionRegistry,
  type PluginRegistryOptions,
} from "./plugins/registry.ts";
export {
  withDriverResilience,
  type DiscoveryState,
  type DriverResiliencePolicy,
  type ResilientDeviceDriverPort,
} from "./plugins/resilience.ts";
export { ToolDispatcher, type DispatchToolCallOptions } from "./plugins/tool-dispatcher.ts";
export {
  canonicalLiveViewPath,
  HttpOspPluginAdapter,
  sanitizeDeviceLiveView,
  type HttpOspPluginAdapterOptions,
} from "./plugins/http-provider-adapter.ts";
export {
  OspHttpError,
  PluginTimeoutError,
  type DeviceDriverPort,
  type LoopbackDebugEndpoint,
  type PluginLifecycleHooks,
  type PluginSkillDocument,
  type SpawnedChildRecord,
} from "./plugins/types.ts";

export {
  DeviceStreamHub,
  DeviceStreamHub as OspDeviceStreamHub,
  makeDeviceKey,
  type StreamViewerSocket,
} from "./media/stream-hub.ts";
export { decodeBinaryInputPacket, OspStreamParser } from "./media/framing.ts";
export {
  createInitialStreamHubState,
  reduceStreamHubState,
  type StreamHubEffect,
  type StreamHubState,
} from "./media/pure-stream-state.ts";
export {
  captureNetworkInterfaceSnapshot,
  diffNetworkInterfaceSnapshots,
  isIgnoredNetworkInterface,
  type NetworkInterfaceChange,
  type NetworkInterfaceSnapshot,
} from "./media/network-recovery.ts";

export {
  ensureCoreDirs,
  readAppControl,
  readBundledCoreVersion,
  removeAppControlIfOwned,
  resolveCorePaths,
  resolveRepoRoot,
  writeAppControl,
  type CorePaths,
} from "./config/paths.ts";
export {
  resolveBuildChannel,
  resolveRuntimeIdentity,
  type ResolveIdentityInput,
  type RuntimeIdentity,
} from "./config/identity.ts";
export {
  createDefaultCoreSettings,
  resolvePiModelConfig,
  resolveSkydiveModelConfig,
  SettingsStore,
  type CoreSettingsPatch,
  type PersistedCoreSettings,
  type SettingsChangeListener,
} from "./config/settings.ts";
export {
  detectChromeBinaries,
  discoverPlaywrightChromePaths,
  toRuntimeReadiness,
  type ResolvedRuntimes,
} from "./config/runtimes.ts";

export { resolveLlmEndpoint, type ResolvedLlmEndpoint } from "./llm/registry.ts";
export {
  isEndpointConfigured,
  LlmEndpointDraftSchema,
  listLlmModels,
  probeLlmHealth,
  testLlmEndpoint,
  type LlmEndpointDraft,
  type LlmHealthResponse,
  type LlmHealthTargetResult,
  type LlmListModelsResult,
  type LlmProbeErrorCode,
  type LlmTestTargetResult,
} from "./llm/probe.ts";

export {
  EventsJsonlTailer,
  type EventsJsonlTailerOptions,
  type SkydiveRawEvent,
} from "./skydive/events-tail.ts";
export {
  extractRunForensics,
  parseForensicsSummary,
  type SkydiveForensicsSummary,
} from "./skydive/forensics-summary.ts";
export {
  DEFAULT_TARGET_SWITCH_ACK_TIMEOUT_MS,
  SKYDIVE_IPC_PREFIX,
  WebTargetSwitchCoordinator,
  type TargetSwitchAckResult,
  type WebTargetSwitchCoordinatorOptions,
  type WebTargetSwitchPayload,
} from "./skydive/web-target-switch.ts";

export {
  buildToolUpdateEventPayloads,
  createToolResultTrimHandler,
  DEFAULT_TRIM_HEAD_LINES,
  DEFAULT_TRIM_TAIL_LINES,
  formatBridgedToolResultContent,
  MAX_OUTPUT_PREVIEW_BYTES,
  MAX_SKYDIVE_SUMMARY_BYTES,
  MAX_TOOL_DATA_BYTES,
  truncateUtf8,
  type HostToolProgressUpdate,
  type ToolResultCustomTrimPolicy,
} from "./pi/pure-output-trim.ts";
export type { HostToolDefinition, HostToolsContext, SessionDeviceTarget } from "./pi/host-tools.ts";
export type { SkydiveRunOptions } from "./server/extension-types.ts";
export {
  AGUI_EVENT_TYPES,
  AGUI_SURFACE_KINDS,
  AGUI_VERSION,
  RENDER_UI_CREATABLE_KINDS,
  type AgUiEvent,
  type AgUiEventType,
  type AgUiSurfaceKind,
  type GalleryItem,
} from "./pi/pure-agui.ts";
export {
  ChatMediaAssetStore,
  parseJsonlTolerant,
  type ChatMediaAssetStoreOptions,
} from "./pi/session-persistence.ts";

export {
  assertContainedOutputPath,
  assertContainedRunDirectory,
  isContainedFile,
  isPathContainmentError,
  PathContainmentError,
} from "./services/path-containment.ts";

export {
  abortableDelay,
  createConsoleLogger,
  errorMessage,
  fileExists,
  formatLoopbackHost,
  isBusyRetryError,
  isDisallowedImportDir,
  isLinkLocalOrMetadataIp,
  isLoopbackHostname,
  isLoopbackUrl,
  normalizeNoProxyForNode,
  readJsonFile,
  removeWithRetry,
  sanitizeNoProxyForPython,
  stripUrlUserinfo,
  unwrapRetryError,
  writeJsonAtomic,
  writeTextAtomic,
  type CoreLogger,
} from "./shared/utils.ts";
