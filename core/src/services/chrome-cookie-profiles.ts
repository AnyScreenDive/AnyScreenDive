import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import {
  ChromeCookieImporter,
  deriveChromeAESKey,
  toCDPCookie,
  type CDPCookieParam,
  type ChromeCookieImportErrorCode,
  type ChromeCookieImporterOptions,
} from "./chrome-cookies.ts";
import { errorMessage } from "../shared/utils.ts";

export interface HostChromeProfileInfo {
  readonly directory: string;
  readonly displayName: string;
  readonly userDataRoot: string;
  readonly cookieDbPath: string;
}

export interface ParsedCookieInput {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly url?: string;
  readonly path?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: "Lax" | "Strict" | "None";
  readonly expires?: number;
  readonly partitionKey?: { readonly topLevelSite: string; readonly hasCrossSiteAncestor: boolean };
}

function getCandidateChromeRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const override = env.CHROME_USER_DATA_DIR?.trim();
  if (override) return [path.resolve(override)];
  const home = env.HOME?.trim() || os.homedir();
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "Google", "Chrome")];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    return [path.join(localAppData, "Google", "Chrome", "User Data")];
  }
  return [path.join(home, ".config", "google-chrome"), path.join(home, ".config", "chromium")];
}

function readProfileDisplayNames(root: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const localState = JSON.parse(readFileSync(path.join(root, "Local State"), "utf8")) as {
      profile?: { info_cache?: Record<string, { name?: string; gaia_name?: string }> };
    };
    const cache = localState.profile?.info_cache ?? {};
    for (const [dir, info] of Object.entries(cache)) {
      const label = info?.name?.trim() || info?.gaia_name?.trim();
      if (label) names.set(dir, label);
    }
  } catch {
    // Missing or unreadable Local State falls back to directory names.
  }
  return names;
}

export function discoverHostChromeProfiles(
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): HostChromeProfileInfo[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const found: HostChromeProfileInfo[] = [];

  for (const root of getCandidateChromeRoots(platform, env)) {
    if (!existsSync(root)) continue;
    const displayNames = readProfileDisplayNames(root);
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry !== "Default" && !/^Profile \d+$/.test(entry)) continue;
      const p1 = path.join(root, entry, "Cookies");
      const p2 = path.join(root, entry, "Network", "Cookies");
      const dbPath = existsSync(p1) ? p1 : existsSync(p2) ? p2 : null;
      if (!dbPath) continue;
      found.push({
        directory: entry,
        displayName: displayNames.get(entry) ?? entry,
        userDataRoot: root,
        cookieDbPath: dbPath,
      });
    }
  }
  return found.sort((a, b) => (a.directory === "Default" ? -1 : b.directory === "Default" ? 1 : a.directory.localeCompare(b.directory)));
}

async function resolveNativeChromeKeyBase64(platform: NodeJS.Platform): Promise<string> {
  if (platform === "darwin") {
    const res = await execa("/usr/bin/security", ["find-generic-password", "-w", "-s", "Chrome Safe Storage"], {
      timeout: 15_000,
      reject: false,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || "macOS Keychain item 'Chrome Safe Storage' denied or not found");
    }
    const key = await deriveChromeAESKey(res.stdout.trim(), { iterations: 1003 });
    return key.toString("base64");
  }
  if (platform === "linux") {
    const res = await execa("secret-tool", ["lookup", "application", "chrome"], {
      timeout: 5_000,
      reject: false,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || "Linux secret-tool Chrome key unavailable");
    }
    const key = await deriveChromeAESKey(res.stdout.trim(), { iterations: 1 });
    return key.toString("base64");
  }
  throw new Error(`Unsupported native Chrome key extraction platform: ${platform}`);
}

/**
 * Extracts and merges cookies from one or all discovered Chrome/Chromium profiles on this host.
 * Never reads macOS Keychain in the background; invoke only on explicit user action.
 */
export async function extractAllHostCookies(opts: {
  allProfiles?: boolean;
  profileDirectory?: string;
  userDataRoot?: string;
  keyProvider?: ChromeCookieImporterOptions["keyProvider"];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{
  ok: boolean;
  cookies: CDPCookieParam[];
  profileCount: number;
  decryptedCount: number;
  skippedExpired: number;
  failedDecrypt: number;
  error?: { code: ChromeCookieImportErrorCode; message: string };
}> {
  const platform = opts.platform ?? process.platform;
  const profiles = opts.userDataRoot
    ? discoverHostChromeProfiles({ platform, env: { ...process.env, ...opts.env, CHROME_USER_DATA_DIR: opts.userDataRoot } })
    : discoverHostChromeProfiles({ platform, env: opts.env });

  const targets = opts.allProfiles
    ? profiles
    : opts.profileDirectory
      ? profiles.filter((p) => p.directory === opts.profileDirectory)
      : profiles.slice(0, 1);

  if (targets.length === 0) {
    return {
      ok: false,
      cookies: [],
      profileCount: 0,
      decryptedCount: 0,
      skippedExpired: 0,
      failedDecrypt: 0,
      error: { code: "COOKIES_DB_NOT_FOUND", message: "No Chrome/Chromium cookie database found on this host" },
    };
  }

  let cachedNativeKey: string | null = null;
  const nativeKeyProvider = opts.keyProvider ?? {
    connected: true,
    async getChromeSafeStorageKey() {
      if (!cachedNativeKey) cachedNativeKey = await resolveNativeChromeKeyBase64(platform);
      return { derivedKeyBase64: cachedNativeKey };
    },
  };
  const importer = new ChromeCookieImporter({
    platform,
    keyProvider: platform === "darwin" ? nativeKeyProvider : opts.keyProvider,
  });

  const merged: CDPCookieParam[] = [];
  let decryptedCount = 0;
  let skippedExpired = 0;
  let failedDecrypt = 0;
  let lastError: { code: ChromeCookieImportErrorCode; message: string } | undefined;

  for (const profile of targets) {
    const res = await importer.extractCookies({
      chromeUserDataRoot: profile.userDataRoot,
      profileDirectory: profile.directory,
    });
    if (res.error && res.cookies.length === 0) {
      lastError = res.error;
      continue;
    }
    decryptedCount += res.decryptedCount;
    skippedExpired += res.skippedExpired;
    failedDecrypt += res.failedDecrypt;
    for (const c of res.cookies) merged.push(toCDPCookie(c));
  }

  if (merged.length === 0 && lastError) {
    return { ok: false, cookies: [], profileCount: targets.length, decryptedCount, skippedExpired, failedDecrypt, error: lastError };
  }
  return { ok: true, cookies: merged, profileCount: targets.length, decryptedCount, skippedExpired, failedDecrypt };
}

function normalizeSameSite(raw: unknown): "Lax" | "Strict" | "None" | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "lax") return "Lax";
  if (v === "strict") return "Strict";
  if (v === "none" || v === "no_restriction") return "None";
  return undefined;
}

function parseJsonCookies(trimmed: string): ParsedCookieInput[] | null {
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!arr) return null;
    const out: ParsedCookieInput[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const name = typeof r.name === "string" ? r.name.trim() : "";
      const value = typeof r.value === "string" ? r.value : "";
      const domain = typeof r.domain === "string" ? r.domain.trim() : undefined;
      const url = typeof r.url === "string" ? r.url.trim() : undefined;
      if (!name || (!domain && !url)) continue;
      const expiresRaw = typeof r.expires === "number" ? r.expires : typeof r.expirationDate === "number" ? r.expirationDate : undefined;
      out.push({
        name,
        value,
        ...(domain ? { domain } : {}),
        ...(url ? { url } : {}),
        path: typeof r.path === "string" && r.path.trim() ? r.path.trim() : "/",
        secure: Boolean(r.secure),
        httpOnly: Boolean(r.httpOnly),
        sameSite: normalizeSameSite(r.sameSite),
        ...(expiresRaw && expiresRaw > 0 ? { expires: Math.floor(expiresRaw) } : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

function parseCurlCookies(trimmed: string): ParsedCookieInput[] {
  const urlMatch = /curl\s+(?:-[A-Za-z0-9]+\s+(?:'[^']*'|"[^"]*"|\S+)\s+)*['"]?(https?:\/\/[^\s'"]+)['"]?/i.exec(trimmed)
    ?? /['"]?(https?:\/\/[^\s'"]+)['"]?/i.exec(trimmed);
  const targetUrl = urlMatch?.[1] ?? "";
  let origin = "";
  let secure = false;
  try {
    if (targetUrl) {
      const u = new URL(targetUrl);
      origin = u.origin;
      secure = u.protocol === "https:";
    }
  } catch {
    return [];
  }
  if (!origin) return [];
  const headerMatches = [
    ...trimmed.matchAll(/(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/gi),
    ...trimmed.matchAll(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/gi),
  ];
  const out: ParsedCookieInput[] = [];
  for (const m of headerMatches) {
    const rawHeader = m[1] ?? "";
    for (const pair of rawHeader.split(";")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) out.push({ name, value, url: origin, path: "/", secure, httpOnly: false });
    }
  }
  return out;
}

function parseNetscapeCookies(trimmed: string): ParsedCookieInput[] {
  const out: ParsedCookieInput[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const cols = line.split("\t");
    if (cols.length < 7) continue;
    const [domain, , cookiePath, secureRaw, expRaw, name, value] = cols;
    if (!domain?.trim() || !name?.trim()) continue;
    const expires = Number(expRaw);
    out.push({
      name: name.trim(),
      value: value ?? "",
      domain: domain.trim(),
      path: cookiePath?.trim() || "/",
      secure: secureRaw?.toUpperCase() === "TRUE",
      httpOnly,
      ...(Number.isFinite(expires) && expires > 0 ? { expires: Math.floor(expires) } : {}),
    });
  }
  return out;
}

/** Auto-detects JSON array, `Copy as cURL`, or Netscape `cookies.txt` format. */
export function parseCookiesInputText(raw: string): { format: "json" | "curl" | "netscape" | "unknown"; cookies: ParsedCookieInput[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { format: "unknown", cookies: [] };
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const jsonCookies = parseJsonCookies(trimmed);
    if (jsonCookies) return { format: "json", cookies: jsonCookies };
  }
  if (/^curl\s/i.test(trimmed) || /(?:^|\s)(?:-H|--header)\s+['"]cookie:/i.test(trimmed) || /(?:^|\s)(?:-b|--cookie)\s+/i.test(trimmed)) {
    const curlCookies = parseCurlCookies(trimmed);
    if (curlCookies.length > 0) return { format: "curl", cookies: curlCookies };
  }
  const netscapeCookies = parseNetscapeCookies(trimmed);
  if (netscapeCookies.length > 0) return { format: "netscape", cookies: netscapeCookies };
  return { format: "unknown", cookies: [] };
}

export { errorMessage };
