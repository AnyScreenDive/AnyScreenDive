import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CreateInProcessPlugin,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTextPacket,
  decodeBinaryTouchPacket,
  type DeviceDTO,
  type DeviceId,
  type DeviceInputEvent,
  type DeviceInputResponse,
  type DeviceLeaseRequest,
  type DeviceLeaseResponse,
  type DeviceScreenshotResponse,
  type GenerationId,
  type InProcessPluginContext,
  type InstanceConfig,
  isSafeSecretEnvName,
  OSP_FEATURES,
  OSP_VERSION,
  type OspCallOptions,
  type OspDevicePlugin,
  type OspManifest,
  OspPluginError,
  type OspStreamSession,
  type OspStreamSink,
  parseDeviceId,
  parseGenerationId,
  parsePluginId,
  toIsoTimestampUtc,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
  validateInstanceConfig,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import type { SharpFn } from "./compositor.ts";
import { DirtyRectStream, type DirtyRectStreamOptions } from "./dirty-rect-stream.ts";
import { type ModifierName, resolveBinaryKeyInput } from "./keysym-map.ts";
import { isLoopbackHost, RfbClient } from "./rfb-client.ts";
import { executeVncTool, VNC_TOOLKIT_ID, VNC_TOOLKIT_MANIFEST } from "./tools.ts";

export { DirtyRectStream, type DirtyRectStreamOptions };

export interface VncPluginOptions {
  /** Optional explicit screenshot-worker path (file path or file:// URL) for downstream bundlers. */
  workerPath?: string | URL;
  /** Optional sharp implementation for in-process composition without an external worker file. */
  sharpImpl?: SharpFn;
}

const PLUGIN_ID = parsePluginId("vnc-remote-desktop");
const PLUGIN_VERSION = "1.0.0";
const READY_WAIT_TIMEOUT_MS = 2_500;
const INITIAL_GENERATION = parseGenerationId(1);
const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

const INSTANCE_CONFIG_SCHEMA: InstanceConfig = {
  type: "object",
  required: ["name", "host", "port"],
  properties: {
    name: { type: "string", title: "Display Name", minLength: 1, maxLength: 120 },
    host: { type: "string", format: "hostname", title: "VNC Host" },
    port: { type: "number", default: 5900, minimum: 1, maximum: 65535, title: "TCP Port" },
    password: {
      type: "string",
      format: "secret",
      title: "VNC Password",
      "x-envAlternative": "passwordEnv",
    },
    viewOnly: { type: "boolean", default: false, title: "View Only" },
    preferredWidth: {
      type: "number",
      default: 1920,
      minimum: 320,
      maximum: 3840,
      title: "Preferred Width",
    },
    preferredHeight: {
      type: "number",
      default: 1080,
      minimum: 240,
      maximum: 2160,
      title: "Preferred Height",
    },
    securityHint: {
      type: "string",
      title: "Security Hint (e.g. ssh-tunnel)",
      maxLength: 120,
    },
  },
};

const StoredInstanceSchema = z.object({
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
type StoredInstance = z.infer<typeof StoredInstanceSchema>;

const StoredInstancesFileSchema = z.object({
  instances: z.array(StoredInstanceSchema).default([]),
});

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8_000;
const SCREENSHOT_IDLE_RELEASE_MS = 10_000;

function makeInstanceId(name: string): DeviceId {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomBytes(3).toString("hex");
  return parseDeviceId(slug ? `${slug}-${suffix}` : `vnc-${suffix}`);
}

function assertSafeSecretId(id: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id.includes("..")) {
    throw new OspPluginError({
      status: 400,
      errorCode: "INVALID_DEVICE_ID",
      message: `Unsafe device id for secret lookup: ${id}`,
    });
  }
  return id;
}

class InstanceSession {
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
      try { sink.sendJson(ev); } catch (err) { this.ctx.logger.warn(`[vnc:${this.record.id}] sink.sendJson failed: ${String(err)}`); }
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
        onUpdate: (update) => {
          if (connEpoch !== this.connectionEpoch) return;
          void this.stream
            .pushUpdate(update)
            .then(() => {
              if (connEpoch !== this.connectionEpoch) return;
              this.resolveFirstFrame?.();
              this.resolveFirstFrame = null;
            })
            .catch((err) => {
              this.ctx.logger.error(`[vnc:${this.record.id}] tile encode failed: ${String(err)}`);
            });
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
              this.ctx.logger.warn(`[vnc:${this.record.id}] RFB disconnected: ${err.message}; scheduling reconnect`);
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

async function applyInputEvent(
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

export function createVncPlugin(pluginOptions: VncPluginOptions = {}): CreateInProcessPlugin {
  return async (ctx): Promise<OspDevicePlugin> => {
  const instancesFile = join(ctx.dataDir, "instances.json");
  const secretsDir = join(ctx.dataDir, "secrets");
  const instances = new Map<string, InstanceSession>();
  const disposables = new AsyncDisposableStack();

  await mkdir(ctx.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(secretsDir, { recursive: true, mode: 0o700 });

  const secretPath = (id: string) => join(secretsDir, `${assertSafeSecretId(id)}.secret`);

  const readSecret = async (id: string): Promise<string | undefined> => {
    const file = secretPath(id);
    if (!existsSync(file)) return undefined;
    return readFile(file, "utf8");
  };

  const writeSecret = async (id: string, value: string): Promise<void> => {
    await mkdir(secretsDir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(secretPath(id), value, { encoding: "utf8", mode: 0o600 });
  };

  const persistQueue = new PQueue({ concurrency: 1 });
  const persistInstances = (): Promise<void> =>
    persistQueue.add(async () => {
      const payload = { instances: Array.from(instances.values(), (s) => s.record) };
      await writeFileAtomic(instancesFile, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    });

  if (existsSync(instancesFile)) {
    const raw = JSON.parse(await readFile(instancesFile, "utf8"));
    const parsed = StoredInstancesFileSchema.parse(raw);
    for (const rec of parsed.instances) {
      instances.set(rec.id, new InstanceSession(rec, ctx, readSecret, pluginOptions));
    }
  }

  if (ctx.onHostResume) {
    const offResume = ctx.onHostResume(async ({ reason }) => {
      for (const session of instances.values()) {
        if (!session.isConnected && session.sinks.size === 0) continue;
        if (reason === "network_shift" && isLoopbackHost(session.record.host)) continue;
        await session.reconnect().catch((err) => {
          ctx.logger.warn(`[vnc:${session.record.id}] resume reconnect failed: ${String(err)}`);
        });
      }
    });
    disposables.defer(offResume);
  }

  const getSession = (deviceId: string): InstanceSession => {
    const session = instances.get(deviceId);
    if (!session) {
      throw new OspPluginError({
        status: 404,
        errorCode: "DEVICE_NOT_FOUND",
        message: `VNC device "${deviceId}" not found`,
      });
    }
    return session;
  };

  const manifest: OspManifest = {
    ospVersion: OSP_VERSION,
    pluginId: PLUGIN_ID,
    name: "VNC Remote Desktop",
    version: PLUGIN_VERSION,
    providerKind: "in-process",
    features: [OSP_FEATURES.INSTANCE_CRUD, OSP_FEATURES.BINARY_INPUT],
    skillsDir: SKILLS_DIR,
    instanceConfigSchema: INSTANCE_CONFIG_SCHEMA,
  };

  let stopped = false;

  return {
    manifest,

    async listDevices(): Promise<DeviceDTO[]> {
      return Array.from(instances.values(), (s) => s.toDeviceDTO());
    },

    async lease(deviceId: DeviceId, req: DeviceLeaseRequest): Promise<DeviceLeaseResponse> {
      const session = getSession(deviceId);
      session.cancelIdleRelease?.();
      const ttl = req.ttlSeconds ?? 120;
      session.leaseId ??= `vnc-lease-${randomBytes(6).toString("hex")}`;
      session.leaseExpiresAtMs = Date.now() + ttl * 1000;
      return {
        ok: true,
        leaseId: session.leaseId,
        expiresAt: toIsoTimestampUtc(session.leaseExpiresAtMs),
      };
    },

    async releaseLease(deviceId: DeviceId): Promise<void> {
      const session = instances.get(deviceId);
      if (!session) return;
      session.leaseId = null;
      session.leaseExpiresAtMs = 0;
      if (session.sinks.size === 0) {
        await session.disconnectRfbOnly();
      }
    },

    async createDevice(rawConfig: Record<string, unknown>): Promise<DeviceDTO> {
      const checked = validateInstanceConfig(INSTANCE_CONFIG_SCHEMA, rawConfig);
      if (!checked.ok) {
        throw new OspPluginError({
          status: 400,
          errorCode: "INVALID_INSTANCE_CONFIG",
          message: "Invalid VNC instance configuration",
          fieldErrors: checked.fieldErrors,
        });
      }
      const { name, host, port } = { name: String(checked.value.name).trim(), host: String(checked.value.host).trim(), port: Number(checked.value.port) };
      const viewOnly = Boolean(checked.value.viewOnly ?? false);
      const preferredWidth = Number(checked.value.preferredWidth ?? 1920);
      const preferredHeight = Number(checked.value.preferredHeight ?? 1080);
      const securityHint = typeof checked.value.securityHint === "string" && checked.value.securityHint.trim() ? checked.value.securityHint.trim() : undefined;
      const passwordEnv = typeof checked.value.passwordEnv === "string" && checked.value.passwordEnv.trim() ? checked.value.passwordEnv.trim() : undefined;
      if (passwordEnv && !isSafeSecretEnvName(passwordEnv)) {
        throw new OspPluginError({
          status: 400,
          errorCode: "INVALID_INSTANCE_CONFIG",
          message: "Invalid VNC instance configuration",
          fieldErrors: { passwordEnv: "Disallowed environment variable name" },
        });
      }
      const passwordPlain = typeof checked.value.password === "string" && checked.value.password.length > 0 ? checked.value.password : undefined;

      const id = makeInstanceId(name);
      const hasPasswordSecret = Boolean(!passwordEnv && passwordPlain);
      if (hasPasswordSecret && passwordPlain) {
        await writeSecret(id, passwordPlain);
      }

      const record: StoredInstance = {
        id,
        name,
        host,
        port,
        hasPasswordSecret,
        ...(passwordEnv ? { passwordEnv } : {}),
        viewOnly,
        preferredWidth,
        preferredHeight,
        ...(securityHint ? { securityHint } : {}),
      };
      const session = new InstanceSession(record, ctx, readSecret, pluginOptions);
      instances.set(id, session);
      try {
        await persistInstances();
      } catch (err) {
        instances.delete(id);
        await session.dispose();
        if (hasPasswordSecret) await rm(secretPath(id), { force: true });
        throw err;
      }
      return session.toDeviceDTO();
    },

    async deleteDevice(deviceId: DeviceId): Promise<void> {
      const session = instances.get(deviceId);
      if (!session) return;
      instances.delete(deviceId);
      await session.dispose();
      await rm(secretPath(deviceId), { force: true });
      await persistInstances();
    },

    async screenshot(deviceId: DeviceId, options?: OspCallOptions): Promise<DeviceScreenshotResponse> {
      const session = getSession(deviceId);
      await session.ensureConnected(options?.signal);
      await session.waitForFirstFrame(READY_WAIT_TIMEOUT_MS, options?.signal);
      const shot = await session.stream.captureScreenshot(82, options?.signal);
      session.scheduleIdleRelease();
      return {
        ok: true,
        mimeType: "image/jpeg",
        width: shot.width,
        height: shot.height,
        timestampMs: Date.now(),
        generation: session.generation,
        meta: { host: session.record.host, port: session.record.port },
        dataBase64: Buffer.from(shot.data).toString("base64"),
      };
    },

    async sendInput(
      deviceId: DeviceId,
      events: DeviceInputEvent[],
      expectedGeneration?: GenerationId,
      options?: OspCallOptions,
    ): Promise<DeviceInputResponse> {
      const session = getSession(deviceId);
      if (
        expectedGeneration !== undefined &&
        expectedGeneration >= 1 &&
        expectedGeneration !== session.generation
      ) {
        throw new OspPluginError({
          status: 409,
          errorCode: "STALE_TARGET_GENERATION",
          message: "Target generation mismatch",
          generation: session.generation,
        });
      }
      const client = await session.ensureConnected(options?.signal);
      for (const ev of events) {
        await applyInputEvent(client, ev, options?.signal);
      }
      return { ok: true, generation: session.generation };
    },

    async listTools(): Promise<ToolkitSpec[]> {
      return [VNC_TOOLKIT_MANIFEST];
    },

    async callTool(
      deviceId: DeviceId,
      toolkitId: string,
      toolName: string,
      req: ToolCallRequest,
      options?: OspCallOptions,
    ): Promise<ToolCallResponse> {
      if (toolkitId !== VNC_TOOLKIT_ID) {
        return { ok: false, summary: `Unknown toolkit "${toolkitId}"`, error: "UNKNOWN_TOOLKIT", fatal: false };
      }
      const session = getSession(deviceId);
      const effGen = req.expectedGeneration ?? req.generation;
      if (effGen !== undefined && effGen >= 1 && effGen !== session.generation) {
        throw new OspPluginError({
          status: 409,
          errorCode: "STALE_TARGET_GENERATION",
          message: "Target generation mismatch",
          generation: session.generation,
        });
      }
      return executeVncTool(
        toolName,
        req.args ?? {},
        {
          ensureClient: (sig) => session.ensureConnected(sig),
          reconnect: (sig) => session.reconnect(sig),
        },
        options?.signal,
      );
    },

    async openStream(
      deviceId: DeviceId,
      sink: OspStreamSink,
      options?: OspCallOptions,
    ): Promise<OspStreamSession> {
      const session = getSession(deviceId);
      let startupAborted = false;
      const closeSinkAborted = () => {
        if (startupAborted) return;
        startupAborted = true;
        try {
          sink.close(1001, "aborted");
        } catch {
          // Best-effort sink close on startup abort.
        }
      };
      if (options?.signal?.aborted) {
        closeSinkAborted();
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream open aborted" });
      }
      const onStartupAbort = () => {
        session.sinks.delete(sink);
        closeSinkAborted();
      };
      options?.signal?.addEventListener("abort", onStartupAbort, { once: true });

      const wasReady = session.isConnected;
      session.sinks.add(sink);
      let client: RfbClient;
      try {
        client = await session.ensureConnected(options?.signal);
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "Stream open aborted" });
        }
      } catch (err) {
        session.sinks.delete(sink);
        if (options?.signal?.aborted) closeSinkAborted();
        throw err;
      } finally {
        // Detach startup abort listener once openStream settles so late timeouts never kill live streams.
        options?.signal?.removeEventListener("abort", onStartupAbort);
      }

      if (wasReady) {
        // Already-connected session: emit fresh Session header + non-incremental REFRESH batch
        session.stream.emitSession(client.width, client.height, false);
        client.requestRefresh(true);
      }

      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        session.sinks.delete(sink);
        const leased = session.leaseId !== null && Date.now() < session.leaseExpiresAtMs;
        if (session.sinks.size === 0 && !leased) {
          await session.disconnectRfbOnly();
        }
      };

      return {
        async handleInput(event, opts) {
          const active = await session.ensureConnected(opts?.signal);
          await applyInputEvent(active, event, opts?.signal);
        },
        async handleBinaryInput(packet, opts) {
          const active = await session.ensureConnected(opts?.signal);
          const textPkt = decodeBinaryTextPacket(packet);
          if (textPkt !== null) {
            if (textPkt.text.length > 0) await active.sendText(textPkt.text, opts?.signal);
            return;
          }
          const touch = decodeBinaryTouchPacket(packet);
          if (touch) {
            const action = touch.action === 0 ? "down" : touch.action === 1 ? "up" : "move";
            await active.sendPointer(action, touch.nx, touch.ny, "left", opts?.signal);
            return;
          }
          const scroll = decodeBinaryScrollPacket(packet);
          if (scroll) {
            await active.sendScroll(scroll.nx, scroll.ny, scroll.deltaX, scroll.deltaY, opts?.signal);
            return;
          }
          const key = decodeBinaryKeyPacket(packet);
          if (key) {
            const sysKey = resolveBinaryKeyInput(key.keycode);
            if (sysKey !== null) {
              await active.sendSystemKey(sysKey, opts?.signal);
            }
          }
        },
        async handleControl(msg) {
          if (msg.type === "request_keyframe") {
            session.client?.requestRefresh(true);
          }
        },
        async requestKeyframe() {
          session.client?.requestRefresh(true);
        },
        close,
      };
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await disposables.disposeAsync();
      await Promise.allSettled(Array.from(instances.values(), (s) => s.dispose()));
      instances.clear();
    },
  };
  };
}

const createPlugin: CreateInProcessPlugin = createVncPlugin();
export default createPlugin;
