import { X509Certificate, createHash } from "node:crypto";
import os from "node:os";
import { isLoopbackHostname } from "../shared/utils.ts";
import type { ResolvedTlsRuntime, TlsMode } from "./tls.ts";

export function resolveTlsMode(bindHost: string, requested?: TlsMode, remote = false): TlsMode {
  if (requested === "auto" || requested === "custom" || requested === "off") return requested;
  if (remote) return "auto";
  return isLoopbackHostname(bindHost) ? "off" : "auto";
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

export function createDisabledTlsRuntime(): ResolvedTlsRuntime {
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
