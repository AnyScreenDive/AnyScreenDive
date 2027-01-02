import {
  type DeviceDTO,
  type DeviceInputEvent,
  type GenerationId,
  type InProcessPluginContext,
  isSafeSecretEnvName,
  OspPluginError,
  type OspStreamSink,
  parseDeviceId,
  parseGenerationId,
  parsePluginId,
} from "@anyscreendive/protocol";
import { z } from "zod";
import type { SharpFn } from "./compositor.ts";
import { DirtyRectStream } from "./dirty-rect-stream.ts";
import type { ModifierName } from "./keysym-map.ts";
import { isLoopbackHost, RfbClient } from "./rfb-client.ts";

export interface VncPluginOptions {
  /** Optional explicit screenshot-worker path (file path or file:// URL) for downstream bundlers. */
  workerPath?: string | URL;
  /** Optional sharp implementation for in-process composition without an external worker file. */
  sharpImpl?: SharpFn;
}

export const PLUGIN_ID = parsePluginId("vnc-remote-desktop");
export const READY_WAIT_TIMEOUT_MS = 2_500;
const INITIAL_GENERATION = parseGenerationId(1);
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8_000;
const SCREENSHOT_IDLE_RELEASE_MS = 10_000;

export const StoredInstanceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  hasPasswordSecret: z.boolean().default(false),
  passwordEnv: z.string().min(1).optional(),
  viewOnly: z.boolean().default(false),
  preferredWidth: z.number().int().min(320).max(3840).default(1920),
  preferredHeight: z.number().int().min(240).max(2160).default(1080),
  securityHint: z.string().optional(),
});
export type StoredInstance = z.infer<typeof StoredInstanceSchema>;

export const StoredInstancesFileSchema = z.object({
  instances: z.array(StoredInstanceSchema).default([]),
});

export class InstanceSession {
  readonly record: StoredInstance;
  readonly stream: DirtyRectStream;
  readonly sinks = new Set<OspStreamSink>();
  client: RfbClient | null = null;
  connectPromise: Promise<RfbClient> | null = null;
  leaseId: string | null = null;
  leaseExpiresAtMs = 0;
  width = 0;
  height = 0;
  generation: GenerationId = INITIAL_GENERATION;
  private firstFramePromise: Promise<void> | null = null;
  private resolveFirstFrame: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connectionEpoch = 0;
  private disposed = false;
  private readonly ctx: InProcessPluginContext;
  private readonly readSecret: (id: string) => Promise<string | undefined>;

  constructor(
    record: StoredInstance,
    ctx: InProcessPluginContext,
    readSecret: (id: string) => Promise<string | undefined>,
    pluginOptions: VncPluginOptions = {},
  ) {
    this.record = record;
    this.ctx = ctx;
    this.readSecret = readSecret;
    this.stream = new DirtyRectStream({
      workerPath: pluginOptions.workerPath,
      sharpImpl: pluginOptions.sharpImpl,
      onFrame: (packet) => {
        for (const sink of this.sinks) {
          try {
            sink.sendBinary(packet);
          } catch (err) {
            this.ctx.logger.warn(`[vnc:${record.id}] sink.sendBinary failed: ${String(err)}`);
          }
        }
      },
      onError: (err) => {
        this.ctx.logger.error(`[vnc:${record.id}] screenshot-worker error: ${err.message}`);
      },
      onRequestFullRefresh: () => {
        this.client?.requestRefresh(true);
      },
    });
  }

  private bumpGeneration(): void {
    this.generation = parseGenerationId(this.generation + 1);
    const ev = { type: "generation", generation: this.generation, width: this.width, height: this.height };
    for (const sink of this.sinks) {
      try {
        sink.sendJson(ev);
      } catch (err) {
        this.ctx.logger.warn(`[vnc:${this.record.id}] sink.sendJson failed: ${String(err)}`);
      }
    }
  }

  get isLeased(): boolean {
    return this.leaseId !== null && Date.now() < this.leaseExpiresAtMs;
  }

  cancelIdleRelease(): void {
    if (this.idleReleaseTimer !== null) {
      clearTimeout(this.idleReleaseTimer);
      this.idleReleaseTimer = null;
    }
  }

  scheduleIdleRelease(): void {
    this.cancelIdleRelease();
    if (this.disposed || this.sinks.size > 0 || this.isLeased) return;
    this.idleReleaseTimer = setTimeout(() => {
      this.idleReleaseTimer = null;
      if (this.disposed || this.sinks.size > 0 || this.isLeased) return;
      void this.disconnectRfbOnly();
    }, SCREENSHOT_IDLE_RELEASE_MS);
    this.idleReleaseTimer.unref?.();
  }

  get isConnected(): boolean {
    return this.client?.isReady === true;
  }

  toDeviceDTO(): DeviceDTO {
    const isLeased = this.leaseId !== null && Date.now() < this.leaseExpiresAtMs;
    const inputs: DeviceDTO["capabilities"]["inputs"] = this.record.viewOnly
      ? []
      : ["mouse", "hover", "scroll", "keyboard", "shortcut", "clipboard", "system_keys", "resize"];
    const meta: Record<string, unknown> = {
      host: this.record.host,
      port: this.record.port,
      viewOnly: this.record.viewOnly,
      preferredWidth: this.record.preferredWidth,
      preferredHeight: this.record.preferredHeight,
    };
    if (this.record.hasPasswordSecret) {
      meta.password = { hasValue: true };
    }
    if (this.record.passwordEnv) {
      meta.passwordEnv = this.record.passwordEnv;
    }
    if (this.record.securityHint) {
      meta.securityHint = this.record.securityHint;
    }
    return {
      id: parseDeviceId(this.record.id),
      pluginId: PLUGIN_ID,
      name: this.width > 0 && this.height > 0 ? `${this.record.name} (${this.width}x${this.height})` : this.record.name,
      platform: "desktop",
      transportScope: isLoopbackHost(this.record.host) ? "local" : "network",
      state: isLeased ? "leased" : "available",
      deletable: true,
      capabilities: {
        platform: "desktop",
        codecs: ["dirty-rect", "jpeg"],
        inputs,
        nativeWidth: this.width,
        nativeHeight: this.height,
      },
      meta,
    };
  }

  private async resolvePassword(): Promise<string | undefined> {
    if (this.record.passwordEnv) {
      if (!isSafeSecretEnvName(this.record.passwordEnv)) {
        this.ctx.logger.warn(
          `[vnc:${this.record.id}] Refusing disallowed passwordEnv "${this.record.passwordEnv}"`,
        );
        return undefined;
      }
      return process.env[this.record.passwordEnv];
    }
    if (this.record.hasPasswordSecret) {
      return this.readSecret(this.record.id);
    }
    return undefined;
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.sinks.size === 0 || this.reconnectTimer !== null) return;
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempts);
    const delayMs = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 8);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.sinks.size === 0 || this.client?.isReady) return;
      void this.ensureConnected().catch((err) => {
        this.ctx.logger.warn(`[vnc:${this.record.id}] reconnect attempt failed: ${String(err)}`);
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async ensureConnected(signal?: AbortSignal): Promise<RfbClient> {
    if (this.disposed) {
      throw new OspPluginError({
        status: 503,
        errorCode: "DEVICE_NOT_READY",
        message: `VNC device "${this.record.id}" is disposed`,
      });
    }
    this.cancelReconnect();
    this.cancelIdleRelease();
    if (this.client?.isReady) return this.client;
    if (this.connectPromise) {
      const client = await this.connectPromise;
      await client.waitUntilReady(READY_WAIT_TIMEOUT_MS, signal);
      return client;
    }
    const connEpoch = ++this.connectionEpoch;
    const promise = (async () => {
      const password = await this.resolvePassword();
      this.firstFramePromise = new Promise<void>((resolve) => {
        this.resolveFirstFrame = resolve;
      });
      const client = new RfbClient({
        host: this.record.host,
        port: this.record.port,
        password,
        viewOnly: this.record.viewOnly,
        preferredWidth: this.record.preferredWidth,
        preferredHeight: this.record.preferredHeight,
        securityHint: this.record.securityHint,
        logger: this.ctx.logger,
        onUpdate: async (update) => {
          if (connEpoch !== this.connectionEpoch) return;
          try {
            await this.stream.pushUpdate(update);
            if (connEpoch !== this.connectionEpoch) return;
            this.resolveFirstFrame?.();
            this.resolveFirstFrame = null;
          } catch (err) {
            this.ctx.logger.error(`[vnc:${this.record.id}] tile encode failed: ${String(err)}`);
          }
        },
        onResize: (w, h, isClientResize) => {
          if (connEpoch !== this.connectionEpoch) return;
          this.width = w;
          this.height = h;
          this.stream.emitSession(w, h, isClientResize);
          this.bumpGeneration();
        },
        onClose: (err) => {
          if (this.client === client) this.client = null;
          // Ignore stale closes from a superseded connection so they cannot kill a newer worker.
          if (connEpoch !== this.connectionEpoch) return;
          this.resolveFirstFrame?.();
          this.resolveFirstFrame = null;
          this.firstFramePromise = null;
          void this.stream.releaseWorker();
          if (this.sinks.size > 0 && !this.disposed) {
            if (err) {
              this.ctx.logger.warn(
                `[vnc:${this.record.id}] RFB disconnected: ${err.message}; scheduling reconnect`,
              );
            }
            this.scheduleReconnect();
          }
        },
      });
      this.client = client;
      const init = await client.connect(signal);
      if (connEpoch !== this.connectionEpoch) {
        await client.dispose();
        throw new OspPluginError({
          status: 503,
          errorCode: "DEVICE_NOT_READY",
          message: `VNC connection superseded for "${this.record.id}"`,
        });
      }
      this.reconnectAttempts = 0;
      this.width = init.width;
      this.height = init.height;
      this.stream.emitSession(init.width, init.height, false);
      return client;
    })();
    this.connectPromise = promise;
    try {
      return await promise;
    } catch (err) {
      if (connEpoch === this.connectionEpoch) {
        this.client = null;
        if (this.sinks.size > 0 && !this.disposed) {
          this.scheduleReconnect();
        }
      }
      throw err;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
    }
  }

  async reconnect(signal?: AbortSignal): Promise<{ width: number; height: number }> {
    this.connectionEpoch += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.client;
    const inflight = this.connectPromise;
    this.client = null;
    this.connectPromise = null;
    await Promise.allSettled([prev?.dispose(), inflight?.catch(() => {})]);
    const next = await this.ensureConnected(signal);
    this.bumpGeneration();
    next.requestRefresh(true);
    return { width: next.width, height: next.height };
  }

  async waitForFirstFrame(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.firstFramePromise || !this.resolveFirstFrame) return;
    const waitSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(waitSignal.reason ?? new Error("Timed out waiting for initial VNC frame"));
      waitSignal.addEventListener("abort", onAbort, { once: true });
      this.firstFramePromise!.then(() => {
        waitSignal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  async disconnectRfbOnly(): Promise<void> {
    this.connectionEpoch += 1;
    this.cancelReconnect();
    this.cancelIdleRelease();
    const prev = this.client;
    this.client = null;
    this.connectPromise = null;
    this.resolveFirstFrame?.();
    this.resolveFirstFrame = null;
    this.firstFramePromise = null;
    await prev?.dispose();
    await this.stream.releaseWorker();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelReconnect();
    for (const sink of this.sinks) {
      try {
        sink.close(1001, "VNC instance removed");
      } catch {
        // Best-effort sink close during teardown.
      }
    }
    this.sinks.clear();
    await this.disconnectRfbOnly();
    await this.stream.dispose();
  }
}

function waitWithSignal(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Wait aborted" }),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, durationMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Wait aborted" }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function applyInputEvent(
  client: RfbClient,
  event: DeviceInputEvent,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Input aborted" });
  }
  switch (event.type) {
    case "pointer": {
      const modifiers = Array.isArray((event as { readonly modifiers?: readonly ModifierName[] }).modifiers)
        ? (event as { readonly modifiers?: readonly ModifierName[] }).modifiers
        : undefined;
      await client.sendPointer(event.action, event.x, event.y, event.button ?? "left", signal, modifiers);
      return;
    }
    case "scroll":
      await client.sendScroll(event.x, event.y, event.deltaX, event.deltaY, signal);
      return;
    case "key":
      await client.sendKey(event.key, event.action ?? "press", event.modifiers ?? [], signal);
      return;
    case "text":
      await client.sendText(event.text, signal);
      return;
    case "system_key":
      await client.sendSystemKey(event.key, signal);
      return;
    case "clipboard":
      await client.sendClipboard(event.text, event.paste ?? false, signal);
      return;
    case "resize":
      await client.setDesktopSize(event.width, event.height, { isClientResize: true, signal });
      return;
    case "wait":
      await waitWithSignal(event.durationMs, signal);
      return;
  }
}
