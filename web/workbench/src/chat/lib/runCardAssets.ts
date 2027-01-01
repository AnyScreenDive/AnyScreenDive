import type {
  SwiftCrossStageLedgerEntry,
  SwiftKeyPointItem,
  SwiftMergedRetry,
  SwiftMergedSegment,
  SwiftPiReview,
  SwiftPiStageReview,
  SwiftReviewEvidenceFrame,
  SwiftRoiCropItem,
  SwiftRunCard,
  SwiftStageItem,
  SwiftStageReviewItem,
  SwiftStrongReview,
} from "../types.ts";

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const asStr = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** Root-relative paths, protocol URLs, and data/blob URLs are already resolved. */
export function isExternalOrAbsoluteAssetUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed);
}

/** Normalizes a run-relative path, rejecting traversal and absolute escapes. */
export function toRunRelativePath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null;
  const segments = trimmed.split("/").filter((segment) => segment && segment !== ".");
  if (!segments.length || segments.some((segment) => segment === "..")) return null;
  return segments.join("/");
}

/** Resolves a run-relative asset (e.g. `frames/x.jpg`, `videoPath`) to its report artifact URL. */
export function resolveRunAssetUrl(raw: string | null | undefined, runId: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|vbscript):/i.test(trimmed)) return null;
  if (isExternalOrAbsoluteAssetUrl(trimmed)) return trimmed;
  const rel = toRunRelativePath(trimmed);
  if (!rel) return null;
  const id = runId.trim();
  if (!id) return rel;
  const encoded = rel.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `/api/v1/reports/${encodeURIComponent(id)}/artifacts/${encoded}`;
}

function resolveField(value: unknown, runId: string): string | null {
  return typeof value === "string" ? resolveRunAssetUrl(value, runId) : null;
}

function normalizeFrameObject(raw: unknown, runId: string): unknown {
  if (typeof raw === "string") return resolveRunAssetUrl(raw, runId) ?? raw;
  if (!isRec(raw)) return raw;
  const frame = raw as SwiftReviewEvidenceFrame & Rec;
  const resolved = resolveField(frame.frameURLString, runId) ?? resolveField(frame.framePath, runId);
  if (resolved === null || resolved === frame.frameURLString) return frame;
  return { ...frame, frameURLString: resolved };
}

function normalizeRoiCrop(raw: SwiftRoiCropItem, runId: string): SwiftRoiCropItem {
  const crop = raw as SwiftRoiCropItem & Rec;
  const frameUrl = resolveField(crop.frameUrl, runId) ?? resolveField(crop.framePath, runId);
  const cropUrl = resolveField(crop.cropUrl, runId) ?? resolveField(crop.cropPath, runId);
  if (
    (frameUrl === null || frameUrl === crop.frameUrl) &&
    (cropUrl === null || cropUrl === crop.cropUrl)
  ) {
    return raw;
  }
  return {
    ...raw,
    ...(frameUrl !== null ? { frameUrl } : {}),
    ...(cropUrl !== null ? { cropUrl } : {}),
  } as SwiftRoiCropItem;
}

function normalizeKeyPoint(raw: SwiftKeyPointItem, runId: string): SwiftKeyPointItem {
  const kp = raw as SwiftKeyPointItem & Rec;
  const resolved = resolveField(kp.frameURLString, runId) ?? resolveField(kp.framePath, runId);
  return resolved === null || resolved === kp.frameURLString
    ? raw
    : ({ ...raw, frameURLString: resolved } as SwiftKeyPointItem);
}

function normalizeStage(raw: SwiftStageItem, runId: string): SwiftStageItem {
  const stage = raw as SwiftStageItem & Rec;
  const frame =
    resolveField(stage.frameURLString, runId) ??
    resolveField(stage.frameRelativePath, runId) ??
    resolveField(stage.evidenceFrame, runId) ??
    resolveField(stage.framePath, runId);
  const evidence = resolveField(stage.evidenceFrame, runId) ?? frame;
  const framePaths = Array.isArray(stage.framePaths)
    ? stage.framePaths.map((entry) => resolveField(entry, runId) ?? entry)
    : undefined;
  const keyPoints = Array.isArray(stage.keyPoints)
    ? stage.keyPoints.map((kp) => normalizeKeyPoint(kp, runId))
    : undefined;
  const roiCrops = Array.isArray(stage.roiCrops)
    ? stage.roiCrops.map((crop) => normalizeRoiCrop(crop, runId))
    : undefined;
  const next: SwiftStageItem & Rec = { ...stage };
  if (frame !== null && frame !== stage.frameURLString) next.frameURLString = frame;
  if (evidence !== null && evidence !== stage.evidenceFrame) next.evidenceFrame = evidence;
  if (framePaths) next.framePaths = framePaths;
  if (keyPoints) next.keyPoints = keyPoints;
  if (roiCrops) next.roiCrops = roiCrops;
  return next as SwiftStageItem;
}

function normalizeLedgerEntry(raw: SwiftCrossStageLedgerEntry, runId: string): SwiftCrossStageLedgerEntry {
  const entry = raw as SwiftCrossStageLedgerEntry & Rec;
  const frameUrl = resolveField(entry.frameUrl, runId) ?? resolveField(entry.framePath, runId);
  return frameUrl === null || frameUrl === entry.frameUrl
    ? raw
    : ({ ...raw, frameUrl } as SwiftCrossStageLedgerEntry);
}

function normalizePiStage(raw: SwiftPiStageReview, runId: string): SwiftPiStageReview {
  const stage = raw as SwiftPiStageReview & Rec;
  const rawFrames = Array.isArray(stage.evidenceFrames) ? (stage.evidenceFrames as unknown[]) : undefined;
  const evidenceFrames = rawFrames?.map((frame) => normalizeFrameObject(frame, runId));
  const frameUrls: string[] = [];
  if (Array.isArray(stage.evidenceFrameURLs)) {
    for (const url of stage.evidenceFrameURLs) {
      const resolved = resolveField(url, runId);
      if (resolved) frameUrls.push(resolved);
    }
  } else if (evidenceFrames) {
    for (const frame of evidenceFrames) {
      if (typeof frame === "string") {
        const resolved = resolveField(frame, runId);
        if (resolved) frameUrls.push(resolved);
      } else if (isRec(frame)) {
        const resolved = resolveField(frame.frameURLString, runId) ?? resolveField(frame.framePath, runId);
        if (resolved) frameUrls.push(resolved);
      }
    }
  }
  const retryVideo =
    resolveField(stage.retryVideoURLString, runId) ?? resolveField(stage.retryVideoPath, runId);
  const next: SwiftPiStageReview & Rec = { ...stage };
  if (evidenceFrames) next.evidenceFrames = evidenceFrames as SwiftReviewEvidenceFrame[];
  if (frameUrls.length) next.evidenceFrameURLs = frameUrls;
  if (retryVideo !== null && retryVideo !== stage.retryVideoURLString) next.retryVideoURLString = retryVideo;
  return next as SwiftPiStageReview;
}

function normalizePiReview(raw: SwiftPiReview, runId: string): SwiftPiReview {
  const review = raw as SwiftPiReview & Rec;
  const stages = Array.isArray(review.stages)
    ? review.stages.map((stage) => normalizePiStage(stage, runId))
    : [];
  const retries: SwiftMergedRetry[] = Array.isArray(review.retries)
    ? review.retries.map((retry) => {
        const item = retry as SwiftMergedRetry & Rec;
        const video = resolveField(item.videoURLString, runId) ?? resolveField(item.videoPath, runId);
        return video === null || video === item.videoURLString
          ? retry
          : ({ ...retry, videoURLString: video } as SwiftMergedRetry);
      })
    : [];
  return { ...raw, stages, retries };
}

function normalizeStrongReview(raw: SwiftStrongReview, runId: string): SwiftStrongReview {
  const review = raw as SwiftStrongReview & Rec;
  const items: SwiftStageReviewItem[] = Array.isArray(review.items)
    ? review.items.map((item) => {
        if (!Array.isArray(item.evidenceFrames)) return item;
        return {
          ...item,
          evidenceFrames: item.evidenceFrames.map((frame) => normalizeFrameObject(frame, runId) as SwiftReviewEvidenceFrame),
        };
      })
    : [];
  return { ...raw, items };
}

function normalizeSegments(raw: SwiftMergedSegment[], runId: string): SwiftMergedSegment[] {
  return raw.map((segment) => {
    const item = segment as SwiftMergedSegment & Rec;
    const video = resolveField(item.videoURLString, runId) ?? resolveField(item.videoPath, runId);
    return video === null || video === item.videoURLString
      ? segment
      : ({ ...segment, videoURLString: video } as SwiftMergedSegment);
  });
}

function normalizeSubRun<T>(raw: T, runId: string): T {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const video = resolveField(rec.videoURLString, runId) ?? resolveField(rec.videoPath, runId);
  if (video === null || video === rec.videoURLString) return raw;
  return { ...(raw as object), videoURLString: video } as T;
}

/** Defensively rewrites every relative asset path in a run card to its report artifact URL. */
export function normalizeRunCardAssetUrls(card: SwiftRunCard): SwiftRunCard {
  if (!card || typeof card !== "object" || typeof card.runId !== "string" || !card.runId.trim()) return card;
  const runId = card.runId;
  const rec = card as SwiftRunCard & Rec;
  const reportURLString =
    resolveField(rec.reportURLString, runId) ?? resolveField(rec.reportPath, runId);
  const videoURLString =
    resolveField(rec.videoURLString, runId) ?? resolveField(rec.videoPath, runId);
  const posterURLString =
    resolveField(rec.posterURLString, runId) ?? resolveField(rec.posterPath, runId);
  const stages = Array.isArray(card.stages) ? card.stages.map((stage) => normalizeStage(stage, runId)) : [];
  const roiCrops = Array.isArray(card.roiCrops)
    ? card.roiCrops.map((crop) => normalizeRoiCrop(crop, runId))
    : undefined;
  const crossStageLedger = Array.isArray(card.crossStageLedger)
    ? card.crossStageLedger.map((entry) => normalizeLedgerEntry(entry, runId))
    : undefined;
  const next: SwiftRunCard & Rec = { ...card, stages };
  if (reportURLString !== null && reportURLString !== card.reportURLString) next.reportURLString = reportURLString;
  if (videoURLString !== null && videoURLString !== card.videoURLString) next.videoURLString = videoURLString;
  if (posterURLString !== null && posterURLString !== card.posterURLString) next.posterURLString = posterURLString;
  if (roiCrops) next.roiCrops = roiCrops;
  if (crossStageLedger) next.crossStageLedger = crossStageLedger;
  if (card.piReview) next.piReview = normalizePiReview(card.piReview, runId);
  if (card.strongReview) next.strongReview = normalizeStrongReview(card.strongReview, runId);
  if (Array.isArray(card.segments)) next.segments = normalizeSegments(card.segments, runId);
  if (card.activeRetry) next.activeRetry = normalizeSubRun(card.activeRetry, runId);
  if (card.activeSegment) next.activeSegment = normalizeSubRun(card.activeSegment, runId);
  return next;
}
