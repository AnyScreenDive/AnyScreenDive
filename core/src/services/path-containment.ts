import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class PathContainmentError extends Error {
  readonly status = 403 as const;
  readonly code = "FORBIDDEN_PATH" as const;
  constructor(msg: string) {
    super(msg);
    this.name = "PathContainmentError";
  }
}

export const isPathContainmentError = (err: unknown): err is PathContainmentError => err instanceof PathContainmentError;

const isMissing = (err: unknown) => {
  const c = (err as NodeJS.ErrnoException).code;
  return c === "ENOENT" || c === "ENOTDIR";
};
const safeLstat = (p: string) => lstat(p).catch((e) => (isMissing(e) ? null : Promise.reject(e)));
const relSegs = (root: string, target: string) => {
  const r = path.relative(root, target);
  return r && r !== "." && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(path.sep).filter(Boolean) : [];
};

async function realAncestor(target: string): Promise<string> {
  const abs = path.resolve(target);
  const tail: string[] = [];
  for (let cur = abs; ; ) {
    try {
      const real = await realpath(cur);
      return tail.length ? path.join(real, ...tail) : real;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
}

async function resolveConfined(root: string, raw: string, label: string, allowRel: boolean) {
  const t = raw.trim();
  if (!t || t.includes("\0")) throw new PathContainmentError(`${label} is invalid.`);
  const realRoot = await realAncestor(root);
  const realTarget = await realAncestor(allowRel && !path.isAbsolute(t) ? path.resolve(realRoot, t) : path.resolve(t));
  const segs = relSegs(realRoot, realTarget);
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) throw new PathContainmentError(`Path escapes root: ${realTarget}`);
  let cur = realRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = await safeLstat(cur);
    if (!st) break;
    if (st.isSymbolicLink()) throw new PathContainmentError(`Symlink forbidden: ${seg}`);
  }
  return { canonical: path.join(realRoot, ...segs), segs };
}

export async function isContainedFile(rootDir: string, candidate: string): Promise<boolean> {
  try {
    const [root, target] = await Promise.all([realpath(rootDir), realpath(candidate)]);
    return relSegs(root, target).length > 0 && (await stat(target)).isFile();
  } catch {
    return false;
  }
}

export async function assertContainedRunDirectory(runsRoot: string, target: string, opts: { requireExisting?: boolean } = {}) {
  const { canonical, segs } = await resolveConfined(runsRoot, target, "Run directory", false);
  if (segs.length !== 2) throw new PathContainmentError(`Expected <serial>/<runId> (depth ${segs.length}).`);
  if (opts.requireExisting && !(await stat(canonical).then((s) => s.isDirectory(), () => false))) {
    throw new Error(`未找到报告目录：${canonical}`);
  }
  return canonical;
}

export async function assertContainedOutputPath(root: string, rawOutput: string): Promise<string> {
  const { canonical } = await resolveConfined(root, rawOutput, "Output path", true);
  const st = await safeLstat(canonical);
  if (st && (st.isSymbolicLink() || st.isDirectory())) throw new PathContainmentError(`Invalid output path: ${canonical}`);
  return canonical;
}
