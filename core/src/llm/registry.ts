import type { LlmEndpointConfig, LlmProviderKind } from "@anyscreendive/protocol";

export interface ResolvedLlmEndpoint {
  readonly provider: LlmProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | null;
  readonly statefulKvCache: boolean;
  readonly endpointUrl: string;
  readonly headers: Record<string, string>;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Resolves standard multi-provider LLM credentials (OpenAI-Compatible, Anthropic,
 * DeepSeek, Ollama). `statefulKvCache` is strictly copied from explicit config
 * and is never inferred from `127.0.0.1` or private IP addresses.
 */
export function resolveLlmEndpoint(
  config: LlmEndpointConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLlmEndpoint {
  const baseUrl = trimTrailingSlash(config.baseUrl);
  const envKey = config.apiKeyEnv ? env[config.apiKeyEnv]?.trim() : undefined;
  const apiKey = config.apiKey?.trim() || envKey || null;
  const statefulKvCache = Boolean(config.statefulKvCache);

  if (config.provider === "anthropic") {
    const endpointUrl = baseUrl.endsWith("/messages")
      ? baseUrl
      : baseUrl.endsWith("/v1")
        ? `${baseUrl}/messages`
        : `${baseUrl}/v1/messages`;
    const headers: Record<string, string> = {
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

  const endpointUrl = baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = {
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
