import { parentPort } from "node:worker_threads";
import PQueue from "p-queue";
import sharp from "sharp";
import {
  createScreenshotCompositor,
  type WorkerRequest,
  type WorkerResponse,
  type WorkerTile,
} from "./compositor.ts";

export type { WorkerRequest, WorkerResponse, WorkerTile };

const maybePort = parentPort;
if (!maybePort) {
  throw new Error("screenshot-worker must run inside worker_threads");
}
const port = maybePort;

const queue = new PQueue({ concurrency: 1 });
const compositor = createScreenshotCompositor(sharp);

async function handleMessage(msg: WorkerRequest): Promise<void> {
  if (msg.type === "resize") {
    compositor.resize(msg.width, msg.height);
    return;
  }

  if (msg.type === "tile") {
    compositor.pushTile(msg.tile, msg.isRefresh, msg.isBatchEnd);
    return;
  }

  if (msg.type === "encode-png") {
    try {
      const data = await compositor.encodePng(msg.width, msg.height, msg.payload);
      port.postMessage({
        type: "encoded-png",
        requestId: msg.requestId,
        ok: true,
        data,
      } satisfies WorkerResponse);
    } catch (err) {
      port.postMessage({
        type: "error",
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === "screenshot") {
    try {
      const shot = await compositor.screenshot(msg.quality ?? 82);
      port.postMessage({
        type: "screenshot",
        requestId: msg.requestId,
        ok: true,
        width: shot.width,
        height: shot.height,
        data: shot.data,
      } satisfies WorkerResponse);
    } catch (err) {
      port.postMessage({
        type: "error",
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === "dispose") {
    compositor.dispose();
    queue.clear();
    port.close();
  }
}

port.on("message", (msg: WorkerRequest) => {
  void queue.add(() =>
    handleMessage(msg).catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[screenshot-worker] failed handling ${msg.type}: ${detail}`);
      if ("requestId" in msg) {
        port.postMessage({
          type: "error",
          requestId: msg.requestId,
          error: detail,
        } satisfies WorkerResponse);
      }
    }),
  );
});
