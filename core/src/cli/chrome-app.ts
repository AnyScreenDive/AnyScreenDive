import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findInDirs, pathDirs } from "./cli-io.ts";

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

export function findChromeOrEdgeBinary(
  opts: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const explicit = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  if (platform === "darwin") {
    const roots = [path.join(path.sep, "Applications"), path.join(os.homedir(), "Applications")];
    const rels = ["Google Chrome", "Microsoft Edge", "Google Chrome Canary", "Chromium"].map((name) =>
      path.join(`${name}.app`, "Contents", "MacOS", name),
    );
    return findInDirs(rels, roots);
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
      (v): v is string => Boolean(v?.trim()),
    );
    const rels = [
      path.join("Google", "Chrome", "Application", "chrome.exe"),
      path.join("Microsoft", "Edge", "Application", "msedge.exe"),
    ];
    return findInDirs(rels, roots) ?? findInDirs(["chrome.exe", "msedge.exe"], pathDirs(env));
  }
  const names = [
    "google-chrome",
    "google-chrome-stable",
    "microsoft-edge",
    "microsoft-edge-stable",
    "chromium",
    "chromium-browser",
  ];
  return findInDirs(names, pathDirs(env));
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
