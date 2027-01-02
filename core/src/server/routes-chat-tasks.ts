import { randomUUID } from "node:crypto";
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
import { resolveSkydiveModelConfig, type SettingsStore } from "../config/settings.ts";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { getSharedGlobalSessionIndex } from "../pi/global-session-index.ts";
import type { SessionRegistry } from "../pi/session-controller.ts";
import {
  deleteSessionArtifacts,
  readIndexedUiProjection,
  readUiProjection,
  stripInlineMediaFromMessages,
  writeUiProjectionAtomic,
  type PersistedChatMessage,
  type PiSessionUIProjection,
} from "../pi/session-persistence.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import { renderChatMarkdown } from "../skydive/markdown-export.ts";
import { resolveMentionPrompt } from "../skydive/mention-resolver.ts";
import { refreshPersistedRunCardsFromDisk } from "../skydive/run-card-loader.ts";
import { runSkydiveCase, type SkydiveChildRegistryHook } from "../skydive/runner.ts";
import { formatLoopbackHost } from "../shared/utils.ts";
import { createChatSessionRouting, getDeviceStreamDimensions, resolveDevicePlatform } from "./chat-session-routing.ts";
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
import { collectBusyDeviceKeys, toControlTaskUpdated } from "./task-control-events.ts";
import {
  applyRunRefToTaskRecord,
  collectRunRefsFromProjection,
  deriveRunIdFromReportPath,
  extractRunRefFromTaskEvent,
} from "./task-run-metadata.ts";

export { toControlTaskUpdated };

export interface ManagedTaskRecord {
  readonly taskId: string;
  pluginId: PluginId;
  deviceId: DeviceId;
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
  runId?: string | null;
  runIds?: string[];
  isTerminal: boolean;
  finishedAtMs?: number;
  done?: Promise<void>;
}

export interface TaskStore {
  readonly running: Map<string, ManagedTaskRecord>;
  readonly completed: LRUCache<string, ManagedTaskRecord>;
  readonly maxTerminalTasks?: number;
  readonly needsInputTtlMs?: number;
}

const DEFAULT_MAX_TERMINAL_TASKS = 200;
const DEFAULT_TASK_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NEEDS_INPUT_TTL_MS = 30 * 60 * 1000;

export function createTaskStore(
  maxCompleted = DEFAULT_MAX_TERMINAL_TASKS,
  ttlMs = DEFAULT_TASK_TTL_MS,
  needsInputTtlMs = DEFAULT_NEEDS_INPUT_TTL_MS,
): TaskStore {
  const maxTerminalTasks = Math.max(1, Math.floor(maxCompleted));
  return {
    running: new Map<string, ManagedTaskRecord>(),
    completed: new LRUCache<string, ManagedTaskRecord>({
      max: maxTerminalTasks,
      ttl: Math.max(1, ttlMs),
      allowStale: false,
      ttlAutopurge: true,
    }),
    maxTerminalTasks,
    needsInputTtlMs: Math.max(1, needsInputTtlMs),
  };
}

function taskAgeAnchorMs(rec: ManagedTaskRecord): number {
  return rec.finishedAtMs ?? (Date.parse(rec.startedAt) || 0);
}

export function pruneTaskStore(store: TaskStore, nowMs = Date.now()): void {
  const needsInputTtlMs = store.needsInputTtlMs ?? DEFAULT_NEEDS_INPUT_TTL_MS;
  const maxTerminalTasks = Math.max(1, store.maxTerminalTasks ?? DEFAULT_MAX_TERMINAL_TASKS);
  store.completed.purgeStale?.();
  for (const [taskId, rec] of [...store.running.entries()]) {
    if (rec.isTerminal) {
      store.running.delete(taskId);
      store.completed.set(taskId, rec);
    } else if (rec.status === "needs_input" && nowMs - taskAgeAnchorMs(rec) >= needsInputTtlMs) {
      rec.abortController.abort();
      store.running.delete(taskId);
    }
  }
  const terminal: Array<{ taskId: string; finishedAtMs: number }> = [];
  for (const [taskId, rec] of [...store.completed.entries()]) {
    const anchor = taskAgeAnchorMs(rec);
    if (!rec.isTerminal && rec.status === "needs_input" && nowMs - anchor >= needsInputTtlMs) {
      store.completed.delete(taskId);
      continue;
    }
    if (rec.isTerminal) terminal.push({ taskId, finishedAtMs: anchor });
  }
  if (terminal.length > maxTerminalTasks) {
    terminal.sort((a, b) => a.finishedAtMs - b.finishedAtMs);
    for (const { taskId } of terminal.slice(0, terminal.length - maxTerminalTasks)) {
      store.completed.delete(taskId);
    }
  }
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
  selectedIds: z.array(z.string()).optional(),
  cancelled: z.boolean().optional(),
});

export function toTaskSnapshot(rec: ManagedTaskRecord) {
  const runId = rec.runId ?? deriveRunIdFromReportPath(rec.reportPath);
  const storedRunIds = rec.runIds ?? [];
  const runIds = storedRunIds.length > 0 ? [...storedRunIds] : runId ? [runId] : [];
  return {
    taskId: rec.taskId,
    pluginId: rec.pluginId,
    deviceId: rec.deviceId,
    sessionId: rec.sessionId,
    runId,
    runIds,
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
  const { activeDeviceTurns, assertDeviceTurnAvailable, ensureDeviceController, enqueueChatTurn, splitterCacheDir } = createChatSessionRouting(deps);

  app.get("/api/v1/sessions", async (c) => {
    const rawLimit = c.req.query("limit");
    const rawOffset = c.req.query("offset");
    const q = c.req.query("q")?.trim() || undefined;
    const pluginFilter = c.req.query("pluginId")?.trim() || undefined;
    const deviceFilter = c.req.query("deviceId")?.trim() || undefined;
    const platformRaw = c.req.query("platform")?.trim().toLowerCase();
    const platformFilter = platformRaw && platformRaw !== "all" ? platformRaw : undefined;
    const limit = rawLimit ? Math.max(1, Math.min(500, Number.parseInt(rawLimit, 10) || 200)) : 200;
    const offset = rawOffset ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;
    const filtered = (await getSharedGlobalSessionIndex(deps.paths.piSessionsDir).listAll({
      pluginId: pluginFilter,
      deviceId: deviceFilter,
      platform: platformFilter,
      q,
    })).filter((s) => s.hasProjection);
    const page = filtered.slice(offset, offset + limit);
    const sessions = page.map((s) => {
      const controller = deps.sessionRegistry.get(s.sessionId);
      const isRunning = controller?.isTurnActive ?? false;
      const status = isRunning ? (controller?.pendingQuestion ? "needs_input" : "running") : "idle";
      return {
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
        status,
        isRunning,
        lastOutcome: s.lastOutcome,
        lastRunOutcome: s.lastOutcome,
      };
    });
    return c.json({
      ok: true,
      total: filtered.length,
      limit,
      offset,
      hasMore: offset + sessions.length < filtered.length,
      sessions,
    });
  });

  app.post("/api/v1/sessions/:sessionId/compact", async (c) => {
    deps.onActivity?.();
    const sessionId = parseSessionIdParam(c);
    const controller = deps.sessionRegistry.get(sessionId);
    if (!controller) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    if (controller.isTurnActive) {
      throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, "Cannot compact an active session");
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

  app.post("/api/v1/sessions/:sessionId/steer", jsonValidator(z.object({ text: z.string().trim().min(1) })), async (c) => {
    const sessionId = parseSessionIdParam(c);
    const { text } = c.req.valid("json");
    deps.onActivity?.();
    const controller = deps.sessionRegistry.get(sessionId);
    if (!await controller?.steer(text)) {
      throw new HttpRouteError(409, CORE_ERROR_CODES.BAD_REQUEST, "Session has no active Pi turn accepting steering");
    }
    return c.json({ ok: true, steered: true });
  });

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = parseSessionIdParam(c);
    const controller = deps.sessionRegistry.get(sessionId);
    let proj = await readIndexedUiProjection(deps.paths.piSessionsDir, sessionId);
    if (!proj && controller) {
      const activeTurn = controller.getActiveTurnSnapshot();
      proj = {
        schemaVersion: 2,
        sessionId,
        deviceKey: `${controller.pluginId}:${controller.deviceId}`,
        pluginId: controller.pluginId,
        deviceId: controller.deviceId,
        platform: controller.platform,
        deviceLabel: controller.deviceId,
        title: sessionId,
        messages: activeTurn ? [activeTurn.assistantMessage] : [],
        lastOriginalUserPrompt: "",
        modelId: controller.currentLlmConfig.model,
        thinkingLevel: null,
        pendingQuestion: controller.pendingQuestion,
        followUpQueue: [],
        contextWindowState: null,
        updatedAtMs: Date.now(),
      } satisfies PiSessionUIProjection;
    }
    if (!proj) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    const isRunning = controller?.isTurnActive ?? false;
    const activeTurn = controller?.getActiveTurnSnapshot() ?? null;
    const activeMessageId = activeTurn?.assistantMessage.id ?? null;
    const alreadyPersisted = Boolean(activeMessageId && proj.messages.some((message) => message.id === activeMessageId));
    const rawMessages =
      activeTurn && !alreadyPersisted ? [...proj.messages, activeTurn.assistantMessage] : proj.messages;
    const includeMediaRaw = c.req.query("includeMedia")?.trim().toLowerCase();
    const includeMedia = includeMediaRaw !== "false" && includeMediaRaw !== "0";
    const refreshedMessages = await refreshPersistedRunCardsFromDisk(rawMessages, deps.paths.runsDir);
    const messages = includeMedia ? refreshedMessages : stripInlineMediaFromMessages(refreshedMessages);
    return c.json({
      ok: true,
      session: {
        ...proj,
        messages,
        ...(includeMedia ? {} : { mediaOmitted: true }),
        isRunning,
        activeTurnStartedAtMs: activeTurn?.startedAtMs ?? null,
        activeTurnPhase: activeTurn?.phase ?? null,
        activeTurnMessageId: activeMessageId,
      },
    });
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
    deps.onTaskEvent?.({ type: "busy_devices_changed", busyDeviceKeys: collectBusyDeviceKeys(deps.tasks, deps.sessionRegistry) });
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
    const releasePin = deps.sessionRegistry.pin(sessionId);
    try {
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
        const controller = await ensureDeviceController({
          pluginId: target.pluginId,
          deviceId: target.deviceId,
          sessionId,
          interactionMode: req.interactionMode,
        });
        const images = req.images?.length
          ? await persistPromptImages(deps.paths.chatMediaDir, sessionId, req.images)
          : undefined;
        return {
          turnPromise: enqueueChatTurn(controller, {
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
    } finally {
      releasePin();
    }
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
    pruneTaskStore(deps.tasks);
    const pluginId = c.req.query("pluginId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();
    const taskId = c.req.query("taskId")?.trim();
    const tasks = listAllTasks(deps.tasks)
      .filter((t) => (!pluginId || t.pluginId === pluginId) && (!deviceId || t.deviceId === deviceId) && (!taskId || t.taskId === taskId))
      .map(toTaskSnapshot);
    return c.json({ ok: true, count: tasks.length, tasks, busyDeviceKeys: collectBusyDeviceKeys(deps.tasks, deps.sessionRegistry) });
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
      runId: null,
      runIds: [],
      isTerminal: false,
    };

    const publishUpdate = () => {
      deps.onTaskEvent?.(toControlTaskUpdated(rec, collectBusyDeviceKeys(deps.tasks, deps.sessionRegistry)));
      deps.onChatEvent?.(
        { type: "task_updated", task: toTaskSnapshot(rec) },
        { pluginId: rec.pluginId, deviceId: rec.deviceId, sessionId: rec.sessionId },
      );
    };

    const timeoutSec =
      typeof req.timeoutSec === "number" && Number.isFinite(req.timeoutSec) && req.timeoutSec > 0
        ? req.timeoutSec
        : null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutMessage: string | null = null;
    let taskDeadlineMs: number | null = null;
    const clearTaskTimeout = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };
    const armTaskTimeout = () => {
      if (timeoutSec === null || timeoutTimer !== null) return;
      taskDeadlineMs = Date.now() + Math.max(1, Math.round(timeoutSec * 1000));
      const message = `Task timed out after ${timeoutSec}s`;
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        timeoutMessage = message;
        const timeoutError = new Error(message);
        timeoutError.name = "TimeoutError";
        rec.abortController.abort(timeoutError);
      }, Math.max(1, taskDeadlineMs - Date.now()));
      timeoutTimer.unref?.();
    };
    const timedOutErrorMessage = (): string | null => {
      const reason = rec.abortController.signal.reason;
      if (reason instanceof Error && reason.name === "TimeoutError" && reason.message) return reason.message;
      return timeoutMessage;
    };

    if (usePi) {
      const releasePin = deps.sessionRegistry.pin(sessionId);
      let pinHandedOffToTask = false;
      const lockPromise = deps.sessionRegistry.withSessionLock(sessionId, async () => {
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
        const controller = await ensureDeviceController({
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
            clearTaskTimeout();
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
              clearTaskTimeout();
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
          const runRef = extractRunRefFromTaskEvent(ev);
          if (runRef) applyRunRefToTaskRecord(rec, runRef);
        };
        const onAbort = () => {
          void controller.abortActiveTurn();
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        controller.on("event", onEvent);
        publishUpdate();

        const mentionCtx = turnPrompt.includes("@") && deps.extHooks?.resolveMentionContext
          ? await Promise.resolve(deps.extHooks.resolveMentionContext()).catch(() => null)
          : null;
        const resolvedTurnPrompt = mentionCtx?.mentionSources
          ? await resolveMentionPrompt({
              prompt: turnPrompt,
              sources: mentionCtx.mentionSources as unknown as Parameters<typeof resolveMentionPrompt>[0]["sources"],
              runsRoot: deps.paths.runsDir,
            }).catch(() => turnPrompt)
          : turnPrompt;
        armTaskTimeout();
        const turnPromise = controller.enqueueTurn({
          turnId: taskId,
          prompt: resolvedTurnPrompt,
          interactionMode: "non_interactive",
          ...(taskDeadlineMs !== null ? { deadlineMs: taskDeadlineMs } : {}),
          ...(skydiveFixtures ? { skydiveFixtures } : {}),
        });
        rec.done = (async () => {
          try {
            await turnPromise;
            rec.hasWriteAction = controller.writeActionLatched;
            const timeoutError = timedOutErrorMessage();
            if (timeoutError && !needsInput) {
              rec.status = "failed";
              rec.outcome = "fail";
              rec.error = timeoutError;
              rec.isTerminal = true;
            } else if (!needsInput && controller.pendingQuestion) {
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
            const timeoutError = timedOutErrorMessage();
            rec.status = "failed";
            rec.outcome = "fail";
            rec.error = timeoutError ?? (err instanceof Error ? err.message : String(err));
            rec.isTerminal = true;
          } finally {
            clearTaskTimeout();
            abortController.signal.removeEventListener("abort", onAbort);
            controller.off("event", onEvent);
            const proj = await readIndexedUiProjection(deps.paths.piSessionsDir, sessionId).catch(() => null);
            for (const ref of collectRunRefsFromProjection(proj)) applyRunRefToTaskRecord(rec, ref);
            deps.tasks.running.delete(taskId);
            rec.finishedAtMs = Date.now();
            deps.tasks.completed.set(taskId, rec);
            pruneTaskStore(deps.tasks);
            publishUpdate();
            releasePin();
          }
        })();
        pinHandedOffToTask = true;
      });
      try {
        await lockPromise;
      } finally {
        if (!pinHandedOffToTask) releasePin();
      }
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

    let skyCfg: ReturnType<typeof resolveSkydiveModelConfig>;
    let resolvedSky: ReturnType<typeof resolveLlmEndpoint>;
    let ep: ReturnType<typeof deps.getServerEndpoint>;
    let ospBaseUrl: string;
    let platform: Awaited<ReturnType<typeof resolveDevicePlatform>>;
    try {
      skyCfg = resolveSkydiveModelConfig(settings);
      resolvedSky = resolveLlmEndpoint(skyCfg, deps.hostEnv);
      ep = deps.getServerEndpoint();
      ospBaseUrl = `${ep.protocol ?? "http"}://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
      platform = target.platform !== "unknown" ? target.platform : await resolveDevicePlatform(plugin, deviceId);
    } catch (err) {
      deps.tasks.running.delete(taskId);
      if (activeDeviceTurns.get(deviceKey) === sessionId) activeDeviceTurns.delete(deviceKey);
      throw err;
    }
    publishUpdate();
    armTaskTimeout();
    rec.done = (async () => {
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
          ...(taskDeadlineMs !== null ? { deadlineMs: taskDeadlineMs } : {}),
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
        const timeoutError = timedOutErrorMessage();
        rec.status = timeoutError ? "failed" : result.status;
        rec.outcome = timeoutError ? "fail" : result.outcome;
        rec.hasWriteAction = result.hasWriteAction;
        rec.error = timeoutError ?? result.error;
        rec.errorCode = result.errorCode ?? null;
        applyRunRefToTaskRecord(rec, {
          runId: result.runId,
          runDirectoryPath: result.runDirectoryPath,
          hasVideo: result.hasVideo,
        });
        rec.isTerminal = true;
      } catch (err) {
        const timeoutError = timedOutErrorMessage();
        rec.status = "failed";
        rec.outcome = "fail";
        rec.error = timeoutError ?? (err instanceof Error ? err.message : String(err));
        rec.isTerminal = true;
      } finally {
        clearTaskTimeout();
        if (activeDeviceTurns.get(deviceKey) === sessionId) activeDeviceTurns.delete(deviceKey);
        deps.tasks.running.delete(taskId);
        rec.finishedAtMs = Date.now();
        deps.tasks.completed.set(taskId, rec);
        pruneTaskStore(deps.tasks);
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
    const taskDonePromises: Promise<void>[] = [];
    for (const rec of deps.tasks.running.values()) {
      if (rec.isTerminal) continue;
      const matchesSession = Boolean(sessionId && rec.sessionId === sessionId);
      const matchesDevice = Boolean(deviceId && rec.deviceId === deviceId && (!pluginId || rec.pluginId === pluginId));
      if (matchesSession || matchesDevice) {
        rec.abortController.abort();
        abortedTasks += 1;
        if (rec.done) taskDonePromises.push(rec.done.catch(() => {}));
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
    const pendingSettle = [...aborts, ...taskDonePromises];
    if (pendingSettle.length) {
      await Promise.race([
        Promise.allSettled(pendingSettle),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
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
