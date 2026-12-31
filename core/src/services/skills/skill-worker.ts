import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { errorMessage } from "../../shared/utils.ts";
import { extractSkillZipSafe, type SkillWorkerRequest, type SkillWorkerResponse } from "./skill-zip.ts";

export * from "./skill-zip.ts";

if (!isMainThread && parentPort && workerData && typeof workerData === "object") {
  void extractSkillZipSafe(workerData as SkillWorkerRequest)
    .then((res) => parentPort?.postMessage(res))
    .catch((err) => parentPort?.postMessage({ ok: false, error: errorMessage(err) } satisfies SkillWorkerResponse));
}
