import { parseArgs } from "node:util";
import { getTlsTrustCommands, inspectTlsMaterial } from "../../server/tls.ts";
import { CliExitError, EXIT_ERROR, EXIT_USAGE, emitResult, type CliContext } from "../cli-io.ts";

export async function runTlsCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "";
  const rest = args.slice(1);

  if (sub === "info") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: "boolean", default: false } },
    });
    const asJson = Boolean(parsed.values.json);
    const info = await inspectTlsMaterial(ctx.configDir);
    if (!info) {
      emitResult(
        ctx,
        asJson,
        { ok: true, available: false, configDir: ctx.configDir },
        () => `No TLS certificate material found under ${ctx.configDir}/tls.`,
      );
      return;
    }
    emitResult(ctx, asJson, { ok: true, available: true, ...info }, () => {
      const lines = [
        `TLS tier: ${info.tier}`,
        `  Valid: ${info.notBefore} .. ${info.notAfter} (${info.remainingDays} days remaining)`,
        `  DNS SANs: ${info.sanDns.length > 0 ? info.sanDns.join(", ") : "(none)"}`,
        `  IP SANs: ${info.sanIps.length > 0 ? info.sanIps.join(", ") : "(none)"}`,
      ];
      if (info.caCertPath) lines.push(`  CA cert: ${info.caCertPath}`);
      if (info.certPath) lines.push(`  Cert: ${info.certPath}`);
      return lines;
    });
    return;
  }

  if (sub === "trust-cmd") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: "boolean", default: false } },
    });
    const asJson = Boolean(parsed.values.json);
    const info = await inspectTlsMaterial(ctx.configDir);
    if (!info?.caCertPath) {
      throw new CliExitError(
        EXIT_ERROR,
        `No local Root CA certificate found under ${ctx.configDir}/tls. Start Core with 'serve --remote' first (or download /tls/ca.crt).`,
      );
    }
    const cmds = getTlsTrustCommands(info.caCertPath);
    emitResult(ctx, asJson, { ok: true, caCertPath: info.caCertPath, commands: cmds }, () => [
      `CA certificate: ${info.caCertPath}`,
      "",
      `macOS:   ${cmds.macos}`,
      `Linux:   ${cmds.linux}`,
      `Windows: ${cmds.windows}`,
    ]);
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown tls subcommand '${sub}'. Expected: info, trust-cmd.`);
}
