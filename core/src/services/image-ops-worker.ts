import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import pRetry from "p-retry";
import { errorMessage } from "../shared/utils.ts";

const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const BUSY_RE = /database is (?:locked|busy)|ebusy|sharing violation|used by another process/i;
const COOKIE_COLS = "host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite";

export interface RawCookieRow {
  hostKey: string; name: string; plainValue: string; encryptedValue: Uint8Array;
  path: string; expiresUtc: number; isSecure: boolean; isHttpOnly: boolean;
  hasExpires: boolean; sameSiteRaw: number; topFrameSiteKey: string; hasCrossSiteAncestor: boolean;
}
export interface CropRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number; }
export type ReadCookiesSqliteRequest = { readonly op: "read_cookies_sqlite"; readonly dbPath: string; readonly retries?: number; readonly retryDelayMs?: number };
export type ReadCookiesSqliteResponse =
  | { readonly ok: true; readonly dbVersion: number; readonly rows: RawCookieRow[] }
  | { readonly ok: false; readonly code: "DB_LOCKED_EBUSY" | "SQLITE_FAILED"; readonly message: string };
export type CropImageRequest = {
  readonly op: "crop"; readonly inputBytes: Uint8Array; readonly crop: CropRect;
  readonly outputFormat?: "jpeg" | "png"; readonly jpegQuality?: number;
};
export type CropImageResponse =
  | {
      readonly ok: true; readonly data: Uint8Array; readonly mimeType: "image/jpeg" | "image/png";
      readonly width: number; readonly height: number; readonly sourceWidth: number; readonly sourceHeight: number; readonly appliedCrop: CropRect;
    }
  | { readonly ok: false; readonly error: string };
export type ImageOpsWorkerRequest = ReadCookiesSqliteRequest | CropImageRequest;
export type ImageOpsWorkerResponse = ReadCookiesSqliteResponse | CropImageResponse;

const isBusyError = (err: unknown): boolean => {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  return (typeof e.code === "string" && BUSY_CODES.has(e.code.toUpperCase())) || e.errcode === 5 || e.errcode === 6
    || BUSY_RE.test(`${String(e.errstr ?? "")} ${String(e.message ?? "")}`);
};

async function readCookiesSqlite(req: ReadCookiesSqliteRequest): Promise<ReadCookiesSqliteResponse> {
  const { DatabaseSync } = await import("node:sqlite");
  try {
    const data = await pRetry(async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "anyscreendive-cookies-"));
      try {
        const dst = path.join(tmp, "Cookies");
        await copyFile(req.dbPath, dst);
        for (const sfx of ["-wal", "-shm"]) await copyFile(`${req.dbPath}${sfx}`, `${dst}${sfx}`).catch(() => {});
        const db = new DatabaseSync(dst);
        try {
          let dbVersion = 0;
          try {
            const m = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: unknown } | undefined;
            const v = m?.value != null ? Number.parseInt(String(m.value), 10) : Number.NaN;
            if (Number.isFinite(v)) dbVersion = v;
          } catch {}
          let hasPart = true;
          let stmt: ReturnType<InstanceType<typeof DatabaseSync>["prepare"]>;
          try { stmt = db.prepare(`SELECT ${COOKIE_COLS}, top_frame_site_key, has_cross_site_ancestor FROM cookies`); }
          catch { hasPart = false; stmt = db.prepare(`SELECT ${COOKIE_COLS} FROM cookies`); }
          stmt.setReadBigInts(true);
          const str = (v: unknown) => (typeof v === "string" ? v : "");
          const rows: RawCookieRow[] = (stmt.all() as Array<Record<string, unknown>>).map((r) => ({
            hostKey: str(r.host_key), name: str(r.name), plainValue: str(r.value),
            encryptedValue: r.encrypted_value instanceof Uint8Array ? new Uint8Array(r.encrypted_value) : new Uint8Array(0),
            path: str(r.path), expiresUtc: typeof r.expires_utc === "bigint" ? Number(r.expires_utc) : Number(r.expires_utc ?? 0),
            isSecure: Number(r.is_secure ?? 0) !== 0, isHttpOnly: Number(r.is_httponly ?? 0) !== 0,
            hasExpires: Number(r.has_expires ?? 0) !== 0, sameSiteRaw: Number(r.samesite ?? -1),
            topFrameSiteKey: hasPart ? str(r.top_frame_site_key) : "",
            hasCrossSiteAncestor: hasPart && Number(r.has_cross_site_ancestor ?? 0) !== 0,
          }));
          return { dbVersion, rows };
        } finally { db.close(); }
      } finally { await rm(tmp, { recursive: true, force: true }).catch(() => {}); }
    }, {
      retries: Math.max(0, req.retries ?? 3), minTimeout: Math.max(0, req.retryDelayMs ?? 120),
      factor: 2, unref: true, shouldRetry: (error) => isBusyError(error),
    });
    return { ok: true, ...data };
  } catch (err) {
    return { ok: false, code: isBusyError(err) ? "DB_LOCKED_EBUSY" : "SQLITE_FAILED", message: errorMessage(err) };
  }
}

async function cropImage(req: CropImageRequest): Promise<CropImageResponse> {
  try {
    const raw = req.inputBytes instanceof Uint8Array ? req.inputBytes : new Uint8Array(req.inputBytes);
    if (!raw.byteLength) return { ok: false, error: "Empty image input" };
    const { default: sharp } = await import("sharp");
    const meta = await sharp(raw).metadata();
    const sourceWidth = meta.width ?? 0;
    const sourceHeight = meta.height ?? 0;
    if (sourceWidth <= 0 || sourceHeight <= 0) return { ok: false, error: "Decoded image has invalid dimensions" };
    const x1 = Math.max(0, Math.min(sourceWidth - 1, Math.trunc(req.crop.x)));
    const y1 = Math.max(0, Math.min(sourceHeight - 1, Math.trunc(req.crop.y)));
    const x2 = Math.max(x1 + 1, Math.min(sourceWidth, x1 + Math.max(1, Math.trunc(req.crop.w))));
    const y2 = Math.max(y1 + 1, Math.min(sourceHeight, y1 + Math.max(1, Math.trunc(req.crop.h))));
    const appliedCrop: CropRect = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    const fmt = req.outputFormat === "png" ? "png" : "jpeg";
    const quality = Math.max(1, Math.min(100, Math.round(req.jpegQuality ?? 90)));
    const pipeline = sharp(raw).extract({
      left: appliedCrop.x,
      top: appliedCrop.y,
      width: appliedCrop.w,
      height: appliedCrop.h,
    });
    const { data, info } = await (fmt === "png" ? pipeline.png() : pipeline.jpeg({ quality })).toBuffer({
      resolveWithObject: true,
    });
    return {
      ok: true,
      data: new Uint8Array(data),
      mimeType: fmt === "png" ? "image/png" : "image/jpeg",
      width: info.width,
      height: info.height,
      sourceWidth,
      sourceHeight,
      appliedCrop,
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export function handleImageOpsRequest(req: ImageOpsWorkerRequest): Promise<ImageOpsWorkerResponse> {
  if (req.op === "read_cookies_sqlite") return readCookiesSqlite(req);
  if (req.op === "crop") return cropImage(req);
  return Promise.resolve({ ok: false, error: `Unsupported image-ops op: ${String((req as { op?: unknown }).op)}` });
}

if (!isMainThread && parentPort && workerData && typeof workerData === "object") {
  void handleImageOpsRequest(workerData as ImageOpsWorkerRequest)
    .then((res) => parentPort?.postMessage(res))
    .catch((err) => parentPort?.postMessage({ ok: false, error: errorMessage(err) }));
}
