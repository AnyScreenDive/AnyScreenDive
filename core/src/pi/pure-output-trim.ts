/** Pure tool-output trimming, progress formatting, and bounded summary serialization. */

import { OSP_TOOL_ERROR_CODES } from "@anyscreendive/protocol";
import { trimJsonToolDataForBudget } from "./pure-json-trim.ts";
import {
  asRec,
  capText,
  MAX_OUTPUT_PREVIEW_BYTES,
  nonEmpty,
  posInt,
  slicePrefixSafe,
  sliceSuffixSafe,
  truncateUtf8,
} from "./pure-text-bytes.ts";

export {
  MAX_OUTPUT_PREVIEW_BYTES,
  serializedTextBlockBytes,
  truncateForTextBlock,
  truncateUtf8,
} from "./pure-text-bytes.ts";
export {
  formatSkydiveResultSummary,
  MAX_SKYDIVE_SUMMARY_BYTES,
  SKYDIVE_SUMMARY_NOTE,
  type SkydiveSummaryOptions,
} from "./pure-skydive-summary.ts";

export const MAX_TOOL_DATA_BYTES = 16_384;
export const DEFAULT_TRIM_HEAD_LINES = 30;
export const DEFAULT_TRIM_TAIL_LINES = 30;
const MAX_LIVE_TAIL_LINES = 3;

export interface HostToolProgressUpdate {
  readonly callId: string;
  readonly text: string;
  readonly liveTailLines: string[];
  readonly stageIndex?: number;
  readonly stageTotal?: number;
  readonly phase?: string;
  readonly runCard?: unknown;
}

const NOISY_CLIS: ReadonlyArray<[string, RegExp]> = [
  ["adb", /(?:^|[\s/"'=;|(&])adb(?:$|[\s"';|)&:])/i],
  ["pytest", /(?:^|[\s/"'=;|(&])pytest(?:$|[\s"';|)&:])/i],
  ["ffmpeg", /(?:^|[\s/"'=;|(&])ffmpeg(?:$|[\s"';|)&:])/i],
  ["curl", /(?:^|[\s/"'=;|(&])curl(?:$|[\s"';|)&:])/i],
];

const STAGE_PREFIX_RE = /^(?:\[?\s*S\d+|Stage\s+\d+)/i;

export type SkydiveOutcome = "pass" | "fail" | "inconclusive";

export type ToolResultCustomTrimPolicy = (input: {
  readonly toolName: string;
  readonly command?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly text: string;
}) => string | null | undefined;

export interface TrimNoisyCliOptions {
  readonly command?: string;
  readonly toolLabel?: string;
  readonly maxChars?: number;
  readonly maxLines?: number;
  readonly headLines?: number;
  readonly tailLines?: number;
  readonly extraNoisyClis?: ReadonlyArray<readonly [string, RegExp]>;
  readonly customPolicy?: ToolResultCustomTrimPolicy;
}

export interface FormatProgressOptions {
  readonly stagePrefixRe?: RegExp;
}

/** Resolves a strict three-state Skydive outcome (`pass` | `fail` | `inconclusive`). */
export function resolveSkydiveOutcome(payload: {
  readonly outcome?: unknown;
  readonly status?: unknown;
  readonly ok?: unknown;
  readonly inconclusiveCount?: unknown;
}): SkydiveOutcome {
  const norm = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const rawOutcome = norm(payload.outcome);
  const rawStatus = norm(payload.status);
  const incCount =
    typeof payload.inconclusiveCount === "number" && Number.isFinite(payload.inconclusiveCount)
      ? payload.inconclusiveCount
      : 0;
  if (
    rawOutcome === "fail" ||
    rawOutcome === "failed" ||
    rawStatus === "fail" ||
    rawStatus === "failed" ||
    rawStatus === "stopped" ||
    rawStatus === "interrupted" ||
    rawStatus === "error" ||
    rawStatus === "timeout" ||
    rawStatus === "max_steps"
  ) {
    return "fail";
  }
  if (
    rawOutcome === "inconclusive" ||
    rawOutcome === "impossible" ||
    rawStatus === "inconclusive" ||
    rawStatus === "impossible" ||
    incCount > 0
  ) {
    return "inconclusive";
  }
  if (payload.ok === false) return "fail";
  if (
    rawOutcome === "pass" ||
    rawOutcome === "passed" ||
    rawStatus === "pass" ||
    rawStatus === "passed" ||
    payload.ok === true
  ) {
    return "pass";
  }
  return "inconclusive";
}

export function detectNoisyCliTool(
  command: unknown,
  fallback = "bash",
  extraNoisyClis?: ReadonlyArray<readonly [string, RegExp]>,
): string {
  const cmd = nonEmpty(command);
  if (cmd) {
    const extraMatch = extraNoisyClis?.find(([, re]) => re.test(cmd))?.[0];
    if (extraMatch) return extraMatch;
    const builtInMatch = NOISY_CLIS.find(([, re]) => re.test(cmd))?.[0];
    if (builtInMatch) return builtInMatch;
  }
  return nonEmpty(fallback) || "bash";
}

function takeBudget(lines: string[], maxChars: number, fromEnd: boolean): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of fromEnd ? [...lines].reverse() : lines) {
    const need = (kept.length ? 1 : 0) + line.length;
    if (used + need <= maxChars) {
      kept.push(line);
      used += need;
    } else {
      if (!kept.length) {
        kept.push(fromEnd ? sliceSuffixSafe(line, Math.max(1, maxChars)) : slicePrefixSafe(line, Math.max(1, maxChars)));
      }
      break;
    }
  }
  return fromEnd ? kept.reverse() : kept;
}

export function trimNoisyCliOutput(
  text: unknown,
  opts: TrimNoisyCliOptions = {},
) {
  const exp = nonEmpty(opts.toolLabel);
  const toolLabel =
    exp && exp !== "bash" ? exp : detectNoisyCliTool(opts.command, exp || "bash", opts.extraNoisyClis);
  if (typeof text !== "string" || !text) {
    return { text: typeof text === "string" ? text : "", trimmed: false, trimmedLines: 0, trimmedChars: 0, toolLabel };
  }
  const maxC = posInt(opts.maxChars) ?? 6000;
  const maxL = posInt(opts.maxLines) ?? 120;
  const hL = posInt(opts.headLines) ?? DEFAULT_TRIM_HEAD_LINES;
  const tL = posInt(opts.tailLines) ?? DEFAULT_TRIM_TAIL_LINES;
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (norm.length <= maxC && lines.length <= maxL) {
    return { text, trimmed: false, trimmedLines: 0, trimmedChars: 0, toolLabel };
  }
  const mark = (l: number, c: number) => `\n... [trimmed ${l} lines / ${c} chars of ${toolLabel} output] ...\n`;
  if (lines.length > hL + tL) {
    let head = lines.slice(0, hL);
    let tail = lines.slice(-tL);
    const budget = Math.max(200, Math.floor(maxC * 0.9));
    if (head.join("\n").length + tail.join("\n").length > budget) {
      head = takeBudget(head, Math.floor(budget / 2), false);
      tail = takeBudget(tail, Math.floor(budget / 2), true);
    }
    const h = head.join("\n");
    const t = tail.join("\n");
    const trimmedLines = Math.max(0, lines.length - head.length - tail.length);
    const trimmedChars = Math.max(0, norm.length - h.length - t.length);
    return { text: `${h}${mark(trimmedLines, trimmedChars)}${t}`, trimmed: true, trimmedLines, trimmedChars, toolLabel };
  }
  const half = Math.max(100, Math.floor(maxC * 0.45));
  const head = slicePrefixSafe(norm, half);
  const tail = sliceSuffixSafe(norm, half);
  const omitted = norm.slice(head.length, Math.max(head.length, norm.length - tail.length));
  const trimmedLines = (omitted.match(/\n/g) || []).length;
  return {
    text: `${head}${mark(trimmedLines, omitted.length)}${tail}`,
    trimmed: true,
    trimmedLines,
    trimmedChars: omitted.length,
    toolLabel,
  };
}

export const createToolResultTrimHandler =
  (options: TrimNoisyCliOptions = {}) =>
  (ev: {
    toolName?: string;
    input?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
    structuredContent?: Record<string, unknown>;
  }) => {
    if (!ev || !Array.isArray(ev.content) || !ev.content.length) {
      return undefined;
    }
    const toolName = ev.toolName ?? "";
    const isShellTool = ["bash", "shell", "exec"].includes(toolName);
    if (!isShellTool && !options.customPolicy) {
      return undefined;
    }
    const command = typeof ev.input?.command === "string" ? ev.input.command : "";
    const opts = { ...options, command, toolLabel: isShellTool ? "bash" : toolName || "tool" };
    let any = false;
    const trimBlockText = (rawText: string): { text: string; trimmed: boolean } => {
      if (options.customPolicy) {
        const custom = options.customPolicy({
          toolName,
          ...(command ? { command } : {}),
          ...(ev.input ? { input: ev.input } : {}),
          text: rawText,
        });
        if (typeof custom === "string" && custom !== rawText) {
          return { text: custom, trimmed: true };
        }
      }
      if (!isShellTool) return { text: rawText, trimmed: false };
      const res = trimNoisyCliOutput(rawText, opts);
      return { text: res.text, trimmed: res.trimmed };
    };
    const content = ev.content.map((block) => {
      if (block?.type !== "text" || typeof block.text !== "string") return block;
      const res = trimBlockText(block.text);
      if (!res.trimmed) return block;
      any = true;
      return { ...block, text: res.text };
    });
    if (!any) return undefined;
    const sc = asRec(ev.structuredContent);
    const outRes = typeof sc?.output === "string" ? trimBlockText(sc.output) : null;
    return {
      content,
      ...(sc ? { structuredContent: { ...sc, ...(outRes?.trimmed ? { output: outRes.text, truncated: true } : {}) } } : {}),
    };
  };

function mergeTail(prev: unknown[], incoming: unknown[]): string[] {
  const out: string[] = [];
  for (const raw of [...prev, ...incoming]) {
    const line = capText(raw, 240);
    if (line && out.at(-1) !== line) out.push(line);
  }
  return out.slice(-MAX_LIVE_TAIL_LINES);
}

export function formatHostToolProgress(
  msg: unknown,
  prevTail: string[] = [],
  opts?: FormatProgressOptions,
): HostToolProgressUpdate | null {
  const safe = asRec(msg) ?? {};
  const stageIndex = posInt(safe.stageIndex);
  const stageTotal = posInt(safe.stageTotal);
  const phase = nonEmpty(safe.phase);
  const runCard = asRec(safe.runCard) ?? undefined;
  const pfx = stageIndex !== null ? `[S${stageIndex}${stageTotal ? `/${stageTotal}` : ""}]` : "";
  const rawMsg = nonEmpty(safe.message);
  const prefixRe = opts?.stagePrefixRe ?? STAGE_PREFIX_RE;
  let text =
    nonEmpty(safe.text) ??
    (rawMsg ? (pfx && !prefixRe.test(rawMsg) ? `${pfx} ${rawMsg}` : rawMsg) : [pfx, phase].filter(Boolean).join(" ").trim());
  const liveTailLines =
    Array.isArray(safe.liveTailLines) && safe.liveTailLines.length
      ? mergeTail([], safe.liveTailLines)
      : mergeTail(prevTail, text.replace(/\r\n/g, "\n").split("\n").map((l) => capText(l, 240)).filter(Boolean));
  if (!text && liveTailLines.length) text = liveTailLines.at(-1)!;
  if (!text && !liveTailLines.length) return null;
  return {
    callId: nonEmpty(safe.callId) ?? "",
    text,
    liveTailLines,
    ...(stageIndex !== null ? { stageIndex } : {}),
    ...(stageTotal !== null ? { stageTotal } : {}),
    ...(phase ? { phase } : {}),
    ...(runCard ? { runCard } : {}),
  };
}

export function buildToolUpdateEventPayloads(
  event: { toolCallId?: string; partialResult?: unknown } | undefined,
  truncatePreview?: (s: string) => string,
  opts?: FormatProgressOptions,
) {
  const toolCallId = nonEmpty(event?.toolCallId) ?? "";
  const pr = asRec(event?.partialResult);
  const det = asRec(pr?.details);
  const contentText = (Array.isArray(pr?.content) ? pr.content : [])
    .map((b) => {
      const r = asRec(b);
      return r?.type === "text" && typeof r.text === "string" ? r.text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  const structured = Boolean(
    det &&
      (typeof det.callId === "string" ||
        Array.isArray(det.liveTailLines) ||
        det.stageIndex !== undefined ||
        det.phase !== undefined ||
        det.runCard !== undefined),
  );
  const formatted = formatHostToolProgress(
    {
      ...(structured ? det : {}),
      text: (structured ? nonEmpty(det?.text) : null) || contentText || nonEmpty(event?.partialResult) || "",
    },
    [],
    opts,
  );
  if (!formatted) return null;
  const { callId, text, ...rest } = formatted;
  const shared = { ...(callId ? { callId } : {}), ...rest };
  return {
    progress: { toolCallId, text, ...shared },
    legacyUpdate: {
      type: "tool_update" as const,
      toolCallId,
      outputPreview: truncatePreview ? truncatePreview(text) : text,
      ...shared,
    },
  };
}

export function safeStringifyArgs(args: unknown, maxBytes = MAX_OUTPUT_PREVIEW_BYTES): string {
  try {
    return truncateUtf8(JSON.stringify(args ?? {}, null, 2), maxBytes);
  } catch {
    return "{}";
  }
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
  const rec = asRec(args);
  if (!rec) return "";
  if (toolName === "bash" && typeof rec.command === "string") return capText(rec.command, 120);
  if (toolName === "run_skydive_case") {
    const goalText = rec.goal ?? rec.prompt;
    if (typeof goalText === "string") return capText(goalText, 120);
  }
  if (typeof rec.url === "string") return capText(rec.url, 120);
  if (typeof rec.path === "string") return capText(rec.path, 120);
  if (typeof rec.action === "string") return capText(rec.action, 80);
  const keys = Object.keys(rec);
  return keys.length ? capText(keys.join(", "), 100) : "";
}


export interface BridgedToolReplyContent {
  readonly content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  readonly details: Record<string, unknown>;
  readonly isError?: boolean;
}

/**
 * Formats an OSP v1 `ToolCallResponse` for Pi Harness:
 * - Includes `summary` plus head+tail trimmed serialized `data` (`<= 16 KiB`) so structured
 *   outputs (`locate_elements`, `list_tabs`, `eval_console_errors`) reach the model intact.
 * - Maps `content` `image` blocks into Pi multimodal blocks and `artifact` blocks to text refs.
 * - Preserves `ledgerEntries` (compat `data.ledger_entries`), `errorCode`, `outcomeUnknown`, `fatal`.
 */
export function formatBridgedToolResultContent(
  response: {
    readonly ok: boolean;
    readonly summary?: string;
    readonly data?: Record<string, unknown>;
    readonly content?: ReadonlyArray<Record<string, unknown>>;
    readonly ledgerEntries?: ReadonlyArray<Record<string, unknown>>;
    readonly errorCode?: string;
    readonly error?: string | null;
    readonly hint?: string;
    readonly outcomeUnknown?: boolean;
    readonly fatal?: boolean;
  },
  meta: {
    readonly toolkitId: string;
    readonly toolName: string;
    readonly readOnly: boolean;
    readonly idempotent: boolean;
    readonly timeoutMs: number;
  },
): BridgedToolReplyContent {
  const parts: string[] = [];
  const headline = nonEmpty(response.summary) ?? (response.ok ? "ok" : nonEmpty(response.error) ?? "error");
  if (!response.ok && (response.errorCode || response.outcomeUnknown !== undefined)) {
    parts.push(`[errorCode=${response.errorCode ?? "ERROR"} outcomeUnknown=${Boolean(response.outcomeUnknown)}] ${headline}`);
  } else {
    parts.push(headline);
  }
  if (response.error && nonEmpty(response.summary) && response.error !== response.summary) {
    parts.push(`error: ${response.error}`);
  }
  const hintText = nonEmpty(response.hint);
  if (!response.ok && response.errorCode === OSP_TOOL_ERROR_CODES.CAPABILITY_UNSUPPORTED) {
    parts.push("No write side effects occurred; visual fallback is safe.");
  }
  if (!response.ok && hintText) {
    parts.push(`hint: ${hintText}`);
  }

  const contentBlocks: BridgedToolReplyContent["content"] = [];
  if (Array.isArray(response.content)) {
    for (const block of response.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text);
      } else if (block.type === "image" && typeof block.dataBase64 === "string" && typeof block.mimeType === "string") {
        if (typeof block.label === "string" && block.label.trim()) parts.push(`[image: ${block.label.trim()}]`);
        contentBlocks.push({ type: "image", data: block.dataBase64, mimeType: block.mimeType });
      } else if (block.type === "artifact" && typeof block.name === "string") {
        const loc = nonEmpty(block.uri) ?? nonEmpty(block.path) ?? "";
        const size = typeof block.byteSize === "number" ? `, ${block.byteSize}B` : "";
        parts.push(`[artifact: ${block.name} (${String(block.mimeType ?? "application/octet-stream")}${size})${loc ? ` ${loc}` : ""}]`);
      }
    }
  }

  if (response.data && Object.keys(response.data).length > 0) {
    const prefixChars = parts.reduce((sum, part) => sum + part.length + 1, 0);
    const dataBudget = Math.max(1024, MAX_TOOL_DATA_BYTES + 1024 - prefixChars - 64);
    const trimmed = trimJsonToolDataForBudget(response.data, dataBudget, { toolLabel: meta.toolName });
    if (trimmed.text) parts.push(trimmed.text);
  }

  const rawText = parts.join("\n");
  const finalText = trimNoisyCliOutput(rawText, {
    toolLabel: meta.toolName,
    maxChars: MAX_TOOL_DATA_BYTES + 2048,
    maxLines: 240,
  }).text;

  const compatLedger =
    response.ledgerEntries ??
    (Array.isArray(response.data?.ledger_entries)
      ? (response.data.ledger_entries as Record<string, unknown>[])
      : undefined);

  return {
    content: [{ type: "text", text: finalText }, ...contentBlocks],
    ...(response.ok ? {} : { isError: true }),
    details: {
      ok: response.ok,
      toolkitId: meta.toolkitId,
      toolName: meta.toolName,
      readOnly: meta.readOnly,
      idempotent: meta.idempotent,
      timeoutMs: meta.timeoutMs,
      ...(response.data ? { data: response.data } : {}),
      ...(compatLedger ? { ledgerEntries: compatLedger } : {}),
      ...(response.errorCode ? { errorCode: response.errorCode } : {}),
      ...(response.error !== undefined && response.error !== null ? { error: response.error } : {}),
      ...(hintText ? { hint: hintText } : {}),
      ...(response.outcomeUnknown !== undefined ? { outcomeUnknown: response.outcomeUnknown } : {}),
      ...(response.fatal !== undefined ? { fatal: response.fatal } : {}),
    },
  };
}
