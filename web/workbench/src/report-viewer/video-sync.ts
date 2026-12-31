import {
  $, DURATION, M, VIDEO_SOURCES, activeDurationMs, activeVideoSource, effectiveStageView,
  fmtTime, hooks, pct, safe, setHtml, setText, stageByIdx, state,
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

export function updatePlayheadUI(moveBar = true): void {
  const ph = moveBar ? $("playhead") : null;
  if (ph) ph.style.left = `${playheadPct()}%`;
  const src = activeVideoSource();
  const isSeg = src?.is_segment && M.segments?.length;
  const cur = isSeg ? (src.timeline_offset_ms || 0) + state.currentMs : state.currentMs;
  setHtml("timeReadout", `${fmtTime(cur)} <span>/ ${fmtTime(isSeg ? DURATION : activeDurationMs())}</span>`);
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

export function seekVideoMs(ms: number): void {
  const dur = activeDurationMs();
  state.currentMs = Math.max(0, Math.min(dur, ms || 0));
  if (M.has_video) {
    const tSec = clampSec(state.currentMs, dur);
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

export function bindVideoEvents(): void {
  const setPlaying = (playing: boolean) => {
    state.playing = playing;
    setText("playBtn", playing ? "❚❚" : "▶");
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
      if (pendingSeekMs != null) applyPendingSeek();
    });
  }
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
