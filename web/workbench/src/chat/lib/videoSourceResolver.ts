import { chatPick } from "./chatI18n.ts";
import {
  isStageSuperseded, resolveStageVerdict, summarizeRunAssertionCounts, type SwiftMergedRetry,
  type SwiftMergedSegment, type SwiftPiStageReview, type SwiftRunCard, type SwiftStageItem,
} from "../types.ts";

export type RunVideoSourceKind = "primary" | "segment" | "retry";
export interface RunVideoSource {
  id: string; label: string; shortLabel: string; detailLabel?: string | null; url: string;
  kind: RunVideoSourceKind; stageIndices: number[]; segmentIndex?: number; retryRunId?: string;
  timelineSec?: number | null; passed?: boolean; posterUrl?: string | null;
}
export type SeekDeferralAction = "seek_now" | "defer_until_loadedmetadata" | "upgrade_to_blob" | "defer_until_ready";
export interface SeekTargetEntry { key: string; stageIndex: number; timeSec: number; sourceId: string | null }

export const MAX_BLOB_CACHE_ENTRIES = 3;
const normUrl = (raw?: string | null): string | null => (typeof raw === "string" && raw.trim() ? raw.trim() : null);
const isPos = (v?: number | null): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const normIndices = (xs: Iterable<number>): number[] =>
  Array.from(new Set(Array.from(xs).filter(isPos).map(Math.trunc))).sort((a, b) => a - b);

function formatSegmentLabels(idx: number, raw?: string | null) {
  const shortLabel = chatPick(`Seg ${idx}`, `续段 ${idx}`);
  const esc = String(idx).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = (raw ?? "").trim().replace(new RegExp(`^(?:续段|segment)\\s*${esc}\\s*[:：·\\-—]?\\s*`, "i"), "").trim();
  if (!stripped) return { label: shortLabel, shortLabel, detailLabel: null };
  const chars = Array.from(stripped);
  const detailLabel = chars.length <= 10 ? stripped : `${chars.slice(0, 9).join("")}…`;
  return { label: `${shortLabel} · ${detailLabel}`, shortLabel, detailLabel };
}

function formatRetryLabels(indices: number[]) {
  if (!indices.length) return { label: chatPick("Retry clip", "补跑录屏"), shortLabel: chatPick("Retry", "补跑"), detailLabel: null };
  const shortLabel = indices.length <= 2
    ? chatPick(`Retry S${indices.join(",")}`, `补跑 S${indices.join(",")}`)
    : chatPick(`Retry ${indices.length} stages`, `补跑 ${indices.length} 阶段`);
  return { label: chatPick(`Retry S${indices.join(",")}`, `补跑 S${indices.join(",")}`), shortLabel, detailLabel: null };
}

export function resolveStageTargetSec(stage: SwiftStageItem, target?: RunVideoSource | null): number | null {
  if (target === null) return null;
  if (target?.kind === "retry") return 0;
  for (const v of [stage.ckptTimeSec, stage.tEndSec, stage.tStartSec]) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

export function resolveKeyPointTargetSec(
  stage: SwiftStageItem, kp: { videoTimeSec?: number | null }, target?: RunVideoSource | null,
): number | null {
  if (target === null) return null;
  if (target?.kind === "retry") return 0;
  return typeof kp.videoTimeSec === "number" && Number.isFinite(kp.videoTimeSec) && kp.videoTimeSec >= 0
    ? kp.videoTimeSec : resolveStageTargetSec(stage, target);
}

export function computeScaledVideoSec(targetSec: number, totalTimelineSec: number | null | undefined, durationSec: number): number {
  const scale = isPos(totalTimelineSec) ? totalTimelineSec : 0;
  return Math.max(0, Math.min(Math.max(0, durationSec - 0.05), scale > 0 ? targetSec * (durationSec / scale) : targetSec));
}

export function canSeekVideoTo(seekable: TimeRanges | null | undefined, videoSec: number): boolean {
  if (videoSec <= 0.05) return true;
  if (!seekable?.length) return false;
  const maxEnd = seekable.end(seekable.length - 1);
  return Number.isFinite(maxEnd) && videoSec <= maxEnd + 0.25;
}

export function decideVideoSeekAction(p: {
  readyState: number; seekable: TimeRanges | null | undefined; videoTarget: number;
  sourceUrl: string; hasCachedBlob: boolean; hasInflightBlob: boolean;
}): SeekDeferralAction {
  if (p.readyState === 0) return "defer_until_loadedmetadata";
  if (canSeekVideoTo(p.seekable, p.videoTarget)) return "seek_now";
  if ((!p.sourceUrl.startsWith("blob:") && !p.hasCachedBlob && !p.seekable?.length) || p.hasInflightBlob) return "upgrade_to_blob";
  return p.readyState < 2 ? "defer_until_ready" : "seek_now";
}

export const formatCompactTime = (sec: number): string => {
  const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
  return s >= 60 ? `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, "0")}` : `${s.toFixed(1)}s`;
};

function estimatePrimaryTimelineSec(card: SwiftRunCard, primaryStages: SwiftStageItem[], segments: SwiftMergedSegment[]): number | null {
  const baseTotal = isPos(card.totalTimelineSec) ? card.totalTimelineSec : isPos(card.wallSec) ? card.wallSec : null;
  if (!segments.length || baseTotal === null) return baseTotal;
  const maxStage = primaryStages.reduce((m, st) => Math.max(m, resolveStageTargetSec(st) ?? 0), 0);
  const segSum = segments.reduce((a, s) => a + (isPos(s.wallSec) ? s.wallSec : 0), 0);
  if ((!isPos(card.totalTimelineSec) || (isPos(card.wallSec) && Math.abs(baseTotal - card.wallSec) < 1.0)) && segSum > 0) {
    const est = baseTotal - segSum;
    if (est > 0.5 && (maxStage === 0 || est >= maxStage * 0.85)) return est;
    if (maxStage > 0 && baseTotal > maxStage * 1.45) return null;
  }
  return baseTotal;
}

export function resolveRunVideoSources(card: SwiftRunCard): RunVideoSource[] {
  const sources: RunVideoSource[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const push = (s: RunVideoSource) => {
    if (s.url && !seenIds.has(s.id) && !seenUrls.has(s.url)) {
      seenIds.add(s.id);
      seenUrls.add(s.url);
      sources.push(s);
    }
  };
  const active = (card.stages ?? []).filter((s) => s.index > 0 && !isStageSuperseded(s));
  const segs = Array.isArray(card.segments) ? [...card.segments].sort((a, b) => a.segmentIndex - b.segmentIndex) : [];
  const segOwned = new Set<number>();
  const segMap = new Map<number, number[]>();
  for (const seg of segs) {
    const ids = normIndices(seg.stageIndices?.length ? seg.stageIndices : active.filter((st) => st.segmentIndex === seg.segmentIndex).map((st) => st.index));
    segMap.set(seg.segmentIndex, ids);
    for (const i of ids) segOwned.add(i);
  }
  const primaryStages = active.filter((st) => (st.segmentIndex == null || st.segmentIndex <= 1) && !segOwned.has(st.index));
  const primaryUrl = normUrl(card.videoURLString);
  if (primaryUrl) {
    push({
      id: "primary", label: chatPick("Primary", "主录屏"), shortLabel: chatPick("Primary", "主录屏"), detailLabel: null, url: primaryUrl, kind: "primary",
      stageIndices: normIndices(primaryStages.map((s) => s.index)), segmentIndex: 1,
      timelineSec: estimatePrimaryTimelineSec(card, primaryStages, segs), passed: card.status === "passed", posterUrl: normUrl(card.posterURLString),
    });
  }
  for (const seg of segs) {
    const url = normUrl(seg.videoURLString);
    if (url) {
      push({
        id: `seg-${seg.segmentIndex}`, ...formatSegmentLabels(seg.segmentIndex, seg.segmentLabel), url, kind: "segment",
        stageIndices: segMap.get(seg.segmentIndex) ?? [], segmentIndex: seg.segmentIndex,
        timelineSec: isPos(seg.videoDurationSec) ? seg.videoDurationSec : null, passed: seg.passed, posterUrl: null,
      });
    }
  }
  const piStages: SwiftPiStageReview[] = Array.isArray(card.piReview?.stages) ? card.piReview!.stages : [];
  const piRetries: SwiftMergedRetry[] = Array.isArray(card.piReview?.retries) ? card.piReview!.retries : [];
  for (const rt of piRetries) {
    const url = normUrl(rt.videoURLString);
    const rid = (rt.retryRunId ?? "").trim();
    if (!url || !rid) continue;
    const ids = normIndices([...(rt.stageIndices ?? []), ...piStages.filter((st) => (st.retryRunId ?? "").trim() === rid).map((st) => st.stageIndex)]);
    push({ id: `retry-${rid}`, ...formatRetryLabels(ids), url, kind: "retry", stageIndices: ids, retryRunId: rid, timelineSec: null, passed: rt.passed, posterUrl: null });
  }
  for (const st of piStages) {
    const url = normUrl(st.retryVideoURLString);
    if (!url || seenUrls.has(url)) continue;
    const rid = (st.retryRunId ?? "").trim() || `stage-${st.stageIndex}`;
    const ids = normIndices(piStages.filter((it) => (st.retryRunId && it.retryRunId === st.retryRunId) || normUrl(it.retryVideoURLString) === url).map((it) => it.stageIndex));
    push({ id: `retry-${rid}`, ...formatRetryLabels(ids), url, kind: "retry", stageIndices: ids, retryRunId: rid, timelineSec: null, passed: st.finalPassed, posterUrl: null });
  }
  const retryLabelTotals = new Map<string, number>();
  const retryShortTotals = new Map<string, number>();
  for (const s of sources) {
    if (s.kind !== "retry") continue;
    retryLabelTotals.set(s.label, (retryLabelTotals.get(s.label) ?? 0) + 1);
    retryShortTotals.set(s.shortLabel, (retryShortTotals.get(s.shortLabel) ?? 0) + 1);
  }
  const retryLabelSeen = new Map<string, number>();
  const retryShortSeen = new Map<string, number>();
  for (const s of sources) {
    if (s.kind !== "retry") continue;
    if ((retryLabelTotals.get(s.label) ?? 0) > 1) {
      const n = (retryLabelSeen.get(s.label) ?? 0) + 1;
      retryLabelSeen.set(s.label, n);
      s.label = `${s.label} #${n}`;
    }
    if ((retryShortTotals.get(s.shortLabel) ?? 0) > 1) {
      const n = (retryShortSeen.get(s.shortLabel) ?? 0) + 1;
      retryShortSeen.set(s.shortLabel, n);
      s.shortLabel = `${s.shortLabel} #${n}`;
    }
  }
  return sources;
}

export function resolveVideoTargetForStage(
  card: SwiftRunCard, stageIndex: number, preferredKind?: RunVideoSourceKind, precomputed?: RunVideoSource[],
): RunVideoSource | null {
  const sources = precomputed ?? resolveRunVideoSources(card);
  if (!sources.length) return null;
  const stages = card.stages ?? [];
  const stage = stages.find((s) => !isStageSuperseded(s) && s.index === stageIndex) ?? stages.find((s) => s.index === stageIndex);
  const primary = sources.find((s) => s.kind === "primary") ?? null;
  const segs = sources.filter((s) => s.kind === "segment");
  const segment =
    (stage?.segmentIndex != null && stage.segmentIndex > 1 ? segs.find((s) => s.segmentIndex === stage.segmentIndex) : undefined) ??
    segs.find((s) => s.stageIndices.includes(stageIndex)) ?? null;
  const piSt = card.piReview?.stages?.find((st) => st.stageIndex === stageIndex);
  const retries = sources.filter((s) => s.kind === "retry");
  const retry =
    (piSt?.retryRunId?.trim() ? retries.find((s) => s.id === `retry-${piSt.retryRunId!.trim()}`) : undefined) ??
    (normUrl(piSt?.retryVideoURLString) ? retries.find((s) => s.url === normUrl(piSt?.retryVideoURLString)) : undefined) ??
    retries.find((s) => s.stageIndices.includes(stageIndex)) ?? null;
  if (preferredKind === "retry" && retry) return retry;
  if (preferredKind === "segment" && segment) return segment;
  if (preferredKind === "primary" && primary) return primary;
  if (retry && (piSt?.disposition === "retry_passed" || piSt?.disposition === "retry_failed" || piSt?.retryRunId?.trim() || normUrl(piSt?.retryVideoURLString) || retry.stageIndices.includes(stageIndex))) {
    return retry;
  }
  if (segment) return segment;
  if ((stage?.segmentIndex != null && stage.segmentIndex > 1) || (card.segments ?? []).some((s) => s.segmentIndex > 1 && s.stageIndices?.includes(stageIndex))) {
    return null;
  }
  return stage ? primary : (primary ?? sources[0] ?? null);
}

export function findNextSegmentSource(sources: RunVideoSource[], cur: RunVideoSource | null | undefined): RunVideoSource | null {
  if (!cur || (cur.kind !== "primary" && cur.kind !== "segment")) return null;
  const curIdx = typeof cur.segmentIndex === "number" && Number.isFinite(cur.segmentIndex) ? cur.segmentIndex : 1;
  return sources.filter((s) => s.kind === "segment" && (s.segmentIndex ?? 0) > curIdx).sort((a, b) => (a.segmentIndex ?? Infinity) - (b.segmentIndex ?? Infinity))[0] ?? null;
}

export const getSourceTimelineSec = (src: RunVideoSource | null | undefined): number => (src && isPos(src.timelineSec) ? src.timelineSec : 0);
export const resolveDisplayVideoDurationSec = (
  loadedDurationSec: number | null | undefined,
  fallbackTimelineSec: number | null | undefined,
): number => (isPos(loadedDurationSec) ? loadedDurationSec : isPos(fallbackTimelineSec) ? fallbackTimelineSec : 0);

export type AssertionEntryBucket = "attention" | "passed" | "archived";

/** Classifies a stage assertion row into attention, passed, or collapsed archived buckets. */
export function classifyAssertionEntryBucket(params: {
  stage: SwiftStageItem;
  source?: RunVideoSource | null;
  reviewAgrees?: boolean;
  card?: Pick<SwiftRunCard, "status" | "outcome" | "stages" | "piReview">;
  allStages?: readonly SwiftStageItem[];
}): AssertionEntryBucket {
  const { stage: st, source: src, reviewAgrees = true, card, allStages } = params;
  const verdict = resolveStageVerdict(st);
  if (verdict === "pass" && reviewAgrees) return "passed";
  if (!reviewAgrees) return "attention";
  if (verdict === "skipped" || isStageSuperseded(st)) return "archived";
  if (verdict === "unexecuted") {
    const pool = card?.stages ?? allStages ?? [];
    const cardRescuedOrPassed = Boolean(
      card && (
        card.outcome === "pass"
        || card.status === "passed"
        || card.piReview?.verdict === "retry_passed"
        || card.piReview?.overallPassed === true
      ),
    );
    const hasSupersededReplan = pool.some((s) => isStageSuperseded(s) || Boolean(s.supersededByReplan));
    const hasLaterProgressed = pool.some(
      (other) => other.index > st.index && (other.execDone || resolveStageVerdict(other) === "pass"),
    );
    if (cardRescuedOrPassed || hasSupersededReplan || src?.kind === "retry" || hasLaterProgressed) {
      return "archived";
    }
  }
  return "attention";
}

export const hasMaskedMultiKeyPointFailure = (st: SwiftStageItem): boolean =>
  Boolean(st.keyPoints && st.keyPoints.length >= 2 && st.auditPassed === false && st.keyPoints.every((kp) => kp.ok));

export function collectAssertionDisplayRows(card: SwiftRunCard) {
  const all = (card.stages ?? []).filter((s) => s.index > 0);
  const normalActive = all.filter((s) => !isStageSuperseded(s) && s.stageStatus !== "skipped");
  const activeSet = new Set(normalActive.map((s) => s.index));
  const rescued: SwiftStageItem[] = [];
  const segIndices = new Set<number>();
  const ownedBySeg = new Map<number, Set<number>>();
  for (const seg of card.segments ?? []) {
    if (seg.segmentIndex > 1) {
      segIndices.add(seg.segmentIndex);
      ownedBySeg.set(seg.segmentIndex, new Set(seg.stageIndices ?? []));
    }
  }
  for (const s of all) if (s.segmentIndex != null && s.segmentIndex > 1) segIndices.add(s.segmentIndex);
  for (const si of segIndices) {
    const owned = ownedBySeg.get(si);
    const belongs = (s: SwiftStageItem) => s.segmentIndex === si || Boolean(owned?.has(s.index));
    if (!normalActive.some(belongs)) {
      for (const s of all) {
        if (belongs(s) && !activeSet.has(s.index) && !isStageSuperseded(s)) {
          activeSet.add(s.index);
          rescued.push(s);
        }
      }
    }
  }
  const activeStages = rescued.length ? [...normalActive, ...rescued].sort((a, b) => a.index - b.index) : normalActive;
  const assertStages = activeStages.filter((s) => Boolean(s.assertText?.trim()));
  const seen = new Set<number>();
  const displayRows: SwiftStageItem[] = [];
  for (const s of [...activeStages.filter((x) => x.auditPassed === false), ...assertStages.filter((x) => x.execDone), ...assertStages.filter((x) => !x.execDone), ...rescued]) {
    if (!seen.has(s.index)) { seen.add(s.index); displayRows.push(s); }
  }
  return { activeStages, displayRows, toolNotes: activeStages.filter((s) => s.auditTier === "tool" && s.auditReason && !seen.has(s.index)), assertStages };
}

/** Computes header assertion counts from the same rows and reducer used by `RunAssertionPanel`. */
export function computeRunCardHeaderCounts(card: SwiftRunCard) {
  const { activeStages, displayRows, assertStages } = collectAssertionDisplayRows(card);
  const counts = summarizeRunAssertionCounts(displayRows, assertStages, card.inconclusiveCount);
  const totalAssertions =
    counts.passedCount + counts.failedCount + counts.inconclusiveCount + counts.skippedCount + counts.unverifiedCount;
  const totalSteps = card.totalStages > 0 ? card.totalStages : activeStages.length;
  const hasPureActionStages = assertStages.length > 0 && assertStages.length < totalSteps;
  const showAssertionBreakdown = totalAssertions > 0 && (hasPureActionStages || totalAssertions !== totalSteps);
  return {
    passedAssertions: counts.passedCount,
    totalAssertions,
    unverifiedAssertions: counts.unverifiedCount,
    totalSteps,
    showAssertionBreakdown,
  };
}

export function buildSeekEntries(card: SwiftRunCard, displayRows: SwiftStageItem[], toolNotes: SwiftStageItem[], precomputed?: RunVideoSource[]): SeekTargetEntry[] {
  const entries: SeekTargetEntry[] = [];
  const sources = precomputed ?? resolveRunVideoSources(card);
  const cache = new Map<number, RunVideoSource | null>();
  const targetFor = (i: number) => {
    if (!cache.has(i)) cache.set(i, resolveVideoTargetForStage(card, i, undefined, sources));
    return cache.get(i)!;
  };
  for (const st of displayRows) {
    const src = targetFor(st.index);
    if (!src) continue;
    if (st.keyPoints && st.keyPoints.length >= 2) {
      for (const kp of st.keyPoints) {
        const sec = resolveKeyPointTargetSec(st, kp, src);
        if (sec !== null) entries.push({ key: `kp:${st.index}:${kp.index}`, stageIndex: st.index, timeSec: sec, sourceId: src.id });
      }
      if (hasMaskedMultiKeyPointFailure(st)) {
        const sec = resolveStageTargetSec(st, src);
        if (sec !== null) entries.push({ key: `stage-fail:${st.index}`, stageIndex: st.index, timeSec: sec, sourceId: src.id });
      }
    } else {
      const sec = resolveStageTargetSec(st, src);
      if (sec !== null) entries.push({ key: `stage:${st.index}`, stageIndex: st.index, timeSec: sec, sourceId: src.id });
    }
  }
  for (const st of toolNotes) {
    const src = targetFor(st.index);
    const sec = src ? resolveStageTargetSec(st, src) : null;
    if (src && sec !== null) entries.push({ key: `tool:${st.index}`, stageIndex: st.index, timeSec: sec, sourceId: src.id });
  }
  return entries;
}

export function findClosestRowKey(entries: SeekTargetEntry[], timeSec: number | null, stageIndex?: number, sourceId?: string | null): string | null {
  if (!entries.length) return null;
  let pool = entries;
  if (typeof stageIndex === "number" && stageIndex >= 0) {
    const byStage = pool.filter((e) => e.stageIndex === stageIndex);
    if (byStage.length) pool = byStage;
  } else if (sourceId) {
    pool = pool.filter((e) => e.sourceId === sourceId);
    if (!pool.length) return null;
  }
  if (timeSec === null || !Number.isFinite(timeSec)) return pool[0]?.key ?? null;
  return pool.reduce((b, c) => (Math.abs(c.timeSec - timeSec) < Math.abs(b.timeSec - timeSec) ? c : b)).key;
}

export function touchBlobCacheEntry(cache: Map<string, string>, rawUrl: string): string | undefined {
  const v = cache.get(rawUrl);
  if (v !== undefined) {
    cache.delete(rawUrl);
    cache.set(rawUrl, v);
  }
  return v;
}

export function putBlobCacheEntry(
  cache: Map<string, string>, rawUrl: string, objUrl: string,
  protectedUrl?: string | null, maxEntries = MAX_BLOB_CACHE_ENTRIES, revokeFn = (u: string) => URL.revokeObjectURL(u),
): string[] {
  const evicted: string[] = [];
  const prev = cache.get(rawUrl);
  if (prev !== undefined) {
    if (prev !== objUrl) { revokeFn(prev); evicted.push(prev); }
    cache.delete(rawUrl);
  }
  cache.set(rawUrl, objUrl);
  while (cache.size > Math.max(1, maxEntries)) {
    const keys = Array.from(cache.keys());
    const victim = keys.find((k) => k !== rawUrl && k !== protectedUrl) ?? keys.find((k) => k !== rawUrl);
    if (!victim) break;
    const url = cache.get(victim);
    cache.delete(victim);
    if (url) { revokeFn(url); evicted.push(url); }
  }
  return evicted;
}
