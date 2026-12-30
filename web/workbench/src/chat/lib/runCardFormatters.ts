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

const FIXED_VERBS: Record<string, string> = {
  xy: "坐标点击", drag: "拖拽操作", clear_text: "清空文本", enter: "回车确认",
  back: "返回上一页", home: "返回桌面", press_back: "返回上一页", "press back": "返回上一页",
  press_home: "返回桌面", "press home": "返回桌面", press_enter: "回车确认", "press enter": "回车确认",
  wait: "等待页面加载", done: "确认步骤完成", unreachable: "任务无法达成", fail: "步骤失败",
  launch: "启动应用", relaunch: "重启应用", open_url: "打开目标链接", login: "登录账号",
  login_password: "登录账号", swimlane: "切换环境泳道", seq: "执行组合操作",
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
    .replace(/^(?:\[\s*)?S(\d+)\s*\/\s*(\d+)(?:\s*\])?\s*(?:[·•:-]\s*)?/i, "第 $1/$2 步 · ")
    .replace(/^(?:\[\s*)?S(\d+)(?:\s*\])?\s*[·•]\s*/i, "第 $1 步 · ")
    .replace(/\bpress[\s_]+back\b/gi, "返回上一页")
    .replace(/\bpress[\s_]+home\b/gi, "返回桌面")
    .replace(/\bpress[\s_]+enter\b/gi, "回车确认");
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
  if (pressMatch) return FIXED_VERBS[pressMatch[1]!.toLowerCase()]!;
  if ((v === "press" || v === "key" || v === "press_key") && /^(?:back|home|enter)$/i.test(cleaned)) {
    return FIXED_VERBS[cleaned.toLowerCase()]!;
  }
  if (/^(?:click|tap)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return "坐标点击";
  if (/^double_click\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return "双击坐标";
  if (/^long_press\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/i.test(cleaned)) return "长按坐标";
  const target = cleaned.toLowerCase() === v ? "" : cleaned;
  const short = target.length > 14 ? `${target.slice(0, 13)}…` : target;
  const dir = (a: string, b: string) => (/up|上/i.test(cleaned) ? `向上${a}` : /down|下/i.test(cleaned) ? `向下${a}` : b);
  if (v === "tap" || v === "click") return short ? `点击「${short}」` : "坐标点击";
  if (v === "double_click") return short ? `双击「${short}」` : "双击坐标";
  if (v === "long_press") return short ? `长按「${short}」` : "长按目标";
  if (v === "scroll") return dir("滚动", "滚动页面");
  if (v === "swipe") return /left|左/i.test(cleaned) ? "向左滑动" : /right|右/i.test(cleaned) ? "向右滑动" : dir("滑动", "滑动页面");
  if (v === "type") return short ? `输入「${short}」` : "输入文本";
  if (v === "app_tool") return short ? `调用工具「${short}」` : "调用工具";
  if (v === "reflect") {
    const r = cleaned.replace(/^reflect\s*[:：]?\s*/i, "").trim();
    if (!r || r.toLowerCase() === "reflect") return "正在反思规划";
    const n = r.toLowerCase() === "done" ? "确认本阶段已完成" : r;
    return `反思：${n.length > 48 ? `${n.slice(0, 47)}…` : n}`;
  }
  return FIXED_VERBS[v] ?? (short || v);
}

export const formatTickDurationMs = (ms?: number | null): string | null =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 && Math.round(ms) > 0 ? `${Math.round(ms)}ms` : null;

export function formatCompilingHeadline(raw?: string | null, fallback = "正在解析用例步骤与断言结构…"): string {
  const src = (raw ?? "").trim();
  if (!src) return fallback;
  const hadEllipsis = /(?:\.{3,}|…)\s*$/.test(src);
  const cleaned = normalizeChineseEllipsis(
    src.replace(MODEL_PROVIDER_PREFIX_RE, "").replace(COMPILING_EFFORT_SUFFIX_RE, ""),
  )
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return hadEllipsis && !cleaned.endsWith("…") ? `${cleaned}…` : cleaned;
}

export function formatCompilingDetail(raw?: string | null): string | null {
  const src = (raw ?? "").trim();
  if (!src) return null;
  if (TOKEN_BUDGET_DETAIL_RE.test(src)) return "正在解析操作步骤与断言…";
  return normalizeChineseEllipsis(src.replace(MODEL_PROVIDER_PREFIX_RE, "")).replace(/\s{2,}/g, " ").trim() || null;
}

export function formatEffortBadge(raw?: string | null): string | null {
  const effort = (raw ?? "").trim().toLowerCase();
  if (!effort || effort === "none" || effort === "off") return null;
  const zh = EFFORT_LABELS[effort];
  return zh ? `${zh}思考` : `${effort}思考`;
}
