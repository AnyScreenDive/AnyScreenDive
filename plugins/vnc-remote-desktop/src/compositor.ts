import PQueue from "p-queue";
import type sharp from "sharp";

const MAX_PENDING_TILES = 600;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export type SharpFn = typeof sharp;

export type WorkerTile =
  | { kind: "jpeg" | "png"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "raw-rgba"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "fill"; x: number; y: number; w: number; h: number; r: number; g: number; b: number }
  | { kind: "copy-rect"; x: number; y: number; w: number; h: number; srcX: number; srcY: number };

export type EncodePngPayload =
  | { kind: "fill"; r: number; g: number; b: number }
  | { kind: "raw-rgba"; data: Uint8Array };

export type WorkerRequest =
  | { type: "resize"; width: number; height: number }
  | { type: "tile"; tile: WorkerTile; isRefresh?: boolean; isBatchEnd?: boolean }
  | {
      type: "encode-png";
      requestId: number;
      width: number;
      height: number;
      payload: EncodePngPayload;
    }
  | { type: "screenshot"; requestId: number; quality?: number; maxEdge?: number }
  | { type: "dispose" };

export type WorkerResponse =
  | { type: "screenshot"; requestId: number; ok: true; width: number; height: number; data: Uint8Array }
  | { type: "encoded-png"; requestId: number; ok: true; data: Uint8Array }
  | { type: "error"; requestId: number; error: string };

export interface ScreenshotCompositor {
  resize(width: number, height: number): void;
  pushTile(tile: WorkerTile, isRefresh?: boolean, isBatchEnd?: boolean): void;
  encodePng(width: number, height: number, payload: EncodePngPayload): Promise<Buffer>;
  screenshot(quality?: number, maxEdge?: number): Promise<{ width: number; height: number; data: Buffer }>;
  dispose(): void;
}

function packRgba(r: number, g: number, b: number, a = 255): number {
  return IS_LITTLE_ENDIAN
    ? (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)) >>> 0
    : (((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | (a & 0xff)) >>> 0;
}

const BLACK_OPAQUE = packRgba(0, 0, 0, 255);

function fillRgbaBuffer(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const count = width * height;
  const ab = new ArrayBuffer(count * 4);
  new Uint32Array(ab).fill(packRgba(r, g, b, a));
  return Buffer.from(ab);
}

function estimateTileBytes(tile: WorkerTile): number {
  if (tile.kind === "jpeg" || tile.kind === "png" || tile.kind === "raw-rgba") {
    return tile.data.byteLength;
  }
  return 16;
}

/**
 * Lazy bounded TileLog + in-place RGBA framebuffer compositor shared by
 * `screenshot-worker.ts` and optional in-process `sharpImpl` mode.
 *
 * `fill`, `raw-rgba`, and `copy-rect` write directly into the persistent canvas
 * buffer with zero full-frame copies; `sharp` is invoked only to decode
 * compressed `jpeg`/`png` tiles or encode the final JPEG screenshot.
 */
export function createScreenshotCompositor(sharpFn: SharpFn): ScreenshotCompositor {
  let canvas: Buffer | null = null;
  let canvasU32: Uint32Array | null = null;
  let canvasW = 0;
  let canvasH = 0;
  let pendingTiles: WorkerTile[] = [];
  let pendingBytes = 0;
  let activeRefreshTiles: WorkerTile[] | null = null;
  let activeRefreshBytes = 0;
  let refreshCanvasStarted = false;
  let hasFrameAfterResize = false;
  let epoch = 0;
  let flushError: Error | null = null;
  const flushQueue = new PQueue({ concurrency: 1 });

  const ensureCanvas = (clearToBlack = false): void => {
    const pixelCount = canvasW * canvasH;
    if (!canvas || !canvasU32 || canvasU32.length !== pixelCount) {
      const ab = new ArrayBuffer(pixelCount * 4);
      canvas = Buffer.from(ab);
      canvasU32 = new Uint32Array(ab);
      canvasU32.fill(BLACK_OPAQUE);
    } else if (clearToBlack) {
      canvasU32.fill(BLACK_OPAQUE);
    }
  };

  const fillCanvasRect = (x: number, y: number, w: number, h: number, r: number, g: number, b: number): void => {
    if (!canvasU32 || x >= canvasW || y >= canvasH) return;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(canvasW, x + w);
    const y1 = Math.min(canvasH, y + h);
    if (x1 <= x0 || y1 <= y0) return;
    const packed = packRgba(r, g, b, 255);
    if (x0 === 0 && x1 === canvasW) {
      canvasU32.fill(packed, y0 * canvasW, y1 * canvasW);
      return;
    }
    const span = x1 - x0;
    for (let row = y0; row < y1; row++) {
      const start = row * canvasW + x0;
      canvasU32.fill(packed, start, start + span);
    }
  };

  const blitRgbaRect = (
    src: Uint8Array,
    srcW: number,
    srcH: number,
    dstX: number,
    dstY: number,
    rectW: number,
    rectH: number,
  ): void => {
    if (!canvas || dstX >= canvasW || dstY >= canvasH || srcW <= 0 || srcH <= 0) return;
    const clipLeft = dstX < 0 ? -dstX : 0;
    const clipTop = dstY < 0 ? -dstY : 0;
    const x0 = dstX + clipLeft;
    const y0 = dstY + clipTop;
    const fitW = Math.min(Math.min(rectW, srcW) - clipLeft, canvasW - x0);
    const fitH = Math.min(Math.min(rectH, srcH) - clipTop, canvasH - y0);
    if (fitW <= 0 || fitH <= 0) return;
    const srcStride = srcW * 4;
    const dstStride = canvasW * 4;
    const rowBytes = fitW * 4;
    const srcBuf = Buffer.from(src.buffer, src.byteOffset, src.byteLength);
    if (fitW === srcW && fitW === canvasW && clipLeft === 0 && x0 === 0) {
      const sOff = clipTop * srcStride;
      const totalBytes = fitH * rowBytes;
      if (sOff + totalBytes <= srcBuf.byteLength) {
        srcBuf.copy(canvas, y0 * dstStride, sOff, sOff + totalBytes);
        return;
      }
    }
    for (let row = 0; row < fitH; row++) {
      const sOff = (clipTop + row) * srcStride + clipLeft * 4;
      if (sOff + rowBytes > srcBuf.byteLength) break;
      srcBuf.copy(canvas, (y0 + row) * dstStride + x0 * 4, sOff, sOff + rowBytes);
    }
  };

  const copyCanvasRect = (srcX: number, srcY: number, dstX: number, dstY: number, w: number, h: number): void => {
    if (!canvas || canvasW <= 0 || canvasH <= 0) return;
    if (srcX < 0 || srcY < 0 || dstX < 0 || dstY < 0) return;
    const copyW = Math.min(w, canvasW - srcX, canvasW - dstX);
    const copyH = Math.min(h, canvasH - srcY, canvasH - dstY);
    if (copyW <= 0 || copyH <= 0 || (srcX === dstX && srcY === dstY)) return;
    const stride = canvasW * 4;
    const rowBytes = copyW * 4;
    // Direction-aware row memmove: Buffer.copy uses memmove internally so same-row overlaps are safe.
    if (dstY > srcY) {
      for (let row = copyH - 1; row >= 0; row--) {
        const sOff = (srcY + row) * stride + srcX * 4;
        const dOff = (dstY + row) * stride + dstX * 4;
        canvas.copy(canvas, dOff, sOff, sOff + rowBytes);
      }
    } else {
      for (let row = 0; row < copyH; row++) {
        const sOff = (srcY + row) * stride + srcX * 4;
        const dOff = (dstY + row) * stride + dstX * 4;
        canvas.copy(canvas, dOff, sOff, sOff + rowBytes);
      }
    }
  };

  const applyTileList = async (toApply: WorkerTile[], runEpoch: number, resetCanvasFirst = false): Promise<void> => {
    if (runEpoch !== epoch || canvasW <= 0 || canvasH <= 0 || toApply.length === 0) return;
    ensureCanvas(resetCanvasFirst);
    for (const tile of toApply) {
      if (runEpoch !== epoch) return;
      if (tile.kind === "fill") {
        fillCanvasRect(tile.x, tile.y, tile.w, tile.h, tile.r, tile.g, tile.b);
        continue;
      }
      if (tile.kind === "raw-rgba") {
        blitRgbaRect(tile.data, tile.w, tile.h, tile.x, tile.y, tile.w, tile.h);
        continue;
      }
      if (tile.kind === "copy-rect") {
        copyCanvasRect(tile.srcX, tile.srcY, tile.x, tile.y, tile.w, tile.h);
        continue;
      }
      if (tile.x >= canvasW || tile.y >= canvasH || tile.x + tile.w <= 0 || tile.y + tile.h <= 0) {
        continue;
      }
      const { data, info } = await sharpFn(tile.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (runEpoch !== epoch) return;
      blitRgbaRect(data, info.width, info.height, tile.x, tile.y, tile.w, tile.h);
    }
  };

  const scheduleChunkFlush = (tiles: WorkerTile[], resetCanvasFirst = false): void => {
    if (tiles.length === 0) return;
    const runEpoch = epoch;
    void flushQueue
      .add(async () => {
        if (runEpoch !== epoch) return;
        await applyTileList(tiles, runEpoch, resetCanvasFirst);
      })
      .catch((err) => {
        if (runEpoch === epoch) flushError = err instanceof Error ? err : new Error(String(err));
      });
  };

  const resetLog = (): void => {
    pendingTiles = [];
    pendingBytes = 0;
    activeRefreshTiles = null;
    activeRefreshBytes = 0;
    refreshCanvasStarted = false;
  };

  const cancelFlushes = (): void => {
    epoch += 1;
    flushQueue.clear();
    flushError = null;
  };

  let pendingResetCanvas = false;

  return {
    resize(width: number, height: number): void {
      cancelFlushes();
      canvasW = width;
      canvasH = height;
      canvas = null;
      canvasU32 = null;
      pendingResetCanvas = false;
      resetLog();
      hasFrameAfterResize = false;
    },

    pushTile(tile: WorkerTile, isRefresh?: boolean, isBatchEnd?: boolean): void {
      if (canvasW <= 0 || canvasH <= 0) return;
      const size = estimateTileBytes(tile);

      // Track full REFRESH batches so completed refreshes discard stale prior tiles without decoding them.
      if (isRefresh && tile.kind !== "copy-rect") {
        if (activeRefreshTiles === null) {
          activeRefreshTiles = [];
          activeRefreshBytes = 0;
          refreshCanvasStarted = false;
        }
        if (
          activeRefreshTiles.length >= MAX_PENDING_TILES ||
          (activeRefreshTiles.length > 0 && activeRefreshBytes + size > MAX_PENDING_BYTES)
        ) {
          const chunk = activeRefreshTiles;
          activeRefreshTiles = [];
          activeRefreshBytes = 0;
          if (!refreshCanvasStarted) {
            refreshCanvasStarted = true;
            cancelFlushes();
            pendingTiles = [];
            pendingBytes = 0;
            pendingResetCanvas = false;
            hasFrameAfterResize = true;
            scheduleChunkFlush(chunk, true);
          } else {
            scheduleChunkFlush(chunk, false);
          }
        }
        activeRefreshTiles.push(tile);
        activeRefreshBytes += size;
        if (isBatchEnd) {
          if (refreshCanvasStarted) {
            const tail = activeRefreshTiles;
            activeRefreshTiles = null;
            activeRefreshBytes = 0;
            refreshCanvasStarted = false;
            hasFrameAfterResize = true;
            scheduleChunkFlush(tail, false);
          } else {
            cancelFlushes();
            pendingTiles = activeRefreshTiles;
            pendingBytes = activeRefreshBytes;
            activeRefreshTiles = null;
            activeRefreshBytes = 0;
            pendingResetCanvas = true;
            hasFrameAfterResize = true;
          }
        }
        return;
      }
      if (activeRefreshTiles !== null) {
        if (refreshCanvasStarted && activeRefreshTiles.length > 0) {
          scheduleChunkFlush(activeRefreshTiles, false);
        }
        activeRefreshTiles = null;
        activeRefreshBytes = 0;
        refreshCanvasStarted = false;
      }

      pendingTiles.push(tile);
      pendingBytes += size;
      hasFrameAfterResize = true;

      // Flush accumulated dirty-rect tiles in bounded batches instead of tripping permanent overflow.
      if (pendingTiles.length >= MAX_PENDING_TILES || pendingBytes >= MAX_PENDING_BYTES) {
        const chunk = pendingTiles;
        const resetFirst = pendingResetCanvas;
        pendingTiles = [];
        pendingBytes = 0;
        pendingResetCanvas = false;
        scheduleChunkFlush(chunk, resetFirst);
      }
    },

    async encodePng(width: number, height: number, payload: EncodePngPayload): Promise<Buffer> {
      const input =
        payload.kind === "fill"
          ? fillRgbaBuffer(width, height, payload.r, payload.g, payload.b)
          : payload.data;
      return sharpFn(input, {
        raw: { width, height, channels: 4 },
      })
        .png({ compressionLevel: 1 })
        .toBuffer();
    },

    async screenshot(quality = 82, maxEdge?: number): Promise<{ width: number; height: number; data: Buffer }> {
      if (canvasW <= 0 || canvasH <= 0) {
        throw new Error("Framebuffer not initialized yet");
      }
      if (!hasFrameAfterResize) {
        throw new Error("TILE_LOG_OVERFLOW");
      }
      if (pendingTiles.length > 0) {
        const tail = pendingTiles;
        const resetFirst = pendingResetCanvas;
        pendingTiles = [];
        pendingBytes = 0;
        pendingResetCanvas = false;
        scheduleChunkFlush(tail, resetFirst);
      }
      await flushQueue.onIdle();
      if (flushError) {
        const err = flushError;
        flushError = null;
        throw err;
      }
      if (!canvas) {
        throw new Error("Framebuffer canvas unavailable");
      }
      let pipeline = sharpFn(canvas, {
        raw: { width: canvasW, height: canvasH, channels: 4 },
      }).removeAlpha();
      if (maxEdge !== undefined && maxEdge > 0 && Math.max(canvasW, canvasH) > maxEdge) {
        pipeline = pipeline.resize({
          width: maxEdge,
          height: maxEdge,
          fit: "inside",
          withoutEnlargement: true,
          kernel: "linear",
        });
      }
      const { data, info } = await pipeline.jpeg({ quality }).toBuffer({ resolveWithObject: true });
      return { width: info.width, height: info.height, data };
    },

    dispose(): void {
      cancelFlushes();
      canvas = null;
      canvasU32 = null;
      canvasW = 0;
      canvasH = 0;
      pendingResetCanvas = false;
      resetLog();
      hasFrameAfterResize = false;
    },
  };
}
