import PQueue from "p-queue";
import {
  CoreSettingsSchema,
  LlmConfigSchema,
  StorageQuotaConfigSchema,
  toIsoTimestampUtc,
  type CoreSettings,
  type LlmConfig,
  type LlmEndpointConfig,
  type PiThinkingLevel,
  type SkydiveDialect,
} from "@anyscreendive/protocol";
import { fileExists, readJsonFile, writeJsonAtomic } from "../shared/utils.ts";

/** Persists CoreSettings while retaining unknown top-level extension fields. */
const PersistedCoreSettingsSchema = CoreSettingsSchema.passthrough();
export type PersistedCoreSettings = CoreSettings & Record<string, unknown>;

const CORE_SETTINGS_KNOWN_KEYS = new Set([
  "schemaVersion",
  "llm",
  "usePiHarness",
  "allowedRemotePluginHosts",
  "storage",
  "updatedAt",
]);

function extractUnknownFields(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!CORE_SETTINGS_KNOWN_KEYS.has(k)) extra[k] = v;
  }
  return extra;
}

export function createDefaultCoreSettings(): PersistedCoreSettings {
  return PersistedCoreSettingsSchema.parse({
    schemaVersion: 1,
    llm: {
      default: {
        provider: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        model: "",
        statefulKvCache: false,
      },
    },
    usePiHarness: true,
    allowedRemotePluginHosts: [],
    storage: {
      maxRuns: 200,
      maxBytes: 5 * 1024 * 1024 * 1024,
      minFreeBytes: 1024 * 1024 * 1024,
    },
    updatedAt: toIsoTimestampUtc(),
  });
}

export interface CoreSettingsPatch {
  llm?: Partial<LlmConfig> & { default?: Partial<LlmEndpointConfig> };
  usePiHarness?: boolean;
  allowedRemotePluginHosts?: string[];
  storage?: Partial<CoreSettings["storage"]>;
  [key: string]: unknown;
}

export type SettingsChangeListener = (settings: PersistedCoreSettings) => void;

function mergeDefined<T extends object>(base: T, override: Partial<T>): T {
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function safeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

function mergeEndpointOverride(
  base: LlmEndpointConfig,
  override: Partial<LlmEndpointConfig>,
): LlmEndpointConfig {
  const merged = mergeDefined(base, override);
  const providerChanged = override.provider !== undefined && override.provider !== base.provider;
  const baseOrigin = safeOrigin(base.baseUrl);
  const nextOrigin = safeOrigin(override.baseUrl);
  const originChanged = Boolean(baseOrigin && nextOrigin && baseOrigin !== nextOrigin);
  const explicitEnvOverride =
    override.apiKeyEnv !== undefined && override.apiKeyEnv !== base.apiKeyEnv;

  if (providerChanged || originChanged || explicitEnvOverride) {
    if (override.apiKey === undefined) delete merged.apiKey;
    if (!explicitEnvOverride && override.apiKeyEnv === undefined) delete merged.apiKeyEnv;
    if (override.headers === undefined) delete merged.headers;
  } else if (base.headers || override.headers) {
    merged.headers = { ...(base.headers ?? {}), ...(override.headers ?? {}) };
  }
  return merged;
}

export function resolvePiModelConfig(
  settings: CoreSettings,
): LlmEndpointConfig & { thinkingLevel: PiThinkingLevel; availableModels?: string[] } {
  const base = settings.llm.default;
  const override = settings.llm.pi;
  if (!override) {
    return { ...base, thinkingLevel: "high" };
  }
  return {
    ...mergeEndpointOverride(base, override),
    statefulKvCache: override.statefulKvCache ?? base.statefulKvCache,
    thinkingLevel: override.thinkingLevel ?? "high",
    ...(override.availableModels?.length ? { availableModels: override.availableModels } : {}),
  };
}

export function resolveSkydiveModelConfig(
  settings: CoreSettings,
): LlmEndpointConfig & { dialect: SkydiveDialect } {
  const base = settings.llm.default;
  const override = settings.llm.skydive;
  if (!override) {
    return { ...base, dialect: "deepseek" };
  }
  return {
    ...mergeEndpointOverride(base, override),
    statefulKvCache: override.statefulKvCache ?? base.statefulKvCache,
    dialect: override.dialect ?? "deepseek",
  };
}

export class SettingsStore {
  readonly filePath: string;
  private readonly writeQueue = new PQueue({ concurrency: 1 });
  private readonly listeners = new Set<SettingsChangeListener>();
  private cached: PersistedCoreSettings | null = null;
  private extraFields: Record<string, unknown> = {};

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  exists(): Promise<boolean> {
    return fileExists(this.filePath);
  }

  onChange(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(settings: PersistedCoreSettings): void {
    for (const listener of this.listeners) {
      try {
        listener(settings);
      } catch {
        // Isolate subscriber failures from settings persistence.
      }
    }
  }

  async load(): Promise<PersistedCoreSettings> {
    if (this.cached) return this.cached;
    const raw = await readJsonFile(this.filePath);
    const parsed = raw ? PersistedCoreSettingsSchema.safeParse(raw) : null;
    if (parsed?.success) {
      this.extraFields = extractUnknownFields(parsed.data);
      this.cached = parsed.data;
    } else {
      this.extraFields = {};
      this.cached = createDefaultCoreSettings();
    }
    return this.cached;
  }

  private async persistLocked(next: PersistedCoreSettings): Promise<PersistedCoreSettings> {
    const mergedExtras = { ...this.extraFields, ...extractUnknownFields(next) };
    const normalized = PersistedCoreSettingsSchema.parse({
      ...mergedExtras,
      ...next,
      schemaVersion: 1,
      updatedAt: toIsoTimestampUtc(),
    });
    await writeJsonAtomic(this.filePath, normalized, 0o600);
    this.extraFields = extractUnknownFields(normalized);
    this.cached = normalized;
    this.emitChange(normalized);
    return normalized;
  }

  async save(next: PersistedCoreSettings): Promise<PersistedCoreSettings> {
    return this.writeQueue.add(() => this.persistLocked(next), { throwOnTimeout: true });
  }

  /** Executes an atomic read-modify-write inside the single serial settings `writeQueue`. */
  async update(
    mutator: (current: PersistedCoreSettings) => PersistedCoreSettings | Promise<PersistedCoreSettings>,
  ): Promise<PersistedCoreSettings> {
    return this.writeQueue.add(async () => {
      const cur = await this.load();
      const next = await mutator(cur);
      return this.persistLocked(next);
    }, { throwOnTimeout: true });
  }

  async patch(patch: CoreSettingsPatch): Promise<PersistedCoreSettings> {
    return this.writeQueue.add(async () => {
      const cur = await this.load();
      const llm = patch.llm
        ? LlmConfigSchema.parse({
            default: { ...cur.llm.default, ...patch.llm.default },
            pi: patch.llm.pi === null ? undefined : (patch.llm.pi ?? cur.llm.pi),
            skydive: patch.llm.skydive === null ? undefined : (patch.llm.skydive ?? cur.llm.skydive),
          })
        : cur.llm;
      const storage = patch.storage
        ? StorageQuotaConfigSchema.parse({ ...cur.storage, ...patch.storage })
        : cur.storage;
      const patchExtras = extractUnknownFields(patch);
      return this.persistLocked({
        ...this.extraFields,
        ...patchExtras,
        schemaVersion: 1,
        llm,
        usePiHarness: patch.usePiHarness ?? cur.usePiHarness,
        allowedRemotePluginHosts: patch.allowedRemotePluginHosts ?? cur.allowedRemotePluginHosts,
        storage,
        updatedAt: toIsoTimestampUtc(),
      });
    }, { throwOnTimeout: true });
  }

  invalidateCache(): void {
    this.cached = null;
  }
}
