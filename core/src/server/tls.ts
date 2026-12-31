/**
 * 4-tier zero-touch TLS runtime (`custom` -> `acme` -> `tailscale` -> `local-ca`)
 * built on Node 24 `crypto.subtle` + `@peculiar/x509` (MIT, zero hand-rolled ASN.1),
 * plus same-port TLS/HTTP `308` multiplexer with hot-swappable `SNICallback`.
 */

import { X509Certificate, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import https, { type Server as HttpsServer } from "node:https";
import net, { type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as x509 from "@peculiar/x509";
import { isLoopbackHostname, writeTextAtomic, type CoreLogger } from "../shared/utils.ts";
import { provisionAcmeCert, tryTailscaleCert, type AcmeDnsProvider } from "./acme.ts";
import { renderProfilePushPowerShellScript, renderProfilePushShellScript } from "./profile-push.ts";
import {
  extractSetupHostAndPort,
  renderLocalCaSetupHtml,
  renderTrustPowerShellScript,
  renderTrustShellScript,
} from "./setup-page.ts";
import type { CoreWsHub } from "./ws-hub.ts";

export type TlsMode = "auto" | "custom" | "off";
export type TlsTier = "custom" | "acme" | "tailscale" | "local-ca" | "off";

export interface TlsMaterialInfo {
  readonly tier: TlsTier;
  readonly caCertPath: string | null;
  readonly caFingerprintSha256?: string | null;
  readonly caPemSha256?: string | null;
  readonly certPath: string | null;
  readonly keyPath: string | null;
  readonly subject: string | null;
  readonly issuer: string | null;
  readonly sanDns: string[];
  readonly sanIps: string[];
  readonly notBefore: string | null;
  readonly notAfter: string | null;
  readonly remainingDays: number | null;
}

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

const DAY_MS = 24 * 60 * 60 * 1000;
const CA_VALIDITY_YEARS = 10;
const LEAF_VALIDITY_DAYS = 365;
const RENEW_BEFORE_DAYS = 30;
const MAX_HTTP_HEADER_BYTES = 8_192;
const HTTP_PEEK_TIMEOUT_MS = 5_000;

export function resolveTlsMode(bindHost: string, requested?: TlsMode, remote = false): TlsMode {
  if (requested === "auto" || requested === "custom" || requested === "off") return requested;
  if (remote) return "auto";
  return isLoopbackHostname(bindHost) ? "off" : "auto";
}

function stripHostPort(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end) : trimmed.replace(/^\[|\]$/g, "");
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

const VIRTUAL_IFACE_RE = /^(lo|awdl|llw|docker|br-|veth|cni|flannel|calico|kube|virbr|podman|zt)/i;

function isCgnatIpv4(addr: string): boolean {
  const parts = addr.split(".");
  if (parts.length !== 4) return false;
  const a = Number.parseInt(parts[0] ?? "", 10);
  const b = Number.parseInt(parts[1] ?? "", 10);
  return a === 100 && b >= 64 && b <= 127;
}

function rankLocalIp(addr: string, family: "IPv4" | "IPv6"): number {
  if (family === "IPv4") {
    return isCgnatIpv4(addr) ? 1 : 0;
  }
  return 3;
}

export function collectLocalLanIps(
  ifacesOverride?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): string[] {
  const ifaces = ifacesOverride ?? os.networkInterfaces();
  const bestRank = new Map<string, number>();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family === "IPv4") {
        if (entry.address.startsWith("169.254.")) continue;
        const rank = rankLocalIp(entry.address, "IPv4");
        const prev = bestRank.get(entry.address);
        if (prev === undefined || rank < prev) bestRank.set(entry.address, rank);
      } else if (entry.family === "IPv6") {
        const lower = entry.address.toLowerCase();
        if (lower.startsWith("fe80:") || lower === "::1") continue;
        if (!bestRank.has(lower)) bestRank.set(lower, rankLocalIp(lower, "IPv6"));
      }
    }
  }
  return [...bestRank.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([addr]) => addr);
}

export function computeCertSha256Fingerprint(certPem: string): string | null {
  try {
    return new X509Certificate(certPem).fingerprint256.toUpperCase();
  } catch {
    return null;
  }
}

export function computePemFileSha256(certPem: string): string {
  return createHash("sha256").update(Buffer.from(certPem, "utf8")).digest("hex");
}

export interface TlsTrustCommandOptions {
  readonly caCertUrl?: string;
  readonly fingerprintSha256?: string | null;
  readonly caPemSha256?: string | null;
}

export function getTlsTrustCommands(
  caCertPath: string,
  opts: TlsTrustCommandOptions = {},
): {
  readonly macos: string;
  readonly linux: string;
  readonly windows: string;
} {
  const remoteUrl = opts.caCertUrl?.trim();
  if (remoteUrl) {
    const escapedUrl = remoteUrl.replace(/'/g, "'\\''");
    const pemHex = opts.caPemSha256?.replace(/[^0-9a-f]/gi, "").toLowerCase() ?? "";
    const derHex = opts.fingerprintSha256?.replace(/[^0-9a-f]/gi, "").toLowerCase() ?? "";
    const macVerify = pemHex
      ? `echo '${pemHex}  '"$tmp" | shasum -a 256 -c - && `
      : derHex
        ? `test "$(openssl x509 -in "$tmp" -outform DER | shasum -a 256 | awk '{print $1}')" = '${derHex}' && `
        : "";
    const linuxVerify = pemHex
      ? `echo '${pemHex}  '"$tmp" | sha256sum -c - && `
      : derHex
        ? `test "$(openssl x509 -in "$tmp" -outform DER | sha256sum | awk '{print $1}')" = '${derHex}' && `
        : "";
    const winVerify = pemHex
      ? `if ((Get-FileHash -Algorithm SHA256 $f).Hash.ToLower() -ne '${pemHex}') { Remove-Item $f; throw 'SHA-256 mismatch' }; `
      : derHex
        ? `if ([System.Security.Cryptography.X509Certificates.X509Certificate2]::new($f).GetCertHashString('SHA256').ToLowerInvariant() -ne '${derHex}') { Remove-Item $f; throw 'SHA-256 mismatch' }; `
        : "";
    return {
      macos: `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSLk '${escapedUrl}' -o "$tmp" && ${macVerify}sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$tmp"`,
      linux: `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSLk '${escapedUrl}' -o "$tmp" && ${linuxVerify}sudo cp "$tmp" /usr/local/share/ca-certificates/anyscreendive-ca.crt && sudo update-ca-certificates`,
      windows: `powershell -NoProfile -Command "$f=Join-Path $env:TEMP 'asd-ca.crt'; curl.exe -fsSLk '${escapedUrl}' -o $f; ${winVerify}certutil -addstore -user Root $f; Remove-Item $f"`,
    };
  }
  const escapedPosix = caCertPath.replace(/'/g, "'\\''");
  return {
    macos: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain '${escapedPosix}'`,
    linux: `sudo cp '${escapedPosix}' /usr/local/share/ca-certificates/anyscreendive-ca.crt && sudo update-ca-certificates`,
    windows: `certutil -addstore -user Root "${caCertPath.replace(/"/g, '""')}"`,
  };
}

function parseSanLists(certPem: string): { sanDns: string[]; sanIps: string[] } {
  const sanDns: string[] = [];
  const sanIps: string[] = [];
  try {
    const raw = new X509Certificate(certPem).subjectAltName ?? "";
    for (const part of raw.split(",")) {
      const item = part.trim();
      if (item.toLowerCase().startsWith("dns:")) sanDns.push(item.slice(4).trim().toLowerCase());
      else if (item.toLowerCase().startsWith("ip address:")) sanIps.push(item.slice(11).trim().toLowerCase());
    }
  } catch {
    // ignore parse failure
  }
  return { sanDns: sanDns.sort(), sanIps: sanIps.sort() };
}

function buildSanEntries(opts: {
  publicHost?: string;
  allowedHosts?: readonly string[];
  domain?: string;
  acmeIp?: string;
}): { jsonSans: Array<{ type: "dns" | "ip"; value: string }>; dnsSet: string[]; ipSet: string[] } {
  const dns = new Set<string>(["localhost"]);
  const ips = new Set<string>(["127.0.0.1", "::1"]);

  const hostname = os.hostname().trim().toLowerCase();
  if (hostname && !net.isIP(hostname) && /^[a-z0-9.-]+$/i.test(hostname)) {
    dns.add(hostname);
  }
  for (const ip of collectLocalLanIps()) ips.add(ip.toLowerCase());

  const extras = [
    opts.publicHost,
    opts.domain,
    opts.acmeIp,
    ...(opts.allowedHosts ?? []),
  ];
  for (const raw of extras) {
    if (!raw?.trim()) continue;
    const host = stripHostPort(raw);
    if (!host) continue;
    if (net.isIP(host)) ips.add(host);
    else if (/^[a-z0-9*.-]+$/i.test(host)) dns.add(host);
  }

  const dnsSet = [...dns].sort();
  const ipSet = [...ips].sort();
  const jsonSans: Array<{ type: "dns" | "ip"; value: string }> = [
    ...dnsSet.map((value) => ({ type: "dns" as const, value })),
    ...ipSet.map((value) => ({ type: "ip" as const, value })),
  ];
  return { jsonSans, dnsSet, ipSet };
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const buf = Buffer.from(body, "base64");
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function arrayBufferToPem(label: string, raw: ArrayBuffer): string {
  const b64 = Buffer.from(raw).toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function randomSerialHex(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[0] = (bytes[0] ?? 1) & 0x7f || 1;
  return Buffer.from(bytes).toString("hex");
}

async function generateEcdsaP256KeyPair(): Promise<{ pair: CryptoKeyPair; privateKeyPem: string }> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey);
  return { pair, privateKeyPem: arrayBufferToPem("PRIVATE KEY", pkcs8) };
}

async function importEcdsaPrivateKey(pkcs8Pem: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(pkcs8Pem),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  );
}

async function readTextOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function remainingCertDays(certPem: string): number {
  try {
    return Math.floor((Date.parse(new X509Certificate(certPem).validTo) - Date.now()) / DAY_MS);
  } catch {
    return -1;
  }
}

async function ensureLocalCaAndLeaf(opts: ResolveTlsRuntimeOptions): Promise<{
  certPem: string;
  keyPem: string;
  caCertPem: string;
  caCertPath: string;
  certPath: string;
  keyPath: string;
}> {
  const tlsDir = path.join(opts.configDir, "tls");
  const caCertPath = path.join(tlsDir, "ca.crt");
  const caKeyPath = path.join(tlsDir, "ca-key.pem");
  const certPath = path.join(tlsDir, "server.crt");
  const keyPath = path.join(tlsDir, "server-key.pem");
  const webCrypto = globalThis.crypto as unknown as Crypto;

  let caCertPem = await readTextOptional(caCertPath);
  let caKeyPem = await readTextOptional(caKeyPath);
  let caSigningKey: CryptoKey | null = null;
  let caX509: x509.X509Certificate | null = null;

  if (caCertPem && caKeyPem && remainingCertDays(caCertPem) >= RENEW_BEFORE_DAYS) {
    try {
      caX509 = new x509.X509Certificate(caCertPem);
      caSigningKey = await importEcdsaPrivateKey(caKeyPem);
    } catch {
      caX509 = null;
      caSigningKey = null;
    }
  }

  if (!caCertPem || !caKeyPem || !caX509 || !caSigningKey) {
    const { pair, privateKeyPem } = await generateEcdsaP256KeyPair();
    const notBefore = new Date(Date.now() - 5 * 60 * 1000);
    const notAfter = new Date(Date.now() + CA_VALIDITY_YEARS * 365 * DAY_MS);
    const ski = await x509.SubjectKeyIdentifierExtension.create(pair.publicKey, false, webCrypto);
    caX509 = await x509.X509CertificateGenerator.createSelfSigned(
      {
        name: "CN=AnyScreenDive Local Root CA, O=AnyScreenDive",
        serialNumber: randomSerialHex(),
        notBefore,
        notAfter,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
        keys: pair,
        extensions: [
          new x509.BasicConstraintsExtension(true, undefined, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
          ski,
        ],
      },
      webCrypto,
    );
    caCertPem = caX509.toString("pem");
    caKeyPem = privateKeyPem;
    caSigningKey = pair.privateKey;
    await writeTextAtomic(caCertPath, caCertPem, 0o644);
    await writeTextAtomic(caKeyPath, caKeyPem, 0o600);
  }

  const desired = buildSanEntries(opts);
  const existingLeafPem = await readTextOptional(certPath);
  const existingLeafKey = await readTextOptional(keyPath);
  let leafReusable = false;

  if (existingLeafPem && existingLeafKey && remainingCertDays(existingLeafPem) >= RENEW_BEFORE_DAYS) {
    try {
      const nodeLeaf = new X509Certificate(existingLeafPem);
      const nodeCa = new X509Certificate(caCertPem);
      const currentSans = parseSanLists(existingLeafPem);
      const sameDns = JSON.stringify(currentSans.sanDns) === JSON.stringify(desired.dnsSet);
      const sameIps = JSON.stringify(currentSans.sanIps) === JSON.stringify(desired.ipSet);
      if (nodeLeaf.checkIssued(nodeCa) && nodeLeaf.verify(nodeCa.publicKey) && sameDns && sameIps) {
        leafReusable = true;
      }
    } catch {
      leafReusable = false;
    }
  }

  if (leafReusable && existingLeafPem && existingLeafKey) {
    return { certPem: existingLeafPem, keyPem: existingLeafKey, caCertPem, caCertPath, certPath, keyPath };
  }

  const leafKeys = await generateEcdsaP256KeyPair();
  const caNodePub = new X509Certificate(caCertPem).publicKey;
  const caCryptoPub = await globalThis.crypto.subtle.importKey(
    "spki",
    caNodePub.export({ type: "spki", format: "der" }),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const aki = await x509.AuthorityKeyIdentifierExtension.create(caCryptoPub, false, webCrypto);
  const ski = await x509.SubjectKeyIdentifierExtension.create(leafKeys.pair.publicKey, false, webCrypto);
  const cn = desired.dnsSet[0] ?? desired.ipSet[0] ?? "localhost";
  const notBefore = new Date(Date.now() - 5 * 60 * 1000);
  const notAfter = new Date(Date.now() + LEAF_VALIDITY_DAYS * DAY_MS);

  const leafX509 = await x509.X509CertificateGenerator.create(
    {
      serialNumber: randomSerialHex(),
      subject: `CN=${cn}`,
      issuer: caX509.subject,
      notBefore,
      notAfter,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      publicKey: leafKeys.pair.publicKey,
      signingKey: caSigningKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment,
          true,
        ),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension(desired.jsonSans, false),
        ski,
        aki,
      ],
    },
    webCrypto,
  );

  const certPem = leafX509.toString("pem");
  const keyPem = leafKeys.privateKeyPem;
  await writeTextAtomic(certPath, certPem, 0o644);
  await writeTextAtomic(keyPath, keyPem, 0o600);
  return { certPem, keyPem, caCertPem, caCertPath, certPath, keyPath };
}

function createDisabledTlsRuntime(): ResolvedTlsRuntime {
  return {
    enabled: false,
    tier: "off",
    certPem: null,
    keyPem: null,
    caCertPem: null,
    caCertPath: null,
    certPath: null,
    keyPath: null,
    getSecureContext: () => null,
    updateCertificate: () => {},
    dispose: () => {},
  };
}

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

export async function inspectTlsMaterial(configDir: string): Promise<TlsMaterialInfo | null> {
  const candidates: Array<{ tier: TlsTier; certPath: string; keyPath: string; caCertPath: string | null }> = [
    {
      tier: "acme",
      certPath: path.join(configDir, "tls", "acme", "cert.pem"),
      keyPath: path.join(configDir, "tls", "acme", "key.pem"),
      caCertPath: null,
    },
    {
      tier: "tailscale",
      certPath: path.join(configDir, "tls", "tailscale", "cert.pem"),
      keyPath: path.join(configDir, "tls", "tailscale", "key.pem"),
      caCertPath: null,
    },
    {
      tier: "local-ca",
      certPath: path.join(configDir, "tls", "server.crt"),
      keyPath: path.join(configDir, "tls", "server-key.pem"),
      caCertPath: path.join(configDir, "tls", "ca.crt"),
    },
  ];
  for (const item of candidates) {
    const certPem = await readTextOptional(item.certPath);
    if (!certPem) continue;
    try {
      const parsed = new X509Certificate(certPem);
      const { sanDns, sanIps } = parseSanLists(certPem);
      const notBeforeMs = Date.parse(parsed.validFrom);
      const notAfterMs = Date.parse(parsed.validTo);
      const caPem = item.caCertPath ? await readTextOptional(item.caCertPath) : null;
      const caFingerprintSha256 = caPem ? computeCertSha256Fingerprint(caPem) : null;
      const caPemSha256 = caPem ? computePemFileSha256(caPem) : null;
      return {
        tier: item.tier,
        caCertPath: item.caCertPath,
        ...(caFingerprintSha256 ? { caFingerprintSha256 } : {}),
        ...(caPemSha256 ? { caPemSha256 } : {}),
        certPath: item.certPath,
        keyPath: item.keyPath,
        subject: parsed.subject,
        issuer: parsed.issuer,
        sanDns,
        sanIps,
        notBefore: Number.isFinite(notBeforeMs) ? new Date(notBeforeMs).toISOString() : null,
        notAfter: Number.isFinite(notAfterMs) ? new Date(notAfterMs).toISOString() : null,
        remainingDays: Number.isFinite(notAfterMs) ? Math.floor((notAfterMs - Date.now()) / DAY_MS) : null,
      };
    } catch {
      continue;
    }
  }
  return null;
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
      if (parsed.pathname === "/tls/trust.sh" || parsed.pathname === "/tls/trust.ps1" || parsed.pathname === "/profiles/push.sh" || parsed.pathname === "/profiles/push.ps1") {
        const { host, port } = extractSetupHostAndPort(hostHeader, getListenPort());
        const isPs = parsed.pathname.endsWith(".ps1");
        const caPemSha256 = opts.caCertPem ? computePemFileSha256(opts.caCertPem) : null;
        const scriptOpts = { host, port, caFingerprintSha256: opts.caFingerprintSha256 ?? null, caPemSha256, certFileName: opts.certFileName };
        const pluginId = parsed.searchParams.get("pluginId")?.trim() || undefined;
        const scriptBody = parsed.pathname.startsWith("/profiles/")
          ? (isPs ? renderProfilePushPowerShellScript({ ...scriptOpts, protocol: "https", pluginId }) : renderProfilePushShellScript({ ...scriptOpts, protocol: "https", pluginId }))
          : (isPs ? renderTrustPowerShellScript(scriptOpts) : renderTrustShellScript(scriptOpts));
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
