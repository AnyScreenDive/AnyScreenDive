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
  pruneHistoricalContextImages,
  type ContextImagesController,
  type ContextMessageLike,
} from "./pure-context-images.ts";
import { createToolResultTrimHandler } from "./pure-output-trim.ts";
import { TurnEventAccumulator } from "./session-events.ts";
import {
  buildIsolatedBashSpawnEnv,
  deleteSessionArtifacts,
  listSessionSummaries,
  normalizeThinkingLevel,
  readJsonlFileTolerant,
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
      emit: (payload) => this.emit("event", payload),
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

  private async resolveDeviceScopedSkills(runtime: PiRuntime): Promise<{
    dirs: string[];
    skillNames: string[];
  }> {
    const bundle = this.opts.getPluginSkills?.(this.pluginId) ?? null;
    if (!bundle || bundle.pluginId !== this.pluginId) {
      return { dirs: [], skillNames: [] };
    }
    const dirs: string[] = [];
    const skillNames: string[] = [];
    if (bundle.skillsDir) {
      dirs.push(bundle.skillsDir);
      try {
        const loaded = runtime.loadSkillsFromDir({ dir: bundle.skillsDir, source: "plugin" }) as
          | { skills?: Array<{ name?: string }> }
          | Array<{ name?: string }>;
        const list = Array.isArray(loaded) ? loaded : (loaded?.skills ?? []);
        for (const item of list) {
          if (item?.name) skillNames.push(item.name);
        }
      } catch {
        // Ignore unreadable optional plugin skills dir.
      }
    }
    if (bundle.skills?.length) {
      const targetDir = buildInlineSkillDir(this.sessionDir, this.pluginId, this.sessionId);
      await mkdir(targetDir, { recursive: true });
      for (const inline of bundle.skills) {
        const safeName = inline.name.replace(/[^A-Za-z0-9._-]/g, "_");
        const skillFolder = path.join(targetDir, safeName);
        await mkdir(skillFolder, { recursive: true });
        await writeFile(path.join(skillFolder, "SKILL.md"), inline.markdown, "utf8");
        skillNames.push(inline.name);
      }
      this.inlineSkillDir = targetDir;
      dirs.push(targetDir);
    }
    return { dirs, skillNames };
  }

  private async ensureSession(): Promise<PiAgentSessionLike> {
    if (this.session) return this.session;
    const runtime = (this.runtime ??= await loadLazyPiRuntime());
    await mkdir(this.sessionDir, { recursive: true });

    const fetchHandle = createSessionFetch();
    this.sessionFetch = fetchHandle;
    this.disposables.defer(() => fetchHandle.dispose());

    const resolvedLlm = resolveLlmEndpoint(this.opts.llmConfig, this.opts.hostEnv ?? {});
    const { dirs: skillDirs, skillNames } = await this.resolveDeviceScopedSkills(runtime);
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
    modelRuntime.registerProvider(resolvedLlm.provider, {
      baseUrl: resolvedLlm.baseUrl,
      apiKey: resolvedLlm.apiKey ?? "",
      models: [{ id: resolvedLlm.model }],
    } as Parameters<typeof modelRuntime.registerProvider>[1]);
    const resolvedModel = modelRuntime.getModel(resolvedLlm.provider, resolvedLlm.model);

    const perSessionStreamFn = runtime.markRuntimeStreamFunction(
      async (reqUrl: string | URL | Request, init?: RequestInit) =>
        fetchHandle.fetch(reqUrl, init),
      modelRuntime,
    );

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

    const resourceLoader = new runtime.DefaultResourceLoader({
      cwd: this.opts.cwd,
      additionalSkillPaths: skillDirs,
      systemPromptOverride: () => systemPrompt,
      extensionFactories: [hostHooksExt.factory],
    } as unknown as ConstructorParameters<PiRuntime["DefaultResourceLoader"]>[0]);

    const sessionManager = runtime.SessionManager.create(this.opts.cwd, this.sessionDir);
    const settingsManager = runtime.SettingsManager.inMemory({
      defaultThinkingLevel: normalizeThinkingLevel(this.opts.thinkingLevel),
    } as unknown as Parameters<PiRuntime["SettingsManager"]["inMemory"]>[0]);

    const created = await runtime.createAgentSession({
      cwd: this.opts.cwd,
      sessionManager,
      settingsManager,
      resourceLoader,
      customTools: [bashTool, ...allCustomTools] as unknown as Parameters<PiRuntime["createAgentSession"]>[0] extends { customTools?: infer T } ? T : never,
      modelRuntime,
      model: resolvedModel,
      thinkingLevel: normalizeThinkingLevel(this.opts.thinkingLevel) as Parameters<PiRuntime["createAgentSession"]>[0] extends { thinkingLevel?: infer T } ? T : never,
    });
    const agent = (created.session as unknown as { agent?: { streamFn?: unknown } }).agent;
    if (agent) agent.streamFn = perSessionStreamFn;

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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.accumulator.finalizeTurn(msg);
      throw err;
    } finally {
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
