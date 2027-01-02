import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { cx } from "../lib/ui";
import {
  clampTimeSec, computeProgressPct, isInteractiveSpaceTarget, isSpaceKeyEvent,
  ratioFromPointer, resolveScrubKeyTarget,
} from "./videoScrubberMath";

export {
  clampTimeSec, computeProgressPct, isInteractiveSpaceTarget, isSpaceKeyEvent,
  ratioFromPointer, resolveScrubKeyTarget,
} from "./videoScrubberMath";

export interface VideoScrubberProps {
  readonly currentTimeSec: number;
  readonly durationSec: number;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly onScrub: (timeSec: number, ratio: number) => void;
  readonly onScrubStart?: () => void;
  readonly onScrubEnd?: (timeSec: number, ratio: number) => void;
  readonly onTogglePlay?: () => void;
}

export function VideoScrubber({
  currentTimeSec,
  durationSec,
  ariaLabel = "Playback progress",
  disabled = false,
  className,
  onScrub,
  onScrubStart,
  onScrubEnd,
  onTogglePlay,
}: VideoScrubberProps) {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const isDisabled = disabled || safeDuration <= 0;
  const activePointerIdRef = useRef<number | null>(null);
  const lastDragRef = useRef<{ timeSec: number; ratio: number } | null>(null);
  const [dragTimeSec, setDragTimeSec] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    if (isDisabled && activePointerIdRef.current !== null) {
      activePointerIdRef.current = null;
      lastDragRef.current = null;
      setIsDragging(false);
      setDragTimeSec(null);
    }
  }, [isDisabled]);

  useEffect(() => () => {
    activePointerIdRef.current = null;
    lastDragRef.current = null;
  }, []);

  const readPointerPosition = useCallback((el: HTMLDivElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    const ratio = ratioFromPointer(clientX, rect.left, rect.width);
    return { ratio, timeSec: clampTimeSec(ratio * safeDuration, safeDuration) };
  }, [safeDuration]);

  const finishDrag = useCallback((el: HTMLDivElement, pointerId: number) => {
    if (activePointerIdRef.current !== pointerId) return;
    activePointerIdRef.current = null;
    try {
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
    } catch {
      // Ignore browsers that already released capture on cancel.
    }
    const last = lastDragRef.current;
    lastDragRef.current = null;
    setIsDragging(false);
    setDragTimeSec(null);
    if (last) onScrubEnd?.(last.timeSec, last.ratio);
  }, [onScrubEnd]);

  const handlePointerDown = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (isDisabled || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID.
    }
    const pos = readPointerPosition(e.currentTarget, e.clientX);
    activePointerIdRef.current = e.pointerId;
    lastDragRef.current = pos;
    setIsDragging(true);
    setDragTimeSec(pos.timeSec);
    onScrubStart?.();
    onScrub(pos.timeSec, pos.ratio);
  }, [isDisabled, onScrub, onScrubStart, readPointerPosition]);

  const handlePointerMove = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId || isDisabled) return;
    e.stopPropagation();
    const pos = readPointerPosition(e.currentTarget, e.clientX);
    lastDragRef.current = pos;
    setDragTimeSec(pos.timeSec);
    onScrub(pos.timeSec, pos.ratio);
  }, [isDisabled, onScrub, readPointerPosition]);

  const handlePointerEnd = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    finishDrag(e.currentTarget, e.pointerId);
  }, [finishDrag]);

  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (isSpaceKeyEvent(e)) {
      if (isInteractiveSpaceTarget(e.target)) return;
      if (onTogglePlay) {
        e.preventDefault();
        e.stopPropagation();
        onTogglePlay();
      }
      return;
    }
    if (isDisabled) return;
    const target = resolveScrubKeyTarget({
      key: e.key,
      shiftKey: e.shiftKey,
      currentTimeSec: dragTimeSec ?? currentTimeSec,
      durationSec: safeDuration,
    });
    if (target === null) return;
    e.preventDefault();
    e.stopPropagation();
    const ratio = safeDuration > 0 ? target / safeDuration : 0;
    onScrub(target, ratio);
    onScrubEnd?.(target, ratio);
  }, [currentTimeSec, dragTimeSec, isDisabled, onScrub, onScrubEnd, onTogglePlay, safeDuration]);

  const effectiveTime = clampTimeSec(dragTimeSec ?? currentTimeSec, safeDuration);
  const progressPct = computeProgressPct(effectiveTime, safeDuration);

  return (
    <div
      className={cx("wb-video-scrubber", isDragging && "is-dragging", isDisabled && "is-disabled", className)}
      role="slider"
      tabIndex={isDisabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={Math.round(safeDuration)}
      aria-valuenow={Math.round(effectiveTime)}
      aria-disabled={isDisabled || undefined}
      data-dragging={isDragging ? "true" : undefined}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onLostPointerCapture={handlePointerEnd}
      onKeyDown={handleKeyDown}
    >
      <div className="wb-video-scrubber-track" aria-hidden="true">
        <div className="wb-video-scrubber-fill" style={{ transform: `scaleX(${progressPct / 100})` }} />
      </div>
      <div className="wb-video-scrubber-thumb" style={{ left: `${progressPct}%` }} aria-hidden="true" />
    </div>
  );
}
