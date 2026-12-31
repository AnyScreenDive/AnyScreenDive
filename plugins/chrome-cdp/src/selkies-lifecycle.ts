import fs from "node:fs/promises";
import { OspPluginError } from "@anyscreendive/protocol";
import { toUtcIsoSecond, type BrowserInstanceRecord } from "./browser-discovery.ts";
import {
  cleanStaleSingletonLocks,
  hasExactSelkiesSubfolderArg,
  isPidAlive,
  listSystemProcesses,
  probeLiveManagedChrome,
  spawnManagedChromeProcess,
  type ManagedChromeRuntime,
  type ManagedSubprocess,
} from "./process-safety.ts";
import { isSelkiesDisabledByEnv, resolveCachedOrEnvSelkiesBinary } from "./selkies-runtime.ts";
import {
  buildSelkiesBasePath,
  createReattachedSelkiesHandle,
  isOwnedNonSymlinkDir,
  probeSelkiesHttp,
  runSelkiesResizeWithRetry,
  tryStartSelkiesWayland,
  type SelkiesWaylandHandle,
} from "./selkies-session.ts";
import type { ManagedProcessHandle } from "./session-state.ts";

export async function verifyReattachedSelkies(
  opts: {
    readonly deviceId: string;
    readonly port: number;
    readonly pid?: number;
    readonly xdgRuntimeDir: string;
  },
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!opts.pid || opts.pid <= 1 || !isPidAlive(opts.pid)) return false;
  if (!(await isOwnedNonSymlinkDir(opts.xdgRuntimeDir))) return false;
  const procs = await listSystemProcesses(platform);
  if (!procs) return false;
  const row = procs.find((r) => r.pid === opts.pid);
  if (
    !row ||
    !row.command.includes("selkies") ||
    !hasExactSelkiesSubfolderArg(row.command, opts.deviceId) ||
    !/(?:^|\s)--enable-resize=true(?:\s|$)/.test(row.command)
  ) {
    return false;
  }
  return probeSelkiesHttp(opts.port, buildSelkiesBasePath(opts.deviceId));
}

export async function tryReattachSelkies(opts: {
  readonly deviceId: string;
  readonly persisted: ManagedChromeRuntime;
  readonly pluginDataDir?: string;
}): Promise<SelkiesWaylandHandle | null> {
  if (isSelkiesDisabledByEnv()) return null;
  if (!opts.persisted.selkiesPort || !opts.persisted.xdgRuntimeDir) return null;
  const ok = await verifyReattachedSelkies({
    deviceId: opts.deviceId,
    port: opts.persisted.selkiesPort,
    pid: opts.persisted.selkiesPid,
    xdgRuntimeDir: opts.persisted.xdgRuntimeDir,
  });
  if (!ok) return null;
  return createReattachedSelkiesHandle({
    deviceId: opts.deviceId,
    port: opts.persisted.selkiesPort,
    pid: opts.persisted.selkiesPid,
    xdgRuntimeDir: opts.persisted.xdgRuntimeDir,
    waylandDisplay: opts.persisted.waylandDisplay,
    binaryPath: opts.pluginDataDir ? (resolveCachedOrEnvSelkiesBinary(opts.pluginDataDir) ?? undefined) : undefined,
  });
}

export function buildChromeRuntimeSnapshot(opts: {
  readonly pid: number;
  readonly cdpPort: number;
  readonly userDataDir: string;
  readonly selkies: SelkiesWaylandHandle | null;
}): ManagedChromeRuntime {
  const sk = opts.selkies;
  return {
    pid: opts.pid,
    cdpPort: opts.cdpPort,
    userDataDir: opts.userDataDir,
    updatedAt: toUtcIsoSecond(Date.now()),
    ...(sk
      ? {
          selkiesPort: sk.port,
          selkiesPid: sk.pid,
          xdgRuntimeDir: sk.xdgRuntimeDir,
          waylandDisplay: sk.waylandDisplay,
        }
      : {}),
  };
}

/**
 * Resizes Selkies compositor before committing session dims.
 * - Pure control viewer (`hasControlViewer && !hasMediaViewer`): Selkies CLI returns `"None"`
 *   while an iframe owns WebRTC manual resolution, so tolerate it quietly.
 * - Whenever `hasMediaViewer` is active (including mixed `control + media`) or headless AI mode:
 *   require compositor confirmation (via Selkies CLI or Wayland screen probe) before committing
 *   dimensions/generation, failing closed with HTTP 503 on desync.
 */
export async function resizeSelkiesCompositor(opts: {
  readonly deviceId: string;
  readonly selkies: SelkiesWaylandHandle;
  readonly width: number;
  readonly height: number;
  readonly hasControlViewer: boolean;
  readonly hasMediaViewer?: boolean;
  readonly confirmCompositorSize?: (width: number, height: number) => Promise<boolean>;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly logger: { info(msg: string): void };
}): Promise<"applied" | "aborted"> {
  if (opts.hasControlViewer && !opts.hasMediaViewer) {
    const ok = await opts.selkies.resize(opts.width, opts.height).catch(() => false);
    if (opts.signal.aborted) return "aborted";
    if (!ok) {
      opts.logger.info(
        `Selkies resize ${opts.width}x${opts.height} deferred to control viewer for ${opts.deviceId}`,
      );
    }
    return "applied";
  }
  const ok = await runSelkiesResizeWithRetry(
    async () => {
      const cliOk = await opts.selkies.resize(opts.width, opts.height).catch(() => false);
      if (cliOk) return true;
      if (opts.hasControlViewer && opts.confirmCompositorSize) {
        return opts.confirmCompositorSize(opts.width, opts.height).catch(() => false);
      }
      return false;
    },
    { retryWindowMs: 4_000, backoffMs: 200, signal: opts.signal },
  );
  if (opts.signal.aborted) return "aborted";
  if (!ok) {
    throw new OspPluginError({
      status: 503,
      errorCode: "SERVICE_UNAVAILABLE",
      message: `Selkies resize to ${opts.width}x${opts.height} failed for ${opts.deviceId}`,
      generation: opts.generation,
    });
  }
  return "applied";
}

export function buildLegacySelkiesCleanup(
  deviceId: string,
  persisted: ManagedChromeRuntime | null | undefined,
): (() => Promise<void>) | null {
  if (!persisted || (!persisted.selkiesPid && !persisted.xdgRuntimeDir)) return null;
  if (!persisted.xdgRuntimeDir) return null;
  const legacyHandle = createReattachedSelkiesHandle({
    deviceId,
    port: persisted.selkiesPort ?? 0,
    pid: persisted.selkiesPid,
    xdgRuntimeDir: persisted.xdgRuntimeDir,
    waylandDisplay: persisted.waylandDisplay,
  });
  return () => legacyHandle.stop();
}

export interface AcquiredChromeRuntime {
  readonly procHandle: ManagedProcessHandle<ManagedSubprocess>;
  readonly cdpPort: number;
  readonly selkies: SelkiesWaylandHandle | null;
  readonly backend: "selkies" | "screencast";
  readonly legacySelkiesCleanup?: (() => Promise<void>) | null;
}

export async function acquireOrLaunchChromeRuntime(opts: {
  readonly record: BrowserInstanceRecord;
  readonly backend: "selkies" | "screencast";
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pluginDataDir?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly isCancelled: () => boolean;
  readonly logger: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  readonly readRuntime: () => Promise<ManagedChromeRuntime | null>;
  readonly writeRuntime: (runtime: ManagedChromeRuntime | null) => Promise<void>;
  readonly onProcessProgress: (proc: ManagedProcessHandle<ManagedSubprocess>, cdpPort: number | null) => void;
  readonly terminateOwnedProcess: (proc: ManagedProcessHandle<ManagedSubprocess>) => Promise<void>;
}): Promise<AcquiredChromeRuntime | null> {
  if (opts.isCancelled()) return null;
  await fs.mkdir(opts.record.userDataDirPath, { recursive: true, mode: 0o700 });
  await fs.chmod(opts.record.userDataDirPath, 0o700).catch(() => {});
  if (opts.isCancelled()) return null;

  let backend = opts.backend;
  let selkies: SelkiesWaylandHandle | null = null;
  const stopLocalSelkies = async () => {
    const sk = selkies;
    selkies = null;
    if (sk) await sk.stop().catch(() => {});
  };

  const persisted = await opts.readRuntime();
  if (opts.isCancelled()) return null;
  if (persisted && (await probeLiveManagedChrome(persisted))) {
    if (opts.isCancelled()) return null;
    opts.logger.info(`Re-attaching to live Chrome ${opts.record.id} (pid=${persisted.pid}, port=${persisted.cdpPort})`);
    const reattached = !isSelkiesDisabledByEnv()
      ? await tryReattachSelkies({ deviceId: opts.record.id, persisted, pluginDataDir: opts.pluginDataDir })
      : null;
    if (opts.isCancelled()) {
      await reattached?.stop().catch(() => {});
      return null;
    }
    let legacySelkiesCleanup: (() => Promise<void>) | null = null;
    if (reattached) {
      selkies = reattached;
      backend = "selkies";
    } else {
      legacySelkiesCleanup = buildLegacySelkiesCleanup(opts.record.id, persisted);
      if (backend === "selkies") {
        opts.logger.warn(`Live Chrome ${opts.record.id} has no compatible Selkies session; keeping CDP screencast until restart`);
        backend = "screencast";
      }
    }
    const procHandle: ManagedProcessHandle<ManagedSubprocess> = { pid: persisted.pid, proc: null, ownership: "reattached" };
    opts.onProcessProgress(procHandle, persisted.cdpPort);
    return { procHandle, cdpPort: persisted.cdpPort, selkies, backend, legacySelkiesCleanup };
  }
  if (persisted) {
    await buildLegacySelkiesCleanup(opts.record.id, persisted)?.().catch(() => {});
  }

  const clean = await cleanStaleSingletonLocks(opts.record.userDataDirPath);
  if (opts.isCancelled()) return null;
  if (!clean.cleaned) {
    const detail = clean.reason === "owner_alive" ? `owner pid=${clean.ownerPid} alive` : "probe uncertain";
    throw new Error(`Cannot start Chrome for ${opts.record.id}: Singleton lock held (${detail})`);
  }

  if (backend === "selkies" && opts.pluginDataDir) {
    selkies = await tryStartSelkiesWayland({
      pluginDataDir: opts.pluginDataDir,
      deviceId: opts.record.id,
      userDataDir: opts.record.userDataDirPath,
      width: opts.viewportWidth,
      height: opts.viewportHeight,
      logger: opts.logger,
      signal: opts.signal,
    });
    if (opts.isCancelled()) {
      await stopLocalSelkies();
      return null;
    }
    if (selkies) {
      await opts.writeRuntime(
        buildChromeRuntimeSnapshot({ pid: 0, cdpPort: 0, userDataDir: opts.record.userDataDirPath, selkies }),
      ).catch(() => {});
    } else {
      backend = "screencast";
    }
  }
  if (opts.isCancelled()) {
    await stopLocalSelkies();
    await opts.writeRuntime(null).catch(() => {});
    return null;
  }

  const launched = await spawnManagedChromeProcess({
    browserPath: opts.record.browserPath,
    userDataDir: opts.record.userDataDirPath,
    profileDirectory: opts.record.profileDirectory,
    viewportWidth: opts.viewportWidth,
    viewportHeight: opts.viewportHeight,
    headless: opts.record.headless,
    wayland: backend === "selkies" && selkies
      ? { xdgRuntimeDir: selkies.xdgRuntimeDir, waylandDisplay: selkies.waylandDisplay }
      : null,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    logger: opts.logger,
    onSpawned: (proc) => {
      opts.onProcessProgress({ pid: proc.pid ?? 0, proc, ownership: "owned" }, null);
    },
  }).catch(async (err) => {
    await stopLocalSelkies();
    await opts.writeRuntime(null).catch(() => {});
    throw err;
  });

  const procHandle: ManagedProcessHandle<ManagedSubprocess> = { pid: launched.pid, proc: launched.proc, ownership: "owned" };
  if (opts.isCancelled()) {
    await opts.terminateOwnedProcess(procHandle);
    await stopLocalSelkies();
    await opts.writeRuntime(null).catch(() => {});
    return null;
  }
  opts.onProcessProgress(procHandle, launched.cdpPort);
  await opts.writeRuntime(
    buildChromeRuntimeSnapshot({ pid: launched.pid, cdpPort: launched.cdpPort, userDataDir: opts.record.userDataDirPath, selkies }),
  );
  if (opts.isCancelled()) {
    await opts.terminateOwnedProcess(procHandle);
    await stopLocalSelkies();
    await opts.writeRuntime(null).catch(() => {});
    return null;
  }
  return { procHandle, cdpPort: launched.cdpPort, selkies, backend };
}
