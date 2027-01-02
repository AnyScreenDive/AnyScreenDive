import { chatPick } from "./chatI18n.ts";
import { formatDurationMs } from "./timeFormat.ts";
import { stripOspToolPrefix } from "./toolSummaryFormatters.ts";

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
  /^(?:(?:点击|双击|长按|悬停)\s*\(|点击「|双击「|长按「|悬停「|输入「|输入\s*"|反思：|正在反思规划|返回上一页|返回桌面|回车确认|等待页面加载|坐标点击|双击坐标|悬停目标|拖拽操作|滚动页面|输入文本|清空文本|确认步骤完成|启动应用|重启应用|打开目标链接|登录账号|切换环境|执行组合操作|调用工具|导入 Cookie|注入请求头|启用接口 Mock|定位页面元素|任务无法达成|步骤失败)/;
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
  history_back: () => chatPick("Go back", "返回上一页"),
  forward: () => chatPick("Go forward", "前进下一页"),
  history_forward: () => chatPick("Go forward", "前进下一页"),
  resize_viewport: () => chatPick("Resize viewport", "调整视口尺寸"),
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
  switch_env: () => chatPick("Switch environment", "切换环境"),
  swimlane: () => chatPick("Switch environment", "切换环境"),
  get_foreground_app: () => chatPick("Check foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Read clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Write clipboard", "写入剪贴板"),
  install_app: () => chatPick("Install app", "安装应用"),
  open_app: () => chatPick("Open app", "打开应用"),
  stop_app: () => chatPick("Close app", "关闭应用"),
  list_installed_apps: () => chatPick("List installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Read device info", "读取设备信息"),
  http_count: () => chatPick("Count HTTP requests", "统计 HTTP 请求"),
  clear_network_log: () => chatPick("Clear network log", "清空网络日志"),
  seed_storage: () => chatPick("Seed web storage", "预置浏览器存储"),
  set_headers: () => chatPick("Set request headers", "设置请求头"),
  set_file_input: () => chatPick("Upload file", "上传文件"),
  page_diagnostics: () => chatPick("Check page diagnostics", "诊断页面环境"),
  clipboard_paste: () => chatPick("Paste clipboard text", "粘贴剪贴板文本"),
  send_shortcut: () => chatPick("Send shortcut", "发送快捷键"),
  reconnect: () => chatPick("Reconnect device", "重连设备"),
  seq: () => chatPick("Action sequence", "执行组合操作"),
};

export const stripInconclusiveSuffix = (raw?: string | null): string =>
  (raw ?? "").replace(/\s*(?:[·•]\s*|\(\s*|（\s*)?INCONCLUSIVE\s*(?:\)|）)?/gi, "").trim();

export const normalizeChineseEllipsis = (raw: string): string => raw.replace(/\.{3,}/g, "…");

const BUDGET_EXHAUSTED_RE = /\bwall_budget_exceeded\b|\bBUDGET_EXHAUSTED\b|wall[_\s-]*budget\s*(?:exhausted|exceeded)/i;
const EMBEDDED_BUDGET_TOKEN_RE = /BUDGET_EXHAUSTED:\s*(?:[^()）\n]|\([^()]*\))+|\bwall_budget_exceeded\b|\bBUDGET_EXHAUSTED\b/gi;
const PI_RETRY_START_FAILED_RE = /^定向补跑\s+(.+?)\s+启动失败[（(](.+)[）)][，,]\s*已记录到初次报告[。.]?$/;
const PI_RETRY_START_SHORT_RE = /^补跑启动失败[:：]\s*(.+)$/;
const PI_RETRY_PASSED_MERGED_RE = /^定向补跑\s+(.+?)\s+已通过[（(](\d+)\/(\d+)\s*步[）)][，,]\s*结果已合并到初次报告[。.]?$/;
const PI_RETRY_FAILED_STEPS_RE = /^定向补跑\s+(.+?)\s+(仍?未通过)[（(](\d+)\/(\d+)\s*步[）)](?:[，,]\s*已记录到初次报告)?[。.]?$/;
const PI_RETRY_FAILED_REASON_RE = /^定向补跑\s+(.+?)\s+(仍?未通过)[（(](.+)[）)][，,]\s*已记录到初次报告[。.]?$/;
const PI_RETRY_INCONCLUSIVE_RE = /^定向补跑\s+(.+?)\s+结论为无法判定[（(]inconclusive[，,]\s*(\d+)\/(\d+)\s*步[）)][，,]\s*已记录到初次报告[。.]?$/;
const PI_RETRY_DIAG_PASSED_RE = /^Pi\s*复核诊断[（(](.+?)[）)][:：]\s*(.+?)[；;]\s*定向补跑[（(](\d+)\/(\d+)\s*步\s*[·•]\s*(\d+(?:\.\d+)?s)[）)]\s*已通过并合并入报告[。.]?$/;

function formatBudgetErrorText(text: string): string | null {
  if (!BUDGET_EXHAUSTED_RE.test(text)) return null;
  if (/\bsplitter\b/i.test(text)) {
    return chatPick("Task planning time budget reached", "任务规划阶段耗时达到预算上限");
  }
  if (/\breplan\b/i.test(text)) {
    return chatPick("Re-planning time budget reached", "重新规划阶段耗时达到预算上限");
  }
  if (/\baudit\b/i.test(text)) {
    return chatPick("Verification time budget reached", "断言核验阶段耗时达到预算上限");
  }
  if (/\b(?:fast\s+action|reflection)\b/i.test(text)) {
    return chatPick("Step reasoning time budget reached", "步骤推理耗时达到预算上限");
  }
  return chatPick("Execution time budget reached", "执行总耗时达到预算上限");
}

function localizePiRetryStages(rawStages: string): string {
  const clean = rawStages.trim();
  if (clean === "失败阶段") return chatPick("failed stage", "失败阶段");
  return chatPick(clean.replace(/、/g, ", "), clean);
}

/** Localizes standalone and inline budget exhaustion tokens without altering normal prose. */
export function formatBudgetReasonText(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (!BUDGET_EXHAUSTED_RE.test(trimmed)) return trimmed;
  const remainder = trimmed.replace(EMBEDDED_BUDGET_TOKEN_RE, "").trim();
  if (remainder && /[:：()（）]/.test(remainder)) {
    return trimmed.replace(EMBEDDED_BUDGET_TOKEN_RE, (token) => formatBudgetErrorText(token) ?? token);
  }
  return formatBudgetErrorText(trimmed) ?? trimmed;
}

/** Idempotently localizes Pi review retry summaries/reasons and embedded budget exhaustion errors. */
export function formatPiReviewText(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const startFailed = PI_RETRY_START_FAILED_RE.exec(trimmed);
  if (startFailed) {
    const stages = localizePiRetryStages(startFailed[1]!);
    const reason = formatBudgetReasonText(startFailed[2]!);
    return chatPick(
      `Targeted retry ${stages} failed to start (${reason}); recorded on the initial report.`,
      `定向补跑 ${stages} 启动失败（${reason}），已记录到初次报告。`,
    );
  }
  const startShort = PI_RETRY_START_SHORT_RE.exec(trimmed);
  if (startShort) {
    const reason = formatBudgetReasonText(startShort[1]!);
    return chatPick(`Retry failed to start: ${reason}`, `补跑启动失败：${reason}`);
  }
  const passedMerged = PI_RETRY_PASSED_MERGED_RE.exec(trimmed);
  if (passedMerged) {
    const stages = localizePiRetryStages(passedMerged[1]!);
    const passed = passedMerged[2]!;
    const total = passedMerged[3]!;
    return chatPick(
      `Targeted retry ${stages} passed (${passed}/${total} steps) and was merged into the initial report.`,
      `定向补跑 ${stages} 已通过（${passed}/${total} 步），结果已合并到初次报告。`,
    );
  }
  const failedSteps = PI_RETRY_FAILED_STEPS_RE.exec(trimmed);
  if (failedSteps) {
    const stages = localizePiRetryStages(failedSteps[1]!);
    const verb = failedSteps[2]!;
    const passed = failedSteps[3]!;
    const total = failedSteps[4]!;
    return chatPick(
      `Targeted retry ${stages} failed (${passed}/${total} steps); recorded on the initial report.`,
      `定向补跑 ${stages} ${verb}（${passed}/${total} 步），已记录到初次报告。`,
    );
  }
  const failedReason = PI_RETRY_FAILED_REASON_RE.exec(trimmed);
  if (failedReason) {
    const stages = localizePiRetryStages(failedReason[1]!);
    const verb = failedReason[2]!;
    const rawReason = failedReason[3]!.trim();
    const reason = rawReason === "断言未满足"
      ? chatPick("assertions not satisfied", "断言未满足")
      : formatBudgetReasonText(rawReason);
    return chatPick(
      `Targeted retry ${stages} failed (${reason}); recorded on the initial report.`,
      `定向补跑 ${stages} ${verb}（${reason}），已记录到初次报告。`,
    );
  }
  const incMatch = PI_RETRY_INCONCLUSIVE_RE.exec(trimmed);
  if (incMatch) {
    const stages = localizePiRetryStages(incMatch[1]!);
    const passed = incMatch[2]!;
    const total = incMatch[3]!;
    return chatPick(
      `Targeted retry ${stages} was inconclusive (${passed}/${total} steps); recorded on the initial report.`,
      `定向补跑 ${stages} 结论为无法判定（inconclusive，${passed}/${total} 步），已记录到初次报告。`,
    );
  }
  const diagPassed = PI_RETRY_DIAG_PASSED_RE.exec(trimmed);
  if (diagPassed) {
    const stages = localizePiRetryStages(diagPassed[1]!);
    const diag = formatBudgetReasonText(diagPassed[2]!);
    const passed = diagPassed[3]!;
    const total = diagPassed[4]!;
    const elapsed = diagPassed[5]!;
    return chatPick(
      `Pi review diagnosis (${stages}): ${diag}; targeted retry (${passed}/${total} steps · ${elapsed}) passed and was merged into the report.`,
      `Pi 复核诊断（${stages}）：${diag}；定向补跑（${passed}/${total} 步 · ${elapsed}）已通过并合并入报告。`,
    );
  }
  return formatBudgetReasonText(trimmed);
}

export function formatRunErrorText(raw: string): string {
  const trimmed = raw.trim();
  if (/parent_stdin_eof/i.test(trimmed)) return chatPick("Stopped by user", "已手动停止");
  const directBudget = formatBudgetErrorText(trimmed);
  if (directBudget) return directBudget;
  if (!trimmed || !PY_TRACEBACK_RE.test(trimmed)) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line || PY_FRAME_LINE_RE.test(line) || PY_CARET_LINE_RE.test(line)) continue;
    return formatBudgetErrorText(line) ?? line;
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

const LIVE_RUN_PROGRESS_RE =
  /^Run\s+([A-Za-z]+)\s*·\s*(\d+)\/(\d+)\s+stage(?:\(s\)|s?)(?:\s*·\s*(\d+)\s+tick(?:\(s\)|s?))?$/i;

/** Localizes the core live-progress line (`Run running · 0/2 stage(s) · 15 tick(s)`) for the active UI language. */
export function localizeLiveRunProgressLine(raw: string): string {
  const line = normalizeLiveLine(raw);
  const match = LIVE_RUN_PROGRESS_RE.exec(line.trim());
  if (!match) return line;
  const [, statusRaw, passed, total, ticks] = match;
  const token = normalizeRunStatusToken(statusRaw);
  const statusLabel =
    token === "compiling" ? chatPick("Planning", "规划中")
    : token === "running" ? chatPick("Running", "执行中")
    : token === "passed" ? chatPick("Passed", "已通过")
    : token === "failed" ? chatPick("Failed", "未通过")
    : token === "inconclusive" ? chatPick("Inconclusive", "无法判定")
    : token === "stopped" ? chatPick("Stopped", "已停止")
    : token === "interrupted" ? chatPick("Interrupted", "已中断")
    : statusRaw!;
  const stagesLabel = chatPick(`${passed}/${total} stage(s)`, `${passed}/${total} 阶段`);
  const ticksLabel = ticks ? chatPick(`${ticks} tick(s)`, `${ticks} 次操作`) : "";
  return [statusLabel, stagesLabel, ticksLabel].filter(Boolean).join(" · ");
}

const APP_TOOL_LABELS: Readonly<Record<string, () => string>> = {
  locate_elements: () => chatPick("Locating element", "定位页面元素"),
  locate_element: () => chatPick("Locating element", "定位页面元素"),
  inspect_dom: () => chatPick("Inspecting page", "检查页面结构"),
  dom_snapshot: () => chatPick("Inspecting page", "检查页面结构"),
  page_snapshot: () => chatPick("Inspecting page", "检查页面结构"),
  get_page_info: () => chatPick("Inspecting page", "检查页面信息"),
  screenshot: () => chatPick("Capturing page", "截取页面"),
  capture_screen: () => chatPick("Capturing page", "截取页面"),
  evaluate: () => chatPick("Checking page state", "检查页面状态"),
  wait_for: () => chatPick("Waiting for page", "等待页面加载"),
  navigate: () => chatPick("Opening URL", "打开目标链接"),
  click: () => chatPick("Clicking element", "点击页面元素"),
  type: () => chatPick("Typing text", "输入文本"),
  scroll: () => chatPick("Scrolling page", "滚动页面"),
  get_foreground_app: () => chatPick("Check foreground app", "检查前台应用"),
  get_clipboard: () => chatPick("Read clipboard", "读取剪贴板"),
  set_clipboard: () => chatPick("Write clipboard", "写入剪贴板"),
  install_app: () => chatPick("Install app", "安装应用"),
  open_app: () => chatPick("Open app", "打开应用"),
  open_url: () => chatPick("Open URL", "打开目标链接"),
  stop_app: () => chatPick("Close app", "关闭应用"),
  list_installed_apps: () => chatPick("List installed apps", "查询已装应用"),
  adb_shell_info: () => chatPick("Read device info", "读取设备信息"),
  http_count: () => chatPick("Count HTTP requests", "统计 HTTP 请求"),
  clear_network_log: () => chatPick("Clear network log", "清空网络日志"),
  seed_storage: () => chatPick("Seed web storage", "预置浏览器存储"),
  set_headers: () => chatPick("Set request headers", "设置请求头"),
  set_file_input: () => chatPick("Upload file", "上传文件"),
  page_diagnostics: () => chatPick("Check page diagnostics", "诊断页面环境"),
  clipboard_paste: () => chatPick("Paste clipboard text", "粘贴剪贴板文本"),
  send_shortcut: () => chatPick("Send shortcut", "发送快捷键"),
  reconnect: () => chatPick("Reconnect device", "重连设备"),
  back: () => chatPick("Go back", "返回上一页"),
  history_back: () => chatPick("Go back", "返回上一页"),
  forward: () => chatPick("Go forward", "前进下一页"),
  history_forward: () => chatPick("Go forward", "前进下一页"),
  resize_viewport: () => chatPick("Resize viewport", "调整视口尺寸"),
  list_tabs: () => chatPick("List tabs", "查看标签页"),
  switch_tab: () => chatPick("Switch tab", "切换标签页"),
  new_tab: () => chatPick("New tab", "新建标签页"),
  close_tab: () => chatPick("Close tab", "关闭标签页"),
  get_page_text: () => chatPick("Read page text", "读取页面文本"),
  eval_console_errors: () => chatPick("Check console errors", "检查控制台报错"),
  set_http_mock: () => chatPick("Set HTTP mock", "配置接口 Mock"),
  clear_http_mock: () => chatPick("Clear HTTP mock", "清除接口 Mock"),
  set_cookies: () => chatPick("Sync cookies", "同步 Cookie"),
};

function formatAppToolLabel(rawTail: string): string {
  const fnMatch = /^([a-z0-9_.-]+)(?:\s+.*)?$/i.exec(rawTail.trim());
  const rawFnKey = fnMatch?.[1]?.toLowerCase() ?? "";
  const fnKey = rawFnKey ? stripOspToolPrefix(rawFnKey) : "";
  if (fnKey && Object.hasOwn(APP_TOOL_LABELS, fnKey)) return APP_TOOL_LABELS[fnKey]!();
  if (fnKey.includes("locate")) return chatPick("Locating element", "定位页面元素");
  if (fnKey.includes("screenshot") || fnKey.includes("capture")) return chatPick("Capturing page", "截取页面");
  if (fnKey.includes("dom") || fnKey.includes("snapshot") || fnKey.includes("inspect")) return chatPick("Inspecting page", "检查页面结构");
  return chatPick("Using app tool", "调用应用工具");
}

const RAW_COORD_KV_RE = /\b[xy]\s*=\s*-?\d+(?:\.\d+)?/i;
const RAW_DONE_PAYLOAD_RE = /^done(?:\s+(?:"[^"]*"|'[^']*'|ok|true|success))?$/i;
const RAW_APP_TOOL_RE = /^app_tool(?:\s+([\s\S]*))?$/i;
const RAW_CLICK_COORDS_RE = /^(click|tap|double_click|long_press|hover|scroll|swipe|drag)\s+(?:-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?)+|x\s*=\s*-?[\d.]+\s*,?\s*y\s*=\s*-?[\d.]+.*)$/i;
const RAW_SCROLL_VEC_RE = /^scroll\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s.*)?$/i;
const RAW_SWIPE_VEC_RE = /^swipe\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s.*)?$/i;
const RAW_WAIT_MS_RE = /^wait(?:\s+|_?)(\d+(?:\.\d+)?)(?:\s*ms)?$/i;
const RAW_DRAG_COORDS_RE = /^drag\s+-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?)+(?:\s.*)?$/i;
const RAW_TYPE_ACTION_RE = /^type\s+(?:"[\s\S]*"|'[\s\S]*'|\S[\s\S]*)$/i;
const RAW_LOWER_VERB_PAYLOAD_RE = /^(click|tap|double_click|long_press|hover|type)\s+([\s\S]+)$/;
const RAW_QUOTED_VERB_PAYLOAD_RE = /^(click|tap|double_click|long_press|hover|type)\s+(?:"([\s\S]*)"|'([\s\S]*)')$/i;
const RAW_HUD_VERB_PAYLOAD_RE = /^(?:type\s+\S|(?:click|tap|double_click|long_press|hover)\s+["'])/;
const RAW_RUN_ECHO_RE = /^Run\s+[A-Za-z]+\s*·\s*\d+\/\d+\s+stage/i;
const REFLECT_DEBUG_RE = /\s*(?:\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)|\b(?:page_changed|scroll_moved)\s*=\s*(?:true|false)\b|\bd[xy]\s*=\s*-?\d+(?:\.\d+)?)/gi;

function formatScrollDirection(dx: number, dy: number): string {
  if (Math.abs(dx) >= Math.abs(dy) && dx !== 0) {
    return dx > 0 ? chatPick("Scroll right", "向右滚动表格") : chatPick("Scroll left", "向左滚动表格");
  }
  if (dy !== 0) {
    return dy > 0 ? chatPick("Scroll down", "向下滚动列表") : chatPick("Scroll up", "向上滚动");
  }
  return chatPick("Scroll page", "滚动页面");
}

function formatSwipeDirection(dx: number, dy: number): string {
  if (Math.abs(dx) >= Math.abs(dy) && dx !== 0) {
    return dx < 0 ? chatPick("Swipe left", "向左滑动") : chatPick("Swipe right", "向右滑动");
  }
  if (dy !== 0) {
    return dy < 0 ? chatPick("Swipe up", "向上滑动") : chatPick("Swipe down", "向下滑动");
  }
  return chatPick("Swipe page", "滑动页面");
}

function formatWaitDuration(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  const label = sec >= 1 ? `${sec.toFixed(1).replace(/\.0$/, "")}s` : `${sec.toFixed(1)}s`;
  return chatPick(`Wait ${label}`, `等待页面稳定 ${label}`);
}

export function formatHudActionSummary(
  raw?: string | null,
  options?: { readonly dropRunProgressEcho?: boolean },
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  if (RAW_RUN_ECHO_RE.test(trimmed)) {
    return options?.dropRunProgressEcho ? null : localizeLiveRunProgressLine(trimmed);
  }
  const stripped = trimmed
    .replace(/^(?:\[\s*)?S\d+(?:\s*\/\s*\d+)?(?:\s*\])?\s*(?:[·•:\-]\s*)?/i, "")
    .replace(/^(?:Step|Stage)\s+\d+(?:\s*\/\s*\d+)?\s*[·•:\-]\s*/i, "")
    .replace(/^(?:第|阶段)\s*\d+(?:\s*\/\s*\d+)?\s*(?:步|阶段)?\s*[·•:\-]\s*/i, "")
    .trim();
  if (!stripped) return null;
  if (RAW_DONE_PAYLOAD_RE.test(stripped)) return chatPick("Step complete", "本步完成");
  const appMatch = RAW_APP_TOOL_RE.exec(stripped);
  if (appMatch) return formatAppToolLabel(appMatch[1] ?? "");
  const waitMatch = RAW_WAIT_MS_RE.exec(stripped);
  if (waitMatch) return formatWaitDuration(Number(waitMatch[1]));
  if (/^reflect\s*[:：]/i.test(stripped)) {
    return formatActionLabel("reflect", stripped);
  }
  const clickMatch = RAW_CLICK_COORDS_RE.exec(stripped);
  if (clickMatch) return formatActionLabel(clickMatch[1]!, stripped);
  if (RAW_COORD_KV_RE.test(stripped)) {
    const verb = /^([a-z_]+)\b/i.exec(stripped)?.[1] ?? "tap";
    return formatActionLabel(verb, verb);
  }
  if (/^(?:scroll|swipe)\s+(?:up|down|left|right)\b/i.test(stripped)) {
    const verb = /^([a-z_]+)\b/i.exec(stripped)?.[1] ?? "swipe";
    return formatActionLabel(verb, stripped);
  }
  if (RAW_HUD_VERB_PAYLOAD_RE.test(stripped) || RAW_QUOTED_VERB_PAYLOAD_RE.test(stripped)) {
    const verb = /^([a-z_]+)\b/i.exec(stripped)?.[1] ?? "type";
    return formatActionLabel(verb, stripped);
  }
  return normalizeLiveLine(stripped);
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
  if (v === "done" || RAW_DONE_PAYLOAD_RE.test(cleaned)) return FIXED_VERBS.done!();
  const appMatch = RAW_APP_TOOL_RE.exec(cleaned);
  if (v === "app_tool" || appMatch) return formatAppToolLabel(appMatch ? (appMatch[1] ?? "") : cleaned);
  const waitMatch = RAW_WAIT_MS_RE.exec(cleaned);
  if (waitMatch) return formatWaitDuration(Number(waitMatch[1]));
  if (v === "wait" && /^\d+(?:\.\d+)?$/.test(cleaned)) return formatWaitDuration(Number(cleaned));
  const scrollVec = RAW_SCROLL_VEC_RE.exec(cleaned);
  if (scrollVec) return formatScrollDirection(Number(scrollVec[3]), Number(scrollVec[4]));
  const swipeVec = RAW_SWIPE_VEC_RE.exec(cleaned);
  if (swipeVec) return formatSwipeDirection(Number(swipeVec[3]) - Number(swipeVec[1]), Number(swipeVec[4]) - Number(swipeVec[2]));
  if (RAW_DRAG_COORDS_RE.test(cleaned)) return FIXED_VERBS.drag!();
  const pressMatch = PRESS_ACTION_RE.exec(cleaned);
  if (pressMatch) return FIXED_VERBS[pressMatch[1]!.toLowerCase()]!();
  if ((v === "press" || v === "key" || v === "press_key") && /^(?:back|home|enter)$/i.test(cleaned)) {
    return FIXED_VERBS[cleaned.toLowerCase()]!();
  }
  if (/^(?:click|tap)\s+(?:\d+(?:\.\d+)?\s+\d+(?:\.\d+)?|x\s*=\s*[\d.]+\s*,?\s*y\s*=\s*[\d.]+.*)$/i.test(cleaned)) {
    return chatPick("Tap coordinates", "点击页面元素");
  }
  if (/^double_click\s+(?:\d+(?:\.\d+)?\s+\d+(?:\.\d+)?|x\s*=\s*[\d.]+\s*,?\s*y\s*=\s*[\d.]+.*)$/i.test(cleaned)) {
    return chatPick("Double-click target", "双击目标元素");
  }
  if (/^long_press\s+(?:\d+(?:\.\d+)?\s+\d+(?:\.\d+)?|x\s*=\s*[\d.]+\s*,?\s*y\s*=\s*[\d.]+.*)$/i.test(cleaned)) {
    return chatPick("Long-press target", "长按目标元素");
  }
  if (/^hover\s+(?:\d+(?:\.\d+)?\s+\d+(?:\.\d+)?|x\s*=\s*[\d.]+\s*,?\s*y\s*=\s*[\d.]+.*)$/i.test(cleaned)) {
    return chatPick("Hover target", "悬停目标元素");
  }
  if (/^(?:scroll|swipe)\s+(?:-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?)+)/i.test(cleaned)) {
    return v === "swipe" || /^swipe\b/i.test(cleaned)
      ? chatPick("Swipe page", "滑动页面")
      : chatPick("Scroll page", "滚动页面");
  }
  if (RAW_COORD_KV_RE.test(cleaned)) {
    return FIXED_VERBS[v] ? FIXED_VERBS[v]!() : chatPick("Interact with page", "操作页面元素");
  }
  const isUp = /up|上/i.test(cleaned);
  const isDown = /down|下/i.test(cleaned);
  if (v === "scroll" || /^scroll\s+(?:up|down|left|right)$/i.test(cleaned)) {
    return /left|左/i.test(cleaned)
      ? chatPick("Scroll left", "向左滚动表格")
      : /right|右/i.test(cleaned)
        ? chatPick("Scroll right", "向右滚动表格")
        : isUp ? chatPick("Scroll up", "向上滚动") : isDown ? chatPick("Scroll down", "向下滚动列表") : chatPick("Scroll page", "滚动页面");
  }
  if (v === "swipe" || /^swipe\s+(?:up|down|left|right)$/i.test(cleaned)) {
    return /left|左/i.test(cleaned)
      ? chatPick("Swipe left", "向左滑动")
      : /right|右/i.test(cleaned)
        ? chatPick("Swipe right", "向右滑动")
        : isUp ? chatPick("Swipe up", "向上滑动") : isDown ? chatPick("Swipe down", "向下滑动") : chatPick("Swipe page", "滑动页面");
  }
  const quotedVerbMatch = RAW_QUOTED_VERB_PAYLOAD_RE.exec(cleaned);
  if (/^(?:Click|Double-click|Long-press|Hover|Type|Scroll|Swipe)\s+\S/.test(cleaned) && !quotedVerbMatch) {
    return cleaned.length > 36 ? `${cleaned.slice(0, 35)}…` : cleaned;
  }
  const lowerVerbMatch = RAW_LOWER_VERB_PAYLOAD_RE.exec(cleaned);
  const parsedVerb = (quotedVerbMatch?.[1] ?? lowerVerbMatch?.[1] ?? "").toLowerCase();
  const canAdoptParsedVerb =
    Boolean(parsedVerb) &&
    (!v || v === "act" || v === parsedVerb || (v === "tap" && parsedVerb === "click") || (v === "click" && parsedVerb === "tap"));
  const effectiveVerb = canAdoptParsedVerb ? parsedVerb : v;
  const rawPayload = canAdoptParsedVerb
    ? (quotedVerbMatch ? (quotedVerbMatch[2] ?? quotedVerbMatch[3] ?? "") : (lowerVerbMatch?.[2] ?? "")).trim()
    : cleaned;
  const unquoted = rawPayload.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, "$1$2").trim();
  const target = unquoted.toLowerCase() === effectiveVerb ? "" : unquoted;
  const short = target.length > 14 ? `${target.slice(0, 13)}…` : target;
  if (effectiveVerb === "tap" || effectiveVerb === "click") return short ? chatPick(`Click "${short}"`, `点击「${short}」`) : chatPick("Tap coordinates", "点击页面元素");
  if (effectiveVerb === "double_click") return short ? chatPick(`Double-click "${short}"`, `双击「${short}」`) : chatPick("Double-click target", "双击目标元素");
  if (effectiveVerb === "long_press") return short ? chatPick(`Long-press "${short}"`, `长按「${short}」`) : chatPick("Long-press target", "长按目标元素");
  if (effectiveVerb === "hover") return short ? chatPick(`Hover "${short}"`, `悬停「${short}」`) : chatPick("Hover target", "悬停目标元素");
  if (effectiveVerb === "type") return short ? chatPick(`Type "${short}"`, `输入 "${short}"`) : chatPick("Type text", "输入文本");
  if (v === "reflect") {
    const r = cleaned
      .replace(/^reflect\s*[:：]?\s*/i, "")
      .replace(REFLECT_DEBUG_RE, " ")
      .replace(/[;,，；\s]+/g, " ")
      .trim();
    if (!r || r.toLowerCase() === "reflect") return chatPick("Planning next step", "正在反思规划");
    const innerVerb = /^([a-z_]+)\b/i.exec(r)?.[1]?.toLowerCase() ?? "";
    const humanized = r.toLowerCase() === "done"
      ? chatPick("Stage complete", "确认本阶段已完成")
      : innerVerb && innerVerb !== "reflect" && (
          RAW_CLICK_COORDS_RE.test(r) ||
          RAW_SCROLL_VEC_RE.test(r) ||
          RAW_SWIPE_VEC_RE.test(r) ||
          RAW_DRAG_COORDS_RE.test(r) ||
          RAW_WAIT_MS_RE.test(r) ||
          RAW_APP_TOOL_RE.test(r) ||
          RAW_TYPE_ACTION_RE.test(r) ||
          PRESS_ACTION_RE.test(r) ||
          RAW_COORD_KV_RE.test(r) ||
          /^(?:scroll|swipe)\s+(?:up|down|left|right)$/i.test(r)
        )
        ? formatActionLabel(innerVerb, r)
        : r.replace(
            /\b(click|tap|double_click|long_press|hover|scroll|swipe|drag)\s+-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?)+/gi,
            (match, mVerb: string) => formatActionLabel(mVerb, match),
          );
    const truncated = humanized.length > 48 ? `${humanized.slice(0, 47)}…` : humanized;
    return chatPick(`Reflect: ${truncated}`, `反思：${truncated}`);
  }
  return FIXED_VERBS[effectiveVerb]?.() ?? (short || effectiveVerb);
}

export const formatTickDurationMs = (ms?: number | null): string | null =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 && Math.round(ms) > 0
    ? formatDurationMs(ms, { padMinutesSec: true })
    : null;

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

export type RunStatusToken =
  | "compiling"
  | "running"
  | "passed"
  | "failed"
  | "inconclusive"
  | "stopped"
  | "interrupted";

const STATUS_TOKEN_ALIASES: Readonly<Record<string, RunStatusToken>> = {
  compiling: "compiling",
  planning: "compiling",
  "planning task": "compiling",
  running: "running",
  executing: "running",
  "in progress": "running",
  pass: "passed",
  passed: "passed",
  ok: "passed",
  completed: "passed",
  complete: "passed",
  success: "passed",
  succeeded: "passed",
  done: "passed",
  fail: "failed",
  failed: "failed",
  error: "failed",
  failure: "failed",
  inconclusive: "inconclusive",
  uncertain: "inconclusive",
  impossible: "inconclusive",
  unknown: "inconclusive",
  stopped: "stopped",
  cancelled: "stopped",
  canceled: "stopped",
  interrupted: "interrupted",
  aborted: "interrupted",
};

/** Maps both structured status tokens and localized backend status labels to a canonical token. */
export function normalizeRunStatusToken(raw?: string | null): RunStatusToken | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[…\.]+$/g, "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!cleaned) return null;
  const exact = STATUS_TOKEN_ALIASES[cleaned];
  if (exact) return exact;
  if (/无法判定|无法确认/.test(cleaned)) return "inconclusive";
  if (/已手动接管|已中断|已手动停止/.test(cleaned)) return "interrupted";
  if (/正在拆解|规划中/.test(cleaned)) return "compiling";
  if (/执行中|运行中/.test(cleaned)) return "running";
  if (/已完成|已通过/.test(cleaned)) return "passed";
  if (/未通过|失败/.test(cleaned)) return "failed";
  if (/已停止/.test(cleaned)) return "stopped";
  if (cleaned.includes("inconclusive")) return "inconclusive";
  if (cleaned.includes("interrupted")) return "interrupted";
  if (cleaned.includes("stopped")) return "stopped";
  if (cleaned.includes("failed") || cleaned.includes("error")) return "failed";
  if (cleaned.includes("passed")) return "passed";
  if (cleaned.includes("running")) return "running";
  if (cleaned.includes("compiling") || cleaned.includes("planning")) return "compiling";
  return null;
}

export function localizedRunStatusToken(
  token: RunStatusToken | null,
  pick: (en: string, zh: string) => string,
): string {
  switch (token) {
    case "passed":
      return pick("Passed", "已通过");
    case "failed":
      return pick("Failed", "未通过");
    case "inconclusive":
      return pick("Inconclusive", "无法判定");
    case "stopped":
      return pick("Stopped", "已停止");
    case "interrupted":
      return pick("Interrupted", "已中断");
    case "compiling":
      return pick("Planning…", "规划中…");
    case "running":
      return pick("Running…", "执行中…");
    default:
      return "";
  }
}

export type RunFailureTone = "error" | "warn" | "neutral";

export interface RunFailureMeta {
  readonly kind: string;
  readonly label: string;
  readonly description: string;
  readonly tone: RunFailureTone;
}

export function formatStageFailureBadge(stageStatus?: string | null): string | null {
  const key = typeof stageStatus === "string" ? stageStatus.trim().toLowerCase() : "";
  switch (key) {
    case "timeout":
      return chatPick("Timed out", "执行超时");
    case "max_steps":
      return chatPick("Max steps", "达步数上限");
    case "wall_budget_exceeded":
      return chatPick("Time budget", "超时间预算");
    case "error":
      return chatPick("Error", "执行异常");
    case "interrupted":
    case "aborted":
      return chatPick("Interrupted", "已中断");
    default:
      return null;
  }
}

export function formatRunFailureKind(kind?: string | null): RunFailureMeta | null {
  const key = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (!key) return null;
  switch (key) {
    case "assertion_failed":
      return {
        kind: key,
        label: chatPick("Assertion failed", "断言未通过"),
        description: chatPick("One or more assertions did not pass.", "存在未通过的断言项。"),
        tone: "error",
      };
    case "execution_error":
      return {
        kind: key,
        label: chatPick("Execution error", "执行异常"),
        description: chatPick("The run stopped because an execution error occurred.", "执行过程中发生异常，任务已停止。"),
        tone: "error",
      };
    case "timeout":
      return {
        kind: key,
        label: chatPick("Timed out", "执行超时"),
        description: chatPick("A step or the run exceeded its timeout.", "步骤或任务执行超时。"),
        tone: "warn",
      };
    case "max_steps":
      return {
        kind: key,
        label: chatPick("Max steps reached", "达到最大步数"),
        description: chatPick("Stopped after reaching the configured step limit.", "已达到最大步数上限而停止。"),
        tone: "warn",
      };
    case "wall_budget_exceeded":
      return {
        kind: key,
        label: chatPick("Time budget exceeded", "超出时间预算"),
        description: chatPick("Stopped after exceeding the total wall-clock budget.", "超出总时间预算而停止。"),
        tone: "warn",
      };
    case "interrupted":
      return {
        kind: key,
        label: chatPick("Interrupted", "已中断"),
        description: chatPick("The run was stopped or interrupted.", "任务已被停止或中断。"),
        tone: "neutral",
      };
    default:
      return {
        kind: key,
        label: key.replace(/[_-]+/g, " "),
        description: "",
        tone: "error",
      };
  }
}
