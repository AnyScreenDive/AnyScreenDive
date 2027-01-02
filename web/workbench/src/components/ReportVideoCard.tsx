import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import { Film, Loader2, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  VideoScrubber,
  isInteractiveSpaceTarget,
  isSpaceKeyEvent,
} from "../chat/components/VideoScrubber.tsx";
import { formatCompactTime } from "../chat/lib/videoSourceResolver.ts";

export function ReportVideoCard({
  videoUrl,
  isRunning,
}: {
  readonly videoUrl: string;
  readonly isRunning: boolean;
}) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const wasPlayingBeforeScrubRef = useRef(false);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el || failed) return;
    if (el.paused || el.ended) {
      el.play().catch(() => setIsPlaying(false));
    } else {
      el.pause();
    }
  }, [failed]);

  const toggleMute = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    const next = !el.muted;
    el.muted = next;
    setIsMuted(next);
  }, []);

  const handleScrub = useCallback((timeSec: number) => {
    const el = videoRef.current;
    setCurrentTimeSec(timeSec);
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
    try {
      el.currentTime = timeSec;
    } catch {
      // Ignore seek calls issued before metadata is seekable.
    }
  }, []);

  const handleScrubStart = useCallback(() => {
    const el = videoRef.current;
    wasPlayingBeforeScrubRef.current = Boolean(el && !el.paused && !el.ended);
  }, []);

  const handleScrubEnd = useCallback((timeSec: number) => {
    const el = videoRef.current;
    setCurrentTimeSec(timeSec);
    if (el && wasPlayingBeforeScrubRef.current && el.paused) {
      el.play().catch(() => setIsPlaying(false));
    }
    wasPlayingBeforeScrubRef.current = false;
  }, []);

  const handleContainerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (!isSpaceKeyEvent(e)) return;
      if (isInteractiveSpaceTarget(e.target) || isRunning || failed) return;
      e.preventDefault();
      togglePlay();
    },
    [failed, isRunning, togglePlay],
  );

  return (
    <div className="wb-card p-3 shrink-0" onKeyDown={handleContainerKeyDown}>
      <div className="text-[11.5px] font-medium text-wb-muted mb-2 flex items-center gap-1.5">
        <Film size={13} />
        <span>{t("reports.recording", "Recording")}</span>
      </div>
      {isRunning ? (
        <div className="w-full min-h-[200px] rounded-xl bg-wb-subtle border-[0.5px] border-wb-sep flex flex-col items-center justify-center gap-2 p-6 text-center">
          <Loader2 size={18} className="text-wb-accent-text wb-spin" />
          <div className="text-[13px] font-medium text-wb-text">
            {t("reports.recordingInProgress", "Recording in progress…")}
          </div>
          <div className="text-[11.5px] text-wb-muted">
            {t(
              "reports.recordingInProgressHint",
              "The video file will be playable once the run finishes.",
            )}
          </div>
        </div>
      ) : failed ? (
        <div
          role="alert"
          className="w-full min-h-[200px] rounded-xl bg-wb-subtle border-[0.5px] border-wb-sep flex flex-col items-center justify-center gap-2 p-6 text-center"
        >
          <Film size={18} className="text-wb-faint" />
          <div className="text-[12.5px] text-wb-muted">
            {t("reports.videoError", "Recording unavailable or failed to load")}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="rounded-xl overflow-hidden bg-black">
            <video
              ref={videoRef}
              src={videoUrl}
              preload="metadata"
              playsInline
              onClick={togglePlay}
              onLoadedMetadata={(e) => {
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) setDurationSec(dur);
              }}
              onDurationChange={(e) => {
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) setDurationSec(dur);
              }}
              onTimeUpdate={(e) => setCurrentTimeSec(e.currentTarget.currentTime)}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
              onError={() => {
                setIsPlaying(false);
                setFailed(true);
              }}
              className="w-full h-auto max-h-[360px] object-contain block cursor-pointer"
            />
          </div>
          <div className="flex items-center gap-2 px-1">
            <button
              type="button"
              className="wb-pill-btn is-compact is-icon-only"
              onClick={togglePlay}
              aria-label={isPlaying ? t("common.pause", "Pause") : t("common.play", "Play")}
            >
              {isPlaying ? <Pause size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
            </button>
            <VideoScrubber
              currentTimeSec={currentTimeSec}
              durationSec={durationSec}
              ariaLabel={t("reports.scrubTimeline", "Playback progress")}
              onScrub={handleScrub}
              onScrubStart={handleScrubStart}
              onScrubEnd={handleScrubEnd}
              onTogglePlay={togglePlay}
              className="flex-1 min-w-0 is-light"
            />
            <span className="text-[11px] text-wb-muted wb-tabular whitespace-nowrap shrink-0">
              {formatCompactTime(currentTimeSec)}
              {durationSec > 0 ? ` / ${formatCompactTime(durationSec)}` : ""}
            </span>
            <button
              type="button"
              className="wb-pill-btn is-compact is-icon-only"
              onClick={toggleMute}
              aria-label={isMuted ? t("reports.unmute", "Unmute") : t("reports.mute", "Mute")}
            >
              {isMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
