/**
 * Tier 2 (ACME v2 via `acme-client`) and Tier 3 (Tailscale `tailscale cert`) certificate automation.
 * Supports HTTP-01 ephemeral challenge server, DNS-01 (Cloudflare REST API or external hook),
 * `shortlived` profile for public IP literals, disk persistence (`0o700`/`0o600`), and 12h hot renewal.
 */

import { X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import acme from "acme-client";
import { execa } from "execa";
import { isLoopbackHostname, isLoopbackUrl, writeJsonAtomic, writeTextAtomic, type CoreLogger } from "../shared/utils.ts";

export const LETSENCRYPT_PROD_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";
const RENEWAL_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const STANDARD_RENEW_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const SHORT_LIVED_MAX_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AcmeDnsProvider = "cloudflare";

export interface AcmeProvisionOptions {
  readonly configDir: string;
  readonly domain?: string;
  readonly acmeIp?: string;
  readonly acmeDirectory?: string;
  readonly acmeEmail?: string;
  readonly acmeHttpPort?: number;
  readonly acmeDnsProvider?: AcmeDnsProvider;
  readonly acmeDnsHook?: string;
  readonly logger: CoreLogger;
  readonly onRenewed?: (certPem: string, keyPem: string) => void;
}

export interface ManagedCertMaterial {
  readonly tier: "acme" | "tailscale";
  readonly certPem: string;
  readonly keyPem: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly expiresAt: string;
  dispose(): void;
}

interface AcmeMetaFile {
  readonly directoryUrl: string;
  readonly identifierType: "dns" | "ip";
  readonly identifierValue: string;
  readonly accountUrl?: string;
  readonly updatedAt: string;
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/**
 * Returns true only for globally routable IPv4/IPv6 literals eligible for public CA issuance.
 * Rejects loopback, RFC 1918, CGNAT, link-local, ULA, unspecified, and multicast addresses.
 */
export function isPublicIpForAcme(rawIp: string): boolean {
  const ip = normalizeHost(rawIp);
  const ver = net.isIP(ip);
  if (ver === 4) {
    const oct = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (oct.length !== 4 || oct.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return false;
    const [a, b] = oct as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a >= 224) return false;
    return true;
  }
  if (ver === 6) {
    if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:1") return false;
    if (/^::ffff:/i.test(ip)) return isPublicIpForAcme(ip.slice(7));
    if (/^f[cd]/i.test(ip)) return false; // ULA fc00::/7
    if (/^fe[89ab]/i.test(ip)) return false; // link-local fe80::/10
    if (/^ff/i.test(ip)) return false; // multicast
    return true;
  }
  return false;
}

export function shouldRenewCertPem(certPem: string, nowMs = Date.now()): boolean {
  try {
    const x509 = new X509Certificate(certPem);
    const validFromMs = Date.parse(x509.validFrom);
    const validToMs = Date.parse(x509.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || validToMs <= nowMs) return true;
    const totalMs = validToMs - validFromMs;
    const remainingMs = validToMs - nowMs;
    if (totalMs > 0 && totalMs <= SHORT_LIVED_MAX_LIFETIME_MS) {
      return remainingMs <= totalMs * 0.33;
    }
    return remainingMs <= STANDARD_RENEW_THRESHOLD_MS;
  } catch {
    return true;
  }
}

export function certMatchesIdentifier(certPem: string, type: "dns" | "ip", value: string): boolean {
  try {
    const x509 = new X509Certificate(certPem);
    const target = normalizeHost(value);
    const san = x509.subjectAltName ?? "";
    const parts = san.split(",").map((s) => s.trim());
    for (const part of parts) {
      if (type === "dns" && part.toLowerCase().startsWith("dns:")) {
        if (normalizeHost(part.slice(4)) === target) return true;
      }
      if (type === "ip" && part.toLowerCase().startsWith("ip address:")) {
        if (normalizeHost(part.slice(11)) === target) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function getCertExpiryIso(certPem: string): string {
  try {
    return new Date(Date.parse(new X509Certificate(certPem).validTo)).toISOString();
  } catch {
    return new Date(Date.now() + 90 * DAY_MS).toISOString();
  }
}

async function readTextOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJsonOptional<T>(filePath: string): Promise<T | null> {
  const raw = await readTextOptional(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function startHttp01Responder(
  port: number,
  challenges: Map<string, string>,
): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    const prefix = "/.well-known/acme-challenge/";
    if (req.method === "GET" && urlPath.startsWith(prefix)) {
      const token = urlPath.slice(prefix.length);
      const auth = challenges.get(token);
      if (auth) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(auth);
        return;
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface CloudflareRecordHandle {
  readonly zoneId: string;
  readonly recordId: string;
}

async function cloudflareRequest<T>(apiPath: string, token: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(`https://api.cloudflare.com/client/v4${apiPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await resp.json().catch(() => null)) as {
    success?: boolean;
    result?: T;
    errors?: Array<{ message?: string }>;
  } | null;
  if (!resp.ok || !body?.success) {
    const detail = body?.errors?.map((e) => e.message).filter(Boolean).join("; ") || `HTTP ${resp.status}`;
    throw new Error(`Cloudflare DNS API error: ${detail}`);
  }
  return body.result as T;
}

async function findCloudflareZoneId(domain: string, token: string): Promise<string> {
  const explicit = process.env.CLOUDFLARE_ZONE_ID?.trim();
  if (explicit) return explicit;
  const labels = normalizeHost(domain).split(".");
  for (let i = 0; i <= Math.max(0, labels.length - 2); i++) {
    const candidate = labels.slice(i).join(".");
    const zones = await cloudflareRequest<Array<{ id: string }>>(
      `/zones?name=${encodeURIComponent(candidate)}&status=active`,
      token,
    );
    if (zones[0]?.id) return zones[0].id;
  }
  throw new Error(`Unable to locate active Cloudflare zone for '${domain}'. Set CLOUDFLARE_ZONE_ID explicitly.`);
}

async function createCloudflareTxt(domain: string, recordName: string, value: string): Promise<CloudflareRecordHandle> {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is required for acmeDnsProvider=cloudflare.");
  const zoneId = await findCloudflareZoneId(domain, token);
  const created = await cloudflareRequest<{ id: string }>(`/zones/${zoneId}/dns_records`, token, {
    method: "POST",
    body: JSON.stringify({ type: "TXT", name: recordName, content: value, ttl: 60 }),
  });
  return { zoneId, recordId: created.id };
}

async function deleteCloudflareTxt(handle: CloudflareRecordHandle): Promise<void> {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!token) return;
  await cloudflareRequest(`/zones/${handle.zoneId}/dns_records/${handle.recordId}`, token, {
    method: "DELETE",
  }).catch(() => {});
}

const ACME_DNS_HOOK_ENV_ALLOWLIST = new Set([
  "PATH",
  "Path",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "SHELL",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

export function buildAcmeDnsHookEnv(
  params: {
    readonly domain: string;
    readonly recordName: string;
    readonly value: string;
    readonly extraEnvNames?: readonly string[];
  },
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const extraNames = new Set((params.extraEnvNames ?? []).map((n) => n.trim()).filter(Boolean));
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (typeof val !== "string" || val.length === 0) continue;
    if (ACME_DNS_HOOK_ENV_ALLOWLIST.has(key) || key.startsWith("ASD_DNS_") || extraNames.has(key)) {
      env[key] = val;
    }
  }
  env.ASD_DNS_DOMAIN = params.domain;
  env.ASD_DNS_RECORD = params.recordName;
  env.ASD_DNS_VALUE = params.value;
  return env;
}

async function runDnsHook(
  hookCmd: string,
  action: "present" | "cleanup",
  domain: string,
  recordName: string,
  value: string,
): Promise<void> {
  await execa(hookCmd, [action], {
    env: buildAcmeDnsHookEnv({ domain, recordName, value }),
    extendEnv: false,
    timeout: 60_000,
    reject: true,
  });
}

async function fetchAcmeDirectory(directoryUrl: string): Promise<{ meta?: { profiles?: Record<string, unknown> } }> {
  const resp = await fetch(directoryUrl, { signal: AbortSignal.timeout(5_000) });
  if (!resp.ok) {
    throw new Error(`ACME directory returned HTTP ${resp.status}: ${directoryUrl}`);
  }
  return (await resp.json()) as { meta?: { profiles?: Record<string, unknown> } };
}

function resolveIdentifier(opts: AcmeProvisionOptions, directoryUrl: string): { type: "dns" | "ip"; value: string } {
  const rawDomain = opts.domain?.trim();
  if (rawDomain) {
    return { type: "dns", value: normalizeHost(rawDomain) };
  }
  const rawIp = opts.acmeIp?.trim();
  if (!rawIp) {
    throw new Error("ACME requires either 'domain' or 'acmeIp'.");
  }
  const ip = normalizeHost(rawIp);
  if (!net.isIP(ip)) {
    throw new Error(`Invalid acmeIp literal: '${rawIp}'.`);
  }
  const isLoopbackCa = isLoopbackUrl(directoryUrl);
  if (!isLoopbackCa && (!isPublicIpForAcme(ip) || isLoopbackHostname(ip))) {
    throw new Error(
      `Refusing to request a public ACME certificate for non-public IP '${ip}'. ` +
        "Use a domain with DNS-01, Tailscale, or the built-in local CA.",
    );
  }
  return { type: "ip", value: ip };
}

function createRenewalScheduler(checkFn: () => Promise<void>, logger: CoreLogger): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void checkFn()
      .catch((err) => logger.warn(`TLS renewal check failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        inFlight = false;
      });
  }, RENEWAL_CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function issueAcmeCertificate(
  opts: AcmeProvisionOptions,
  acmeDir: string,
  directoryUrl: string,
  identifier: { type: "dns" | "ip"; value: string },
): Promise<{ certPem: string; keyPem: string }> {
  await mkdir(acmeDir, { recursive: true, mode: 0o700 });
  const accountKeyPath = path.join(acmeDir, "account-key.pem");
  const accountUrlPath = path.join(acmeDir, "account-url.txt");
  const metaPath = path.join(acmeDir, "meta.json");
  const certPath = path.join(acmeDir, "cert.pem");
  const keyPath = path.join(acmeDir, "key.pem");

  const prevMeta = await readJsonOptional<AcmeMetaFile>(metaPath);
  const savedAccountKey = await readTextOptional(accountKeyPath);
  const accountKeyPem =
    savedAccountKey?.trim() || (await acme.crypto.createPrivateEcdsaKey("P-256")).toString("utf8");
  if (!savedAccountKey?.trim()) {
    await writeTextAtomic(accountKeyPath, accountKeyPem, 0o600);
  }
  const savedAccountUrl =
    prevMeta?.directoryUrl === directoryUrl ? (await readTextOptional(accountUrlPath))?.trim() : undefined;

  const isLoopbackCa = isLoopbackUrl(directoryUrl);
  const client = new acme.Client({
    directoryUrl,
    accountKey: accountKeyPem,
    backoffAttempts: isLoopbackCa ? 1 : 2,
    backoffMin: 300,
    backoffMax: 1_500,
    ...(savedAccountUrl ? { accountUrl: savedAccountUrl } : {}),
  });

  // Fast preflight avoids acme-client's 75s axios retry loop when directory is unreachable.
  const directoryJson = await fetchAcmeDirectory(directoryUrl);
  const useShortLived =
    identifier.type === "ip" &&
    (/letsencrypt\.org/i.test(directoryUrl) ||
      Boolean(directoryJson?.meta?.profiles && "shortlived" in directoryJson.meta.profiles));
  if (!savedAccountUrl) {
    await client.createAccount({
      termsOfServiceAgreed: true,
      ...(opts.acmeEmail?.trim() ? { contact: [`mailto:${opts.acmeEmail.trim()}`] } : {}),
    });
    const newUrl = client.getAccountUrl();
    if (newUrl) await writeTextAtomic(accountUrlPath, newUrl, 0o600);
  }

  const orderReq = {
    identifiers: [{ type: identifier.type, value: identifier.value }],
    ...(useShortLived ? { profile: "shortlived" } : {}),
  };
  const order = await client.createOrder(orderReq);
  const authorizations = await client.getAuthorizations(order);

  const useDns01 = Boolean(identifier.type === "dns" && (opts.acmeDnsProvider || opts.acmeDnsHook));
  const preferredType = useDns01 ? "dns-01" : "http-01";
  const httpChallenges = new Map<string, string>();
  const cfRecords = new Map<string, CloudflareRecordHandle>();
  const dnsCleanups: Array<() => Promise<void>> = [];
  let httpResponder: { port: number; close(): Promise<void> } | null = null;

  try {
    if (!useDns01) {
      httpResponder = await startHttp01Responder(opts.acmeHttpPort ?? 80, httpChallenges);
    }

    for (const authz of authorizations) {
      if (authz.status === "valid") continue;
      const challenge = authz.challenges.find((ch) => ch.type === preferredType);
      if (!challenge) {
        throw new Error(`ACME authorization missing '${preferredType}' challenge for ${authz.identifier.value}.`);
      }
      const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);
      if (preferredType === "http-01") {
        httpChallenges.set(challenge.token, keyAuthorization);
      } else {
        const recordName = `_acme-challenge.${normalizeHost(authz.identifier.value)}`;
        if (opts.acmeDnsProvider === "cloudflare") {
          const handle = await createCloudflareTxt(authz.identifier.value, recordName, keyAuthorization);
          cfRecords.set(challenge.token, handle);
          dnsCleanups.push(() => deleteCloudflareTxt(handle));
        } else if (opts.acmeDnsHook) {
          await runDnsHook(opts.acmeDnsHook, "present", authz.identifier.value, recordName, keyAuthorization);
          dnsCleanups.push(() =>
            runDnsHook(opts.acmeDnsHook!, "cleanup", authz.identifier.value, recordName, keyAuthorization).catch(() => {}),
          );
        }
      }
      if (!isLoopbackCa) {
        await client.verifyChallenge(authz, challenge).catch(() => {});
      }
      await client.completeChallenge(challenge);
      await client.waitForValidStatus(challenge);
    }

    const [keyBuf, csrBuf] = await acme.crypto.createCsr({
      commonName: identifier.value,
      altNames: [identifier.value],
    });
    const finalized = await client.finalizeOrder(order, csrBuf);
    const certPem = await client.getCertificate(finalized);
    const keyPem = keyBuf.toString("utf8");

    await writeTextAtomic(certPath, certPem, 0o600);
    await writeTextAtomic(keyPath, keyPem, 0o600);
    await writeJsonAtomic(
      metaPath,
      {
        directoryUrl,
        identifierType: identifier.type,
        identifierValue: identifier.value,
        accountUrl: client.getAccountUrl() || savedAccountUrl,
        updatedAt: new Date().toISOString(),
      } satisfies AcmeMetaFile,
      0o600,
    );
    return { certPem, keyPem };
  } finally {
    if (httpResponder) await httpResponder.close().catch(() => {});
    for (const cleanup of dnsCleanups) await cleanup().catch(() => {});
    cfRecords.clear();
  }
}

export async function provisionAcmeCert(opts: AcmeProvisionOptions): Promise<ManagedCertMaterial> {
  const directoryUrl = opts.acmeDirectory?.trim() || LETSENCRYPT_PROD_DIRECTORY;
  const identifier = resolveIdentifier(opts, directoryUrl);
  const acmeDir = path.join(opts.configDir, "tls", "acme");
  const certPath = path.join(acmeDir, "cert.pem");
  const keyPath = path.join(acmeDir, "key.pem");
  const metaPath = path.join(acmeDir, "meta.json");

  const existingMeta = await readJsonOptional<AcmeMetaFile>(metaPath);
  const existingCert = await readTextOptional(certPath);
  const existingKey = await readTextOptional(keyPath);

  let certPem: string;
  let keyPem: string;
  const reusable =
    existingCert &&
    existingKey &&
    existingMeta?.directoryUrl === directoryUrl &&
    existingMeta.identifierType === identifier.type &&
    existingMeta.identifierValue === identifier.value &&
    certMatchesIdentifier(existingCert, identifier.type, identifier.value) &&
    !shouldRenewCertPem(existingCert);

  if (reusable) {
    certPem = existingCert;
    keyPem = existingKey;
  } else {
    const issued = await issueAcmeCertificate(opts, acmeDir, directoryUrl, identifier);
    certPem = issued.certPem;
    keyPem = issued.keyPem;
  }

  const stopTimer = createRenewalScheduler(async () => {
    const current = await readTextOptional(certPath);
    if (current && !shouldRenewCertPem(current)) return;
    const renewed = await issueAcmeCertificate(opts, acmeDir, directoryUrl, identifier);
    opts.onRenewed?.(renewed.certPem, renewed.keyPem);
    opts.logger.info(`Renewed ACME TLS certificate for ${identifier.value}`);
  }, opts.logger);

  return {
    tier: "acme",
    certPem,
    keyPem,
    certPath,
    keyPath,
    expiresAt: getCertExpiryIso(certPem),
    dispose: stopTimer,
  };
}

export async function tryTailscaleCert(opts: {
  readonly configDir: string;
  readonly logger: CoreLogger;
  readonly onRenewed?: (certPem: string, keyPem: string) => void;
}): Promise<ManagedCertMaterial | null> {
  const statusRes = await execa("tailscale", ["status", "--json"], { timeout: 2_000, reject: false });
  if (statusRes.exitCode !== 0 || !statusRes.stdout.trim()) return null;
  let domain: string | undefined;
  try {
    const parsed = JSON.parse(statusRes.stdout) as { CertDomains?: unknown };
    if (Array.isArray(parsed.CertDomains) && typeof parsed.CertDomains[0] === "string") {
      domain = normalizeHost(parsed.CertDomains[0]);
    }
  } catch {
    return null;
  }
  if (!domain || !/^[a-z0-9.-]+$/i.test(domain) || !domain.includes(".")) return null;

  const tsDir = path.join(opts.configDir, "tls", "tailscale");
  await mkdir(tsDir, { recursive: true, mode: 0o700 });
  const certPath = path.join(tsDir, "cert.pem");
  const keyPath = path.join(tsDir, "key.pem");

  const runCert = async (): Promise<boolean> => {
    const res = await execa("tailscale", ["cert", "--cert-file", certPath, "--key-file", keyPath, domain], {
      timeout: 15_000,
      reject: false,
    });
    if (res.exitCode !== 0) return false;
    if (process.platform !== "win32") {
      await chmod(keyPath, 0o600).catch(() => {});
      await chmod(certPath, 0o644).catch(() => {});
    }
    return true;
  };

  let certPem = await readTextOptional(certPath);
  let keyPem = await readTextOptional(keyPath);
  const valid =
    certPem && keyPem && certMatchesIdentifier(certPem, "dns", domain) && !shouldRenewCertPem(certPem);
  if (!valid) {
    if (!(await runCert())) return null;
    certPem = await readTextOptional(certPath);
    keyPem = await readTextOptional(keyPath);
  }
  if (!certPem || !keyPem) return null;

  const stopTimer = createRenewalScheduler(async () => {
    const current = await readTextOptional(certPath);
    if (current && !shouldRenewCertPem(current)) return;
    if (!(await runCert())) return;
    const nextCert = await readTextOptional(certPath);
    const nextKey = await readTextOptional(keyPath);
    if (nextCert && nextKey) {
      opts.onRenewed?.(nextCert, nextKey);
      opts.logger.info(`Renewed Tailscale TLS certificate for ${domain}`);
    }
  }, opts.logger);

  return {
    tier: "tailscale",
    certPem,
    keyPem,
    certPath,
    keyPath,
    expiresAt: getCertExpiryIso(certPem),
    dispose: stopTimer,
  };
}
