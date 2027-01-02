import type {
  AgUiSurface,
  AskUserRequest,
  AskUserResponse,
  AuditVerdictKind,
  ChatImageAttachment,
  ChatMessageRole,
  ChatSkillDescriptor,
  ChatStreamDelta,
  ChatToolCallItem,
  ContextWindowState,
  CrossStageLedgerEntry,
  FollowUpQueueItem,
  KeyPointItem,
  MentionSources,
  MentionSourcesSchema,
  PiThinkingLevel,
  PlatformKind,
  RoiCropItem,
  RunCard,
  RunOutcome,
  SetupStep,
  SkydiveBackend,
  SkydiveBackendSchema,
  SkydiveRunStatus,
  StageItem,
  TickItem,
  TokenUsage as ProtocolTokenUsage,
  ToolCallCategory,
  ToolCallStatus,
  TurnPhase,
} from "@anyscreendive/protocol";

export type {
  AgUiActionChip,
  AgUiAssertionItem,
  AgUiKeyValueRow,
  AgUiMetricItem,
  AgUiScreenshotItem,
  AgUiStepItem,
  AgUiSurface,
  AgUiTone,
  AskUserField,
  AskUserKind,
  AskUserOption,
  AskUserRequest,
  AskUserResponse,
  AskUserResponseStatus,
  AuditVerdictKind,
  ChatImageAttachment,
  ChatMessageRole,
  ChatSkillDescriptor,
  ChatStreamDelta,
  ChatToolCallItem,
  ContextWindowState,
  CrossStageLedgerEntry,
  FollowUpQueueItem,
  KeyPointItem,
  MentionSources,
  PiThinkingLevel,
  PlatformKind,
  RoiCropItem,
  RunCard,
  RunOutcome,
  SetupStep,
  SkillSource,
  SkydiveBackend,
  SkydiveRunStatus,
  StageItem,
  TickItem,
  ToolCallCategory,
  ToolCallStatus,
  TurnPhase,
} from "@anyscreendive/protocol";
export {
  AgUiSurfaceSchema,
  AgUiToneSchema,
  AskUserRequestSchema,
  ChatImageAttachmentSchema,
  ContextWindowStateSchema,
  FollowUpQueueItemSchema,
  MentionSourcesSchema,
  PiThinkingLevelSchema,
  SkydiveBackendSchema,
  ToolCallCategorySchema,
  ToolCallStatusSchema,
} from "@anyscreendive/protocol";
import { chatPick } from "./lib/chatI18n.ts";
export {
  BROWSER_STARTER_PROMPTS,
  PLATFORM_STARTER_PROMPTS,
  STARTER_PROMPTS,
} from "./lib/starterPrompts.ts";

export const PI_THINKING_LEVELS: readonly { id: PiThinkingLevel; label: string; description: string }[] = [
  { id: "low", get label() { return chatPick("Low", "低"); }, get description() { return chatPick("Fast responses", "快速响应"); } },
  { id: "medium", get label() { return chatPick("Medium", "中"); }, get description() { return chatPick("Balanced reasoning", "均衡推理"); } },
  { id: "high", get label() { return chatPick("High", "高"); }, get description() { return chatPick("Thorough reasoning", "深度思考"); } },
];
export const PI_ALL_THINKING_LEVELS: readonly { id: PiThinkingLevel; label: string; description: string }[] = [
  { id: "off", get label() { return chatPick("Off", "关闭"); }, get description() { return chatPick("No thinking", "不开启思考"); } },
  { id: "minimal", get label() { return chatPick("Minimal", "极简"); }, get description() { return chatPick("Brief reasoning", "简要推理"); } },
  ...PI_THINKING_LEVELS,
  { id: "xhigh", get label() { return chatPick("Extra High", "极高"); }, get description() { return chatPick("Deep reasoning", "极限深度推理"); } },
];
export const PI_CHAT_MODELS: readonly { id: string; label: string }[] = [
  { id: "deepseek-v4.1-flash-1214", label: "deepseek-v4.1-flash-1214" },
  { id: "gpt-4.1", label: "gpt-4.1" },
  { id: "claude-sonnet-4", label: "claude-sonnet-4" },
];
export const FALLBACK_DEFAULT_MODEL = "deepseek-v4.1-flash-1214";

export type GoldenCaseTier = "evergreen" | "web_golden";
export interface GoldenCaseEntry {
  id: string;
  title: string;
  platform: PlatformKind;
  tier: GoldenCaseTier;
  prompt: string;
  domain?: string;
  hasWriteAction?: boolean;
  summary?: string;
}

export type PiReviewVerdict =
  | "confirm_pass"
  | "confirm_fail"
  | "confirm_inconclusive"
  | "override_pass"
  | "override_fail"
  | "needs_retry"
  | "retry_passed"
  | "retry_failed";

export type SwiftSkillDescriptor = ChatSkillDescriptor;
export type SwiftStreamDelta = ChatStreamDelta;
export type SwiftKeyPointItem = KeyPointItem;
export type SwiftRoiCropItem = RoiCropItem;
export type CrossStageLedgerSource = "model_visual" | "tool" | string;
export type SwiftCrossStageLedgerEntry = CrossStageLedgerEntry;
type ProtocolStageItem = {
  [K in keyof StageItem as string extends K ? never : number extends K ? never : K]: StageItem[K];
};
export interface SwiftStageItem extends Omit<ProtocolStageItem, "supersededByReplan"> {
  supersededByReplan?: number | boolean | null;
  segmentIndex?: number | null;
  segmentLabel?: string | null;
  auditNeedsReview?: boolean | null;
  auditReviewReason?: string | null;
}
export type SwiftTickItem = TickItem;
export type SetupStepStatus = SetupStep["status"] | "failed" | "info";
export interface SwiftSetupStep extends Omit<SetupStep, "status"> {
  status: SetupStepStatus;
  durationMs?: number | null;
}
export type SwiftChatImageAttachment = ChatImageAttachment;
export type MentionDeeplinkItem = MentionSources["deeplinks"][number];
export type MentionRunItem = MentionSources["runs"][number];
export type MentionDeviceItem = MentionSources["devices"][number];
export type MentionCaseFileItem = MentionSources["caseFiles"][number];
export type StrongReviewStatus = "reviewing" | "confirmed" | "discrepant" | "failed";
export type ResolvedStageVerdict =
  | "pass"
  | "fail"
  | "inconclusive"
  | "skipped"
  | "unexecuted"
  | "exempt"
  | "unverified";

export interface TokenUsage extends ProtocolTokenUsage {
  model?: string | null;
}

export interface SwiftReviewEvidenceFrame {
  framePath: string;
  frameURLString?: string | null;
  videoTimeSec?: number | null;
  label: string;
  isCited?: boolean;
}

export interface SwiftKeyPointReviewItem {
  index: number;
  point: string;
  originalPassed?: boolean | null;
  reviewedPassed: boolean;
  agrees: boolean;
  observed: string;
  reason: string;
  citedFrameIndices?: number[];
}

export interface SwiftStageReviewItem {
  stageIndex: number;
  originalPassed?: boolean | null;
  reviewedPassed: boolean;
  agrees: boolean;
  reason: string;
  verdict?: string | null;
  observed?: string | null;
  citedFrameIndices?: number[];
  keyPointReviews?: SwiftKeyPointReviewItem[];
  evidenceFrames?: SwiftReviewEvidenceFrame[];
}

export interface SwiftStrongReview {
  status: StrongReviewStatus;
  model: string;
  summary: string;
  overallCorrect?: boolean | null;
  items: SwiftStageReviewItem[];
  elapsedSec?: number | null;
  errorText?: string | null;
}

export interface SwiftPiStageReview {
  stageIndex: number;
  originalPassed?: boolean | null;
  finalPassed: boolean;
  disposition: PiReviewVerdict;
  verdict?: AuditVerdictKind | string | null;
  originalVerdict?: AuditVerdictKind | string | null;
  finalVerdict?: AuditVerdictKind | string | null;
  reason: string;
  initialReason?: string | null;
  observed?: string | null;
  rootCause?: string | null;
  evidenceFrameURLs?: string[];
  retryRunId?: string | null;
  retryVideoURLString?: string | null;
}

export interface SwiftMergedRetry {
  retryRunId: string;
  stageIndices: number[];
  passed: boolean;
  wallSec?: number | null;
  videoURLString?: string | null;
  summary: string;
}

export interface SwiftPiReview {
  verdict: PiReviewVerdict;
  overallPassed: boolean;
  outcome?: RunOutcome | null;
  inconclusiveCount?: number | null;
  summary: string;
  rootCause?: string | null;
  model?: string | null;
  stages: SwiftPiStageReview[];
  retries: SwiftMergedRetry[];
}

interface ActiveSubRunBase {
  status: SkydiveRunStatus;
  statusLabel: string;
  stages: SwiftStageItem[];
  ticks: SwiftTickItem[];
  stagesPassed: number;
  totalStages: number;
  startedAtMs?: number | null;
  compilingMessage?: string | null;
  compilingDetail?: string | null;
  compilingRepairRound?: number | null;
  compilingMaxRepairRounds?: number | null;
  compilingReasoningEffort?: string | null;
  errorText?: string | null;
}

export interface SwiftActiveRetry extends ActiveSubRunBase {
  retryRunId: string;
  targetStageIndices: number[];
  reason: string;
}

export interface SwiftActiveSegment extends ActiveSubRunBase {
  segmentRunId: string;
  segmentIndex: number;
  segmentLabel: string;
}

export interface SwiftMergedSegment {
  segmentIndex: number;
  segmentRunId: string;
  segmentLabel: string;
  stageIndices: number[];
  passed: boolean;
  wallSec?: number | null;
  videoDurationSec?: number | null;
  videoURLString?: string | null;
}

type ProtocolRunCard = {
  [K in keyof RunCard as string extends K ? never : number extends K ? never : K]: RunCard[K];
};

export interface SwiftRunCard extends Omit<
  ProtocolRunCard,
  "stages" | "setupSteps" | "piReview" | "strongReview" | "segments" | "activeRetry" | "activeSegment"
> {
  stages: SwiftStageItem[];
  setupSteps?: SwiftSetupStep[];
  isTerminal?: boolean;
  strongReview?: SwiftStrongReview | null;
  piReview?: SwiftPiReview | null;
  activeRetry?: SwiftActiveRetry | null;
  segments?: SwiftMergedSegment[];
  activeSegment?: SwiftActiveSegment | null;
  tokenUsage?: TokenUsage | null;
  model?: string | null;
  modelId?: string | null;
  statusLabel?: string | null;
  errorCode?: string | null;
  wallSec?: number | null;
  inconclusiveCount?: number | null;
  hasVideo?: boolean;
  isSharing?: boolean;
  sharedURLString?: string | null;
  compilingMessage?: string | null;
  compilingDetail?: string | null;
  compilingRepairRound?: number | null;
  compilingMaxRepairRounds?: number | null;
  compilingReasoningEffort?: string | null;
  activeStageIndex?: number | null;
  appTransitions?: readonly string[];
}

export interface SwiftToolCallItem extends Omit<ChatToolCallItem, "runCard"> {
  runCard?: SwiftRunCard | null;
  precedingText?: string | null;
  stageIndex?: number | null;
  stageTotal?: number | null;
  phase?: string | null;
  startedAtMs?: number | null;
  finishedAtMs?: number | null;
}

export interface SwiftChatMessage {
  id: string;
  role: ChatMessageRole | "assistant" | "caseCheckRejected";
  createdAtMs: number;
  text: string;
  kind?: string | null;
  compactionSummary?: string | null;
  tokensBefore?: number | null;
  tokensAfter?: number | null;
  thinkingText?: string | null;
  needsParagraphBreak?: boolean;
  toolCalls?: SwiftToolCallItem[];
  runCard?: SwiftRunCard | null;
  checkTitle?: string | null;
  checkIssues?: string[] | null;
  checkSuggestion?: string | null;
  originalPrompt?: string | null;
  images?: SwiftChatImageAttachment[];
  aguiSurfaces?: AgUiSurface[];
  turnPhase?: TurnPhase | null;
  thinkingDurationMs?: number | null;
  turnDurationMs?: number | null;
  tokenUsage?: TokenUsage | null;
  model?: string | null;
  modelId?: string | null;
}

export interface SwiftChatState {
  messages: SwiftChatMessage[];
  isRunning: boolean;
  isCheckingPrompt: boolean;
  backend: SkydiveBackend;
  strongModel: string;
  hasApiKey: boolean;
  authorized?: boolean;
  isDark: boolean;
  usePiHarness: boolean;
  piModel: string;
  availablePiModels?: string[];
  piThinkingLevel: PiThinkingLevel;
  skills: SwiftSkillDescriptor[];
  harnessStatus: string | null;
  deviceKind?: "mobile" | "browser" | "desktop";
  platform?: PlatformKind | string;
  deviceLabel?: string | null;
  deviceEnvSummary?: string | null;
  activeTurnPhase?: TurnPhase | null;
  activeTurnStartedAtMs?: number | null;
  activeThinkingDurationMs?: number | null;
  activeSessionId: string | null;
  contextWindowState: ContextWindowState | null;
  pendingQuestion: AskUserRequest | null;
  followUpQueue: FollowUpQueueItem[];
  mentionSources: MentionSources | null;
  goldenCases: GoldenCaseEntry[];
}

export type RunStatusValue = "idle" | "running" | "needs_input" | "error";
export interface RunStatusInfo {
  readonly startedAtMs?: number | null;
}
export type RunStatusListener = (status: RunStatusValue, info?: RunStatusInfo) => void;

export type ChatCoreAction =
  | { type: "send" | "sendPrompt" | "steer" | "enqueueFollowUp"; text?: string; prompt?: string; images?: SwiftChatImageAttachment[]; force?: boolean }
  | { type: "retryTurn"; messageId?: string; text?: string; prompt?: string }
  | { type: "editFollowUp"; id: string; text: string }
  | { type: "removeFollowUp"; id: string }
  | { type: "moveFollowUp"; id: string; direction: "up" | "down" }
  | ({ type: "submitAskUser" } & AskUserResponse)
  | { type: "compactContext" | "compactSession" | "stop" | "newSession" }
  | { type: "setModel" | "setPiModel"; model: string }
  | { type: "setThinkingLevel" | "setPiThinkingLevel"; level: PiThinkingLevel }
  | { type: "setUsePiHarness"; enabled: boolean }
  | { type: "setBackend"; backend: SkydiveBackend }
  | { type: "jsError"; message: string; source?: string; line?: number; stack?: string }
  | { type: "perfSample"; metric?: string; durationMs?: number; [key: string]: unknown };

export type HostShellAction =
  | { type: "ready" }
  | { type: "openReport"; runId: string; url: string; runDirectoryPath: string }
  | { type: "openURL" | "openExternal"; url: string }
  | { type: "revealInFinder"; path: string }
  | { type: "copyText"; text: string; toast?: string }
  | { type: "openSettings" }
  | { type: "exportTranscript"; markdown?: string }
  | { type: "toast"; level: "info" | "success" | "error"; message: string };

export type ChatAction = ChatCoreAction | HostShellAction;
export type SwiftAction = ChatAction;
export type ChatBridgeState = SwiftChatState;

export interface FillSignal {
  text: string;
  nonce: number;
  mode?: "replace" | "insert";
}

export interface StarterPromptCard {
  id: string;
  title: string;
  subtitle: string;
  icon: "inspect" | "play" | "bug" | "layers" | "account";
  stepCount: number;
  prompt: string;
}

export function resolveChatImageSrc(
  img: Pick<ChatImageAttachment, "url" | "previewUrl" | "mimeType" | "dataBase64">,
): string {
  const direct =
    (typeof img.url === "string" && img.url.trim()) ||
    (typeof img.previewUrl === "string" && img.previewUrl.trim());
  if (direct) return direct;
  const b64 = typeof img.dataBase64 === "string" ? img.dataBase64.trim() : "";
  const mime = (typeof img.mimeType === "string" && img.mimeType.trim()) || "image/jpeg";
  return b64 ? `data:${mime};base64,${b64}` : "";
}

export function isInconclusiveVerdict(raw?: string | null): boolean {
  const n = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return n === "impossible" || n === "inconclusive" || n === "confirm_inconclusive";
}

export const isKeyPointInconclusive = (kp: Pick<SwiftKeyPointItem, "verdict" | "inconclusive">): boolean =>
  kp.inconclusive === true || isInconclusiveVerdict(kp.verdict);

const STAGE_FAILURE_STATUSES = new Set([
  "fail",
  "failed",
  "error",
  "timeout",
  "max_steps",
  "wall_budget_exceeded",
  "interrupted",
  "aborted",
]);

export function isStageFailureStatus(raw?: string | null): boolean {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return Boolean(key) && STAGE_FAILURE_STATUSES.has(key);
}

/** Single source of truth for replanned/superseded stages (flag, skipped status, or replan marker). */
export function isStageSuperseded(
  stage: Pick<SwiftStageItem, "isSuperseded" | "stageStatus" | "supersededByReplan">,
): boolean {
  if (stage.isSuperseded === true) return true;
  if (stage.supersededByReplan === true) return true;
  const status = typeof stage.stageStatus === "string" ? stage.stageStatus.trim().toLowerCase() : "";
  if (status === "skipped") return true;
  return typeof stage.supersededByReplan === "number" && Number.isFinite(stage.supersededByReplan) && stage.supersededByReplan > 0;
}

export const isStagePendingAudit = (st: SwiftStageItem, cardIsTerminal = false): boolean =>
  !cardIsTerminal && !isStageSuperseded(st) && st.execDone &&
  (st.verificationState == null || st.verificationState === "executed_unverified") &&
  !isInconclusiveVerdict(st.auditVerdict) && !isInconclusiveVerdict(st.stageStatus) &&
  !isStageFailureStatus(st.stageStatus) && !isStageFailureStatus(st.auditVerdict) &&
  st.auditPassed == null && !st.auditTier?.trim() &&
  (Boolean(st.assertText?.trim()) || Boolean(st.keyPoints?.length));

export function resolveActiveStageIndex(stages: SwiftStageItem[], lastTick?: SwiftTickItem): number {
  const active = stages.filter((s) => !isStageSuperseded(s));
  const pool = active.length ? active : stages;
  const firstInc = pool.find((s) => !s.execDone && s.auditPassed == null && !isStageFailureStatus(s.stageStatus));
  if (!firstInc) {
    const pa = pool.find((s) => isStagePendingAudit(s, false));
    if (pa) return pa.index;
  }
  if (lastTick) {
    const ts = pool.find((s) => s.index === lastTick.stage && !isStageFailureStatus(s.stageStatus));
    if (ts && (!(ts.execDone || ts.auditPassed != null) || !firstInc)) return ts.index;
  }
  return firstInc?.index ?? pool[pool.length - 1]?.index ?? 0;
}

export function resolveStageVerdict(
  stage: Pick<
    SwiftStageItem,
    "auditVerdict" | "auditPassed" | "stageStatus" | "isSuperseded" | "supersededByReplan" | "execDone" | "verificationState" | "auditTier"
  >,
): ResolvedStageVerdict {
  if (isStageSuperseded(stage)) return "skipped";
  const verification = stage.verificationState;
  const v = typeof stage.auditVerdict === "string" ? stage.auditVerdict.trim().toLowerCase() : "";
  const status = typeof stage.stageStatus === "string" ? stage.stageStatus.trim().toLowerCase() : "";
  if (!stage.execDone) {
    if (
      verification === "audited_inconclusive" ||
      isInconclusiveVerdict(stage.auditVerdict) ||
      isInconclusiveVerdict(stage.stageStatus)
    ) return "inconclusive";
    if (
      verification === "audited_fail" ||
      isStageFailureStatus(stage.stageStatus) ||
      isStageFailureStatus(stage.auditVerdict)
    ) return "fail";
    return "unexecuted";
  }
  if (
    verification === "audited_inconclusive" ||
    isInconclusiveVerdict(stage.auditVerdict) ||
    isInconclusiveVerdict(stage.stageStatus)
  ) return "inconclusive";
  if (
    verification === "audited_fail" ||
    isStageFailureStatus(status) ||
    isStageFailureStatus(v)
  ) return "fail";
  if (verification === "executed_unverified") return "unverified";
  if (verification === "audited_pass") return "pass";
  if (v === "fail" || stage.auditPassed === false) return "fail";
  if (v === "pass" || stage.auditPassed === true) return "pass";
  if (status === "skipped" || v === "skipped") return "skipped";
  if (stage.execDone) {
    const tier = typeof stage.auditTier === "string" ? stage.auditTier.trim().toLowerCase() : "";
    if (tier === "tool" || tier === "skip" || tier === "exempt") return "exempt";
    return "unverified";
  }
  return "unexecuted";
}

export function countInconclusiveStages(card: Pick<SwiftRunCard, "inconclusiveCount" | "stages">): number {
  let count = 0;
  for (const s of card.stages ?? []) {
    if (!isStageSuperseded(s) && (resolveStageVerdict(s) === "inconclusive" || s.keyPoints?.some(isKeyPointInconclusive))) {
      count += 1;
    }
  }
  const rep =
    typeof card.inconclusiveCount === "number" && Number.isFinite(card.inconclusiveCount) && card.inconclusiveCount > 0
      ? Math.trunc(card.inconclusiveCount)
      : 0;
  return Math.max(count, rep);
}

export function resolveRunOutcome(
  card: Pick<SwiftRunCard, "status" | "outcome" | "inconclusiveCount" | "stages" | "piReview">,
): RunOutcome | null {
  const hasFail = (card.stages ?? []).some((s) => !isStageSuperseded(s) && resolveStageVerdict(s) === "fail");
  const incCount = countInconclusiveStages(card);
  const piInc =
    card.piReview?.verdict === "confirm_inconclusive" ||
    card.piReview?.outcome === "inconclusive" ||
    Boolean(
      card.piReview?.stages?.some(
        (st) =>
          st.disposition === "confirm_inconclusive" ||
          isInconclusiveVerdict(st.finalVerdict) ||
          isInconclusiveVerdict(st.verdict),
      ),
    );
  if (card.outcome === "fail") return "fail";
  if (card.outcome === "inconclusive" || card.status === "inconclusive") return "inconclusive";
  if (card.outcome === "pass") return incCount > 0 || piInc ? "inconclusive" : "pass";
  if (hasFail || card.status === "failed") return "fail";
  if (incCount > 0 || piInc) return "inconclusive";
  return card.status === "passed" ? "pass" : null;
}

export const isRunCardInconclusive = (
  card: Pick<SwiftRunCard, "status" | "outcome" | "inconclusiveCount" | "stages" | "piReview">,
): boolean => resolveRunOutcome(card) === "inconclusive";

export function summarizeRunAssertionCounts(
  activeStages: readonly SwiftStageItem[],
  assertStages: readonly SwiftStageItem[],
  cardInconclusiveCount?: number | null,
) {
  let passedCount = 0;
  let failedCount = 0;
  let inconclusiveCount = 0;
  let unverifiedCount = 0;
  for (const s of activeStages) {
    const verdict = resolveStageVerdict(s);
    if (s.keyPoints && s.keyPoints.length >= 2) {
      let hasFail = false;
      let hasInc = false;
      for (const kp of s.keyPoints) {
        if (isKeyPointInconclusive(kp)) {
          inconclusiveCount += 1;
          hasInc = true;
        } else if (kp.ok) passedCount += 1;
        else {
          failedCount += 1;
          hasFail = true;
        }
      }
      if (verdict === "inconclusive" && !hasInc) inconclusiveCount += 1;
      else if (verdict === "fail" && !hasFail) failedCount += 1;
      else if (verdict === "unverified") unverifiedCount += 1;
    } else if (verdict === "inconclusive") inconclusiveCount += 1;
    else if (verdict === "pass") passedCount += 1;
    else if (verdict === "fail") failedCount += 1;
    else if (verdict === "unverified") unverifiedCount += 1;
  }
  if (inconclusiveCount === 0 && typeof cardInconclusiveCount === "number" && cardInconclusiveCount > 0) {
    inconclusiveCount = Math.trunc(cardInconclusiveCount);
  }
  return {
    passedCount,
    failedCount,
    inconclusiveCount,
    unverifiedCount,
    skippedCount: activeStages.filter((s) => resolveStageVerdict(s) === "unexecuted").length,
    exemptCount: assertStages.filter((s) => resolveStageVerdict(s) === "exempt").length,
  };
}

let activeTransportDispatcher: ((action: SwiftAction) => void) | null = null;
export const registerActiveChatDispatcher = (fn: ((action: SwiftAction) => void) | null): void => {
  activeTransportDispatcher = fn;
};

export function postToSwift(action: SwiftAction): void {
  try {
    if (activeTransportDispatcher) activeTransportDispatcher(action);
  } catch {}
}

export const INITIAL_STATE: SwiftChatState = {
  messages: [],
  isRunning: false,
  isCheckingPrompt: false,
  backend: "openai-compatible",
  strongModel: FALLBACK_DEFAULT_MODEL,
  hasApiKey: true,
  isDark: false,
  usePiHarness: true,
  piModel: FALLBACK_DEFAULT_MODEL,
  piThinkingLevel: "high",
  skills: [],
  harnessStatus: null,
  activeTurnStartedAtMs: null,
  activeSessionId: null,
  contextWindowState: null,
  pendingQuestion: null,
  followUpQueue: [],
  mentionSources: null,
  goldenCases: [],
};
