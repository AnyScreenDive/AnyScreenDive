import type { LlmEndpointConfig, LlmProviderKind } from "@anyscreendive/protocol";
import { isLinkLocalOrMetadataIp } from "../shared/utils.ts";

export interface ResolvedLlmEndpoint {
  readonly provider: LlmProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | null;
  readonly statefulKvCache: boolean;
  readonly endpointUrl: string;
  readonly headers: Record<string, string>;
}

function normalizeBaseUrl(rawUrl: string, provider: LlmProviderKind): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid LLM baseUrl: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported LLM baseUrl protocol '${parsed.protocol}'; expected http: or https:`);
  }
  if (isLinkLocalOrMetadataIp(parsed.hostname)) {
    throw new Error(`Refusing link-local/metadata LLM host '${parsed.hostname}'`);
  }
  let normalized = parsed.toString().replace(/\/+$/, "");
  if (provider === "ollama" && (parsed.pathname === "" || parsed.pathname === "/")) {
    normalized = `${parsed.origin}/v1`;
  }
  return normalized;
}

/**
 * Resolves standard multi-provider LLM credentials (OpenAI-Compatible,
 * OpenAI Responses, Anthropic, DeepSeek, Ollama). `statefulKvCache` is strictly
 * copied from explicit config and is never inferred from `127.0.0.1` or private IPs.
 */
export function resolveLlmEndpoint(
  config: LlmEndpointConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLlmEndpoint {
  const baseUrl = normalizeBaseUrl(config.baseUrl, config.provider);
  const envKey = config.apiKeyEnv ? env[config.apiKeyEnv]?.trim() : undefined;
  const apiKey = config.apiKey?.trim() || envKey || null;
  const statefulKvCache = Boolean(config.statefulKvCache);
  const customHeaders: Record<string, string> = {};
  if (config.headers) {
    for (const [k, v] of Object.entries(config.headers)) {
      if (k.trim() && typeof v === "string") customHeaders[k.trim()] = v;
    }
  }

  if (config.provider === "anthropic") {
    const endpointUrl = baseUrl.endsWith("/messages")
      ? baseUrl
      : baseUrl.endsWith("/v1")
        ? `${baseUrl}/messages`
        : `${baseUrl}/v1/messages`;
    const headers: Record<string, string> = {
      ...customHeaders,
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(apiKey ? { "x-api-key": apiKey } : {}),
    };
    return {
      provider: config.provider,
      baseUrl,
      model: config.model,
      apiKey,
      statefulKvCache,
      endpointUrl,
      headers,
    };
  }

  if (config.provider === "openai-responses") {
    const endpointUrl = baseUrl.endsWith("/responses")
      ? baseUrl
      : `${baseUrl}/responses`;
    const headers: Record<string, string> = {
      ...customHeaders,
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    return {
      provider: config.provider,
      baseUrl,
      model: config.model,
      apiKey,
      statefulKvCache,
      endpointUrl,
      headers,
    };
  }

  const endpointUrl = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = {
    ...customHeaders,
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  return {
    provider: config.provider,
    baseUrl,
    model: config.model,
    apiKey,
    statefulKvCache,
    endpointUrl,
    headers,
  };
}
