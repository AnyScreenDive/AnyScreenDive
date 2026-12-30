/** Clean Markdown export for AnyScreenDive chat transcripts and Skydive run cards. */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { toIsoTimestampUtc, type RunCard } from "@anyscreendive/protocol";
import writeFileAtomic from "write-file-atomic";
import type { PersistedChatMessage } from "../pi/session-persistence.ts";

export interface TranscriptExportMetadata {
  readonly title: string;
  readonly deviceLabel: string;
  readonly pluginId?: string;
  readonly deviceId: string;
  readonly platform: string;
  readonly sessionId?: string;
  readonly modelId: string;
  readonly thinkingLevel?: string;
  readonly exportedAt?: Date | number | string;
}

export function renderRunCardMarkdown(card: RunCard): string {
  const lines = [
    `### Skydive Run \`${card.runId}\` — ${card.status} (${card.stagesPassed}/${card.totalStages})`,
    ...(card.hasWriteAction ? ["- **Write action latched:** `true`"] : []),
    ...(card.errorText ? [`- **Error:** ${card.errorText}`] : []),
  ];
  for (const st of card.stages) {
    const verdict = st.auditVerdict?.toLowerCase();
    const mark =
      verdict === "inconclusive"
        ? "[INCONCLUSIVE]"
        : st.auditPassed === true
          ? "[PASS]"
          : st.auditPassed === false
            ? "[FAIL]"
            : st.execDone
              ? "[DONE]"
              : "[PENDING]";
    const reason = st.auditReason?.trim() ? ` — ${st.auditReason.trim()}` : "";
    lines.push(`- Stage ${st.index} ${mark}: ${st.act}${reason}`);
  }
  return lines.join("\n");
}

export function renderChatMarkdown(
  messages: readonly PersistedChatMessage[],
  meta: TranscriptExportMetadata,
): string {
  const lines = [
    `# ${meta.title.trim() || "AnyScreenDive Session"}`,
    "",
    `- **Device**: ${meta.deviceLabel} (\`${meta.pluginId ? `${meta.pluginId}:${meta.deviceId}` : meta.deviceId}\`)`,
    `- **Platform**: ${meta.platform}`,
    ...(meta.sessionId ? [`- **Session ID**: \`${meta.sessionId}\``] : []),
    `- **Model**: \`${meta.modelId}\`${meta.thinkingLevel ? ` (thinking: \`${meta.thinkingLevel}\`)` : ""}`,
    `- **Exported**: ${toIsoTimestampUtc(meta.exportedAt ?? new Date())}`,
    "",
  ];

  for (const msg of messages) {
    if (msg.role === "compaction") {
      lines.push("---", "> Context compacted", "");
      continue;
    }
    const ts = msg.createdAt || (msg.createdAtMs ? toIsoTimestampUtc(msg.createdAtMs) : "");
    if (msg.role === "user") {
      lines.push(`## User${ts ? ` · ${ts}` : ""}`, "");
      if (typeof msg.text === "string" && msg.text.trim()) lines.push(msg.text.trim(), "");
    } else {
      lines.push(`## Assistant${ts ? ` · ${ts}` : ""}`, "");
      for (const tc of msg.toolCalls ?? []) {
        const args = tc.argsSummary?.trim() ? `: ${tc.argsSummary.trim()}` : "";
        lines.push(`- **Tool \`${tc.toolName}\`** [${tc.status}]${args}`);
        if (tc.outputPreview?.trim()) {
          lines.push("  ```text", `  ${tc.outputPreview.trim().slice(0, 600)}`, "  ```");
        }
        if (tc.runCard) lines.push("", renderRunCardMarkdown(tc.runCard), "");
      }
      if (msg.runCard) lines.push("", renderRunCardMarkdown(msg.runCard), "");
      if (typeof msg.text === "string" && msg.text.trim()) lines.push(msg.text.trim(), "");
    }
  }
  return lines.join("\n");
}

export async function exportTranscriptMarkdown(opts: {
  destinationPath: string;
  messages: readonly PersistedChatMessage[];
  metadata: TranscriptExportMetadata;
}): Promise<string> {
  const dest = path.resolve(opts.destinationPath);
  await mkdir(path.dirname(dest), { recursive: true });
  const md = renderChatMarkdown(opts.messages, opts.metadata);
  await writeFileAtomic(dest, md, { encoding: "utf8" });
  return dest;
}
