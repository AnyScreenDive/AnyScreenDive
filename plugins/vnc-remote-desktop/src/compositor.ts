import type sharp from "sharp";
import type { OverlayOptions } from "sharp";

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
  let logOverflowed = false;
  let hasFrameAfterResize = false;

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

  const applyCompositeBatch = async (batch: OverlayOptions[]): Promise<void> => {
    if (batch.length === 0 || !canvas) return;
    canvas = await sharpFn(canvas, { raw: { width: canvasW, height: canvasH, channels: 4 } })
      .composite(batch)
      .ensureAlpha()
      .raw()
      .toBuffer();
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

  const flushPendingTiles = async (): Promise<void> => {
    if (canvasW <= 0 || canvasH <= 0) return;
    if (!canvas) {
      canvas = fillRgbaBuffer(canvasW, canvasH, 0, 0, 0, 255);
    }
    if (pendingTiles.length === 0) return;

    const toApply = pendingTiles;
    pendingTiles = [];
    pendingBytes = 0;

    let batch: OverlayOptions[] = [];
    for (const tile of toApply) {
      if (tile.kind === "copy-rect") {
        if (batch.length > 0) {
          await applyCompositeBatch(batch);
          batch = [];
        }
        copyCanvasRect(tile.srcX, tile.srcY, tile.x, tile.y, tile.w, tile.h);
        continue;
      }
      const overlay = await toOverlayOption(tile);
      if (overlay) batch.push(overlay);
    }
    if (batch.length > 0) {
      await applyCompositeBatch(batch);
    }
  };

  const resetLog = (): void => {
    pendingTiles = [];
    pendingBytes = 0;
    activeRefreshTiles = null;
    activeRefreshBytes = 0;
  };

  return {
    resize(width: number, height: number): void {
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
        }
        if (
          activeRefreshTiles.length + 1 > MAX_PENDING_TILES ||
          activeRefreshBytes + size > MAX_PENDING_BYTES
        ) {
          resetLog();
          logOverflowed = true;
          return;
        }
        activeRefreshTiles.push(tile);
        activeRefreshBytes += size;
        if (isBatchEnd) {
          pendingTiles = activeRefreshTiles;
          pendingBytes = activeRefreshBytes;
          activeRefreshTiles = null;
          activeRefreshBytes = 0;
          canvas = null;
          logOverflowed = false;
          hasFrameAfterResize = true;
        }
        return;
      }
      if (activeRefreshTiles !== null) {
        activeRefreshTiles = null;
        activeRefreshBytes = 0;
      }

      if (logOverflowed) return;
      pendingTiles.push(tile);
      pendingBytes += size;

      // Avoid running sharp.composite during live streaming when no /screenshot request is pending;
      // cap TileLog memory and request a fresh full REFRESH lazily if /screenshot is ever called.
      if (pendingTiles.length > MAX_PENDING_TILES || pendingBytes > MAX_PENDING_BYTES) {
        resetLog();
        logOverflowed = true;
        return;
      }
      hasFrameAfterResize = true;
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
      await flushPendingTiles();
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
      canvas = null;
      canvasW = 0;
      canvasH = 0;
      resetLog();
      logOverflowed = false;
      hasFrameAfterResize = false;
    },
  };
}
