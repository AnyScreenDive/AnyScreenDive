import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Launcher } from "chrome-launcher";

export const WEB_SHELL_PROFILE_DIR_NAME = "web-shell-profile";

export interface ChromeAppLaunchOptions {
  readonly dataDir: string;
  readonly bootstrapUrl: string;
  readonly windowSize?: string;
  readonly className?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly browserBin?: string | null;
  readonly existsSync?: (p: string) => boolean;
  readonly spawnFn?: (command: string, args: string[]) => void;
}

export interface ChromeAppLaunchResult {
  readonly launched: boolean;
  readonly browserBin: string | null;
  readonly profileDir: string;
  readonly args: string[];
  readonly url: string;
}

const STATIC_CHROME_ARGS = [
  "--proxy-bypass-list=127.0.0.1,localhost",
  "--disable-session-crashed-bubble",
  "--disable-background-mode",
  "--no-first-run",
  "--no-default-browser-check",
] as const;

export function resolveWebShellProfileDir(dataDir: string): string {
  return path.resolve(dataDir, WEB_SHELL_PROFILE_DIR_NAME);
}

export function buildChromeAppArgs(opts: Pick<ChromeAppLaunchOptions, "dataDir" | "bootstrapUrl" | "windowSize" | "className">): string[] {
  return [
    `--user-data-dir=${resolveWebShellProfileDir(opts.dataDir)}`,
    `--app=${opts.bootstrapUrl}`,
    `--window-size=${opts.windowSize ?? "1200,820"}`,
    `--class=${opts.className ?? "AnyScreenDive"}`,
    ...STATIC_CHROME_ARGS,
  ];
}

function envValue(env: NodeJS.ProcessEnv, ...keys: string[]): string {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function pathBinCandidates(names: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const rawPath = env.PATH ?? env.Path ?? "";
  const delim = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  return rawPath
    .split(delim)
    .map((dir) => dir.trim().replace(/^"|"$/g, ""))
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => join(dir, name)));
}

function platformChromeCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean,
): string[] {
  const home = envValue(env, "HOME") || os.homedir();
  if (platform === "darwin") {
    const roots = ["/Applications", path.join(home, "Applications")];
    const apps = ["Google Chrome", "Microsoft Edge", "Google Chrome Canary", "Chromium"];
    return roots.flatMap((root) => apps.map((app) => path.join(root, `${app}.app`, "Contents", "MacOS", app)));
  }
  if (platform === "win32") {
    const roots = [
      envValue(env, "ProgramFiles", "PROGRAMFILES"),
      envValue(env, "ProgramFiles(x86)", "PROGRAMFILES(X86)"),
      envValue(env, "LOCALAPPDATA"),
    ].filter(Boolean);
    const rels = [
      path.join("Google", "Chrome", "Application", "chrome.exe"),
      path.join("Google", "Chrome Beta", "Application", "chrome.exe"),
      path.join("Chromium", "Application", "chrome.exe"),
      path.join("Microsoft", "Edge", "Application", "msedge.exe"),
    ];
    return [
      ...roots.flatMap((root) => rels.map((rel) => path.win32.join(root, rel))),
      ...pathBinCandidates(["chrome.exe", "msedge.exe", "chromium.exe"], env, platform),
    ];
  }
  const candidates = pathBinCandidates(
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"],
    env,
    platform,
  );
  for (const fixed of [
    "/snap/bin/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/local/bin/google-chrome",
    "/usr/local/bin/chromium",
  ]) {
    if (existsSync(fixed)) candidates.push(fixed);
  }
  return candidates;
}

function probeEdgeFallback(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean,
): string | null {
  const candidates: string[] = [];
  if (platform === "win32") {
    const pf = envValue(env, "ProgramFiles", "PROGRAMFILES") || "C:\\Program Files";
    const pf86 = envValue(env, "ProgramFiles(x86)", "PROGRAMFILES(X86)") || "C:\\Program Files (x86)";
    const local = envValue(env, "LOCALAPPDATA");
    candidates.push(
      path.win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      ...(local ? [path.win32.join(local, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      path.join(envValue(env, "HOME") || os.homedir(), "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
    );
  } else {
    candidates.push(
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/local/bin/microsoft-edge",
    );
  }
  return candidates.find((bin) => existsSync(bin)) ?? null;
}

function getPlaywrightCacheRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const custom = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom && custom !== "0") roots.push(path.resolve(custom));
  const home = env.HOME?.trim() || os.homedir();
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

function isInsideCanonicalDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findPlaywrightChromiumFallback(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (p: string) => boolean,
): string | null {
  const relPaths = getPlaywrightBinaryRelPaths(platform);
  const found: Array<{ rev: number; binPath: string }> = [];
  for (const root of getPlaywrightCacheRoots(platform, env)) {
    if (!existsSync(root)) continue;
    let canonRoot: string;
    let entries: string[];
    try {
      canonRoot = fs.realpathSync(root);
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = /^chromium-(\d+)$/.exec(entry);
      if (!match) continue;
      const rev = Number.parseInt(match[1]!, 10);
      for (const rel of relPaths) {
        const candidate = path.join(root, entry, rel);
        if (!existsSync(candidate)) continue;
        try {
          const canonCandidate = fs.realpathSync(candidate);
          if (!isInsideCanonicalDir(canonCandidate, canonRoot)) continue;
          found.push({ rev, binPath: canonCandidate });
          break;
        } catch {
          continue;
        }
      }
    }
  }
  found.sort((a, b) => b.rev - a.rev || a.binPath.localeCompare(b.binPath));
  return found[0]?.binPath ?? null;
}

export function findChromeOrEdgeBinary(
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly existsSync?: (p: string) => boolean;
  } = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const existsSync = opts.existsSync ?? fs.existsSync;
  const explicit = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const chromePath = env.CHROME_PATH?.trim();
  if (chromePath && existsSync(chromePath)) return chromePath;
  const platformMatch = platformChromeCandidates(platform, env, existsSync).find((bin) => existsSync(bin));
  if (platformMatch) return platformMatch;
  if (platform === process.platform) {
    try {
      const found = Launcher.getInstallations().find((bin) => existsSync(bin));
      if (found) return found;
    } catch {
      // Fall through to Edge and Playwright cache probes.
    }
  }
  const edge = probeEdgeFallback(platform, env, existsSync);
  if (edge) return edge;
  return findPlaywrightChromiumFallback(platform, env, existsSync);
}

export async function launchChromeApp(opts: ChromeAppLaunchOptions): Promise<ChromeAppLaunchResult> {
  const profileDir = resolveWebShellProfileDir(opts.dataDir);
  const args = buildChromeAppArgs(opts);
  const browserBin =
    opts.browserBin !== undefined
      ? opts.browserBin
      : findChromeOrEdgeBinary({
          platform: opts.platform,
          env: opts.env,
          ...(opts.existsSync !== undefined ? { existsSync: opts.existsSync } : {}),
        });

  if (!browserBin) {
    return {
      launched: false,
      browserBin: null,
      profileDir,
      args,
      url: opts.bootstrapUrl,
    };
  }

  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
  if (opts.spawnFn) {
    opts.spawnFn(browserBin, args);
  } else {
    const child = spawn(browserBin, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
  return {
    launched: true,
    browserBin,
    profileDir,
    args,
    url: opts.bootstrapUrl,
  };
}
