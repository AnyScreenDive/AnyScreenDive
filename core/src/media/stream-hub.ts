import { randomUUID } from "node:crypto";
import PQueue from "p-queue";
import {
  OSP_FEATURES,
  type DeviceId,
  type DeviceInputEvent,
  type OspStreamSession,
  type PluginId,
} from "@anyscreendive/protocol";
import type { PluginRegistry } from "../plugins/registry.ts";
import { OspStreamParser, decodeBinaryInputPacket } from "./framing.ts";
import { CoalescingInputQueue } from "./pure-input-queue.ts";
import {
  createInitialStreamHubState,
  reduceStreamHubState,
  type StreamHubEffect,
  type StreamHubState,
} from "./pure-stream-state.ts";

export interface StreamViewerSocket {
  readonly bufferedAmount: number;
  sendBinary(data: Uint8Array): void;
  sendJson(payload: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}

interface ActiveDeviceChannel {
  readonly key: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly queue: PQueue;
  readonly inputQueue: CoalescingInputQueue;
  readonly parser: OspStreamParser;
  readonly viewerSockets: Map<string, StreamViewerSocket>;
  readonly viewerModes: Map<string, "media" | "control">;
  lastViewerDemand: { readonly media: boolean; readonly control: boolean } | null;
  state: StreamHubState;
  upstream: OspStreamSession | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  bufferTimer: ReturnType<typeof setInterval> | null;
  lastGeneration: {
    generation: number;
    currentUrl?: string;
    navigatingUrl?: string;
    navigationState?: "loading" | "idle" | "failed";
    navigationError?: string;
  } | null;
}

const UPSTREAM_IDLE_GRACE_MS = 2_000;
const BUFFER_CHECK_INTERVAL_MS = 250;
const VIEWER_HARD_LIMIT_BYTES = 16 * 1024 * 1024;

function safeCloseSocket(sock: StreamViewerSocket, code?: number, reason?: string): void {
  try {
    sock.close(code, reason);
  } catch {
    // Ignore errors from already-broken viewer sockets.
  }
}

export function makeDeviceKey(pluginId: string, deviceId: string): string {
  return `${pluginId}:${deviceId}`;
}

/**
 * Demand-driven ref-counted Pub/Sub hub: holds at most ONE upstream OSP v1 stream
 * per `pluginId:deviceId` (0 viewers = 0 upstream pull), delegating GOP/TileLog
 * and hysteresis backpressure decisions to `pure-stream-state.ts`.
 */
export class DeviceStreamHub {
  private readonly registry: PluginRegistry;
  private readonly channels = new Map<string, ActiveDeviceChannel>();

  constructor(registry: PluginRegistry) {
    this.registry = registry;
  }

  private getOrCreateChannel(pluginId: PluginId, deviceId: DeviceId): ActiveDeviceChannel {
    const key = makeDeviceKey(pluginId, deviceId);
    const existing = this.channels.get(key);
    if (existing) return existing;

    const channel: ActiveDeviceChannel = {
      key,
      pluginId,
      deviceId,
      queue: new PQueue({ concurrency: 1 }),
      inputQueue: new CoalescingInputQueue(),
      parser: new OspStreamParser(),
      viewerSockets: new Map(),
      viewerModes: new Map(),
      lastViewerDemand: null,
      state: createInitialStreamHubState(),
      upstream: null,
      graceTimer: null,
      bufferTimer: null,
      lastGeneration: null,
    };
    this.channels.set(key, channel);
    return channel;
  }

  private scheduleIdleTeardownIfEmpty(channel: ActiveDeviceChannel): void {
    if (channel.viewerSockets.size > 0) return;
    if (channel.bufferTimer) {
      clearInterval(channel.bufferTimer);
      channel.bufferTimer = null;
    }
    if (!channel.graceTimer && this.channels.get(channel.key) === channel) {
      channel.graceTimer = setTimeout(() => {
        channel.graceTimer = null;
        if (channel.viewerSockets.size === 0) {
          void this.teardownChannel(channel.key);
        }
      }, UPSTREAM_IDLE_GRACE_MS);
      channel.graceTimer.unref?.();
    }
  }

  private hasMediaViewers(channel: ActiveDeviceChannel): boolean {
    for (const mode of channel.viewerModes.values()) {
      if (mode === "media") return true;
    }
    return false;
  }

  private hasControlViewers(channel: ActiveDeviceChannel): boolean {
    for (const mode of channel.viewerModes.values()) {
      if (mode === "control") return true;
    }
    return false;
  }

  private syncStreamMode(channel: ActiveDeviceChannel, force = false): void {
    const upstream = channel.upstream;
    if (!upstream?.handleControl) return;
    if (!this.registry.hasFeature(channel.pluginId, OSP_FEATURES.LIVE_VIEW)) return;
    const media = this.hasMediaViewers(channel);
    const control = this.hasControlViewers(channel);
    if (!force && channel.lastViewerDemand?.media === media && channel.lastViewerDemand?.control === control) {
      return;
    }
    channel.lastViewerDemand = { media, control };
    void Promise.resolve(
      upstream.handleControl({
        type: "set_stream_mode",
        mode: media ? "media" : "control",
        hasMediaViewers: media,
        hasControlViewers: control,
      }),
    ).catch(() => {});
  }

  private evictViewer(
    channel: ActiveDeviceChannel,
    viewerId: string,
    closeCode?: number,
    closeReason?: string,
  ): void {
    const sock = channel.viewerSockets.get(viewerId);
    if (!sock) return;
    channel.viewerSockets.delete(viewerId);
    channel.viewerModes.delete(viewerId);
    channel.state = reduceStreamHubState(channel.state, {
      type: "viewer_left",
      viewerId,
    }).nextState;
    this.syncStreamMode(channel);
    if (closeCode !== undefined) {
      safeCloseSocket(sock, closeCode, closeReason);
    }
    this.scheduleIdleTeardownIfEmpty(channel);
  }

  private sendBinaryToViewer(channel: ActiveDeviceChannel, viewerId: string, packet: Uint8Array): void {
    const sock = channel.viewerSockets.get(viewerId);
    if (!sock) return;
    if (sock.bufferedAmount > VIEWER_HARD_LIMIT_BYTES) {
      this.evictViewer(channel, viewerId, 1009, "Viewer backpressure exceeded 16 MiB");
      return;
    }
    try {
      sock.sendBinary(packet);
    } catch {
      this.evictViewer(channel, viewerId, 1011, "Viewer send failed");
    }
  }

  private sendJsonToViewer(
    channel: ActiveDeviceChannel,
    viewerId: string,
    message: Record<string, unknown>,
  ): void {
    const sock = channel.viewerSockets.get(viewerId);
    if (!sock) return;
    if (sock.bufferedAmount > VIEWER_HARD_LIMIT_BYTES) {
      this.evictViewer(channel, viewerId, 1009, "Viewer backpressure exceeded 16 MiB");
      return;
    }
    try {
      sock.sendJson(message);
    } catch {
      this.evictViewer(channel, viewerId, 1011, "Viewer send failed");
    }
  }

  private applyEffects(channel: ActiveDeviceChannel, effects: readonly StreamHubEffect[]): void {
    for (const eff of effects) {
      if (eff.type === "send") {
        if (channel.viewerModes.get(eff.viewerId) === "control") continue;
        this.sendBinaryToViewer(channel, eff.viewerId, eff.packet);
      } else if (eff.type === "request_keyframe") {
        if (!this.hasMediaViewers(channel)) continue;
        void Promise.resolve()
          .then(() => channel.upstream?.requestKeyframe?.())
          .catch(() => {});
      }
    }
  }

  private ensureBufferMonitor(channel: ActiveDeviceChannel): void {
    if (channel.bufferTimer) return;
    channel.bufferTimer = setInterval(() => {
      const nowMs = Date.now();
      for (const [viewerId, sock] of [...channel.viewerSockets.entries()]) {
        if (sock.bufferedAmount > VIEWER_HARD_LIMIT_BYTES) {
          this.evictViewer(channel, viewerId, 1009, "Viewer backpressure exceeded 16 MiB");
          continue;
        }
        const { nextState, effects } = reduceStreamHubState(channel.state, {
          type: "viewer_buffer",
          viewerId,
          bufferedAmount: sock.bufferedAmount,
          nowMs,
        });
        channel.state = nextState;
        this.applyEffects(channel, effects);
      }
    }, BUFFER_CHECK_INTERVAL_MS);
    channel.bufferTimer.unref?.();
  }

  private async ensureUpstream(channel: ActiveDeviceChannel): Promise<void> {
    if (channel.upstream || channel.viewerSockets.size === 0) return;
    const driver = this.registry.getPlugin(channel.pluginId);
    if (!driver) {
      throw new Error(`Plugin '${channel.pluginId}' is not registered`);
    }
    channel.parser.reset();
    let session!: OspStreamSession;
    let opening = true;
    let failed = false;
    const pendingEvents: Array<
      | { readonly kind: "binary"; readonly chunk: Uint8Array }
      | { readonly kind: "json"; readonly message: Record<string, unknown> }
      | { readonly kind: "close"; readonly code?: number; readonly reason?: string }
    > = [];

    const handleBinary = (chunk: Uint8Array) => {
      const nowMs = Date.now();
      for (const pkt of channel.parser.append(chunk)) {
        const { nextState, effects } = reduceStreamHubState(channel.state, {
          type: "frame",
          header: pkt.header,
          rawPacket: pkt.rawPacket,
          nowMs,
        });
        channel.state = nextState;
        this.applyEffects(channel, effects);
      }
    };

    const handleJson = (message: Record<string, unknown>) => {
      if (message.type === "error" && message.errorCode === "STREAM_RECONNECTING") {
        channel.parser.reset();
        channel.lastGeneration = null;
        channel.state = reduceStreamHubState(channel.state, { type: "upstream_reset" }).nextState;
      } else if (message.type === "generation" && typeof message.generation === "number") {
        channel.lastGeneration = {
          generation: message.generation,
          ...(typeof message.currentUrl === "string" ? { currentUrl: message.currentUrl } : {}),
          ...(typeof message.navigatingUrl === "string" ? { navigatingUrl: message.navigatingUrl } : {}),
          ...(message.navigationState === "loading" || message.navigationState === "idle" || message.navigationState === "failed"
            ? { navigationState: message.navigationState }
            : {}),
          ...(typeof message.navigationError === "string" ? { navigationError: message.navigationError } : {}),
        };
      }
      for (const viewerId of [...channel.viewerSockets.keys()]) {
        this.sendJsonToViewer(channel, viewerId, message);
      }
    };

    const handleClose = (code?: number, reason?: string) => {
      channel.upstream = null;
      channel.lastGeneration = null;
      channel.lastViewerDemand = null;
      const socks = [...channel.viewerSockets.values()];
      channel.viewerSockets.clear();
      channel.viewerModes.clear();
      channel.state = reduceStreamHubState(channel.state, { type: "upstream_reset" }).nextState;
      for (const sock of socks) {
        safeCloseSocket(sock, code ?? 1011, reason ?? "upstream closed");
      }
      this.scheduleIdleTeardownIfEmpty(channel);
    };

    try {
      session = await driver.openStream(channel.deviceId, {
        sendBinary: (chunk) => {
          if (failed) return;
          if (opening) {
            pendingEvents.push({ kind: "binary", chunk: chunk.slice() });
            return;
          }
          if (channel.upstream !== session) return;
          handleBinary(chunk);
        },
        sendJson: (message) => {
          if (failed) return;
          if (opening) {
            pendingEvents.push({ kind: "json", message });
            return;
          }
          if (channel.upstream !== session) return;
          handleJson(message);
        },
        close: (code, reason) => {
          if (failed) return;
          if (opening) {
            pendingEvents.push({ kind: "close", code, reason });
            return;
          }
          if (channel.upstream !== session) return;
          handleClose(code, reason);
        },
      });
    } catch (err) {
      opening = false;
      failed = true;
      pendingEvents.length = 0;
      throw err;
    }

    opening = false;
    if (channel.viewerSockets.size === 0) {
      failed = true;
      pendingEvents.length = 0;
      await Promise.resolve(session.close()).catch(() => {});
      return;
    }
    channel.upstream = session;
    this.syncStreamMode(channel, true);
    for (const ev of pendingEvents.splice(0)) {
      if (channel.upstream !== session) break;
      if (ev.kind === "binary") handleBinary(ev.chunk);
      else if (ev.kind === "json") handleJson(ev.message);
      else handleClose(ev.code, ev.reason);
    }
  }

  async attachViewer(
    pluginId: PluginId,
    deviceId: DeviceId,
    socket: StreamViewerSocket,
    opts?: { readonly mode?: "media" | "control" },
  ): Promise<() => Promise<void>> {
    const channel = this.getOrCreateChannel(pluginId, deviceId);
    if (channel.graceTimer) {
      clearTimeout(channel.graceTimer);
      channel.graceTimer = null;
    }

    const viewerId = randomUUID();
    const mode = opts?.mode === "control" ? "control" : "media";
    channel.viewerSockets.set(viewerId, socket);
    channel.viewerModes.set(viewerId, mode);
    this.ensureBufferMonitor(channel);

    const { nextState, effects } = reduceStreamHubState(channel.state, {
      type: "viewer_joined",
      viewerId,
      bufferedAmount: socket.bufferedAmount,
      nowMs: Date.now(),
      hasUpstream: channel.upstream !== null && mode === "media",
    });
    channel.state = nextState;
    this.applyEffects(channel, effects);
    if (channel.lastGeneration) {
      this.sendJsonToViewer(channel, viewerId, { type: "generation", ...channel.lastGeneration });
    }
    this.syncStreamMode(channel);

    try {
      await channel.queue.add(() => this.ensureUpstream(channel));
    } catch (err) {
      channel.viewerSockets.delete(viewerId);
      channel.viewerModes.delete(viewerId);
      this.syncStreamMode(channel);
      const { nextState: afterFail } = reduceStreamHubState(channel.state, {
        type: "viewer_left",
        viewerId,
      });
      channel.state = afterFail;
      if (channel.viewerSockets.size === 0) {
        if (channel.bufferTimer) {
          clearInterval(channel.bufferTimer);
          channel.bufferTimer = null;
        }
        if (channel.graceTimer) {
          clearTimeout(channel.graceTimer);
          channel.graceTimer = null;
        }
        this.channels.delete(channel.key);
      }
      throw err;
    }

    let detached = false;
    return async () => {
      if (detached) return;
      detached = true;
      this.evictViewer(channel, viewerId);
    };
  }

  async forwardJsonInput(
    pluginId: PluginId,
    deviceId: DeviceId,
    event: DeviceInputEvent,
  ): Promise<void> {
    const channel = this.channels.get(makeDeviceKey(pluginId, deviceId));
    const dispatch = async (ev: DeviceInputEvent) => {
      if (channel?.upstream?.handleInput) {
        await channel.upstream.handleInput(ev);
        return;
      }
      const driver = this.registry.getPlugin(pluginId);
      if (driver) await driver.sendInput(deviceId, [ev]);
    };
    if (channel) {
      await channel.inputQueue.enqueueJson(event, dispatch);
      return;
    }
    await dispatch(event);
  }

  async forwardBinaryInput(
    pluginId: PluginId,
    deviceId: DeviceId,
    packet: Uint8Array,
  ): Promise<void> {
    const channel = this.channels.get(makeDeviceKey(pluginId, deviceId));
    const acceptsBinary = this.registry.hasFeature(pluginId, OSP_FEATURES.BINARY_INPUT);
    if (acceptsBinary && channel?.upstream?.handleBinaryInput) {
      await channel.inputQueue.enqueueBinary(packet, async () => {
        await channel.upstream!.handleBinaryInput!(packet);
      });
      return;
    }
    const decoded = decodeBinaryInputPacket(packet);
    if (!decoded) return;
    let event: DeviceInputEvent | null = null;
    if (decoded.type === "touch") {
      const action = decoded.action === 0 ? "down" : decoded.action === 1 ? "up" : "move";
      event = { type: "pointer", action, x: decoded.nx, y: decoded.ny };
    } else if (decoded.type === "scroll") {
      event = { type: "scroll", x: decoded.nx, y: decoded.ny, deltaX: decoded.deltaX, deltaY: decoded.deltaY };
    } else if (decoded.type === "text") {
      event = { type: "text", text: decoded.text };
    } else if (decoded.type === "keycode") {
      const sysKey = ({ 3: "home", 4: "back", 66: "enter", 67: "backspace", 111: "escape", 187: "app_switch" } as const)[decoded.keycode];
      if (sysKey) event = { type: "system_key", key: sysKey };
    }
    if (!event) return;
    const driver = this.registry.getPlugin(pluginId);
    // External providers without `binary-input` receive fallback JSON over POST /input, never WS text.
    if (driver && driver.providerKind !== "in-process") {
      const send = (ev: DeviceInputEvent) => driver.sendInput(deviceId, [ev]).then(() => {});
      if (channel) await channel.inputQueue.enqueueJson(event, send);
      else await send(event);
      return;
    }
    await this.forwardJsonInput(pluginId, deviceId, event);
  }

  async forwardControl(
    pluginId: PluginId,
    deviceId: DeviceId,
    message: Record<string, unknown>,
  ): Promise<void> {
    const channel = this.channels.get(makeDeviceKey(pluginId, deviceId));
    if (!channel) return;
    if (message.type === "request_keyframe") {
      await channel.upstream?.requestKeyframe?.();
      return;
    }
    await channel.upstream?.handleControl?.(message);
  }

  broadcastJson(pluginId: PluginId, deviceId: DeviceId, message: Record<string, unknown>): void {
    const channel = this.channels.get(makeDeviceKey(pluginId, deviceId));
    if (!channel) return;
    for (const viewerId of [...channel.viewerSockets.keys()]) {
      this.sendJsonToViewer(channel, viewerId, message);
    }
  }

  getActiveViewerCount(pluginId: PluginId, deviceId: DeviceId): number {
    return this.channels.get(makeDeviceKey(pluginId, deviceId))?.viewerSockets.size ?? 0;
  }

  getActiveChannelCount(): number {
    return this.channels.size;
  }

  async teardownChannel(key: string): Promise<void> {
    const channel = this.channels.get(key);
    if (!channel) return;
    this.channels.delete(key);
    channel.inputQueue.clear();
    if (channel.graceTimer) clearTimeout(channel.graceTimer);
    if (channel.bufferTimer) clearInterval(channel.bufferTimer);
    await channel.queue.add(async () => {
      const upstream = channel.upstream;
      channel.upstream = null;
      await Promise.resolve(upstream?.close()).catch(() => {});
    });
  }

  async evictDevice(pluginId: PluginId, deviceId: DeviceId): Promise<void> {
    const key = makeDeviceKey(pluginId, deviceId);
    const channel = this.channels.get(key);
    if (!channel) return;
    for (const sock of channel.viewerSockets.values()) {
      safeCloseSocket(sock, 1000, "device evicted");
    }
    channel.viewerSockets.clear();
    channel.viewerModes.clear();
    channel.lastViewerDemand = null;
    await this.teardownChannel(key);
  }

  async evictPlugin(pluginId: string): Promise<void> {
    const targets = [...this.channels.values()].filter((ch) => ch.pluginId === pluginId);
    await Promise.allSettled(targets.map((ch) => this.evictDevice(ch.pluginId, ch.deviceId)));
  }

  async resetChannels(filter?: {
    pluginId?: string;
    onlyNonLoopback?: boolean;
    excludePluginIds?: ReadonlySet<string>;
  }): Promise<void> {
    const targets = [...this.channels.values()].filter((ch) => {
      if (ch.viewerSockets.size === 0) return false;
      if (filter?.pluginId && ch.pluginId !== filter.pluginId) return false;
      if (filter?.excludePluginIds?.has(ch.pluginId)) return false;
      if (!filter?.onlyNonLoopback) return true;
      const driver = this.registry.getPlugin(ch.pluginId);
      if (!driver) return false;
      const scope = driver.getDiscoveryState().devices.find((d) => d.id === ch.deviceId)?.transportScope;
      if (scope === "network") return true;
      if (scope === "local") return false;
      return !driver.isLoopback;
    });
    await Promise.allSettled(
      targets.map((ch) =>
        ch.queue.add(async () => {
          const old = ch.upstream;
          ch.upstream = null;
          ch.lastGeneration = null;
          await Promise.resolve(old?.close()).catch(() => {});
          // Clear GOP/tileLog/resolution while preserving all attached viewers in `awaiting`.
          ch.state = reduceStreamHubState(ch.state, { type: "upstream_reset" }).nextState;
          if (ch.viewerSockets.size > 0) {
            await this.ensureUpstream(ch);
          }
        }),
      ),
    );
  }

  async reconnectChannels(filter?: { onlyNonLoopback?: boolean }): Promise<void> {
    await this.resetChannels(filter);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.channels.keys()].map((k) => this.teardownChannel(k)));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
