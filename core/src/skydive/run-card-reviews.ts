/** Pure normalization of canonical `piReview` / `strongReview` / `segments` payloads into protocol shapes. */

import type {
  MergedRetry,
  MergedSegment,
  PiReview,
  PiStageReview,
  ReviewEvidenceFrame,
  RunOutcome,
  StageReviewItem,
  StrongReview,
} from "@anyscreendive/protocol";

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNullableStr(value: unknown): string | null | undefined {
  if (value === null) return null;
  return asStr(value);
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finiteInt(value: unknown): number | null {
  const n = finiteNum(value);
  return n !== null ? Math.trunc(n) : null;
}

function boolOrNull(value: unknown): boolean | null | undefined {
  return typeof value === "boolean" ? value : value === null ? null : undefined;
}

function normalizeOutcome(raw: unknown): RunOutcome | null | undefined {
  const key = asStr(raw)?.toLowerCase();
  if (key === "pass" || key === "passed") return "pass";
  if (key === "fail" || key === "failed") return "fail";
  if (key === "inconclusive" || key === "impossible") return "inconclusive";
  return undefined;
}

function normalizeEvidenceFrame(raw: unknown, index: number): ReviewEvidenceFrame | null {
  if (typeof raw === "string") {
    const framePath = raw.trim();
    if (!framePath) return null;
    return { framePath, frameURLString: framePath, label: `Frame ${index + 1}` };
  }
  const rec = asRec(raw);
  if (!rec) return null;
  const framePath = asStr(rec.framePath ?? rec.frame_path ?? rec.rel ?? rec.url ?? rec.frameURLString) ?? "";
  if (!framePath) return null;
  const frameURLString = asStr(rec.frameURLString ?? rec.frame_url ?? rec.url) ?? framePath;
  const videoTimeSec = finiteNum(rec.videoTimeSec ?? rec.video_time_sec);
  return {
    framePath,
    frameURLString,
    ...(videoTimeSec !== null ? { videoTimeSec } : {}),
    label: asStr(rec.label) ?? `Frame ${index + 1}`,
    ...(typeof rec.isCited === "boolean"
      ? { isCited: rec.isCited }
      : rec.is_cited === true
        ? { isCited: true }
        : {}),
  };
}

function normalizeEvidenceFrames(raw: unknown): ReviewEvidenceFrame[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .map((entry, index) => normalizeEvidenceFrame(entry, index))
    .filter((entry): entry is ReviewEvidenceFrame => entry !== null);
  return out.length ? out : undefined;
}

function normalizeKeyPointReviews(raw: unknown): StageReviewItem["keyPointReviews"] {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.flatMap((entry) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const point = asStr(rec.point ?? rec.label ?? rec.assertion) ?? "";
    if (!point) return [];
    return [{
      index: finiteInt(rec.index) ?? 0,
      point,
      originalPassed: boolOrNull(rec.originalPassed ?? rec.original_passed),
      reviewedPassed: rec.reviewedPassed === true || rec.reviewed_passed === true,
      agrees: rec.agrees === true,
      observed: asStr(rec.observed) ?? "",
      reason: asStr(rec.reason) ?? "",
      ...(Array.isArray(rec.citedFrameIndices)
        ? { citedFrameIndices: rec.citedFrameIndices.map((n) => finiteInt(n) ?? 0) }
        : {}),
    }];
  });
  return out.length ? out : undefined;
}

/** Normalizes raw `strong-review.json` / `run-card.json.strongReview` into `StrongReview`. */
export function normalizeStrongReviewPayload(raw: unknown): StrongReview | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const items: StageReviewItem[] = Array.isArray(rec.items)
    ? rec.items.flatMap((entry) => {
        const item = asRec(entry);
        if (!item) return [];
        const stageIndex = finiteInt(item.stageIndex ?? item.stage_index);
        if (stageIndex === null) return [];
        const keyPointReviews = normalizeKeyPointReviews(item.keyPointReviews ?? item.key_point_reviews);
        const evidenceFrames = normalizeEvidenceFrames(item.evidenceFrames ?? item.evidence_frames);
        return [{
          stageIndex,
          originalPassed: boolOrNull(item.originalPassed ?? item.original_passed),
          reviewedPassed: item.reviewedPassed === true || item.reviewed_passed === true,
          agrees: item.agrees === true,
          reason: asStr(item.reason) ?? "",
          verdict: asNullableStr(item.verdict),
          observed: asNullableStr(item.observed),
          ...(Array.isArray(item.citedFrameIndices)
            ? { citedFrameIndices: item.citedFrameIndices.map((n) => finiteInt(n) ?? 0) }
            : {}),
          ...(keyPointReviews ? { keyPointReviews } : {}),
          ...(evidenceFrames ? { evidenceFrames } : {}),
        }];
      })
    : [];
  return {
    status: asStr(rec.status) ?? "confirmed",
    model: asStr(rec.model) ?? "",
    summary: asStr(rec.summary) ?? "",
    overallCorrect: boolOrNull(rec.overallCorrect ?? rec.overall_correct),
    items,
    elapsedSec: finiteNum(rec.elapsedSec ?? rec.elapsed_sec),
    errorText: asNullableStr(rec.errorText ?? rec.error_text),
  };
}

function normalizePiStage(entry: unknown): PiStageReview | null {
  const rec = asRec(entry);
  if (!rec) return null;
  const stageIndex = finiteInt(rec.stageIndex ?? rec.stage_index);
  if (stageIndex === null) return null;
  const rawFrames = rec.evidenceFrames ?? rec.evidence_frames;
  const normalizedFrames = normalizeEvidenceFrames(rawFrames);
  const rawFrameUrls = rec.evidenceFrameURLs ?? rec.evidence_frame_urls;
  const frameUrls = Array.isArray(rawFrameUrls)
    ? rawFrameUrls.map((value) => String(value ?? "").trim()).filter(Boolean)
    : normalizedFrames
      ? normalizedFrames.map((frame) => frame.frameURLString ?? frame.framePath)
      : [];
  const originalVerdict = asNullableStr(rec.originalVerdict ?? rec.original_outcome ?? rec.originalVerdict);
  const finalVerdict = asNullableStr(rec.finalVerdict ?? rec.final_outcome ?? rec.finalVerdict);
  return {
    stageIndex,
    originalPassed: boolOrNull(rec.originalPassed ?? rec.original_passed),
    finalPassed: rec.finalPassed === true || rec.final_passed === true,
    disposition: asStr(rec.disposition) ?? "",
    verdict: asNullableStr(rec.verdict) ?? finalVerdict ?? originalVerdict,
    originalVerdict,
    finalVerdict,
    reason: asStr(rec.reason) ?? "",
    initialReason: asNullableStr(rec.initialReason ?? rec.initial_reason),
    observed: asNullableStr(rec.observed),
    rootCause: asNullableStr(rec.rootCause ?? rec.root_cause),
    ...(frameUrls.length ? { evidenceFrameURLs: frameUrls } : {}),
    ...(normalizedFrames ? { evidenceFrames: normalizedFrames } : {}),
    retryRunId: asNullableStr(rec.retryRunId ?? rec.retry_run_id),
    retryVideoURLString: asNullableStr(rec.retryVideoURLString ?? rec.retry_video_url_string ?? rec.retryVideoPath ?? rec.retry_video_path),
    retryVideoPath: asNullableStr(rec.retryVideoPath ?? rec.retry_video_path),
  };
}

function normalizeRetry(entry: unknown): MergedRetry | null {
  const rec = asRec(entry);
  if (!rec) return null;
  const retryRunId = asStr(rec.retryRunId ?? rec.retry_run_id);
  if (!retryRunId) return null;
  return {
    retryRunId,
    stageIndices: Array.isArray(rec.stageIndices ?? rec.stage_indices)
      ? ((rec.stageIndices ?? rec.stage_indices) as unknown[]).map((n) => finiteInt(n) ?? 0)
      : [],
    passed: rec.passed === true,
    wallSec: finiteNum(rec.wallSec ?? rec.wall_sec),
    videoURLString: asNullableStr(rec.videoURLString ?? rec.video_url_string ?? rec.videoPath ?? rec.video_path),
    videoPath: asNullableStr(rec.videoPath ?? rec.video_path),
    summary: asStr(rec.summary) ?? "",
  };
}

/** Normalizes raw `pi-review.json` / `run-card.json.piReview` into `PiReview`. */
export function normalizePiReviewPayload(raw: unknown): PiReview | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const stages = Array.isArray(rec.stages)
    ? rec.stages.map(normalizePiStage).filter((stage): stage is PiStageReview => stage !== null)
    : [];
  const retries = Array.isArray(rec.retries)
    ? rec.retries.map(normalizeRetry).filter((retry): retry is MergedRetry => retry !== null)
    : [];
  const outcome = normalizeOutcome(rec.outcome);
  return {
    verdict: asStr(rec.verdict) ?? "",
    overallPassed: rec.overallPassed === true || rec.overall_passed === true,
    outcome: outcome ?? null,
    inconclusiveCount: finiteInt(rec.inconclusiveCount ?? rec.inconclusive_count),
    summary: asStr(rec.summary) ?? "",
    rootCause: asNullableStr(rec.rootCause ?? rec.root_cause),
    model: asNullableStr(rec.model),
    reviewedAtMs: finiteNum(rec.reviewedAtMs ?? rec.reviewed_at_ms),
    stages,
    retries,
  };
}

/** Normalizes raw `run-segments.json` entries / `run-card.json.segments` into `MergedSegment[]`. */
export function normalizeSegmentsPayload(raw: unknown): MergedSegment[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, index) => {
    const rec = asRec(entry);
    if (!rec) return [];
    const durationMs = finiteNum(rec.videoDurationMs ?? rec.video_duration_ms);
    const durationSec = finiteNum(rec.videoDurationSec ?? rec.video_duration_sec) ??
      (durationMs !== null && durationMs > 0 ? durationMs / 1000 : null);
    return [{
      segmentIndex: finiteInt(rec.segmentIndex ?? rec.segment_index) ?? index + 1,
      segmentRunId: asStr(rec.segmentRunId ?? rec.segment_run_id) ?? "",
      segmentLabel: asStr(rec.segmentLabel ?? rec.segment_label) ?? "",
      stageIndices: Array.isArray(rec.stageIndices ?? rec.stage_indices)
        ? ((rec.stageIndices ?? rec.stage_indices) as unknown[]).map((n) => finiteInt(n) ?? 0)
        : [],
      passed: rec.passed === true,
      wallSec: finiteNum(rec.wallSec ?? rec.wall_sec),
      fatalError: asNullableStr(rec.fatalError ?? rec.fatal_error),
      videoURLString: asNullableStr(rec.videoURLString ?? rec.video_url_string ?? rec.videoPath ?? rec.video_path),
      videoPath: asNullableStr(rec.videoPath ?? rec.video_path),
      videoDurationSec: durationSec,
    }];
  });
}
