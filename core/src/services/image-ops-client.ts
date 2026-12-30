import { Worker } from "node:worker_threads";
import { errorMessage } from "../shared/utils.ts";
import type {
  CropImageRequest,
  CropImageResponse,
  CropRect,
  ImageOpsWorkerRequest,
  ImageOpsWorkerResponse,
  ReadCookiesSqliteRequest,
  ReadCookiesSqliteResponse,
} from "./image-ops-worker.ts";

const DEFAULT_WORKER_TIMEOUT_MS = 15_000;

function resolveImageOpsWorkerUrl(): URL {
  return new URL(import.meta.url.endsWith(".ts") ? "./image-ops-worker.ts" : "./image-ops-worker.js", import.meta.url);
}

export function runImageOpsWorker<T extends ImageOpsWorkerResponse>(
  req: ImageOpsWorkerRequest,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = Math.max(500, opts.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS);
  const url = resolveImageOpsWorkerUrl();
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(url, { workerData: req });
    let done = false;
    const finish = (cb: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      cb();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`image-ops-worker timed out (>${timeoutMs}ms)`))), timeoutMs);
    timer.unref();
    worker.on("message", (msg: T) => finish(() => resolve(msg)));
    worker.on("error", (err: Error) => finish(() => reject(err)));
    worker.on("exit", (code) => finish(() => reject(new Error(`image-ops-worker exited unexpectedly (${code})`))));
  });
}

export async function readCookiesSqliteInWorker(req: {
  readonly dbPath: string;
  readonly retries?: number;
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
}): Promise<ReadCookiesSqliteResponse> {
  const payload: ReadCookiesSqliteRequest = {
    op: "read_cookies_sqlite",
    dbPath: req.dbPath,
    ...(req.retries !== undefined ? { retries: req.retries } : {}),
    ...(req.retryDelayMs !== undefined ? { retryDelayMs: req.retryDelayMs } : {}),
  };
  try {
    return await runImageOpsWorker<ReadCookiesSqliteResponse>(payload, { timeoutMs: req.timeoutMs });
  } catch (err) {
    return { ok: false, code: "SQLITE_FAILED", message: errorMessage(err) };
  }
}

export async function cropImageInWorker(req: {
  readonly inputBytes: Uint8Array;
  readonly crop: CropRect;
  readonly outputFormat?: "jpeg" | "png";
  readonly jpegQuality?: number;
  readonly timeoutMs?: number;
}): Promise<CropImageResponse> {
  const payload: CropImageRequest = {
    op: "crop",
    inputBytes: req.inputBytes,
    crop: req.crop,
    ...(req.outputFormat ? { outputFormat: req.outputFormat } : {}),
    ...(req.jpegQuality !== undefined ? { jpegQuality: req.jpegQuality } : {}),
  };
  try {
    return await runImageOpsWorker<CropImageResponse>(payload, { timeoutMs: req.timeoutMs });
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
