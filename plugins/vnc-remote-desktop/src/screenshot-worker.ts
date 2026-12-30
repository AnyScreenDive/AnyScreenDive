import { parentPort } from "node:worker_threads";
import PQueue from "p-queue";
import sharp from "sharp";

export type WorkerTile =
  | { kind: "jpeg" | "png"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "raw-rgba"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "fill"; x: number; y: number; w: number; h: number; r: number; g: number; b: number }
  | { kind: "copy-rect"; x: number; y: number; w: number; h: number; srcX: number; srcY: number };

export type WorkerRequest =
  | { type: "resize"; width: number; height: number }
  | { type: "tile"; tile: WorkerTile }
  | {
      type: "encode-png";
      requestId: number;
      width: number;
      height: number;
      payload: { kind: "fill"; r: number; g: number; b: number } | { kind: "raw-rgba"; data: Uint8Array };
    }
  | { type: "screenshot"; requestId: number; quality?: number }
  | { type: "dispose" };

export type WorkerResponse =
  | { type: "screenshot"; requestId: number; ok: true; width: number; height: number; data: Uint8Array }
  | { type: "encoded-png"; requestId: number; ok: true; data: Uint8Array }
  | { type: "error"; requestId: number; error: string };

const maybePort = parentPort;
if (!maybePort) {
  throw new Error("screenshot-worker must run inside worker_threads");
}
const port = maybePort;

const queue = new PQueue({ concurrency: 1 });
let canvas: Buffer | null = null;
let canvasW = 0;
let canvasH = 0;

function blitRgba(src: Uint8Array, srcW: number, srcH: number, dstX: number, dstY: number): void {
  if (!canvas || canvasW <= 0 || canvasH <= 0) return;
  const copyW = Math.min(srcW, canvasW - dstX);
  const copyH = Math.min(srcH, canvasH - dstY);
  if (copyW <= 0 || copyH <= 0 || dstX < 0 || dstY < 0) return;
  const rowBytes = copyW * 4;
  const srcStride = srcW * 4;
  const dstStride = canvasW * 4;
  for (let row = 0; row < copyH; row++) {
    const sOff = row * srcStride;
    const dOff = (dstY + row) * dstStride + dstX * 4;
    Buffer.from(src.buffer, src.byteOffset + sOff, rowBytes).copy(canvas, dOff);
  }
}

function copyCanvasRect(srcX: number, srcY: number, dstX: number, dstY: number, w: number, h: number): void {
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
}

async function handleMessage(msg: WorkerRequest): Promise<void> {
  if (msg.type === "resize") {
    canvasW = msg.width;
    canvasH = msg.height;
    canvas = await sharp({
      create: {
        width: msg.width,
        height: msg.height,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 1 },
      },
    })
      .raw()
      .toBuffer();
    return;
  }

  if (msg.type === "tile") {
    if (!canvas) return;
    const t = msg.tile;
    if (t.kind === "jpeg" || t.kind === "png") {
      const { data, info } = await sharp(t.data)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      blitRgba(data, info.width, info.height, t.x, t.y);
      return;
    }
    if (t.kind === "raw-rgba") {
      blitRgba(t.data, t.w, t.h, t.x, t.y);
      return;
    }
    if (t.kind === "fill") {
      const filled = await sharp({
        create: {
          width: t.w,
          height: t.h,
          channels: 4,
          background: { r: t.r, g: t.g, b: t.b, alpha: 1 },
        },
      })
        .raw()
        .toBuffer();
      blitRgba(filled, t.w, t.h, t.x, t.y);
      return;
    }
    if (t.kind === "copy-rect") {
      copyCanvasRect(t.srcX, t.srcY, t.x, t.y, t.w, t.h);
    }
    return;
  }

  if (msg.type === "encode-png") {
    try {
      const out =
        msg.payload.kind === "fill"
          ? await sharp({
              create: {
                width: msg.width,
                height: msg.height,
                channels: 4,
                background: { r: msg.payload.r, g: msg.payload.g, b: msg.payload.b, alpha: 1 },
              },
            })
              .png({ compressionLevel: 1 })
              .toBuffer()
          : await sharp(msg.payload.data, {
              raw: { width: msg.width, height: msg.height, channels: 4 },
            })
              .png({ compressionLevel: 1 })
              .toBuffer();
      const resp: WorkerResponse = {
        type: "encoded-png",
        requestId: msg.requestId,
        ok: true,
        data: out,
      };
      port.postMessage(resp);
    } catch (err) {
      const resp: WorkerResponse = {
        type: "error",
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
      };
      port.postMessage(resp);
    }
    return;
  }

  if (msg.type === "screenshot") {
    try {
      if (!canvas || canvasW <= 0 || canvasH <= 0) {
        const resp: WorkerResponse = {
          type: "error",
          requestId: msg.requestId,
          error: "Framebuffer not initialized yet",
        };
        port.postMessage(resp);
        return;
      }
      const jpeg = await sharp(canvas, {
        raw: { width: canvasW, height: canvasH, channels: 4 },
      })
        .removeAlpha()
        .jpeg({ quality: msg.quality ?? 82 })
        .toBuffer();
      const resp: WorkerResponse = {
        type: "screenshot",
        requestId: msg.requestId,
        ok: true,
        width: canvasW,
        height: canvasH,
        data: jpeg,
      };
      port.postMessage(resp);
    } catch (err) {
      const resp: WorkerResponse = {
        type: "error",
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
      };
      port.postMessage(resp);
    }
    return;
  }

  if (msg.type === "dispose") {
    canvas = null;
    canvasW = 0;
    canvasH = 0;
    queue.clear();
    port.close();
  }
}

port.on("message", (msg: WorkerRequest) => {
  void queue.add(() => handleMessage(msg));
});
