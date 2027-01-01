/**
 * Resolves device-scoped plugin skills merged with enabled user global/local skills.
 * Never merges skills belonging to any other plugin. ZERO `process.env` reads.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OspSkillInline, PluginId } from "@anyscreendive/protocol";
import { loadBuiltinSkills } from "../services/skills/skill-archive.ts";
import { readJsonFile } from "../shared/utils.ts";
import type { PiRuntime } from "./pi-chunk.ts";

export interface PluginSkillsBundle {
  readonly pluginId: PluginId;
  readonly skillsDir?: string;
  readonly skills?: readonly OspSkillInline[];
}

export interface ResolvedSessionSkills {
  readonly skillNames: string[];
  readonly loadedSkills: ReturnType<PiRuntime["loadSkillsFromDir"]>["skills"];
  readonly inlineSkillDir: string | null;
}

interface LocalSkillsStateLike {
  readonly importDirs?: readonly string[];
  readonly disabledNames?: readonly string[];
}

import { isPathInsideDir } from "./session-persistence.ts";

function buildInlineSkillDir(baseDir: string, pluginId: PluginId, sessionId: string): string {
  return path.join(baseDir, "_inline-skills", `${pluginId}-${sessionId}`);
}

export async function resolveSessionSkills(opts: {
  readonly runtime: PiRuntime;
  readonly sessionDir: string;
  readonly dataRoot: string;
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly platform?: string;
  readonly bundle: PluginSkillsBundle | null;
  readonly allowedDeviceSkills?: readonly string[];
  readonly filterSessionSkill?: (skillName: string, ctx: { pluginId: PluginId; platform: string; source: "plugin" | "user" }) => boolean;
}): Promise<ResolvedSessionSkills> {
  const skillNames: string[] = [];
  const seen = new Set<string>();
  const loadedSkills: ReturnType<PiRuntime["loadSkillsFromDir"]>["skills"] = [];
  const deviceAllowSet = opts.allowedDeviceSkills ? new Set(opts.allowedDeviceSkills) : null;
  const platform = opts.platform ?? "";
  const isAllowed = (name: string, source: "plugin" | "user") =>
    !opts.filterSessionSkill || opts.filterSessionSkill(name, { pluginId: opts.pluginId, platform, source });
  let inlineSkillDir: string | null = null;

  const ingestDir = (dir: string, source: "plugin" | "user", allowFilter?: ReadonlySet<string> | null, denyFilter?: ReadonlySet<string>) => {
    try {
      const loaded = opts.runtime.loadSkillsFromDir({ dir, source });
      for (const item of loaded.skills ?? []) {
        const name = item?.name;
        if (!name || seen.has(name)) continue;
        if (allowFilter && !allowFilter.has(name)) continue;
        if (denyFilter && denyFilter.has(name)) continue;
        if (!isAllowed(name, source)) continue;
        seen.add(name);
        skillNames.push(name);
        loadedSkills.push(item);
      }
    } catch {
      // Ignore unreadable optional skill directory.
    }
  };

  if (opts.bundle && opts.bundle.pluginId === opts.pluginId) {
    if (opts.bundle.skillsDir) {
      ingestDir(opts.bundle.skillsDir, "plugin", deviceAllowSet);
    }
    if (opts.bundle.skills?.length) {
      const filtered = opts.bundle.skills.filter(
        (s) => (!deviceAllowSet || deviceAllowSet.has(s.name)) && isAllowed(s.name, "plugin"),
      );
      if (filtered.length > 0) {
        const inlineRoot = path.join(opts.sessionDir, "_inline-skills");
        const targetDir = buildInlineSkillDir(opts.sessionDir, opts.pluginId, opts.sessionId);
        if (!isPathInsideDir(targetDir, inlineRoot)) {
          throw new Error(`Resolved inline skill dir escapes '${inlineRoot}'`);
        }
        await mkdir(targetDir, { recursive: true, mode: 0o700 });
        for (const inline of filtered) {
          const safeName = inline.name.replace(/[^A-Za-z0-9._-]/g, "_");
          const skillFolder = path.join(targetDir, safeName);
          await mkdir(skillFolder, { recursive: true });
          await writeFile(path.join(skillFolder, "SKILL.md"), inline.markdown, "utf8");
        }
        inlineSkillDir = targetDir;
        ingestDir(targetDir, "plugin", deviceAllowSet);
      }
    }
  }

  // Merge user-installed active skills and enabled local imported skill directories.
  const skillsRoot = path.join(opts.dataRoot, "skills");
  ingestDir(path.join(skillsRoot, "active"), "user");

  const localState = await readJsonFile<LocalSkillsStateLike>(path.join(skillsRoot, "local-state.json"));
  const importDirs = Array.isArray(localState?.importDirs)
    ? localState.importDirs.filter((d): d is string => typeof d === "string" && d.length > 0)
    : [];
  if (importDirs.length > 0) {
    const disabledSet = new Set(
      Array.isArray(localState?.disabledNames)
        ? localState.disabledNames.filter((n): n is string => typeof n === "string" && n.length > 0)
        : [],
    );
    const localDocs = await loadBuiltinSkills(importDirs);
    const enabledNames = new Set(localDocs.map((s) => s.name).filter((n) => !disabledSet.has(n)));
    for (const dir of importDirs) {
      ingestDir(dir, "user", enabledNames, disabledSet);
    }
  }

  return { skillNames, loadedSkills, inlineSkillDir };
}
