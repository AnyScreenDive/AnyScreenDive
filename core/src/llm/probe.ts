import { z } from "zod";
import {
  LlmProviderKindSchema,
  type CoreSettings,
  type LlmEndpointConfig,
  type LlmProviderKind,
} from "@anyscreendive/protocol";
import { resolvePiModelConfig, resolveSkydiveModelConfig } from "../config/settings.ts";
import { resolveLlmEndpoint } from "./registry.ts";

export type LlmProbeErrorCode =
  | "MISSING_KEY"
  | "UNREACHABLE"
  | "AUTH_FAILED"
  | "MODEL_NOT_FOUND"
  | "VISION_UNSUPPORTED"
  | "QUOTA_EXCEEDED"
  | "BAD_REQUEST"
  | "TIMEOUT"
  | "UNKNOWN";

export interface LlmHealthTargetResult {
  readonly configured: boolean;
  readonly status: "ok" | "unconfigured" | "unreachable" | "error";
  readonly host: string;
  readonly latencyMs: number;
  readonly code?: string;
  readonly message?: string;
}

export interface LlmHealthResponse {
  readonly configured: boolean;
  readonly pi: LlmHealthTargetResult;
  readonly skydive: LlmHealthTargetResult;
}

export interface LlmTestTargetResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly errorCode?: LlmProbeErrorCode;
  readonly detail: string;
  readonly visionChecked?: boolean;
}

export const LlmEndpointDraftSchema = z.object({
  provider: LlmProviderKindSchema.optional(),
  baseUrl: z.string().trim().optional(),
  model: z.string().trim().optional(),
  apiKey: z.string().nullable().optional(),
  apiKeyEnv: z.string().trim().nullable().optional(),
  headers: z.record(z.string()).nullable().optional(),
});
export type LlmEndpointDraft = z.infer<typeof LlmEndpointDraftSchema>;

// Minimal valid 1x1 PNG used strictly to verify multimodal image input support.
const ONE_PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const HEALTH_TIMEOUT_MS = 3_500;
const TEST_TIMEOUT_MS = 15_000;

function extractHostLabel(rawUrl: string | undefined): string {
  if (!rawUrl?.trim()) return "";
  try {
    return new URL(rawUrl.trim()).host;
  } catch {
    return rawUrl.trim();
  }
}

function safeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isEndpointConfigured(
  config: Pick<LlmEndpointConfig, "provider" | "baseUrl" | "model" | "apiKey" | "apiKeyEnv">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const hasBase = Boolean(config.baseUrl?.trim());
  const hasModel = Boolean(config.model?.trim());
  const envName = config.apiKeyEnv?.trim();
  const hasKey = Boolean(config.apiKey?.trim() || (envName && env[envName]?.trim()));
  const keyOptional = config.provider === "ollama";
  return hasBase && hasModel && (hasKey || keyOptional);
}

function isNetworkFailure(err: unknown): { unreachable: boolean; timeout: boolean; code: string; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const causeCode = typeof cause?.code === "string" ? cause.code : "";
  const causeMsg = typeof cause?.message === "string" ? cause.message : "";
  const combined = `${name} ${codeFromErr(err)} ${causeCode} ${msg} ${causeMsg}`.toLowerCase();
  const timeout = name === "TimeoutError" || name === "AbortError" || combined.includes("timed out") || combined.includes("etimedout");
  const unreachable =
    timeout ||
    combined.includes("econnrefused") ||
    combined.includes("enotfound") ||
    combined.includes("econnreset") ||
    combined.includes("ehostunreach") ||
    combined.includes("enetunreach") ||
    combined.includes("eai_again") ||
    combined.includes("fetch failed") ||
    combined.includes("socket") ||
    combined.includes("certificate") ||
    combined.includes("tls") ||
    combined.includes("ssl");
  return {
    unreachable,
    timeout,
    code: causeCode || codeFromErr(err) || (timeout ? "TIMEOUT" : unreachable ? "UNREACHABLE" : "ERROR"),
    message: causeMsg || msg,
  };
}

function codeFromErr(err: unknown): string {
  const raw = (err as { code?: unknown } | null)?.code;
  return typeof raw === "string" ? raw : "";
}

async function probeSingleHealth(
  config: LlmEndpointConfig,
  env: NodeJS.ProcessEnv,
): Promise<LlmHealthTargetResult> {
  const host = extractHostLabel(config.baseUrl);
  if (!isEndpointConfigured(config, env)) {
    return { configured: false, status: "unconfigured", host, latencyMs: 0 };
  }
  let resolved;
  try {
    resolved = resolveLlmEndpoint(config, env);
  } catch (err) {
    return {
      configured: true,
      status: "error",
      host,
      latencyMs: 0,
      code: "BAD_REQUEST",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const probeUrl =
    resolved.provider === "anthropic"
      ? `${resolved.baseUrl.replace(/\/messages$/, "")}/models`
      : resolved.baseUrl.endsWith("/models")
        ? resolved.baseUrl
        : `${resolved.baseUrl.replace(/\/(?:chat\/completions|responses)$/, "")}/models`;

  const startedAt = Date.now();
  try {
    const res = await fetch(probeUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    // Drain minimally without reading body tokens or invoking inference.
    await res.body?.cancel().catch(() => {});
    return {
      configured: true,
      status: "ok",
      host,
      latencyMs: Math.max(0, Date.now() - startedAt),
      code: String(res.status),
    };
  } catch (err) {
    const info = isNetworkFailure(err);
    return {
      configured: true,
      status: info.unreachable ? "unreachable" : "error",
      host,
      latencyMs: Math.max(0, Date.now() - startedAt),
      code: info.code,
      message: info.message,
    };
  }
}

export async function probeLlmHealth(
  settings: CoreSettings,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LlmHealthResponse> {
  const piCfg = resolvePiModelConfig(settings);
  const skyCfg = resolveSkydiveModelConfig(settings);
  const [pi, skydive] = await Promise.all([
    probeSingleHealth(piCfg, env),
    probeSingleHealth(skyCfg, env),
  ]);
  return {
    configured: pi.configured || skydive.configured,
    pi,
    skydive,
  };
}

function classifyHttpError(
  status: number,
  bodyText: string,
): { errorCode: LlmProbeErrorCode; detail: string } {
  const snippet = bodyText.trim().slice(0, 240);
  const low = snippet.toLowerCase();
  if (status === 401 || status === 403) {
    return { errorCode: "AUTH_FAILED", detail: snippet || `HTTP ${status} authentication failed` };
  }
  if (status === 404) {
    return { errorCode: "MODEL_NOT_FOUND", detail: snippet || "HTTP 404 model or endpoint not found" };
  }
  if (
    status === 429 ||
    low.includes("insufficient_quota") ||
    low.includes("quota") ||
    low.includes("balance") ||
    low.includes("billing")
  ) {
    return { errorCode: "QUOTA_EXCEEDED", detail: snippet || `HTTP ${status} quota exceeded` };
  }
  if (
    status === 400 &&
    (low.includes("image") ||
      low.includes("vision") ||
      low.includes("multimodal") ||
      low.includes("content_part") ||
      low.includes("content part"))
  ) {
    return { errorCode: "VISION_UNSUPPORTED", detail: snippet || "Model does not support image input" };
  }
  if (status === 400 || status === 422) {
    return { errorCode: "BAD_REQUEST", detail: snippet || `HTTP ${status} bad request` };
  }
  return { errorCode: "UNKNOWN", detail: snippet || `HTTP ${status}` };
}

function mergeDraftWithSaved(
  draft: LlmEndpointDraft | undefined,
  saved: LlmEndpointConfig,
  savedFallback: LlmEndpointConfig,
): LlmEndpointConfig {
  const provider: LlmProviderKind = draft?.provider ?? saved.provider;
  const baseUrl = draft?.baseUrl?.trim() || saved.baseUrl;
  const model = draft?.model?.trim() ?? saved.model;
  const draftKey = typeof draft?.apiKey === "string" ? draft.apiKey.trim() : "";

  // Reuse saved secret strictly when origin AND provider match the persisted source.
  const nextOrigin = safeOrigin(baseUrl);
  const savedOrigin = safeOrigin(saved.baseUrl);
  const fallbackOrigin = safeOrigin(savedFallback.baseUrl);
  const matchesSaved = Boolean(nextOrigin && savedOrigin === nextOrigin && provider === saved.provider);
  const matchesFallback = Boolean(nextOrigin && fallbackOrigin === nextOrigin && provider === savedFallback.provider);

  let apiKey: string | undefined;
  let apiKeyEnv: string | undefined;
  if (draft?.apiKey === null) {
    apiKey = undefined;
  } else if (draftKey) {
    apiKey = draftKey;
  } else if (matchesSaved && saved.apiKey?.trim()) {
    apiKey = saved.apiKey;
  } else if (matchesFallback && savedFallback.apiKey?.trim()) {
    apiKey = savedFallback.apiKey;
  }

  if (draft?.apiKeyEnv === null) {
    apiKeyEnv = undefined;
  } else if (draft?.apiKeyEnv?.trim()) {
    apiKeyEnv = draft.apiKeyEnv.trim();
  } else if (matchesSaved && saved.apiKeyEnv) {
    apiKeyEnv = saved.apiKeyEnv;
  } else if (matchesFallback && savedFallback.apiKeyEnv) {
    apiKeyEnv = savedFallback.apiKeyEnv;
  }

  const headers =
    draft?.headers === null
      ? undefined
      : draft?.headers ?? (matchesSaved ? saved.headers : undefined);

  return {
    provider,
    baseUrl,
    model,
    statefulKvCache: false,
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(headers ? { headers } : {}),
  };
}

export async function testLlmEndpoint(
  target: "pi" | "skydive",
  draft: LlmEndpointDraft | undefined,
  savedSettings: CoreSettings,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LlmTestTargetResult> {
  const savedTarget =
    target === "pi" ? resolvePiModelConfig(savedSettings) : resolveSkydiveModelConfig(savedSettings);
  const config = mergeDraftWithSaved(draft, savedTarget, savedSettings.llm.default);

  if (!config.model.trim()) {
    return { ok: false, latencyMs: 0, errorCode: "BAD_REQUEST", detail: "Model name is required" };
  }
  let resolved;
  try {
    resolved = resolveLlmEndpoint(config, env);
  } catch (err) {
    return {
      ok: false,
      latencyMs: 0,
      errorCode: "BAD_REQUEST",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (!resolved.apiKey && resolved.provider !== "ollama") {
    return { ok: false, latencyMs: 0, errorCode: "MISSING_KEY", detail: "API key is required" };
  }

  let url = resolved.endpointUrl;
  let body: Record<string, unknown>;
  if (target === "skydive") {
    if (resolved.provider === "anthropic") {
      body = {
        model: resolved.model,
        max_tokens: 1,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: ONE_PX_PNG_BASE64 },
              },
              { type: "text", text: "hi" },
            ],
          },
        ],
      };
    } else {
      // Skydive GUI execution speaks Chat Completions for non-Anthropic providers.
      if (resolved.provider === "openai-responses") {
        url = `${resolved.baseUrl.replace(/\/responses$/, "")}/chat/completions`;
      }
      body = {
        model: resolved.model,
        max_tokens: 1,
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${ONE_PX_PNG_BASE64}` } },
              { type: "text", text: "hi" },
            ],
          },
        ],
      };
    }
  } else if (resolved.provider === "openai-responses") {
    body = { model: resolved.model, input: "hi", max_output_tokens: 16 };
  } else {
    body = { model: resolved.model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
  }

  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: resolved.headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: true,
        latencyMs,
        detail: target === "skydive" ? "Vision input verified" : "Connected",
        ...(target === "skydive" ? { visionChecked: true } : {}),
      };
    }
    const errText = await res.text().catch(() => "");
    const classified = classifyHttpError(res.status, errText);
    return { ok: false, latencyMs, ...classified };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const info = isNetworkFailure(err);
    if (info.timeout) {
      return { ok: false, latencyMs, errorCode: "TIMEOUT", detail: info.message || "Request timed out" };
    }
    if (info.unreachable) {
      return { ok: false, latencyMs, errorCode: "UNREACHABLE", detail: info.message || "Endpoint unreachable" };
    }
    return { ok: false, latencyMs, errorCode: "UNKNOWN", detail: info.message || "Request failed" };
  }
}
