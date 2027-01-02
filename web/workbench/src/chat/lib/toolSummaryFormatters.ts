import { chatPick } from "./chatI18n.ts";
import { safeImageUrl } from "./safeUrl.ts";
import type { SwiftToolCallItem } from "../types.ts";

const NEEDS_INPUT_TEXT_RE = /\bNEEDS_INPUT\b/i;
const IMAGE_PLACEHOLDER_RE = /\[image[:/][a-z0-9.+-]+\]/gi;
const CHAT_MEDIA_URL_RE = /\/chat-media\/[^\s"'`<>()[\]]+/;
const RASTER_DATA_URL_IN_TEXT_RE = /data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+/i;
const RAW_PARAM_KEY_LIST_RE = /^[a-z_][a-z0-9_]*(?:\s*,\s*[a-z_][a-z0-9_]*)+$/i;
const ABS_POSIX_PATH_RE = /(?:^|(?<=[\s"'`(=:]))\/(?:[A-Za-z0-9._-]+\/){2,}([A-Za-z0-9._-]+(?:\.[A-Za-z0-9]{1,8})?)/g;
const USER_ANSWERED_RE = /^User answered:\s*([\s\S]*)$/i;

export function parseJsonArgs(raw?: string | null): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function clampLabel(raw: string, max = 38): string {
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function pickStr(rec: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!rec) return null;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function humanizeActionSlug(slug: string): string {
  const words = slug.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!words) return chatPick("Tool call", "工具调用");
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

export function stripOspToolPrefix(toolName: string): string {
  const clean = (toolName ?? "").trim();
  const match = /^osp_[a-z0-9]+_(?:cdp_|adb_|vnc_|ios_|web_|desktop_)?([a-z0-9_]+)$/i.exec(clean);
  if (match?.[1]) return match[1].toLowerCase();
  const fallback = /^osp_[a-z0-9_]+?_([a-z0-9]+(?:_[a-z0-9]+){0,2})$/i.exec(clean);
  return fallback?.[1] ? fallback[1].toLowerCase() : clean.toLowerCase();
}

export function isNeedsInputText(raw?: string | null): boolean {
  return typeof raw === "string" && NEEDS_INPUT_TEXT_RE.test(raw);
}

export function isAskUserConfirmationPause(item: Pick<SwiftToolCallItem, "toolName" | "status" | "phase" | "outputPreview">): boolean {
  if ((item.toolName ?? "").trim().toLowerCase() !== "ask_user") return false;
  return item.status === "running" || item.phase === "needs_input" || isNeedsInputText(item.outputPreview);
}

export function stripHostFilesystemPaths(text: string): string {
  if (!text) return "";
  return text
    .replace(IMAGE_PLACEHOLDER_RE, "")
    .replace(ABS_POSIX_PATH_RE, (_match, fileName: string) => fileName)
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function extractToolImageUrl(item: Pick<SwiftToolCallItem, "mediaUrl" | "outputPreview">): string | null {
  const direct = safeImageUrl(item.mediaUrl);
  if (direct) return direct;
  const output = item.outputPreview ?? "";
  if (!output) return null;
  const chatMedia = CHAT_MEDIA_URL_RE.exec(output)?.[0];
  if (chatMedia) {
    const safe = safeImageUrl(chatMedia);
    if (safe) return safe;
  }
  const dataUrl = RASTER_DATA_URL_IN_TEXT_RE.exec(output)?.[0];
  if (dataUrl) {
    const safe = safeImageUrl(dataUrl);
    if (safe) return safe;
  }
  return null;
}

export function formatHumanOspTool(
  toolName: string,
  argsSummary?: string | null,
  argsJson?: string | null,
): { readonly label: string; readonly summary: string } | null {
  const rawName = (toolName ?? "").trim();
  const lower = rawName.toLowerCase();
  const args = parseJsonArgs(argsJson);
  const rawSum = (argsSummary ?? "").trim();
  const hideRawParamKeys = RAW_PARAM_KEY_LIST_RE.test(rawSum);

  if (lower === "device_control") {
    const action = (pickStr(args, ["action", "type", "op"]) ?? rawSum).toLowerCase();
    const targetText = pickStr(args, ["text", "value", "input"]);
    const url = pickStr(args, ["url"]);
    if (action === "input" || action === "type" || action === "fill" || action === "input_text") {
      if (targetText) {
        return {
          label: chatPick("Click / Type text", "点击 / 输入文本"),
          summary: `"${clampLabel(targetText, 28)}"`,
        };
      }
      return { label: chatPick("Click / Type text", "点击 / 输入文本"), summary: "" };
    }
    if (action === "tap" || action === "click") {
      return { label: chatPick("Tap / Click", "点击屏幕"), summary: "" };
    }
    if ((action === "open_url" || action === "navigate") && url) {
      return { label: chatPick("Open URL", "打开链接"), summary: clampLabel(stripHostFilesystemPaths(url), 36) };
    }
    return null;
  }

  const normalized = stripOspToolPrefix(rawName);
  const isOspPrefixed = lower.startsWith("osp_");
  if (!isOspPrefixed && !["locate_elements", "locate_element", "get_page_text", "read_page_text", "navigate", "set_http_mock", "clear_http_mock", "eval_console_errors", "list_tabs"].includes(normalized)) {
    return null;
  }

  if (normalized === "locate_elements" || normalized === "locate_element") {
    const q = pickStr(args, ["text", "query", "label", "selector", "name", "role"]);
    if (q) {
      const short = clampLabel(q, 26);
      return { label: chatPick(`Locate "${short}"`, `定位元素 "${short}"`), summary: "" };
    }
    return { label: chatPick("Locate elements", "定位页面元素"), summary: "" };
  }
  if (normalized === "get_page_text" || normalized === "read_page_text" || normalized === "extract_text") {
    return { label: chatPick("Read page text", "读取页面文本"), summary: "" };
  }
  if (normalized === "navigate" || normalized === "open_url" || normalized === "goto") {
    const url = pickStr(args, ["url", "href"]) ?? (!hideRawParamKeys ? rawSum : null);
    return {
      label: chatPick("Open URL", "打开页面"),
      summary: url ? clampLabel(url, 36) : "",
    };
  }
  if (normalized === "set_http_mock" || normalized === "mock_http" || normalized === "http_mock") {
    const pattern = pickStr(args, ["urlPattern", "url_pattern", "pattern", "path", "url"]);
    return {
      label: chatPick("Set HTTP mock", "配置接口 Mock"),
      summary: pattern ? clampLabel(pattern, 32) : "",
    };
  }
  if (normalized === "clear_http_mock" || normalized === "reset_http_mock") {
    return { label: chatPick("Clear HTTP mock", "清除接口 Mock"), summary: "" };
  }
  if (normalized === "eval_console_errors" || normalized === "get_console_errors") {
    return { label: chatPick("Check console errors", "检查控制台报错"), summary: "" };
  }
  if (normalized === "list_tabs" || normalized === "get_tabs") {
    return { label: chatPick("List tabs", "查看标签页"), summary: "" };
  }
  if (normalized === "switch_tab") {
    return { label: chatPick("Switch tab", "切换标签页"), summary: "" };
  }
  if (normalized === "new_tab") {
    return { label: chatPick("New tab", "新建标签页"), summary: "" };
  }
  if (normalized === "close_tab") {
    return { label: chatPick("Close tab", "关闭标签页"), summary: "" };
  }
  if (normalized === "sync_cookies" || normalized === "set_cookie" || normalized === "set_cookies" || normalized === "import_cookies") {
    return { label: chatPick("Sync cookies", "同步 Cookie"), summary: "" };
  }
  if (normalized === "clear_cookies") {
    return { label: chatPick("Clear cookies", "清理 Cookie"), summary: "" };
  }
  if (normalized === "click" || normalized === "tap") {
    const target = pickStr(args, ["text", "label", "selector"]);
    return {
      label: target ? chatPick(`Click "${clampLabel(target, 24)}"`, `点击 "${clampLabel(target, 24)}"`) : chatPick("Click element", "点击元素"),
      summary: "",
    };
  }
  if (normalized === "type" || normalized === "input" || normalized === "fill") {
    const text = pickStr(args, ["text", "value"]);
    return {
      label: text ? chatPick(`Type "${clampLabel(text, 24)}"`, `输入 "${clampLabel(text, 24)}"`) : chatPick("Type text", "输入文本"),
      summary: "",
    };
  }
  if (normalized === "screenshot" || normalized === "capture_screen") {
    return { label: chatPick("Capture screen", "截取画面"), summary: "" };
  }
  const cleanSummary = hideRawParamKeys ? "" : stripHostFilesystemPaths(rawSum);
  return {
    label: humanizeActionSlug(normalized),
    summary: cleanSummary ? clampLabel(cleanSummary, 34) : "",
  };
}

export function formatUserReplyDisplay(text: string): string {
  const match = USER_ANSWERED_RE.exec(text.trim());
  if (!match) return text;
  const raw = (match[1] ?? "").trim();
  const [answerLine, ...restLines] = raw.split(/\r?\n/);
  const ans = (answerLine ?? "").trim();
  const low = ans.toLowerCase();
  const localizedAns =
    low === "yes" ? chatPick("yes", "是")
      : low === "no" ? chatPick("no", "否")
        : ans;
  const head = chatPick(`User replied: ${localizedAns}`, `用户回复：${localizedAns}`);
  const rest = restLines.join("\n").trim();
  return rest ? `${head}\n\n${rest}` : head;
}

export function parseSingleLineJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  if (trimmed.length < 4 || trimmed.length > 32_000) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    return Object.keys(rec).length > 0 ? rec : null;
  } catch {
    return null;
  }
}

export function collapseAppTransitions(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean) continue;
    if (out[out.length - 1] !== clean) out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

export function hasMultipleDistinctApps(transitions?: readonly string[] | null): boolean {
  if (!Array.isArray(transitions) || transitions.length < 2) return false;
  return new Set(transitions.map((s) => s.trim()).filter(Boolean)).size >= 2;
}
