import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Client as CdpClient } from "chrome-remote-interface";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import {
  IsoTimestampUtcSchema,
  OSP_PROFILE_AVATAR_MAX_CHARS,
  OspPluginError,
  OspProfileAvatarDataUrlSchema,
  toIsoTimestampUtc,
  type OspImportProfilesResponse,
  type OspInstanceProfile,
  type OspListProfilesResponse,
  type OspProfileFieldOption,
  type OspProfileImportInput,
} from "@anyscreendive/protocol";
import { dedupeAndNormalizeCookies, importCookiesInBatches, type CdpCookieInput } from "./cookie-import.ts";

export const MAX_AVATAR_FILE_BYTES = 96 * 1024;
const SAFE_PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const StoredProfileSchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  subtitle: z.string().max(240).optional(),
  avatarDataUrl: OspProfileAvatarDataUrlSchema.optional(),
  sourceHost: z.string().max(160),
  directoryName: z.string().max(64).optional(),
  accountEmail: z.string().max(200).optional(),
  cookieCount: z.number().int().nonnegative(),
  updatedAt: IsoTimestampUtcSchema,
});
type StoredProfileRecord = z.infer<typeof StoredProfileSchema>;
const StoredProfilesListSchema = z.array(StoredProfileSchema);

export interface ResolvedProfileMeta {
  readonly profileId: string;
  readonly profileName: string;
  readonly profileAvatarDataUrl?: string;
  readonly profileSource: "host" | "imported";
  readonly profileUpdatedAt: string;
}

function detectImageMime(buf: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  if (buf.byteLength < 12 || buf.byteLength > MAX_AVATAR_FILE_BYTES) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return null;
}

export async function readAvatarDataUrl(filePath: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AVATAR_FILE_BYTES) return undefined;
    const buf = await fs.readFile(filePath);
    const mime = detectImageMime(buf);
    if (!mime) return undefined;
    const url = `data:${mime};base64,${buf.toString("base64")}`;
    return url.length <= OSP_PROFILE_AVATAR_MAX_CHARS ? url : undefined;
  } catch {
    return undefined;
  }
}

export function getDefaultChromeUserDataDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const custom = env.CHROME_USER_DATA_DIR?.trim();
  if (custom) return [path.resolve(custom)];
  const home = env.HOME?.trim() || os.homedir();
  if (platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "Google", "Chrome"),
      path.join(home, "Library", "Application Support", "Google", "Chrome Beta"),
      path.join(home, "Library", "Application Support", "Chromium"),
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    return [
      path.join(local, "Google", "Chrome", "User Data"),
      path.join(local, "Chromium", "User Data"),
    ];
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return [
    path.join(configHome, "google-chrome"),
    path.join(configHome, "chromium"),
  ];
}

function buildSubtitle(accountEmail?: string, sourceHost?: string, cookieCount?: number): string | undefined {
  const parts: string[] = [];
  if (accountEmail?.trim()) parts.push(accountEmail.trim());
  if (sourceHost?.trim()) parts.push(sourceHost.trim());
  if (typeof cookieCount === "number") parts.push(`${cookieCount} cookies`);
  return parts.length > 0 ? parts.join(" · ").slice(0, 240) : undefined;
}

function toImportedOspProfile(rec: StoredProfileRecord): OspInstanceProfile {
  return {
    id: rec.id,
    name: rec.name,
    ...(rec.subtitle ? { subtitle: rec.subtitle } : {}),
    ...(rec.avatarDataUrl ? { avatarDataUrl: rec.avatarDataUrl } : {}),
    source: "imported",
    deletable: true,
    updatedAt: rec.updatedAt,
    meta: {
      cookieCount: rec.cookieCount,
      sourceHost: rec.sourceHost,
      ...(rec.directoryName ? { directoryName: rec.directoryName } : {}),
      ...(rec.accountEmail ? { accountEmail: rec.accountEmail } : {}),
    },
  };
}

/**
 * Discovers host Chrome profiles from `Local State` without ever invoking Keychain / DPAPI / secret-tool.
 */
export async function discoverHostChromeInstanceProfiles(opts?: {
  userDataDirs?: readonly string[];
  hostLabel?: string;
}): Promise<OspInstanceProfile[]> {
  const dirs = opts?.userDataDirs ?? getDefaultChromeUserDataDirs();
  const hostLabel = opts?.hostLabel ?? os.hostname();
  const found: OspInstanceProfile[] = [];
  const seenDirs = new Set<string>();

  for (const userDataDir of dirs) {
    if (!existsSync(userDataDir)) continue;
    let infoCache: Record<string, Record<string, unknown>> = {};
    try {
      const localState = JSON.parse(await fs.readFile(path.join(userDataDir, "Local State"), "utf8")) as {
        profile?: { info_cache?: Record<string, Record<string, unknown>> };
      };
      if (localState?.profile?.info_cache && typeof localState.profile.info_cache === "object") {
        infoCache = localState.profile.info_cache;
      }
    } catch {
      infoCache = {};
    }

    const candidates = new Set<string>(Object.keys(infoCache));
    const entries = await fs.readdir(userDataDir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.isDirectory() && (ent.name === "Default" || /^Profile \d+$/.test(ent.name))) {
        candidates.add(ent.name);
      }
    }

    for (const dirName of [...candidates].sort()) {
      if (seenDirs.has(dirName)) continue;
      const profPath = path.join(userDataDir, dirName);
      const hasCookieDb = existsSync(path.join(profPath, "Cookies")) || existsSync(path.join(profPath, "Network", "Cookies"));
      if (!hasCookieDb) continue;
      seenDirs.add(dirName);

      const info = infoCache[dirName] ?? {};
      const gaiaName = typeof info.gaia_name === "string" ? info.gaia_name.trim() : "";
      const rawName = typeof info.name === "string" ? info.name.trim() : "";
      const accountEmail = typeof info.user_name === "string" ? info.user_name.trim() : "";
      const displayName = (rawName && rawName !== "Person 1" ? rawName : "") || gaiaName || rawName || dirName;
      const pictureFile = typeof info.gaia_picture_file_name === "string" ? info.gaia_picture_file_name.trim() : "";
      const avatarCandidates = [
        ...(pictureFile ? [path.join(profPath, path.basename(pictureFile))] : []),
        path.join(profPath, "Google Profile Picture.png"),
      ];
      let avatarDataUrl: string | undefined;
      for (const candidate of avatarCandidates) {
        avatarDataUrl = await readAvatarDataUrl(candidate);
        if (avatarDataUrl) break;
      }

      found.push({
        id: `host:${dirName}`,
        name: displayName.slice(0, 120),
        ...(buildSubtitle(accountEmail, hostLabel) ? { subtitle: buildSubtitle(accountEmail, hostLabel) } : {}),
        ...(avatarDataUrl ? { avatarDataUrl } : {}),
        source: "host",
        deletable: false,
        meta: {
          directoryName: dirName,
          sourceHost: hostLabel,
          ...(accountEmail ? { accountEmail } : {}),
        },
      });
    }
    if (found.length > 0) break;
  }
  return found;
}

export function formatUniqueBrowserName(profileName: string, existingNames: Iterable<string>): string {
  const base = `Chrome · ${profileName.trim() || "Profile"}`.slice(0, 112);
  const taken = new Set([...existingNames].map((n) => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base} #${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} #${randomUUID().slice(0, 4)}`;
}

function stableProfileId(sourceHost: string, directoryName: string | undefined, name: string): string {
  const scope = directoryName?.trim()
    ? `${sourceHost.toLowerCase()}\0dir:${directoryName.trim().toLowerCase()}`
    : `${sourceHost.toLowerCase()}\0name:${name.trim().toLowerCase()}`;
  const digest = createHash("sha256").update(scope, "utf8").digest("hex").slice(0, 12);
  return `imp-${digest}`;
}

export class BrowserProfileStore {
  readonly profilesDir: string;
  readonly indexFilePath: string;
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly hostUserDataDirs?: readonly string[];

  constructor(profilesDir: string, opts: { hostUserDataDirs?: readonly string[] } = {}) {
    this.profilesDir = path.resolve(profilesDir);
    this.indexFilePath = path.join(this.profilesDir, "profiles.json");
    this.hostUserDataDirs = opts.hostUserDataDirs;
  }

  private cookiesPath(profileId: string): string {
    return path.join(this.profilesDir, profileId, "cookies.json");
  }

  private async readIndexUnlocked(): Promise<StoredProfileRecord[]> {
    try {
      const raw = await fs.readFile(this.indexFilePath, "utf8");
      const parsed = StoredProfilesListSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  private async writeIndexUnlocked(records: readonly StoredProfileRecord[]): Promise<void> {
    await fs.mkdir(this.profilesDir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.indexFilePath, JSON.stringify(records, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  async listProfiles(fieldOptions?: Record<string, OspProfileFieldOption[]>): Promise<OspListProfilesResponse> {
    const imported = await this.queue.add(() => this.readIndexUnlocked(), { throwOnTimeout: true });
    const host = await discoverHostChromeInstanceProfiles({
      ...(this.hostUserDataDirs ? { userDataDirs: this.hostUserDataDirs } : {}),
    });
    return {
      profiles: [...imported.map(toImportedOspProfile), ...host],
      ...(fieldOptions ? { fieldOptions } : {}),
    };
  }

  async getProfileMeta(profileId: string): Promise<ResolvedProfileMeta | null> {
    const clean = profileId.trim();
    if (!clean) return null;
    if (clean.startsWith("host:")) {
      const host = await discoverHostChromeInstanceProfiles({
        ...(this.hostUserDataDirs ? { userDataDirs: this.hostUserDataDirs } : {}),
      });
      const hit = host.find((p) => p.id === clean);
      if (!hit) return null;
      return {
        profileId: hit.id,
        profileName: hit.name,
        ...(hit.avatarDataUrl ? { profileAvatarDataUrl: hit.avatarDataUrl } : {}),
        profileSource: "host",
        profileUpdatedAt: hit.updatedAt ?? `host:${hit.id}`,
      };
    }
    const imported = await this.queue.add(() => this.readIndexUnlocked(), { throwOnTimeout: true });
    const hit = imported.find((p) => p.id === clean);
    if (!hit) return null;
    return {
      profileId: hit.id,
      profileName: hit.name,
      ...(hit.avatarDataUrl ? { profileAvatarDataUrl: hit.avatarDataUrl } : {}),
      profileSource: "imported",
      profileUpdatedAt: hit.updatedAt,
    };
  }

  async readImportedCookies(profileId: string): Promise<CdpCookieInput[]> {
    if (!SAFE_PROFILE_ID_RE.test(profileId) || profileId.includes("..")) return [];
    try {
      const raw = await fs.readFile(this.cookiesPath(profileId), "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as CdpCookieInput[]) : [];
    } catch {
      return [];
    }
  }

  async importProfiles(inputs: readonly OspProfileImportInput[]): Promise<OspImportProfilesResponse> {
    const nowIso = toIsoTimestampUtc(Date.now());
    let importedCount = 0;
    let skippedCount = 0;
    const saved: OspInstanceProfile[] = [];

    await this.queue.add(async () => {
      const current = await this.readIndexUnlocked();
      const byId = new Map<string, StoredProfileRecord>(current.map((r) => [r.id, r]));

      for (const item of inputs) {
        const sourceHost = (item.sourceHost?.trim() || "client").slice(0, 160);
        const directoryName = item.directoryName?.trim().slice(0, 64) || undefined;
        const accountEmail = item.accountEmail?.trim().slice(0, 200) || undefined;
        const name = item.name.trim().slice(0, 120) || directoryName || "Profile";
        const { cookies, skippedCount: skipped } = dedupeAndNormalizeCookies(item.cookies as unknown as CdpCookieInput[]);
        importedCount += cookies.length;
        skippedCount += skipped;

        const id = stableProfileId(sourceHost, directoryName, name);
        const prev = byId.get(id);
        const dirPath = path.join(this.profilesDir, id);
        await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
        await writeFileAtomic(this.cookiesPath(id), JSON.stringify(cookies), { encoding: "utf8", mode: 0o600 });

        const avatarDataUrl = item.avatarDataUrl ?? prev?.avatarDataUrl;
        const subtitle = buildSubtitle(accountEmail, sourceHost, cookies.length);
        const nextRec: StoredProfileRecord = {
          id,
          name,
          ...(subtitle ? { subtitle } : {}),
          ...(avatarDataUrl ? { avatarDataUrl } : {}),
          sourceHost,
          ...(directoryName ? { directoryName } : {}),
          ...(accountEmail ? { accountEmail } : {}),
          cookieCount: cookies.length,
          updatedAt: nowIso,
        };
        byId.set(id, nextRec);
        saved.push(toImportedOspProfile(nextRec));
      }

      const ordered = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      await this.writeIndexUnlocked(ordered);
    }, { throwOnTimeout: true });

    return { ok: true, profiles: saved, importedCount, skippedCount };
  }

  async deleteProfile(profileId: string): Promise<void> {
    const clean = profileId.trim();
    if (!clean || clean.startsWith("host:") || !SAFE_PROFILE_ID_RE.test(clean) || clean.includes("..")) {
      throw new OspPluginError({
        status: 400,
        errorCode: "BAD_REQUEST",
        message: "Only imported profiles can be deleted",
      });
    }
    let removed = false;
    await this.queue.add(async () => {
      const current = await this.readIndexUnlocked();
      const next = current.filter((r) => {
        if (r.id === clean) {
          removed = true;
          return false;
        }
        return true;
      });
      if (removed) await this.writeIndexUnlocked(next);
    }, { throwOnTimeout: true });
    if (!removed) {
      throw new OspPluginError({
        status: 404,
        errorCode: "NOT_FOUND",
        message: `Profile '${clean}' not found`,
      });
    }
    await fs.rm(path.join(this.profilesDir, clean), { recursive: true, force: true }).catch(() => {});
  }
}

export async function syncProfileCookiesIfNeeded(opts: {
  client: CdpClient;
  userDataDirPath: string;
  profileId: string;
  profileUpdatedAt: string;
  loadCookies: () => Promise<readonly CdpCookieInput[]>;
  logger: { info(msg: string): void; warn(msg: string): void };
}): Promise<{ synced: boolean; importedCount: number }> {
  const markerPath = path.join(opts.userDataDirPath, ".asd-profile-synced");
  const expected = `${opts.profileId}:${opts.profileUpdatedAt}`;
  try {
    const existing = (await fs.readFile(markerPath, "utf8")).trim();
    if (existing === expected) return { synced: false, importedCount: 0 };
  } catch {
    // Marker absent: proceed with one-time injection.
  }
  const cookies = await opts.loadCookies();
  if (cookies.length > 0) {
    const res = await importCookiesInBatches(opts.client, cookies);
    opts.logger.info(`Synced profile '${opts.profileId}' cookies into user-data (imported=${res.importedCount}, skipped=${res.skippedCount})`);
    await writeFileAtomic(markerPath, expected, { encoding: "utf8", mode: 0o600 });
    return { synced: true, importedCount: res.importedCount };
  }
  await writeFileAtomic(markerPath, expected, { encoding: "utf8", mode: 0o600 });
  return { synced: true, importedCount: 0 };
}
