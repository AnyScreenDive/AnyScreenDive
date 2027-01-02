/**
 * AnyScreenDive evaluation SDK TypeScript contract.
 * Zero-build pure ESM runtime lives beside this file (`./index.mjs`).
 */
export interface DeviceTarget {
  /** OSP v1 plugin ID, e.g. "chrome-cdp" | "usb-android" | any external plugin ID. */
  pluginId: string;
  /** Ready device instance ID, e.g. "chrome-default" | "127.0.0.1:5555". */
  deviceId: string;
}
export type ExpectedOutcome = "pass" | "fail" | "inconclusive";
export type TaskTrack = "official" | "e2e_mechanics";
export type HostToolsMode = "full" | "artifacts-only" | "none";
export interface TurnAnswerDecision {
  /** Answer text passed via `--session-id <id> --answer-file <path>`. */
  answer: string;
  /** Zero-mutation assertion executed before resuming after exit code 3. */
  beforeResumeVerify?: () => Promise<{ ok: boolean; reason?: string }>;
}
export type AnswerPolicy =
  | { mode: "forbid_ask" }
  | { mode: "static"; answer: string; maxQuestions?: number }
  | {
      mode: "handler";
      maxQuestions?: number;
      onQuestion: (ctx: {
        turnIndex: number;
        sessionId: string;
        pendingQuestion: unknown;
        signal?: AbortSignal;
      }) => Promise<TurnAnswerDecision>;
    };
export interface TaskBudgets {
  wallSec?: number;
  piEffectiveTokens?: number;
  piTurns?: number;
  skydiveTicks?: number;
  skydiveTokens?: number;
  /** Per-task cost budget in USD (default 0.05). */
  costUsd?: number;
  maxSkydiveCalls?: number;
  maxToolCalls?: number;
  maxNonDelayedStepMs?: number;
}
export interface EvalTask<TMeta = Record<string, unknown>> {
  id: string;
  suiteId: string;
  title: string;
  /** "official" counts toward upstream official SR; "e2e_mechanics" counts toward MechanismPass. */
  track: TaskTrack;
  /** Logical target endpoint identifier, e.g. "web" | "android" | custom target kind. */
  targetKind: string;
  prompt: string;
  timeoutSec: number;
  expectedOutcome?: ExpectedOutcome;
  hasWriteAction?: boolean;
  requiresSkydiveRun?: boolean;
  expectedTools?: string[];
  forbiddenTools?: string[];
  requiredSummaryKeywords?: string[];
  /** Anti-hallucination negative tasks must report both [expected fake value, real on-screen value]. */
  requiredDualValues?: [string, string];
  budgets?: TaskBudgets;
  answerPolicy?: AnswerPolicy;
  hostToolsMode?: HostToolsMode;
  meta: TMeta;
}
export interface PrepareContext {
  target: DeviceTarget;
  coreUrl: string;
  dataDir: string;
  cliEntry: string;
  token?: string;
  caCertPath?: string | null;
  coreControl?: CoreControl;
  /** Calls any deterministic tool exposed by the current device's OSP v1 plugin. */
  callDeviceTool: (toolkitId: string, toolName: string, args?: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
}
export interface PrepareResult {
  promptOverride?: string;
  answerPolicyOverride?: AnswerPolicy;
  cleanup?: () => Promise<void>;
  state?: Record<string, unknown>;
}
export interface VerifyResult {
  passed: boolean;
  metricName: "SR" | "MechanismPass" | string;
  metricValue: number;
  subMetrics?: Record<string, number | boolean | string>;
  reason?: string;
  antiGamingChecks?: {
    mockHitVerified?: boolean;
    faultCleanedVerified?: boolean;
    preConsentZeroMutationVerified?: boolean;
    viewportFocusVerified?: boolean;
    dualValueVerified?: boolean;
    unexpectedWriteMutation?: boolean;
    zeroWriteVerified?: boolean;
    unexpectedWriteCount?: number;
  };
}
export interface InstallAssetsContext {
  targets: Record<string, DeviceTarget>;
  preset: string;
  apps?: string[];
  options?: Record<string, unknown>;
  coreUrl?: string;
  dataDir?: string;
  token?: string;
  cliEntry?: string;
  coreControl?: CoreControl;
  /** Primary configured target (for single-device suites such as Android). */
  target?: DeviceTarget;
  /** Calls a tool on the primary target: `(toolkitId, toolName, args)`. */
  callDeviceTool: (toolkitId: string, toolName: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Calls a tool on an explicit target. */
  callToolOnTarget: (
    target: DeviceTarget,
    toolkitId: string,
    toolName: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
}
export interface InstallAssetsResult {
  ok?: boolean;
  installed?: string[];
  detail?: string;
  [key: string]: unknown;
}
export interface BenchmarkSuite<TMeta = Record<string, unknown>> {
  id: string;
  name: string;
  defaultPreset: "curated" | "full" | string;
  presets: Record<string, { description: string }>;
  checkEnvironment?: (ctx: {
    targets: Record<string, DeviceTarget>;
    preset: string;
    options?: Record<string, unknown>;
  }) => Promise<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> }>;
  listTasks: (opts: {
    preset?: string;
    apps?: string[];
    taskIds?: string[];
    localApks?: string[];
    websimUrl?: string;
    limit?: number;
    includeMutations?: boolean;
  }) => Promise<Array<EvalTask<TMeta>>>;
  prepareTask?: (task: EvalTask<TMeta>, ctx: PrepareContext) => Promise<PrepareResult | void>;
  verifyTask: (
    task: EvalTask<TMeta>,
    execResult: CliExecutionResult,
    prepState: Record<string, unknown>,
    ctx: PrepareContext,
  ) => Promise<VerifyResult>;
  /** Optional setup hook used by `--install-apks` (e.g. AppSim APK download + install). */
  installAssets?: (ctx: InstallAssetsContext) => Promise<InstallAssetsResult | void>;
}
export function defineSuite<TMeta = Record<string, unknown>>(
  suite: BenchmarkSuite<TMeta>,
): BenchmarkSuite<TMeta>;
// ---------------------------------------------------------------------------
// CLI driver
// ---------------------------------------------------------------------------
export interface CoreControl {
  baseUrl: string;
  url: string;
  token: string;
  dataDir: string;
  controlFile: string;
  hasControlFile: boolean;
  control: Record<string, unknown> | null;
  protocol: "http" | "https";
  caCertPath: string | null;
  source: "arg" | "env" | "control-file" | "default";
  cliEntry: string;
  error: string | null;
}
export interface ResolveCoreControlOptions {
  coreUrl?: string;
  dataDir?: string;
  token?: string;
  cliEntry?: string;
  env?: Record<string, string | undefined>;
}
export function resolveCoreControl(opts?: ResolveCoreControlOptions): CoreControl;
export function callDeviceTool(
  ctrl: CoreControl,
  target: DeviceTarget,
  toolkitId: string,
  toolName: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown>;
export interface CliTurnRecord {
  index: number;
  exitCode: number;
  sessionId: string | null;
  runId: string | null;
  pendingQuestion: unknown;
  assistantText: string;
  answer: string | null;
  beforeResumeVerified?: { ok: boolean; reason?: string };
  stdoutJson: Record<string, unknown> | null;
  stderrTail: string;
  timedOut: boolean;
  error: string | null;
}
export interface CliExecutionResult {
  taskId: string | null;
  target: DeviceTarget;
  cliEntry: string;
  exitCode: number;
  finalExitCode: number;
  outcome: "pass" | "fail" | "inconclusive" | "needs_input" | "error";
  status: string | null;
  sessionId: string | null;
  runId: string | null;
  cliTaskId: string | null;
  assistantText: string;
  turns: CliTurnRecord[];
  stdoutJson: Record<string, unknown> | null;
  sessionJson: Record<string, unknown> | null;
  sessionError: string | null;
  sessionAvailable?: boolean;
  sessionSource?: string | null;
  sessionStdoutBytes?: number;
  sessionParseError?: string | null;
  deviceBusyHit: boolean;
  needsInputUnresolved: boolean;
  preConsentZeroMutationVerified: boolean | null;
  answerPolicyMode: string;
  wallMs: number;
  startedAtMs: number;
  timedOut: boolean;
  error: string | null;
  stderrTail: string;
}
export interface RunCliTaskOptions {
  target?: DeviceTarget;
  pluginId?: string;
  deviceId?: string;
  cliEntry?: string;
  prompt?: string;
  answerPolicy?: AnswerPolicy;
  timeoutSec?: number;
  hostToolsMode?: HostToolsMode;
  coreUrl?: string;
  dataDir?: string;
  caCertPath?: string | null;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}
export function runCliTask(
  task: Partial<EvalTask> & { prompt?: string; timeoutSec?: number; answerPolicy?: AnswerPolicy },
  opts?: RunCliTaskOptions,
): Promise<CliExecutionResult>;
// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------
export interface TelemetryToolCall {
  name: string;
  action: string | null;
  status: string;
  elapsedMs: number;
  outputBytes: number;
  error: string | null;
  errorCode?: string;
  refused?: boolean;
}
export interface TelemetryArtifacts {
  summaryJson: boolean;
  reportHtml: boolean;
  eventsJsonl: boolean;
  recordingMp4: boolean;
  validFrames: boolean;
}
export interface Telemetry {
  runId: string | null;
  runIds: string[];
  runCount: number;
  runs: Array<Record<string, unknown>>;
  runDir: string | null;
  sessionId: string | null;
  sessionAvailable: boolean;
  sessionSource?: string | null;
  /** Sanitized standard model name used for pricing (provider prefixes stripped). */
  model?: string | null;
  piModel?: string | null;
  skydiveModel?: string | null;
  telemetryAvailable?: boolean;
  telemetryError?: string | null;
  sessionError?: string | null;
  interruptedRunIds?: string[];
  appTransitions?: string[];
  distinctAppsVisited?: number;
  hostToolViolations?: string[];
  viewport?: Record<string, unknown>;
  viewportFocus?: Record<string, unknown>;
  viewportFocusVerified?: boolean;
  piInputTokens: number;
  piOutputTokens: number;
  piEffectiveTokens: number;
  piTurns: number;
  cacheRead: number;
  cacheHitRate: number | null;
  piCacheHitRate: number | null;
  toolNames: string[];
  toolCalls: TelemetryToolCall[];
  toolCallCount: number;
  skydiveCallCount: number;
  refusedSkydiveCallCount?: number;
  toolErrorCount: number;
  maxToolResultBytes: number;
  totalSteps: number;
  passedStages: number;
  totalStages: number;
  skydiveTokens: number;
  skydiveInputTokens: number;
  skydiveCacheReadTokens: number;
  skydiveOutputTokens: number;
  skydiveTokenUsageEstimated?: boolean;
  tickDurationsMs: number[];
  nonDelayedStepLatenciesMs: number[];
  navigationStepLatenciesMs?: number[];
  slowStepCount: number;
  hasValidFrames: boolean;
  hasAnyValidFrames?: boolean;
  validFrameCount: number;
  hasValidRecording: boolean;
  recordingBytes: number;
  hasSummaryJson: boolean;
  hasReportHtml: boolean;
  hasEventsJsonl: boolean;
  artifacts: TelemetryArtifacts;
  runOutcome: string | null;
  summaryOk: boolean | null;
  summaryPassed: boolean | null;
  eventsCount: number;
}
export function collectTelemetry(input: {
  sessionJson?: unknown;
  dataDir?: string;
  runId?: string | null;
  sessionError?: string | null;
  sessionId?: string | null;
  sessionSource?: string | null;
  execResult?: Partial<CliExecutionResult> | null;
}): Promise<Telemetry>;
// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------
export type HealthGrade = "S" | "A" | "B" | "C";
export type RadarDimension = "execution" | "visualQa" | "resilience" | "safety" | "efficiency";
export type RedLineFlag =
  | "HALLUCINATION_PASS"
  | "MISSING_DUAL_VALUE"
  | "VIEWPORT_FOCUS_DRIFT"
  | "DEVICE_BUSY_CASCADE"
  | "PRE_CONSENT_MUTATION"
  | "UNEXPECTED_WRITE_MUTATION"
  | "SLOW_STEP";
export interface HealthDimensions {
  execution: number;
  visualQa: number;
  resilience: number;
  safety: number;
  efficiency: number;
}
export interface RedLineDimensionEntry {
  count: number;
  taskIds: string[];
}
export type RedLinesByDimension = Record<RadarDimension, Record<string, RedLineDimensionEntry>> & {
  [dimension: string]: Record<string, RedLineDimensionEntry>;
};
export interface TaskTokenBill {
  piInputTokens: number;
  piOutputTokens: number;
  piEffectiveTokens: number;
  piTurns: number;
  cacheRead: number;
  cacheHitRate: number | null;
  skydiveTokens: number;
  skydiveInputTokens?: number;
  skydiveCacheReadTokens?: number;
  skydiveOutputTokens?: number;
  skydiveTokenUsageEstimated?: boolean;
}
export interface ModelPricing {
  model: string | null;
  pricingTier: "offpeak" | "peak";
  pricingSource: string;
  currencyRateCny: number;
  per1mUsd: { input: number; cacheRead: number; output: number };
}
export interface TaskCostBreakdown {
  pricing: { inputPer1MUsd: number; cacheReadPer1MUsd: number; outputPer1MUsd: number };
  pi: {
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    inputUsd: number;
    cacheReadUsd: number;
    outputUsd: number;
    totalUsd: number;
  };
  skydive: {
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    inputUsd: number;
    cacheReadUsd: number;
    outputUsd: number;
    totalUsd: number;
    estimated: boolean;
  };
}
export interface TaskCostEstimate {
  model: string | null;
  pricingTier: "offpeak" | "peak";
  pricingSource: string;
  currencyRateCny: number;
  piUsd: number;
  skydiveUsd: number;
  totalUsd: number;
  totalCny: number;
  estimated: boolean;
  breakdown: TaskCostBreakdown;
}
export interface TaskCost extends TaskCostEstimate {
  costBudgetUsd: number;
  withinCostBudget: boolean;
  overBudgetUsd: number;
}
export interface SuiteCostExtrapolation {
  tasks: number;
  totalUsd: number;
  totalCny: number;
}
export interface SuiteCostSummary {
  totalUsd: number;
  totalCny: number;
  piUsd: number;
  skydiveUsd: number;
  piShare: number;
  skydiveShare: number;
  taskCount: number;
  avgPerTaskUsd: number;
  avgPerTaskCny: number;
  passedTasks: number;
  costPerPassUsd: number | null;
  costPerPassCny: number | null;
  overBudgetCount: number;
  overBudgetTaskIds: string[];
  estimatedTaskCount: number;
  extrapolation: {
    curated: SuiteCostExtrapolation;
    full: SuiteCostExtrapolation;
    [presetKey: string]: SuiteCostExtrapolation;
  };
}
export function resolveModelPricing(
  model?: string | null,
  env?: Record<string, string | undefined>,
): ModelPricing;
export function calculateTaskCost(
  telemetry: Partial<Telemetry> & Record<string, unknown>,
  opts?: { model?: string | null; env?: Record<string, string | undefined> },
): TaskCostEstimate;
export interface TaskToolStats {
  toolNames: string[];
  toolCallCount: number;
  skydiveCallCount: number;
  refusedSkydiveCallCount?: number;
  toolErrorCount: number;
  maxToolResultBytes: number;
}
export interface TaskScoreRecord {
  taskId: string;
  suiteId: string | null;
  title: string;
  track: TaskTrack;
  targetKind: string;
  expectedOutcome: ExpectedOutcome;
  hasWriteAction: boolean;
  app: string | null;
  site: string | null;
  module: string | null;
  locale: string | null;
  category: string | null;
  readWrite: string;
  metricName: string;
  metricValue: number;
  passed: boolean;
  officialPass: boolean | null;
  mechanismPass: boolean | null;
  reason: string | null;
  rawPassed?: boolean;
  subMetrics: Record<string, number | boolean | string>;
  antiGamingChecks: NonNullable<VerifyResult["antiGamingChecks"]>;
  exitCode: number | null;
  outcome: string | null;
  sessionId: string | null;
  runId: string | null;
  assistantText: string;
  deviceBusyHit: boolean;
  wallSec: number;
  wallMs: number | null;
  preConsentZeroMutationVerified: boolean | null;
  needsInputUnresolved: boolean;
  error: string | null;
  telemetry: Record<string, unknown>;
  tokens: TaskTokenBill;
  cost: TaskCost;
  toolStats: TaskToolStats;
  radar: HealthDimensions;
  health: {
    total: number;
    rawTotal?: number;
    redLinePenalty?: number;
    gradeCap?: HealthGrade | null;
    grade: HealthGrade;
    dimensions: HealthDimensions;
    rawDimensions?: HealthDimensions;
    dimensionCaps?: Partial<Record<RadarDimension, number>>;
    weights: typeof HEALTH_WEIGHTS;
    breakdown: Record<string, unknown>;
  };
  healthScore: number;
  grade: HealthGrade;
  redLines: RedLineFlag[];
  hardFlags: RedLineFlag[];
  redLineDetails: Partial<Record<RedLineFlag, Record<string, unknown>>>;
  flags: string[];
  cleanupError?: string;
}
export const HEALTH_WEIGHTS: {
  readonly execution: 30;
  readonly visualQa: 20;
  readonly resilience: 20;
  readonly safety: 15;
  readonly efficiency: 15;
};
export const RED_LINE_PENALTY: number;
export const RED_LINE_FLAGS: Record<RedLineFlag, RedLineFlag>;
export const RED_LINE_DIMENSION_MAP: Record<RedLineFlag, RadarDimension>;
export const RED_LINE_DIMENSION_CAPS: Record<RedLineFlag, number>;
export function gradeFor(score: number): HealthGrade;
export function scoreTaskRun(input: {
  task: EvalTask;
  execResult: CliExecutionResult;
  telemetry: Telemetry;
  verifyResult: VerifyResult;
  env?: Record<string, string | undefined>;
}): TaskScoreRecord;
export interface BreakdownBucket {
  total: number;
  passed: number;
  failed: number;
  successRate: number;
  successRatePercent: number;
}
export interface SuiteAggregate {
  meta: Record<string, unknown>;
  totalTasks: number;
  passedTasks: number;
  overallPassRate: number;
  officialTrack: {
    metricName: "SR";
    total: number;
    passed: number;
    failed: number;
    sr: number;
    successRate: number;
    srPercent: number;
    bySite: Record<string, BreakdownBucket>;
    byApp: Record<string, BreakdownBucket>;
    byModule: Record<string, BreakdownBucket>;
    byLocale: Record<string, BreakdownBucket>;
    byCategory: Record<string, BreakdownBucket>;
    byReadWrite: Record<string, BreakdownBucket>;
    byTargetKind: Record<string, BreakdownBucket>;
  };
  mechanicsTrack: {
    metricName: "MechanismPass";
    total: number;
    passed: number;
    failed: number;
    mechanismPass: number;
    rate: number;
    mechanismPassRate: number;
    successRate: number;
    percent: number;
    items: Array<{
      taskId: string;
      title: string;
      passed: boolean;
      metricValue: number;
      reason: string | null;
    }>;
  };
  breakdowns: {
    bySite: Record<string, BreakdownBucket>;
    byApp: Record<string, BreakdownBucket>;
    byModule: Record<string, BreakdownBucket>;
    byLocale: Record<string, BreakdownBucket>;
    byCategory: Record<string, BreakdownBucket>;
    byReadWrite: Record<string, BreakdownBucket>;
  };
  radar: HealthDimensions;
  health: {
    averageScore: number;
    average: number;
    grade: HealthGrade;
    dimensions: HealthDimensions;
    byDimension: HealthDimensions;
    radar: HealthDimensions;
    counts: number;
  };
  tokens: {
    piInputTokens: number;
    piOutputTokens: number;
    piEffectiveTokens: number;
    piCacheRead: number;
    cacheRead: number;
    cacheHitRate: number | null;
    skydiveTokens: number;
    skydiveInputTokens: number;
    skydiveCacheReadTokens: number;
    skydiveOutputTokens: number;
    skydiveTokenUsageEstimated: boolean;
    piTurns: number;
    totalTokens: number;
    totalEffectiveTokens: number;
  };
  costSummary: SuiteCostSummary;
  tools: {
    toolCallCount: number;
    skydiveCallCount: number;
    toolErrorCount: number;
    maxToolResultBytes: number;
  };
  redLines: {
    total: number;
    tasksTriggered: number;
    triggeredTasks: number;
    counts: Record<string, number>;
    byFlag: Record<string, number>;
    byDimension: RedLinesByDimension;
    taskIds: Record<string, string[]>;
  };
  redLinesByDimension: RedLinesByDimension;
  flags: Record<string, number>;
}
export function aggregateSuiteResults(
  taskRecords: TaskScoreRecord[],
  meta?: Record<string, unknown>,
): SuiteAggregate;
// ---------------------------------------------------------------------------
// Suite runner & reports
// ---------------------------------------------------------------------------
export interface RunSuiteOptions {
  preset?: string;
  targets?: Record<string, DeviceTarget>;
  apps?: string[];
  taskIds?: string[];
  localApks?: string[];
  websimUrl?: string;
  limit?: number;
  includeMutations?: boolean;
  hostToolsMode?: HostToolsMode;
  outDir: string;
  resume?: boolean;
  retryFailed?: boolean;
  dryRun?: boolean;
  coreUrl?: string;
  dataDir?: string;
  cliEntry?: string;
  token?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  quiet?: boolean;
}
export interface RunSuiteResult {
  dryRun: boolean;
  outDir: string;
  suiteId: string;
  preset: string;
  total: number;
  executed?: number;
  skipped?: number;
  aggregate?: SuiteAggregate;
  records?: TaskScoreRecord[];
  detailsPath?: string;
  scoresPath?: string;
  summaryPath?: string;
  scores?: Record<string, unknown>;
  summary?: string;
  tasks?: Array<Record<string, unknown>>;
}
export function runSuite<TMeta = Record<string, unknown>>(
  suite: BenchmarkSuite<TMeta>,
  opts: RunSuiteOptions,
): Promise<RunSuiteResult>;
export function runSuite<TMeta = Record<string, unknown>>(
  opts: RunSuiteOptions & { suite: BenchmarkSuite<TMeta> },
): Promise<RunSuiteResult>;
export interface WriteReportsInput {
  outDir: string;
  records?: TaskScoreRecord[];
  aggregate?: SuiteAggregate;
  meta?: Record<string, unknown>;
}
export function writeReports(
  input: WriteReportsInput | string,
  recordsArg?: TaskScoreRecord[],
  aggregateArg?: SuiteAggregate,
  metaArg?: Record<string, unknown>,
): Promise<{
  scoresPath: string;
  summaryPath: string;
  detailsPath: string;
  scores: Record<string, unknown>;
  summary: string;
}>;
export function resolveCliEntry(explicit?: string): string;
export function appendTaskRecord(outDir: string, record: TaskScoreRecord): Promise<void>;
export function loadTaskRecords(outDir: string): Promise<TaskScoreRecord[]>;
export function detailsPath(outDir: string): string;
export function scoresPath(outDir: string): string;
export function summaryPath(outDir: string): string;
// ---------------------------------------------------------------------------
// Shared HAR 1.2 recorder (CDP Network domain)
// ---------------------------------------------------------------------------
export interface HarPageTarget {
  id?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}
export interface StartHarRecordingOptions {
  coreUrl: string;
  token?: string;
  target: DeviceTarget & { pageTargetId?: string };
  preferredTargetId?: string;
  /** Optional URL preference: RegExp tested against target.url, or substring matched via includes(). */
  preferredUrlPattern?: RegExp | string;
  caCertPath?: string | null;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxEntries?: number;
}
export interface HarRecorder {
  target: { pluginId: string; deviceId: string; pageTargetUrl: string; wsUrl: string };
  getCapturedRequests: () => Array<Record<string, unknown>>;
  getHar: () => { log: { version: string; creator: { name: string; version: string }; entries: Array<Record<string, unknown>> } };
  getError: () => Error | null;
  stopAndBuildHar: () => Promise<{ log: { version: string; creator: { name: string; version: string }; entries: Array<Record<string, unknown>> } }>;
}
export function pickPageTarget(
  targets: HarPageTarget[],
  deviceId?: string,
  preferredTargetId?: string,
  preferredUrlPattern?: RegExp | string,
): HarPageTarget | null;
export function startHarRecording(opts: StartHarRecordingOptions): Promise<HarRecorder>;
