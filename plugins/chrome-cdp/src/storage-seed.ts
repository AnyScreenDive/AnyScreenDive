import type { Client as CdpClient } from "chrome-remote-interface";
import { randomBytes } from "node:crypto";
import { withCdpTimeout } from "./process-safety.ts";

export interface StorageSeedEntry {
  readonly name: string;
  readonly value: string;
}

export interface StorageSeedOriginInput {
  readonly origin: string;
  readonly localStorage?: readonly StorageSeedEntry[];
}

export interface NormalizedStorageSeedOrigin {
  readonly origin: string;
  readonly localStorage: readonly StorageSeedEntry[];
}

export interface NormalizedStorageSeed {
  readonly origins: readonly NormalizedStorageSeedOrigin[];
  readonly clearOrigins: readonly string[];
  readonly entriesCount: number;
  readonly skippedOrigins: number;
}

export function normalizeStorageOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function normalizeStorageSeed(
  origins: readonly StorageSeedOriginInput[] = [],
  clearOrigins: readonly string[] = [],
): NormalizedStorageSeed {
  const seedMap = new Map<string, Map<string, string>>();
  const clear = new Set<string>();
  let skippedOrigins = 0;
  for (const raw of clearOrigins) {
    const origin = normalizeStorageOrigin(raw);
    if (origin) clear.add(origin);
  }
  for (const item of origins) {
    const origin = normalizeStorageOrigin(item?.origin);
    if (!origin) {
      skippedOrigins += 1;
      continue;
    }
    clear.add(origin);
    const entries = new Map<string, string>();
    for (const entry of item.localStorage ?? []) {
      const name = typeof entry?.name === "string" ? entry.name.trim() : "";
      if (!name) continue;
      entries.set(name, typeof entry.value === "string" ? entry.value : String(entry.value ?? ""));
    }
    if (entries.size === 0) continue;
    const merged = seedMap.get(origin) ?? new Map<string, string>();
    for (const [name, value] of entries) merged.set(name, value);
    seedMap.set(origin, merged);
  }
  const normalizedOrigins = [...seedMap.entries()].map(([origin, entries]) => ({
    origin,
    localStorage: [...entries.entries()].map(([name, value]) => ({ name, value })),
  }));
  const entriesCount = normalizedOrigins.reduce((sum, item) => sum + item.localStorage.length, 0);
  return { origins: normalizedOrigins, clearOrigins: [...clear], entriesCount, skippedOrigins };
}

export function buildStorageSeedScript(
  seed: NormalizedStorageSeed,
  nonce = randomBytes(6).toString("hex"),
): string | null {
  const map: Record<string, Array<[string, string]>> = {};
  for (const origin of seed.clearOrigins) map[origin] = [];
  for (const item of seed.origins) {
    map[item.origin] = item.localStorage.map((entry) => [entry.name, entry.value]);
  }
  if (Object.keys(map).length === 0) return null;
  const payload = JSON.stringify(map)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const marker = JSON.stringify(nonce);
  const key = JSON.stringify("__md_ls_seed_id");
  return (
    `(() => { const MAP = ${payload}; const ID = ${marker}; const KEY = ${key}; ` +
    "try { const entries = MAP[location.origin]; if (!entries) return; " +
    "let seeded = false; try { seeded = sessionStorage.getItem(KEY) === ID; } catch {} " +
    "if (!seeded) { try { sessionStorage.clear(); } catch {} try { sessionStorage.setItem(KEY, ID); } catch {} " +
    "for (const [n, v] of entries) { try { localStorage.setItem(n, v); } catch {} } } else { " +
    "for (const [n, v] of entries) { try { if (localStorage.getItem(n) === null) localStorage.setItem(n, v); } catch {} } } } catch {} })();"
  );
}

export async function applyStorageSeed(
  client: CdpClient,
  previousScriptId: string | null,
  origins: readonly StorageSeedOriginInput[] = [],
  clearOrigins: readonly string[] = [],
): Promise<{ scriptId: string | null; result: NormalizedStorageSeed }> {
  if (previousScriptId) {
    await withCdpTimeout(
      client.Page.removeScriptToEvaluateOnNewDocument({ identifier: previousScriptId }),
      3_000,
      "Page.removeScriptToEvaluateOnNewDocument",
    ).catch(() => {});
  }
  const seed = normalizeStorageSeed(origins, clearOrigins);
  for (const origin of seed.clearOrigins) {
    await withCdpTimeout(
      client.Storage.clearDataForOrigin({ origin, storageTypes: "local_storage,indexeddb,cache_storage" }),
      3_000,
      "Storage.clearDataForOrigin",
    ).catch(() => {});
  }
  const source = buildStorageSeedScript(seed);
  if (!source) return { scriptId: null, result: seed };
  const res = await withCdpTimeout(
    client.Page.addScriptToEvaluateOnNewDocument({ source }),
    5_000,
    "Page.addScriptToEvaluateOnNewDocument",
  );
  const identifier = (res as { identifier?: unknown } | null)?.identifier;
  return { scriptId: typeof identifier === "string" && identifier ? identifier : null, result: seed };
}
