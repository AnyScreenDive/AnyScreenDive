import { useLayoutEffect, useState, type RefObject } from "react";
import type { DeviceInputEvent } from "../lib/input-codec.ts";
import type { MediaDecoderTier } from "../workers/media-worker.ts";

export type ViewportFrameVariant = "auto" | "bare" | "phone" | "display";

export interface LiveViewportHandle {
  sendControl(event: DeviceInputEvent): void;
  reconnect(): void;
  captureScreenshot(): Promise<Blob | null>;
}

export const NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Enter",
  "Escape",
  "Backspace",
  "Tab",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
]);

export function tierLabel(tier: MediaDecoderTier, t: (key: string, fallback: string) => string): string {
  switch (tier) {
    case "webcodecs-hw":
      return t("viewport.tierHw", "H.264 HW");
    case "webcodecs-sw":
      return t("viewport.tierSw", "H.264 SW");
    case "dirty-rect":
      return t("viewport.tierDirtyRect", "DirtyRect");
    case "jpeg":
      return t("viewport.tierJpeg", "JPEG");
  }
}

/** Computes snug fitted pixel dimensions preserving the stream's real aspect ratio with zero black filler. */
export function useFittedFrameBox(
  containerRef: RefObject<HTMLElement | null>,
  aspectWidth: number,
  aspectHeight: number,
  insetX = 0,
  insetY = 0,
): { width: number; height: number } | null {
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const ratio = Math.max(0.25, Math.min(4.0, (aspectWidth || 16) / Math.max(1, aspectHeight || 9)));

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => {
      const availW = Math.max(120, el.clientWidth - insetX);
      const availH = Math.max(120, el.clientHeight - insetY);
      let width = availW;
      let height = width / ratio;
      if (height > availH) {
        height = availH;
        width = height * ratio;
      }
      const next = { width: Math.max(120, Math.floor(width)), height: Math.max(120, Math.floor(height)) };
      setBox((prev) =>
        prev && Math.abs(prev.width - next.width) <= 1 && Math.abs(prev.height - next.height) <= 1
          ? prev
          : next,
      );
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, ratio, insetX, insetY]);

  return box;
}
