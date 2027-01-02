import {
  CORE_ERROR_CODES,
  OSP_TIMEOUTS_MS,
  computeInputTimeoutMs,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type HostResumeEvent,
  type OspCallOptions,
  type OspImportProfilesResponse,
  type OspListProfilesResponse,
  type OspManifest,
  type OspProfileImportInput,
  type OspUpdateProfileRequest,
  type OspUpdateProfileResponse,
  type OspStreamSession,
  type OspStreamSink,
  type ScreenshotOptions,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import { sanitizeDeviceLiveView } from "./http-provider-adapter.ts";
import { PluginTimeoutError, type DeviceDriverPort } from "./types.ts";

// Pure discriminated-union discovery state reducer

export type DiscoveryState =
  | {
      readonly status: "healthy";
      readonly devices: readonly DeviceDTO[];
      readonly missingPollCounts: Readonly<Record<string, number>>;
      readonly consecutiveFailures: 0;
      readonly backoffMs: 0;
      readonly nextAllowedPollAtMs: 0;
    }
  | {
      readonly status: "stale";
      readonly devices: readonly DeviceDTO[];
      readonly missingPollCounts: Readonly<Record<string, number>>;
      readonly consecutiveFailures: 1 | 2 | 3;
      readonly backoffMs: number;
      readonly nextAllowedPollAtMs: number;
      readonly lastError: string;
    }
  | {
      readonly status: "backing_off";
      readonly devices: readonly DeviceDTO[];
      readonly missingPollCounts: Readonly<Record<string, number>>;
      readonly consecutiveFailures: number;
      readonly backoffMs: number;
      readonly nextAllowedPollAtMs: number;
      readonly lastError: string;
    };

export type DiscoveryEvent =
  | {
      readonly type: "poll_succeeded";
      readonly devices: readonly DeviceDTO[];
      readonly nowMs: number;
      readonly activeDeviceIds?: ReadonlySet<string>;
    }
  | {
      readonly type: "poll_failed";
      readonly error: string;
      readonly nowMs: number;
      readonly activeDeviceIds?: ReadonlySet<string>;
    }
  | { readonly type: "host_wake" };

export type DiscoveryEffect =
  | { readonly type: "evict_device"; readonly deviceId: DeviceId }
  | { readonly type: "emit_devices"; readonly devices: readonly DeviceDTO[]; readonly stale: boolean }
  | { readonly type: "poll_now" };

function deviceSnapshotKey(d: DeviceDTO): string {
  return JSON.stringify({
    id: d.id,
    pluginId: d.pluginId,
    name: d.name,
    platform: d.platform,
    state: d.state,
    statusMessage: d.statusMessage,
    progress: d.progress,
    skills: d.skills,
    transportScope: d.transportScope,
    deletable: d.deletable,
    stale: d.stale ?? false,
    capabilities: d.capabilities,
    liveView: d.liveView,
    meta: d.meta,
  });
}

function areDeviceSnapshotsEqual(a: readonly DeviceDTO[], b: readonly DeviceDTO[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (deviceSnapshotKey(a[i]) !== deviceSnapshotKey(b[i])) return false;
  }
  return true;
}

export function createInitialDiscoveryState(): DiscoveryState {
  return {
    status: "healthy",
    devices: [],
    missingPollCounts: {},
    consecutiveFailures: 0,
    backoffMs: 0,
    nextAllowedPollAtMs: 0,
  };
}

export function computeDiscoveryBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  return Math.min(30_000, 2_000 * 2 ** (consecutiveFailures - 1));
}

export function reduceDiscoveryState(
  state: DiscoveryState,
  event: DiscoveryEvent,
): { readonly nextState: DiscoveryState; readonly effects: readonly DiscoveryEffect[] } {
  switch (event.type) {
    case "host_wake":
      return {
        nextState: {
          status: "healthy",
          devices: state.devices,
          missingPollCounts: state.missingPollCounts,
          consecutiveFailures: 0,
          backoffMs: 0,
          nextAllowedPollAtMs: 0,
        },
        effects: [{ type: "poll_now" }],
      };
    case "poll_succeeded": {
      const incomingIds = new Set(event.devices.map((d) => d.id));
      const prevById = new Map<string, DeviceDTO>(state.devices.map((d) => [d.id, d]));
      const candidateIds = new Set<string>([
        ...state.devices.map((d) => d.id),
        ...Object.keys(state.missingPollCounts),
      ]);
      const nextMissing: Record<string, number> = {};
      const effects: DiscoveryEffect[] = [];
      const preservedActive: DeviceDTO[] = [];

      for (const id of candidateIds) {
        if (incomingIds.has(id as DeviceId)) continue;
        const misses = (state.missingPollCounts[id] ?? 0) + 1;
        if (event.activeDeviceIds?.has(id)) {
          nextMissing[id] = Math.min(misses, 2);
          const existing = prevById.get(id);
          if (existing) preservedActive.push({ ...existing, stale: true });
          continue;
        }
        if (misses >= 2) {
          effects.push({ type: "evict_device", deviceId: id as DeviceId });
        } else {
          nextMissing[id] = misses;
        }
      }

      const normalized = [
        ...event.devices.map((d) => ({ ...d, stale: false })),
        ...preservedActive,
      ];
      if (!areDeviceSnapshotsEqual(state.devices, normalized) || state.status !== "healthy") {
        effects.push({ type: "emit_devices", devices: normalized, stale: false });
      }
      return {
        nextState: {
          status: "healthy",
          devices: normalized,
          missingPollCounts: nextMissing,
          consecutiveFailures: 0,
          backoffMs: 0,
          nextAllowedPollAtMs: 0,
        },
        effects,
      };
    }
    case "poll_failed": {
      const failures = state.consecutiveFailures + 1;
      const backoffMs = computeDiscoveryBackoffMs(failures);
      if (failures <= 3) {
        const staleDevices = state.devices.map((d) => ({ ...d, stale: true }));
        const effects: DiscoveryEffect[] = [];
        if (!areDeviceSnapshotsEqual(state.devices, staleDevices) || state.status !== "stale") {
          effects.push({ type: "emit_devices", devices: staleDevices, stale: true });
        }
        return {
          nextState: {
            status: "stale",
            devices: staleDevices,
            missingPollCounts: state.missingPollCounts,
            consecutiveFailures: failures as 1 | 2 | 3,
            backoffMs,
            nextAllowedPollAtMs: event.nowMs + backoffMs,
            lastError: event.error,
          },
          effects,
        };
      }
      // Once entering backing_off (>3 consecutive failures), evict idle stale entries while preserving active ones.
      const effects: DiscoveryEffect[] = [];
      const prevById = new Map<string, DeviceDTO>(state.devices.map((d) => [d.id, d]));
      const evictIds = new Set<string>([
        ...state.devices.map((d) => d.id),
        ...Object.keys(state.missingPollCounts),
      ]);
      const preservedActive: DeviceDTO[] = [];
      const nextMissing: Record<string, number> = {};
      for (const id of evictIds) {
        if (event.activeDeviceIds?.has(id)) {
          const existing = prevById.get(id);
          if (existing) preservedActive.push({ ...existing, stale: true });
          nextMissing[id] = state.missingPollCounts[id] ?? 1;
          continue;
        }
        effects.push({ type: "evict_device", deviceId: id as DeviceId });
      }
      if (!areDeviceSnapshotsEqual(state.devices, preservedActive) || state.status !== "backing_off") {
        effects.push({
          type: "emit_devices",
          devices: preservedActive,
          stale: preservedActive.length > 0,
        });
      }
      return {
        nextState: {
          status: "backing_off",
          devices: preservedActive,
          missingPollCounts: nextMissing,
          consecutiveFailures: failures,
          backoffMs,
          nextAllowedPollAtMs: event.nowMs + backoffMs,
          lastError: event.error,
        },
        effects,
      };
    }
  }
}

// Resilience decorator around DeviceDriverPort

export interface DriverResiliencePolicy {
  readonly manifestTimeoutMs?: number;
  readonly listDevicesTimeoutMs?: number;
  readonly createDeviceTimeoutMs?: number;
  readonly deleteDeviceTimeoutMs?: number;
  readonly leaseTimeoutMs?: number;
  readonly screenshotTimeoutMs?: number;
  readonly openStreamTimeoutMs?: number;
  readonly allowLiveView?: boolean;
  readonly defaultToolTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly toolsCacheTtlMs?: number;
  readonly hasActiveDevice?: (deviceId: DeviceId) => boolean;
  readonly onEvictDevice?: (deviceId: DeviceId) => void;
  readonly onDevicesUpdated?: (devices: readonly DeviceDTO[], stale: boolean) => void;
  readonly getToolTimeoutMs?: (deviceId: DeviceId, toolkitId: string, toolName: string) => number | undefined;
}

export interface ResilientDeviceDriverPort extends DeviceDriverPort {
  getDiscoveryState(): DiscoveryState;
  pollDevicesOnce(options?: OspCallOptions): Promise<DeviceDTO[]>;
  invalidateToolsCache(deviceId?: DeviceId): void;
  notifyHostWake(): void;
  startDiscoveryPolling(): void;
  stopDiscoveryPolling(): void;
  startLeaseAutoRenew(deviceId: DeviceId, meta?: Record<string, unknown>): () => void;
  ensureLease(deviceId: DeviceId, meta?: Record<string, unknown>): Promise<void>;
  releaseActiveLease(deviceId: DeviceId): Promise<void>;
  getActiveLeaseCount(): number;
}

function isTimeoutError(_err: unknown, signal: AbortSignal, outer?: AbortSignal): boolean {
  return !outer?.aborted && signal.aborted;
}

function totalInputTextLength(events: readonly DeviceInputEvent[]): number {
  let total = 0;
  for (const ev of events) {
    if (ev.type === "text" || ev.type === "clipboard") {
      total += ev.text.length;
    }
  }
  return total;
}

function raceCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function withDriverResilience(
  inner: DeviceDriverPort,
  policy: DriverResiliencePolicy = {},
): ResilientDeviceDriverPort {
  const manifestTimeoutMs = policy.manifestTimeoutMs ?? OSP_TIMEOUTS_MS.MANIFEST;
  const listTimeoutMs = Math.min(
    OSP_TIMEOUTS_MS.LIST_DEVICES_MAX,
    Math.max(1, Math.trunc(policy.listDevicesTimeoutMs ?? OSP_TIMEOUTS_MS.LIST_DEVICES)),
  );
  const createDeviceTimeoutMs = policy.createDeviceTimeoutMs ?? OSP_TIMEOUTS_MS.CREATE_DEVICE;
  const deleteDeviceTimeoutMs = policy.deleteDeviceTimeoutMs ?? OSP_TIMEOUTS_MS.DELETE_DEVICE;
  const leaseTimeoutMs = policy.leaseTimeoutMs ?? OSP_TIMEOUTS_MS.LEASE;
  const screenshotTimeoutMs = policy.screenshotTimeoutMs ?? OSP_TIMEOUTS_MS.SCREENSHOT;
  const openStreamTimeoutMs = Math.min(
    OSP_TIMEOUTS_MS.OPEN_STREAM_MAX,
    Math.max(1, Math.trunc(policy.openStreamTimeoutMs ?? OSP_TIMEOUTS_MS.OPEN_STREAM)),
  );
  const defaultToolTimeoutMs = policy.defaultToolTimeoutMs ?? OSP_TIMEOUTS_MS.TOOL_DEFAULT;
  const pollIntervalMs = policy.pollIntervalMs ?? 5_000;
  const toolsCacheTtlMs = policy.toolsCacheTtlMs ?? 30_000;

  let discoveryState = createInitialDiscoveryState();
  let inFlightList: Promise<DeviceDTO[]> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  const leaseTimers = new Map<string, ReturnType<typeof setInterval>>();
  const leaseRefCounts = new Map<string, number>();
  const inFlightLeases = new Map<string, Promise<void>>();
  const toolsCache = new Map<string, { value: ToolkitSpec[]; expiresAtMs: number }>();

  const clearDeviceLease = (deviceId: string): void => {
    const timer = leaseTimers.get(deviceId);
    if (timer) {
      clearInterval(timer);
      leaseTimers.delete(deviceId);
    }
    leaseRefCounts.delete(deviceId);
  };

  const collectActiveDeviceIds = (): ReadonlySet<string> => {
    const active = new Set<string>(leaseRefCounts.keys());
    if (policy.hasActiveDevice) {
      for (const dev of discoveryState.devices) {
        if (policy.hasActiveDevice(dev.id)) active.add(dev.id);
      }
      for (const id of Object.keys(discoveryState.missingPollCounts)) {
        if (policy.hasActiveDevice(id as DeviceId)) active.add(id);
      }
    }
    return active;
  };

  const applyEffects = (effects: readonly DiscoveryEffect[]): void => {
    for (const eff of effects) {
      if (eff.type === "evict_device") {
        toolsCache.delete(eff.deviceId);
        clearDeviceLease(eff.deviceId);
        policy.onEvictDevice?.(eff.deviceId);
      } else if (eff.type === "emit_devices") {
        policy.onDevicesUpdated?.(eff.devices, eff.stale);
      }
    }
  };

  // Controlled AbortController cleared on settle so post-open timeouts never kill live streams.
  const runTimed = async <T>(
    timeoutMs: number,
    outer: AbortSignal | undefined,
    timeoutCode: "PLUGIN_TIMEOUT" | "TOOL_TIMEOUT",
    label: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    const signal = controller.signal;
    const makeAbortError = () =>
      outer?.aborted
        ? (outer.reason ?? new DOMException("Aborted", "AbortError"))
        : new PluginTimeoutError(timeoutCode, `${label} timed out after ${timeoutMs}ms`);

    const onOuterAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(outer?.reason ?? new DOMException("Aborted", "AbortError"));
      }
    };
    if (outer) {
      if (outer.aborted) onOuterAbort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!controller.signal.aborted) {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new PluginTimeoutError(timeoutCode, `${label} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
    }

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(makeAbortError());
        return;
      }
      onAbort = () => reject(makeAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      const work = Promise.resolve().then(() => fn(signal));
      work.catch(() => {});
      return await Promise.race([work, abortPromise]);
    } catch (err) {
      if (err instanceof PluginTimeoutError) throw err;
      if (isTimeoutError(err, signal, outer)) {
        throw new PluginTimeoutError(timeoutCode, `${label} timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onOuterAbort);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };

  // Shared underlying poll never binds to an individual caller's AbortSignal.
  const listDevicesSingleflight = (options?: OspCallOptions): Promise<DeviceDTO[]> => {
    if (!inFlightList) {
      const promise = (async () => {
        try {
          const allowLiveView = policy.allowLiveView !== false && inner.isLoopback;
          const rawDevices = await runTimed(
            listTimeoutMs,
            undefined,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `listDevices(${inner.pluginId})`,
            (signal) => inner.listDevices({ signal }),
          );
          const devices = rawDevices.map((d) => sanitizeDeviceLiveView(d, inner.pluginId, allowLiveView));
          const { nextState, effects } = reduceDiscoveryState(discoveryState, {
            type: "poll_succeeded",
            devices,
            nowMs: Date.now(),
            activeDeviceIds: collectActiveDeviceIds(),
          });
          discoveryState = nextState;
          applyEffects(effects);
          return [...discoveryState.devices];
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const { nextState, effects } = reduceDiscoveryState(discoveryState, {
            type: "poll_failed",
            error: msg,
            nowMs: Date.now(),
            activeDeviceIds: collectActiveDeviceIds(),
          });
          discoveryState = nextState;
          applyEffects(effects);
          throw err;
        } finally {
          inFlightList = null;
        }
      })();
      inFlightList = promise;
    }
    return raceCallerAbort(inFlightList, options?.signal);
  };

  const port: ResilientDeviceDriverPort = {
    pluginId: inner.pluginId,
    providerKind: inner.providerKind,
    isLoopback: inner.isLoopback,

    getManifest(options?: OspCallOptions): Promise<OspManifest> {
      return runTimed(
        manifestTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `manifest(${inner.pluginId})`,
        (signal) => inner.getManifest({ signal }),
      );
    },

    listDevices: listDevicesSingleflight,

    async pollDevicesOnce(options?: OspCallOptions): Promise<DeviceDTO[]> {
      if (Date.now() < discoveryState.nextAllowedPollAtMs) {
        return [...discoveryState.devices];
      }
      try {
        return await listDevicesSingleflight(options);
      } catch {
        return [...discoveryState.devices];
      }
    },

    lease(deviceId: DeviceId, req: DeviceLeaseRequest, options?: OspCallOptions): Promise<DeviceLeaseResponse> {
      const normalized: DeviceLeaseRequest = {
        ttlSeconds: req.ttlSeconds ?? OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS,
        meta: req.meta,
      };
      return runTimed(
        leaseTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `lease(${inner.pluginId}:${deviceId})`,
        (signal) => inner.lease(deviceId, normalized, { signal }),
      );
    },

    releaseLease(deviceId: DeviceId, options?: OspCallOptions): Promise<void> {
      const timer = leaseTimers.get(deviceId);
      if (timer) {
        clearInterval(timer);
        leaseTimers.delete(deviceId);
      }
      leaseRefCounts.delete(deviceId);
      return runTimed(
        leaseTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `releaseLease(${inner.pluginId}:${deviceId})`,
        (signal) => inner.releaseLease(deviceId, { signal }),
      );
    },

    screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse> {
      const forwarded: ScreenshotOptions = {
        ...(options?.maxEdge !== undefined ? { maxEdge: options.maxEdge } : {}),
        ...(options?.quality !== undefined ? { quality: options.quality } : {}),
      };
      return runTimed(
        screenshotTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `screenshot(${inner.pluginId}:${deviceId})`,
        (signal) => inner.screenshot(deviceId, { ...forwarded, signal }),
      );
    },

    createDevice: inner.createDevice
      ? async (config: Record<string, unknown>, options?: OspCallOptions) => {
          const timeoutMs = options?.timeoutMs ?? createDeviceTimeoutMs;
          const created = await runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `createDevice(${inner.pluginId})`,
            (signal) => inner.createDevice!(config, { signal, timeoutMs }),
          );
          return sanitizeDeviceLiveView(created, inner.pluginId, policy.allowLiveView !== false && inner.isLoopback);
        }
      : undefined,

    deleteDevice: inner.deleteDevice
      ? async (deviceId: DeviceId, options?: OspCallOptions) => {
          const timeoutMs = options?.timeoutMs ?? deleteDeviceTimeoutMs;
          await runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `deleteDevice(${inner.pluginId}:${deviceId})`,
            (signal) => inner.deleteDevice!(deviceId, { signal, timeoutMs }),
          );
          clearDeviceLease(deviceId);
          toolsCache.delete(deviceId);
        }
      : undefined,

    listProfiles: inner.listProfiles
      ? (options?: OspCallOptions): Promise<OspListProfilesResponse> => {
          const timeoutMs = options?.timeoutMs ?? Math.max(policy.listDevicesTimeoutMs ?? OSP_TIMEOUTS_MS.LIST_DEVICES, 8_000);
          return runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `listProfiles(${inner.pluginId})`,
            (signal) => inner.listProfiles!({ signal, timeoutMs }),
          );
        }
      : undefined,

    importProfiles: inner.importProfiles
      ? (profiles: readonly OspProfileImportInput[], options?: OspCallOptions): Promise<OspImportProfilesResponse> => {
          const timeoutMs = options?.timeoutMs ?? 60_000;
          return runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `importProfiles(${inner.pluginId})`,
            (signal) => inner.importProfiles!(profiles, { signal, timeoutMs }),
          );
        }
      : undefined,

    deleteProfile: inner.deleteProfile
      ? (profileId: string, options?: OspCallOptions): Promise<void> => {
          const timeoutMs = options?.timeoutMs ?? deleteDeviceTimeoutMs;
          return runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `deleteProfile(${inner.pluginId}:${profileId})`,
            (signal) => inner.deleteProfile!(profileId, { signal, timeoutMs }),
          );
        }
      : undefined,

    updateProfile: inner.updateProfile
      ? (profileId: string, patch: OspUpdateProfileRequest, options?: OspCallOptions): Promise<OspUpdateProfileResponse> => {
          const timeoutMs = options?.timeoutMs ?? deleteDeviceTimeoutMs;
          return runTimed(
            timeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `updateProfile(${inner.pluginId}:${profileId})`,
            (signal) => inner.updateProfile!(profileId, patch, { signal, timeoutMs }),
          );
        }
      : undefined,

    sendInput(
      deviceId: DeviceId,
      events: DeviceInputEvent[],
      expectedGeneration?: GenerationId,
      options?: OspCallOptions,
    ): Promise<DeviceInputResponse> {
      const totalWaitMs = events.reduce(
        (sum, ev) => sum + (ev.type === "wait" && Number.isFinite(ev.durationMs) ? Math.max(0, ev.durationMs) : 0),
        0,
      );
      const scrollCount = events.reduce((n, ev) => n + (ev.type === "scroll" ? 1 : 0), 0);
      const budgetMs = computeInputTimeoutMs(totalInputTextLength(events), totalWaitMs, scrollCount);
      return runTimed(
        budgetMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `input(${inner.pluginId}:${deviceId})`,
        (signal) => inner.sendInput(deviceId, events, expectedGeneration, { signal }),
      );
    },

    async listTools(deviceId: DeviceId, options?: OspCallOptions): Promise<ToolkitSpec[]> {
      const cached = toolsCache.get(deviceId);
      if (cached && Date.now() < cached.expiresAtMs) {
        return cached.value;
      }
      const toolkits = await runTimed(
        leaseTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `listTools(${inner.pluginId}:${deviceId})`,
        (signal) => inner.listTools(deviceId, { signal }),
      );
      if (toolsCacheTtlMs > 0) {
        toolsCache.set(deviceId, { value: toolkits, expiresAtMs: Date.now() + toolsCacheTtlMs });
      }
      return toolkits;
    },

    invalidateToolsCache(deviceId?: DeviceId): void {
      if (deviceId === undefined) toolsCache.clear();
      else toolsCache.delete(deviceId);
    },

    callTool(
      deviceId: DeviceId,
      toolkitId: string,
      toolName: string,
      req: ToolCallRequest,
      options?: OspCallOptions,
    ): Promise<ToolCallResponse> {
      const configured =
        options?.timeoutMs ??
        policy.getToolTimeoutMs?.(deviceId, toolkitId, toolName) ??
        defaultToolTimeoutMs;
      const timeoutMs = Math.min(OSP_TIMEOUTS_MS.TOOL_MAX, Math.max(1, Math.trunc(configured)));
      return runTimed(
        timeoutMs,
        options?.signal,
        CORE_ERROR_CODES.TOOL_TIMEOUT,
        `tool(${inner.pluginId}:${deviceId}/${toolkitId}/${toolName})`,
        (signal) =>
          inner.callTool(deviceId, toolkitId, toolName, req, {
            signal,
            timeoutMs,
            onProgress: options?.onProgress,
          }),
      );
    },

    openStream(deviceId: DeviceId, sink: OspStreamSink, options?: OspCallOptions): Promise<OspStreamSession> {
      return runTimed(
        openStreamTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `openStream(${inner.pluginId}:${deviceId})`,
        (signal) => inner.openStream(deviceId, sink, { signal }),
      );
    },

    resolveLiveView:
      policy.allowLiveView !== false && inner.isLoopback && inner.resolveLiveView
        ? (deviceId, options) =>
            runTimed(
              options?.ensureStarted ? OSP_TIMEOUTS_MS.LIVE_VIEW_RESOLVE : manifestTimeoutMs,
              options?.signal,
              CORE_ERROR_CODES.PLUGIN_TIMEOUT,
              `resolveLiveView(${inner.pluginId}:${deviceId})`,
              (signal) => inner.resolveLiveView!(deviceId, { ...options, signal }),
            )
        : undefined,

    getLoopbackDebugEndpoint:
      inner.isLoopback && inner.getLoopbackDebugEndpoint
        ? (deviceId) => inner.getLoopbackDebugEndpoint!(deviceId)
        : undefined,

    notifyHostResume: inner.notifyHostResume
      ? (ev: HostResumeEvent) => inner.notifyHostResume!(ev)
      : undefined,

    getDiscoveryState(): DiscoveryState {
      return discoveryState;
    },

    notifyHostWake(): void {
      toolsCache.clear();
      const { nextState, effects } = reduceDiscoveryState(discoveryState, { type: "host_wake" });
      discoveryState = nextState;
      applyEffects(effects);
      void port.pollDevicesOnce();
    },

    startDiscoveryPolling(): void {
      if (pollTimer) return;
      pollTimer = setInterval(() => {
        void port.pollDevicesOnce();
      }, pollIntervalMs);
      pollTimer.unref?.();
    },

    stopDiscoveryPolling(): void {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const timer of leaseTimers.values()) clearInterval(timer);
      leaseTimers.clear();
      const activeIds = [...leaseRefCounts.keys()];
      leaseRefCounts.clear();
      for (const id of activeIds) {
        void inner
          .releaseLease(id as DeviceId, { signal: AbortSignal.timeout(leaseTimeoutMs) })
          .catch(() => {});
      }
    },

    startLeaseAutoRenew(deviceId: DeviceId, meta?: Record<string, unknown>): () => void {
      const existing = leaseTimers.get(deviceId);
      if (existing) clearInterval(existing);
      const ttl = OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS;
      const timer = setInterval(() => {
        void port.lease(deviceId, { ttlSeconds: ttl, meta }).catch(() => {});
      }, (ttl / 2) * 1000);
      timer.unref?.();
      leaseTimers.set(deviceId, timer);
      return () => {
        const cur = leaseTimers.get(deviceId);
        if (cur === timer) {
          clearInterval(timer);
          leaseTimers.delete(deviceId);
        }
      };
    },

    async ensureLease(deviceId: DeviceId, meta?: Record<string, unknown>): Promise<void> {
      if (stopped) return;
      const existingInFlight = inFlightLeases.get(deviceId);
      if (existingInFlight) {
        leaseRefCounts.set(deviceId, (leaseRefCounts.get(deviceId) ?? 0) + 1);
        try {
          await existingInFlight;
        } catch (err) {
          const after = (leaseRefCounts.get(deviceId) ?? 1) - 1;
          if (after <= 0) leaseRefCounts.delete(deviceId);
          else leaseRefCounts.set(deviceId, after);
          throw err;
        }
        return;
      }
      const refs = leaseRefCounts.get(deviceId) ?? 0;
      leaseRefCounts.set(deviceId, refs + 1);
      if (refs === 0) {
        const acquire = (async () => {
          await port.lease(deviceId, {
            ttlSeconds: OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS,
            meta,
          });
          if (stopped || (leaseRefCounts.get(deviceId) ?? 0) <= 0) {
            void inner
              .releaseLease(deviceId, { signal: AbortSignal.timeout(leaseTimeoutMs) })
              .catch(() => {});
            return;
          }
          port.startLeaseAutoRenew(deviceId, meta);
        })();
        inFlightLeases.set(deviceId, acquire);
        try {
          await acquire;
        } catch (err) {
          const after = (leaseRefCounts.get(deviceId) ?? 1) - 1;
          if (after <= 0) leaseRefCounts.delete(deviceId);
          else leaseRefCounts.set(deviceId, after);
          throw err;
        } finally {
          if (inFlightLeases.get(deviceId) === acquire) inFlightLeases.delete(deviceId);
        }
      }
    },

    async releaseActiveLease(deviceId: DeviceId): Promise<void> {
      const refs = leaseRefCounts.get(deviceId);
      if (refs === undefined) return;
      if (refs > 1) {
        leaseRefCounts.set(deviceId, refs - 1);
        return;
      }
      leaseRefCounts.delete(deviceId);
      await port.releaseLease(deviceId).catch(() => {});
    },

    getActiveLeaseCount(): number {
      return leaseRefCounts.size;
    },

    async stop(): Promise<void> {
      stopped = true;
      port.stopDiscoveryPolling();
      await inner.stop();
    },
  };

  return port;
}
