import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Launcher } from "chrome-launcher";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import type { ManagedChromeRuntime } from "./process-safety.ts";

export const DEFAULT_VIEWPORT_WIDTH = 1920;
export const DEFAULT_VIEWPORT_HEIGHT = 1080;
export const DEFAULT_DEVICE_SCALE_FACTOR = 2;
export const DEFAULT_SCREENCAST_QUALITY = 85;
export const MAX_SCREENCAST_WIDTH = 2560;
export const MAX_SCREENCAST_HEIGHT = 1440;

export const BrowserInstanceConfigSchema = z.object({
  name: z.string().trim().min(1, "Display name is required").max(120),
  initialUrl: z
    .string()
    .trim()
    .max(2048)
    .optional()
    .refine((val) => !val || val === "about:blank" || /^(https?:\/\/|[A-Za-z0-9.-]+)/.test(val), {
      message: "Must be a valid HTTP(S) URL or hostname",
    }),
  viewportWidth: z.coerce.number().int().min(320).max(3840).default(DEFAULT_VIEWPORT_WIDTH),
  viewportHeight: z.coerce.number().int().min(240).max(2160).default(DEFAULT_VIEWPORT_HEIGHT),
  deviceScaleFactor: z.coerce
    .number()
    .refine((val) => val === 1 || val === 2, { message: "Must be 1 or 2" })
    .default(DEFAULT_DEVICE_SCALE_FACTOR),
  quality: z.coerce.number().int().min(40).max(100).default(DEFAULT_SCREENCAST_QUALITY),
  headless: z.boolean().default(true),
  browserPath: z.string().trim().max(1024).optional(),
  profileDirectory: z.string().trim().min(1).max(128).default("Default"),
});

export type BrowserInstanceConfig = z.infer<typeof BrowserInstanceConfigSchema>;

export const INSTANCE_CONFIG_JSON_SCHEMA = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", title: "Display Name" },
    initialUrl: { type: "string", format: "uri", default: "about:blank", title: "Initial URL" },
    viewportWidth: { type: "number", default: DEFAULT_VIEWPORT_WIDTH, minimum: 320, maximum: 3840, title: "Viewport Width" },
    viewportHeight: { type: "number", default: DEFAULT_VIEWPORT_HEIGHT, minimum: 240, maximum: 2160, title: "Viewport Height" },
    deviceScaleFactor: { type: "number", enum: [1, 2], default: DEFAULT_DEVICE_SCALE_FACTOR, title: "Device Scale Factor" },
    quality: { type: "number", default: DEFAULT_SCREENCAST_QUALITY, minimum: 40, maximum: 100, title: "JPEG Quality" },
    headless: { type: "boolean", default: true, title: "Headless Mode" },
    browserPath: { type: "string", title: "Browser Executable Path (optional)" },
    profileDirectory: { type: "string", default: "Default", title: "Profile Directory" },
  },
} as const;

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
  if (!trimmed || trimmed === "about:blank" || trimmed.includes("://")) return trimmed;
  if (trimmed.startsWith("localhost") || trimmed.startsWith("127.0.0.1") || trimmed.startsWith("[::1]")) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

const MAC_BUNDLE_NAMES: Record<string, string> = {
  "com.google.Chrome": "Google Chrome",
  "com.google.Chrome.beta": "Google Chrome Beta",
  "com.google.Chrome.dev": "Google Chrome Dev",
  "com.google.Chrome.canary": "Google Chrome Canary",
  "com.google.chrome.for.testing": "Google Chrome for Testing",
  "org.chromium.Chromium": "Chromium",
  "com.microsoft.edgemac": "Microsoft Edge",
};

function plistValue(xml: string, key: string): string | null {
  const m = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  return m?.[1]?.trim() || null;
}

async function inspectMacAppBundle(bundlePath: string, source: string): Promise<LocalBrowserBuild | null> {
  const xml = await fs.readFile(path.join(bundlePath, "Contents", "Info.plist"), "utf8").catch(() => null);
  if (!xml) return null;
  const id = plistValue(xml, "CFBundleIdentifier");
  const name = id ? MAC_BUNDLE_NAMES[id] : undefined;
  const version = plistValue(xml, "CFBundleShortVersionString");
  const executable = plistValue(xml, "CFBundleExecutable");
  if (!name || !version || !executable) return null;
  const binPath = path.join(bundlePath, "Contents", "MacOS", executable);
  return existsSync(binPath) ? { name, version, path: binPath, source } : null;
}

export async function discoverBrowserBuilds(
  opts: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<LocalBrowserBuild[]> {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const builds: LocalBrowserBuild[] = [];
  const seen = new Set<string>();
  const add = (b: LocalBrowserBuild | null) => {
    if (!b || seen.has(b.path)) return;
    seen.add(b.path);
    builds.push(b);
  };

  if (platform === process.platform) {
    try {
      for (const found of Launcher.getInstallations()) {
        if (found && existsSync(found)) {
          add({ name: inferBrowserName(found), version: "system", path: found, source: "chrome-launcher" });
        }
      }
    } catch {}
  }

  if (platform === "darwin") {
    const roots = [
      { dir: "/Applications", source: "applications" },
      { dir: path.join(homeDir, "Applications"), source: "user-applications" },
    ];
    for (const root of roots) {
      const entries = await fs.readdir(root.dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.name.endsWith(".app") && /chrome|chromium|edge/i.test(entry.name)) {
          add(await inspectMacAppBundle(path.join(root.dir, entry.name), root.source));
        }
      }
    }
  } else if (platform === "win32") {
    const dirs = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
      (v): v is string => Boolean(v?.trim()),
    );
    const defs: Array<[string[], string]> = [
      [["Google", "Chrome", "Application", "chrome.exe"], "Google Chrome"],
      [["Microsoft", "Edge", "Application", "msedge.exe"], "Microsoft Edge"],
      [["Chromium", "Application", "chrome.exe"], "Chromium"],
    ];
    for (const dir of dirs) {
      for (const [rel, name] of defs) {
        const full = path.join(dir, ...rel);
        if (existsSync(full)) add({ name, version: "system", path: full, source: "system" });
      }
    }
  } else {
    const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const defs: Array<[string, string]> = [
      ["google-chrome", "Google Chrome"],
      ["google-chrome-stable", "Google Chrome"],
      ["chromium", "Chromium"],
      ["chromium-browser", "Chromium"],
      ["microsoft-edge", "Microsoft Edge"],
    ];
    for (const dir of dirs) {
      for (const [bin, name] of defs) {
        const full = path.join(dir, bin);
        if (existsSync(full)) add({ name, version: "system", path: full, source: "PATH" });
      }
    }
  }

  return builds.sort((a, b) => {
    const aChrome = a.name === "Google Chrome" ? 0 : 1;
    const bChrome = b.name === "Google Chrome" ? 0 : 1;
    return aChrome - bChrome || b.version.localeCompare(a.version, undefined, { numeric: true });
  });
}

function inferBrowserName(binPath: string): string {
  const lower = binPath.toLowerCase();
  if (lower.includes("edge") || lower.includes("msedge")) return "Microsoft Edge";
  if (lower.includes("chromium")) return "Chromium";
  return "Google Chrome";
}

export async function resolveBrowserExecutable(explicitPath?: string): Promise<string> {
  if (explicitPath?.trim()) {
    const resolved = path.resolve(explicitPath.trim());
    if (!existsSync(resolved)) throw new Error(`Browser executable not found: ${resolved}`);
    return resolved;
  }
  const builds = await discoverBrowserBuilds();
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
    profileDirectory: z.string().default("Default"),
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
      await fs.mkdir(userDataDirPath, { recursive: true });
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
