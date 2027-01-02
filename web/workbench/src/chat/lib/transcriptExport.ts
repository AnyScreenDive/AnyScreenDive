import type {
  AgUiSurface,
  ChatImageAttachment,
  SwiftChatMessage,
  SwiftRunCard,
  SwiftToolCallItem,
} from "../types";
import { formatCompactionTokenDelta, isCompactionMessage } from "./contextUsage";

export interface TranscriptExportOptions {
  sessionId?: string | null;
  title?: string | null;
  platform?: string | null;
  deviceLabel?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  exportedAtMs?: number;
}

const LOCALHOST_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i;
const CORE_REL_RE = /^\/+(runs|chat-media)\//i;

function stripLocalPrefix(url: string): string {
  if (LOCALHOST_RE.test(url)) return url.replace(LOCALHOST_RE, "");
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null" &&
    url.startsWith(`${window.location.origin}/`)
  )
    return url.slice(window.location.origin.length + 1);
  return CORE_REL_RE.test(url) ? url.replace(/^\/+/, "") : url;
}

const fmtIso = (ms?: number | null): string | null => {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
};
const sanitizeUrl = (raw?: string | null): string | null => {
  const t = typeof raw === "string" ? raw.trim() : "";
  return !t || t.startsWith("data:") || t.startsWith("blob:") ? null : stripLocalPrefix(t);
};

export function resolveExportMediaPath(
  img: Pick<ChatImageAttachment, "relativePath" | "url" | "assetId" | "id" | "name">,
): string {
  if (typeof img.relativePath === "string" && img.relativePath.trim())
    return img.relativePath.trim().replace(/^\/+/, "");
  const url = typeof img.url === "string" ? img.url.trim() : "";
  if (url && !url.startsWith("data:") && !url.startsWith("blob:")) return stripLocalPrefix(url);
  return `chat-media/${(img.assetId || img.id || img.name || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_")}`;
}

const EXPORT_STATUS_LABELS: Record<string, string> = {
  pending: "待执行",
  running: "执行中",
  done: "已完成",
  error: "失败",
  skipped: "已跳过",
};

function totalWallSecOf(card: SwiftRunCard): number | null {
  if (typeof card.totalWallSec === "number" && Number.isFinite(card.totalWallSec)) return card.totalWallSec;
  if (typeof card.wallSec === "number" && Number.isFinite(card.wallSec)) return card.wallSec;
  return null;
}

function renderRunCardMd(card: SwiftRunCard): string[] {
  const wall = totalWallSecOf(card);
  const lines = [
    `### 自动化回放 \`${card.runId}\`（${card.statusLabel ?? card.status} · ${card.stagesPassed}/${card.totalStages}${wall !== null ? ` · ${wall.toFixed(1)}s` : ""}）`,
  ];
  if (card.failureKind) lines.push(`- 失败类型：${card.failureKind}`);
  for (const s of card.stages ?? []) {
    lines.push(
      `- Stage ${s.index} [${s.auditPassed === true ? "通过" : s.auditPassed === false ? "失败" : s.execDone ? "已完成" : "待执行"}]: ${s.act}${s.assertText ? ` — 断言：${s.assertText}` : ""}`,
    );
    if (s.frameRelativePath)
      lines.push(`  - 截图证据：![Stage ${s.index}](${s.frameRelativePath.replace(/^\/+/, "")})`);
  }
  if (card.errorText) lines.push(`> 错误：${card.errorText}`);
  return lines;
}

function renderToolCallMd(tc: SwiftToolCallItem): string[] {
  const pre = (tc.precedingText ?? "").trim();
  const ms =
    typeof tc.elapsedMs === "number" && Number.isFinite(tc.elapsedMs)
      ? ` (${Math.round(tc.elapsedMs)}ms)`
      : "";
  const media = sanitizeUrl(tc.mediaUrl);
  const statusText = EXPORT_STATUS_LABELS[tc.status] ?? tc.status;
  return [
    ...(pre ? ["", pre, ""] : []),
    `- 工具 \`${tc.toolName}\` [${statusText}]${ms}${tc.argsSummary ? ` — ${tc.argsSummary}` : ""}`,
    ...(media ? [`  - 截图：![${tc.toolName}](${media})`] : []),
    ...(tc.runCard ? ["", ...renderRunCardMd(tc.runCard)] : []),
  ];
}

function renderSurfaceMd(s: AgUiSurface): string[] {
  const h = "title" in s && s.title ? [`#### ${s.title}`, ""] : [];
  if (s.kind === "callout")
    return [`> **${s.title}**`, ...(s.body ? [`> ${s.body.replace(/\n/g, "\n> ")}`] : [])];
  if (s.kind === "key_value_table")
    return [
      ...h,
      "| 字段 | 值 |",
      "| --- | --- |",
      ...s.rows.map((r) => `| ${r.key} | ${r.value} |`),
    ];
  if (s.kind === "metric_grid")
    return [
      ...h,
      ...s.items.map((it) => `- **${it.label}**: ${it.value}${it.delta ? ` (${it.delta})` : ""}`),
    ];
  if (s.kind === "assertion_matrix")
    return [
      ...h,
      ...s.items.map(
        (it) =>
          `- [${it.passed === true ? "通过" : it.passed === false ? "失败" : "待执行"}] ${it.label}${it.reason ? ` — ${it.reason}` : ""}`,
      ),
    ];
  if (s.kind === "screenshot_gallery")
    return [
      ...h,
      ...s.items.flatMap((it) => {
        const r = sanitizeUrl(it.imageUrl);
        return r ? [`![${it.label}](${r})`] : [];
      }),
    ];
  if (s.kind === "step_timeline")
    return [
      ...h,
      ...s.steps.map(
        (st) =>
          `- [${EXPORT_STATUS_LABELS[st.status] ?? st.status}] ${st.label}${st.detail ? ` — ${st.detail}` : ""}`,
      ),
    ];
  return [];
}

export function formatTranscriptMarkdown(
  messages: readonly SwiftChatMessage[],
  opts: TranscriptExportOptions = {},
): string {
  const lines: string[] = [`# ${opts.title?.trim() || "AnyScreenDive Conversation"}`, ""];
  const dev = [opts.deviceLabel?.trim(), opts.platform?.trim()].filter(Boolean).join(" · "),
    exp = fmtIso(opts.exportedAtMs ?? Date.now());
  const meta = [
    opts.sessionId && `- **会话 ID**: \`${opts.sessionId}\``,
    dev && `- **目标设备**: ${dev}`,
    opts.modelId && `- **模型**: \`${opts.modelId}\``,
    opts.thinkingLevel && `- **思考强度**: \`${opts.thinkingLevel}\``,
    exp && `- **导出时间**: ${exp}`,
  ].filter(Boolean) as string[];
  if (meta.length) lines.push(...meta, "", "---", "");

  for (const msg of messages) {
    if (isCompactionMessage(msg)) {
      const d = formatCompactionTokenDelta(msg.tokensBefore, msg.tokensAfter);
      lines.push(
        "---",
        "",
        `> **上下文已压缩**${d ? `（${d}）` : ""}`,
        ...(msg.compactionSummary?.trim()
          ? [`> ${msg.compactionSummary.trim().replace(/\n/g, "\n> ")}`]
          : []),
        "",
        "---",
        "",
      );
      continue;
    }
    const ts = fmtIso(msg.createdAtMs),
      suf = ts ? ` · ${ts}` : "";
    if (msg.role === "user") {
      lines.push(
        `## 用户${suf}`,
        "",
        ...(msg.text.trim() ? [msg.text.trim(), ""] : []),
        ...(msg.images?.length
          ? [
              ...msg.images.map(
                (img) =>
                  `![${(img.name || img.assetId || "image").replace(/[\[\]]/g, "")}](${resolveExportMediaPath(img)})`,
              ),
              "",
            ]
          : []),
      );
      continue;
    }
    if (msg.role === "caseCheckRejected") {
      lines.push(
        `## 用例质检提示${suf}`,
        "",
        ...(msg.checkTitle ? [`**${msg.checkTitle}**`, ""] : []),
        ...(msg.checkIssues?.length ? [...msg.checkIssues.map((i) => `- ${i}`), ""] : []),
        ...(msg.checkSuggestion ? [`> 建议：${msg.checkSuggestion}`, ""] : []),
      );
      continue;
    }
    lines.push(`## 助手${suf}`, "");
    if (msg.thinkingText?.trim())
      lines.push(
        "<details>",
        "<summary>思考过程</summary>",
        "",
        msg.thinkingText.trim(),
        "",
        "</details>",
        "",
      );
    if (msg.toolCalls?.length) lines.push(...msg.toolCalls.flatMap(renderToolCallMd), "");
    if (msg.runCard) lines.push(...renderRunCardMd(msg.runCard), "");
    for (const s of msg.aguiSurfaces ?? []) {
      const out = renderSurfaceMd(s);
      if (out.length) lines.push(...out, "");
    }
    if (msg.text.trim()) lines.push(msg.text.trim(), "");
  }
  return `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}
