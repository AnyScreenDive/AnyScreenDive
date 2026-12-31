import type { SupportedLocale } from "../i18n/index.ts";
import type { LlmProbeErrorCode, LlmTestTargetDTO } from "../store/types.ts";

export type PiProviderKind = "openai-responses" | "openai-compatible" | "anthropic" | "deepseek" | "ollama";
export type SkydiveProviderKind = "deepseek" | "openai-compatible" | "anthropic" | "ollama";
export type SkydiveDialectKind = "deepseek" | "qwen4";

export interface ProviderOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly defaultBaseUrl: string;
}

export const PI_PROVIDER_OPTIONS: ReadonlyArray<ProviderOption<PiProviderKind>> = [
  { value: "openai-responses", label: "OpenAI Responses", defaultBaseUrl: "https://api.openai.com/v1" },
  { value: "anthropic", label: "Anthropic", defaultBaseUrl: "https://api.anthropic.com" },
  { value: "openai-compatible", label: "OpenAI Chat", defaultBaseUrl: "https://api.openai.com/v1" },
  { value: "deepseek", label: "DeepSeek", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { value: "ollama", label: "Ollama", defaultBaseUrl: "http://localhost:11434/v1" },
];

export const SKYDIVE_PROVIDER_OPTIONS: ReadonlyArray<ProviderOption<SkydiveProviderKind>> = [
  { value: "deepseek", label: "DeepSeek", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { value: "openai-compatible", label: "OpenAI Chat", defaultBaseUrl: "https://api.moonshot.cn/v1" },
  { value: "anthropic", label: "Anthropic", defaultBaseUrl: "https://api.anthropic.com" },
  { value: "ollama", label: "Ollama", defaultBaseUrl: "http://localhost:11434/v1" },
];

export interface ModelChoiceItem {
  readonly id: string;
  readonly recommended?: boolean;
}

function skydiveRank(id: string): number {
  const low = id.toLowerCase();
  if (low.includes("deepseek")) return 0;
  if (low.includes("kimi")) return 1;
  if (low.includes("qwen")) return 2;
  return 3;
}

/**
 * Deduplicates and prioritizes Skydive-adapted models (DeepSeek > Kimi > Qwen > others),
 * flagging adapted families with `recommended: true`.
 */
export function sortSkydiveModels(models: readonly string[]): ModelChoiceItem[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of models) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique
    .map((id, idx) => ({ id, rank: skydiveRank(id), idx }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map(({ id, rank }) => ({ id, ...(rank < 3 ? { recommended: true } : {}) }));
}

export function isAdaptedSkydiveModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return true;
  return m.includes("deepseek") || m.includes("kimi") || m.includes("qwen");
}

export function inferSkydiveDialect(model: string): SkydiveDialectKind {
  return model.toLowerCase().includes("qwen") ? "qwen4" : "deepseek";
}

export function mapPiProviderForSkydive(provider: string): SkydiveProviderKind {
  if (provider === "deepseek" || provider === "anthropic" || provider === "ollama") return provider;
  return "openai-compatible";
}

export function extractHostFromError(raw: string): string {
  const urlMatch = raw.match(/https?:\/\/([A-Za-z0-9.\-[\]]+(?::\d{1,5})?)/i);
  if (urlMatch?.[1]) return urlMatch[1];
  const hostPort = raw.match(/\b((?:\d{1,3}\.){3}\d{1,3}:\d{1,5}|localhost:\d{1,5})\b/i);
  if (hostPort?.[1]) return hostPort[1];
  return "";
}

export interface ClassifiedLlmError {
  readonly isModelError: boolean;
  readonly code?: LlmProbeErrorCode;
  readonly title: string;
  readonly description?: string;
}

export function classifyLlmError(rawError: string, locale: SupportedLocale): ClassifiedLlmError {
  const raw = rawError.trim();
  const low = raw.toLowerCase();
  const isZh = locale === "zh-CN";
  const host = extractHostFromError(raw);
  const hostSuffix = host ? (isZh ? `（${host} 无法访问）` : ` (${host} unreachable)`) : "";

  if (
    low.includes("econnrefused") ||
    low.includes("enotfound") ||
    low.includes("econnreset") ||
    low.includes("ehostunreach") ||
    low.includes("fetch failed") ||
    low.includes("connection error") ||
    low.includes("connection refused") ||
    low.includes("network error")
  ) {
    return {
      isModelError: true,
      code: "UNREACHABLE",
      title: isZh ? `模型服务连接失败${hostSuffix}` : `Cannot reach model service${hostSuffix}`,
      description: isZh ? "请检查地址是否可访问或本地代理是否已启动。" : "Check the endpoint URL or whether the local service is running.",
    };
  }
  if (
    low.includes("401") ||
    low.includes("403") ||
    low.includes("invalid api key") ||
    low.includes("incorrect api key") ||
    low.includes("authentication") ||
    low.includes("unauthorized") ||
    low.includes("missing api key") ||
    low.includes("api key")
  ) {
    return {
      isModelError: true,
      code: "AUTH_FAILED",
      title: isZh ? "模型 API Key 无效或未配置" : "Model API key is invalid or missing",
      description: isZh ? "请在设置中核对接口密钥与服务商是否匹配。" : "Verify your API key matches the selected provider.",
    };
  }
  if (low.includes("429") || low.includes("insufficient_quota") || low.includes("quota") || low.includes("rate limit")) {
    return {
      isModelError: true,
      code: "QUOTA_EXCEEDED",
      title: isZh ? "模型额度不足或触发限流" : "Model quota exceeded or rate limited",
      description: isZh ? "请检查账户余额或稍后重试。" : "Check your account balance or try again shortly.",
    };
  }
  if ((low.includes("404") && (low.includes("model") || low.includes("not found") || low.includes("chat") || low.includes("responses"))) || low.includes("model_not_found") || low.includes("does not exist")) {
    return {
      isModelError: true,
      code: "MODEL_NOT_FOUND",
      title: isZh ? "模型名称不存在或接口路径不对" : "Model not found or wrong endpoint path",
      description: isZh ? "请核对模型 ID 与 Base URL。" : "Double-check the model ID and base URL.",
    };
  }
  if ((low.includes("vision") || low.includes("image") || low.includes("multimodal")) && (low.includes("not support") || low.includes("unsupported") || low.includes("400"))) {
    return {
      isModelError: true,
      code: "VISION_UNSUPPORTED",
      title: isZh ? "当前模型不支持图像输入" : "Model does not support image input",
      description: isZh ? "Skydive 需要视觉模型，优选 DeepSeek（如 DeepSeek V4.1 Flash），同时适配 Kimi 与 Qwen。" : "Skydive requires vision input (DeepSeek preferred, plus Kimi and Qwen).",
    };
  }
  return { isModelError: false, title: raw };
}

export function formatProbeError(result: LlmTestTargetDTO, locale: SupportedLocale): string {
  const isZh = locale === "zh-CN";
  switch (result.errorCode) {
    case "MISSING_KEY":
      return isZh ? "请先填写 API Key" : "API key is required";
    case "UNREACHABLE":
      return isZh ? "无法连接到接口地址，请检查网络或服务状态" : "Cannot reach endpoint URL";
    case "TIMEOUT":
      return isZh ? "连接超时（15s），请检查网络或代理" : "Connection timed out (15s)";
    case "AUTH_FAILED":
      return isZh ? "鉴权失败（401/403），请检查 API Key" : "Authentication failed (401/403)";
    case "MODEL_NOT_FOUND":
      return isZh ? "未找到模型或接口路径（404），请核对模型 ID 与协议" : "Model or path not found (404)";
    case "QUOTA_EXCEEDED":
      return isZh ? "余额不足或触发限流（429）" : "Quota exceeded or rate limited (429)";
    case "VISION_UNSUPPORTED":
      return isZh ? "该模型不支持图片输入，无法用于 Skydive 视觉执行" : "Model does not support image input for Skydive";
    case "BAD_REQUEST":
      return isZh ? `请求参数异常：${result.detail}` : `Bad request: ${result.detail}`;
    default:
      return result.detail || (isZh ? "连接测试失败" : "Connection test failed");
  }
}

export function shouldDedupeToast(
  prev: { readonly key: string; readonly at: number } | null,
  nextKey: string,
  nowMs: number,
  windowMs = 2500,
): boolean {
  if (!prev) return false;
  return prev.key === nextKey && nowMs - prev.at < windowMs;
}
