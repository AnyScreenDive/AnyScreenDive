import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  parseDeviceId,
  parsePluginId,
  type DeviceDTO,
  type DeviceId,
  type PluginId,
} from "@anyscreendive/protocol";
import { resolveSessionLocation } from "../pi/global-session-index.ts";
import type { SessionController, SessionRegistry } from "../pi/session-controller.ts";
import { readUiProjection } from "../pi/session-persistence.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ResilientDeviceDriverPort } from "../plugins/resilience.ts";
import { sanitizeSessionComponent } from "../services/storage-breakdown.ts";
import type { ResolvedDeviceAlias, SkydiveWebFixtureContext } from "./extension-types.ts";
import { HttpRouteError } from "./route-helpers.ts";

export function extractSkydiveWebFixtures(req: SkydiveWebFixtureContext): SkydiveWebFixtureContext | undefined {
  if (
    req.targetGeneration === undefined &&
    !req.cookiesFile &&
    !req.headersFile &&
    !req.headers &&
    !req.httpMockFiles?.length
  ) {
    return undefined;
  }
  return {
    ...(req.targetGeneration !== undefined ? { targetGeneration: req.targetGeneration } : {}),
    ...(req.cookiesFile ? { cookiesFile: req.cookiesFile } : {}),
    ...(req.headersFile ? { headersFile: req.headersFile } : {}),
    ...(req.headers ? { headers: req.headers } : {}),
    ...(req.httpMockFiles?.length ? { httpMockFiles: req.httpMockFiles } : {}),
  };
}

export const MAX_IMAGES_PER_SEND = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export const ChatImageInputSchema = z.object({
  data: z.string().min(1).max(14_000_000).optional(),
  dataBase64: z.string().min(1).max(14_000_000).optional(),
  url: z.string().min(1).max(14_000_000).optional(),
  mimeType: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().max(200).optional(),
});

export interface PersistedPromptImage {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly relativePath: string;
  readonly url: string;
  readonly byteSize: number;
  readonly data: string;
}

export async function persistPromptImages(
  chatMediaDir: string,
  sessionId: string,
  rawImages: ReadonlyArray<z.infer<typeof ChatImageInputSchema>>,
): Promise<PersistedPromptImage[]> {
  if (!rawImages.length) return [];
  const safeSession = sanitizeSessionComponent(sessionId);
  const dir = path.join(chatMediaDir, safeSession);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const out: PersistedPromptImage[] = [];
  for (let idx = 0; idx < rawImages.length; idx += 1) {
    const item = rawImages[idx]!;
    const raw = item.data ?? item.dataBase64 ?? item.url ?? "";
    const match = /^data:([^;,]+);base64,(.+)$/i.exec(raw);
    const mimeType = (item.mimeType || match?.[1] || "image/jpeg").trim().toLowerCase();
    const ext = ALLOWED_IMAGE_EXT[mimeType];
    if (!ext) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Unsupported image MIME type '${mimeType}'`);
    }
    const base64 = (match?.[2] ?? raw).trim();
    if (!base64 || /^(?:https?:)?\/\//i.test(base64) || base64.startsWith("/")) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Images must be base64 or data URL payloads");
    }
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Image payload exceeds 10 MiB limit");
    }
    const id = randomUUID();
    const filename = `${id}.${ext}`;
    const filePath = path.join(dir, filename);
    await writeFile(filePath, bytes, { mode: 0o600 });
    const relativePath = `chat-media/${safeSession}/${filename}`;
    out.push({
      type: "image",
      id,
      name: item.name?.trim() || `image-${idx + 1}.${ext}`,
      mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType,
      relativePath,
      url: `/${relativePath}`,
      byteSize: bytes.byteLength,
      data: base64,
    });
  }
  return out;
}

export type SessionDeviceKind = "browser" | "desktop" | "mobile" | "unknown";

const BROWSER_PLATFORMS = new Set(["web", "browser", "chrome", "chromium", "firefox", "safari", "edge"]);
const DESKTOP_PLATFORMS = new Set(["desktop", "macos", "darwin", "windows", "win32", "linux"]);
const MOBILE_PLATFORMS = new Set(["android", "ios", "harmony", "harmonyos", "ohos", "mobile", "iphone", "ipad"]);
const BROWSER_PLUGIN_TOKENS = new Set(["browser", "web", "chrome", "chromium", "cdp", "playwright", "firefox", "webkit", "edge"]);
const DESKTOP_PLUGIN_TOKENS = new Set(["desktop", "vnc", "rdp", "macos", "windows", "linux"]);
const MOBILE_PLUGIN_TOKENS = new Set(["mobile", "android", "ios", "harmony", "adb", "iphone", "ipad", "phone"]);

export function classifySessionDeviceKind(platform: string | undefined, pluginId?: string): SessionDeviceKind {
  const norm = (platform ?? "").trim().toLowerCase();
  if (BROWSER_PLATFORMS.has(norm)) return "browser";
  if (DESKTOP_PLATFORMS.has(norm)) return "desktop";
  if (MOBILE_PLATFORMS.has(norm)) return "mobile";
  const tokens = (pluginId ?? "").trim().toLowerCase().split(/[-_./:\s]+/).filter(Boolean);
  if (tokens.some((token) => BROWSER_PLUGIN_TOKENS.has(token))) return "browser";
  if (tokens.some((token) => DESKTOP_PLUGIN_TOKENS.has(token))) return "desktop";
  if (tokens.some((token) => MOBILE_PLUGIN_TOKENS.has(token))) return "mobile";
  return "unknown";
}

function extractDeviceAliases(device: Pick<DeviceDTO, "meta">): string[] {
  const raw = device.meta?.aliases;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

async function listPluginDevicesSafe(driver: ResilientDeviceDriverPort): Promise<readonly DeviceDTO[]> {
  const cached = driver.getDiscoveryState().devices;
  try {
    const live = await driver.listDevices();
    return live.length > 0 ? live : cached;
  } catch {
    return cached;
  }
}

export interface ResolvedTargetDevice {
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly plugin: ResilientDeviceDriverPort;
  readonly platform: string;
}

/**
 * Resolves `{ pluginId?, deviceId }` against registered OSP plugins, `DeviceDTO.meta.aliases`,
 * and optional `resolveDeviceAlias` extension hook.
 */
export async function resolveTargetDevice(opts: {
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly pluginRegistry: PluginRegistry;
  readonly resolveDeviceAlias?: (
    alias: string,
  ) => Promise<ResolvedDeviceAlias | null | undefined> | ResolvedDeviceAlias | null | undefined;
}): Promise<ResolvedTargetDevice> {
  const rawDevice = opts.deviceId?.trim() ?? "";
  const rawPlugin = opts.pluginId?.trim() ?? "";
  if (!rawDevice) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "deviceId is required");
  }

  if (rawPlugin) {
    let parsedPluginId: PluginId;
    try {
      parsedPluginId = parsePluginId(rawPlugin);
    } catch (err) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, err instanceof Error ? err.message : "Invalid pluginId");
    }
    const plugin = opts.pluginRegistry.getPlugin(parsedPluginId);
    if (!plugin) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${parsedPluginId}' not found`);
    }
    const devices = await listPluginDevicesSafe(plugin);
    const exact = devices.find((d) => d.id === rawDevice);
    if (exact) {
      return {
        pluginId: parsedPluginId,
        deviceId: exact.id,
        plugin,
        platform: exact.platform || "unknown",
      };
    }
    const aliased = devices.filter((d) => extractDeviceAliases(d).includes(rawDevice));
    if (aliased.length > 1) {
      throw new HttpRouteError(
        409,
        CORE_ERROR_CODES.BAD_REQUEST,
        `Ambiguous device alias '${rawDevice}' in plugin '${parsedPluginId}'.`,
      );
    }
    if (aliased.length === 1) {
      return {
        pluginId: parsedPluginId,
        deviceId: aliased[0]!.id,
        plugin,
        platform: aliased[0]!.platform || "unknown",
      };
    }
    if (opts.resolveDeviceAlias) {
      const custom = await opts.resolveDeviceAlias(rawDevice);
      if (custom?.deviceId) {
        if (custom.pluginId && custom.pluginId !== parsedPluginId) {
          throw new HttpRouteError(
            404,
            CORE_ERROR_CODES.DEVICE_NOT_FOUND,
            `Device alias '${rawDevice}' belongs to plugin '${custom.pluginId}', not '${parsedPluginId}'.`,
          );
        }
        const matched = devices.find((d) => d.id === custom.deviceId);
        let customDeviceId: DeviceId;
        try {
          customDeviceId = matched ? matched.id : parseDeviceId(custom.deviceId);
        } catch (err) {
          throw new HttpRouteError(
            400,
            CORE_ERROR_CODES.BAD_REQUEST,
            err instanceof Error ? err.message : "Invalid resolved deviceId",
          );
        }
        return {
          pluginId: parsedPluginId,
          deviceId: customDeviceId,
          plugin,
          platform: matched?.platform || "unknown",
        };
      }
    }
    let parsedDeviceId: DeviceId;
    try {
      parsedDeviceId = parseDeviceId(rawDevice);
    } catch (err) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, err instanceof Error ? err.message : "Invalid deviceId");
    }
    return {
      pluginId: parsedPluginId,
      deviceId: parsedDeviceId,
      plugin,
      platform: "unknown",
    };
  }

  if (opts.resolveDeviceAlias) {
    const custom = await opts.resolveDeviceAlias(rawDevice);
    if (custom?.pluginId && custom?.deviceId) {
      return resolveTargetDevice({
        pluginId: custom.pluginId,
        deviceId: custom.deviceId,
        pluginRegistry: opts.pluginRegistry,
      });
    }
  }

  const summaries = opts.pluginRegistry.listPluginSummaries();
  const matches = new Map<string, ResolvedTargetDevice>();
  await Promise.all(
    summaries.map(async (summary) => {
      const plugin = opts.pluginRegistry.getPlugin(summary.pluginId);
      if (!plugin) return;
      const devices = await listPluginDevicesSafe(plugin);
      for (const dev of devices) {
        if (dev.id === rawDevice || extractDeviceAliases(dev).includes(rawDevice)) {
          matches.set(`${summary.pluginId}:${dev.id}`, {
            pluginId: summary.pluginId,
            deviceId: dev.id,
            plugin,
            platform: dev.platform || "unknown",
          });
        }
      }
    }),
  );

  if (matches.size === 0) {
    throw new HttpRouteError(404, CORE_ERROR_CODES.DEVICE_NOT_FOUND, `Device or alias '${rawDevice}' not found`);
  }
  if (matches.size > 1) {
    const candidates = [...matches.keys()].sort().join(", ");
    throw new HttpRouteError(
      409,
      CORE_ERROR_CODES.BAD_REQUEST,
      `Ambiguous device alias '${rawDevice}' matched multiple devices (${candidates}); specify pluginId explicitly.`,
    );
  }
  return [...matches.values()][0]!;
}

/**
 * Enforces cross-device session safety when resuming an existing `sessionId`:
 * - Rejects resuming a session whose device kind is incompatible (`400 INCOMPATIBLE_DEVICE_KIND`).
 * - Rejects attaching a session that is currently running on another device (`409 SESSION_ACTIVE_ON_OTHER_DEVICE`).
 * - Disposes any idle in-memory controller bound to a previous compatible device so `SessionRegistry`
 *   cleanly rebinds the persisted session onto the new target device.
 */
export async function resolveStopTargetDevice(opts: {
  readonly pluginId?: PluginId;
  readonly deviceId: DeviceId;
  readonly pluginRegistry: PluginRegistry;
  readonly resolveDeviceAlias?: (
    alias: string,
  ) => Promise<ResolvedDeviceAlias | null | undefined> | ResolvedDeviceAlias | null | undefined;
  readonly hasDirectRunningMatch: (pluginId: PluginId | undefined, deviceId: DeviceId) => boolean;
}): Promise<{ readonly pluginId?: PluginId; readonly deviceId: DeviceId }> {
  try {
    const target = await resolveTargetDevice({
      pluginId: opts.pluginId,
      deviceId: opts.deviceId,
      pluginRegistry: opts.pluginRegistry,
      resolveDeviceAlias: opts.resolveDeviceAlias,
    });
    return { pluginId: target.pluginId, deviceId: target.deviceId };
  } catch (err) {
    if (opts.hasDirectRunningMatch(opts.pluginId, opts.deviceId)) {
      return { pluginId: opts.pluginId, deviceId: opts.deviceId };
    }
    throw err;
  }
}

export async function assertSessionTargetCompatible(opts: {
  readonly sessionId: string;
  readonly newSession?: boolean;
  readonly targetPluginId: PluginId;
  readonly targetDeviceId: DeviceId;
  readonly targetPlatform: string;
  readonly piSessionsDir: string;
  readonly sessionRegistry: SessionRegistry;
  readonly rebindingController?: SessionController;
  readonly rebindingTaskId?: string;
  readonly runningTasks: Iterable<{
    readonly taskId?: string;
    readonly sessionId: string;
    readonly pluginId: PluginId;
    readonly deviceId: DeviceId;
    readonly isTerminal: boolean;
  }>;
}): Promise<void> {
  if (opts.newSession) return;

  const existingCtrl = opts.sessionRegistry.get(opts.sessionId);
  for (const task of opts.runningTasks) {
    if (
      !task.isTerminal &&
      (opts.rebindingTaskId === undefined || task.taskId !== opts.rebindingTaskId) &&
      task.sessionId === opts.sessionId &&
      (task.pluginId !== opts.targetPluginId || task.deviceId !== opts.targetDeviceId)
    ) {
      throw new HttpRouteError(
        409,
        CORE_ERROR_CODES.SESSION_ACTIVE_ON_OTHER_DEVICE,
        `Session '${opts.sessionId}' is currently active on device '${task.pluginId}:${task.deviceId}'.`,
      );
    }
  }
  if (
    existingCtrl &&
    existingCtrl !== opts.rebindingController &&
    (existingCtrl.pluginId !== opts.targetPluginId || existingCtrl.deviceId !== opts.targetDeviceId) &&
    existingCtrl.isTurnActive
  ) {
    throw new HttpRouteError(
      409,
      CORE_ERROR_CODES.SESSION_ACTIVE_ON_OTHER_DEVICE,
      `Session '${opts.sessionId}' is currently active on device '${existingCtrl.pluginId}:${existingCtrl.deviceId}'.`,
    );
  }

  let boundPlatform: string | undefined = existingCtrl?.platform;
  let boundPluginId: string | undefined = existingCtrl?.pluginId;
  if (!boundPlatform) {
    const proj = await readUiProjection(opts.piSessionsDir, opts.sessionId);
    if (proj) {
      boundPlatform = proj.platform;
      boundPluginId = proj.pluginId;
    } else {
      const loc = await resolveSessionLocation(opts.piSessionsDir, opts.sessionId);
      if (loc) {
        boundPlatform = loc.platform;
        boundPluginId = loc.pluginId;
      }
    }
  }

  if (boundPlatform || boundPluginId) {
    const prevKind = classifySessionDeviceKind(boundPlatform, boundPluginId);
    const nextKind = classifySessionDeviceKind(opts.targetPlatform, opts.targetPluginId);
    if (prevKind !== "unknown" && nextKind !== "unknown" && prevKind !== nextKind) {
      throw new HttpRouteError(
        400,
        CORE_ERROR_CODES.INCOMPATIBLE_DEVICE_KIND,
        `Cannot resume ${prevKind} session '${opts.sessionId}' on ${nextKind} device '${opts.targetPluginId}:${opts.targetDeviceId}'.`,
      );
    }
  }

  if (
    existingCtrl &&
    !existingCtrl.isTurnActive &&
    (existingCtrl.pluginId !== opts.targetPluginId || existingCtrl.deviceId !== opts.targetDeviceId)
  ) {
    await opts.sessionRegistry.remove(opts.sessionId);
  }
}
