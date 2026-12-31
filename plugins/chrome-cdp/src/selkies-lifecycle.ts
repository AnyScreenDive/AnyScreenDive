import { OspPluginError } from "@anyscreendive/protocol";
import { toUtcIsoSecond } from "./browser-discovery.ts";
import {
  hasExactSelkiesSubfolderArg,
  isPidAlive,
  listSystemProcesses,
  type ManagedChromeRuntime,
} from "./process-safety.ts";
import { isSelkiesDisabledByEnv, resolveCachedOrEnvSelkiesBinary } from "./selkies-runtime.ts";
import {
  buildSelkiesBasePath,
  createReattachedSelkiesHandle,
  isOwnedNonSymlinkDir,
  probeSelkiesHttp,
  runSelkiesResizeWithRetry,
  type SelkiesWaylandHandle,
} from "./selkies-session.ts";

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
 * - When a `mode=control` browser viewer is connected, Selkies CLI returns `"None"` because
 *   the iframe drives `setManualResolution`, so tolerate it quietly (info log only).
 * - Otherwise (AI/OSP headless mode), retry across Selkies' 3s teardown window and fail
 *   closed with HTTP 503 instead of silently desyncing OSP coordinates from Chrome.
 */
export async function resizeSelkiesCompositor(opts: {
  readonly deviceId: string;
  readonly selkies: SelkiesWaylandHandle;
  readonly width: number;
  readonly height: number;
  readonly hasControlViewer: boolean;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly logger: { info(msg: string): void };
}): Promise<"applied" | "aborted"> {
  if (opts.hasControlViewer) {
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
    () => opts.selkies.resize(opts.width, opts.height),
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
