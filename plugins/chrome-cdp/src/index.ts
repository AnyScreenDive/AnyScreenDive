import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTextPacket,
  decodeBinaryTouchPacket,
  OSP_FEATURES,
  OSP_VERSION,
  OspPluginError,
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
import { ChromeCdpSession } from "./cdp-session.ts";
import { probeX11H264Support, type ChromeStreamBackend } from "./h264-x11-stream.ts";
import { computeScreencastSize, mapBinaryKeycodeToEvent } from "./input-map.ts";
import { withCdpTimeout } from "./process-safety.ts";
import { executeChromeTool, getChromeToolkitManifest } from "./tools.ts";

export { OspPluginError } from "@anyscreendive/protocol";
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
export { clampViewportSize, computeScreencastSize, mapBinaryKeycodeToEvent, mapDeviceInputToCdp, mapNormalizedToCssPoint, resolveLocateQueryCoords } from "./input-map.ts";
export { executeChromeTool, getChromeToolkitManifest } from "./tools.ts";

const PLUGIN_ID = parsePluginId("chrome-cdp");
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(PLUGIN_DIR, "../skills");

function toDeviceDto(
  record: BrowserInstanceRecord,
  session: ChromeCdpSession | undefined,
  leased: boolean,
  defaultBackend: ChromeStreamBackend,
): DeviceDTO {
  const activeBackend = session?.streamBackend ?? defaultBackend;
  const effectiveDsf = activeBackend === "x11-h264" ? 1 : record.deviceScaleFactor;
  const logicalWidth = session?.width ?? record.viewportWidth;
  const logicalHeight = session?.height ?? record.viewportHeight;
  const dims = session
    ? { maxWidth: session.encodedWidth, maxHeight: session.encodedHeight }
    : computeScreencastSize(logicalWidth, logicalHeight, effectiveDsf);
  return {
    id: parseDeviceId(record.id),
    pluginId: PLUGIN_ID,
    name: record.name,
    platform: "web",
    state: leased ? "leased" : "available",
    transportScope: "local",
    deletable: true,
    capabilities: {
      platform: "web",
      codecs: activeBackend === "x11-h264" ? ["h264", "jpeg"] : ["jpeg"],
      inputs: ["mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard", "system_keys", "resize"],
      nativeWidth: dims.maxWidth,
      nativeHeight: dims.maxHeight,
      logicalWidth,
      logicalHeight,
      scaleFactor: effectiveDsf,
    },
    meta: {
      currentUrl: session?.url ?? record.lastURL,
      browserPath: record.browserPath,
      headless: record.headless,
      streamBackend: activeBackend,
      logicalWidth,
      logicalHeight,
      deviceScaleFactor: effectiveDsf,
      quality: record.quality,
      generation: session?.currentGeneration ?? 1,
    },
  };
}

export const createPlugin: CreateInProcessPlugin = async (ctx: InProcessPluginContext): Promise<OspDevicePlugin> => {
  const store = new BrowserInstanceStore(ctx.dataDir);
  const defaultBackend: ChromeStreamBackend = (await probeX11H264Support()) ? "x11-h264" : "screencast";
  const sessions = new Map<string, ChromeCdpSession>();
  const leases = new Map<string, { leaseId: string; expiresAtMs: number }>();
  const recordsById = new Map<string, BrowserInstanceRecord>();

  const manifest: OspManifest = {
    ospVersion: OSP_VERSION,
    pluginId: PLUGIN_ID,
    name: "Chrome CDP",
    version: "1.0.0",
    providerKind: "in-process",
    features: [OSP_FEATURES.INSTANCE_CRUD, OSP_FEATURES.BINARY_INPUT],
    skillsDir: SKILLS_DIR,
    instanceConfigSchema: INSTANCE_CONFIG_JSON_SCHEMA,
  };

  for (const rec of await store.list()) {
    recordsById.set(rec.id, rec);
  }

  const getOrCreateSession = (deviceId: string): ChromeCdpSession => {
    const existing = sessions.get(deviceId);
    if (existing) return existing;
    const record = recordsById.get(deviceId);
    if (!record) throw new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: `Unknown Chrome instance: ${deviceId}` });
    const session = new ChromeCdpSession({
      record,
      logger: ctx.logger,
      streamBackend: defaultBackend,
      onUrlChanged: (url) => {
        void store.updateLastURL(record.id, url).catch(() => {});
        const cur = recordsById.get(record.id);
        if (cur && cur.lastURL !== url) recordsById.set(record.id, { ...cur, lastURL: url });
      },
      onViewportChanged: async (viewportWidth, viewportHeight) => {
        await store.updateViewport(record.id, viewportWidth, viewportHeight);
        const cur = recordsById.get(record.id);
        if (cur) recordsById.set(record.id, { ...cur, viewportWidth, viewportHeight });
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
      return [...recordsById.values()].map((r) => toDeviceDto(r, sessions.get(r.id), leases.has(r.id), defaultBackend));
    },

    async createDevice(rawConfig: Record<string, unknown>): Promise<DeviceDTO> {
      const parsed = BrowserInstanceConfigSchema.safeParse(rawConfig);
      if (!parsed.success) {
        const fieldErrors: Record<string, string> = {};
        for (const issue of parsed.error.issues) {
          const key = issue.path.join(".") || "_";
          if (!fieldErrors[key]) fieldErrors[key] = issue.message;
        }
        throw new OspPluginError({
          status: 400,
          errorCode: "INVALID_INSTANCE_CONFIG",
          message: "Invalid Chrome instance configuration",
          fieldErrors,
        });
      }
      const browserPath = await resolveBrowserExecutable(parsed.data.browserPath);
      const record = await store.create(parsed.data, browserPath);
      recordsById.set(record.id, record);
      return toDeviceDto(record, undefined, false, defaultBackend);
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
        throw new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: `Unknown Chrome instance: ${deviceId}` });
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
      const effGen = req.expectedGeneration ?? req.generation;
      return executeChromeTool(
        getOrCreateSession(deviceId),
        toolName,
        req.args,
        options?.signal,
        effGen,
        req.screenSize,
      );
    },

    async openStream(deviceId: DeviceId, sink: OspStreamSink, options?: OspCallOptions): Promise<OspStreamSession> {
      if (options?.signal?.aborted) {
        sink.close(1001, "aborted");
        throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream startup aborted" });
      }
      const session = getOrCreateSession(deviceId);
      const { unsubscribe, ready } = session.subscribe(
        {
          onBinaryFrame: (frame) => sink.sendBinary(frame),
          onJsonEvent: (event) => sink.sendJson(event),
          onError: (code, reason) => sink.close(code, reason),
        },
        options?.signal,
      );
      try {
        await withCdpTimeout(ready, 15_000, "Chrome stream startup");
      } catch (err) {
        unsubscribe();
        throw err;
      }
      return {
        async handleInput(event, options) {
          await session.dispatchInput([event], { signal: options?.signal });
        },
        async handleBinaryInput(packet, options) {
          const textPkt = decodeBinaryTextPacket(packet);
          if (textPkt) {
            await session.dispatchInput([{ type: "text", text: textPkt.text }], { signal: options?.signal });
            return;
          }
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
