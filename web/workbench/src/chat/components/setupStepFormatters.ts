import { chatPick } from "../lib/chatI18n.ts";
import { formatDurationMs } from "../lib/timeFormat.ts";
import { stripOspToolPrefix } from "../lib/toolSummaryFormatters.ts";
import type { SwiftSetupStep } from "../types.ts";

export const formatSetupDuration = (ms?: number | null) => formatDurationMs(ms, { padMinutesSec: true });

export const FIXED_SETUP: Record<string, () => string> = {
  switch_env: () => chatPick("Env ready", "环境就绪"),
  swimlane: () => chatPick("Env ready", "环境就绪"),
  login: () => chatPick("Signed in", "已登录"),
  login_password: () => chatPick("Signed in", "已登录"),
  account_login: () => chatPick("Signed in", "已登录"),
  disable_interference: () => chatPick("Overlays suppressed", "已抑制浮层"),
  suppress_interference: () => chatPick("Overlays suppressed", "已抑制浮层"),
  hide_interference: () => chatPick("Overlays suppressed", "已抑制浮层"),
  open_url: () => chatPick("Page opened", "已打开目标页"),
  navigate: () => chatPick("Page opened", "已打开目标页"),
  open_deeplink: () => chatPick("Page opened", "已打开目标页"),
  open_schema: () => chatPick("Page opened", "已打开目标页"),
  ios_alert: () => chatPick("Alert dismissed", "已清弹窗"),
  ios_system_alert: () => chatPick("Alert dismissed", "已清弹窗"),
  ios_system_alert_dismissed: () => chatPick("Alert dismissed", "已清弹窗"),
  dismiss_ios_alert: () => chatPick("Alert dismissed", "已清弹窗"),
  dismiss_ios_system_alert: () => chatPick("Alert dismissed", "已清弹窗"),
  setup_cookies: () => chatPick("Cookies imported", "已导入 Cookie"),
  setup_headers: () => chatPick("Headers injected", "已注入请求头"),
  setup_http_mock: () => chatPick("HTTP mock enabled", "已启用接口 Mock"),
  cookies: () => chatPick("Cookies imported", "已导入 Cookie"),
  headers: () => chatPick("Headers injected", "已注入请求头"),
  http_mock: () => chatPick("HTTP mock enabled", "已启用接口 Mock"),
  page_diagnostics: () => chatPick("Page ready", "页面环境就绪"),
  page_health: () => chatPick("Page ready", "页面环境就绪"),
  get_app_context: () => chatPick("Context loaded", "已读取上下文"),
  install_app: () => chatPick("App installed", "已安装应用"),
  launch: () => chatPick("App launched", "已启动应用"),
  launch_app: () => chatPick("App launched", "已启动应用"),
  relaunch: () => chatPick("App relaunched", "已重启应用"),
  relaunch_app: () => chatPick("App relaunched", "已重启应用"),
  http_count: () => chatPick("HTTP requests checked", "已校验 HTTP 请求"),
  clear_network_log: () => chatPick("Network log cleared", "已清空网络日志"),
  seed_storage: () => chatPick("Web storage seeded", "已预置浏览器存储"),
  set_headers: () => chatPick("Headers configured", "已注入请求头"),
  set_file_input: () => chatPick("File attached", "已上传文件"),
  clipboard_paste: () => chatPick("Clipboard pasted", "已粘贴剪贴板文本"),
  send_shortcut: () => chatPick("Shortcut sent", "已发送快捷键"),
  reconnect: () => chatPick("Device reconnected", "已重连设备"),
  back: () => chatPick("Went back", "已返回上一页"),
  history_back: () => chatPick("Went back", "已返回上一页"),
  forward: () => chatPick("Went forward", "已前进下一页"),
  history_forward: () => chatPick("Went forward", "已前进下一页"),
  resize_viewport: () => chatPick("Viewport resized", "已调整视口尺寸"),
  get_foreground_app: () => chatPick("Check foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Read clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Write clipboard", "写入剪贴板"),
  open_app: () => chatPick("Open app", "打开应用"),
  stop_app: () => chatPick("Close app", "关闭应用"),
  list_installed_apps: () => chatPick("List installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Read device info", "读取设备信息"),
};

export const RUNNING_SETUP: Record<string, () => string> = {
  switch_env: () => chatPick("Switching env", "切换环境"),
  swimlane: () => chatPick("Switching env", "切换环境"),
  login: () => chatPick("Signing in", "登录账号"),
  login_password: () => chatPick("Signing in", "登录账号"),
  account_login: () => chatPick("Signing in", "登录账号"),
  disable_interference: () => chatPick("Suppressing overlays", "抑制调试浮层"),
  suppress_interference: () => chatPick("Suppressing overlays", "抑制调试浮层"),
  hide_interference: () => chatPick("Suppressing overlays", "抑制调试浮层"),
  open_url: () => chatPick("Opening page", "打开目标页"),
  navigate: () => chatPick("Opening page", "打开目标页"),
  open_deeplink: () => chatPick("Opening page", "打开目标页"),
  open_schema: () => chatPick("Opening page", "打开目标页"),
  ios_alert: () => chatPick("Dismissing alert", "清理系统弹窗"),
  ios_system_alert: () => chatPick("Dismissing alert", "清理系统弹窗"),
  ios_system_alert_dismissed: () => chatPick("Dismissing alert", "清理系统弹窗"),
  dismiss_ios_alert: () => chatPick("Dismissing alert", "清理系统弹窗"),
  dismiss_ios_system_alert: () => chatPick("Dismissing alert", "清理系统弹窗"),
  setup_cookies: () => chatPick("Importing cookies", "导入 Cookie"),
  setup_headers: () => chatPick("Injecting headers", "注入请求头"),
  setup_http_mock: () => chatPick("Enabling HTTP mock", "启用接口 Mock"),
  cookies: () => chatPick("Importing cookies", "导入 Cookie"),
  headers: () => chatPick("Injecting headers", "注入请求头"),
  http_mock: () => chatPick("Enabling HTTP mock", "启用接口 Mock"),
  page_diagnostics: () => chatPick("Checking page", "诊断页面环境"),
  page_health: () => chatPick("Checking page", "诊断页面环境"),
  get_app_context: () => chatPick("Reading context", "读取应用上下文"),
  install_app: () => chatPick("Installing app", "安装应用中"),
  launch: () => chatPick("Launching app", "启动应用"),
  launch_app: () => chatPick("Launching app", "启动应用"),
  relaunch: () => chatPick("Relaunching app", "重启应用"),
  relaunch_app: () => chatPick("Relaunching app", "重启应用"),
  http_count: () => chatPick("Counting HTTP requests", "统计 HTTP 请求中"),
  clear_network_log: () => chatPick("Clearing network log", "清空网络日志中"),
  seed_storage: () => chatPick("Seeding web storage", "预置浏览器存储中"),
  set_headers: () => chatPick("Setting request headers", "注入请求头中"),
  set_file_input: () => chatPick("Uploading file", "上传文件中"),
  clipboard_paste: () => chatPick("Pasting clipboard text", "粘贴剪贴板文本中"),
  send_shortcut: () => chatPick("Sending shortcut", "发送快捷键中"),
  reconnect: () => chatPick("Reconnecting device", "重连设备中"),
  back: () => chatPick("Going back", "返回上一页中"),
  history_back: () => chatPick("Going back", "返回上一页中"),
  forward: () => chatPick("Going forward", "前进下一页中"),
  history_forward: () => chatPick("Going forward", "前进下一页中"),
  resize_viewport: () => chatPick("Resizing viewport", "调整视口尺寸中"),
  get_foreground_app: () => chatPick("Checking foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Reading clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Writing clipboard", "写入剪贴板"),
  open_app: () => chatPick("Opening app", "打开应用"),
  stop_app: () => chatPick("Closing app", "关闭应用"),
  list_installed_apps: () => chatPick("Listing installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Reading device info", "读取设备信息"),
};

const isIosAlertTool = (t: string) => t === "ios_alert" || t.includes("ios_system_alert") || t === "dismiss_ios_alert";

export function resolveStepLabel(step: SwiftSetupStep): string {
  const raw = (step.label ?? "").trim();
  const tool = stripOspToolPrefix((step.tool ?? "").trim().toLowerCase());
  const rawKey = stripOspToolPrefix(raw.replace(/^执行\s+/, "").trim().toLowerCase());
  const key = FIXED_SETUP[rawKey] ? rawKey : !raw || rawKey === tool ? tool : null;
  if (key && FIXED_SETUP[key]) {
    return (step.status === "running" || step.status === "failed" ? RUNNING_SETUP[key] : FIXED_SETUP[key])?.() ?? FIXED_SETUP[key]!();
  }
  return raw || tool;
}

function compactStepToken(step: SwiftSetupStep): string | null {
  const label = resolveStepLabel(step);
  const tool = stripOspToolPrefix((step.tool ?? "").trim().toLowerCase());
  if (step.status === "failed") {
    if (!label) return chatPick("Setup step failed", "前置步骤失败");
    return /(?:失败|failed)$/i.test(label) ? label : chatPick(`${label} failed`, `${label}失败`);
  }
  if (isIosAlertTool(tool)) return chatPick("Alert dismissed", "已清弹窗");
  if (step.status === "info") return label || null;
  if (tool === "switch_env" || tool === "swimlane") {
    const t = label.match(/^(?:切换(?:线上|目标环境|环境)?[\s:：]*)(.+)$/)?.[1]?.trim();
    return t && !/^(?:目标)?环境$/.test(t) ? t : !label || /^(?:切换)?(?:目标)?环境$/.test(label) ? chatPick("Env ready", "环境就绪") : label;
  }
  return FIXED_SETUP[tool]?.() ?? (label || null);
}

export interface SetupSummaryMeta {
  prefix: string; parts: string[]; totalDurationText: string | null;
  hasFailed: boolean; hasAlert: boolean; hasInfo: boolean; hasRunning: boolean;
}

export function summarizeSetupSteps(steps: SwiftSetupStep[]): SetupSummaryMeta {
  const hasFailed = steps.some((s) => s.status === "failed");
  const hasAlert = steps.some((s) => isIosAlertTool((s.tool ?? "").trim().toLowerCase()));
  const hasInfo = steps.some((s) => s.status === "info");
  const hasRunning = steps.some((s) => s.status === "running");
  const seen = new Set<string>();
  const tokens: string[] = [];
  let totalMs = 0;
  let hasDur = false;
  for (const s of steps) {
    if (typeof s.durationMs === "number" && Number.isFinite(s.durationMs) && s.durationMs > 0) {
      totalMs += s.durationMs;
      hasDur = true;
    }
    const t = compactStepToken(s);
    if (t && !seen.has(t)) { seen.add(t); tokens.push(t); }
  }
  return {
    prefix: hasFailed
      ? chatPick("Setup failed", "前置异常")
      : hasRunning
        ? chatPick("Preparing setup", "前置准备中")
        : chatPick("Setup ready", "前置就绪"),
    parts: tokens.slice(0, 4),
    totalDurationText: hasDur ? formatSetupDuration(totalMs) : null,
    hasFailed, hasAlert, hasInfo, hasRunning,
  };
}
