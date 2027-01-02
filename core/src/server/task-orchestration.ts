import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import {
  CORE_ERROR_CODES,
  toIsoTimestampUtc,
  type AskUserRequest,
  type DeviceId,
  type PluginId,
  type RunOutcome,
  type TaskRunRequest,
} from "@anyscreendive/protocol";
import { resolveSkydiveModelConfig } from "../config/settings.ts";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { readIndexedUiProjection } from "../pi/session-persistence.ts";
import { resolveSkydiveOutcome } from "../pi/pure-output-trim.ts";
import { resolveMentionPrompt } from "../skydive/mention-resolver.ts";
import { runSkydiveCase } from "../skydive/runner.ts";
import { formatLoopbackHost } from "../shared/utils.ts";
import { getDeviceStreamDimensions, resolveDevicePlatform } from "./chat-session-routing.ts";
import {
  assertSessionTargetCompatible,
  extractSkydiveWebFixtures,
  resolveTargetDevice,
} from "./device-target-guard.ts";
import { HttpRouteError } from "./route-helpers.ts";
import { collectBusyDeviceKeys, toControlTaskUpdated } from "./task-control-events.ts";
import {
  applyRunRefToTaskRecord,
  collectRunRefsFromProjection,
  extractRunRefFromTaskEvent,
  runRefFromCard,
} from "./task-run-metadata.ts";
import {
  pruneTaskStore,
  toTaskSnapshot,
  type ChatTaskRoutesDeps,
  type ManagedTaskRecord,
} from "./routes-chat-tasks.ts";
import type { createChatSessionRouting } from "./chat-session-routing.ts";

export interface ObservedTurnRunCard {
  readonly runId: string;
  readonly status: string;
  readonly outcome: RunOutcome;
  readonly hasWriteAction: boolean;
  readonly errorText: string | null;
}

export interface DerivedPiTurnOutcome {
  readonly status: "completed" | "failed" | "inconclusive" | "cancelled";
  readonly outcome: RunOutcome;
  readonly error: string | null;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractRunCardFromEvent(ev: Record<string, unknown>): Record<string, unknown> | null {
  const direct = asRec(ev.runCard);
  if (direct) return direct;
  const agui = asRec(ev.event);
  if (!agui) return null;
  return asRec(agui.runCard) ?? asRec(asRec(agui.details)?.runCard) ?? asRec(asRec(agui.value)?.runCard);
}

/** Records terminal RunCard snapshots observed during a single `usePi` turn in last-updated order. */
export function recordTurnRunCardEvent(
  cards: Map<string, ObservedTurnRunCard>,
  ev: Record<string, unknown>,
): void {
  const raw = extractRunCardFromEvent(ev);
  if (!raw) return;
  const runId = typeof raw.runId === "string" ? raw.runId.trim() : "";
  if (!runId) return;
  const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
  if (!status || status === "running" || status === "compiling" || raw.isTerminal === false) return;
  const outcome = resolveSkydiveOutcome({
    outcome: raw.outcome,
    status: raw.status,
    inconclusiveCount: raw.inconclusiveCount,
  });
  const errorText = typeof raw.errorText === "string" && raw.errorText.trim() ? raw.errorText.trim() : null;
  const prev = cards.get(runId);
  cards.delete(runId);
  cards.set(runId, {
    runId,
    status,
    outcome,
    hasWriteAction: prev?.hasWriteAction === true || raw.hasWriteAction === true,
    errorText,
  });
}

/** Derives truthful three-state outcome from the last terminal RunCard executed in this turn. */
export function derivePiTurnOutcome(input: {
  readonly aborted: boolean;
  readonly turnRunCards: Iterable<ObservedTurnRunCard>;
}): DerivedPiTurnOutcome {
  if (input.aborted) return { status: "cancelled", outcome: "fail", error: null };
  let last: ObservedTurnRunCard | null = null;
  for (const card of input.turnRunCards) last = card;
  if (!last) return { status: "completed", outcome: "pass", error: null };
  if (last.outcome === "fail") {
    return { status: "failed", outcome: "fail", error: last.errorText };
  }
  if (last.outcome === "inconclusive") {
    return { status: "inconclusive", outcome: "inconclusive", error: last.errorText };
  }
  return { status: "completed", outcome: "pass", error: null };
}

function createTaskTimeout(rec: ManagedTaskRecord, timeoutSec: number | null) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timeoutMessage: string | null = null;
  let deadlineMs: number | null = null;
  return {
    getDeadlineMs: () => deadlineMs,
    clear: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    arm: () => {
      if (timeoutSec === null || timer !== null) return;
      deadlineMs = Date.now() + Math.max(1, Math.round(timeoutSec * 1000));
      const message = `Task timed out after ${timeoutSec}s`;
      timer = setTimeout(() => {
        timer = null;
        timeoutMessage = message;
        const timeoutError = new Error(message);
        timeoutError.name = "TimeoutError";
        rec.abortController.abort(timeoutError);
      }, Math.max(1, deadlineMs - Date.now()));
      timer.unref?.();
    },
    timedOutErrorMessage: (): string | null => {
      const reason = rec.abortController.signal.reason;
      if (reason instanceof Error && reason.name === "TimeoutError" && reason.message) return reason.message;
      return timeoutMessage;
    },
  };
}

/** Updates task `assistantText`, resetting stale preamble on `TOOL_CALL_START` to match `pure-active-turn`. */
export function applyTaskAssistantTextEvent(
  state: { assistantText: string | null; sawToolCall: boolean },
  ev: Record<string, unknown>,
): string | null {
  const agui = asRec(ev.event);
  if (ev.type === "TOOL_CALL_START" || agui?.type === "TOOL_CALL_START") {
    state.sawToolCall = true;
    state.assistantText = "";
  } else if (ev.type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
    state.assistantText = (state.assistantText ?? "") + ev.delta;
  } else if (agui?.type === "TEXT_MESSAGE_CONTENT" && typeof agui.delta === "string") {
    state.assistantText = (state.assistantText ?? "") + agui.delta;
  } else if (ev.type === "turn_end") {
    const fallbackText = state.sawToolCall
      ? typeof ev.trailingText === "string"
        ? ev.trailingText
        : ""
      : typeof ev.text === "string"
        ? ev.text
        : "";
    if (!state.assistantText && fallbackText) state.assistantText = fallbackText;
    if (typeof ev.error === "string" && ev.error) return ev.error;
  }
  return null;
}

export async function handleCreateTaskRequest(
  c: Context,
  req: TaskRunRequest,
  deps: ChatTaskRoutesDeps,
  routing: ReturnType<typeof createChatSessionRouting>,
): Promise<Response> {
  deps.onActivity?.();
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
  const taskTimeout = createTaskTimeout(rec, timeoutSec);

  if (usePi) {
    const releaseReservation = routing.reserveDeviceTurn(pluginId, deviceId, sessionId);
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
      routing.assertDeviceTurnAvailable(pluginId, deviceId, sessionId);
      const controller = await routing.ensureDeviceController({
        pluginId,
        deviceId,
        sessionId,
        interactionMode: "non_interactive",
        ...(req.hostToolsMode ? { hostToolsMode: req.hostToolsMode } : {}),
        isNewSession: Boolean(req.newSession || !req.sessionId),
      });
      deps.tasks.running.set(taskId, rec);
      if (rawAnswer && controller.pendingQuestion) {
        controller.resolveAskUser({ requestId: controller.pendingQuestion.requestId, answer: rawAnswer });
      }
      const turnPrompt =
        rawAnswer && rawPrompt
          ? `User answered: ${rawAnswer}\n\n${rawPrompt}`
          : rawPrompt || `User answered: ${rawAnswer}`;
      let needsInput = false;
      let turnError: string | null = null;
      const textState = { assistantText: rec.assistantText, sawToolCall: false };
      const turnRunCards = new Map<string, ObservedTurnRunCard>();
      const onEvent = (ev: Record<string, unknown>) => {
        const agui = asRec(ev.event);
        if (ev.type === "needs_input" && asRec(ev.pendingQuestion)) {
          needsInput = true;
          taskTimeout.clear();
          rec.status = "needs_input";
          rec.pendingQuestion = ev.pendingQuestion as AskUserRequest;
          rec.isTerminal = false;
        } else if (
          (ev.type === "CUSTOM" && ev.name === "ask_user" && asRec(ev.value)) ||
          (agui?.type === "CUSTOM" && agui.name === "ask_user" && asRec(agui.value))
        ) {
          const val = ((agui ?? ev).value as { request?: AskUserRequest }) ?? {};
          if (val.request) {
            needsInput = true;
            taskTimeout.clear();
            rec.status = "needs_input";
            rec.pendingQuestion = val.request;
            rec.isTerminal = false;
          }
        }
        const evErr = applyTaskAssistantTextEvent(textState, ev);
        rec.assistantText = textState.assistantText;
        if (evErr) turnError = evErr;
        recordTurnRunCardEvent(turnRunCards, ev);
        const runRef = extractRunRefFromTaskEvent(ev) ?? runRefFromCard(asRec(agui?.value)?.runCard);
        if (runRef) applyRunRefToTaskRecord(rec, runRef);
      };
      const onAbort = () => {
        void controller.abortActiveTurn();
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      controller.on("event", onEvent);
      publishUpdate();

      const mentionCtx =
        turnPrompt.includes("@") && deps.extHooks?.resolveMentionContext
          ? await Promise.resolve(deps.extHooks.resolveMentionContext()).catch(() => null)
          : null;
      const resolvedTurnPrompt = mentionCtx?.mentionSources
        ? await resolveMentionPrompt({
            prompt: turnPrompt,
            sources: mentionCtx.mentionSources as unknown as Parameters<typeof resolveMentionPrompt>[0]["sources"],
            runsRoot: deps.paths.runsDir,
          }).catch(() => turnPrompt)
        : turnPrompt;
      taskTimeout.arm();
      const deadlineMs = taskTimeout.getDeadlineMs();
      const turnPromise = controller.enqueueTurn({
        turnId: taskId,
        prompt: resolvedTurnPrompt,
        interactionMode: "non_interactive",
        ...(deadlineMs !== null ? { deadlineMs } : {}),
        ...(timeoutSec !== null ? { taskTimeoutSec: timeoutSec } : {}),
        ...(skydiveFixtures ? { skydiveFixtures } : {}),
      });
      rec.done = (async () => {
        try {
          await turnPromise;
          const cardWrite = [...turnRunCards.values()].some((card) => card.hasWriteAction);
          rec.hasWriteAction = controller.writeActionLatched || cardWrite;
          const timeoutError = taskTimeout.timedOutErrorMessage();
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
            const derived = derivePiTurnOutcome({
              aborted: abortController.signal.aborted,
              turnRunCards: turnRunCards.values(),
            });
            rec.status = derived.status;
            rec.outcome = derived.outcome;
            if (!rec.error && derived.error) rec.error = derived.error;
            rec.isTerminal = true;
          }
        } catch (err) {
          const cardWrite = [...turnRunCards.values()].some((card) => card.hasWriteAction);
          rec.hasWriteAction = controller.writeActionLatched || cardWrite;
          const timeoutError = taskTimeout.timedOutErrorMessage();
          rec.status = "failed";
          rec.outcome = "fail";
          rec.error = timeoutError ?? (err instanceof Error ? err.message : String(err));
          rec.isTerminal = true;
        } finally {
          taskTimeout.clear();
          abortController.signal.removeEventListener("abort", onAbort);
          controller.off("event", onEvent);
          const proj = await readIndexedUiProjection(deps.paths.piSessionsDir, sessionId).catch(() => null);
          for (const ref of collectRunRefsFromProjection(proj)) applyRunRefToTaskRecord(rec, ref);
          deps.tasks.running.delete(taskId);
          rec.finishedAtMs = Date.now();
          deps.tasks.completed.set(taskId, rec);
          pruneTaskStore(deps.tasks);
          releaseReservation();
          publishUpdate();
          releasePin();
        }
      })();
      pinHandedOffToTask = true;
    });
    try {
      await lockPromise;
    } finally {
      if (!pinHandedOffToTask) {
        releaseReservation();
        releasePin();
      }
    }
    return c.json({ ok: true, taskId: rec.taskId, sessionId: rec.sessionId, task: toTaskSnapshot(rec) }, 202);
  }

  return runDirectSkydiveTask(c, {
    req,
    deps,
    routing,
    rec,
    pluginId,
    deviceId,
    plugin,
    targetPlatform: target.platform,
    prompt,
    settings,
    taskTimeout,
    publishUpdate,
  });
}

async function runDirectSkydiveTask(
  c: Context,
  input: {
    req: TaskRunRequest;
    deps: ChatTaskRoutesDeps;
    routing: ReturnType<typeof createChatSessionRouting>;
    rec: ManagedTaskRecord;
    pluginId: PluginId;
    deviceId: DeviceId;
    plugin: Awaited<ReturnType<typeof resolveTargetDevice>>["plugin"];
    targetPlatform: string;
    prompt: string;
    settings: Awaited<ReturnType<ChatTaskRoutesDeps["settingsStore"]["load"]>>;
    taskTimeout: ReturnType<typeof createTaskTimeout>;
    publishUpdate: () => void;
  },
): Promise<Response> {
  const { req, deps, routing, rec, pluginId, deviceId, plugin, targetPlatform, prompt, settings, taskTimeout, publishUpdate } = input;
  const { sessionId, taskId, abortController } = rec;
  const releaseReservation = routing.reserveDeviceTurn(pluginId, deviceId, sessionId);
  try {
    await deps.sessionRegistry.withSessionLock(sessionId, async () => {
      if (req.sessionId && !req.newSession) {
        await assertSessionTargetCompatible({
          sessionId,
          newSession: req.newSession,
          targetPluginId: pluginId,
          targetDeviceId: deviceId,
          targetPlatform,
          piSessionsDir: deps.paths.piSessionsDir,
          sessionRegistry: deps.sessionRegistry,
          runningTasks: deps.tasks.running.values(),
        });
      }
      routing.assertDeviceTurnAvailable(pluginId, deviceId, sessionId);
      deps.tasks.running.set(taskId, rec);
    });
  } catch (err) {
    deps.tasks.running.delete(taskId);
    releaseReservation();
    throw err;
  }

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
    platform = targetPlatform !== "unknown" ? targetPlatform : await resolveDevicePlatform(plugin, deviceId);
  } catch (err) {
    deps.tasks.running.delete(taskId);
    releaseReservation();
    throw err;
  }
  publishUpdate();
  taskTimeout.arm();
  const deadlineMs = taskTimeout.getDeadlineMs();
  rec.done = (async () => {
    let releaseTurnLease: (() => Promise<void>) | null = null;
    try {
      releaseTurnLease = deps.onTurnLease ? await deps.onTurnLease(pluginId, deviceId) : null;
      const result = await runSkydiveCase({
        runId: taskId,
        prompt,
        runsDir: deps.paths.runsDir,
        splitterCacheDir: routing.splitterCacheDir,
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
        ...(deadlineMs !== null ? { deadlineMs } : {}),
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
      const timeoutError = taskTimeout.timedOutErrorMessage();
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
      const timeoutError = taskTimeout.timedOutErrorMessage();
      rec.status = "failed";
      rec.outcome = "fail";
      rec.error = timeoutError ?? (err instanceof Error ? err.message : String(err));
      rec.isTerminal = true;
    } finally {
      taskTimeout.clear();
      releaseReservation();
      deps.tasks.running.delete(taskId);
      rec.finishedAtMs = Date.now();
      deps.tasks.completed.set(taskId, rec);
      pruneTaskStore(deps.tasks);
      void releaseTurnLease?.();
      publishUpdate();
    }
  })();

  return c.json({ ok: true, taskId: rec.taskId, sessionId: rec.sessionId, task: toTaskSnapshot(rec) }, 202);
}
