import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
  DIRTY_RECT_CODEC,
  encodeDirtyRectTilePacket,
  encodeSessionPacket,
  PTS_53_MASK,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import {
  createScreenshotCompositor,
  type ScreenshotCompositor,
  type SharpFn,
  type WorkerRequest,
  type WorkerResponse,
} from "./compositor.ts";
import type { RfbFramebufferUpdate, RfbRect } from "./rfb-client.ts";

const RAW_TILE_INLINE_MAX_PIXELS = 4096;

interface PendingWorkerRpc {
  resolve: (resp: WorkerResponse) => void;
  reject: (err: Error) => void;
}

export interface DirtyRectStreamOptions {
  onFrame: (packet: Uint8Array) => void;
  onError?: (err: Error) => void;
  onRequestFullRefresh?: () => void;
  /** Optional explicit worker entry path (file path or file:// URL) for downstream bundlers. */
  workerPath?: string | URL;
  /** Optional sharp implementation for in-process composition when no explicit workerPath is provided. */
  sharpImpl?: SharpFn;
}

function resolveWorkerUrl(workerPath?: string | URL): { url: URL; isTsSource: boolean } {
  if (workerPath instanceof URL) {
    return { url: workerPath, isTsSource: workerPath.pathname.endsWith(".ts") };
  }
  if (typeof workerPath === "string" && workerPath.trim()) {
    const trimmed = workerPath.trim();
    const url = trimmed.startsWith("file:") ? new URL(trimmed) : pathToFileURL(resolve(trimmed));
    return { url, isTsSource: url.pathname.endsWith(".ts") };
  }
  const isTsSource = import.meta.url.endsWith(".ts");
  return {
    url: new URL(isTsSource ? "./screenshot-worker.ts" : "./screenshot-worker.mjs", import.meta.url),
    isTsSource,
  };
}

/**
 * Encodes RFB rectangles as OSP `0x30` DirtyRectTile packets and lazily manages
 * a `worker_threads` + `sharp` compositor (or an optional caller-supplied `sharpImpl`)
 * so idle instances consume zero worker RAM.
 */
export class DirtyRectStream {
  private readonly opts: DirtyRectStreamOptions;
  private readonly useInProcess: boolean;
  private compositor: ScreenshotCompositor | null = null;
  private worker: Worker | null = null;
  private readonly encodeQueue = new PQueue({ concurrency: 1 });
  private readonly pending = new Map<number, PendingWorkerRpc>();
  private nextRequestId = 1;
  private lastPtsUs = 0n;
  private lastWidth = 0;
  private lastHeight = 0;
  private workerNeedsRefresh = false;
  private refreshWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private sessionEpoch = 0;
  private barrierAbort = new AbortController();
  private disposed = false;

  constructor(opts: DirtyRectStreamOptions) {
    this.opts = opts;
    this.useInProcess = Boolean(opts.sharpImpl && !opts.workerPath);
  }

  get hasActiveWorker(): boolean {
    return this.worker !== null;
  }

  private ensureCompositor(sendCachedResize = true): ScreenshotCompositor {
    if (this.disposed) {
      throw new Error("DirtyRectStream disposed");
    }
    if (this.compositor) return this.compositor;
    const compositor = createScreenshotCompositor(this.opts.sharpImpl!);
    this.compositor = compositor;
    if (sendCachedResize && this.lastWidth > 0 && this.lastHeight > 0) {
      compositor.resize(this.lastWidth, this.lastHeight);
      if (this.workerNeedsRefresh) {
        this.workerNeedsRefresh = false;
        this.opts.onRequestFullRefresh?.();
      }
    }
    return compositor;
  }

  private ensureWorker(sendCachedResize = true): Worker {
    if (this.disposed) {
      throw new Error("DirtyRectStream disposed");
    }
    if (this.worker) return this.worker;
    const { url: workerUrl, isTsSource } = resolveWorkerUrl(this.opts.workerPath);
    const worker = new Worker(
      workerUrl,
      isTsSource ? { execArgv: ["--experimental-strip-types"] } : undefined,
    );
    worker.on("message", (resp: WorkerResponse) => {
      const waiter = this.pending.get(resp.requestId);
      if (!waiter) return;
      this.pending.delete(resp.requestId);
      if (resp.type === "error") {
        waiter.reject(new Error(resp.error));
      } else {
        waiter.resolve(resp);
      }
    });
    worker.on("error", (err) => {
      if (this.worker === worker) {
        this.worker = null;
        this.workerNeedsRefresh = true;
      }
      this.rejectAll(err instanceof Error ? err : new Error(String(err)));
      this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
      this.opts.onRequestFullRefresh?.();
    });
    worker.on("exit", (code) => {
      const isCurrent = this.worker === worker;
      if (isCurrent) {
        this.worker = null;
        if (!this.disposed) this.workerNeedsRefresh = true;
      }
      if (isCurrent && !this.disposed && code !== 0) {
        const err = new Error(`screenshot-worker exited unexpectedly with code ${code}`);
        this.rejectAll(err);
        this.opts.onError?.(err);
        this.opts.onRequestFullRefresh?.();
      }
    });
    this.worker = worker;
    if (sendCachedResize && this.lastWidth > 0 && this.lastHeight > 0) {
      worker.postMessage({
        type: "resize",
        width: this.lastWidth,
        height: this.lastHeight,
      } satisfies WorkerRequest);
      if (this.workerNeedsRefresh) {
        this.workerNeedsRefresh = false;
        this.opts.onRequestFullRefresh?.();
      }
    }
    return worker;
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
    const waiters = this.refreshWaiters;
    this.refreshWaiters = [];
    for (const w of waiters) w.reject(err);
  }

  private nextPts(): bigint {
    const now = BigInt(Date.now()) * 1000n;
    const pts = now > this.lastPtsUs ? now : this.lastPtsUs + 1n;
    this.lastPtsUs = pts & PTS_53_MASK;
    return this.lastPtsUs;
  }

  private callWorker(msg: WorkerRequest, requestId: number, signal?: AbortSignal): Promise<WorkerResponse> {
    if (this.disposed) return Promise.reject(new Error("DirtyRectStream disposed"));
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("ABORTED"));
    }
    const worker = this.ensureWorker();
    return new Promise<WorkerResponse>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(requestId);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("ABORTED"));
      };
      this.pending.set(requestId, {
        resolve: (resp) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(resp);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.postMessage(msg);
    });
  }

  emitSession(width: number, height: number, isClientResize = false): void {
    if (this.disposed) return;
    this.sessionEpoch += 1;
    this.lastWidth = width;
    this.lastHeight = height;
    this.workerNeedsRefresh = false;
    if (this.useInProcess) {
      this.ensureCompositor(false).resize(width, height);
    } else {
      this.ensureWorker(false).postMessage({ type: "resize", width, height } satisfies WorkerRequest);
    }
    this.opts.onFrame(encodeSessionPacket(width, height, isClientResize));
  }

  pushUpdate(update: RfbFramebufferUpdate): Promise<void> {
    const epoch = this.sessionEpoch;
    return this.encodeQueue.add(async () => {
      if (this.disposed || epoch !== this.sessionEpoch || update.rects.length === 0) return;
      for (let i = 0; i < update.rects.length; i++) {
        const rect = update.rects[i]!;
        const isBatchEnd = i === update.rects.length - 1;
        const packet = await this.encodeTilePacket(rect, update.isRefresh, isBatchEnd);
        if (this.disposed || epoch !== this.sessionEpoch) return;
        const tileRefresh = update.isRefresh && rect.kind !== "copy-rect";
        if (this.useInProcess) {
          this.ensureCompositor().pushTile(rect, tileRefresh, isBatchEnd);
        } else {
          this.ensureWorker().postMessage({
            type: "tile",
            tile: rect,
            isRefresh: tileRefresh,
            isBatchEnd,
          } satisfies WorkerRequest);
        }
        this.opts.onFrame(packet);
      }
      if (update.isRefresh) {
        const waiters = this.refreshWaiters;
        this.refreshWaiters = [];
        for (const w of waiters) w.resolve();
      }
    });
  }

  private async encodeTilePacket(
    rect: RfbRect,
    isRefresh: boolean,
    isBatchEnd: boolean,
  ): Promise<Uint8Array> {
    const ptsUs = this.nextPts();

    if (rect.kind === "jpeg") {
      return encodeDirtyRectTilePacket({
        ptsUs,
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        codec: DIRTY_RECT_CODEC.JPEG,
        data: rect.data,
        isRefresh,
        isBatchEnd,
      });
    }

    if (rect.kind === "png") {
      return encodeDirtyRectTilePacket({
        ptsUs,
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        codec: DIRTY_RECT_CODEC.PNG,
        data: rect.data,
        isRefresh,
        isBatchEnd,
      });
    }

    if (rect.kind === "copy-rect") {
      return encodeDirtyRectTilePacket({
        ptsUs,
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        codec: DIRTY_RECT_CODEC.COPY_RECT,
        srcX: rect.srcX,
        srcY: rect.srcY,
        isRefresh: false,
        isBatchEnd,
      });
    }

    if (rect.kind === "raw-rgba" && rect.w * rect.h <= RAW_TILE_INLINE_MAX_PIXELS) {
      return encodeDirtyRectTilePacket({
        ptsUs,
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        codec: DIRTY_RECT_CODEC.RAW_RGBA,
        data: rect.data,
        isRefresh,
        isBatchEnd,
      });
    }

    const pngPayload =
      rect.kind === "fill"
        ? ({ kind: "fill", r: rect.r, g: rect.g, b: rect.b } as const)
        : ({ kind: "raw-rgba", data: rect.data } as const);
    let pngData: Uint8Array;
    if (this.useInProcess) {
      pngData = await this.ensureCompositor().encodePng(rect.w, rect.h, pngPayload);
    } else {
      const requestId = this.nextRequestId++;
      const resp = await this.callWorker(
        {
          type: "encode-png",
          requestId,
          width: rect.w,
          height: rect.h,
          payload: pngPayload,
        },
        requestId,
      );
      if (resp.type !== "encoded-png") {
        throw new Error(`Unexpected worker response for encode-png: ${resp.type}`);
      }
      pngData = resp.data;
    }
    return encodeDirtyRectTilePacket({
      ptsUs,
      x: rect.x,
      y: rect.y,
      width: rect.w,
      height: rect.h,
      codec: DIRTY_RECT_CODEC.PNG,
      data: pngData,
      isRefresh,
      isBatchEnd,
    });
  }

  private waitForNextRefresh(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("ABORTED"));
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.refreshWaiters.indexOf(entry);
        if (idx >= 0) this.refreshWaiters.splice(idx, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error("ABORTED"));
      };
      this.refreshWaiters.push(entry);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async captureScreenshot(
    quality = 82,
    signal?: AbortSignal,
    maxEdge?: number,
  ): Promise<{ width: number; height: number; data: Uint8Array }> {
    const barrierSignal = signal
      ? AbortSignal.any([signal, this.barrierAbort.signal])
      : this.barrierAbort.signal;
    // FIFO barrier waits for updates already queued without starving behind continuous 24fps updates.
    await this.encodeQueue.add(() => {}, { signal: barrierSignal });
    const requestScreenshot = async (): Promise<{ width: number; height: number; data: Uint8Array }> => {
      if (this.useInProcess) {
        return this.ensureCompositor().screenshot(quality, maxEdge);
      }
      const requestId = this.nextRequestId++;
      const resp = await this.callWorker(
        {
          type: "screenshot",
          requestId,
          quality,
          ...(maxEdge !== undefined ? { maxEdge } : {}),
        },
        requestId,
        barrierSignal,
      );
      if (resp.type !== "screenshot") {
        throw new Error(`Unexpected worker response for screenshot: ${resp.type}`);
      }
      return { width: resp.width, height: resp.height, data: resp.data };
    };
    try {
      return await requestScreenshot();
    } catch (err) {
      if (err instanceof Error && err.message === "TILE_LOG_OVERFLOW" && this.opts.onRequestFullRefresh) {
        const refreshWait = this.waitForNextRefresh(
          AbortSignal.any([barrierSignal, AbortSignal.timeout(2_500)]),
        );
        this.opts.onRequestFullRefresh();
        await refreshWait;
        return await requestScreenshot();
      }
      throw err;
    }
  }

  /** Terminates the background worker (or clears in-process compositor) to free canvas RAM. */
  async releaseWorker(): Promise<void> {
    this.sessionEpoch += 1;
    this.barrierAbort.abort(new Error("DirtyRectStream worker released"));
    this.barrierAbort = new AbortController();
    this.encodeQueue.clear();
    this.rejectAll(new Error("DirtyRectStream worker released"));
    if (this.compositor) {
      this.compositor.dispose();
      this.compositor = null;
      if (!this.disposed && this.lastWidth > 0 && this.lastHeight > 0) {
        this.workerNeedsRefresh = true;
      }
    }
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    try {
      worker.postMessage({ type: "dispose" } satisfies WorkerRequest);
    } catch {
      // Worker may already be exiting
    }
    await worker.terminate();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.releaseWorker();
  }
}
