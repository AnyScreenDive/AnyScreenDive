import {
  AgUiSurfaceSchema, AgUiToneSchema, AskUserRequestSchema, ChatImageAttachmentSchema,
  ContextWindowStateSchema, FollowUpQueueItemSchema, MentionSourcesSchema,
  PiThinkingLevelSchema, SkydiveBackendSchema, ToolCallStatusSchema,
  FALLBACK_DEFAULT_MODEL, INITIAL_STATE,
  type AgUiSurface, type AgUiTone, type GoldenCaseEntry, type PiThinkingLevel,
  type SwiftChatMessage, type SwiftChatState, type SwiftToolCallItem,
} from "../types.ts";
import { chatPick } from "../lib/chatI18n.ts";
import { safeChatUrl, safeImageUrl } from "../lib/safeUrl.ts";
import { normalizeRunCard } from "../lib/evidenceNormalizer.ts";
import { normalizeGoldenPlatform, normalizeGoldenTier } from "../lib/goldenCases.ts";
import {
  mapArr, num, omitNull, parseListReuse, parseReuse, rawStr, rec, reuseByKey,
  reuseEqualSubtree, str, val, type Rec,
} from "../lib/structuralShare.ts";

export {
  formatPhaseLabel, formatPrettyJson, formatTokenUsage, inferToolCategory,
  resolveModelDisplayFactor, summarizeSessionCost, type SessionCostSummary,
} from "../lib/chatFormatters.ts";
export {
  normalizeCrossStageLedger, normalizeRoiCrops, normalizeRunCard,
} from "../lib/evidenceNormalizer.ts";
export { inferPlatformHint, normalizePlatform, platformDisplayName } from "../lib/platformMeta.ts";
export { reuseEqualSubtree } from "../lib/structuralShare.ts";
export { formatDurationMs } from "../lib/timeFormat.ts";

const tone = (v: unknown): AgUiTone => (AgUiToneSchema.safeParse(v).success ? (v as AgUiTone) : "neutral");
const optBool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

const SURFACE_COERCERS: Record<string, (o: Rec, id: string) => Rec | null> = {
  metric_grid: (o) => ({
    items: mapArr(o.items, (e) =>
      str(e.label) && val(e.value)
        ? { label: str(e.label), value: val(e.value), delta: str(e.delta), tone: tone(e.tone) }
        : null),
  }),
  step_timeline: (o, id) => ({
    steps: mapArr(o.steps, (e, i) =>
      str(e.label)
        ? { id: str(e.id) ?? `${id}-step-${i + 1}`, label: str(e.label), status: str(e.status) ?? "pending", detail: str(e.detail), durationMs: num(e.durationMs) }
        : null),
  }),
  key_value_table: (o) => ({
    rows: mapArr(o.rows, (e) =>
      str(e.key) && val(e.value) !== null
        ? { key: str(e.key), value: val(e.value), mono: optBool(e.mono), copyable: optBool(e.copyable), tone: tone(e.tone) }
        : null),
  }),
  assertion_matrix: (o) => ({
    items: mapArr(o.items, (e, i) =>
      str(e.label)
        ? { index: num(e.index) ?? i + 1, label: str(e.label), passed: optBool(e.passed), reason: str(e.reason), frameUrl: safeImageUrl(e.frameUrl), videoTimeSec: num(e.videoTimeSec) }
        : null),
  }),
  screenshot_gallery: (o) => ({
    items: mapArr(o.items, (e, i) => {
      const imageUrl = safeImageUrl(e.imageUrl);
      return imageUrl ? { label: str(e.label) ?? chatPick(`Screenshot ${i + 1}`, `截图 ${i + 1}`), imageUrl, caption: str(e.caption), timestamp: str(e.timestamp) } : null;
    }),
  }),
  action_chips: (o, id) => ({
    actions: mapArr(o.actions, (e, i) => {
      const label = str(e.label);
      const prompt = str(e.prompt);
      const url = safeChatUrl(e.url);
      return label && (prompt || url)
        ? { id: str(e.id) ?? `${id}-act-${i + 1}`, label, prompt, url, tone: tone(e.tone) }
        : null;
    }),
  }),
  callout: (o) => {
    const title = str(o.title);
    const body = str(o.body) ?? "";
    if (!title && !body) return null;
    const t = ["info", "success", "warning", "error"].includes(String(o.tone)) ? o.tone : "info";
    return { title: title ?? chatPick("Note", "提示"), body, tone: t };
  },
};

export function normalizeAgUiSurface(raw: unknown): AgUiSurface | null {
  const o = rec(raw);
  const id = str(o?.id);
  const kind = str(o?.kind);
  const patch = o && id && kind ? SURFACE_COERCERS[kind]?.(o, id) : null;
  if (!o || !id || !kind || !patch) return null;
  const parsed = AgUiSurfaceSchema.safeParse({ ...o, id, kind, title: str(o.title), ...patch });
  if (!parsed.success) return null;
  const d = parsed.data;
  const arr = "items" in d ? d.items : "steps" in d ? d.steps : "rows" in d ? d.rows : "actions" in d ? d.actions : null;
  if (d.id === "auto-device-diagnose" && d.kind === "key_value_table" && d.rows.length === 1 && d.rows[0]?.key === "前台" && /^https?:\/\//i.test(d.rows[0].value.trim())) return null;
  return arr && arr.length === 0 ? null : d;
}

export function normalizeAgUiSurfaces(raw: unknown, prev?: AgUiSurface[] | null): AgUiSurface[] {
  if (!Array.isArray(raw)) return prev?.length === 0 ? prev : [];
  const byId = new Map<string, AgUiSurface>();
  for (const x of raw) {
    const s = normalizeAgUiSurface(x);
    if (s) byId.set(s.id, s);
  }
  return reuseByKey(Array.from(byId.values()), prev, (s) => s.id);
}

export function normalizeToolCallItem(
  raw: Partial<SwiftToolCallItem> | null | undefined,
  index = 0,
  prev?: SwiftToolCallItem | null,
): SwiftToolCallItem {
  const o = raw && typeof raw === "object" ? raw : {};
  const id = rawStr(o.id) || `tool-${index}`;
  const pm = prev?.id === id ? prev : null;
  const tail = Array.isArray(o.liveTailLines)
    ? o.liveTailLines.flatMap((x) => (typeof x === "string" ? x.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [])).slice(-3)
    : [];
  return reuseEqualSubtree({
    id, toolName: rawStr(o.toolName) || "tool", argsSummary: rawStr(o.argsSummary) ?? "",
    status: ToolCallStatusSchema.safeParse(o.status).success ? o.status! : "done",
    outputPreview: rawStr(o.outputPreview), elapsedMs: num(o.elapsedMs), runCard: normalizeRunCard(o.runCard, pm?.runCard),
    argsJson: rawStr(o.argsJson), mediaUrl: rawStr(o.mediaUrl), category: o.category ?? null,
    precedingText: rawStr(o.precedingText),
    ...omitNull({
      liveTailLines: tail.length ? reuseEqualSubtree(tail, pm?.liveTailLines) : null,
      progressText: str(o.progressText),
      startedAtMs: num(o.startedAtMs),
      finishedAtMs: num(o.finishedAtMs),
      stageIndex: num(o.stageIndex),
      stageTotal: num(o.stageTotal),
      phase: str(o.phase),
    }),
  } as SwiftToolCallItem, pm);
}

export function normalizeGoldenCases(raw: unknown, prev?: GoldenCaseEntry[] | null): GoldenCaseEntry[] {
  if (!Array.isArray(raw)) return prev?.length === 0 ? prev : [];
  const seen = new Set<string>();
  return reuseByKey(mapArr<GoldenCaseEntry>(raw, (e) => {
    const id = str(e.id);
    const prompt = typeof e.prompt === "string" && e.prompt.trim() ? e.prompt : null;
    if (!id || !prompt || seen.has(id)) return null;
    seen.add(id);
    const extra = omitNull({ domain: str(e.domain), hasWriteAction: e.hasWriteAction === true ? true : null, summary: str(e.summary) });
    return { id, title: str(e.title) ?? id, platform: normalizeGoldenPlatform(rawStr(e.platform)), tier: normalizeGoldenTier(rawStr(e.tier)), prompt, ...extra } as GoldenCaseEntry;
  }), prev, (g) => g.id);
}

export function normalizeChatMessage(
  raw: Partial<SwiftChatMessage> | null | undefined,
  index = 0,
  prev?: SwiftChatMessage | null,
  fallbackModelId?: string | null,
): SwiftChatMessage {
  const o = raw && typeof raw === "object" ? raw : {};
  const id = rawStr(o.id) || `msg-unknown-${index}`;
  const pm = prev?.id === id ? prev : null;
  const prevTc = pm?.toolCalls ? new Map(pm.toolCalls.map((t) => [t.id, t])) : null;
  const toolCalls = reuseByKey(Array.isArray(o.toolCalls) ? o.toolCalls.map((tc, i) => {
    const t = tc && typeof tc === "object" ? (tc as Partial<SwiftToolCallItem>) : {};
    return normalizeToolCallItem(t, i, prevTc?.get(rawStr(t.id) || `tool-${i}`));
  }) : [], pm?.toolCalls, (t) => t.id);
  const rawUsage = o.tokenUsage ?? null;
  const lockedModelId = str(o.modelId ?? o.model ?? rawUsage?.model) ?? str(pm?.modelId ?? pm?.model) ?? (rawUsage ? str(fallbackModelId) : null);
  return reuseEqualSubtree({
    id, role: o.role ?? "assistantText", createdAtMs: num(o.createdAtMs) ?? 0, text: rawStr(o.text) ?? "", kind: str(o.kind),
    compactionSummary: rawStr(o.compactionSummary), tokensBefore: num(o.tokensBefore), tokensAfter: num(o.tokensAfter),
    thinkingText: rawStr(o.thinkingText), toolCalls, runCard: normalizeRunCard(o.runCard, pm?.runCard),
    checkTitle: rawStr(o.checkTitle),
    checkIssues: Array.isArray(o.checkIssues) ? reuseEqualSubtree(o.checkIssues.filter((x): x is string => typeof x === "string"), pm?.checkIssues) : null,
    checkSuggestion: rawStr(o.checkSuggestion), originalPrompt: rawStr(o.originalPrompt),
    images: parseListReuse(ChatImageAttachmentSchema, o.images, pm?.images, (x) => x.id),
    aguiSurfaces: normalizeAgUiSurfaces(o.aguiSurfaces, pm?.aguiSurfaces), turnPhase: o.turnPhase ?? null,
    thinkingDurationMs: num(o.thinkingDurationMs), turnDurationMs: num(o.turnDurationMs),
    tokenUsage: rawUsage ? reuseEqualSubtree(rawUsage, pm?.tokenUsage) : null,
    ...omitNull({
      modelId: lockedModelId,
      needsParagraphBreak: typeof o.needsParagraphBreak === "boolean" ? o.needsParagraphBreak : null,
    }),
  } as SwiftChatMessage, pm);
}

export interface NormalizeChatStateOptions<TState extends SwiftChatState = SwiftChatState> {
  normalizeExtraState?: (raw: Rec, base: SwiftChatState, prev?: TState | null) => Partial<TState> | undefined;
}

export function normalizeChatState<TState extends SwiftChatState = SwiftChatState>(
  raw: unknown,
  prev?: TState | null,
  options?: NormalizeChatStateOptions<TState>,
): TState {
  if (!raw || typeof raw !== "object") {
    return { ...INITIAL_STATE, messages: [], skills: [], followUpQueue: [], goldenCases: [] } as unknown as TState;
  }
  const o = raw as Partial<SwiftChatState>;
  const prevMsgs = prev?.messages?.length ? new Map(prev.messages.map((m) => [m.id, m])) : null;
  const piModel = rawStr(o.piModel) || INITIAL_STATE.piModel;
  const fbModel = FALLBACK_DEFAULT_MODEL || piModel;
  const messages = reuseByKey(Array.isArray(o.messages) ? o.messages.map((m, i) => {
    const mo = m && typeof m === "object" ? (m as Partial<SwiftChatMessage>) : {};
    return normalizeChatMessage(mo, i, prevMsgs?.get(rawStr(mo.id) || `msg-unknown-${i}`), fbModel);
  }) : [], prev?.messages, (m) => m.id);
  const avail = Array.isArray(o.availablePiModels) ? o.availablePiModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0) : undefined;
  const rawCtx = rec(o.contextWindowState);
  const base: SwiftChatState = {
    ...INITIAL_STATE, ...o, messages, isRunning: Boolean(o.isRunning), isCheckingPrompt: Boolean(o.isCheckingPrompt),
    backend: SkydiveBackendSchema.safeParse(o.backend).success ? o.backend! : INITIAL_STATE.backend,
    strongModel: rawStr(o.strongModel) || INITIAL_STATE.strongModel, hasApiKey: typeof o.hasApiKey === "boolean" ? o.hasApiKey : INITIAL_STATE.hasApiKey,
    authorized: typeof o.authorized === "boolean" ? o.authorized : undefined,
    isDark: Boolean(o.isDark), usePiHarness: o.usePiHarness !== false, piModel,
    availablePiModels: avail ? reuseEqualSubtree(avail, prev?.availablePiModels) : undefined,
    piThinkingLevel: PiThinkingLevelSchema.safeParse(o.piThinkingLevel).success ? (o.piThinkingLevel as PiThinkingLevel) : INITIAL_STATE.piThinkingLevel,
    skills: reuseEqualSubtree(Array.isArray(o.skills) ? o.skills : [], prev?.skills), harnessStatus: rawStr(o.harnessStatus),
    deviceKind: o.deviceKind === "browser" || o.deviceKind === "mobile" || o.deviceKind === "desktop" ? o.deviceKind : undefined,
    platform: typeof o.platform === "string" ? o.platform : undefined,
    deviceLabel: rawStr(o.deviceLabel), deviceEnvSummary: rawStr(o.deviceEnvSummary), activeTurnPhase: o.activeTurnPhase ?? null,
    activeTurnStartedAtMs: num(o.activeTurnStartedAtMs),
    activeThinkingDurationMs: num(o.activeThinkingDurationMs), activeSessionId: str(o.activeSessionId),
    contextWindowState: rawCtx ? parseReuse(ContextWindowStateSchema, rawCtx, prev?.contextWindowState) : null,
    pendingQuestion: parseReuse(AskUserRequestSchema, o.pendingQuestion, prev?.pendingQuestion),
    followUpQueue: parseListReuse(FollowUpQueueItemSchema, o.followUpQueue, prev?.followUpQueue, (x) => x.id),
    mentionSources: parseReuse(MentionSourcesSchema, o.mentionSources, prev?.mentionSources),
    goldenCases: normalizeGoldenCases(o.goldenCases, prev?.goldenCases),
  };
  const extra = options?.normalizeExtraState?.(raw as Rec, base, prev);
  return reuseEqualSubtree((extra ? { ...base, ...extra } : base) as TState, prev);
}
