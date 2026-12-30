import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTouchPacket,
  OSP_FEATURES,
  OSP_VERSION,
  parseDeviceId,
  parsePluginId,
  toIsoTimestampUtc,
  type CreateInProcessPlugin,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type InProcessPluginContext,
  type OspCallOptions,
  type OspDevicePlugin,
  type OspManifest,
  type OspStreamSession,
  type OspStreamSink,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import {
  BrowserInstanceConfigSchema,
  BrowserInstanceStore,
  INSTANCE_CONFIG_JSON_SCHEMA,
  resolveBrowserExecutable,
  type BrowserInstanceRecord,
} from "./browser-discovery.ts";
import { ChromeCdpSession, OspPluginError } from "./cdp-session.ts";
import { mapBinaryKeycodeToEvent } from "./input-map.ts";
import { executeChromeTool, getChromeToolkitManifest } from "./tools.ts";

export { OspPluginError } from "./cdp-session.ts";
export {
  BrowserInstanceConfigSchema,
  BrowserInstanceStore,
  discoverBrowserBuilds,
  normalizeBrowserUrl,
  resolveBrowserExecutable,
} from "./browser-discovery.ts";
export {
  cleanStaleSingletonLocks,
  hasExactUserDataDirArg,
  parseSingletonLockTarget,
  probeLiveManagedChrome,
} from "./process-safety.ts";
export {
  buildFetchPatterns,
  matchHttpMock,
  NetworkResponseLog,
  normalizeMockRules,
  partitionCookiesForCdp,
  urlMatchesPattern,
  WebNetworkState,
} from "./web-network.ts";
export { clampViewportSize, computeScreencastSize, mapBinaryKeycodeToEvent, mapDeviceInputToCdp, mapNormalizedToCssPoint } from "./input-map.ts";
export { executeChromeTool, getChromeToolkitManifest } from "./tools.ts";

const PLUGIN_ID = parsePluginId("chrome-cdp");
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(PLUGIN_DIR, "../skills");

function toDeviceDto(record: BrowserInstanceRecord, session: ChromeCdpSession | undefined, leased: boolean): DeviceDTO {
  return {
    id: parseDeviceId(record.id),
    pluginId: PLUGIN_ID,
    name: record.name,
    platform: "web",
    state: leased ? "leased" : "available",
    deletable: true,
    capabilities: {
      platform: "web",
      codecs: ["jpeg"],
      inputs: ["mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard", "system_keys", "resize"],
      nativeWidth: session?.encodedWidth ?? record.viewportWidth,
      nativeHeight: session?.encodedHeight ?? record.viewportHeight,
    },
    meta: {
      currentUrl: session?.url ?? record.lastURL,
      browserPath: record.browserPath,
      headless: record.headless,
      logicalWidth: session?.width ?? record.viewportWidth,
      logicalHeight: session?.height ?? record.viewportHeight,
      deviceScaleFactor: record.deviceScaleFactor,
      quality: record.quality,
      generation: session?.currentGeneration ?? 0,
    },
  };
}

export const createPlugin: CreateInProcessPlugin = async (ctx: InProcessPluginContext): Promise<OspDevicePlugin> => {
  const store = new BrowserInstanceStore(ctx.dataDir);
  const sessions = new Map<string, ChromeCdpSession>();
  const leases = new Map<string, { leaseId: string; expiresAtMs: number }>();
  const recordsById = new Map<string, BrowserInstanceRecord>();

  const manifest: OspManifest = {
    ospVersion: OSP_VERSION,
    pluginId: PLUGIN_ID,
    name: "Chrome CDP",
    version: "1.0.0",
    providerKind: "in-process",
    features: [OSP_FEATURES.INSTANCE_CRUD],
    skillsDir: SKILLS_DIR,
    instanceConfigSchema: {
      type: "object",
      required: [...INSTANCE_CONFIG_JSON_SCHEMA.required],
      properties: {
        name: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.name },
        initialUrl: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.initialUrl },
        viewportWidth: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.viewportWidth },
        viewportHeight: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.viewportHeight },
        deviceScaleFactor: {
          type: INSTANCE_CONFIG_JSON_SCHEMA.properties.deviceScaleFactor.type,
          enum: [...INSTANCE_CONFIG_JSON_SCHEMA.properties.deviceScaleFactor.enum],
          default: INSTANCE_CONFIG_JSON_SCHEMA.properties.deviceScaleFactor.default,
          title: INSTANCE_CONFIG_JSON_SCHEMA.properties.deviceScaleFactor.title,
        },
        quality: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.quality },
        headless: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.headless },
        browserPath: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.browserPath },
        profileDirectory: { ...INSTANCE_CONFIG_JSON_SCHEMA.properties.profileDirectory },
      },
    },
  };

  for (const rec of await store.list()) {
    recordsById.set(rec.id, rec);
  }

  const getOrCreateSession = (deviceId: string): ChromeCdpSession => {
    const existing = sessions.get(deviceId);
    if (existing) return existing;
    const record = recordsById.get(deviceId);
    if (!record) throw new OspPluginError(404, "DEVICE_NOT_FOUND", `Unknown Chrome instance: ${deviceId}`);
    const session = new ChromeCdpSession({
      record,
      logger: ctx.logger,
      onUrlChanged: (url) => {
        void store.updateLastURL(record.id, url).catch(() => {});
        const cur = recordsById.get(record.id);
        if (cur && cur.lastURL !== url) recordsById.set(record.id, { ...cur, lastURL: url });
      },
      readRuntime: () => store.readRuntime(record.id),
      writeRuntime: (rt) => store.writeRuntime(record.id, rt),
    });
    sessions.set(deviceId, session);
    return session;
  };

  const cleanupExpiredLeases = (): void => {
    const now = Date.now();
    for (const [id, lease] of leases) {
      if (lease.expiresAtMs <= now) leases.delete(id);
    }
  };

  return {
    manifest,

    async listDevices(): Promise<DeviceDTO[]> {
      cleanupExpiredLeases();
      const records = await store.list();
      recordsById.clear();
      for (const r of records) recordsById.set(r.id, r);
      return records.map((r) => toDeviceDto(r, sessions.get(r.id), leases.has(r.id)));
    },

    async createDevice(rawConfig: Record<string, unknown>): Promise<DeviceDTO> {
      const parsed = BrowserInstanceConfigSchema.safeParse(rawConfig);
      if (!parsed.success) {
        const fieldErrors: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = issue.path.join(".") || "_";
          if (!fieldErrors[key]) fieldErrors[key] = issue.message;
        }
        throw new OspPluginError(400, "INVALID_INSTANCE_CONFIG", "Invalid Chrome instance configuration", {
          fieldErrors,
        });
      }
      const browserPath = await resolveBrowserExecutable(parsed.data.browserPath);
      const record = await store.create(parsed.data, browserPath);
      recordsById.set(record.id, record);
      return toDeviceDto(record, undefined, false);
    },

    async deleteDevice(deviceId: DeviceId): Promise<void> {
      leases.delete(deviceId);
      const session = sessions.get(deviceId);
      sessions.delete(deviceId);
      if (session) await session.stop({ killProcess: true });
      recordsById.delete(deviceId);
      await store.delete(deviceId);
    },

    async lease(deviceId: DeviceId, req: DeviceLeaseRequest): Promise<DeviceLeaseResponse> {
      if (!recordsById.has(deviceId)) {
        throw new OspPluginError(404, "DEVICE_NOT_FOUND", `Unknown Chrome instance: ${deviceId}`);
      }
      const ttlSeconds = req.ttlSeconds ?? 120;
      const existing = leases.get(deviceId);
      const leaseId = existing?.leaseId ?? `lease-${deviceId}`;
      const expiresAtMs = Date.now() + ttlSeconds * 1000;
      leases.set(deviceId, { leaseId, expiresAtMs });
      return {
        ok: true,
        leaseId,
        expiresAt: toIsoTimestampUtc(expiresAtMs),
      };
    },

    async releaseLease(deviceId: DeviceId): Promise<void> {
      leases.delete(deviceId);
    },

    async screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse> {
      return getOrCreateSession(deviceId).captureScreenshot(options?.signal);
    },

    async sendInput(
      deviceId: DeviceId,
      events: DeviceInputEvent[],
      expectedGeneration?: GenerationId,
      options?: OspCallOptions,
    ): Promise<DeviceInputResponse> {
      return getOrCreateSession(deviceId).dispatchInput(events, {
        expectedGeneration,
        signal: options?.signal,
      });
    },

    async listTools(): Promise<ToolkitSpec[]> {
      return [getChromeToolkitManifest()];
    },

    async callTool(
      deviceId: DeviceId,
      toolkitId: string,
      toolName: string,
      req: ToolCallRequest,
      options?: OspCallOptions,
    ): Promise<ToolCallResponse> {
      if (toolkitId !== "chrome-cdp") {
        return { ok: false, summary: `Unknown toolkit: ${toolkitId}`, error: "UNKNOWN_TOOLKIT", fatal: false };
      }
      return executeChromeTool(getOrCreateSession(deviceId), toolName, req.args, options?.signal);
    },

    async openStream(deviceId: DeviceId, sink: OspStreamSink): Promise<OspStreamSession> {
      const session = getOrCreateSession(deviceId);
      const unsubscribe = session.subscribe({
        onBinaryFrame: (frame) => sink.sendBinary(frame),
        onJsonEvent: (event) => sink.sendJson(event),
      });
      return {
        async handleInput(event, options) {
          await session.dispatchInput([event], { signal: options?.signal });
        },
        async handleBinaryInput(packet, options) {
          const touch = decodeBinaryTouchPacket(packet);
          if (touch) {
            const action = touch.action === 0 ? "down" : touch.action === 1 ? "up" : "move";
            await session.dispatchInput([{ type: "pointer", action, x: touch.nx, y: touch.ny }], { signal: options?.signal });
            return;
          }
          const scroll = decodeBinaryScrollPacket(packet);
          if (scroll) {
            await session.dispatchInput(
              [{ type: "scroll", x: scroll.nx, y: scroll.ny, deltaX: scroll.deltaX, deltaY: scroll.deltaY }],
              { signal: options?.signal },
            );
            return;
          }
          const key = decodeBinaryKeyPacket(packet);
          if (key) {
            const ev = mapBinaryKeycodeToEvent(key.keycode);
            if (ev) await session.dispatchInput([ev], { signal: options?.signal });
          }
        },
        async handleControl(message) {
          if (message.type === "request_keyframe") await session.requestKeyframe();
        },
        async requestKeyframe() {
          await session.requestKeyframe();
        },
        async close() {
          unsubscribe();
        },
      };
    },

    async stop(): Promise<void> {
      const active = [...sessions.values()];
      sessions.clear();
      leases.clear();
      await Promise.allSettled(active.map((s) => s.stop({ killProcess: true })));
    },
  };
};

export default createPlugin;
