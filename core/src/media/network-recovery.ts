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

export function isIgnoredNetworkInterface(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return IGNORED_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function captureNetworkInterfaceSnapshot(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): NetworkInterfaceSnapshot {
  const snap: Record<string, string[]> = {};
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs || isIgnoredNetworkInterface(name)) continue;
    const active = addrs
      .filter((a) => !a.internal && (a.family === "IPv4" || a.family === "IPv6"))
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
