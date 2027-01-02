import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import PQueue from "p-queue";
import { PARENT_WATCHDOG_ENV } from "@anyscreendive/protocol";
import { isContainedFile } from "../services/path-containment.ts";
import { loadRunCardFromDirectory } from "./run-card-loader.ts";
import {
  buildSkydiveEnv,
  computeCmdHash,
  resolveSkydiveDir,
  resolveSkydivePython,
  stopChildGracefully,
  type SkydiveChildRegistryHook,
  type SkydiveRunRequest,
} from "./runner-process.ts";

const reviewsByDir = new Map<string, PQueue>();
const reviewing = new Set<string>();

function getReviewQueue(runDir: string): PQueue {
  let queue = reviewsByDir.get(runDir);
  if (!queue) {
    const created = new PQueue({ concurrency: 1 });
    created.on("idle", () => {
      if (created.size === 0 && created.pending === 0 && reviewsByDir.get(runDir) === created) {
        reviewsByDir.delete(runDir);
      }
    });
    reviewsByDir.set(runDir, created);
    queue = created;
  }
  return queue;
}

export function getReviewingRunDirs(): ReadonlySet<string> {
  return reviewing;
}

export async function resolveReviewRun(runsDir: string, id: unknown): Promise<string> {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error("Specify a valid completed run ID");
  }
  const dir = path.resolve(runsDir, id);
  if (!(await lstat(dir).catch(() => null))?.isDirectory() ||
      !(await lstat(path.join(dir, "summary.json")).catch(() => null))?.isFile() ||
      !(await isContainedFile(dir, path.join(dir, "summary.json")))) {
    throw new Error("Completed run not found");
  }
  return dir;
}

export interface ExecutedWriteFramePair {
  readonly preFrame?: string;
  readonly postFrame?: string;
}

export interface ExecutedWriteFacts {
  readonly hasWriteAction: boolean;
  readonly attemptedWriteTools: string[];
  readonly frames: ExecutedWriteFramePair[];
}

function resolveContainedFrame(dir: string, raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const abs = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(dir, trimmed.replace(/\\/g, "/"));
  const rel = path.relative(dir, abs);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? abs : undefined;
}

/** Reads executed write-action facts and pre/post frame paths from a run's `summary.json`. */
export async function readExecutedWriteFacts(runDir: string): Promise<ExecutedWriteFacts | null> {
  if (!runDir.trim()) return null;
  const dir = path.resolve(runDir);
  const summaryPath = path.join(dir, "summary.json");
  if (
    !(await lstat(summaryPath).catch(() => null))?.isFile() ||
    !(await isContainedFile(dir, summaryPath))
  ) {
    return null;
  }
  let summary: Record<string, unknown>;
  try {
    summary = JSON.parse(await readFile(summaryPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const meta = summary.meta && typeof summary.meta === "object" ? (summary.meta as Record<string, unknown>) : {};
  const hasWriteAction =
    summary.has_write_action === true || summary.hasWriteAction === true || meta.has_write_action === true;
  const rawTools = Array.isArray(summary.attempted_write_tools)
    ? summary.attempted_write_tools
    : Array.isArray(summary.attemptedWriteTools)
      ? summary.attemptedWriteTools
      : Array.isArray(meta.attempted_write_tools)
        ? meta.attempted_write_tools
        : [];
  const attemptedWriteTools = [...new Set(rawTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0))];
  const frames: ExecutedWriteFramePair[] = [];
  const stages = Array.isArray(summary.stages) ? summary.stages : [];
  for (const rawStage of stages) {
    if (!rawStage || typeof rawStage !== "object") continue;
    const stage = rawStage as Record<string, unknown>;
    const entries = [
      ...(Array.isArray(stage.actions) ? stage.actions : []),
      ...(Array.isArray(stage.ticks) ? stage.ticks : []),
      stage,
    ];
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const preFrame = resolveContainedFrame(dir, rec.pre_frame_rel ?? rec.pre_frame ?? rec.preFramePath);
      const postFrame = resolveContainedFrame(dir, rec.post_frame_rel ?? rec.post_frame ?? rec.postFramePath);
      if (!preFrame && !postFrame) continue;
      frames.push({ ...(preFrame ? { preFrame } : {}), ...(postFrame ? { postFrame } : {}) });
      if (frames.length >= 4) break;
    }
    if (frames.length >= 4) break;
  }
  return { hasWriteAction, attemptedWriteTools, frames };
}

export async function assertWriteRetryAllowed(runsDir: string, id: string, allow?: boolean): Promise<void> {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error("Specify a valid completed run ID");
  }
  const dir = path.resolve(runsDir, id);
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) {
    throw new Error("Completed run not found");
  }
  const summaryPath = path.join(dir, "summary.json");
  if ((await lstat(summaryPath).catch(() => null))?.isFile() && (await isContainedFile(dir, summaryPath))) {
    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    if (!allow && (summary.has_write_action === true || summary.hasWriteAction === true)) {
      throw new Error("Retrying a run with write actions requires allowWriteRetry");
    }
    return;
  }
  const goalPath = path.join(dir, "goal.txt");
  const eventsPath = path.join(dir, "events.jsonl");
  const hasGoal = (await lstat(goalPath).catch(() => null))?.isFile() && (await isContainedFile(dir, goalPath));
  const hasEvents = (await lstat(eventsPath).catch(() => null))?.isFile() && (await isContainedFile(dir, eventsPath));
  if (!hasGoal && !hasEvents) {
    throw new Error("Completed run not found");
  }
  if (!allow && hasEvents) {
    const raw = await readFile(eventsPath, "utf8").catch(() => "");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let ev: { has_write_action?: boolean; hasWriteAction?: boolean };
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.has_write_action === true || ev.hasWriteAction === true) {
        throw new Error("Retrying a run with write actions requires allowWriteRetry");
      }
    }
  }
}

type ReviewOptions = Pick<SkydiveRunRequest, "runsDir" | "repoRoot" | "skydiveDir" | "pythonPath" | "baseEnv" | "signal"> & {
  readonly childRegistry?: SkydiveChildRegistryHook;
  readonly input: Record<string, unknown>;
};

export async function recordSkydiveReview(opts: ReviewOptions): Promise<Record<string, unknown>> {
  const { runId, retryRunId, segmentRunId, ...input } = opts.input;
  const dir = await resolveReviewRun(opts.runsDir, runId);
  return getReviewQueue(dir).add(async () => {
    const retryDir = retryRunId === undefined ? undefined : await resolveReviewRun(opts.runsDir, retryRunId);
    const segmentDir = segmentRunId === undefined ? undefined : await resolveReviewRun(opts.runsDir, segmentRunId);
    if (dir === retryDir || dir === segmentDir) throw new Error("A run cannot be merged into itself");
    const scratch = await mkdtemp(path.join(os.tmpdir(), "asd-review-"));
    const pinned = [dir, retryDir, segmentDir].filter((item): item is string => item !== undefined);
    for (const item of pinned) reviewing.add(item);
    try {
      const payload = path.join(scratch, "review.json");
      await writeFile(payload, JSON.stringify({ ...input, retry_dir: retryDir, segment_dir: segmentDir }), { mode: 0o600 });
      const cwd = resolveSkydiveDir(opts);
      const python = await resolveSkydivePython(opts.pythonPath, opts.repoRoot, process.platform, opts.baseEnv, cwd);
      const args = ["-m", "skydive_ext", "review", dir, "--payload-file", payload];
      opts.signal?.throwIfAborted();
      const detached = process.platform !== "win32";
      const child = execa(python, args, {
        cwd,
        env: { ...buildSkydiveEnv({ baseEnv: opts.baseEnv, skydiveDir: cwd, llm: { baseUrl: "", model: "" } }), [PARENT_WATCHDOG_ENV]: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached,
        reject: false,
        timeout: 30_000,
        cancelSignal: opts.signal,
      });
      const pid = child.pid;
      const pgid = detached ? pid : undefined;
      try {
        if (pid && opts.childRegistry) {
          try {
            const startToken = opts.childRegistry.probeStartToken
              ? await opts.childRegistry.probeStartToken(pid)
              : String(Date.now());
            if (startToken) {
              await opts.childRegistry.register({
                kind: "skydive",
                pid,
                ...(pgid !== undefined ? { pgid } : {}),
                startToken,
                cmdHash: computeCmdHash([python, ...args]),
              });
            }
          } catch (regErr) {
            await stopChildGracefully({
              pid,
              pgid,
              stdin: child.stdin,
              exitPromise: child,
              graceMs: 500,
            }).catch(() => {});
            throw regErr;
          }
        }
        const result = await child;
        opts.signal?.throwIfAborted();
        if (result.exitCode !== 0) throw new Error(result.stderr.trim().slice(0, 400) || "Run review failed");
        const output = JSON.parse(result.stdout) as Record<string, unknown>;
        const card = await loadRunCardFromDirectory(dir, {
          buildRunFileUrl: (id, rel) => `/api/v1/reports/${encodeURIComponent(id)}/artifacts/${rel}`,
        });
        return { ...output, ...(card ? { card } : {}) };
      } finally {
        child.stdin?.end();
        const exitRes = await child.catch(() => null);
        if (pgid && pgid > 1 && pgid !== process.pid && (opts.signal?.aborted || exitRes?.timedOut)) {
          try { process.kill(-pgid, "SIGKILL"); } catch {}
        }
        if (pid) await Promise.resolve(opts.childRegistry?.unregister(pid)).catch(() => {});
      }
    } finally {
      for (const item of pinned) reviewing.delete(item);
      await rm(scratch, { recursive: true, force: true });
    }
  }, { throwOnTimeout: true });
}
