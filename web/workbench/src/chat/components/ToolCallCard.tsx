import { Activity, Camera, Check, ChevronRight, Clock, Copy, FileText, Info, LayoutGrid, Smartphone, Terminal, User, X, Zap } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { describeMergedSubRun, isExploratoryTool } from "../lib/processSummary";
import {
  describeProbeFallback,
  extractCrispToolSummary,
  extractSafeFileName,
  extractToolImageUrl,
  formatHumanOspTool,
  isAskUserConfirmationPause,
  isNoisyRawToolOutput,
  stripToolErrorMetadataPrefix,
} from "../lib/toolSummaryFormatters";
import { cx } from "../lib/ui";
import { useHostTransport } from "../transport";
import type { SwiftToolCallItem, ToolCallCategory } from "../types";
import { formatDurationMs, formatPrettyJson, inferToolCategory } from "./aguiNormalizer";
import { ImageLightbox } from "./ImageLightbox";
import { RunCard } from "./RunCard";

const toolLabel = (toolName: string, deviceKind?: "mobile" | "browser" | "desktop"): string => {
  if (deviceKind === "browser") {
    switch (toolName) {
      case "device_screenshot": return chatPick("View page", "查看页面");
      case "device_diagnose": return chatPick("Diagnose browser", "诊断浏览器");
      case "device_control": return chatPick("Control browser", "控制浏览器");
      case "run_skydive_case": return chatPick("Run web case", "执行网页用例");
    }
  }
  if (deviceKind === "desktop") {
    switch (toolName) {
      case "device_screenshot": return chatPick("View desktop", "查看桌面");
      case "device_diagnose": return chatPick("Diagnose desktop", "诊断桌面");
      case "device_control": return chatPick("Control desktop", "控制桌面");
      case "run_skydive_case": return chatPick("Run desktop case", "执行桌面用例");
    }
  }
  switch (toolName) {
    case "read": return chatPick("Read file", "读取文件");
    case "bash": return chatPick("Run command", "执行命令");
    case "grep": return chatPick("Search text", "搜索文本");
    case "find": return chatPick("Find files", "查找文件");
    case "ls": return chatPick("List directory", "列出目录");
    case "device_screenshot": return chatPick("View screen", "查看屏幕");
    case "device_diagnose": return chatPick("Diagnose device", "诊断设备");
    case "device_account_info": return chatPick("Account info", "获取账号");
    case "device_control": return chatPick("Control device", "控制设备");
    case "get_app_context": return chatPick("App context", "读取应用上下文");
    case "ask_user": return chatPick("User input", "用户确认");
    case "run_skydive_case": return chatPick("Run mobile case", "执行手机用例");
    case "record_run_review":
    case "confirm_inconclusive": return chatPick("Record review", "回写复核结论");
    case "render_ui": return chatPick("Render card", "渲染结构化卡片");
    default: return toolName || chatPick("Tool call", "工具调用");
  }
};
const CAT_ICONS: Record<ToolCallCategory, typeof Terminal> = {
  shell: Terminal, file: FileText, automation: Zap, ui: LayoutGrid, device: Smartphone,
};
const CAT_PILL: Record<ToolCallCategory, string> = {
  shell: "bg-chat-pill text-chat-secondary", file: "bg-chat-pill text-chat-secondary",
  device: "bg-chat-accent-soft text-chat-accent-text", automation: "bg-(--purple-bg) text-(--purple)",
  ui: "bg-(--green-pill) text-chat-green",
};

const MAX_OUTPUT_FORMAT_CHARS = 4500;
const IMAGE_PLACEHOLDER_RE = /\[image[:/][a-z0-9.+-]+\]/gi;
const HOST_PATH_OR_URL_RE =
  /https?:\/\/[^\s"'`<>()[\]]+|(?:^|(?<=[\s"'`(=:]))(?:[A-Za-z]:\\(?:[^\\\s"'`<>()[\],;:]+\\){2,}[^\\\s"'`<>()[\],;:]+|\/(?:[^/\s"'`<>()[\],;:]+\/){2,}[^/\s"'`<>()[\],;:]+)/g;
const NON_HOST_URL_PREFIXES = ["/api/", "/chat-media/", "/runs/"];
const HOST_USER_ROOTS = new Set(["home", "users"]);

function foldHostPath(rawPath: string): string {
  if (/^https?:\/\//i.test(rawPath)) return rawPath;
  const isWin = /^[A-Za-z]:\\/.test(rawPath);
  if (!isWin && NON_HOST_URL_PREFIXES.some((p) => rawPath.startsWith(p))) return rawPath;
  const sep = isWin ? "\\" : "/";
  const parts = rawPath.split(sep).filter(Boolean);
  const startIdx = isWin ? 1 : 0;
  const root = (parts[startIdx] ?? "").toLowerCase();
  const next = (parts[startIdx + 1] ?? "").toLowerCase();
  let dropCount = 0;
  if (!isWin && root === "data00" && next === "home" && parts.length > 3) dropCount = 3;
  else if (!isWin && root === "data00" && parts.length > 2) dropCount = 2;
  else if (HOST_USER_ROOTS.has(root) && parts.length > startIdx + 2) dropCount = startIdx + 2;
  else if (parts.length < 4 && root !== "root") return rawPath;
  const visible = parts.slice(dropCount);
  const tail = visible.slice(-3);
  return tail.length > 0 ? `...${sep}${tail.join(sep)}` : rawPath;
}

function redactHostPathsForDisplay(text: string): string {
  if (!text) return "";
  return text
    .replace(IMAGE_PLACEHOLDER_RE, "")
    .replace(HOST_PATH_OR_URL_RE, foldHostPath)
    .replace(/\s{2,}/g, " ")
    .trim();
}

function redactJsonValuePaths(value: unknown): unknown {
  if (typeof value === "string") return value.replace(HOST_PATH_OR_URL_RE, foldHostPath);
  if (Array.isArray(value)) return value.map(redactJsonValuePaths);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactJsonValuePaths(v);
    return out;
  }
  return value;
}

function formatRedactedArgsJson(raw?: string | null): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  try {
    return JSON.stringify(redactJsonValuePaths(JSON.parse(trimmed)), null, 2);
  } catch {
    const pretty = formatPrettyJson(trimmed) ?? trimmed;
    return pretty.replace(HOST_PATH_OR_URL_RE, foldHostPath);
  }
}
const DIAGNOSE_SCOPE_LABELS: Record<string, [string, string]> = {
  summary: ["Summary", "摘要"], full: ["Full", "完整"], dom: ["DOM", "DOM"], console: ["Console", "控制台"], network: ["Network", "网络"],
};
const CONTROL_ACTION_LABELS: Record<string, [string, string]> = {
  open_url: ["Open link", "打开链接"], new_tab: ["New tab", "新建标签页"], switch_tab: ["Switch tab", "切换标签页"], close_tab: ["Close tab", "关闭标签页"],
  reload: ["Reload page", "刷新页面"], go_back: ["Go back", "返回上一页"], back: ["Go back", "返回上一页"],
  go_forward: ["Go forward", "前进下一页"], forward: ["Go forward", "前进下一页"], resize_viewport: ["Resize viewport", "调整视口尺寸"],
  install_app: ["Install app", "安装应用"], launch_app: ["Launch app", "启动应用"], relaunch_app: ["Relaunch app", "重启应用"],
  reconnect: ["Reconnect device", "重连设备"], clear_cookies: ["Clear cookies", "清理 Cookie"], sync_cookies: ["Sync cookies", "同步 Cookie"],
  open_app: ["Open app", "打开应用"], stop_app: ["Close app", "关闭应用"],
  http_count: ["Count HTTP requests", "统计 HTTP 请求"], clear_network_log: ["Clear network log", "清空网络日志"],
  seed_storage: ["Seed web storage", "预置浏览器存储"], set_headers: ["Set request headers", "设置请求头"],
  set_file_input: ["Upload file", "上传文件"], page_diagnostics: ["Check page diagnostics", "诊断页面环境"],
  clipboard_paste: ["Paste clipboard text", "粘贴剪贴板文本"], send_shortcut: ["Send shortcut", "发送快捷键"],
  press_home: ["Go to home screen", "返回桌面"], dismiss_alert: ["Dismiss alert", "关闭系统弹窗"], dismiss_system_alert: ["Dismiss alert", "关闭系统弹窗"],
};

export function localizeScreenshotSummary(text: string, deviceKind?: "mobile" | "browser" | "desktop"): string {
  const page = deviceKind === "browser";
  return text
    .replace(/截取当前(?:设备屏幕|屏幕|页面)/g, page ? chatPick("Capture current page", "截取当前页面") : chatPick("Capture current screen", "截取当前屏幕"))
    .replace(/截取局部(?:屏幕|页面)/g, page ? chatPick("Capture page region", "截取局部页面") : chatPick("Capture screen region", "截取局部屏幕"));
}

function localizeToolArgsSummary(
  toolName: string, rawSummary?: string | null, deviceKind?: "mobile" | "browser" | "desktop", argsJson?: string | null,
): string {
  const raw = (rawSummary ?? "").trim();
  const name = (toolName || "").trim().toLowerCase();
  if (name === "device_screenshot") {
    if (raw) return localizeScreenshotSummary(raw, deviceKind);
    if (deviceKind !== "browser") return "";
    if (argsJson) {
      try {
        const parsed: unknown = JSON.parse(argsJson);
        const c = parsed && typeof parsed === "object" ? (parsed as { crop?: unknown }).crop : null;
        if (c && typeof c === "object") {
          const { x, y, w, h } = c as Record<string, unknown>;
          if (typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number") {
            return `${chatPick("Capture page region", "截取局部页面")} (${x},${y},${w}×${h})`;
          }
        }
      } catch { /* ignore invalid argsJson */ }
    }
    return chatPick("Capture current page", "截取当前页面");
  }
  if (!raw) return "";
  if (name === "device_control") {
    const match = /^([a-z][a-z0-9_]*)(?:\s*[:：]\s*([\s\S]*))?$/i.exec(raw);
    if (match) {
      const key = match[1]!.toLowerCase();
      const label = Object.hasOwn(CONTROL_ACTION_LABELS, key) ? CONTROL_ACTION_LABELS[key] : undefined;
      if (label) {
        const rawTarget = (match[2] ?? "").trim();
        const target = key === "install_app" || key === "set_file_input" ? extractSafeFileName(rawTarget) : rawTarget;
        const action = chatPick(...label);
        return target ? chatPick(`${action}: ${target}`, `${action}：${target}`) : action;
      }
    }
    return raw;
  }
  if (name === "device_diagnose") {
    const wrapped = /^诊断设备[（(]([\s\S]*?)[）)]$/.exec(raw);
    let inner = wrapped ? wrapped[1]!.trim() : raw;
    let force = false;
    if (/\s*[,，]\s*(?:force(?:Refresh)?|强制刷新)\s*$/i.test(inner)) {
      force = true;
      inner = inner.replace(/\s*[,，]\s*(?:force(?:Refresh)?|强制刷新)\s*$/i, "").trim();
    }
    const scopeKey = inner.toLowerCase();
    const label = Object.hasOwn(DIAGNOSE_SCOPE_LABELS, scopeKey)
      ? DIAGNOSE_SCOPE_LABELS[scopeKey] : Object.values(DIAGNOSE_SCOPE_LABELS).find(([, zh]) => zh === inner);
    const scope = label ? chatPick(...label) : inner;
    if (!force) return scope;
    return scope ? chatPick(`${scope}, force refresh`, `${scope}，强制刷新`) : chatPick("Force refresh", "强制刷新");
  }
  return raw;
}

function extractSingleBashCommand(toolName: string, argsJson?: string | null): string | null {
  if (toolName !== "bash" || !argsJson) return null;
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length !== 1 || keys[0] !== "command") return null;
    const cmd = (parsed as Record<string, unknown>).command;
    return typeof cmd === "string" && cmd.trim().length > 0 ? cmd : null;
  } catch {
    return null;
  }
}

function indentTruncatedJson(raw: string): string {
  let out = "";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; }
    else if ((ch === "{" && raw[i + 1] === "}") || (ch === "[" && raw[i + 1] === "]")) { out += ch + raw[++i]; }
    else if (ch === "{" || ch === "[") { depth++; out += `${ch}\n${"  ".repeat(depth)}`; }
    else if (ch === "}" || ch === "]") { depth = Math.max(0, depth - 1); out += `\n${"  ".repeat(depth)}${ch}`; }
    else if (ch === ",") { out += `,\n${"  ".repeat(depth)}`; }
    else if (ch === ":") { out += ": "; }
    else if (ch === "\r") continue;
    else if ((ch === " " || ch === "\t") && (out.endsWith(" ") || out.endsWith("\n"))) continue;
    else out += ch;
  }
  return out;
}

export function extractLiveTailLines(
  liveTailLines?: readonly string[] | null, progressText?: string | null, outputPreview?: string | null, maxLines = 3,
): string[] {
  const limit = Math.max(1, Math.trunc(maxLines));
  const raw = Array.isArray(liveTailLines) && liveTailLines.length > 0
    ? liveTailLines.filter((x): x is string => typeof x === "string")
    : typeof progressText === "string" && progressText.trim() ? [progressText]
      : typeof outputPreview === "string" && outputPreview.trim() ? [outputPreview] : [];
  const all = raw.flatMap((s) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  return all.length > limit ? all.slice(-limit) : all;
}

export function ToolCategoryIcon({ category, toolName }: { category: ToolCallCategory; toolName: string }) {
  const Icon = toolName === "device_screenshot" ? Camera : toolName === "device_diagnose" ? Activity : toolName === "device_account_info" ? User : CAT_ICONS[category];
  return <Icon size={12} strokeWidth={1.6} aria-hidden="true" />;
}

export const ToolCallCard = memo(function ToolCallCard({
  item, deviceKind, isTurnActive, isLatestRun = false, isMergedSubRun,
}: { item: SwiftToolCallItem; deviceKind?: "mobile" | "browser" | "desktop"; isTurnActive?: boolean; isLatestRun?: boolean; isMergedSubRun?: boolean }) {
  const { pick } = useChatLang();
  const transport = useHostTransport();
  const isMerged = useMemo(() => Boolean(isMergedSubRun || describeMergedSubRun(item)), [isMergedSubRun, item]);
  const isAskUser = (item.toolName || "").trim().toLowerCase() === "ask_user";
  const isAskPause = isAskUserConfirmationPause(item);
  const isAskConfirmed = isAskUser && !isAskPause;
  const probeFallback = useMemo(() => describeProbeFallback(item), [item]);
  const isUnmergedErr = item.status === "error" && !isMerged && !isAskUser && !probeFallback;
  const shouldAutoExpand = isUnmergedErr && !isExploratoryTool(item.toolName);
  const [expanded, setExpanded] = useState(shouldAutoExpand);
  const [copiedTarget, setCopiedTarget] = useState<"args" | "output" | null>(null);
  const [lbOpen, setLbOpen] = useState(false);
  const [outputFadeBottom, setOutputFadeBottom] = useState(false);
  const outputRef = useRef<HTMLPreElement>(null);
  const updateOutputFade = useCallback(() => {
    const el = outputRef.current;
    if (!el) return;
    const more = el.scrollHeight - el.clientHeight - el.scrollTop > 4;
    setOutputFadeBottom((cur) => (cur === more ? cur : more));
  }, []);
  useEffect(() => {
    if (shouldAutoExpand) setExpanded(true);
    else if (isMerged) setExpanded(false);
  }, [shouldAutoExpand, isMerged]);
  const bashCommand = useMemo(() => extractSingleBashCommand(item.toolName, item.argsJson), [item.toolName, item.argsJson]);
  const formattedArgs = useMemo(() => (bashCommand ? "" : formatRedactedArgsJson(item.argsJson)), [bashCommand, item.argsJson]);
  const output = (item.outputPreview ?? "").trim();
  const formattedOutput = useMemo(() => {
    if (!expanded || !output) return "";
    const truncated = output.length > MAX_OUTPUT_FORMAT_CHARS;
    const body = truncated ? output.slice(0, MAX_OUTPUT_FORMAT_CHARS) : output;
    let text = body;
    if (body.startsWith("{") || body.startsWith("[")) {
      let parsedOk = false;
      if (!truncated) {
        try {
          const parsed: unknown = JSON.parse(body);
          if (parsed && typeof parsed === "object") { text = JSON.stringify(parsed, null, 2); parsedOk = true; }
        } catch { /* fall through to char-level indenter */ }
      }
      if (!parsedOk) {
        const nl = body.indexOf("\n");
        if ((nl === -1 ? body.length : nl) > 120) text = indentTruncatedJson(body);
      }
    }
    return truncated ? `${text}\n…${chatPick(`(truncated, ${output.length} chars total)`, `（已截断，共 ${output.length} 字符）`)}` : text;
  }, [expanded, output]);
  useEffect(() => {
    if (!expanded || !output) {
      setOutputFadeBottom(false);
      return;
    }
    const el = outputRef.current;
    if (!el) return;
    const raf = window.requestAnimationFrame(updateOutputFade);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateOutputFade) : null;
    ro?.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [expanded, formattedOutput, output, updateOutputFade]);

  const humanOsp = useMemo(
    () => (isAskUser ? null : formatHumanOspTool(item.toolName, item.argsSummary, item.argsJson)),
    [isAskUser, item.toolName, item.argsSummary, item.argsJson],
  );
  const resolvedMedia = useMemo(() => {
    const extracted = extractToolImageUrl(item);
    return extracted ? transport.resolveMediaUrl(extracted) : null;
  }, [item, transport]);

  if (item.runCard) {
    return (
      <RunCard
        card={item.runCard} isTurnActive={isTurnActive} isLatestRun={isLatestRun}
        liveTailLines={item.status === "running" ? extractLiveTailLines(item.liveTailLines, item.progressText, null, 3) : undefined}
      />
    );
  }

  const category = inferToolCategory(item.toolName ?? "", item.category);
  const label = isAskPause
    ? pick("Waiting for confirmation", "等待用户确认")
    : isAskConfirmed
      ? pick("Confirmed", "已确认")
      : humanOsp
        ? humanOsp.label
        : toolLabel(item.toolName, deviceKind);
  const elapsed = formatDurationMs(item.elapsedMs);
  const rawLocalizedArgs = localizeToolArgsSummary(item.toolName, item.argsSummary, deviceKind, item.argsJson);
  const args = probeFallback
    ? probeFallback.label
    : humanOsp
      ? humanOsp.summary
      : stripToolErrorMetadataPrefix(redactHostPathsForDisplay(rawLocalizedArgs));
  const mediaUrl = resolvedMedia;
  const tuckRawOutput = Boolean(output && (probeFallback || isNoisyRawToolOutput(output)));
  const crispSummary = probeFallback ? probeFallback.label : (tuckRawOutput ? extractCrispToolSummary(output) : null);
  const cardStateClass = isMerged
    ? "merged"
    : probeFallback
      ? "probe-fallback"
      : isAskPause
        ? "awaiting"
        : isAskConfirmed
          ? "confirmed"
          : item.status;
  const liveTail = item.status === "running" && !isAskPause
    ? extractLiveTailLines(item.liveTailLines, item.progressText, item.outputPreview, 3)
    : [];
  const copy = (t: "args" | "output", v: string) => {
    void transport.shell.copyText(v);
    setCopiedTarget(t);
    setTimeout(() => setCopiedTarget((c) => (c === t ? null : c)), 1200);
  };

  return (
    <div className={`tool-call-card is-${cardStateClass}`}>
      <button type="button" className="tool-call-header" aria-expanded={expanded} onClick={() => setExpanded((p) => !p)}>
        {isAskPause ? (
          <span className="w-[14px] h-[14px] rounded-full inline-flex items-center justify-center shrink-0 bg-(--amber-pill-bg) text-(--amber-fg)" aria-label={pick("Waiting for confirmation", "等待用户确认")}>
            <Clock size={10} strokeWidth={2.2} />
          </span>
        ) : isAskConfirmed ? (
          <span className="w-[14px] h-[14px] rounded-full inline-flex items-center justify-center shrink-0 bg-chat-accent-soft text-chat-accent-text" aria-label={pick("Confirmed", "已确认")}>
            <Check size={10} strokeWidth={2.2} />
          </span>
        ) : item.status === "running" ? (
          <span className="w-[14px] h-[14px] inline-flex items-center justify-center shrink-0" aria-label={pick("Running", "执行中")}>
            <span className="mini-spinner mini-spinner-sm" aria-hidden="true" />
          </span>
        ) : probeFallback ? (
          <span className="w-[14px] h-[14px] rounded-full inline-flex items-center justify-center shrink-0 bg-chat-pill text-chat-secondary" aria-label={probeFallback.label}>
            <Info size={10} strokeWidth={2.1} />
          </span>
        ) : isMerged || item.status === "done" ? (
          <span className={cx("w-[14px] h-[14px] rounded-full inline-flex items-center justify-center shrink-0", isMerged ? "bg-chat-accent-soft text-chat-accent-text" : "bg-(--green-pill) text-chat-green")} aria-label={isMerged ? pick("Merged into report", "已并入主报告") : pick("Done", "已完成")}>
            <Check size={10} strokeWidth={2.2} />
          </span>
        ) : (
          <span className="w-[14px] h-[14px] rounded-full inline-flex items-center justify-center shrink-0 bg-(--red-pill) text-chat-red" aria-label={pick("Failed", "失败")}>
            <X size={10} strokeWidth={2.2} />
          </span>
        )}
        <span className={`w-5 h-5 rounded-[6px] inline-flex items-center justify-center shrink-0 ${CAT_PILL[category]}`} aria-hidden="true">
          <ToolCategoryIcon category={category} toolName={item.toolName} />
        </span>
        <span className="font-semibold text-[12px] text-chat-text whitespace-nowrap shrink-0">{label}</span>
        {args && (
          <>
            <span className="text-chat-tertiary -mx-0.5 select-none shrink-0" aria-hidden="true">·</span>
            <span className="min-w-0 text-chat-secondary font-chat-mono text-[11px] truncate" title={args}>{args}</span>
          </>
        )}
        {isMerged && (
          <span className="inline-flex items-center px-1.5 py-px rounded-full border border-(--accent)/24 bg-chat-accent-soft text-chat-accent-text text-[10.5px] font-medium leading-[1.35] whitespace-nowrap shrink-0">
            {pick("Merged into report", "已并入主报告")}
          </span>
        )}
        <span className="spacer" />
        {elapsed && <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">{elapsed}</span>}
        <ChevronRight className={cx("tool-call-chevron", expanded && "is-open")} size={11} strokeWidth={1.8} aria-hidden="true" />
      </button>

      {item.status === "running" && liveTail.length > 0 && (
        <div className="tool-call-live-tail" role="log" aria-live="polite" aria-label={pick(`${label} live output`, `${label} 实时输出`)}>
          {liveTail.map((line, i) => (
            <div key={`${i}:${line.slice(0, 32)}`} className={cx("tool-call-live-tail-line", i === liveTail.length - 1 && "is-latest")} title={line}>{line}</div>
          ))}
        </div>
      )}

      {mediaUrl && (
        <div className="px-2.5 pb-[9px]">
          <button type="button" className="tool-call-media-btn w-auto max-w-[min(240px,100%)]" onClick={() => setLbOpen(true)} title={pick(`Open ${label}`, `点击放大查看 ${label}`)}>
            <img className="block w-auto h-auto max-w-full max-h-[144px] object-contain" src={mediaUrl} alt={label} loading="lazy" draggable={false} />
            <span className="tool-call-media-badge">{pick("View full", "查看大图")}</span>
          </button>
        </div>
      )}

      {expanded && (
        <div className="tool-call-detail border-t border-chat-border px-2.5 py-2 flex flex-col gap-1.5 bg-chat-surface">
          {(bashCommand || formattedArgs || args) && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-semibold text-chat-tertiary shrink-0">{bashCommand ? pick("Command", "命令") : pick("Arguments", "参数")}</span>
                <button
                  type="button"
                  className={cx("tool-call-copy-btn inline-flex items-center gap-1", copiedTarget === "args" && "is-copied text-chat-green")}
                  onClick={() => copy("args", bashCommand ?? (formattedArgs || args))}
                >
                  {copiedTarget === "args" ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
                  <span>{copiedTarget === "args" ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
                </button>
              </div>
              {bashCommand ? (
                <div className="tool-call-cmd-bar flex items-start gap-1.5 rounded-[7px] border border-chat-border px-[9px] py-1.5 bg-(--code-bg) font-chat-mono text-[11px] leading-[1.48] max-h-40 overflow-y-auto select-text">
                  <span className="text-chat-tertiary select-none shrink-0 font-semibold" aria-hidden="true">$</span>
                  <code className="min-w-0 flex-1 text-chat-text whitespace-pre-wrap break-words">{bashCommand}</code>
                </div>
              ) : formattedArgs ? (
                <pre className="tool-call-json m-0 rounded-[7px] border border-chat-border px-[9px] py-1.5 bg-(--code-bg) text-chat-secondary font-chat-mono text-[11px] leading-[1.45] max-h-40 whitespace-pre-wrap break-words overflow-y-auto select-text">{formattedArgs}</pre>
              ) : <code className="min-w-0 font-chat-mono text-[11px] text-chat-secondary break-all select-text">{args}</code>}
            </div>
          )}
          {output ? (
            tuckRawOutput ? (
              <div className="flex flex-col gap-1">
                {crispSummary && (
                  <div className="text-[11.5px] leading-[1.45] text-chat-secondary break-words">{crispSummary}</div>
                )}
                <details className="flex flex-col gap-1">
                  <summary className="cursor-pointer select-none inline-flex items-center gap-1.5 text-[10.5px] font-semibold text-chat-tertiary py-0.5">
                    <span>{pick("Raw output", "原始输出")}</span>
                  </summary>
                  <div className="flex flex-col gap-1 pt-1">
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        className={cx("tool-call-copy-btn inline-flex items-center gap-1", copiedTarget === "output" && "is-copied text-chat-green")}
                        onClick={() => copy("output", output.length <= MAX_OUTPUT_FORMAT_CHARS ? formattedOutput : output)}
                      >
                        {copiedTarget === "output" ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
                        <span>{copiedTarget === "output" ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
                      </button>
                    </div>
                    <div className="tool-call-output-wrap rounded-[7px] border border-chat-border bg-chat-card overflow-hidden">
                      <pre
                        ref={outputRef}
                        onScroll={updateOutputFade}
                        className={cx(
                          "tool-call-output m-0 px-[9px] pt-[7px] pb-3.5 text-chat-text font-chat-mono text-[11px] leading-[1.48] max-h-[260px] whitespace-pre-wrap break-words overflow-y-auto select-text",
                          outputFadeBottom && "has-fade-bottom",
                        )}
                      >
                        {formattedOutput}
                      </pre>
                    </div>
                  </div>
                </details>
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] font-semibold text-chat-tertiary shrink-0">{pick("Output", "输出")}</span>
                  <button
                    type="button"
                    className={cx("tool-call-copy-btn inline-flex items-center gap-1", copiedTarget === "output" && "is-copied text-chat-green")}
                    onClick={() => copy("output", output.length <= MAX_OUTPUT_FORMAT_CHARS ? formattedOutput : output)}
                  >
                    {copiedTarget === "output" ? <Check size={11} strokeWidth={2.2} className="text-chat-green" aria-hidden="true" /> : <Copy size={11} strokeWidth={1.7} aria-hidden="true" />}
                    <span>{copiedTarget === "output" ? pick("Copied", "已复制") : pick("Copy", "复制")}</span>
                  </button>
                </div>
                <div className="tool-call-output-wrap rounded-[7px] border border-chat-border bg-chat-card overflow-hidden">
                  <pre
                    ref={outputRef}
                    onScroll={updateOutputFade}
                    className={cx(
                      "tool-call-output m-0 px-[9px] pt-[7px] pb-3.5 text-chat-text font-chat-mono text-[11px] leading-[1.48] max-h-[260px] whitespace-pre-wrap break-words overflow-y-auto select-text",
                      outputFadeBottom && "has-fade-bottom",
                    )}
                  >
                    {formattedOutput}
                  </pre>
                </div>
              </div>
            )
          ) : !args && !formattedArgs && !bashCommand && !mediaUrl ? <div className="text-[11.5px] text-chat-tertiary">{pick("No output", "暂无输出")}</div> : null}
        </div>
      )}

      {lbOpen && mediaUrl && <ImageLightbox images={[{ src: mediaUrl, label, caption: args || undefined }]} initialIndex={0} onClose={() => setLbOpen(false)} />}
    </div>
  );
});
