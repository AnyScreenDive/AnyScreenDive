import type { SupportedLocale } from "../i18n/index.ts";
import type { LlmProbeErrorCode, LlmTestTargetDTO } from "../store/types.ts";

export type PiProviderKind = "openai-responses" | "openai-compatible" | "anthropic" | "deepseek" | "ollama";
export type SkydiveProviderKind = "deepseek" | "openai-compatible" | "anthropic" | "ollama";
export type SkydiveDialectKind = "deepseek" | "qwen4";

export interface PiModelPreset {
  readonly id: string;
  readonly label: string;
  readonly provider: PiProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly recommended?: boolean;
  readonly keyOptional?: boolean;
}

export interface SkydiveModelPreset {
  readonly id: string;
  readonly label: string;
  readonly noteZh: string;
  readonly noteEn: string;
  readonly provider: SkydiveProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly dialect: SkydiveDialectKind;
  readonly recommended?: boolean;
  readonly keyOptional?: boolean;
}

export const PI_PROVIDER_OPTIONS: ReadonlyArray<{ readonly value: PiProviderKind; readonly label: string; readonly defaultBaseUrl: string; readonly defaultModel: string }> = [
  { value: "openai-responses", label: "OpenAI Responses", defaultBaseUrl: "https://api.openai.com/v1", defaultModel: "gpt-6.2-sol" },
  { value: "anthropic", label: "Anthropic", defaultBaseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-5-6" },
  { value: "openai-compatible", label: "OpenAI Chat", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-4-neon" },
  { value: "deepseek", label: "DeepSeek", defaultBaseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-v4-pro" },
  { value: "ollama", label: "Ollama", defaultBaseUrl: "http://localhost:11434/v1", defaultModel: "qwen3" },
];

export const SKYDIVE_PROVIDER_OPTIONS: ReadonlyArray<{ readonly value: SkydiveProviderKind; readonly label: string; readonly defaultBaseUrl: string; readonly defaultModel: string }> = [
  { value: "deepseek", label: "DeepSeek", defaultBaseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-flash" },
  { value: "openai-compatible", label: "OpenAI Chat", defaultBaseUrl: "https://api.moonshot.cn/v1", defaultModel: "kimi-k3" },
  { value: "anthropic", label: "Anthropic", defaultBaseUrl: "https://api.anthropic.com", defaultModel: "" },
  { value: "ollama", label: "Ollama", defaultBaseUrl: "http://localhost:11434/v1", defaultModel: "qwen3-vl" },
];

export const PI_RECOMMENDED_PRESETS: ReadonlyArray<PiModelPreset> = [
  { id: "pi-gpt-6.2-sol", label: "gpt-6.2-sol", provider: "openai-responses", baseUrl: "https://api.openai.com/v1", model: "gpt-6.2-sol", recommended: true },
  { id: "pi-gpt-6.3-astra", label: "gpt-6.3-astra", provider: "openai-responses", baseUrl: "https://api.openai.com/v1", model: "gpt-6.3-astra" },
  { id: "pi-claude-sonnet-5-6", label: "claude-sonnet-5-6", provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-5-6", recommended: true },
  { id: "pi-claude-opus-5-6", label: "claude-opus-5-6", provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-6" },
  { id: "pi-gemini-4-neon", label: "gemini-4-neon", provider: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-4-neon" },
  { id: "pi-gemini-4-carbon", label: "gemini-4-carbon", provider: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-4-carbon" },
  { id: "pi-deepseek-v4-pro", label: "deepseek-v4-pro", provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro" },
  { id: "pi-deepseek-flash", label: "deepseek-flash", provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash" },
  { id: "pi-ollama-qwen3", label: "Ollama qwen3", provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "qwen3", keyOptional: true },
];

export const SKYDIVE_RECOMMENDED_PRESETS: ReadonlyArray<SkydiveModelPreset> = [
  {
    id: "sky-deepseek-flash",
    label: "DeepSeek V4.1 Flash",
    noteZh: "推荐 · 速度与定位最优",
    noteEn: "Recommended · Best speed & grounding",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    dialect: "deepseek",
    recommended: true,
  },
  {
    id: "sky-kimi-k3",
    label: "Kimi K3",
    noteZh: "DeepSeek 方言适配",
    noteEn: "DeepSeek dialect",
    provider: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k3",
    dialect: "deepseek",
  },
  {
    id: "sky-qwen3-vl-plus",
    label: "qwen3-vl-plus",
    noteZh: "Qwen4 方言",
    noteEn: "Qwen4 dialect",
    provider: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3-vl-plus",
    dialect: "qwen4",
  },
  {
    id: "sky-qwen4-vl",
    label: "qwen4-vl",
    noteZh: "Qwen4 方言",
    noteEn: "Qwen4 dialect",
    provider: "openai-compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen4-vl",
    dialect: "qwen4",
  },
  {
    id: "sky-ollama-qwen3-vl",
    label: "Ollama qwen3-vl",
    noteZh: "本地免 Key",
    noteEn: "Local, no key",
    provider: "ollama",
    baseUrl: "http://localhost:11434/v1",
    model: "qwen3-vl",
    dialect: "qwen4",
    keyOptional: true,
  },
];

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
      description: isZh ? "Skydive 需要视觉模型，建议选用 DeepSeek V4.1 Flash / Kimi K3 / Qwen-VL。" : "Skydive requires vision input (DeepSeek V4.1 Flash / Kimi K3 / Qwen-VL).",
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
