import { Worker } from "node:worker_threads";
import {
  DIRTY_RECT_CODEC,
  encodeDirtyRectTilePacket,
  encodeSessionPacket,
  PTS_53_MASK,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import type { RfbFramebufferUpdate, RfbRect } from "./rfb-client.ts";
import type { WorkerRequest, WorkerResponse } from "./screenshot-worker.ts";

const RAW_TILE_INLINE_MAX_PIXELS = 4096;

interface PendingWorkerRpc {
  resolve: (resp: WorkerResponse) => void;
  reject: (err: Error) => void;
}

export interface DirtyRectStreamOptions {
  onFrame: (packet: Uint8Array) => void;
  onError?: (err: Error) => void;
}

export class DirtyRectStream {
  private readonly opts: DirtyRectStreamOptions;
  private readonly worker: Worker;
  private readonly encodeQueue = new PQueue({ concurrency: 1 });
  private readonly pending = new Map<number, PendingWorkerRpc>();
  private nextRequestId = 1;
  private lastPtsUs = 0n;
  private sessionEpoch = 0;
  private disposed = false;

  constructor(opts: DirtyRectStreamOptions) {
    this.opts = opts;
    this.worker = new Worker(new URL("./screenshot-worker.mjs", import.meta.url));
    this.worker.on("message", (resp: WorkerResponse) => {
      const waiter = this.pending.get(resp.requestId);
      if (!waiter) return;
      this.pending.delete(resp.requestId);
      if (resp.type === "error") {
        waiter.reject(new Error(resp.error));
      } else {
        waiter.resolve(resp);
      }
    });
    this.worker.on("error", (err) => {
      this.rejectAll(err instanceof Error ? err : new Error(String(err)));
      this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    this.worker.on("exit", (code) => {
      if (!this.disposed && code !== 0) {
        const err = new Error(`screenshot-worker exited unexpectedly with code ${code}`);
        this.rejectAll(err);
        this.opts.onError?.(err);
      }
    });
  }

  private rejectAll(err: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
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
      this.worker.postMessage(msg);
    });
  }

  emitSession(width: number, height: number, isClientResize = false): void {
    if (this.disposed) return;
    this.sessionEpoch += 1;
    this.worker.postMessage({ type: "resize", width, height } satisfies WorkerRequest);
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
        this.worker.postMessage({ type: "tile", tile: rect } satisfies WorkerRequest);
        this.opts.onFrame(packet);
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
      // Zero-reencode Tight JPEG passthrough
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
      // Zero-reencode Tight PNG passthrough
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
      // Zero-reencode CopyRect; OSP forbids codec=3 inside REFRESH batches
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

    // Solid Fill and large Raw/Basic tiles compress cleanly via sharp in worker_threads
    const requestId = this.nextRequestId++;
    const resp = await this.callWorker(
      {
        type: "encode-png",
        requestId,
        width: rect.w,
        height: rect.h,
        payload:
          rect.kind === "fill"
            ? { kind: "fill", r: rect.r, g: rect.g, b: rect.b }
            : { kind: "raw-rgba", data: rect.data },
      },
      requestId,
    );
    if (resp.type !== "encoded-png") {
      throw new Error(`Unexpected worker response for encode-png: ${resp.type}`);
    }
    return encodeDirtyRectTilePacket({
      ptsUs,
      x: rect.x,
      y: rect.y,
      width: rect.w,
      height: rect.h,
      codec: DIRTY_RECT_CODEC.PNG,
      data: resp.data,
      isRefresh,
      isBatchEnd,
    });
  }

  async captureScreenshot(
    quality = 82,
    signal?: AbortSignal,
  ): Promise<{ width: number; height: number; data: Uint8Array }> {
    await this.encodeQueue.onIdle();
    const requestId = this.nextRequestId++;
    const resp = await this.callWorker({ type: "screenshot", requestId, quality }, requestId, signal);
    if (resp.type !== "screenshot") {
      throw new Error(`Unexpected worker response for screenshot: ${resp.type}`);
    }
    return { width: resp.width, height: resp.height, data: resp.data };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.encodeQueue.clear();
    this.rejectAll(new Error("DirtyRectStream disposed"));
    try {
      this.worker.postMessage({ type: "dispose" } satisfies WorkerRequest);
    } catch {
      // Worker may already be exiting
    }
    await this.worker.terminate();
  }
}
