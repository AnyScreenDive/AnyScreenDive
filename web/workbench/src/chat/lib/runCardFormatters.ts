import { chatPick } from "./chatI18n";

export const TIER_LABELS: Record<string, string> = {
  get pi() { return chatPick("Pi Review", "Pi 复核"); },
  get tool() { return chatPick("Tool", "工具"); },
  get skip() { return chatPick("Skipped", "免审"); },
  get "1"() { return chatPick("Review 1", "初审"); },
  get "2"() { return chatPick("Review 2", "复核"); },
};
export const TICK_MODE_LABELS: Record<string, string> = {
  get s1() { return chatPick("Fast", "快步"); },
  get s2() { return chatPick("Reflect", "反思"); },
  get s3() { return chatPick("Tool", "工具"); },
};
export const EFFORT_LABELS: Record<string, string> = {
  get minimal() { return chatPick("Minimal", "极低"); },
  get low() { return chatPick("Low", "低"); },
  get medium() { return chatPick("Medium", "中"); },
  get high() { return chatPick("High", "高"); },
  get xhigh() { return chatPick("Extra High", "超高"); },
  get max() { return chatPick("Max", "极限"); },
};

const PY_TRACEBACK_RE = /Traceback \(most recent call last\)|",\s*line\s+\d+,\s*in\s+/;
const PY_FRAME_LINE_RE = /^(?:File "|Traceback \(most recent call last\))|",\s*line\s+\d+,\s*in\s+/;
const PY_CARET_LINE_RE = /^[\s~^]+$/;
const PRESET_LABEL_RE =
  /^(?:(?:点击|双击|长按|悬停)\s*\(|点击「|双击「|长按「|悬停「|反思：|正在反思规划|返回上一页|返回桌面|回车确认|等待页面加载|坐标点击|双击坐标|悬停目标|拖拽操作|滚动页面|输入文本|清空文本|确认步骤完成|启动应用|重启应用|打开目标链接|登录账号|切换环境泳道|执行组合操作|调用工具|导入 Cookie|注入请求头|启用接口 Mock|定位页面元素|任务无法达成|步骤失败)/;
const PRESS_ACTION_RE = /^press[\s_]+(back|home|enter)$/i;
const MODEL_PROVIDER_PREFIX_RE = /^(?:openai|anthropic|deepseek|ollama)\//gi;
const COMPILING_EFFORT_SUFFIX_RE =
  /\s*[·•]\s*(?:off|minimal|low|medium|high|xhigh|max)\s*思考(?:\s*(?:\.{3,}|…))?/gi;
const TOKEN_BUDGET_DETAIL_RE = /上限\s*\d+\s*tokens|\btokens\b/i;

const FIXED_VERBS: Record<string, () => string> = {
  xy: () => chatPick("Tap coordinates", "坐标点击"),
  drag: () => chatPick("Drag", "拖拽操作"),
  clear_text: () => chatPick("Clear text", "清空文本"),
  enter: () => chatPick("Press Enter", "回车确认"),
  back: () => chatPick("Go back", "返回上一页"),
  home: () => chatPick("Go home", "返回桌面"),
  press_back: () => chatPick("Go back", "返回上一页"),
  "press back": () => chatPick("Go back", "返回上一页"),
  press_home: () => chatPick("Go home", "返回桌面"),
  "press home": () => chatPick("Go home", "返回桌面"),
  press_enter: () => chatPick("Press Enter", "回车确认"),
  "press enter": () => chatPick("Press Enter", "回车确认"),
  wait: () => chatPick("Wait for page", "等待页面加载"),
  done: () => chatPick("Step complete", "确认步骤完成"),
  unreachable: () => chatPick("Goal unreachable", "任务无法达成"),
  fail: () => chatPick("Step failed", "步骤失败"),
  launch: () => chatPick("Launch app", "启动应用"),
  relaunch: () => chatPick("Relaunch app", "重启应用"),
  open_url: () => chatPick("Open URL", "打开目标链接"),
  login: () => chatPick("Sign in", "登录账号"),
  login_password: () => chatPick("Sign in", "登录账号"),
  swimlane: () => chatPick("Switch environment", "切换环境泳道"),
  seq: () => chatPick("Action sequence", "执行组合操作"),
};

export const stripInconclusiveSuffix = (raw?: string | null): string =>
  (raw ?? "").replace(/\s*(?:[·•]\s*|\(\s*|（\s*)?INCONCLUSIVE\s*(?:\)|）)?/gi, "").trim();

export const normalizeChineseEllipsis = (raw: string): string => raw.replace(/\.{3,}/g, "…");

export function formatRunErrorText(raw: string): string {
  const trimmed = raw.trim();
  if (/parent_stdin_eof/i.test(trimmed)) return chatPick("Stopped by user", "已手动停止");
  if (!trimmed || !PY_TRACEBACK_RE.test(trimmed)) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line || PY_FRAME_LINE_RE.test(line) || PY_CARET_LINE_RE.test(line)) continue;
    return line;
  }
  return trimmed;
}

export function dedupeActionText(raw: string): string {
  return raw
    .replace(/(点击|双击|长按|悬停)「\1\s*(\([^」]+\))」/g, "$1 $2")
    .replace(/(点击|双击|长按|悬停)「\1「([^」]+)」」/g, "$1「$2」")
    .replace(/(点击|双击|长按|悬停)「\1\s+([^」]+)」/g, "$1「$2」");
}

export function normalizeLiveLine(raw: string): string {
  return normalizeChineseEllipsis(dedupeActionText(raw.trim()))
    .replace(/^(?:\[\s*)?S(\d+)\s*\/\s*(\d+)(?:\s*\])?\s*(?:[·•:-]\s*)?/i, (_, a, b) => chatPick(`Step ${a}/${b} · `, `第 ${a}/${b} 步 · `))
    .replace(/^(?:\[\s*)?S(\d+)(?:\s*\])?\s*[·•]\s*/i, (_, a) => chatPick(`Step ${a} · `, `第 ${a} 步 · `))
    .replace(/\bpress[\s_]+back\b/gi, () => chatPick("Go back", "返回上一页"))
    .replace(/\bpress[\s_]+home\b/gi, () => chatPick("Go home", "返回桌面"))
    .replace(/\bpress[\s_]+enter\b/gi, () => chatPick("Press Enter", "回车确认"));
}

export function formatActionLabel(verb: string, summary: string): string {
  const v = verb.trim().toLowerCase();
  const cleaned = normalizeChineseEllipsis(
    dedupeActionText(
      summary
        .replace(/\[\d+\]\s*/g, "")
        .replace(/^(?:\[\s*)?S\d+(?:\s*\/\s*\d+)?(?:\s*\])?\s*(?:[·•:\-]\s*)?/i, "")
        .trim(),
    ),
  );
  if (PRESET_LABEL_RE.test(cleaned)) return cleaned;
  const pressMatch = PRESS_ACTION_RE.exec(cleaned);
  if (pressMatch) return FIXED_VERBS[pressMatch[1]!.toLowerCase()]!();
  if ((v === "press" || v === "key" || v === "press_key") && /^(?:back|home|enter)$/i.test(cleaned)) {
    return FIXED_VERBS[cleaned.toLowerCase()]!();
  }
  if (/^(?:click|tap)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return chatPick("Tap coordinates", "坐标点击");
  if (/^double_click\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return chatPick("Double-click coordinates", "双击坐标");
  if (/^long_press\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return chatPick("Long-press coordinates", "长按坐标");
  const target = cleaned.toLowerCase() === v ? "" : cleaned;
  const short = target.length > 14 ? `${target.slice(0, 13)}…` : target;
  const isUp = /up|上/i.test(cleaned);
  const isDown = /down|下/i.test(cleaned);
  if (v === "tap" || v === "click") return short ? chatPick(`Click "${short}"`, `点击「${short}」`) : chatPick("Tap coordinates", "坐标点击");
  if (v === "double_click") return short ? chatPick(`Double-click "${short}"`, `双击「${short}」`) : chatPick("Double-click coordinates", "双击坐标");
  if (v === "long_press") return short ? chatPick(`Long-press "${short}"`, `长按「${short}」`) : chatPick("Long-press target", "长按目标");
  if (v === "scroll") return isUp ? chatPick("Scroll up", "向上滚动") : isDown ? chatPick("Scroll down", "向下滚动") : chatPick("Scroll page", "滚动页面");
  if (v === "swipe") {
    return /left|左/i.test(cleaned)
      ? chatPick("Swipe left", "向左滑动")
      : /right|右/i.test(cleaned)
        ? chatPick("Swipe right", "向右滑动")
        : isUp ? chatPick("Swipe up", "向上滑动") : isDown ? chatPick("Swipe down", "向下滑动") : chatPick("Swipe page", "滑动页面");
  }
  if (v === "type") return short ? chatPick(`Type "${short}"`, `输入「${short}」`) : chatPick("Type text", "输入文本");
  if (v === "app_tool") return short ? chatPick(`Tool "${short}"`, `调用工具「${short}」`) : chatPick("Call tool", "调用工具");
  if (v === "reflect") {
    const r = cleaned.replace(/^reflect\s*[:：]?\s*/i, "").trim();
    if (!r || r.toLowerCase() === "reflect") return chatPick("Planning next step", "正在反思规划");
    const n = r.toLowerCase() === "done" ? chatPick("Stage complete", "确认本阶段已完成") : r;
    const truncated = n.length > 48 ? `${n.slice(0, 47)}…` : n;
    return chatPick(`Reflect: ${truncated}`, `反思：${truncated}`);
  }
  return FIXED_VERBS[v]?.() ?? (short || v);
}

export const formatTickDurationMs = (ms?: number | null): string | null =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 && Math.round(ms) > 0 ? `${Math.round(ms)}ms` : null;

export function formatCompilingHeadline(raw?: string | null, fallback?: string): string {
  const fb = fallback ?? chatPick("Parsing steps and assertions…", "正在解析用例步骤与断言结构…");
  const src = (raw ?? "").trim();
  if (!src) return fb;
  const hadEllipsis = /(?:\.{3,}|…)\s*$/.test(src);
  const cleaned = normalizeChineseEllipsis(
    src.replace(MODEL_PROVIDER_PREFIX_RE, "").replace(COMPILING_EFFORT_SUFFIX_RE, ""),
  )
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return fb;
  return hadEllipsis && !cleaned.endsWith("…") ? `${cleaned}…` : cleaned;
}

export function formatCompilingDetail(raw?: string | null): string | null {
  const src = (raw ?? "").trim();
  if (!src) return null;
  if (TOKEN_BUDGET_DETAIL_RE.test(src)) return chatPick("Parsing actions and assertions…", "正在解析操作步骤与断言…");
  return normalizeChineseEllipsis(src.replace(MODEL_PROVIDER_PREFIX_RE, "")).replace(/\s{2,}/g, " ").trim() || null;
}

export function formatEffortBadge(raw?: string | null): string | null {
  const effort = (raw ?? "").trim().toLowerCase();
  if (!effort || effort === "none" || effort === "off") return null;
  const label = EFFORT_LABELS[effort] ?? effort;
  return chatPick(`${label} thinking`, `${label}思考`);
}
