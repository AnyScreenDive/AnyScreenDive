import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { type UnzipFileInfo, unzipSync } from "fflate";
import { errorMessage } from "../../shared/utils.ts";

export const DEFAULT_MAX_ARCHIVE_ENTRIES = 5_000;
export const DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export type SkillWorkerRequest = { zipBytes: Uint8Array; destDir: string; maxEntries?: number; maxUncompressedBytes?: number };
export type SkillWorkerResponse = { ok: true; entryCount: number; uncompressedBytes: number } | { ok: false; error: string };

export function validateZipEntryPath(entry: string): void {
  if (entry.startsWith("/") || entry.startsWith("\\") || entry.includes("\\") || entry.includes("\0") || entry.split("/").includes("..") || /^[A-Za-z]:/.test(entry)) {
    throw new Error(`拒绝解压不安全的压缩包路径：${entry}`);
  }
}

function hasEncryptedEntry(zip: Uint8Array): boolean {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.byteLength - 22, min = Math.max(0, zip.byteLength - 65_557); i >= min; i -= 1) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return false;
  const start = v.getUint32(eocd + 16, true);
  const end = start + v.getUint32(eocd + 12, true);
  if (end > zip.byteLength) return false;
  for (let cur = start; cur + 46 <= end; ) {
    if (v.getUint32(cur, true) !== 0x02014b50) break;
    if ((v.getUint16(cur + 8, true) & 1) !== 0) return true;
    cur += 46 + v.getUint16(cur + 28, true) + v.getUint16(cur + 30, true) + v.getUint16(cur + 32, true);
  }
  return false;
}

function isSafeRelativeSymlink(entry: string, target: string): boolean {
  if (!target || target.includes("\0") || target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:/.test(target)) return false;
  let depth = entry.split("/").slice(0, -1).filter((p) => p && p !== ".").length;
  for (const c of target.split("/")) if (c && c !== "." && (depth += c === ".." ? -1 : 1) < 0) return false;
  return true;
}

const sizeErr = (bytes: number, limit: number) =>
  `拒绝解压 Skill 压缩包：解压总大小（${(bytes / (1024 * 1024)).toFixed(1)} MiB）超过安全上限（${Math.round(limit / (1024 * 1024))} MiB）`;

export async function extractSkillZipSafe(req: SkillWorkerRequest): Promise<SkillWorkerResponse> {
  const maxEntries = req.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES;
  const maxBytes = req.maxUncompressedBytes ?? DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const zip = req.zipBytes instanceof Uint8Array ? req.zipBytes : new Uint8Array(req.zipBytes);
  if (zip.byteLength < 4 || zip[0] !== 0x50 || zip[1] !== 0x4b) return { ok: false, error: "Skill 压缩包格式无效（缺少 ZIP 头）" };
  if (hasEncryptedEntry(zip)) return { ok: false, error: "Skill 压缩包受密码保护，不支持安装加密压缩包" };

  let [entryCount, declared, preErr] = [0, 0, null as string | null];
  const [symlinks, dirs] = [new Set<string>(), new Set<string>()];
  try {
    unzipSync(zip, {
      filter(info: UnzipFileInfo) {
        if (preErr) return false;
        if ((entryCount += 1) > maxEntries) {
          preErr = `拒绝解压：文件数量（>${maxEntries}）超过安全上限（${maxEntries}）`;
          return false;
        }
        try {
          validateZipEntryPath(info.name);
        } catch (err) {
          preErr = errorMessage(err);
          return false;
        }
        if (info.originalSize > 0 && (declared += info.originalSize) > maxBytes) {
          preErr = sizeErr(declared, maxBytes);
          return false;
        }
        if (info.name.endsWith("/")) dirs.add(info.name);
        else if (((info.attrs >>> 16) & 0o170000) === 0o120000) symlinks.add(info.name);
        return false;
      },
    });
  } catch (err) {
    return { ok: false, error: `校验 Skill 压缩包失败：${errorMessage(err)}` };
  }
  if (preErr) return { ok: false, error: preErr };
  if (entryCount === 0) return { ok: false, error: "Skill 压缩包为空" };

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(zip, { filter: (info: UnzipFileInfo) => !info.name.endsWith("/") });
  } catch (err) {
    return { ok: false, error: `解压 Skill 压缩包失败：${errorMessage(err)}` };
  }
  let actualBytes = 0;
  for (const d of Object.values(unzipped)) if ((actualBytes += d.byteLength) > maxBytes) return { ok: false, error: sizeErr(actualBytes, maxBytes) };

  await mkdir(req.destDir, { recursive: true });
  const root = await realpath(req.destDir);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const resolveEntry = (name: string, allowRoot: boolean): string | null => {
    const clean = name.replace(/\/+$/, "");
    if (!clean) return null;
    const target = path.resolve(root, ...clean.split("/"));
    return target.startsWith(prefix) || (allowRoot && target === root) ? target : "";
  };
  for (const dir of dirs) {
    const target = resolveEntry(dir, true);
    if (target === "") return { ok: false, error: `拒绝解压不安全的压缩包路径：${dir}` };
    if (target) await mkdir(target, { recursive: true });
  }
  for (const [entry, data] of Object.entries(unzipped)) {
    const target = resolveEntry(entry, false);
    if (target === "") return { ok: false, error: `拒绝解压不安全的压缩包路径：${entry}` };
    if (!target) continue;
    await mkdir(path.dirname(target), { recursive: true });
    if (symlinks.has(entry)) {
      const linkTarget = Buffer.from(data).toString("utf8").trim();
      if (process.platform !== "win32" && isSafeRelativeSymlink(entry, linkTarget)) await symlink(linkTarget, target).catch(() => {});
    } else {
      await writeFile(target, data);
    }
  }
  return { ok: true, entryCount, uncompressedBytes: actualBytes };
}

if (!isMainThread && parentPort && workerData && typeof workerData === "object") {
  void extractSkillZipSafe(workerData as SkillWorkerRequest)
    .then((res) => parentPort?.postMessage(res))
    .catch((err) => parentPort?.postMessage({ ok: false, error: errorMessage(err) } satisfies SkillWorkerResponse));
}
