import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { errorMessage } from "../shared/utils.ts";
import {
  handleImageOpsRequest,
  type ImageOpsHandlerOverrides,
  type ImageOpsWorkerRequest,
} from "./image-ops.ts";

export * from "./image-ops.ts";

let started = false;

/**
 * Installs the image-ops worker request handler.
 * One-shot workers started via workerData do not attach a message listener so they can exit naturally.
 */
export function startImageOpsWorker(overrides?: ImageOpsHandlerOverrides): void {
  if (started || isMainThread || !parentPort) return;
  started = true;
  const port = parentPort;
  const handle = (req: ImageOpsWorkerRequest) => {
    void handleImageOpsRequest(req, overrides)
      .then((res) => port.postMessage(res))
      .catch((err) => port.postMessage({ ok: false, error: errorMessage(err) }));
  };
  if (workerData && typeof workerData === "object" && typeof (workerData as { op?: unknown }).op === "string") {
    handle(workerData as ImageOpsWorkerRequest);
    return;
  }
  port.on("message", (message) => {
    if (message && typeof message === "object" && typeof (message as { op?: unknown }).op === "string") {
      handle(message as ImageOpsWorkerRequest);
    }
  });
}

if (
  !isMainThread &&
  parentPort &&
  workerData &&
  typeof workerData === "object" &&
  typeof (workerData as { op?: unknown }).op === "string"
) {
  queueMicrotask(() => startImageOpsWorker());
}
