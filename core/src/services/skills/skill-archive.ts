import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { parse as parseYaml } from "yaml";
import {
  DEFAULT_MAX_ARCHIVE_ENTRIES, DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  type SkillWorkerRequest, type SkillWorkerResponse, validateZipEntryPath,
} from "./skill-worker.ts";

export { DEFAULT_MAX_ARCHIVE_ENTRIES, DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES, validateZipEntryPath };

export type SkillFrontmatter = { name: string | null; description: string | null; version: string | null };
export type BuiltinSkillInfo = { id: string; name: string; description: string; directoryPath: string };
export type InstalledSkillCandidate = {
  name: string; description: string; version: string; namespace: string; spaceName: string;
  albumUid: string | null; albumName: string | null; directoryPath: string; directoryName: string;
};

const BUILTIN_SUMMARIES: Record<string, string> = {
  "android-usb-control": "USB Android device control via ADB and scrcpy H.264 streaming, app installation, and URL launch tools.",
  "web-browser-automation": "Managed Chrome CDP automation guide covering navigation, page diagnostics, Cookie/Header injection, and HTTP mocking.",
  "remote-desktop-vnc": "Remote Linux/desktop VNC control via RFB 3.8 Tight/CopyRect dirty-rect streaming, keyboard shortcuts, and clipboard paste.",
};
const naturalCmp = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const isFile = (p: string) => stat(p).then((s) => s.isFile(), () => false);

export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if ((lines[0] ?? "").trim() !== "---") return { name: null, description: null, version: null };
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "---" || trimmed === "...") {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return { name: null, description: null, version: null };
  try {
    const parsed = parseYaml(lines.slice(1, endIdx).join("\n"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { name: null, description: null, version: null };
    }
    const rec = parsed as Record<string, unknown>;
    const str = (key: string): string | null => {
      for (const [k, v] of Object.entries(rec)) {
        if (k.toLowerCase() === key && v != null) {
          const text = String(v).trim();
          return text || null;
        }
      }
      return null;
    };
    return { name: str("name"), description: str("description"), version: str("version") };
  } catch {
    return { name: null, description: null, version: null };
  }
}

export const isSafeStoredDirectoryName = (name: string): boolean => {
  const t = name.trim();
  return Boolean(t && t === name && t !== "." && t !== ".." && !t.startsWith(".") && t.toLowerCase() !== "manifest.json" && !/[/\\:\0]/.test(t));
};

export function safeDirectoryName(rawName: string): string {
  const trimmed = rawName.trim();
  const lowered = trimmed.toLowerCase();
  const hash = createHash("sha256").update(lowered || rawName, "utf8").digest("hex").slice(0, 8);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control characters from directory names
  const clean = trimmed.replace(/[/\\:\s\x00-\x1f\x7f]+/g, "-").replace(/\.\./g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!clean || clean === "." || clean === "..") return `skill-${hash}`;
  if (clean.toLowerCase() === "manifest.json") return `manifest-json-skill-${hash}`;
  if (lowered !== "manifest.json" && !lowered.startsWith(".") && clean.toLowerCase() === lowered && Buffer.byteLength(clean, "utf8") <= 120) return clean;
  const prefix = Buffer.from(clean, "utf8").subarray(0, 100).toString("utf8").replace(/\uFFFD$/, "").replace(/^[.-]+|[.-]+$/g, "");
  return `${!prefix || prefix.toLowerCase() === "manifest.json" ? "skill" : prefix}-${hash}`;
}

export async function purgeEscapingSymlinks(rootDir: string): Promise<number> {
  const root = await realpath(rootDir).catch(() => null);
  if (!root) return 0;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const inside = (p: string) => p === root || p.startsWith(prefix);
  const isSafe = async (linkPath: string): Promise<boolean> => {
    try {
      const dest = await readlink(linkPath);
      if (!dest || dest.includes("\0") || path.isAbsolute(dest) || dest.startsWith("/") || dest.startsWith("\\")) return false;
      const parent = await realpath(path.dirname(linkPath));
      if (!inside(parent)) return false;
      let depth = parent === root ? 0 : parent.slice(prefix.length).split(path.sep).filter(Boolean).length;
      for (const c of dest.split(/[/\\]/)) if (c && c !== "." && (depth += c === ".." ? -1 : 1) < 0) return false;
      const cand = path.resolve(parent, dest);
      if (!inside(cand)) return false;
      const target = await realpath(cand).catch(() => null);
      return target === null || inside(target);
    } catch {
      return false;
    }
  };
  let removed = 0;
  for (const e of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!e.isSymbolicLink()) continue;
    const full = path.join(e.parentPath, e.name);
    if (!(await isSafe(full))) {
      await rm(full, { force: true }).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

const MAX_SKILL_SCAN_DEPTH = 3;

async function findSkillDirs(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (await isFile(path.join(dir, "SKILL.md"))) {
      out.push(dir);
      return;
    }
    if (depth >= MAX_SKILL_SCAN_DEPTH) return;
    const es = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const c of es.filter((e) => !e.name.startsWith(".") && e.name !== "__MACOSX" && e.isDirectory() && !e.isSymbolicLink()).sort((a, b) => naturalCmp(a.name, b.name))) {
      await walk(path.join(dir, c.name), depth + 1);
    }
  };
  await walk(rootDir, 0);
  return out;
}

export async function loadBuiltinSkills(directories: string | readonly string[] | null | undefined): Promise<BuiltinSkillInfo[]> {
  const roots = Array.isArray(directories) ? directories : directories ? [directories] : [];
  if (roots.length === 0) return [];
  const seen = new Set<string>();
  const out: BuiltinSkillInfo[] = [];
  for (const root of roots) {
    if (!root) continue;
    for (const dir of await findSkillDirs(root)) {
      const fm = parseSkillFrontmatter(await readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => ""));
      const name = fm.name?.trim() || path.basename(dir);
      if (seen.has(name)) continue;
      seen.add(name);
      const description = BUILTIN_SUMMARIES[name] ?? (fm.description ?? "").replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
      out.push({ id: name, name, description, directoryPath: path.resolve(dir) });
    }
  }
  return out.sort((a, b) => naturalCmp(a.name, b.name));
}

export function extractZipInWorker(
  zipBytes: Uint8Array, destDir: string,
  opts: { maxEntries?: number; maxUncompressedBytes?: number; timeoutMs?: number } = {},
): Promise<{ entryCount: number; uncompressedBytes: number }> {
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? 30_000);
  const workerData: SkillWorkerRequest = {
    zipBytes, destDir,
    maxEntries: opts.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES,
    maxUncompressedBytes: opts.maxUncompressedBytes ?? DEFAULT_MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  };
  const url = new URL(import.meta.url.endsWith(".ts") ? "./skill-worker.ts" : "./skill-worker.js", import.meta.url);
  return new Promise((resolve, reject) => {
    const worker = new Worker(url, { workerData });
    let done = false;
    const finish = (cb: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      cb();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`解压超时（>${Math.round(timeoutMs / 1000)}s）`))), timeoutMs);
    timer.unref();
    worker.on("message", (m: SkillWorkerResponse) => finish(() => (m.ok ? resolve({ entryCount: m.entryCount, uncompressedBytes: m.uncompressedBytes }) : reject(new Error(m.error)))));
    worker.on("error", (err: Error) => finish(() => reject(err)));
    worker.on("exit", (code) => finish(() => reject(new Error(`skill-worker exited (${code})`))));
  });
}

async function atomicReplaceDir(srcDir: string, destDir: string, parentRoot: string): Promise<void> {
  const [staging, backup] = [path.join(parentRoot, `.staging-${randomUUID()}`), path.join(parentRoot, `.backup-${randomUUID()}`)];
  try {
    await cp(srcDir, staging, { recursive: true, verbatimSymlinks: true });
    if (!(await lstat(destDir).then(() => true, () => false))) {
      await rename(staging, destDir);
      return;
    }
    await rename(destDir, backup);
    try {
      await rename(staging, destDir);
      await rm(backup, { recursive: true, force: true }).catch(() => {});
    } catch (err) {
      await rename(backup, destDir).catch(() => {});
      throw err;
    }
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export async function extractAndInstallSkillArchive(p: {
  zipData: Uint8Array; destinationRoot: string;
  fallbackName?: string | null; fallbackDescription?: string | null; fallbackVersion?: string | null;
  namespace: string; spaceName: string; albumUid?: string | null; albumName?: string | null;
  maxEntries?: number; maxUncompressedBytes?: number; timeoutMs?: number;
}): Promise<InstalledSkillCandidate[]> {
  await mkdir(p.destinationRoot, { recursive: true });
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "anyscreendive-skill-"));
  const extractDir = path.join(tempRoot, "extracted");
  try {
    await extractZipInWorker(p.zipData, extractDir, { maxEntries: p.maxEntries, maxUncompressedBytes: p.maxUncompressedBytes, timeoutMs: p.timeoutMs });
    await purgeEscapingSymlinks(extractDir);
    const skillDirs = await findSkillDirs(extractDir);
    if (skillDirs.length === 0) throw new Error("压缩包中未找到包含 SKILL.md 的 Skill 目录");
    const single = skillDirs.length === 1;
    const out: InstalledSkillCandidate[] = [];
    for (const dir of skillDirs) {
      const raw = await readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => null);
      if (raw === null) continue;
      const fm = parseSkillFrontmatter(raw);
      const dirName = path.resolve(dir) === path.resolve(extractDir) ? null : path.basename(dir);
      const name = fm.name?.trim() || (single ? p.fallbackName?.trim() : "") || dirName || p.fallbackName?.trim() || "skill";
      const safeName = safeDirectoryName(name);
      if (!isSafeStoredDirectoryName(safeName)) throw new Error(`无效 Skill 安装目录名：${name}`);
      const targetDir = path.join(p.destinationRoot, safeName);
      await atomicReplaceDir(dir, targetDir, p.destinationRoot);
      out.push({
        name, description: fm.description?.trim() || (single ? p.fallbackDescription?.trim() : "") || "",
        version: (single ? p.fallbackVersion?.trim() : "") || fm.version?.trim() || "latest",
        namespace: p.namespace, spaceName: p.spaceName, albumUid: p.albumUid ?? null, albumName: p.albumName ?? null,
        directoryPath: path.resolve(targetDir), directoryName: safeName,
      });
    }
    if (out.length === 0) throw new Error("压缩包中未找到包含有效 SKILL.md 的 Skill 目录");
    return out;
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
