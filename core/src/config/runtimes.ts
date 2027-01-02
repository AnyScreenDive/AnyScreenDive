import { constants } from "node:fs";
import { access, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Launcher } from "chrome-launcher";
import type { RuntimeReadiness } from "@anyscreendive/protocol";
import { resolveRepoRoot } from "./paths.ts";

export interface ResolvedRuntimes {
  readonly nodeVersion: string;
  readonly nodePath: string;
  readonly pythonPath: string | null;
  readonly ffmpegPath: string | null;
  readonly adbPath: string | null;
  readonly scrcpyServerPath: string | null;
  readonly chromePaths: readonly string[];
}

async function isAccessible(filePath: string, executable: boolean): Promise<boolean> {
  try {
    await access(filePath, executable ? constants.X_OK : constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function findFirst(
  candidates: readonly (string | null | undefined)[],
  executable = true,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (await isAccessible(cand, executable)) return cand;
  }
  return null;
}

function fromPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const rawPath = env.PATH ?? env.Path ?? "";
  const delim = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const dirs = rawPath.split(delim).filter(Boolean);
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of names) {
      out.push(join(dir, name));
    }
  }
  return out;
}

function getPlaywrightCacheRoots(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots: string[] = [];
  const custom = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom && custom !== "0") roots.push(path.resolve(custom));
  const home = env.HOME?.trim() || homeDir;
  if (platform === "darwin") {
    if (home) {
      roots.push(path.join(home, "Library", "Caches", "ms-playwright"));
      roots.push(path.join(home, ".cache", "ms-playwright"));
    }
  } else if (platform === "win32") {
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "ms-playwright"));
    if (home) roots.push(path.join(home, "AppData", "Local", "ms-playwright"));
  } else if (home) {
    roots.push(path.join(home, ".cache", "ms-playwright"));
  }
  return [...new Set(roots)];
}

function getPlaywrightBinaryRelPaths(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") {
    return [
      path.join("chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join("chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
  }
  if (platform === "win32") {
    return [path.join("chrome-win64", "chrome.exe"), path.join("chrome-win", "chrome.exe")];
  }
  return [path.join("chrome-linux64", "chrome"), path.join("chrome-linux", "chrome")];
}

export async function discoverPlaywrightChromePaths(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const relPaths = getPlaywrightBinaryRelPaths(platform);
  const found: Array<{ rev: number; binPath: string }> = [];
  for (const root of getPlaywrightCacheRoots(platform, homeDir, env)) {
    const realRoot = await realpath(root).catch(() => null);
    if (!realRoot) continue;
    const entries = await readdir(realRoot).catch(() => [] as string[]);
    for (const entry of entries) {
      const match = /^chromium-(\d+)$/.exec(entry);
      if (!match) continue;
      const rev = Number.parseInt(match[1]!, 10);
      for (const rel of relPaths) {
        const candidate = path.join(realRoot, entry, rel);
        if (!(await isAccessible(candidate, platform !== "win32"))) continue;
        const realCandidate = await realpath(candidate).catch(() => null);
        if (!realCandidate) continue;
        const inner = path.relative(realRoot, realCandidate);
        if (!inner || inner.startsWith("..") || path.isAbsolute(inner)) continue;
        found.push({ rev, binPath: realCandidate });
      }
    }
  }
  found.sort((a, b) => b.rev - a.rev);
  return found.map((f) => f.binPath);
}

async function findCachedScrcpyJars(dataDir?: string): Promise<string[]> {
  if (!dataDir?.trim()) return [];
  const pluginsRoot = path.join(dataDir, "plugins");
  const pluginDirs = await readdir(pluginsRoot, { withFileTypes: true }).catch(() => []);
  const found: Array<{ name: string; fullPath: string }> = [];
  for (const entry of pluginDirs) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(pluginsRoot, entry.name);
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const name of files) {
      if (/^scrcpy-server-v.*\.jar$/i.test(name)) {
        found.push({ name, fullPath: path.join(dir, name) });
      }
    }
  }
  return found.sort((a, b) => b.name.localeCompare(a.name)).map((f) => f.fullPath);
}

export async function detectChromeBinaries(
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  browserBinEnvKeys: readonly string[] = ["ANYSCREENDIVE_BROWSER_BIN", "CHROME_PATH"],
): Promise<readonly string[]> {
  const candidates: string[] = [];
  for (const key of browserBinEnvKeys) {
    const value = env[key]?.trim();
    if (value) candidates.push(value);
  }

  if (platform === process.platform) {
    try {
      candidates.push(...Launcher.getInstallations());
    } catch {
      // Ignore launcher probe errors and return any accessible override.
    }
  }
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(homeDir, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (platform === "win32") {
    candidates.push(
      path.win32.join(env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
      path.win32.join(env.LOCALAPPDATA ?? homeDir, "Google\\Chrome\\Application\\chrome.exe"),
      path.win32.join(env["PROGRAMFILES(X86)"] ?? env.PROGRAMFILES ?? "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
    );
  } else {
    candidates.push(
      ...fromPath(
        ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"],
        env,
        platform,
      ),
      "/snap/bin/chromium",
    );
  }

  candidates.push(...(await discoverPlaywrightChromePaths(platform, homeDir, env)));

  const seen = new Set<string>();
  const found: string[] = [];
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (await isAccessible(cand, platform !== "win32")) found.push(cand);
  }
  return found;
}

export function resolveAdbEnvCandidates(env: NodeJS.ProcessEnv): string[] {
  return [
    env.ADB_PATH?.trim(),
    env.ANYSCREENDIVE_ADB_PATH?.trim(),
    env.ANDROID_ADB_BIN?.trim(),
    env.ADB_BIN?.trim(),
  ].filter((value): value is string => Boolean(value));
}

export async function detectRuntimes(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
  dataDir?: string;
} = {}): Promise<ResolvedRuntimes> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const repoRoot = opts.repoRoot ?? resolveRepoRoot();
  const isWin = platform === "win32";
  const exe = (name: string) => (isWin ? `${name}.exe` : name);
  const pyBin = isWin ? "Scripts" : "bin";
  const sdk = env.ANDROID_HOME?.trim() || env.ANDROID_SDK_ROOT?.trim() || "";
  const homeDir = os.homedir();
  const join = isWin ? path.win32.join : path.posix.join;

  const cachedScrcpyJars = await findCachedScrcpyJars(opts.dataDir);
  const [pythonPath, ffmpegPath, adbPath, scrcpyServerPath, chromePaths] = await Promise.all([
    findFirst([
      env.ANYSCREENDIVE_PYTHON_BIN?.trim(),
      join(repoRoot, "skydive", ".venv", pyBin, exe("python")),
      join(repoRoot, "skydive", ".venv", pyBin, exe("python3")),
      ...fromPath(isWin ? ["python.exe", "python3.exe"] : ["python3.12", "python3", "python"], env, platform),
    ], !isWin),
    findFirst([env.FFMPEG_BIN?.trim(), ...fromPath([exe("ffmpeg")], env, platform)], !isWin),
    findFirst([
      ...resolveAdbEnvCandidates(env),
      sdk ? join(sdk, "platform-tools", exe("adb")) : null,
      platform === "darwin" ? join(homeDir, "Library", "Android", "sdk", "platform-tools", "adb") : null,
      ...fromPath([exe("adb")], env, platform),
    ], !isWin),
    findFirst(
      [
        env.SCRCPY_SERVER_PATH?.trim(),
        ...cachedScrcpyJars,
        "/usr/share/scrcpy/scrcpy-server",
        "/opt/homebrew/share/scrcpy/scrcpy-server",
        "/usr/local/share/scrcpy/scrcpy-server",
      ],
      false,
    ),
    detectChromeBinaries(platform, homeDir, env),
  ]);

  return {
    nodeVersion: process.version,
    nodePath: process.execPath,
    pythonPath,
    ffmpegPath,
    adbPath,
    scrcpyServerPath,
    chromePaths,
  };
}

export function toRuntimeReadiness(runtimes: ResolvedRuntimes): RuntimeReadiness {
  return {
    nodeVersion: runtimes.nodeVersion,
    pythonReady: runtimes.pythonPath !== null,
    ffmpegReady: runtimes.ffmpegPath !== null,
    adbReady: runtimes.adbPath !== null,
    scrcpyServerReady: runtimes.scrcpyServerPath !== null,
    chromeCount: runtimes.chromePaths.length,
  };
}
