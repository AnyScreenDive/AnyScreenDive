/** Pure tool-output trimming, progress formatting, and bounded summary serialization. */

import { trimJsonToolDataForBudget } from "./pure-json-trim.ts";

export const MAX_OUTPUT_PREVIEW_BYTES = 4096;
export const MAX_TOOL_DATA_BYTES = 16_384;
export const MAX_SKYDIVE_SUMMARY_BYTES = 4000;
const MAX_LEDGER_SUMMARY_ENTRIES = 16;
const DO_NOT_RUN_BASH_NOTE =
  "Do NOT run bash (ls/cat/find/python) on runDirectoryPath or digest.txt; use read directly for any extra frame.";
export const SKYDIVE_SUMMARY_NOTE =
  `All stage verdicts, verification states, observed evidence, evidence frames (F# -> path), and cross-stage ledger entries are included above and shown in the RunCard. ${DO_NOT_RUN_BASH_NOTE}`;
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

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function posInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : null;
}

function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function sliceSuffixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let start = str.length - maxUnits;
  const first = str.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return str.slice(start);
}

function capText(value: unknown, max: number): string {
  const s = String(value ?? "").trim();
  return !s ? "" : s.length <= max ? s : `${slicePrefixSafe(s, Math.max(1, max - 1))}…`;
}

export function truncateUtf8(text: unknown, maxBytes = MAX_OUTPUT_PREVIEW_BYTES): string {
  if (typeof text !== "string") return "";
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const suffix = "\n…(truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
    return buf.subarray(0, end).toString("utf8");
  }
  let end = maxBytes - suffixBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8") + suffix;
}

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

export interface SkydiveSummaryOptions {
  readonly maxBytes?: number;
  readonly summaryNote?: string;
  readonly trimFn?: (text: string, label: string, maxChars: number) => string;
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

export function serializedTextBlockBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify([{ type: "text", text }]), "utf8");
}

export function truncateForTextBlock(raw: string, maxSerializedBytes = MAX_OUTPUT_PREVIEW_BYTES): string {
  let limit = Math.min(Buffer.byteLength(raw, "utf8"), maxSerializedBytes);
  let out = truncateUtf8(raw, limit);
  while (serializedTextBlockBytes(out) > maxSerializedBytes && limit > 32) {
    const excess = serializedTextBlockBytes(out) - maxSerializedBytes;
    limit = Math.max(32, limit - Math.max(16, excess));
    out = truncateUtf8(raw, limit);
  }
  return out;
}

function normalizeLedgerKey(key: string): string {
  return key.trim().toLowerCase().replace(/\s+/g, " ");
}

function ledgerKeysRelated(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length < 2 || !longer.endsWith(shorter)) return false;
  const boundary = longer[longer.length - shorter.length - 1];
  return boundary === undefined || /[\s:|,;/_-]/.test(boundary);
}

/** Deduplicates ledger entries with identical values and equal/related keys (e.g. prefixed duplicates). */
function dedupeLedgerEntries(rawEntries: readonly unknown[]): unknown[] {
  const kept: Array<{ raw: unknown; rec: Record<string, unknown> | null; normKey: string; normValue: string }> = [];
  for (const raw of rawEntries) {
    const rec = asRec(raw);
    if (!rec) {
      kept.push({ raw, rec: null, normKey: "", normValue: "" });
      continue;
    }
    const key = typeof rec.key === "string" ? rec.key : "";
    const value = typeof rec.value === "string" ? rec.value : String(rec.value ?? "");
    const normKey = normalizeLedgerKey(key);
    const normValue = value.trim().toLowerCase();
    const match = kept.find(
      (existing) =>
        existing.rec !== null &&
        existing.normValue === normValue &&
        ledgerKeysRelated(existing.normKey, normKey),
    );
    if (!match) {
      kept.push({ raw, rec, normKey, normValue });
      continue;
    }
    const merged: Record<string, unknown> = { ...match.rec };
    if (rec.verified === true && merged.verified !== true) merged.verified = true;
    if (!merged.framePath && typeof rec.framePath === "string" && rec.framePath) {
      merged.framePath = rec.framePath;
    }
    if (key && key.length < String(merged.key ?? "").length) merged.key = key;
    match.raw = merged;
    match.rec = merged;
    if (normKey.length < match.normKey.length) match.normKey = normKey;
  }
  return kept.map((entry) => entry.raw);
}

export function formatSkydiveResultSummary(
  payload: Record<string, unknown>,
  opts?: SkydiveSummaryOptions,
): string {
  const explicitMax = posInt(opts?.maxBytes);
  const maxBytes = explicitMax ?? MAX_SKYDIVE_SUMMARY_BYTES;
  const fitsBudget = (text: string): boolean =>
    Buffer.byteLength(text, "utf8") <= maxBytes &&
    (explicitMax !== null || serializedTextBlockBytes(text) <= MAX_OUTPUT_PREVIEW_BYTES);
  const customNote = opts?.summaryNote;
  const cap = (value: unknown, max: number, label: string): string => {
    const s = String(value ?? "").trim();
    if (!s) return "";
    if (opts?.trimFn) return opts.trimFn(s, label, max);
    return capText(s, max);
  };
  const status = String(payload.status ?? "unknown");
  const passed = typeof payload.stagesPassed === "number" ? payload.stagesPassed : 0;
  const total = typeof payload.totalStages === "number" ? payload.totalStages : 0;
  const outcome = typeof payload.outcome === "string" ? payload.outcome : status;
  const header = `Skydive run ${String(payload.runId ?? "")}: ${status} (outcome=${outcome}, stages=${passed}/${total})`;

  const omissions = new Set<string>();
  const shortened = new Set<string>();
  const noteFor = (): string => {
    if (customNote) return customNote;
    if (omissions.size === 0 && shortened.size === 0) return SKYDIVE_SUMMARY_NOTE;
    const details = [...omissions, ...shortened];
    return `Budget-trimmed summary (${details.join(", ")}); only fields shown above are included, full details remain in the RunCard. ${DO_NOT_RUN_BASH_NOTE}`;
  };
  const render = (body: Record<string, unknown>) => `${header}\n${JSON.stringify(body)}\n${noteFor()}`;

  const rawLedger = Array.isArray(payload.ledger) ? dedupeLedgerEntries(payload.ledger) : [];
  if (Array.isArray(payload.ledger) && rawLedger.length < payload.ledger.length) {
    shortened.add("duplicate ledger entries");
  }
  if (Array.isArray(payload.ledger) && rawLedger.length > MAX_LEDGER_SUMMARY_ENTRIES) {
    omissions.add("extra ledger entries");
  }
  const cappedLedger = rawLedger.length
    ? rawLedger.slice(0, MAX_LEDGER_SUMMARY_ENTRIES).map((raw) => {
        const rec = asRec(raw);
        if (!rec) return raw;
        const rawKey = typeof rec.key === "string" ? rec.key : "";
        const rawValue = typeof rec.value === "string" ? rec.value : "";
        const key = rawKey ? cap(rawKey, 64, "ledger.key") : "";
        const value = rawValue ? cap(rawValue, 120, "ledger.value") : "";
        if (key.length < rawKey.trim().length || value.length < rawValue.trim().length) {
          shortened.add("ledger text");
        }
        return {
          ...rec,
          ...(rawKey ? { key } : {}),
          ...(rawValue ? { value } : {}),
        };
      })
    : undefined;
  const boundedPayload: Record<string, unknown> = cappedLedger ? { ...payload, ledger: cappedLedger } : { ...payload };
  if (Array.isArray(boundedPayload.failedStages) && boundedPayload.failedStages.length === 0) {
    delete boundedPayload.failedStages;
  }
  if (Array.isArray(boundedPayload.forensics) && boundedPayload.forensics.length === 0) {
    delete boundedPayload.forensics;
  }
  const compact = render(boundedPayload);
  if (fitsBudget(compact)) return compact;

  const workingStages = Array.isArray(boundedPayload.stages)
    ? boundedPayload.stages.map((raw) => {
        const rec = asRec(raw);
        if (!rec) return null;
        const copy: Record<string, unknown> = { ...rec };
        if (Array.isArray(rec.assertions)) {
          copy.assertions = rec.assertions.map((a) => (asRec(a) ? { ...asRec(a)! } : a));
        }
        return copy;
      }).filter((x): x is Record<string, unknown> => x !== null)
    : undefined;
  const workingRetryStages = Array.isArray(boundedPayload.retryStages)
    ? boundedPayload.retryStages.slice(0, 8).map((raw) => {
        const rec = asRec(raw);
        return rec ? { ...rec } : null;
      }).filter((x): x is Record<string, unknown> => x !== null)
    : undefined;

  const body: Record<string, unknown> = {
    ok: Boolean(boundedPayload.ok),
    status,
    outcome,
    runId: boundedPayload.runId,
    stagesPassed: passed,
    totalStages: total,
    ...(typeof boundedPayload.verifiedStages === "number" ? { verifiedStages: boundedPayload.verifiedStages } : {}),
    ...(typeof boundedPayload.executedUnverifiedStages === "number"
      ? { executedUnverifiedStages: boundedPayload.executedUnverifiedStages }
      : {}),
    ...(typeof boundedPayload.effectiveMaxWallSec === "number"
      ? { effectiveMaxWallSec: boundedPayload.effectiveMaxWallSec }
      : {}),
    ...(typeof boundedPayload.taskRemainingSec === "number"
      ? { taskRemainingSec: boundedPayload.taskRemainingSec }
      : {}),
    hasWriteAction: Boolean(boundedPayload.hasWriteAction),
    inconclusiveCount: boundedPayload.inconclusiveCount ?? 0,
    wallSec: boundedPayload.wallSec ?? 0,
    ...(boundedPayload.totalWallSec !== undefined && boundedPayload.totalWallSec !== null
      ? { totalWallSec: boundedPayload.totalWallSec }
      : {}),
    runDirectoryPath: boundedPayload.runDirectoryPath,
    ...(typeof boundedPayload.framesDir === "string" ? { framesDir: boundedPayload.framesDir } : {}),
    ...(typeof boundedPayload.retryRunId === "string" ? { retryRunId: boundedPayload.retryRunId } : {}),
    ...(typeof boundedPayload.retryOutcome === "string" ? { retryOutcome: boundedPayload.retryOutcome } : {}),
    ...(typeof boundedPayload.retryStatus === "string" ? { retryStatus: boundedPayload.retryStatus } : {}),
    ...(typeof boundedPayload.retryFailureKind === "string" && boundedPayload.retryFailureKind ? { retryFailureKind: boundedPayload.retryFailureKind } : {}),
    ...(typeof boundedPayload.retryStagesPassed === "number" ? { retryStagesPassed: boundedPayload.retryStagesPassed } : {}),
    ...(typeof boundedPayload.retryTotalStages === "number" ? { retryTotalStages: boundedPayload.retryTotalStages } : {}),
    ...(typeof boundedPayload.retryInconclusiveCount === "number" ? { retryInconclusiveCount: boundedPayload.retryInconclusiveCount } : {}),
    ...(typeof boundedPayload.retryWallSec === "number" ? { retryWallSec: boundedPayload.retryWallSec } : {}),
    ...(typeof boundedPayload.retryTotalWallSec === "number" ? { retryTotalWallSec: boundedPayload.retryTotalWallSec } : {}),
    ...(typeof boundedPayload.retryError === "string" ? { retryError: cap(boundedPayload.retryError, 300, "retryError") } : {}),
    ...(workingRetryStages?.length ? { retryStages: workingRetryStages } : typeof boundedPayload.retryStages === "number" ? { retryStages: boundedPayload.retryStages } : {}),
    ...(boundedPayload.hasVideo !== undefined ? { hasVideo: Boolean(boundedPayload.hasVideo) } : {}),
    ...(boundedPayload.errorCode ? { errorCode: boundedPayload.errorCode } : {}),
    ...(typeof boundedPayload.failureKind === "string" && boundedPayload.failureKind
      ? { failureKind: boundedPayload.failureKind }
      : {}),
    ...(Array.isArray(boundedPayload.attemptedWriteTools) && boundedPayload.attemptedWriteTools.length > 0
      ? { attemptedWriteTools: boundedPayload.attemptedWriteTools }
      : {}),
    ...(typeof boundedPayload.error === "string" ? { error: cap(boundedPayload.error, 400, "error") } : {}),
    ...(workingStages?.length ? { stages: workingStages } : {}),
    ...(Array.isArray(boundedPayload.failedStages) && boundedPayload.failedStages.length > 0 ? { failedStages: boundedPayload.failedStages.map((raw) => {
      const stage = asRec(raw);
      return {
        stageIndex: stage?.stageIndex,
        outcome: stage?.outcome,
        name: cap(stage?.name, 60, "stage.name"),
        ...(typeof stage?.verificationState === "string" ? { verificationState: stage.verificationState } : {}),
        ...(typeof stage?.evidenceFrame === "string" ? { evidenceFrame: stage.evidenceFrame } : {}),
        ...(typeof stage?.observed === "string" ? { observed: cap(stage.observed, 240, "stage.observed") } : {}),
      };
    }) } : {}),
    ...(Array.isArray(boundedPayload.reviewStages) && boundedPayload.reviewStages.length > 0 ? { reviewStages: boundedPayload.reviewStages.slice(0, 4) } : {}),
    ...(Array.isArray(boundedPayload.forensics) && boundedPayload.forensics.length > 0 ? { forensics: boundedPayload.forensics } : {}),
    ...(cappedLedger?.length ? { ledger: cappedLedger } : {}),
  };
  if (
    typeof boundedPayload.error === "string" &&
    typeof body.error === "string" &&
    body.error.length < boundedPayload.error.trim().length
  ) {
    shortened.add("error text");
  }

  let out = render(body);
  if (fitsBudget(out)) return out;

  const shrinkLongestStageField = (
    fields: readonly string[],
    shrinkOpts: { allowDelete?: boolean; minLen?: number; label?: string } = {},
  ): boolean => {
    let best: { obj: Record<string, unknown>; key: string; len: number } | null = null;
    const visit = (obj: Record<string, unknown>) => {
      for (const key of fields) {
        const val = obj[key];
        if (typeof val === "string" && val.length > (best?.len ?? 0)) {
          best = { obj, key, len: val.length };
        }
      }
    };
    for (const st of [...(workingStages ?? []), ...(workingRetryStages ?? [])]) {
      visit(st);
      if (Array.isArray(st.assertions)) {
        for (const a of st.assertions) {
          const ar = asRec(a);
          if (ar) visit(ar);
        }
      }
    }
    if (!best) return false;
    const target: { obj: Record<string, unknown>; key: string; len: number } = best;
    const minLen = shrinkOpts.minLen ?? 24;
    const allowDelete = shrinkOpts.allowDelete !== false;
    const oldVal = String(target.obj[target.key] ?? "");
    if (target.len <= minLen) {
      if (!allowDelete) return false;
      delete target.obj[target.key];
      shortened.add(shrinkOpts.label ?? "long text fields");
      return true;
    }
    const nextLen = Math.max(minLen, Math.floor(target.len / 2));
    target.obj[target.key] = capText(oldVal, nextLen);
    shortened.add(shrinkOpts.label ?? "long text fields");
    return true;
  };

  // Preserve stage core fields; compress low-priority long text first.
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["evidence", "auditReason", "why"], {
      allowDelete: true,
      minLen: 24,
      label: "long evidence fields",
    })) break;
    out = render(body);
  }
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["point", "name"], {
      allowDelete: false,
      minLen: 24,
      label: "stage/assertion labels",
    })) break;
    out = render(body);
  }
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["observed", "finalReflection"], {
      allowDelete: false,
      minLen: 120,
      label: "observed/finalReflection text",
    })) break;
    out = render(body);
  }
  for (const limit of [160, 64, 0]) {
    if (fitsBudget(out)) return out;
    if (limit === 0) {
      if ("error" in body) {
        delete body.error;
        shortened.add("error text");
      }
    } else if (typeof boundedPayload.error === "string" && typeof body.error === "string") {
      const cappedErr = cap(boundedPayload.error, limit, "error");
      if (cappedErr.length < body.error.length) shortened.add("error text");
      body.error = cappedErr;
    }
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  if (body.forensics) {
    delete body.forensics;
    omissions.add("forensics");
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  if (body.reviewStages) {
    delete body.reviewStages;
    omissions.add("reviewStages");
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  let removedFrames = false;
  for (const st of [...(workingStages ?? []), ...(workingRetryStages ?? [])]) {
    if (st.frames !== undefined) {
      delete st.frames;
      removedFrames = true;
    }
  }
  if (removedFrames) {
    omissions.add("stage frame maps");
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  if (Array.isArray(body.ledger) && body.ledger.length > 0) {
    const ledgerArr = body.ledger as Array<Record<string, unknown>>;
    let compressed = false;
    for (const entry of ledgerArr) {
      const rec = asRec(entry);
      if (!rec) continue;
      if (typeof rec.value === "string" && rec.value.length > 64) {
        rec.value = capText(rec.value, 64);
        compressed = true;
      }
      if (typeof rec.key === "string" && rec.key.length > 48) {
        rec.key = capText(rec.key, 48);
        compressed = true;
      }
    }
    if (compressed) {
      shortened.add("ledger values");
      out = render(body);
    }
    while (!fitsBudget(out) && ledgerArr.length > 0) {
      ledgerArr.pop();
      omissions.add("some ledger entries");
      if (ledgerArr.length === 0) delete body.ledger;
      out = render(body);
    }
  }
  if (fitsBudget(out)) return out;

  if (body.failedStages) {
    delete body.failedStages;
    omissions.add("failedStages");
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  const compactStageList = [...(workingStages ?? []), ...(workingRetryStages ?? [])];
  if (compactStageList.length) {
    for (const st of compactStageList) {
      const compactStage: Record<string, unknown> = {};
      for (const key of ["stageIndex", "status", "verificationState", "outcome", "superseded", "evidenceFrame"]) {
        if (st[key] !== undefined) compactStage[key] = st[key];
      }
      if (typeof st.name === "string" && st.name) compactStage.name = capText(st.name, 80);
      if (typeof st.observed === "string" && st.observed) compactStage.observed = capText(st.observed, 240);
      if (typeof st.finalReflection === "string" && st.finalReflection) {
        compactStage.finalReflection = capText(st.finalReflection, 200);
      }
      if (Array.isArray(st.assertions)) {
        compactStage.assertions = st.assertions.slice(0, 6).map((a) => {
          const ar = asRec(a);
          if (!ar) return a;
          return {
            ...(typeof ar.point === "string" ? { point: capText(ar.point, 80) } : {}),
            ...(typeof ar.ok === "boolean" ? { ok: ar.ok } : {}),
            ...(typeof ar.verdict === "string" ? { verdict: ar.verdict } : {}),
            ...(ar.inconclusive === true ? { inconclusive: true } : {}),
            ...(typeof ar.observed === "string" && ar.observed ? { observed: capText(ar.observed, 160) } : {}),
          };
        });
      }
      for (const key of Object.keys(st)) delete st[key];
      Object.assign(st, compactStage);
    }
    omissions.add("stage detail fields");
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["observed", "finalReflection", "name"], {
      allowDelete: false,
      minLen: 40,
      label: "stage core text",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  if (Array.isArray(body.stages) && body.stages.length > 0) {
    const stagesArr = body.stages as unknown[];
    while (!fitsBudget(out) && stagesArr.length > 0) {
      stagesArr.pop();
      omissions.add("some stages");
      if (stagesArr.length === 0) delete body.stages;
      out = render(body);
    }
  }
  if (fitsBudget(out)) return out;
  if (Array.isArray(body.ledger) && body.ledger.length > 0) {
    delete body.ledger;
    omissions.add("ledger");
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  const clipped = truncateUtf8(out, maxBytes);
  return explicitMax !== null ? clipped : truncateForTextBlock(clipped, MAX_OUTPUT_PREVIEW_BYTES);
}

export interface BridgedToolReplyContent {
  readonly content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  readonly details: Record<string, unknown>;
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
  parts.push(headline);
  if (response.error && nonEmpty(response.summary) && response.error !== response.summary) {
    parts.push(`error: ${response.error}`);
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
      ...(response.outcomeUnknown !== undefined ? { outcomeUnknown: response.outcomeUnknown } : {}),
      ...(response.fatal !== undefined ? { fatal: response.fatal } : {}),
    },
  };
}
