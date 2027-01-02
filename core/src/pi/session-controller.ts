/** Multi-session Pi Harness `SessionController` + `SessionRegistry` (zero `process.env` reads/mutations, zero `globalThis.fetch` patching). */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LlmEndpointConfig, RunCard } from "@anyscreendive/protocol";
import PQueue from "p-queue";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { applyPiStreamRequestBounds, createSessionFetch } from "../llm/stream-fetch.ts";
import type { SkydiveWebFixtureContext } from "../server/extension-types.ts";
import { fileExists } from "../shared/utils.ts";
import { isAskUserReplyText } from "./global-session-index.ts";
import { createBridgedOspPluginTools, createHostTools, wrapWithPiDefineTool, type HostToolDefinition, type HostToolsContext, type SessionDeviceTarget } from "./host-tools.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createAskUserDismissEvent, createAskUserEvent, createSurfaceEvent, wrapAgUiEnvelope, type AgUiSurface } from "./pure-agui.ts";
import { buildAskUserResultPayload, createAskUserRuntimeState, type AskUserRequest, type AskUserRuntimeState, type InteractionMode, type ResolveAskUserInput } from "./pure-ask-user.ts";
import { createContextImagesController, createTurnImageReadGuard, defaultContextWindowForModel, pruneHistoricalContextImages, pruneInTurnScreenshots, type ContextImagesController, type ContextMessageLike } from "./pure-context-images.ts";
import { createToolResultTrimHandler } from "./pure-output-trim.ts";
import { TurnEventAccumulator } from "./session-events.ts";
import { buildIsolatedBashSpawnEnv, createPersistedMessage, deleteSessionArtifacts, isPathInsideDir, listSessionSummaries, normalizePersistedRunCards, normalizeThinkingLevel, readJsonlFileTolerant, readUiProjection, writeUiProjectionAtomic, type PersistedChatMessage, type SessionSummaryItem } from "./session-persistence.ts";
import { normalizeRunCardAssetUrls } from "../skydive/run-card-urls.ts";
import { applyActiveTurnRunCard, buildActiveTurnSnapshot, createActiveTurnState, reduceActiveTurnEvent, type ActiveTurnSnapshot, type ActiveTurnState } from "./pure-active-turn.ts";
import type { SessionControllerOptions, SessionDeviceBinding } from "./session-controller-options.ts";
import { resolveSessionSkills, type PluginSkillsBundle } from "./session-skills.ts";

export type { PluginSkillsBundle, SessionControllerOptions };

const DEFAULT_ALLOWED_DEVICE_ENV_KEYS = Object.freeze(["ANYSCREENDIVE_PLUGIN_ID", "ANYSCREENDIVE_DEVICE_ID", "ANYSCREENDIVE_PLATFORM", "NO_PROXY", "no_proxy"]);

interface PiAgentSessionLike {
  readonly sessionId?: string;
  readonly model?: unknown;
  readonly messages?: ContextMessageLike[];
  prompt(text: string, opts?: { images?: Array<{ type: "image"; data: string; mimeType: string }> }): Promise<void>;
  readonly isStreaming: boolean;
  steer(text: string): Promise<"queued" | "handled">;
  compact?(customInstructions?: string): Promise<unknown>;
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

export function resolvePiProviderApiKey(provider: string, apiKey: string | null | undefined): string {
  const trimmed = apiKey?.trim() ?? "";
  if (trimmed) return trimmed;
  return provider === "ollama" ? "ollama" : "";
}

export class SessionController extends EventEmitter implements AsyncDisposable {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly mediaRoot: string;
  readonly askUserState: AskUserRuntimeState;
  readonly contextImages: ContextImagesController;
  readonly accumulator: TurnEventAccumulator;

  private readonly opts: SessionControllerOptions;
  private binding: SessionDeviceBinding;
  private readonly serialQueue = new PQueue({ concurrency: 1 });
  private readonly queuedTurnRejecters = new Set<(err: Error) => void>();
  private sessionDisposables: AsyncDisposableStack | null = null;
  private activeSessionFetchFlush: (() => Promise<void> | void) | null = null;
  private activeTurnFixtures: SkydiveWebFixtureContext | null = null;
  private runtime: PiRuntime | null = null;
  private session: PiAgentSessionLike | null = null;
  private jsonlPath: string | null = null;
  private inlineSkillDir: string | null = null;
  private activeAbort: AbortController | null = null;
  private readonly persistQueue = new PQueue({ concurrency: 1 });
  private activeLlmConfig: LlmEndpointConfig & { readonly availableModels?: readonly string[] };
  private activeThinkingLevel: string;
  private activeLocale: string | undefined;
  private activeLlmSig = "";
  private activeTurnCount = 0;
  private hasWriteAction = false;
  private readonly attemptedWriteToolSet = new Set<string>();
  private offline = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private projectionHydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private projectionMessages: PersistedChatMessage[] = [];
  private activeTurnState: ActiveTurnState = createActiveTurnState();
  private activeTurnId: string | null = null;
  private activeDeadlineMs: number | null = null;
  private lastRunId: string | undefined;
  private readonly pendingRunCards = new Map<string, RunCard>();
  private readonly pendingAskUserResolvers = new Map<string, (reply: { ok: boolean; result?: unknown; error?: string }) => void>();
  private readonly turnImageReadGuard = createTurnImageReadGuard({ maxReadsPerImage: 2 });
  private lastUserPrompt = "";

  constructor(opts: SessionControllerOptions) {
    super();
    this.opts = opts;
    this.activeLlmConfig = opts.llmConfig;
    this.activeThinkingLevel = normalizeThinkingLevel(opts.thinkingLevel);
    this.sessionId = opts.sessionId;
    this.binding = opts;
    this.sessionDir = opts.sessionDir;
    this.mediaRoot = opts.mediaRoot;
    this.askUserState = createAskUserRuntimeState(opts.interactionMode ?? "interactive", () => this.emit("pending_question_changed"));
    this.serialQueue.on("idle", () => {
      if (!this.isTurnActive) this.emit("turn_idle", this.sessionId);
    });
    this.accumulator = new TurnEventAccumulator({
      getThreadId: () => this.sessionId,
      emit: (payload) => {
        this.applyTurnEvent(payload);
        this.emit("event", payload);
      },
      emitStatus: (text) => this.emit("event", { type: "status", text }),
      onTurnFinalized: () => {
        this.contextImages.emitContextState();
      },
      onCompactionEnd: (event) => {
        this.contextImages.handleCompactionEnd(event);
      },
      getPendingRunCard: (toolCallId) => this.pendingRunCards.get(toolCallId),
    });
    this.contextImages = createContextImagesController({
      getSession: () => this.session as Parameters<typeof createContextImagesController>[0]["getSession"] extends () => infer R ? R : never,
      getState: () => ({ provider: this.activeLlmConfig.provider, modelId: this.activeLlmConfig.model }),
      emit: (payload) => this.emit("event", payload),
    });
  }

  get pluginId() { return this.binding.pluginId; }
  get deviceId() { return this.binding.deviceId; }
  get platform() { return this.binding.platform; }

  get currentLlmConfig(): LlmEndpointConfig {
    return this.activeLlmConfig;
  }

  get isTurnActive(): boolean {
    return this.activeTurnCount > 0 || this.serialQueue.size > 0 || this.serialQueue.pending > 0;
  }

  get writeActionLatched(): boolean {
    return this.hasWriteAction;
  }

  get attemptedWriteTools(): string[] {
    return [...this.attemptedWriteToolSet];
  }

  get isOffline(): boolean {
    return this.offline;
  }

  get pendingQuestion(): AskUserRequest | null {
    return this.askUserState.getPendingQuestion();
  }

  get activeTurnStartedAtMs(): number | null {
    return this.activeTurnCount > 0 ? this.activeTurnState.startedAtMs : null;
  }

  get activeTurnPhase(): ActiveTurnState["phase"] | null {
    return this.activeTurnCount > 0 ? this.activeTurnState.phase : null;
  }

  /** In-flight assistant snapshot for late-joining clients; null once the turn has finished persisting. */
  getActiveTurnSnapshot(): ActiveTurnSnapshot | null {
    if (this.activeTurnCount <= 0) return null;
    const snapshot = buildActiveTurnSnapshot(this.activeTurnState, {
      turnId: this.activeTurnId ?? this.accumulator.activeTurnId,
      nowMs: Date.now(),
    });
    return {
      ...snapshot,
      assistantMessage: normalizePersistedRunCards([snapshot.assistantMessage])[0] ?? snapshot.assistantMessage,
    };
  }

  /** Marks this session offline after device deletion without removing persisted `.ui.json`/JSONL history. */
  markOffline(reason = "Device removed; session is now offline"): void {
    this.offline = true;
    for (const [id, resolver] of this.pendingAskUserResolvers.entries()) {
      this.pendingAskUserResolvers.delete(id);
      resolver({ ok: false, error: reason });
    }
    this.activeAbort?.abort();
    void this.session?.abort?.();
    this.emit("event", { type: "status", text: reason });
    void this.persistProjection();
  }

  /** Serializes turns through a self-healing `p-queue` so one rejected turn never deadlocks later turns. */
  enqueueTurn(input: {
    readonly turnId?: string | null;
    readonly prompt: string;
    readonly images?: unknown;
    readonly interactionMode?: InteractionMode;
    readonly model?: string;
    readonly thinkingLevel?: string;
    readonly locale?: string;
    readonly deadlineMs?: number | null;
    readonly skydiveFixtures?: SkydiveWebFixtureContext;
  }): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("SessionController is disposed"));
    if (this.offline) return Promise.reject(new Error("Device was removed; session is offline"));
    return new Promise<void>((resolve, reject) => {
      let started = false;
      const rejectQueued = (err: Error) => {
        if (started) return;
        this.queuedTurnRejecters.delete(rejectQueued);
        reject(err);
      };
      this.queuedTurnRejecters.add(rejectQueued);
      void this.serialQueue
        .add(async () => {
          started = true;
          this.queuedTurnRejecters.delete(rejectQueued);
          await this.runTurn(input);
        })
        .then(resolve, reject);
    });
  }

  /** Resolves a pending `ask_user` question (interactive wait or `needs_input` state) and emits dismissal. */
  resolveAskUser(input: ResolveAskUserInput): boolean {
    const pending = this.askUserState.getPendingQuestion();
    const resolver = this.pendingAskUserResolvers.get(input.requestId);
    if (!resolver && pending?.requestId !== input.requestId) return false;
    const resultPayload = buildAskUserResultPayload(input);
    const status = resultPayload.status === "cancelled" ? "cancelled" : "submitted";
    this.askUserState.dispatch({
      type: "respond",
      response: resultPayload,
    });
    if (resolver) {
      this.pendingAskUserResolvers.delete(input.requestId);
      resolver({ ok: status !== "cancelled", result: resultPayload, ...(status === "cancelled" ? { error: "Cancelled by user" } : {}) });
    }
    this.emit("event", wrapAgUiEnvelope(createAskUserDismissEvent({ requestId: input.requestId, status })));
    void this.persistProjection();
    return true;
  }

  async abortActiveTurn(): Promise<void> {
    const err = new DOMException("Turn aborted", "AbortError");
    for (const rejectQueued of [...this.queuedTurnRejecters]) rejectQueued(err);
    this.queuedTurnRejecters.clear();
    this.serialQueue.clear();
    this.activeAbort?.abort();
    await this.session?.abort?.();
  }

  async steer(text: string): Promise<boolean> {
    const session = this.session;
    const turn = this.activeAbort;
    if (!turn || turn.signal.aborted || !session?.isStreaming || !this.accumulator.activeTurnId) return false;
    const outcome = await session.steer(text);
    return outcome === "queued" || outcome === "handled";
  }

  private async rebindDevice(target: SessionDeviceTarget): Promise<void> {
    const signal = this.activeAbort?.signal;
    if (!signal || !this.session?.isStreaming) throw new Error("Device rebinding requires an active Pi turn");
    const turnId = this.accumulator.activeTurnId;
    if (!turnId) throw new Error("Pi turn has ended");
    await this.opts.rebindDevice?.(target, signal, turnId, (binding) => {
      signal.throwIfAborted();
      if (!this.session?.isStreaming || this.accumulator.activeTurnId !== turnId) throw new Error("Pi turn has ended");
      if (this.queuedTurnRejecters.size) throw new Error("Device rebinding requires an empty turn queue");
      this.binding = binding;
      this.activeTurnFixtures = null;
      this.activeLlmSig = "";
    });
  }

  async listSessions(): Promise<SessionSummaryItem[]> {
    return listSessionSummaries(this.sessionDir);
  }

  async compactContext(customInstructions?: string): Promise<unknown> {
    if (this.disposed) throw new Error("SessionController is disposed");
    if (this.isTurnActive) throw new Error("Cannot compact an active session");
    const session = await this.ensureSession();
    if (typeof session.compact !== "function") {
      throw new Error("Context compaction is unavailable on this Pi session");
    }
    const result = await session.compact(customInstructions);
    this.contextImages.emitContextState();
    await this.persistProjection();
    return result ?? null;
  }

  async readSessionJsonl(sessionId = this.sessionId) {
    const file =
      sessionId === this.sessionId && this.jsonlPath
        ? this.jsonlPath
        : path.join(this.sessionDir, `${sessionId}.jsonl`);
    return readJsonlFileTolerant(file);
  }

  async deleteSession(sessionId = this.sessionId) {
    return deleteSessionArtifacts({
      sessionDir: this.sessionDir,
      mediaRoot: this.mediaRoot,
      sessionId,
      ...(sessionId === this.sessionId && this.jsonlPath ? { jsonlPath: this.jsonlPath } : {}),
    });
  }

  private applyTurnEvent(payload: Record<string, unknown>): void {
    this.activeTurnState = reduceActiveTurnEvent(this.activeTurnState, payload, Date.now());
  }

  /** Hydrates `.ui.json` projection (messages, `jsonlPath`, and pending `ask_user`) once per controller lifetime. */
  hydrateProjection(): Promise<void> {
    if (this.projectionHydrated) return Promise.resolve();
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        const existing = await readUiProjection(this.sessionDir, this.sessionId);
        this.projectionHydrated = true;
        if (!existing) {
  const refFile = path.join(this.sessionDir, `${this.sessionId}.jsonl.ref`);
          const refTarget = (await readFile(refFile, "utf8").catch(() => "")).trim();
          if (refTarget && isPathInsideDir(refTarget, this.sessionDir) && (await fileExists(refTarget))) {
            this.jsonlPath = refTarget;
            return;
          }
          const names = await readdir(this.sessionDir).catch(() => [] as string[]);
          let newest: { file: string; mtimeMs: number } | null = null;
          for (const name of names) {
            if (!name.endsWith(".jsonl")) continue;
            const file = path.join(this.sessionDir, name);
            if (!isPathInsideDir(file, this.sessionDir)) continue;
            let matches = name === `${this.sessionId}.jsonl` || name.endsWith(`_${this.sessionId}.jsonl`);
            if (!matches) {
              const firstLine = ((await readFile(file, "utf8").catch(() => "")).split("\n", 1)[0] ?? "").trim();
              if (firstLine) {
                try {
                  const hdr = JSON.parse(firstLine) as { sessionId?: unknown };
                  matches = hdr.sessionId === this.sessionId;
                } catch {}
              }
            }
            if (!matches) continue;
            const info = await stat(file).catch(() => null);
            if (info?.isFile() && (!newest || info.mtimeMs >= newest.mtimeMs)) newest = { file, mtimeMs: info.mtimeMs };
          }
          if (newest) this.jsonlPath = newest.file;
          return;
        }
        this.projectionMessages = [...existing.messages];
        this.lastUserPrompt = existing.lastOriginalUserPrompt || this.lastUserPrompt;
        if (typeof existing.jsonlPath === "string" && existing.jsonlPath) this.jsonlPath = existing.jsonlPath;
        if (existing.pendingQuestion && !this.askUserState.getPendingQuestion()) {
          this.askUserState.dispatch({ type: "request", request: existing.pendingQuestion, sessionId: this.sessionId });
        }
      })().finally(() => {
        this.hydratePromise = null;
      });
    }
    return this.hydratePromise;
  }

  emitAgUiSurface(surface: AgUiSurface, mode: "upsert" | "remove" = "upsert"): void {
    const payload = wrapAgUiEnvelope(createSurfaceEvent({ surface, mode }), this.accumulator.activeTurnId);
    this.applyTurnEvent(payload);
    this.emit("event", payload);
  }

  get currentAgUiSurfaces(): readonly AgUiSurface[] {
    return this.activeTurnState.aguiSurfaces;
  }

  private async persistAssistantTurn(
    text: string,
    meta: {
      id?: string;
      thinkingText?: string;
      thinkingDurationMs?: number;
      turnDurationMs?: number;
      tokenUsage?: unknown;
      error?: string;
    },
  ): Promise<void> {
    const state = this.activeTurnState;
    const persistedMessage = normalizePersistedRunCards([
      createPersistedMessage("assistantTurn", {
        ...(meta.id ? { id: meta.id } : {}),
        text,
        ...(meta.thinkingText ? { thinkingText: meta.thinkingText } : {}),
        ...(meta.thinkingDurationMs !== undefined ? { thinkingDurationMs: meta.thinkingDurationMs } : {}),
        ...(meta.turnDurationMs !== undefined ? { turnDurationMs: meta.turnDurationMs } : {}),
        ...(meta.tokenUsage ? { tokenUsage: meta.tokenUsage } : {}),
        ...(state.toolCalls.length ? { toolCalls: state.toolCalls.map((tool) => ({ ...tool })) } : {}),
        ...(state.aguiSurfaces.length ? { aguiSurfaces: [...state.aguiSurfaces] } : {}),
        ...(state.runCard ? { runCard: state.runCard } : {}),
        ...(meta.error ? { error: meta.error } : {}),
      }),
    ])[0]!;
    this.projectionMessages.push(persistedMessage);
    await this.persistProjection();
  }

  private persistProjection(): Promise<void> {
    const snapshot = {
      schemaVersion: 2 as const,
      sessionId: this.sessionId,
      deviceKey: `${this.pluginId}:${this.deviceId}`,
      pluginId: this.pluginId,
      deviceId: this.deviceId,
      platform: this.platform,
      deviceLabel: this.binding.deviceName ?? this.deviceId,
      title: (this.lastUserPrompt || this.sessionId).slice(0, 80),
      messages: structuredClone(this.projectionMessages),
      lastOriginalUserPrompt: this.lastUserPrompt,
      modelId: this.activeLlmConfig.model,
      thinkingLevel: this.activeThinkingLevel,
      pendingQuestion: this.askUserState.getPendingQuestion(),
      followUpQueue: [],
      contextWindowState: this.contextImages.getContextState(),
      ...(this.jsonlPath ? { jsonlPath: this.jsonlPath } : {}),
      updatedAtMs: Date.now(),
    };
    return this.persistQueue.add(async () => {
      await writeUiProjectionAtomic(this.sessionDir, snapshot).catch(() => {});
    });
  }

  private async releaseActiveSessionRuntime(): Promise<void> {
    const stack = this.sessionDisposables;
    this.sessionDisposables = null;
    this.session = null;
    if (stack) await stack.disposeAsync().catch(() => {});
  }

  private async refreshLlmConfig(): Promise<LlmEndpointConfig> {
    const next = this.opts.getLlmConfig ? await this.opts.getLlmConfig() : this.opts.llmConfig;
    this.activeLlmConfig = next;
    return next;
  }

  private async ensureSession(): Promise<PiAgentSessionLike> {
    const llmCfg = this.activeLlmConfig;
    const llmSig = JSON.stringify([
      llmCfg.provider,
      llmCfg.baseUrl,
      llmCfg.model,
      llmCfg.apiKeyEnv ?? "",
      llmCfg.apiKey ?? "",
      Boolean(llmCfg.statefulKvCache),
      llmCfg.contextWindow ?? 0,
      llmCfg.maxTokens ?? 0,
      llmCfg.headers ?? null,
      llmCfg.availableModels ?? null,
      this.activeLocale ?? "",
      this.activeThinkingLevel,
    ]);
    if (this.session && llmSig === this.activeLlmSig) return this.session;
    if (this.sessionDisposables) {
      await this.releaseActiveSessionRuntime();
    }
    this.activeLlmSig = llmSig;
    const runtime = (this.runtime ??= await loadLazyPiRuntime());
    await mkdir(this.sessionDir, { recursive: true });

    const stack = new AsyncDisposableStack();
    this.sessionDisposables = stack;
    try {

    const fetchHandle = createSessionFetch();
    stack.defer(() => fetchHandle.dispose());
    let effectiveFetch: typeof fetch = fetchHandle.fetch;
    this.activeSessionFetchFlush = null;
    if (this.opts.piExtension?.wrapSessionFetch) {
      const wrappedFetch = await this.opts.piExtension.wrapSessionFetch(fetchHandle.fetch, {
        sessionId: this.sessionId,
        sessionDir: this.sessionDir,
        pluginId: this.pluginId,
        deviceId: this.deviceId,
        platform: this.platform,
      });
      effectiveFetch = wrappedFetch.fetch;
      this.activeSessionFetchFlush = wrappedFetch.flush ?? null;
      if (wrappedFetch.dispose) {
        stack.defer(async () => {
          this.activeSessionFetchFlush = null;
          try {
            await wrappedFetch.dispose?.();
          } catch {}
        });
      }
    }

    const resolvedLlm = resolveLlmEndpoint(llmCfg, this.opts.hostEnv ?? {});
    const initialBinding = this.binding;
    const devices = await initialBinding.port.listDevices().catch(() => []);
    const matchedDevice = devices.find((d) => d.id === this.deviceId);
    const deviceCaps = initialBinding.deviceCapabilities ?? matchedDevice?.capabilities;
    const { skillNames, loadedSkills, inlineSkillDir } = await resolveSessionSkills({
      runtime,
      sessionDir: this.sessionDir,
      dataRoot: this.opts.cwd,
      sessionId: this.sessionId,
      pluginId: this.pluginId,
      platform: this.platform,
      bundle: await this.opts.getPluginSkills?.(this.pluginId) ?? null,
      allowedDeviceSkills: matchedDevice?.skills,
      filterSessionSkill: this.opts.piExtension?.filterSessionSkill?.bind(this.opts.piExtension),
    });
    if (inlineSkillDir) this.inlineSkillDir = inlineSkillDir;
    const toolkits = await initialBinding.port.listTools(this.deviceId).catch(() => []);
    const controller = this;
    const hostToolsCtx: HostToolsContext = {
      sessionId: this.sessionId,
      get pluginId() { return controller.pluginId; },
      get deviceId() { return controller.deviceId; },
      get platform() { return controller.platform; },
      get port() { return controller.binding.port; },
      toolkits,
      ...(this.opts.rebindDevice ? { rebindDevice: (target: SessionDeviceTarget) => this.rebindDevice(target) } : {}),
      toolDispatcher: this.opts.toolDispatcher,
      askUserState: this.askUserState,
      runSkydive: (input, signal, onProgress, onCardUpdate) =>
        this.opts.runSkydive(input, signal, onProgress, this.binding, onCardUpdate),
      getDefaultSkydiveConfig: () => ({ ...this.opts.getDefaultSkydiveConfig(), ...(this.activeTurnFixtures ?? {}) }),
      getGeneration: () => this.binding.getGeneration?.(),
      getOriginalUserPrompt: () => this.lastUserPrompt,
      getTaskDeadlineMs: () => this.activeDeadlineMs,
      diagnoseDevice: this.opts.diagnoseDevice && ((input, signal) => this.opts.diagnoseDevice!(this.binding, input, signal)),
      recordRunReview: this.opts.recordRunReview && ((input, signal) => {
        const message = this.projectionMessages.findLast((msg) => msg.runCard || msg.toolCalls?.some((tool) => tool.runCard));
        const priorCard = message?.toolCalls?.findLast((tool) => tool.runCard)?.runCard ?? message?.runCard;
        return this.opts.recordRunReview!({ ...input, runId: input.runId ?? this.lastRunId ?? priorCard?.runId }, signal);
      }),
      promptAskUser:
        this.opts.promptAskUser ??
        ((request, sig) =>
          new Promise((resolve) => {
            this.pendingAskUserResolvers.set(request.requestId, resolve);
            this.emit(
              "event",
              wrapAgUiEnvelope(createAskUserEvent({ request: request as unknown as Record<string, unknown>, sessionId: this.sessionId })),
            );
            void this.persistProjection();
            sig?.addEventListener(
              "abort",
              () => {
                if (this.pendingAskUserResolvers.delete(request.requestId)) resolve({ ok: false, error: "Aborted" });
              },
              { once: true },
            );
          })),
      emitNeedsInput: (payload) => this.emit("event", payload),
      emitSurface: (surface: AgUiSurface, mode) => this.emitAgUiSurface(surface, mode),
      onRunCard: (toolCallId, runCard) => {
        const normalizedCard = normalizeRunCardAssetUrls(runCard);
        this.lastRunId = normalizedCard.runId;
        this.pendingRunCards.set(toolCallId, normalizedCard);
        this.activeTurnState = applyActiveTurnRunCard(this.activeTurnState, toolCallId, normalizedCard);
      },
      hasActiveRunCard: () => this.accumulator.hasRunCard,
      onWriteActionLatched: (toolName?: string) => {
        this.hasWriteAction = true;
        const name = toolName?.trim();
        if (name) this.attemptedWriteToolSet.add(name);
        this.opts.onWriteActionLatched?.();
      },
    };
    const hostTools = createHostTools(hostToolsCtx, runtime, this.opts.piExtension);
    const pluginTools = createBridgedOspPluginTools(toolkits, hostToolsCtx)
      .filter((tool) => this.opts.piExtension?.filterPluginTools?.(hostToolsCtx, tool.name) !== false)
      .map((tool) => wrapWithPiDefineTool(runtime, {
      ...tool,
      execute: (...args) => {
        if (this.binding !== initialBinding) throw new Error("Device-scoped tools refresh on the next turn");
        return tool.execute(...args);
      },
    }));
    const extraTools = this.opts.piExtension?.registerHostTools
      ? (await this.opts.piExtension.registerHostTools(hostToolsCtx)).map((t) => wrapWithPiDefineTool(runtime, t))
      : [];
    const allCustomTools: HostToolDefinition[] = [...hostTools, ...pluginTools, ...extraTools];
    const allowedEnvKeys = this.opts.allowedDeviceEnvKeys ?? DEFAULT_ALLOWED_DEVICE_ENV_KEYS;
    const extBashEnv = this.opts.piExtension?.resolveBashEnv
      ? await this.opts.piExtension.resolveBashEnv({
          sessionId: this.sessionId,
          pluginId: this.pluginId,
          deviceId: this.deviceId,
          platform: this.platform,
        })
      : null;
    const isolatedEnv = () => buildIsolatedBashSpawnEnv(
      this.opts.hostEnv ?? {},
      {
        ANYSCREENDIVE_PLUGIN_ID: this.pluginId,
        ANYSCREENDIVE_DEVICE_ID: this.deviceId,
        ANYSCREENDIVE_PLATFORM: this.platform,
        ...(this.binding.deviceEnv ?? {}),
      },
      allowedEnvKeys,
      extBashEnv,
    );

    const bashCwd = this.opts.bashCwd ?? path.join(this.opts.cwd, "scratch");
    await mkdir(bashCwd, { recursive: true, mode: 0o700 });
    const bashTool = runtime.createBashToolDefinition(bashCwd, {
      spawnHook: (spawnCtx) => ({ ...spawnCtx, env: isolatedEnv() }),
    });

    const trimHandler = createToolResultTrimHandler({ customPolicy: this.opts.piExtension?.outputTrimPolicy });
    const toolNames = allCustomTools.map((t) => t.name);
    const deviceName = initialBinding.deviceName ?? matchedDevice?.name;
    const appendix = this.opts.piExtension?.buildSystemPromptAppendix
      ? await this.opts.piExtension.buildSystemPromptAppendix({
          sessionId: this.sessionId,
          pluginId: this.pluginId,
          deviceId: this.deviceId,
          platform: this.platform,
          deviceName,
          locale: this.activeLocale,
          toolNames,
          skillNames,
        })
      : undefined;
    const systemPrompt = buildSystemPrompt({
      pluginId: this.pluginId,
      deviceId: this.deviceId,
      platform: this.platform,
      deviceName,
      nativeWidth: deviceCaps?.nativeWidth,
      nativeHeight: deviceCaps?.nativeHeight,
      logicalWidth: deviceCaps?.logicalWidth,
      logicalHeight: deviceCaps?.logicalHeight,
      scaleFactor: deviceCaps?.scaleFactor,
      inputCapabilities: deviceCaps?.inputs,
      toolNames,
      skillNames,
      locale: this.activeLocale,
      appendix,
    });

    const modelRuntime = await runtime.ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    stack.defer(() => modelRuntime.dispose());
    const piApi =
      resolvedLlm.provider === "anthropic"
        ? "anthropic-messages"
        : resolvedLlm.provider === "openai-responses"
          ? "openai-responses"
          : "openai-completions";
    const registeredIds = [...new Set([resolvedLlm.model, ...(llmCfg.availableModels ?? [])].map((m) => m.trim()).filter(Boolean))];
    modelRuntime.registerProvider(resolvedLlm.provider, {
      baseUrl: resolvedLlm.baseUrl,
      apiKey: resolvePiProviderApiKey(resolvedLlm.provider, resolvedLlm.apiKey),
      api: piApi,
      ...(llmCfg.headers ? { headers: llmCfg.headers } : {}),
      models: registeredIds.map((id) => ({
        id,
        name: id,
        api: piApi,
        input: ["text", "image"],
        reasoning: this.activeThinkingLevel !== "off",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: llmCfg.contextWindow ?? defaultContextWindowForModel(id),
        maxTokens: llmCfg.maxTokens ?? 8192,
      })),
    });
    const resolvedModel = modelRuntime.getModel(resolvedLlm.provider, resolvedLlm.model);

    const hostHooksExt = {
      id: "anyscreendive-session-hooks",
      name: "anyscreendive-session-hooks",
      factory: (pi: {
        on?: (event: string, fn: (...args: unknown[]) => unknown) => void;
      }) => {
        pi.on?.("before_tool_call", () => this.askUserState.onBeforeToolCall());
        pi.on?.("tool_result", (ev: unknown) => {
          const rec = ev as Parameters<typeof trimHandler>[0];
          const guarded = this.turnImageReadGuard.onToolResult(rec);
          return trimHandler(guarded ? { ...rec, ...guarded } : rec) ?? guarded;
        });
      },
    };

    const agentsFiles = this.opts.piExtension?.loadAgentsFiles
      ? await this.opts.piExtension.loadAgentsFiles({
          sessionId: this.sessionId,
          pluginId: this.pluginId,
          deviceId: this.deviceId,
          platform: this.platform,
        })
      : null;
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
      ...(agentsFiles?.length ? { agentsFilesOverride: () => ({ agentsFiles: [...agentsFiles] }) } : {}),
      skillsOverride: () => ({ skills: loadedSkills, diagnostics: [] }),
      systemPromptOverride: () => systemPrompt,
      extensionFactories: [hostHooksExt.factory],
    } as unknown as ConstructorParameters<PiRuntime["DefaultResourceLoader"]>[0]);
    await resourceLoader.reload();

    const canReopen =
      Boolean(this.jsonlPath) &&
      isPathInsideDir(this.jsonlPath!, this.sessionDir) &&
      (await fileExists(this.jsonlPath!));
    const sessionManager = canReopen
      ? runtime.SessionManager.open(this.jsonlPath!, this.sessionDir, this.opts.cwd)
      : runtime.SessionManager.create(this.opts.cwd, this.sessionDir);
    const activeJsonl = sessionManager.getSessionFile?.() ?? null;
    if (activeJsonl && isPathInsideDir(activeJsonl, this.sessionDir)) {
      this.jsonlPath = activeJsonl;
      await writeFile(path.join(this.sessionDir, `${this.sessionId}.jsonl.ref`), activeJsonl, {
        encoding: "utf8",
        mode: 0o600,
      }).catch(() => {});
    }

    const settingsManager = runtime.SettingsManager.inMemory({
      defaultThinkingLevel: this.activeThinkingLevel,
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
      thinkingLevel: this.activeThinkingLevel as Parameters<PiRuntime["createAgentSession"]>[0] extends { thinkingLevel?: infer T } ? T : never,
    });

    const agent = created.session.agent;
    // A rebinding tool cannot run alongside an operation using the previous device.
    if (this.opts.rebindDevice && extraTools.length) agent.toolExecution = "sequential";
    const origStream = agent.streamFunction;
    if (typeof origStream === "function") {
      const wrapped: typeof origStream = (model, context, options) => {
        let nextContext = context;
        if (
          this.activeLlmConfig.statefulKvCache !== true &&
          context &&
          typeof context === "object" &&
          Array.isArray((context as { messages?: unknown }).messages)
        ) {
          const pruned = pruneInTurnScreenshots(context.messages as unknown as ContextMessageLike[], {
            statefulKvCache: false,
            keepRecentImages: 6,
          });
          if (pruned.replacedCount > 0) {
            nextContext = { ...context, messages: pruned.messages as unknown as typeof context.messages };
          }
        }
        return origStream(model, nextContext, applyPiStreamRequestBounds(options, effectiveFetch, this.activeDeadlineMs));
      };
      runtime.markRuntimeStreamFunction(wrapped, modelRuntime);
      agent.streamFunction = wrapped;
    }

    const session = created.session as unknown as PiAgentSessionLike;
    this.session = session;
    stack.defer(() => created.session.dispose?.());
    if (created.session.subscribe) {
      const unsub = created.session.subscribe((event) => {
        const rec = event as unknown as Record<string, unknown>;
        this.accumulator.handleSessionEvent(rec);
        if (
          rec.type === "tool_execution_end" &&
          rec.toolName === "ask_user" &&
          this.askUserState.getPendingQuestion() !== null &&
          this.askUserState.getInteractionMode() === "non_interactive"
        ) {
          this.activeAbort?.abort();
          void this.session?.abort?.();
        }
      });
      stack.defer(() => unsub());
    }
    return session;
    } catch (err) {
      this.activeLlmSig = "";
      await this.releaseActiveSessionRuntime();
      throw err;
    }
  }

  private async runTurn(input: {
    readonly turnId?: string | null;
    readonly prompt: string;
    readonly images?: unknown;
    readonly interactionMode?: InteractionMode;
    readonly model?: string;
    readonly thinkingLevel?: string;
    readonly locale?: string;
    readonly deadlineMs?: number | null;
    readonly skydiveFixtures?: SkydiveWebFixtureContext;
  }): Promise<void> {
    await this.hydrateProjection();
    if (input.interactionMode) {
      this.askUserState.setInteractionMode(input.interactionMode);
    }
    this.askUserState.resetForTurn();
    this.turnImageReadGuard.reset();
    const tid = input.turnId?.trim() || `turn-${randomUUID()}`;
    this.activeTurnId = tid;
    this.activeDeadlineMs =
      typeof input.deadlineMs === "number" && Number.isFinite(input.deadlineMs) ? input.deadlineMs : null;
    this.accumulator.beginTurn(tid);
    this.activeTurnState = createActiveTurnState(Date.now(), "thinking");
    this.activeTurnCount += 1;
    this.activeTurnFixtures = input.skydiveFixtures ?? null;
    const abort = new AbortController();
    this.activeAbort = abort;
    try {
      await this.opts.onTurnStart?.(this.pluginId, this.deviceId, tid);
      const baseCfg = await this.refreshLlmConfig();
      if (input.model?.trim()) {
        this.activeLlmConfig = { ...baseCfg, model: input.model.trim() };
      }
      this.activeThinkingLevel = normalizeThinkingLevel(input.thinkingLevel ?? this.opts.thinkingLevel);
      if (input.locale?.trim()) this.activeLocale = input.locale.trim();
      if (!this.lastUserPrompt.trim() || !isAskUserReplyText(input.prompt)) this.lastUserPrompt = input.prompt;
      this.pendingRunCards.clear();
      const userImages = Array.isArray(input.images)
        ? input.images
            .filter((img): img is Record<string, unknown> => typeof img === "object" && img !== null)
            .map((img, i) => ({
              id: typeof img.id === "string" ? img.id : `img-${Date.now()}-${i}`,
              name: typeof img.name === "string" ? img.name : `image-${i + 1}`,
              mimeType: typeof img.mimeType === "string" ? img.mimeType : "image/jpeg",
              ...(typeof img.relativePath === "string" ? { relativePath: img.relativePath } : {}),
              ...(typeof img.url === "string" && !img.url.startsWith("data:") ? { url: img.url } : {}),
              ...(typeof img.byteSize === "number" ? { byteSize: img.byteSize } : {}),
            }))
            .filter((img) => Boolean(img.relativePath || img.url))
        : [];
      this.projectionMessages.push(
        createPersistedMessage("user", {
          text: input.prompt,
          ...(userImages.length ? { images: userImages } : {}),
        }),
      );
      await this.persistProjection();
      let finalText = "";
      let finalTrailingText: string | undefined;
      let finalThinking = "";
      let thinkingDurationMs: number | undefined;
      let turnDurationMs: number | undefined;
      let tokenUsage: unknown;
      let finalError: string | undefined;
      const captureTurnEnd = (payload: Record<string, unknown>) => {
        if (payload.type !== "turn_end") return;
        if (typeof payload.text === "string") finalText = payload.text;
        if (typeof payload.trailingText === "string") finalTrailingText = payload.trailingText;
        if (typeof payload.thinking === "string") finalThinking = payload.thinking;
        if (typeof payload.thinkingDurationMs === "number") thinkingDurationMs = payload.thinkingDurationMs;
        if (typeof payload.turnDurationMs === "number") turnDurationMs = payload.turnDurationMs;
        if (payload.tokenUsage && typeof payload.tokenUsage === "object") tokenUsage = payload.tokenUsage;
        if (typeof payload.error === "string" && payload.error) finalError = payload.error;
      };
      this.on("event", captureTurnEnd);
      try {
        const session = await this.ensureSession();
        if (abort.signal.aborted) {
          throw new DOMException("Turn aborted before start", "AbortError");
        }
        if (Array.isArray(session.messages) && session.messages.length > 0) {
          const pruned = pruneHistoricalContextImages(session.messages, {
            statefulKvCache: this.activeLlmConfig.statefulKvCache,
            keepRecentTurns: 0,
          });
          if (pruned.replacedCount > 0) {
            session.messages.splice(0, session.messages.length, ...pruned.messages);
          }
        }
        const images = this.contextImages.normalizePromptImages(input.images);
        await session.prompt(input.prompt, images.length ? { images } : undefined);
        this.accumulator.finalizeTurn();
        const hasPreceding = this.activeTurnState.toolCalls.some((t) => Boolean(t.precedingText));
        const persistedText = hasPreceding
          ? (finalTrailingText ?? finalText) || (finalError ?? "")
          : finalText || (finalError ?? "");
        await this.persistAssistantTurn(persistedText, {
          id: `asst-${tid}`,
          thinkingText: finalThinking,
          thinkingDurationMs,
          turnDurationMs,
          tokenUsage,
          error: finalError,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.accumulator.finalizeTurn(msg);
        const hasPreceding = this.activeTurnState.toolCalls.some((t) => Boolean(t.precedingText));
        const persistedText = hasPreceding ? (finalTrailingText ?? "") || msg : finalText || msg;
        await this.persistAssistantTurn(persistedText, {
          id: `asst-${tid}`,
          thinkingText: finalThinking,
          thinkingDurationMs,
          turnDurationMs,
          tokenUsage,
          error: msg,
        });
        throw err;
      } finally {
        this.off("event", captureTurnEnd);
      }
    } finally {
      this.activeTurnFixtures = null;
      try {
        await this.activeSessionFetchFlush?.();
      } catch {}
      try {
        await this.opts.onTurnEnd?.(this.pluginId, this.deviceId);
      } catch {}
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
      if (this.activeTurnCount === 0) {
        this.activeTurnState = createActiveTurnState();
        this.activeTurnId = null;
        this.activeDeadlineMs = null;
      }
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = (async () => {
      for (const [id, resolver] of this.pendingAskUserResolvers.entries()) {
        this.pendingAskUserResolvers.delete(id);
        resolver({ ok: false, error: "Session disposed" });
      }
      await this.abortActiveTurn().catch(() => {});
      this.serialQueue.clear();
      await this.serialQueue.onIdle().catch(() => {});
      await this.persistQueue.onIdle().catch(() => {});
      await this.releaseActiveSessionRuntime();
      if (this.inlineSkillDir) {
        const inlineRoot = path.join(this.sessionDir, "_inline-skills");
        if (isPathInsideDir(this.inlineSkillDir, inlineRoot)) {
          await rm(this.inlineSkillDir, { recursive: true, force: true }).catch(() => {});
        }
        this.inlineSkillDir = null;
      }
      this.projectionMessages.length = 0;
      this.pendingRunCards.clear();
      this.pendingAskUserResolvers.clear();
      this.attemptedWriteToolSet.clear();
      this.queuedTurnRejecters.clear();
      this.activeTurnState = createActiveTurnState();
      this.activeTurnFixtures = null;
      this.activeSessionFetchFlush = null;
      this.activeAbort = null;
      this.activeTurnId = null;
      this.activeDeadlineMs = null;
      this.lastRunId = undefined;
      this.lastUserPrompt = "";
      this.runtime = null;
      this.activeLlmSig = "";
      this.hydratePromise = null;
      this.removeAllListeners();
    })();
    return this.disposePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

export { SessionRegistry, type SessionRegistryOptions } from "./session-registry.ts";
