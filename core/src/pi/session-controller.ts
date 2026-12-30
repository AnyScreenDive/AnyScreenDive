/**
 * Multi-session Pi Harness `SessionController` + `SessionRegistry`.
 * - Lazy-loads `@earendil-works/pi-coding-agent` via `pi-chunk.ts`.
 * - Self-healing serial execution via `p-queue` (`concurrency: 1`).
 * - ZERO `process.env` reads/mutations inside `core/src/pi/`.
 * - Injects per-session env strictly via `createBashToolDefinition(cwd, { spawnHook })`.
 * - Injects per-session LLM `fetch` strictly via `streamFn` (never patches `globalThis.fetch`).
 * - Device-scoped plugin skills: ONLY loads `skillsDir`/`skills` belonging to the session's `pluginId`.
 */

import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  DeviceId,
  LlmEndpointConfig,
  OspSkillInline,
  PluginId,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { createSessionFetch, type SessionFetchHandle } from "../llm/stream-fetch.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../plugins/types.ts";
import type { SkydiveRunRequest, SkydiveRunResult } from "../skydive/runner.ts";
import {
  createBridgedOspPluginTools,
  createHostTools,
  type HostToolDefinition,
} from "./host-tools.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createSurfaceEvent, type AgUiSurface } from "./pure-agui.ts";
import {
  createAskUserRuntimeState,
  type AskUserRequest,
  type AskUserRuntimeState,
  type InteractionMode,
} from "./pure-ask-user.ts";
import {
  createContextImagesController,
  defaultContextWindowForModel,
  pruneHistoricalContextImages,
  type ContextImagesController,
  type ContextMessageLike,
} from "./pure-context-images.ts";
import { createToolResultTrimHandler } from "./pure-output-trim.ts";
import { TurnEventAccumulator } from "./session-events.ts";
import {
  buildIsolatedBashSpawnEnv,
  createPersistedMessage,
  deleteSessionArtifacts,
  listSessionSummaries,
  normalizeThinkingLevel,
  readJsonlFileTolerant,
  readUiProjection,
  writeUiProjectionAtomic,
  type PersistedChatMessage,
  type SessionSummaryItem,
} from "./session-persistence.ts";

export interface PluginSkillsBundle {
  readonly pluginId: PluginId;
  readonly skillsDir?: string;
  readonly skills?: readonly OspSkillInline[];
}

export interface SessionControllerOptions {
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly deviceName?: string;
  readonly platform: string;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly mediaRoot: string;
  readonly port: DeviceDriverPort;
  readonly toolDispatcher: ToolDispatcher;
  readonly llmConfig: LlmEndpointConfig;
  readonly thinkingLevel?: string;
  readonly interactionMode?: InteractionMode;
  /** Explicit host env snapshot supplied by Core server (never read from `process.env` inside `core/src/pi/`). */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Device-scoped env vars forwarded ONLY into this session's bash spawnHook. */
  readonly deviceEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowedDeviceEnvKeys?: readonly string[];
  /** Device-scoped skill provider queried strictly for `pluginId`. */
  readonly getPluginSkills?: (pluginId: PluginId) => PluginSkillsBundle | null;
  readonly runSkydive: (
    input: Omit<SkydiveRunRequest, "pluginId" | "deviceId" | "platform" | "signal" | "onProgress">,
    signal?: AbortSignal,
    onProgress?: (text: string, stageIndex?: number | null, stageTotal?: number | null, phase?: string) => void,
  ) => Promise<SkydiveRunResult>;
  readonly getDefaultSkydiveConfig: () => Pick<
    SkydiveRunRequest,
    "runsDir" | "ospBaseUrl" | "ospToken" | "llm" | "repoRoot" | "pythonPath" | "baseEnv"
  >;
  readonly promptAskUser?: (
    request: AskUserRequest,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  readonly onWriteActionLatched?: () => void;
}

const DEFAULT_ALLOWED_DEVICE_ENV_KEYS = Object.freeze([
  "ANYSCREENDIVE_PLUGIN_ID",
  "ANYSCREENDIVE_DEVICE_ID",
  "ANYSCREENDIVE_PLATFORM",
  "NO_PROXY",
  "no_proxy",
]);

interface PiAgentSessionLike {
  readonly sessionId?: string;
  readonly model?: unknown;
  readonly messages?: ContextMessageLike[];
  prompt(text: string, opts?: { images?: Array<{ type: "image"; data: string; mimeType: string }> }): Promise<void>;
  abort?(): Promise<void> | void;
  subscribe?(listener: (event: Record<string, unknown>) => void): () => void;
  dispose?(): Promise<void> | void;
}

let defaultPiChunkPromise: Promise<PiRuntime> | null = null;
function loadLazyPiRuntime(): Promise<PiRuntime> {
  if (!defaultPiChunkPromise) {
    const chunkPath = import.meta.url.endsWith(".mjs") ? "./pi-chunk.mjs" : "./pi-chunk.ts";
    defaultPiChunkPromise = (import(chunkPath) as Promise<{ loadPiRuntime: () => Promise<PiRuntime> }>)
      .then((mod) => mod.loadPiRuntime())
      .catch((err) => {
        defaultPiChunkPromise = null;
        throw err;
      });
  }
  return defaultPiChunkPromise;
}

function buildInlineSkillDir(baseDir: string, pluginId: PluginId, sessionId: string): string {
  return path.join(baseDir, "_inline-skills", `${pluginId}-${sessionId}`);
}

export class SessionController extends EventEmitter implements AsyncDisposable {
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly sessionDir: string;
  readonly mediaRoot: string;
  readonly askUserState: AskUserRuntimeState;
  readonly contextImages: ContextImagesController;
  readonly accumulator: TurnEventAccumulator;

  private readonly opts: SessionControllerOptions;
  private readonly serialQueue = new PQueue({ concurrency: 1 });
  private readonly disposables = new AsyncDisposableStack();
  private runtime: PiRuntime | null = null;
  private session: PiAgentSessionLike | null = null;
  private sessionFetch: SessionFetchHandle | null = null;
  private inlineSkillDir: string | null = null;
  private unsubscribeSession: (() => void) | null = null;
  private activeAbort: AbortController | null = null;
  private hasWriteAction = false;
  private disposed = false;
  private projectionHydrated = false;
  private projectionMessages: PersistedChatMessage[] = [];
  private activeAssistantTools: Array<{ id: string; toolName: string; argsSummary: string; status: "running" | "done" | "error"; outputPreview?: string | null; elapsedMs?: number | null }> = [];
  private lastUserPrompt = "";

  constructor(opts: SessionControllerOptions) {
    super();
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.pluginId = opts.pluginId;
    this.deviceId = opts.deviceId;
    this.platform = opts.platform;
    this.sessionDir = opts.sessionDir;
    this.mediaRoot = opts.mediaRoot;
    this.askUserState = createAskUserRuntimeState(opts.interactionMode ?? "interactive");
    this.accumulator = new TurnEventAccumulator({
      getThreadId: () => this.sessionId,
      emit: (payload) => {
        this.captureToolEvent(payload);
        this.emit("event", payload);
      },
      emitStatus: (text) => this.emit("event", { type: "status", text }),
      onTurnFinalized: () => {
        this.contextImages.emitContextState();
      },
      onCompactionEnd: (event) => {
        this.contextImages.handleCompactionEnd(event);
      },
    });
    this.contextImages = createContextImagesController({
      getSession: () => this.session as Parameters<typeof createContextImagesController>[0]["getSession"] extends () => infer R ? R : never,
      getState: () => ({ provider: opts.llmConfig.provider, modelId: opts.llmConfig.model }),
      emit: (payload) => this.emit("event", payload),
    });
  }

  get writeActionLatched(): boolean {
    return this.hasWriteAction;
  }

  get pendingQuestion(): AskUserRequest | null {
    return this.askUserState.getPendingQuestion();
  }

  /** Serializes turns through a self-healing `p-queue` so one rejected turn never deadlocks later turns. */
  enqueueTurn(input: {
    readonly turnId?: string | null;
    readonly prompt: string;
    readonly images?: unknown;
    readonly interactionMode?: InteractionMode;
  }): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("SessionController is disposed"));
    return this.serialQueue.add(async () => {
      await this.runTurn(input);
    });
  }

  async abortActiveTurn(): Promise<void> {
    this.activeAbort?.abort();
    await this.session?.abort?.();
  }

  async listSessions(): Promise<SessionSummaryItem[]> {
    return listSessionSummaries(this.sessionDir);
  }

  async readSessionJsonl(sessionId = this.sessionId) {
    return readJsonlFileTolerant(path.join(this.sessionDir, `${sessionId}.jsonl`));
  }

  async deleteSession(sessionId = this.sessionId) {
    return deleteSessionArtifacts({
      sessionDir: this.sessionDir,
      mediaRoot: this.mediaRoot,
      sessionId,
    });
  }

  private captureToolEvent(payload: Record<string, unknown>): void {
    const ev = payload.type === "agui" && typeof payload.event === "object" && payload.event !== null
      ? (payload.event as Record<string, unknown>)
      : null;
    if (!ev) return;
    if (ev.type === "TOOL_CALL_START") {
      this.activeAssistantTools.push({
        id: String(ev.toolCallId ?? ""),
        toolName: String(ev.toolCallName ?? "tool"),
        argsSummary: String(ev.argsSummary ?? ""),
        status: "running",
      });
    } else if (ev.type === "TOOL_CALL_RESULT") {
      const target = this.activeAssistantTools.find((t) => t.id === String(ev.toolCallId ?? ""));
      if (target) {
        target.status = ev.ok === false ? "error" : "done";
        target.outputPreview = typeof ev.content === "string" ? ev.content : null;
        target.elapsedMs = typeof ev.elapsedMs === "number" ? ev.elapsedMs : null;
      }
    }
  }

  private async persistProjection(): Promise<void> {
    await writeUiProjectionAtomic(this.sessionDir, {
      schemaVersion: 2,
      sessionId: this.sessionId,
      deviceKey: `${this.pluginId}:${this.deviceId}`,
      pluginId: this.pluginId,
      deviceId: this.deviceId,
      platform: this.platform,
      deviceLabel: this.opts.deviceName ?? this.deviceId,
      title: (this.lastUserPrompt || this.sessionId).slice(0, 80),
      messages: this.projectionMessages,
      lastOriginalUserPrompt: this.lastUserPrompt,
      modelId: this.opts.llmConfig.model,
      thinkingLevel: normalizeThinkingLevel(this.opts.thinkingLevel),
      pendingQuestion: this.askUserState.getPendingQuestion(),
      followUpQueue: [],
      contextWindowState: this.contextImages.getContextState(),
      updatedAtMs: Date.now(),
    }).catch(() => {});
  }

  private async resolveDeviceScopedSkills(runtime: PiRuntime): Promise<{
    dirs: string[];
    skillNames: string[];
    loadedSkills: ReturnType<PiRuntime["loadSkillsFromDir"]>["skills"];
  }> {
    const bundle = this.opts.getPluginSkills?.(this.pluginId) ?? null;
    if (!bundle || bundle.pluginId !== this.pluginId) {
      return { dirs: [], skillNames: [], loadedSkills: [] };
    }
    const dirs: string[] = [];
    const skillNames: string[] = [];
    const loadedSkills: ReturnType<PiRuntime["loadSkillsFromDir"]>["skills"] = [];
    const ingestDir = (dir: string) => {
      dirs.push(dir);
      try {
        const loaded = runtime.loadSkillsFromDir({ dir, source: "plugin" });
        for (const item of loaded.skills ?? []) {
          if (item?.name) {
            skillNames.push(item.name);
            loadedSkills.push(item);
          }
        }
      } catch {
        // Ignore unreadable optional plugin skills dir.
      }
    };
    if (bundle.skillsDir) ingestDir(bundle.skillsDir);
    if (bundle.skills?.length) {
      const targetDir = buildInlineSkillDir(this.sessionDir, this.pluginId, this.sessionId);
      await mkdir(targetDir, { recursive: true });
      for (const inline of bundle.skills) {
        const safeName = inline.name.replace(/[^A-Za-z0-9._-]/g, "_");
        const skillFolder = path.join(targetDir, safeName);
        await mkdir(skillFolder, { recursive: true });
        await writeFile(path.join(skillFolder, "SKILL.md"), inline.markdown, "utf8");
      }
      this.inlineSkillDir = targetDir;
      ingestDir(targetDir);
    }
    return { dirs, skillNames, loadedSkills };
  }

  private async ensureSession(): Promise<PiAgentSessionLike> {
    if (this.session) return this.session;
    const runtime = (this.runtime ??= await loadLazyPiRuntime());
    await mkdir(this.sessionDir, { recursive: true });

    const fetchHandle = createSessionFetch();
    this.sessionFetch = fetchHandle;
    this.disposables.defer(() => fetchHandle.dispose());

    const resolvedLlm = resolveLlmEndpoint(this.opts.llmConfig, this.opts.hostEnv ?? {});
    const { skillNames, loadedSkills } = await this.resolveDeviceScopedSkills(runtime);
    const toolkits = await this.opts.port.listTools(this.deviceId).catch(() => []);
    const hostTools = createHostTools(
      {
        sessionId: this.sessionId,
        pluginId: this.pluginId,
        deviceId: this.deviceId,
        platform: this.platform,
        port: this.opts.port,
        toolDispatcher: this.opts.toolDispatcher,
        askUserState: this.askUserState,
        runSkydive: this.opts.runSkydive,
        getDefaultSkydiveConfig: this.opts.getDefaultSkydiveConfig,
        promptAskUser: this.opts.promptAskUser,
        emitNeedsInput: (payload) => this.emit("event", payload),
        emitSurface: (surface: AgUiSurface, mode) => {
          this.emit("event", { type: "agui", event: createSurfaceEvent({ surface, mode }) });
        },
        hasActiveRunCard: () => this.accumulator.hasRunCard,
        onWriteActionLatched: () => {
          this.hasWriteAction = true;
          this.opts.onWriteActionLatched?.();
        },
      },
      runtime,
    );
    const pluginTools = createBridgedOspPluginTools(
      toolkits,
      {
        deviceId: this.deviceId,
        port: this.opts.port,
        toolDispatcher: this.opts.toolDispatcher,
        onWriteActionLatched: () => {
          this.hasWriteAction = true;
          this.opts.onWriteActionLatched?.();
        },
      },
      runtime,
    );
    const allCustomTools: HostToolDefinition[] = [...hostTools, ...pluginTools];
    const allowedEnvKeys = this.opts.allowedDeviceEnvKeys ?? DEFAULT_ALLOWED_DEVICE_ENV_KEYS;
    const isolatedEnv = buildIsolatedBashSpawnEnv(
      this.opts.hostEnv ?? {},
      {
        ANYSCREENDIVE_PLUGIN_ID: this.pluginId,
        ANYSCREENDIVE_DEVICE_ID: this.deviceId,
        ANYSCREENDIVE_PLATFORM: this.platform,
        ...(this.opts.deviceEnv ?? {}),
      },
      allowedEnvKeys,
    );

    const bashTool = runtime.createBashToolDefinition(this.opts.cwd, {
      spawnHook: (spawnCtx) => ({
        ...spawnCtx,
        env: { ...isolatedEnv },
      }),
    });

    const trimHandler = createToolResultTrimHandler();
    const systemPrompt = buildSystemPrompt({
      pluginId: this.pluginId,
      deviceId: this.deviceId,
      platform: this.platform,
      deviceName: this.opts.deviceName,
      toolNames: allCustomTools.map((t) => t.name),
      skillNames,
    });

    const modelRuntime = await runtime.ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    this.disposables.defer(() => modelRuntime.dispose());
    const piApi = resolvedLlm.provider === "anthropic" ? "anthropic-messages" : "openai-completions";
    modelRuntime.registerProvider(resolvedLlm.provider, {
      baseUrl: resolvedLlm.baseUrl,
      apiKey: resolvedLlm.apiKey ?? "",
      api: piApi,
      models: [
        {
          id: resolvedLlm.model,
          name: resolvedLlm.model,
          api: piApi,
          input: ["text", "image"],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: defaultContextWindowForModel(resolvedLlm.model),
          maxTokens: 8192,
        },
      ],
    });
    const resolvedModel = modelRuntime.getModel(resolvedLlm.provider, resolvedLlm.model);

    const hostHooksExt = {
      id: "anyscreendive-session-hooks",
      name: "anyscreendive-session-hooks",
      factory: (pi: {
        on?: (event: string, fn: (...args: unknown[]) => unknown) => void;
      }) => {
        pi.on?.("before_tool_call", () => this.askUserState.onBeforeToolCall());
        pi.on?.("tool_result", (ev: unknown) =>
          trimHandler(ev as Parameters<typeof trimHandler>[0]),
        );
      },
    };

    const agentDir = path.join(this.sessionDir, "_agent");
    await mkdir(agentDir, { recursive: true });
    const resourceLoader = new runtime.DefaultResourceLoader({
      cwd: this.opts.cwd,
      agentDir,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      noExtensions: true,
      skillsOverride: () => ({ skills: loadedSkills, diagnostics: [] }),
      systemPromptOverride: () => systemPrompt,
      extensionFactories: [hostHooksExt.factory],
    } as unknown as ConstructorParameters<PiRuntime["DefaultResourceLoader"]>[0]);
    await resourceLoader.reload();

    const sessionManager = runtime.SessionManager.create(this.opts.cwd, this.sessionDir);
    const settingsManager = runtime.SettingsManager.inMemory({
      defaultThinkingLevel: normalizeThinkingLevel(this.opts.thinkingLevel),
    } as unknown as Parameters<PiRuntime["SettingsManager"]["inMemory"]>[0]);

    const created = await runtime.createAgentSession({
      cwd: this.opts.cwd,
      agentDir,
      sessionManager,
      settingsManager,
      resourceLoader,
      customTools: [bashTool, ...allCustomTools] as unknown as Parameters<PiRuntime["createAgentSession"]>[0] extends { customTools?: infer T } ? T : never,
      modelRuntime,
      model: resolvedModel,
      thinkingLevel: normalizeThinkingLevel(this.opts.thinkingLevel) as Parameters<PiRuntime["createAgentSession"]>[0] extends { thinkingLevel?: infer T } ? T : never,
    });

    const agent = (created.session as unknown as { agent?: { streamFunction?: unknown } }).agent;
    const origStream = agent?.streamFunction as
      | ((model: unknown, context: unknown, options?: Record<string, unknown>) => unknown)
      | undefined;
    if (agent && typeof origStream === "function") {
      const wrapped = (model: unknown, context: unknown, options?: Record<string, unknown>) =>
        origStream(model, context, { ...options, fetch: fetchHandle.fetch });
      runtime.markRuntimeStreamFunction(wrapped, modelRuntime);
      agent.streamFunction = wrapped;
    }

    const session = created.session as unknown as PiAgentSessionLike;
    this.session = session;
    this.disposables.defer(() => created.session.dispose?.());
    if (created.session.subscribe) {
      const unsub = created.session.subscribe((event) => {
        this.accumulator.handleSessionEvent(event as unknown as Record<string, unknown>);
      });
      this.unsubscribeSession = unsub;
      this.disposables.defer(() => unsub());
    }
    return session;
  }

  private async runTurn(input: {
    readonly turnId?: string | null;
    readonly prompt: string;
    readonly images?: unknown;
    readonly interactionMode?: InteractionMode;
  }): Promise<void> {
    if (input.interactionMode) {
      this.askUserState.setInteractionMode(input.interactionMode);
    }
    this.askUserState.resetForTurn();
    const tid = input.turnId ?? null;
    this.accumulator.beginTurn(tid);
    const abort = new AbortController();
    this.activeAbort = abort;
    if (!this.projectionHydrated) {
      this.projectionHydrated = true;
      const existing = await readUiProjection(this.sessionDir, this.sessionId);
      if (existing) {
        this.projectionMessages = [...existing.messages];
        this.lastUserPrompt = existing.lastOriginalUserPrompt || this.lastUserPrompt;
      }
    }
    this.lastUserPrompt = input.prompt;
    this.activeAssistantTools = [];
    this.projectionMessages.push(createPersistedMessage("user", { text: input.prompt }));
    await this.persistProjection();
    let finalText = "";
    let finalError: string | undefined;
    const captureTurnEnd = (payload: Record<string, unknown>) => {
      if (payload.type === "turn_end") {
        if (typeof payload.text === "string") finalText = payload.text;
        if (typeof payload.error === "string" && payload.error) finalError = payload.error;
      }
    };
    this.on("event", captureTurnEnd);
    try {
      const session = await this.ensureSession();
      if (Array.isArray(session.messages) && session.messages.length > 0) {
        const pruned = pruneHistoricalContextImages(session.messages, {
          statefulKvCache: this.opts.llmConfig.statefulKvCache,
          keepRecentTurns: 1,
        });
        if (pruned.replacedCount > 0) {
          session.messages.splice(0, session.messages.length, ...pruned.messages);
        }
      }
      const images = this.contextImages.normalizePromptImages(input.images);
      await session.prompt(input.prompt, images.length ? { images } : undefined);
      this.accumulator.finalizeTurn();
      this.projectionMessages.push(
        createPersistedMessage("assistantTurn", {
          text: finalText || (finalError ?? ""),
          ...(this.activeAssistantTools.length ? { toolCalls: [...this.activeAssistantTools] } : {}),
          ...(finalError ? { error: finalError } : {}),
        }),
      );
      await this.persistProjection();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.accumulator.finalizeTurn(msg);
      this.projectionMessages.push(
        createPersistedMessage("assistantTurn", {
          text: finalText || msg,
          ...(this.activeAssistantTools.length ? { toolCalls: [...this.activeAssistantTools] } : {}),
          error: msg,
        }),
      );
      await this.persistProjection();
      throw err;
    } finally {
      this.off("event", captureTurnEnd);
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.abortActiveTurn().catch(() => {});
    this.serialQueue.clear();
    await this.serialQueue.onIdle().catch(() => {});
    this.unsubscribeSession = null;
    this.session = null;
    this.sessionFetch = null;
    await this.disposables.disposeAsync();
    if (this.inlineSkillDir) {
      await rm(this.inlineSkillDir, { recursive: true, force: true }).catch(() => {});
      this.inlineSkillDir = null;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

export class SessionRegistry implements AsyncDisposable {
  private readonly controllers = new Map<string, SessionController>();

  get(sessionId: string): SessionController | undefined {
    return this.controllers.get(sessionId);
  }

  getOrCreate(opts: SessionControllerOptions): SessionController {
    const existing = this.controllers.get(opts.sessionId);
    if (existing) return existing;
    const ctrl = new SessionController(opts);
    this.controllers.set(opts.sessionId, ctrl);
    return ctrl;
  }

  list(): SessionController[] {
    return [...this.controllers.values()];
  }

  async remove(sessionId: string): Promise<void> {
    const ctrl = this.controllers.get(sessionId);
    if (!ctrl) return;
    this.controllers.delete(sessionId);
    await ctrl.dispose();
  }

  async dispose(): Promise<void> {
    const all = [...this.controllers.values()];
    this.controllers.clear();
    await Promise.allSettled(all.map((ctrl) => ctrl.dispose()));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
