/**
 * Self-signed local Root CA & SAN server certificate generation, PEM/SAN helpers,
 * trust-command rendering, and on-disk TLS material inspection.
 */

import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import * as x509 from "@peculiar/x509";
import { writeTextAtomic } from "../shared/utils.ts";
import {
  collectLocalLanIps,
  computeCertSha256Fingerprint,
  computePemFileSha256,
} from "./tls-helpers.ts";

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

export interface TlsTrustCommandOptions {
  readonly caCertUrl?: string;
  readonly fingerprintSha256?: string | null;
  readonly caPemSha256?: string | null;
}

export interface LocalCaSanOptions {
  readonly configDir: string;
  readonly publicHost?: string;
  readonly allowedHosts?: readonly string[];
  readonly domain?: string;
  readonly acmeIp?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CA_VALIDITY_YEARS = 10;
const LEAF_VALIDITY_DAYS = 365;
const RENEW_BEFORE_DAYS = 30;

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

  const extras = [opts.publicHost, opts.domain, opts.acmeIp, ...(opts.allowedHosts ?? [])];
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

export async function ensureLocalCaAndLeaf(opts: LocalCaSanOptions): Promise<{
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
