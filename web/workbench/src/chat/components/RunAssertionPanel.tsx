import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { cx } from "../lib/ui";
import {
  buildSeekEntries, collectAssertionDisplayRows, computeScaledVideoSec, decideVideoSeekAction,
  findClosestRowKey, findNextSegmentSource, getSourceTimelineSec, putBlobCacheEntry,
  resolveDisplayVideoDurationSec, resolveRunVideoSources, resolveVideoTargetForStage, touchBlobCacheEntry,
  type RunVideoSource, type SeekTargetEntry,
} from "../lib/videoSourceResolver";
import { useHostTransport } from "../transport";
import {
  isStageSuperseded, resolveStageVerdict, summarizeRunAssertionCounts, type SwiftRunCard,
} from "../types";
import {
  assertStatusMeta, buildAssertionEntries, initPlayerState, RunAssertionListPanel,
  RunVideoControlsBar, RunVideoSourceSwitcher, safeSetCurrentTime, toTimelineSec,
  type PlayerViewState,
} from "./RunAssertionParts";

export {
  decideVideoSeekAction, MAX_BLOB_CACHE_ENTRIES, putBlobCacheEntry, touchBlobCacheEntry,
  type SeekDeferralAction,
} from "../lib/videoSourceResolver";
export { assertStatusMeta };

export interface ExternalSeekRequest {
  seq: number;
  timeSec: number | null;
  stageIndex?: number;
  frameURLString?: string | null;
  preferredSourceId?: string | null;
}

type PendingSeek = { sourceId: string; sec: number; resumePlay?: boolean };

function useRunVideoPlayer(
  card: SwiftRunCard,
  sources: RunVideoSource[],
  seekEntries: SeekTargetEntry[],
  resolveMediaUrl: (u: string) => string,
  externalSeek?: ExternalSeekRequest | null,
) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<PendingSeek | null>(null);
  const expectedTargetRef = useRef<{ sourceId: string; videoSec: number } | null>(null);
  const nudgingRef = useRef(false);
  const userPlayRef = useRef(false);
  const initialPosterSeekRef = useRef(false);
  const blobCacheRef = useRef<Map<string, string>>(new Map());
  const blobInflightRef = useRef<Map<string, AbortController>>(new Map());
  const sessionRef = useRef(0);
  const lastExtSeqRef = useRef<number | null>(null);

  const [vs, setVs] = useState<PlayerViewState>(() => initPlayerState(sources[0]?.id ?? null));
  const [videoError, setVideoError] = useState<string | null>(null);
  const patch = useCallback((p: Partial<PlayerViewState>) => setVs((cur) => ({ ...cur, ...p })), []);

  const activeSource = useMemo(
    () => sources.find((s) => s.id === vs.activeSourceId) ?? sources[0] ?? null,
    [sources, vs.activeSourceId],
  );
  const activeSourceRef = useRef<RunVideoSource | null>(activeSource);
  activeSourceRef.current = activeSource;
  const resolvedVideoSrc = useMemo(
    () => (activeSource ? (touchBlobCacheEntry(blobCacheRef.current, activeSource.url) ?? activeSource.url) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- blobVersion invalidates blobCacheRef lookup
    [activeSource, vs.blobVersion],
  );

  const clearPending = useCallback(() => {
    pendingSeekRef.current = null;
    expectedTargetRef.current = null;
  }, []);

  const clearPoster = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return;
    el.removeAttribute("poster");
    patch({ posterCleared: true });
  }, [patch]);

  const disposeBlobs = useCallback(() => {
    sessionRef.current += 1;
    for (const c of blobInflightRef.current.values()) c.abort();
    blobInflightRef.current.clear();
    for (const u of blobCacheRef.current.values()) URL.revokeObjectURL(u);
    blobCacheRef.current.clear();
  }, []);

  const abortNonActiveBlobFetches = useCallback((keepUrl?: string | null) => {
    for (const [url, ctrl] of blobInflightRef.current.entries()) {
      if (url !== keepUrl) {
        ctrl.abort();
        blobInflightRef.current.delete(url);
      }
    }
  }, []);

  useEffect(() => {
    disposeBlobs();
    clearPending();
    userPlayRef.current = false;
    initialPosterSeekRef.current = false;
    setVideoError(null);
    setVs((cur) => ({ ...initPlayerState(null), blobVersion: cur.blobVersion + 1 }));
  }, [card.runId, disposeBlobs, clearPending]);

  useEffect(() => {
    if (!sources.length) {
      if (vs.activeSourceId !== null) patch({ activeSourceId: null });
    } else if (!vs.activeSourceId || !sources.some((s) => s.id === vs.activeSourceId)) {
      patch({ activeSourceId: sources[0].id });
    }
  }, [sources, vs.activeSourceId, patch]);

  useEffect(() => () => disposeBlobs(), [disposeBlobs]);

  const seekElement = useCallback((el: HTMLVideoElement, target: number, nudge: boolean) => {
    clearPoster(el);
    safeSetCurrentTime(el, target);
    if (nudge && el.paused && el.played.length === 0 && !userPlayRef.current) {
      nudgingRef.current = true;
      el.muted = true;
      el.play()
        .then(() => {
          if (!userPlayRef.current) {
            el.pause();
            safeSetCurrentTime(el, target);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          nudgingRef.current = false;
        });
    }
  }, [clearPoster]);

  const upgradeToBlob = useCallback((rawUrl: string) => {
    if (!rawUrl || rawUrl.startsWith("blob:") || blobCacheRef.current.has(rawUrl) || blobInflightRef.current.has(rawUrl)) {
      return;
    }
    const sess = sessionRef.current;
    const ctrl = new AbortController();
    blobInflightRef.current.set(rawUrl, ctrl);
    if (activeSourceRef.current?.url === rawUrl) patch({ isBuffering: true });
    const onFail = () => {
      if (sessionRef.current !== sess || ctrl.signal.aborted || activeSourceRef.current?.url !== rawUrl) return;
      clearPending();
      patch({ isBuffering: false, isSwitchingSource: false });
    };
    fetch(rawUrl, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => {
        if (sessionRef.current !== sess || ctrl.signal.aborted) return;
        if (!blob?.size) return onFail();
        putBlobCacheEntry(blobCacheRef.current, rawUrl, URL.createObjectURL(blob), activeSourceRef.current?.url);
        const active = activeSourceRef.current;
        if (active?.url === rawUrl) {
          const el = videoRef.current;
          const wasPlaying = Boolean(el && !el.paused && !el.ended);
          const cur = pendingSeekRef.current;
          if (cur?.sourceId === active.id) {
            pendingSeekRef.current = { ...cur, resumePlay: Boolean(cur.resumePlay || wasPlaying) };
          } else if (el && (wasPlaying || (Number.isFinite(el.currentTime) && el.currentTime > 0.1))) {
            pendingSeekRef.current = {
              sourceId: active.id,
              sec: Math.max(0, toTimelineSec(el, active)),
              resumePlay: wasPlaying,
            };
          }
          setVs((c) => ({ ...c, blobVersion: c.blobVersion + 1 }));
        }
      })
      .catch(onFail)
      .finally(() => {
        if (blobInflightRef.current.get(rawUrl) === ctrl) blobInflightRef.current.delete(rawUrl);
      });
  }, [clearPending, patch]);

  const switchSource = useCallback((next: RunVideoSource, pending: PendingSeek | null) => {
    abortNonActiveBlobFetches(next.url);
    pendingSeekRef.current = pending;
    expectedTargetRef.current = null;
    userPlayRef.current = Boolean(pending?.resumePlay);
    initialPosterSeekRef.current = false;
    setVideoError(null);
    setVs((cur) => ({
      ...cur,
      activeSourceId: next.id,
      isPlaying: false,
      currentTimeSec: pending?.sec ?? 0,
      durationSec: 0,
      isSwitchingSource: true,
      isBuffering: Boolean(pending) || !touchBlobCacheEntry(blobCacheRef.current, next.url),
      activeRowKey: cur.activeRowKey && seekEntries.some((e) => e.key === cur.activeRowKey && e.sourceId === next.id)
        ? cur.activeRowKey
        : null,
    }));
  }, [abortNonActiveBlobFetches, seekEntries]);

  const selectSource = useCallback((nextId: string) => {
    const next = sources.find((s) => s.id === nextId);
    if (!next || next.id === activeSourceRef.current?.id) return;
    patch({ hasInteracted: true, previewFrameUrl: null });
    switchSource(next, null);
  }, [patch, sources, switchSource]);

  const deferOrUpgradeSeek = useCallback((
    el: HTMLVideoElement, src: RunVideoSource, timelineSec: number,
    videoTarget: number, recordPending: boolean, resumePlay?: boolean,
  ): boolean => {
    const action = decideVideoSeekAction({
      readyState: el.readyState, seekable: el.seekable, videoTarget, sourceUrl: src.url,
      hasCachedBlob: blobCacheRef.current.has(src.url), hasInflightBlob: blobInflightRef.current.has(src.url),
    });
    if (action === "seek_now") return false;
    if (recordPending) {
      pendingSeekRef.current = { sourceId: src.id, sec: timelineSec, resumePlay };
      expectedTargetRef.current = { sourceId: src.id, videoSec: videoTarget };
      patch({ isBuffering: true });
    }
    if (action === "upgrade_to_blob") upgradeToBlob(src.url);
    return true;
  }, [patch, upgradeToBlob]);

  const applyPendingOrInitial = useCallback(() => {
    const el = videoRef.current;
    const src = activeSourceRef.current;
    if (!el || !src) return;
    if (!Number.isFinite(el.duration) || el.duration <= 0.1) {
      if (Number.isFinite(el.duration) && el.duration > 0) patch({ durationSec: el.duration });
      if (el.readyState >= 1) {
        clearPending();
        patch({ isSwitchingSource: false, isBuffering: false });
        if (el.readyState >= 2) clearPoster(el);
        setVideoError(!Number.isFinite(el.duration) || el.duration <= 0 ? chatPick("Invalid video duration; please retry", "回放时长异常，请重试") : null);
      }
      return;
    }
    setVideoError(null);
    patch({ durationSec: el.duration, isSwitchingSource: false });
    if (el.readyState >= 2) clearPoster(el);
    const pending = pendingSeekRef.current;
    if (pending && pending.sourceId !== src.id) {
      pendingSeekRef.current = null;
    } else if (pending) {
      const target = computeScaledVideoSec(pending.sec, getSourceTimelineSec(src), el.duration);
      if (deferOrUpgradeSeek(el, src, pending.sec, target, false, pending.resumePlay)) return;
      const resumePlay = Boolean(pending.resumePlay);
      pendingSeekRef.current = null;
      expectedTargetRef.current = { sourceId: src.id, videoSec: target };
      patch({ isBuffering: true });
      if (resumePlay) {
        userPlayRef.current = true;
        clearPoster(el);
        safeSetCurrentTime(el, target);
        el.muted = true;
        el.play().catch(() => {
          userPlayRef.current = false;
          expectedTargetRef.current = null;
          patch({ isPlaying: false, isBuffering: false });
        });
      } else {
        const atTarget = Math.abs(el.currentTime - target) < 0.05 && el.readyState >= 2;
        seekElement(el, target, !atTarget);
        if (atTarget) {
          expectedTargetRef.current = null;
          patch({ previewFrameUrl: null, isBuffering: false });
        }
      }
      return;
    }
    patch({ isBuffering: false });
    if (el.readyState >= 2 && el.currentTime < 0.04 && !userPlayRef.current) {
      const firstSettledSec = (card.stages ?? [])
        .filter((s) => s.index > 0 && !isStageSuperseded(s) && s.execDone)
        .map((s) => s.ckptTimeSec ?? s.tEndSec ?? s.tStartSec)
        .find((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0.5);
      const maxSeek = Math.max(el.duration - 0.5, 0.08);
      const initialSeekSec = firstSettledSec !== undefined
        ? Math.min(maxSeek, firstSettledSec)
        : Math.min(maxSeek, Math.max(1.5, el.duration * 0.25));
      initialPosterSeekRef.current = safeSetCurrentTime(el, Math.min(Math.max(el.duration - 0.05, 0.08), initialSeekSec));
    }
  }, [card.stages, clearPending, clearPoster, deferOrUpgradeSeek, patch, seekElement]);

  const handleSeek = useCallback((
    rowKey: string | null, stageIdx: number, sec: number | null,
    frameUrl: string | null, explicitSourceId?: string | null,
  ) => {
    const cur = activeSourceRef.current;
    const targetSrc = explicitSourceId
      ? (sources.find((s) => s.id === explicitSourceId) ?? null)
      : stageIdx >= 0 ? resolveVideoTargetForStage(card, stageIdx, undefined, sources) : cur;
    const resolvedFrame = frameUrl ? resolveMediaUrl(frameUrl) : null;
    patch({
      hasInteracted: true,
      ...(rowKey ? { activeRowKey: rowKey } : {}),
      ...(resolvedFrame ? { previewFrameUrl: resolvedFrame } : targetSrc && sec !== null ? { previewFrameUrl: null } : {}),
    });
    if (!targetSrc) {
      if (videoRef.current && frameUrl && !videoRef.current.paused) videoRef.current.pause();
      clearPending();
      patch({ isBuffering: false });
      return;
    }
    const effSec = targetSrc.kind === "retry" && sec !== null && Number.isFinite(sec) ? 0 : sec;
    if (cur && targetSrc.id !== cur.id) {
      const nextPending = effSec !== null && Number.isFinite(effSec) && effSec >= 0 ? { sourceId: targetSrc.id, sec: effSec } : null;
      return switchSource(targetSrc, nextPending);
    }
    const el = videoRef.current;
    clearPoster(el);
    if (effSec === null || !Number.isFinite(effSec) || effSec < 0) {
      if (el && frameUrl && !el.paused) el.pause();
      clearPending();
      patch({ isBuffering: false });
      return;
    }
    const wasPlaying = Boolean(el && !el.paused && !el.ended);
    if (el && el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0) {
      const target = computeScaledVideoSec(effSec, getSourceTimelineSec(targetSrc), el.duration);
      patch({ currentTimeSec: target });
      if (deferOrUpgradeSeek(el, targetSrc, effSec, target, true, wasPlaying)) return;
      pendingSeekRef.current = null;
      if (Math.abs(el.currentTime - target) < 0.05 && el.readyState >= 2) {
        expectedTargetRef.current = null;
        patch({ previewFrameUrl: null, isBuffering: false });
        return;
      }
      expectedTargetRef.current = { sourceId: targetSrc.id, videoSec: target };
      patch({ isBuffering: true });
      return seekElement(el, target, true);
    }
    patch({ currentTimeSec: effSec });
    pendingSeekRef.current = { sourceId: targetSrc.id, sec: effSec, resumePlay: wasPlaying };
    patch({ isBuffering: true });
  }, [card, clearPending, clearPoster, deferOrUpgradeSeek, patch, resolveMediaUrl, seekElement, sources, switchSource]);

  useEffect(() => {
    if (!externalSeek || externalSeek.seq === lastExtSeqRef.current) return;
    lastExtSeqRef.current = externalSeek.seq;
    if (externalSeek.preferredSourceId && externalSeek.timeSec === null && externalSeek.stageIndex == null) {
      return selectSource(externalSeek.preferredSourceId);
    }
    handleSeek(
      findClosestRowKey(seekEntries, externalSeek.timeSec, externalSeek.stageIndex),
      externalSeek.stageIndex ?? -1, externalSeek.timeSec,
      externalSeek.frameURLString ?? null, externalSeek.preferredSourceId ?? null,
    );
  }, [externalSeek, handleSeek, seekEntries, selectSource]);

  const handleSeeked = useCallback(() => {
    initialPosterSeekRef.current = false;
    const el = videoRef.current;
    const src = activeSourceRef.current;
    if (!el || !src || pendingSeekRef.current?.sourceId === src.id) return;
    const exp = expectedTargetRef.current?.sourceId === src.id ? expectedTargetRef.current.videoSec : null;
    const settled = exp === null || Math.abs(el.currentTime - exp) < 0.8 || (!el.seeking && el.readyState >= 2);
    if (settled) expectedTargetRef.current = null;
    patch({
      currentTimeSec: Number.isFinite(el.duration) && el.duration > 0 ? el.currentTime : toTimelineSec(el, src),
      ...(settled ? { isBuffering: false, isSwitchingSource: false } : {}),
      ...(exp === null || Math.abs(el.currentTime - exp) < 0.8 ? { previewFrameUrl: null } : {}),
    });
  }, [patch]);

  const handleTimeUpdate = useCallback(() => {
    const el = videoRef.current;
    const src = activeSourceRef.current;
    if (!el || !src || !Number.isFinite(el.duration) || el.duration <= 0 || expectedTargetRef.current || pendingSeekRef.current) return;
    const curSec = el.currentTime;
    const timelineSec = toTimelineSec(el, src);
    if (el.paused || nudgingRef.current) return patch({ currentTimeSec: curSec });
    const closest = findClosestRowKey(seekEntries, timelineSec, undefined, src.id);
    setVs((cur) => ({
      ...cur,
      currentTimeSec: curSec,
      previewFrameUrl: null,
      activeRowKey: closest && closest !== cur.activeRowKey ? closest : cur.activeRowKey,
    }));
  }, [patch, seekEntries]);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    patch({ hasInteracted: true });
    if (el.paused) {
      userPlayRef.current = true;
      initialPosterSeekRef.current = false;
      pendingSeekRef.current = null;
      clearPoster(el);
      patch({ previewFrameUrl: null });
      el.muted = true;
      el.play().catch(() => {
        userPlayRef.current = false;
      });
    } else {
      userPlayRef.current = false;
      el.pause();
    }
  }, [clearPoster, patch]);

  const handleScrub = useCallback((_timeSec: number, rawRatio: number) => {
    patch({ hasInteracted: true });
    const el = videoRef.current;
    const src = activeSourceRef.current;
    if (!el || !src) return;
    const ratio = Math.max(0, Math.min(1, rawRatio));
    const tl = getSourceTimelineSec(src);
    if (el.readyState < 1 || !Number.isFinite(el.duration) || el.duration <= 0) {
      if (tl > 0) {
        pendingSeekRef.current = { sourceId: src.id, sec: ratio * tl, resumePlay: false };
        patch({ previewFrameUrl: null, currentTimeSec: ratio * tl, isBuffering: true });
      }
      return;
    }
    const vTarget = ratio * el.duration;
    const tTarget = tl > 0 ? ratio * tl : vTarget;
    clearPoster(el);
    patch({ previewFrameUrl: null, currentTimeSec: vTarget });
    if (deferOrUpgradeSeek(el, src, tTarget, vTarget, true, !el.paused && !el.ended)) return;
    pendingSeekRef.current = null;
    expectedTargetRef.current = { sourceId: src.id, videoSec: vTarget };
    patch({ isBuffering: true });
    safeSetCurrentTime(el, vTarget);
  }, [clearPoster, deferOrUpgradeSeek, patch]);

  const handleEnded = useCallback(() => {
    if (nudgingRef.current) return;
    const nextSeg = findNextSegmentSource(sources, activeSourceRef.current);
    if (nextSeg) {
      patch({ previewFrameUrl: null });
      return switchSource(nextSeg, { sourceId: nextSeg.id, sec: 0, resumePlay: true });
    }
    userPlayRef.current = false;
    patch({ isPlaying: false });
  }, [patch, sources, switchSource]);

  const clearCachedCurrent = useCallback(() => {
    const src = activeSourceRef.current;
    const obj = src ? blobCacheRef.current.get(src.url) : undefined;
    if (src && obj) {
      URL.revokeObjectURL(obj);
      blobCacheRef.current.delete(src.url);
    }
    clearPending();
    userPlayRef.current = false;
    initialPosterSeekRef.current = false;
  }, [clearPending]);

  const handleError = useCallback(() => {
    clearCachedCurrent();
    patch({ isBuffering: false, isSwitchingSource: false, isPlaying: false });
    setVideoError(chatPick("Video failed to load; please retry", "视频加载失败，请重试"));
  }, [clearCachedCurrent, patch]);

  const handleRetryVideo = useCallback((e?: MouseEvent<HTMLButtonElement>) => {
    e?.stopPropagation();
    clearCachedCurrent();
    setVideoError(null);
    setVs((cur) => ({
      ...cur, hasInteracted: true, isPlaying: false, isSwitchingSource: false,
      isBuffering: true, blobVersion: cur.blobVersion + 1, retryNonce: cur.retryNonce + 1,
    }));
  }, [clearCachedCurrent]);

  const handlePlay = useCallback(() => {
    if (!nudgingRef.current) patch({ isPlaying: true });
  }, [patch]);

  const handlePlaying = useCallback(() => {
    if (nudgingRef.current) return;
    initialPosterSeekRef.current = false;
    expectedTargetRef.current = null;
    if (!activeSourceRef.current || !blobInflightRef.current.has(activeSourceRef.current.url)) {
      pendingSeekRef.current = null;
    }
    setVideoError(null);
    patch({ isPlaying: true, isBuffering: false, isSwitchingSource: false, previewFrameUrl: null });
  }, [patch]);

  const handlePause = useCallback(() => {
    if (nudgingRef.current) return;
    userPlayRef.current = false;
    patch({ isPlaying: false });
  }, [patch]);

  const handleBuffering = useCallback(() => {
    if (!nudgingRef.current && !initialPosterSeekRef.current) patch({ isBuffering: true });
  }, [patch]);

  const displayDuration = resolveDisplayVideoDurationSec(vs.durationSec, getSourceTimelineSec(activeSource));
  return {
    ...vs, videoRef, activeSource, resolvedVideoSrc, videoError, displayDuration,
    progressPct: displayDuration > 0 ? Math.max(0, Math.min(100, (vs.currentTimeSec / displayDuration) * 100)) : 0,
    selectSource, applyPendingOrInitial, handleSeek, handleSeeked, handleTimeUpdate,
    handleEnded, handleError, handleRetryVideo, togglePlay, handleScrub,
    handlePlay, handlePlaying, handlePause, handleBuffering,
  };
}

export function RunAssertionSummary({
  card, externalSeek, isLatestRun = false,
}: {
  card: SwiftRunCard;
  externalSeek?: ExternalSeekRequest | null;
  isLatestRun?: boolean;
}) {
  useChatLang();
  const transport = useHostTransport();
  const resolveMediaUrl = useCallback((raw: string) => transport.resolveMediaUrl(raw), [transport]);
  const videoSources = useMemo(
    () => resolveRunVideoSources(card).map((s) => ({
      ...s, url: resolveMediaUrl(s.url), posterUrl: s.posterUrl ? resolveMediaUrl(s.posterUrl) : s.posterUrl,
    })),
    [card, resolveMediaUrl],
  );
  const { activeStages, displayRows: baseRows, toolNotes, assertStages } = useMemo(
    () => collectAssertionDisplayRows(card),
    [card],
  );
  const displayRows = useMemo(() => {
    const seen = new Set(baseRows.map((s) => s.index));
    const extras = activeStages.filter((s) => !seen.has(s.index) && resolveStageVerdict(s) === "inconclusive");
    return extras.length ? [...extras, ...baseRows] : baseRows;
  }, [activeStages, baseRows]);
  const seekEntries = useMemo(
    () => buildSeekEntries(card, displayRows, toolNotes, videoSources),
    [card, displayRows, toolNotes, videoSources],
  );
  const targetByStage = useMemo(
    () => new Map(activeStages.map((s) => [s.index, resolveVideoTargetForStage(card, s.index, undefined, videoSources)])),
    [activeStages, card, videoSources],
  );
  const reviewByStage = useMemo(
    () => new Map((card.strongReview?.items ?? []).map((it) => [it.stageIndex, it])),
    [card.strongReview],
  );
  const abortedBeforeFirst =
    activeStages.length > 0 && activeStages.every((s) => resolveStageVerdict(s) === "unexecuted");
  const counts = useMemo(
    () => summarizeRunAssertionCounts(displayRows, assertStages, card.inconclusiveCount),
    [displayRows, assertStages, card.inconclusiveCount],
  );
  const canSeek = videoSources.length > 0;
  const p = useRunVideoPlayer(card, videoSources, seekEntries, resolveMediaUrl, externalSeek);
  const { activeRowKey, handleSeek, isPlaying, hasInteracted, applyPendingOrInitial, handleEnded, handleRetryVideo } = p;

  const { attentionEntries, passedEntries, archivedEntries } = useMemo(
    () => buildAssertionEntries({ displayRows, reviewByStage, targetByStage, activeRowKey, canSeek, onSeek: handleSeek, card }),
    [displayRows, reviewByStage, targetByStage, activeRowKey, canSeek, handleSeek, card],
  );

  const fallbackStagePoster = useMemo(() => {
    const settled = [...activeStages].reverse().find((s) => s.execDone && s.frameURLString?.trim());
    return settled?.frameURLString ? resolveMediaUrl(settled.frameURLString.trim()) : undefined;
  }, [activeStages, resolveMediaUrl]);
  const coverUrlRaw = (card as { coverUrl?: string | null }).coverUrl?.trim();
  const activePoster = p.activeSource?.kind === "primary" && !p.posterCleared && !p.previewFrameUrl
    ? (p.activeSource.posterUrl ?? (coverUrlRaw ? resolveMediaUrl(coverUrlRaw) : undefined) ?? fallbackStagePoster)
    : undefined;

  return (
    <div className={`run-summary-grid ${p.resolvedVideoSrc ? "has-video" : "no-video"} grid gap-3.5 items-start`}>
      {p.resolvedVideoSrc && (
        <div className="run-video-column flex flex-col gap-1.5 w-[162px] min-w-0">
          <RunVideoSourceSwitcher sources={videoSources} activeSourceId={p.activeSource?.id ?? null} onSelect={p.selectSource} />
          <div
            className="run-video-wrap"
            onClick={p.togglePlay}
            role="group"
            aria-label={p.activeSource ? chatPick(`Replay video: ${p.activeSource.label}`, `运行回放视频：${p.activeSource.label}`) : chatPick("Replay video", "运行回放视频")}
          >
            <video
              key={p.retryNonce} ref={p.videoRef} muted playsInline
              className={cx("run-video-player w-full h-full block object-contain bg-[#0d1117]", p.isSwitchingSource && "is-switching")}
              preload={isLatestRun || isPlaying || hasInteracted ? "auto" : "metadata"}
              poster={activePoster} src={p.resolvedVideoSrc}
              onLoadedMetadata={applyPendingOrInitial} onDurationChange={applyPendingOrInitial}
              onLoadedData={applyPendingOrInitial} onCanPlay={applyPendingOrInitial}
              onSeeking={p.handleBuffering} onSeeked={p.handleSeeked} onWaiting={p.handleBuffering}
              onError={p.handleError} onPlay={p.handlePlay} onPlaying={p.handlePlaying}
              onPause={p.handlePause} onEnded={handleEnded} onTimeUpdate={p.handleTimeUpdate}
            />
            {p.previewFrameUrl && (
              <img
                className="absolute inset-0 w-full h-full object-contain bg-[#0d1117] pointer-events-none"
                src={p.previewFrameUrl} alt={chatPick("Selected keyframe preview", "选中关键帧预览")} draggable={false}
              />
            )}
            {p.isBuffering && (
              <div className="absolute inset-0 flex items-center justify-center bg-[#0d1117]/30 pointer-events-none" aria-hidden="true">
                <span className="run-video-spinner" />
              </div>
            )}
            {p.videoError && !p.isBuffering && (
              <div
                className={
                  "run-video-error-overlay absolute inset-0 flex flex-col items-center justify-center " +
                  "gap-1.5 p-3 bg-[#0d1117]/72 text-white text-[11px] text-center z-[2]"
                }
                role="alert"
                onClick={(e) => e.stopPropagation()}
              >
                <span>{p.videoError}</span>
                <button
                  type="button"
                  className="run-video-retry-btn px-2.5 py-[3px] rounded-full border border-white/28 bg-white/14 text-white text-[11px] cursor-pointer"
                  onClick={handleRetryVideo}
                >
                  {chatPick("Retry", "重试")}
                </button>
              </div>
            )}
            <RunVideoControlsBar
              isPlaying={isPlaying}
              currentTimeSec={p.currentTimeSec}
              displayDuration={p.displayDuration}
              onScrub={p.handleScrub}
              onTogglePlay={p.togglePlay}
            />
          </div>
        </div>
      )}
      <RunAssertionListPanel
        card={card} displayRows={displayRows} assertStages={assertStages} toolNotes={toolNotes}
        targetByStage={targetByStage} counts={counts} abortedBeforeFirst={abortedBeforeFirst}
        attentionEntries={attentionEntries} passedEntries={passedEntries} archivedEntries={archivedEntries}
        activeRowKey={activeRowKey} canSeek={canSeek} onSeek={handleSeek}
      />
    </div>
  );
}
