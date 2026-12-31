import { createDecipheriv, createHash, pbkdf2 } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pRetry from "p-retry";
import { errorMessage, fileExists } from "../shared/utils.ts";
import { readCookiesSqliteInWorker } from "./image-ops-client.ts";
import type { RawCookieRow, ReadCookiesSqliteResponse } from "./image-ops-worker.ts";

export type { RawCookieRow };

const pbkdf2Async = promisify(pbkdf2);
const WEBKIT_OFFSET = 11_644_473_600;
const CBC_IV = Buffer.alloc(16, 0x20);
const PBKDF2_SALT = Buffer.from("saltysalt", "utf8");
const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const BUSY_RE = /database is (?:locked|busy)|ebusy|sharing violation|used by another process/i;

export type ChromeCookieImportErrorCode =
  | "COOKIES_DB_NOT_FOUND" | "KEYCHAIN_DENIED" | "KEYCHAIN_ITEM_NOT_FOUND"
  | "KEYCHAIN_UNAVAILABLE" | "CHROME_LOCKED_EBUSY" | "SQLITE_FAILED";

export type ImportedChromeCookie = {
  name: string; value: string; hostKey: string; path: string; expiresUnix: number | null;
  isSecure: boolean; isHttpOnly: boolean; sameSite: "Lax" | "Strict" | "None" | null;
  topFrameSiteKey: string; hasCrossSiteAncestor: boolean;
};
export type CDPCookieParam = ReturnType<typeof toCDPCookie>;

type SnapshotResp = ReadCookiesSqliteResponse;

const isBusy = (err: unknown): boolean => {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  return (typeof e.code === "string" && BUSY_CODES.has(e.code.toUpperCase())) ||
    e.errcode === 5 || e.errcode === 6 || BUSY_RE.test(`${String(e.errstr ?? "")} ${String(e.message ?? "")}`);
};

export async function readCookiesSnapshot(req: {
  dbPath: string; retries?: number; retryDelayMs?: number; copyFileFn?: (src: string, dst: string) => Promise<void>;
}): Promise<SnapshotResp> {
  if (!req.copyFileFn) {
    return readCookiesSqliteInWorker({ dbPath: req.dbPath, retries: req.retries, retryDelayMs: req.retryDelayMs });
  }
  const copy = req.copyFileFn;
  try {
    return await pRetry(async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "anyscreendive-cookies-"));
      try {
        const dst = path.join(tmp, "Cookies");
        await copy(req.dbPath, dst);
        for (const sfx of ["-wal", "-shm"]) await copy(`${req.dbPath}${sfx}`, `${dst}${sfx}`).catch(() => {});
        const res = await readCookiesSqliteInWorker({ dbPath: dst, retries: 0 });
        if (!res.ok) throw Object.assign(new Error(res.message), { code: res.code === "DB_LOCKED_EBUSY" ? "EBUSY" : undefined });
        return res;
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }, {
      retries: Math.max(0, req.retries ?? 3), minTimeout: Math.max(0, req.retryDelayMs ?? 120),
      factor: 2, unref: true, shouldRetry: (error) => isBusy(error),
    });
  } catch (err) {
    return { ok: false, code: isBusy(err) ? "DB_LOCKED_EBUSY" : "SQLITE_FAILED", message: errorMessage(err) };
  }
}

export function toCDPCookie(c: ImportedChromeCookie) {
  const p = c.path || "/";
  const sameSite = c.sameSite === "None" ? (c.isSecure ? ("None" as const) : undefined) : (c.sameSite ?? undefined);
  const loc = c.hostKey.startsWith(".")
    ? { domain: c.hostKey, url: undefined as string | undefined }
    : { domain: undefined as string | undefined, url: `${c.isSecure ? "https" : "http"}://${c.hostKey}${p.startsWith("/") ? p : `/${p}`}` };
  const out: {
    name: string; value: string; path: string; secure: boolean; httpOnly: boolean;
    domain?: string; url?: string; expires?: number; sameSite?: "Lax" | "Strict" | "None";
    partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
  } = { name: c.name, value: c.value, path: p, secure: c.isSecure, httpOnly: c.isHttpOnly };
  if (loc.domain) out.domain = loc.domain;
  else if (loc.url) out.url = loc.url;
  if (c.expiresUnix !== null) out.expires = c.expiresUnix;
  if (sameSite) out.sameSite = sameSite;
  if (c.topFrameSiteKey && c.isSecure) out.partitionKey = { topLevelSite: c.topFrameSiteKey, hasCrossSiteAncestor: c.hasCrossSiteAncestor };
  return out;
}

export const deriveChromeAESKey = (password: string | Buffer, opts: { iterations?: number } = {}): Promise<Buffer> =>
  pbkdf2Async(typeof password === "string" ? Buffer.from(password, "utf8") : password, PBKDF2_SALT, opts.iterations ?? 1003, 16, "sha1");

const isV10OrV11 = (d: Uint8Array) => d.byteLength > 3 && d[0] === 0x76 && d[1] === 0x31 && (d[2] === 0x30 || d[2] === 0x31);

export function decryptChromeCookieValue(enc: Uint8Array, key: Buffer, hostKey: string, dbVersion: number): string | null {
  if (key.byteLength !== 16 || !isV10OrV11(enc)) return null;
  const ct = Buffer.from(enc.subarray(3));
  if (ct.byteLength === 0 || ct.byteLength % 16 !== 0) return null;
  try {
    const dec = createDecipheriv("aes-128-cbc", key, CBC_IV);
    dec.setAutoPadding(true);
    let plain = Buffer.concat([dec.update(ct), dec.final()]);
    if (dbVersion >= 24) {
      const hash = createHash("sha256").update(hostKey, "utf8").digest();
      if (plain.byteLength < hash.byteLength || !plain.subarray(0, hash.byteLength).equals(hash)) return null;
      plain = plain.subarray(hash.byteLength);
    }
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

const errRep = (code: ChromeCookieImportErrorCode, message: string, totalRows = 0, skippedExpired = 0) => ({
  cookies: [] as ImportedChromeCookie[], totalRows, decryptedCount: 0, skippedExpired, failedDecrypt: 0,
  error: { code, message } as { code: ChromeCookieImportErrorCode; message: string } | null,
});

const PROFILE_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

export class ChromeCookieImporter {
  private readonly opts: {
    keyProvider?: {
      connected?: boolean;
      getChromeSafeStorageKey?(): Promise<{ derivedKeyBase64: string }>;
    } | null;
    platform?: NodeJS.Platform;
  };
  private cachedKey: Buffer | null = null;
  constructor(opts: ChromeCookieImporter["opts"] = {}) { this.opts = opts; }

  async extractCookies(p: { chromeUserDataRoot: string; profileDirectory: string; retries?: number; retryDelayMs?: number }) {
    const profileDir = p.profileDirectory.trim();
    if (!PROFILE_DIR_RE.test(profileDir) || profileDir.includes("..") || profileDir.includes("/") || profileDir.includes("\\")) {
      return errRep("COOKIES_DB_NOT_FOUND", `无效的 Chrome Profile 目录名「${p.profileDirectory}」`);
    }
    const rootResolved = path.resolve(p.chromeUserDataRoot);
    const base = path.resolve(rootResolved, profileDir);
    const rel = path.relative(rootResolved, base);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return errRep("COOKIES_DB_NOT_FOUND", `Chrome Profile 路径越界「${p.profileDirectory}」`);
    }
    const [p1, p2] = [path.join(base, "Cookies"), path.join(base, "Network", "Cookies")];
    const dbPath = (await fileExists(p1)) ? p1 : (await fileExists(p2)) ? p2 : null;
    if (!dbPath) return errRep("COOKIES_DB_NOT_FOUND", `未找到 Profile「${p.profileDirectory}」的 Cookies 数据库`);

    const snap = await readCookiesSnapshot({ dbPath, retries: p.retries, retryDelayMs: p.retryDelayMs });
    if (!snap.ok) {
      const locked = snap.code === "DB_LOCKED_EBUSY";
      return errRep(locked ? "CHROME_LOCKED_EBUSY" : "SQLITE_FAILED", `${locked ? "Chrome 独占锁定" : "读取"} Cookies 失败：${snap.message}`);
    }
    const nowUnix = Date.now() / 1000;
    const cookies: ImportedChromeCookie[] = [];
    let [skippedExpired, decryptedCount, failedDecrypt] = [0, 0, 0];
    let key: Buffer | null = null;
    for (const r of snap.rows) {
      let expiresUnix: number | null = null;
      if (r.hasExpires && r.expiresUtc > 0) {
        expiresUnix = r.expiresUtc / 1_000_000 - WEBKIT_OFFSET;
        if (expiresUnix <= nowUnix) {
          skippedExpired += 1;
          continue;
        }
      }
      if (!r.name || !r.hostKey) continue;
      let value = r.plainValue;
      if (!value && r.encryptedValue.byteLength > 0) {
        if (!isV10OrV11(r.encryptedValue)) {
          failedDecrypt += 1;
          continue;
        }
        if (!key) {
          const k = await this.resolveKey(r.encryptedValue[2] === 0x30);
          if (!k.ok) return errRep(k.code, k.message, snap.rows.length, skippedExpired);
          key = k.key;
        }
        const dec = decryptChromeCookieValue(r.encryptedValue, key, r.hostKey, snap.dbVersion);
        if (dec === null) {
          failedDecrypt += 1;
          continue;
        }
        value = dec;
        decryptedCount += 1;
      }
      const sameSite = r.sameSiteRaw === 1 ? "Lax" : r.sameSiteRaw === 2 ? "Strict" : r.sameSiteRaw === 0 && r.isSecure ? "None" : null;
      cookies.push({
        name: r.name, value, hostKey: r.hostKey, path: r.path, expiresUnix, isSecure: r.isSecure, isHttpOnly: r.isHttpOnly,
        sameSite, topFrameSiteKey: r.topFrameSiteKey, hasCrossSiteAncestor: r.hasCrossSiteAncestor,
      });
    }
    return { cookies, totalRows: snap.rows.length, decryptedCount, skippedExpired, failedDecrypt, error: null as { code: ChromeCookieImportErrorCode; message: string } | null };
  }

  private async resolveKey(peanuts: boolean): Promise<{ ok: true; key: Buffer } | { ok: false; code: ChromeCookieImportErrorCode; message: string }> {
    if (this.cachedKey) return { ok: true, key: this.cachedKey };
    const plat = this.opts.platform ?? process.platform;
    try {
      let key: Buffer;
      if (plat === "darwin") {
        const provider = this.opts.keyProvider;
        const rpc = provider?.getChromeSafeStorageKey?.bind(provider);
        if (!rpc || provider?.connected === false) throw new Error("macOS Keychain key provider is not connected");
        key = Buffer.from((await rpc()).derivedKeyBase64, "base64");
      } else if (plat === "linux" && peanuts) {
        key = await deriveChromeAESKey("peanuts", { iterations: 1 });
      } else {
        throw new Error("当前平台未配置 Chrome Cookie 解密密钥");
      }
      if (key.byteLength !== 16) return { ok: false, code: "KEYCHAIN_UNAVAILABLE", message: "派生密钥长度无效" };
      return { ok: true, key: (this.cachedKey = key) };
    } catch (err) {
      const msg = errorMessage(err);
      const code: ChromeCookieImportErrorCode = /denied|cancel|allow|auth|interaction|不允许|拒绝/i.test(msg)
        ? "KEYCHAIN_DENIED" : /not\s*found|未找到/i.test(msg) ? "KEYCHAIN_ITEM_NOT_FOUND" : "KEYCHAIN_UNAVAILABLE";
      return { ok: false, code, message: msg };
    }
  }
}
