import PQueue from "p-queue";
import type sharp from "sharp";
import type { OverlayOptions } from "sharp";

const MAX_PENDING_TILES = 600;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const COMPOSITE_BATCH_SIZE = 128;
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
  | { type: "screenshot"; requestId: number; quality?: number }
  | { type: "dispose" };

export type WorkerResponse =
  | { type: "screenshot"; requestId: number; ok: true; width: number; height: number; data: Uint8Array }
  | { type: "encoded-png"; requestId: number; ok: true; data: Uint8Array }
  | { type: "error"; requestId: number; error: string };

export interface ScreenshotCompositor {
  resize(width: number, height: number): void;
  pushTile(tile: WorkerTile, isRefresh?: boolean, isBatchEnd?: boolean): void;
  encodePng(width: number, height: number, payload: EncodePngPayload): Promise<Buffer>;
  screenshot(quality?: number): Promise<{ width: number; height: number; data: Buffer }>;
  dispose(): void;
}

function fillRgbaBuffer(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const count = width * height;
  const buf = Buffer.allocUnsafe(count * 4);
  const packed = IS_LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  new Uint32Array(buf.buffer, buf.byteOffset, count).fill(packed);
  return buf;
}

function estimateTileBytes(tile: WorkerTile): number {
  if (tile.kind === "jpeg" || tile.kind === "png" || tile.kind === "raw-rgba") {
    return tile.data.byteLength;
  }
  return 16;
}

function clipRawRgba(data: Uint8Array, srcW: number, copyW: number, copyH: number): Buffer {
  const rowBytes = copyW * 4;
  const srcStride = srcW * 4;
  const out = Buffer.allocUnsafe(copyH * rowBytes);
  for (let row = 0; row < copyH; row++) {
    Buffer.from(data.buffer, data.byteOffset + row * srcStride, rowBytes).copy(out, row * rowBytes);
  }
  return out;
}

/**
 * Lazy bounded TileLog + `sharp.composite` framebuffer compositor shared by
 * `screenshot-worker.ts` and optional in-process `sharpImpl` mode.
 */
export function createScreenshotCompositor(sharpFn: SharpFn): ScreenshotCompositor {
  let canvas: Buffer | null = null;
  let canvasW = 0;
  let canvasH = 0;
  let pendingTiles: WorkerTile[] = [];
  let pendingBytes = 0;
  let activeRefreshTiles: WorkerTile[] | null = null;
  let activeRefreshBytes = 0;
  let refreshCanvasStarted = false;
  let logOverflowed = false;
  let hasFrameAfterResize = false;
  let epoch = 0;
  let flushError: Error | null = null;
  const flushQueue = new PQueue({ concurrency: 1 });

  const copyCanvasRect = (srcX: number, srcY: number, dstX: number, dstY: number, w: number, h: number): void => {
    if (!canvas || canvasW <= 0 || canvasH <= 0) return;
    const copyW = Math.min(w, canvasW - srcX, canvasW - dstX);
    const copyH = Math.min(h, canvasH - srcY, canvasH - dstY);
    if (copyW <= 0 || copyH <= 0 || srcX < 0 || srcY < 0 || dstX < 0 || dstY < 0) return;
    const stride = canvasW * 4;
    const rowBytes = copyW * 4;
    const temp = Buffer.allocUnsafe(copyH * rowBytes);
    for (let row = 0; row < copyH; row++) {
      const sOff = (srcY + row) * stride + srcX * 4;
      canvas.copy(temp, row * rowBytes, sOff, sOff + rowBytes);
    }
    for (let row = 0; row < copyH; row++) {
      const dOff = (dstY + row) * stride + dstX * 4;
      temp.copy(canvas, dOff, row * rowBytes, (row + 1) * rowBytes);
    }
  };

  const applyCompositeBatch = async (batch: OverlayOptions[], runEpoch: number): Promise<void> => {
    if (batch.length === 0 || !canvas || runEpoch !== epoch) return;
    const next = await sharpFn(canvas, { raw: { width: canvasW, height: canvasH, channels: 4 } })
      .composite(batch)
      .ensureAlpha()
      .raw()
      .toBuffer();
    if (runEpoch === epoch) canvas = next;
  };

  const toOverlayOption = async (
    tile: Exclude<WorkerTile, { kind: "copy-rect" }>,
  ): Promise<OverlayOptions | null> => {
    if (tile.x < 0 || tile.y < 0 || tile.x >= canvasW || tile.y >= canvasH) return null;
    const copyW = Math.min(tile.w, canvasW - tile.x);
    const copyH = Math.min(tile.h, canvasH - tile.y);
    if (copyW <= 0 || copyH <= 0) return null;

    if (tile.kind === "fill") {
      return {
        input: fillRgbaBuffer(copyW, copyH, tile.r, tile.g, tile.b),
        raw: { width: copyW, height: copyH, channels: 4 },
        left: tile.x,
        top: tile.y,
      };
    }
    if (tile.kind === "raw-rgba") {
      const input =
        copyW === tile.w && copyH === tile.h
          ? Buffer.from(tile.data.buffer, tile.data.byteOffset, tile.data.byteLength)
          : clipRawRgba(tile.data, tile.w, copyW, copyH);
      return {
        input,
        raw: { width: copyW, height: copyH, channels: 4 },
        left: tile.x,
        top: tile.y,
      };
    }
    // Tight JPEG / PNG: pass encoded bytes directly to libvips composite unless overhanging canvas edge.
    if (copyW === tile.w && copyH === tile.h) {
      return {
        input: Buffer.from(tile.data.buffer, tile.data.byteOffset, tile.data.byteLength),
        left: tile.x,
        top: tile.y,
      };
    }
    const { data, info } = await sharpFn(tile.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const fitW = Math.min(info.width, canvasW - tile.x);
    const fitH = Math.min(info.height, canvasH - tile.y);
    if (fitW <= 0 || fitH <= 0) return null;
    return {
      input: fitW === info.width && fitH === info.height ? data : clipRawRgba(data, info.width, fitW, fitH),
      raw: { width: fitW, height: fitH, channels: 4 },
      left: tile.x,
      top: tile.y,
    };
  };

  const applyTileList = async (toApply: WorkerTile[], runEpoch: number): Promise<void> => {
    if (runEpoch !== epoch || canvasW <= 0 || canvasH <= 0 || toApply.length === 0) return;
    if (!canvas) canvas = fillRgbaBuffer(canvasW, canvasH, 0, 0, 0, 255);
    let batch: OverlayOptions[] = [];
    for (const tile of toApply) {
      if (runEpoch !== epoch) return;
      if (tile.kind === "copy-rect") {
        if (batch.length > 0) {
          await applyCompositeBatch(batch, runEpoch);
          batch = [];
          if (runEpoch !== epoch) return;
        }
        copyCanvasRect(tile.srcX, tile.srcY, tile.x, tile.y, tile.w, tile.h);
        continue;
      }
      const overlay = await toOverlayOption(tile);
      if (runEpoch !== epoch) return;
      if (overlay) batch.push(overlay);
      if (batch.length >= COMPOSITE_BATCH_SIZE) {
        await applyCompositeBatch(batch, runEpoch);
        batch = [];
      }
    }
    if (batch.length > 0) await applyCompositeBatch(batch, runEpoch);
  };

  const scheduleChunkFlush = (tiles: WorkerTile[], resetCanvasFirst = false): void => {
    if (tiles.length === 0) return;
    const runEpoch = epoch;
    void flushQueue
      .add(async () => {
        if (runEpoch !== epoch) return;
        if (resetCanvasFirst) canvas = null;
        await applyTileList(tiles, runEpoch);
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

  return {
    resize(width: number, height: number): void {
      cancelFlushes();
      canvasW = width;
      canvasH = height;
      canvas = null;
      resetLog();
      logOverflowed = false;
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
            logOverflowed = false;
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
            logOverflowed = false;
            hasFrameAfterResize = true;
            scheduleChunkFlush(tail, false);
          } else {
            cancelFlushes();
            pendingTiles = activeRefreshTiles;
            pendingBytes = activeRefreshBytes;
            activeRefreshTiles = null;
            activeRefreshBytes = 0;
            canvas = null;
            logOverflowed = false;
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

      if (logOverflowed) return;
      pendingTiles.push(tile);
      pendingBytes += size;
      hasFrameAfterResize = true;

      // Flush accumulated dirty-rect tiles in bounded batches instead of tripping permanent overflow.
      if (pendingTiles.length >= MAX_PENDING_TILES || pendingBytes >= MAX_PENDING_BYTES) {
        const chunk = pendingTiles;
        pendingTiles = [];
        pendingBytes = 0;
        scheduleChunkFlush(chunk, false);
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

    async screenshot(quality = 82): Promise<{ width: number; height: number; data: Buffer }> {
      if (canvasW <= 0 || canvasH <= 0) {
        throw new Error("Framebuffer not initialized yet");
      }
      if (logOverflowed || !hasFrameAfterResize) {
        throw new Error("TILE_LOG_OVERFLOW");
      }
      if (pendingTiles.length > 0) {
        const tail = pendingTiles;
        pendingTiles = [];
        pendingBytes = 0;
        scheduleChunkFlush(tail, false);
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
      const data = await sharpFn(canvas, {
        raw: { width: canvasW, height: canvasH, channels: 4 },
      })
        .removeAlpha()
        .jpeg({ quality })
        .toBuffer();
      return { width: canvasW, height: canvasH, data };
    },

    dispose(): void {
      cancelFlushes();
      canvas = null;
      canvasW = 0;
      canvasH = 0;
      resetLog();
      logOverflowed = false;
      hasFrameAfterResize = false;
    },
  };
}
