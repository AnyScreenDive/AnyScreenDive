/** Pure run-card asset URL normalization shared by the canonical loader and session projections. */

import type {
  CrossStageLedgerEntry,
  KeyPointItem,
  MergedRetry,
  MergedSegment,
  PiReview,
  PiStageReview,
  ReviewEvidenceFrame,
  RoiCropItem,
  RunCard,
  SkydiveRunStatus,
  StageItem,
  StrongReview,
} from "@anyscreendive/protocol";

export type RunFileUrlBuilder = (runId: string, encodedRelativePath: string, runsKey: string | null) => string | null;

const STATUS_LABELS: Readonly<Record<SkydiveRunStatus, string>> = {
  compiling: "Planning",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

export const defaultRunFileUrlBuilder: RunFileUrlBuilder = (runId, encodedRelativePath) =>
  `/api/v1/reports/${encodeURIComponent(runId)}/artifacts/${encodedRelativePath}`;

export function encodeRunRelativePath(rel: string): string {
  return rel
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Converts a run-relative path into a normalized forward-slash path; rejects traversal/escapes. */
export function toRunRelativePath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null;
  const segments = trimmed.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || segments.some((segment) => segment === "..")) return null;
  return segments.join("/");
}

export function isAbsoluteOrExternalAssetUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("/") || /^(?:https?:)?\/\//i.test(trimmed) || /^(?:data|blob):/i.test(trimmed);
}

export interface NormalizeRunCardAssetOptions {
  readonly buildRunFileUrl?: RunFileUrlBuilder;
  /** Overrides URL resolution (e.g. filesystem-probed loader mapping); return null to drop missing assets. */
  readonly resolveAsset?: (raw: string | null | undefined) => string | null | undefined;
}

function resolveAssetUrl(
  raw: string | null | undefined,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (opts.resolveAsset) {
    const resolved = opts.resolveAsset(trimmed);
    return typeof resolved === "string" && resolved ? resolved : null;
  }
  if (isAbsoluteOrExternalAssetUrl(trimmed)) {
    return /^(?:javascript|vbscript):/i.test(trimmed) ? null : trimmed;
  }
  const rel = toRunRelativePath(trimmed);
  if (!rel) return null;
  const buildUrl = opts.buildRunFileUrl ?? defaultRunFileUrlBuilder;
  return buildUrl(card.runId, encodeRunRelativePath(rel), null);
}

function resolveEvidenceFrames(
  frames: ReadonlyArray<string | ReviewEvidenceFrame> | undefined,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): Array<string | ReviewEvidenceFrame> | undefined {
  if (!Array.isArray(frames)) return undefined;
  return frames.map((frame) => {
    if (typeof frame === "string") {
      return resolveAssetUrl(frame, card, opts) ?? frame;
    }
    return {
      ...frame,
      frameURLString: resolveAssetUrl(frame.frameURLString ?? frame.framePath, card, opts),
    };
  });
}

function normalizePiStage(
  stage: PiStageReview,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): PiStageReview {
  const frameUrls = Array.isArray(stage.evidenceFrameURLs)
    ? stage.evidenceFrameURLs
    : (stage.evidenceFrames ?? []).flatMap((frame) => {
        if (typeof frame === "string") return [frame];
        return frame.frameURLString ? [frame.frameURLString] : frame.framePath ? [frame.framePath] : [];
      });
  const evidenceFrameURLs = frameUrls
    .map((url) => resolveAssetUrl(url, card, opts))
    .filter((url): url is string => Boolean(url));
  const evidenceFrames = resolveEvidenceFrames(stage.evidenceFrames, card, opts);
  return {
    ...stage,
    ...(evidenceFrameURLs.length ? { evidenceFrameURLs } : {}),
    ...(evidenceFrames ? { evidenceFrames } : {}),
    retryVideoURLString: resolveAssetUrl(stage.retryVideoURLString ?? stage.retryVideoPath, card, opts),
  };
}

function normalizePiReview(
  review: PiReview,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): PiReview {
  const retries: MergedRetry[] = (review.retries ?? []).map((retry) => ({
    ...retry,
    videoURLString: resolveAssetUrl(retry.videoURLString ?? retry.videoPath, card, opts),
  }));
  return {
    ...review,
    stages: (review.stages ?? []).map((stage) => normalizePiStage(stage, card, opts)),
    retries,
  };
}

function normalizeStrongReview(
  review: StrongReview,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): StrongReview {
  return {
    ...review,
    items: (review.items ?? []).map((item) => ({
      ...item,
      evidenceFrames: item.evidenceFrames?.map((frame) => ({
        ...frame,
        frameURLString: resolveAssetUrl(frame.frameURLString ?? frame.framePath, card, opts),
      })),
    })),
  };
}

function normalizeSegments(
  segments: MergedSegment[] | undefined,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): MergedSegment[] | undefined {
  if (!Array.isArray(segments)) return undefined;
  return segments.map((segment) => ({
    ...segment,
    videoURLString: resolveAssetUrl(segment.videoURLString ?? segment.videoPath, card, opts),
  }));
}

function normalizeActiveSubRun(
  raw: unknown,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const video = typeof rec.videoURLString === "string"
    ? rec.videoURLString
    : typeof rec.videoPath === "string"
      ? rec.videoPath
      : null;
  return {
    ...rec,
    ...(video ? { videoURLString: resolveAssetUrl(video, card, opts) } : {}),
  };
}

function normalizeStage(
  stage: StageItem,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): StageItem {
  const framePaths = stage.framePaths ?? [];
  const fallbackFrame = stage.frameRelativePath ?? framePaths.at(-1) ?? null;
  const keyPoints: KeyPointItem[] | undefined = stage.keyPoints?.map((kp) => ({
    ...kp,
    frameURLString: resolveAssetUrl(kp.frameURLString ?? kp.framePath, card, opts),
  }));
  const roiCrops: RoiCropItem[] | undefined = stage.roiCrops?.map((crop) => ({
    ...crop,
    frameUrl: resolveAssetUrl(crop.frameUrl ?? crop.framePath, card, opts),
    cropUrl: resolveAssetUrl(crop.cropUrl ?? crop.cropPath, card, opts),
  }));
  return {
    ...stage,
    frameURLString: resolveAssetUrl(stage.frameURLString ?? fallbackFrame, card, opts),
    evidenceFrame: resolveAssetUrl(stage.evidenceFrame ?? fallbackFrame, card, opts),
    ...(keyPoints ? { keyPoints } : {}),
    ...(roiCrops ? { roiCrops } : {}),
  };
}

function normalizeLedger(
  ledger: CrossStageLedgerEntry[] | undefined,
  card: RunCard,
  opts: NormalizeRunCardAssetOptions,
): CrossStageLedgerEntry[] | undefined {
  if (!Array.isArray(ledger)) return undefined;
  return ledger.map((entry) => ({
    ...entry,
    frameUrl: resolveAssetUrl(entry.frameUrl ?? entry.framePath, card, opts),
  }));
}

/** Collects every raw asset reference in a run card (used by the loader for existence probing). */
export function collectRunCardAssetRawStrings(card: RunCard): string[] {
  const out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) out.add(value.trim());
  };
  add(card.reportURLString);
  add(card.videoURLString);
  add(card.posterURLString);
  for (const stage of card.stages ?? []) {
    add(stage.frameURLString);
    add(stage.frameRelativePath);
    add(stage.evidenceFrame);
    for (const fp of stage.framePaths ?? []) add(fp);
    for (const kp of stage.keyPoints ?? []) {
      add(kp.frameURLString);
      add(kp.framePath);
    }
    for (const crop of stage.roiCrops ?? []) {
      add(crop.frameUrl);
      add(crop.framePath);
      add(crop.cropUrl);
      add(crop.cropPath);
    }
  }
  for (const entry of card.crossStageLedger ?? []) {
    add(entry.frameUrl);
    add(entry.framePath);
  }
  for (const stage of card.piReview?.stages ?? []) {
    add(stage.retryVideoURLString);
    add(stage.retryVideoPath);
    for (const url of stage.evidenceFrameURLs ?? []) add(url);
    for (const frame of stage.evidenceFrames ?? []) {
      if (typeof frame === "string") add(frame);
      else {
        add(frame.frameURLString);
        add(frame.framePath);
      }
    }
  }
  for (const retry of card.piReview?.retries ?? []) {
    add(retry.videoURLString);
    add(retry.videoPath);
  }
  for (const item of card.strongReview?.items ?? []) {
    for (const frame of item.evidenceFrames ?? []) {
      add(frame.frameURLString);
      add(frame.framePath);
    }
  }
  for (const segment of card.segments ?? []) {
    add(segment.videoURLString);
    add(segment.videoPath);
  }
  for (const sub of [card.activeRetry, card.activeSegment]) {
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      const rec = sub as Record<string, unknown>;
      add(rec.videoURLString);
      add(rec.videoPath);
    }
  }
  return [...out];
}

/**
 * Normalizes run-relative asset paths into report artifact URLs and guarantees
 * `isTerminal` / `statusLabel` are populated. Pure and side-effect free.
 */
export function normalizeRunCardAssetUrls(
  card: RunCard,
  opts: NormalizeRunCardAssetOptions = {},
): RunCard {
  if (!card || typeof card !== "object" || typeof card.runId !== "string") return card;
  const status = card.status;
  const isTerminal = typeof card.isTerminal === "boolean"
    ? card.isTerminal
    : status !== "running" && status !== "compiling";
  const normalized: RunCard = {
    ...card,
    isTerminal,
    statusLabel: card.statusLabel ?? STATUS_LABELS[status] ?? status,
    reportURLString: resolveAssetUrl(card.reportURLString, card, opts),
    videoURLString: resolveAssetUrl(card.videoURLString, card, opts),
    posterURLString: resolveAssetUrl(card.posterURLString, card, opts),
    stages: (card.stages ?? []).map((stage) => normalizeStage(stage, card, opts)),
    crossStageLedger: normalizeLedger(card.crossStageLedger, card, opts),
  };
  if (card.piReview) normalized.piReview = normalizePiReview(card.piReview, card, opts);
  if (card.strongReview) normalized.strongReview = normalizeStrongReview(card.strongReview, card, opts);
  if (card.segments) normalized.segments = normalizeSegments(card.segments, card, opts);
  if (card.activeRetry) {
    normalized.activeRetry = normalizeActiveSubRun(card.activeRetry, card, opts) as RunCard["activeRetry"];
  }
  if (card.activeSegment) {
    normalized.activeSegment = normalizeActiveSubRun(card.activeSegment, card, opts) as RunCard["activeSegment"];
  }
  return normalized;
}
