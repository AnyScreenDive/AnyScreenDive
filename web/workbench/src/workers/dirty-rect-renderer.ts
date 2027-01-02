import {
  DIRTY_RECT_CODEC,
  enqueueDirtyTileBuffer,
  type DirtyRectPacket,
} from "../lib/framing.ts";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";

const MAX_DIRTY_QUEUE = 600;
const MAX_DIRTY_BYTES = 16 * 1024 * 1024;
const KEYFRAME_RETRY_COOLDOWN_MS = 1_000;

export interface MediaCanvasContextLike {
  drawImage(...args: readonly unknown[]): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  putImageData?(imageData: ImageData, dx: number, dy: number): void;
}

export interface MediaCanvasLike {
  width: number;
  height: number;
  getContext(
    contextId: "2d",
    options?: { alpha?: boolean; desynchronized?: boolean },
  ): MediaCanvasContextLike | null;
  convertToBlob?(options?: { type?: string; quality?: number }): Promise<Blob>;
}

export interface DirtyRectRendererDeps {
  readonly isDisposed: () => boolean;
  readonly isDirtyTierActive: () => boolean;
  readonly getSize: () => { width: number; height: number };
  readonly setSize: (width: number, height: number) => void;
  readonly onFlush: (backing: MediaCanvasLike, width: number, height: number, epoch: number) => Promise<void>;
  readonly onError: (message: string) => void;
  readonly sendControl: (message: string) => void;
  readonly createCanvas: (width: number, height: number) => MediaCanvasLike | null;
  readonly createImageBitmap: (source: ImageBitmapSource) => Promise<ImageBitmap>;
  readonly createImageData: (data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number) => ImageData;
}

export interface DirtyRectRenderer {
  enqueue(pkt: DirtyRectPacket): void;
  drain(): Promise<void>;
  handleSessionResize(width: number, height: number, isClientResize: boolean): void;
  clearQueue(): void;
  isCurrentEpoch(epoch: number): boolean;
  getBackingCanvas(): MediaCanvasLike | null;
  getTileCount(): number;
  dispose(): void;
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

export function createDirtyRectRenderer(deps: DirtyRectRendererDeps): DirtyRectRenderer {
  let backingCanvas: MediaCanvasLike | null = null;
  let backingCtx: MediaCanvasContextLike | null = null;
  let copyScratch: MediaCanvasLike | null = null;
  let copyScratchCtx: MediaCanvasContextLike | null = null;
  let dirtyQueue: DirtyRectPacket[] = [];
  let dirtyQueueBytes = 0;
  let drainingDirty = false;
  let dirtyEpoch = 0;
  let dirtyRectTiles = 0;
  let lastKeyframeRequestAtMs = -Infinity;

  const ensureBackingCanvas = (
    w: number,
    h: number,
    preserveExisting = true,
  ): MediaCanvasContextLike | null => {
    if (w <= 0 || h <= 0) return null;
    if (!backingCanvas) {
      backingCanvas = deps.createCanvas(w, h);
      backingCtx = backingCanvas?.getContext("2d", { alpha: false }) ?? null;
    }
    if (backingCanvas && (backingCanvas.width !== w || backingCanvas.height !== h)) {
      const prevW = backingCanvas.width;
      const prevH = backingCanvas.height;
      let snapshot: MediaCanvasLike | null = null;
      if (preserveExisting && prevW > 0 && prevH > 0) {
        snapshot = deps.createCanvas(prevW, prevH);
        if (snapshot && (snapshot.width !== prevW || snapshot.height !== prevH)) {
          snapshot.width = prevW;
          snapshot.height = prevH;
        }
        const snapshotCtx = snapshot?.getContext("2d", { alpha: false }) ?? null;
        if (snapshot && snapshotCtx) {
          snapshotCtx.drawImage(backingCanvas, 0, 0, prevW, prevH);
        } else {
          snapshot = null;
        }
      }
      backingCanvas.width = w;
      backingCanvas.height = h;
      backingCtx = backingCanvas.getContext("2d", { alpha: false });
      if (backingCtx && snapshot) {
        backingCtx.drawImage(snapshot, 0, 0, prevW, prevH);
      }
    }
    return backingCtx;
  };

  const applyCopyRect = (
    ctx: MediaCanvasContextLike,
    canvas: MediaCanvasLike,
    srcX: number,
    srcY: number,
    dstX: number,
    dstY: number,
    w: number,
    h: number,
  ) => {
    if (!rectsOverlap(srcX, srcY, w, h, dstX, dstY, w, h)) {
      ctx.drawImage(canvas, srcX, srcY, w, h, dstX, dstY, w, h);
      return;
    }
    if (!copyScratch) {
      copyScratch = deps.createCanvas(Math.max(1, w), Math.max(1, h));
      copyScratchCtx = copyScratch?.getContext("2d", { alpha: false }) ?? null;
    }
    if (!copyScratch) return;
    if (copyScratch.width < w || copyScratch.height < h) {
      copyScratch.width = Math.max(copyScratch.width, w);
      copyScratch.height = Math.max(copyScratch.height, h);
      copyScratchCtx = copyScratch.getContext("2d", { alpha: false });
    }
    if (copyScratchCtx) {
      copyScratchCtx.drawImage(canvas, srcX, srcY, w, h, 0, 0, w, h);
      ctx.drawImage(copyScratch, 0, 0, w, h, dstX, dstY, w, h);
    }
  };

  const needsBitmapDecode = (tile: DirtyRectPacket): boolean =>
    tile.width > 0 &&
    tile.height > 0 &&
    tile.codec !== DIRTY_RECT_CODEC.COPY_RECT &&
    tile.codec !== DIRTY_RECT_CODEC.RAW_RGBA;

  const decodeTileBitmap = async (tile: DirtyRectPacket): Promise<ImageBitmap | null> => {
    if (!needsBitmapDecode(tile)) return null;
    const mime = tile.codec === DIRTY_RECT_CODEC.PNG ? "image/png" : "image/jpeg";
    const copy = new Uint8Array(tile.tileData);
    return deps.createImageBitmap(new Blob([copy], { type: mime }));
  };

  const clearQueue = () => {
    dirtyEpoch += 1;
    dirtyQueue = [];
    dirtyQueueBytes = 0;
  };

  const enqueue = (pkt: DirtyRectPacket) => {
    const next = enqueueDirtyTileBuffer(dirtyQueue, dirtyQueueBytes, pkt, MAX_DIRTY_QUEUE, MAX_DIRTY_BYTES);
    dirtyQueue = next.queue;
    dirtyQueueBytes = next.queueBytes;
    if (next.overflowed) {
      dirtyEpoch += 1;
      deps.sendControl(encodeRequestKeyframeControl());
    }
  };

  const drain = async () => {
    if (drainingDirty) return;
    drainingDirty = true;
    try {
      while (dirtyQueue.length > 0 && !deps.isDisposed()) {
        const epoch = dirtyEpoch;
        // Take a contiguous batch up through the next isBatchEnd (or end of queue).
        let endIdx = dirtyQueue.findIndex((t) => t.isBatchEnd);
        if (endIdx < 0) endIdx = dirtyQueue.length - 1;
        const batch = dirtyQueue.splice(0, endIdx + 1);
        for (const t of batch) dirtyQueueBytes = Math.max(0, dirtyQueueBytes - t.tileData.byteLength);

        let hadDecodeError = false;
        let decodedBitmapCount = 0;
        const decoded: Array<ImageBitmap | null> = await Promise.all(
          batch.map(async (t) => {
            if (!needsBitmapDecode(t)) return null;
            try {
              const bm = await decodeTileBitmap(t);
              if (!bm) {
                hadDecodeError = true;
                return null;
              }
              decodedBitmapCount += 1;
              return bm;
            } catch {
              hadDecodeError = true;
              return null;
            }
          }),
        );
        if (deps.isDisposed() || epoch !== dirtyEpoch) {
          for (const bm of decoded) bm?.close();
          continue;
        }
        if (hadDecodeError) {
          const now = performance.now();
          if (now - lastKeyframeRequestAtMs >= KEYFRAME_RETRY_COOLDOWN_MS) {
            lastKeyframeRequestAtMs = now;
            deps.sendControl(encodeRequestKeyframeControl());
          }
        } else if (decodedBitmapCount > 0) {
          lastKeyframeRequestAtMs = -Infinity;
        }
        try {
          for (let i = 0; i < batch.length; i++) {
            const tile = batch[i]!;
            const bm = decoded[i];
            decoded[i] = null;
            if (deps.isDisposed() || epoch !== dirtyEpoch) {
              bm?.close();
              continue;
            }
            const cur = deps.getSize();
            const neededW = Math.max(cur.width, tile.x + tile.width);
            const neededH = Math.max(cur.height, tile.y + tile.height);
            if (neededW <= 0 || neededH <= 0) {
              bm?.close();
              continue;
            }
            const ctx = ensureBackingCanvas(neededW, neededH);
            if (!ctx || !backingCanvas) {
              bm?.close();
              continue;
            }
            deps.setSize(neededW, neededH);

            if (tile.width > 0 && tile.height > 0) {
              let painted = false;
              if (tile.codec === DIRTY_RECT_CODEC.COPY_RECT) {
                if (!tile.isRefresh) {
                  applyCopyRect(
                    ctx,
                    backingCanvas,
                    tile.srcX ?? 0,
                    tile.srcY ?? 0,
                    tile.x,
                    tile.y,
                    tile.width,
                    tile.height,
                  );
                }
                painted = true;
              } else if (tile.codec === DIRTY_RECT_CODEC.RAW_RGBA) {
                const expectedLen = tile.width * tile.height * 4;
                if (tile.tileData.byteLength >= expectedLen && ctx.putImageData) {
                  const copy = new Uint8ClampedArray(tile.tileData.subarray(0, expectedLen));
                  ctx.putImageData(deps.createImageData(copy, tile.width, tile.height), tile.x, tile.y);
                }
                painted = true;
              } else if (bm) {
                try {
                  ctx.drawImage(bm, tile.x, tile.y, tile.width, tile.height);
                  painted = true;
                } finally {
                  bm.close();
                }
              }
              if (painted) dirtyRectTiles += 1;
            } else {
              bm?.close();
            }

            if (tile.isBatchEnd && !deps.isDisposed() && epoch === dirtyEpoch && backingCanvas) {
              const size = deps.getSize();
              if (size.width > 0 && size.height > 0) {
                await deps.onFlush(backingCanvas, size.width, size.height, epoch);
              }
            }
          }
        } catch (err) {
          deps.onError(err instanceof Error ? err.message : String(err));
        } finally {
          for (const bm of decoded) bm?.close();
        }
      }
    } finally {
      drainingDirty = false;
    }
  };

  const handleSessionResize = (width: number, height: number, isClientResize: boolean) => {
    if (backingCanvas || deps.isDirtyTierActive()) {
      const bCtx = ensureBackingCanvas(width, height, !isClientResize);
      if (isClientResize && bCtx) {
        bCtx.clearRect(0, 0, width, height);
      }
    }
  };

  const dispose = () => {
    clearQueue();
    backingCanvas = null;
    backingCtx = null;
    copyScratch = null;
    copyScratchCtx = null;
  };

  return {
    enqueue,
    drain,
    handleSessionResize,
    clearQueue,
    isCurrentEpoch: (epoch: number) => epoch === dirtyEpoch,
    getBackingCanvas: () => backingCanvas,
    getTileCount: () => dirtyRectTiles,
    dispose,
  };
}
