import type { MediaCanvasContextLike, MediaCanvasLike, MediaCanvasSizingMode, MediaScreenshotMimeType } from "./media-worker-protocol.ts";

export interface MediaDisplaySurface {
  setCanvas(canvas: MediaCanvasLike | null): void;
  ensureContext(): void;
  getCanvas(): MediaCanvasLike | null;
  getContext(): MediaCanvasContextLike | null;
  hasOffscreenContext(): boolean;
  syncSize(frameW: number, frameH: number): { dw: number; dh: number } | null;
  applyViewportSize(
    cssWidth: number | undefined,
    cssHeight: number | undefined,
    dpr: number | undefined,
    backing: MediaCanvasLike | null,
    onRedrawCachedFrame: (w: number, h: number) => void,
  ): void;
  cacheLastFrame(src: VideoFrame | ImageBitmap, w: number, h: number): void;
  clearOnSameSizeResize(targetW: number, targetH: number): void;
  captureScreenshot(
    tier: string,
    backing: MediaCanvasLike | null,
    mimeType: MediaScreenshotMimeType,
  ): Promise<Blob>;
  dispose(): void;
}

export function createMediaDisplaySurface(
  canvasSizingMode: MediaCanvasSizingMode,
  createCanvas: (width: number, height: number) => MediaCanvasLike | null,
): MediaDisplaySurface {
  let viewportCssWidth = 0;
  let viewportCssHeight = 0;
  let viewportDpr = 1;
  let displayCanvas: MediaCanvasLike | null = null;
  let displayCtx: MediaCanvasContextLike | null = null;
  let lastFrameCanvas: MediaCanvasLike | null = null;
  let lastFrameCtx: MediaCanvasContextLike | null = null;

  const syncSize = (frameW: number, frameH: number): { dw: number; dh: number } | null => {
    if (!displayCanvas) return null;
    const hasViewport = viewportCssWidth > 0 && viewportCssHeight > 0 && viewportDpr > 0;
    let targetW: number;
    let targetH: number;
    if (canvasSizingMode === "viewport") {
      if (!hasViewport) return null;
      targetW = Math.max(1, Math.round(viewportCssWidth * viewportDpr));
      targetH = Math.max(1, Math.round(viewportCssHeight * viewportDpr));
    } else {
      if (frameW <= 0 || frameH <= 0) return null;
      targetW = Math.max(1, Math.round(frameW));
      targetH = Math.max(1, Math.round(frameH));
    }
    if (displayCanvas.width !== targetW || displayCanvas.height !== targetH) {
      displayCanvas.width = targetW;
      displayCanvas.height = targetH;
      displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
    }
    return { dw: targetW, dh: targetH };
  };

  return {
    setCanvas(canvas) {
      displayCanvas = canvas;
      displayCtx = null;
    },
    ensureContext() {
      if (displayCanvas && !displayCtx) {
        displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
      }
    },
    getCanvas: () => displayCanvas,
    getContext: () => displayCtx,
    hasOffscreenContext: () => Boolean(displayCanvas && displayCtx),
    syncSize,
    applyViewportSize(cssWidth, cssHeight, dpr, backing, onRedrawCachedFrame) {
      if (
        typeof cssWidth !== "number" || !Number.isFinite(cssWidth) || cssWidth <= 0 ||
        typeof cssHeight !== "number" || !Number.isFinite(cssHeight) || cssHeight <= 0 ||
        typeof dpr !== "number" || !Number.isFinite(dpr) || dpr <= 0
      ) {
        return;
      }
      viewportCssWidth = cssWidth;
      viewportCssHeight = cssHeight;
      viewportDpr = dpr;
      if (!displayCanvas || canvasSizingMode !== "viewport") return;
      const targetW = Math.max(1, Math.round(cssWidth * dpr));
      const targetH = Math.max(1, Math.round(cssHeight * dpr));
      if (displayCanvas.width === targetW && displayCanvas.height === targetH) return;
      displayCanvas.width = targetW;
      displayCanvas.height = targetH;
      displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
      if (backing) {
        displayCtx?.drawImage(backing, 0, 0, targetW, targetH);
        return;
      }
      if (lastFrameCanvas) {
        displayCtx?.drawImage(lastFrameCanvas, 0, 0, targetW, targetH);
        onRedrawCachedFrame(lastFrameCanvas.width, lastFrameCanvas.height);
      }
    },
    cacheLastFrame(src, w, h) {
      if (w <= 0 || h <= 0) return;
      if (!lastFrameCanvas || lastFrameCanvas.width !== w || lastFrameCanvas.height !== h) {
        lastFrameCanvas = createCanvas(w, h);
        if (lastFrameCanvas) {
          lastFrameCanvas.width = w;
          lastFrameCanvas.height = h;
          lastFrameCtx = lastFrameCanvas.getContext("2d", { alpha: false });
        }
      }
      if (lastFrameCanvas && lastFrameCtx) lastFrameCtx.drawImage(src, 0, 0, w, h);
    },
    clearOnSameSizeResize(targetW, targetH) {
      const sameSize = displayCanvas?.width === targetW && displayCanvas?.height === targetH;
      syncSize(targetW, targetH);
      if (sameSize && displayCanvas && displayCtx) {
        displayCtx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
      }
    },
    async captureScreenshot(tier, backing, mimeType) {
      const target =
        tier === "dirty-rect" && backing && typeof backing.convertToBlob === "function"
          ? backing
          : displayCanvas && typeof displayCanvas.convertToBlob === "function"
            ? displayCanvas
            : backing;
      if (!target || typeof target.convertToBlob !== "function") {
        throw new Error("Canvas unavailable");
      }
      const blobOpts = mimeType === "image/png" ? { type: mimeType } : { type: mimeType, quality: 0.9 };
      return target.convertToBlob(blobOpts);
    },
    dispose() {
      viewportCssWidth = 0;
      viewportCssHeight = 0;
      viewportDpr = 1;
      displayCanvas = null;
      displayCtx = null;
      lastFrameCanvas = null;
      lastFrameCtx = null;
    },
  };
}
