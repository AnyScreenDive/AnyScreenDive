/** Pure parser and summary-snapshot helpers for the Skydive live event reducer. */

import type {
  CrossStageLedgerEntry,
  KeyPointItem,
  RoiCropItem,
  RunCard,
  SkydiveRunStatus,
  StageItem,
  TickItem,
  TokenUsage,
  SetupStep,
} from "@anyscreendive/protocol";
import {
  collectRawStageFrames,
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
  type RunFailureKind,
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

export const STATUS_LABELS: Readonly<Record<SkydiveRunStatus, string>> = {
  compiling: "Planning",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

export function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function finiteInt(value: unknown): number | null {
  const n = finiteNum(value);
  return n !== null ? Math.trunc(n) : null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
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

export function parseExecObservation(raw: Record<string, unknown>): string | null {
  const value = raw.exec_observation ?? raw.execObservation;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseFinalReflection(raw: Record<string, unknown>): string | null {
  const value = raw.final_reflection ?? raw.finalReflection ?? raw.final_note ?? raw.finalNote;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseTokenUsage(raw: unknown): TokenUsage | null {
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

export function parseRoiCrops(raw: unknown, fallbackStage?: number): RoiCropItem[] {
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

export function parseLedger(raw: unknown): CrossStageLedgerEntry[] {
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

export function settledFramePathFromCheckpoints(raw: unknown): string | null {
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

export function ensureStage(card: SkydiveRunCardState, index: number): SkydiveStageState {
  let stage =
    card.stages.find((s) => s.index === index && !isStageSuperseded(s)) ??
    card.stages.find((s) => s.index === index);
  if (!stage) {
    stage = createEmptyStage(index);
    card.stages.push(stage);
    card.stages.sort((a, b) => a.index - b.index);
  }
  return stage;
}

export function recountStages(card: SkydiveRunCardState): void {
  const active = card.stages.filter((s) => s.index > 0 && !isStageSuperseded(s));
  card.totalStages = Math.max(card.totalStages, active.length);
  // `stagesPassed` counts audited passes only; executed_unverified stages are tracked separately.
  card.stagesPassed = active.filter((s) => isStageAuditedPass(s)).length;
}

export function applyAuditPayload(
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
    rawAudit.observed ?? auditMeta?.observed ?? rawAudit.audit_observed ?? rawAudit.auditObserved,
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
  if (Array.isArray(summary.roi_crops)) card.roiCrops.push(...parseRoiCrops(summary.roi_crops));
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
      const explicitVerification = parseVerificationState(rec.verification_state ?? rec.verificationState);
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
