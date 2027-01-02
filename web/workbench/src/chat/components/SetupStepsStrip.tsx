import { Check, ChevronDown, Info, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { chatPick, useChatLang } from "../lib/chatI18n";
import { formatDurationMs } from "../lib/timeFormat";
import { stripOspToolPrefix } from "../lib/toolSummaryFormatters";
import { cx } from "../lib/ui";
import type { SwiftSetupStep } from "../types";

export const formatSetupDuration = (ms?: number | null) => formatDurationMs(ms, { padMinutesSec: true });

const FIXED_SETUP: Record<string, () => string> = {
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
  launch: () => chatPick("App launched", "已启动应用"),
  launch_app: () => chatPick("App launched", "已启动应用"),
  relaunch: () => chatPick("App relaunched", "已重启应用"),
  relaunch_app: () => chatPick("App relaunched", "已重启应用"),
  get_foreground_app: () => chatPick("Check foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Read clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Write clipboard", "写入剪贴板"),
  open_app: () => chatPick("Open app", "打开应用"),
  stop_app: () => chatPick("Close app", "关闭应用"),
  list_installed_apps: () => chatPick("List installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Read device info", "读取设备信息"),
};
const RUNNING_SETUP: Record<string, () => string> = {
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
  launch: () => chatPick("Launching app", "启动应用"),
  launch_app: () => chatPick("Launching app", "启动应用"),
  relaunch: () => chatPick("Relaunching app", "重启应用"),
  relaunch_app: () => chatPick("Relaunching app", "重启应用"),
  get_foreground_app: () => chatPick("Checking foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Reading clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Writing clipboard", "写入剪贴板"),
  open_app: () => chatPick("Opening app", "打开应用"),
  stop_app: () => chatPick("Closing app", "关闭应用"),
  list_installed_apps: () => chatPick("Listing installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Reading device info", "读取设备信息"),
};
const isIosAlertTool = (t: string) => t === "ios_alert" || t.includes("ios_system_alert") || t === "dismiss_ios_alert";

function resolveStepLabel(step: SwiftSetupStep): string {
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

const StepIcon = ({ status }: { status: SwiftSetupStep["status"] }) =>
  status === "running" ? <span className="mini-spinner setup-step-spinner" aria-hidden="true" />
    : status === "done" ? <Check className="shrink-0 text-chat-green" size={12} strokeWidth={2.2} aria-hidden="true" />
      : status === "failed" ? <X className="shrink-0 text-chat-red" size={12} strokeWidth={2.2} aria-hidden="true" />
        : <Info className="shrink-0 text-chat-orange" size={12} strokeWidth={1.8} aria-hidden="true" />;

export const SetupStepsStrip = memo(function SetupStepsStrip({
  steps, isRunTerminal, hasExecutionStarted,
}: { steps?: SwiftSetupStep[] | null; isRunTerminal: boolean; hasExecutionStarted: boolean }) {
  const { isZh, pick } = useChatLang();
  const safe = useMemo(() => (Array.isArray(steps) ? steps.filter((s) => s?.label?.trim() || s?.tool?.trim()) : []), [steps]);
  const summary = useMemo(() => summarizeSetupSteps(safe), [safe, isZh]);
  const isLive = !isRunTerminal && (summary.hasRunning || !hasExecutionStarted);
  const [expanded, setExpanded] = useState(false);
  const prevLiveRef = useRef(isLive);
  useEffect(() => {
    if (prevLiveRef.current && !isLive) setExpanded(false);
    prevLiveRef.current = isLive;
  }, [isLive]);
  if (!safe.length) return null;
  if (isLive) {
    return (
      <div className="setup-strip is-live px-2.5 py-2" role="status" aria-live="polite" aria-label={pick("Setup progress", "前置环境准备进度")}>
        <div className="flex flex-wrap items-center gap-[5px]">
          {safe.map((step, i) => {
            const dur = formatSetupDuration(step.durationMs);
            const label = resolveStepLabel(step);
            return (
              <div key={step.id || `${step.tool}-${i}`} className="inline-flex items-center gap-[5px] min-w-0">
                {i > 0 && <span className="text-[11px] text-chat-tertiary select-none shrink-0" aria-hidden="true">→</span>}
                <span className={`setup-pill is-${step.status}`} title={step.detail ? pick(`${label}: ${step.detail}`, `${label}：${step.detail}`) : label}>
                  <StepIcon status={step.status} />
                  <span className="truncate max-w-[220px]">{label}</span>
                  {dur && <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">{dur}</span>}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }
  const segs = [...summary.parts, ...(summary.totalDurationText ? [summary.totalDurationText] : [])];
  return (
    <div className={cx("setup-strip is-collapsed", summary.hasFailed ? "has-failed" : summary.hasAlert && "has-info")}>
      <button
        type="button" className="setup-summary-btn" aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        title={expanded ? pick("Hide setup details", "收起前置环境明细") : pick("Show setup details", "展开查看前置环境明细")}
      >
        <StepIcon status={summary.hasFailed ? "failed" : summary.hasAlert ? "info" : "done"} />
        <span className="setup-summary-text min-w-0 truncate font-medium text-chat-secondary tabular">
          {segs.length
            ? pick(`${summary.prefix}: ${segs.join(" · ")}`, `${summary.prefix}：${segs.join(" · ")}`)
            : pick(`${summary.prefix} (${safe.length})`, `${summary.prefix}（${safe.length} 项）`)}
        </span>
        {summary.hasAlert && !summary.hasFailed && (
          <span className="text-[11px] font-semibold px-1.5 py-px rounded-full bg-(--warn-pill-bg) text-(--warn-fg) whitespace-nowrap shrink-0">
            {pick("Alert handled", "弹窗已处理")}
          </span>
        )}
        <span className="spacer" />
        <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">
          {pick(`${safe.length} item${safe.length === 1 ? "" : "s"}`, `${safe.length} 项`)}
        </span>
        <ChevronDown className={cx("text-chat-tertiary shrink-0 transition-transform duration-150", expanded && "rotate-180")} size={11} strokeWidth={1.8} aria-hidden="true" />
      </button>
      {expanded && (
        <div className="border-t border-chat-border px-[9px] py-1.5 pb-[7px] flex flex-col gap-[5px] bg-chat-surface">
          {safe.map((step, i) => {
            const dur = formatSetupDuration(step.durationMs);
            const label = resolveStepLabel(step);
            return (
              <div key={step.id || `${step.tool}-${i}`} className="flex items-start gap-[7px] text-[11.5px] leading-[1.4]">
                <span className="h-[16px] w-[13px] shrink-0 flex items-center justify-center"><StepIcon status={step.status} /></span>
                <div className="flex-1 min-w-0 flex flex-col gap-px">
                  <span className={cx("font-medium break-words", step.status === "failed" ? "text-chat-red" : "text-chat-text")}>{label}</span>
                  {step.detail && <span className="text-[11px] text-chat-tertiary break-words">{step.detail}</span>}
                </div>
                {dur && <span className="text-[11px] text-chat-tertiary whitespace-nowrap shrink-0 tabular">{dur}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
