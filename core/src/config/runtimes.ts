import { constants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

export async function detectChromeBinaries(
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly string[]> {
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          path.join(homeDir, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : platform === "win32"
        ? [
            path.win32.join(env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
            path.win32.join(env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
            path.win32.join(env.LOCALAPPDATA ?? homeDir, "Google\\Chrome\\Application\\chrome.exe"),
            path.win32.join(env.PROGRAMFILES ?? "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
          ]
        : fromPath(["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"], env, platform);

  const found: string[] = [];
  for (const cand of candidates) {
    if (await isAccessible(cand, platform !== "win32")) found.push(cand);
  }
  return found;
}

export async function detectRuntimes(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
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

  const [pythonPath, ffmpegPath, adbPath, scrcpyServerPath, chromePaths] = await Promise.all([
    findFirst([
      env.ANYSCREENDIVE_PYTHON_BIN?.trim(),
      join(repoRoot, "skydive", ".venv", pyBin, exe("python")),
      join(repoRoot, "skydive", ".venv", pyBin, exe("python3")),
      ...fromPath(isWin ? ["python.exe", "python3.exe"] : ["python3.12", "python3", "python"], env, platform),
    ], !isWin),
    findFirst([env.FFMPEG_BIN?.trim(), ...fromPath([exe("ffmpeg")], env, platform)], !isWin),
    findFirst([
      env.ANDROID_ADB_BIN?.trim(),
      env.ADB_BIN?.trim(),
      sdk ? join(sdk, "platform-tools", exe("adb")) : null,
      platform === "darwin" ? join(homeDir, "Library", "Android", "sdk", "platform-tools", "adb") : null,
      ...fromPath([exe("adb")], env, platform),
    ], !isWin),
    findFirst([env.SCRCPY_SERVER_PATH?.trim()], false),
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
