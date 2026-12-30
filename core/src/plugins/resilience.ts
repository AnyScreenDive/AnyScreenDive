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
  type OspManifest,
  type OspStreamSession,
  type OspStreamSink,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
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
  | { readonly type: "poll_succeeded"; readonly devices: readonly DeviceDTO[]; readonly nowMs: number }
  | { readonly type: "poll_failed"; readonly error: string; readonly nowMs: number }
  | { readonly type: "host_wake" };

export type DiscoveryEffect =
  | { readonly type: "evict_device"; readonly deviceId: DeviceId }
  | { readonly type: "emit_devices"; readonly devices: readonly DeviceDTO[]; readonly stale: boolean }
  | { readonly type: "poll_now" };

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
      const candidateIds = new Set<string>([
        ...state.devices.map((d) => d.id),
        ...Object.keys(state.missingPollCounts),
      ]);
      const nextMissing: Record<string, number> = {};
      const effects: DiscoveryEffect[] = [];

      for (const id of candidateIds) {
        if (incomingIds.has(id as DeviceId)) continue;
        const misses = (state.missingPollCounts[id] ?? 0) + 1;
        if (misses >= 2) {
          effects.push({ type: "evict_device", deviceId: id as DeviceId });
        } else {
          nextMissing[id] = misses;
        }
      }

      const normalized = event.devices.map((d) => ({ ...d, stale: false }));
      effects.push({ type: "emit_devices", devices: normalized, stale: false });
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
          effects: [{ type: "emit_devices", devices: staleDevices, stale: true }],
        };
      }
      // Once entering backing_off (>3 consecutive failures), evict stale entries instead of clinging forever.
      const effects: DiscoveryEffect[] = [];
      const evictIds = new Set<string>([
        ...state.devices.map((d) => d.id),
        ...Object.keys(state.missingPollCounts),
      ]);
      for (const id of evictIds) {
        effects.push({ type: "evict_device", deviceId: id as DeviceId });
      }
      effects.push({ type: "emit_devices", devices: [], stale: false });
      return {
        nextState: {
          status: "backing_off",
          devices: [],
          missingPollCounts: {},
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
  readonly leaseTimeoutMs?: number;
  readonly screenshotTimeoutMs?: number;
  readonly openStreamTimeoutMs?: number;
  readonly defaultToolTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly onEvictDevice?: (deviceId: DeviceId) => void;
  readonly onDevicesUpdated?: (devices: readonly DeviceDTO[], stale: boolean) => void;
  readonly getToolTimeoutMs?: (deviceId: DeviceId, toolkitId: string, toolName: string) => number | undefined;
}

export interface ResilientDeviceDriverPort extends DeviceDriverPort {
  getDiscoveryState(): DiscoveryState;
  pollDevicesOnce(options?: OspCallOptions): Promise<DeviceDTO[]>;
  notifyHostWake(): void;
  startDiscoveryPolling(): void;
  stopDiscoveryPolling(): void;
  startLeaseAutoRenew(deviceId: DeviceId, meta?: Record<string, unknown>): () => void;
  ensureLease(deviceId: DeviceId, meta?: Record<string, unknown>): Promise<void>;
  releaseActiveLease(deviceId: DeviceId): Promise<void>;
  getActiveLeaseCount(): number;
}

function combineSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([outer, timeoutSignal]) : timeoutSignal;
}

function isTimeoutError(err: unknown, signal: AbortSignal, outer?: AbortSignal): boolean {
  if (outer?.aborted) return false;
  if (signal.aborted) return true;
  if (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return true;
  }
  return false;
}

function maxInputTextLength(events: readonly DeviceInputEvent[]): number {
  let maxLen = 0;
  for (const ev of events) {
    if ((ev.type === "text" || ev.type === "clipboard") && ev.text.length > maxLen) {
      maxLen = ev.text.length;
    }
  }
  return maxLen;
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
  const listTimeoutMs = policy.listDevicesTimeoutMs ?? OSP_TIMEOUTS_MS.LIST_DEVICES;
  const leaseTimeoutMs = policy.leaseTimeoutMs ?? OSP_TIMEOUTS_MS.LEASE;
  const screenshotTimeoutMs = policy.screenshotTimeoutMs ?? OSP_TIMEOUTS_MS.SCREENSHOT;
  const openStreamTimeoutMs = policy.openStreamTimeoutMs ?? 5_000;
  const defaultToolTimeoutMs = policy.defaultToolTimeoutMs ?? OSP_TIMEOUTS_MS.TOOL_DEFAULT;
  const pollIntervalMs = policy.pollIntervalMs ?? 5_000;

  let discoveryState = createInitialDiscoveryState();
  let inFlightList: Promise<DeviceDTO[]> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const leaseTimers = new Map<string, ReturnType<typeof setInterval>>();
  const leaseRefCounts = new Map<string, number>();

  const applyEffects = (effects: readonly DiscoveryEffect[]): void => {
    for (const eff of effects) {
      if (eff.type === "evict_device") policy.onEvictDevice?.(eff.deviceId);
      else if (eff.type === "emit_devices") policy.onDevicesUpdated?.(eff.devices, eff.stale);
    }
  };

  // Race against AbortSignal so uncooperative plugins ignoring signal cannot stall the bulkhead.
  const runTimed = async <T>(
    timeoutMs: number,
    outer: AbortSignal | undefined,
    timeoutCode: "PLUGIN_TIMEOUT" | "TOOL_TIMEOUT",
    label: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const signal = combineSignal(timeoutMs, outer);
    const makeAbortError = () =>
      outer?.aborted
        ? (outer.reason ?? new DOMException("Aborted", "AbortError"))
        : new PluginTimeoutError(timeoutCode, `${label} timed out after ${timeoutMs}ms`);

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
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };

  // Shared underlying poll never binds to an individual caller's AbortSignal.
  const listDevicesSingleflight = (options?: OspCallOptions): Promise<DeviceDTO[]> => {
    if (!inFlightList) {
      const promise = (async () => {
        try {
          const devices = await runTimed(
            listTimeoutMs,
            undefined,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `listDevices(${inner.pluginId})`,
            (signal) => inner.listDevices({ signal }),
          );
          const { nextState, effects } = reduceDiscoveryState(discoveryState, {
            type: "poll_succeeded",
            devices,
            nowMs: Date.now(),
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
      return runTimed(
        leaseTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `releaseLease(${inner.pluginId}:${deviceId})`,
        (signal) => inner.releaseLease(deviceId, { signal }),
      );
    },

    screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse> {
      return runTimed(
        screenshotTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `screenshot(${inner.pluginId}:${deviceId})`,
        (signal) => inner.screenshot(deviceId, { signal }),
      );
    },

    createDevice: inner.createDevice
      ? (config: Record<string, unknown>, options?: OspCallOptions) =>
          runTimed(
            leaseTimeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `createDevice(${inner.pluginId})`,
            (signal) => inner.createDevice!(config, { signal }),
          )
      : undefined,

    deleteDevice: inner.deleteDevice
      ? (deviceId: DeviceId, options?: OspCallOptions) =>
          runTimed(
            leaseTimeoutMs,
            options?.signal,
            CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            `deleteDevice(${inner.pluginId}:${deviceId})`,
            (signal) => inner.deleteDevice!(deviceId, { signal }),
          )
      : undefined,

    sendInput(
      deviceId: DeviceId,
      events: DeviceInputEvent[],
      expectedGeneration?: GenerationId,
      options?: OspCallOptions,
    ): Promise<DeviceInputResponse> {
      const budgetMs = computeInputTimeoutMs(maxInputTextLength(events));
      return runTimed(
        budgetMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `input(${inner.pluginId}:${deviceId})`,
        (signal) => inner.sendInput(deviceId, events, expectedGeneration, { signal }),
      );
    },

    listTools(deviceId: DeviceId, options?: OspCallOptions): Promise<ToolkitSpec[]> {
      return runTimed(
        leaseTimeoutMs,
        options?.signal,
        CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        `listTools(${inner.pluginId}:${deviceId})`,
        (signal) => inner.listTools(deviceId, { signal }),
      );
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
        (signal) => inner.callTool(deviceId, toolkitId, toolName, req, { signal, timeoutMs }),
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

    notifyHostResume: inner.notifyHostResume
      ? (ev: HostResumeEvent) => inner.notifyHostResume!(ev)
      : undefined,

    getDiscoveryState(): DiscoveryState {
      return discoveryState;
    },

    notifyHostWake(): void {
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
      leaseRefCounts.clear();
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
      const refs = leaseRefCounts.get(deviceId) ?? 0;
      leaseRefCounts.set(deviceId, refs + 1);
      if (refs === 0) {
        try {
          await port.lease(deviceId, {
            ttlSeconds: OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS,
            meta,
          });
          port.startLeaseAutoRenew(deviceId, meta);
        } catch (err) {
          const after = (leaseRefCounts.get(deviceId) ?? 1) - 1;
          if (after <= 0) leaseRefCounts.delete(deviceId);
          else leaseRefCounts.set(deviceId, after);
          throw err;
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
      return leaseTimers.size;
    },

    async stop(): Promise<void> {
      port.stopDiscoveryPolling();
      await inner.stop();
    },
  };

  return port;
}
