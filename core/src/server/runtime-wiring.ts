import type { Hono } from "hono";
import type { RawData } from "ws";
import { z } from "zod";
import {
  AppDescriptorSchema,
  DeviceInputEventSchema,
  SkydiveBackendSchema,
  toIsoTimestampUtc,
  type BuildChannel,
  type CapabilitiesSnapshot,
  type DeviceId,
  type PluginId,
} from "@anyscreendive/protocol";
import { buildCapabilitiesSnapshot } from "../config/capabilities.ts";
import type { CorePaths } from "../config/paths.ts";
import { detectRuntimes } from "../config/runtimes.ts";
import { resolvePiModelConfig, resolveSkydiveModelConfig, type SettingsStore } from "../config/settings.ts";
import { DeviceStreamHub } from "../media/stream-hub.ts";
import { getSharedGlobalSessionIndex, resolveSessionLocation } from "../pi/global-session-index.ts";
import { SessionRegistry } from "../pi/session-controller.ts";
import { normalizeThinkingLevel, readIndexedUiProjection } from "../pi/session-persistence.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import { getActiveRunIds, type SkydiveChildRegistryHook } from "../skydive/runner.ts";
import { isLoopbackHostname, type CoreLogger } from "../shared/utils.ts";
import { ChildRegistry, probeProcessStartToken } from "./child-registry.ts";
import { createDevToolsWsUpgradeHandler, registerChromeDevToolsProxy } from "./chrome-devtools-proxy.ts";
import { classifySessionDeviceKind } from "./device-target-guard.ts";
import type { CoreExtensionHooks } from "./extension-types.ts";
import { createLiveViewWsUpgradeHandler, registerLiveViewProxy } from "./live-view-proxy.ts";
import { ProfilePushTicketStore, renderProfilePushPowerShellScript, renderProfilePushShellScript } from "./profile-push.ts";
import { sanitizePublicDto } from "./public-dto-sanitizer.ts";
import { registerPluginProfileRoutes } from "./routes-plugin-profiles.ts";
import { extractSetupHostAndPort } from "./setup-page.ts";
import { HostEventsDetector } from "./host-events.ts";
import { createTaskStore, pruneTaskStore, registerChatTaskRoutes, type TaskStore } from "./routes-chat-tasks.ts";
import { registerDeviceRoutes } from "./routes-devices.ts";
import { registerSystemRoutes, type CoreLogEntry } from "./routes-system.ts";
import { collectBusyDeviceKeys } from "./task-control-events.ts";
import type { ChatSocketTarget, CoreWsHub } from "./ws-hub.ts";

export interface CoreRuntimeOptions {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly skydiveDir?: string;
  readonly builtInPluginsDir?: string;
  readonly channel: BuildChannel;
  readonly bindHost: string;
  readonly coreVersion: string;
  readonly coreBuild: string;
  readonly token: string;
  readonly compatTokenHeader?: string | null;
  readonly protocol?: "http" | "https";
  readonly caCertPath?: string;
  readonly caPemSha256?: string | null;
  readonly isRemoteMode?: () => boolean;
  readonly settingsStore: SettingsStore;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly wsHub: CoreWsHub;
  readonly logger: CoreLogger;
  readonly getPort: () => number;
  readonly onActivity?: () => void;
  readonly extHooks?: CoreExtensionHooks;
}

const HOST_WAKE_COOLDOWN_MS = 3_000;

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
  readonly profilePushTickets = new ProfilePushTicketStore();
  private readonly opts: CoreRuntimeOptions;
  private cachedRuntimes: Awaited<ReturnType<typeof detectRuntimes>> | null = null;
  private allowedRemoteHosts: readonly string[] = [];
  private unsubscribeHostEvents: (() => void) | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private hostWakeInFlight: Promise<void> | null = null;
  private lastHostWakeAtMs = 0;
  private readonly logRing: Array<CoreLogEntry | undefined> = new Array(500);
  private logWriteIdx = 0;
  private logCount = 0;
  private nextLogId = 1;
  private taskSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: CoreRuntimeOptions) {
    const validatedAppCatalog =
      opts.extHooks?.appCatalog !== undefined
        ? z.array(AppDescriptorSchema).parse(opts.extHooks.appCatalog)
        : undefined;
    this.opts =
      validatedAppCatalog !== undefined && opts.extHooks
        ? { ...opts, extHooks: { ...opts.extHooks, appCatalog: validatedAppCatalog } }
        : opts;
    this.paths = opts.paths;
    this.repoRoot = opts.repoRoot;
    this.settingsStore = opts.settingsStore;
    const rawLogger = opts.logger;
    this.logger = {
      info: (msg) => {
        this.recordLog("info", "core", msg);
        rawLogger.info(msg);
      },
      warn: (msg) => {
        this.recordLog("warning", "core", msg);
        rawLogger.warn(msg);
      },
      error: (msg) => {
        this.recordLog("error", "core", msg);
        rawLogger.error(msg);
      },
    };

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
      builtInPluginsDir: opts.builtInPluginsDir,
      logger: this.logger,
      getAllowedRemoteHosts: () => this.allowedRemoteHosts,
      getCorePort: () => opts.getPort(),
      hasActiveDevice: (pluginId, deviceId) => {
        const act = this.getDeviceActivity(pluginId, deviceId);
        return act.viewers > 0 || act.tasks > 0 || act.activeSessions > 0;
      },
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

    const hostEventsHandler = async (ev: { reason: "wake" | "network_shift"; jumpMs?: number }) => {
      await this.triggerHostResume(ev.reason, ev.jumpMs);
    };
    this.unsubscribeHostEvents = this.hostEvents.subscribe(hostEventsHandler);

    opts.wsHub.setRoutingHooks({
      isStreamPluginRegistered: (pluginId) => Boolean(this.pluginRegistry.getPlugin(pluginId)),
      isKnownChatSessionId: async (sessionId) => {
        if (this.sessionRegistry.get(sessionId)) return true;
        return (await resolveSessionLocation(this.paths.piSessionsDir, sessionId)) !== null;
      },
      resolveChatWsTarget: opts.extHooks?.wsExtension?.resolveChatWsTarget,
    });

    opts.wsHub.setHandlers({
      onControlConnection: (ws) => {
        ws.send(JSON.stringify({
          type: "control_snapshot",
          busyDeviceKeys: collectBusyDeviceKeys(this.tasks, this.sessionRegistry),
        }));
      },
      onChatConnection: (ws, _sessionId, _req, target) => {
        if (!target?.sessionId && !(target?.pluginId && target.deviceId)) return;
        const onMessage = (raw: RawData, isBinary: boolean) => {
          if (isBinary) return;
          const message = raw.toString();
          if (message.length > 256) return;
          try {
            if (JSON.parse(message)?.type !== "ready") return;
          } catch {
            return;
          }
          ws.off("message", onMessage);
          opts.onActivity?.();
          void this.buildChatSnapshot(target).then((snapshot) => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(snapshot));
          }).catch((err: unknown) => {
            this.logger.warn(`Could not send chat snapshot: ${err instanceof Error ? err.message : String(err)}`);
          });
        };
        ws.on("message", onMessage);
      },
      onStreamConnection: (ws, pluginId, deviceId, req) => {
        let detach: (() => Promise<void>) | null = null;
        let wsClosed = false;
        let leaseAcquired = false;
        let released = false;
        const pId = pluginId as PluginId;
        const dId = deviceId as DeviceId;
        let streamMode: "media" | "control" = "media";
        try {
          if (new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("mode") === "control") {
            streamMode = "control";
          }
        } catch {
          // Default to media mode on malformed query string.
        }
        const releaseStreamLease = () => {
          if (!leaseAcquired || released) return;
          released = true;
          void this.pluginRegistry.getPlugin(pId)?.releaseActiveLease(dId).catch(() => {});
        };
        const safeDetachOnError = () => {
          wsClosed = true;
          releaseStreamLease();
          void detach?.();
          try {
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.terminate();
          } catch {
            // Ignore teardown errors on half-open sockets.
          }
        };
        void (async () => {
          const driver = this.pluginRegistry.getPlugin(pId);
          if (!driver) {
            if (ws.readyState === ws.OPEN) ws.close(1011, "Plugin not registered");
            return;
          }
          await driver.ensureLease(dId, { source: "stream" });
          leaseAcquired = true;
          if (wsClosed) {
            releaseStreamLease();
            return;
          }
          const fn = await this.streamHub.attachViewer(
            pId,
            dId,
            {
              get bufferedAmount() {
                return ws.bufferedAmount;
              },
              sendBinary: (data) => {
                if (streamMode === "control" || ws.readyState !== ws.OPEN) return;
                try {
                  ws.send(data, { binary: true });
                } catch {
                  safeDetachOnError();
                }
              },
              sendJson: (payload) => {
                if (ws.readyState !== ws.OPEN) return;
                try {
                  ws.send(JSON.stringify(payload));
                } catch {
                  safeDetachOnError();
                }
              },
              close: (code, reason) => {
                try {
                  if (ws.readyState === ws.OPEN) ws.close(code, reason);
                } catch {
                  safeDetachOnError();
                }
              },
            },
            { mode: streamMode },
          );
          if (wsClosed) {
            releaseStreamLease();
            await fn();
            return;
          }
          detach = fn;
        })().catch((err) => {
          releaseStreamLease();
          this.logger.warn(`Stream attach failed for ${pluginId}/${deviceId}: ${err instanceof Error ? err.message : String(err)}`);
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
            void this.streamHub.forwardBinaryInput(pId, dId, bytes).catch(() => {});
            return;
          }
          try {
            const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
            if (parsed.type === "request_keyframe") {
              void this.streamHub.forwardControl(pId, dId, parsed).catch(() => {});
              return;
            }
            const ev = DeviceInputEventSchema.safeParse(parsed);
            if (ev.success) {
              void this.streamHub.forwardJsonInput(pId, dId, ev.data).catch(() => {});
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

  private async buildChatSnapshot(target: ChatSocketTarget) {
    const sessionsDir = this.paths.piSessionsDir;
    const { pluginId, deviceId } = target;
    const active = pluginId && deviceId ? this.sessionRegistry.list().find(
      (session) => session.pluginId === pluginId && session.deviceId === deviceId && session.isTurnActive,
    ) : undefined;
    const latest = !target.sessionId && !active && pluginId && deviceId
      ? (await getSharedGlobalSessionIndex(sessionsDir).listAll({ pluginId, deviceId }))[0]
      : undefined;
    const sessionId = target.sessionId ?? active?.sessionId ?? latest?.sessionId ?? null;
    const projection = sessionId ? await readIndexedUiProjection(sessionsDir, sessionId) : null;
    const controller = sessionId ? this.sessionRegistry.get(sessionId) : undefined;
    const device = pluginId && deviceId
      ? this.pluginRegistry.getPlugin(pluginId)?.getDiscoveryState().devices.find((item) => item.id === deviceId)
      : undefined;
    const settings = await this.settingsStore.load();
    const pi = resolvePiModelConfig(settings);
    const skydive = resolveSkydiveModelConfig(settings);
    const platform = controller?.platform ?? projection?.platform ?? device?.platform ?? latest?.platform;
    const deviceKind = classifySessionDeviceKind(platform, pluginId ?? projection?.pluginId);
    const mentionCtx = this.opts.extHooks?.resolveMentionContext
      ? await this.opts.extHooks.resolveMentionContext()
      : null;
    return sanitizePublicDto({
      type: "snapshot",
      pluginId: pluginId ?? projection?.pluginId,
      deviceId: deviceId ?? projection?.deviceId,
      state: {
        activeSessionId: sessionId,
        messages: (projection?.messages ?? []).map((message, index) => ({
          ...message,
          id: message.id || `msg-persisted-${index}`,
          text: message.text ?? "",
          createdAtMs: message.createdAtMs ?? (Date.parse(message.createdAt) || 0),
        })),
        isRunning: controller?.isTurnActive ?? false,
        isCheckingPrompt: false,
        backend: SkydiveBackendSchema.catch("openai-compatible").parse(skydive.provider),
        strongModel: skydive.model,
        piModel: controller?.currentLlmConfig.model ?? projection?.modelId ?? pi.model,
        availablePiModels: pi.availableModels,
        piThinkingLevel: normalizeThinkingLevel(projection?.thinkingLevel, pi.thinkingLevel),
        hasApiKey: pi.provider === "ollama" || Boolean(pi.apiKey?.trim() || (pi.apiKeyEnv && this.opts.hostEnv?.[pi.apiKeyEnv]?.trim())),
        authorized: true,
        isDark: false,
        usePiHarness: true,
        skills: [],
        harnessStatus: null,
        platform,
        deviceKind: deviceKind === "unknown" ? undefined : deviceKind,
        deviceLabel: projection?.deviceLabel ?? device?.name ?? latest?.deviceLabel ?? null,
        pendingQuestion: controller ? controller.pendingQuestion : projection?.pendingQuestion ?? null,
        followUpQueue: projection?.followUpQueue ?? [],
        contextWindowState: projection?.contextWindowState ?? null,
        mentionSources: mentionCtx?.mentionSources ?? null,
        goldenCases: mentionCtx?.goldenCases ?? [],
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
    this.logRing[this.logWriteIdx] = {
      id: this.nextLogId++,
      ts: toIsoTimestampUtc(Date.now()),
      level,
      category,
      message,
    };
    this.logWriteIdx = (this.logWriteIdx + 1) % this.logRing.length;
    if (this.logCount < this.logRing.length) this.logCount += 1;
  }

  getRecentLogs(limit = 100): CoreLogEntry[] {
    const safeLimit = Math.max(1, Math.min(this.logRing.length, limit));
    const count = Math.min(safeLimit, this.logCount);
    const out: CoreLogEntry[] = [];
    const start = (this.logWriteIdx - count + this.logRing.length) % this.logRing.length;
    for (let i = 0; i < count; i += 1) {
      const entry = this.logRing[(start + i) % this.logRing.length];
      if (entry) out.push(entry);
    }
    return out;
  }

  getDeviceActivity(pluginId: string, deviceId: string): { viewers: number; tasks: number; activeSessions: number } {
    const pId = pluginId as PluginId;
    const dId = deviceId as DeviceId;
    let tasks = 0;
    for (const t of this.tasks.running.values()) {
      if (!t.isTerminal && t.pluginId === pId && t.deviceId === dId) tasks += 1;
    }
    let activeSessions = 0;
    for (const ctrl of this.sessionRegistry.list()) {
      if (ctrl.pluginId === pId && ctrl.deviceId === dId && ctrl.isTurnActive) activeSessions += 1;
    }
    return {
      viewers: this.streamHub.getActiveViewerCount(pId, dId),
      tasks,
      activeSessions,
    };
  }

  async triggerHostResume(reason: "wake" | "network_shift", jumpMs?: number): Promise<void> {
    if (reason === "wake") {
      if (this.hostWakeInFlight) {
        return this.hostWakeInFlight;
      }
      const nowMs = Date.now();
      if (this.lastHostWakeAtMs > 0 && nowMs - this.lastHostWakeAtMs < HOST_WAKE_COOLDOWN_MS) {
        return;
      }
      this.lastHostWakeAtMs = nowMs;
      const run = this.executeHostResume(reason, jumpMs).finally(() => {
        this.hostWakeInFlight = null;
      });
      this.hostWakeInFlight = run;
      return run;
    }
    return this.executeHostResume(reason, jumpMs);
  }

  private async executeHostResume(reason: "wake" | "network_shift", jumpMs?: number): Promise<void> {
    this.logger.info(`Host event '${reason}' detected — reconciling plugins and streams`);
    this.opts.wsHub.broadcastControl({
      type: "host_wake_jump",
      reason,
      ...(jumpMs !== undefined ? { jumpMs } : {}),
      detectedAt: toIsoTimestampUtc(Date.now()),
    });
    const handledPluginIds = await this.pluginRegistry.notifyHostResume({ reason });
    const excludePluginIds = new Set<string>(handledPluginIds);
    await this.streamHub.resetChannels({
      ...(reason === "network_shift" ? { onlyNonLoopback: true } : {}),
      ...(excludePluginIds.size > 0 ? { excludePluginIds } : {}),
    });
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
    const base = buildCapabilitiesSnapshot({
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
    if (this.opts.extHooks?.contributeCapabilitiesExtensions) {
      const snapshotCopy = structuredClone(base);
      const contributed = await this.opts.extHooks.contributeCapabilitiesExtensions(snapshotCopy);
      if (contributed && typeof contributed === "object" && !Array.isArray(contributed) && Object.keys(contributed).length > 0) {
        return { ...base, extensions: { ...contributed } };
      }
    }
    return base;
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
        const aborts: Promise<void>[] = [];
        for (const ctrl of this.sessionRegistry.list()) {
          if (ctrl.pluginId === pId && ctrl.deviceId === dId && ctrl.isTurnActive) {
            aborts.push(ctrl.abortActiveTurn().catch(() => {}));
          }
        }
        if (aborts.length) await Promise.allSettled(aborts);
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
      getActiveRunIds: () => {
        const ids = new Set(getActiveRunIds());
        for (const t of this.tasks.running.values()) if (!t.isTerminal) ids.add(t.taskId);
        return ids;
      },
      onSkillsChanged: () => this.opts.wsHub.broadcastControl({ type: "skills_changed" }),
    });
    const devToolsDeps = {
      resolveEndpoint: (instanceId: string) => {
        for (const summary of this.pluginRegistry.listPluginSummaries()) {
          const endpoint = this.pluginRegistry
            .getPlugin(summary.pluginId)
            ?.getLoopbackDebugEndpoint?.(instanceId as DeviceId);
          if (endpoint) return endpoint;
        }
        return null;
      },
      isHttps: () => this.opts.protocol === "https",
    };
    registerChromeDevToolsProxy(app, devToolsDeps);
    this.opts.wsHub.registerWsUpgrade(createDevToolsWsUpgradeHandler(devToolsDeps));
    const liveViewDeps = {
      compatTokenHeader: this.opts.compatTokenHeader ?? null,
      isPluginAllowed: (pluginId: string) => this.pluginRegistry.canServeLiveView(pluginId),
      resolveLiveView: async (pluginId: string, deviceId: string, options?: { ensureStarted?: boolean }) => {
        if (!this.pluginRegistry.canServeLiveView(pluginId)) return null;
        return (await this.pluginRegistry.getPlugin(pluginId)?.resolveLiveView?.(deviceId as DeviceId, options)) ?? null;
      },
    };
    registerLiveViewProxy(app, liveViewDeps);
    this.opts.wsHub.registerWsUpgrade(createLiveViewWsUpgradeHandler(liveViewDeps));
    const serveProfilePushScript = (isPs: boolean, hostHeader: string | undefined, pluginId?: string) => {
      const port = this.opts.getPort();
      const { host, port: effPort } = extractSetupHostAndPort(hostHeader ?? `${this.opts.bindHost}:${port}`, port);
      const protocol: "http" | "https" = this.opts.protocol === "https" ? "https" : "http";
      if (protocol !== "https" && !isLoopbackHostname(host)) {
        return new Response(
          JSON.stringify({
            ok: false,
            errorCode: "HTTPS_REQUIRED",
            error: "Profile push scripts over plain HTTP are only allowed on loopback hosts; use HTTPS for remote hosts.",
          }),
          {
            status: 403,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      }
      const opts = { host, port: effPort, protocol, pluginId, caPemSha256: this.opts.caPemSha256 ?? null };
      const body = isPs ? renderProfilePushPowerShellScript(opts) : renderProfilePushShellScript(opts);
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": `${isPs ? "text/plain" : "text/x-shellscript"}; charset=utf-8`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    };
    app.get("/profiles/push.sh", (c) => serveProfilePushScript(false, c.req.header("host"), c.req.query("pluginId")));
    app.get("/profiles/push.ps1", (c) => serveProfilePushScript(true, c.req.header("host"), c.req.query("pluginId")));
    registerPluginProfileRoutes(app, {
      pluginRegistry: this.pluginRegistry,
      ticketStore: this.profilePushTickets,
      isRemoteMode: () => this.opts.isRemoteMode?.() ?? false,
      getTlsInfo: () => ({
        protocol: this.opts.protocol === "https" ? "https" : "http",
        caPemSha256: this.opts.caPemSha256 ?? null,
        port: this.opts.getPort(),
      }),
    });
    registerChatTaskRoutes(app, {
      paths: this.paths,
      repoRoot: this.repoRoot,
      skydiveDir: this.opts.skydiveDir,
      settingsStore: this.settingsStore,
      pluginRegistry: this.pluginRegistry,
      toolDispatcher: this.toolDispatcher,
      sessionRegistry: this.sessionRegistry,
      hostEnv: this.opts.hostEnv ?? {},
      getServerEndpoint: () => ({
        bindHost: this.opts.bindHost,
        port: this.opts.getPort(),
        token: this.opts.token,
        ...(this.opts.protocol ? { protocol: this.opts.protocol } : {}),
        ...(this.opts.caCertPath ? { caCertPath: this.opts.caCertPath } : {}),
      }),
      childRegistryHook: this.getChildRegistryHook(),
      tasks: this.tasks,
      extHooks: this.opts.extHooks,
      onTaskEvent: (ev) => {
        if (ev.type === "log") {
          this.recordLog(ev.level === "warn" ? "warning" : ev.level, ev.category, ev.message);
        }
        this.opts.wsHub.broadcastControl(ev);
      },
      onChatEvent: (ev, target) => this.opts.wsHub.broadcastChat(sanitizePublicDto(ev), target),
      onVisualCue: (pluginId, deviceId, cue) => this.streamHub.broadcastJson(pluginId, deviceId, cue),
      onTurnLease: async (pluginId, deviceId) => {
        const driver = this.pluginRegistry.getPlugin(pluginId);
        if (!driver) {
          throw new Error(`Plugin '${pluginId}' is not registered`);
        }
        await driver.ensureLease(deviceId, { source: "turn" });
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
    this.taskSweepTimer = setInterval(() => pruneTaskStore(this.tasks), 60_000);
    this.taskSweepTimer.unref?.();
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
    for (const ctrl of this.sessionRegistry.list()) {
      if (ctrl.isTurnActive) void ctrl.abortActiveTurn().catch(() => {});
    }
  }

  async waitForActiveTasks(maxMs = 3_500): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (
      (this.getActiveTaskCount() > 0 || this.sessionRegistry.getActiveSessionCount() > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.taskSweepTimer) {
      clearInterval(this.taskSweepTimer);
      this.taskSweepTimer = null;
    }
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
