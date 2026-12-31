import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Context, Hono } from "hono";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  DeviceIdSchema,
  InteractionModeSchema,
  PiThinkingLevelSchema,
  PluginIdSchema,
  SessionIdSchema,
  TaskRunRequestSchema,
  toIsoTimestampUtc,
  type AskUserRequest,
  type ControlEvent,
  type DeviceId,
  type PluginId,
  type RunOutcome,
  type StreamVisualCueEvent,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import { resolvePiModelConfig, resolveSkydiveModelConfig, type SettingsStore } from "../config/settings.ts";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { getSharedGlobalSessionIndex } from "../pi/global-session-index.ts";
import type { SessionRegistry } from "../pi/session-controller.ts";
import {
  deleteSessionArtifacts,
  readIndexedUiProjection,
  readUiProjection,
  writeUiProjectionAtomic,
  type PersistedChatMessage,
} from "../pi/session-persistence.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import { renderChatMarkdown } from "../skydive/markdown-export.ts";
import { runSkydiveCase, type SkydiveChildRegistryHook } from "../skydive/runner.ts";
import { formatLoopbackHost } from "../shared/utils.ts";
import {
  assertSessionTargetCompatible,
  ChatImageInputSchema,
  extractSkydiveWebFixtures,
  MAX_IMAGES_PER_SEND,
  persistPromptImages,
  resolveStopTargetDevice,
  resolveTargetDevice,
} from "./device-target-guard.ts";
import type { CoreExtensionHooks } from "./extension-types.ts";
import { HttpRouteError, installRouteErrorHandler, jsonValidator, parseDecodedParam } from "./route-helpers.ts";

export interface ManagedTaskRecord {
  readonly taskId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly sessionId: string;
  readonly prompt: string;
  readonly interactionMode: "interactive" | "non_interactive";
  readonly startedAt: string;
  readonly abortController: AbortController;
  status: string;
  outcome: RunOutcome | null;
  hasWriteAction: boolean;
  pendingQuestion: AskUserRequest | null;
  assistantText: string | null;
  error: string | null;
  errorCode: string | null;
  reportPath: string | null;
  videoPath: string | null;
  isTerminal: boolean;
}

export interface TaskStore {
  readonly running: Map<string, ManagedTaskRecord>;
  readonly completed: LRUCache<string, ManagedTaskRecord>;
}

export function createTaskStore(maxCompleted = 500, ttlMs = 24 * 60 * 60 * 1000): TaskStore {
  return {
    running: new Map<string, ManagedTaskRecord>(),
    completed: new LRUCache<string, ManagedTaskRecord>({ max: maxCompleted, ttl: ttlMs }),
  };
}

function getTaskRecord(store: TaskStore, taskId: string): ManagedTaskRecord | undefined {
  return store.running.get(taskId) ?? store.completed.get(taskId);
}

function listAllTasks(store: TaskStore): ManagedTaskRecord[] {
  const seen = new Set<string>();
  const out: ManagedTaskRecord[] = [];
  for (const t of store.running.values()) {
    seen.add(t.taskId);
    out.push(t);
  }
  for (const t of store.completed.values()) {
    if (!seen.has(t.taskId)) out.push(t);
  }
  return out;
}

async function resolveDevicePlatform(
  plugin: { listDevices(): Promise<Array<{ id: string; platform: string }>> },
  deviceId: string,
): Promise<string> {
  const devices = await plugin.listDevices().catch(() => []);
  return devices.find((d) => d.id === deviceId)?.platform ?? "unknown";
}

function getDeviceStreamDimensions(
  plugin: {
    getDiscoveryState(): {
      devices: readonly {
        id: string;
        capabilities: { nativeWidth: number; nativeHeight: number; logicalWidth?: number; logicalHeight?: number };
      }[];
    };
  },
  deviceId: string,
): { width: number; height: number } | null {
  const dev = plugin.getDiscoveryState().devices.find((d) => d.id === deviceId);
  if (!dev) return null;
  const width = dev.capabilities.nativeWidth || dev.capabilities.logicalWidth || 0;
  const height = dev.capabilities.nativeHeight || dev.capabilities.logicalHeight || 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

export interface ChatTaskRoutesDeps {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly skydiveDir?: string;
  readonly settingsStore: SettingsStore;
  readonly pluginRegistry: PluginRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly sessionRegistry: SessionRegistry;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly getServerEndpoint: () => {
    bindHost: string;
    port: number;
    token: string;
    protocol?: "http" | "https";
    caCertPath?: string;
  };
  readonly childRegistryHook: SkydiveChildRegistryHook;
  readonly tasks: TaskStore;
  readonly onTaskEvent?: (event: ControlEvent) => void;
  readonly onChatEvent?: (
    event: Record<string, unknown>,
    target: { pluginId: string; deviceId: string; sessionId: string },
  ) => void;
  readonly onVisualCue?: (pluginId: PluginId, deviceId: DeviceId, cue: StreamVisualCueEvent) => void;
  readonly onTurnLease?: (pluginId: PluginId, deviceId: DeviceId) => Promise<() => Promise<void>>;
  readonly onActivity?: () => void;
  readonly extHooks?: CoreExtensionHooks;
}

const RenameSessionSchema = z.object({ title: z.string().trim().min(1).max(200) });

const StopTaskSchema = z
  .object({
    pluginId: PluginIdSchema.optional(),
    deviceId: DeviceIdSchema.optional(),
    sessionId: SessionIdSchema.optional(),
  })
  .refine((v) => Boolean(v.sessionId || v.deviceId), {
    message: "Provide sessionId or deviceId",
  });

const ChatSendSchema = z.object({
  pluginId: PluginIdSchema.optional(),
  deviceId: DeviceIdSchema,
  sessionId: SessionIdSchema.optional(),
  prompt: z.string().trim().min(1),
  images: z.array(ChatImageInputSchema).max(MAX_IMAGES_PER_SEND).optional(),
  interactionMode: InteractionModeSchema.default("interactive"),
  model: z.string().trim().min(1).optional(),
  thinkingLevel: PiThinkingLevelSchema.optional(),
  locale: z.string().trim().regex(/^[A-Za-z0-9-]{2,20}$/).optional(),
});

const AskUserAnswerSchema = z.object({
  requestId: z.string().trim().min(1),
  answer: z.string().optional(),
  answers: z.record(z.unknown()).optional(),
  cancelled: z.boolean().optional(),
});

export function toTaskSnapshot(rec: ManagedTaskRecord) {
  return {
    taskId: rec.taskId,
    pluginId: rec.pluginId,
    deviceId: rec.deviceId,
    sessionId: rec.sessionId,
    prompt: rec.prompt,
    interactionMode: rec.interactionMode,
    startedAt: rec.startedAt,
    status: rec.status,
    outcome: rec.outcome,
    hasWriteAction: rec.hasWriteAction,
    pendingQuestion: rec.pendingQuestion,
    assistantText: rec.assistantText,
    error: rec.error,
    errorCode: rec.errorCode,
    reportPath: rec.reportPath,
    videoPath: rec.videoPath,
    isTerminal: rec.isTerminal,
  };
}

export function toControlTaskUpdated(
  rec: ManagedTaskRecord,
  busyDeviceKeys: string[],
): Extract<ControlEvent, { type: "task_updated" }> {
  return {
    type: "task_updated",
    pluginId: rec.pluginId,
    deviceId: rec.deviceId,
    taskId: rec.taskId,
    status: rec.status,
    isTerminal: rec.isTerminal,
    isDeviceUIAutomationRunning: !rec.isTerminal && rec.status === "running",
    intentText: rec.status === "needs_input" ? "Waiting for input" : rec.isTerminal ? null : "Running task",
    actionText: rec.pendingQuestion?.title ?? rec.error ?? null,
    harnessStatus: rec.status,
    stagesPassed: rec.outcome === "pass" ? 1 : 0,
    totalStages: rec.outcome ? 1 : 0,
    tickCount: 0,
    startedAtMs: Date.parse(rec.startedAt) || null,
    busyDeviceKeys,
  };
}

function listBusyKeys(store: TaskStore): string[] {
  const keys = new Set<string>();
  for (const t of store.running.values()) {
    if (!t.isTerminal) keys.add(`${t.pluginId}:${t.deviceId}`);
  }
  return [...keys];
}

function parseSessionIdParam(c: Context): string {
  const raw = parseDecodedParam(c, "sessionId");
  const parsed = SessionIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid sessionId '${raw}'`);
  }
  return parsed.data;
}

export function registerChatTaskRoutes(app: Hono, deps: ChatTaskRoutesDeps): void {
  installRouteErrorHandler(app);
  const wiredControllers = new WeakSet<object>();
  const activeTurnLeases = new WeakMap<object, () => Promise<void>>();
  const activeDeviceTurns = new Map<string, string>();
  const splitterCacheDir = path.join(deps.paths.dataRoot, "cache", "splitter");

  const assertDeviceTurnAvailable = (pluginId: PluginId, deviceId: DeviceId, sessionId: string) => {
    const deviceKey = `${pluginId}:${deviceId}`;
    const owner = activeDeviceTurns.get(deviceKey);
    const activeOther =
      owner && owner !== sessionId
        ? owner
        : deps.sessionRegistry
            .list()
            .find(
              (ctrl) =>
                ctrl.pluginId === pluginId &&
                ctrl.deviceId === deviceId &&
                ctrl.sessionId !== sessionId &&
                ctrl.isTurnActive,
            )?.sessionId;
    if (activeOther) {
      throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, `Device '${deviceKey}' is busy with session '${activeOther}'`);
    }
  };

  const ensureDeviceController = async (opts: {
    pluginId: PluginId;
    deviceId: DeviceId;
    sessionId: string;
    interactionMode: "interactive" | "non_interactive";
  }) => {
    const plugin = deps.pluginRegistry.getPlugin(opts.pluginId);
    if (!plugin) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${opts.pluginId}' not found`);
    }
    const settings = await deps.settingsStore.load();
    const piCfg = resolvePiModelConfig(settings);
    let latestSkyCfg = resolveSkydiveModelConfig(settings);
    let latestResolvedSky = resolveLlmEndpoint(latestSkyCfg, deps.hostEnv);
    const ep = deps.getServerEndpoint();
    const ospBaseUrl = `${ep.protocol ?? "http"}://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
    const platform = await resolveDevicePlatform(plugin, opts.deviceId);
    const skills = await deps.pluginRegistry.getPluginSkills(opts.pluginId);
    const firstSkillDir = skills.find((s) => s.sourcePath)?.sourcePath;
    const emitNormalizedCue = (cue: {
      kind: "tap" | "swipe";
      nx: number;
      ny: number;
      nx2?: number;
      ny2?: number;
      label?: string;
    }) => {
      deps.onVisualCue?.(opts.pluginId, opts.deviceId, {
        type: "visual_cue",
        kind: cue.kind,
        nx: cue.nx,
        ny: cue.ny,
        ...(cue.nx2 !== undefined ? { nx2: cue.nx2 } : {}),
        ...(cue.ny2 !== undefined ? { ny2: cue.ny2 } : {}),
        ...(cue.label ? { label: cue.label } : {}),
      });
    };

    const controller = deps.sessionRegistry.getOrCreate({
      sessionId: opts.sessionId,
      pluginId: opts.pluginId,
      deviceId: opts.deviceId,
      platform,
      cwd: deps.paths.dataRoot,
      sessionDir: deps.paths.piSessionsDir,
      mediaRoot: deps.paths.chatMediaDir,
      port: plugin,
      toolDispatcher: deps.toolDispatcher,
      llmConfig: piCfg,
      getLlmConfig: async () => resolvePiModelConfig(await deps.settingsStore.load()),
      thinkingLevel: piCfg.thinkingLevel,
      interactionMode: opts.interactionMode,
      hostEnv: deps.hostEnv,
      getPluginSkills: (pid) => {
        if (pid !== opts.pluginId) return null;
        return {
          pluginId: opts.pluginId,
          skillsDir: firstSkillDir ? firstSkillDir.replace(/[/\\][^/\\]+[/\\]SKILL\.md$/i, "") : undefined,
          skills: skills.filter((s) => !s.sourcePath).map((s) => ({ name: s.name, markdown: s.markdown })),
        };
      },
      onTurnStart: async (pid, did) => {
        const deviceKey = `${pid}:${did}`;
        const owner = activeDeviceTurns.get(deviceKey);
        if (owner && owner !== opts.sessionId) {
          throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, `Device '${deviceKey}' is busy with session '${owner}'`);
        }
        activeDeviceTurns.set(deviceKey, opts.sessionId);
        try {
          const release = deps.onTurnLease ? await deps.onTurnLease(pid, did) : async () => {};
          const prev = activeTurnLeases.get(controller);
          activeTurnLeases.set(controller, release);
          if (prev) await prev().catch(() => {});
        } catch (err) {
          if (activeDeviceTurns.get(deviceKey) === opts.sessionId) activeDeviceTurns.delete(deviceKey);
          throw err;
        }
      },
      onTurnEnd: async (pid, did) => {
        const deviceKey = `${pid}:${did}`;
        if (activeDeviceTurns.get(deviceKey) === opts.sessionId) activeDeviceTurns.delete(deviceKey);
        const release = activeTurnLeases.get(controller);
        activeTurnLeases.delete(controller);
        await release?.().catch(() => {});
      },
      runSkydive: async (input, signal, onProgress) => {
        const freshSettings = await deps.settingsStore.load();
        const freshSkyCfg = resolveSkydiveModelConfig(freshSettings);
        const freshResolvedSky = resolveLlmEndpoint(freshSkyCfg, deps.hostEnv);
        latestSkyCfg = freshSkyCfg;
        latestResolvedSky = freshResolvedSky;
        const freshEp = deps.getServerEndpoint();
        const freshOspUrl = `${freshEp.protocol ?? "http"}://${formatLoopbackHost(freshEp.bindHost)}:${freshEp.port}`;
        return runSkydiveCase({
          ...input,
          pluginId: opts.pluginId,
          deviceId: opts.deviceId,
          platform,
          runsDir: deps.paths.runsDir,
          splitterCacheDir,
          repoRoot: deps.repoRoot,
          skydiveDir: deps.skydiveDir,
          ospBaseUrl: freshOspUrl,
          ospToken: freshEp.token,
          ...(freshEp.caCertPath ? { ospCaCertPath: freshEp.caCertPath } : {}),
          llm: {
            provider: freshResolvedSky.provider,
            baseUrl: freshResolvedSky.baseUrl,
            model: freshResolvedSky.model,
            apiKey: freshResolvedSky.apiKey,
            dialect: freshSkyCfg.dialect,
            statefulKvCache: freshResolvedSky.statefulKvCache,
            headers: freshResolvedSky.headers,
          },
          baseEnv: deps.hostEnv,
          minFreeBytes: freshSettings.storage.minFreeBytes,
          maxRuns: freshSettings.storage.maxRuns,
          maxBytes: freshSettings.storage.maxBytes,
          childRegistry: deps.childRegistryHook,
          resolveLaunch: deps.extHooks?.skydiveExtension?.resolveLaunch,
          signal,
          getStreamDimensions: () => getDeviceStreamDimensions(plugin, opts.deviceId),
          onVisualCue: emitNormalizedCue,
          onProgress: onProgress
            ? (u) => onProgress(u.text, u.stageIndex, u.stageTotal, u.phase)
            : undefined,
        });
      },
      getDefaultSkydiveConfig: () => ({
        runsDir: deps.paths.runsDir,
        splitterCacheDir,
        repoRoot: deps.repoRoot,
        skydiveDir: deps.skydiveDir,
        ospBaseUrl,
        ospToken: ep.token,
        ...(ep.caCertPath ? { ospCaCertPath: ep.caCertPath } : {}),
        llm: {
          provider: latestResolvedSky.provider,
          baseUrl: latestResolvedSky.baseUrl,
          model: latestResolvedSky.model,
          apiKey: latestResolvedSky.apiKey,
          dialect: latestSkyCfg.dialect,
          statefulKvCache: latestResolvedSky.statefulKvCache,
          headers: latestResolvedSky.headers,
        },
        baseEnv: deps.hostEnv,
      }),
      piExtension: deps.extHooks?.piExtension,
    });

    if (!wiredControllers.has(controller)) {
      wiredControllers.add(controller);
      controller.on("event", (payload: Record<string, unknown>) => {
        deps.onChatEvent?.(
          {
            pluginId: controller.pluginId,
            deviceId: controller.deviceId,
            sessionId: controller.sessionId,
            ...payload,
          },
          {
            pluginId: controller.pluginId,
            deviceId: controller.deviceId,
            sessionId: controller.sessionId,
          },
        );
      });
    }
    await controller.hydrateProjection();
    return { controller, plugin, settings, skyCfg: latestSkyCfg, resolvedSky: latestResolvedSky, ep, ospBaseUrl, platform };
  };

  app.get("/api/v1/sessions", async (c) => {
    const rawLimit = c.req.query("limit");
    const q = c.req.query("q")?.trim() || undefined;
    const pluginFilter = c.req.query("pluginId")?.trim() || undefined;
    const deviceFilter = c.req.query("deviceId")?.trim() || undefined;
    const platformRaw = c.req.query("platform")?.trim().toLowerCase();
    const platformFilter = platformRaw && platformRaw !== "all" ? platformRaw : undefined;
    const limit = rawLimit ? Math.max(1, Math.min(500, Number.parseInt(rawLimit, 10) || 50)) : 50;
    const filtered = await getSharedGlobalSessionIndex(deps.paths.piSessionsDir).listAll({
      pluginId: pluginFilter,
      deviceId: deviceFilter,
      platform: platformFilter,
      q,
    });
    const sessions = filtered.slice(0, limit).map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      createdAtMs: s.createdAtMs,
      updatedAtMs: s.updatedAtMs,
      messageCount: s.messageCount,
      modelId: s.modelId,
      thinkingLevel: s.thinkingLevel,
      pluginId: s.pluginId ?? null,
      deviceId: s.deviceId,
      platform: s.platform,
      deviceLabel: s.deviceLabel,
      updatedAt: toIsoTimestampUtc(s.updatedAtMs),
      readOnly: false,
      lastOutcome: s.lastOutcome,
    }));
    return c.json({ ok: true, total: filtered.length, sessions });
  });

  app.post("/api/v1/sessions/:sessionId/compact", async (c) => {
    deps.onActivity?.();
    const sessionId = parseSessionIdParam(c);
    const controller = deps.sessionRegistry.get(sessionId);
    if (!controller) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    const maybeCompact = (controller as { compactContext?: () => Promise<unknown> }).compactContext;
    if (typeof maybeCompact !== "function") {
      return c.json(
        {
          ok: false,
          errorCode: "NOT_IMPLEMENTED",
          error: "Context compaction is not implemented on this controller.",
          sessionId,
        },
        501,
      );
    }
    const result = await maybeCompact.call(controller);
    return c.json({ ok: true, sessionId, result: result ?? null });
  });

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = parseSessionIdParam(c);
    const proj = await readIndexedUiProjection(deps.paths.piSessionsDir, sessionId);
    if (!proj) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    const isRunning = deps.sessionRegistry.get(sessionId)?.isTurnActive ?? false;
    return c.json({ ok: true, session: { ...proj, isRunning } });
  });

  app.patch("/api/v1/sessions/:sessionId", jsonValidator(RenameSessionSchema), async (c) => {
    const sessionId = parseSessionIdParam(c);
    const { title } = c.req.valid("json");
    const proj = await readUiProjection(deps.paths.piSessionsDir, sessionId);
    if (!proj) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    proj.title = title;
    proj.updatedAtMs = Date.now();
    await writeUiProjectionAtomic(deps.paths.piSessionsDir, proj);
    return c.json({ ok: true, sessionId, title });
  });

  app.delete("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = parseSessionIdParam(c);
    await deps.sessionRegistry.remove(sessionId);
    const removed = await deleteSessionArtifacts({
      sessionDir: deps.paths.piSessionsDir,
      mediaRoot: deps.paths.chatMediaDir,
      sessionId,
    });
    return c.json({ ok: true, sessionId, ...removed });
  });

  app.get("/api/v1/sessions/:sessionId/export", async (c) => {
    const sessionId = parseSessionIdParam(c);
    const proj = await readIndexedUiProjection(deps.paths.piSessionsDir, sessionId);
    if (!proj) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    const markdown = renderChatMarkdown(proj.messages as PersistedChatMessage[], {
      title: proj.title ?? sessionId,
      deviceLabel: proj.deviceLabel ?? proj.deviceId ?? proj.deviceKey,
      pluginId: proj.pluginId,
      deviceId: proj.deviceId ?? proj.deviceKey,
      platform: proj.platform ?? "unknown",
      sessionId: proj.sessionId,
      modelId: proj.modelId ?? "default",
      thinkingLevel: proj.thinkingLevel ?? undefined,
    });
    return c.json({ ok: true, sessionId, markdown });
  });

  app.post("/api/v1/sessions/send", jsonValidator(ChatSendSchema), async (c) => {
    deps.onActivity?.();
    const req = c.req.valid("json");
    const target = await resolveTargetDevice({
      pluginId: req.pluginId,
      deviceId: req.deviceId,
      pluginRegistry: deps.pluginRegistry,
      resolveDeviceAlias: deps.extHooks?.resolveDeviceAlias,
    });
    const sessionId = req.sessionId ?? `sess-${randomUUID()}`;
    const { turnPromise } = await deps.sessionRegistry.withSessionLock(sessionId, async () => {
      if (req.sessionId) {
        await assertSessionTargetCompatible({
          sessionId,
          targetPluginId: target.pluginId,
          targetDeviceId: target.deviceId,
          targetPlatform: target.platform,
          piSessionsDir: deps.paths.piSessionsDir,
          sessionRegistry: deps.sessionRegistry,
          runningTasks: deps.tasks.running.values(),
        });
      }
      assertDeviceTurnAvailable(target.pluginId, target.deviceId, sessionId);
      const { controller } = await ensureDeviceController({
        pluginId: target.pluginId,
        deviceId: target.deviceId,
        sessionId,
        interactionMode: req.interactionMode,
      });
      const images = req.images?.length
        ? await persistPromptImages(deps.paths.chatMediaDir, sessionId, req.images)
        : undefined;
      return {
        turnPromise: controller.enqueueTurn({
          prompt: req.prompt,
          ...(images?.length ? { images } : {}),
          interactionMode: req.interactionMode,
          ...(req.model ? { model: req.model } : {}),
          ...(req.thinkingLevel ? { thinkingLevel: req.thinkingLevel } : {}),
          ...(req.locale ? { locale: req.locale } : {}),
        }),
      };
    });

    void turnPromise.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        deps.onChatEvent?.(
          { type: "session_error", pluginId: target.pluginId, deviceId: target.deviceId, sessionId, error: msg },
          { pluginId: target.pluginId, deviceId: target.deviceId, sessionId },
        );
        deps.onTaskEvent?.({
          type: "log",
          category: "session",
          level: "error",
          message: `${target.pluginId}/${target.deviceId}: ${msg}`,
          timestamp: toIsoTimestampUtc(Date.now()),
        });
      });
    return c.json({ ok: true, sessionId, pluginId: target.pluginId, deviceId: target.deviceId, interactionMode: req.interactionMode }, 202);
  });

  app.post("/api/v1/sessions/:sessionId/ask-user", jsonValidator(AskUserAnswerSchema), (c) => {
    deps.onActivity?.();
    const sessionId = parseSessionIdParam(c);
    const body = c.req.valid("json");
    const controller = deps.sessionRegistry.get(sessionId);
    if (!controller) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    const resolved = controller.resolveAskUser(body);
    if (!resolved) {
      throw new HttpRouteError(
        404,
        CORE_ERROR_CODES.NOT_FOUND,
        `No pending ask_user request '${body.requestId}' for session '${sessionId}'`,
      );
    }
    const cancelled = Boolean(body.cancelled);
    deps.onChatEvent?.(
      {
        pluginId: controller.pluginId,
        deviceId: controller.deviceId,
        sessionId,
        type: "CUSTOM",
        name: "ask_user_dismiss",
        value: { requestId: body.requestId, sessionId, cancelled },
      },
      { pluginId: controller.pluginId, deviceId: controller.deviceId, sessionId },
    );
    return c.json({ ok: true, sessionId, requestId: body.requestId, cancelled });
  });

  app.get("/api/v1/tasks", (c) => {
    const pluginId = c.req.query("pluginId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();
    const taskId = c.req.query("taskId")?.trim();
    const tasks = listAllTasks(deps.tasks)
      .filter((t) => (!pluginId || t.pluginId === pluginId) && (!deviceId || t.deviceId === deviceId) && (!taskId || t.taskId === taskId))
      .map(toTaskSnapshot);
    return c.json({ ok: true, count: tasks.length, tasks });
  });

  app.get("/api/v1/tasks/:taskId", (c) => {
    const taskId = parseDecodedParam(c, "taskId");
    const rec = getTaskRecord(deps.tasks, taskId);
    if (!rec) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Task '${taskId}' not found`);
    }
    return c.json({ ok: true, task: toTaskSnapshot(rec) });
  });

  app.post("/api/v1/tasks", jsonValidator(TaskRunRequestSchema), async (c) => {
    deps.onActivity?.();
    const req = c.req.valid("json");
    if (!req.deviceId) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "deviceId is required");
    }
    const target = await resolveTargetDevice({
      pluginId: req.pluginId,
      deviceId: req.deviceId,
      pluginRegistry: deps.pluginRegistry,
      resolveDeviceAlias: deps.extHooks?.resolveDeviceAlias,
    });
    const { pluginId, deviceId, plugin } = target;
    const rawPrompt = req.prompt?.trim() || "";
    const rawAnswer = req.answer?.trim() || "";
    const prompt = rawPrompt || rawAnswer;
    if (!prompt) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "prompt or answer is required");
    }

    const settings = await deps.settingsStore.load();
    const usePi = settings.usePiHarness || Boolean(req.sessionId) || Boolean(rawAnswer);
    const taskId = `task-${randomUUID()}`;
    const sessionId = req.newSession || !req.sessionId ? `sess-${randomUUID()}` : req.sessionId;
    const skydiveFixtures = extractSkydiveWebFixtures(req);
    const abortController = new AbortController();
    const rec: ManagedTaskRecord = {
      taskId,
      pluginId,
      deviceId,
      sessionId,
      prompt: rawPrompt || `[answer] ${rawAnswer}`,
      interactionMode: "non_interactive",
      startedAt: toIsoTimestampUtc(Date.now()),
      abortController,
      status: "running",
      outcome: null,
      hasWriteAction: false,
      pendingQuestion: null,
      assistantText: null,
      error: null,
      errorCode: null,
      reportPath: null,
      videoPath: null,
      isTerminal: false,
    };

    const publishUpdate = () => {
      deps.onTaskEvent?.(toControlTaskUpdated(rec, listBusyKeys(deps.tasks)));
      deps.onChatEvent?.(
        { type: "task_updated", task: toTaskSnapshot(rec) },
        { pluginId: rec.pluginId, deviceId: rec.deviceId, sessionId: rec.sessionId },
      );
    };

    if (usePi) {
      await deps.sessionRegistry.withSessionLock(sessionId, async () => {
        if (req.sessionId && !req.newSession) {
          await assertSessionTargetCompatible({
            sessionId,
            newSession: req.newSession,
            targetPluginId: pluginId,
            targetDeviceId: deviceId,
            targetPlatform: target.platform,
            piSessionsDir: deps.paths.piSessionsDir,
            sessionRegistry: deps.sessionRegistry,
            runningTasks: deps.tasks.running.values(),
          });
        }
        assertDeviceTurnAvailable(pluginId, deviceId, sessionId);
        const { controller } = await ensureDeviceController({
          pluginId,
          deviceId,
          sessionId,
          interactionMode: "non_interactive",
        });
        deps.tasks.running.set(taskId, rec);
        if (rawAnswer && controller.pendingQuestion) {
          controller.resolveAskUser({
            requestId: controller.pendingQuestion.requestId,
            answer: rawAnswer,
          });
        }
        const turnPrompt =
          rawAnswer && rawPrompt
            ? `User answered: ${rawAnswer}\n\n${rawPrompt}`
            : rawPrompt || `User answered: ${rawAnswer}`;
        let needsInput = false;
        let turnError: string | null = null;
        const onEvent = (ev: Record<string, unknown>) => {
          const agui =
            ev.type === "agui" && ev.event && typeof ev.event === "object"
              ? (ev.event as Record<string, unknown>)
              : null;
          if (ev.type === "needs_input" && ev.pendingQuestion && typeof ev.pendingQuestion === "object") {
            needsInput = true;
            rec.status = "needs_input";
            rec.pendingQuestion = ev.pendingQuestion as AskUserRequest;
            rec.isTerminal = false;
          } else if (
            (ev.type === "CUSTOM" && ev.name === "ask_user" && ev.value && typeof ev.value === "object") ||
            (agui?.type === "CUSTOM" && agui.name === "ask_user" && agui.value && typeof agui.value === "object")
          ) {
            const val = ((agui ?? ev).value as { request?: AskUserRequest }) ?? {};
            if (val.request) {
              needsInput = true;
              rec.status = "needs_input";
              rec.pendingQuestion = val.request;
              rec.isTerminal = false;
            }
          }
          if (ev.type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
            rec.assistantText = (rec.assistantText ?? "") + ev.delta;
          } else if (agui?.type === "TEXT_MESSAGE_CONTENT" && typeof agui.delta === "string") {
            rec.assistantText = (rec.assistantText ?? "") + agui.delta;
          } else if (ev.type === "turn_end") {
            if (!rec.assistantText && typeof ev.text === "string" && ev.text) {
              rec.assistantText = ev.text;
            }
            if (typeof ev.error === "string" && ev.error) {
              turnError = ev.error;
            }
          }
        };
        const onAbort = () => {
          void controller.abortActiveTurn();
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        controller.on("event", onEvent);
        publishUpdate();

        const turnPromise = controller.enqueueTurn({
          prompt: turnPrompt,
          interactionMode: "non_interactive",
          ...(skydiveFixtures ? { skydiveFixtures } : {}),
        });
        void (async () => {
          try {
            await turnPromise;
            rec.hasWriteAction = controller.writeActionLatched;
            if (!needsInput && controller.pendingQuestion) {
              needsInput = true;
              rec.status = "needs_input";
              rec.pendingQuestion = controller.pendingQuestion;
              rec.isTerminal = false;
            } else if (!needsInput && turnError) {
              rec.status = "failed";
              rec.outcome = "fail";
              rec.error = turnError;
              rec.isTerminal = true;
            } else if (!needsInput) {
              rec.status = abortController.signal.aborted ? "cancelled" : "completed";
              rec.outcome = abortController.signal.aborted ? "fail" : "pass";
              rec.isTerminal = true;
            }
          } catch (err) {
            rec.hasWriteAction = controller.writeActionLatched;
            rec.status = "failed";
            rec.outcome = "fail";
            rec.error = err instanceof Error ? err.message : String(err);
            rec.isTerminal = true;
          } finally {
            abortController.signal.removeEventListener("abort", onAbort);
            controller.off("event", onEvent);
            deps.tasks.running.delete(taskId);
            deps.tasks.completed.set(taskId, rec);
            publishUpdate();
          }
        })();
      });
      return c.json({ ok: true, taskId: rec.taskId, sessionId: rec.sessionId, task: toTaskSnapshot(rec) }, 202);
    }

    const deviceKey = `${pluginId}:${deviceId}`;
    await deps.sessionRegistry.withSessionLock(sessionId, async () => {
      if (req.sessionId && !req.newSession) {
        await assertSessionTargetCompatible({
          sessionId,
          newSession: req.newSession,
          targetPluginId: pluginId,
          targetDeviceId: deviceId,
          targetPlatform: target.platform,
          piSessionsDir: deps.paths.piSessionsDir,
          sessionRegistry: deps.sessionRegistry,
          runningTasks: deps.tasks.running.values(),
        });
      }
      assertDeviceTurnAvailable(pluginId, deviceId, sessionId);
      deps.tasks.running.set(taskId, rec);
      activeDeviceTurns.set(deviceKey, sessionId);
    });

    const skyCfg = resolveSkydiveModelConfig(settings);
    const resolvedSky = resolveLlmEndpoint(skyCfg, deps.hostEnv);
    const ep = deps.getServerEndpoint();
    const ospBaseUrl = `${ep.protocol ?? "http"}://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
    const platform = target.platform !== "unknown" ? target.platform : await resolveDevicePlatform(plugin, deviceId);
    publishUpdate();
    void (async () => {
      let releaseTurnLease: (() => Promise<void>) | null = null;
      try {
        releaseTurnLease = deps.onTurnLease ? await deps.onTurnLease(pluginId, deviceId) : null;
        const result = await runSkydiveCase({
          runId: taskId,
          prompt,
          runsDir: deps.paths.runsDir,
          splitterCacheDir,
          repoRoot: deps.repoRoot,
          skydiveDir: deps.skydiveDir,
          ospBaseUrl,
          ospToken: ep.token,
          ...(ep.caCertPath ? { ospCaCertPath: ep.caCertPath } : {}),
          pluginId,
          deviceId,
          platform,
          ...(req.targetGeneration !== undefined ? { targetGeneration: req.targetGeneration } : {}),
          ...(req.cookiesFile ? { cookiesFile: req.cookiesFile } : {}),
          ...(req.headersFile ? { headersFile: req.headersFile } : {}),
          ...(req.headers ? { headers: req.headers } : {}),
          ...(req.httpMockFiles?.length ? { httpMockFiles: req.httpMockFiles } : {}),
          maxWallSec: req.timeoutSec,
          llm: {
            provider: resolvedSky.provider,
            baseUrl: resolvedSky.baseUrl,
            model: resolvedSky.model,
            apiKey: resolvedSky.apiKey,
            dialect: skyCfg.dialect,
            statefulKvCache: resolvedSky.statefulKvCache,
            headers: resolvedSky.headers,
          },
          baseEnv: deps.hostEnv,
          minFreeBytes: settings.storage.minFreeBytes,
          maxRuns: settings.storage.maxRuns,
          maxBytes: settings.storage.maxBytes,
          childRegistry: deps.childRegistryHook,
          resolveLaunch: deps.extHooks?.skydiveExtension?.resolveLaunch,
          signal: abortController.signal,
          getStreamDimensions: () => getDeviceStreamDimensions(plugin, deviceId),
          onVisualCue: (cue) => {
            deps.onVisualCue?.(pluginId, deviceId, {
              type: "visual_cue",
              kind: cue.kind,
              nx: cue.nx,
              ny: cue.ny,
              ...(cue.nx2 !== undefined ? { nx2: cue.nx2 } : {}),
              ...(cue.ny2 !== undefined ? { ny2: cue.ny2 } : {}),
              ...(cue.label ? { label: cue.label } : {}),
            });
          },
        });
        rec.status = result.status;
        rec.outcome = result.outcome;
        rec.hasWriteAction = result.hasWriteAction;
        rec.error = result.error;
        rec.errorCode = result.errorCode ?? null;
        rec.reportPath = `${result.runDirectoryPath}/report.html`;
        rec.videoPath = result.hasVideo ? `${result.runDirectoryPath}/recording.mp4` : null;
        rec.isTerminal = true;
      } catch (err) {
        rec.status = "failed";
        rec.outcome = "fail";
        rec.error = err instanceof Error ? err.message : String(err);
        rec.isTerminal = true;
      } finally {
        if (activeDeviceTurns.get(deviceKey) === sessionId) activeDeviceTurns.delete(deviceKey);
        deps.tasks.running.delete(taskId);
        deps.tasks.completed.set(taskId, rec);
        void releaseTurnLease?.();
        publishUpdate();
      }
    })();

    return c.json({ ok: true, taskId: rec.taskId, sessionId: rec.sessionId, task: toTaskSnapshot(rec) }, 202);
  });

  app.post("/api/v1/tasks/stop", jsonValidator(StopTaskSchema), async (c) => {
    const raw = c.req.valid("json");
    const sessionId = raw.sessionId;
    let pluginId = raw.pluginId;
    let deviceId = raw.deviceId;
    if (deviceId) {
      const resolved = await resolveStopTargetDevice({
        pluginId,
        deviceId,
        pluginRegistry: deps.pluginRegistry,
        resolveDeviceAlias: deps.extHooks?.resolveDeviceAlias,
        hasDirectRunningMatch: (pid, did) =>
          [...deps.tasks.running.values()].some((r) => !r.isTerminal && r.deviceId === did && (!pid || r.pluginId === pid)) ||
          deps.sessionRegistry.list().some((ctrl) => ctrl.isTurnActive && ctrl.deviceId === did && (!pid || ctrl.pluginId === pid)),
      });
      pluginId = resolved.pluginId;
      deviceId = resolved.deviceId;
    }
    let abortedTasks = 0;
    for (const rec of deps.tasks.running.values()) {
      if (rec.isTerminal) continue;
      const matchesSession = Boolean(sessionId && rec.sessionId === sessionId);
      const matchesDevice = Boolean(deviceId && rec.deviceId === deviceId && (!pluginId || rec.pluginId === pluginId));
      if (matchesSession || matchesDevice) {
        rec.abortController.abort();
        abortedTasks += 1;
      }
    }
    const aborts: Promise<void>[] = [];
    for (const ctrl of deps.sessionRegistry.list()) {
      const matchesSession = Boolean(sessionId && ctrl.sessionId === sessionId);
      const matchesDevice = Boolean(deviceId && ctrl.deviceId === deviceId && (!pluginId || ctrl.pluginId === pluginId));
      if ((matchesSession || matchesDevice) && ctrl.isTurnActive) {
        aborts.push(ctrl.abortActiveTurn().catch(() => {}));
      }
    }
    if (aborts.length) await Promise.allSettled(aborts);
    const abortedSessions = aborts.length;
    const abortedCount = abortedTasks + abortedSessions;
    return c.json({
      ok: true,
      pluginId: pluginId ?? null,
      deviceId: deviceId ?? null,
      sessionId: sessionId ?? null,
      wasRunning: abortedCount > 0,
      abortedTasks,
      abortedSessions,
      abortedCount,
    });
  });
}
