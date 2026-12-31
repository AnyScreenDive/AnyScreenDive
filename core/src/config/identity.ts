import { ANYSCREENDIVE_APP_NAME, DEFAULT_PORTS, type BuildChannel } from "@anyscreendive/protocol";

export interface RuntimeIdentity {
  readonly appName: string;
  readonly channel: BuildChannel;
  readonly port: number;
  readonly dataDirOverride: string | null;
  readonly configDirOverride: string | null;
  readonly extraPluginDirs: readonly string[];
}

export interface ResolveIdentityInput {
  appName?: string;
  env?: NodeJS.ProcessEnv;
  argv0?: string;
  pathDelimiter?: string;
}

export function resolveBuildChannel(env: NodeJS.ProcessEnv = process.env, argv0 = ""): BuildChannel {
  const raw = env.ANYSCREENDIVE_CHANNEL?.trim().toLowerCase();
  if (raw === "dev" || raw === "development") return "dev";
  if (raw === "release" || raw === "prod" || raw === "production") return "release";
  const base = argv0.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return /^(?:anyscreendive|asd)-dev(?:\.(?:exe|cmd))?$/.test(base) ? "dev" : "release";
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new RangeError(`Invalid ANYSCREENDIVE_PORT: ${raw}`);
  }
  return parsed;
}

export function resolveRuntimeIdentity(input: ResolveIdentityInput = {}): RuntimeIdentity {
  const env = input.env ?? process.env;
  const channel = resolveBuildChannel(env, input.argv0 ?? process.argv[1] ?? "");
  const rawName = (input.appName ?? env.ANYSCREENDIVE_APP_NAME)?.trim();
  const appName = rawName && /^[A-Za-z0-9._-]+$/.test(rawName) ? rawName : ANYSCREENDIVE_APP_NAME;
  const defaultPort = channel === "dev" ? DEFAULT_PORTS.dev : DEFAULT_PORTS.release;
  const port = parsePort(env.ANYSCREENDIVE_PORT, defaultPort);
  const delim = input.pathDelimiter ?? (process.platform === "win32" ? ";" : ":");
  const extraPluginDirs = (env.ANYSCREENDIVE_PLUGIN_DIRS ?? "")
    .split(delim)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    appName,
    channel,
    port,
    dataDirOverride: env.ANYSCREENDIVE_DATA_DIR?.trim() || null,
    configDirOverride: env.ANYSCREENDIVE_CONFIG_DIR?.trim() || null,
    extraPluginDirs,
  };
}
