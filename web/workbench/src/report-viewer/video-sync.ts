import {
  $, DURATION, L, M, STAGES, VIDEO_SOURCES, activeDurationMs, activeVideoSource,
  effectiveStageView, fmtTime, hooks, pct, safe, setHtml, setText, stageByIdx, state,
} from "./store.ts";

const MAX_BLOB_BYTES = 96 * 1024 * 1024;
const MAX_BLOB_CACHE_ENTRIES = 2;
const canUpgrade = (u: string) =>
  !!u && !u.startsWith("blob:") && !u.startsWith("data:")
  && (window.location?.protocol === "http:" || window.location?.protocol === "https:");

export const videoEl = ($<HTMLVideoElement>("run-video") || document.createElement("video")) as HTMLVideoElement;
let currentRawUrl = activeVideoSource()?.url || M.video_url || "";
if (M.has_video && currentRawUrl && videoEl.getAttribute("src") !== currentRawUrl) videoEl.src = currentRawUrl;
Object.assign(videoEl, { preload: "metadata", playsInline: true, muted: true, controls: false });
videoEl.parentElement?.removeChild(videoEl);

let [syncLockUntil, syncRafId, isScrubbing, pendingPlayAfterLoad] = [0, 0, false, false];
let pendingSeekMs: number | null = null;
const blobUrlByRaw = new Map<string, string>();
const blobInFlight = new Map<string, Promise<string | null>>();
const seekProbed = new Set<string>();

export const setScrubbing = (v: boolean): void => {
  isScrubbing = v;
};

const currentTimelineMs = (): { cur: number; total: number } => {
  const src = activeVideoSource();
  const isSeg = Boolean(src?.is_segment && M.segments?.length);
  return {
    cur: isSeg ? (src?.timeline_offset_ms || 0) + state.currentMs : state.currentMs,
    total: isSeg ? DURATION : activeDurationMs(),
  };
};

export function playheadPct(): number {
  const src = activeVideoSource();
  if (src?.is_segment) return pct((src.timeline_offset_ms || 0) + state.currentMs);
  if (state.activeVideoSourceId && state.activeVideoSourceId !== "primary") {
    const st = stageByIdx.get(state.stageIndex);
    if (st) {
      const frac = Math.max(0, Math.min(1, state.currentMs / Math.max(1, activeDurationMs())));
      return pct((st.video_start_ms || 0) + frac * Math.max(0, (st.video_end_ms || 0) - (st.video_start_ms || 0)));
    }
  }
  return pct(state.currentMs);
}

const syncSliderAria = (curMs: number, totalMs: number): void => {
  const track = $("trackHit");
  if (!track) return;
  const maxSec = Math.max(1, Math.round(totalMs / 1000));
  const curSec = Math.max(0, Math.min(maxSec, Math.round(curMs / 1000)));
  track.setAttribute("role", "slider");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(maxSec));
  track.setAttribute("aria-valuenow", String(curSec));
  track.setAttribute("aria-valuetext", `${fmtTime(curMs)} / ${fmtTime(totalMs)}`);
  track.setAttribute("aria-label", L("Timeline scrubber", "回放进度条"));
};

export function updatePlayheadUI(moveBar = true): void {
  const ph = moveBar ? $("playhead") : null;
  if (ph) ph.style.left = `${playheadPct()}%`;
  const { cur, total } = currentTimelineMs();
  setHtml("timeReadout", `${fmtTime(cur)} <span>/ ${fmtTime(total)}</span>`);
  syncSliderAria(cur, total);
}

function isVideoSeekableTo(v: HTMLVideoElement, targetSec: number): boolean {
  if (!v || v.readyState < 1 || !Number.isFinite(v.duration) || v.duration <= 0 || !v.seekable?.length) return false;
  const c = Math.max(0, Math.min(Math.max(0, v.duration - 0.1), targetSec || 0));
  for (let i = 0; i < v.seekable.length; i++) {
    if (c >= v.seekable.start(i) - 0.05 && c <= v.seekable.end(i) + 0.25 && (v.seekable.end(i) > 0.5 || v.duration <= 0.6)) return true;
  }
  return false;
}

const syncFrame = () => {
  if (isScrubbing || pendingSeekMs != null || performance.now() < syncLockUntil || state.canvasMode !== "video") return;
  if (!Number.isFinite(videoEl.currentTime)) return;
  state.currentMs = videoEl.currentTime * 1000;
  updatePlayheadUI();
  hooks.updateLiveVideoHud();
};

const commitSeek = (tSec: number, lockMs: number): void => {
  pendingSeekMs = null;
  syncLockUntil = performance.now() + lockMs;
  safe(() => {
    videoEl.currentTime = tSec;
  });
  updatePlayheadUI();
  hooks.updateLiveVideoHud();
};

const clampSec = (ms: number, durMs = activeDurationMs()): number => {
  const durSec = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : durMs / 1000;
  return Math.max(0, Math.min(Math.max(0, durSec - 0.04), (ms || 0) / 1000));
};

function applyPendingSeek(): boolean {
  if (!M.has_video || videoEl.readyState < 1 || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return false;
  const tMs = pendingSeekMs ?? state.currentMs;
  if (!(tMs > 0) && pendingSeekMs == null) return false;
  const tSec = clampSec(tMs);
  if (!isVideoSeekableTo(videoEl, tSec)) return false;
  commitSeek(tSec, 260);
  return true;
}

async function upgradeVideoToBlob(rawUrl: string): Promise<string | null> {
  if (!canUpgrade(rawUrl)) return null;
  if (blobUrlByRaw.has(rawUrl)) {
    const hit = blobUrlByRaw.get(rawUrl)!;
    blobUrlByRaw.delete(rawUrl);
    blobUrlByRaw.set(rawUrl, hit);
    return hit;
  }
  if (blobInFlight.has(rawUrl)) return blobInFlight.get(rawUrl)!;
  const task = (async () => {
    try {
      const resp = await fetch(rawUrl, { credentials: "same-origin" });
      if (!resp.ok || Number(resp.headers.get("content-length") || 0) > MAX_BLOB_BYTES) return null;
      const blob = await resp.blob();
      if (!blob?.size || blob.size > MAX_BLOB_BYTES) return null;
      const url = URL.createObjectURL(blob);
      blobUrlByRaw.set(rawUrl, url);
      while (blobUrlByRaw.size > MAX_BLOB_CACHE_ENTRIES) {
        const oldestKey = blobUrlByRaw.keys().next().value;
        if (oldestKey === undefined || oldestKey === rawUrl) break;
        const oldestUrl = blobUrlByRaw.get(oldestKey);
        blobUrlByRaw.delete(oldestKey);
        if (oldestUrl) safe(() => URL.revokeObjectURL(oldestUrl));
      }
      if (currentRawUrl === rawUrl && videoEl.src !== url) {
        pendingSeekMs = pendingSeekMs ?? state.currentMs;
        pendingPlayAfterLoad = !videoEl.paused || state.playing;
        syncLockUntil = performance.now() + 500;
        safe(() => videoEl.pause());
        state.videoError = null;
        videoEl.src = url;
        videoEl.load();
      }
      return url;
    } catch {
      return null;
    } finally {
      blobInFlight.delete(rawUrl);
    }
  })();
  blobInFlight.set(rawUrl, task);
  const out = await task;
  if (!out && currentRawUrl === rawUrl) {
    seekProbed.add(rawUrl);
    pendingSeekMs = null;
    pendingPlayAfterLoad = false;
  }
  return out;
}

async function probeVideoSeekability(rawUrl: string): Promise<void> {
  if (!M.has_video || !canUpgrade(rawUrl) || seekProbed.has(rawUrl) || blobUrlByRaw.has(rawUrl) || blobInFlight.has(rawUrl)) return;
  seekProbed.add(rawUrl);
  try {
    const head = await fetch(rawUrl, { method: "HEAD", credentials: "same-origin" });
    const ar = (head.headers.get("accept-ranges") || "").toLowerCase();
    const hasLen = Number(head.headers.get("content-length") || 0) > 0;
    if (head.ok && hasLen && ar.includes("bytes")) return;
    if (head.ok && hasLen && !ar) {
      const r = await fetch(rawUrl, { headers: { Range: "bytes=0-1" }, credentials: "same-origin" });
      if (r.status === 206) return;
    }
  } catch {}
  await upgradeVideoToBlob(rawUrl);
}

export function seekVideoMs(ms: number, immediateDrag = false): void {
  const dur = activeDurationMs();
  state.currentMs = Math.max(0, Math.min(dur, ms || 0));
  if (M.has_video && !state.videoError) {
    const tSec = clampSec(state.currentMs, dur);
    if (immediateDrag && videoEl.readyState >= 1 && Number.isFinite(videoEl.duration)) {
      commitSeek(tSec, 120);
      return;
    }
    if (isVideoSeekableTo(videoEl, tSec)) {
      commitSeek(tSec, 320);
      return;
    }
    if (canUpgrade(currentRawUrl) && !blobUrlByRaw.has(currentRawUrl) && (!seekProbed.has(currentRawUrl) || blobInFlight.has(currentRawUrl))) {
      pendingSeekMs = state.currentMs;
      void upgradeVideoToBlob(currentRawUrl);
    } else if (videoEl.readyState >= 1 && Number.isFinite(videoEl.duration)) {
      commitSeek(tSec, 320);
      return;
    } else {
      pendingSeekMs = null;
    }
  }
  syncLockUntil = performance.now() + 320;
  updatePlayheadUI();
  hooks.updateLiveVideoHud();
}

export function retryVideo(): void {
  if (!M.has_video || !currentRawUrl) return;
  state.videoError = null;
  seekProbed.delete(currentRawUrl);
  pendingSeekMs = state.currentMs;
  videoEl.src = blobUrlByRaw.get(currentRawUrl) || currentRawUrl;
  videoEl.load();
  void probeVideoSeekability(currentRawUrl);
  hooks.onVideoError();
}

export function ensureVideoSource(sourceId: string | undefined, targetSeekMs: number | null = null): void {
  if (!VIDEO_SOURCES.length || !sourceId) return;
  const desired = VIDEO_SOURCES.find((v) => v.id === sourceId);
  if (!desired) return;
  if (state.activeVideoSourceId === desired.id) {
    if (targetSeekMs != null) seekVideoMs(targetSeekMs);
    return;
  }
  const wasPlaying = state.playing;
  safe(() => videoEl.pause());
  state.videoError = null;
  state.activeVideoSourceId = desired.id;
  currentRawUrl = desired.url;
  pendingPlayAfterLoad = wasPlaying;
  pendingSeekMs = targetSeekMs != null ? (state.currentMs = Math.max(0, Math.min(activeDurationMs(), targetSeekMs))) : null;
  videoEl.src = blobUrlByRaw.get(desired.url) || desired.url;
  videoEl.load();
  void probeVideoSeekability(desired.url);
}

export function pickVideoSource(srcId: string | undefined, fullSync = true): void {
  const picked = VIDEO_SOURCES.find((vs) => vs.id === srcId);
  if (!picked) return;
  if (picked.stage_indices?.length) {
    state.stageIndex = Number(picked.stage_indices[0]);
    const targetRound = picked.id === "primary" || picked.is_segment ? "initial" : "review";
    for (const rawIdx of picked.stage_indices) {
      const st = stageByIdx.get(Number(rawIdx));
      if (st?.rounds) state.stageRoundByIdx[st.index] = targetRound;
    }
    const pv = effectiveStageView(stageByIdx.get(state.stageIndex));
    if (pv.assertions.length && !pv.assertions.some((a) => a.id === state.activeAssertionId)) state.activeAssertionId = pv.assertions[0].id;
    if (pv.actions.length && !pv.actions.some((a) => a.id === state.activeActionId)) state.activeActionId = pv.actions[0].id;
  }
  ensureVideoSource(picked.id, 0);
  if (fullSync) hooks.syncAll();
  else {
    hooks.syncChrome();
    updatePlayheadUI();
  }
}

const mapMediaErrorCode = (code?: number): string => {
  if (code === 1) return "aborted";
  if (code === 2) return "network";
  if (code === 3) return "decode";
  if (code === 4) return "unsupported";
  return "generic";
};

export function bindScrubber(): void {
  const track = $("trackHit");
  if (!track) return;
  let activePointerId: number | null = null;

  const scrubTimelineMs = (timelineMs: number, updateSide: boolean, immediateDrag: boolean, visualRatio?: number) => {
    const clampedMs = Math.max(0, Math.min(DURATION, timelineMs));
    const ratio = visualRatio ?? Math.max(0, Math.min(1, clampedMs / DURATION));
    const cur = activeVideoSource();
    const isRetry = !!(cur && (cur.is_retry || (cur.id !== "primary" && !cur.is_segment)));
    let [videoMs, targetSourceId] = [clampedMs, "primary"];
    if (isRetry && cur) {
      const st = stageByIdx.get(state.stageIndex) || (cur.stage_indices?.length ? stageByIdx.get(Number(cur.stage_indices[0])) : null);
      const span = st ? Math.max(0, (st.video_end_ms || 0) - (st.video_start_ms || 0)) : 0;
      videoMs = (span > 0 && st ? Math.max(0, Math.min(1, (clampedMs - (st.video_start_ms || 0)) / span)) : ratio) * activeDurationMs();
      targetSourceId = cur.id;
    } else {
      const segs = VIDEO_SOURCES.filter((v) => v?.is_segment);
      if (segs.length) {
        const hit = segs.find((vs) => clampedMs >= (vs.timeline_offset_ms || 0) && clampedMs <= (vs.timeline_offset_ms || 0) + (vs.duration_ms || 0)) || segs[segs.length - 1];
        videoMs = Math.max(0, Math.min(hit.duration_ms || DURATION, clampedMs - (hit.timeline_offset_ms || 0)));
        targetSourceId = hit.id;
      }
    }
    const prev = state.canvasMode;
    state.canvasMode = "video";
    if (prev !== "video") hooks.enterVideoMode();
    if (targetSourceId && targetSourceId !== state.activeVideoSourceId) {
      ensureVideoSource(targetSourceId, videoMs);
      hooks.renderContextBar();
    } else {
      seekVideoMs(videoMs, immediateDrag);
    }
    // Pin playhead 1:1 to pointer ratio during drag with zero snap lag.
    const ph = $("playhead");
    if (ph && immediateDrag) ph.style.left = `${ratio * 100}%`;
    if (updateSide) {
      const hs = !isRetry ? STAGES.find((s) => clampedMs >= s.video_start_ms && clampedMs <= s.video_end_ms) : null;
      if (hs && hs.index !== state.stageIndex) {
        state.stageIndex = hs.index;
        hooks.syncChrome();
      } else if (prev === "video") {
        hooks.renderContextBar();
      }
    }
    hooks.updateLiveVideoHud();
  };

  const ratioForClientX = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  const finishDrag = (e: PointerEvent) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    setScrubbing(false);
    track.classList.remove("is-scrubbing");
    safe(() => {
      if (track.hasPointerCapture?.(e.pointerId)) track.releasePointerCapture(e.pointerId);
    });
    const ratio = ratioForClientX(e.clientX);
    scrubTimelineMs(ratio * DURATION, true, false, ratio);
  };

  track.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    activePointerId = e.pointerId;
    setScrubbing(true);
    track.classList.add("is-scrubbing");
    safe(() => track.setPointerCapture?.(e.pointerId));
    const ratio = ratioForClientX(e.clientX);
    scrubTimelineMs(ratio * DURATION, false, true, ratio);
  });
  track.addEventListener("pointermove", (e) => {
    if (activePointerId !== e.pointerId) return;
    const ratio = ratioForClientX(e.clientX);
    scrubTimelineMs(ratio * DURATION, false, true, ratio);
  });
  track.addEventListener("pointerup", finishDrag);
  track.addEventListener("pointercancel", finishDrag);

  track.addEventListener("keydown", (e) => {
    const stepMs = e.shiftKey ? 5000 : 1000;
    const { cur, total } = currentTimelineMs();
    let targetMs: number | null = null;
    if (e.key === "ArrowLeft") targetMs = cur - stepMs;
    else if (e.key === "ArrowRight") targetMs = cur + stepMs;
    else if (e.key === "Home") targetMs = 0;
    else if (e.key === "End") targetMs = total;
    if (targetMs === null) return;
    e.preventDefault();
    e.stopPropagation();
    const src = activeVideoSource();
    const isRetry = !!(src && (src.is_retry || (src.id !== "primary" && !src.is_segment)));
    if (isRetry) {
      const clamped = Math.max(0, Math.min(total, targetMs));
      if (state.canvasMode !== "video") {
        state.canvasMode = "video";
        hooks.enterVideoMode();
      }
      seekVideoMs(clamped, false);
    } else {
      scrubTimelineMs(Math.max(0, Math.min(DURATION, targetMs)), true, false);
    }
  });
}

export function bindVideoEvents(): void {
  const setPlaying = (playing: boolean) => {
    state.playing = playing;
    setText("playBtn", playing ? "❚❚" : "▶");
    const playBtn = $("playBtn");
    if (playBtn) {
      const lbl = playing ? L("Pause (Space)", "暂停（空格）") : L("Play (Space)", "播放（空格）");
      playBtn.setAttribute("aria-label", lbl);
      playBtn.title = lbl;
    }
    if (syncRafId) cancelAnimationFrame(syncRafId);
    syncRafId = 0;
    const step = () => {
      if (!state.playing) return;
      syncFrame();
      syncRafId = requestAnimationFrame(step);
    };
    if (playing) syncRafId = requestAnimationFrame(step);
  };
  window.addEventListener("beforeunload", () => {
    for (const u of blobUrlByRaw.values()) safe(() => URL.revokeObjectURL(u));
  });
  videoEl.addEventListener("loadedmetadata", () => {
    if (state.videoError) {
      state.videoError = null;
      hooks.onVideoError();
    }
    videoEl.playbackRate = state.speed || 1;
    const mid = Math.max(0.5, (videoEl.duration || 0) * 0.5);
    if (!applyPendingSeek() && currentRawUrl && !blobUrlByRaw.has(currentRawUrl) && !seekProbed.has(currentRawUrl) && !isVideoSeekableTo(videoEl, mid)) {
      void upgradeVideoToBlob(currentRawUrl);
    }
    if (pendingPlayAfterLoad) {
      pendingPlayAfterLoad = false;
      if (state.canvasMode === "video") videoEl.play().catch(() => {});
    }
    updatePlayheadUI(false);
    hooks.updateLiveVideoHud();
  });
  for (const ev of ["canplay", "progress"]) {
    videoEl.addEventListener(ev, () => {
      if (state.videoError && ev === "canplay") {
        state.videoError = null;
        hooks.onVideoError();
      }
      if (pendingSeekMs != null) applyPendingSeek();
    });
  }
  videoEl.addEventListener("error", () => {
    if (!M.has_video || !videoEl.getAttribute("src")) return;
    pendingPlayAfterLoad = false;
    pendingSeekMs = null;
    setPlaying(false);
    state.videoError = mapMediaErrorCode(videoEl.error?.code);
    hooks.onVideoError();
  });
  videoEl.addEventListener("timeupdate", syncFrame);
  videoEl.addEventListener("play", () => setPlaying(true));
  videoEl.addEventListener("pause", () => setPlaying(false));
  videoEl.addEventListener("ended", () => {
    const cur = activeVideoSource();
    if (state.canvasMode === "video" && cur?.is_segment) {
      const segs = VIDEO_SOURCES.filter((v) => v?.is_segment);
      const next = segs[segs.findIndex((v) => v.id === cur.id) + 1];
      if (next) {
        if (next.stage_indices?.length) state.stageIndex = Number(next.stage_indices[0]);
        state.playing = true;
        ensureVideoSource(next.id, 0);
        pendingPlayAfterLoad = true;
        hooks.syncChrome();
        return;
      }
    }
    setPlaying(false);
  });
}

export const probeInitialVideo = (): void => {
  if (M.has_video && currentRawUrl) void probeVideoSeekability(currentRawUrl);
};
