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

function probeEdgeFallback(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      ...(local ? [path.join(local, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    );
  } else if (platform === "darwin") {
    candidates.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  } else {
    candidates.push(
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/local/bin/microsoft-edge",
    );
  }
  return candidates.find((bin) => fs.existsSync(bin)) ?? null;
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

function findPlaywrightChromiumFallback(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const relPaths = getPlaywrightBinaryRelPaths(platform);
  const found: Array<{ rev: number; binPath: string }> = [];
  for (const root of getPlaywrightCacheRoots(platform, env)) {
    if (!fs.existsSync(root)) continue;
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
        if (!fs.existsSync(candidate)) continue;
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
  opts: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicit = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const chromePath = env.CHROME_PATH?.trim();
  if (chromePath && fs.existsSync(chromePath)) return chromePath;
  if (platform === process.platform) {
    try {
      const installations = Launcher.getInstallations();
      const found = installations.find((bin) => fs.existsSync(bin));
      if (found) return found;
    } catch {
      // Fall through to snap, Edge, and Playwright cache probes.
    }
  }
  if (platform === "linux" && fs.existsSync("/snap/bin/chromium")) {
    return "/snap/bin/chromium";
  }
  const edge = probeEdgeFallback(platform, env);
  if (edge) return edge;
  return findPlaywrightChromiumFallback(platform, env);
}

export async function launchChromeApp(opts: ChromeAppLaunchOptions): Promise<ChromeAppLaunchResult> {
  const profileDir = resolveWebShellProfileDir(opts.dataDir);
  const args = buildChromeAppArgs(opts);
  const browserBin =
    opts.browserBin !== undefined
      ? opts.browserBin
      : findChromeOrEdgeBinary({ platform: opts.platform, env: opts.env });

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
  const child = spawn(browserBin, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return {
    launched: true,
    browserBin,
    profileDir,
    args,
    url: opts.bootstrapUrl,
  };
}
