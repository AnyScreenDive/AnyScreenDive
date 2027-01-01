import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileExists, removeWithRetry } from "../shared/utils.ts";

export interface StorageBucketDTO {
  readonly id: string;
  readonly label?: string;
  readonly bytes: number;
  readonly path: string;
}

export interface StorageBreakdownOptions {
  packagesDir: string;
  skydiveRunsDir: string;
  chatMediaDir: string;
  piSessionsDir: string;
  extraBucketsProvider?: () => Promise<StorageBucketDTO[]>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function allocatedDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await allocatedDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      const info = await stat(full).catch(() => null);
      if (info) total += info.size;
    }
  }
  return total;
}

const listVisible = (dir: string): Promise<Dirent[]> =>
  readdir(dir, { withFileTypes: true }).then((es) => es.filter((e) => !e.name.startsWith(".")), () => []);

export function sanitizeSessionComponent(raw: string): string {
  const clean = raw.trim().replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+|\.+$/g, "");
  return !clean || clean === "." || clean === ".." ? "default" : clean;
}

async function removeEntries(dir: string, match: (e: Dirent) => boolean) {
  let [count, freedBytes] = [0, 0];
  for (const e of await listVisible(dir)) {
    if (!match(e)) continue;
    const full = path.join(dir, e.name);
    const bytes = e.isDirectory() ? await allocatedDirectorySizeBytes(full) : await stat(full).then((s) => s.size, () => 0);
    if (await removeWithRetry(full)) {
      count += 1;
      freedBytes += bytes;
    }
  }
  return { count, freedBytes };
}

async function discoverPiSessionIds(root: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const e of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!e.isFile() || e.name.startsWith(".")) continue;
    if (e.name.toLowerCase().endsWith(".jsonl")) {
      const fh = await open(path.join(e.parentPath, e.name), "r").catch(() => null);
      if (fh) {
        try {
          const buf = Buffer.allocUnsafe(4096);
          const { bytesRead } = await fh.read(buf, 0, 4096, 0);
          const line = bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0] ?? "" : "";
          const id = line ? nonEmptyString(asRecord(JSON.parse(line))?.id) : null;
          if (id) ids.add(id);
        } catch {} finally {
          await fh.close();
        }
      }
      if (e.name.length > 6) ids.add(e.name.slice(0, -6));
    } else if (e.name.endsWith(".ui.json") && e.name.length > 8) {
      ids.add(e.name.slice(0, -8));
    }
  }
  return ids;
}

export async function pruneSkydiveRuns(p: { runsRoot: string; keepCount?: number; maxBytes?: number; activeRunIds?: Iterable<string> }) {
  const keepCount = Math.max(0, p.keepCount ?? 50);
  const maxBytes = Math.max(0, p.maxBytes ?? 2 * 1024 * 1024 * 1024);
  const active = new Set(p.activeRunIds ?? []);
  const serialDirs: string[] = [];
  const runs: Array<{ dirPath: string; runId: string; mtimeMs: number; bytes: number }> = [];
  for (const se of await listVisible(p.runsRoot)) {
    if (!se.isDirectory()) continue;
    const sDir = path.join(p.runsRoot, se.name);
    serialDirs.push(sDir);
    for (const re of await listVisible(sDir)) {
      if (!re.isDirectory()) continue;
      const runDir = path.join(sDir, re.name);
      const st = await stat(runDir).catch(() => null);
      if (st) runs.push({ dirPath: runDir, runId: re.name, mtimeMs: st.mtimeMs || st.birthtimeMs || 0, bytes: await allocatedDirectorySizeBytes(runDir) });
    }
  }
  runs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let [kept, keptBytes, removedCount, freedBytes] = [0, 0, 0, 0];
  for (const r of runs) {
    if (active.has(r.runId) || (kept < keepCount && r.bytes <= maxBytes && keptBytes + r.bytes <= maxBytes)) {
      kept += 1;
      keptBytes += r.bytes;
    } else if (await removeWithRetry(r.dirPath)) {
      removedCount += 1;
      freedBytes += r.bytes;
    }
  }
  for (const sd of serialDirs) if ((await readdir(sd).catch(() => null))?.every((n) => n === ".DS_Store")) await removeWithRetry(sd);
  return { removedCount, freedBytes };
}

export async function pruneOrphanedChatMedia(p: { chatMediaRoot: string; piSessionsRoot: string; activeSessionIds?: Iterable<string> }) {
  const valid = await discoverPiSessionIds(p.piSessionsRoot);
  for (const sid of p.activeSessionIds ?? []) valid.add(sid);
  const safe = new Set(Array.from(valid, sanitizeSessionComponent));
  const { count, freedBytes } = await removeEntries(p.chatMediaRoot, (e) => e.isDirectory() && !safe.has(e.name));
  return { removedSessions: count, freedBytes };
}

export async function clearPackagesCache(packagesDir: string) {
  const { count, freedBytes } = await removeEntries(packagesDir, () => true);
  return { removedFiles: count, freedBytes };
}

export class StorageBreakdownService {
  private readonly opts: StorageBreakdownOptions;
  constructor(opts: StorageBreakdownOptions) { this.opts = opts; }

  async measure() {
    const [pkgEs, serialEs, chatEs, skydiveRunsBytes, chatMediaBytes, extraBuckets] = await Promise.all([
      listVisible(this.opts.packagesDir),
      listVisible(this.opts.skydiveRunsDir),
      listVisible(this.opts.chatMediaDir),
      allocatedDirectorySizeBytes(this.opts.skydiveRunsDir),
      allocatedDirectorySizeBytes(this.opts.chatMediaDir),
      this.opts.extraBucketsProvider ? this.opts.extraBucketsProvider().catch(() => []) : Promise.resolve([]),
    ]);
    const pkgSizes = (await Promise.all(
      pkgEs.filter((e) => e.isFile()).map((e) => stat(path.join(this.opts.packagesDir, e.name)).then((s) => s.size, () => -1)),
    )).filter((n) => n >= 0);
    const runCounts = await Promise.all(
      serialEs.filter((e) => e.isDirectory()).map(async (s) => {
        const sp = path.join(this.opts.skydiveRunsDir, s.name);
        let n = 0;
        for (const d of (await listVisible(sp)).filter((r) => r.isDirectory())) {
          const dir = path.join(sp, d.name);
          if (await fileExists(path.join(dir, ".merged_into.json"))) continue;
          if ((await fileExists(path.join(dir, "report.html"))) || (await fileExists(path.join(dir, "index.html")))) n += 1;
        }
        return n;
      }),
    );
    return {
      packagesCacheBytes: pkgSizes.reduce((a, b) => a + b, 0),
      packagesCacheCount: pkgSizes.length,
      extraBuckets,
      skydiveRunsBytes,
      skydiveRunsCount: runCounts.reduce((a, b) => a + b, 0),
      chatMediaBytes,
      chatMediaSessionCount: chatEs.filter((e) => e.isDirectory()).length,
      skydiveRunsDirPath: this.opts.skydiveRunsDir,
      chatMediaDirPath: this.opts.chatMediaDir,
    };
  }

  pruneSkydiveRuns(o: { keepCount?: number; maxBytes?: number; activeRunIds?: Iterable<string> } = {}) {
    return pruneSkydiveRuns({ runsRoot: this.opts.skydiveRunsDir, ...o });
  }
  pruneOrphanedChatMedia(activeSessionIds: Iterable<string> = []) {
    return pruneOrphanedChatMedia({ chatMediaRoot: this.opts.chatMediaDir, piSessionsRoot: this.opts.piSessionsDir, activeSessionIds });
  }
  clearPackagesCache() { return clearPackagesCache(this.opts.packagesDir); }
}
