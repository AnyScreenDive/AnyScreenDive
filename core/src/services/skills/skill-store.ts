import { EventEmitter } from "node:events";
import { lstat, mkdir, readdir, readlink, realpath, rm, stat, symlink } from "node:fs/promises";
import path from "node:path";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";
import { errorMessage, readJsonFile, writeJsonAtomic } from "../../shared/utils.ts";
import { PQueue } from "../http-client.ts";
import {
  type BuiltinSkillInfo, extractAndInstallSkillArchive, type InstalledSkillCandidate,
  isSafeStoredDirectoryName, loadBuiltinSkills, safeDirectoryName,
} from "./skill-archive.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export type InstalledSkillRecord = {
  id: string; name: string; description: string; version: string; namespace: string; spaceName: string;
  albumUid: string | null; albumName: string | null; installedAt: string; enabled: boolean;
  directoryPath: string; directoryName: string | null;
};

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);
const isSameInode = (a: string, b: string) => Promise.all([stat(a), stat(b)]).then(([x, y]) => x.dev === y.dev && x.ino === y.ino, () => false);
const normPath = async (raw: string) => (raw.trim() ? (await realpath(raw.trim()).catch(() => path.resolve(raw.trim()))).toLowerCase() : "");
const sortByName = <T extends { name: string }>(list: T[]) =>
  list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

export class InstalledSkillStore extends EventEmitter {
  private readonly skillsDir: string;
  private readonly activeDir: string;
  private readonly manifestFile: string;
  private readonly bundledSkillsDir: string | null;
  private readonly resolveBundledSkillDirs?: () => Promise<readonly string[]> | readonly string[];
  private readonly platform: NodeJS.Platform;
  private readonly queue = new PQueue({ concurrency: 1 });
  private builtinSkills: BuiltinSkillInfo[] = [];
  private installedSkills: InstalledSkillRecord[] = [];
  private lastSyncErrors: string[] = [];

  constructor(opts: {
    skillsDir: string; activeDir: string; manifestFile: string;
    bundledSkillsDir?: string | null; resolveBundledSkillDirs?: () => Promise<readonly string[]> | readonly string[];
    platform?: NodeJS.Platform;
  }) {
    super();
    this.skillsDir = path.resolve(opts.skillsDir);
    this.activeDir = path.resolve(opts.activeDir);
    this.manifestFile = path.resolve(opts.manifestFile);
    this.bundledSkillsDir = opts.bundledSkillsDir ? path.resolve(opts.bundledSkillsDir) : null;
    this.resolveBundledSkillDirs = opts.resolveBundledSkillDirs;
    this.platform = opts.platform ?? process.platform;
  }

  get enabledInstalledCount(): number { return this.installedSkills.filter((s) => s.enabled).length; }
  listBuiltinSkills(): readonly BuiltinSkillInfo[] { return this.builtinSkills; }
  listInstalledSkills(): readonly InstalledSkillRecord[] { return this.installedSkills; }
  getLastSyncErrors(): readonly string[] { return this.lastSyncErrors; }
  isInstalled(name: string): InstalledSkillRecord | null {
    const i = this.findIndex(name);
    return i >= 0 ? this.installedSkills[i]! : null;
  }

  private async commit(): Promise<void> {
    await this.syncActiveSymlinks();
    await writeJsonAtomic(this.manifestFile, this.installedSkills.map(({ id: _id, ...rest }) => ({ ...rest, installedAt: toIsoTimestampUtc(rest.installedAt) })), 0o644);
    this.emit("changed");
  }

  private async installArchive(p: Omit<Parameters<typeof extractAndInstallSkillArchive>[0], "destinationRoot">, autoCommit = true): Promise<number> {
    const cands = await extractAndInstallSkillArchive({ ...p, destinationRoot: this.skillsDir });
    if (cands.length === 0) return 0;
    await this.upsertCandidates(cands);
    if (autoCommit) await this.commit();
    return cands.length;
  }

  reload(): Promise<void> {
    return this.queue.add(async () => {
      const dirs = this.resolveBundledSkillDirs
        ? [...new Set((await this.resolveBundledSkillDirs()).filter(Boolean).map((d) => path.resolve(d)))]
        : (this.bundledSkillsDir ? [this.bundledSkillsDir] : []);
      this.builtinSkills = await loadBuiltinSkills(dirs);
      this.installedSkills = await this.loadManifest();
      await this.syncActiveSymlinks();
    });
  }

  async installFromZipBuffer(p: Omit<Parameters<typeof extractAndInstallSkillArchive>[0], "destinationRoot">): Promise<number> {
    return (await this.queue.add(() => this.installArchive(p, true))) ?? 0;
  }

  setEnabled(name: string, enabled: boolean): Promise<void> {
    return this.queue.add(async () => {
      const i = this.findIndex(name);
      if (i >= 0 && this.installedSkills[i]!.enabled !== enabled) {
        this.installedSkills[i]!.enabled = enabled;
        await this.commit();
      }
    });
  }

  private removeWhere(pred: (s: InstalledSkillRecord, i: number) => boolean): Promise<void> {
    return this.queue.add(async () => {
      const removed = this.installedSkills.filter(pred);
      if (removed.length === 0) return;
      this.installedSkills = this.installedSkills.filter((s, i) => !pred(s, i));
      for (const rec of removed) await this.removeIfUnshared(rec);
      await this.commit();
    });
  }

  uninstall(name: string): Promise<void> {
    return this.removeWhere((_s, i) => i === this.findIndex(name));
  }
  uninstallAlbum(albumUid: string): Promise<void> {
    return this.removeWhere((s) => s.albumUid === albumUid);
  }

  private findIndex(name: string): number {
    const t = name.trim();
    if (!t) return -1;
    const exact = this.installedSkills.findIndex((s) => s.name === t);
    return exact >= 0 ? exact : this.installedSkills.findIndex((s) => s.name.trim().toLowerCase() === t.toLowerCase());
  }

  private dirNameOf(rec: InstalledSkillRecord): string {
    const s = rec.directoryName?.trim();
    return s && isSafeStoredDirectoryName(s) ? s : safeDirectoryName(rec.name);
  }

  private async isShared(dirPath: string, dirName: string): Promise<boolean> {
    const [tp, td] = [await normPath(dirPath), dirName.toLowerCase()];
    for (const o of this.installedSkills) {
      if (this.dirNameOf(o).toLowerCase() === td || (tp && (await normPath(o.directoryPath)) === tp)) return true;
    }
    return false;
  }

  private async isOwnedDir(cand: string): Promise<boolean> {
    const child = cand.trim() ? path.basename(cand.trim()) : "";
    if (!child || !isSafeStoredDirectoryName(child)) return false;
    const [rootStd, parentStd] = await Promise.all([
      realpath(this.skillsDir).catch(() => this.skillsDir),
      realpath(path.dirname(cand.trim())).catch(() => path.resolve(path.dirname(cand.trim()))),
    ]);
    return parentStd === rootStd && path.join(rootStd, child).toLowerCase() !== (await normPath(this.manifestFile));
  }

  private async removeOwned(p: string): Promise<void> {
    if (await this.isOwnedDir(p)) await rm(p, { recursive: true, force: true }).catch(() => {});
  }

  private async removeIfUnshared(rec: InstalledSkillRecord): Promise<void> {
    const dirName = this.dirNameOf(rec);
    if (await this.isShared(rec.directoryPath, dirName)) return;
    await this.removeOwned(rec.directoryPath);
    const named = path.join(this.skillsDir, dirName);
    if ((await normPath(named)) !== (await normPath(rec.directoryPath))) await this.removeOwned(named);
  }

  private async upsertCandidates(cands: readonly InstalledSkillCandidate[]): Promise<void> {
    const nowIso = toIsoTimestampUtc(new Date());
    const orphans: Array<{ path: string; dirName: string; repl: string }> = [];
    for (const c of cands) {
      const idx = this.findIndex(c.name);
      const prev = idx >= 0 ? this.installedSkills[idx]! : null;
      const next: InstalledSkillRecord = { ...c, id: c.name, installedAt: nowIso, enabled: prev ? prev.enabled : true };
      if (prev) {
        this.installedSkills[idx] = next;
        const prevDir = this.dirNameOf(prev);
        if (prevDir.toLowerCase() !== c.directoryName.toLowerCase()) orphans.push({ path: prev.directoryPath, dirName: prevDir, repl: c.directoryPath });
      } else {
        this.installedSkills.push(next);
      }
    }
    for (const o of orphans) {
      if (!(await this.isShared(o.path, o.dirName)) && (await normPath(o.path)) !== (await normPath(o.repl)) && !(await isSameInode(o.path, o.repl))) {
        await this.removeOwned(o.path);
      }
    }
    sortByName(this.installedSkills);
  }

  private async loadManifest(): Promise<InstalledSkillRecord[]> {
    const parsed = await readJsonFile<unknown>(this.manifestFile);
    if (!Array.isArray(parsed)) return [];
    const str = (v: unknown, fb = "") => (typeof v === "string" ? v : fb);
    const opt = (v: unknown) => (typeof v === "string" ? v : null);
    const out: InstalledSkillRecord[] = [];
    for (const entry of parsed) {
      const o = asRecord(entry);
      const name = str(o?.name);
      if (!o || !name) continue;
      let installedAt: string;
      try {
        installedAt = toIsoTimestampUtc(typeof o.installedAt === "string" ? o.installedAt : new Date());
      } catch {
        installedAt = toIsoTimestampUtc(new Date());
      }
      out.push({
        id: name, name, description: str(o.description), version: str(o.version, "latest"),
        namespace: str(o.namespace), spaceName: str(o.spaceName), albumUid: opt(o.albumUid), albumName: opt(o.albumName),
        installedAt, enabled: typeof o.enabled === "boolean" ? o.enabled : true,
        directoryPath: str(o.directoryPath), directoryName: opt(o.directoryName),
      });
    }
    return sortByName(out);
  }

  private async syncActiveSymlinks(): Promise<void> {
    await Promise.all([mkdir(this.skillsDir, { recursive: true }), mkdir(this.activeDir, { recursive: true })]);
    const sameParent = path.dirname(this.skillsDir) === path.dirname(this.activeDir);
    const folder = path.basename(this.skillsDir);
    const desired = new Map<string, string>();
    for (const rec of this.installedSkills) {
      if (!rec.enabled) continue;
      const safeName = this.dirNameOf(rec);
      const namedDir = path.join(this.skillsDir, safeName);
      const resolved = (await isDir(namedDir))
        ? namedDir
        : (await this.isOwnedDir(rec.directoryPath)) && (await isDir(rec.directoryPath)) ? path.resolve(rec.directoryPath) : null;
      if (!resolved) continue;
      desired.set(safeName, this.platform === "win32" ? path.resolve(resolved) : sameParent ? `../${folder}/${path.basename(resolved)}` : path.resolve(resolved));
    }
    for (const e of await readdir(this.activeDir).catch(() => [])) {
      if (!desired.has(e)) await rm(path.join(this.activeDir, e), { recursive: true, force: true }).catch(() => {});
    }
    const linkType = this.platform === "win32" ? "junction" : "dir";
    const errors: string[] = [];
    for (const [safeName, target] of desired) {
      const linkPath = path.join(this.activeDir, safeName);
      if ((await readlink(linkPath).catch(() => null)) === target) continue;
      if (await lstat(linkPath).then(() => true, () => false)) await rm(linkPath, { recursive: true, force: true });
      try {
        await symlink(target, linkPath, linkType);
      } catch (err) {
        errors.push(`${safeName}: ${errorMessage(err)}`);
      }
    }
    this.lastSyncErrors = errors;
    if (errors.length > 0) this.emit("symlink_error", { errors });
  }
}
