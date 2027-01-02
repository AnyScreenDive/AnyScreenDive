/**
 * Pure timeline coordinate mapping helpers for report-viewer video playback.
 * Retry clips (`is_retry`) always own an independent 0–100% `[0, duration]` track.
 */

export interface TimelineVideoSourceLike {
  readonly id?: string | null;
  readonly is_retry?: boolean | null;
  readonly is_segment?: boolean | null;
  readonly duration_ms?: number | null;
  readonly timeline_offset_ms?: number | null;
  readonly stage_indices?: readonly number[] | null;
}

export function isRetryVideoSource(src?: TimelineVideoSourceLike | null): boolean {
  return Boolean(src && (src.is_retry || (src.id && src.id !== "primary" && !src.is_segment)));
}

export function resolveRetryDurationMs(
  loadedDurationSec: number | null | undefined,
  sourceDurationMs: number | null | undefined,
  fallbackDurationMs: number,
): number {
  if (typeof loadedDurationSec === "number" && Number.isFinite(loadedDurationSec) && loadedDurationSec > 0) {
    return Math.max(100, loadedDurationSec * 1000);
  }
  if (typeof sourceDurationMs === "number" && Number.isFinite(sourceDurationMs) && sourceDurationMs > 0) {
    return Math.max(100, sourceDurationMs);
  }
  return Math.max(1000, fallbackDurationMs);
}

export function computeTimelinePlayheadPct(params: {
  src?: TimelineVideoSourceLike | null;
  currentMs: number;
  primaryDurationMs: number;
  retryDurationMs: number;
}): number {
  const { src, currentMs, primaryDurationMs, retryDurationMs } = params;
  const safeMs = Number.isFinite(currentMs) && currentMs > 0 ? currentMs : 0;
  if (isRetryVideoSource(src)) {
    const total = Math.max(1, retryDurationMs);
    return Math.max(0, Math.min(100, (safeMs / total) * 100));
  }
  const effectiveMs = src?.is_segment ? (src.timeline_offset_ms || 0) + safeMs : safeMs;
  const total = Math.max(1, primaryDurationMs);
  return Math.max(0, Math.min(100, (effectiveMs / total) * 100));
}

export function computeRetryScrubMs(ratio: number, retryDurationMs: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return clamped * Math.max(1, retryDurationMs);
}
