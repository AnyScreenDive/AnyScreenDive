import type { ReportSummaryDTO } from "../store/types.ts";

export type StatusFilter = "all" | "pass" | "fail" | "inconclusive";
export type PlatformFilter = "all" | "android" | "ios" | "web" | "desktop";
export type DetailTab = "overview" | "digest" | "timeline" | "artifacts";
export type OutcomeKey = "pass" | "fail" | "running" | "inconclusive" | "interrupted";

export interface ResolvedReportEntryDTO {
  readonly runId: string;
  readonly title: string | null;
  readonly platform: string | null;
  readonly pluginId: string | null;
  readonly deviceId: string | null;
  readonly mtimeMs: number;
  readonly createdAtMs: number;
  readonly updatedAt: string;
  readonly sizeBytes: number;
  readonly outcome: "pass" | "fail" | "inconclusive" | null;
  readonly status: string;
  readonly isTerminal: boolean;
  readonly stagesPassed: number;
  readonly verifiedStages: number;
  readonly executedUnverifiedStages: number;
  readonly totalStages: number;
  readonly wallSec: number | null;
  readonly totalWallSec: number | null;
  readonly totalWallMs?: number | null;
  readonly setupWallMs?: number | null;
  readonly execWallMs?: number | null;
  readonly durationMs: number | null;
  readonly hasVideo: boolean;
  readonly hasReport: boolean;
}

export interface ReportDetailPayload {
  readonly runId: string;
  readonly resolved?: ResolvedReportEntryDTO | null;
  readonly summary?: Record<string, unknown> | null;
  readonly runCard?: Record<string, unknown> | null;
  readonly events?: readonly Record<string, unknown>[];
  readonly digest?: string | null;
  readonly artifacts?: readonly string[];
  readonly hasVideo?: boolean;
  readonly videoUrl?: string | null;
}

export type ReportListItem = Omit<ReportSummaryDTO, "outcome"> & {
  readonly runId?: string;
  readonly outcome?: string | null;
  readonly status?: string;
  readonly platform?: string;
  readonly hasVideo?: boolean;
  readonly hasRecording?: boolean;
  readonly totalSteps?: number;
  readonly stagesPassed?: number;
  readonly passed_stages?: number;
  readonly verifiedStages?: number;
  readonly executedUnverifiedStages?: number;
  readonly diskSizeBytes?: number;
  readonly sizeBytes?: number;
  readonly wallSec?: number;
  readonly totalWallMs?: number;
  readonly totalWallSec?: number;
  readonly total_wall_ms?: number;
  readonly total_wall_sec?: number;
  readonly setupWallMs?: number;
  readonly setupWallSec?: number;
  readonly execWallMs?: number;
  readonly execWallSec?: number;
  readonly updatedAt?: string;
  readonly createdAtMs?: number;
};

export type PendingDeleteTarget =
  | { readonly kind: "single"; readonly item: ReportListItem }
  | { readonly kind: "batch"; readonly items: readonly ReportListItem[] };

export interface ReportDetailRequestState {
  readonly requestSeq: number;
  readonly activeRunId: string;
  readonly detail: ReportDetailPayload | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export const createReportDetailState = (): ReportDetailRequestState => ({
  requestSeq: 0,
  activeRunId: "",
  detail: null,
  loading: false,
  error: null,
});

export function beginReportDetailRequest(
  state: ReportDetailRequestState,
  nextRunId: string,
  explicitSeq?: number,
): ReportDetailRequestState {
  const trimmed = nextRunId.trim();
  const nextSeq = explicitSeq ?? state.requestSeq + 1;
  return {
    requestSeq: nextSeq,
    activeRunId: trimmed,
    detail: null,
    loading: trimmed.length > 0,
    error: null,
  };
}

export function resolveReportDetailSuccess(
  state: ReportDetailRequestState,
  requestSeq: number,
  requestedRunId: string,
  payload: ReportDetailPayload,
): ReportDetailRequestState {
  const targetRunId = requestedRunId.trim();
  if (
    requestSeq !== state.requestSeq ||
    !targetRunId ||
    targetRunId !== state.activeRunId ||
    payload.runId !== state.activeRunId
  ) {
    return state;
  }
  return {
    ...state,
    detail: payload,
    loading: false,
    error: null,
  };
}

export function resolveReportDetailFailure(
  state: ReportDetailRequestState,
  requestSeq: number,
  requestedRunId: string,
  errorMessage: string | null,
): ReportDetailRequestState {
  const targetRunId = requestedRunId.trim();
  if (requestSeq !== state.requestSeq || !targetRunId || targetRunId !== state.activeRunId) {
    return state;
  }
  return {
    ...state,
    detail: null,
    loading: false,
    error: errorMessage,
  };
}

export function selectDetailForActiveRun(
  detail: ReportDetailPayload | null | undefined,
  activeRunId: string,
): ReportDetailPayload | null {
  if (!detail || !activeRunId) return null;
  return detail.runId === activeRunId ? detail : null;
}

function cleanResolvedTitle(raw: string | null | undefined, runId: string): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed && trimmed !== runId && trimmed.toLowerCase() !== "adhoc") return trimmed;
  return "";
}

export function buildActiveReportFromDetail(
  runId: string,
  detail: ReportDetailPayload,
): ReportListItem {
  const res = detail.resolved;
  if (res) {
    const resolvedRunId = res.runId || runId;
    const title =
      cleanResolvedTitle(res.title, resolvedRunId) ||
      pickGoalText(detail.summary) ||
      pickGoalText(detail.runCard) ||
      resolvedRunId;
    return {
      id: runId,
      runId: resolvedRunId,
      title,
      verdict: res.outcome ?? "",
      outcome: res.outcome,
      status: res.status,
      platform: res.platform ?? undefined,
      pluginId: res.pluginId ?? undefined,
      deviceId: res.deviceId ?? undefined,
      stagesPassed: res.stagesPassed,
      passedStages: res.stagesPassed,
      verifiedStages: res.verifiedStages,
      executedUnverifiedStages: res.executedUnverifiedStages,
      totalStages: res.totalStages,
      wallSec: res.wallSec ?? undefined,
      totalWallSec: res.totalWallSec ?? undefined,
      totalWallMs: res.totalWallMs ?? undefined,
      setupWallMs: res.setupWallMs ?? undefined,
      execWallMs: res.execWallMs ?? undefined,
      durationMs: res.durationMs ?? undefined,
      sizeBytes: res.sizeBytes,
      diskSizeBytes: res.sizeBytes,
      createdAtMs: res.createdAtMs,
      updatedAt: res.updatedAt,
      hasVideo: Boolean(res.hasVideo || detail.hasVideo),
      videoUrl: detail.videoUrl ?? undefined,
    };
  }
  const sum = detail.summary ?? {};
  const card = detail.runCard ?? {};
  const rawOutcome =
    typeof sum.outcome === "string"
      ? sum.outcome
      : typeof card.outcome === "string"
        ? card.outcome
        : null;
  const rawStatus =
    typeof sum.status === "string"
      ? sum.status
      : typeof card.status === "string"
        ? card.status
        : "unknown";
  const goalTitle =
    pickGoalText(detail.summary) ||
    pickGoalText(detail.runCard) ||
    runId;
  return {
    id: runId,
    runId,
    title: goalTitle,
    verdict: rawOutcome ?? "",
    outcome: rawOutcome,
    status: rawStatus,
    platform: typeof sum.platform === "string" ? sum.platform : undefined,
    pluginId: typeof sum.pluginId === "string" ? sum.pluginId : undefined,
    deviceId: typeof sum.deviceId === "string" ? sum.deviceId : undefined,
    hasVideo: detail.hasVideo,
    videoUrl: detail.videoUrl ?? undefined,
  };
}

export function mergeReportItemWithDetail(
  item: ReportListItem,
  detail?: ReportDetailPayload | null,
): ReportListItem {
  const runId = item.runId || item.id || "";
  const matched = selectDetailForActiveRun(detail, runId);
  const res = matched?.resolved;
  if (!matched || !res) return item;
  const title = cleanResolvedTitle(res.title, runId) || item.title;
  return {
    ...item,
    title,
    verdict: res.outcome ?? "",
    outcome: res.outcome,
    status: res.status,
    platform: res.platform ?? item.platform,
    pluginId: res.pluginId ?? item.pluginId,
    deviceId: res.deviceId ?? item.deviceId,
    stagesPassed: res.stagesPassed,
    passedStages: res.stagesPassed,
    verifiedStages: res.verifiedStages,
    executedUnverifiedStages: res.executedUnverifiedStages,
    totalStages: res.totalStages,
    wallSec: res.wallSec ?? undefined,
    totalWallSec: res.totalWallSec ?? undefined,
    totalWallMs: res.totalWallMs ?? undefined,
    setupWallMs: res.setupWallMs ?? undefined,
    execWallMs: res.execWallMs ?? undefined,
    durationMs: res.durationMs ?? undefined,
    sizeBytes: res.sizeBytes,
    diskSizeBytes: res.sizeBytes,
    createdAtMs: res.createdAtMs,
    updatedAt: res.updatedAt,
    hasVideo: Boolean(res.hasVideo || matched.hasVideo),
    videoUrl: matched.videoUrl ?? item.videoUrl,
  };
}

export function pruneDeletedSelection(
  selectedIds: ReadonlySet<string>,
  deletedIds: Iterable<string>,
): ReadonlySet<string> {
  const removed = new Set<string>();
  for (const id of deletedIds) {
    if (id) removed.add(id);
  }
  if (removed.size === 0 || selectedIds.size === 0) return selectedIds;
  let changed = false;
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (removed.has(id)) changed = true;
    else next.add(id);
  }
  return changed ? next : selectedIds;
}

export function pruneSelectionToExisting(
  selectedIds: ReadonlySet<string>,
  existingItems: readonly Pick<ReportListItem, "id" | "runId">[],
): ReadonlySet<string> {
  if (selectedIds.size === 0) return selectedIds;
  const validIds = new Set<string>();
  for (const item of existingItems) {
    if (item.id) validIds.add(item.id);
    if (item.runId) validIds.add(item.runId);
  }
  let changed = false;
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (validIds.has(id)) next.add(id);
    else changed = true;
  }
  return changed ? next : selectedIds;
}

export function resolveBatchDeleteOutcome(
  items: readonly Pick<ReportListItem, "id" | "runId">[],
  results: readonly PromiseSettledResult<unknown>[],
): {
  readonly deletedIds: string[];
  readonly failedIds: string[];
  readonly succeededCount: number;
  readonly failedCount: number;
} {
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let succeededCount = 0;
  let failedCount = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const res = results[i];
    const primaryId = item.id || item.runId || "";
    const runId = item.runId || item.id || "";
    if (res?.status === "fulfilled") {
      succeededCount += 1;
      if (primaryId) deletedIds.push(primaryId);
      if (runId && runId !== primaryId) deletedIds.push(runId);
    } else {
      failedCount += 1;
      if (primaryId) failedIds.push(primaryId);
    }
  }
  return { deletedIds, failedIds, succeededCount, failedCount };
}

export function nextSelectedRunIdAfterDelete(
  currentSelectedRunId: string,
  deletedIds: Iterable<string>,
): string {
  if (!currentSelectedRunId) return "";
  for (const id of deletedIds) {
    if (id === currentSelectedRunId) return "";
  }
  return currentSelectedRunId;
}

const INTERRUPTED_OUTCOME_TOKENS = new Set(["interrupted", "stopped", "timeout", "timed_out"]);

export const resolveOutcome = (
  input: Partial<Pick<ReportListItem, "verdict" | "outcome" | "status">> | string | undefined,
): OutcomeKey => {
  if (typeof input === "string") {
    const v = input.trim().toLowerCase();
    if (v === "pass" || v === "passed") return "pass";
    if (INTERRUPTED_OUTCOME_TOKENS.has(v)) return "interrupted";
    if (v === "fail" || v === "failed" || v === "error") return "fail";
    if (v === "running" || v === "in_progress" || v === "pending") return "running";
    return "inconclusive";
  }
  const rawPrimary = input?.verdict ?? input?.outcome ?? null;
  const statusVal = String(input?.status ?? "").trim().toLowerCase();
  const v = rawPrimary == null ? "" : String(rawPrimary).trim().toLowerCase();
  if (v === "pass" || v === "passed") return "pass";
  if (INTERRUPTED_OUTCOME_TOKENS.has(statusVal) || INTERRUPTED_OUTCOME_TOKENS.has(v)) return "interrupted";
  if (!v) {
    if (statusVal === "pass" || statusVal === "passed") return "pass";
    if (statusVal === "fail" || statusVal === "failed" || statusVal === "error") return "fail";
    if (statusVal === "inconclusive") return "inconclusive";
    return "running";
  }
  if (v === "fail" || v === "failed" || v === "error") return "fail";
  if (v === "running" || v === "in_progress" || v === "pending") return "running";
  return "inconclusive";
};

export function formatShortRunId(runId: string): string {
  const s = runId.trim();
  const match = s.match(/^run-\d+-([0-9a-f]{6,})$/i);
  if (match) return `run-…${match[1]}`;
  return s.length > 22 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s;
}

export function pickGoalText(obj: Record<string, unknown> | null | undefined): string {
  if (!obj) return "";
  for (const key of ["goal", "title", "prompt", "case_name", "caseName"]) {
    const val = obj[key];
    if (typeof val === "string") {
      const t = val.trim();
      if (t && t.toLowerCase() !== "adhoc") return t;
    }
  }
  const meta = obj.meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    return pickGoalText(meta as Record<string, unknown>);
  }
  return "";
}

export function formatReportTitle(
  item: ReportListItem,
  detail?: ReportDetailPayload | null,
): { title: string; isFallbackId: boolean } {
  const runId = item.runId || item.id || "";
  const matchedDetail = selectDetailForActiveRun(detail, runId);
  const resolvedTitle = cleanResolvedTitle(matchedDetail?.resolved?.title, runId);
  if (resolvedTitle) {
    return { title: resolvedTitle, isFallbackId: false };
  }
  const rawItemTitle = (item.title ?? "").trim();
  if (rawItemTitle && rawItemTitle !== runId && rawItemTitle.toLowerCase() !== "adhoc") {
    return { title: rawItemTitle, isFallbackId: false };
  }
  if (matchedDetail) {
    const fromDetail = pickGoalText(matchedDetail.summary) || pickGoalText(matchedDetail.runCard);
    if (fromDetail && fromDetail !== runId) return { title: fromDetail, isFallbackId: false };
  }
  return { title: formatShortRunId(runId), isFallbackId: true };
}

export const fmtBytes = (b?: number): string =>
  !b || !Number.isFinite(b) || b <= 0
    ? ""
    : b < 1048576
      ? `${(b / 1024).toFixed(0)} KB`
      : b < 1073741824
        ? `${(b / 1048576).toFixed(1)} MB`
        : `${(b / 1073741824).toFixed(2)} GB`;

export const fmtTime = (item: ReportListItem): string => {
  const ms =
    (item.createdAtMs ?? (item.createdAt ? Date.parse(item.createdAt) : 0)) ||
    (item.updatedAt ? Date.parse(item.updatedAt) : 0);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export const artifactUrl = (runId: string, relPath: string): string => {
  const encodedRel = relPath
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `/api/v1/reports/${encodeURIComponent(runId)}/artifacts/${encodedRel}`;
};

export const isImageArtifact = (rel: string): boolean => /\.(png|jpe?g|webp)$/i.test(rel);

function readPositiveNum(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  }
  const meta = obj.meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    return readPositiveNum(meta as Record<string, unknown>, keys);
  }
  return undefined;
}

export function resolveReportWallDisplay(
  item: ReportListItem,
  detail?: ReportDetailPayload | null,
): { label: string; breakdown?: string } | null {
  const runId = item.runId || item.id || "";
  const matched = selectDetailForActiveRun(detail, runId);
  const resolvedObj = matched?.resolved ? (matched.resolved as unknown as Record<string, unknown>) : null;
  const resolvedHasWall = Boolean(
    resolvedObj &&
      (readPositiveNum(resolvedObj, ["totalWallMs", "setupWallMs", "execWallMs", "durationMs"]) !== undefined ||
        readPositiveNum(resolvedObj, ["totalWallSec", "wallSec"]) !== undefined),
  );
  const srcs = resolvedHasWall
    ? [resolvedObj]
    : [resolvedObj, matched?.summary, matched?.runCard, item as unknown as Record<string, unknown>];
  const pickMs = (msKeys: readonly string[], secKeys: readonly string[]): number | undefined => {
    for (const src of srcs) {
      const ms = readPositiveNum(src, msKeys);
      if (ms !== undefined) return ms;
      const sec = readPositiveNum(src, secKeys);
      if (sec !== undefined) return sec * 1000;
    }
    return undefined;
  };
  const totalMs = pickMs(["totalWallMs", "total_wall_ms"], ["totalWallSec", "total_wall_sec"]);
  const execMs = pickMs(["execWallMs", "exec_wall_ms", "wallMs", "wall_ms", "durationMs"], ["execWallSec", "exec_wall_sec", "wallSec", "wall_sec"]);
  const rawSetupMs = pickMs(["setupWallMs", "setup_wall_ms"], ["setupWallSec", "setup_wall_sec"]);
  const primaryMs = totalMs ?? execMs;
  if (primaryMs === undefined) return null;
  const setupMs = rawSetupMs ?? (totalMs !== undefined && execMs !== undefined && totalMs - execMs >= 500 ? totalMs - execMs : undefined);
  const breakdown =
    setupMs !== undefined && execMs !== undefined && setupMs >= 500
      ? `Setup ${(setupMs / 1000).toFixed(1)}s + Exec ${(execMs / 1000).toFixed(1)}s`
      : undefined;
  return { label: `${(primaryMs / 1000).toFixed(1)}s`, ...(breakdown ? { breakdown } : {}) };
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function resolveStageRatio(
  item: ReportListItem,
  detail?: ReportDetailPayload | null,
): { passed: number; total: number; unverified: number } | null {
  const matched = selectDetailForActiveRun(detail, item.runId || item.id || "");
  const res = matched?.resolved;
  if (res) {
    const resolvedOutcome = resolveOutcome(res);
    const total = typeof res.totalStages === "number" && Number.isFinite(res.totalStages) ? res.totalStages : 0;
    if (total > 0) {
      const passed = typeof res.stagesPassed === "number" && Number.isFinite(res.stagesPassed) && res.stagesPassed >= 0
        ? Math.min(total, res.stagesPassed)
        : 0;
      const unverified =
        resolvedOutcome === "pass" &&
        typeof res.executedUnverifiedStages === "number" &&
        Number.isFinite(res.executedUnverifiedStages) &&
        res.executedUnverifiedStages > 0
          ? Math.min(total, res.executedUnverifiedStages)
          : 0;
      return { passed, total, unverified };
    }
    return null;
  }
  const outcome = resolveOutcome(item);
  const rawStages = Array.isArray(matched?.runCard?.stages) ? matched.runCard.stages : Array.isArray(matched?.summary?.stages) ? matched.summary.stages : null;
  if (rawStages && rawStages.length > 0) {
    let [total, passed, unverified] = [0, 0, 0];
    for (let i = 0; i < rawStages.length; i += 1) {
      const st = asObj(rawStages[i]);
      if (!st) continue;
      const idx = Number(st.stage_index ?? st.stageIndex ?? st.index ?? i + 1);
      const stStatus = String(st.stageStatus ?? st.status ?? "").trim().toLowerCase();
      const hasReplanSuperseded =
        st.supersededByReplan === true ||
        st.superseded_by_replan === true ||
        (typeof st.supersededByReplan === "number" && Number.isFinite(st.supersededByReplan) && st.supersededByReplan > 0) ||
        (typeof st.superseded_by_replan === "number" && Number.isFinite(st.superseded_by_replan) && st.superseded_by_replan > 0);
      if (
        !Number.isFinite(idx) ||
        idx <= 0 ||
        st.isSuperseded === true ||
        st.is_superseded === true ||
        st.superseded === true ||
        st.skipped === true ||
        hasReplanSuperseded ||
        stStatus === "skipped"
      ) continue;
      total += 1;
      const audit = asObj(st.audit);
      const vs = String(st.verificationState ?? st.verification_state ?? "").trim().toLowerCase();
      const av = String(audit?.verdict ?? st.auditVerdict ?? st.audit_verdict ?? "").trim().toLowerCase();
      const aOk = typeof audit?.ok === "boolean" ? audit.ok : typeof st.auditPassed === "boolean" ? st.auditPassed : null;
      if (vs === "audited_pass" || av === "pass" || aOk === true) passed += 1;
      else if ((vs === "executed_unverified" || vs === "") && stStatus === "pass" && av !== "fail" && av !== "inconclusive" && av !== "impossible" && aOk !== false) {
        passed += 1;
        unverified += 1;
      }
    }
    if (total > 0) return { passed, total, unverified };
  }
  const total = item.totalStages ?? readPositiveNum(matched?.summary, ["total_stages", "totalStages"]) ?? readPositiveNum(matched?.runCard, ["totalStages", "total_stages"]);
  if (total === undefined || (outcome === "running" && total === 0)) return null;
  const cands = [item.passedStages, item.stagesPassed, item.passed_stages, matched?.summary?.passed_stages, matched?.runCard?.stagesPassed].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  let passed = cands.find((n) => n > 0) ?? cands[0] ?? 0;
  const unv = typeof item.executedUnverifiedStages === "number" && item.executedUnverifiedStages > 0 ? item.executedUnverifiedStages : 0;
  if (outcome === "pass" && unv > 0) passed = Math.min(total || passed + unv, passed + unv);
  return { passed, total, unverified: outcome === "pass" ? unv : 0 };
}

export interface TimelineRow {
  readonly type: string;
  readonly stageIndex: number | null;
  readonly timeLabel: string;
  readonly message: string;
  readonly error: string;
  readonly badge: { readonly label: string; readonly cls: string } | null;
}

const fmtRelMs = (ms: number): string => {
  const s = Math.max(0, ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

export function formatTimelineEvent(ev: Record<string, unknown>, baseTsMs: number): TimelineRow {
  const type = String(ev.event_type ?? ev.type ?? ev.kind ?? "event").trim() || "event";
  const rawIdx = ev.stage_index ?? ev.stageIndex;
  const parsedIdx = typeof rawIdx === "number" && Number.isFinite(rawIdx) ? rawIdx : null;
  const stageIndex = parsedIdx !== null && parsedIdx > 0 ? parsedIdx : null;
  const vMs = typeof ev.video_time_ms === "number" ? ev.video_time_ms : typeof ev.video_end_ms === "number" ? ev.video_end_ms : null;
  const tsMs = typeof ev.ts_ms === "number" && ev.ts_ms > 0 ? ev.ts_ms : null;
  const elMs = typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0 ? ev.elapsed_ms : null;
  const timeLabel = vMs !== null ? fmtRelMs(vMs) : tsMs !== null && baseTsMs > 0 && tsMs >= baseTsMs ? fmtRelMs(tsMs - baseTsMs) : elMs !== null ? `${Math.round(elMs)}ms` : "";
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const parts = [
    str(ev.label), str(ev.goal), str(ev.action_raw), str(ev.action_verb), str(ev.tool_name),
    str(ev.summary), str(ev.why), str(ev.action), str(ev.message), str(ev.case_name),
  ].filter(Boolean);
  let message = parts[0] ?? "";
  if (type === "tool" && str(ev.tool_name) && str(ev.summary)) message = `${str(ev.tool_name)} · ${str(ev.summary)}`;
  else if (type === "run_plan" && Array.isArray(ev.stages)) message = `${str(ev.case_name) || "plan"} · ${ev.stages.length} stages`;
  else if (type === "run_summary" && typeof ev.total_stages === "number") message = `${str(ev.outcome) || "summary"} · ${Number(ev.passed_stages ?? 0)}/${ev.total_stages}${str(ev.failure_kind) ? ` · ${str(ev.failure_kind)}` : ""}`;
  else if (type === "stage_outcome" && str(ev.goal) && typeof ev.steps === "number" && ev.steps > 0) message = `${str(ev.goal)} · ${ev.steps} steps`;
  else if (type === "checkpoint" && str(ev.label) && asObj(ev.data)?.phase) message = `${str(ev.label)} · ${str(asObj(ev.data)?.phase)}`;
  const error = str(ev.error) || str(ev.action_error);
  const rawVerdict = (str(ev.verdict) || str(ev.status) || str(ev.outcome)).toLowerCase();
  const badge: TimelineRow["badge"] =
    rawVerdict === "pass" || rawVerdict === "passed" ? { label: rawVerdict, cls: "is-green" }
      : ["fail", "failed", "error", "timeout", "max_steps"].includes(rawVerdict) ? { label: rawVerdict, cls: "is-red" }
        : ["inconclusive", "impossible", "interrupted"].includes(rawVerdict) ? { label: rawVerdict, cls: "is-orange" }
          : rawVerdict === "skipped" ? { label: rawVerdict, cls: "is-neutral" }
            : typeof ev.action_ok === "boolean" ? { label: ev.action_ok ? "ok" : "fail", cls: ev.action_ok ? "is-green" : "is-red" }
              : typeof ev.ok === "boolean" ? { label: ev.ok ? "pass" : "fail", cls: ev.ok ? "is-green" : "is-red" }
                : error ? { label: "error", cls: "is-red" } : null;
  return { type, stageIndex, timeLabel, message, error, badge };
}
