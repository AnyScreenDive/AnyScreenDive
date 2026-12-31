import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import envPaths from "env-paths";
import {
  CoreEndpointInfoSchema,
  parsePluginId,
  toIsoTimestampUtc,
  type BuildChannel,
  type CoreEndpointInfo,
} from "@anyscreendive/protocol";
import { readJsonFile, writeJsonAtomic } from "../shared/utils.ts";
import { resolveRuntimeIdentity, type RuntimeIdentity } from "./identity.ts";

export interface ResolveCorePathsOptions {
  identity?: RuntimeIdentity;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  baseDirs?: { data: string; config: string; cache: string };
}

export interface CorePaths {
  readonly identity: RuntimeIdentity;
  readonly channel: BuildChannel;
  readonly platform: NodeJS.Platform;
  readonly dataRoot: string;
  readonly configRoot: string;
  readonly cacheRoot: string;
  readonly coreLockFile: string;
  readonly appControlFile: string;
  readonly settingsFile: string;
  readonly pluginsConfigFile: string;
  readonly pluginsDataDir: string;
  readonly pluginLogsDir: string;
  readonly spawnedDir: string;
  readonly runsDir: string;
  readonly piAgentDir: string;
  readonly piSessionsDir: string;
  readonly chatMediaDir: string;
  readonly scratchDir: string;
  readonly webShellProfileDir: string;
  pluginDataDir(pluginId: string): string;
  pluginLogFile(pluginId: string): string;
}

export function resolveCorePaths(opts: ResolveCorePathsOptions = {}): CorePaths {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const identity = opts.identity ?? resolveRuntimeIdentity({ env });
  const appDirName = identity.channel === "dev" ? `${identity.appName}-dev` : identity.appName;
  const detected = opts.baseDirs ?? envPaths(appDirName, { suffix: "" });
  const join = platform === "win32" ? path.win32.join : path.posix.join;

  const dataRoot = identity.dataDirOverride ?? detected.data;
  const configRoot = identity.configDirOverride ?? detected.config;
  const cacheRoot = detected.cache;
  const pluginsDataDir = join(dataRoot, "plugins");
  const pluginLogsDir = join(dataRoot, "logs", "plugins");

  return {
    identity,
    channel: identity.channel,
    platform,
    dataRoot,
    configRoot,
    cacheRoot,
    coreLockFile: join(dataRoot, "core.lock"),
    appControlFile: join(dataRoot, "app-control.json"),
    settingsFile: join(configRoot, "settings.json"),
    pluginsConfigFile: join(configRoot, "plugins.json"),
    pluginsDataDir,
    pluginLogsDir,
    spawnedDir: join(dataRoot, "spawned"),
    runsDir: join(dataRoot, "skydive-runs"),
    piAgentDir: join(dataRoot, "pi-agent"),
    piSessionsDir: join(dataRoot, "pi-sessions"),
    chatMediaDir: join(dataRoot, "chat-media"),
    scratchDir: join(dataRoot, "scratch"),
    webShellProfileDir: join(dataRoot, "web-shell-profile"),
    pluginDataDir: (pluginId: string) => join(pluginsDataDir, parsePluginId(pluginId)),
    pluginLogFile: (pluginId: string) => join(pluginLogsDir, `${parsePluginId(pluginId)}.log`),
  };
}

export async function ensureCoreDirs(paths: CorePaths): Promise<void> {
  await Promise.all([
    mkdir(paths.dataRoot, { recursive: true, mode: 0o700 }),
    mkdir(paths.configRoot, { recursive: true, mode: 0o700 }),
    mkdir(paths.cacheRoot, { recursive: true, mode: 0o700 }),
    mkdir(paths.pluginsDataDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.pluginLogsDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.spawnedDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.runsDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.piSessionsDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.chatMediaDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.scratchDir, { recursive: true, mode: 0o700 }),
  ]);
}

export function resolveRepoRoot(fromMetaUrl: string = import.meta.url): string {
  const startDir = path.dirname(fileURLToPath(fromMetaUrl));
  let cursor = startDir;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(cursor, "packages", "protocol")) && existsSync(path.join(cursor, "plugins"))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  // Bundled core/dist/core.mjs sits 2 levels below repo root, not 3.
  if (path.basename(startDir) === "dist" && path.basename(path.dirname(startDir)) === "core") {
    return path.resolve(startDir, "..", "..");
  }
  if (path.basename(startDir) === "core") {
    return path.resolve(startDir, "..");
  }
  return path.resolve(startDir, "..", "..", "..");
}

export function readBundledCoreVersion(repoRoot = resolveRepoRoot()): {
  readonly version: string;
  readonly build: string;
} {
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "core", "package.json"), "utf8")) as {
      version?: string;
    };
    const version = pkg.version?.trim() || "0.1.0";
    return { version, build: version };
  } catch {
    return { version: "0.1.0", build: "0.1.0" };
  }
}

export async function readAppControl(filePath: string): Promise<CoreEndpointInfo | null> {
  const raw = await readJsonFile(filePath);
  const parsed = CoreEndpointInfoSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeAppControl(
  filePath: string,
  info: Omit<CoreEndpointInfo, "startedAt"> & { startedAt?: string },
): Promise<CoreEndpointInfo> {
  const normalized = CoreEndpointInfoSchema.parse({
    ...info,
    startedAt: info.startedAt ?? toIsoTimestampUtc(),
  });
  await writeJsonAtomic(filePath, normalized, 0o600);
  return normalized;
}

export async function removeAppControlIfOwned(
  filePath: string,
  pid: number,
  startToken?: string,
): Promise<void> {
  const cur = await readAppControl(filePath);
  if (!cur || cur.pid !== pid) return;
  if (startToken && cur.startToken && cur.startToken !== startToken) return;
  await rm(filePath, { force: true });
}
