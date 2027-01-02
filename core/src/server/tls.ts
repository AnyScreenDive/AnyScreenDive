/**
 * 4-tier zero-touch TLS runtime (`custom` -> `acme` -> `tailscale` -> `local-ca`)
 * plus same-port TLS/HTTP `308` multiplexer with hot-swappable `SNICallback`.
 */

import { readFile } from "node:fs/promises";
import https, { type Server as HttpsServer } from "node:https";
import net, { type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CoreLogger } from "../shared/utils.ts";
import type { AcmeDnsProvider } from "./acme.ts";
import {
  extractSetupHostAndPort,
  renderLocalCaSetupHtml,
  renderTrustPowerShellScript,
  renderTrustShellScript,
} from "./setup-page.ts";
import {
  ensureLocalCaAndLeaf,
  getTlsTrustCommands,
  inspectTlsMaterial,
  type TlsMaterialInfo,
  type TlsMode,
  type TlsTier,
  type TlsTrustCommandOptions,
} from "./tls-certs.ts";
import { computePemFileSha256, createDisabledTlsRuntime } from "./tls-helpers.ts";
import type { CoreWsHub } from "./ws-hub.ts";

export {
  collectLocalLanIps,
  computeCertSha256Fingerprint,
  computePemFileSha256,
  resolveTlsMode,
} from "./tls-helpers.ts";
export {
  getTlsTrustCommands,
  inspectTlsMaterial,
  type TlsMaterialInfo,
  type TlsMode,
  type TlsTier,
  type TlsTrustCommandOptions,
};

export interface ResolveTlsRuntimeOptions {
  readonly configDir: string;
  readonly tlsMode: TlsMode;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly publicHost?: string;
  readonly allowedHosts?: readonly string[];
  readonly domain?: string;
  readonly acmeDirectory?: string;
  readonly acmeEmail?: string;
  readonly acmeHttpPort?: number;
  readonly acmeIp?: string;
  readonly acmeDnsProvider?: AcmeDnsProvider;
  readonly acmeDnsHook?: string;
  readonly logger: CoreLogger;
}

export interface ResolvedTlsRuntime {
  readonly enabled: boolean;
  readonly tier: TlsTier;
  readonly certPem: string | null;
  readonly keyPem: string | null;
  readonly caCertPem: string | null;
  readonly caCertPath: string | null;
  readonly certPath: string | null;
  readonly keyPath: string | null;
  getSecureContext(): tls.SecureContext | null;
  updateCertificate(certPem: string, keyPem: string): void;
  dispose(): void;
}

export interface MultiplexedTlsServerOptions {
  readonly certPem: string;
  readonly keyPem: string;
  readonly getSecureContext: () => tls.SecureContext | null;
  readonly requestHandler: (req: IncomingMessage, res: ServerResponse) => void;
  readonly wsHub: CoreWsHub;
  readonly isAllowedHost: (host: string | undefined) => boolean;
  readonly tlsTier?: TlsTier;
  readonly caCertPem?: string | null;
  readonly caFingerprintSha256?: string | null;
  readonly brandName?: string;
  readonly certFileName?: string;
}

export interface MultiplexedTlsServer {
  readonly rawServer: NetServer;
  readonly httpsServer: HttpsServer;
  address(): AddressInfo | string | null;
  listen(port: number, host: string): Promise<number>;
  close(): Promise<void>;
}

const MAX_HTTP_HEADER_BYTES = 8_192;
const HTTP_PEEK_TIMEOUT_MS = 5_000;

function createActiveTlsRuntime(opts: {
  tier: Exclude<TlsTier, "off">;
  certPem: string;
  keyPem: string;
  caCertPem: string | null;
  caCertPath: string | null;
  certPath: string | null;
  keyPath: string | null;
  onDispose?: () => void;
}): ResolvedTlsRuntime {
  let currentCertPem = opts.certPem;
  let currentKeyPem = opts.keyPem;
  let currentContext = tls.createSecureContext({ cert: currentCertPem, key: currentKeyPem });
  return {
    enabled: true,
    tier: opts.tier,
    get certPem() {
      return currentCertPem;
    },
    get keyPem() {
      return currentKeyPem;
    },
    caCertPem: opts.caCertPem,
    caCertPath: opts.caCertPath,
    certPath: opts.certPath,
    keyPath: opts.keyPath,
    getSecureContext: () => currentContext,
    updateCertificate(nextCertPem: string, nextKeyPem: string) {
      currentContext = tls.createSecureContext({ cert: nextCertPem, key: nextKeyPem });
      currentCertPem = nextCertPem;
      currentKeyPem = nextKeyPem;
    },
    dispose: () => opts.onDispose?.(),
  };
}

export async function resolveTlsRuntime(opts: ResolveTlsRuntimeOptions): Promise<ResolvedTlsRuntime> {
  if (opts.tlsMode === "off") return createDisabledTlsRuntime();

  // Tier 1: custom cert/key (required when tlsMode === "custom").
  if (opts.tlsMode === "custom" || (opts.tlsCertPath && opts.tlsKeyPath)) {
    if (!opts.tlsCertPath?.trim() || !opts.tlsKeyPath?.trim()) {
      throw new Error("TLS mode 'custom' requires both tlsCertPath and tlsKeyPath.");
    }
    const certPath = path.resolve(opts.tlsCertPath);
    const keyPath = path.resolve(opts.tlsKeyPath);
    const [certPem, keyPem] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    return createActiveTlsRuntime({
      tier: "custom",
      certPem,
      keyPem,
      caCertPem: null,
      caCertPath: null,
      certPath,
      keyPath,
    });
  }

  let runtimeRef: ResolvedTlsRuntime | null = null;
  const onRenewed = (certPem: string, keyPem: string) => {
    runtimeRef?.updateCertificate(certPem, keyPem);
  };

  // Tier 2: ACME v2 when domain, acmeIp, or acmeDirectory is explicitly configured.
  if (opts.domain?.trim() || opts.acmeIp?.trim() || opts.acmeDirectory?.trim()) {
    try {
      const { provisionAcmeCert } = await import("./acme.ts");
      const acmeCert = await provisionAcmeCert({
        configDir: opts.configDir,
        domain: opts.domain,
        acmeIp: opts.acmeIp,
        acmeDirectory: opts.acmeDirectory,
        acmeEmail: opts.acmeEmail,
        acmeHttpPort: opts.acmeHttpPort,
        acmeDnsProvider: opts.acmeDnsProvider,
        acmeDnsHook: opts.acmeDnsHook,
        logger: opts.logger,
        onRenewed,
      });
      runtimeRef = createActiveTlsRuntime({
        tier: "acme",
        certPem: acmeCert.certPem,
        keyPem: acmeCert.keyPem,
        caCertPem: null,
        caCertPath: null,
        certPath: acmeCert.certPath,
        keyPath: acmeCert.keyPath,
        onDispose: acmeCert.dispose,
      });
      return runtimeRef;
    } catch (err) {
      opts.logger.warn(
        `ACME certificate provisioning failed (${err instanceof Error ? err.message : String(err)}); falling back to next TLS tier.`,
      );
    }
  }

  // Tier 3: Tailscale automatic cert (when no explicit domain/acmeDirectory requested).
  if (!opts.domain?.trim() && !opts.acmeDirectory?.trim()) {
    try {
      const { tryTailscaleCert } = await import("./acme.ts");
      const tsCert = await tryTailscaleCert({
        configDir: opts.configDir,
        logger: opts.logger,
        onRenewed,
      });
      if (tsCert) {
        runtimeRef = createActiveTlsRuntime({
          tier: "tailscale",
          certPem: tsCert.certPem,
          keyPem: tsCert.keyPem,
          caCertPem: null,
          caCertPath: null,
          certPath: tsCert.certPath,
          keyPath: tsCert.keyPath,
          onDispose: tsCert.dispose,
        });
        return runtimeRef;
      }
    } catch (err) {
      opts.logger.warn(`Tailscale TLS probe skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Tier 4: Auto Local Root CA + 365-day SAN leaf.
  const local = await ensureLocalCaAndLeaf(opts);
  return createActiveTlsRuntime({
    tier: "local-ca",
    certPem: local.certPem,
    keyPem: local.keyPem,
    caCertPem: local.caCertPem,
    caCertPath: local.caCertPath,
    certPath: local.certPath,
    keyPath: local.keyPath,
  });
}

function respondPlainHttp(
  socket: Socket,
  status: number,
  label: string,
  extraHeaders: string[] = [],
  body?: string,
  headOnly = false,
): void {
  if (socket.destroyed || !socket.writable) return;
  const payload = body !== undefined ? Buffer.from(body, "utf8") : null;
  const lines = [
    `HTTP/1.1 ${status} ${label}`,
    ...extraHeaders,
    `Content-Length: ${payload ? payload.length : 0}`,
    "Connection: close",
    "",
    "",
  ];
  if (payload && !headOnly) {
    socket.end(Buffer.concat([Buffer.from(lines.join("\r\n"), "latin1"), payload]));
  } else {
    socket.end(lines.join("\r\n"));
  }
}

function handlePlainHttpRedirect(
  socket: Socket,
  firstChunk: Buffer,
  opts: MultiplexedTlsServerOptions,
  getListenPort: () => number,
): void {
  const chunks: Buffer[] = [firstChunk];
  let total = firstChunk.length;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket.removeListener("data", onData);
    socket.removeListener("end", onEnd);
  };

  const tryParse = () => {
    const buf = Buffer.concat(chunks);
    const headerEnd = buf.indexOf("\r\n\r\n");
    if (headerEnd < 0) return false;
    finish();
    const headText = buf.subarray(0, headerEnd).toString("latin1");
    const lines = headText.split("\r\n");
    const reqLine = lines[0] ?? "";
    const match = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(reqLine);
    if (!match) {
      respondPlainHttp(socket, 400, "Bad Request");
      return true;
    }
    const method = match[1]!.toUpperCase();
    const rawTarget = match[2]!;
    const safePath = rawTarget.startsWith("/") && !rawTarget.startsWith("//") && !/[\r\n]/.test(rawTarget)
      ? rawTarget
      : "/";
    let hostHeader: string | undefined;
    let acceptLanguage: string | undefined;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (key === "host" && hostHeader === undefined) hostHeader = val;
      else if (key === "accept-language" && acceptLanguage === undefined) acceptLanguage = val;
    }
    if (!hostHeader || !opts.isAllowedHost(hostHeader) || /[\r\n]/.test(hostHeader)) {
      respondPlainHttp(socket, 403, "Forbidden");
      return true;
    }
    if (opts.tlsTier === "local-ca" && (method === "GET" || method === "HEAD")) {
      const parsed = new URL(safePath, "http://placeholder.local");
      const headOnly = method === "HEAD";
      if (parsed.pathname === "/") {
        const nextParams = new URLSearchParams(parsed.search);
        if (nextParams.get("stay") !== "1" && !nextParams.has("from")) nextParams.set("from", "root");
        const qs = nextParams.toString();
        respondPlainHttp(socket, 302, "Found", [
          `Location: /setup${qs ? `?${qs}` : ""}`,
          "Cache-Control: no-store",
        ]);
        return true;
      }
      if (parsed.pathname === "/setup") {
        const { host, port } = extractSetupHostAndPort(hostHeader, getListenPort());
        const html = renderLocalCaSetupHtml({
          host,
          port,
          caFingerprintSha256: opts.caFingerprintSha256 ?? null,
          brandName: opts.brandName,
          certFileName: opts.certFileName,
          acceptLanguage,
        });
        respondPlainHttp(
          socket,
          200,
          "OK",
          [
            "Content-Type: text/html; charset=utf-8",
            "Cache-Control: no-store",
            "X-Content-Type-Options: nosniff",
            "X-Frame-Options: SAMEORIGIN",
            "Referrer-Policy: no-referrer",
            "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src https:; base-uri 'none'; form-action 'none'",
          ],
          html,
          headOnly,
        );
        return true;
      }
      if (parsed.pathname === "/tls/trust.sh" || parsed.pathname === "/tls/trust.ps1") {
        const { host, port } = extractSetupHostAndPort(hostHeader, getListenPort());
        const isPs = parsed.pathname.endsWith(".ps1");
        const caPemSha256 = opts.caCertPem ? computePemFileSha256(opts.caCertPem) : null;
        const scriptOpts = { host, port, caFingerprintSha256: opts.caFingerprintSha256 ?? null, caPemSha256, certFileName: opts.certFileName };
        const scriptBody = isPs ? renderTrustPowerShellScript(scriptOpts) : renderTrustShellScript(scriptOpts);
        respondPlainHttp(
          socket,
          200,
          "OK",
          [
            `Content-Type: ${isPs ? "text/plain" : "text/x-shellscript"}; charset=utf-8`,
            "Cache-Control: no-store",
            "X-Content-Type-Options: nosniff",
          ],
          scriptBody,
          headOnly,
        );
        return true;
      }
      if (parsed.pathname === "/tls/ca.crt" && opts.caCertPem) {
        const fileName = (opts.certFileName ?? "anyscreendive-ca.crt").replace(/[^A-Za-z0-9._-]/g, "") || "anyscreendive-ca.crt";
        respondPlainHttp(
          socket,
          200,
          "OK",
          [
            "Content-Type: application/x-x509-ca-cert",
            `Content-Disposition: attachment; filename="${fileName}"`,
            "Cache-Control: no-store",
            "X-Content-Type-Options: nosniff",
          ],
          opts.caCertPem,
          headOnly,
        );
        return true;
      }
    }
    respondPlainHttp(socket, 308, "Permanent Redirect", [
      `Location: https://${hostHeader}${safePath}`,
      "Cache-Control: no-store",
    ]);
    return true;
  };

  const onData = (chunk: Buffer) => {
    total += chunk.length;
    if (total > MAX_HTTP_HEADER_BYTES) {
      finish();
      respondPlainHttp(socket, 431, "Request Header Fields Too Large");
      return;
    }
    chunks.push(chunk);
    tryParse();
  };

  const onEnd = () => {
    if (!done) {
      finish();
      socket.destroy();
    }
  };

  const timer = setTimeout(() => {
    finish();
    socket.destroy();
  }, HTTP_PEEK_TIMEOUT_MS);
  timer.unref?.();

  if (total > MAX_HTTP_HEADER_BYTES) {
    finish();
    respondPlainHttp(socket, 431, "Request Header Fields Too Large");
    return;
  }
  if (!tryParse()) {
    socket.on("data", onData);
    socket.once("end", onEnd);
  }
}

function createTlsPeekBridge(sock: Socket, firstChunk: Buffer): Duplex {
  const remoteAddress = sock.remoteAddress;
  const remotePort = sock.remotePort;
  const remoteFamily = sock.remoteFamily;
  sock.pause();
  const bridge = new Duplex({
    read() {
      sock.resume();
    },
    write(data, encoding, cb) {
      sock.write(data, encoding, cb);
    },
    final(cb) {
      sock.end(cb);
    },
    destroy(err, cb) {
      sock.destroy(err ?? undefined);
      cb(err);
    },
  });
  Object.defineProperties(bridge, {
    remoteAddress: { value: remoteAddress, enumerable: true },
    remotePort: { value: remotePort, enumerable: true },
    remoteFamily: { value: remoteFamily, enumerable: true },
  });
  bridge.push(firstChunk);
  sock.on("data", (d: Buffer) => {
    if (!bridge.push(d)) sock.pause();
  });
  sock.once("end", () => bridge.push(null));
  sock.once("close", () => bridge.destroy());
  sock.on("error", (err) => bridge.destroy(err));
  return bridge;
}

export function createMultiplexedTlsServer(opts: MultiplexedTlsServerOptions): MultiplexedTlsServer {
  const httpsServer = https.createServer(
    {
      cert: opts.certPem,
      key: opts.keyPem,
      SNICallback: (_servername, cb) => {
        cb(null, opts.getSecureContext() ?? undefined);
      },
    },
    opts.requestHandler,
  );
  opts.wsHub.attach(httpsServer);
  httpsServer.on("secureConnection", (tlsSock: tls.TLSSocket) => {
    const parent = (
      tlsSock as unknown as { _parent?: { remoteAddress?: string; remotePort?: number; remoteFamily?: string } }
    )._parent;
    if (!tlsSock.remoteAddress && parent?.remoteAddress) {
      Object.defineProperty(tlsSock, "remoteAddress", { value: parent.remoteAddress, configurable: true });
      if (parent.remotePort) {
        Object.defineProperty(tlsSock, "remotePort", { value: parent.remotePort, configurable: true });
      }
      if (parent.remoteFamily) {
        Object.defineProperty(tlsSock, "remoteFamily", { value: parent.remoteFamily, configurable: true });
      }
    }
  });

  const rawSockets = new Set<Socket>();
  const rawServer = net.createServer((socket) => {
    rawSockets.add(socket);
    socket.once("close", () => rawSockets.delete(socket));
    socket.on("error", () => {});

    const timer = setTimeout(() => socket.destroy(), HTTP_PEEK_TIMEOUT_MS);
    timer.unref?.();
    socket.once("data", (chunk: Buffer) => {
      clearTimeout(timer);
      if (chunk.length > 0 && chunk[0] === 0x16) {
        const bridge = createTlsPeekBridge(socket, chunk);
        httpsServer.emit("connection", bridge);
      } else {
        handlePlainHttpRedirect(socket, chunk, opts, () => {
          const addr = rawServer.address() as AddressInfo | null;
          return addr?.port ?? 443;
        });
      }
    });
  });

  return {
    rawServer,
    httpsServer,
    address: () => rawServer.address() as AddressInfo | string | null,
    listen: (port: number, host: string) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => {
          rawServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          rawServer.off("error", onError);
          const addr = rawServer.address() as AddressInfo | null;
          resolve(addr?.port ?? port);
        };
        rawServer.once("error", onError).once("listening", onListening).listen(port, host);
      }),
    close: () =>
      new Promise<void>((resolve) => {
        const drainTimer = setTimeout(() => {
          httpsServer.closeAllConnections?.();
          for (const sock of rawSockets) sock.destroy();
        }, 500);
        drainTimer.unref?.();
        httpsServer.closeIdleConnections?.();
        rawServer.close(() => {
          httpsServer.close(() => {
            clearTimeout(drainTimer);
            resolve();
          });
        });
      }),
  };
}
