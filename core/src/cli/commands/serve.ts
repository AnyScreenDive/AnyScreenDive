import { parseArgs } from "node:util";
import type { AcmeDnsProvider } from "../../server/acme.ts";
import { readEnvTlsOptions, startCoreServer, type StartCoreServerOptions } from "../../server/index.ts";
import type { TlsMode } from "../../server/tls.ts";
import { CliExitError, EXIT_OK, EXIT_USAGE, emitResult, flushStdio, writeOut, type CliContext } from "../cli-io.ts";

function parsePortOption(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliExitError(EXIT_USAGE, `Invalid ${name} '${raw}' (expected integer 0..65535).`);
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new CliExitError(EXIT_USAGE, `Invalid ${name} '${raw}' (expected integer 0..65535).`);
  }
  return n;
}

function parseTlsMode(raw: string | undefined): TlsMode | undefined {
  if (!raw?.trim()) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === "auto" || val === "custom" || val === "off") return val;
  throw new CliExitError(EXIT_USAGE, `Invalid --tls '${raw}' (expected: auto, custom, or off).`);
}

function parseAcmeDnsProvider(raw: string | undefined): AcmeDnsProvider | undefined {
  if (!raw?.trim()) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === "cloudflare") return val;
  throw new CliExitError(EXIT_USAGE, `Invalid --acme-dns-provider '${raw}' (expected: cloudflare).`);
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function runServeCommand(args: string[], ctx: CliContext): Promise<void> {
  const parsed = parseArgs({
    args,
    strict: true,
    options: {
      remote: { type: "boolean", default: false },
      host: { type: "string" },
      port: { type: "string" },
      tls: { type: "string" },
      "tls-cert": { type: "string" },
      "tls-key": { type: "string" },
      "public-host": { type: "string" },
      "allowed-hosts": { type: "string" },
      domain: { type: "string" },
      "acme-directory": { type: "string" },
      "acme-email": { type: "string" },
      "acme-http-port": { type: "string" },
      "acme-ip": { type: "string" },
      "acme-dns-provider": { type: "string" },
      "acme-dns-hook": { type: "string" },
      "allow-insecure-http": { type: "boolean", default: false },
      "secure-cookie": { type: "boolean", default: false },
      password: { type: "string" },
      "print-token": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const remote = Boolean(parsed.values.remote);
  const bindHost = parsed.values.host?.trim() || (remote ? "0.0.0.0" : undefined);
  const port = parsePortOption(parsed.values.port, "--port");
  const acmeHttpPort = parsePortOption(parsed.values["acme-http-port"], "--acme-http-port");
  const tlsMode = parseTlsMode(parsed.values.tls);
  const acmeDnsProvider = parseAcmeDnsProvider(parsed.values["acme-dns-provider"]);
  const allowedHosts = splitCsv(parsed.values["allowed-hosts"]);
  const asJson = Boolean(parsed.values.json);
  const showToken = Boolean(parsed.values["print-token"]) || (!asJson && Boolean(process.stdout.isTTY));

  const serverOpts: StartCoreServerOptions = {
    appName: ctx.appName,
    extHooks: ctx.extHooks,
    identity: ctx.identity && {
      ...ctx.identity,
      dataDirOverride: ctx.dataDir,
      configDirOverride: ctx.configDir,
    },
    remote,
    ...(bindHost ? { bindHost } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(tlsMode ? { tlsMode } : {}),
    ...(parsed.values["tls-cert"]?.trim() ? { tlsCertPath: parsed.values["tls-cert"].trim() } : {}),
    ...(parsed.values["tls-key"]?.trim() ? { tlsKeyPath: parsed.values["tls-key"].trim() } : {}),
    ...(parsed.values["public-host"]?.trim() ? { publicHost: parsed.values["public-host"].trim() } : {}),
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    ...(parsed.values.domain?.trim() ? { domain: parsed.values.domain.trim() } : {}),
    ...(parsed.values["acme-directory"]?.trim() ? { acmeDirectory: parsed.values["acme-directory"].trim() } : {}),
    ...(parsed.values["acme-email"]?.trim() ? { acmeEmail: parsed.values["acme-email"].trim() } : {}),
    ...(acmeHttpPort !== undefined ? { acmeHttpPort } : {}),
    ...(parsed.values["acme-ip"]?.trim() ? { acmeIp: parsed.values["acme-ip"].trim() } : {}),
    ...(acmeDnsProvider ? { acmeDnsProvider } : {}),
    ...(parsed.values["acme-dns-hook"]?.trim() ? { acmeDnsHook: parsed.values["acme-dns-hook"].trim() } : {}),
    ...(parsed.values["allow-insecure-http"] ? { allowInsecureHttp: true } : {}),
    ...(parsed.values["secure-cookie"] ? { secureCookie: true } : {}),
    ...(parsed.values.password !== undefined && parsed.values.password.length > 0
      ? { initialPassword: parsed.values.password }
      : {}),
    ...(asJson
      ? {
          logger: {
            info: (msg: string) => { process.stderr.write(`[core] ${msg}\n`); },
            warn: (msg: string) => { process.stderr.write(`[core] ${msg}\n`); },
            error: (msg: string) => { process.stderr.write(`[core] ${msg}\n`); },
          },
        }
      : {}),
    channel: ctx.channel,
    ...(ctx.versionInfo?.version ? { coreVersion: ctx.versionInfo.version } : {}),
    ...(ctx.versionInfo?.build ? { coreBuild: ctx.versionInfo.build } : {}),
  };

  const handle = await startCoreServer(readEnvTlsOptions(serverOpts));
  const tlsTier = handle.endpointInfo.tlsTier ?? "off";
  const urls =
    handle.endpointInfo.publicUrls && handle.endpointInfo.publicUrls.length > 0
      ? handle.endpointInfo.publicUrls
      : [handle.baseUrl];
  const primaryUrl = urls[0]!.replace(/\/+$/, "");
  const ticket = handle.authManager.issueBootstrapTicket("/", 300_000);
  const bootstrapUrl = `${primaryUrl}/auth/bootstrap?ticket=${encodeURIComponent(ticket.ticket)}`;
  const caCertUrl = handle.endpointInfo.caCertPath ? `${primaryUrl}/tls/ca.crt` : null;
  const setupUrl = handle.setupUrl;
  const passwordConfigured = handle.passwordStore.isConfigured();
  const setupRequired = (remote || !/^(127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(handle.bindHost)) && !passwordConfigured;

  const payload = {
    ok: true,
    pid: process.pid,
    bindHost: handle.bindHost,
    port: handle.port,
    protocol: handle.endpointInfo.protocol ?? (tlsTier === "off" ? "http" : "https"),
    tlsTier,
    urls,
    bootstrapUrl,
    bootstrapExpiresAt: ticket.expiresAt,
    passwordConfigured,
    setupRequired,
    ...(setupUrl ? { setupUrl } : {}),
    ...(caCertUrl ? { caCertUrl, caCertPath: handle.endpointInfo.caCertPath } : {}),
    ...(showToken ? { token: handle.token } : {}),
  };

  emitResult(ctx, asJson, payload, () => {
    const lines = [
      `AnyScreenDive Core listening (pid=${process.pid}, port=${handle.port}, tlsTier=${tlsTier})`,
      ...(setupUrl ? [`  Setup Guide (HTTP): ${setupUrl}`] : []),
      ...urls.map((u) => `  URL: ${u}`),
      `  Bootstrap (300s): ${bootstrapUrl}`,
    ];
    if (showToken) {
      lines.push(`  Token: ${handle.token}`);
    }
    if (tlsTier === "local-ca") {
      if (caCertUrl) lines.push(`  Root CA: GET ${caCertUrl}`);
      lines.push("  Trust CA: anyscreendive tls trust-cmd");
      lines.push(
        "  Note: Public CAs do not issue certs for private RFC 1918 bare IPs. Pass --domain (HTTP-01 or DNS-01) or enable Tailscale for green-lock Let's Encrypt certs.",
      );
    }
    return lines;
  });

  await new Promise<void>((resolve) => {
    let stopping = false;
    const signals: NodeJS.Signals[] =
      ctx.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
    const onSignal = () => {
      if (stopping) {
        void flushStdio().finally(() => process.exit(EXIT_OK));
        return;
      }
      stopping = true;
      for (const sig of signals) process.off(sig, onSignal);
      void handle.stop().finally(() => {
        if (!asJson) writeOut(ctx, "AnyScreenDive Core stopped.");
        resolve();
      });
    };
    for (const sig of signals) process.on(sig, onSignal);
  });
}
