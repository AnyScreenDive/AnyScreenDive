import { parseArgs } from "node:util";
import { formatLoopbackHost } from "../../shared/utils.ts";
import { CliExitError, EXIT_ERROR, EXIT_USAGE, emitResult, type CliContext } from "../cli-io.ts";

function resolveRunningCaCertUrl(
  ep: { protocol?: "http" | "https"; publicUrls?: string[]; bindHost: string; port: number } | undefined,
): string | undefined {
  if (!ep) return undefined;
  const firstPublic = ep.publicUrls?.[0];
  if (firstPublic && /^https:\/\//i.test(firstPublic)) {
    try {
      return `${new URL(firstPublic).origin}/tls/ca.crt`;
    } catch {
      // Fall through to bindHost/port check.
    }
  }
  if (ep.protocol === "https") {
    return `https://${formatLoopbackHost(ep.bindHost)}:${ep.port}/tls/ca.crt`;
  }
  return undefined;
}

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
    const { inspectTlsMaterial } = await import("../../server/tls.ts");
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
      if (info.caFingerprintSha256) lines.push(`  CA SHA-256: ${info.caFingerprintSha256}`);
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
    const { getTlsTrustCommands, inspectTlsMaterial } = await import("../../server/tls.ts");
    const info = await inspectTlsMaterial(ctx.configDir);
    if (!info?.caCertPath) {
      throw new CliExitError(
        EXIT_ERROR,
        `No local Root CA certificate found under ${ctx.configDir}/tls. Start Core with 'serve --remote' first (or download /tls/ca.crt).`,
      );
    }
    const discovered = await ctx.daemon.discoverRunningCore();
    const caCertUrl = resolveRunningCaCertUrl(discovered?.endpoint);
    const fingerprintSha256 = info.caFingerprintSha256 ?? null;
    const caPemSha256 = info.caPemSha256 ?? null;
    const cmds = getTlsTrustCommands(info.caCertPath, {
      ...(caCertUrl ? { caCertUrl } : {}),
      ...(fingerprintSha256 ? { fingerprintSha256 } : {}),
      ...(caPemSha256 ? { caPemSha256 } : {}),
    });
    emitResult(
      ctx,
      asJson,
      {
        ok: true,
        caCertPath: info.caCertPath,
        ...(caCertUrl ? { caCertUrl } : {}),
        ...(fingerprintSha256 ? { caFingerprintSha256: fingerprintSha256 } : {}),
        commands: cmds,
      },
      () => {
        const lines = [`CA certificate: ${info.caCertPath}`];
        if (caCertUrl) lines.push(`Remote CA URL:  ${caCertUrl}`);
        if (fingerprintSha256) lines.push(`CA SHA-256:     ${fingerprintSha256}`);
        lines.push("", `macOS:   ${cmds.macos}`, `Linux:   ${cmds.linux}`, `Windows: ${cmds.windows}`);
        return lines;
      },
    );
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown tls subcommand '${sub}'. Expected: info, trust-cmd.`);
}
