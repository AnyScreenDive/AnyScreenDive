/**
 * Lazy Pi runtime initialization and JSONL hydration helpers extracted from `SessionController`.
 * ZERO `process.env` reads/mutations, ZERO `globalThis.fetch` patching.
 */

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LlmEndpointConfig, RunCard } from "@anyscreendive/protocol";
import { resolveLlmEndpoint } from "../llm/registry.ts";
import { applyPiStreamRequestBounds, createSessionFetch } from "../llm/stream-fetch.ts";
import { fileExists } from "../shared/utils.ts";
import { createPiSummaryReserveRuntime, type PiSummaryReserveRuntime } from "./summary-reserve-latch.ts";
import {
  createBridgedOspPluginTools,
  createHostTools,
  wrapWithPiDefineTool,
  type HostToolDefinition,
  type HostToolsContext,
  type SessionDeviceTarget,
} from "./host-tools.ts";
import { toBridgedOspToolName } from "./host-tools-bridge.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { createSafeReadTool } from "./safe-read-tool.ts";
import type { AgUiSurface } from "./pure-agui.ts";
import type { AskUserRequest, AskUserRuntimeState } from "./pure-ask-user.ts";
import { defaultContextWindowForModel, pruneInTurnScreenshots, type ContextMessageLike } from "./pure-context-images.ts";
import { createToolResultTrimHandler } from "./pure-output-trim.ts";
import type { SessionControllerOptions, SessionDeviceBinding } from "./session-controller-options.ts";
import { buildIsolatedBashSpawnEnv, isPathInsideDir } from "./session-persistence.ts";
import { resolveSessionSkills } from "./session-skills.ts";

export const DEFAULT_ALLOWED_DEVICE_ENV_KEYS = Object.freeze([
  "ANYSCREENDIVE_PLUGIN_ID",
  "ANYSCREENDIVE_DEVICE_ID",
  "ANYSCREENDIVE_PLATFORM",
  "NO_PROXY",
  "no_proxy",
]);

export interface PiAgentSessionLike {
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
export function loadLazyPiRuntime(): Promise<PiRuntime> {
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

export function computeLlmSignature(
  llmCfg: LlmEndpointConfig & { readonly availableModels?: readonly string[] },
  locale: string | undefined,
  thinkingLevel: string,
): string {
  return JSON.stringify([
    llmCfg.provider, llmCfg.baseUrl, llmCfg.model, llmCfg.apiKeyEnv ?? "", llmCfg.apiKey ?? "",
    Boolean(llmCfg.statefulKvCache), llmCfg.contextWindow ?? 0, llmCfg.maxTokens ?? 0,
    llmCfg.headers ?? null, llmCfg.availableModels ?? null, locale ?? "", thinkingLevel,
  ]);
}

export function normalizePersistedUserImages(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((img): img is Record<string, unknown> => typeof img === "object" && img !== null)
    .map((img, i) => ({
      id: typeof img.id === "string" ? img.id : `img-${Date.now()}-${i}`,
      name: typeof img.name === "string" ? img.name : `image-${i + 1}`,
      mimeType: typeof img.mimeType === "string" ? img.mimeType : "image/jpeg",
      ...(typeof img.relativePath === "string" ? { relativePath: img.relativePath } : {}),
      ...(typeof img.url === "string" && !img.url.startsWith("data:") ? { url: img.url } : {}),
      ...(typeof img.byteSize === "number" ? { byteSize: img.byteSize } : {}),
    }))
    .filter((img) => Boolean(img.relativePath || img.url));
}

/** Finds an existing `.jsonl` session file when `.ui.json` projection is absent. */
export async function hydrateSessionJsonlPath(sessionDir: string, sessionId: string): Promise<string | null> {
  const refFile = path.join(sessionDir, `${sessionId}.jsonl.ref`);
  const refTarget = (await readFile(refFile, "utf8").catch(() => "")).trim();
  if (refTarget && isPathInsideDir(refTarget, sessionDir) && (await fileExists(refTarget))) {
    return refTarget;
  }
  const names = await readdir(sessionDir).catch(() => [] as string[]);
  let newest: { file: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(sessionDir, name);
    if (!isPathInsideDir(file, sessionDir)) continue;
    let matches = name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);
    if (!matches) {
      const firstLine = ((await readFile(file, "utf8").catch(() => "")).split("\n", 1)[0] ?? "").trim();
      if (firstLine) {
        try {
          const hdr = JSON.parse(firstLine) as { sessionId?: unknown };
          matches = hdr.sessionId === sessionId;
        } catch {}
      }
    }
    if (!matches) continue;
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && (!newest || info.mtimeMs >= newest.mtimeMs)) newest = { file, mtimeMs: info.mtimeMs };
  }
  return newest?.file ?? null;
}

export interface BuildPiSessionDeps {
  readonly opts: SessionControllerOptions;
  readonly runtime: PiRuntime;
  readonly stack: AsyncDisposableStack;
  readonly llmCfg: LlmEndpointConfig & { readonly availableModels?: readonly string[] };
  readonly activeThinkingLevel: string;
  readonly activeLocale: string | undefined;
  readonly initialBinding: SessionDeviceBinding;
  readonly jsonlPath: string | null;
  readonly askUserState: AskUserRuntimeState;
  readonly summaryReserveState?: PiSummaryReserveRuntime;
  readonly getCurrentBinding: () => SessionDeviceBinding;
  readonly getActiveTurnFixtures: () => Record<string, unknown> | null;
  readonly getLastUserPrompt: () => string;
  readonly getActiveDeadlineMs: () => number | null;
  readonly getActiveTaskTimeoutSec: () => number | null;
  readonly getLastPriorRunId: () => string | undefined;
  readonly hasActiveRunCard: () => boolean;
  readonly rebindDevice: (target: SessionDeviceTarget) => Promise<void>;
  readonly promptAskUser: (request: AskUserRequest, signal?: AbortSignal) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  readonly emitNeedsInput: (payload: Record<string, unknown>) => void;
  readonly emitSurface: (surface: AgUiSurface, mode: "upsert" | "remove") => void;
  readonly onRunCard: (toolCallId: string, runCard: RunCard) => void;
  readonly onWriteActionLatched: (toolName?: string) => void;
  readonly onToolResultGuard: (ev: Parameters<ReturnType<typeof createToolResultTrimHandler>>[0]) =>
    | { content: Array<{ type?: string; text?: string; [k: string]: unknown }> }
    | undefined;
  readonly onSessionEvent: (event: Record<string, unknown>) => void;
  readonly getStatefulKvCache: () => boolean;
  readonly getAllowedArtifactDirs?: () => Iterable<string>;
  readonly onArtifactDir?: (dirPath: string | null | undefined) => void;
  readonly persistImage?: HostToolsContext["persistImage"];
}

export interface BuiltPiSession {
  readonly session: PiAgentSessionLike;
  readonly jsonlPath: string | null;
  readonly inlineSkillDir: string | null;
  readonly fetchFlush: (() => Promise<void> | void) | null;
}

/** Creates and wires a Pi agent session with explicit `hostEnv` fetch dispatchers, tools, skills, and guards. */
export async function createInitializedPiSession(deps: BuildPiSessionDeps): Promise<BuiltPiSession> {
  const { opts, runtime, stack, llmCfg, initialBinding } = deps;
  const fetchHandle = createSessionFetch({ env: opts.hostEnv });
  stack.defer(() => fetchHandle.dispose());
  let effectiveFetch: typeof fetch = fetchHandle.fetch;
  let fetchFlush: (() => Promise<void> | void) | null = null;
  if (opts.piExtension?.wrapSessionFetch) {
    const wrappedFetch = await opts.piExtension.wrapSessionFetch(fetchHandle.fetch, {
      sessionId: opts.sessionId,
      sessionDir: opts.sessionDir,
      pluginId: initialBinding.pluginId,
      deviceId: initialBinding.deviceId,
      platform: initialBinding.platform,
    });
    effectiveFetch = wrappedFetch.fetch;
    fetchFlush = wrappedFetch.flush ?? null;
    if (wrappedFetch.dispose) {
      stack.defer(async () => {
        try {
          await wrappedFetch.dispose?.();
        } catch {}
      });
    }
  }

  const resolvedLlm = resolveLlmEndpoint(llmCfg, opts.hostEnv ?? {});
  const devices = await initialBinding.port.listDevices().catch(() => []);
  const matchedDevice = devices.find((d) => d.id === initialBinding.deviceId);
  const deviceCaps = initialBinding.deviceCapabilities ?? matchedDevice?.capabilities;
  const { skillNames, loadedSkills, inlineSkillDir } = await resolveSessionSkills({
    runtime,
    sessionDir: opts.sessionDir,
    dataRoot: opts.cwd,
    sessionId: opts.sessionId,
    pluginId: initialBinding.pluginId,
    platform: initialBinding.platform,
    bundle: (await opts.getPluginSkills?.(initialBinding.pluginId)) ?? null,
    allowedDeviceSkills: matchedDevice?.skills,
    filterSessionSkill: opts.piExtension?.filterSessionSkill?.bind(opts.piExtension),
  });
  const toolkits = await initialBinding.port.listTools(initialBinding.deviceId).catch(() => []);
  const summaryReserve = deps.summaryReserveState ?? createPiSummaryReserveRuntime();
  const readOnlyOspToolNames = new Set<string>();
  for (const toolkit of toolkits) {
    for (const spec of toolkit.tools) {
      if (spec.readOnly === true && spec.writeAction !== true) {
        readOnlyOspToolNames.add(toBridgedOspToolName(toolkit.toolkitId, spec.name));
      }
    }
  }

  const hostToolsMode = opts.hostToolsMode ?? "full";
  const hostToolsCtx: HostToolsContext = {
    sessionId: opts.sessionId,
    get pluginId() { return deps.getCurrentBinding().pluginId; },
    get deviceId() { return deps.getCurrentBinding().deviceId; },
    get platform() { return deps.getCurrentBinding().platform; },
    get port() { return deps.getCurrentBinding().port; },
    hostToolsMode,
    toolkits,
    appCatalog: opts.appCatalog,
    ...(opts.rebindDevice ? { rebindDevice: deps.rebindDevice } : {}),
    toolDispatcher: opts.toolDispatcher,
    askUserState: deps.askUserState,
    runSkydive: async (input, signal, onProgress, onCardUpdate) => {
      const result = await opts.runSkydive(input, signal, onProgress, deps.getCurrentBinding(), (card) => {
        deps.onArtifactDir?.(card.runDirectoryPath);
        onCardUpdate?.(card);
      });
      deps.onArtifactDir?.(result.runDirectoryPath);
      if (result.retry?.retryRunDirectoryPath) deps.onArtifactDir?.(result.retry.retryRunDirectoryPath);
      return result;
    },
    getDefaultSkydiveConfig: () => ({ ...opts.getDefaultSkydiveConfig(), ...(deps.getActiveTurnFixtures() ?? {}) }),
    getGeneration: () => deps.getCurrentBinding().getGeneration?.(),
    getOriginalUserPrompt: deps.getLastUserPrompt,
    getTaskDeadlineMs: deps.getActiveDeadlineMs,
    getTaskTimeoutSec: deps.getActiveTaskTimeoutSec,
    ...(deps.persistImage ? { persistImage: deps.persistImage } : {}),
    diagnoseDevice: opts.diagnoseDevice && ((input, signal) => opts.diagnoseDevice!(deps.getCurrentBinding(), input, signal)),
    recordRunReview: opts.recordRunReview && ((input, signal) =>
      opts.recordRunReview!({ ...input, runId: input.runId ?? deps.getLastPriorRunId() }, signal)),
    promptAskUser: deps.promptAskUser,
    emitNeedsInput: (payload) => deps.emitNeedsInput(payload as unknown as Record<string, unknown>),
    emitSurface: deps.emitSurface,
    onRunCard: deps.onRunCard,
    hasActiveRunCard: deps.hasActiveRunCard,
    onWriteActionLatched: deps.onWriteActionLatched,
    onSkydiveBudgetRefused: () => summaryReserve.onSkydiveBudgetRefused(),
    onSkydiveCompleted: ({ remainingSec, taskTimeoutSec }) =>
      summaryReserve.onSkydiveCompleted(remainingSec, taskTimeoutSec),
  };

  const hostTools = createHostTools(hostToolsCtx, runtime, opts.piExtension);
  const pluginTools = createBridgedOspPluginTools(toolkits, hostToolsCtx)
    .filter((tool) => opts.piExtension?.filterPluginTools?.(hostToolsCtx, tool.name) !== false)
    .map((tool) =>
      wrapWithPiDefineTool(runtime, {
        ...tool,
        execute: (...args) => {
          if (deps.getCurrentBinding() !== initialBinding) throw new Error("Device-scoped tools refresh on the next turn");
          return tool.execute(...args);
        },
      }),
    );
  const extraTools = opts.piExtension?.registerHostTools
    ? (await opts.piExtension.registerHostTools(hostToolsCtx)).map((t) => wrapWithPiDefineTool(runtime, t))
    : [];
  const allCustomTools: HostToolDefinition[] = [...hostTools, ...pluginTools, ...extraTools];

  const allowedEnvKeys = opts.allowedDeviceEnvKeys ?? DEFAULT_ALLOWED_DEVICE_ENV_KEYS;
  const extBashEnv = opts.piExtension?.resolveBashEnv
    ? await opts.piExtension.resolveBashEnv({
        sessionId: opts.sessionId,
        pluginId: initialBinding.pluginId,
        deviceId: initialBinding.deviceId,
        platform: initialBinding.platform,
      })
    : null;
  const isolatedEnv = () => {
    const binding = deps.getCurrentBinding();
    return buildIsolatedBashSpawnEnv(
      opts.hostEnv ?? {},
      {
        ANYSCREENDIVE_PLUGIN_ID: binding.pluginId,
        ANYSCREENDIVE_DEVICE_ID: binding.deviceId,
        ANYSCREENDIVE_PLATFORM: binding.platform,
        ...(binding.deviceEnv ?? {}),
      },
      allowedEnvKeys,
      extBashEnv,
    );
  };

  let bashTool: ReturnType<PiRuntime["createBashToolDefinition"]> | null = null;
  let safeReadTool: ReturnType<PiRuntime["createReadToolDefinition"]> | null = null;
  if (hostToolsMode === "full") {
    const bashCwd = opts.bashCwd ?? path.join(opts.cwd, "scratch");
    await mkdir(bashCwd, { recursive: true, mode: 0o700 });
    bashTool = runtime.createBashToolDefinition(bashCwd, {
      spawnHook: (spawnCtx) => ({ ...spawnCtx, env: isolatedEnv() }),
    });
  } else if (hostToolsMode === "artifacts-only") {
    const allowedSkillFiles = loadedSkills
      .map((skill) => skill.filePath)
      .filter((filePath): filePath is string => typeof filePath === "string" && filePath.length > 0 && path.basename(filePath) === "SKILL.md");
    safeReadTool = createSafeReadTool(runtime, {
      cwd: opts.cwd,
      allowedFiles: allowedSkillFiles,
      allowedDirs: () => deps.getAllowedArtifactDirs?.() ?? [],
    });
  }

  const trimHandler = createToolResultTrimHandler({ customPolicy: opts.piExtension?.outputTrimPolicy });
  const toolNames =
    hostToolsMode === "artifacts-only" && safeReadTool
      ? [safeReadTool.name, ...allCustomTools.map((t) => t.name)]
      : allCustomTools.map((t) => t.name);
  const deviceName = initialBinding.deviceName ?? matchedDevice?.name;
  const appendix = opts.piExtension?.buildSystemPromptAppendix
    ? await opts.piExtension.buildSystemPromptAppendix({
        sessionId: opts.sessionId,
        pluginId: initialBinding.pluginId,
        deviceId: initialBinding.deviceId,
        platform: initialBinding.platform,
        deviceName,
        locale: deps.activeLocale,
        toolNames,
        skillNames,
      })
    : undefined;
  const systemPrompt = buildSystemPrompt({
    pluginId: initialBinding.pluginId,
    deviceId: initialBinding.deviceId,
    platform: initialBinding.platform,
    deviceName,
    nativeWidth: deviceCaps?.nativeWidth,
    nativeHeight: deviceCaps?.nativeHeight,
    logicalWidth: deviceCaps?.logicalWidth,
    logicalHeight: deviceCaps?.logicalHeight,
    scaleFactor: deviceCaps?.scaleFactor,
    inputCapabilities: deviceCaps?.inputs,
    toolNames,
    skillNames,
    locale: deps.activeLocale,
    hostToolsMode,
    appendix,
  });

  const modelRuntime = await runtime.ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  stack.defer(() => modelRuntime.dispose());
  const piApi =
    resolvedLlm.provider === "anthropic"
      ? "anthropic-messages"
      : resolvedLlm.provider === "openai-responses"
        ? "openai-responses"
        : "openai-completions";
  const registeredIds = [
    ...new Set([resolvedLlm.model, ...(llmCfg.availableModels ?? [])].map((m) => m.trim()).filter(Boolean)),
  ];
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
      reasoning: deps.activeThinkingLevel !== "off",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: llmCfg.contextWindow ?? defaultContextWindowForModel(id),
      maxTokens: llmCfg.maxTokens ?? 8192,
    })),
  });
  const resolvedModel = modelRuntime.getModel(resolvedLlm.provider, resolvedLlm.model);

  const readOnlyHostTools = new Set(["record_run_review", "read", "device_screenshot", "device_diagnose"]);
  const hostHooksExt = {
    id: "anyscreendive-session-hooks",
    name: "anyscreendive-session-hooks",
    factory: (pi: { on?: (event: string, fn: (...args: unknown[]) => unknown) => void }) => {
      pi.on?.("before_agent_start", (ev: unknown) => {
        const rec = ev && typeof ev === "object" ? (ev as { messageType?: unknown }) : null;
        if (rec?.messageType === "user") summaryReserve.resetForTurn();
      });
      pi.on?.("tool_call", (ev: unknown) => {
        const askBlock = deps.askUserState.onBeforeToolCall();
        if (askBlock) return askBlock;
        const rec = ev && typeof ev === "object" ? (ev as { toolName?: unknown }) : null;
        const toolName = typeof rec?.toolName === "string" ? rec.toolName : "";
        const isReadOnlyProbe = readOnlyHostTools.has(toolName) || readOnlyOspToolNames.has(toolName);
        return summaryReserve.onBeforeToolCall({
          toolName,
          isReadOnlyProbe,
          deadlineMs: deps.getActiveDeadlineMs(),
          taskTimeoutSec: deps.getActiveTaskTimeoutSec(),
        });
      });
      pi.on?.("tool_result", (ev: unknown) => {
        const rec = ev as Parameters<typeof trimHandler>[0];
        const guarded = deps.onToolResultGuard(rec);
        return trimHandler(guarded ? { ...rec, ...guarded } : rec) ?? guarded;
      });
    },
  };

  const agentsFiles = opts.piExtension?.loadAgentsFiles
    ? await opts.piExtension.loadAgentsFiles({
        sessionId: opts.sessionId,
        pluginId: initialBinding.pluginId,
        deviceId: initialBinding.deviceId,
        platform: initialBinding.platform,
      })
    : null;
  const agentDir = path.join(opts.sessionDir, "_agent");
  await mkdir(agentDir, { recursive: true });
  const resourceLoader = new runtime.DefaultResourceLoader({
    cwd: opts.cwd,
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
    Boolean(deps.jsonlPath) && isPathInsideDir(deps.jsonlPath!, opts.sessionDir) && (await fileExists(deps.jsonlPath!));
  const sessionManager = canReopen
    ? runtime.SessionManager.open(deps.jsonlPath!, opts.sessionDir, opts.cwd)
    : runtime.SessionManager.create(opts.cwd, opts.sessionDir);
  let activeJsonl = deps.jsonlPath;
  const createdJsonl = sessionManager.getSessionFile?.() ?? null;
  if (createdJsonl && isPathInsideDir(createdJsonl, opts.sessionDir)) {
    activeJsonl = createdJsonl;
    await writeFile(path.join(opts.sessionDir, `${opts.sessionId}.jsonl.ref`), createdJsonl, {
      encoding: "utf8",
      mode: 0o600,
    }).catch(() => {});
  }

  const settingsManager = runtime.SettingsManager.inMemory({
    defaultThinkingLevel: deps.activeThinkingLevel,
  } as unknown as Parameters<PiRuntime["SettingsManager"]["inMemory"]>[0]);

  const sessionCustomTools =
    hostToolsMode === "full"
      ? [bashTool!, ...allCustomTools]
      : hostToolsMode === "artifacts-only"
        ? [safeReadTool!, ...allCustomTools]
        : [...allCustomTools];

  const created = await runtime.createAgentSession({
    cwd: opts.cwd,
    agentDir,
    sessionManager,
    settingsManager,
    resourceLoader,
    ...(hostToolsMode !== "full" ? { noTools: "builtin" as const } : {}),
    customTools: sessionCustomTools as unknown as Parameters<PiRuntime["createAgentSession"]>[0] extends {
      customTools?: infer T;
    }
      ? T
      : never,
    modelRuntime,
    model: resolvedModel,
    thinkingLevel: deps.activeThinkingLevel as Parameters<PiRuntime["createAgentSession"]>[0] extends {
      thinkingLevel?: infer T;
    }
      ? T
      : never,
  });

  const agent = created.session.agent;
  if (opts.rebindDevice && extraTools.length) agent.toolExecution = "sequential";
  const origStream = agent.streamFunction;
  if (typeof origStream === "function") {
    const wrapped: typeof origStream = (model, context, options) => {
      let nextContext = context;
      if (
        !deps.getStatefulKvCache() &&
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
      return origStream(model, nextContext, applyPiStreamRequestBounds(options, effectiveFetch, deps.getActiveDeadlineMs()));
    };
    runtime.markRuntimeStreamFunction(wrapped, modelRuntime);
    agent.streamFunction = wrapped;
  }

  stack.defer(() => created.session.dispose?.());
  if (created.session.subscribe) {
    const unsub = created.session.subscribe((event) => {
      deps.onSessionEvent(event as unknown as Record<string, unknown>);
    });
    stack.defer(() => unsub());
  }

  return {
    session: created.session as unknown as PiAgentSessionLike,
    jsonlPath: activeJsonl,
    inlineSkillDir: inlineSkillDir ?? null,
    fetchFlush,
  };
}
