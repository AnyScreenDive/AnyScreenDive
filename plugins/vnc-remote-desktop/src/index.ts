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
  type InstanceConfig,
  isSafeSecretEnvName,
  normalizeScreenshotOptions,
  OSP_FEATURES,
  OSP_VERSION,
  type OspCallOptions,
  type OspDevicePlugin,
  type OspManifest,
  OspPluginError,
  type OspStreamSession,
  type OspStreamSink,
  parseDeviceId,
  type ScreenshotOptions,
  toIsoTimestampUtc,
  type ToolCallRequest,
  type ToolCallResponse,
  type ToolkitSpec,
  validateInstanceConfig,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { DirtyRectStream, type DirtyRectStreamOptions } from "./dirty-rect-stream.ts";
import {
  applyInputEvent,
  InstanceSession,
  PLUGIN_ID,
  READY_WAIT_TIMEOUT_MS,
  type StoredInstance,
  StoredInstancesFileSchema,
  type VncPluginOptions,
} from "./instance-session.ts";
import { resolveBinaryKeyInput } from "./keysym-map.ts";
import { isLoopbackHost, type RfbClient } from "./rfb-client.ts";
import { executeVncTool, VNC_TOOLKIT_ID, VNC_TOOLKIT_MANIFEST } from "./tools.ts";

export { DirtyRectStream, type DirtyRectStreamOptions, type VncPluginOptions };

const PLUGIN_VERSION = "1.0.0";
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
    try {
      const raw = JSON.parse(await readFile(instancesFile, "utf8"));
      const parsed = StoredInstancesFileSchema.safeParse(raw);
      if (parsed.success) {
        for (const rec of parsed.data.instances) {
          instances.set(rec.id, new InstanceSession(rec, ctx, readSecret, pluginOptions));
        }
      } else {
        ctx.logger.warn(
          `[vnc] Invalid instances.json schema (${parsed.error.message}); starting with empty instance list`,
        );
      }
    } catch (err) {
      ctx.logger.warn(
        `[vnc] Failed to load instances.json (${err instanceof Error ? err.message : String(err)}); starting with empty instance list`,
      );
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

    async screenshot(deviceId: DeviceId, options?: ScreenshotOptions): Promise<DeviceScreenshotResponse> {
      const session = getSession(deviceId);
      const norm = normalizeScreenshotOptions(options);
      try {
        await session.ensureConnected(options?.signal);
        await session.waitForFirstFrame(READY_WAIT_TIMEOUT_MS, options?.signal);
        const shot = await session.stream.captureScreenshot(norm.quality ?? 82, options?.signal, norm.maxEdge);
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
      } finally {
        session.scheduleIdleRelease();
      }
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
