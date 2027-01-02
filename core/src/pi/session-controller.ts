/** Multi-session Pi Harness `SessionController` + `SessionRegistry` (zero `process.env` reads/mutations, zero `globalThis.fetch` patching). */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { HostToolsMode, LlmEndpointConfig, RunCard } from "@anyscreendive/protocol";
import PQueue from "p-queue";
import type { SkydiveWebFixtureContext } from "../server/extension-types.ts";
import { createPiSummaryReserveRuntime, type PiSummaryReserveRuntime } from "../skydive/budget.ts";
import { normalizeRunCardAssetUrls } from "../skydive/run-card-urls.ts";
import { isAskUserReplyText } from "./global-session-index.ts";
import type { SessionDeviceTarget } from "./host-tools.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import {
  applyActiveTurnRunCard,
  buildActiveTurnSnapshot,
  createActiveTurnState,
  reduceActiveTurnEvent,
  type ActiveTurnSnapshot,
  type ActiveTurnState,
} from "./pure-active-turn.ts";
import { createAskUserDismissEvent, createAskUserEvent, createSurfaceEvent, wrapAgUiEnvelope, type AgUiSurface } from "./pure-agui.ts";
import { buildAskUserResultPayload, createAskUserRuntimeState, type AskUserRequest, type AskUserRuntimeState, type InteractionMode, type ResolveAskUserInput } from "./pure-ask-user.ts";
import { createContextImagesController, createTurnImageReadGuard, pruneHistoricalContextImages, type ContextImagesController } from "./pure-context-images.ts";
import type { SessionControllerOptions, SessionDeviceBinding } from "./session-controller-options.ts";
import { TurnEventAccumulator } from "./session-events.ts";
import {
  ChatMediaAssetStore,
  createPersistedMessage,
  deleteSessionArtifacts,
  isPathInsideDir,
  listSessionSummaries,
  normalizePersistedRunCards,
  normalizeThinkingLevel,
  readJsonlFileTolerant,
  readUiProjection,
  writeUiProjectionAtomic,
  type PersistedChatMessage,
  type SessionSummaryItem,
} from "./session-persistence.ts";
import {
  computeLlmSignature,
  createInitializedPiSession,
  hydrateSessionJsonlPath,
  loadLazyPiRuntime,
  normalizePersistedUserImages,
  resolvePiProviderApiKey,
  type PiAgentSessionLike,
} from "./session-runtime-builder.ts";
import type { PluginSkillsBundle } from "./session-skills.ts";

export { resolvePiProviderApiKey };
export type { PluginSkillsBundle, SessionControllerOptions };
export { SessionRegistry, type SessionRegistryOptions } from "./session-registry.ts";

export class SessionController extends EventEmitter implements AsyncDisposable {
  readonly sessionId: string;
  readonly hostToolsMode: HostToolsMode;
  private readonly sessionDir: string;
  private readonly mediaRoot: string;
  private readonly mediaStore: ChatMediaAssetStore;
  private readonly allowedArtifactDirs = new Set<string>();
  private readonly pendingMediaWrites = new Set<Promise<void>>();
  readonly askUserState: AskUserRuntimeState;
  readonly summaryReserveState: PiSummaryReserveRuntime = createPiSummaryReserveRuntime();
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
  private activeTaskTimeoutSec: number | null = null;
  private lastRunId: string | undefined;
  private readonly pendingRunCards = new Map<string, RunCard>();
  private readonly pendingAskUserResolvers = new Map<string, (reply: { ok: boolean; result?: unknown; error?: string }) => void>();
  private readonly turnImageReadGuard = createTurnImageReadGuard({ maxReadsPerImage: 2 });
  private lastUserPrompt = "";

  constructor(opts: SessionControllerOptions) {
    super();
    this.opts = opts;
    this.hostToolsMode = opts.hostToolsMode ?? "full";
    this.activeLlmConfig = opts.llmConfig;
    this.activeThinkingLevel = normalizeThinkingLevel(opts.thinkingLevel);
    this.sessionId = opts.sessionId;
    this.binding = opts;
    this.sessionDir = opts.sessionDir;
    this.mediaRoot = opts.mediaRoot;
    this.mediaStore = new ChatMediaAssetStore(opts.mediaRoot);
    this.registerArtifactDir(this.mediaStore.sessionDir(this.sessionId));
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
      resolveInlineImageUrl: ({ data, mimeType, name }) => {
        try {
          const bytes = Buffer.from(data, "base64");
          if (bytes.byteLength === 0) return null;
          const ref = this.mediaStore.computeImageAssetRef(this.sessionId, bytes, mimeType);
          const task = this.mediaStore
            .putImage(this.sessionId, bytes, mimeType, name ?? "screenshot")
            .then(() => undefined, () => undefined)
            .finally(() => {
              this.pendingMediaWrites.delete(task);
            });
          this.pendingMediaWrites.add(task);
          return ref.url;
        } catch {
          return null;
        }
      },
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
  get currentLlmConfig(): LlmEndpointConfig { return this.activeLlmConfig; }
  get isTurnActive(): boolean { return this.activeTurnCount > 0 || this.serialQueue.size > 0 || this.serialQueue.pending > 0; }
  get writeActionLatched(): boolean { return this.hasWriteAction; }
  get attemptedWriteTools(): string[] { return [...this.attemptedWriteToolSet]; }
  get isOffline(): boolean { return this.offline; }
  get pendingQuestion(): AskUserRequest | null { return this.askUserState.getPendingQuestion(); }
  get activeTurnStartedAtMs(): number | null { return this.activeTurnCount > 0 ? this.activeTurnState.startedAtMs : null; }
  get activeTurnPhase(): ActiveTurnState["phase"] | null { return this.activeTurnCount > 0 ? this.activeTurnState.phase : null; }
  get currentAgUiSurfaces(): readonly AgUiSurface[] { return this.activeTurnState.aguiSurfaces; }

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
    readonly taskTimeoutSec?: number | null;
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
    this.askUserState.dispatch({ type: "respond", response: resultPayload });
    if (resolver) {
      this.pendingAskUserResolvers.delete(input.requestId);
      resolver({
        ok: status !== "cancelled",
        result: resultPayload,
        ...(status === "cancelled" ? { error: "Cancelled by user" } : {}),
      });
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
    if (typeof session.compact !== "function") throw new Error("Context compaction is unavailable on this Pi session");
    const result = await session.compact(customInstructions);
    this.contextImages.emitContextState();
    await this.persistProjection();
    return result ?? null;
  }

  async readSessionJsonl(sessionId = this.sessionId) {
    const file = sessionId === this.sessionId && this.jsonlPath ? this.jsonlPath : path.join(this.sessionDir, `${sessionId}.jsonl`);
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

  private registerArtifactDir(rawDir: string | null | undefined): void {
    const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
    if (!trimmed) return;
    this.allowedArtifactDirs.add(path.resolve(trimmed));
  }

  private applyTurnEvent(payload: Record<string, unknown>): void {
    this.activeTurnState = reduceActiveTurnEvent(this.activeTurnState, payload, Date.now());
  }

  /** Hydrates `.ui.json` projection (messages, `jsonlPath`, and pending `ask_user`) once per controller lifetime. */
  hydrateProjection(opts?: { readonly isNewSession?: boolean }): Promise<void> {
    if (this.projectionHydrated) return Promise.resolve();
    const isNewSession = opts?.isNewSession ?? this.opts.isNewSession ?? false;
    if (!this.hydratePromise) {
      this.hydratePromise = (async () => {
        if (isNewSession) {
          this.projectionHydrated = true;
          return;
        }
        const existing = await readUiProjection(this.sessionDir, this.sessionId);
        this.projectionHydrated = true;
        if (!existing) {
          const found = await hydrateSessionJsonlPath(this.sessionDir, this.sessionId);
          if (found) this.jsonlPath = found;
          return;
        }
        this.projectionMessages = [...existing.messages];
        for (const msg of this.projectionMessages) {
          this.registerArtifactDir(msg.runCard?.runDirectoryPath);
          for (const tool of msg.toolCalls ?? []) this.registerArtifactDir(tool.runCard?.runDirectoryPath);
        }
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
      if (this.pendingMediaWrites.size > 0) await Promise.all([...this.pendingMediaWrites]);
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
    const llmSig = computeLlmSignature(llmCfg, this.activeLocale, this.activeThinkingLevel);
    if (this.session && llmSig === this.activeLlmSig) return this.session;
    if (this.sessionDisposables) await this.releaseActiveSessionRuntime();
    this.activeLlmSig = llmSig;
    const runtime = (this.runtime ??= await loadLazyPiRuntime());
    await mkdir(this.sessionDir, { recursive: true });
    const stack = new AsyncDisposableStack();
    this.sessionDisposables = stack;
    try {
      const built = await createInitializedPiSession({
        opts: this.opts, runtime, stack, llmCfg,
        activeThinkingLevel: this.activeThinkingLevel, activeLocale: this.activeLocale,
        initialBinding: this.binding, jsonlPath: this.jsonlPath, askUserState: this.askUserState,
        summaryReserveState: this.summaryReserveState,
        getCurrentBinding: () => this.binding,
        getActiveTurnFixtures: () => this.activeTurnFixtures as Record<string, unknown> | null,
        getLastUserPrompt: () => this.lastUserPrompt,
        getActiveDeadlineMs: () => this.activeDeadlineMs,
        getActiveTaskTimeoutSec: () => this.activeTaskTimeoutSec,
        getLastPriorRunId: () => {
          const message = this.projectionMessages.findLast((msg) => msg.runCard || msg.toolCalls?.some((tool) => tool.runCard));
          const priorCard = message?.toolCalls?.findLast((tool) => tool.runCard)?.runCard ?? message?.runCard;
          return this.lastRunId ?? priorCard?.runId;
        },
        hasActiveRunCard: () => this.accumulator.hasRunCard,
        rebindDevice: (target) => this.rebindDevice(target),
        promptAskUser: this.opts.promptAskUser ?? ((request, sig) =>
          new Promise((resolve) => {
            this.pendingAskUserResolvers.set(request.requestId, resolve);
            this.emit("event", wrapAgUiEnvelope(createAskUserEvent({ request: request as unknown as Record<string, unknown>, sessionId: this.sessionId })));
            void this.persistProjection();
            sig?.addEventListener("abort", () => { if (this.pendingAskUserResolvers.delete(request.requestId)) resolve({ ok: false, error: "Aborted" }); }, { once: true });
          })),
        emitNeedsInput: (payload) => this.emit("event", payload),
        emitSurface: (surface, mode) => this.emitAgUiSurface(surface, mode),
        onRunCard: (toolCallId, runCard) => {
          this.registerArtifactDir(runCard.runDirectoryPath);
          const normalizedCard = normalizeRunCardAssetUrls(runCard);
          this.lastRunId = normalizedCard.runId;
          this.pendingRunCards.set(toolCallId, normalizedCard);
          this.activeTurnState = applyActiveTurnRunCard(this.activeTurnState, toolCallId, normalizedCard);
        },
        onWriteActionLatched: (toolName) => {
          this.hasWriteAction = true;
          const name = toolName?.trim();
          if (name) this.attemptedWriteToolSet.add(name);
          this.opts.onWriteActionLatched?.();
        },
        onToolResultGuard: (ev) => this.turnImageReadGuard.onToolResult(ev),
        onSessionEvent: (rec) => {
          this.accumulator.handleSessionEvent(rec);
          if (rec.type === "tool_execution_end" && rec.toolName === "ask_user" && this.askUserState.getPendingQuestion() !== null && this.askUserState.getInteractionMode() === "non_interactive") {
            this.activeAbort?.abort();
            void this.session?.abort?.();
          }
        },
        getStatefulKvCache: () => this.activeLlmConfig.statefulKvCache === true,
        getAllowedArtifactDirs: () => this.allowedArtifactDirs,
        onArtifactDir: (dirPath) => this.registerArtifactDir(dirPath),
        persistImage: async (bytes, mimeType, name) =>
          (await this.mediaStore.putImage(this.sessionId, bytes, mimeType, name ?? "screenshot")).url ?? null,
      });
      this.activeSessionFetchFlush = built.fetchFlush;
      this.jsonlPath = built.jsonlPath;
      if (built.inlineSkillDir) this.inlineSkillDir = built.inlineSkillDir;
      this.session = built.session;
      return built.session;
    } catch (err) {
      this.activeLlmSig = "";
      this.activeSessionFetchFlush = null;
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
    readonly taskTimeoutSec?: number | null;
    readonly skydiveFixtures?: SkydiveWebFixtureContext;
  }): Promise<void> {
    await this.hydrateProjection();
    if (input.interactionMode) this.askUserState.setInteractionMode(input.interactionMode);
    this.askUserState.resetForTurn();
    this.summaryReserveState.resetForTurn();
    this.turnImageReadGuard.reset();
    const tid = input.turnId?.trim() || `turn-${randomUUID()}`;
    this.activeTurnId = tid;
    this.activeDeadlineMs =
      typeof input.deadlineMs === "number" && Number.isFinite(input.deadlineMs) ? input.deadlineMs : null;
    this.activeTaskTimeoutSec =
      typeof input.taskTimeoutSec === "number" && Number.isFinite(input.taskTimeoutSec) && input.taskTimeoutSec > 0
        ? input.taskTimeoutSec
        : null;
    this.accumulator.beginTurn(tid);
    this.activeTurnState = createActiveTurnState(Date.now(), "thinking");
    this.activeTurnCount += 1;
    this.activeTurnFixtures = input.skydiveFixtures ?? null;
    const abort = new AbortController();
    this.activeAbort = abort;
    try {
      await this.opts.onTurnStart?.(this.pluginId, this.deviceId, tid);
      const baseCfg = await this.refreshLlmConfig();
      if (input.model?.trim()) this.activeLlmConfig = { ...baseCfg, model: input.model.trim() };
      this.activeThinkingLevel = normalizeThinkingLevel(input.thinkingLevel ?? this.opts.thinkingLevel);
      if (input.locale?.trim()) this.activeLocale = input.locale.trim();
      if (!this.lastUserPrompt.trim() || !isAskUserReplyText(input.prompt)) this.lastUserPrompt = input.prompt;
      this.pendingRunCards.clear();
      const userImages = normalizePersistedUserImages(input.images);
      this.projectionMessages.push(createPersistedMessage("user", { text: input.prompt, ...(userImages.length ? { images: userImages } : {}) }));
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
        if (abort.signal.aborted) throw new DOMException("Turn aborted before start", "AbortError");
        if (Array.isArray(session.messages) && session.messages.length > 0) {
          const pruned = pruneHistoricalContextImages(session.messages, {
            statefulKvCache: this.activeLlmConfig.statefulKvCache,
            keepRecentTurns: 0,
          });
          if (pruned.replacedCount > 0) session.messages.splice(0, session.messages.length, ...pruned.messages);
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
        this.activeTaskTimeoutSec = null;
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
      if (this.pendingMediaWrites.size > 0) await Promise.all([...this.pendingMediaWrites]);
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
      this.allowedArtifactDirs.clear();
      this.pendingAskUserResolvers.clear();
      this.attemptedWriteToolSet.clear();
      this.queuedTurnRejecters.clear();
      this.activeTurnState = createActiveTurnState();
      this.activeTurnFixtures = null;
      this.activeSessionFetchFlush = null;
      this.activeAbort = null;
      this.activeTurnId = null;
      this.activeDeadlineMs = null;
      this.activeTaskTimeoutSec = null;
      this.summaryReserveState.resetForTurn();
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
