import { readdir, stat } from "node:fs/promises";
import path from "node:path";

export interface MentionRunRef {
  readonly runId: string;
  readonly runDirectoryPath?: string | null;
  readonly platform?: string | null;
  readonly passed?: boolean | null;
}

export interface MentionDeviceRef {
  readonly label: string;
  readonly pluginId?: string | null;
  readonly deviceId: string;
  readonly platform?: string | null;
}

export interface MentionCaseFileRef {
  readonly path: string;
}

export interface MentionSources {
  readonly runs: readonly MentionRunRef[];
  readonly devices: readonly MentionDeviceRef[];
  readonly caseFiles?: readonly MentionCaseFileRef[];
}

export interface ResolveMentionsOptions {
  readonly prompt: string;
  readonly sources: MentionSources;
  readonly runsRoot?: string | null;
  readonly casesRoot?: string | null;
}

const TRAIL = /[\s,，.。;；:：!！?？)）\]】」}"'>]/;
const LEAD = /[\s(（\[【「{"',，;；:：]/;

function hasToken(token: string, text: string): boolean {
  for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + token.length)) {
    const end = i + token.length;
    if ((i === 0 || LEAD.test(text[i - 1]!)) && (end >= text.length || TRAIL.test(text[end]!))) return true;
  }
  return false;
}

function extractTokens(prefix: string, text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = text.indexOf(prefix); i !== -1; ) {
    if (i === 0 || LEAD.test(text[i - 1]!)) {
      let end = i + prefix.length;
      while (end < text.length && (!TRAIL.test(text[end]!) || text[end] === ".")) end += 1;
      let val = text.slice(i + prefix.length, end);
      while (val.length && TRAIL.test(val[val.length - 1]!)) val = val.slice(0, -1);
      if (val && !seen.has(val)) {
        seen.add(val);
        out.push(val);
      }
      i = text.indexOf(prefix, end);
    } else {
      i = text.indexOf(prefix, i + prefix.length);
    }
  }
  return out;
}

async function findRunDir(runId: string, runsRoot: string): Promise<string | null> {
  if (!runId || /[/\\]|\.\./.test(runId)) return null;
  const direct = path.join(runsRoot, runId);
  if (await stat(direct).then((s) => s.isDirectory(), () => false)) return direct;
  for (const d of await readdir(runsRoot, { withFileTypes: true }).catch(() => [])) {
    if (d.name.startsWith(".") || !d.isDirectory()) continue;
    const cand = path.join(runsRoot, d.name, runId);
    if (await stat(cand).then((s) => s.isDirectory(), () => false)) return cand;
  }
  return null;
}

export async function resolveMentionPrompt(opts: ResolveMentionsOptions): Promise<string> {
  const { prompt, sources } = opts;
  if (!prompt.includes("@")) return prompt;
  const lines: string[] = [];
  const seen = new Set<string>();
  const add = (key: string, line: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      lines.push(line);
    }
  };

  const runsById = new Map(sources.runs.map((r) => [r.runId, r]));
  for (const runId of extractTokens("@run:", prompt)) {
    const c = runsById.get(runId);
    const dir = c?.runDirectoryPath?.trim() || (opts.runsRoot ? await findRunDir(runId, opts.runsRoot) : null);
    const parts = [
      dir && `dir: ${dir}`,
      c?.platform && `platform: ${c.platform}`,
      typeof c?.passed === "boolean" && `passed: ${c.passed}`,
    ].filter(Boolean);
    if (parts.length) add(`run:${runId}`, `- @run:${runId} -> ${parts.join(", ")}`);
  }

  for (const dev of [...sources.devices].sort(
    (a, b) => Math.max(b.label.length, b.deviceId.length) - Math.max(a.label.length, a.deviceId.length),
  )) {
    const [label, id] = [dev.label.trim(), dev.deviceId.trim()];
    const tok = id
      ? label && hasToken(`@device:${label}`, prompt)
        ? `@device:${label}`
        : hasToken(`@device:${id}`, prompt)
          ? `@device:${id}`
          : null
      : null;
    if (tok) {
      add(
        `dev:${dev.pluginId ?? ""}:${id}`,
        `- ${tok} -> ${[dev.pluginId && `pluginId: ${dev.pluginId}`, `deviceId: ${id}`, dev.platform && `platform: ${dev.platform}`].filter(Boolean).join(", ")}`,
      );
    }
  }

  if (opts.casesRoot) {
    const root = path.resolve(opts.casesRoot);
    for (const p of extractTokens("@case:", prompt)) {
      if (!p || p.includes("..") || path.isAbsolute(p)) continue;
      const cand = path.resolve(root, p);
      if (cand.startsWith(`${root}${path.sep}`) && (await stat(cand).then((s) => s.isFile(), () => false))) {
        add(`case:${p}`, `- @case:${p} -> file: ${cand}`);
      }
    }
  }

  return lines.length ? `${prompt}\n\n<mentions>\n${lines.join("\n")}\n</mentions>` : prompt;
}
