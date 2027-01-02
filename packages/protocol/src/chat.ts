import { z } from "zod";
import { DeviceIdSchema, GenerationIdSchema, PlatformKindSchema, PluginIdSchema } from "./common.ts";

export const InteractionModeSchema = z.enum(["interactive", "non_interactive"]);
export type InteractionMode = z.infer<typeof InteractionModeSchema>;

export const SkydiveRunStatusSchema = z.enum([
  "compiling",
  "running",
  "passed",
  "failed",
  "inconclusive",
  "stopped",
  "interrupted",
]);
export type SkydiveRunStatus = z.infer<typeof SkydiveRunStatusSchema>;

export const RunOutcomeSchema = z.enum(["pass", "fail", "inconclusive"]);
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

export const AuditVerdictKindSchema = z.enum([
  "pass",
  "fail",
  "impossible",
  "inconclusive",
  "skipped",
]);
export type AuditVerdictKind = z.infer<typeof AuditVerdictKindSchema>;

export const ChatMessageRoleSchema = z.enum([
  "user",
  "assistantRun",
  "assistantText",
  "assistantTurn",
  "compaction",
]);
export type ChatMessageRole = z.infer<typeof ChatMessageRoleSchema>;

export const ToolCallStatusSchema = z.enum(["running", "done", "error"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const ToolCallCategorySchema = z.enum(["shell", "file", "device", "automation", "ui"]);
export type ToolCallCategory = z.infer<typeof ToolCallCategorySchema>;

export const TurnPhaseSchema = z.enum([
  "idle",
  "thinking",
  "calling_tool",
  "automating",
  "streaming",
  "error",
]);
export type TurnPhase = z.infer<typeof TurnPhaseSchema>;

export const TokenUsageSchema = z.object({
  input: z.number().nullable().optional(),
  output: z.number().nullable().optional(),
  cached: z.number().nullable().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

// Declarative AG-UI Surfaces

export const AgUiToneSchema = z.enum(["neutral", "info", "success", "warning", "error"]);
export type AgUiTone = z.infer<typeof AgUiToneSchema>;

export const AgUiMetricItemSchema = z.object({
  label: z.string(),
  value: z.string(),
  delta: z.string().nullable().optional(),
  tone: AgUiToneSchema.nullable().optional(),
});
export type AgUiMetricItem = z.infer<typeof AgUiMetricItemSchema>;

export const AgUiStepItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(["pending", "running", "done", "error", "skipped"]),
  detail: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
});
export type AgUiStepItem = z.infer<typeof AgUiStepItemSchema>;

export const AgUiKeyValueRowSchema = z.object({
  key: z.string(),
  value: z.string(),
  mono: z.boolean().nullable().optional(),
  copyable: z.boolean().nullable().optional(),
  tone: AgUiToneSchema.nullable().optional(),
});
export type AgUiKeyValueRow = z.infer<typeof AgUiKeyValueRowSchema>;

export const AgUiAssertionItemSchema = z.object({
  index: z.number().int(),
  label: z.string(),
  passed: z.boolean().nullable(),
  reason: z.string().nullable().optional(),
  frameUrl: z.string().nullable().optional(),
  videoTimeSec: z.number().nullable().optional(),
});
export type AgUiAssertionItem = z.infer<typeof AgUiAssertionItemSchema>;

export const AgUiScreenshotItemSchema = z.object({
  label: z.string(),
  imageUrl: z.string(),
  caption: z.string().nullable().optional(),
  timestamp: z.string().nullable().optional(),
});
export type AgUiScreenshotItem = z.infer<typeof AgUiScreenshotItemSchema>;

export const AgUiActionChipSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  tone: AgUiToneSchema.nullable().optional(),
});
export type AgUiActionChip = z.infer<typeof AgUiActionChipSchema>;

export const AgUiSurfaceSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string(),
    kind: z.literal("metric_grid"),
    title: z.string().nullable().optional(),
    subtitle: z.string().nullable().optional(),
    items: z.array(AgUiMetricItemSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("step_timeline"),
    title: z.string().nullable().optional(),
    steps: z.array(AgUiStepItemSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("key_value_table"),
    title: z.string().nullable().optional(),
    rows: z.array(AgUiKeyValueRowSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("assertion_matrix"),
    title: z.string().nullable().optional(),
    summary: z.string().nullable().optional(),
    items: z.array(AgUiAssertionItemSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("screenshot_gallery"),
    title: z.string().nullable().optional(),
    items: z.array(AgUiScreenshotItemSchema),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("callout"),
    tone: z.enum(["info", "success", "warning", "error"]),
    title: z.string(),
    body: z.string(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("action_chips"),
    title: z.string().nullable().optional(),
    actions: z.array(AgUiActionChipSchema),
  }),
]);
export type AgUiSurface = z.infer<typeof AgUiSurfaceSchema>;

// Chat, Skills, RunCard, AskUser

export const SkillSourceSchema = z.enum(["plugin", "user", "workspace", "custom"]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const ChatSkillDescriptorSchema = z.object({
  name: z.string(),
  description: z.string(),
  source: SkillSourceSchema,
  command: z.string(),
  pluginId: PluginIdSchema.optional(),
});
export type ChatSkillDescriptor = z.infer<typeof ChatSkillDescriptorSchema>;

export const ChatStreamDeltaSchema = z.object({
  messageId: z.string(),
  textDelta: z.string().optional(),
  thinkingDelta: z.string().optional(),
  turnPhase: TurnPhaseSchema.optional(),
  thinkingDurationMs: z.number().optional(),
});
export type ChatStreamDelta = z.infer<typeof ChatStreamDeltaSchema>;

export const KeyPointItemSchema = z.object({
  index: z.number().int(),
  stageIndex: z.number().int(),
  point: z.string(),
  ok: z.boolean(),
  verdict: z.string().nullable().optional(),
  inconclusive: z.boolean().nullable().optional(),
  evidence: z.string(),
  observed: z.string().nullable().optional(),
  framePath: z.string().nullable().optional(),
  frameURLString: z.string().nullable().optional(),
  videoTimeSec: z.number().nullable().optional(),
});
export type KeyPointItem = z.infer<typeof KeyPointItemSchema>;

export const RoiCropItemSchema = z.object({
  framePath: z.string().nullable().optional(),
  frameUrl: z.string().nullable().optional(),
  cropPath: z.string(),
  cropUrl: z.string().nullable().optional(),
  boxNorm: z.array(z.number()),
  scale: z.number(),
  purpose: z.string(),
  stageIndex: z.number().int().nullable().optional(),
});
export type RoiCropItem = z.infer<typeof RoiCropItemSchema>;

export const CrossStageLedgerEntrySchema = z.object({
  key: z.string(),
  value: z.string(),
  stageIndex: z.number().int(),
  framePath: z.string().nullable().optional(),
  frameUrl: z.string().nullable().optional(),
  source: z.string(),
  verified: z.boolean().optional(),
});
export type CrossStageLedgerEntry = z.infer<typeof CrossStageLedgerEntrySchema>;

export const StageItemSchema = z.object({
  index: z.number().int(),
  mode: z.string(),
  act: z.string(),
  assertText: z.string().nullable().optional(),
  execDone: z.boolean(),
  stageStatus: z.string().nullable().optional(),
  isSuperseded: z.boolean().optional(),
  supersededByReplan: z.number().int().nullable().optional(),
  auditPassed: z.boolean().nullable().optional(),
  auditVerdict: z.string().nullable().optional(),
  auditTier: z.string().nullable().optional(),
  auditReason: z.string().nullable().optional(),
  auditObserved: z.string().nullable().optional(),
  auditNeedsReview: z.boolean().nullable().optional(),
  auditReviewReason: z.string().nullable().optional(),
  execObservation: z.string().nullable().optional(),
  finalReflection: z.string().nullable().optional(),
  verificationState: z
    .enum(["audited_pass", "audited_fail", "audited_inconclusive", "executed_unverified"])
    .optional(),
  frameRelativePath: z.string().nullable().optional(),
  frameURLString: z.string().nullable().optional(),
  evidenceFrame: z.string().nullable().optional(),
  framePaths: z.array(z.string()).optional(),
  subActions: z.array(z.string()).optional(),
  keyPoints: z.array(KeyPointItemSchema).optional(),
  roiCrops: z.array(RoiCropItemSchema).optional(),
  segmentIndex: z.number().int().nullable().optional(),
  segmentLabel: z.string().nullable().optional(),
  tStartSec: z.number().nullable().optional(),
  ckptTimeSec: z.number().nullable().optional(),
  tEndSec: z.number().nullable().optional(),
}).passthrough();
export type StageItem = z.infer<typeof StageItemSchema>;

export const TickItemSchema = z.object({
  id: z.string(),
  tick: z.number().int(),
  stage: z.number().int(),
  mode: z.string(),
  verb: z.string(),
  actionSummary: z.string(),
  reasonNote: z.string().nullable().optional(),
  durationMs: z.number(),
  isSkip: z.boolean(),
  frameRelativePath: z.string().nullable().optional(),
});
export type TickItem = z.infer<typeof TickItemSchema>;

export const SetupStepSchema = z.object({
  id: z.string(),
  tool: z.string(),
  label: z.string(),
  status: z.enum(["running", "done", "error", "failed", "skipped"]),
  detail: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
});
export type SetupStep = z.infer<typeof SetupStepSchema>;

export const RunFailureKindSchema = z.enum([
  "assertion_failed",
  "execution_error",
  "timeout",
  "interrupted",
  "max_steps",
  "wall_budget_exceeded",
]);
export type RunFailureKind = z.infer<typeof RunFailureKindSchema>;

export const ReviewEvidenceFrameSchema = z.object({
  framePath: z.string().optional().default(""),
  frameURLString: z.string().nullable().optional(),
  videoTimeSec: z.number().nullable().optional(),
  label: z.string(),
  isCited: z.boolean().optional(),
}).passthrough();
export type ReviewEvidenceFrame = z.infer<typeof ReviewEvidenceFrameSchema>;

export const KeyPointReviewItemSchema = z.object({
  index: z.number().int(),
  point: z.string(),
  originalPassed: z.boolean().nullable().optional(),
  reviewedPassed: z.boolean().optional().default(false),
  agrees: z.boolean().optional().default(false),
  observed: z.string().optional().default(""),
  reason: z.string().optional().default(""),
  citedFrameIndices: z.array(z.number().int()).optional(),
}).passthrough();
export type KeyPointReviewItem = z.infer<typeof KeyPointReviewItemSchema>;

export const StageReviewItemSchema = z.object({
  stageIndex: z.number().int(),
  originalPassed: z.boolean().nullable().optional(),
  reviewedPassed: z.boolean().optional().default(false),
  agrees: z.boolean().optional().default(false),
  reason: z.string().optional().default(""),
  verdict: z.string().nullable().optional(),
  observed: z.string().nullable().optional(),
  citedFrameIndices: z.array(z.number().int()).optional(),
  keyPointReviews: z.array(KeyPointReviewItemSchema).optional(),
  evidenceFrames: z.array(ReviewEvidenceFrameSchema).optional(),
}).passthrough();
export type StageReviewItem = z.infer<typeof StageReviewItemSchema>;

export const StrongReviewSchema = z.object({
  status: z.string().optional().default("confirmed"),
  model: z.string().optional().default(""),
  summary: z.string().optional().default(""),
  overallCorrect: z.boolean().nullable().optional(),
  items: z.array(StageReviewItemSchema).catch([]),
  elapsedSec: z.number().nullable().optional(),
  errorText: z.string().nullable().optional(),
}).passthrough();
export type StrongReview = z.infer<typeof StrongReviewSchema>;

export const PiStageReviewSchema = z.object({
  stageIndex: z.number().int(),
  originalPassed: z.boolean().nullable().optional(),
  finalPassed: z.boolean().optional().default(false),
  disposition: z.string().optional().default(""),
  verdict: z.string().nullable().optional(),
  originalVerdict: z.string().nullable().optional(),
  finalVerdict: z.string().nullable().optional(),
  reason: z.string().optional().default(""),
  initialReason: z.string().nullable().optional(),
  observed: z.string().nullable().optional(),
  rootCause: z.string().nullable().optional(),
  evidenceFrameURLs: z.array(z.string()).optional(),
  evidenceFrames: z.array(z.union([z.string(), ReviewEvidenceFrameSchema])).optional(),
  retryRunId: z.string().nullable().optional(),
  retryVideoURLString: z.string().nullable().optional(),
  retryVideoPath: z.string().nullable().optional(),
}).passthrough();
export type PiStageReview = z.infer<typeof PiStageReviewSchema>;

export const MergedRetrySchema = z.object({
  retryRunId: z.string(),
  stageIndices: z.array(z.number().int()).catch([]),
  passed: z.boolean().optional().default(false),
  wallSec: z.number().nullable().optional(),
  videoURLString: z.string().nullable().optional(),
  videoPath: z.string().nullable().optional(),
  summary: z.string().optional().default(""),
}).passthrough();
export type MergedRetry = z.infer<typeof MergedRetrySchema>;

export const PiReviewSchema = z.object({
  verdict: z.string().optional().default(""),
  overallPassed: z.boolean().optional().default(false),
  outcome: RunOutcomeSchema.nullable().optional(),
  inconclusiveCount: z.number().int().nullable().optional(),
  summary: z.string().optional().default(""),
  rootCause: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  reviewedAtMs: z.number().nullable().optional(),
  stages: z.array(PiStageReviewSchema).catch([]),
  retries: z.array(MergedRetrySchema).catch([]),
}).passthrough();
export type PiReview = z.infer<typeof PiReviewSchema>;

export const MergedSegmentSchema = z.object({
  segmentIndex: z.number().int().optional().default(0),
  segmentRunId: z.string().optional().default(""),
  segmentLabel: z.string().optional().default(""),
  stageIndices: z.array(z.number().int()).catch([]),
  passed: z.boolean().optional().default(false),
  wallSec: z.number().nullable().optional(),
  fatalError: z.string().nullable().optional(),
  videoURLString: z.string().nullable().optional(),
  videoPath: z.string().nullable().optional(),
  videoDurationSec: z.number().nullable().optional(),
}).passthrough();
export type MergedSegment = z.infer<typeof MergedSegmentSchema>;

export const ActiveSubRunSchema = z.object({
  status: SkydiveRunStatusSchema,
  statusLabel: z.string().nullable().optional(),
  stages: z.array(StageItemSchema).catch([]),
  ticks: z.array(TickItemSchema).catch([]),
  stagesPassed: z.number().int().optional(),
  totalStages: z.number().int().optional(),
  startedAtMs: z.number().nullable().optional(),
  errorText: z.string().nullable().optional(),
  compilingMessage: z.string().nullable().optional(),
  compilingDetail: z.string().nullable().optional(),
  compilingRepairRound: z.number().int().nullable().optional(),
  compilingMaxRepairRounds: z.number().int().nullable().optional(),
  compilingReasoningEffort: z.string().nullable().optional(),
}).passthrough();
export const ActiveRetrySchema = ActiveSubRunSchema.extend({
  retryRunId: z.string(),
  targetStageIndices: z.array(z.number().int()).catch([]),
  reason: z.string().optional().default(""),
}).passthrough();
export type ActiveRetry = z.infer<typeof ActiveRetrySchema>;
export const ActiveSegmentSchema = ActiveSubRunSchema.extend({
  segmentRunId: z.string(),
  segmentIndex: z.number().int().optional().default(0),
  segmentLabel: z.string().optional().default(""),
}).passthrough();
export type ActiveSegment = z.infer<typeof ActiveSegmentSchema>;

export const RunCardSchema = z.object({
  runId: z.string(),
  title: z.string().optional().default(""),
  status: SkydiveRunStatusSchema,
  statusLabel: z.string().nullable().optional(),
  outcome: RunOutcomeSchema.nullable().optional(),
  isTerminal: z.boolean().optional(),
  failureKind: z.union([RunFailureKindSchema, z.string()]).nullable().optional(),
  hasWriteAction: z.boolean().optional(),
  attemptedWriteTools: z.array(z.string()).optional(),
  errorText: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  stagesPassed: z.number().int(),
  totalStages: z.number().int(),
  inconclusiveCount: z.number().int().nullable().optional(),
  wallSec: z.number().nullable().optional(),
  reportURLString: z.string().nullable().optional(),
  videoURLString: z.string().nullable().optional(),
  posterURLString: z.string().nullable().optional(),
  runDirectoryPath: z.string().optional().default(""),
  hasReportFile: z.boolean(),
  hasVideo: z.boolean().optional(),
  sharedURLString: z.string().nullable().optional(),
  totalTimelineSec: z.number().nullable().optional(),
  totalWallSec: z.number().nullable().optional(),
  piReview: PiReviewSchema.nullable().optional(),
  strongReview: StrongReviewSchema.nullable().optional(),
  segments: z.array(MergedSegmentSchema).catch([]).optional(),
  activeRetry: ActiveRetrySchema.nullable().optional(),
  activeSegment: ActiveSegmentSchema.nullable().optional(),
  model: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  stages: z.array(StageItemSchema).default([]),
  ticks: z.array(TickItemSchema).default([]),
  setupSteps: z.array(SetupStepSchema).optional(),
  roiCrops: z.array(RoiCropItemSchema).optional(),
  crossStageLedger: z.array(CrossStageLedgerEntrySchema).optional(),
  appTransitions: z.array(z.string()).readonly().optional(),
  recordingError: z.string().nullable().optional(),
  startedAtMs: z.number().nullable().optional(),
  tokenUsage: TokenUsageSchema.nullable().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type RunCard = z.infer<typeof RunCardSchema>;

export const RunHistoryEntrySchema = z.object({
  runId: z.string(),
  runDir: z.string().optional(),
  title: z.string().nullable(),
  platform: z.string().nullable(),
  pluginId: z.string().nullable(),
  deviceId: z.string().nullable(),
  mtimeMs: z.number(),
  createdAtMs: z.number(),
  updatedAt: z.string(),
  sizeBytes: z.number(),
  outcome: RunOutcomeSchema.nullable(),
  status: z.string(),
  isTerminal: z.boolean(),
  stagesPassed: z.number().int(),
  verifiedStages: z.number().int(),
  executedUnverifiedStages: z.number().int(),
  totalStages: z.number().int(),
  wallSec: z.number().nullable(),
  totalWallSec: z.number().nullable(),
  totalWallMs: z.number().nullable().optional(),
  setupWallMs: z.number().nullable().optional(),
  execWallMs: z.number().nullable().optional(),
  durationMs: z.number().nullable(),
  hasVideo: z.boolean(),
  hasReport: z.boolean(),
});
export type RunHistoryEntry = z.infer<typeof RunHistoryEntrySchema>;

export const CHAT_MEDIA_URL_PREFIX = "/chat-media/" as const;
export const CHAT_MEDIA_RELATIVE_PATH_RE =
  /^\/chat-media\/[A-Za-z0-9._/-]+\.(?:jpg|jpeg|png|webp)$/i;

export function isSafeChatMediaRelativeUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  if (!CHAT_MEDIA_RELATIVE_PATH_RE.test(url)) return false;
  if (url.includes("..") || url.includes("//")) return false;
  const segments = url.slice(CHAT_MEDIA_URL_PREFIX.length).split("/");
  return segments.every((seg) => seg.length > 0 && seg !== ".");
}

export const ChatToolCallItemSchema = z.object({
  id: z.string(),
  toolName: z.string(),
  argsSummary: z.string(),
  status: ToolCallStatusSchema,
  outputPreview: z.string().nullable().optional(),
  elapsedMs: z.number().nullable().optional(),
  runCard: RunCardSchema.nullable().optional(),
  argsJson: z.string().nullable().optional(),
  mediaUrl: z.string().nullable().optional(),
  category: ToolCallCategorySchema.nullable().optional(),
  liveTailLines: z.array(z.string()).nullable().optional(),
  progressText: z.string().nullable().optional(),
  precedingText: z.string().nullable().optional(),
});
export type ChatToolCallItem = z.infer<typeof ChatToolCallItemSchema>;

export const ChatImageAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  dataBase64: z.string().optional(),
  previewUrl: z.string().optional(),
  assetId: z.string().optional(),
  relativePath: z.string().optional(),
  url: z.string().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  byteSize: z.number().int().optional(),
  includedInContext: z.boolean().optional(),
});
export type ChatImageAttachment = z.infer<typeof ChatImageAttachmentSchema>;

export const ContextWindowStateSchema = z.object({
  usedTokens: z.number().nullable(),
  contextWindow: z.number().int(),
  fillRatio: z.number().nullable(),
  reserveTokens: z.number().int(),
  keepRecentTokens: z.number().int(),
  cacheHitRate: z.number().nullable(),
});
export type ContextWindowState = z.infer<typeof ContextWindowStateSchema>;

export const AskUserKindSchema = z.enum(["single_select", "multi_select", "text", "form"]);
export type AskUserKind = z.infer<typeof AskUserKindSchema>;

export const AskUserOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
});
export type AskUserOption = z.infer<typeof AskUserOptionSchema>;

export const AskUserFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  maskInput: z.boolean().optional(),
  placeholder: z.string().nullable().optional(),
  defaultValue: z.string().nullable().optional(),
});
export type AskUserField = z.infer<typeof AskUserFieldSchema>;

export const AskUserRequestSchema = z.object({
  requestId: z.string(),
  title: z.string(),
  prompt: z.string(),
  kind: AskUserKindSchema,
  options: z.array(AskUserOptionSchema).optional(),
  fields: z.array(AskUserFieldSchema).optional(),
  allowSkip: z.boolean().optional(),
});
export type AskUserRequest = z.infer<typeof AskUserRequestSchema>;

export const AskUserResponseStatusSchema = z.enum(["submitted", "skipped", "cancelled"]);
export type AskUserResponseStatus = z.infer<typeof AskUserResponseStatusSchema>;

export const AskUserResponseSchema = z.object({
  requestId: z.string(),
  status: AskUserResponseStatusSchema,
  selectedIds: z.array(z.string()).optional(),
  text: z.string().optional(),
  fieldValues: z.record(z.string()).optional(),
});
export type AskUserResponse = z.infer<typeof AskUserResponseSchema>;

export const FollowUpQueueItemSchema = z.object({
  id: z.string(),
  text: z.string(),
  images: z.array(ChatImageAttachmentSchema).optional(),
  createdAtMs: z.number().optional(),
});
export type FollowUpQueueItem = z.infer<typeof FollowUpQueueItemSchema>;

export const TaskStageSnapshotDTOSchema = z.object({
  index: z.number().int(),
  act: z.string(),
  assertText: z.string().optional(),
  execDone: z.boolean(),
  auditPassed: z.boolean().nullable().optional(),
  auditVerdict: z.string().nullable().optional(),
  auditTier: z.string().nullable().optional(),
  auditReason: z.string().nullable().optional(),
  auditObserved: z.string().nullable().optional(),
  verificationState: z
    .enum(["audited_pass", "audited_fail", "audited_inconclusive", "executed_unverified"])
    .optional(),
});
export type TaskStageSnapshotDTO = z.infer<typeof TaskStageSnapshotDTOSchema>;

export const TaskSnapshotDTOSchema = z.object({
  taskId: z.string(),
  sessionId: z.string().nullable(),
  pluginId: PluginIdSchema,
  deviceId: DeviceIdSchema,
  platform: PlatformKindSchema,
  prompt: z.string(),
  status: z.string(),
  outcome: RunOutcomeSchema.nullable(),
  inconclusiveCount: z.number().int(),
  hasWriteAction: z.boolean(),
  generation: GenerationIdSchema.optional(),
  isTerminal: z.boolean(),
  executionDone: z.boolean(),
  ok: z.boolean().nullable(),
  intentText: z.string().nullable(),
  actionText: z.string().nullable(),
  harnessStatus: z.string().nullable(),
  startedAtMs: z.number().nullable(),
  isDeviceUIAutomationRunning: z.boolean(),
  assistantText: z.string().nullable(),
  errorText: z.string().nullable(),
  pendingQuestion: AskUserRequestSchema.nullable(),
  runId: z.string().nullable(),
  stagesPassed: z.number().int(),
  totalStages: z.number().int(),
  tickCount: z.number().int(),
  wallSec: z.number().nullable(),
  reportPath: z.string().nullable(),
  reportURL: z.string().nullable(),
  videoPath: z.string().nullable(),
  stages: z.array(TaskStageSnapshotDTOSchema),
});
export type TaskSnapshotDTO = z.infer<typeof TaskSnapshotDTOSchema>;

export const SkydiveBackendSchema = z.enum([
  "openai-compatible",
  "anthropic",
  "deepseek",
  "ollama",
]);
export type SkydiveBackend = z.infer<typeof SkydiveBackendSchema>;

export const MentionSourcesSchema = z.object({
  deeplinks: z
    .array(
      z.object({
        id: z.string().optional(),
        name: z.string().optional(),
        label: z.string().optional(),
        schema: z.string().optional(),
        url: z.string().optional(),
        note: z.string().optional(),
      }),
    )
    .default([]),
  runs: z
    .array(
      z.object({
        runId: z.string(),
        title: z.string(),
        status: z.string().optional(),
        outcome: z.string().nullable().optional(),
        passed: z.boolean().nullable().optional(),
        platform: z.string().optional(),
        updatedAt: z.string().optional(),
      }),
    )
    .default([]),
  devices: z
    .array(
      z.object({
        serial: z.string(),
        label: z.string(),
        platform: z.string().optional(),
        kind: z.string().optional(),
        status: z.string().optional(),
        state: z.string().optional(),
      }),
    )
    .default([]),
  caseFiles: z
    .array(
      z.object({
        path: z.string(),
        name: z.string(),
        platform: z.string().optional(),
        summary: z.string().optional(),
      }),
    )
    .default([]),
});
export type MentionSources = z.infer<typeof MentionSourcesSchema>;
