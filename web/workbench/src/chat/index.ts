import "./styles/index.css";

export {
  App,
  ChatApp,
  ChatErrorBoundary,
  ChatWorkbenchView,
  LONG_TASK_THRESHOLD_MS,
  type ChatAppProps,
  type ChatWorkbenchViewProps,
} from "./App";
export { ChatThread, isInteractiveScrollTarget, type ChatThreadProps } from "./components/ChatThread";
export {
  CodeBlockView,
  InlineReportBtn,
  RichEditorialText,
  decorateRichTokens,
  type RichEditorialTextProps,
  type RichTextSegment,
  type RichTextToken,
} from "./components/RichEditorialText";
export { UserPromptCard, type UserPromptCardProps } from "./components/UserPromptCard";
export { ReadOnlyThreadReplay, type ReadOnlyThreadReplayProps } from "./components/ReadOnlyThreadReplay";
export {
  ChatStore,
  CORE_ACTION_TYPES,
  CoreWSTransport,
  createWebShellCapabilities,
  detectStandaloneHostConfig,
  dispatchToShell,
  HostTransportProvider,
  isCoreAction,
  isShellAction,
  SHELL_ACTION_TYPES,
  useHostShell,
  useHostTransport,
  type ChatStateMicroPatch,
  type ChatStoreSnapshot,
  type CoreWSTransportOptions,
  type HostKind,
  type HostShellCapabilities,
  type HostTransport,
  type OpenReportRequest,
  type PickImageOptions,
  type StandaloneHostConfig,
  type ToastLevel,
  type WebSocketLike,
} from "./transport";
export {
  inferPlatformHint,
  normalizeChatState,
  type NormalizeChatStateOptions,
} from "./components/aguiNormalizer";
export {
  extractReportMeta,
  isLocalReportUrl,
  trimUrlPunct,
  type CalloutTone,
  type ReportMeta,
  type StatusTone,
} from "./components/markdownParser";
export {
  applyAgUiEventToState,
  applyMicroPatch,
  asRec,
  buildAskUserHttpPayload,
  normalizePersistedMessage,
} from "./lib/coreWsEventReducer";
export {
  formatTranscriptMarkdown,
  resolveExportMediaPath,
} from "./lib/transcriptExport";
export {
  canSeekVideoTo,
  decideVideoSeekAction,
  resolveRunVideoSources,
  type SeekDeferralAction,
} from "./lib/videoSourceResolver";
export * from "./types";
