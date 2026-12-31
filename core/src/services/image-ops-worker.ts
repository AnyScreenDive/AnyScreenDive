import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { errorMessage } from "../shared/utils.ts";
import { handleImageOpsRequest, type ImageOpsWorkerRequest } from "./image-ops.ts";

export * from "./image-ops.ts";

if (!isMainThread && parentPort && workerData && typeof workerData === "object") {
  void handleImageOpsRequest(workerData as ImageOpsWorkerRequest)
    .then((res) => parentPort?.postMessage(res))
    .catch((err) => parentPort?.postMessage({ ok: false, error: errorMessage(err) }));
}
