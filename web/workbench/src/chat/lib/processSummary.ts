import { chatPick } from "./chatI18n.ts";
import {
  describeProbeFallback,
  extractToolImageUrl,
  formatHumanOspTool,
  isAskUserConfirmationPause,
  isReadOnlyOspProbeTool,
  stripHostFilesystemPaths,
} from "./toolSummaryFormatters.ts";
import type { SwiftChatMessage, SwiftRunCard, SwiftToolCallItem } from "../types";

export type ProcessIntentKind =
  | "inspect_frames" | "capture_screen" | "ios_diag" | "devtool_diag" | "external_tool"
  | "device_diagnose" | "account_check" | "write_review" | "device_action" | "read_files" | "shell_cmd"
  | "ui_surface" | "ask_user" | "merged_retry" | "merged_segment" | "automation" | "other";
export interface MergedSubRunInfo { kind: "retry" | "segment"; targetRunId: string | null }
export interface ProcessMediaItem { id: string; url: string; label: string; caption?: string; toolName: string }
export interface ProcessIntentChip { kind: ProcessIntentKind; count: number; label: string }
export interface ProcessThinkingInfo { text: string; durationMs?: number | null }
export interface ProcessCluster {
  id: string; items: SwiftToolCallItem[]; chips: ProcessIntentChip[]; mediaItems: ProcessMediaItem[];
  totalMs: number; wallMs?: number; thinking: ProcessThinkingInfo | null; mergedSubRunIds?: string[];
  hasRunning?: boolean; hasError?: boolean; errorCount?: number; runningCount?: number;
  activeLabel?: string | null; runningKinds?: ProcessIntentKind[];
}
export type ProcessTimelineEntry =
  | { kind: "cluster"; cluster: ProcessCluster; trailingText?: string }
  | { kind: "single"; item: SwiftToolCallItem; trailingText?: string };
export interface BuildProcessTimelineOptions {
  thinkingText?: string | null; thinkingDurationMs?: number | null; absorbThinking?: boolean;
  deviceKind?: "mobile" | "browser" | "desktop"; primaryRunCards?: SwiftRunCard[]; isFailedTurn?: boolean;
  suppressedRunIds?: ReadonlySet<string>;
}
export interface ProcessTimelineResult { entries: ProcessTimelineEntry[]; thinkingAbsorbed: boolean }

const EXPLORATORY_TOOLS = new Set([
  "bash", "read", "grep", "find", "ls", "device_diagnose", "device_screenshot", "get_app_context",
]);
export const isExploratoryTool = (toolName?: string | null): boolean =>
  EXPLORATORY_TOOLS.has((toolName ?? "").trim().toLowerCase()) || isReadOnlyOspProbeTool(toolName);

const readableToolLabel = (name: string): string | null => {
  switch (name) {
    case "read": return chatPick("Read file", "读取文件");
    case "bash": return chatPick("Run command", "执行命令");
    case "grep": return chatPick("Search text", "搜索文本");
    case "find": return chatPick("Find files", "查找文件");
    case "ls": return chatPick("List directory", "列出目录");
    case "write": return chatPick("Write file", "写入文件");
    case "edit": return chatPick("Edit file", "编辑文件");
    case "device_screenshot": return chatPick("View screen", "查看屏幕");
    case "device_diagnose": return chatPick("Diagnose device", "诊断设备");
    case "device_account_info": return chatPick("Account info", "获取账号");
    case "device_control": return chatPick("Control device", "控制设备");
    case "get_app_context": return chatPick("App context", "读取应用上下文");
    case "ask_user": return chatPick("Awaiting user", "等待用户确认");
    case "run_skydive_case": return chatPick("Run Skydive case", "执行自动化用例");
    case "record_run_review":
    case "confirm_inconclusive": return chatPick("Record review", "回写复核结论");
    case "render_ui": return chatPick("Render card", "渲染结构化卡片");
    default: return null;
  }
};
const isReviewWriteTool = (item: SwiftToolCallItem): boolean => {
  const n = (item.toolName || "").trim().toLowerCase();
  return n === "record_run_review" || n === "confirm_inconclusive";
};

const IMAGE_PATH_RE =
  /(?:^|[\s"'`(=:])(?:[^\s"'`)]*[\\/])?frames[\\/]|(?:^|[\s"'`(=:/\\])(?:tick|ckpt|peak|frame|screen|shot)[_-][^\s"'`)]*\.(?:jpe?g|png|webp|gif|heic)\b|\.(?:jpe?g|png|webp|gif|heic)(?:["'`\s,})\]]|$)/i;
const IOS_DIAG_RE = /springboard|sysalert|ios_system_alert/i;
const DEVTOOL_DIAG_RE = /devtool|\bconsole\b|\bnetwork\b/i;
const EXTERNAL_TOOL_RE = /skydive_ext\s+tool|osp_/i;
const MERGE_FAILURE_RE = new RegExp(
  "(?:(?:初次|主)?\\s*(?:RunCard|报告)|续段|补跑)\\s*(?:自动)?合并\\s*失败|" +
    "(?:续段|补跑)?(?:自动)?合并\\s*(?:(?:回|至|进)\\s*)?(?:(?:初次|主)\\s*)?(?:RunCard|报告)(?:脚本执行)?\\s*失败|" +
    "(?:续段|补跑)合并脚本执行失败|解析(?:续段|补跑)?合并结果失败|合并结果缺少\\s*pi_review|" +
    "并入\\s*(?:初次|主)?\\s*(?:RunCard|报告)\\s*失败|未修改\\s*(?:初次|主)?\\s*(?:RunCard|报告)|" +
    "(?:定向补跑|续段(?:执行)?)?已被用户中止|\"?mergeOk\"?\\s*[:=]\\s*false|\"?appendFailed\"?\\s*[:=]\\s*true|" +
    "\"?appendIgnoredReason\"?\\s*[:=]\\s*(?!null\\b)(?:\"[^\"\\s][^\"]*\"|[^\"\\s,}\\]]+)",
  "i",
);
const MERGED_OUTPUT_RE = /(?:并合并至|已合并(?:回|至|进)?|已自动合并(?:回|至|进)?|已并入)\s*(?:初次|主)?\s*(?:RunCard|报告)/;
const EXPLICIT_APPENDED_RE = /(?:^|[\r\n])\s*appendedToRunId\s*:\s*\S+|"appendedToRunId"\s*:\s*"[^"\s]+"/;
const EXPLICIT_MERGED_RE = /(?:^|[\r\n])\s*mergedIntoRunId\s*:\s*\S+|"mergedIntoRunId"\s*:\s*"[^"\s]+"/;
const LAUNCH_ERROR_RE = new RegExp(
  "^(?:Error|Exception|Traceback)\\b|^run_skydive_case\\s+FAILED\\s*\\(|参数错误|device\\s+(?:offline|disconnected)|" +
    "无头\\s*Chrome\\s*未就绪|CDP\\s*端口不可用|链接占位符未解析|已拒绝启动\\s*Skydive|缺少可执行的用例文本|" +
    "不能同时传入\\s*retryOfRunId\\s*与\\s*appendToRunId|^\\s*已中止\\s*$|\"ok\"\\s*:\\s*false",
  "i",
);
const DIRECT_INTENT: Record<string, ProcessIntentKind> = {
  device_screenshot: "capture_screen", device_diagnose: "device_diagnose", device_account_info: "account_check",
  record_run_review: "write_review", confirm_inconclusive: "write_review", ask_user: "ask_user",
  device_control: "device_action", render_ui: "ui_surface", grep: "read_files", find: "read_files", write: "read_files", edit: "read_files",
};

function parseArgsJson(raw?: string | null): Record<string, unknown> | null {
  if (!raw?.trim()) return null;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" ? (p as Record<string, unknown>) : null;
  } catch { return null; }
}

function extractSubRunRef(item: SwiftToolCallItem): MergedSubRunInfo | null {
  const raw = (item.argsJson ?? "").trim();
  if (raw) {
    const p = parseArgsJson(raw);
    for (const [k, kind] of [["retryOfRunId", "retry"], ["appendToRunId", "segment"]] as const) {
      const id = (typeof p?.[k] === "string" ? (p[k] as string) : (raw.match(new RegExp(`"${k}"\\s*:\\s*"([^"]+)"`))?.[1] ?? "")).trim();
      if (id) return { kind, targetRunId: id };
    }
  }
  const s = (item.argsSummary ?? "").trim();
  return /^Pi\s*复核补跑|^定向补跑/.test(s) ? { kind: "retry", targetRunId: null }
    : /^同任务续段|^续段\s*\d+/.test(s) ? { kind: "segment", targetRunId: null } : null;
}

export function describeMergedSubRun(item: SwiftToolCallItem, primaryById?: ReadonlyMap<string, SwiftRunCard>): MergedSubRunInfo | null {
  if ((item.toolName || "").trim().toLowerCase() !== "run_skydive_case" || item.runCard || item.status === "running") return null;
  const ref = extractSubRunRef(item);
  if (!ref) return null;
  const out = (item.outputPreview ?? "").trim();
  if (out && MERGE_FAILURE_RE.test(out)) return null;
  if (out && (MERGED_OUTPUT_RE.test(out) || (ref.kind === "segment" && EXPLICIT_APPENDED_RE.test(out)) || (ref.kind === "retry" && EXPLICIT_MERGED_RE.test(out)))) {
    return ref;
  }
  if (ref.targetRunId && primaryById?.has(ref.targetRunId)) {
    if (out && LAUNCH_ERROR_RE.test(out)) return null;
    const key = ref.kind === "retry" ? "retryRunId" : "segmentRunId";
    const fromOut = out.match(new RegExp(`(?:"${key}"|\\b${key})\\s*[:=]\\s*"?([^"\\s,)}\\]]+)"?`))?.[1]?.trim();
    const fromArgs = parseArgsJson(item.argsJson)?.[key];
    const ownId = (fromOut && !["-", "null", "undefined"].includes(fromOut) ? fromOut : typeof fromArgs === "string" ? fromArgs.trim() : "") || null;
    if (!ownId) return null;
    const card = primaryById.get(ref.targetRunId)!;
    const ok = ref.kind === "retry"
      ? Boolean(card.piReview?.retries?.some((r) => (r.retryRunId ?? "").trim() === ownId) || card.piReview?.stages?.some((s) => (s.retryRunId ?? "").trim() === ownId))
      : Boolean(card.segments?.some((s) => (s.segmentRunId ?? "").trim() === ownId));
    if (ok) return ref;
  }
  return null;
}

export const isMergedSubRunToolCall = (item: SwiftToolCallItem, primaryById?: ReadonlyMap<string, SwiftRunCard>) =>
  describeMergedSubRun(item, primaryById) !== null;

const extractJsonPathHint = (argsJson?: string | null): string => {
  const p = parseArgsJson(argsJson);
  if (!p) return "";
  for (const k of ["path", "file_path", "filePath", "command", "cmd"]) {
    if (typeof p[k] === "string" && (p[k] as string).trim()) return (p[k] as string).trim();
  }
  return "";
};

export function classifyToolIntent(item: SwiftToolCallItem, primaryById?: ReadonlyMap<string, SwiftRunCard>): ProcessIntentKind {
  const n = (item.toolName || "").trim().toLowerCase();
  if (DIRECT_INTENT[n]) return DIRECT_INTENT[n];
  if (n === "run_skydive_case") {
    const m = describeMergedSubRun(item, primaryById);
    return m?.kind === "retry" ? "merged_retry" : m?.kind === "segment" ? "merged_segment" : "automation";
  }
  if (n === "read") {
    const h = extractJsonPathHint(item.argsJson);
    return item.mediaUrl?.trim() || (h && IMAGE_PATH_RE.test(h)) || IMAGE_PATH_RE.test(`${item.argsSummary ?? ""} ${item.argsJson ?? ""}`)
      ? "inspect_frames" : "read_files";
  }
  if (n === "bash" || n === "shell" || n === "terminal") {
    const args = `${item.argsSummary ?? ""} ${item.argsJson ?? ""}`;
    return IOS_DIAG_RE.test(args) ? "ios_diag" : DEVTOOL_DIAG_RE.test(args) ? "devtool_diag" : EXTERNAL_TOOL_RE.test(args) ? "external_tool" : "shell_cmd";
  }
  return "other";
}

export function formatIntentChipLabel(kind: ProcessIntentKind, count: number, deviceKind?: "mobile" | "browser" | "desktop"): string {
  const n = Math.max(1, Math.round(count));
  const suf = n > 1 ? ` ×${n}` : "";
  const map: Record<ProcessIntentKind, string> = {
    inspect_frames: chatPick(`Inspected ${n} frame${n > 1 ? "s" : ""}`, `核对 ${n} 帧截图`),
    capture_screen: chatPick(`Captured ${n} screenshot${n > 1 ? "s" : ""}`, `截取 ${n} 张实时画面`),
    ios_diag: chatPick(`iOS diagnostics${suf}`, `排查 iOS 弹窗/设备${suf}`),
    devtool_diag: chatPick(`DevTool logs/network${suf}`, `排查 DevTool 日志/网络${suf}`),
    external_tool: chatPick(`External tool${suf}`, `执行外围工具/环境操作${suf}`),
    device_diagnose: chatPick(deviceKind === "browser" ? `Browser diagnostics${suf}` : deviceKind === "desktop" ? `Desktop diagnostics${suf}` : `Device diagnostics${suf}`, `${deviceKind === "browser" ? "诊断浏览器状态" : deviceKind === "desktop" ? "诊断桌面状态" : "诊断设备状态"}${suf}`),
    account_check: chatPick(`Account check${suf}`, `核验账号状态${suf}`),
    write_review: chatPick(`Recorded review${suf}`, `回写复核结论${suf}`),
    device_action: chatPick(deviceKind === "browser" ? `Browser action${suf}` : deviceKind === "desktop" ? `Desktop action${suf}` : `Device action${suf}`, `${deviceKind === "browser" ? "操作浏览器" : deviceKind === "desktop" ? "操作桌面" : deviceKind === "mobile" ? "操作设备" : "操作设备/浏览器"}${suf}`),
    read_files: chatPick(`Read ${n} file${n > 1 ? "s" : ""}`, `读取 ${n} 份文件`),
    shell_cmd: chatPick(`Ran ${n} command${n > 1 ? "s" : ""}`, `执行 ${n} 次命令`),
    ui_surface: chatPick(`Rendered card${suf}`, `渲染结构化卡片${suf}`),
    ask_user: chatPick(`User confirmed${suf}`, `已确认需求${suf}`),
    merged_retry: chatPick(`Retry merged${suf}`, `补跑已并入主报告${suf}`),
    merged_segment: chatPick(`Segment merged${suf}`, `续段已并入主报告${suf}`),
    automation: chatPick(`Automation run${suf}`, `执行自动化用例${suf}`),
    other: chatPick(`${n} action${n > 1 ? "s" : ""}`, `执行 ${n} 项操作`),
  };
  return map[kind] ?? chatPick(`${n} action${n > 1 ? "s" : ""}`, `执行 ${n} 项操作`);
}

export function formatRunningIntentLabel(kind: ProcessIntentKind, deviceKind?: "mobile" | "browser" | "desktop"): string {
  const map: Record<ProcessIntentKind, string> = {
    inspect_frames: chatPick("Inspecting frames…", "正在核对截图…"),
    capture_screen: chatPick("Capturing screen…", "正在截取画面…"),
    ios_diag: chatPick("Diagnosing device…", "正在排查设备…"),
    devtool_diag: chatPick("Inspecting DevTools…", "正在排查 DevTool…"),
    external_tool: chatPick("Running tool…", "正在执行外围工具…"),
    device_diagnose: chatPick(deviceKind === "browser" ? "Diagnosing browser…" : deviceKind === "desktop" ? "Diagnosing desktop…" : "Diagnosing device…", deviceKind === "browser" ? "正在诊断浏览器…" : deviceKind === "desktop" ? "正在诊断桌面…" : "正在诊断设备…"),
    account_check: chatPick("Checking account…", "正在核验账号…"),
    write_review: chatPick("Recording review…", "正在回写复核…"),
    device_action: chatPick(deviceKind === "browser" ? "Operating browser…" : deviceKind === "desktop" ? "Operating desktop…" : "Operating device…", deviceKind === "browser" ? "正在操作浏览器…" : deviceKind === "desktop" ? "正在操作桌面…" : "正在操作设备…"),
    read_files: chatPick("Reading files…", "正在读取文件…"),
    shell_cmd: chatPick("Running command…", "正在执行命令…"),
    ui_surface: chatPick("Rendering card…", "正在渲染卡片…"),
    ask_user: chatPick("Awaiting user input", "等待用户确认"),
    automation: chatPick("Running case…", "正在执行用例…"),
    merged_retry: chatPick("Retrying…", "正在补跑…"),
    merged_segment: chatPick("Running segment…", "正在续段执行…"),
    other: chatPick("Running…", "执行中…"),
  };
  return map[kind] ?? chatPick("Running…", "执行中…");
}

function formatSingleOtherChipLabel(item: SwiftToolCallItem): string {
  const key = (item.toolName || "").trim().toLowerCase();
  const mapped = readableToolLabel(key);
  if (mapped) return mapped;
  const humanOsp = formatHumanOspTool(item.toolName, item.argsSummary, item.argsJson);
  if (humanOsp) {
    const joined = humanOsp.summary ? `${humanOsp.label} · ${humanOsp.summary}` : humanOsp.label;
    return joined.length > 28 ? `${joined.slice(0, 27)}…` : joined;
  }
  const summary = stripHostFilesystemPaths((item.argsSummary || "").trim().replace(/\s+/g, " "));
  if (summary) return summary.length > 22 ? `${summary.slice(0, 21)}…` : summary;
  const rawName = (item.toolName || "").trim();
  if (rawName && rawName.toLowerCase() !== "tool") return rawName.length > 22 ? `${rawName.slice(0, 21)}…` : rawName;
  return chatPick("1 action", "执行 1 项操作");
}

function cleanFileStem(raw: string): string | null {
  const t = raw.trim().replace(/^["'`]|["'`]$/g, "");
  if (!t || t.startsWith("data:")) return null;
  const stem = (t.split(/[?#]/)[0] ?? t).split(/[\\/]/).filter(Boolean).pop()?.replace(/\.(?:jpe?g|png|webp|gif|heic)$/i, "");
  if (!stem) return null;
  return stem.match(/^(?:ckpt_S\d+|tick_\d+|peak_S\d+(?:_\d+)?)/i)?.[0] ?? (stem.length > 20 ? `${stem.slice(0, 19)}…` : stem);
}

export function deriveMediaLabel(item: SwiftToolCallItem, fallbackIdx: number): string {
  const j = cleanFileStem(extractJsonPathHint(item.argsJson));
  if (j) return j;
  const s = (item.argsSummary || "").trim();
  const fs = s ? cleanFileStem(s.match(/[^\s"'`]+\.(?:jpe?g|png|webp|gif|heic)\b/i)?.[0] ?? s) : null;
  if (fs && !/^capture$/i.test(fs)) return fs;
  const u = cleanFileStem(item.mediaUrl || "");
  if (u) return u;
  return (item.toolName || "").trim().toLowerCase() === "device_screenshot"
    ? (fallbackIdx === 1 ? chatPick("Live screen", "实时画面") : chatPick(`Screen ${fallbackIdx}`, `画面 ${fallbackIdx}`))
    : chatPick(`Screenshot ${fallbackIdx}`, `截图 ${fallbackIdx}`);
}

function buildCluster(
  items: SwiftToolCallItem[], deviceKind?: "mobile" | "browser" | "desktop",
  thinking: ProcessThinkingInfo | null = null, primaryById?: ReadonlyMap<string, SwiftRunCard>,
  forcedMergedKinds?: ReadonlyMap<string, "retry" | "segment">,
): ProcessCluster {
  const counts = new Map<ProcessIntentKind, number>();
  const singleOtherByKind = new Map<ProcessIntentKind, SwiftToolCallItem>();
  const order: ProcessIntentKind[] = [];
  const mediaItems: ProcessMediaItem[] = [];
  const seen = new Set<string>();
  const mergedIds: string[] = [];
  const runningKinds: ProcessIntentKind[] = [];
  let toolMs = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = 0;
  let shotSeq = 0;
  let runningCount = 0;
  let errorCount = 0;
  let lastRunning: ProcessIntentKind | null = null;
  for (const item of items) {
    const forced = forcedMergedKinds?.get(item.id);
    const kind: ProcessIntentKind = forced
      ? (forced === "segment" ? "merged_segment" : "merged_retry")
      : classifyToolIntent(item, primaryById);
    const isMerged = kind === "merged_retry" || kind === "merged_segment";
    const isAskPause = isAskUserConfirmationPause(item);
    const isProbeFallback = describeProbeFallback(item) !== null;
    if (isMerged) mergedIds.push(item.id);
    if (item.status === "running" || isAskPause) {
      runningCount++;
      lastRunning = kind;
      if (!runningKinds.includes(kind)) runningKinds.push(kind);
    } else if (item.status === "error" && !isMerged && !isProbeFallback) errorCount++;
    if (!counts.has(kind)) {
      order.push(kind);
      if (kind === "other") singleOtherByKind.set(kind, item);
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (typeof item.elapsedMs === "number" && Number.isFinite(item.elapsedMs) && item.elapsedMs > 0) toolMs += item.elapsedMs;
    if (typeof item.startedAtMs === "number" && Number.isFinite(item.startedAtMs) && item.startedAtMs > 0) {
      minStartMs = Math.min(minStartMs, item.startedAtMs);
      const endMs = typeof item.finishedAtMs === "number" && Number.isFinite(item.finishedAtMs) && item.finishedAtMs >= item.startedAtMs
        ? item.finishedAtMs
        : item.startedAtMs + (typeof item.elapsedMs === "number" && item.elapsedMs > 0 ? item.elapsedMs : 0);
      maxEndMs = Math.max(maxEndMs, endMs);
    }
    const url = extractToolImageUrl(item);
    if (url && !seen.has(url)) {
      seen.add(url);
      const isLive = (item.toolName || "").trim().toLowerCase() === "device_screenshot";
      mediaItems.push({
        id: `${item.id}-media`, url,
        label: deriveMediaLabel(item, isLive ? ++shotSeq : mediaItems.length + 1),
        caption: stripHostFilesystemPaths(item.argsSummary || "") || undefined, toolName: item.toolName,
      });
    }
  }
  const thinkMs = typeof thinking?.durationMs === "number" && Number.isFinite(thinking.durationMs) && thinking.durationMs > 0 ? thinking.durationMs : 0;
  const wallMs = Number.isFinite(minStartMs) && maxEndMs >= minStartMs ? maxEndMs - minStartMs : 0;
  return {
    id: items.length ? `cluster-${items[0].id}` : "cluster-thinking-only", items,
    chips: order.map((k) => {
      const count = counts.get(k) ?? 1;
      const label = k === "ask_user" && runningKinds.includes("ask_user")
        ? chatPick("Waiting for confirmation", "等待用户确认")
        : k === "ask_user"
          ? chatPick("Confirmed", "已确认")
        : k === "other" && count === 1 && singleOtherByKind.has(k)
          ? formatSingleOtherChipLabel(singleOtherByKind.get(k)!)
          : formatIntentChipLabel(k, count, deviceKind);
      return { kind: k, count, label };
    }),
    mediaItems, totalMs: wallMs > 0 ? wallMs : toolMs + thinkMs, ...(wallMs > 0 ? { wallMs } : {}), thinking, hasRunning: runningCount > 0, hasError: errorCount > 0,
    errorCount, runningCount,
    activeLabel: runningCount > 0 && lastRunning ? formatRunningIntentLabel(lastRunning, deviceKind) : null,
    runningKinds, ...(mergedIds.length ? { mergedSubRunIds: mergedIds } : {}),
  };
}

export function formatProcessFailureSummary(
  cluster: Pick<ProcessCluster, "items" | "errorCount" | "mergedSubRunIds">,
  pick = chatPick,
): string | null {
  const executed = cluster.items.filter((item) => item.status !== "running").length;
  const failed = cluster.errorCount ?? cluster.items.filter(
    (item) =>
      item.status === "error" &&
      !isAskUserConfirmationPause(item) &&
      !describeProbeFallback(item) &&
      !cluster.mergedSubRunIds?.includes(item.id),
  ).length;
  if (!failed) return null;
  return pick(`Ran ${executed} ${executed === 1 ? "tool" : "tools"} · ${failed} failed`, `已执行 ${executed} 项工具 · ${failed} 项失败`);
}

function targetRunIdFromReviewArgs(item: SwiftToolCallItem): string | null {
  const p = parseArgsJson(item.argsJson);
  for (const k of ["runId", "run_id"]) {
    if (typeof p?.[k] === "string" && (p[k] as string).trim()) return (p[k] as string).trim();
  }
  return null;
}

function runCardCompletenessScore(card: SwiftRunCard): number {
  return (card.piReview ? 1000 : 0)
    + (card.strongReview ? 500 : 0)
    + (card.isTerminal ? 100 : 0)
    + (card.stages?.length ?? 0) * 10
    + (card.ticks?.length ?? 0)
    + (card.segments?.length ?? 0) * 5
    + (card.activeRetry ? 20 : 0)
    + (card.activeSegment ? 20 : 0);
}

function pickPreferredRunCard(cards: readonly SwiftRunCard[]): SwiftRunCard {
  let best = cards[0]!;
  let bestScore = runCardCompletenessScore(best);
  for (let i = 1; i < cards.length; i++) {
    const candidate = cards[i]!;
    const score = runCardCompletenessScore(candidate);
    if (score >= bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  const piCard = best.piReview ? null : cards.find((c) => c.piReview);
  const strongCard = best.strongReview ? null : cards.find((c) => c.strongReview);
  if (!piCard && !strongCard) return best;
  return {
    ...best,
    ...(piCard ? { piReview: piCard.piReview } : {}),
    ...(strongCard ? { strongReview: strongCard.strongReview } : {}),
  };
}

export function buildProcessTimeline(toolCalls: SwiftToolCallItem[], opts: BuildProcessTimelineOptions = {}): ProcessTimelineResult {
  const { thinkingText, thinkingDurationMs, absorbThinking = false, deviceKind, primaryRunCards, isFailedTurn = false, suppressedRunIds } = opts;
  const trimT = (thinkingText ?? "").trim();
  const thinking: ProcessThinkingInfo | null = absorbThinking && trimT
    ? { text: trimT, durationMs: typeof thinkingDurationMs === "number" && Number.isFinite(thinkingDurationMs) && thinkingDurationMs > 0 ? thinkingDurationMs : null }
    : null;
  const cardsByRunId = new Map<string, SwiftRunCard[]>();
  const addCard = (card?: SwiftRunCard | null) => {
    const id = card?.runId?.trim();
    if (!id || suppressedRunIds?.has(id)) return;
    const existing = cardsByRunId.get(id);
    if (existing) existing.push(card!);
    else cardsByRunId.set(id, [card!]);
  };
  for (const c of primaryRunCards ?? []) addCard(c);
  for (const t of toolCalls) addCard(t.runCard);
  const primaryById = new Map<string, SwiftRunCard>();
  for (const [id, cards] of cardsByRunId) primaryById.set(id, pickPreferredRunCard(cards));
  const seenRunIds = new Set<string>(suppressedRunIds ?? []);
  const forcedMergedKinds = new Map<string, "retry" | "segment">();
  const rawEntries: ProcessTimelineEntry[] = [];
  let buf: SwiftToolCallItem[] = [];
  const flush = () => {
    if (buf.length) {
      rawEntries.push({ kind: "cluster", cluster: buildCluster(buf, deviceKind, null, primaryById, forcedMergedKinds) });
      buf = [];
    }
  };
  for (let i = 0; i < toolCalls.length; i++) {
    const item = toolCalls[i]!;
    if (item.precedingText?.trim()) flush();
    const runId = item.runCard?.runId?.trim() || "";
    if (runId && seenRunIds.has(runId)) {
      const subRef = extractSubRunRef(item);
      if (subRef) forcedMergedKinds.set(item.id, subRef.kind);
      buf.push({ ...item, runCard: null });
      continue;
    }
    const isFinalToolCall = i === toolCalls.length - 1;
    const isAskPause = isAskUserConfirmationPause(item);
    const isProbeFallback = describeProbeFallback(item) !== null;
    const isStandaloneError =
      item.status === "error" &&
      !isAskPause &&
      !isProbeFallback &&
      !isMergedSubRunToolCall(item, primaryById) &&
      (!isExploratoryTool(item.toolName) || (isFinalToolCall && isFailedTurn));
    const isSingle = Boolean(
      item.runCard ||
      isAskPause ||
      ((item.toolName || "").trim().toLowerCase() === "run_skydive_case" && item.status === "running") ||
      isStandaloneError,
    );
    if (isSingle) {
      if (runId) seenRunIds.add(runId);
      flush();
      const preferred = runId ? primaryById.get(runId) : undefined;
      rawEntries.push({
        kind: "single",
        item: preferred && preferred !== item.runCard ? { ...item, runCard: preferred } : item,
      });
    } else buf.push(item);
  }
  flush();

  const entries: ProcessTimelineEntry[] = [];
  const hasPrimaryPiReview = (primaryRunCards ?? []).some((c) => Boolean(c?.piReview));
  let lastRunCard: SwiftRunCard | null = (primaryRunCards ?? []).find((c) => Boolean(c?.piReview)) ?? null;
  const isDoneReviewWrite = (it: SwiftToolCallItem) => isReviewWriteTool(it) && it.status === "done";
  for (const entry of rawEntries) {
    if (entry.kind === "single") {
      if (entry.item.runCard) lastRunCard = entry.item.runCard;
      entries.push(entry);
      continue;
    }
    const c = entry.cluster;
    if (c.items.some(isDoneReviewWrite)) {
      const hasMatchingReview =
        Boolean(lastRunCard?.piReview) ||
        c.items.some((it) => {
          if (!isDoneReviewWrite(it)) return false;
          const tid = targetRunIdFromReviewArgs(it);
          return Boolean(tid && primaryById.get(tid)?.piReview);
        }) ||
        (entries.length === 0 && hasPrimaryPiReview);
      if (hasMatchingReview) {
        const remainingItems: SwiftToolCallItem[] = [];
        const foldedPreParts: string[] = [];
        for (const it of c.items) {
          if (isDoneReviewWrite(it)) {
            const pre = (it.precedingText ?? "").trim();
            if (pre) foldedPreParts.push(pre);
          } else {
            remainingItems.push(it);
          }
        }
        const foldedPre = foldedPreParts.join("\n\n");
        if (remainingItems.length === 0 && !c.thinking && c.mediaItems.length === 0 && (entries.length > 0 || !foldedPre)) {
          if (foldedPre && entries.length > 0) {
            const prev = entries[entries.length - 1]!;
            entries[entries.length - 1] = {
              ...prev,
              trailingText: prev.trailingText ? `${prev.trailingText}\n\n${foldedPre}` : foldedPre,
            };
          }
          continue;
        }
        const rebuilt = buildCluster(remainingItems, deviceKind, c.thinking, primaryById, forcedMergedKinds);
        const trailingText =
          [entry.trailingText, foldedPre].map((t) => (t ?? "").trim()).filter(Boolean).join("\n\n") || undefined;
        entries.push({ ...entry, cluster: rebuilt, ...(trailingText ? { trailingText } : {}) });
        continue;
      }
    }
    entries.push(entry);
  }

  let thinkingAbsorbed = false;
  if (thinking) {
    if (entries[0]?.kind === "cluster") {
      entries[0] = {
        ...entries[0],
        cluster: buildCluster(entries[0].cluster.items, deviceKind, thinking, primaryById, forcedMergedKinds),
      };
    } else entries.unshift({ kind: "cluster", cluster: buildCluster([], deviceKind, thinking, primaryById, forcedMergedKinds) });
    thinkingAbsorbed = true;
  }
  return { entries, thinkingAbsorbed };
}

export const isRunCardActive = (card?: SwiftRunCard | null): boolean => Boolean(card && (!card.isTerminal || card.activeRetry || card.activeSegment));
export const hasActiveRunCardInTurn = (msg?: SwiftChatMessage | null): boolean =>
  Boolean(msg && (isRunCardActive(msg.runCard) || (msg.toolCalls ?? []).some((t) => isRunCardActive(t.runCard))));
