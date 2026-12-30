import type { Hono } from "hono";
import {
  DeviceInputEventSchema,
  type BuildChannel,
  type CapabilitiesSnapshot,
  type DeviceId,
  type PluginId,
} from "@anyscreendive/protocol";
import { buildCapabilitiesSnapshot } from "../config/capabilities.ts";
import type { CorePaths } from "../config/paths.ts";
import { detectRuntimes } from "../config/runtimes.ts";
import type { SettingsStore } from "../config/settings.ts";
import { DeviceStreamHub } from "../media/stream-hub.ts";
import { SessionRegistry } from "../pi/session-controller.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { SkydiveChildRegistryHook } from "../skydive/runner.ts";
import type { CoreLogger } from "../shared/utils.ts";
import { ChildRegistry, probeProcessStartToken } from "./child-registry.ts";
import { HostEventsDetector } from "./host-events.ts";
import { createTaskStore, registerChatTaskRoutes, type TaskStore } from "./routes-chat-tasks.ts";
import { registerDeviceRoutes } from "./routes-devices.ts";
import { registerSystemRoutes, type CoreLogEntry } from "./routes-system.ts";
import type { CoreWsHub } from "./ws-hub.ts";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";

export interface CoreRuntimeOptions {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly channel: BuildChannel;
  readonly bindHost: string;
  readonly coreVersion: string;
  readonly coreBuild: string;
  readonly token: string;
  readonly settingsStore: SettingsStore;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly wsHub: CoreWsHub;
  readonly logger: CoreLogger;
  readonly getPort: () => number;
  readonly onActivity?: () => void;
}

export class CoreRuntime implements AsyncDisposable {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly settingsStore: SettingsStore;
  readonly logger: CoreLogger;
  readonly childRegistry: ChildRegistry;
  readonly hostEvents: HostEventsDetector;
  readonly pluginRegistry: PluginRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly streamHub: DeviceStreamHub;
  readonly sessionRegistry: SessionRegistry;
  readonly tasks: TaskStore = createTaskStore();
  private readonly opts: CoreRuntimeOptions;
  private cachedRuntimes: Awaited<ReturnType<typeof detectRuntimes>> | null = null;
  private allowedRemoteHosts: readonly string[] = [];
  private unsubscribeHostEvents: (() => void) | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private readonly recentLogs: CoreLogEntry[] = [];
  private nextLogId = 1;

  constructor(opts: CoreRuntimeOptions) {
    this.opts = opts;
    this.paths = opts.paths;
    this.repoRoot = opts.repoRoot;
    this.settingsStore = opts.settingsStore;
    this.logger = opts.logger;

    this.childRegistry = new ChildRegistry(opts.paths.dataRoot);
    this.hostEvents = new HostEventsDetector();
    this.toolDispatcher = new ToolDispatcher();
    this.sessionRegistry = new SessionRegistry();

    this.unsubscribeSettings = opts.settingsStore.onChange((settings) => {
      this.allowedRemoteHosts = [...settings.allowedRemotePluginHosts];
      opts.wsHub.broadcastControl({ type: "capabilities_changed" });
    });
    void this.refreshAllowedRemoteHosts();

    this.pluginRegistry = new PluginRegistry({
      paths: opts.paths,
      repoRoot: opts.repoRoot,
      logger: opts.logger,
      getAllowedRemoteHosts: () => this.allowedRemoteHosts,
      hooks: {
        onChildSpawned: async (rec) => {
          // Omit caller-supplied epoch timestamp so ChildRegistry probes OS startToken (lstart / CreationDate).
          await this.childRegistry.registerProcess({
            pid: rec.pid,
            pgid: rec.pgid ?? undefined,
            kind: rec.kind,
            command: `spawn-provider:${rec.pluginId}`,
          });
        },
        onChildExited: async (pid) => {
          await this.childRegistry.unregisterProcess(pid);
        },
        onDeviceEvicted: (pluginId, deviceId) => {
          void this.streamHub.evictDevice(pluginId, deviceId);
          opts.wsHub.broadcastControl({ type: "devices_changed", pluginId });
        },
        onDevicesUpdated: (pluginId) => {
          opts.wsHub.broadcastControl({ type: "devices_changed", pluginId });
        },
        onPluginStatusChanged: (pluginId, status) => {
          if (status === "failed" || status === "stopped") {
            void this.streamHub.evictPlugin(pluginId);
          }
          this.recordLog(status === "failed" ? "error" : "info", "plugin", `${pluginId} status -> ${status}`);
          opts.wsHub.broadcastControl({ type: "plugins_changed", pluginId, status });
        },
        onReadyAfterRestart: (pluginId) => {
          void this.streamHub.resetChannels({ pluginId });
        },
        onPluginUnregistered: (pluginId) => {
          void this.streamHub.evictPlugin(pluginId);
        },
      },
    });
    this.streamHub = new DeviceStreamHub(this.pluginRegistry);

    this.unsubscribeHostEvents = this.hostEvents.subscribe(async (ev) => {
      this.recordLog("info", "host", `Host event '${ev.reason}' detected — reconciling plugins and streams`);
      opts.logger.info(`Host event '${ev.reason}' detected — reconciling plugins and streams`);
      await this.pluginRegistry.notifyHostResume({ reason: ev.reason });
      await this.streamHub.resetChannels(
        ev.reason === "network_shift" ? { onlyNonLoopback: true } : undefined,
      );
    });

    opts.wsHub.setHandlers({
      onStreamConnection: (ws, pluginId, deviceId) => {
        let detach: (() => Promise<void>) | null = null;
        let wsClosed = false;
        let leaseAcquired = false;
        let released = false;
        const pId = pluginId as PluginId;
        const dId = deviceId as DeviceId;
        const releaseStreamLease = () => {
          if (!leaseAcquired || released) return;
          released = true;
          void this.pluginRegistry.getPlugin(pId)?.releaseActiveLease(dId).catch(() => {});
        };
        void this.streamHub
          .attachViewer(pId, dId, {
            get bufferedAmount() {
              return ws.bufferedAmount;
            },
            sendBinary: (data) => {
              if (ws.readyState === ws.OPEN) ws.send(data, { binary: true });
            },
            sendJson: (payload) => {
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
            },
            close: (code, reason) => {
              if (ws.readyState === ws.OPEN) ws.close(code, reason);
            },
          })
          .then(async (fn) => {
            if (wsClosed) {
              await fn();
              return;
            }
            detach = fn;
            const driver = this.pluginRegistry.getPlugin(pId);
            if (driver) {
              await driver.ensureLease(dId, { source: "stream" }).then(
                () => {
                  leaseAcquired = true;
                  if (wsClosed) releaseStreamLease();
                },
                (err) => {
                  opts.logger.warn(
                    `Stream lease acquire failed for ${pluginId}/${deviceId}: ${err instanceof Error ? err.message : String(err)}`,
                  );
                },
              );
            }
          })
          .catch((err) => {
            opts.logger.warn(`Stream attach failed for ${pluginId}/${deviceId}: ${err instanceof Error ? err.message : String(err)}`);
            if (ws.readyState === ws.OPEN) ws.close(1011, "Stream unavailable");
          });

        ws.on("message", (raw, isBinary) => {
          opts.onActivity?.();
          if (isBinary) {
            const bytes = Buffer.isBuffer(raw)
              ? raw
              : Array.isArray(raw)
                ? Buffer.concat(raw)
                : Buffer.from(raw);
            void this.streamHub.forwardBinaryInput(pId, dId, bytes);
            return;
          }
          try {
            const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
            if (parsed.type === "request_keyframe") {
              void this.streamHub.forwardControl(pId, dId, parsed);
              return;
            }
            const ev = DeviceInputEventSchema.safeParse(parsed);
            if (ev.success) {
              void this.streamHub.forwardJsonInput(pId, dId, ev.data);
            }
          } catch {
            // Ignore malformed client text frames.
          }
        });

        ws.once("close", () => {
          wsClosed = true;
          releaseStreamLease();
          void detach?.();
        });
      },
    });
  }

  getActiveTaskCount(): number {
    return this.tasks.running.size;
  }

  getActiveLeaseCount(): number {
    return this.pluginRegistry.getActiveLeaseCount();
  }

  recordLog(level: CoreLogEntry["level"], category: string, message: string): void {
    this.recentLogs.push({
      id: this.nextLogId++,
      ts: toIsoTimestampUtc(Date.now()),
      level,
      category,
      message,
    });
    if (this.recentLogs.length > 500) {
      this.recentLogs.splice(0, this.recentLogs.length - 500);
    }
  }

  getRecentLogs(limit = 100): CoreLogEntry[] {
    const safeLimit = Math.max(1, Math.min(500, limit));
    return this.recentLogs.slice(-safeLimit);
  }

  getChildRegistryHook(): SkydiveChildRegistryHook {
    return {
      register: async (entry) => {
        await this.childRegistry.registerProcess({
          pid: entry.pid,
          pgid: entry.pgid,
          kind: entry.kind,
          command: `skydive:${entry.cmdHash}`,
          startToken: entry.startToken,
        });
      },
      unregister: async (pid) => {
        await this.childRegistry.unregisterProcess(pid);
      },
      probeStartToken: async (pid) => {
        const res = await probeProcessStartToken(pid);
        return res.status === "alive" ? res.startToken : "unknown";
      },
    };
  }

  async getCapabilities(): Promise<CapabilitiesSnapshot> {
    this.cachedRuntimes ??= await detectRuntimes({ repoRoot: this.repoRoot });
    const settings = await this.settingsStore.load();
    return buildCapabilitiesSnapshot({
      coreVersion: this.opts.coreVersion,
      coreBuild: this.opts.coreBuild,
      channel: this.opts.channel,
      pid: process.pid,
      port: this.opts.getPort(),
      bindHost: this.opts.bindHost,
      runtimes: this.cachedRuntimes,
      plugins: this.pluginRegistry.listPluginSummaries(),
      allowedRemotePluginHosts: settings.allowedRemotePluginHosts,
      platform: this.paths.platform,
    });
  }

  mountRoutes(app: Hono): void {
    registerDeviceRoutes(app, {
      pluginRegistry: this.pluginRegistry,
      toolDispatcher: this.toolDispatcher,
      onDeviceRemoved: async (pluginId, deviceId) => {
        const pId = pluginId as PluginId;
        const dId = deviceId as DeviceId;
        await this.streamHub.evictDevice(pId, dId);
        for (const task of this.tasks.running.values()) {
          if (!task.isTerminal && task.pluginId === pId && task.deviceId === dId) {
            task.abortController.abort();
          }
        }
        this.sessionRegistry.markDeviceSessionsOffline(pId, dId);
      },
      onDevicesChanged: (pluginId) => {
        this.opts.wsHub.broadcastControl({ type: "devices_changed", pluginId: pluginId as PluginId });
      },
      onPluginsChanged: (pluginId) => {
        this.opts.wsHub.broadcastControl({
          type: "plugins_changed",
          ...(pluginId ? { pluginId: pluginId as PluginId } : {}),
        });
      },
      onActivity: this.opts.onActivity,
    });
    registerSystemRoutes(app, {
      paths: this.paths,
      settingsStore: this.settingsStore,
      pluginRegistry: this.pluginRegistry,
      getCapabilities: () => this.getCapabilities(),
      getRecentLogs: (limit) => this.getRecentLogs(limit),
      getActiveSessionIds: () => this.sessionRegistry.list().map((s) => s.sessionId),
      getActiveRunIds: () => new Set([...this.tasks.running.values()].filter((t) => !t.isTerminal).map((t) => t.taskId)),
    });
    registerChatTaskRoutes(app, {
      paths: this.paths,
      repoRoot: this.repoRoot,
      settingsStore: this.settingsStore,
      pluginRegistry: this.pluginRegistry,
      toolDispatcher: this.toolDispatcher,
      sessionRegistry: this.sessionRegistry,
      hostEnv: this.opts.hostEnv ?? {},
      getServerEndpoint: () => ({
        bindHost: this.opts.bindHost,
        port: this.opts.getPort(),
        token: this.opts.token,
      }),
      childRegistryHook: this.getChildRegistryHook(),
      tasks: this.tasks,
      onTaskEvent: (ev) => {
        if (ev.type === "log") {
          this.recordLog(ev.level === "warn" ? "warning" : ev.level, ev.category, ev.message);
        }
        this.opts.wsHub.broadcastControl(ev);
      },
      onChatEvent: (ev, target) => this.opts.wsHub.broadcastChat(ev, target),
      onTurnLease: async (pluginId, deviceId) => {
        const driver = this.pluginRegistry.getPlugin(pluginId);
        if (!driver) return async () => {};
        try {
          await driver.ensureLease(deviceId, { source: "turn" });
        } catch (err) {
          this.logger.warn(
            `Turn lease acquire failed for ${pluginId}/${deviceId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return async () => {};
        }
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          await driver.releaseActiveLease(deviceId).catch(() => {});
        };
      },
      onActivity: this.opts.onActivity,
    });
  }

  async refreshAllowedRemoteHosts(): Promise<void> {
    const settings = await this.settingsStore.load();
    this.allowedRemoteHosts = [...settings.allowedRemotePluginHosts];
  }

  async startBackgroundServices(): Promise<void> {
    await this.refreshAllowedRemoteHosts();
    await this.childRegistry.init();
    this.hostEvents.start();
    // Reconcile orphans from dead Core owners asynchronously without blocking listen/startup.
    void this.childRegistry
      .reconcileOrphans()
      .then((report) => {
        if (report.processesTerminated > 0 || report.adbForwardsRemoved > 0) {
          this.logger.info(
            `Reconciled orphans: terminated=${report.processesTerminated}, adbForwards=${report.adbForwardsRemoved}`,
          );
        }
      })
      .catch((err) => this.logger.warn(`Orphan reconciliation warning: ${err instanceof Error ? err.message : String(err)}`));
    await this.pluginRegistry.loadConfiguredPlugins();
  }

  abortActiveTasks(): void {
    for (const task of this.tasks.running.values()) {
      if (!task.isTerminal) task.abortController.abort();
    }
  }

  async waitForActiveTasks(maxMs = 3_500): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (this.getActiveTaskCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    this.unsubscribeHostEvents?.();
    this.unsubscribeHostEvents = null;
    await this.hostEvents[Symbol.asyncDispose]();
    await this.sessionRegistry.dispose();
    await this.pluginRegistry.stopAll();
    await this.streamHub.dispose();
    await this.toolDispatcher.dispose();
    await this.childRegistry[Symbol.asyncDispose]();
  }
}
