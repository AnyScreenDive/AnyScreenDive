import { accessSync, constants as fsConstants, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPidAlive } from "./process-safety.ts";

export const SELKIES_VERSION = "2.3.2";
export const INVALID_SELKIES_BIN_ERROR = "Configured ANYSCREENDIVE_SELKIES_BIN is missing or not executable";

export interface SelkiesLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error?(msg: string): void;
}

export type SelkiesRuntimeState = "ready" | "unavailable" | "disabled";

export function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Selkies is opt-in only: disabled by default on every platform unless
 * `ANYSCREENDIVE_CHROME_STREAM_BACKEND=selkies` is explicitly set.
 */
export function isSelkiesDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ANYSCREENDIVE_CHROME_STREAM_BACKEND?.trim().toLowerCase() !== "selkies";
}

export function getSelkiesRuntimeStatus(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly state: SelkiesRuntimeState; readonly error?: string } {
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return { state: "disabled" };
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    return isExecutableFile(override, platform)
      ? { state: "ready" }
      : { state: "unavailable", error: INVALID_SELKIES_BIN_ERROR };
  }
  return resolveCachedOrEnvSelkiesBinary(dataDir, env, platform) ? { state: "ready" } : { state: "unavailable" };
}

export function getSelkiesCacheDir(dataDir: string): string {
  return path.join(dataDir, "runtimes", `selkies-${SELKIES_VERSION}`);
}

export function getSelkiesCachedBinaryPath(dataDir: string): string {
  return path.join(getSelkiesCacheDir(dataDir), "bin", "selkies");
}

export function resolveCachedOrEnvSelkiesBinary(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return null;
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    return isExecutableFile(override, platform) ? override : null;
  }
  const binPath = getSelkiesCachedBinaryPath(dataDir);
  if (isExecutableFile(binPath, platform)) return binPath;
  const flatPath = path.join(getSelkiesCacheDir(dataDir), "selkies");
  return isExecutableFile(flatPath, platform) ? flatPath : null;
}

export async function sweepStaleSelkiesTemps(dataDir: string): Promise<void> {
  const runtimesDir = path.join(dataDir, "runtimes");
  const entries = await fs.readdir(runtimesDir, { withFileTypes: true }).catch(() => []);
  const re = /^selkies-.*\.(?:tmp|download|old)-(\d+)-\d+/;
  for (const entry of entries) {
    const m = re.exec(entry.name);
    if (!m) continue;
    const ownerPid = Number(m[1]);
    if (ownerPid === process.pid || isPidAlive(ownerPid)) continue;
    await fs.rm(path.join(runtimesDir, entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Resolves a local Selkies runtime binary when Selkies is explicitly enabled.
 * Never downloads or installs anything; missing binaries return null so callers
 * fall back to CDP screencast.
 */
export async function ensureSelkiesBinary(opts: {
  readonly dataDir: string;
  readonly logger?: SelkiesLogger;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return null;
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    if (isExecutableFile(override, platform)) return override;
    const log = opts.logger?.error ?? opts.logger?.warn;
    log?.call(opts.logger, INVALID_SELKIES_BIN_ERROR);
    return null;
  }
  return resolveCachedOrEnvSelkiesBinary(opts.dataDir, env, platform);
}
