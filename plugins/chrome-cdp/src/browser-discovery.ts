import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { InstanceConfigSchema, toJsonSchema, type InstanceConfig } from "@anyscreendive/protocol";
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

export const BrowserInstanceConfigSchema = z.object({
  name: z.string().trim().min(1, "Display name is required").max(120),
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

  try {
    for (const found of Launcher.getInstallations()) {
      if (found && existsSync(found)) {
        add({ name: inferBrowserName(found), version: "system", path: found, source: "chrome-launcher" });
      }
    }
  } catch {}

  for (const edgePath of getKnownEdgePaths(platform, env)) {
    if (existsSync(edgePath)) {
      add({ name: inferBrowserName(edgePath), version: "system", path: edgePath, source: "edge" });
    }
  }

  return builds.sort((a, b) => {
    const aEnv = a.source === "env" ? 0 : 1;
    const bEnv = b.source === "env" ? 0 : 1;
    const aChrome = a.name === "Google Chrome" ? 0 : 1;
    const bChrome = b.name === "Google Chrome" ? 0 : 1;
    return aEnv - bEnv || aChrome - bChrome || a.path.localeCompare(b.path);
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
    if (!existsSync(resolved)) throw new Error(`Browser executable not found: ${resolved}`);
    const canonical = canonicalizePath(resolved);
    if (!allowedCanonical.has(canonical)) {
      throw new Error(`Browser executable is not an allowed discovered browser or ANYSCREENDIVE_BROWSER_BIN: ${resolved}`);
    }
    return canonical;
  }
  const envBin = env.ANYSCREENDIVE_BROWSER_BIN?.trim();
  if (envBin) {
    const resolved = path.resolve(envBin);
    if (!existsSync(resolved)) throw new Error(`ANYSCREENDIVE_BROWSER_BIN not found: ${resolved}`);
    return resolved;
  }
  if (!builds[0]) {
    throw new Error("No Chrome, Chromium, or Microsoft Edge installation found");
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
  }),
);

export class BrowserInstanceStore {
  readonly dataDir: string;
  readonly storageFilePath: string;
  readonly instancesDir: string;
  private readonly queue = new PQueue({ concurrency: 1 });

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.storageFilePath = path.join(dataDir, "instances.json");
    this.instancesDir = path.join(dataDir, "instances");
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

  private async writeUnlocked(records: readonly BrowserInstanceRecord[]): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await writeFileAtomic(this.storageFilePath, JSON.stringify(records, null, 2), { encoding: "utf8", mode: 0o600 });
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
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, JSON.stringify(runtime, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  list(): Promise<BrowserInstanceRecord[]> {
    return this.queue.add(() => this.readUnlocked(), { throwOnTimeout: true });
  }

  async create(config: BrowserInstanceConfig, browserPath: string): Promise<BrowserInstanceRecord> {
    return this.queue.add(async () => {
      const existing = await this.readUnlocked();
      const id = `chrome-${randomUUID().slice(0, 8)}`;
      const userDataDirPath = path.join(this.instancesDir, id, "user-data");
      await fs.mkdir(userDataDirPath, { recursive: true, mode: 0o700 });
      await fs.chmod(userDataDirPath, 0o700).catch(() => {});
      const record: BrowserInstanceRecord = {
        id,
        name: config.name,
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
      };
      await this.writeUnlocked([record, ...existing]);
      return record;
    }, { throwOnTimeout: true });
  }

  async updateLastURL(id: string, url: string): Promise<void> {
    const clean = url.trim();
    if (!clean || clean === "about:blank") return;
    await this.queue.add(async () => {
      const list = await this.readUnlocked();
      let changed = false;
      const next = list.map((rec) => {
        if (rec.id !== id || rec.lastURL === clean) return rec;
        changed = true;
        return { ...rec, lastURL: clean };
      });
      if (changed) await this.writeUnlocked(next);
    });
  }

  async updateViewport(id: string, viewportWidth: number, viewportHeight: number): Promise<void> {
    const clamped = clampViewportSize(viewportWidth, viewportHeight);
    await this.queue.add(async () => {
      const list = await this.readUnlocked();
      let changed = false;
      const next = list.map((rec) => {
        if (rec.id !== id || (rec.viewportWidth === clamped.width && rec.viewportHeight === clamped.height)) {
          return rec;
        }
        changed = true;
        return { ...rec, viewportWidth: clamped.width, viewportHeight: clamped.height };
      });
      if (changed) await this.writeUnlocked(next);
    }, { throwOnTimeout: true });
  }

  async delete(id: string): Promise<boolean> {
    let existed = false;
    await this.queue.add(async () => {
      const list = await this.readUnlocked();
      const next = list.filter((rec) => {
        if (rec.id === id) {
          existed = true;
          return false;
        }
        return true;
      });
      if (existed) await this.writeUnlocked(next);
    });
    await fs.rm(path.join(this.instancesDir, id), { recursive: true, force: true }).catch(() => {});
    return existed;
  }
}
