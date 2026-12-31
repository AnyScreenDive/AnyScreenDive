import os from "node:os";

export type NetworkInterfaceSnapshot = Readonly<Record<string, readonly string[]>>;

export interface NetworkInterfaceChange {
  readonly changedInterfaces: readonly string[];
}

const IGNORED_INTERFACE_PREFIXES = [
  "lo",
  "awdl",
  "llw",
  "bridge",
  "docker",
  "veth",
  "br-",
  "virbr",
  "vmnet",
] as const;

export function isIgnoredNetworkInterface(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const lower = name.trim().toLowerCase();
  if (platform === "darwin" && lower.startsWith("utun")) return true;
  return IGNORED_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isLinkLocalIpv6(address: string): boolean {
  return address.trim().toLowerCase().startsWith("fe80:");
}

export function captureNetworkInterfaceSnapshot(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
  platform: NodeJS.Platform = process.platform,
): NetworkInterfaceSnapshot {
  const snap: Record<string, string[]> = {};
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs || isIgnoredNetworkInterface(name, platform)) continue;
    const active = addrs
      .filter(
        (a) =>
          !a.internal &&
          (a.family === "IPv4" || (a.family === "IPv6" && !isLinkLocalIpv6(a.address))),
      )
      .map((a) => `${a.family}:${a.address}`)
      .sort();
    if (active.length > 0) snap[name] = active;
  }
  return snap;
}

export function diffNetworkInterfaceSnapshots(
  prev: NetworkInterfaceSnapshot,
  next: NetworkInterfaceSnapshot,
): NetworkInterfaceChange | null {
  const names = new Set([...Object.keys(prev), ...Object.keys(next)]);
  const changed: string[] = [];
  for (const name of names) {
    const a = prev[name] ?? [];
    const b = next[name] ?? [];
    if (a.length !== b.length || a.some((val, idx) => val !== b[idx])) {
      changed.push(name);
    }
  }
  return changed.length > 0 ? { changedInterfaces: changed.sort() } : null;
}
