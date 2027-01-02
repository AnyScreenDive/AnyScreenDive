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
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceLiveView,
  type DeviceScreenshotResponse,
  type GenerationId,
  type InProcessPluginContext,
  type OspCallOptions,
  type OspDevicePlugin,
  type OspImportProfilesResponse,
  type OspListProfilesResponse,
  type OspLiveViewEndpoint,
  type OspManifest,
  type OspProfileImportInput,
  type OspResolveLiveViewOptions,
  type OspStreamSession,
  type OspStreamSink,
  type OspUpdateProfileRequest,
  type OspUpdateProfileResponse,
  type ScreenshotOptions,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import {
  BrowserInstanceConfigSchema,
  BrowserInstanceStore,
  discoverBrowserBuilds,
  INSTANCE_CONFIG_JSON_SCHEMA,
  resolveBrowserExecutable,
  type BrowserInstanceRecord,
} from "./browser-discovery.ts";
import { ChromeCdpSession, type ChromeStreamBackend, type ChromeTargetSwitchEvent } from "./cdp-session.ts";
import { type CdpCookieInput } from "./cookie-import.ts";
import { computeScreenshotSize, computeStreamFrameSize, mapBinaryKeycodeToEvent } from "./input-map.ts";
import { cleanupPersistedChromeRuntime, withCdpTimeout } from "./process-safety.ts";
import {
  BUILTIN_BLANK_PROFILE_ID,
  BrowserProfileStore,
  formatUniqueBrowserName,
  syncProfileCookiesIfNeeded,
} from "./profile-store.ts";
import {
  getSelkiesRuntimeStatus,
  INVALID_SELKIES_BIN_ERROR,
  isSelkiesDisabledByEnv,
  resolveCachedOrEnvSelkiesBinary,
  sweepStaleSelkiesTemps,
} from "./selkies-runtime.ts";
import { buildSelkiesBasePath, buildSelkiesBridgeHeadScript } from "./selkies-session.ts";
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
  listSystemProcesses,
  parseLinuxProcStat,
  parseSingletonLockTarget,
  probeLiveManagedChrome,
  readProcessRowByPid,
} from "./process-safety.ts";
export {
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILES,
  resolveSandboxedUploadFiles,
} from "./cdp-upload.ts";
export {
  CdpDownloadManager,
  MAX_DIAGNOSTIC_DOWNLOADS,
  MAX_DOWNLOAD_RECORDS,
  resolveDownloadDirTarget,
  type DownloadDiagnosticSummary,
  type DownloadRecord,
  type DownloadState,
} from "./cdp-downloads.ts";
export {
  buildFetchPatterns,
  matchHttpMock,
  MockSequenceStepSchema,
  NetworkResponseLog,
  normalizeMockRules,
  partitionCookiesForCdp,
  resolveMockPayload,
  resolveMockStep,
  urlMatchesPattern,
  urlQueryMatches,
  WebNetworkState,
  type MockSequenceStep,
  type ResolvedMockStep,
} from "./web-network.ts";
export {
  clampViewportSize,
  computeScreenshotSize,
  computeScreencastSize,
  computeStreamFrameSize,
  mapBinaryKeycodeToEvent,
  mapDeviceInputToCdp,
  mapNormalizedToCssPoint,
  resolveLocateQueryCoords,
} from "./input-map.ts";
export { executeChromeTool, getChromeToolkitManifest } from "./tools.ts";
export { dedupeAndNormalizeCookies, type CdpCookieInput } from "./cookie-import.ts";
export {
  BUILTIN_BLANK_PROFILE_ID,
  BrowserProfileStore,
  CHROME_PROFILE_CONFIG_SCHEMA,
  discoverHostChromeInstanceProfiles,
  formatUniqueBrowserName,
  getDefaultChromeUserDataDirs,
  readAvatarDataUrl,
  syncProfileCookiesIfNeeded,
} from "./profile-store.ts";
export type { ChromeTargetSwitchEvent } from "./cdp-session.ts";

export interface ChromeDebugEndpoint {
  readonly cdpPort: number;
  readonly activeTargetId: string | null;
  readonly isScreencasting: boolean;
  readonly downloadDir?: string | null;
  readonly downloads?: readonly import("./cdp-downloads.ts").DownloadRecord[];
}

export interface ChromeCdpPluginOptions {
  readonly storageFilePath?: string;
  readonly browsersDir?: string;
  readonly skillsDir?: string;
  readonly hostUserDataDirs?: readonly string[];
  readonly onTargetSwitch?: (
    deviceId: string,
    event: ChromeTargetSwitchEvent,
  ) => Promise<{ ok: boolean; errorCode?: string; message?: string } | void>;
  readonly extractHostProfileCookies?: (directoryName: string) => Promise<CdpCookieInput[]>;
}

export interface ChromeCdpInProcessPlugin extends OspDevicePlugin {
  getDebugEndpoint(deviceId: string): ChromeDebugEndpoint | null;
  importCookies?(deviceId: DeviceId, cookies: readonly CdpCookieInput[]): Promise<{ importedCount: number; skippedCount: number }>;
}

const PLUGIN_ID = parsePluginId("chrome-cdp");
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(PLUGIN_DIR, "../skills");

function toDeviceDto(
  record: BrowserInstanceRecord,
  session: ChromeCdpSession | undefined,
  leased: boolean,
  defaultBackend: ChromeStreamBackend,
  pluginDataDir?: string,
): DeviceDTO {
  const activeBackend = session?.streamBackend ?? defaultBackend;
  const effectiveDsf = activeBackend === "selkies" ? 1 : record.deviceScaleFactor;
  const logicalWidth = session?.width ?? record.viewportWidth;
  const logicalHeight = session?.height ?? record.viewportHeight;
  const dims = session
    ? { width: session.encodedWidth, height: session.encodedHeight }
    : activeBackend === "selkies"
      ? computeScreenshotSize(logicalWidth, logicalHeight, 1)
      : computeStreamFrameSize(logicalWidth, logicalHeight);
  const runtimeStatus = activeBackend === "selkies" && pluginDataDir
    ? getSelkiesRuntimeStatus(pluginDataDir)
    : undefined;
  const hasLiveSelkies = Boolean(session && session.streamBackend === "selkies" && session.selkiesPort > 0);
  const liveView: DeviceLiveView | undefined =
    activeBackend === "selkies" && (hasLiveSelkies || runtimeStatus?.state === "ready")
      ? {
          path: `${buildSelkiesBasePath(record.id)}/`,
          state: "ready",
        }
      : undefined;
  return {
    id: parseDeviceId(record.id),
    pluginId: PLUGIN_ID,
    name: record.name,
    platform: "web",
    state: leased ? "leased" : "available",
    transportScope: "local",
    deletable: true,
    ...(liveView ? { liveView } : {}),
    capabilities: {
      platform: "web",
      codecs: ["jpeg"],
      inputs: ["mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard", "system_keys", "resize"],
      nativeWidth: dims.width,
      nativeHeight: dims.height,
      logicalWidth,
      logicalHeight,
      scaleFactor: effectiveDsf,
    },
    meta: {
      currentUrl: session?.url ?? record.lastURL,
      browserPath: record.browserPath,
      headless: record.headless,
      streamBackend: activeBackend,
      devtoolsPath: `/devtools/chrome/${encodeURIComponent(record.id)}/json/list`,
      logicalWidth,
      logicalHeight,
      deviceScaleFactor: effectiveDsf,
      quality: record.quality,
      generation: session?.currentGeneration ?? 1,
      ...(record.profileId ? { profileId: record.profileId } : {}),
      ...(record.profileName ? { profileName: record.profileName } : {}),
      ...(record.profileAvatarDataUrl ? { profileAvatarDataUrl: record.profileAvatarDataUrl } : {}),
      ...(record.profileSource ? { profileSource: record.profileSource } : {}),
    },
  };
}

export const createPlugin = async (
  ctx: InProcessPluginContext,
  options: ChromeCdpPluginOptions = {},
): Promise<ChromeCdpInProcessPlugin> => {
  const store = new BrowserInstanceStore(ctx.dataDir, {
    storageFilePath: options.storageFilePath,
    browsersDir: options.browsersDir,
  });
  const profileStore = new BrowserProfileStore(
    path.join(store.instancesDir, "profiles"),
    options.hostUserDataDirs !== undefined ? { hostUserDataDirs: options.hostUserDataDirs } : {},
  );
  await sweepStaleSelkiesTemps(ctx.dataDir);
  const selkiesEnabled = process.platform === "linux" && !isSelkiesDisabledByEnv();
  const configuredSelkiesBin = selkiesEnabled ? process.env.ANYSCREENDIVE_SELKIES_BIN?.trim() : undefined;
  const resolvedSelkiesBin = selkiesEnabled ? resolveCachedOrEnvSelkiesBinary(ctx.dataDir) : null;
  if (selkiesEnabled && !resolvedSelkiesBin) {
    if (configuredSelkiesBin) {
      ctx.logger.error(`${INVALID_SELKIES_BIN_ERROR}; falling back to CDP screencast`);
    } else {
      ctx.logger.warn(
        "Selkies backend requested but no local Selkies runtime was found (set ANYSCREENDIVE_SELKIES_BIN); falling back to CDP screencast",
      );
    }
  }
  const defaultBackend: ChromeStreamBackend = resolvedSelkiesBin ? "selkies" : "screencast";
  const sessions = new Map<string, ChromeCdpSession>();
  const leases = new Map<string, { leaseId: string; expiresAtMs: number }>();
  const recordsById = new Map<string, BrowserInstanceRecord>();

  const manifest: OspManifest = {
    ospVersion: OSP_VERSION,
    pluginId: PLUGIN_ID,
    name: "Chrome CDP",
    version: "1.0.0",
    providerKind: "in-process",
    features: [
      OSP_FEATURES.INSTANCE_CRUD,
      OSP_FEATURES.INSTANCE_PROFILES,
      OSP_FEATURES.BINARY_INPUT,
      OSP_FEATURES.LIVE_VIEW,
    ],
    openStreamTimeoutMs: 15_000,
    skillsDir: options.skillsDir?.trim() || SKILLS_DIR,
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
      pluginDataDir: ctx.dataDir,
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
      onBackendChanged: () => {
        ctx.notifyDevicesChanged?.();
      },
      onTargetSwitch: options.onTargetSwitch ? (event) => options.onTargetSwitch!(record.id, event) : undefined,
      beforeInitialNavigate:
        record.profileId && record.profileSource !== "builtin"
          ? async (client) => {
              await syncProfileCookiesIfNeeded({
                client,
                userDataDirPath: record.userDataDirPath,
                profileId: record.profileId!,
                profileUpdatedAt: record.profileUpdatedAt ?? "v1",
                logger: ctx.logger,
                loadCookies: async () => {
                  if (record.profileId!.startsWith("host:")) {
                    const dirName = record.profileId!.slice("host:".length);
                    return options.extractHostProfileCookies ? options.extractHostProfileCookies(dirName) : [];
                  }
                  return profileStore.readImportedCookies(record.profileId!);
                },
              });
            }
          : undefined,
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
      return [...recordsById.values()].map((r) => toDeviceDto(r, sessions.get(r.id), leases.has(r.id), defaultBackend, ctx.dataDir));
    },

    async createDevice(rawConfig: Record<string, unknown>): Promise<DeviceDTO> {
      const requestedProfileId = typeof rawConfig.profileId === "string" && rawConfig.profileId.trim()
        ? rawConfig.profileId.trim()
        : BUILTIN_BLANK_PROFILE_ID;
      const profileMeta = await profileStore.getProfileMeta(requestedProfileId);
      if (!profileMeta) {
        throw new OspPluginError({
          status: 404,
          errorCode: "NOT_FOUND",
          message: `Unknown Chrome profile: ${requestedProfileId}`,
        });
      }
      const mergedConfig: Record<string, unknown> = { ...(profileMeta.defaultConfig ?? {}) };
      if (mergedConfig.browserPath === "") delete mergedConfig.browserPath;
      for (const [k, v] of Object.entries(rawConfig)) {
        if (v !== undefined && v !== null && !(k === "browserPath" && v === "")) {
          mergedConfig[k] = v;
        }
      }
      mergedConfig.profileId = profileMeta.profileId;

      const parsed = BrowserInstanceConfigSchema.safeParse(mergedConfig);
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
      const existingNames = [...recordsById.values()].map((r) => r.name);
      const resolvedName =
        parsed.data.name?.trim() ||
        formatUniqueBrowserName(profileMeta.profileName, existingNames);
      const record = await store.create(parsed.data, browserPath, profileMeta, resolvedName);
      recordsById.set(record.id, record);
      return toDeviceDto(record, undefined, false, defaultBackend, ctx.dataDir);
    },

    async listProfiles(): Promise<OspListProfilesResponse> {
      const builds = await discoverBrowserBuilds().catch(() => []);
      const browserOptions = builds.map((b) => ({
        value: b.path,
        label: `${b.name}${b.version ? ` ${b.version}` : ""}`,
        description: b.source,
      }));
      return profileStore.listProfiles({ browserPath: browserOptions });
    },

    async importProfiles(profiles: readonly OspProfileImportInput[]): Promise<OspImportProfilesResponse> {
      return profileStore.importProfiles(profiles);
    },

    async updateProfile(profileId: string, patch: OspUpdateProfileRequest): Promise<OspUpdateProfileResponse> {
      return profileStore.updateProfile(profileId, patch);
    },

    async deleteProfile(profileId: string): Promise<void> {
      await profileStore.deleteProfile(profileId);
    },

    async deleteDevice(deviceId: DeviceId): Promise<void> {
      leases.delete(deviceId);
      const record = recordsById.get(deviceId);
      const session = sessions.get(deviceId);
      sessions.delete(deviceId);
      if (session) {
        await session.stop({ killProcess: true });
      } else if (record) {
        const rt = await store.readRuntime(deviceId);
        await cleanupPersistedChromeRuntime(deviceId, record.userDataDirPath, rt);
      }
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

    async screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse> {
      return getOrCreateSession(deviceId).captureScreenshot(options?.signal, options);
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

    async importCookies(
      deviceId: DeviceId,
      cookies: readonly CdpCookieInput[],
    ): Promise<{ importedCount: number; skippedCount: number }> {
      return getOrCreateSession(deviceId).importCookies(cookies);
    },

    async openStream(deviceId: DeviceId, sink: OspStreamSink, options?: OspCallOptions): Promise<OspStreamSession> {
      if (options?.signal?.aborted) {
        sink.close(1001, "aborted");
        throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream startup aborted" });
      }
      if (!recordsById.has(deviceId)) {
        throw new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: `Unknown Chrome instance: ${deviceId}` });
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
      if (!recordsById.has(deviceId) || sessions.get(deviceId) !== session) {
        unsubscribe();
        throw new OspPluginError({ status: 404, errorCode: "DEVICE_NOT_FOUND", message: `Chrome instance stopped: ${deviceId}` });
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
          if (message.type === "set_stream_mode") {
            if (typeof message.hasMediaViewers === "boolean" && typeof message.hasControlViewers === "boolean") {
              session.setStreamDemand({
                hasMediaViewers: message.hasMediaViewers,
                hasControlViewers: message.hasControlViewers,
              });
              return;
            }
            if (message.mode === "media" || message.mode === "control") {
              session.setStreamMode(message.mode);
              return;
            }
          }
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
      await store.flush().catch(() => {});
    },

    async resolveLiveView(deviceId: DeviceId, options?: OspResolveLiveViewOptions): Promise<OspLiveViewEndpoint | null> {
      if (!recordsById.has(deviceId)) return null;
      const existing = sessions.get(deviceId);
      const effectiveBackend = existing?.streamBackend ?? defaultBackend;
      if (effectiveBackend !== "selkies") return null;
      if (!options?.ensureStarted) {
        if (!existing || existing.streamBackend !== "selkies" || existing.selkiesPort <= 0) {
          const runtime = getSelkiesRuntimeStatus(ctx.dataDir);
          return {
            state: "unavailable",
            ...(runtime.error ? { error: runtime.error } : {}),
          };
        }
        return {
          state: "ready",
          upstreamOrigin: `http://127.0.0.1:${existing.selkiesPort}`,
          basePath: existing.selkiesBasePath,
          injectHeadHtml: buildSelkiesBridgeHeadScript(existing.width, existing.height),
        };
      }
      const session = getOrCreateSession(deviceId);
      try {
        await session.ensureStarted(60_000);
      } catch (err) {
        if (err instanceof OspPluginError && err.status === 404) return null;
        throw err;
      }
      if (!recordsById.has(deviceId) || sessions.get(deviceId) !== session) return null;
      if (session.streamBackend !== "selkies" || session.selkiesPort <= 0) return null;
      return {
        state: "ready",
        upstreamOrigin: `http://127.0.0.1:${session.selkiesPort}`,
        basePath: session.selkiesBasePath,
        injectHeadHtml: buildSelkiesBridgeHeadScript(session.width, session.height),
      };
    },

    getDebugEndpoint(deviceId: string): ChromeDebugEndpoint | null {
      const session = sessions.get(deviceId);
      if (!session || session.cdpPort <= 0) return null;
      return {
        cdpPort: session.cdpPort,
        activeTargetId: session.activeTargetId,
        isScreencasting: session.isScreencasting,
        downloadDir: session.downloadDir,
        downloads: session.getDownloads(),
      };
    },
  };
};

export default createPlugin;
