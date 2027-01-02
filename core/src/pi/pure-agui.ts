/** Pure AG-UI event constructors, surface validation, and outcome synthesis. */

import { randomUUID } from "node:crypto";
import {
  AgUiSurfaceSchema,
  AgUiToneSchema,
  type AgUiKeyValueRow,
  type AgUiScreenshotItem,
  type AgUiSurface,
  type AgUiTone,
  type TokenUsage,
  type ToolCallCategory,
  type TurnPhase,
} from "@anyscreendive/protocol";

export type { AgUiSurface, AgUiTone, TokenUsage, ToolCallCategory, TurnPhase };
export type GalleryItem = AgUiScreenshotItem;

export const AGUI_VERSION = "0.1.0" as const;

export const AGUI_EVENT_TYPES = Object.freeze({
  RUN_STARTED: "RUN_STARTED",
  RUN_FINISHED: "RUN_FINISHED",
  RUN_ERROR: "RUN_ERROR",
  STEP_STARTED: "STEP_STARTED",
  STEP_FINISHED: "STEP_FINISHED",
  TEXT_MESSAGE_START: "TEXT_MESSAGE_START",
  TEXT_MESSAGE_CONTENT: "TEXT_MESSAGE_CONTENT",
  TEXT_MESSAGE_END: "TEXT_MESSAGE_END",
  THINKING_START: "THINKING_START",
  THINKING_CONTENT: "THINKING_CONTENT",
  THINKING_END: "THINKING_END",
  TOOL_CALL_START: "TOOL_CALL_START",
  TOOL_CALL_ARGS: "TOOL_CALL_ARGS",
  TOOL_CALL_END: "TOOL_CALL_END",
  TOOL_CALL_RESULT: "TOOL_CALL_RESULT",
  STATE_SNAPSHOT: "STATE_SNAPSHOT",
  STATE_DELTA: "STATE_DELTA",
  CUSTOM: "CUSTOM",
} as const);

export type AgUiEventType = (typeof AGUI_EVENT_TYPES)[keyof typeof AGUI_EVENT_TYPES];

export const AGUI_SURFACE_KINDS = Object.freeze([
  "metric_grid",
  "step_timeline",
  "key_value_table",
  "assertion_matrix",
  "screenshot_gallery",
  "callout",
  "action_chips",
] as const);

export const RENDER_UI_CREATABLE_KINDS = Object.freeze([
  "metric_grid",
  "key_value_table",
  "screenshot_gallery",
  "callout",
  "action_chips",
] as const);

export type AgUiSurfaceKind = (typeof AGUI_SURFACE_KINDS)[number];

export interface AgUiEvent {
  type: AgUiEventType;
  timestamp: number;
  [key: string]: unknown;
}

const BLOCKED_RENDER_UI = new Set<string>(["assertion_matrix", "step_timeline"]);
const REDUNDANT_WITH_RUN_CARD = new Set<string>(["metric_grid"]);
const VALID_TONES = new Set<string>(AgUiToneSchema.options);
const CALLOUT_TITLES: Readonly<Record<string, string>> = {
  error: "Error",
  warning: "Warning",
  success: "Success",
  info: "Info",
};
const LIST_KEYS: Readonly<Partial<Record<AgUiSurfaceKind, string>>> = {
  metric_grid: "items",
  step_timeline: "steps",
  key_value_table: "rows",
  assertion_matrix: "items",
  screenshot_gallery: "items",
  action_chips: "actions",
};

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

function toNum(value: unknown): number | null {
  const n = finite(value);
  if (n !== null) return n;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toText(value: unknown): string | undefined {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return nonEmpty(value) ?? undefined;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function normTone(value: unknown): AgUiTone | undefined {
  if (value == null) return undefined;
  const key = String(value).trim().toLowerCase();
  return VALID_TONES.has(key) ? (key as AgUiTone) : "neutral";
}

export function classifyToolCategory(toolName: unknown): ToolCallCategory {
  const n = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  if (n === "read" || n === "grep" || n === "find" || n === "write" || n === "edit") return "file";
  if (n === "run_skydive_case") return "automation";
  if (n === "render_ui" || n.startsWith("render_") || n === "ask_user") return "ui";
  return n.startsWith("device_") || n.startsWith("osp_") ? "device" : "shell";
}

export function normalizeTokenUsage(raw: unknown): TokenUsage | null {
  const obj = asRec(raw);
  if (!obj) return null;
  const input = toNum(obj.input ?? obj.inputTokens ?? obj.prompt_tokens);
  const output = toNum(obj.output ?? obj.outputTokens ?? obj.completion_tokens);
  const cached = toNum(obj.cached ?? obj.cacheRead ?? obj.cache_read_input_tokens ?? obj.cached_tokens);
  if (input === null && output === null && cached === null) return null;
  return stripUndefined({
    input: input !== null ? Math.max(0, Math.round(input)) : undefined,
    output: output !== null ? Math.max(0, Math.round(output)) : undefined,
    cached: cached !== null ? Math.max(0, Math.round(cached)) : undefined,
  });
}

const SAFE_RELATIVE_URL_RE = /^\/(?:runs|chat-media|api\/v1\/reports)\//;
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

function sanitizeAgUiUrl(raw: string | undefined, allowRasterDataUrl = false): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in AG-UI URLs
  if (!trimmed || trimmed.includes("\\") || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  if (SAFE_RELATIVE_URL_RE.test(trimmed)) {
    if (trimmed.split("/").includes("..")) return undefined;
    return trimmed;
  }
  if (allowRasterDataUrl && SAFE_RASTER_DATA_URL_RE.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return trimmed;
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeItem(
  kind: AgUiSurfaceKind,
  item: Record<string, unknown>,
  index: number,
  allowRasterDataUrl = false,
): Record<string, unknown> | null {
  switch (kind) {
    case "metric_grid": {
      const label = toText(item.label ?? item.key ?? item.name);
      const value = toText(item.value);
      return label && value !== undefined
        ? stripUndefined({ label, value, delta: toText(item.delta), tone: normTone(item.tone) })
        : null;
    }
    case "step_timeline": {
      const label = toText(item.label ?? item.title ?? item.name);
      if (!label) return null;
      const rawStatus = String(item.status ?? "pending").trim().toLowerCase();
      const status = ["pending", "running", "done", "error", "skipped"].includes(rawStatus)
        ? rawStatus
        : rawStatus === "passed"
          ? "done"
          : rawStatus === "failed"
            ? "error"
            : "pending";
      const durationMs = toNum(item.durationMs);
      return stripUndefined({
        id: toText(item.id) || `step-${index + 1}`,
        label,
        status,
        detail: toText(item.detail),
        durationMs: durationMs !== null ? Math.max(0, Math.round(durationMs)) : undefined,
      });
    }
    case "key_value_table": {
      const key = toText(item.key ?? item.label ?? item.name);
      const value = toText(item.value);
      return key && value !== undefined
        ? stripUndefined({
            key,
            value,
            mono: typeof item.mono === "boolean" ? item.mono : undefined,
            copyable: typeof item.copyable === "boolean" ? item.copyable : undefined,
            tone: normTone(item.tone),
          })
        : null;
    }
    case "assertion_matrix": {
      const label = toText(item.label ?? item.point ?? item.name);
      if (!label) return null;
      const passed = typeof item.passed === "boolean" ? item.passed : null;
      const videoTimeSec = toNum(item.videoTimeSec);
      const idx = toNum(item.index);
      return stripUndefined({
        index: idx !== null ? Math.trunc(idx) : index + 1,
        label,
        passed,
        reason: toText(item.reason),
        frameUrl: sanitizeAgUiUrl(toText(item.frameUrl), allowRasterDataUrl),
        videoTimeSec: videoTimeSec !== null ? videoTimeSec : undefined,
      });
    }
    case "screenshot_gallery": {
      const imageUrl = sanitizeAgUiUrl(toText(item.imageUrl ?? item.url), allowRasterDataUrl);
      if (!imageUrl) return null;
      return stripUndefined({
        label: toText(item.label) || `Screenshot #${index + 1}`,
        imageUrl,
        caption: toText(item.caption),
        timestamp: toText(item.timestamp),
      });
    }
    case "action_chips": {
      const label = toText(item.label ?? item.title);
      if (!label) return null;
      const rawUrl = toText(item.url);
      return stripUndefined({
        id: toText(item.id) || `chip-${index + 1}`,
        label,
        prompt: toText(item.prompt),
        url: rawUrl ? sanitizeAgUiUrl(rawUrl, false) : undefined,
        tone: normTone(item.tone),
      });
    }
    default:
      return null;
  }
}

export function normalizeSurface(
  raw: unknown,
  fallbackId = "",
  opts: { allowRasterDataUrl?: boolean } = {},
): { ok: true; surface: AgUiSurface } | { ok: false; error: string } {
  const obj = asRec(raw);
  if (!obj) return { ok: false, error: "Surface must be an object" };
  const kindRaw = nonEmpty(obj.kind)?.toLowerCase() ?? "";
  if (!AGUI_SURFACE_KINDS.includes(kindRaw as AgUiSurfaceKind)) {
    return { ok: false, error: `Unsupported surface kind: "${kindRaw}"` };
  }
  const kind = kindRaw as AgUiSurfaceKind;
  const id = nonEmpty(obj.id) || fallbackId || `agui-${kind}-${randomUUID().slice(0, 8)}`;
  let doc: Record<string, unknown>;
  if (kind === "callout") {
    const rawTone = String(obj.tone ?? "info").trim().toLowerCase();
    const tone = rawTone in CALLOUT_TITLES ? rawTone : "info";
    const body = toText(obj.body ?? obj.message) || "";
    const title = toText(obj.title) || (body ? CALLOUT_TITLES[tone]! : "");
    if (!body && !title) return { ok: false, error: "callout requires title or body" };
    doc = { id, kind, tone, title, body };
  } else {
    const listKey = LIST_KEYS[kind]!;
    const rawArr = Array.isArray(obj[listKey]) ? obj[listKey] : [];
    const list = rawArr.flatMap((entry, i) => {
      const rec = asRec(entry);
      const item = rec ? normalizeItem(kind, rec, i, opts.allowRasterDataUrl === true) : null;
      return item ? [item] : [];
    });
    if (!list.length) return { ok: false, error: `${kind} requires non-empty ${listKey}` };
    doc = { ...obj, id, kind, [listKey]: list };
  }
  const parsed = AgUiSurfaceSchema.safeParse(doc);
  return parsed.success
    ? { ok: true, surface: parsed.data }
    : { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid surface" };
}

export const createAgUiEvent = (
  type: AgUiEventType,
  fields: Record<string, unknown> = {},
  ts?: number,
): AgUiEvent => ({ type, ...fields, timestamp: finite(ts) ?? Date.now() });

export const createSurfaceEvent = (opts: {
  surface: AgUiSurface;
  mode?: "upsert" | "remove";
  timestamp?: number;
}) =>
  createAgUiEvent(
    AGUI_EVENT_TYPES.CUSTOM,
    { name: "agui.surface", value: { mode: opts.mode === "remove" ? "remove" : "upsert", surface: opts.surface } },
    opts.timestamp,
  );

export const createAskUserEvent = (opts: {
  request: Record<string, unknown>;
  sessionId: string;
  timestamp?: number;
}) =>
  createAgUiEvent(
    AGUI_EVENT_TYPES.CUSTOM,
    { name: "ask_user", value: { request: opts.request, sessionId: opts.sessionId } },
    opts.timestamp,
  );

export const createAskUserDismissEvent = (opts: {
  requestId: string;
  status: string;
  timestamp?: number;
}) =>
  createAgUiEvent(
    AGUI_EVENT_TYPES.CUSTOM,
    { name: "ask_user_dismiss", value: { requestId: opts.requestId, status: opts.status } },
    opts.timestamp,
  );

export function createToolCallProgressEvent(
  opts: {
    toolCallId?: string;
    callId?: string;
    text?: string;
    stageIndex?: number;
    stageTotal?: number;
    phase?: string | null;
    liveTailLines?: unknown[];
    runCard?: unknown;
    timestamp?: number;
  } = {},
) {
  const idx = toNum(opts.stageIndex);
  const total = toNum(opts.stageTotal);
  const liveTailLines = Array.isArray(opts.liveTailLines)
    ? opts.liveTailLines.map((l) => String(l ?? "").trim()).filter(Boolean).slice(-3)
    : [];
  return createAgUiEvent(
    AGUI_EVENT_TYPES.CUSTOM,
    {
      name: "tool_call_progress",
      value: stripUndefined({
        text: typeof opts.text === "string" ? opts.text : "",
        liveTailLines,
        toolCallId: nonEmpty(opts.toolCallId) ?? undefined,
        callId: nonEmpty(opts.callId) ?? undefined,
        stageIndex: idx !== null && idx >= 1 ? Math.round(idx) : undefined,
        stageTotal: total !== null && total >= 1 ? Math.round(total) : undefined,
        phase: nonEmpty(opts.phase) ?? undefined,
        ...(asRec(opts.runCard) ? { runCard: opts.runCard } : {}),
      }),
    },
    opts.timestamp,
  );
}

export const wrapAgUiEnvelope = (event: AgUiEvent, turnId?: string | null) =>
  nonEmpty(turnId)
    ? { type: "agui" as const, event, turnId: nonEmpty(turnId)! }
    : { type: "agui" as const, event };

const INLINE_IMG_DATA_URL_RE = /^data:(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/i;

export type InlineImageUrlResolver = (input: {
  readonly data: string;
  readonly mimeType: string;
  readonly name?: string;
}) => string | null | undefined;

function resolveMediaUrlForToolImage(
  rawUrl: string | null,
  img: Record<string, unknown> | null,
  toolName: string,
  resolveImageUrl?: InlineImageUrlResolver,
): string | null {
  if (rawUrl && !rawUrl.startsWith("data:")) return rawUrl;
  if (resolveImageUrl) {
    const match = rawUrl ? INLINE_IMG_DATA_URL_RE.exec(rawUrl) : null;
    if (match) {
      const resolved = resolveImageUrl({ mimeType: match[1]!, data: match[2]!.trim(), name: toolName });
      if (resolved) return resolved;
    }
    const imgData = img ? nonEmpty(img.data) : null;
    if (imgData) {
      const resolved = resolveImageUrl({
        mimeType: nonEmpty(img?.mimeType) || "image/jpeg",
        data: imgData,
        name: toolName,
      });
      if (resolved) return resolved;
    }
  }
  return rawUrl ?? (img ? `data:${nonEmpty(img.mimeType) || "image/jpeg"};base64,${nonEmpty(img.data)}` : null);
}

export function synthesizeSurfacesForToolOutcome(
  opts: {
    toolName?: string;
    ok?: boolean;
    result?: unknown;
    existingGalleryItems?: GalleryItem[];
    timestampLabel?: string;
    resolveImageUrl?: InlineImageUrlResolver;
  } = {},
) {
  const surfaces: AgUiSurface[] = [];
  const resObj = asRec(opts.result);
  const details = asRec(resObj?.details);
  let nextGalleryItems = Array.isArray(opts.existingGalleryItems) ? [...opts.existingGalleryItems] : [];

  if (opts.toolName === "device_screenshot") {
    const img = Array.isArray(resObj?.content)
      ? resObj.content.map(asRec).find((b) => b?.type === "image" && nonEmpty(b.data)) ?? null
      : null;
    const mediaUrl = resolveMediaUrlForToolImage(
      nonEmpty(details?.mediaUrl),
      img,
      opts.toolName,
      opts.resolveImageUrl,
    );
    if (opts.ok && mediaUrl) {
      const ts =
        opts.timestampLabel ??
        new Date()
          .toISOString()
          .slice(11, 19);
      nextGalleryItems = [
        ...nextGalleryItems,
        stripUndefined({
          label: nextGalleryItems.length ? `Screenshot #${nextGalleryItems.length + 1}` : "Current Screenshot",
          imageUrl: mediaUrl,
          timestamp: ts,
          caption:
            typeof details?.width === "number" && typeof details?.height === "number"
              ? `${details.width}x${details.height}`
              : undefined,
        }),
      ].slice(-12);
      const built = normalizeSurface(
        {
          id: "auto-device-screenshots",
          kind: "screenshot_gallery",
          title: nextGalleryItems.length > 1 ? `Screenshots (${nextGalleryItems.length})` : "Screenshot",
          items: nextGalleryItems,
        },
        "",
        { allowRasterDataUrl: nextGalleryItems.some((item) => item.imageUrl.startsWith("data:")) },
      );
      if (built.ok) surfaces.push(built.surface);
    }
    return { mediaUrl, surfaces, nextGalleryItems };
  }

  if (opts.resolveImageUrl) {
    const img = Array.isArray(resObj?.content)
      ? resObj.content.map(asRec).find((b) => b?.type === "image" && nonEmpty(b.data)) ?? null
      : null;
    const rawUrl = nonEmpty(details?.mediaUrl);
    if (img || (rawUrl && INLINE_IMG_DATA_URL_RE.test(rawUrl))) {
      const mediaUrl = resolveMediaUrlForToolImage(rawUrl, img, opts.toolName || "tool", opts.resolveImageUrl);
      if (mediaUrl && !mediaUrl.startsWith("data:")) return { mediaUrl, surfaces, nextGalleryItems };
    }
  }

  if (opts.toolName === "device_diagnose" && opts.ok && details) {
    const rows: AgUiKeyValueRow[] = [];
    for (const [k, v] of Object.entries(details)) {
      if (v === null || v === undefined || typeof v === "object") continue;
      rows.push({ key: k, value: String(v), mono: typeof v === "string" && v.includes("://"), copyable: true });
      if (rows.length >= 12) break;
    }
    const built = rows.length
      ? normalizeSurface({ id: "auto-device-diagnose", kind: "key_value_table", title: "Device Diagnostics", rows })
      : null;
    if (built?.ok) surfaces.push(built.surface);
  }
  return { mediaUrl: null, surfaces, nextGalleryItems };
}

export function executeRenderUiParams(
  params: Record<string, unknown> | undefined,
  opts: { emitSurface: (s: AgUiSurface, m: "upsert" | "remove") => void; hasActiveRunCard?: () => boolean },
) {
  const reply = (text: string, details: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text }],
    details,
  });
  if (params?.mode === "remove") {
    const id = nonEmpty(params.id || asRec(params.surface)?.id);
    if (!id) return reply("render_ui error: mode=remove requires id", { ok: false, error: "mode=remove requires id" });
    opts.emitSurface({ id, kind: "callout", tone: "info", title: "", body: "" }, "remove");
    return reply(`Removed AG-UI surface ${id}`, { ok: true, removedId: id });
  }
  const rawList: unknown[] =
    Array.isArray(params?.surfaces) && params.surfaces.length
      ? params.surfaces
      : asRec(params?.surface)
        ? [params!.surface]
        : [params];
  const rendered: AgUiSurface[] = [];
  const skippedRedundant: AgUiSurfaceKind[] = [];
  const blockedKinds: string[] = [];
  const errors: string[] = [];
  const hasRunCard = Boolean(opts.hasActiveRunCard?.());
  for (const item of rawList) {
    const rawKind = nonEmpty(asRec(item)?.kind)?.toLowerCase() ?? "";
    if (BLOCKED_RENDER_UI.has(rawKind)) {
      blockedKinds.push(rawKind);
      errors.push(`render_ui forbids creating "${rawKind}" (rendered exclusively by RunCard)`);
      continue;
    }
    const res = normalizeSurface(item);
    if (!res.ok) errors.push(res.error);
    else if (hasRunCard && REDUNDANT_WITH_RUN_CARD.has(res.surface.kind)) skippedRedundant.push(res.surface.kind);
    else {
      opts.emitSurface(res.surface, "upsert");
      rendered.push(res.surface);
    }
  }
  if (!rendered.length && skippedRedundant.length && !errors.length) {
    return reply(`Skipped redundant ${skippedRedundant.join(", ")}.`, {
      ok: true,
      count: 0,
      skippedRedundant,
      surfaceIds: [],
      surfaces: [],
    });
  }
  if (!rendered.length) {
    const error = errors.join("; ") || "No valid AG-UI surface";
    return reply(`render_ui error: ${error}`, {
      ok: false,
      error,
      ...(blockedKinds.length ? { blockedKinds } : {}),
    });
  }
  return reply(`Rendered ${rendered.length} surface(s)`, {
    ok: true,
    count: rendered.length,
    ...(skippedRedundant.length ? { skippedRedundant } : {}),
    ...(blockedKinds.length ? { blockedKinds } : {}),
    surfaceIds: rendered.map((x) => x.id),
    surfaces: rendered,
  });
}
