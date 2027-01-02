import type { ReportSummaryDTO } from "../store/types.ts";

export type StatusFilter = "all" | "pass" | "fail" | "inconclusive";
export type PlatformFilter = "all" | "android" | "ios" | "web" | "desktop";
export type DetailTab = "overview" | "digest" | "timeline" | "artifacts";
export type OutcomeKey = "pass" | "fail" | "running" | "inconclusive" | "interrupted";

export interface ReportDetailPayload {
  readonly runId: string;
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

export const resolveOutcome = (
  input: Pick<ReportListItem, "verdict" | "outcome" | "status"> | string | undefined,
): OutcomeKey => {
  if (typeof input === "string") {
    const v = input.trim().toLowerCase();
    if (v === "pass" || v === "passed") return "pass";
    if (v === "fail" || v === "failed" || v === "error") return "fail";
    if (v === "running" || v === "in_progress" || v === "pending") return "running";
    if (v === "interrupted") return "interrupted";
    return "inconclusive";
  }
  const rawPrimary = input?.verdict ?? input?.outcome ?? null;
  const statusVal = String(input?.status ?? "").trim().toLowerCase();
  if (rawPrimary == null || String(rawPrimary).trim() === "") {
    if (statusVal === "pass" || statusVal === "passed") return "pass";
    if (statusVal === "fail" || statusVal === "failed" || statusVal === "error") return "fail";
    if (statusVal === "interrupted") return "interrupted";
    if (statusVal === "inconclusive") return "inconclusive";
    return "running";
  }
  const v = String(rawPrimary).trim().toLowerCase();
  if (v === "pass" || v === "passed") return "pass";
  if (v === "fail" || v === "failed" || v === "error") return "fail";
  if (v === "running" || v === "in_progress" || v === "pending") return "running";
  if (v === "interrupted") return "interrupted";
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
  const rawItemTitle = (item.title ?? "").trim();
  if (rawItemTitle && rawItemTitle !== runId && rawItemTitle.toLowerCase() !== "adhoc") {
    return { title: rawItemTitle, isFallbackId: false };
  }
  const matchedDetail = selectDetailForActiveRun(detail, runId);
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
  const srcs = [matched?.summary, matched?.runCard, item as unknown as Record<string, unknown>];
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
