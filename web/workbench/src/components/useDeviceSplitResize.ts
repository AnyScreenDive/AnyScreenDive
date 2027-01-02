import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

export const MIN_SPLIT_RATIO = 0.26;
export const MAX_SPLIT_RATIO = 0.78;
export const WIDE_CANVAS_THRESHOLD = 0.72;

export function clampSplitRatio(value: number): number {
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, value));
}

export function useDeviceSplitResize(defaultSplitRatio: number) {
  const [browserSplitRatio, setBrowserSplitRatio] = useState(defaultSplitRatio);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const userDraggedSplitRef = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    if (!userDraggedSplitRef.current) {
      setBrowserSplitRatio(defaultSplitRatio);
    }
  }, [defaultSplitRatio]);

  const startSplitDrag = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      userDraggedSplitRef.current = true;
      dragCleanupRef.current?.();
      const startX = e.clientX;
      const startVal = browserSplitRatio;
      const totalW = containerRef.current?.getBoundingClientRect().width || 1200;
      const el = e.currentTarget;
      const pid = e.pointerId;
      setIsDraggingSplit(true);
      try {
        el.setPointerCapture(pid);
      } catch {
        /* ignore unsupported capture */
      }
      const onMove = (ev: PointerEvent) => {
        setBrowserSplitRatio(clampSplitRatio(startVal + (ev.clientX - startX) / totalW));
      };
      const cleanup = () => {
        setIsDraggingSplit(false);
        window.removeEventListener("pointermove", onMove);
        for (const evt of ["pointerup", "pointercancel", "blur"] as const) {
          window.removeEventListener(evt, cleanup);
        }
        try {
          if (el.hasPointerCapture(pid)) el.releasePointerCapture(pid);
        } catch {
          /* ignore */
        }
        if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      };
      dragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      for (const evt of ["pointerup", "pointercancel", "blur"] as const) {
        window.addEventListener(evt, cleanup);
      }
    },
    [browserSplitRatio],
  );

  const handleDividerKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.06 : 0.02;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      userDraggedSplitRef.current = true;
      setBrowserSplitRatio((r) => clampSplitRatio(Number((r - step).toFixed(3))));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      userDraggedSplitRef.current = true;
      setBrowserSplitRatio((r) => clampSplitRatio(Number((r + step).toFixed(3))));
    }
  }, []);

  const toggleWideCanvas = useCallback(() => {
    userDraggedSplitRef.current = true;
    setBrowserSplitRatio((r) => (r >= WIDE_CANVAS_THRESHOLD ? 0.6 : MAX_SPLIT_RATIO));
  }, []);

  return {
    containerRef,
    browserSplitRatio,
    isDraggingSplit,
    isWideCanvas: browserSplitRatio >= WIDE_CANVAS_THRESHOLD,
    startSplitDrag,
    handleDividerKeyDown,
    toggleWideCanvas,
  };
}
