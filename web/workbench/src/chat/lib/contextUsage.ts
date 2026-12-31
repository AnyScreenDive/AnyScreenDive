import { chatPick } from "./chatI18n.ts";
import type { ContextWindowState, SwiftChatMessage } from "../types";

export type ContextUsageTone = "unknown" | "normal" | "warning" | "danger";
const trimZero = (v: string) => (v.endsWith(".0") ? v.slice(0, -2) : v);

export function formatCompactTokenCount(t: number | null | undefined): string {
  if (typeof t !== "number" || !Number.isFinite(t) || t < 0) return "--";
  return t >= 1e6
    ? `${trimZero((t / 1e6).toFixed(2).replace(/0$/, ""))}M`
    : t >= 1e3
      ? `${trimZero((t / 1e3).toFixed(1))}k`
      : `${Math.round(t)}`;
}
export const formatExactTokenCount = (t: number | null | undefined): string =>
  typeof t === "number" && Number.isFinite(t) && t >= 0
    ? Math.round(t).toLocaleString("en-US")
    : "--";

export function computeFillRatio(s: ContextWindowState | null | undefined): number | null {
  if (!s || s.usedTokens === null || !Number.isFinite(s.usedTokens) || s.usedTokens < 0)
    return null;
  if (typeof s.fillRatio === "number" && Number.isFinite(s.fillRatio) && s.fillRatio >= 0)
    return Math.min(1, Math.max(0, s.fillRatio));
  return typeof s.contextWindow === "number" &&
    Number.isFinite(s.contextWindow) &&
    s.contextWindow > 0
    ? Math.min(1, Math.max(0, s.usedTokens / s.contextWindow))
    : null;
}

export function formatFillPercent(s: ContextWindowState | null | undefined): string {
  const r = computeFillRatio(s);
  return r === null
    ? "--"
    : s && s.usedTokens !== null && s.usedTokens > 0 && r < 0.005
      ? "<1%"
      : `${Math.round(r * 100)}%`;
}

export const getContextTone = (r: number | null): ContextUsageTone =>
  r === null ? "unknown" : r >= 0.85 ? "danger" : r >= 0.65 ? "warning" : "normal";
export const formatCacheHitRate = (r: number | null | undefined): string | null =>
  typeof r === "number" && Number.isFinite(r) && r >= 0
    ? `${Math.round(Math.min(1, Math.max(0, r)) * 100)}%`
    : null;
export const isCompactionMessage = (
  m: Pick<SwiftChatMessage, "role" | "kind"> | null | undefined,
): boolean => Boolean(m && (m.kind === "compaction" || m.role === "compaction"));

export function formatCompactionTokenDelta(
  before?: number | null,
  after?: number | null,
): string | null {
  const hb = typeof before === "number" && Number.isFinite(before) && before >= 0,
    ha = typeof after === "number" && Number.isFinite(after) && after >= 0;
  return hb && ha
    ? `${formatCompactTokenCount(before)} → ${formatCompactTokenCount(after)} tokens`
    : hb
      ? chatPick(`Before ${formatCompactTokenCount(before)} tokens`, `压缩前 ${formatCompactTokenCount(before)} tokens`)
      : ha
        ? chatPick(`After ${formatCompactTokenCount(after)} tokens`, `压缩后 ${formatCompactTokenCount(after)} tokens`)
        : null;
}

export function formatContextSummaryText(s: ContextWindowState | null | undefined): string {
  if (!s) return chatPick("No context usage data", "暂无上下文用量数据");
  const cache = formatCacheHitRate(s.cacheHitRate);
  return `${formatExactTokenCount(s.usedTokens)} / ${formatExactTokenCount(s.contextWindow)} tokens (${formatFillPercent(s)})${cache ? chatPick(` · ${cache} cached`, ` · 缓存命中 ${cache}`) : ""}`;
}

export function defaultContextWindowForModel(modelId?: string | null): number {
  const id = String(modelId || "").trim().toLowerCase();
  if (/^(deepseek|gemini)/.test(id)) return 1_000_000;
  if (/^kimi-k3/.test(id)) return 256_000;
  if (/^glm-5/.test(id)) return 200_000;
  return /qwen/.test(id) ? 131_072 : 128_000;
}

export function resolveEffectiveContextWindowState(
  explicit: ContextWindowState | null | undefined,
  messages: readonly SwiftChatMessage[] | null | undefined,
  modelId?: string | null,
  resolveContextWindow: (modelId?: string | null) => number = defaultContextWindowForModel,
): ContextWindowState | null {
  if (explicit && explicit.usedTokens != null) return explicit;
  if (!Array.isArray(messages) || !messages.length) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    if (isCompactionMessage(m)) {
      if (typeof m.tokensAfter === "number" && Number.isFinite(m.tokensAfter) && m.tokensAfter > 0) {
        const contextWindow = resolveContextWindow(modelId);
        return {
          usedTokens: Math.round(m.tokensAfter),
          contextWindow,
          fillRatio: Math.min(1, Math.max(0, m.tokensAfter / contextWindow)),
          reserveTokens: 16_384,
          keepRecentTokens: 20_000,
          cacheHitRate: null,
        };
      }
      return null;
    }
    const u = m.tokenUsage;
    if (!u) continue;
    const input = typeof u.input === "number" && Number.isFinite(u.input) && u.input >= 0 ? u.input : 0;
    const output = typeof u.output === "number" && Number.isFinite(u.output) && u.output >= 0 ? u.output : 0;
    const cached = typeof u.cached === "number" && Number.isFinite(u.cached) && u.cached >= 0 ? u.cached : 0;
    const total = input + output > 0 ? input + output : cached;
    if (total <= 0) continue;
    const contextWindow = resolveContextWindow(m.modelId ?? m.model ?? u.model ?? modelId);
    const cacheHitRate = input + cached > 0 && cached > 0 ? Math.min(1, cached / (input + cached)) : null;
    return {
      usedTokens: Math.round(total),
      contextWindow,
      fillRatio: Math.min(1, Math.max(0, total / contextWindow)),
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      cacheHitRate,
    };
  }
  return null;
}
