import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  DeviceIdSchema,
  InteractionModeSchema,
  PluginIdSchema,
  TaskRunRequestSchema,
  toIsoTimestampUtc,
  type AskUserRequest,
  type DeviceId,
  type PluginId,
  type RunOutcome,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import { resolvePiModelConfig, resolveSkydiveModelConfig, type SettingsStore } from "../config/settings.ts";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import type { SessionRegistry } from "../pi/session-controller.ts";
import {
  deleteSessionArtifacts,
  listSessionSummaries,
  readUiProjection,
  writeUiProjectionAtomic,
  type PersistedChatMessage,
} from "../pi/session-persistence.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import { renderChatMarkdown } from "../skydive/markdown-export.ts";
import { runSkydiveCase, type SkydiveChildRegistryHook } from "../skydive/runner.ts";
import { formatLoopbackHost } from "../shared/utils.ts";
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

export interface ChatTaskRoutesDeps {
  readonly paths: CorePaths;
  readonly repoRoot: string;
  readonly settingsStore: SettingsStore;
  readonly pluginRegistry: PluginRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly sessionRegistry: SessionRegistry;
  readonly getServerEndpoint: () => { bindHost: string; port: number; token: string };
  readonly childRegistryHook: SkydiveChildRegistryHook;
  readonly tasks: Map<string, ManagedTaskRecord>;
  readonly onTaskEvent?: (event: Record<string, unknown>) => void;
  readonly onActivity?: () => void;
}

const RenameSessionSchema = z.object({
  title: z.string().trim().min(1).max(200),
});

const StopTaskSchema = z.object({
  pluginId: PluginIdSchema,
  deviceId: DeviceIdSchema,
});

const ChatSendSchema = z.object({
  pluginId: PluginIdSchema,
  deviceId: DeviceIdSchema,
  sessionId: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1),
  interactionMode: InteractionModeSchema.default("interactive"),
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

export function registerChatTaskRoutes(app: Hono, deps: ChatTaskRoutesDeps): void {
  installRouteErrorHandler(app);

  app.get("/api/v1/sessions", async (c) => {
    const rawLimit = c.req.query("limit");
    const q = c.req.query("q")?.trim().toLowerCase();
    const limit = rawLimit ? Math.max(1, Math.min(500, Number.parseInt(rawLimit, 10) || 50)) : 50;
    const all = await listSessionSummaries(deps.paths.piSessionsDir);
    const filtered = q
      ? all.filter((s) => s.title.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q))
      : all;
    return c.json({ ok: true, total: filtered.length, sessions: filtered.slice(0, limit) });
  });

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = parseDecodedParam(c, "sessionId");
    const proj = await readUiProjection(deps.paths.piSessionsDir, sessionId);
    if (!proj) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Session '${sessionId}' not found`);
    }
    return c.json({ ok: true, session: proj });
  });

  app.patch("/api/v1/sessions/:sessionId", jsonValidator(RenameSessionSchema), async (c) => {
    const sessionId = parseDecodedParam(c, "sessionId");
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
    const sessionId = parseDecodedParam(c, "sessionId");
    await deps.sessionRegistry.remove(sessionId);
    const removed = await deleteSessionArtifacts({
      sessionDir: deps.paths.piSessionsDir,
      mediaRoot: deps.paths.chatMediaDir,
      sessionId,
    });
    return c.json({ ok: true, sessionId, ...removed });
  });

  app.get("/api/v1/sessions/:sessionId/export", async (c) => {
    const sessionId = parseDecodedParam(c, "sessionId");
    const proj = await readUiProjection(deps.paths.piSessionsDir, sessionId);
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
    const plugin = deps.pluginRegistry.getPlugin(req.pluginId);
    if (!plugin) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${req.pluginId}' not found`);
    }
    const sessionId = req.sessionId ?? `sess-${randomUUID()}`;
    const settings = await deps.settingsStore.load();
    const piCfg = resolvePiModelConfig(settings);
    const skyCfg = resolveSkydiveModelConfig(settings);
    const resolvedSky = resolveLlmEndpoint(skyCfg);
    const ep = deps.getServerEndpoint();
    const ospBaseUrl = `http://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;
    const skills = await deps.pluginRegistry.getPluginSkills(req.pluginId);
    const firstSkillDir = skills.find((s) => s.sourcePath)?.sourcePath;

    const controller = deps.sessionRegistry.getOrCreate({
      sessionId,
      pluginId: req.pluginId,
      deviceId: req.deviceId,
      platform: "unknown",
      cwd: deps.paths.dataRoot,
      sessionDir: deps.paths.piSessionsDir,
      mediaRoot: deps.paths.chatMediaDir,
      port: plugin,
      toolDispatcher: deps.toolDispatcher,
      llmConfig: piCfg,
      thinkingLevel: piCfg.thinkingLevel,
      interactionMode: req.interactionMode,
      hostEnv: process.env,
      getPluginSkills: (pid) => {
        if (pid !== req.pluginId) return null;
        return {
          pluginId: req.pluginId,
          skillsDir: firstSkillDir ? firstSkillDir.replace(/[/\\][^/\\]+[/\\]SKILL\.md$/i, "") : undefined,
          skills: skills.filter((s) => !s.sourcePath).map((s) => ({ name: s.name, markdown: s.markdown })),
        };
      },
      runSkydive: async (input, signal, onProgress) =>
        runSkydiveCase({
          ...input,
          pluginId: req.pluginId,
          deviceId: req.deviceId,
          platform: "unknown",
          runsDir: deps.paths.runsDir,
          repoRoot: deps.repoRoot,
          ospBaseUrl,
          ospToken: ep.token,
          llm: {
            baseUrl: resolvedSky.baseUrl,
            model: resolvedSky.model,
            apiKey: resolvedSky.apiKey,
            dialect: skyCfg.dialect,
            statefulKvCache: resolvedSky.statefulKvCache,
          },
          baseEnv: process.env,
          minFreeBytes: settings.storage.minFreeBytes,
          maxRuns: settings.storage.maxRuns,
          maxBytes: settings.storage.maxBytes,
          childRegistry: deps.childRegistryHook,
          signal,
          onProgress: onProgress
            ? (u) => onProgress(u.text, u.stageIndex, u.stageTotal, u.phase)
            : undefined,
        }),
      getDefaultSkydiveConfig: () => ({
        runsDir: deps.paths.runsDir,
        repoRoot: deps.repoRoot,
        ospBaseUrl,
        ospToken: ep.token,
        llm: {
          baseUrl: resolvedSky.baseUrl,
          model: resolvedSky.model,
          apiKey: resolvedSky.apiKey,
          dialect: skyCfg.dialect,
          statefulKvCache: resolvedSky.statefulKvCache,
        },
        baseEnv: process.env,
      }),
    });

    void controller
      .enqueueTurn({ prompt: req.prompt, interactionMode: req.interactionMode })
      .catch((err) => {
        deps.onTaskEvent?.({
          type: "session_error",
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return c.json({ ok: true, sessionId, interactionMode: req.interactionMode }, 202);
  });

  app.get("/api/v1/tasks", (c) => {
    const pluginId = c.req.query("pluginId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();
    const taskId = c.req.query("taskId")?.trim();
    const tasks = [...deps.tasks.values()]
      .filter((t) => (!pluginId || t.pluginId === pluginId) && (!deviceId || t.deviceId === deviceId) && (!taskId || t.taskId === taskId))
      .map(toTaskSnapshot);
    return c.json({ ok: true, count: tasks.length, tasks });
  });

  app.get("/api/v1/tasks/:taskId", (c) => {
    const taskId = parseDecodedParam(c, "taskId");
    const rec = deps.tasks.get(taskId);
    if (!rec) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Task '${taskId}' not found`);
    }
    return c.json({ ok: true, task: toTaskSnapshot(rec) });
  });

  app.post("/api/v1/tasks", jsonValidator(TaskRunRequestSchema), async (c) => {
    deps.onActivity?.();
    const req = c.req.valid("json");
    if (!req.pluginId || !req.deviceId) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "pluginId and deviceId are required");
    }
    const plugin = deps.pluginRegistry.getPlugin(req.pluginId);
    if (!plugin) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${req.pluginId}' not found`);
    }
    const prompt = req.prompt?.trim() ?? req.answer?.trim() ?? "";
    if (!prompt) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "prompt or answer is required");
    }

    const taskId = `task-${randomUUID()}`;
    const sessionId = req.sessionId ?? `sess-${randomUUID()}`;
    const abortController = new AbortController();
    const rec: ManagedTaskRecord = {
      taskId,
      pluginId: req.pluginId,
      deviceId: req.deviceId,
      sessionId,
      prompt,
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
    deps.tasks.set(taskId, rec);

    const settings = await deps.settingsStore.load();
    const skyCfg = resolveSkydiveModelConfig(settings);
    const resolvedSky = resolveLlmEndpoint(skyCfg);
    const ep = deps.getServerEndpoint();
    const ospBaseUrl = `http://${formatLoopbackHost(ep.bindHost)}:${ep.port}`;

    void (async () => {
      try {
        const result = await runSkydiveCase({
          runId: taskId,
          prompt,
          runsDir: deps.paths.runsDir,
          repoRoot: deps.repoRoot,
          ospBaseUrl,
          ospToken: ep.token,
          pluginId: req.pluginId!,
          deviceId: req.deviceId!,
          platform: "unknown",
          maxWallSec: req.timeoutSec,
          llm: {
            baseUrl: resolvedSky.baseUrl,
            model: resolvedSky.model,
            apiKey: resolvedSky.apiKey,
            dialect: skyCfg.dialect,
            statefulKvCache: resolvedSky.statefulKvCache,
          },
          baseEnv: process.env,
          minFreeBytes: settings.storage.minFreeBytes,
          maxRuns: settings.storage.maxRuns,
          maxBytes: settings.storage.maxBytes,
          childRegistry: deps.childRegistryHook,
          signal: abortController.signal,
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
        deps.onTaskEvent?.({ type: "task_updated", task: toTaskSnapshot(rec) });
      }
    })();

    return c.json({ ok: true, task: toTaskSnapshot(rec) }, 202);
  });

  app.post("/api/v1/tasks/stop", jsonValidator(StopTaskSchema), (c) => {
    const { pluginId, deviceId } = c.req.valid("json");
    let wasRunning = false;
    for (const rec of deps.tasks.values()) {
      if (!rec.isTerminal && rec.pluginId === pluginId && rec.deviceId === deviceId) {
        rec.abortController.abort();
        wasRunning = true;
      }
    }
    return c.json({ ok: true, pluginId, deviceId, wasRunning });
  });
}
