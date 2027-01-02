/** Pure context-window telemetry, explicit statefulKvCache handling, and turn-boundary image pruning. */

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { ContextWindowState } from "@anyscreendive/protocol";

export type { ContextWindowState };

export interface PromptImagePart {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export interface ContextMessageLike {
  readonly role?: string;
  readonly content?: string | ReadonlyArray<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

interface ModelLike {
  provider?: string;
  id?: string;
  modelId?: string;
  baseUrl?: string;
  contextWindow?: number;
}

interface CompactionResult {
  summary?: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  tokensAfter?: number;
  firstKeptEntryId?: string;
}

interface SessionLike {
  sessionId?: string;
  model?: ModelLike | null;
  messages?: ContextMessageLike[];
  getContextUsage?: () => { tokens?: number | null; contextWindow?: number | null } | undefined;
  getSessionStats?: () => { tokens?: { input?: number; cacheRead?: number } } | undefined;
  settingsManager?: {
    getCompactionSettings?: (m?: unknown) => { reserveTokens?: number; keepRecentTokens?: number } | null;
  };
  sessionManager?: {
    getBranch?: () => Array<{ id?: string; type?: string; timestamp?: string; message?: { role?: string } }>;
  };
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegInt(value: unknown): number | null {
  const n = finite(value);
  return n !== null ? Math.max(0, Math.round(n)) : null;
}

function compactValue(value: unknown, maxLen = 96): string | null {
  const text = nonEmpty(value);
  if (!text) return null;
  return text.length <= maxLen ? text : `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatTimestamp(raw: unknown): string | null {
  const numeric = finite(raw);
  if (numeric !== null) {
    const ms = numeric >= 1e11 ? numeric : numeric * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return compactValue(raw, 48);
}

const READ_IMAGE_FILE_RE = /\bRead image file\s+(.+?)(?:\s+\[[^\]\n]+\])?(?:\r?\n|$)/i;

function extractReadImagePath(msg: ContextMessageLike, inputPath?: unknown): string | null {
  const fromInput = nonEmpty(inputPath);
  if (fromInput) return fromInput;
  if (!Array.isArray(msg.content)) return null;
  for (const part of msg.content) {
    if (part?.type !== "text" || typeof part.text !== "string") continue;
    const match = READ_IMAGE_FILE_RE.exec(part.text);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return null;
}

function compactFrameLabel(rawPath: string | null): string | null {
  if (!rawPath) return null;
  const base = path.basename(rawPath.replace(/\\/g, "/"));
  return compactValue(base || rawPath, 96);
}

function buildOmittedImagePlaceholder(
  kind: "earlier screenshot" | "historical image",
  msg: ContextMessageLike,
  block: Record<string, unknown>,
): string {
  const mime = nonEmpty(block.mimeType) || "image/jpeg";
  const details = asRec(msg.details);
  const runCard = asRec(details?.runCard);
  const tool =
    compactValue(msg.toolName) ??
    compactValue(msg.name) ??
    compactValue(block.toolName) ??
    compactValue(block.tool);
  const role = compactValue(msg.role);
  const call = compactValue(msg.toolCallId) ?? compactValue(block.toolCallId);
  const run =
    compactValue(block.runId) ??
    compactValue(msg.runId) ??
    compactValue(details?.runId) ??
    compactValue(runCard?.runId);
  const frame =
    compactValue(block.framePath, 120) ??
    compactValue(block.path, 120) ??
    compactValue(block.label, 80) ??
    compactValue(details?.path, 120) ??
    compactFrameLabel(extractReadImagePath(msg));
  const at = formatTimestamp(block.timestamp ?? block.ts ?? msg.timestamp ?? msg.createdAt);
  const provenance = [
    tool ? `tool=${tool}` : role ? `role=${role}` : "",
    call ? `call=${call}` : "",
    run ? `run=${run}` : "",
    frame ? `frame=${frame}` : "",
    at ? `at=${at}` : "",
  ].filter(Boolean);
  const suffix = provenance.length ? `; ${provenance.join(" ")}` : "";
  const antiLoop = tool === "read" && kind === "earlier screenshot" ? "; do not re-read unchanged frame" : "";
  return `[${kind} omitted: ${mime}${suffix}; already shown earlier in this conversation${antiLoop}]`;
}

export interface TurnImageReadGuard {
  reset(): void;
  onToolResult(ev: {
    toolName?: string;
    input?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string; [k: string]: unknown }>;
  }): { content: Array<{ type?: string; text?: string; [k: string]: unknown }> } | undefined;
}

/**
 * Pure per-turn guard against repetitive `read` calls on unchanged image files and
 * byte-identical repeated `device_screenshot` captures (breaks amnesia loops caused
 * by `keepRecentImages` eviction).
 */
export function createTurnImageReadGuard(
  opts: { maxReadsPerImage?: number; maxIdenticalScreenshots?: number } = {},
): TurnImageReadGuard {
  const maxReads = Math.max(1, Math.trunc(opts.maxReadsPerImage ?? 2));
  const maxScreenshots = Math.max(1, Math.trunc(opts.maxIdenticalScreenshots ?? 1));
  const counts = new Map<string, number>();

  return {
    reset() {
      counts.clear();
    },
    onToolResult(ev) {
      if (!ev || (ev.toolName !== "read" && ev.toolName !== "device_screenshot") || !Array.isArray(ev.content) || ev.content.length === 0) {
        return undefined;
      }
      const imageBlocks = ev.content.filter((b) => b?.type === "image" && typeof b.data === "string" && b.data.length > 0);
      if (imageBlocks.length === 0) return undefined;
      const digest = createHash("sha256")
        .update(imageBlocks.map((b) => String(b.data ?? "")).join("|"))
        .digest("hex")
        .slice(0, 16);
      if (ev.toolName === "device_screenshot") {
        const key = `device_screenshot|${digest}`;
        const seen = (counts.get(key) ?? 0) + 1;
        counts.set(key, seen);
        if (seen <= maxScreenshots) return undefined;
        const notice =
          `[Duplicate screenshot skipped (${seen}x in this turn): pixels are byte-identical to an earlier ` +
          `device_screenshot in this turn. Reuse your prior observations or perform an action before capturing again.]`;
        const content = ev.content.map((block) =>
          block?.type === "image" ? { type: "text", text: notice } : block,
        );
        return { content };
      }
      const rawPath = extractReadImagePath(ev as ContextMessageLike, ev.input?.path);
      if (!rawPath) return undefined;
      const normalizedPath = rawPath.replace(/\\/g, "/").trim();
      const key = `${normalizedPath}|${digest}`;
      const seen = (counts.get(key) ?? 0) + 1;
      counts.set(key, seen);
      if (seen <= maxReads) return undefined;
      const label = compactFrameLabel(normalizedPath) ?? normalizedPath;
      const notice =
        `[Duplicate image read skipped (${seen}x in this turn): ${label} is unchanged and was already ` +
        `inspected ${maxReads} times earlier in this turn. Reuse your prior observations instead of re-reading the same frame.]`;
      const content = ev.content.map((block) =>
        block?.type === "image" ? { type: "text", text: notice } : block,
      );
      return { content };
    },
  };
}

export function defaultContextWindowForModel(modelId: unknown): number {
  const id = String(modelId || "").trim().toLowerCase();
  if (/^gemini/.test(id)) return 1_000_000;
  if (/^deepseek/.test(id)) return 128_000;
  if (/^gpt-4o/.test(id)) return 128_000;
  if (/^claude/.test(id)) return 200_000;
  if (/qwen/.test(id)) return 131_072;
  return 128_000;
}

/**
 * Stateful KV cache MUST be explicitly enabled via `statefulKvCache: true`.
 * Never infer stateful KV behavior from `127.0.0.1`, private IPs, or model names.
 */
export function isStatefulKvCacheEnabled(opts: { statefulKvCache?: boolean } = {}): boolean {
  return opts.statefulKvCache === true;
}

export function normalizePromptImages(raw: unknown): PromptImagePart[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const obj = asRec(entry);
    const rawData = nonEmpty(obj?.data) ?? nonEmpty(obj?.dataBase64) ?? nonEmpty(obj?.url);
    if (!obj || !rawData) return [];
    const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/i.exec(rawData);
    if (dataUrlMatch) {
      return [
        {
          type: "image" as const,
          data: dataUrlMatch[2]!.trim(),
          mimeType: nonEmpty(obj.mimeType) || dataUrlMatch[1]!.trim().toLowerCase(),
        },
      ];
    }
    if (/^(?:https?:)?\/\//i.test(rawData) || rawData.startsWith("/")) return [];
    return [{ type: "image" as const, data: rawData, mimeType: nonEmpty(obj.mimeType) || "image/jpeg" }];
  });
}

/**
 * Prunes inline image blocks from older user/tool turns to save tokens on stateless endpoints.
 * When `statefulKvCache` is `true`, messages are returned untouched to preserve prefix KV cache.
 */
export function pruneHistoricalContextImages<T extends ContextMessageLike>(
  messages: readonly T[],
  opts: { statefulKvCache?: boolean; keepRecentTurns?: number } = {},
): { messages: T[]; replacedCount: number } {
  if (isStatefulKvCacheEnabled(opts) || messages.length === 0) {
    return { messages: [...messages], replacedCount: 0 };
  }
  const keepRecentTurns = Math.max(0, Math.trunc(opts.keepRecentTurns ?? 1));
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  const cutoffIdx =
    keepRecentTurns === 0
      ? messages.length
      : userIndices.length >= keepRecentTurns
        ? userIndices[userIndices.length - keepRecentTurns]!
        : 0;

  let replacedCount = 0;
  const out = messages.map((msg, idx) => {
    if (idx >= cutoffIdx || !Array.isArray(msg.content)) return msg;
    let changed = false;
    const nextContent = msg.content.map((block) => {
      if (block?.type !== "image") return block;
      changed = true;
      replacedCount += 1;
      return { type: "text", text: buildOmittedImagePlaceholder("historical image", msg, block) };
    });
    return changed ? { ...msg, content: nextContent } : msg;
  });
  return { messages: out, replacedCount };
}

/**
 * Prunes older inline screenshots from `toolResult`/`tool` messages inside the active turn
 * when `statefulKvCache` is `false`, keeping only the most recent `keepRecentImages` tool screenshots.
 */
export function pruneInTurnScreenshots<T extends ContextMessageLike>(
  messages: readonly T[],
  opts: { statefulKvCache?: boolean; keepRecentImages?: number } = {},
): { messages: T[]; replacedCount: number } {
  if (isStatefulKvCacheEnabled(opts) || messages.length === 0) {
    return { messages: [...messages], replacedCount: 0 };
  }
  const keepRecentImages = Math.max(0, Math.trunc(opts.keepRecentImages ?? 4));
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    if (role === "assistant" || role === "assistantTurn") {
      lastAssistantIdx = i;
      break;
    }
  }
  const refs: Array<{ msgIdx: number; blockIdx: number; mimeType: string; unseen: boolean }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || (msg.role !== "toolResult" && msg.role !== "tool") || !Array.isArray(msg.content)) continue;
    const unseen = lastAssistantIdx >= 0 && i > lastAssistantIdx;
    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (block?.type === "image") {
        refs.push({ msgIdx: i, blockIdx: j, mimeType: nonEmpty(block.mimeType) || "image/jpeg", unseen });
      }
    }
  }
  const dropCount = refs.length - keepRecentImages;
  if (dropCount <= 0) return { messages: [...messages], replacedCount: 0 };
  const dropByMsg = new Map<number, Set<number>>();
  let dropped = 0;
  for (let i = 0; i < dropCount; i++) {
    const ref = refs[i]!;
    // Never prune images in the latest unseen tool-result batch after the last assistant turn.
    if (ref.unseen) continue;
    let set = dropByMsg.get(ref.msgIdx);
    if (!set) {
      set = new Set();
      dropByMsg.set(ref.msgIdx, set);
    }
    set.add(ref.blockIdx);
    dropped += 1;
  }
  if (dropped === 0) return { messages: [...messages], replacedCount: 0 };
  const out = messages.map((msg, idx) => {
    const dropSet = dropByMsg.get(idx);
    if (!dropSet || !Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map((block, bIdx) =>
        dropSet.has(bIdx)
          ? { type: "text", text: buildOmittedImagePlaceholder("earlier screenshot", msg, block) }
          : block,
      ),
    };
  });
  return { messages: out, replacedCount: dropped };
}

export function buildContextWindowState(
  opts: { session?: SessionLike | null; fallbackModelId?: string } = {},
): ContextWindowState {
  const model = opts.session?.model ?? null;
  const modelId = nonEmpty(model?.id) || nonEmpty(opts.fallbackModelId) || "";
  const usage = opts.session?.getContextUsage?.();
  const stats = opts.session?.getSessionStats?.();
  const rawWin = finite(usage?.contextWindow) ?? finite(model?.contextWindow);
  const contextWindow = Math.max(1, Math.round(rawWin && rawWin > 0 ? rawWin : defaultContextWindowForModel(modelId)));
  const usedTokens = nonNegInt(usage?.tokens);
  const cmp = opts.session?.settingsManager?.getCompactionSettings?.(model ?? undefined);
  const input = Math.max(0, finite(stats?.tokens?.input) ?? 0);
  const cacheRead = Math.max(0, finite(stats?.tokens?.cacheRead) ?? 0);
  return {
    usedTokens,
    contextWindow,
    fillRatio: usedTokens === null ? null : Math.max(0, usedTokens / contextWindow),
    reserveTokens: nonNegInt(cmp?.reserveTokens) ?? 16_384,
    keepRecentTokens: nonNegInt(cmp?.keepRecentTokens) ?? 20_000,
    cacheHitRate: input + cacheRead > 0 ? cacheRead / (input + cacheRead) : null,
  };
}

export function buildCompactionEventPayload(opts: {
  session?: SessionLike | null;
  event?: { result?: CompactionResult } | null;
  nowMs?: number;
}) {
  const result = asRec(opts.event?.result) as CompactionResult | null;
  if (!result) return null;
  const branch = opts.session?.sessionManager?.getBranch?.() ?? [];
  const latest = [...branch].reverse().find((e) => e?.type === "compaction");
  const startIdx = result.firstKeptEntryId ? branch.findIndex((e) => e?.id === result.firstKeptEntryId) : -1;
  const keptTurns =
    startIdx >= 0
      ? branch.slice(startIdx).filter((e) => e?.type === "message" && e?.message?.role === "user").length
      : (opts.session?.messages ?? []).filter((m) => m?.role === "user").length;
  const ts = latest?.timestamp ? Date.parse(latest.timestamp) : Number.NaN;
  const summary = nonEmpty(result.summary);
  const tokensBefore = nonNegInt(result.tokensBefore);
  const tokensAfter = nonNegInt(result.estimatedTokensAfter ?? result.tokensAfter);
  return {
    type: "compaction_event" as const,
    id: nonEmpty(latest?.id) || `compaction-${randomUUID()}`,
    timestampMs: Number.isFinite(ts) ? Math.round(ts) : Math.round(opts.nowMs ?? Date.now()),
    keptTurns,
    ...(summary ? { summary } : {}),
    ...(tokensBefore !== null ? { tokensBefore } : {}),
    ...(tokensAfter !== null ? { tokensAfter } : {}),
  };
}

export type ContextImagesController = ReturnType<typeof createContextImagesController>;

export function createContextImagesController(deps: {
  getSession: () => SessionLike | null;
  getState: () => { provider?: string; modelId?: string };
  emit: (event: Record<string, unknown>) => void;
}) {
  let lastCompactionId = "";

  const getContextState = (): ContextWindowState =>
    buildContextWindowState({ session: deps.getSession(), fallbackModelId: deps.getState()?.modelId || "" });
  const emitContextState = () => {
    const state = getContextState();
    deps.emit({ type: "context_state", ...state });
    return state;
  };

  return {
    normalizePromptImages,
    getContextState,
    emitContextState,
    handleCompactionEnd: (ev: { aborted?: boolean; errorMessage?: string; result?: CompactionResult } | undefined) => {
      if (!ev || ev.aborted || ev.errorMessage || !ev.result) return;
      const payload = buildCompactionEventPayload({ session: deps.getSession(), event: ev });
      if (payload && payload.id !== lastCompactionId) {
        lastCompactionId = payload.id;
        deps.emit(payload as unknown as Record<string, unknown>);
      }
      emitContextState();
    },
  };
}
