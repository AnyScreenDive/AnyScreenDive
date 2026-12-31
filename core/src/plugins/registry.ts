import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LRUCache } from "lru-cache";
import {
  CORE_ERROR_CODES,
  OSP_FEATURES,
  OSP_TIMEOUTS_MS,
  PluginFileManifestSchema,
  PluginRegisterRequestSchema,
  type CreateInProcessPlugin,
  type DeviceDTO,
  type DeviceId,
  type HostResumeEvent,
  type InstanceConfig,
  type LoadedPluginStatus,
  type LoadedPluginSummary,
  type OspDevicePlugin,
  type OspImportProfilesResponse,
  type OspListProfilesResponse,
  type OspManifest,
  type OspProfileImportInput,
  type OspSkillInline,
  type OspUpdateProfileRequest,
  type OspUpdateProfileResponse,
  type PluginFileManifest,
  type PluginId,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import {
  isDisallowedImportDir,
  isLinkLocalOrMetadataIp,
  isLoopbackHostname,
  readJsonFile,
  type CoreLogger,
} from "../shared/utils.ts";
import { HttpOspPluginAdapter } from "./http-provider-adapter.ts";
import { withDriverResilience, type ResilientDeviceDriverPort } from "./resilience.ts";
import { resolveContainedPluginPath, SpawnSupervisor, verifyTrustedPluginPath } from "./spawn-supervisor.ts";
import {
  OspHttpError,
  PLUGIN_ID_CONFLICT_ERROR_CODE,
  PluginsConfigFileSchema,
  type DeviceDriverPort,
  type LoopbackDebugEndpoint,
  type PluginLifecycleHooks,
  type PluginSkillDocument,
} from "./types.ts";

interface RegisteredPluginEntry {
  readonly pluginId: PluginId;
  readonly driver: ResilientDeviceDriverPort;
  manifest: OspManifest;
  readonly skillsDir?: string;
  readonly inlineSkills?: readonly OspSkillInline[];
  readonly supervisor?: SpawnSupervisor;
  readonly rawAdapter?: HttpOspPluginAdapter;
  readonly isDynamic: boolean;
  readonly dynamicBaseUrl?: string;
  status: LoadedPluginStatus;
  lastError?: string;
  ttlTimer?: ReturnType<typeof setTimeout>;
  eventsAbort?: AbortController;
  resumeListeners: Set<(ev: HostResumeEvent) => Promise<void> | void>;
}

/** Safe narrowed registry surface passed to server `registerRoutes(app, ctx)` hooks. */
export interface PluginExtensionRegistry {
  listPluginSummaries(): LoadedPluginSummary[];
  getPlugin(pluginId: string): ResilientDeviceDriverPort | null;
  hasFeature(pluginId: string, feature: string): boolean;
  getInstanceSchema(pluginId: string): Promise<InstanceConfig | null>;
  listPluginProfiles(pluginId: string): Promise<OspListProfilesResponse>;
  importPluginProfiles(pluginId: string, profiles: readonly OspProfileImportInput[]): Promise<OspImportProfilesResponse>;
  updatePluginProfile(pluginId: string, profileId: string, patch: OspUpdateProfileRequest): Promise<OspUpdateProfileResponse>;
  deletePluginProfile(pluginId: string, profileId: string): Promise<void>;
  refreshDevices(pluginId: string): Promise<DeviceDTO[]>;
  listAllDevices(): Promise<DeviceDTO[]>;
  getPluginSkills(pluginId: string): Promise<PluginSkillDocument[]>;
  mountInProcessPlugin(plugin: OspDevicePlugin, opts?: { skillsDir?: string }): Promise<void>;
}

export interface PluginRegistryOptions {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly builtInPluginsDir?: string;
  readonly logger: CoreLogger;
  readonly getAllowedRemoteHosts: () => readonly string[];
  readonly getCorePort?: () => number;
  readonly hasActiveDevice?: (pluginId: PluginId, deviceId: DeviceId) => boolean;
  readonly hooks?: PluginLifecycleHooks;
}

function adaptInProcessPlugin(plugin: OspDevicePlugin): DeviceDriverPort {
  const withDebug = plugin as OspDevicePlugin & {
    getDebugEndpoint?: (deviceId: string) => LoopbackDebugEndpoint | null;
  };
  return {
    pluginId: plugin.manifest.pluginId,
    providerKind: "in-process",
    isLoopback: true,
    getManifest: () => Promise.resolve(plugin.manifest),
    listDevices: (opts) => plugin.listDevices(opts),
    lease: (id, req, opts) => plugin.lease(id, req, opts),
    releaseLease: (id, opts) => plugin.releaseLease(id, opts),
    screenshot: (id, opts) => plugin.screenshot(id, opts),
    createDevice: plugin.createDevice ? (cfg, opts) => plugin.createDevice!(cfg, opts) : undefined,
    deleteDevice: plugin.deleteDevice ? (id, opts) => plugin.deleteDevice!(id, opts) : undefined,
    listProfiles: plugin.listProfiles ? (opts) => plugin.listProfiles!(opts) : undefined,
    importProfiles: plugin.importProfiles ? (profs, opts) => plugin.importProfiles!(profs, opts) : undefined,
    updateProfile: plugin.updateProfile ? (pid, patch, opts) => plugin.updateProfile!(pid, patch, opts) : undefined,
    deleteProfile: plugin.deleteProfile ? (pid, opts) => plugin.deleteProfile!(pid, opts) : undefined,
    sendInput: (id, evs, gen, opts) => plugin.sendInput(id, evs, gen, opts),
    listTools: (id, opts) => plugin.listTools(id, opts),
    callTool: (id, tk, tool, req, opts) => plugin.callTool(id, tk, tool, req, opts),
    openStream: (id, sink, opts) => plugin.openStream(id, sink, opts),
    resolveLiveView: plugin.resolveLiveView ? (id, opts) => plugin.resolveLiveView!(id, opts) : undefined,
    getLoopbackDebugEndpoint:
      typeof withDebug.getDebugEndpoint === "function" ? (id) => withDebug.getDebugEndpoint!(id) : undefined,
    notifyHostResume: plugin.onHostResume ? async (ev) => { await plugin.onHostResume!(ev); } : undefined,
    stop: () => plugin.stop(),
  };
}

/**
 * Central L3 registry for `in-process`, `spawn-provider`, `http-provider`, and
 * runtime-registered OSP v1 device plugins.
 */
export class PluginRegistry {
  private readonly opts: PluginRegistryOptions;
  private readonly entries = new Map<PluginId, RegisteredPluginEntry>();
  private readonly skillsCache = new LRUCache<string, PluginSkillDocument[]>({ max: 64 });

  constructor(opts: PluginRegistryOptions) {
    this.opts = opts;
  }

  asExtensionRegistry(): PluginExtensionRegistry {
    return {
      listPluginSummaries: () => this.listPluginSummaries(),
      getPlugin: (pluginId) => this.getPlugin(pluginId),
      hasFeature: (pluginId, feature) => this.hasFeature(pluginId, feature),
      getInstanceSchema: (pluginId) => this.getInstanceSchema(pluginId),
      listPluginProfiles: (pluginId) => this.listPluginProfiles(pluginId),
      importPluginProfiles: (pluginId, profiles) => this.importPluginProfiles(pluginId, profiles),
      updatePluginProfile: (pluginId, profileId, patch) => this.updatePluginProfile(pluginId, profileId, patch),
      deletePluginProfile: (pluginId, profileId) => this.deletePluginProfile(pluginId, profileId),
      refreshDevices: (pluginId) => this.refreshDevices(pluginId),
      listAllDevices: () => this.listAllDevices(),
      getPluginSkills: (pluginId) => this.getPluginSkills(pluginId),
      mountInProcessPlugin: (plugin, opts) => this.mountInProcessPlugin(plugin, opts),
    };
  }

  getPlugin(pluginId: string): ResilientDeviceDriverPort | null {
    return this.entries.get(pluginId as PluginId)?.driver ?? null;
  }

  hasFeature(pluginId: string, feature: string): boolean {
    const entry = this.entries.get(pluginId as PluginId);
    return entry ? entry.manifest.features.includes(feature) : false;
  }

  canServeLiveView(pluginId: string): boolean {
    const entry = this.entries.get(pluginId as PluginId);
    return Boolean(
      entry &&
        !entry.isDynamic &&
        entry.driver.isLoopback &&
        entry.manifest.features.includes(OSP_FEATURES.LIVE_VIEW),
    );
  }

  async getInstanceSchema(pluginId: string): Promise<InstanceConfig | null> {
    const entry = this.entries.get(pluginId as PluginId);
    if (!entry) return null;
    const adapter = entry.supervisor?.getAdapter() ?? entry.rawAdapter;
    if (adapter) {
      return adapter.getInstanceSchema({ signal: AbortSignal.timeout(OSP_TIMEOUTS_MS.MANIFEST) });
    }
    return entry.manifest.instanceConfigSchema ?? null;
  }

  private requireProfilesEntry(pluginId: string): RegisteredPluginEntry {
    const entry = this.entries.get(pluginId as PluginId);
    if (!entry) {
      throw new OspHttpError({
        status: 404,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        message: `Plugin '${pluginId}' is not registered`,
      });
    }
    if (!entry.manifest.features.includes(OSP_FEATURES.INSTANCE_PROFILES) || !entry.driver.listProfiles) {
      throw new OspHttpError({
        status: 404,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        message: `Plugin '${pluginId}' does not support instance profiles`,
      });
    }
    return entry;
  }

  async listPluginProfiles(pluginId: string): Promise<OspListProfilesResponse> {
    return this.requireProfilesEntry(pluginId).driver.listProfiles!();
  }

  async importPluginProfiles(
    pluginId: string,
    profiles: readonly OspProfileImportInput[],
  ): Promise<OspImportProfilesResponse> {
    const entry = this.requireProfilesEntry(pluginId);
    if (!entry.driver.importProfiles) {
      throw new OspHttpError({
        status: 404,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        message: `Plugin '${pluginId}' does not support importing profiles`,
      });
    }
    return entry.driver.importProfiles(profiles);
  }

  async updatePluginProfile(
    pluginId: string,
    profileId: string,
    patch: OspUpdateProfileRequest,
  ): Promise<OspUpdateProfileResponse> {
    const entry = this.requireProfilesEntry(pluginId);
    if (!entry.driver.updateProfile) {
      throw new OspHttpError({
        status: 404,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        message: `Plugin '${pluginId}' does not support updating profiles`,
      });
    }
    return entry.driver.updateProfile(profileId, patch);
  }

  async deletePluginProfile(pluginId: string, profileId: string): Promise<void> {
    const entry = this.requireProfilesEntry(pluginId);
    if (!entry.driver.deleteProfile) {
      throw new OspHttpError({
        status: 404,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        message: `Plugin '${pluginId}' does not support deleting profiles`,
      });
    }
    await entry.driver.deleteProfile(profileId);
  }

  async refreshDevices(pluginId: string): Promise<DeviceDTO[]> {
    const entry = this.entries.get(pluginId as PluginId);
    if (!entry) return [];
    entry.driver.invalidateToolsCache();
    try {
      return await entry.driver.listDevices();
    } catch {
      return [...entry.driver.getDiscoveryState().devices];
    }
  }

  getActiveLeaseCount(): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      total += entry.driver.getActiveLeaseCount();
    }
    return total;
  }

  listPluginSummaries(): LoadedPluginSummary[] {
    const out: LoadedPluginSummary[] = [];
    for (const entry of this.entries.values()) {
      const supState = entry.supervisor?.getStatus();
      const status = supState?.status ?? entry.status;
      const lastError = supState?.lastError ?? entry.lastError;
      const skillsCount = entry.manifest.skills?.length ?? this.skillsCache.get(entry.pluginId)?.length ?? 0;
      out.push({
        pluginId: entry.pluginId,
        name: entry.manifest.name,
        version: entry.manifest.version,
        providerKind: entry.driver.providerKind,
        status,
        features: [...entry.manifest.features],
        deviceCount: entry.driver.getDiscoveryState().devices.length,
        skillsCount,
        instanceConfigSchema: entry.manifest.instanceConfigSchema,
        ...(lastError ? { lastError } : {}),
      });
    }
    return out;
  }

  async loadConfiguredPlugins(): Promise<void> {
    const candidateDirs = new Set<string>();
    const builtInDir = this.opts.builtInPluginsDir ?? path.join(this.opts.repoRoot, "plugins");
    for (const child of await readdir(builtInDir, { withFileTypes: true }).catch(() => [])) {
      if (child.isDirectory()) candidateDirs.add(path.join(builtInDir, child.name));
    }
    for (const extraDir of this.opts.paths.identity.extraPluginDirs) {
      candidateDirs.add(extraDir);
    }

    const cfgRaw = await readJsonFile(this.opts.paths.pluginsConfigFile);
    const cfg = cfgRaw ? PluginsConfigFileSchema.safeParse(cfgRaw) : null;
    if (cfg?.success) {
      for (const item of cfg.data.plugins) {
        if ("dir" in item) {
          candidateDirs.add(item.dir);
        } else {
          await this.loadFromManifest(item, this.opts.paths.configRoot, this.opts.paths.pluginsConfigFile).catch(
            (err) => this.opts.logger.error(`Failed loading configured plugin '${item.id}': ${err instanceof Error ? err.message : String(err)}`),
          );
        }
      }
    }

    for (const dir of candidateDirs) {
      const manifestFile = path.join(dir, "anyscreendive-plugin.json");
      const raw = await readJsonFile(manifestFile);
      if (!raw) continue;
      const parsed = PluginFileManifestSchema.safeParse(raw);
      if (!parsed.success) {
        this.opts.logger.warn(`Skipping invalid plugin manifest at ${manifestFile}: ${parsed.error.message}`);
        continue;
      }
      await this.loadFromManifest(parsed.data, dir, manifestFile).catch((err) => {
        this.opts.logger.error(
          `Failed loading plugin '${parsed.data.id}' from ${dir}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  async loadFromManifest(
    fileManifest: PluginFileManifest,
    pluginDir: string,
    manifestFile: string,
  ): Promise<void> {
    if (this.entries.has(fileManifest.id)) {
      await this.unregisterPlugin(fileManifest.id);
    }
    const resumeListeners = new Set<(ev: HostResumeEvent) => Promise<void> | void>();
    let baseDriver: DeviceDriverPort;
    let supervisor: SpawnSupervisor | undefined;
    let rawAdapter: HttpOspPluginAdapter | undefined;
    let rawInProcessPlugin: OspDevicePlugin | undefined;

    if (fileManifest.mode === "in-process") {
      await verifyTrustedPluginPath(pluginDir, manifestFile);
      const entryPath = await resolveContainedPluginPath(pluginDir, fileManifest.entry);
      const mod = (await import(pathToFileURL(entryPath).href)) as { default?: CreateInProcessPlugin };
      if (typeof mod.default !== "function") {
        throw new Error(`in-process plugin '${fileManifest.id}' missing default createPlugin export`);
      }
      rawInProcessPlugin = await mod.default({
        dataDir: this.opts.paths.pluginDataDir(fileManifest.id),
        configDir: this.opts.paths.configRoot,
        logger: this.opts.logger,
        onHostResume: (listener) => {
          resumeListeners.add(listener);
          return () => resumeListeners.delete(listener);
        },
        notifyDevicesChanged: () => {
          void this.refreshDevices(fileManifest.id);
        },
      });
      baseDriver = adaptInProcessPlugin(rawInProcessPlugin);
    } else if (fileManifest.mode === "spawn-provider") {
      supervisor = new SpawnSupervisor({
        manifest: fileManifest,
        pluginDir,
        manifestFile,
        logFile: this.opts.paths.pluginLogFile(fileManifest.id),
        dataDir: this.opts.paths.pluginDataDir(fileManifest.id),
        configDir: this.opts.paths.configRoot,
        logger: this.opts.logger,
        hooks: {
          ...this.opts.hooks,
          onReadyAfterRestart: (pluginId) => {
            const existing = this.entries.get(pluginId);
            if (existing) {
              existing.driver.invalidateToolsCache();
              this.restartDeviceEventsSubscription(existing);
            }
            this.opts.hooks?.onReadyAfterRestart?.(pluginId);
          },
        },
      });
      await supervisor.start();
      baseDriver = supervisor;
    } else {
      const token = fileManifest.tokenEnv ? process.env[fileManifest.tokenEnv] : undefined;
      rawAdapter = new HttpOspPluginAdapter({
        pluginId: fileManifest.id,
        providerKind: "http-provider",
        baseUrl: fileManifest.baseUrl,
        token,
        logger: this.opts.logger,
      });
      baseDriver = rawAdapter;
    }

    const skillsDir = fileManifest.skillsDir
      ? await resolveContainedPluginPath(pluginDir, fileManifest.skillsDir)
      : undefined;
    await this.mountDriver(baseDriver, {
      skillsDir,
      supervisor,
      rawAdapter,
      isDynamic: false,
      resumeListeners,
    });
  }

  async mountInProcessPlugin(
    plugin: OspDevicePlugin,
    opts?: { skillsDir?: string },
  ): Promise<void> {
    await this.mountInProcessDriver(adaptInProcessPlugin(plugin), opts?.skillsDir);
  }

  async mountInProcessDriver(driver: DeviceDriverPort, skillsDir?: string): Promise<void> {
    if (this.entries.has(driver.pluginId)) {
      await this.unregisterPlugin(driver.pluginId);
    }
    await this.mountDriver(driver, { skillsDir, isDynamic: false, resumeListeners: new Set() });
  }

  private restartDeviceEventsSubscription(entry: RegisteredPluginEntry): void {
    entry.eventsAbort?.abort();
    entry.eventsAbort = undefined;
    if (!entry.manifest.features.includes(OSP_FEATURES.DEVICE_EVENTS)) return;
    const adapter = entry.supervisor?.getAdapter() ?? entry.rawAdapter;
    if (!adapter) return;
    const ac = new AbortController();
    entry.eventsAbort = ac;
    adapter.subscribeDeviceEvents(() => {
      void this.refreshDevices(entry.pluginId);
    }, ac.signal);
  }

  private async mountDriver(
    baseDriver: DeviceDriverPort,
    meta: {
      skillsDir?: string;
      inlineSkills?: readonly OspSkillInline[];
      supervisor?: SpawnSupervisor;
      rawAdapter?: HttpOspPluginAdapter;
      isDynamic: boolean;
      dynamicBaseUrl?: string;
      resumeListeners: Set<(ev: HostResumeEvent) => Promise<void> | void>;
      ttlSeconds?: number;
    },
  ): Promise<RegisteredPluginEntry> {
    const manifestSignal = AbortSignal.timeout(OSP_TIMEOUTS_MS.MANIFEST);
    const manifest = await new Promise<OspManifest>((resolve, reject) => {
      const onAbort = () =>
        reject(new OspHttpError({
          status: 504,
          errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
          message: `manifest(${baseDriver.pluginId}) timed out after ${OSP_TIMEOUTS_MS.MANIFEST}ms`,
          outcomeUnknown: true,
        }));
      manifestSignal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => baseDriver.getManifest({ signal: manifestSignal }))
        .then(
          (val) => {
            manifestSignal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            manifestSignal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
    });
    const allowLiveView =
      !meta.isDynamic && baseDriver.isLoopback && manifest.features.includes(OSP_FEATURES.LIVE_VIEW);
    const resilient = withDriverResilience(baseDriver, {
      listDevicesTimeoutMs: manifest.listDevicesTimeoutMs,
      createDeviceTimeoutMs: manifest.createDeviceTimeoutMs,
      openStreamTimeoutMs: manifest.openStreamTimeoutMs,
      allowLiveView,
      hasActiveDevice: (deviceId) => this.opts.hasActiveDevice?.(baseDriver.pluginId, deviceId) ?? false,
      onEvictDevice: (deviceId) => this.opts.hooks?.onDeviceEvicted?.(baseDriver.pluginId, deviceId),
      onDevicesUpdated: (devices, stale) =>
        this.opts.hooks?.onDevicesUpdated?.(baseDriver.pluginId, [...devices], stale),
    });
    // Never read a remote plugin's manifest.skillsDir as a local Core filesystem path.
    const rawSkillsDir = meta.skillsDir ?? (baseDriver.isLoopback ? manifest.skillsDir : undefined);
    const resolvedSkillsDir = rawSkillsDir ? await this.validateSkillsDir(rawSkillsDir, meta.isDynamic) : undefined;
    const entry: RegisteredPluginEntry = {
      pluginId: baseDriver.pluginId,
      driver: resilient,
      manifest,
      skillsDir: resolvedSkillsDir,
      inlineSkills: meta.inlineSkills,
      supervisor: meta.supervisor,
      rawAdapter: meta.rawAdapter,
      isDynamic: meta.isDynamic,
      dynamicBaseUrl: meta.dynamicBaseUrl,
      status: "healthy",
      resumeListeners: meta.resumeListeners,
    };
    if (meta.ttlSeconds) {
      entry.ttlTimer = this.scheduleTtlExpiry(baseDriver.pluginId, meta.ttlSeconds);
    }
    this.entries.set(baseDriver.pluginId, entry);
    this.skillsCache.delete(baseDriver.pluginId);
    await this.getPluginSkills(baseDriver.pluginId).catch(() => {});
    this.restartDeviceEventsSubscription(entry);
    resilient.startDiscoveryPolling();
    this.opts.hooks?.onPluginStatusChanged?.(baseDriver.pluginId, "healthy");
    return entry;
  }

  private scheduleTtlExpiry(pluginId: PluginId, ttlSeconds: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.opts.logger.info(`Dynamic plugin '${pluginId}' lease expired after ${ttlSeconds}s`);
      void this.unregisterPlugin(pluginId);
    }, ttlSeconds * 1000);
    timer.unref?.();
    return timer;
  }

  async registerDynamicPlugin(rawBody: unknown): Promise<LoadedPluginSummary> {
    const parsed = PluginRegisterRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      const hasForbidden = parsed.error.issues.some((i) => i.path[0] === "mode" || i.path[0] === "command");
      const hasVersion = parsed.error.issues.some((i) => i.path[0] === "ospVersion");
      throw new OspHttpError({
        status: 400,
        errorCode: hasForbidden
          ? CORE_ERROR_CODES.FORBIDDEN_PLUGIN_FIELD
          : hasVersion
            ? CORE_ERROR_CODES.UNSUPPORTED_OSP_VERSION
            : CORE_ERROR_CODES.BAD_REQUEST,
        message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
    }
    const req = parsed.data;
    const normalizedBaseUrl = req.baseUrl.replace(/\/+$/, "");
    const parsedBaseUrl = new URL(normalizedBaseUrl);
    if (parsedBaseUrl.protocol !== "http:" && parsedBaseUrl.protocol !== "https:") {
      throw new OspHttpError({
        status: 400,
        errorCode: CORE_ERROR_CODES.BAD_REQUEST,
        message: `Unsupported plugin baseUrl protocol '${parsedBaseUrl.protocol}'; expected http: or https:`,
      });
    }
    const hostname = parsedBaseUrl.hostname.toLowerCase();
    if (isLinkLocalOrMetadataIp(hostname)) {
      throw new OspHttpError({
        status: 403,
        errorCode: CORE_ERROR_CODES.REMOTE_PLUGIN_HOST_NOT_ALLOWED,
        message: `Refusing link-local/metadata plugin host '${hostname}'`,
      });
    }
    const corePort = this.opts.getCorePort?.() ?? 0;
    const targetPort = parsedBaseUrl.port
      ? Number.parseInt(parsedBaseUrl.port, 10)
      : parsedBaseUrl.protocol === "https:"
        ? 443
        : 80;
    if (corePort > 0 && isLoopbackHostname(hostname) && targetPort === corePort) {
      throw new OspHttpError({
        status: 400,
        errorCode: CORE_ERROR_CODES.BAD_REQUEST,
        message: "Dynamic plugin baseUrl must not target Core's own listening port",
      });
    }
    const allowedHosts = new Set(this.opts.getAllowedRemoteHosts().map((h) => h.trim().toLowerCase()));
    if (!isLoopbackHostname(hostname) && !allowedHosts.has(hostname)) {
      throw new OspHttpError({
        status: 403,
        errorCode: CORE_ERROR_CODES.REMOTE_PLUGIN_HOST_NOT_ALLOWED,
        message: `Remote plugin host '${hostname}' is not in allowedRemotePluginHosts`,
      });
    }

    const existing = this.entries.get(req.id);
    if (existing) {
      if (!existing.isDynamic || existing.dynamicBaseUrl !== normalizedBaseUrl) {
        throw new OspHttpError({
          status: 409,
          errorCode: PLUGIN_ID_CONFLICT_ERROR_CODE,
          message: `Plugin ID '${req.id}' conflicts with an existing registered plugin`,
        });
      }
      if (existing.ttlTimer) clearTimeout(existing.ttlTimer);
      existing.ttlTimer = this.scheduleTtlExpiry(req.id, req.ttlSeconds);
      const latest = await existing.driver.getManifest().catch(() => null);
      if (latest && latest.version !== existing.manifest.version) {
        existing.manifest = latest;
        this.skillsCache.delete(req.id);
        existing.driver.invalidateToolsCache();
        await this.getPluginSkills(req.id).catch(() => {});
        this.restartDeviceEventsSubscription(existing);
      }
      return this.listPluginSummaries().find((p) => p.pluginId === req.id)!;
    }

    const adapter = new HttpOspPluginAdapter({
      pluginId: req.id,
      providerKind: "http-provider",
      baseUrl: normalizedBaseUrl,
      token: req.token,
      logger: this.opts.logger,
    });
    const validatedDynamicSkillsDir =
      adapter.isLoopback && req.skillsDir ? await this.validateSkillsDir(req.skillsDir, true) : undefined;
    await this.mountDriver(adapter, {
      skillsDir: validatedDynamicSkillsDir,
      inlineSkills: req.skills,
      rawAdapter: adapter,
      isDynamic: true,
      dynamicBaseUrl: normalizedBaseUrl,
      resumeListeners: new Set(),
      ttlSeconds: req.ttlSeconds,
    });
    return this.listPluginSummaries().find((p) => p.pluginId === req.id)!;
  }

  async unregisterPlugin(pluginId: string): Promise<boolean> {
    const entry = this.entries.get(pluginId as PluginId);
    if (!entry) return false;
    this.entries.delete(pluginId as PluginId);
    this.skillsCache.delete(pluginId);
    if (entry.ttlTimer) clearTimeout(entry.ttlTimer);
    entry.eventsAbort?.abort();
    entry.eventsAbort = undefined;
    this.opts.hooks?.onPluginUnregistered?.(entry.pluginId);
    await Promise.race([
      entry.driver.stop(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3_000);
        t.unref?.();
      }),
    ]);
    this.opts.hooks?.onPluginStatusChanged?.(entry.pluginId, "stopped");
    return true;
  }

  /** Polls all plugins in parallel; healthy plugins return even if one hangs. */
  async listAllDevices(): Promise<DeviceDTO[]> {
    const entries = [...this.entries.values()];
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        try {
          const devices = await entry.driver.listDevices();
          return devices.map((d) => ({ ...d, pluginId: entry.pluginId }));
        } catch {
          return entry.driver.getDiscoveryState().devices.map((d) => ({
            ...d,
            pluginId: entry.pluginId,
            stale: true,
          }));
        }
      }),
    );
    const out: DeviceDTO[] = [];
    for (const res of results) {
      if (res.status === "fulfilled") out.push(...res.value);
    }
    return out;
  }

  /** Loads plugin skills strictly scoped to `pluginId` (never merged globally). */
  async getPluginSkills(pluginId: string): Promise<PluginSkillDocument[]> {
    const cached = this.skillsCache.get(pluginId);
    if (cached) return cached;
    const entry = this.entries.get(pluginId as PluginId);
    if (!entry) return [];

    const docs: PluginSkillDocument[] = [];
    for (const s of [...(entry.manifest.skills ?? []), ...(entry.inlineSkills ?? [])]) {
      docs.push({ name: s.name, markdown: s.markdown });
    }
    if (entry.skillsDir) {
      const subdirs = await readdir(entry.skillsDir, { withFileTypes: true }).catch(() => []);
      for (const dirent of subdirs) {
        if (!dirent.isDirectory()) continue;
        const skillPath = path.join(entry.skillsDir, dirent.name, "SKILL.md");
        const markdown = await readFile(skillPath, "utf8").catch(() => null);
        if (markdown) docs.push({ name: dirent.name, markdown, sourcePath: skillPath });
      }
    }
    this.skillsCache.set(pluginId, docs);
    return docs;
  }

  private async validateSkillsDir(dirPath: string, strict: boolean): Promise<string | undefined> {
    const info = await stat(dirPath).catch(() => null);
    if (!info || !info.isDirectory()) {
      if (strict) {
        throw new OspHttpError({
          status: 400,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          message: `Plugin skillsDir does not exist or is not a directory: ${dirPath}`,
        });
      }
      return undefined;
    }
    const canonical = await realpath(dirPath).catch(() => null);
    if (!canonical || isDisallowedImportDir(canonical)) {
      if (strict) {
        throw new OspHttpError({
          status: 400,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          message: `Refusing system or root plugin skillsDir: ${canonical ?? dirPath}`,
        });
      }
      this.opts.logger.warn(`Ignoring disallowed plugin skillsDir: ${canonical ?? dirPath}`);
      return undefined;
    }
    if (process.platform !== "win32" && (info.mode & 0o002) !== 0) {
      if (strict) {
        throw new OspHttpError({
          status: 400,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          message: `Refusing world-writable plugin skillsDir: ${canonical}`,
        });
      }
      this.opts.logger.warn(`Ignoring world-writable plugin skillsDir: ${canonical}`);
      return undefined;
    }
    return canonical;
  }

  async notifyHostResume(ev: HostResumeEvent): Promise<PluginId[]> {
    const handledPluginIds: PluginId[] = [];
    const tasks: Promise<unknown>[] = [];
    for (const entry of this.entries.values()) {
      if (ev.reason === "wake") {
        entry.driver.notifyHostWake();
      }
      const handlesSelf =
        entry.resumeListeners.size > 0 ||
        (entry.driver.providerKind === "in-process" && Boolean(entry.driver.notifyHostResume));
      if (handlesSelf) handledPluginIds.push(entry.pluginId);
      // Always notify registered listeners; plugins filter local vs remote targets themselves.
      for (const listener of entry.resumeListeners) {
        tasks.push(Promise.resolve(listener(ev)).catch(() => {}));
      }
      if (entry.driver.notifyHostResume) {
        tasks.push(entry.driver.notifyHostResume(ev).catch(() => {}));
      }
    }
    await Promise.allSettled(tasks);
    return handledPluginIds;
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.entries.keys()].map((id) => this.unregisterPlugin(id)));
  }
}
