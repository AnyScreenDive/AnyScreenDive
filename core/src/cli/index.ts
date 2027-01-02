import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeIdentity } from "../config/identity.ts";
import { readBundledCoreVersion, resolveCorePaths } from "../config/paths.ts";
import { errorMessage } from "../shared/utils.ts";
import { launchChromeApp } from "./chrome-app.ts";
import {
  CliExitError,
  EXIT_ERROR,
  EXIT_NEEDS_INPUT,
  EXIT_OK,
  EXIT_USAGE,
  cliBinName,
  flushStdio,
  writeErr,
  writeOut,
  type CliContext,
  type CliExitCode,
} from "./cli-io.ts";
import { runAuthCommand } from "./commands/auth.ts";
import { runBrowserCommand } from "./commands/browser.ts";
import { runDevicesCommand } from "./commands/devices.ts";
import { runDoctorCommand } from "./commands/doctor.ts";
import { runOpenCommand } from "./commands/open.ts";
import { runPluginsCommand } from "./commands/plugins.ts";
import { runServeCommand } from "./commands/serve.ts";
import { runSessionsCommand } from "./commands/sessions.ts";
import { runSkillsCommand } from "./commands/skills.ts";
import { runStatusCommand } from "./commands/status.ts";
import { runTaskCommand } from "./commands/task.ts";
import { runTlsCommand } from "./commands/tls.ts";
import { DaemonClient } from "./daemon-client.ts";

export { CliExitError, EXIT_ERROR, EXIT_NEEDS_INPUT, EXIT_OK, EXIT_USAGE } from "./cli-io.ts";
export type {
  CliCommandHandler,
  CliCommandRegistry,
  CliContext,
  CliExitCode,
  CoreCliExtension,
  RegisteredCliCommand,
} from "./cli-io.ts";

export const SUPPORTED_CLI_FLAGS = [
  "--plugin",
  "--device",
  "--config-json",
  "--config-file",
  "--prompt",
  "--prompt-file",
  "--url",
  "--app",
  "--session-id",
  "--host-tools",
  "--answer",
  "--answer-file",
  "--timeout",
  "--async",
  "--new-session",
  "--force",
  "--with-deps",
  "--task-id",
  "--limit",
  "--q",
  "--out",
  "--title",
  "--id",
  "--name",
  "--base-url",
  "--token",
  "--token-env",
  "--token-stdin",
  "--skills-dir",
  "--ttl-seconds",
  "--remote",
  "--host",
  "--port",
  "--tls",
  "--tls-cert",
  "--tls-key",
  "--public-host",
  "--allowed-hosts",
  "--domain",
  "--acme-directory",
  "--acme-email",
  "--acme-http-port",
  "--acme-ip",
  "--acme-dns-provider",
  "--acme-dns-hook",
  "--allow-insecure-http",
  "--secure-cookie",
  "--password",
  "--print-token",
  "--print-url",
  "--json",
  "--no-media",
  "--ephemeral",
  "--version",
  "--help",
] as const;

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function normalizeCliArgvAliases(
  rawArgv: readonly string[],
  flagAliases?: Readonly<Record<string, string>>,
): string[] {
  if (!flagAliases || Object.keys(flagAliases).length === 0) return [...rawArgv];
  const out: string[] = [];
  for (let i = 0; i < rawArgv.length; i += 1) {
    const arg = rawArgv[i]!;
    if (arg === "--") {
      out.push(...rawArgv.slice(i));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        const head = arg.slice(0, eqIdx);
        const mapped = flagAliases[head];
        if (mapped) {
          out.push(`${mapped}=${arg.slice(eqIdx + 1)}`);
          continue;
        }
      } else {
        const mapped = flagAliases[arg];
        if (mapped) {
          out.push(mapped);
          continue;
        }
      }
    }
    out.push(arg);
  }
  return out;
}

function formatHelp(
  bin: string,
  version: string,
  extraCommands: ReadonlyArray<{ readonly name: string; readonly summary?: string }> = [],
): string {
  const extraLines = extraCommands.map((c) => `  ${c.name.padEnd(9)} ${c.summary ?? "Extension command"}`);
  return [
    `${bin} v${version} — AnyScreenDive headless Core & AI automation CLI`,
    "",
    "Usage:",
    `  ${bin} <command> [subcommand] [options]`,
    "",
    "Commands:",
    "  devices   list | add | remove",
    "  task      run | status | stop",
    "  sessions  list | show | export | rename | delete",
    "  plugins   list | register | remove",
    "  skills    sync",
    "  browser   install [--with-deps] [--force]",
    "  serve     Start Core daemon (supports --remote auto-HTTPS / ACME)",
    "  auth      set-password | reset-password",
    "  tls       info | trust-cmd",
    "  open      Launch the Workbench window (or --print-url)",
    "  status    Show Core daemon status",
    "  doctor    Check runtime, browser, ffmpeg, adb, and LLM readiness",
    "  version   Show CLI version",
    ...extraLines,
    "",
    "Global flags:",
    "  --ephemeral   Do not auto-spawn the Core daemon",
    "  --version     Show version",
    "  --help        Show help",
  ].join("\n");
}

export async function runCli(rawArgv: string[], overrides: Partial<CliContext> = {}): Promise<CliExitCode> {
  const normalizedArgv = normalizeCliArgvAliases(rawArgv, overrides.cliExtension?.flagAliases);
  const hasEphemeralFlag = normalizedArgv.includes("--ephemeral");
  const args = normalizedArgv.filter((arg) => arg !== "--ephemeral");
  const env = overrides.env ?? process.env;
  const platform = overrides.platform ?? process.platform;
  const argv0 = overrides.argv0 ?? process.argv[1] ?? "anyscreendive";
  const identity = overrides.identity ?? resolveRuntimeIdentity({ env, argv0, appName: overrides.appName });
  const paths = resolveCorePaths({ identity, env, platform });
  const dataDir = overrides.dataDir ?? paths.dataRoot;
  const configDir = overrides.configDir ?? paths.configRoot;
  const versionInfo = overrides.versionInfo ?? readBundledCoreVersion();
  const ephemeral = overrides.ephemeral ?? hasEphemeralFlag;
  const daemon =
    overrides.daemon ??
    new DaemonClient({
      dataDir,
      configDir,
      channel: identity.channel,
      preferredPort: identity.port,
      ephemeral,
      expectedCoreVersion: versionInfo.version,
      expectedCoreBuild: versionInfo.build,
      env,
      identity,
    });

  const ctx: CliContext = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    cwd: process.cwd(),
    readFile: (p) => fsp.readFile(p, "utf8"),
    readStdin: readStdinText,
    launchChromeApp,
    ...overrides,
    env,
    platform,
    argv0,
    identity,
    appName: identity.appName,
    channel: identity.channel,
    ephemeral,
    dataDir,
    configDir,
    versionInfo,
    daemon,
  };

  const customCommands = new Map<string, { readonly name: string; readonly summary?: string; readonly run: (cmdArgs: string[], cmdCtx: CliContext) => Promise<void> | void }>();
  if (ctx.cliExtension?.registerCliCommands) {
    ctx.cliExtension.registerCliCommands({
      register(name, handler, opts) {
        const clean = name.trim();
        if (!clean) return;
        customCommands.set(clean, { name: clean, ...(opts?.summary ? { summary: opts.summary } : {}), run: handler });
      },
    });
  }

  const bin = cliBinName(ctx.appName, ctx.channel);
  const cmd = args[0];
  const rest = args.slice(1);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    writeOut(ctx, formatHelp(bin, versionInfo.version, [...customCommands.values()]));
    return EXIT_OK;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    writeOut(ctx, `${bin} ${versionInfo.version}`);
    return EXIT_OK;
  }

  try {
    const custom = customCommands.get(cmd);
    if (custom) {
      await custom.run(rest, ctx);
      return EXIT_OK;
    }
    switch (cmd) {
      case "devices":
        await runDevicesCommand(rest, ctx);
        return EXIT_OK;
      case "task":
        await runTaskCommand(rest, ctx);
        return EXIT_OK;
      case "sessions":
        await runSessionsCommand(rest, ctx);
        return EXIT_OK;
      case "plugins":
        await runPluginsCommand(rest, ctx);
        return EXIT_OK;
      case "skills":
        await runSkillsCommand(rest, ctx);
        return EXIT_OK;
      case "browser":
        await runBrowserCommand(rest, ctx);
        return EXIT_OK;
      case "open":
        await runOpenCommand(rest, ctx);
        return EXIT_OK;
      case "serve":
        await runServeCommand(rest, ctx);
        return EXIT_OK;
      case "auth":
        await runAuthCommand(rest, ctx);
        return EXIT_OK;
      case "tls":
        await runTlsCommand(rest, ctx);
        return EXIT_OK;
      case "status":
        await runStatusCommand(rest, ctx);
        return EXIT_OK;
      case "doctor":
        await runDoctorCommand(rest, ctx);
        return EXIT_OK;
      default:
        writeErr(ctx, `Unknown command '${cmd}'. Run '${bin} --help' for usage.`);
        return EXIT_USAGE;
    }
  } catch (err) {
    const wantsJson = args.includes("--json");
    const emitJsonError = (errorCode: string, error: string) => {
      if (wantsJson) writeOut(ctx, JSON.stringify({ ok: false, errorCode, error }, null, 2));
    };
    if (err instanceof CliExitError) {
      if (err.message) {
        const errorCode =
          typeof err.payload?.errorCode === "string"
            ? err.payload.errorCode
            : err.exitCode === EXIT_USAGE
              ? "INVALID_ARGS"
              : err.exitCode === EXIT_NEEDS_INPUT
                ? "NEEDS_INPUT"
                : "ERROR";
        emitJsonError(errorCode, err.message);
        writeErr(ctx, `Error: ${err.message}`);
      }
      return err.exitCode;
    }
    if (err && typeof err === "object" && "code" in err && String((err as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS_")) {
      const msg = errorMessage(err);
      emitJsonError("INVALID_ARGS", msg);
      writeErr(ctx, `Error: ${msg}`);
      return EXIT_USAGE;
    }
    const msg = errorMessage(err);
    emitJsonError("ERROR", msg);
    writeErr(ctx, `Error: ${msg}`);
    return EXIT_ERROR;
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntry()) {
  const exitCode = await runCli(process.argv.slice(2));
  await flushStdio();
  process.exit(exitCode);
}
