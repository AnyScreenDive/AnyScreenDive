import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Hono } from "hono";
import PQueue from "p-queue";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  LlmEndpointOverrideSchema,
  PiModelConfigSchema,
  SkydiveModelConfigSchema,
  StorageQuotaConfigSchema,
  type CapabilitiesSnapshot,
  type CoreSettings,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import { resolvePiModelConfig, resolveSkydiveModelConfig, type SettingsStore } from "../config/settings.ts";
import {
  isEndpointConfigured,
  listLlmModels,
  LlmEndpointDraftSchema,
  probeLlmHealth,
  testLlmEndpoint,
} from "../llm/probe.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import { parseJsonlTolerant } from "../pi/session-persistence.ts";
import { StorageBreakdownService } from "../services/storage-breakdown.ts";
import { loadBuiltinSkills, parseSkillFrontmatter } from "../services/skills/skill-archive.ts";
import { InstalledSkillStore } from "../services/skills/skill-store.ts";
import { isDisallowedImportDir, readJsonFile, writeJsonAtomic } from "../shared/utils.ts";
import { checkDiskSpace, listRunHistory, resolveRunEntryWithVideo } from "../skydive/report-history.ts";
import { HttpRouteError, installRouteErrorHandler, jsonValidator, parseDecodedParam } from "./route-helpers.ts";
import { serveStaticFile } from "./static.ts";

export interface CoreLogEntry {
  readonly id: number;
  readonly ts: string;
  readonly level: "info" | "success" | "warning" | "error";
  readonly category: string;
  readonly message: string;
}

export interface SystemRoutesDeps {
  readonly paths: CorePaths;
  readonly settingsStore: SettingsStore;
  readonly pluginRegistry: PluginRegistry;
  readonly getCapabilities: () => Promise<CapabilitiesSnapshot>;
  readonly getRecentLogs?: (limit: number) => CoreLogEntry[];
  readonly getActiveSessionIds?: () => string[];
  readonly getActiveRunIds?: () => ReadonlySet<string>;
  readonly onSettingsChanged?: (settings: CoreSettings) => void;
  readonly onSkillsChanged?: () => void;
}

const NullableEndpointOverrideSchema = LlmEndpointOverrideSchema.extend({
  apiKey: z.string().nullable().optional(),
  apiKeyEnv: LlmEndpointOverrideSchema.shape.apiKeyEnv.unwrap().nullable().optional(),
  headers: z.record(z.string()).nullable().optional(),
});

const NullablePiModelConfigSchema = PiModelConfigSchema.extend({
  apiKey: z.string().nullable().optional(),
  apiKeyEnv: PiModelConfigSchema.shape.apiKeyEnv.unwrap().nullable().optional(),
  headers: z.record(z.string()).nullable().optional(),
});

const NullableSkydiveModelConfigSchema = SkydiveModelConfigSchema.extend({
  apiKey: z.string().nullable().optional(),
  apiKeyEnv: SkydiveModelConfigSchema.shape.apiKeyEnv.unwrap().nullable().optional(),
  headers: z.record(z.string()).nullable().optional(),
});

const SettingsPatchSchema = z.object({
  llm: z
    .object({
      default: NullableEndpointOverrideSchema.optional(),
      pi: NullablePiModelConfigSchema.nullable().optional(),
      skydive: NullableSkydiveModelConfigSchema.nullable().optional(),
    })
    .optional(),
  usePiHarness: z.boolean().optional(),
  allowedRemotePluginHosts: z.array(z.string().min(1)).optional(),
  storage: StorageQuotaConfigSchema.partial().optional(),
});

function safeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

function mergeEndpointPreserveSecret<
  T extends { provider?: string; apiKey?: string; apiKeyEnv?: string; baseUrl?: string; headers?: Record<string, string> },
>(
  current: T | undefined,
  incoming:
    | (Omit<Partial<T>, "apiKey" | "apiKeyEnv" | "headers"> & {
        apiKey?: string | null;
        apiKeyEnv?: string | null;
        headers?: Record<string, string> | null;
      })
    | null
    | undefined,
  replaceSection = false,
  fallbackBaseUrl?: string,
): T | undefined {
  if (incoming === null) return undefined;
  if (incoming === undefined) return replaceSection ? undefined : current;
  const curOrigin = safeOrigin(current?.baseUrl ?? fallbackBaseUrl);
  const nextOrigin = safeOrigin(incoming.baseUrl);
  const providerChanged = Boolean(incoming.provider && current?.provider && incoming.provider !== current.provider);
  const originChanged =
    incoming.baseUrl !== undefined && Boolean(nextOrigin ? curOrigin !== nextOrigin : curOrigin !== null && !incoming.baseUrl.trim());
  const merged = { ...(current ?? {}), ...incoming } as T;
  if (incoming.apiKey === null) {
    delete merged.apiKey;
  } else {
    const incomingKey = typeof incoming.apiKey === "string" ? incoming.apiKey.trim() : "";
    if (incomingKey) {
      merged.apiKey = incomingKey;
    } else if (!originChanged && !providerChanged && current?.apiKey?.trim()) {
      merged.apiKey = current.apiKey;
    } else {
      delete merged.apiKey;
    }
  }
  if (incoming.apiKeyEnv === null) {
    delete merged.apiKeyEnv;
  } else if (incoming.apiKeyEnv === undefined && (originChanged || providerChanged)) {
    delete merged.apiKeyEnv;
  }
  if (incoming.headers === null) {
    delete merged.headers;
  } else if ((originChanged || providerChanged) && incoming.headers === undefined) {
    delete merged.headers;
  }
  return merged;
}

function redactEndpoint<
  T extends {
    provider?: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    apiKeyEnv?: string;
    statefulKvCache?: boolean;
    contextWindow?: number;
    maxTokens?: number;
    headers?: Record<string, string>;
    thinkingLevel?: string;
    dialect?: string;
    availableModels?: string[];
  },
>(ep: T | undefined) {
  if (!ep) return undefined;
  const hasHeaders = Boolean(ep.headers && Object.keys(ep.headers).length > 0);
  const envName = ep.apiKeyEnv?.trim();
  const hasApiKey = Boolean(ep.apiKey?.trim() || (envName && process.env[envName]?.trim()));
  const keyOptional = ep.provider === "ollama";
  return {
    ...(ep.provider !== undefined ? { provider: ep.provider } : {}),
    ...(ep.baseUrl !== undefined ? { baseUrl: ep.baseUrl } : {}),
    ...(ep.model !== undefined ? { model: ep.model } : {}),
    ...(ep.apiKeyEnv !== undefined ? { apiKeyEnv: ep.apiKeyEnv } : {}),
    ...(ep.statefulKvCache !== undefined ? { statefulKvCache: ep.statefulKvCache } : {}),
    ...(ep.contextWindow !== undefined ? { contextWindow: ep.contextWindow } : {}),
    ...(ep.maxTokens !== undefined ? { maxTokens: ep.maxTokens } : {}),
    ...(ep.thinkingLevel !== undefined ? { thinkingLevel: ep.thinkingLevel } : {}),
    ...(ep.dialect !== undefined ? { dialect: ep.dialect } : {}),
    ...(ep.availableModels?.length ? { availableModels: ep.availableModels } : {}),
    hasApiKey,
    hasHeaders,
    keyOptional,
  };
}

function redactSettingsForHttp(settings: CoreSettings) {
  const def = redactEndpoint(settings.llm.default);
  const pi = redactEndpoint(settings.llm.pi);
  const skydive = redactEndpoint(settings.llm.skydive);
  const piConfigured = isEndpointConfigured(resolvePiModelConfig(settings));
  const skydiveConfigured = isEndpointConfigured(resolveSkydiveModelConfig(settings));
  return {
    schemaVersion: settings.schemaVersion,
    llm: {
      default: def,
      ...(pi ? { pi } : {}),
      ...(skydive ? { skydive } : {}),
      hasApiKey: Boolean(def?.hasApiKey || pi?.hasApiKey),
      hasSkydiveApiKey: Boolean(skydive?.hasApiKey || def?.hasApiKey),
      keyOptional: Boolean(def?.keyOptional || pi?.keyOptional),
      piConfigured,
      skydiveConfigured,
      configured: piConfigured || skydiveConfigured,
    },
    usePiHarness: settings.usePiHarness,
    allowedRemotePluginHosts: settings.allowedRemotePluginHosts,
    storage: settings.storage,
    updatedAt: settings.updatedAt,
  };
}

function resolveRunDir(runsDir: string, runId: string): string {
  if (!runId || runId.includes("/") || runId.includes("\\") || runId.includes("..") || runId.includes("\0")) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid runId '${runId}'`);
  }
  const root = path.resolve(runsDir);
  const target = path.resolve(root, runId);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new HttpRouteError(403, CORE_ERROR_CODES.BAD_REQUEST, "Run directory escape rejected");
  }
  return target;
}

const MAX_ARTIFACTS_LISTED = 500;

async function readJsonOptional(filePath: string): Promise<unknown> {
  const raw = await readFile(filePath, "utf8").catch(() => null);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function listRunArtifacts(runDir: string): Promise<string[]> {
  const canonicalRoot = await realpath(runDir).catch(() => null);
  if (!canonicalRoot) return [];
  const out: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    if (out.length >= MAX_ARTIFACTS_LISTED) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (out.length >= MAX_ARTIFACTS_LISTED) break;
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(full, rel);
      } else if (ent.isFile()) {
        const real = await realpath(full).catch(() => null);
        if (!real) continue;
        const innerRel = path.relative(canonicalRoot, real);
        if (innerRel && !innerRel.startsWith("..") && !path.isAbsolute(innerRel)) {
          out.push(rel);
        }
      }
    }
  };
  await walk(canonicalRoot, "");
  out.sort();
  return out;
}

function extractRawArtifactPath(rawUrl: string): string | null {
  const qIdx = rawUrl.indexOf("?");
  const noQuery = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const marker = "/artifacts/";
  const idx = noQuery.indexOf(marker);
  if (idx < 0) return null;
  const tail = noQuery.slice(idx + marker.length);
  return tail || null;
}

const TestLlmRequestSchema = z.object({
  target: z.enum(["pi", "skydive", "both"]),
  pi: LlmEndpointDraftSchema.optional(),
  skydive: LlmEndpointDraftSchema.optional(),
});

const ImportDirSchema = z.object({
  dirPath: z.string().trim().min(1),
});

const ToggleSkillSchema = z.object({
  enabled: z.boolean(),
});

const StorageCleanupSchema = z.object({
  target: z.enum(["reports", "chat_media"]),
});

interface LocalSkillsState {
  importDirs: string[];
  disabledNames: string[];
}

export function registerSystemRoutes(app: Hono, deps: SystemRoutesDeps): void {
  installRouteErrorHandler(app);
  const storageService = new StorageBreakdownService({
    packagesDir: path.join(deps.paths.cacheRoot, "packages"),
    skydiveRunsDir: deps.paths.runsDir,
    chatMediaDir: deps.paths.chatMediaDir,
    piSessionsDir: deps.paths.piSessionsDir,
  });
  const skillsRoot = path.join(deps.paths.dataRoot, "skills");
  const localStateFile = path.join(skillsRoot, "local-state.json");
  const skillStore = new InstalledSkillStore({
    skillsDir: path.join(skillsRoot, "installed"),
    activeDir: path.join(skillsRoot, "active"),
    manifestFile: path.join(skillsRoot, "manifest.json"),
  });
  const localStateQueue = new PQueue({ concurrency: 1 });
  let storeLoaded = false;

  const ensureSkillStoreLoaded = async () => {
    if (storeLoaded) return;
    await skillStore.reload();
    storeLoaded = true;
  };

  const loadLocalState = async (): Promise<LocalSkillsState> => {
    const raw = await readJsonFile<Partial<LocalSkillsState>>(localStateFile);
    return {
      importDirs: Array.isArray(raw?.importDirs) ? raw.importDirs.filter((d): d is string => typeof d === "string" && d.length > 0) : [],
      disabledNames: Array.isArray(raw?.disabledNames) ? raw.disabledNames.filter((n): n is string => typeof n === "string" && n.length > 0) : [],
    };
  };

  const saveLocalState = (next: LocalSkillsState): Promise<void> =>
    writeJsonAtomic(localStateFile, next, 0o600);

  const buildSkillsPayload = async (pluginFilter?: string) => {
    await ensureSkillStoreLoaded();
    const formatPluginSkill = (pluginId: string, s: { name: string; markdown: string; sourcePath?: string }) => {
      const fm = parseSkillFrontmatter(s.markdown);
      const description = (fm.description ?? "").replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
      return {
        name: s.name,
        description,
        pluginId,
        source: "plugin" as const,
        enabled: true,
        sourcePath: s.sourcePath ?? null,
        bytes: Buffer.byteLength(s.markdown, "utf8"),
      };
    };

    const localState = await loadLocalState();
    const disabledSet = new Set(localState.disabledNames);
    const localSkills = await loadBuiltinSkills(localState.importDirs);
    const installed = [
      ...skillStore.listInstalledSkills().map((s) => ({
        name: s.name,
        description: s.description,
        version: s.version,
        source: "installed" as const,
        enabled: s.enabled,
        directoryPath: s.directoryPath,
        installedAt: s.installedAt,
      })),
      ...localSkills.map((s) => ({
        name: s.name,
        description: s.description,
        version: "local",
        source: "local" as const,
        enabled: !disabledSet.has(s.name),
        directoryPath: s.directoryPath,
        installedAt: null as string | null,
      })),
    ];

    if (pluginFilter) {
      const docs = await deps.pluginRegistry.getPluginSkills(pluginFilter);
      return {
        ok: true,
        pluginId: pluginFilter,
        skills: docs.map((s) => formatPluginSkill(pluginFilter, s)),
        installed,
        importDirs: localState.importDirs,
      };
    }

    const summaries = deps.pluginRegistry.listPluginSummaries();
    const byPlugin: Record<string, Array<ReturnType<typeof formatPluginSkill>>> = {};
    const flatPluginSkills: Array<ReturnType<typeof formatPluginSkill>> = [];
    for (const p of summaries) {
      const docs = await deps.pluginRegistry.getPluginSkills(p.pluginId);
      const formatted = docs.map((s) => formatPluginSkill(p.pluginId, s));
      byPlugin[p.pluginId] = formatted;
      flatPluginSkills.push(...formatted);
    }
    return {
      ok: true,
      skills: flatPluginSkills,
      byPlugin,
      installed,
      importDirs: localState.importDirs,
    };
  };

  app.get("/api/v1/capabilities", async (c) => {
    return c.json(await deps.getCapabilities());
  });

  app.get("/api/v1/settings", async (c) => {
    return c.json({ ok: true, settings: redactSettingsForHttp(await deps.settingsStore.load()) });
  });

  const applySettingsPatch = async (patch: z.infer<typeof SettingsPatchSchema>, isPut: boolean) => {
    const settings = await deps.settingsStore.update((current) => {
      const nextLlm = patch.llm
        ? {
            default: mergeEndpointPreserveSecret(current.llm.default, patch.llm.default, false)!,
            pi: mergeEndpointPreserveSecret(current.llm.pi, patch.llm.pi, isPut, current.llm.default.baseUrl),
            skydive: mergeEndpointPreserveSecret(
              current.llm.skydive,
              patch.llm.skydive,
              isPut,
              current.llm.default.baseUrl,
            ),
          }
        : current.llm;
      return {
        ...current,
        llm: {
          default: nextLlm.default,
          ...(nextLlm.pi ? { pi: nextLlm.pi } : {}),
          ...(nextLlm.skydive ? { skydive: nextLlm.skydive } : {}),
        },
        usePiHarness: patch.usePiHarness ?? current.usePiHarness,
        allowedRemotePluginHosts: patch.allowedRemotePluginHosts ?? current.allowedRemotePluginHosts,
        storage: patch.storage ? { ...current.storage, ...patch.storage } : current.storage,
      };
    });
    deps.onSettingsChanged?.(settings);
    return redactSettingsForHttp(settings);
  };

  app.put("/api/v1/settings", jsonValidator(SettingsPatchSchema), async (c) => {
    const settings = await applySettingsPatch(c.req.valid("json"), true);
    return c.json({ ok: true, settings });
  });

  app.patch("/api/v1/settings", jsonValidator(SettingsPatchSchema), async (c) => {
    const settings = await applySettingsPatch(c.req.valid("json"), false);
    return c.json({ ok: true, settings });
  });

  app.get("/api/v1/settings/llm-health", async (c) => {
    const settings = await deps.settingsStore.load();
    return c.json(await probeLlmHealth(settings));
  });

  app.post("/api/v1/settings/test-llm", jsonValidator(TestLlmRequestSchema), async (c) => {
    const body = c.req.valid("json");
    const settings = await deps.settingsStore.load();
    if (body.target === "pi") {
      const pi = await testLlmEndpoint("pi", body.pi, settings);
      return c.json({ ok: pi.ok, pi });
    }
    if (body.target === "skydive") {
      const skydive = await testLlmEndpoint("skydive", body.skydive, settings);
      return c.json({ ok: skydive.ok, skydive });
    }
    const [pi, skydive] = await Promise.all([
      testLlmEndpoint("pi", body.pi, settings),
      testLlmEndpoint("skydive", body.skydive, settings),
    ]);
    return c.json({ ok: pi.ok && skydive.ok, pi, skydive });
  });

  app.post("/api/v1/settings/list-models", jsonValidator(LlmEndpointDraftSchema), async (c) => {
    const settings = await deps.settingsStore.load();
    return c.json(await listLlmModels(c.req.valid("json"), settings));
  });

  app.get("/api/v1/storage", async (c) => {
    const settings = await deps.settingsStore.load();
    const [breakdown, runs, disk] = await Promise.all([
      storageService.measure(),
      listRunHistory(deps.paths.runsDir, 0),
      checkDiskSpace(deps.paths.dataRoot, settings.storage.minFreeBytes),
    ]);
    const reportsBytes = runs.reduce((sum, r) => sum + r.sizeBytes, 0);
    return c.json({
      ok: true,
      reportsBytes,
      reportsCount: runs.length,
      chatMediaBytes: breakdown.chatMediaBytes,
      freeDiskBytes: disk.freeBytes,
      maxRuns: settings.storage.maxRuns,
      maxBytes: settings.storage.maxBytes,
      minFreeBytes: settings.storage.minFreeBytes,
      maxReportsBytes: settings.storage.maxBytes,
    });
  });

  app.post("/api/v1/storage/cleanup", jsonValidator(StorageCleanupSchema), async (c) => {
    const { target } = c.req.valid("json");
    if (target === "chat_media") {
      const res = await storageService.pruneOrphanedChatMedia(deps.getActiveSessionIds?.() ?? []);
      return c.json({ ok: true, target, reclaimedBytes: res.freedBytes, removedSessions: res.removedSessions });
    }
    const activeRunIds = deps.getActiveRunIds?.() ?? new Set<string>();
    const runs = await listRunHistory(deps.paths.runsDir, 0);
    let reclaimedBytes = 0;
    let removedRuns = 0;
    for (const run of runs) {
      if (activeRunIds.has(run.runId)) continue;
      await rm(run.runDir, { recursive: true, force: true });
      reclaimedBytes += run.sizeBytes;
      removedRuns += 1;
    }
    return c.json({ ok: true, target, reclaimedBytes, removedRuns });
  });

  app.get("/api/v1/logs", (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(500, parsedLimit) : 100;
    const logs = deps.getRecentLogs?.(limit) ?? [];
    return c.json({ ok: true, logs });
  });

  const omitPublicRunCardPaths = (raw: unknown): unknown => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const {
      runDirectoryPath: _runDirectoryPath,
      retryRunDirectoryPath: _retryRunDirectoryPath,
      ...publicCard
    } = raw as Record<string, unknown>;
    return publicCard;
  };

  app.get("/api/v1/reports", async (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 200;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(500, parsedLimit) : 200;
    const reports = await listRunHistory(deps.paths.runsDir, limit, { activeRunIds: deps.getActiveRunIds?.() });
    return c.json({
      ok: true,
      reports: reports.map(({ runDir: _runDir, ...publicEntry }) => publicEntry),
    });
  });

  app.get("/api/v1/reports/:runId", async (c) => {
    const runId = parseDecodedParam(c, "runId");
    const runDir = resolveRunDir(deps.paths.runsDir, runId);
    const [summary, runCard, eventsRaw, digest, artifacts, resolvedWithVideo] = await Promise.all([
      readJsonOptional(path.join(runDir, "summary.json")),
      readJsonOptional(path.join(runDir, "run-card.json")),
      readFile(path.join(runDir, "events.jsonl"), "utf8").catch(() => null),
      readFile(path.join(runDir, "digest.txt"), "utf8").catch(() => null),
      listRunArtifacts(runDir),
      resolveRunEntryWithVideo(runDir, runId, { activeRunIds: deps.getActiveRunIds?.() }),
    ]);
    if (summary === null && runCard === null && eventsRaw === null && digest === null && artifacts.length === 0) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Report '${runId}' not found`);
    }
    const rawOffset = c.req.query("offset");
    const rawLimit = c.req.query("limit");
    const offset = rawOffset ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;
    const limit = rawLimit ? Math.max(1, Math.min(2000, Number.parseInt(rawLimit, 10) || 500)) : 500;
    const allEvents = eventsRaw ? parseJsonlTolerant(eventsRaw).entries : [];
    const events = allEvents.slice(offset, offset + limit);
    const resolved = resolvedWithVideo
      ? (() => {
          const { runDir: _runDir, ...publicEntry } = resolvedWithVideo.entry;
          return publicEntry;
        })()
      : null;
    const videoRelPath = resolvedWithVideo?.videoRelPath ?? null;
    const hasVideo = videoRelPath !== null;
    const videoUrl = hasVideo
      ? `/api/v1/reports/${encodeURIComponent(runId)}/artifacts/${videoRelPath.split("/").map(encodeURIComponent).join("/")}`
      : null;
    return c.json({
      ok: true,
      runId,
      summary,
      runCard: omitPublicRunCardPaths(runCard),
      resolved,
      events,
      eventsTotal: allEvents.length,
      eventsOffset: offset,
      eventsLimit: limit,
      digest,
      artifacts,
      hasVideo,
      videoUrl,
    });
  });

  app.all("/api/v1/reports/:runId/artifacts/*", async (c) => {
    const runId = parseDecodedParam(c, "runId");
    const runDir = resolveRunDir(deps.paths.runsDir, runId);
    const relPath = extractRawArtifactPath(c.req.raw.url);
    if (!relPath || relPath.endsWith("/")) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Missing artifact path");
    }
    return serveStaticFile(c.req.raw, runDir, relPath, {
      immutable: false,
      securityMode: "report",
      reportDepth: 1,
    });
  });

  app.delete("/api/v1/reports/:runId", async (c) => {
    const runId = parseDecodedParam(c, "runId");
    if (deps.getActiveRunIds?.().has(runId)) {
      throw new HttpRouteError(409, CORE_ERROR_CODES.DEVICE_BUSY, `Report '${runId}' belongs to an active run`);
    }
    const runDir = resolveRunDir(deps.paths.runsDir, runId);
    await rm(runDir, { recursive: true, force: true });
    return c.json({ ok: true, runId });
  });

  app.get("/api/v1/skills", async (c) => {
    const pluginFilter = c.req.query("pluginId")?.trim() || undefined;
    return c.json(await buildSkillsPayload(pluginFilter));
  });

  app.post("/api/v1/skills/import-dir", jsonValidator(ImportDirSchema), async (c) => {
    const { dirPath } = c.req.valid("json");
    const info = await stat(dirPath).catch(() => null);
    if (!info || !info.isDirectory()) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Directory does not exist: ${dirPath}`);
    }
    const canonical = await realpath(dirPath);
    if (isDisallowedImportDir(canonical)) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Refusing system or root skill import directory: ${canonical}`);
    }
    if (process.platform !== "win32" && (info.mode & 0o002) !== 0) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Refusing world-writable skill import directory: ${canonical}`);
    }
    await localStateQueue.add(async () => {
      const state = await loadLocalState();
      if (!state.importDirs.includes(canonical)) {
        state.importDirs.push(canonical);
        await saveLocalState(state);
      }
    });
    deps.onSkillsChanged?.();
    return c.json(await buildSkillsPayload());
  });

  app.delete("/api/v1/skills/import-dir", async (c) => {
    let rawDir = c.req.query("dirPath")?.trim() ?? "";
    if (!rawDir) {
      const body = await c.req.json().catch(() => null) as { dirPath?: unknown } | null;
      if (typeof body?.dirPath === "string") rawDir = body.dirPath.trim();
    }
    if (!rawDir) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Missing dirPath");
    }
    const canonical = await realpath(rawDir).catch(() => path.resolve(rawDir));
    await localStateQueue.add(async () => {
      const state = await loadLocalState();
      state.importDirs = state.importDirs.filter((d) => d !== rawDir && d !== canonical);
      await saveLocalState(state);
    });
    deps.onSkillsChanged?.();
    return c.json(await buildSkillsPayload());
  });

  app.patch("/api/v1/skills/:name", jsonValidator(ToggleSkillSchema), async (c) => {
    await ensureSkillStoreLoaded().catch(() => {
      throw new HttpRouteError(500, CORE_ERROR_CODES.INTERNAL_ERROR, "Failed to load installed skill store");
    });
    const name = parseDecodedParam(c, "name");
    const { enabled } = c.req.valid("json");
    if (skillStore.isInstalled(name)) {
      await skillStore.setEnabled(name, enabled);
      deps.onSkillsChanged?.();
      return c.json({ ok: true, name, enabled, source: "installed" });
    }
    const updated = await localStateQueue.add(async () => {
      const state = await loadLocalState();
      const local = await loadBuiltinSkills(state.importDirs);
      if (!local.some((s) => s.name === name)) return false;
      const set = new Set(state.disabledNames);
      if (enabled) set.delete(name);
      else set.add(name);
      state.disabledNames = [...set].sort();
      await saveLocalState(state);
      return true;
    });
    if (!updated) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `External skill '${name}' not found`);
    }
    deps.onSkillsChanged?.();
    return c.json({ ok: true, name, enabled, source: "local" });
  });

  app.delete("/api/v1/skills/:name", async (c) => {
    await ensureSkillStoreLoaded().catch(() => {
      throw new HttpRouteError(500, CORE_ERROR_CODES.INTERNAL_ERROR, "Failed to load installed skill store");
    });
    const name = parseDecodedParam(c, "name");
    if (skillStore.isInstalled(name)) {
      await skillStore.uninstall(name);
      deps.onSkillsChanged?.();
      return c.json({ ok: true, name, removed: true });
    }
    const summaries = deps.pluginRegistry.listPluginSummaries();
    for (const p of summaries) {
      const docs = await deps.pluginRegistry.getPluginSkills(p.pluginId);
      if (docs.some((s) => s.name === name)) {
        throw new HttpRouteError(
          405,
          CORE_ERROR_CODES.NOT_DELETABLE,
          `Built-in plugin skill '${name}' cannot be deleted`,
        );
      }
    }
    throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Installed skill '${name}' not found`);
  });
}
