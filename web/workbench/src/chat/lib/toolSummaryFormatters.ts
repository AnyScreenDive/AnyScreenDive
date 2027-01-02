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
const ERROR_CODE_TAG_RE = /\[errorCode=([A-Z0-9_]+)(?:\s+outcomeUnknown=(true|false))?\]\s*/i;
const HINT_PREFIX_RE = /(?:^|\s)hint:\s*/i;
const NOISY_ANDROID_DUMP_RE = /\b(?:Window\{|ActivityRecord\{|mCurrentFocus=|mFocusedApp=|dumpsys\b)/;

const CANONICAL_OSP_TOOL_NAMES = [
  "get_foreground_app",
  "get_clipboard",
  "set_clipboard",
  "install_app",
  "open_app",
  "stop_app",
  "list_installed_apps",
  "adb_shell_info",
  "page_diagnostics",
  "locate_elements",
  "locate_element",
  "get_page_text",
  "read_page_text",
  "extract_text",
  "http_count",
  "clear_network_log",
  "seed_storage",
  "set_headers",
  "set_file_input",
  "set_http_mock",
  "clear_http_mock",
  "mock_http",
  "http_mock",
  "reset_http_mock",
  "eval_console_errors",
  "get_console_errors",
  "list_tabs",
  "get_tabs",
  "switch_tab",
  "new_tab",
  "close_tab",
  "resize_viewport",
  "history_back",
  "history_forward",
  "sync_cookies",
  "set_cookies",
  "set_cookie",
  "import_cookies",
  "clear_cookies",
  "clipboard_paste",
  "send_shortcut",
  "reconnect",
  "capture_screen",
  "open_url",
  "navigate",
  "goto",
  "back",
  "forward",
  "click",
  "tap",
  "type",
  "input",
  "fill",
  "screenshot",
] as const;

const CANONICAL_OSP_SUFFIX_RE = new RegExp(
  `^osp_[a-z0-9_]+?_(${CANONICAL_OSP_TOOL_NAMES.join("|")})$`,
  "i",
);

const READ_ONLY_OSP_PROBE_RE = /^osp_[a-z0-9_]+_(?:(?:get|list)_[a-z0-9_]+|adb_shell_info|page_diagnostics|http_count)$/i;
const READ_ONLY_PROBE_BARE_NAMES = new Set([
  "get_foreground_app",
  "get_clipboard",
  "list_installed_apps",
  "adb_shell_info",
  "page_diagnostics",
  "http_count",
  "get_page_text",
  "read_page_text",
  "list_tabs",
  "get_tabs",
  "eval_console_errors",
  "get_console_errors",
]);

const ANDROID_AND_APP_TOOL_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  get_foreground_app: ["Check foreground app", "检查前台应用"],
  get_clipboard: ["Read clipboard", "读取剪贴板"],
  set_clipboard: ["Write clipboard", "写入剪贴板"],
  open_app: ["Open app", "打开应用"],
  stop_app: ["Close app", "关闭应用"],
  list_installed_apps: ["List installed apps", "查询已装应用"],
  adb_shell_info: ["Read device info", "读取设备信息"],
};

const KNOWN_DIRECT_TOOLS = new Set([
  ...Object.keys(ANDROID_AND_APP_TOOL_LABELS),
  "install_app",
  "http_count",
  "clear_network_log",
  "seed_storage",
  "set_headers",
  "set_file_input",
  "page_diagnostics",
  "clipboard_paste",
  "send_shortcut",
  "reconnect",
  "back",
  "history_back",
  "forward",
  "history_forward",
  "resize_viewport",
  "locate_elements",
  "locate_element",
  "get_page_text",
  "read_page_text",
  "navigate",
  "set_http_mock",
  "clear_http_mock",
  "eval_console_errors",
  "list_tabs",
]);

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
  const canonical = CANONICAL_OSP_SUFFIX_RE.exec(clean);
  if (canonical?.[1]) return canonical[1].toLowerCase();
  const match = /^osp_[a-z0-9]+_(?:usb_android_|android_|chrome_cdp_|cdp_|adb_|vnc_|ios_|web_|desktop_)?([a-z0-9_]+)$/i.exec(clean);
  if (match?.[1]) return match[1].toLowerCase();
  const fallback = /^osp_[a-z0-9_]+?_([a-z0-9]+(?:_[a-z0-9]+){0,2})$/i.exec(clean);
  return fallback?.[1] ? fallback[1].toLowerCase() : clean.toLowerCase();
}

export function isReadOnlyOspProbeTool(toolName?: string | null): boolean {
  const clean = (toolName ?? "").trim().toLowerCase();
  if (!clean) return false;
  return READ_ONLY_OSP_PROBE_RE.test(clean) || READ_ONLY_PROBE_BARE_NAMES.has(clean);
}

export function stripToolErrorMetadataPrefix(text: string): string {
  if (!text) return "";
  return text
    .replace(ERROR_CODE_TAG_RE, "")
    .replace(HINT_PREFIX_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export interface ProbeFallbackInfo {
  readonly errorCode: string;
  readonly label: string;
}

export function describeProbeFallback(
  item: Pick<SwiftToolCallItem, "toolName" | "status" | "outputPreview">,
): ProbeFallbackInfo | null {
  if (item.status !== "error" || !isReadOnlyOspProbeTool(item.toolName)) return null;
  const out = (item.outputPreview ?? "").trim();
  if (!out) return null;
  const tagMatch = ERROR_CODE_TAG_RE.exec(out);
  const tagOutcomeUnknown = tagMatch?.[2]?.toLowerCase();
  if (tagOutcomeUnknown === "true") return null;
  let errorCode = tagMatch?.[1]?.toUpperCase() ?? "";
  if (!errorCode && (out.startsWith("{") || out.startsWith("["))) {
    const parsed = parseSingleLineJsonObject(out);
    if (parsed) {
      if (parsed.outcomeUnknown === true) return null;
      if (typeof parsed.errorCode === "string" && parsed.errorCode.trim()) {
        errorCode = parsed.errorCode.trim().toUpperCase();
      }
    }
  }
  if (!errorCode) {
    if (/\bCLIPBOARD_UNAVAILABLE\b/i.test(out)) errorCode = "CLIPBOARD_UNAVAILABLE";
    else if (/\bCAPABILITY_UNSUPPORTED\b/i.test(out)) errorCode = "CAPABILITY_UNSUPPORTED";
  }
  if (errorCode === "CLIPBOARD_UNAVAILABLE") {
    return {
      errorCode,
      label: chatPick("Clipboard empty, falling back to screen", "剪贴板暂无同步内容，已回退视觉读取"),
    };
  }
  if (errorCode === "CAPABILITY_UNSUPPORTED") {
    return {
      errorCode,
      label: chatPick("Capability unsupported, using screen flow", "该能力暂不支持，已回退视觉操作"),
    };
  }
  return null;
}

export function isNoisyRawToolOutput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (NOISY_ANDROID_DUMP_RE.test(trimmed)) return true;
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

export function extractCrispToolSummary(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const candidate = pickStr(rec, ["summary", "component", "packageName", "package", "message", "error"]);
    return candidate ? stripToolErrorMetadataPrefix(candidate) : null;
  } catch {
    return null;
  }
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

export function extractSafeFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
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
  if (!isOspPrefixed && !KNOWN_DIRECT_TOOLS.has(normalized)) {
    return null;
  }

  const appToolLabel = Object.hasOwn(ANDROID_AND_APP_TOOL_LABELS, normalized)
    ? ANDROID_AND_APP_TOOL_LABELS[normalized]
    : undefined;
  if (appToolLabel) {
    const appTarget = normalized === "open_app" || normalized === "stop_app"
      ? (pickStr(args, ["appName", "app", "packageName", "package", "bundleId"]) ?? (!hideRawParamKeys ? rawSum : null))
      : null;
    return {
      label: chatPick(...appToolLabel),
      summary: appTarget ? clampLabel(stripHostFilesystemPaths(appTarget), 32) : "",
    };
  }

  if (normalized === "install_app") {
    const rawApk = pickStr(args, ["apkPath", "apk_path", "apk", "path", "file"]) ?? (!hideRawParamKeys ? rawSum : null);
    const safeApk = rawApk ? extractSafeFileName(rawApk) : "";
    return {
      label: chatPick("Install app", "安装应用"),
      summary: safeApk ? clampLabel(safeApk, 32) : "",
    };
  }
  if (normalized === "http_count") {
    const method = pickStr(args, ["method"])?.toUpperCase() ?? "";
    const pattern = pickStr(args, ["urlPattern", "url_pattern", "pattern", "url"]);
    const statusNum = args && typeof args.status === "number" && Number.isFinite(args.status) ? String(args.status) : "";
    const parts = [method, pattern ?? "", statusNum].filter(Boolean);
    const summary = parts.length > 0
      ? clampLabel(parts.join(" "), 38)
      : !hideRawParamKeys && rawSum
        ? clampLabel(stripHostFilesystemPaths(rawSum), 34)
        : "";
    return { label: chatPick("Count HTTP requests", "统计 HTTP 请求"), summary };
  }
  if (normalized === "clear_network_log") {
    return { label: chatPick("Clear network log", "清空网络日志"), summary: "" };
  }
  if (normalized === "seed_storage") {
    const origins = Array.isArray(args?.origins) ? args.origins : [];
    const clearOrigins = Array.isArray(args?.clearOrigins)
      ? args.clearOrigins.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    let summary = "";
    if (origins.length === 1 && origins[0] && typeof origins[0] === "object" && !Array.isArray(origins[0])) {
      const origin = pickStr(origins[0] as Record<string, unknown>, ["origin"]);
      summary = origin ? clampLabel(origin, 32) : chatPick("1 origin", "1 个来源");
    } else if (origins.length > 1) {
      summary = chatPick(`${origins.length} origins`, `${origins.length} 个来源`);
    } else if (clearOrigins.length === 1) {
      const target = clampLabel(clearOrigins[0]!, 26);
      summary = chatPick(`Clear ${target}`, `清理 ${target}`);
    } else if (clearOrigins.length > 1) {
      summary = chatPick(`Clear ${clearOrigins.length} origins`, `清理 ${clearOrigins.length} 个来源`);
    }
    return { label: chatPick("Seed web storage", "预置浏览器存储"), summary };
  }
  if (normalized === "set_headers") {
    let headerCount = 0;
    const topHeaders = args?.headers;
    if (topHeaders && typeof topHeaders === "object" && !Array.isArray(topHeaders)) {
      headerCount += Object.keys(topHeaders as Record<string, unknown>).length;
    }
    const rules = Array.isArray(args?.rules) ? args.rules : [];
    for (const rule of rules) {
      if (rule && typeof rule === "object" && !Array.isArray(rule)) {
        const rh = (rule as Record<string, unknown>).headers;
        if (rh && typeof rh === "object" && !Array.isArray(rh)) {
          headerCount += Object.keys(rh as Record<string, unknown>).length;
        }
      }
    }
    const summary = headerCount > 0
      ? chatPick(`${headerCount} header${headerCount === 1 ? "" : "s"}`, `${headerCount} 项请求头`)
      : rules.length > 0
        ? chatPick(`${rules.length} rule${rules.length === 1 ? "" : "s"}`, `${rules.length} 条规则`)
        : "";
    return { label: chatPick("Set request headers", "设置请求头"), summary };
  }
  if (normalized === "set_file_input") {
    const label = chatPick("Upload file", "上传文件");
    const rawFiles = Array.isArray(args?.files)
      ? args.files.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    if (rawFiles.length === 1) {
      const name = extractSafeFileName(rawFiles[0]!);
      return { label, summary: name ? clampLabel(name, 32) : "" };
    }
    if (rawFiles.length > 1) {
      const first = extractSafeFileName(rawFiles[0]!);
      return {
        label,
        summary: first
          ? `${clampLabel(first, 24)} (+${rawFiles.length - 1})`
          : chatPick(`${rawFiles.length} files`, `${rawFiles.length} 个文件`),
      };
    }
    const fallback = !hideRawParamKeys && rawSum ? extractSafeFileName(rawSum) : "";
    return { label, summary: fallback ? clampLabel(fallback, 32) : "" };
  }
  if (normalized === "page_diagnostics") {
    return { label: chatPick("Check page diagnostics", "诊断页面环境"), summary: "" };
  }
  if (normalized === "clipboard_paste") {
    const text = pickStr(args, ["text"]);
    return {
      label: chatPick("Paste clipboard text", "粘贴剪贴板文本"),
      summary: text ? `"${clampLabel(stripHostFilesystemPaths(text), 24)}"` : "",
    };
  }
  if (normalized === "send_shortcut") {
    const shortcut = pickStr(args, ["shortcut"]) ?? (!hideRawParamKeys ? rawSum : null);
    return {
      label: chatPick("Send shortcut", "发送快捷键"),
      summary: shortcut ? clampLabel(shortcut, 28) : "",
    };
  }
  if (normalized === "reconnect") {
    return { label: chatPick("Reconnect device", "重连设备"), summary: "" };
  }
  if (normalized === "back" || normalized === "history_back") {
    return { label: chatPick("Go back", "返回上一页"), summary: "" };
  }
  if (normalized === "forward" || normalized === "history_forward") {
    return { label: chatPick("Go forward", "前进下一页"), summary: "" };
  }
  if (normalized === "resize_viewport") {
    const w = args && typeof args.width === "number" && Number.isFinite(args.width) ? args.width : null;
    const h = args && typeof args.height === "number" && Number.isFinite(args.height) ? args.height : null;
    return {
      label: chatPick("Resize viewport", "调整视口尺寸"),
      summary: w !== null && h !== null ? `${Math.round(w)}×${Math.round(h)}` : "",
    };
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
  const cleanSummary = hideRawParamKeys ? "" : stripToolErrorMetadataPrefix(stripHostFilesystemPaths(rawSum));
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
