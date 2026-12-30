import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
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

export function findChromeOrEdgeBinary(
  opts: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  const env = opts.env ?? process.env;
  const explicit = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  try {
    const installations = Launcher.getInstallations();
    return installations.find((bin) => fs.existsSync(bin)) ?? null;
  } catch {
    return null;
  }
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
