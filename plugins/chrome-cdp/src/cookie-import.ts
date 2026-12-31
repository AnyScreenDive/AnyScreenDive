import type { Client as CdpClient } from "chrome-remote-interface";
import { withCdpTimeout } from "./process-safety.ts";

export interface CdpCookiePartitionKey {
  readonly topLevelSite: string;
  readonly hasCrossSiteAncestor: boolean;
}

export interface CdpCookieInput {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly url?: string;
  readonly path?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: "Lax" | "Strict" | "None";
  readonly expires?: number;
  readonly partitionKey?: CdpCookiePartitionKey;
}

export interface NormalizedCdpCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly domain?: string;
  readonly url?: string;
  readonly sameSite?: "Lax" | "Strict" | "None";
  readonly expires?: number;
  readonly partitionKey?: CdpCookiePartitionKey;
}

export const DEFAULT_COOKIE_BATCH_SIZE = 500;

function isHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function dedupeAndNormalizeCookies(
  rawCookies: readonly CdpCookieInput[],
): { cookies: NormalizedCdpCookie[]; skippedCount: number } {
  const deduped = new Map<string, NormalizedCdpCookie>();
  let skippedCount = 0;

  for (const item of rawCookies) {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name || typeof item.value !== "string") {
      skippedCount += 1;
      continue;
    }
    const rawDomain = typeof item.domain === "string" ? item.domain.trim() : "";
    const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
    const origin = rawUrl ? isHttpUrl(rawUrl) : null;
    if (!rawDomain && !origin) {
      skippedCount += 1;
      continue;
    }
    const cookiePath = (typeof item.path === "string" && item.path.trim().startsWith("/") ? item.path.trim() : "/");
    const secure = Boolean(item.secure);
    const httpOnly = Boolean(item.httpOnly);
    const sameSite =
      item.sameSite === "Lax" || item.sameSite === "Strict"
        ? item.sameSite
        : item.sameSite === "None" && secure
          ? "None"
          : undefined;
    const expires = typeof item.expires === "number" && Number.isFinite(item.expires) && item.expires > 0
      ? Math.floor(item.expires)
      : undefined;
    const partitionKey =
      secure && item.partitionKey && item.partitionKey.topLevelSite.trim()
        ? {
            topLevelSite: item.partitionKey.topLevelSite.trim(),
            hasCrossSiteAncestor: Boolean(item.partitionKey.hasCrossSiteAncestor),
          }
        : undefined;

    const scopeKey = rawDomain ? rawDomain.toLowerCase() : origin!.toLowerCase();
    const dedupeKey = `${scopeKey}\0${cookiePath}\0${name}\0${partitionKey?.topLevelSite ?? ""}\0${partitionKey?.hasCrossSiteAncestor ? "1" : "0"}`;

    const normalized: NormalizedCdpCookie = {
      name,
      value: item.value,
      path: cookiePath,
      secure,
      httpOnly,
      ...(rawDomain ? { domain: rawDomain } : { url: rawUrl }),
      ...(sameSite ? { sameSite } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...(partitionKey ? { partitionKey } : {}),
    };
    deduped.set(dedupeKey, normalized);
  }

  return { cookies: [...deduped.values()], skippedCount };
}

export async function importCookiesInBatches(
  client: CdpClient,
  rawCookies: readonly CdpCookieInput[],
  batchSize = DEFAULT_COOKIE_BATCH_SIZE,
): Promise<{ importedCount: number; skippedCount: number }> {
  const { cookies, skippedCount: initialSkipped } = dedupeAndNormalizeCookies(rawCookies);
  if (cookies.length === 0) return { importedCount: 0, skippedCount: initialSkipped };

  const size = Math.max(1, Math.min(1_000, Math.floor(batchSize)));
  let importedCount = 0;
  let skippedCount = initialSkipped;

  for (let i = 0; i < cookies.length; i += size) {
    const batch = cookies.slice(i, i + size);
    try {
      await withCdpTimeout(
        client.Network.setCookies({ cookies: batch as Parameters<CdpClient["Network"]["setCookies"]>[0]["cookies"] }),
        15_000,
        "Network.setCookies",
      );
      importedCount += batch.length;
    } catch {
      for (const single of batch) {
        try {
          const res = await withCdpTimeout(
            client.Network.setCookie(single as Parameters<CdpClient["Network"]["setCookie"]>[0]),
            3_000,
            "Network.setCookie",
          );
          if (res.success) importedCount += 1;
          else skippedCount += 1;
        } catch {
          skippedCount += 1;
        }
      }
    }
  }

  return { importedCount, skippedCount };
}
