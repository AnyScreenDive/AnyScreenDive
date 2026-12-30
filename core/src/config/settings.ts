import {
  CoreSettingsSchema,
  LlmConfigSchema,
  StorageQuotaConfigSchema,
  toIsoTimestampUtc,
  type CoreSettings,
  type LlmConfig,
  type LlmEndpointConfig,
  type PiModelConfig,
  type SkydiveModelConfig,
} from "@anyscreendive/protocol";
import { fileExists, readJsonFile, writeJsonAtomic } from "../shared/utils.ts";

export function createDefaultCoreSettings(): CoreSettings {
  return CoreSettingsSchema.parse({
    schemaVersion: 1,
    llm: {
      default: {
        provider: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKeyEnv: "OPENAI_API_KEY",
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
}

export function resolvePiModelConfig(settings: CoreSettings): PiModelConfig {
  const base = settings.llm.default;
  const override = settings.llm.pi;
  if (!override) {
    return { ...base, thinkingLevel: "high" };
  }
  return {
    ...base,
    ...override,
    statefulKvCache: override.statefulKvCache,
  };
}

export function resolveSkydiveModelConfig(settings: CoreSettings): SkydiveModelConfig {
  const base = settings.llm.default;
  const override = settings.llm.skydive;
  if (!override) {
    return { ...base, dialect: "deepseek" };
  }
  return {
    ...base,
    ...override,
    statefulKvCache: override.statefulKvCache,
  };
}

export class SettingsStore {
  readonly filePath: string;
  private cached: CoreSettings | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  exists(): Promise<boolean> {
    return fileExists(this.filePath);
  }

  async load(): Promise<CoreSettings> {
    if (this.cached) return this.cached;
    const raw = await readJsonFile(this.filePath);
    const parsed = raw ? CoreSettingsSchema.safeParse(raw) : null;
    this.cached = parsed?.success ? parsed.data : createDefaultCoreSettings();
    return this.cached;
  }

  async save(next: CoreSettings): Promise<CoreSettings> {
    const normalized = CoreSettingsSchema.parse({
      ...next,
      schemaVersion: 1,
      updatedAt: toIsoTimestampUtc(),
    });
    await writeJsonAtomic(this.filePath, normalized, 0o600);
    this.cached = normalized;
    return normalized;
  }

  async patch(patch: CoreSettingsPatch): Promise<CoreSettings> {
    const cur = await this.load();
    const llm = patch.llm
      ? LlmConfigSchema.parse({
          default: { ...cur.llm.default, ...patch.llm.default },
          pi: patch.llm.pi ?? cur.llm.pi,
          skydive: patch.llm.skydive ?? cur.llm.skydive,
        })
      : cur.llm;
    const storage = patch.storage
      ? StorageQuotaConfigSchema.parse({ ...cur.storage, ...patch.storage })
      : cur.storage;
    return this.save({
      ...cur,
      llm,
      usePiHarness: patch.usePiHarness ?? cur.usePiHarness,
      allowedRemotePluginHosts: patch.allowedRemotePluginHosts ?? cur.allowedRemotePluginHosts,
      storage,
      updatedAt: toIsoTimestampUtc(),
    });
  }

  invalidateCache(): void {
    this.cached = null;
  }
}
