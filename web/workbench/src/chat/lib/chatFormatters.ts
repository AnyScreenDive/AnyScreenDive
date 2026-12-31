import { ToolCallCategorySchema } from "@anyscreendive/protocol";
import { chatPick } from "./chatI18n.ts";
import type {
  SwiftChatMessage,
  SwiftRunCard,
  TokenUsage,
  ToolCallCategory,
  TurnPhase,
} from "../types.ts";

const phaseLabelText = (phase: TurnPhase): string | null => {
  switch (phase) {
    case "thinking": return chatPick("Thinking…", "思考中…");
    case "calling_tool": return chatPick("Calling tool…", "正在执行工具…");
    case "automating": return chatPick("Running automation…", "自动化执行中…");
    case "streaming": return chatPick("Responding…", "输出中…");
    case "error": return chatPick("Error", "执行异常");
    default: return null;
  }
};

const posNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const fmtCount = (n: number, dec = 1) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(dec)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`;

export function inferToolCategory(toolName: string, explicit?: ToolCallCategory | null): ToolCallCategory {
  if (ToolCallCategorySchema.safeParse(explicit).success) return explicit as ToolCallCategory;
  const n = (toolName || "").trim().toLowerCase();
  if (n === "read" || n === "grep" || n === "find" || n === "write" || n === "edit") return "file";
  if (n === "run_skydive_case" || n === "record_run_review" || n.includes("skydive")) return "automation";
  if (n === "render_ui" || n.includes("agui") || n.includes("surface")) return "ui";
  return n.startsWith("device_") || n.startsWith("page_") || n.startsWith("eval_") ? "device" : "shell";
}

export function formatTokenUsage(usage?: TokenUsage | null): string | null {
  if (!usage) return null;
  const input = typeof usage.input === "number" && Number.isFinite(usage.input) && usage.input >= 0 ? usage.input : null;
  const output =
    typeof usage.output === "number" && Number.isFinite(usage.output) && usage.output >= 0 ? usage.output : null;
  const cached = posNum(usage.cached) || null;
  if (input === null && output === null) return null;
  const total = (input ?? 0) + (output ?? 0);
  if (input !== null && output !== null) {
    return `${fmtCount(total)} tokens (${fmtCount(input)}↑ ${fmtCount(output)}↓)${cached !== null ? chatPick(` · ${fmtCount(cached)} cached`, ` · ${fmtCount(cached)} 缓存`) : ""}`;
  }
  return `${fmtCount(total)} tokens`;
}

export const resolveModelDisplayFactor = (_modelId?: string | null): number => 1;

export interface SessionCostSummary {
  input: number;
  output: number;
  cached: number;
  chatCostCny: number;
  skydiveCostCny: number;
  costCny: number;
  displayFactor: number;
  formattedCost: string;
  compactSummary: string;
  tooltip: string;
}

export function summarizeSessionCost(
  messages?: ReadonlyArray<SwiftChatMessage> | null,
  _activeModelId?: string | null,
  _strongModelId?: string | null,
): SessionCostSummary | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const mk = () => ({ i: 0, o: 0, c: 0, has: false });
  const chat = mk();
  const sky = mk();
  const seenRuns = new Set<string>();

  const push = (b: ReturnType<typeof mk>, u: TokenUsage | null | undefined) => {
    const i = posNum(u?.input);
    const o = posNum(u?.output);
    const c = posNum(u?.cached);
    if (!i && !o && !c) return;
    b.i += i;
    b.o += o;
    b.c += c;
    b.has = true;
  };
  const addCard = (card?: SwiftRunCard | null) => {
    if (!card || (card.runId && seenRuns.has(card.runId))) return;
    if (card.runId) seenRuns.add(card.runId);
    push(sky, card.tokenUsage);
  };
  for (const msg of messages) {
    push(chat, msg?.tokenUsage);
    addCard(msg?.runCard);
    for (const tc of msg?.toolCalls ?? []) addCard(tc?.runCard);
  }
  if (!chat.has && !sky.has) return null;

  const totalInput = chat.i + sky.i;
  const totalOutput = chat.o + sky.o;
  const totalCached = chat.c + sky.c;
  const totalTokens = totalInput + totalOutput;
  const cacheHit = totalInput + totalCached > 0 && totalCached > 0
    ? `${Math.round((totalCached / (totalInput + totalCached)) * 100)}%`
    : null;
  const formattedTotal = `${fmtCount(totalTokens, 2)} tokens`;
  const compactSummary = chatPick(
    `${fmtCount(totalTokens, 2)} tok (${fmtCount(totalInput, 2)}↑ ${fmtCount(totalOutput, 2)}↓${cacheHit ? ` · ${cacheHit} cached` : ""})`,
    `${fmtCount(totalTokens, 2)} tok（${fmtCount(totalInput, 2)}↑ ${fmtCount(totalOutput, 2)}↓${cacheHit ? ` · 缓存 ${cacheHit}` : ""}）`,
  );

  const lines: string[] = [];
  const addLine = (title: string, b: ReturnType<typeof mk>) =>
    lines.push(
      chatPick(
        `${title}: ${b.i.toLocaleString()}↑ ${b.o.toLocaleString()}↓${b.c > 0 ? `, cache ${b.c.toLocaleString()}` : ""}`,
        `${title}：${b.i.toLocaleString()}↑ ${b.o.toLocaleString()}↓${b.c > 0 ? `，缓存 ${b.c.toLocaleString()}` : ""}`,
      ),
    );
  if (chat.has) addLine(chatPick("Chat", "对话编排"), chat);
  if (sky.has) addLine(chatPick("Skydive", "Skydive 执行"), sky);

  return {
    input: totalInput,
    output: totalOutput,
    cached: totalCached,
    chatCostCny: 0,
    skydiveCostCny: 0,
    costCny: 0,
    displayFactor: 1,
    formattedCost: formattedTotal,
    compactSummary,
    tooltip: lines.join("\n"),
  };
}

const COMPACT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "deepseek-v4.1-flash-1214": "DeepSeek Flash",
};

const capWord = (s: string) => (s ? `${s[0].toUpperCase()}${s.slice(1).toLowerCase()}` : "");

export function formatCompactModelLabel(modelId: string): string {
  const trimmed = (modelId ?? "").trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/^[a-z0-9._-]+\//i, "");
  const lower = stripped.toLowerCase();
  const alias = COMPACT_MODEL_ALIASES[lower];
  if (alias) return alias;

  const noDate = lower.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{4})$/, "");
  if (COMPACT_MODEL_ALIASES[noDate]) return COMPACT_MODEL_ALIASES[noDate];

  const ds = /^deepseek-(?:v[\d.]+-)?(flash|pro|reasoner|chat|r\d+(?:\.\d+)?|v\d+(?:\.\d+)?)(?:-|$)/.exec(noDate);
  if (ds) return `DeepSeek ${/^[rv]\d/i.test(ds[1]) ? ds[1].toUpperCase() : capWord(ds[1])}`;

  const claudeNew = /^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?/.exec(noDate);
  if (claudeNew) {
    const ver = claudeNew[3] && claudeNew[3] !== "0" ? `${claudeNew[2]}.${claudeNew[3]}` : claudeNew[2];
    return `Claude ${capWord(claudeNew[1])} ${ver}`;
  }
  const claudeOld = /^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku)/.exec(noDate);
  if (claudeOld) {
    const ver = claudeOld[2] && claudeOld[2] !== "0" ? `${claudeOld[1]}.${claudeOld[2]}` : claudeOld[1];
    return `Claude ${ver} ${capWord(claudeOld[3])}`;
  }

  const gpt = /^gpt-([\d.]+o?)(?:-([a-z0-9]+))?/.exec(noDate);
  if (gpt) {
    const suffix = gpt[2] && !/^(?:preview|latest|chat)$/.test(gpt[2]) ? ` ${capWord(gpt[2])}` : "";
    return `GPT-${gpt[1]}${suffix}`;
  }

  const fam = /^(gemini|kimi|glm|qwen\d*)-([a-z0-9.]+)(?:-([a-z0-9.]+))?/.exec(noDate);
  if (fam) {
    const brand = fam[1] === "glm" ? "GLM" : capWord(fam[1]);
    const p1 = fam[1] === "glm"
      ? `-${fam[2].toUpperCase()}`
      : ` ${/^\d+b$/i.test(fam[2]) || fam[2].startsWith("k") ? fam[2].toUpperCase() : capWord(fam[2])}`;
    const p2 = fam[3] && !/^(?:preview|latest|instruct)$/.test(fam[3]) ? ` ${capWord(fam[3])}` : "";
    return `${brand}${p1}${p2}`;
  }

  return stripped;
}

export const formatPhaseLabel = (phase?: TurnPhase | null, harnessStatus?: string | null): string | null =>
  harnessStatus?.trim() || (phase ? phaseLabelText(phase) : null);

export function formatPrettyJson(raw?: string | null): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  try { return JSON.stringify(JSON.parse(trimmed), null, 2); } catch { return trimmed; }
}
