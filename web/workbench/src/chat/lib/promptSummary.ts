export const LONG_PROMPT_MAX_LINES = 6;
export const LONG_PROMPT_MAX_CHARS = 260;

export interface PromptSummary {
  isLong: boolean;
  lineCount: number;
  charCount: number;
  title: string;
  envBadge: string | null;
  stepCount: number | null;
  previewLines: string[];
}

const STOP = new Set([
  "env",
  "lane",
  "ios",
  "android",
  "web",
  "desktop",
  "harmony",
  "harmonyos",
  "http",
  "https",
  "true",
  "false",
  "null",
  "none",
  "or",
  "and",
  "case",
  "test",
  "app",
]);
const STEP_RE =
  /^\s*(?:\d{1,3}\s*[.、)）]\s*\S|(?:第\s*\d{1,3}\s*步|步骤\s*\d{1,3}|Step\s*\d{1,3})\s*[:：.、\s]\s*\S)/i;
const CONFIG_HEADER_RE =
  /^(?:前置配置|前置条件|环境配置|背景说明|配置说明|测试配置|前置说明)\s*[:：]?$/;
const SECTION_HEADER_RE =
  /^(?:执行步骤|测试步骤|操作步骤|验收步骤|步骤说明|用例步骤)\s*[:：]?$/;
const isGenericHeader = (s: string) => CONFIG_HEADER_RE.test(s) || SECTION_HEADER_RE.test(s);
const CONFIG_LINE_RE =
  /^(?:视口|viewport|cookie|cookies|cookiesFile|请求头|headers?|headersFile|mock|httpMockFiles|环境|泳道|lane|账号|密码|登录|token|url)\s*[:：=]/i;
const BULLET_LINE_RE = /^\s*[-*•·]\s+/;
const normText = (s: string) => (s || "").replace(/\r\n?/g, "\n").trim();
const stripMd = (s: string) =>
  s
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*•·]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\.{3,}/g, "…")
    .replace(/\s+/g, " ")
    .trim();
const sanitizeLane = (t: string) => t.trim().replace(/[),.;:，。；：）\]}]+$/g, "");
const validLane = (t?: string | null): t is string => {
  if (!t) return false;
  const c = sanitizeLane(t);
  return (
    c.length >= 2 &&
    c.length <= 48 &&
    /[a-zA-Z]/.test(c) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(c) &&
    !STOP.has(c.toLowerCase())
  );
};
const trunc = (s: string, max: number) => {
  if (s.length <= max) return s;
  const sl = s.slice(0, max),
    b = Math.max(
      sl.lastIndexOf("。"),
      sl.lastIndexOf("；"),
      sl.lastIndexOf("！"),
      sl.lastIndexOf("？"),
    );
  return b >= Math.floor(max * 0.45)
    ? sl.slice(0, b + 1).trim()
    : `${s.slice(0, max - 1).replace(/[.…\s]+$/, "")}…`;
};

export function detectEnvBadge(_text: string): string | null {
  return null;
}

export const isLongPromptText = (text: string): boolean => {
  const n = normText(text);
  return Boolean(
    n && (n.split("\n").length > LONG_PROMPT_MAX_LINES || n.length > LONG_PROMPT_MAX_CHARS),
  );
};

export function extractPromptSummary(text: string): PromptSummary {
  const n = normText(text);
  if (!n)
    return {
      isLong: false,
      lineCount: 0,
      charCount: 0,
      title: "",
      envBadge: null,
      stepCount: null,
      previewLines: [],
    };
  const lines = n.split("\n");
  let title = "长用例任务",
    titleIdx = -1,
    inFence = false,
    stepCount = 0,
    skippingConfigBlock = false,
    fallbackTitle = "",
    fallbackTitleIdx = -1;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    if (/^#{1,6}\s+\S/.test(lines[i]!.trim())) {
      const c = stripMd(lines[i]!);
      if (c && !isGenericHeader(c) && !CONFIG_LINE_RE.test(c)) {
        title = trunc(c, 48);
        titleIdx = i;
        break;
      }
    }
  }
  const previewLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const raw = line.trim();
    if (/^```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (STEP_RE.test(raw)) stepCount++;
    if (!raw || /^[-*_]{3,}$/.test(raw)) continue;
    let c = stripMd(raw);
    if (CONFIG_HEADER_RE.test(c)) {
      skippingConfigBlock = true;
      continue;
    }
    if (SECTION_HEADER_RE.test(c)) {
      skippingConfigBlock = false;
      continue;
    }
    if (skippingConfigBlock && titleIdx < 0) {
      if (BULLET_LINE_RE.test(line) || CONFIG_LINE_RE.test(c)) {
        if (c && !fallbackTitle) {
          fallbackTitle = c;
          fallbackTitleIdx = i;
        }
        continue;
      }
      skippingConfigBlock = false;
    }
    if (titleIdx < 0) {
      if (CONFIG_LINE_RE.test(c)) {
        if (c && !fallbackTitle) {
          fallbackTitle = c;
          fallbackTitleIdx = i;
        }
        continue;
      }
      c =
        c.replace(/^(?:用例名称|测试用例|用例标题|标题|任务名称|场景)\s*[:：]\s*/, "").trim() || c;
      if (c && !isGenericHeader(c)) {
        title = trunc(c, 48);
        titleIdx = i;
        continue;
      }
    }
    if (i !== titleIdx && c && c !== title && previewLines.length < 2)
      previewLines.push(c.length > 120 ? `${c.slice(0, 119).replace(/[.…\s]+$/, "")}…` : c);
  }
  if (titleIdx < 0 && fallbackTitle) {
    title = trunc(fallbackTitle, 48);
    titleIdx = fallbackTitleIdx;
  }
  if (!previewLines.length && titleIdx >= 0) {
    const full = stripMd(lines[titleIdx] ?? ""),
      pfx = title.endsWith("…") ? title.slice(0, -1) : title;
    if (full.length > pfx.length + 6) {
      const rem = full
        .slice(pfx.length)
        .replace(/^[，,、；;：:\s]+/, "")
        .trim();
      if (rem) previewLines.push(rem.length > 120 ? `${rem.slice(0, 119).replace(/[.…\s]+$/, "")}…` : rem);
    }
  }
  return {
    isLong: lines.length > LONG_PROMPT_MAX_LINES || n.length > LONG_PROMPT_MAX_CHARS,
    lineCount: lines.length,
    charCount: n.length,
    title,
    envBadge: detectEnvBadge(n),
    stepCount: stepCount >= 2 ? stepCount : null,
    previewLines,
  };
}
