import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import CDP from "chrome-remote-interface";
import { execa } from "execa";
import treeKill from "tree-kill";

export type ManagedSubprocess = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">;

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
  readonly selkiesPort?: number;
  readonly selkiesPid?: number;
  readonly xdgRuntimeDir?: string;
  readonly waylandDisplay?: string;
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

export function isChildAlive(child: ManagedSubprocess, platform: NodeJS.Platform = process.platform): boolean {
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

export function killChildTree(child: ManagedSubprocess, platform: NodeJS.Platform, sig: NodeJS.Signals): void {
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
  child: ManagedSubprocess,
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

const PROCESS_LIST_CACHE_TTL_MS = 250;
const processListCache = new Map<NodeJS.Platform, { readonly expiresAtMs: number; readonly rows: ProcessRow[] }>();
const processListInflight = new Map<NodeJS.Platform, Promise<ProcessRow[] | null>>();

export function parseLinuxProcStat(statText: string): { ppid: number; pgid: number } | null {
  const closeIdx = statText.lastIndexOf(")");
  if (closeIdx < 0) return null;
  const fields = statText.slice(closeIdx + 1).trim().split(/\s+/);
  if (fields.length < 3) return null;
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  if (!Number.isInteger(ppid) || ppid < 0 || !Number.isInteger(pgid) || pgid < 0) return null;
  return { ppid, pgid };
}

async function inspectLinuxProcPid(
  pid: number,
): Promise<{ readonly status: "found"; readonly row: ProcessRow } | { readonly status: "missing" } | { readonly status: "unavailable" }> {
  try {
    const [cmdlineBuf, statText] = await Promise.all([
      fs.readFile(`/proc/${pid}/cmdline`),
      fs.readFile(`/proc/${pid}/stat`, "utf8"),
    ]);
    const parsed = parseLinuxProcStat(statText);
    if (!parsed) return { status: "unavailable" };
    const command = cmdlineBuf
      .toString("utf8")
      .replace(/\0+$/, "")
      .split("\0")
      .filter((part) => part.length > 0)
      .join(" ");
    return { status: "found", row: { pid, ppid: parsed.ppid, pgid: parsed.pgid, command } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if ((code === "ENOENT" || code === "ESRCH") && existsSync("/proc/self/stat")) {
      return { status: "missing" };
    }
    return { status: "unavailable" };
  }
}

export async function readProcessRowByPid(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessRow | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "linux") {
    const probed = await inspectLinuxProcPid(pid);
    if (probed.status === "found") return probed.row;
    if (probed.status === "missing") return null;
  }
  const procs = await listSystemProcesses(platform);
  return procs?.find((r) => r.pid === pid) ?? null;
}

async function querySystemProcessesUncached(platform: NodeJS.Platform): Promise<ProcessRow[] | null> {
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

export async function listSystemProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessRow[] | null> {
  const cached = processListCache.get(platform);
  if (cached && Date.now() < cached.expiresAtMs) {
    return [...cached.rows];
  }
  const inflight = processListInflight.get(platform);
  if (inflight) {
    const rows = await inflight;
    return rows ? [...rows] : null;
  }
  const promise = querySystemProcessesUncached(platform)
    .then((rows) => {
      if (rows !== null) {
        processListCache.set(platform, { expiresAtMs: Date.now() + PROCESS_LIST_CACHE_TTL_MS, rows });
      }
      return rows;
    })
    .finally(() => {
      processListInflight.delete(platform);
    });
  processListInflight.set(platform, promise);
  const rows = await promise;
  return rows ? [...rows] : null;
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

export async function withCdpTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Verifies whether a previously persisted managed Chrome instance is still alive and responsive. */
export async function probeLiveManagedChrome(
  runtime: ManagedChromeRuntime,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!Number.isInteger(runtime.cdpPort) || runtime.cdpPort <= 0) return false;
  if (runtime.pid > 1) {
    if (!isPidAlive(runtime.pid)) return false;
    if (platform === "linux") {
      const probed = await inspectLinuxProcPid(runtime.pid);
      if (probed.status === "missing") return false;
      if (probed.status === "found") {
        if (!hasExactUserDataDirArg(probed.row.command, runtime.userDataDir)) return false;
      } else {
        const procs = await listSystemProcesses(platform);
        if (procs !== null) {
          const row = procs.find((r) => r.pid === runtime.pid);
          if (!row || !hasExactUserDataDirArg(row.command, runtime.userDataDir)) return false;
        }
      }
    } else {
      const procs = await listSystemProcesses(platform);
      if (procs !== null) {
        const row = procs.find((r) => r.pid === runtime.pid);
        if (!row || !hasExactUserDataDirArg(row.command, runtime.userDataDir)) return false;
      }
    }
  }
  try {
    const version = await withCdpTimeout(
      CDP.Version({ host: "127.0.0.1", port: runtime.cdpPort }),
      1_500,
      "CDP.Version",
    );
    return Boolean(version && typeof version.webSocketDebuggerUrl === "string");
  } catch {
    return false;
  }
}

function readProcFlag(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

export function hasExactSelkiesSubfolderArg(
  command: string,
  deviceId: string,
  opts: { readonly allowLegacy?: boolean } = {},
): boolean {
  const enc = encodeURIComponent(deviceId);
  const candidates = [
    `--subfolder=/stream/live/chrome-cdp/${enc}`,
    ...(opts.allowLegacy ? [`--subfolder=/stream/selkies/${enc}`] : []),
  ];
  return candidates.some((arg) => {
    const escaped = arg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(command);
  });
}

const SENSITIVE_ENV_KEY_RE =
  /(^|_)(TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|AUTH_KEY|ACCESS_KEY|SESSION_KEY)($|_)/i;

/** Removes Core/admin/credential env vars before spawning Chrome or Selkies. */
export function stripSensitiveEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith("ANYSCREENDIVE_")) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export async function safeRemoveOwnedDir(dirPath: string): Promise<void> {
  try {
    const st = await fs.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) return;
    await fs.rm(dirPath, { recursive: true, force: true });
  } catch {}
}

export async function killVerifiedProcess(row: ProcessRow, platform: NodeJS.Platform = process.platform): Promise<void> {
  const useGroup = platform !== "win32" && row.pgid === row.pid && row.pid > 1;
  const target = useGroup ? -row.pid : row.pid;
  const send = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(target, sig);
      return true;
    } catch {
      if (useGroup) {
        try {
          process.kill(row.pid, sig);
          return true;
        } catch {}
      }
      return false;
    }
  };
  if (!send(platform === "win32" ? "SIGKILL" : "SIGTERM")) return;
  if (platform !== "win32") {
    await waitUntilDead(() => isPidAlive(target) || isPidAlive(row.pid), 1_500, 40);
    if (isPidAlive(target) || isPidAlive(row.pid)) {
      send("SIGKILL");
      await waitUntilDead(() => isPidAlive(target) || isPidAlive(row.pid), 250, 30);
    }
  }
}

export async function cleanupPersistedChromeRuntime(
  deviceId: string,
  userDataDir: string,
  runtime: ManagedChromeRuntime | null,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!runtime) return;
  try {
    if (runtime.pid > 1) {
      const chromeRow = await readProcessRowByPid(runtime.pid, platform);
      if (chromeRow && hasExactUserDataDirArg(chromeRow.command, userDataDir)) {
        await killVerifiedProcess(chromeRow, platform);
      }
    }
    if (runtime.selkiesPid && runtime.selkiesPid > 1) {
      const selkiesRow = await readProcessRowByPid(runtime.selkiesPid, platform);
      if (
        selkiesRow &&
        selkiesRow.command.includes("selkies") &&
        hasExactSelkiesSubfolderArg(selkiesRow.command, deviceId, { allowLegacy: true })
      ) {
        await killVerifiedProcess(selkiesRow, platform);
      }
    }
  } finally {
    if (runtime.xdgRuntimeDir) {
      await safeRemoveOwnedDir(runtime.xdgRuntimeDir);
    }
  }
}

export function shouldDisableChromeSandbox(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { readonly disable: boolean; readonly reason: string } {
  if (platform !== "linux") return { disable: false, reason: "non_linux" };
  if (env.ANYSCREENDIVE_CHROME_FORCE_SANDBOX === "1") return { disable: false, reason: "forced_on" };
  if (env.ANYSCREENDIVE_CHROME_NO_SANDBOX === "1") return { disable: true, reason: "env_override" };
  if (process.geteuid?.() === 0) return { disable: true, reason: "root" };
  if (readProcFlag("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1") {
    return { disable: true, reason: "apparmor_restrict_unprivileged_userns" };
  }
  if (readProcFlag("/proc/sys/kernel/unprivileged_userns_clone") === "0") {
    return { disable: true, reason: "unprivileged_userns_clone_disabled" };
  }
  if (existsSync("/.dockerenv")) return { disable: true, reason: "dockerenv" };
  return { disable: false, reason: "default" };
}

export function mergeChromeDisableFeatures(args: readonly string[], features: readonly string[]): string[] {
  const merged = new Set<string>();
  for (const arg of args) {
    if (!arg.startsWith("--disable-features=")) continue;
    for (const item of arg.slice("--disable-features=".length).split(",")) {
      const trimmed = item.trim();
      if (trimmed) merged.add(trimmed);
    }
  }
  for (const feature of features) {
    const trimmed = feature.trim();
    if (trimmed) merged.add(trimmed);
  }
  if (merged.size === 0) return [...args];
  const flag = `--disable-features=${[...merged].join(",")}`;
  let emitted = false;
  const out: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--disable-features=")) {
      if (!emitted) {
        out.push(flag);
        emitted = true;
      }
    } else {
      out.push(arg);
    }
  }
  if (!emitted) out.push(flag);
  return out;
}

export function buildManagedChromeLaunchArgs(opts: {
  userDataDir: string;
  profileDirectory?: string;
  viewportWidth: number;
  viewportHeight: number;
  headless?: boolean;
  waylandKiosk?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  logger?: { warn(msg: string): void };
  initialUrl?: string;
}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const sandbox = shouldDisableChromeSandbox(platform, env);
  if (sandbox.disable) {
    opts.logger?.warn(`Launching Chromium with --no-sandbox (reason=${sandbox.reason})`);
  }
  const initialUrl = opts.initialUrl || "about:blank";
  const flags = mergeChromeDisableFeatures(
    [
      ...(opts.waylandKiosk
        ? [
            "--ozone-platform=wayland",
            "--enable-features=UseOzonePlatform",
            "--kiosk",
            "--test-type",
            "--disable-infobars",
            "--disable-session-crashed-bubble",
            "--hide-crash-restore-bubble",
            "--disable-gpu",
          ]
        : opts.headless !== false
          ? ["--headless=new"]
          : []),
      "--disable-smooth-scrolling",
      "--overscroll-history-navigation=0",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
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
      ...(platform === "linux" ? ["--password-store=basic"] : []),
      `--proxy-bypass-list=${DEFAULT_PROXY_BYPASS}`,
      ...(sandbox.disable ? ["--no-sandbox", "--disable-gpu-sandbox"] : []),
    ],
    ["OverscrollHistoryNavigation"],
  );
  return [...flags, initialUrl];
}

export async function spawnManagedChromeProcess(opts: {
  readonly browserPath: string;
  readonly userDataDir: string;
  readonly profileDirectory?: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly headless?: boolean;
  readonly wayland?: { readonly xdgRuntimeDir: string; readonly waylandDisplay: string } | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly logger?: { warn(msg: string): void };
  readonly onSpawned?: (proc: ManagedSubprocess) => void;
}): Promise<{ pid: number; cdpPort: number; proc: ManagedSubprocess }> {
  const useWayland = Boolean(opts.wayland);
  const args = buildManagedChromeLaunchArgs({
    userDataDir: opts.userDataDir,
    profileDirectory: opts.profileDirectory,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
    headless: useWayland ? false : opts.headless,
    waylandKiosk: useWayland,
    logger: opts.logger,
    initialUrl: "about:blank",
  });
  const proc = execa(opts.browserPath, args, {
    stdio: "ignore",
    detached: process.platform !== "win32",
    reject: false,
    cleanup: false,
    extendEnv: false,
    env: {
      ...stripSensitiveEnv(process.env),
      ...(opts.wayland
        ? {
            XDG_RUNTIME_DIR: opts.wayland.xdgRuntimeDir,
            WAYLAND_DISPLAY: opts.wayland.waylandDisplay,
            XCURSOR_THEME: "Adwaita",
            XCURSOR_SIZE: "48",
          }
        : {}),
    },
  });
  const sub: ManagedSubprocess = proc;
  opts.onSpawned?.(sub);
  let spawnError: Error | null = null;
  let exited = false;
  void proc.then(
    (res) => {
      exited = true;
      if (res.failed && res.isCanceled === false && !res.exitCode && res.cause instanceof Error) {
        spawnError = res.cause;
      }
    },
    (err) => {
      spawnError = err instanceof Error ? err : new Error(String(err));
      exited = true;
    },
  );

  const portFile = path.join(opts.userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + Math.max(3_000, opts.timeoutMs);
  while (Date.now() < deadline) {
    if (opts.signal.aborted) {
      await terminateChildTreeAsync(sub, process.platform, 1_500);
      throw new Error("Chrome launch aborted");
    }
    if (spawnError) throw spawnError;
    if (exited) throw new Error(`Chrome exited before exposing DevToolsActivePort (${opts.browserPath})`);
    try {
      const port = Number((await fs.readFile(portFile, "utf8")).split(/\r?\n/)[0]?.trim());
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        await withCdpTimeout(CDP.Version({ host: "127.0.0.1", port }), 1_500, "CDP.Version");
        return { pid: proc.pid ?? 0, cdpPort: port, proc: sub };
      }
    } catch {}
    await new Promise<void>((resolve) => {
      if (opts.signal.aborted) return resolve();
      const onAbort = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => { opts.signal.removeEventListener("abort", onAbort); resolve(); }, 100);
      t.unref?.();
      opts.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  await terminateChildTreeAsync(sub, process.platform, 1_500);
  throw new Error(`Timed out waiting for Chrome DevToolsActivePort after ${opts.timeoutMs}ms`);
}
