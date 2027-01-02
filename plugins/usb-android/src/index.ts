import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  CORE_ERROR_CODES,
  OSP_FEATURES,
  OSP_TIMEOUTS_MS,
  OSP_VERSION,
  OspPluginError,
  parseDeviceId,
  parseGenerationId,
  parsePluginId,
  toIsoTimestampUtc,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type HostResumeEvent,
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
  AdbClient,
  WIRELESS_INSTANCE_CONFIG_SCHEMA,
  WirelessInstanceStore,
  getAdbStateHint,
  isLoopbackHostname,
  parseWirelessHostPort,
  parseWirelessInstanceInput,
  type AdbDiscoveredDevice,
  type PathResolver,
  type StoredWirelessDevice,
} from "./adb.ts";
import { isAbortError, toAbortError, toErrorMessage } from "./errors.ts";
import { decodeBinaryInputPacket } from "./framing.ts";
import { ScrcpyDeviceSession, resolveScrcpyServer, truncateUtf8 } from "./scrcpy-stream.ts";
import { ANDROID_USB_TOOLKIT, executeAndroidTool } from "./tools.ts";

const PLUGIN_ID = parsePluginId("usb-android");
const PLUGIN_VERSION = "1.0.0";
const STOP_DEADLINE_MS = 2_500;
const OPEN_STREAM_TIMEOUT_MS = 5_000;
export const IDLE_SESSION_KEEPALIVE_MS = 45_000;
const ANDROID_INPUT_CAPS = ["touch", "scroll", "keyboard", "clipboard", "system_keys"] as const;

interface ActiveLease {
  readonly leaseId: string;
  expiresAtMs: number;
}

function resolveSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../skills");
}

function toDeviceDto(opts: {
  serial: string;
  name: string;
  kind: "usb" | "wireless" | "emulator";
  state: "available" | "leased" | "offline";
  deletable: boolean;
  adbState?: string;
  statusHint?: string;
  transportId?: string;
  width: number;
  height: number;
}): DeviceDTO {
  return {
    id: parseDeviceId(opts.serial),
    pluginId: PLUGIN_ID,
    name: opts.name,
    platform: "android",
    transportScope: opts.kind === "wireless" ? "network" : "local",
    state: opts.state,
    deletable: opts.deletable,
    capabilities: {
      platform: "android",
      codecs: ["h264"],
      inputs: [...ANDROID_INPUT_CAPS],
      nativeWidth: opts.width,
      nativeHeight: opts.height,
    },
    meta: {
      transport: opts.kind,
      ...(opts.adbState ? { adbState: opts.adbState } : {}),
      ...(opts.statusHint ? { statusHint: opts.statusHint, statusMessage: opts.statusHint } : {}),
      ...(opts.transportId ? { transportId: opts.transportId } : {}),
    },
  };
}

export function buildDeviceList(
  discovered: readonly AdbDiscoveredDevice[],
  configured: readonly StoredWirelessDevice[],
  leases: ReadonlyMap<string, ActiveLease>,
  sessions: ReadonlyMap<string, ScrcpyDeviceSession>,
  nowMs: number,
  opts: { readonly ignoreEmulators?: boolean } = {},
): DeviceDTO[] {
  const filteredDiscovered = opts.ignoreEmulators === true
    ? discovered.filter((dev) => dev.kind !== "emulator")
    : discovered;
  const bySerial = new Map<string, AdbDiscoveredDevice>();
  for (const dev of filteredDiscovered) bySerial.set(dev.serial, dev);

  const isLeased = (serial: string): boolean => {
    const lease = leases.get(serial);
    return lease !== undefined && lease.expiresAtMs > nowMs;
  };

  const results: DeviceDTO[] = [];
  const handled = new Set<string>();

  for (const dev of filteredDiscovered) {
    const saved = configured.find((item) => item.id === dev.serial);
    const session = sessions.get(dev.serial);
    const online = dev.isReady;
    results.push(
      toDeviceDto({
        serial: dev.serial,
        name: saved?.name ?? (dev.kind === "usb" ? `${dev.model} (USB)` : `${dev.model} (${dev.serial})`),
        kind: dev.kind,
        state: online ? (isLeased(dev.serial) ? "leased" : "available") : "offline",
        deletable: saved !== undefined,
        adbState: dev.state,
        statusHint: dev.statusHint,
        transportId: dev.transportId,
        width: session?.width ?? 0,
        height: session?.height ?? 0,
      }),
    );
    handled.add(dev.serial);
  }

  for (const saved of configured) {
    if (handled.has(saved.id)) continue;
    const session = sessions.get(saved.id);
    const ready = bySerial.get(saved.id)?.isReady === true;
    results.push(
      toDeviceDto({
        serial: saved.id,
        name: saved.name,
        kind: "wireless",
        state: ready ? (isLeased(saved.id) ? "leased" : "available") : "offline",
        deletable: true,
        adbState: ready ? "device" : "offline",
        statusHint: ready ? undefined : getAdbStateHint("offline"),
        width: session?.width ?? 0,
        height: session?.height ?? 0,
      }),
    );
  }

  return results;
}

export type {
  AdbDeviceKind,
  AdbDeviceState,
  AdbDiscoveredDevice,
  ForwardRecord,
  PathResolver,
  StoredWirelessDevice,
  WirelessInstanceConfig,
} from "./adb.ts";
export {
  AdbClient,
  getAdbStateHint,
  isLoopbackHostname,
  parseAdbDevices,
  parseWirelessHostPort,
  parseWirelessInstanceInput,
  resolveOptionalPath,
  WIRELESS_INSTANCE_CONFIG_SCHEMA,
  WirelessInstanceStore,
} from "./adb.ts";
export {
  resolveScrcpyServer,
  ScrcpyDeviceSession,
  type ScrcpyServerInfo,
} from "./scrcpy-stream.ts";

export interface UsbAndroidPluginOptions {
  readonly allowLinux?: boolean;
  /** Optional custom `adb` executable path or async resolver (overrides PATH/ADB_PATH when non-empty). */
  readonly adbPath?: PathResolver;
  /** Optional custom `scrcpy-server` JAR path or async resolver (overrides cache/download when non-empty). */
  readonly scrcpyServerPath?: PathResolver;
  /** Exclude `emulator-*` ADB devices when another VM plugin manages local emulators. */
  readonly ignoreEmulators?: boolean;
  /** Optional explicit skills directory override for bundled apps. */
  readonly skillsDir?: string;
}

export async function createPlugin(
  ctx: InProcessPluginContext,
  options: UsbAndroidPluginOptions = {},
): Promise<OspDevicePlugin> {
  if (options.allowLinux === false && process.platform === "linux") {
    throw new OspPluginError({
      status: 501,
      errorCode: CORE_ERROR_CODES.SERVICE_UNAVAILABLE,
      message: "USB Android plugin is disabled on Linux (allowLinux=false).",
    });
  }
  const adb = new AdbClient(ctx.dataDir, { adbPath: options.adbPath, logger: ctx.logger });
  const ignoreEmulators = options.ignoreEmulators === true;
  const store = new WirelessInstanceStore(ctx.dataDir);
  const leases = new Map<string, ActiveLease>();
  const sessions = new Map<string, ScrcpyDeviceSession>();
  const idleDisposeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const manifest: OspManifest = {
    ospVersion: OSP_VERSION,
    pluginId: PLUGIN_ID,
    name: "Android (USB & Wireless ADB)",
    version: PLUGIN_VERSION,
    providerKind: "in-process",
    features: [OSP_FEATURES.INSTANCE_CRUD, OSP_FEATURES.BINARY_INPUT],
    skillsDir: options.skillsDir?.trim() || resolveSkillsDir(),
    instanceConfigSchema: WIRELESS_INSTANCE_CONFIG_SCHEMA,
  };

  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  const prewarmAbort = new AbortController();

  await store.load();
  // Clean up any leftover `adb forward` mappings persisted by an unclean previous exit.
  void adb.cleanupStaleForwards().catch((err) => {
    ctx.logger.warn(`Stale adb forward cleanup skipped: ${toErrorMessage(err)}`);
  });
  // Asynchronously pre-warm scrcpy-server cache/verification so first viewer skips cold download delay.
  void resolveScrcpyServer({
    dataDir: ctx.dataDir,
    logger: ctx.logger,
    signal: prewarmAbort.signal,
    scrcpyServerPath: options.scrcpyServerPath,
  }).catch((err) => {
    if (!stopped) ctx.logger.warn(`scrcpy-server pre-warm skipped: ${toErrorMessage(err)}`);
  });

  const isLeased = (serial: string): boolean => {
    const activeLease = leases.get(serial);
    return activeLease !== undefined && activeLease.expiresAtMs > Date.now();
  };

  const cancelIdleDispose = (serial: string): void => {
    const timer = idleDisposeTimers.get(serial);
    if (!timer) return;
    clearTimeout(timer);
    idleDisposeTimers.delete(serial);
  };

  const getOrCreateSession = (serial: string): ScrcpyDeviceSession => {
    let session = sessions.get(serial);
    if (!session) {
      session = new ScrcpyDeviceSession(serial, {
        adb,
        dataDir: ctx.dataDir,
        logger: ctx.logger,
        scrcpyServerPath: options.scrcpyServerPath,
      });
      const created = session;
      created.onDisconnect(() => {
        if (sessions.get(serial) === created && created.subscriberCount === 0) {
          cancelIdleDispose(serial);
        }
      });
      sessions.set(serial, session);
    }
    return session;
  };

  const disposeSession = async (serial: string): Promise<void> => {
    cancelIdleDispose(serial);
    const session = sessions.get(serial);
    if (!session) return;
    sessions.delete(serial);
    await session.stop();
  };

  const scheduleIdleDispose = (serial: string): void => {
    cancelIdleDispose(serial);
    if (stopped) return;
    const timer = setTimeout(() => {
      idleDisposeTimers.delete(serial);
      if (stopped) return;
      const session = sessions.get(serial);
      if (!session) return;
      if (session.subscriberCount === 0 && !isLeased(serial)) {
        void disposeSession(serial);
      }
    }, IDLE_SESSION_KEEPALIVE_MS);
    timer.unref?.();
    idleDisposeTimers.set(serial, timer);
  };

  const handleResume = async (ev: HostResumeEvent): Promise<void> => {
    if (stopped) return;
    const activeSerials = [...sessions.keys()];
    if (ev.reason === "network_shift") {
      const wirelessSerials = store
        .list()
        .map((item) => item.id)
        .filter((serial) => !isLoopbackHostname(parseWirelessHostPort(serial)?.host ?? ""));
      await adb.pruneOfflineAndReconnect(wirelessSerials);
      await Promise.allSettled(
        activeSerials
          .filter((serial) => {
            const hp = parseWirelessHostPort(serial);
            return hp !== null && !isLoopbackHostname(hp.host);
          })
          .map((serial) => sessions.get(serial)?.restart()),
      );
      return;
    }
    // System wake: restart all active scrcpy sessions so stale USB/wireless pipes heal cleanly.
    const wirelessSerials = store
      .list()
      .map((item) => item.id)
      .filter((serial) => !isLoopbackHostname(parseWirelessHostPort(serial)?.host ?? ""));
    if (wirelessSerials.length > 0) await adb.pruneOfflineAndReconnect(wirelessSerials);
    await Promise.allSettled(activeSerials.map((serial) => sessions.get(serial)?.restart()));
  };

  const unsubscribeResume = ctx.onHostResume?.(handleResume);

  const plugin: OspDevicePlugin = {
    manifest,

    async listDevices(options?: OspCallOptions): Promise<DeviceDTO[]> {
      let discovered: AdbDiscoveredDevice[] = [];
      try {
        discovered = await adb.listDevices(options?.signal);
      } catch (err) {
        if (err instanceof OspPluginError && err.errorCode === "ADB_NOT_FOUND") {
          ctx.logger.warn(`adb listDevices skipped (adb not found): ${toErrorMessage(err)}`);
        } else {
          throw err;
        }
      }
      return buildDeviceList(discovered, store.list(), leases, sessions, Date.now(), {
        ignoreEmulators,
      });
    },

    async createDevice(config: Record<string, unknown>, options?: OspCallOptions): Promise<DeviceDTO> {
      const parsed = parseWirelessInstanceInput(config);
      const saved = await store.upsert(parsed);
      let connected = false;
      try {
        connected = await adb.connectWireless(saved.id, { timeoutMs: 4_000, signal: options?.signal });
      } catch (err) {
        ctx.logger.warn(`adb connect ${saved.id} failed after saving: ${toErrorMessage(err)}`);
      }
      return toDeviceDto({
        serial: saved.id,
        name: saved.name,
        kind: "wireless",
        state: connected ? "available" : "offline",
        deletable: true,
        adbState: connected ? "device" : "offline",
        width: 0,
        height: 0,
      });
    },

    async deleteDevice(deviceId: DeviceId): Promise<void> {
      const saved = store.get(deviceId);
      if (!saved) {
        // Distinguish non-deletable hardware devices from idempotent deletion of absent wireless records.
        const discovered = await adb.listDevices().catch(() => []);
        const physical = discovered.find((d) => d.serial === deviceId);
        if (physical) {
          throw new OspPluginError({
            status: 405,
            errorCode: CORE_ERROR_CODES.NOT_DELETABLE,
            message: `Device ${deviceId} is not a deletable wireless instance`,
          });
        }
        return;
      }
      leases.delete(deviceId);
      await disposeSession(deviceId);
      await adb.disconnectWireless(deviceId);
      await store.remove(deviceId);
    },

    async lease(deviceId: DeviceId, req: DeviceLeaseRequest): Promise<DeviceLeaseResponse> {
      cancelIdleDispose(deviceId);
      const ttlSeconds = req.ttlSeconds ?? OSP_TIMEOUTS_MS.DEFAULT_LEASE_TTL_SECONDS;
      const nowMs = Date.now();
      const expiresAtMs = nowMs + ttlSeconds * 1000;
      const existing = leases.get(deviceId);
      const leaseId = existing && existing.expiresAtMs > nowMs ? existing.leaseId : `lease-${randomUUID()}`;
      leases.set(deviceId, { leaseId, expiresAtMs });
      return {
        ok: true,
        leaseId,
        expiresAt: toIsoTimestampUtc(expiresAtMs),
      };
    },

    async releaseLease(deviceId: DeviceId): Promise<void> {
      leases.delete(deviceId);
      const session = sessions.get(deviceId);
      if (session && session.subscriberCount === 0) {
        scheduleIdleDispose(deviceId);
      }
    },

    async screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse> {
      cancelIdleDispose(deviceId);
      const session = getOrCreateSession(deviceId);
      const shot = await session.captureScreenshot(options?.signal);
      return {
        ok: true,
        mimeType: shot.mimeType,
        width: shot.width,
        height: shot.height,
        timestampMs: Date.now(),
        generation: parseGenerationId(shot.generation),
        dataBase64: shot.dataBase64,
      };
    },

    async sendInput(
      deviceId: DeviceId,
      events: DeviceInputEvent[],
      expectedGeneration?: GenerationId,
      options?: OspCallOptions,
    ): Promise<DeviceInputResponse> {
      if (events.some((ev) => ev.type === "resize")) {
        throw new OspPluginError({
          status: 400,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          message: `Device ${deviceId} does not support resize`,
        });
      }
      cancelIdleDispose(deviceId);
      const session = getOrCreateSession(deviceId);
      if (expectedGeneration !== undefined && expectedGeneration >= 1 && session.generation !== expectedGeneration) {
        throw new OspPluginError({
          status: 409,
          errorCode: CORE_ERROR_CODES.STALE_TARGET_GENERATION,
          message: `Expected generation ${expectedGeneration}, current generation is ${session.generation}`,
          generation: session.generation,
        });
      }
      await session.sendInput(events, options?.signal);
      return {
        ok: true,
        generation: parseGenerationId(session.generation),
      };
    },

    async listTools(): Promise<ToolkitSpec[]> {
      return [ANDROID_USB_TOOLKIT];
    },

    async callTool(
      deviceId: DeviceId,
      toolkitId: string,
      toolName: string,
      req: ToolCallRequest,
      options?: OspCallOptions,
    ): Promise<ToolCallResponse> {
      cancelIdleDispose(deviceId);
      const toolSpec =
        toolkitId === ANDROID_USB_TOOLKIT.toolkitId
          ? ANDROID_USB_TOOLKIT.tools.find((t) => t.name === toolName)
          : undefined;
      const effGen = req.expectedGeneration ?? req.generation;
      const session = sessions.get(deviceId);
      if (
        session &&
        toolSpec?.readOnly !== true &&
        effGen !== undefined &&
        effGen >= 1 &&
        session.generation !== effGen
      ) {
        throw new OspPluginError({
          status: 409,
          errorCode: CORE_ERROR_CODES.STALE_TARGET_GENERATION,
          message: `Expected generation ${effGen}, current generation is ${session.generation}`,
          generation: session.generation,
        });
      }
      return executeAndroidTool({
        adb,
        serial: deviceId,
        toolkitId,
        toolName,
        args: req.args,
        signal: options?.signal,
        getClipboard: () => sessions.get(deviceId)?.getClipboard() ?? null,
      });
    },

    async openStream(deviceId: DeviceId, sink: OspStreamSink, options?: OspCallOptions): Promise<OspStreamSession> {
      if (options?.signal?.aborted) {
        sink.close(1001, "aborted");
        throw toAbortError(options.signal.reason);
      }

      cancelIdleDispose(deviceId);
      const session = getOrCreateSession(deviceId);
      let closed = false;
      const startupController = new AbortController();
      let detachAbort = (): void => {};

      const offPacket = session.onPacket((pkt) => {
        if (!closed) sink.sendBinary(pkt.rawPacket);
      });
      const offDims = session.onDimensions(() => {
        if (!closed) sink.sendJson({ type: "generation", generation: session.generation });
      });
      const cleanupListeners = () => {
        detachAbort();
        offPacket();
        offDims();
        offDisconnect();
      };
      const sendErrorAndClose = (
        reason: string,
        errorCode: string,
        recoverable: boolean,
        closeCode: number,
      ) => {
        const clean = reason.replace(/\s+/g, " ").trim() || "scrcpy error";
        try {
          sink.sendJson({ type: "error", errorCode, message: clean, recoverable });
        } catch {
          // Sink may already be closed.
        }
        sink.close(closeCode, truncateUtf8(clean, 120));
      };
      const offDisconnect = session.onDisconnect((reason, meta) => {
        if (closed) return;
        closed = true;
        cleanupListeners();
        if (session.subscriberCount === 0) cancelIdleDispose(deviceId);
        sendErrorAndClose(
          reason,
          meta?.errorCode ?? CORE_ERROR_CODES.INTERNAL_ERROR,
          meta?.recoverable ?? true,
          1011,
        );
      });

      if (session.isReady) {
        const syncPackets = session.getInitialSyncPackets();
        if (syncPackets.length > 0) {
          for (const pkt of syncPackets) sink.sendBinary(pkt.rawPacket);
          sink.sendJson({ type: "generation", generation: session.generation });
        }
        if (session.hasDeltaSinceKeyframe) {
          session.requestKeyframe();
        }
      } else {
        const startupTimer = setTimeout(() => {
          startupController.abort(new Error(`Timed out waiting ${OPEN_STREAM_TIMEOUT_MS}ms for scrcpy start`));
        }, OPEN_STREAM_TIMEOUT_MS);
        startupTimer.unref?.();
        const callerSignal = options?.signal;
        if (callerSignal) {
          const onAbort = () => {
            startupController.abort(callerSignal.reason);
            if (!closed) {
              closed = true;
              cleanupListeners();
              sink.close(1001, "aborted");
            }
          };
          detachAbort = () => {
            callerSignal.removeEventListener("abort", onAbort);
            detachAbort = () => {};
          };
          if (callerSignal.aborted) {
            onAbort();
          } else {
            callerSignal.addEventListener("abort", onAbort, { once: true });
          }
        }
        try {
          if (!closed) {
            await session.ensureStarted(startupController.signal);
          }
        } catch (err) {
          if (!closed) {
            closed = true;
            cleanupListeners();
            const msg = toErrorMessage(err);
            ctx.logger.warn(`Failed to start stream for ${deviceId}: ${msg}`);
            if (isAbortError(err)) {
              sink.close(1001, "aborted");
            } else {
              const errorCode = err instanceof OspPluginError ? err.errorCode : CORE_ERROR_CODES.INTERNAL_ERROR;
              sendErrorAndClose(msg, errorCode, errorCode !== "SCRCPY_ENCODER_FAILED", 1011);
            }
          }
          throw err;
        } finally {
          clearTimeout(startupTimer);
          detachAbort();
        }
        if (closed) throw toAbortError();
      }

      return {
        async handleInput(event: DeviceInputEvent, callOpts?: OspCallOptions): Promise<void> {
          await session.sendInput([event], callOpts?.signal);
        },
        async handleBinaryInput(packet: Uint8Array, callOpts?: OspCallOptions): Promise<void> {
          const decoded = decodeBinaryInputPacket(packet);
          if (!decoded) return;
          if (decoded.kind === "keycode") {
            await session.sendRawAndroidKeycode(decoded.keycode, callOpts?.signal);
            return;
          }
          await session.sendInput([decoded.event], callOpts?.signal);
        },
        async handleControl(message: Record<string, unknown>): Promise<void> {
          if (message.type === "request_keyframe") session.requestKeyframe();
        },
        async requestKeyframe(): Promise<void> {
          session.requestKeyframe();
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          cleanupListeners();
          if (session.subscriberCount === 0 && !isLeased(deviceId)) {
            scheduleIdleDispose(deviceId);
          }
        },
      };
    },

    async stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopped = true;
      prewarmAbort.abort();
      stopPromise = (async () => {
        unsubscribeResume?.();
        for (const timer of idleDisposeTimers.values()) clearTimeout(timer);
        idleDisposeTimers.clear();
        const activeSessions = [...sessions.values()];
        sessions.clear();
        leases.clear();
        await Promise.race([
          Promise.allSettled([...activeSessions.map((s) => s.stop()), adb.removeAllTrackedForwards()]),
          delay(STOP_DEADLINE_MS, undefined, { ref: false }),
        ]);
      })();
      return stopPromise;
    },
  };

  return plugin;
}

export default createPlugin;
