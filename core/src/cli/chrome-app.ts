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

export function findChromeOrEdgeBinary(
  opts: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicit = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  try {
    const installations = Launcher.getInstallations();
    const found = installations.find((bin) => fs.existsSync(bin));
    if (found) return found;
  } catch {
    // Fall through to Edge probe.
  }
  return probeEdgeFallback(platform, env);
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
