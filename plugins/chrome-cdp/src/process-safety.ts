import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { execa } from "execa";
import treeKill from "tree-kill";

export const DEFAULT_PROXY_BYPASS = "localhost;127.0.0.1;[::1];<-loopback>";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly command: string;
}

export interface ManagedChromeRuntime {
  readonly pid: number;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly updatedAt: string;
}

export type LockCleanResult =
  | { readonly cleaned: true; readonly removed: string[] }
  | { readonly cleaned: false; readonly reason: "owner_alive" | "probe_uncertain"; readonly ownerPid?: number };

export function isPidAlive(pidOrGroup: number): boolean {
  if (!Number.isInteger(pidOrGroup) || pidOrGroup === 0) return false;
  try {
    process.kill(pidOrGroup, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function isChildAlive(child: ChildProcess, platform: NodeJS.Platform = process.platform): boolean {
  if (child.exitCode === null && child.signalCode == null) return true;
  return Boolean(child.pid && platform !== "win32" && isPidAlive(-child.pid));
}

async function waitUntilDead(alive: () => boolean, timeoutMs: number, pollMs = 40): Promise<void> {
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline && alive()) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, pollMs);
      t.unref?.();
    });
  }
}

export function killChildTree(child: ChildProcess, platform: NodeJS.Platform, sig: NodeJS.Signals): void {
  if (platform === "win32") {
    if (child.pid) treeKill(child.pid, "SIGKILL", () => {});
    else {
      try {
        child.kill();
      } catch {}
    }
    return;
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {}
  }
  try {
    child.kill(sig);
  } catch {}
}

export async function terminateChildTreeAsync(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  killTimeoutMs = 1_500,
): Promise<void> {
  if (!isChildAlive(child, platform)) return;
  const alive = () => isChildAlive(child, platform);
  killChildTree(child, platform, "SIGTERM");
  await waitUntilDead(alive, Math.max(platform === "win32" ? 200 : 50, killTimeoutMs), 40);
  if (platform !== "win32" && alive()) {
    killChildTree(child, platform, "SIGKILL");
    await waitUntilDead(alive, 250, 30);
  }
}

export async function listSystemProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessRow[] | null> {
  if (platform === "win32") {
    const res = await execa(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
      ],
      { timeout: 5_000, maxBuffer: 8 * 1024 * 1024, reject: false },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(res.stdout);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const rows: ProcessRow[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const pid = Number(rec.ProcessId);
        const ppid = Number(rec.ParentProcessId ?? 0);
        const command = typeof rec.CommandLine === "string" ? rec.CommandLine : "";
        if (Number.isInteger(pid) && pid > 0) rows.push({ pid, ppid: Number.isInteger(ppid) ? ppid : 0, pgid: pid, command });
      }
      return rows;
    } catch {
      return null;
    }
  }
  const res = await execa("ps", ["-eo", "pid=,ppid=,pgid=,command="], {
    timeout: 4_000,
    maxBuffer: 8 * 1024 * 1024,
    reject: false,
  });
  if (res.exitCode !== 0) return null;
  const rows: ProcessRow[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] ?? "" });
  }
  return rows;
}

export function hasExactUserDataDirArg(command: string, userDataDir: string): boolean {
  const cleanDir = path.resolve(userDataDir).replace(/[\\/]+$/, "");
  if (!cleanDir) return false;
  const needle = `--user-data-dir=${cleanDir}`;
  const quotedNeedle = `--user-data-dir="${cleanDir}"`;
  for (const candidate of [needle, quotedNeedle]) {
    let pos = 0;
    while (pos < command.length) {
      const idx = command.indexOf(candidate, pos);
      if (idx < 0) break;
      const before = idx === 0 ? "" : command[idx - 1] ?? "";
      const after = command.slice(idx + candidate.length);
      if ((!before || /\s/.test(before)) && (!after || /^\s/.test(after) || /^[\\/]+(?:\s|$)/.test(after))) {
        return true;
      }
      pos = idx + candidate.length;
    }
  }
  return false;
}

/** Parses Chrome POSIX SingletonLock symlink target (`<hostname>-<pid>`). */
export function parseSingletonLockTarget(target: string): number | null {
  const match = /-(\d+)$/.exec(target.trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

/**
 * Deletes Chrome `Singleton*` locks ONLY after proving their owner PID is dead
 * and no live browser process references the exact `--user-data-dir`.
 */
export async function cleanStaleSingletonLocks(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<LockCleanResult> {
  const lockNames = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;
  const present = lockNames.filter((name) => {
    try {
      return existsSync(path.join(userDataDir, name));
    } catch {
      return false;
    }
  });
  const lockPath = path.join(userDataDir, "SingletonLock");
  let lockExists = false;
  let ownerPid: number | null = null;
  try {
    const target = await fs.readlink(lockPath);
    lockExists = true;
    ownerPid = parseSingletonLockTarget(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EINVAL") {
      // Exists as a regular file rather than symlink (e.g., Windows lock file).
      lockExists = true;
    } else if (code !== "ENOENT") {
      return { cleaned: false, reason: "probe_uncertain" };
    }
  }

  if (ownerPid !== null && isPidAlive(ownerPid)) {
    return { cleaned: false, reason: "owner_alive", ownerPid };
  }

  const procs = await listSystemProcesses(platform);
  if (procs === null) {
    if (lockExists || present.length > 0) return { cleaned: false, reason: "probe_uncertain" };
    return { cleaned: true, removed: [] };
  }

  const liveHolder = procs.find(
    (r) =>
      r.pid > 1 &&
      r.pid !== process.pid &&
      /chrome|chromium|msedge|edge|headless_shell/i.test(r.command) &&
      hasExactUserDataDirArg(r.command, userDataDir),
  );
  if (liveHolder) {
    return { cleaned: false, reason: "owner_alive", ownerPid: liveHolder.pid };
  }

  const removed: string[] = [];
  for (const name of lockNames) {
    const full = path.join(userDataDir, name);
    try {
      await fs.unlink(full);
      removed.push(name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // Ignore residual missing files; other errors mean lock stayed untouched.
      }
    }
  }
  return { cleaned: true, removed };
}

/** Direct loopback HTTP GET bypassing HTTP_PROXY/HTTPS_PROXY env vars. */
export function directLoopbackJsonGet(urlStr: string, timeoutMs = 2_500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "::1") {
      reject(new Error(`Refusing non-loopback CDP endpoint: ${url.hostname}`));
      return;
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status} from ${urlStr}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Loopback GET timed out after ${timeoutMs}ms: ${urlStr}`));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Verifies whether a previously persisted managed Chrome instance is still alive and responsive. */
export async function probeLiveManagedChrome(
  runtime: ManagedChromeRuntime,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!Number.isInteger(runtime.cdpPort) || runtime.cdpPort <= 0) return false;
  if (runtime.pid > 1 && !isPidAlive(runtime.pid)) return false;
  const procs = await listSystemProcesses(platform);
  if (procs !== null && runtime.pid > 1) {
    const row = procs.find((r) => r.pid === runtime.pid);
    if (!row || !hasExactUserDataDirArg(row.command, runtime.userDataDir)) return false;
  }
  try {
    const version = await directLoopbackJsonGet(`http://127.0.0.1:${runtime.cdpPort}/json/version`, 1_500);
    return Boolean(version && typeof version === "object" && "webSocketDebuggerUrl" in version);
  } catch {
    return false;
  }
}

export function buildManagedChromeLaunchArgs(opts: {
  userDataDir: string;
  profileDirectory?: string;
  viewportWidth: number;
  viewportHeight: number;
  headless?: boolean;
  platform?: NodeJS.Platform;
  initialUrl?: string;
}): string[] {
  const platform = opts.platform ?? process.platform;
  return [
    ...(opts.headless !== false ? ["--headless=new"] : []),
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    `--user-data-dir=${opts.userDataDir}`,
    `--profile-directory=${opts.profileDirectory || "Default"}`,
    `--window-size=${opts.viewportWidth},${opts.viewportHeight}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--no-service-autorun",
    "--disable-sync",
    "--disable-dev-shm-usage",
    `--proxy-bypass-list=${DEFAULT_PROXY_BYPASS}`,
    ...(platform === "linux" ? ["--no-sandbox", "--disable-gpu-sandbox"] : []),
    opts.initialUrl || "about:blank",
  ];
}
