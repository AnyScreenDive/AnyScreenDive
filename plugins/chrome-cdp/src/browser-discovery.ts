import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CORE_ERROR_CODES, InstanceConfigSchema, OspPluginError, toJsonSchema, type InstanceConfig } from "@anyscreendive/protocol";
import { Launcher } from "chrome-launcher";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import { clampViewportSize } from "./input-map.ts";
import type { ManagedChromeRuntime } from "./process-safety.ts";

export const DEFAULT_VIEWPORT_WIDTH = 1920;
export const DEFAULT_VIEWPORT_HEIGHT = 1080;
export const DEFAULT_DEVICE_SCALE_FACTOR = 2;
export const DEFAULT_SCREENCAST_QUALITY = 85;
export const MAX_SCREENCAST_WIDTH = 2560;
export const MAX_SCREENCAST_HEIGHT = 1440;

export const PROFILE_DIR_REGEX = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

export function isValidProfileDirectory(value: string): boolean {
  return PROFILE_DIR_REGEX.test(value) && !value.includes("..");
}

export const BrowserInstanceConfigSchema = z
  .object({
    name: z.string().trim().max(120).optional(),
    profileId: z.string().trim().min(1).max(160).optional(),
    initialUrl: z
      .string()
      .trim()
      .max(2048)
      .optional()
      .refine(
        (val) => {
          if (!val) return true;
          try {
            const normalized = normalizeBrowserUrl(val);
            return !normalized || normalized === "about:blank" || /^https?:\/\//i.test(normalized);
          } catch {
            return false;
          }
        },
        { message: "Must be an http://, https://, or about:blank URL" },
      ),
    viewportWidth: z.coerce.number().int().min(320).max(3840).default(DEFAULT_VIEWPORT_WIDTH),
    viewportHeight: z.coerce.number().int().min(240).max(2160).default(DEFAULT_VIEWPORT_HEIGHT),
    deviceScaleFactor: z.coerce
      .number()
      .refine((val) => val === 1 || val === 2, { message: "Must be 1 or 2" })
      .default(DEFAULT_DEVICE_SCALE_FACTOR),
    quality: z.coerce.number().int().min(40).max(100).default(DEFAULT_SCREENCAST_QUALITY),
    headless: z.boolean().default(true),
    browserPath: z.string().trim().max(1024).optional(),
    profileDirectory: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(isValidProfileDirectory, { message: "Invalid profile directory name" })
      .default("Default"),
  })
  .superRefine((val, ctx) => {
    if (!val.name?.trim() && !val.profileId?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["name"],
        message: "Display name is required",
      });
    }
  });

export type BrowserInstanceConfig = z.infer<typeof BrowserInstanceConfigSchema>;

const FIELD_TITLES: Readonly<Record<string, string>> = {
  name: "Display Name",
  initialUrl: "Initial URL",
  viewportWidth: "Viewport Width",
  viewportHeight: "Viewport Height",
  deviceScaleFactor: "Device Scale Factor",
  quality: "JPEG Quality",
  headless: "Headless Mode",
  browserPath: "Browser Executable Path (optional)",
  profileDirectory: "Profile Directory",
};

/** Single-source JSON Schema derived from `BrowserInstanceConfigSchema` and validated against OSP v1. */
export const INSTANCE_CONFIG_JSON_SCHEMA: InstanceConfig = (() => {
  const raw = toJsonSchema(BrowserInstanceConfigSchema) as {
    required?: string[];
    properties?: Record<string, Record<string, unknown>>;
  };
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [key, prop] of Object.entries(raw.properties ?? {})) {
    const normalized: Record<string, unknown> = {
      ...prop,
      type: prop.type === "integer" ? "number" : prop.type,
      ...(FIELD_TITLES[key] ? { title: FIELD_TITLES[key] } : {}),
    };
    if (key === "initialUrl") normalized.default = "about:blank";
    if (key === "deviceScaleFactor") normalized.enum = [1, 2];
    properties[key] = normalized;
  }
  return InstanceConfigSchema.parse({ type: "object", required: raw.required, properties });
})();

export interface LocalBrowserBuild {
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly source: string;
}

export interface BrowserInstanceRecord {
  readonly id: string;
  readonly name: string;
  readonly browserPath: string;
  readonly profileDirectory: string;
  readonly userDataDirPath: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly deviceScaleFactor: number;
  readonly quality: number;
  readonly headless: boolean;
  readonly lastURL: string;
  readonly createdAt: string;
  readonly profileId?: string;
  readonly profileName?: string;
  readonly profileAvatarDataUrl?: string;
  readonly profileSource?: "builtin" | "host" | "imported";
  readonly profileUpdatedAt?: string;
}

export function toUtcIsoSecond(value: Date | number | string = Date.now()): string {
  const date = value instanceof Date ? value : new Date(value);
  const ms = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase() === "about:blank") return "about:blank";
  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (/^localhost(?::\d+)?(?:[/?#]|$)/i.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else if (/^(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error("Disallowed URL scheme; only http://, https://, and about:blank are allowed");
  } else {
    candidate = `https://${trimmed}`;
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Disallowed URL scheme; only http://, https://, and about:blank are allowed");
  }
  return candidate;
}

function getKnownEdgePaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
    ];
  }
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES(X86)"], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean) as string[];
    return roots.map((r) => path.join(r, "Microsoft", "Edge", "Application", "msedge.exe"));
  }
  return ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/usr/bin/microsoft-edge-beta"];
}

function canonicalizePath(binPath: string): string {
  try {
    return realpathSync(binPath);
  } catch {
    return path.resolve(binPath);
  }
}

function getPlaywrightCacheRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const custom = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom && custom !== "0") roots.push(path.resolve(custom));
  const home = env.HOME?.trim() || os.homedir();
  if (platform === "darwin") {
    if (home) {
      roots.push(path.join(home, "Library", "Caches", "ms-playwright"));
      roots.push(path.join(home, ".cache", "ms-playwright"));
    }
  } else if (platform === "win32") {
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "ms-playwright"));
    if (home) roots.push(path.join(home, "AppData", "Local", "ms-playwright"));
  } else if (home) {
    roots.push(path.join(home, ".cache", "ms-playwright"));
  }
  return [...new Set(roots)];
}

function getPlaywrightBinaryRelPaths(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") {
    return [
      path.join("chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join("chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
  }
  if (platform === "win32") {
    return [path.join("chrome-win64", "chrome.exe"), path.join("chrome-win", "chrome.exe")];
  }
  return [path.join("chrome-linux64", "chrome"), path.join("chrome-linux", "chrome")];
}

function isInsideCanonicalRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function discoverPlaywrightBrowsers(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): LocalBrowserBuild[] {
  const relPaths = getPlaywrightBinaryRelPaths(platform);
  const found: Array<{ rev: number; build: LocalBrowserBuild }> = [];
  for (const root of getPlaywrightCacheRoots(platform, env)) {
    if (!existsSync(root)) continue;
    const canonicalRoot = canonicalizePath(root);
    let entries: string[];
    try {
      entries = readdirSync(canonicalRoot);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = /^chromium-(\d+)$/.exec(entry);
      if (!match) continue;
      const rev = Number.parseInt(match[1]!, 10);
      for (const rel of relPaths) {
        const candidate = path.join(canonicalRoot, entry, rel);
        if (!existsSync(candidate)) continue;
        const canonicalCandidate = canonicalizePath(candidate);
        if (!isInsideCanonicalRoot(canonicalCandidate, canonicalRoot)) continue;
        found.push({
          rev,
          build: { name: "Chromium (Playwright)", version: `r${rev}`, path: canonicalCandidate, source: "playwright" },
        });
        break;
      }
    }
  }
  found.sort((a, b) => b.rev - a.rev || a.build.path.localeCompare(b.build.path));
  return found.map((item) => item.build);
}

export async function discoverBrowserBuilds(
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<LocalBrowserBuild[]> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const builds: LocalBrowserBuild[] = [];
  const seen = new Set<string>();
  const add = (b: LocalBrowserBuild | null) => {
    if (!b || seen.has(b.path)) return;
    seen.add(b.path);
    builds.push(b);
  };

  const envBin = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (envBin && existsSync(envBin)) {
    add({ name: inferBrowserName(envBin), version: "env", path: path.resolve(envBin), source: "env" });
  }

  const chromePathEnv = env.CHROME_PATH?.trim();
  if (chromePathEnv && existsSync(chromePathEnv)) {
    add({ name: inferBrowserName(chromePathEnv), version: "env", path: path.resolve(chromePathEnv), source: "chrome-path" });
  }

  try {
    for (const found of Launcher.getInstallations()) {
      if (found && existsSync(found)) {
        add({ name: inferBrowserName(found), version: "system", path: found, source: "chrome-launcher" });
      }
    }
  } catch {}

  if (platform === "linux" && existsSync("/snap/bin/chromium")) {
    add({ name: "Chromium", version: "snap", path: "/snap/bin/chromium", source: "snap" });
  }

  for (const edgePath of getKnownEdgePaths(platform, env)) {
    if (existsSync(edgePath)) {
      add({ name: inferBrowserName(edgePath), version: "system", path: edgePath, source: "edge" });
    }
  }

  for (const pwBuild of discoverPlaywrightBrowsers(platform, env)) {
    add(pwBuild);
  }

  const sourceRank = (source: string) =>
    source === "env" ? 0 : source === "chrome-path" ? 1 : source === "chrome-launcher" ? 2 : source === "snap" ? 3 : source === "edge" ? 4 : 5;
  return builds.sort((a, b) => {
    const rankDiff = sourceRank(a.source) - sourceRank(b.source);
    if (rankDiff !== 0) return rankDiff;
    if (a.source === "playwright" && b.source === "playwright") {
      return 0; // already sorted newest revision first
    }
    const aChrome = a.name === "Google Chrome" ? 0 : 1;
    const bChrome = b.name === "Google Chrome" ? 0 : 1;
    return aChrome - bChrome || a.path.localeCompare(b.path);
  });
}

function inferBrowserName(binPath: string): string {
  const lower = binPath.toLowerCase();
  if (lower.includes("edge") || lower.includes("msedge")) return "Microsoft Edge";
  if (lower.includes("chromium")) return "Chromium";
  return "Google Chrome";
}

export async function resolveBrowserExecutable(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const builds = await discoverBrowserBuilds({ env });
  const allowedCanonical = new Set(builds.map((b) => canonicalizePath(b.path)));
  if (explicitPath?.trim()) {
    const resolved = path.resolve(explicitPath.trim());
    if (!existsSync(resolved)) {
      throw new OspPluginError({
        status: 400,
        errorCode: CORE_ERROR_CODES.INVALID_INSTANCE_CONFIG,
        message: `Browser executable not found: ${resolved}`,
        fieldErrors: { browserPath: `Executable not found: ${resolved}` },
      });
    }
    const canonical = canonicalizePath(resolved);
    if (!allowedCanonical.has(canonical)) {
      throw new OspPluginError({
        status: 400,
        errorCode: CORE_ERROR_CODES.INVALID_INSTANCE_CONFIG,
        message: `Browser executable is not an allowed discovered browser (system, Playwright cache, ANYSCREENDIVE_BROWSER_BIN, or CHROME_PATH): ${resolved}`,
        fieldErrors: { browserPath: "Must match a discovered browser, ANYSCREENDIVE_BROWSER_BIN, or CHROME_PATH" },
      });
    }
    return canonical;
  }
  const envBin = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (envBin) {
    const resolved = path.resolve(envBin);
    if (!existsSync(resolved)) {
      throw new OspPluginError({
        status: 503,
        errorCode: CORE_ERROR_CODES.BROWSER_NOT_FOUND,
        message: `ANYSCREENDIVE_BROWSER_BIN not found: ${resolved}. Run 'anyscreendive browser install', install Google Chrome, or fix ANYSCREENDIVE_BROWSER_BIN.`,
      });
    }
    return resolved;
  }
  if (!builds[0]) {
    throw new OspPluginError({
      status: 503,
      errorCode: CORE_ERROR_CODES.BROWSER_NOT_FOUND,
      message:
        "No Chrome, Chromium, or Microsoft Edge installation found. Run 'anyscreendive browser install', install Google Chrome, or set ANYSCREENDIVE_BROWSER_BIN.",
    });
  }
  return builds[0].path;
}

const StoredInstancesSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    browserPath: z.string(),
    profileDirectory: z.string().refine(isValidProfileDirectory).default("Default"),
    userDataDirPath: z.string().min(1),
    viewportWidth: z.number().int().min(320).max(3840).default(DEFAULT_VIEWPORT_WIDTH),
    viewportHeight: z.number().int().min(240).max(2160).default(DEFAULT_VIEWPORT_HEIGHT),
    deviceScaleFactor: z.number().refine((v) => v === 1 || v === 2).default(DEFAULT_DEVICE_SCALE_FACTOR),
    quality: z.number().int().min(40).max(100).default(DEFAULT_SCREENCAST_QUALITY),
    headless: z.boolean().default(true),
    lastURL: z.string().default("about:blank"),
    createdAt: z.string(),
    profileId: z.string().optional(),
    profileName: z.string().optional(),
    profileAvatarDataUrl: z.string().optional(),
    profileSource: z.enum(["builtin", "host", "imported"]).optional(),
    profileUpdatedAt: z.string().optional(),
  }),
);

const PERSIST_COALESCE_MS = 30;

export class BrowserInstanceStore {
  readonly dataDir: string;
  readonly storageFilePath: string;
  readonly instancesDir: string;
  private readonly writeQueue = new PQueue({ concurrency: 1 });
  private cache: BrowserInstanceRecord[] | null = null;
  private loadPromise: Promise<BrowserInstanceRecord[]> | null = null;
  private version = 0;
  private persistedVersion = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFlush: Promise<void> | null = null;
  private settleFlush: { resolve: () => void; reject: (err: unknown) => void } | null = null;

  constructor(dataDir: string, opts: { readonly storageFilePath?: string; readonly browsersDir?: string } = {}) {
    this.dataDir = dataDir;
    this.storageFilePath = opts.storageFilePath ? path.resolve(opts.storageFilePath) : path.join(dataDir, "instances.json");
    this.instancesDir = opts.browsersDir ? path.resolve(opts.browsersDir) : path.join(dataDir, "instances");
  }

  private async readUnlocked(): Promise<BrowserInstanceRecord[]> {
    try {
      const raw = await fs.readFile(this.storageFilePath, "utf8");
      const parsed = StoredInstancesSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data.map((r) => ({ ...r, createdAt: toUtcIsoSecond(r.createdAt) })) : [];
    } catch {
      return [];
    }
  }

  private async ensureLoaded(): Promise<BrowserInstanceRecord[]> {
    if (this.cache !== null) return this.cache;
    if (!this.loadPromise) {
      this.loadPromise = this.readUnlocked()
        .then((rows) => {
          this.cache = rows;
          return rows;
        })
        .finally(() => {
          this.loadPromise = null;
        });
    }
    return this.loadPromise;
  }

  private async writeUnlocked(records: readonly BrowserInstanceRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.storageFilePath), { recursive: true });
    await writeFileAtomic(this.storageFilePath, JSON.stringify(records, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  private runFlushNow(): Promise<void> {
    const settle = this.settleFlush;
    this.settleFlush = null;
    this.pendingFlush = null;
    const task = this.writeQueue.add(async () => {
      while (this.persistedVersion < this.version) {
        const targetVersion = this.version;
        const snapshot = (this.cache ?? []).map((r) => ({ ...r }));
        await this.writeUnlocked(snapshot);
        this.persistedVersion = targetVersion;
      }
    });
    if (settle) task.then(settle.resolve, settle.reject);
    return task;
  }

  private scheduleFlush(): Promise<void> {
    if (this.persistedVersion >= this.version) return Promise.resolve();
    if (!this.pendingFlush) {
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      this.pendingFlush = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.settleFlush = { resolve, reject };
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.runFlushNow().catch(() => {});
      }, PERSIST_COALESCE_MS);
      this.flushTimer.unref?.();
    }
    return this.pendingFlush;
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.runFlushNow();
  }

  runtimeFilePath(id: string): string {
    return path.join(this.instancesDir, id, "runtime.json");
  }

  async readRuntime(id: string): Promise<ManagedChromeRuntime | null> {
    try {
      const raw = await fs.readFile(this.runtimeFilePath(id), "utf8");
      const parsed = JSON.parse(raw) as Partial<ManagedChromeRuntime>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.cdpPort === "number" &&
        typeof parsed.userDataDir === "string" &&
        typeof parsed.updatedAt === "string"
      ) {
        return {
          pid: parsed.pid,
          cdpPort: parsed.cdpPort,
          userDataDir: parsed.userDataDir,
          updatedAt: parsed.updatedAt,
          ...(typeof parsed.selkiesPort === "number" ? { selkiesPort: parsed.selkiesPort } : {}),
          ...(typeof parsed.selkiesPid === "number" ? { selkiesPid: parsed.selkiesPid } : {}),
          ...(typeof parsed.xdgRuntimeDir === "string" ? { xdgRuntimeDir: parsed.xdgRuntimeDir } : {}),
          ...(typeof parsed.waylandDisplay === "string" ? { waylandDisplay: parsed.waylandDisplay } : {}),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async writeRuntime(id: string, runtime: ManagedChromeRuntime | null): Promise<void> {
    const file = this.runtimeFilePath(id);
    if (runtime === null) {
      await fs.unlink(file).catch(() => {});
      return;
    }
    if (!existsSync(path.dirname(file))) return;
    await writeFileAtomic(file, JSON.stringify(runtime, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  async list(): Promise<BrowserInstanceRecord[]> {
    const rows = await this.ensureLoaded();
    return rows.map((r) => ({ ...r }));
  }

  async get(id: string): Promise<BrowserInstanceRecord | undefined> {
    const rows = await this.ensureLoaded();
    const hit = rows.find((r) => r.id === id);
    return hit ? { ...hit } : undefined;
  }

  private async mutateCache(
    mutator: (rows: BrowserInstanceRecord[]) => BrowserInstanceRecord[] | null,
  ): Promise<boolean> {
    await this.ensureLoaded();
    const next = mutator(this.cache!);
    if (next === null) return false;
    this.cache = next;
    this.version += 1;
    await this.scheduleFlush();
    return true;
  }

  async create(
    config: BrowserInstanceConfig,
    browserPath: string,
    profileMeta?: {
      readonly profileId: string;
      readonly profileName: string;
      readonly profileAvatarDataUrl?: string;
      readonly profileSource: "builtin" | "host" | "imported";
      readonly profileUpdatedAt: string;
    },
    resolvedName?: string,
  ): Promise<BrowserInstanceRecord> {
    const id = `chrome-${randomUUID().slice(0, 8)}`;
    const userDataDirPath = path.join(this.instancesDir, id, "user-data");
    await fs.mkdir(userDataDirPath, { recursive: true, mode: 0o700 });
    await fs.chmod(userDataDirPath, 0o700).catch(() => {});
    const record: BrowserInstanceRecord = {
      id,
      name: (resolvedName ?? config.name ?? "Chrome").trim(),
      browserPath,
      profileDirectory: config.profileDirectory || "Default",
      userDataDirPath,
      viewportWidth: config.viewportWidth,
      viewportHeight: config.viewportHeight,
      deviceScaleFactor: config.deviceScaleFactor,
      quality: config.quality,
      headless: config.headless,
      lastURL: normalizeBrowserUrl(config.initialUrl ?? "") || "about:blank",
      createdAt: toUtcIsoSecond(Date.now()),
      ...(profileMeta ? { ...profileMeta } : {}),
    };
    await this.mutateCache((existing) => [record, ...existing]);
    return { ...record };
  }

  async updateLastURL(id: string, url: string): Promise<void> {
    const clean = url.trim();
    if (!clean || clean === "about:blank") return;
    await this.mutateCache((list) => {
      let changed = false;
      const next = list.map((rec) => {
        if (rec.id !== id || rec.lastURL === clean) return rec;
        changed = true;
        return { ...rec, lastURL: clean };
      });
      return changed ? next : null;
    });
  }

  async updateViewport(id: string, viewportWidth: number, viewportHeight: number): Promise<void> {
    const clamped = clampViewportSize(viewportWidth, viewportHeight);
    await this.mutateCache((list) => {
      let changed = false;
      const next = list.map((rec) => {
        if (rec.id !== id || (rec.viewportWidth === clamped.width && rec.viewportHeight === clamped.height)) {
          return rec;
        }
        changed = true;
        return { ...rec, viewportWidth: clamped.width, viewportHeight: clamped.height };
      });
      return changed ? next : null;
    });
  }

  async delete(id: string): Promise<boolean> {
    const existed = await this.mutateCache((list) => {
      const next = list.filter((rec) => rec.id !== id);
      return next.length === list.length ? null : next;
    });
    await fs.rm(path.join(this.instancesDir, id), { recursive: true, force: true }).catch(() => {});
    return existed;
  }
}
