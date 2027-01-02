/** Pure live progress and three-state verdict (`pass` / `fail` / `inconclusive`) reducer for Skydive runs. */

import type {
  CrossStageLedgerEntry,
  KeyPointItem,
  RoiCropItem,
  RunCard,
  RunOutcome,
  SetupStep,
  SkydiveRunStatus,
  StageItem,
  TickItem,
  TokenUsage,
} from "@anyscreendive/protocol";
import {
  collectRawStageFrames,
  deriveFailureKind,
  deriveVerificationState,
  isInconclusiveToken,
  isStageAuditedPass,
  isStageSuperseded,
  mergeCrossStageLedgerEntries,
  mergeStringLists,
  normalizeStageStatus,
  normalizeVerdict,
  parseFailureKind,
  parseStringList,
  parseVerificationState,
  sampleRepresentativeItems,
  type RunFailureKind,
  type StageVerificationState,
} from "./run-card-fields.ts";

export {
  collectRawStageFrames,
  deriveFailureKind,
  deriveVerificationState,
  isInconclusiveToken,
  isStageAuditedPass,
  isStageSuperseded,
  mergeCrossStageLedgerEntries,
  mergeStringLists,
  normalizeStageStatus,
  normalizeVerdict,
  parseFailureKind,
  parseStringList,
  parseVerificationState,
  sampleRepresentativeItems,
  type RunFailureKind,
  type StageVerificationState,
} from "./run-card-fields.ts";

export interface SkydiveStageState extends StageItem {
  errorText: string | null;
  execObservation?: string | null;
  finalReflection?: string | null;
}

export interface SkydiveRunCardState extends RunCard {
  stages: SkydiveStageState[];
  ticks: TickItem[];
  setupSteps: SetupStep[];
  roiCrops: RoiCropItem[];
  crossStageLedger: CrossStageLedgerEntry[];
  hasWriteAction: boolean;
  failureKind: RunFailureKind | null;
  attemptedWriteTools: string[];
  totalWallSec: number | null;
  reportedInconclusiveCount: number | null;
  wallSec: number | null;
  hasVideo: boolean;
  isTerminal: boolean;
  statusLabel: string | null;
  inconclusiveCount: number | null;
  hasLiveActionCues?: boolean;
}

export interface SkydiveProgressUpdate {
  readonly text: string;
  readonly stageIndex?: number | null;
  readonly stageTotal?: number | null;
  readonly phase: string;
}

export interface SkydiveVisualCue {
  readonly type: "visual_cue";
  readonly kind: "tap" | "swipe";
  readonly x: number;
  readonly y: number;
  readonly x2?: number;
  readonly y2?: number;
  readonly nx: number;
  readonly ny: number;
  readonly nx2?: number;
  readonly ny2?: number;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly label?: string;
}

export interface SkydiveReduceContext {
  readonly onProgress?: (update: SkydiveProgressUpdate) => void;
  readonly onVisualCue?: (cue: SkydiveVisualCue) => void;
  readonly getStreamDimensions?: () => { width: number; height: number } | null;
  readonly resolveOutcome?: (
    card: SkydiveRunCardState,
    event: Record<string, unknown>,
  ) => SkydiveRunStatus | null | undefined;
  readonly onCustomEvent?: (
    card: SkydiveRunCardState,
    kind: string,
    event: Record<string, unknown>,
  ) => void;
  readonly formatStatusLabel?: (status: SkydiveRunStatus) => string;
  readonly formatProgressText?: (
    phase: string,
    fallback: string,
    event: Record<string, unknown>,
  ) => string;
}

const STATUS_LABELS: Readonly<Record<SkydiveRunStatus, string>> = {
  compiling: "Planning",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finiteInt(value: unknown): number | null {
  const n = finiteNum(value);
  return n !== null ? Math.trunc(n) : null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function isRunStatusTerminal(status: SkydiveRunStatus): boolean {
  return status !== "compiling" && status !== "running";
}

export function runStatusLabel(status: SkydiveRunStatus): string {
  return STATUS_LABELS[status];
}

export function runStatusOutcome(status: SkydiveRunStatus): RunOutcome | null {
  if (!isRunStatusTerminal(status)) return null;
  if (status === "passed") return "pass";
  if (status === "inconclusive") return "inconclusive";
  return "fail";
}

export function isStageInconclusive(stage: Pick<SkydiveStageState, "auditVerdict" | "stageStatus" | "keyPoints">): boolean {
  if (isInconclusiveToken(stage.auditVerdict) || isInconclusiveToken(stage.stageStatus)) return true;
  return Boolean(stage.keyPoints?.some((kp) => kp.inconclusive || isInconclusiveToken(kp.verdict)));
}

export function countInconclusiveStages(card: Pick<SkydiveRunCardState, "stages" | "reportedInconclusiveCount">): number {
  const stageCount = card.stages.filter((s) => !isStageSuperseded(s) && isStageInconclusive(s)).length;
  return Math.max(stageCount, card.reportedInconclusiveCount ?? 0);
}

/**
 * Resolves the strict three-state run status (`passed` | `failed` | `inconclusive`).
 * Any inconclusive signal always yields `inconclusive` (never silently upgraded to `passed`).
 */
export function resolveRunStatus(input: {
  ok?: boolean | null;
  rawOutcome?: unknown;
  reportedInconclusiveCount?: number | null;
  stages?: readonly SkydiveStageState[];
  fatalError?: string | null;
}): SkydiveRunStatus {
  const stages = (input.stages ?? []).filter((s) => !isStageSuperseded(s));
  const rawOutcome = normalizeVerdict(input.rawOutcome);
  const hasInconclusive =
    rawOutcome === "inconclusive" ||
    (input.reportedInconclusiveCount ?? 0) > 0 ||
    stages.some((s) => isStageInconclusive(s));

  if (input.fatalError && !hasInconclusive) return "failed";
  if (rawOutcome === "fail") return "failed";
  if (stages.some((s) => s.auditPassed === false && !isStageInconclusive(s))) return "failed";
  if (hasInconclusive) return "inconclusive";
  if (input.ok === false) return "failed";
  if (rawOutcome === "pass" || input.ok === true) return "passed";
  return stages.length > 0 && stages.every((s) => s.auditPassed === true) ? "passed" : "failed";
}

export function createEmptyStage(index: number, act = "", mode = "s1"): SkydiveStageState {
  return {
    index,
    mode,
    act,
    assertText: null,
    execDone: false,
    stageStatus: null,
    isSuperseded: false,
    supersededByReplan: null,
    auditPassed: null,
    auditVerdict: null,
    auditTier: null,
    auditReason: null,
    auditObserved: null,
    auditNeedsReview: null,
    auditReviewReason: null,
    frameRelativePath: null,
    frameURLString: null,
    evidenceFrame: null,
    framePaths: [],
    subActions: [],
    keyPoints: [],
    roiCrops: [],
    tStartSec: null,
    ckptTimeSec: null,
    tEndSec: null,
    errorText: null,
    execObservation: null,
    finalReflection: null,
  };
}

function parseExecObservation(raw: Record<string, unknown>): string | null {
  const value = raw.exec_observation ?? raw.execObservation;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseFinalReflection(raw: Record<string, unknown>): string | null {
  const value = raw.final_reflection ?? raw.finalReflection ?? raw.final_note ?? raw.finalNote;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function createInitialRunCard(opts: {
  runId: string;
  title: string;
  runDirectoryPath: string;
  startedAtMs?: number;
  hasWriteAction?: boolean;
}): SkydiveRunCardState {
  return {
    runId: opts.runId,
    title: opts.title,
    status: "compiling",
    statusLabel: STATUS_LABELS.compiling,
    outcome: null,
    isTerminal: false,
    failureKind: null,
    hasWriteAction: Boolean(opts.hasWriteAction),
    attemptedWriteTools: [],
    errorText: null,
    stagesPassed: 0,
    totalStages: 0,
    reportURLString: null,
    videoURLString: null,
    posterURLString: null,
    runDirectoryPath: opts.runDirectoryPath,
    hasReportFile: false,
    totalTimelineSec: null,
    totalWallSec: null,
    stages: [],
    ticks: [],
    setupSteps: [],
    roiCrops: [],
    crossStageLedger: [],
    reportedInconclusiveCount: null,
    inconclusiveCount: null,
    startedAtMs: opts.startedAtMs ?? Date.now(),
    tokenUsage: null,
    wallSec: null,
    hasVideo: false,
  };
}

function parseTokenUsage(raw: unknown): TokenUsage | null {
  const obj = asRec(raw);
  if (!obj) return null;
  const input = finiteNum(obj.input ?? obj.input_tokens ?? obj.prompt_tokens);
  const output = finiteNum(obj.output ?? obj.output_tokens ?? obj.completion_tokens);
  const cached = finiteNum(obj.cached ?? obj.cached_tokens ?? obj.cache_read_input_tokens);
  if (input === null && output === null && cached === null) return null;
  return {
    input: input !== null ? Math.max(0, Math.round(input)) : null,
    output: output !== null ? Math.max(0, Math.round(output)) : null,
    cached: cached !== null ? Math.max(0, Math.round(cached)) : null,
  };
}

function parseKeyPoints(raw: unknown, stageIndex: number): KeyPointItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, i) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const point = asStr(rec.point ?? rec.label ?? rec.assertion).trim();
    if (!point) return [];
    const verdict = (normalizeVerdict(rec.verdict) ?? asStr(rec.verdict).trim()) || null;
    const inconclusive = Boolean(rec.inconclusive) || isInconclusiveToken(verdict);
    const videoTimeMs = finiteNum(rec.video_time_ms ?? rec.videoTimeMs);
    const videoTimeSec = finiteNum(rec.video_time_sec ?? rec.videoTimeSec);
    return [
      {
        index: finiteInt(rec.index) ?? i + 1,
        stageIndex,
        point,
        ok: inconclusive ? false : Boolean(rec.ok ?? rec.passed ?? verdict === "pass"),
        verdict,
        inconclusive,
        evidence: asStr(rec.evidence ?? rec.reason).trim(),
        observed: asStr(rec.observed).trim() || null,
        framePath: asStr(rec.frame_path ?? rec.framePath).trim() || null,
        videoTimeSec: videoTimeSec ?? (videoTimeMs !== null ? videoTimeMs / 1000 : null),
      },
    ];
  });
}

function parseRoiCrops(raw: unknown, fallbackStage?: number): RoiCropItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const cropPath = asStr(rec.crop_path ?? rec.cropPath).trim();
    if (!cropPath) return [];
    const box = Array.isArray(rec.box_norm ?? rec.boxNorm)
      ? ((rec.box_norm ?? rec.boxNorm) as unknown[]).map((n) => finiteNum(n) ?? 0)
      : [];
    return [
      {
        framePath: asStr(rec.frame_path ?? rec.framePath).trim() || null,
        cropPath,
        boxNorm: box,
        scale: finiteNum(rec.scale) ?? 1,
        purpose: asStr(rec.purpose).trim(),
        stageIndex: finiteInt(rec.stage_index ?? rec.stageIndex) ?? fallbackStage ?? null,
      },
    ];
  });
}

function parseLedger(raw: unknown): CrossStageLedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  const parsed = raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const key = asStr(rec.key).trim();
    const value = asStr(rec.value).trim();
    if (!key || !value) return [];
    const verified =
      typeof rec.verified === "boolean"
        ? rec.verified
        : typeof rec.is_verified === "boolean"
          ? rec.is_verified
          : undefined;
    return [
      {
        key,
        value,
        stageIndex: finiteInt(rec.stage_index ?? rec.stageIndex) ?? 0,
        framePath: asStr(rec.frame_path ?? rec.framePath).trim() || null,
        source: asStr(rec.source).trim() || "model",
        ...(verified !== undefined ? { verified } : {}),
      },
    ];
  });
  return mergeCrossStageLedgerEntries([], parsed);
}

function settledFramePathFromCheckpoints(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  for (const entry of [...raw].reverse()) {
    const rec = asRec(entry);
    if (!rec) continue;
    const label = asStr(rec.label).trim().toLowerCase();
    const fp = asStr(rec.frame_path ?? rec.framePath).trim();
    if (fp && (label.includes("settled") || label.includes("final"))) return fp;
  }
  return null;
}

function applyAuditPayload(
  card: SkydiveRunCardState,
  stage: SkydiveStageState,
  rawAudit: Record<string, unknown>,
  stageIndex: number,
): void {
  const rawVerdict = rawAudit.verdict ?? rawAudit.audit_verdict;
  const verdict = (normalizeVerdict(rawVerdict) ?? asStr(rawVerdict).trim()) || null;
  const inconclusive = isInconclusiveToken(verdict) || Boolean(rawAudit.inconclusive);
  stage.auditVerdict = inconclusive ? "inconclusive" : verdict;
  stage.auditPassed = inconclusive
    ? false
    : typeof rawAudit.passed === "boolean"
      ? rawAudit.passed
      : typeof rawAudit.ok === "boolean"
        ? rawAudit.ok
        : verdict === "pass";
  const rawTier = rawAudit.tier ?? rawAudit.audit_tier;
  stage.auditTier = rawTier !== undefined && rawTier !== null ? String(rawTier).trim() || null : null;
  stage.auditReason = asStr(rawAudit.why ?? rawAudit.reason ?? rawAudit.audit_reason).trim() || null;
  const auditMeta = asRec(rawAudit.meta);
  const observed = asStr(
    rawAudit.observed ??
      auditMeta?.observed ??
      rawAudit.audit_observed ??
      rawAudit.auditObserved,
  ).trim();
  if (observed) stage.auditObserved = observed;
  const needsReview =
    typeof rawAudit.needsReview === "boolean"
      ? rawAudit.needsReview
      : typeof rawAudit.needs_review === "boolean"
        ? rawAudit.needs_review
        : typeof auditMeta?.needs_review === "boolean"
          ? auditMeta.needs_review
          : undefined;
  if (needsReview !== undefined) stage.auditNeedsReview = needsReview;
  const reviewReason = asStr(
    rawAudit.reviewReason ?? rawAudit.review_reason ?? auditMeta?.review_reason ?? auditMeta?.reviewReason,
  ).trim();
  if (reviewReason) stage.auditReviewReason = reviewReason;
  if (Array.isArray(rawAudit.frame_paths)) {
    const auditFrames = rawAudit.frame_paths.map((p) => asStr(p).trim()).filter(Boolean);
    if (auditFrames.length) stage.framePaths = auditFrames;
  }
  if (Array.isArray(rawAudit.key_points_checked ?? rawAudit.key_points)) {
    stage.keyPoints = parseKeyPoints(rawAudit.key_points_checked ?? rawAudit.key_points, stageIndex);
  }
  if (Array.isArray(rawAudit.roi_crops)) {
    const crops = parseRoiCrops(rawAudit.roi_crops, stageIndex);
    stage.roiCrops = crops;
    card.roiCrops.push(...crops);
  }
  if (Array.isArray(rawAudit.cross_stage_ledger)) {
    card.crossStageLedger = mergeCrossStageLedgerEntries(
      card.crossStageLedger,
      parseLedger(rawAudit.cross_stage_ledger),
    );
  }
}

/**
 * Applies supplemental `summary.json`/`run_summary` fields (stages, ledger, write tools,
 * failure kind, wall time) without altering the already-resolved run status.
 */
export function applySkydiveSummarySnapshot(
  card: SkydiveRunCardState,
  summary: Record<string, unknown>,
): SkydiveRunCardState {
  const meta = asRec(summary.meta) ?? {};
  const totalWallSec = finiteNum(
    summary.total_wall_sec ?? summary.totalWallSec ?? meta.total_wall_sec ?? meta.totalWallSec,
  );
  if (totalWallSec !== null) card.totalWallSec = totalWallSec;
  const failureKind = parseFailureKind(
    summary.failure_kind ?? summary.failureKind ?? meta.failure_kind ?? meta.failureKind,
  );
  if (failureKind !== null) card.failureKind = failureKind;
  const attempted = parseStringList(
    summary.attempted_write_tools ??
      summary.attemptedWriteTools ??
      meta.attempted_write_tools ??
      meta.attemptedWriteTools,
  );
  if (attempted.length) card.attemptedWriteTools = mergeStringLists(card.attemptedWriteTools ?? [], attempted);
  if (summary.has_write_action === true || summary.hasWriteAction === true) card.hasWriteAction = true;
  if (Array.isArray(summary.cross_stage_ledger)) {
    card.crossStageLedger = mergeCrossStageLedgerEntries(
      card.crossStageLedger ?? [],
      parseLedger(summary.cross_stage_ledger),
    );
  }
  if (Array.isArray(summary.roi_crops)) {
    card.roiCrops.push(...parseRoiCrops(summary.roi_crops));
  }
  if (Array.isArray(summary.stages)) {
    for (const rawStage of summary.stages) {
      const rec = asRec(rawStage);
      if (!rec) continue;
      const idx = finiteInt(rec.stage_index ?? rec.stageIndex ?? rec.index) ?? 1;
      if (idx <= 0) continue;
      const stage = ensureStage(card, idx);
      if (!stage.act && (rec.goal || rec.stage_name || rec.act)) {
        stage.act = asStr(rec.goal ?? rec.stage_name ?? rec.act).trim();
      }
      const rawStatus = normalizeStageStatus(rec.status ?? rec.stage_status);
      if (rawStatus) {
        stage.stageStatus = rawStatus;
        if (rawStatus === "skipped") stage.isSuperseded = true;
      }
      if (rec.superseded === true || rec.isSuperseded === true) stage.isSuperseded = true;
      const supersededByReplan = finiteInt(rec.superseded_by_replan ?? rec.supersededByReplan);
      if (supersededByReplan !== null) {
        stage.supersededByReplan = supersededByReplan;
        stage.isSuperseded = true;
      }
      const segmentIndex = finiteInt(rec.segment_index ?? rec.segmentIndex);
      if (segmentIndex !== null) stage.segmentIndex = segmentIndex;
      const segmentLabel = asStr(rec.segment_label ?? rec.segmentLabel).trim();
      if (segmentLabel) stage.segmentLabel = segmentLabel;
      const execObservation = parseExecObservation(rec);
      if (execObservation) stage.execObservation = execObservation;
      const finalReflection = parseFinalReflection(rec);
      if (finalReflection) stage.finalReflection = finalReflection;
      if (rec.error) stage.errorText = asStr(rec.error).trim();
      if (rec.frame_path) {
        stage.frameRelativePath = asStr(rec.frame_path).trim();
        stage.evidenceFrame = stage.frameRelativePath;
      } else if (!stage.frameRelativePath) {
        const ckptFrame = settledFramePathFromCheckpoints(rec.checkpoints);
        if (ckptFrame) {
          stage.frameRelativePath = ckptFrame;
          stage.evidenceFrame = ckptFrame;
        }
      }
      const evidenceFrame = asStr(rec.evidenceFrame ?? rec.evidence_frame).trim();
      if (evidenceFrame) stage.evidenceFrame = evidenceFrame;
      const nestedAudit = asRec(rec.audit);
      if (nestedAudit) applyAuditPayload(card, stage, nestedAudit, idx);
      const topObserved = asStr(rec.audit_observed ?? rec.auditObserved ?? rec.observed).trim();
      if (topObserved) stage.auditObserved = topObserved;
      const topNeedsReview =
        typeof rec.auditNeedsReview === "boolean"
          ? rec.auditNeedsReview
          : typeof rec.needs_review === "boolean"
            ? rec.needs_review
            : undefined;
      if (topNeedsReview !== undefined) stage.auditNeedsReview = topNeedsReview;
      const topReviewReason = asStr(rec.auditReviewReason ?? rec.review_reason).trim();
      if (topReviewReason) stage.auditReviewReason = topReviewReason;
      if (!stage.framePaths?.length) {
        const fallbackFrames = collectRawStageFrames(rec);
        if (fallbackFrames.length) stage.framePaths = fallbackFrames;
      }
      if (Array.isArray(rec.roi_crops)) {
        const crops = parseRoiCrops(rec.roi_crops, idx);
        stage.roiCrops = crops;
        card.roiCrops.push(...crops);
      }
      const explicitVerification = parseVerificationState(
        rec.verification_state ?? rec.verificationState,
      );
      const hasStageOutcome =
        Boolean(rawStatus) ||
        Boolean(nestedAudit) ||
        explicitVerification !== null ||
        stage.auditPassed != null ||
        stage.auditVerdict != null;
      if (hasStageOutcome) stage.execDone = true;
      stage.verificationState =
        explicitVerification ?? (stage.execDone ? deriveVerificationState(stage) : undefined);
    }
  }
  return card;
}

function ensureStage(card: SkydiveRunCardState, index: number): SkydiveStageState {
  let stage = card.stages.find((s) => s.index === index);
  if (!stage) {
    stage = createEmptyStage(index);
    card.stages.push(stage);
    card.stages.sort((a, b) => a.index - b.index);
  }
  return stage;
}

function recountStages(card: SkydiveRunCardState): void {
  const active = card.stages.filter((s) => s.index > 0 && !isStageSuperseded(s));
  card.totalStages = Math.max(card.totalStages, active.length);
  // `stagesPassed` counts audited passes only; executed_unverified stages are tracked separately.
  card.stagesPassed = active.filter((s) => isStageAuditedPass(s)).length;
}

/** Pure extractor converting a tick/action event into a normalized visual cue overlay. */
export function extractVisualCueFromTickEvent(
  ev: Record<string, unknown>,
  dims?: { readonly width: number; readonly height: number } | null,
): SkydiveVisualCue | null {
  const args = asRec(ev.action_args) ?? asRec(ev.action) ?? ev;
  const meta = asRec(ev.meta) ?? {};
  const verb = asStr(ev.action_verb ?? args.verb ?? ev.verb).trim().toLowerCase();
  const isTapLike =
    verb === "tap" || verb === "click" || verb === "double_click" || verb === "right_click" || verb === "long_press";
  const isSwipeLike = verb === "swipe" || verb === "drag";
  if (!isTapLike && !isSwipeLike) return null;

  const rawX = finiteNum(args.nx ?? args.x ?? args.x1 ?? meta.x);
  const rawY = finiteNum(args.ny ?? args.y ?? args.y1 ?? meta.y);
  if (rawX === null || rawY === null) return null;
  const rawX2 = finiteNum(args.nx2 ?? args.x2);
  const rawY2 = finiteNum(args.ny2 ?? args.y2);

  const baseDims = dims ?? { width: 1080, height: 1920 };
  const frameWidth = Math.max(1, finiteInt(ev.frame_width ?? meta.frame_width) ?? baseDims.width);
  const frameHeight = Math.max(1, finiteInt(ev.frame_height ?? meta.frame_height) ?? baseDims.height);
  const coordSpace = asStr(args.coord_space ?? meta.coord_space ?? ev.coord_space).trim().toLowerCase();
  const hasExplicitNorm = args.nx !== undefined && args.ny !== undefined;
  const toNorm = (val: number, extent: number): number => {
    if (coordSpace === "pixel") return clamp01(val / extent);
    if (hasExplicitNorm) return clamp01(val);
    if (coordSpace === "normalized" || coordSpace === "norm") {
      return clamp01(Math.max(rawX, rawY) > 1 ? val / 1000 : val);
    }
    return clamp01(Math.max(rawX, rawY) > 1 ? val / extent : val);
  };

  const nx = toNorm(rawX, frameWidth);
  const ny = toNorm(rawY, frameHeight);
  const nx2 = rawX2 !== null ? toNorm(rawX2, frameWidth) : null;
  const ny2 = rawY2 !== null ? toNorm(rawY2, frameHeight) : null;
  const label = asStr(ev.summary ?? ev.action_raw ?? args.summary).trim();
  return {
    type: "visual_cue",
    kind: isSwipeLike ? "swipe" : "tap",
    x: nx * frameWidth,
    y: ny * frameHeight,
    nx,
    ny,
    ...(nx2 !== null ? { x2: nx2 * frameWidth, nx2 } : {}),
    ...(ny2 !== null ? { y2: ny2 * frameHeight, ny2 } : {}),
    frameWidth,
    frameHeight,
    ...(label ? { label } : {}),
  };
}

function emitVisualCueFromAction(ev: Record<string, unknown>, ctx?: SkydiveReduceContext): void {
  if (!ctx?.onVisualCue) return;
  const cue = extractVisualCueFromTickEvent(ev, ctx.getStreamDimensions?.());
  if (cue) ctx.onVisualCue(cue);
}

function emitProgress(
  ctx: SkydiveReduceContext | undefined,
  event: Record<string, unknown>,
  update: SkydiveProgressUpdate,
): void {
  if (!ctx?.onProgress) return;
  const text = ctx.formatProgressText ? ctx.formatProgressText(update.phase, update.text, event) : update.text;
  ctx.onProgress({ ...update, text });
}

/**
 * Applies a single raw Skydive `events.jsonl` record to a run card state object.
 * Mutates `card` in place for zero-allocation streaming tail ingestion, or pair with `reduceSkydiveEvent` for pure usage.
 */
export function applySkydiveEvent(
  card: SkydiveRunCardState,
  event: Record<string, unknown>,
  ctx?: SkydiveReduceContext,
): SkydiveRunCardState {
  const kind = asStr(event.event_type ?? event.type).trim().toLowerCase();
  if (event.has_write_action === true || event.hasWriteAction === true) {
    card.hasWriteAction = true;
  }
  const eventMeta = asRec(event.meta);
  const attemptedTools = parseStringList(
    event.attempted_write_tools ??
      event.attemptedWriteTools ??
      eventMeta?.attempted_write_tools ??
      eventMeta?.attemptedWriteTools,
  );
  if (attemptedTools.length) {
    card.attemptedWriteTools = mergeStringLists(card.attemptedWriteTools ?? [], attemptedTools);
  }
  const eventTotalWallSec = finiteNum(
    event.total_wall_sec ?? event.totalWallSec ?? eventMeta?.total_wall_sec ?? eventMeta?.totalWallSec,
  );
  if (eventTotalWallSec !== null) card.totalWallSec = eventTotalWallSec;
  const eventFailureKind = parseFailureKind(
    event.failure_kind ?? event.failureKind ?? eventMeta?.failure_kind ?? eventMeta?.failureKind,
  );
  if (eventFailureKind !== null) card.failureKind = eventFailureKind;

  switch (kind) {
    case "run_start": {
      if (card.status === "compiling") card.status = "running";
      card.isTerminal = false;
      card.statusLabel = STATUS_LABELS.running;
      emitProgress(ctx, event, { text: "Run started", phase: "running" });
      break;
    }
    case "run_plan": {
      const stages = Array.isArray(event.stages) ? event.stages : [];
      if (stages.length > 0) {
        card.stages = stages.flatMap((raw, i) => {
          const rec = asRec(raw) ?? {};
          const idx = finiteInt(rec.index ?? rec.stage_index ?? rec.stageIndex) ?? i + 1;
          if (idx <= 0) return [];
          const st = createEmptyStage(idx, asStr(rec.act ?? rec.action ?? rec.goal ?? rec.title).trim(), asStr(rec.mode).trim() || "s1");
          st.assertText = asStr(rec.assert_text ?? rec.assert ?? rec.assertText).trim() || null;
          return [st];
        });
        card.totalStages = card.stages.length;
      }
      card.status = "running";
      card.isTerminal = false;
      card.statusLabel = STATUS_LABELS.running;
      emitProgress(ctx, event, { text: `Planned ${card.totalStages} stage(s)`, stageTotal: card.totalStages, phase: "running" });
      break;
    }
    case "setup_start": {
      const id = asStr(event.step_id ?? event.id).trim() || `setup-${card.setupSteps.length + 1}`;
      const tool = asStr(event.tool ?? event.name).trim() || "setup";
      const label = asStr(event.label ?? tool).trim();
      card.setupSteps.push({ id, tool, label, status: "running", detail: asStr(event.detail).trim() || null });
      emitProgress(ctx, event, { text: `Setup: ${label}`, phase: "setup" });
      break;
    }
    case "setup_done": {
      const id = asStr(event.step_id ?? event.id).trim();
      const tool = asStr(event.tool ?? event.name).trim();
      const step = card.setupSteps.find((s) => (id && s.id === id) || (tool && s.tool === tool && s.status === "running"));
      const nextStatus: SetupStep["status"] =
        event.ok === false ? "error" : event.skipped === true ? "skipped" : "done";
      if (step) {
        step.status = nextStatus;
        if (event.detail) step.detail = asStr(event.detail).trim();
      }
      break;
    }
    case "action_cue": {
      card.hasLiveActionCues = true;
      emitVisualCueFromAction(event, ctx);
      break;
    }
    case "checkpoint": {
      const idx = finiteInt(event.stage_index ?? event.stage) ?? 0;
      const label = asStr(event.label).trim().toLowerCase();
      const fp = asStr(event.frame_path ?? event.framePath).trim();
      if (idx > 0 && fp && (label.includes("settled") || label.includes("final"))) {
        const st = ensureStage(card, idx);
        st.frameRelativePath = fp;
        st.evidenceFrame = fp;
      }
      break;
    }
    case "tick":
    case "action": {
      const stageIdx = finiteInt(event.stage_index ?? event.stage) ?? 1;
      const tickNum = finiteInt(event.tick_index ?? event.tick) ?? card.ticks.length + 1;
      const verb = asStr(event.action_verb ?? event.verb ?? asRec(event.action)?.verb ?? "act").trim();
      const summary = asStr(event.summary ?? event.action_summary ?? event.action_raw ?? verb).trim();
      const durationMs = finiteNum(event.elapsed_ms ?? event.duration_ms ?? event.durationMs) ?? 0;
      card.ticks.push({
        id: `t-${stageIdx}-${tickNum}`,
        tick: tickNum,
        stage: stageIdx,
        mode: asStr(event.mode).trim() || "s1",
        verb,
        actionSummary: summary,
        reasonNote: asStr(event.reason ?? event.thought).trim() || null,
        durationMs: Math.max(0, Math.round(durationMs)),
        isSkip: Boolean(event.is_skip),
        frameRelativePath: asStr(event.frame_path ?? event.frameRelativePath).trim() || null,
      });
      if (card.ticks.length > 300) card.ticks.splice(0, card.ticks.length - 300);
      if (!card.hasLiveActionCues) emitVisualCueFromAction(event, ctx);
      emitProgress(ctx, event, { text: summary, stageIndex: stageIdx, stageTotal: card.totalStages || null, phase: "acting" });
      break;
    }
    case "tool": {
      const name = asStr(event.tool_name ?? event.tool ?? event.name).trim();
      const writeFlag =
        typeof event.write_action === "boolean"
          ? event.write_action
          : typeof event.writeAction === "boolean"
            ? event.writeAction
            : undefined;
      const isWrite = writeFlag !== undefined ? writeFlag : event.read_only === false || event.readOnly === false;
      if (isWrite) {
        card.hasWriteAction = true;
        if (name && event.ok !== false) {
          card.attemptedWriteTools = mergeStringLists(card.attemptedWriteTools ?? [], [name]);
        }
      }
      if (name) {
        emitProgress(ctx, event, { text: `Tool: ${name}`, stageIndex: finiteInt(event.stage_index) ?? null, phase: "tool" });
      }
      break;
    }
    case "stage_outcome": {
      const idx = finiteInt(event.stage_index ?? event.index) ?? 1;
      if (idx <= 0) break;
      const st = ensureStage(card, idx);
      st.execDone = true;
      if (!st.act && (event.goal || event.stage_name)) {
        st.act = asStr(event.goal ?? event.stage_name).trim();
      }
      const rawStatus = normalizeStageStatus(event.status ?? event.stage_status);
      st.stageStatus = rawStatus;
      if (rawStatus === "skipped") st.isSuperseded = true;
      if (event.superseded === true || event.isSuperseded === true) st.isSuperseded = true;
      const supersededByReplan = finiteInt(event.superseded_by_replan ?? event.supersededByReplan);
      if (supersededByReplan !== null) {
        st.supersededByReplan = supersededByReplan;
        st.isSuperseded = true;
      }
      const segmentIndex = finiteInt(event.segment_index ?? event.segmentIndex);
      if (segmentIndex !== null) st.segmentIndex = segmentIndex;
      const segmentLabel = asStr(event.segment_label ?? event.segmentLabel).trim();
      if (segmentLabel) st.segmentLabel = segmentLabel;
      const execObservation = parseExecObservation(event);
      if (execObservation) st.execObservation = execObservation;
      const finalReflection = parseFinalReflection(event);
      if (finalReflection) st.finalReflection = finalReflection;
      if (event.error) st.errorText = asStr(event.error).trim();
      if (event.frame_path) {
        st.frameRelativePath = asStr(event.frame_path).trim();
        st.evidenceFrame = st.frameRelativePath;
      } else if (!st.frameRelativePath) {
        const ckptFrame = settledFramePathFromCheckpoints(event.checkpoints);
        if (ckptFrame) {
          st.frameRelativePath = ckptFrame;
          st.evidenceFrame = ckptFrame;
        }
      }
      const evidenceFrame = asStr(event.evidenceFrame ?? event.evidence_frame).trim();
      if (evidenceFrame) st.evidenceFrame = evidenceFrame;
      const stageFrames = collectRawStageFrames(event);
      if (stageFrames.length) st.framePaths = stageFrames;
      const nestedAudit = asRec(event.audit);
      if (nestedAudit) applyAuditPayload(card, st, nestedAudit, idx);
      const topObserved = asStr(
        event.audit_observed ?? event.auditObserved ?? event.observed,
      ).trim();
      if (topObserved) st.auditObserved = topObserved;
      if (Array.isArray(event.roi_crops)) {
        const crops = parseRoiCrops(event.roi_crops, idx);
        st.roiCrops = crops;
        card.roiCrops.push(...crops);
      }
      if (Array.isArray(event.ledger_entries)) {
        card.crossStageLedger = mergeCrossStageLedgerEntries(
          card.crossStageLedger,
          parseLedger(event.ledger_entries),
        );
      }
      st.verificationState =
        parseVerificationState(event.verification_state ?? event.verificationState) ??
        deriveVerificationState(st);
      recountStages(card);
      break;
    }
    case "audit_result": {
      const idx = finiteInt(event.stage_index ?? event.index) ?? 1;
      if (idx <= 0) break;
      const st = ensureStage(card, idx);
      applyAuditPayload(card, st, event, idx);
      st.verificationState =
        parseVerificationState(event.verification_state ?? event.verificationState) ??
        deriveVerificationState(st);
      recountStages(card);
      emitProgress(ctx, event, {
        text: `Stage ${idx} audit: ${st.auditVerdict ?? (st.auditPassed ? "pass" : "fail")}`,
        stageIndex: idx,
        stageTotal: card.totalStages || null,
        phase: "audit",
      });
      break;
    }
    case "run_summary":
    case "run_done": {
      const wall = finiteNum(event.wall_sec ?? event.wallSec);
      const wallMs = finiteNum(event.wall_ms);
      if (wall !== null) card.wallSec = wall;
      else if (wallMs !== null) card.wallSec = wallMs / 1000;
      const inc = finiteInt(event.inconclusive_count ?? event.inconclusiveCount);
      if (inc !== null) card.reportedInconclusiveCount = Math.max(card.reportedInconclusiveCount ?? 0, inc);
      const meta = asRec(event.meta);
      const usage = parseTokenUsage(event.token_usage ?? event.tokenUsage ?? meta?.token_usage ?? meta?.tokenUsage);
      if (usage) card.tokenUsage = usage;
      if (Array.isArray(event.roi_crops)) card.roiCrops.push(...parseRoiCrops(event.roi_crops));
      if (Array.isArray(event.cross_stage_ledger)) {
        card.crossStageLedger = mergeCrossStageLedgerEntries(
          card.crossStageLedger,
          parseLedger(event.cross_stage_ledger),
        );
      }
      if (Array.isArray(event.stages)) {
        applySkydiveSummarySnapshot(card, {
          stages: event.stages,
          ...(event.total_wall_sec !== undefined ? { total_wall_sec: event.total_wall_sec } : {}),
          ...(event.failure_kind !== undefined ? { failure_kind: event.failure_kind } : {}),
          ...(event.attempted_write_tools !== undefined
            ? { attempted_write_tools: event.attempted_write_tools }
            : {}),
        });
      }
      const errText = asStr(event.error ?? meta?.fatal_error ?? meta?.error).trim();
      if (errText) card.errorText = errText;
      if (typeof event.has_video === "boolean") card.hasVideo = event.has_video;
      else if (typeof event.recording_path === "string" && event.recording_path.trim()) card.hasVideo = true;
      const totalStagesEv = finiteInt(event.total_stages);
      const passedStagesEv = finiteInt(event.passed_stages ?? event.stages_passed);
      recountStages(card);
      if (totalStagesEv !== null && totalStagesEv >= 0) card.totalStages = totalStagesEv;
      if (passedStagesEv !== null && passedStagesEv >= 0) {
        const capped = card.totalStages > 0 ? Math.min(passedStagesEv, card.totalStages) : passedStagesEv;
        // Raw `passed_stages` must never inflate audited passes into executed_unverified stages.
        card.stagesPassed = card.stages.length > 0 ? Math.min(capped, card.stagesPassed) : capped;
      }
      const customStatus = ctx?.resolveOutcome?.(card, event);
      const status =
        customStatus ??
        resolveRunStatus({
          ok: typeof event.ok === "boolean" ? event.ok : undefined,
          rawOutcome: event.outcome ?? event.status,
          reportedInconclusiveCount: card.reportedInconclusiveCount,
          stages: card.stages,
          fatalError: card.errorText,
        });
      card.status = status;
      card.outcome = runStatusOutcome(status);
      card.isTerminal = isRunStatusTerminal(status);
      card.statusLabel = statusLabelSafe(status);
      card.inconclusiveCount = countInconclusiveStages(card);
      const explicitFailureKind = parseFailureKind(
        event.failure_kind ?? event.failureKind ?? meta?.failure_kind ?? meta?.failureKind,
      );
      card.failureKind =
        status === "passed" || status === "inconclusive"
          ? null
          : deriveFailureKind({
              status,
              errorText: card.errorText ?? null,
              stages: card.stages,
              failureKind: explicitFailureKind ?? card.failureKind ?? null,
            });
      for (const stage of card.stages) {
        if (!stage.execDone) {
          if (stage.verificationState === "executed_unverified") stage.verificationState = undefined;
          continue;
        }
        if (!stage.verificationState) stage.verificationState = deriveVerificationState(stage);
      }
      card.hasReportFile = true;
      const label = ctx?.formatStatusLabel ? ctx.formatStatusLabel(status) : statusLabelSafe(status);
      emitProgress(ctx, event, { text: `Run ${label}`, phase: "done" });
      break;
    }
    default:
      ctx?.onCustomEvent?.(card, kind, event);
      break;
  }

  return card;
}

function statusLabelSafe(status: SkydiveRunStatus): string {
  return STATUS_LABELS[status] ?? status;
}

/** Pure immutable wrapper returning a new card snapshot. */
export function reduceSkydiveEvent(
  card: SkydiveRunCardState,
  event: Record<string, unknown>,
  ctx?: SkydiveReduceContext,
): SkydiveRunCardState {
  const clone: SkydiveRunCardState = {
    ...card,
    stages: card.stages.map((s) => ({
      ...s,
      framePaths: [...(s.framePaths ?? [])],
      subActions: [...(s.subActions ?? [])],
      keyPoints: [...(s.keyPoints ?? [])],
      roiCrops: [...(s.roiCrops ?? [])],
    })),
    ticks: [...card.ticks],
    setupSteps: card.setupSteps.map((st) => ({ ...st })),
    roiCrops: [...card.roiCrops],
    crossStageLedger: card.crossStageLedger.map((entry) => ({ ...entry })),
    attemptedWriteTools: [...(card.attemptedWriteTools ?? [])],
  };
  return applySkydiveEvent(clone, event, ctx);
}
