import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_EXIT_CODES, type BuildChannel } from "@anyscreendive/protocol";
import type { RuntimeIdentity } from "../config/identity.ts";
import type { CoreExtensionHooks } from "../server/extension-types.ts";
import type { DaemonClient } from "./daemon-client.ts";
import type { ChromeAppLaunchOptions, ChromeAppLaunchResult } from "./chrome-app.ts";

export const EXIT_OK = CLI_EXIT_CODES.OK;
export const EXIT_ERROR = CLI_EXIT_CODES.ERROR;
export const EXIT_USAGE = CLI_EXIT_CODES.USAGE;
export const EXIT_NEEDS_INPUT = CLI_EXIT_CODES.NEEDS_INPUT;
export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export class CliExitError extends Error {
  readonly exitCode: CliExitCode;
  readonly payload?: Record<string, unknown>;

  constructor(exitCode: CliExitCode, message: string, payload?: Record<string, unknown>) {
    super(message);
    this.exitCode = exitCode;
    this.payload = payload;
  }
}

export type CliCommandHandler = (args: string[], ctx: CliContext) => Promise<void> | void;

export interface RegisteredCliCommand {
  readonly name: string;
  readonly summary?: string;
  readonly run: CliCommandHandler;
}

export interface CliCommandRegistry {
  register(name: string, handler: CliCommandHandler, opts?: { readonly summary?: string }): void;
}

export interface CoreCliExtension {
  registerCliCommands?(registry: CliCommandRegistry): void;
  readonly flagAliases?: Readonly<Record<string, string>>;
}

export interface CliContext {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly argv0: string;
  readonly identity?: RuntimeIdentity;
  readonly appName: string;
  readonly channel: BuildChannel;
  readonly ephemeral: boolean;
  readonly dataDir: string;
  readonly configDir: string;
  readonly cwd: string;
  readonly versionInfo: { readonly version: string; readonly build: string };
  readonly daemon: DaemonClient;
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
  readonly readFile: (filePath: string) => Promise<string>;
  readonly readStdin: () => Promise<string>;
  readonly launchChromeApp: (opts: ChromeAppLaunchOptions) => Promise<ChromeAppLaunchResult>;
  readonly cliExtension?: CoreCliExtension;
  readonly extHooks?: CoreExtensionHooks;
}

export function cliBinName(appName: string, channel: BuildChannel): string {
  return channel === "dev" ? `${appName}-dev` : appName;
}

export function writeOut(ctx: CliContext, text: string): void {
  ctx.stdout(text.endsWith("\n") ? text : `${text}\n`);
}

export function writeErr(ctx: CliContext, text: string): void {
  ctx.stderr(text.endsWith("\n") ? text : `${text}\n`);
}

/** Resolves once prior writes to a Node writable stream have been flushed (or the timeout elapses). */
export function flushWritableStream(
  stream: NodeJS.WritableStream | null | undefined,
  timeoutMs = 5_000,
): Promise<void> {
  if (!stream) return Promise.resolve();
  const s = stream as NodeJS.WritableStream & {
    writable?: boolean;
    writableEnded?: boolean;
    destroyed?: boolean;
  };
  if (s.writable === false || s.writableEnded || s.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      stream.removeListener?.("error", finish);
      stream.removeListener?.("close", finish);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    stream.once?.("error", finish);
    stream.once?.("close", finish);
    try {
      stream.write("", finish);
    } catch {
      finish();
    }
  });
}

/** Awaits stdout/stderr drain before process exit so large piped JSON payloads are never truncated. */
export async function flushStdio(): Promise<void> {
  await Promise.all([flushWritableStream(process.stdout), flushWritableStream(process.stderr)]);
}

export function emitResult(
  ctx: CliContext,
  asJson: boolean,
  data: unknown,
  renderText: () => string | string[],
  emptyText?: string,
): void {
  if (asJson) {
    writeOut(ctx, JSON.stringify(data, null, 2));
    return;
  }
  const rendered = renderText();
  if (Array.isArray(rendered)) {
    writeOut(ctx, rendered.length > 0 ? rendered.join("\n") : (emptyText ?? "(none)"));
    return;
  }
  writeOut(ctx, rendered || emptyText || "");
}

export function failWithResponse(
  ctx: CliContext,
  asJson: boolean,
  payload: Record<string, unknown>,
  fallbackMessage: string,
  exitCode: CliExitCode = EXIT_ERROR,
): never {
  const msg =
    typeof payload.error === "string" && payload.error.trim()
      ? payload.error.trim()
      : fallbackMessage;
  if (asJson) {
    writeOut(ctx, JSON.stringify({ ...payload, ok: false, error: msg }, null, 2));
    throw new CliExitError(exitCode, "");
  }
  throw new CliExitError(exitCode, msg, payload);
}

export function expandTilde(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
  return rawPath;
}

export function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw.split(path.delimiter).filter(Boolean);
}

export function findInDirs(
  names: readonly string[],
  dirs: readonly string[],
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function isPathInsideDir(target: string, dir: string): boolean {
  if (!target || !dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
