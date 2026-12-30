import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import writeFileAtomic from "write-file-atomic";
import { resolveRepoRoot } from "../config/paths.ts";

export interface SkillSyncOptions {
  readonly skillSourcePath?: string;
  readonly homeDir?: string;
  readonly targetRoots?: readonly string[];
  readonly skillName?: string;
}

export interface SkillSyncResult {
  readonly updated: string[];
  readonly unchanged: string[];
  readonly missingSource: boolean;
}

const DEFAULT_AGENT_ROOTS = [".claude", ".codex", ".agents", ".gemini"] as const;

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function syncSkillToAgentDirs(opts: SkillSyncOptions = {}): Promise<SkillSyncResult> {
  const skillName = opts.skillName ?? "anyscreendive";
  const srcPath =
    opts.skillSourcePath ?? path.join(resolveRepoRoot(import.meta.url), "skills", skillName, "SKILL.md");
  const srcBytes = await fsp.readFile(srcPath).catch(() => null);
  if (!srcBytes) {
    return { updated: [], unchanged: [], missingSource: true };
  }

  const srcHash = sha256Hex(srcBytes);
  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const roots = opts.targetRoots ?? DEFAULT_AGENT_ROOTS;
  const updated: string[] = [];
  const unchanged: string[] = [];

  for (const root of roots) {
    const destPath = path.join(homeDir, root, "skills", skillName, "SKILL.md");
    const existing = await fsp.readFile(destPath).catch(() => null);
    if (existing && sha256Hex(existing) === srcHash) {
      unchanged.push(destPath);
      continue;
    }
    const parentExists = await fsp
      .stat(path.join(homeDir, root))
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!parentExists) continue;
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await writeFileAtomic(destPath, srcBytes, {
      mode: 0o644,
      tmpfileCreated: () => {},
    }).catch(async () => {
      const tmp = path.join(path.dirname(destPath), `.SKILL.${process.pid}.${randomUUID()}.tmp`);
      await fsp.writeFile(tmp, srcBytes);
      await fsp.rename(tmp, destPath);
    });
    updated.push(destPath);
  }

  return { updated, unchanged, missingSource: false };
}
