/** Pure Skydive run-summary formatting with observation-preserving budget trimming. */

import { asRec, capText, nonEmpty, posInt, truncateUtf8 } from "./pure-text-bytes.ts";

export const MAX_SKYDIVE_SUMMARY_BYTES = 12_000;
const MAX_LEDGER_SUMMARY_ENTRIES = 256;
const MAX_LEDGER_KEY_CHARS = 80;
const MAX_LEDGER_VALUE_CHARS = 256;
const FAILED_STAGE_TOKENS = new Set([
  "fail",
  "failed",
  "error",
  "impossible",
  "inconclusive",
  "max_steps",
  "timeout",
  "interrupted",
]);
export const SKYDIVE_SUMMARY_NOTE =
  "All stage verdicts, observations, and ledger entries are completely inlined above; do not call read on summary.json. Use read only on specific frames/*.jpg if visual confirmation is needed.";

export interface SkydiveSummaryOptions {
  readonly maxBytes?: number;
  readonly summaryNote?: string;
  readonly trimFn?: (text: string, label: string, maxChars: number) => string;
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

function deriveRetryStageMetrics(
  stages: readonly unknown[],
  fallbackPassed: number,
  fallbackTotal: number,
  explicitPassed: number | null,
  explicitTotal: number | null,
  explicitVerified: number | null,
  explicitUnverified: number | null,
): { passed: number; total: number; verified: number | null; unverified: number | null } {
  const active = stages
    .map((raw) => asRec(raw))
    .filter((st): st is Record<string, unknown> => st !== null && st.superseded !== true && st.status !== "pending");
  const verified =
    explicitVerified ??
    (active.length > 0 ? active.filter((st) => st.verificationState === "audited_pass").length : null);
  const unverified =
    explicitUnverified ??
    (active.length > 0 ? active.filter((st) => st.verificationState === "executed_unverified").length : null);
  const derivedPassed = active.filter(
    (st) => st.verificationState === "audited_pass" || (st.verificationState === "executed_unverified" && st.status === "pass"),
  ).length;
  return {
    passed: explicitPassed ?? (active.length > 0 ? derivedPassed : fallbackPassed),
    total: explicitTotal ?? (active.length > 0 ? active.length : fallbackTotal),
    verified,
    unverified,
  };
}

export function summarizePiStageCounts(
  stages: readonly Record<string, unknown>[],
  rawPassed: number,
  rawTotal: number,
): { verifiedStages: number; executedUnverifiedStages: number; stagesPassed: number; totalStages: number } {
  const active = stages.filter((st) => st.superseded !== true && st.status !== "pending");
  const verifiedStages = active.filter((st) => st.verificationState === "audited_pass").length;
  const executedUnverifiedStages = active.filter((st) => st.verificationState === "executed_unverified").length;
  const effectivePassed = active.filter(
    (st) => st.verificationState === "audited_pass" || (st.verificationState === "executed_unverified" && st.status === "pass"),
  ).length;
  return {
    verifiedStages,
    executedUnverifiedStages,
    stagesPassed: active.length > 0 ? Math.max(verifiedStages, Math.min(rawPassed, effectivePassed)) : rawPassed,
    totalStages: rawTotal || active.length,
  };
}

export function deriveRunVerificationState(
  outcome: string,
  stages: readonly unknown[],
  unverifiedCount: number | null = null,
): string {
  const active = stages
    .map((raw) => asRec(raw))
    .filter((st): st is Record<string, unknown> => st !== null && st.superseded !== true && st.status !== "pending");
  if (outcome === "pass") {
    const hasUnverified =
      (unverifiedCount !== null && unverifiedCount > 0) ||
      active.some((st) => st.verificationState === "executed_unverified");
    return hasUnverified ? "executed_unverified" : "audited_pass";
  }
  if (outcome === "fail") {
    return active.some((st) => st.verificationState === "audited_fail") ? "audited_fail" : "executed_unverified";
  }
  return active.some((st) => st.verificationState === "audited_inconclusive")
    ? "audited_inconclusive"
    : "executed_unverified";
}

export function buildRetrySummaryFields(
  retry: {
    readonly retryRunId: string;
    readonly retryOutcome: string;
    readonly retryStatus: string;
    readonly retryFailureKind: string | null;
    readonly retryStagesPassed: number;
    readonly retryTotalStages: number;
    readonly retryInconclusiveCount: number;
    readonly retryWallSec: number;
    readonly retryTotalWallSec: number | null;
    readonly retryError: string | null;
    readonly retryRunDirectoryPath: string;
  },
  retryStages: readonly Record<string, unknown>[],
  paths: { readonly summaryJsonPath?: string; readonly framesDir?: string } = {},
): Record<string, unknown> {
  const counts = summarizePiStageCounts(retryStages, retry.retryStagesPassed, retry.retryTotalStages);
  const retryDir = retry.retryRunDirectoryPath.trim();
  const retryError = retry.retryError?.trim() ? capText(retry.retryError.trim(), 300) : null;
  return {
    retryRunId: retry.retryRunId,
    retryOutcome: retry.retryOutcome,
    retryStatus: retry.retryStatus,
    ...(retry.retryFailureKind ? { retryFailureKind: retry.retryFailureKind } : {}),
    retryStagesPassed: counts.stagesPassed,
    retryTotalStages: counts.totalStages,
    ...(counts.verifiedStages > 0 || counts.executedUnverifiedStages > 0
      ? { retryVerifiedStages: counts.verifiedStages, retryExecutedUnverifiedStages: counts.executedUnverifiedStages }
      : {}),
    retryInconclusiveCount: retry.retryInconclusiveCount,
    retryWallSec: retry.retryWallSec,
    ...(retry.retryTotalWallSec !== null ? { retryTotalWallSec: retry.retryTotalWallSec } : {}),
    ...(retryDir ? { retryRunDirectoryPath: retryDir } : {}),
    ...(paths.summaryJsonPath ? { retrySummaryJsonPath: paths.summaryJsonPath } : {}),
    ...(paths.framesDir ? { retryFramesDir: paths.framesDir } : {}),
    ...(retryError ? { retryError } : {}),
    ...(retryStages.length ? { retryStages } : {}),
  };
}

/**
 * Projects executed retry metadata onto a Skydive summary payload while preserving backwards-compatible
 * `runId` and `retry*` fields. When the parent run had 0 stages and the retry executed real stages,
 * promotes retry status/outcome/progress/paths/stages so Pi sees the real attempt instead of stale 0/0.
 */
export function projectSkydiveRetrySummaryPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const retryRunId = nonEmpty(payload.retryRunId);
  if (!retryRunId) return payload;
  const parentRunId = nonEmpty(payload.parentRunId) ?? nonEmpty(payload.runId);
  const parentTotal = typeof payload.totalStages === "number" ? payload.totalStages : 0;
  const retryStagesArr = Array.isArray(payload.retryStages) ? payload.retryStages : [];
  const metrics = deriveRetryStageMetrics(
    retryStagesArr,
    typeof payload.stagesPassed === "number" ? payload.stagesPassed : 0,
    parentTotal,
    typeof payload.retryStagesPassed === "number" ? payload.retryStagesPassed : null,
    typeof payload.retryTotalStages === "number" ? payload.retryTotalStages : null,
    typeof payload.retryVerifiedStages === "number" ? payload.retryVerifiedStages : null,
    typeof payload.retryExecutedUnverifiedStages === "number" ? payload.retryExecutedUnverifiedStages : null,
  );
  const retryDir = nonEmpty(payload.retryRunDirectoryPath);
  const retryDirTrimmed = retryDir ? retryDir.replace(/[\\/]+$/, "") : null;
  const retrySummaryJsonPath =
    nonEmpty(payload.retrySummaryJsonPath) ?? (retryDirTrimmed ? `${retryDirTrimmed}/summary.json` : null);
  const retryFramesDir =
    nonEmpty(payload.retryFramesDir) ?? (retryDirTrimmed ? `${retryDirTrimmed}/frames` : null);
  const base: Record<string, unknown> = {
    ...payload,
    ...(parentRunId ? { parentRunId } : {}),
    ...(retrySummaryJsonPath && payload.retrySummaryJsonPath === undefined ? { retrySummaryJsonPath } : {}),
    ...(retryFramesDir && payload.retryFramesDir === undefined ? { retryFramesDir } : {}),
  };
  if (parentTotal !== 0 || metrics.total <= 0) return base;

  const explicitRetryOutcome = nonEmpty(payload.retryOutcome);
  const retryStatus = nonEmpty(payload.retryStatus) ?? explicitRetryOutcome ?? String(payload.status ?? "unknown");
  const retryOutcome = explicitRetryOutcome ?? retryStatus;
  const retryInconclusiveCount =
    typeof payload.retryInconclusiveCount === "number" && Number.isFinite(payload.retryInconclusiveCount)
      ? payload.retryInconclusiveCount
      : 0;
  const retryFailedStages = retryStagesArr
    .filter((raw) => {
      const st = asRec(raw);
      return st !== null && FAILED_STAGE_TOKENS.has(String(st.outcome ?? st.status ?? ""));
    })
    .slice(0, 8);
  const promoted: Record<string, unknown> = {
    ...base,
    ok:
      retryInconclusiveCount > 0
        ? false
        : explicitRetryOutcome
          ? explicitRetryOutcome === "pass"
          : retryStatus === "passed",
    status: retryStatus,
    outcome: retryOutcome,
    verificationState: deriveRunVerificationState(retryOutcome, retryStagesArr, metrics.unverified),
    stagesPassed: metrics.passed,
    totalStages: metrics.total,
    ...(metrics.verified !== null ? { verifiedStages: metrics.verified } : {}),
    ...(metrics.unverified !== null ? { executedUnverifiedStages: metrics.unverified } : {}),
    ...(typeof payload.retryInconclusiveCount === "number" ? { inconclusiveCount: payload.retryInconclusiveCount } : {}),
    ...(typeof payload.retryWallSec === "number" ? { wallSec: payload.retryWallSec } : {}),
    ...(retryDir ? { runDirectoryPath: retryDir } : {}),
    ...(retrySummaryJsonPath ? { summaryJsonPath: retrySummaryJsonPath } : {}),
    ...(retryFramesDir ? { framesDir: retryFramesDir } : {}),
    ...(retryStagesArr.length > 0 ? { stages: retryStagesArr } : {}),
  };
  if (typeof payload.retryTotalWallSec === "number") promoted.totalWallSec = payload.retryTotalWallSec;
  else delete promoted.totalWallSec;
  if (nonEmpty(payload.retryFailureKind)) promoted.failureKind = nonEmpty(payload.retryFailureKind);
  else delete promoted.failureKind;
  if (nonEmpty(payload.retryError)) promoted.error = payload.retryError;
  else delete promoted.error;
  if (retryFailedStages.length > 0) promoted.failedStages = retryFailedStages;
  else delete promoted.failedStages;
  return promoted;
}

export function formatSkydiveResultSummary(
  rawPayload: Record<string, unknown>,
  opts?: SkydiveSummaryOptions,
): string {
  const payload = projectSkydiveRetrySummaryPayload(rawPayload);
  const explicitMax = posInt(opts?.maxBytes);
  const maxBytes = explicitMax ?? MAX_SKYDIVE_SUMMARY_BYTES;
  const fitsBudget = (text: string): boolean => Buffer.byteLength(text, "utf8") <= maxBytes;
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
  const rawVerified = typeof payload.verifiedStages === "number" ? payload.verifiedStages : null;
  const rawUnverified = typeof payload.executedUnverifiedStages === "number" ? payload.executedUnverifiedStages : null;
  const stageDetail =
    rawVerified !== null && rawUnverified !== null && rawUnverified > 0
      ? `, verified=${rawVerified}, unverified=${rawUnverified}`
      : "";
  const writeDetail = payload.hasWriteAction === true ? ", writeAction=true" : "";
  const retryRunId = nonEmpty(payload.retryRunId);
  const header = (() => {
    if (!retryRunId) {
      return `Skydive run ${String(payload.runId ?? "")}: ${status} (outcome=${outcome}, stages=${passed}/${total}${stageDetail}${writeDetail})`;
    }
    const parentRunId = nonEmpty(payload.parentRunId) ?? String(payload.runId ?? "");
    const retryStatus = nonEmpty(payload.retryStatus) ?? nonEmpty(payload.retryOutcome) ?? status;
    const retryOutcome = nonEmpty(payload.retryOutcome) ?? retryStatus;
    const retryMetrics = deriveRetryStageMetrics(
      Array.isArray(payload.retryStages) ? payload.retryStages : [],
      passed,
      total,
      typeof payload.retryStagesPassed === "number" ? payload.retryStagesPassed : null,
      typeof payload.retryTotalStages === "number" ? payload.retryTotalStages : null,
      typeof payload.retryVerifiedStages === "number" ? payload.retryVerifiedStages : null,
      typeof payload.retryExecutedUnverifiedStages === "number" ? payload.retryExecutedUnverifiedStages : null,
    );
    const retryStageDetail =
      retryMetrics.verified !== null && retryMetrics.unverified !== null && retryMetrics.unverified > 0
        ? `, verified=${retryMetrics.verified}, unverified=${retryMetrics.unverified}`
        : "";
    const retryWallSec =
      typeof payload.retryWallSec === "number" && Number.isFinite(payload.retryWallSec) ? payload.retryWallSec : null;
    const retryWallDetail = retryWallSec !== null ? `, wallSec=${Math.round(retryWallSec * 10) / 10}s` : "";
    return `Skydive retry ${retryRunId} (parent ${parentRunId}): ${retryStatus} (outcome=${retryOutcome}, stages=${retryMetrics.passed}/${retryMetrics.total}${retryStageDetail}${retryWallDetail}${writeDetail})`;
  })();
  const runDirectoryPath = nonEmpty(payload.runDirectoryPath);
  const summaryJsonPath =
    nonEmpty(payload.summaryJsonPath) ??
    (runDirectoryPath ? `${runDirectoryPath.replace(/[\\/]+$/, "")}/summary.json` : null);

  const omissions = new Set<string>();
  const shortened = new Set<string>();
  const noteFor = (): string => {
    if (customNote) return customNote;
    if (omissions.size === 0 && shortened.size === 0) return SKYDIVE_SUMMARY_NOTE;
    const details = [...omissions, ...shortened];
    const pointer = summaryJsonPath
      ? `use read (not bash) on ${summaryJsonPath} for full observations.`
      : "full details remain in the RunCard.";
    return `Budget-trimmed summary (${details.join(", ")}); ${pointer}`;
  };
  const render = (body: Record<string, unknown>): string => {
    const trimmed = omissions.size > 0 || shortened.size > 0;
    const renderedBody = trimmed ? { ...body, observationsTrimmed: true } : body;
    return `${header}\n${JSON.stringify(renderedBody)}\n${noteFor()}`;
  };

  const rawLedger = Array.isArray(payload.ledger) ? dedupeLedgerEntries(payload.ledger) : [];
  const ledgerSlice =
    rawLedger.length > MAX_LEDGER_SUMMARY_ENTRIES ? rawLedger.slice(0, MAX_LEDGER_SUMMARY_ENTRIES) : rawLedger;
  if (rawLedger.length > MAX_LEDGER_SUMMARY_ENTRIES) {
    omissions.add("extra ledger entries");
  }
  const cappedLedger = ledgerSlice.length
    ? ledgerSlice.map((raw) => {
        const rec = asRec(raw);
        if (!rec) return raw;
        const rawKey = typeof rec.key === "string" ? rec.key : "";
        const rawValue = typeof rec.value === "string" ? rec.value : "";
        const key = rawKey ? cap(rawKey, MAX_LEDGER_KEY_CHARS, "ledger.key") : "";
        const value = rawValue ? cap(rawValue, MAX_LEDGER_VALUE_CHARS, "ledger.value") : "";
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
  if (summaryJsonPath && boundedPayload.summaryJsonPath === undefined) {
    boundedPayload.summaryJsonPath = summaryJsonPath;
  }
  if (runDirectoryPath && typeof boundedPayload.framesDir !== "string") {
    boundedPayload.framesDir = `${runDirectoryPath.replace(/[\\/]+$/, "")}/frames`;
  }
  if (Array.isArray(boundedPayload.failedStages) && boundedPayload.failedStages.length === 0) {
    delete boundedPayload.failedStages;
  }
  if (Array.isArray(boundedPayload.forensics) && boundedPayload.forensics.length === 0) {
    delete boundedPayload.forensics;
  }
  const compact = render(boundedPayload);
  if (fitsBudget(compact)) return compact;

  const cloneStageRec = (raw: unknown): Record<string, unknown> | null => {
    const rec = asRec(raw);
    if (!rec) return null;
    const copy: Record<string, unknown> = { ...rec };
    if (asRec(rec.frames)) copy.frames = { ...asRec(rec.frames)! };
    if (Array.isArray(rec.assertions)) {
      copy.assertions = rec.assertions.map((a) => (asRec(a) ? { ...asRec(a)! } : a));
    }
    return copy;
  };
  const workingStages = Array.isArray(boundedPayload.stages)
    ? boundedPayload.stages.map(cloneStageRec).filter((x): x is Record<string, unknown> => x !== null)
    : undefined;
  const workingRetryStages = Array.isArray(boundedPayload.retryStages)
    ? boundedPayload.retryStages.slice(0, 8).map(cloneStageRec).filter((x): x is Record<string, unknown> => x !== null)
    : undefined;
  const retryPromoted =
    Boolean(retryRunId) &&
    ((Array.isArray(payload.stages) && payload.stages === payload.retryStages) ||
      (Boolean(nonEmpty(payload.retryRunDirectoryPath)) &&
        nonEmpty(payload.runDirectoryPath) === nonEmpty(payload.retryRunDirectoryPath)));

  const body: Record<string, unknown> = {
    ok: Boolean(boundedPayload.ok),
    status,
    outcome,
    ...(typeof boundedPayload.verificationState === "string" ? { verificationState: boundedPayload.verificationState } : {}),
    runId: boundedPayload.runId,
    ...(typeof boundedPayload.parentRunId === "string" ? { parentRunId: boundedPayload.parentRunId } : {}),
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
    ...(summaryJsonPath ? { summaryJsonPath } : {}),
    ...(typeof boundedPayload.framesDir === "string" ? { framesDir: boundedPayload.framesDir } : {}),
    ...(typeof boundedPayload.retryRunId === "string" ? { retryRunId: boundedPayload.retryRunId } : {}),
    ...(typeof boundedPayload.retryOutcome === "string" ? { retryOutcome: boundedPayload.retryOutcome } : {}),
    ...(typeof boundedPayload.retryStatus === "string" ? { retryStatus: boundedPayload.retryStatus } : {}),
    ...(typeof boundedPayload.retryFailureKind === "string" && boundedPayload.retryFailureKind ? { retryFailureKind: boundedPayload.retryFailureKind } : {}),
    ...(typeof boundedPayload.retryStagesPassed === "number" ? { retryStagesPassed: boundedPayload.retryStagesPassed } : {}),
    ...(typeof boundedPayload.retryTotalStages === "number" ? { retryTotalStages: boundedPayload.retryTotalStages } : {}),
    ...(typeof boundedPayload.retryVerifiedStages === "number" ? { retryVerifiedStages: boundedPayload.retryVerifiedStages } : {}),
    ...(typeof boundedPayload.retryExecutedUnverifiedStages === "number"
      ? { retryExecutedUnverifiedStages: boundedPayload.retryExecutedUnverifiedStages }
      : {}),
    ...(typeof boundedPayload.retryInconclusiveCount === "number" ? { retryInconclusiveCount: boundedPayload.retryInconclusiveCount } : {}),
    ...(typeof boundedPayload.retryWallSec === "number" ? { retryWallSec: boundedPayload.retryWallSec } : {}),
    ...(typeof boundedPayload.retryTotalWallSec === "number" ? { retryTotalWallSec: boundedPayload.retryTotalWallSec } : {}),
    ...(typeof boundedPayload.retryRunDirectoryPath === "string" ? { retryRunDirectoryPath: boundedPayload.retryRunDirectoryPath } : {}),
    ...(typeof boundedPayload.retrySummaryJsonPath === "string" ? { retrySummaryJsonPath: boundedPayload.retrySummaryJsonPath } : {}),
    ...(typeof boundedPayload.retryFramesDir === "string" ? { retryFramesDir: boundedPayload.retryFramesDir } : {}),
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
        ...(typeof stage?.verdict === "string" ? { verdict: stage.verdict } : {}),
        ...(typeof stage?.evidenceFrame === "string" ? { evidenceFrame: stage.evidenceFrame } : {}),
        ...(typeof stage?.observed === "string" ? { observed: cap(stage.observed, 240, "stage.observed") } : {}),
        ...(typeof stage?.execObservation === "string" ? { execObservation: cap(stage.execObservation, 240, "stage.execObservation") } : {}),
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

  const stageList = (): Array<Record<string, unknown>> => [...(workingStages ?? []), ...(workingRetryStages ?? [])];

  // 1. Drop lowest-signal secondary sections first; never observations/ledger.
  if (body.forensics !== undefined) {
    delete body.forensics;
    omissions.add("forensics");
    out = render(body);
    if (fitsBudget(out)) return out;
  }
  if (body.reviewStages !== undefined) {
    delete body.reviewStages;
    omissions.add("reviewStages");
    out = render(body);
    if (fitsBudget(out)) return out;
  }
  if (body.failedStages !== undefined) {
    delete body.failedStages;
    omissions.add("failedStages");
    out = render(body);
    if (fitsBudget(out)) return out;
  }

  // 2. Trim redundant per-stage frame paths FIRST (keep evidence/assertion/ledger paths).
  const protectedPaths = new Set<string>();
  for (const st of stageList()) {
    if (typeof st.evidenceFrame === "string" && st.evidenceFrame) protectedPaths.add(st.evidenceFrame);
    if (Array.isArray(st.assertions)) {
      for (const a of st.assertions) {
        const fp = asRec(a)?.framePath;
        if (typeof fp === "string" && fp) protectedPaths.add(fp);
      }
    }
  }
  if (Array.isArray(body.ledger)) {
    for (const entry of body.ledger) {
      const fp = asRec(entry)?.framePath;
      if (typeof fp === "string" && fp) protectedPaths.add(fp);
    }
  }
  let trimmedOldFrames = false;
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    let removed = false;
    for (const st of stageList()) {
      const frames = asRec(st.frames);
      if (!frames) continue;
      const victim = Object.keys(frames).find((key) => {
        const val = frames[key];
        return typeof val === "string" && !protectedPaths.has(val);
      });
      if (victim !== undefined) {
        delete frames[victim];
        if (Object.keys(frames).length === 0) delete st.frames;
        removed = true;
        break;
      }
    }
    if (!removed) break;
    trimmedOldFrames = true;
    shortened.add("older non-evidence frames");
    out = render(body);
  }
  if (trimmedOldFrames && fitsBudget(out)) return out;

  let removedDuplicateFrames = false;
  for (const st of stageList()) {
    const frames = asRec(st.frames);
    if (!frames) continue;
    for (const key of Object.keys(frames)) {
      const val = frames[key];
      if (typeof val === "string" && protectedPaths.has(val)) {
        delete frames[key];
        removedDuplicateFrames = true;
      }
    }
    if (Object.keys(frames).length === 0) delete st.frames;
  }
  if (removedDuplicateFrames) {
    shortened.add("redundant frame duplicates");
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  let removedFrames = false;
  for (const st of stageList()) {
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

  // 3. Remove duplicate assertion evidence (already present verbatim in assertion observed).
  let prunedDuplicateAssertions = false;
  for (const st of stageList()) {
    if (!Array.isArray(st.assertions)) continue;
    for (const a of st.assertions) {
      const ar = asRec(a);
      if (!ar || typeof ar.evidence !== "string" || typeof ar.observed !== "string") continue;
      const ev = ar.evidence.trim();
      const obs = ar.observed.trim();
      if (ev && obs && obs.startsWith(ev)) {
        delete ar.evidence;
        prunedDuplicateAssertions = true;
      }
    }
  }
  if (prunedDuplicateAssertions) {
    shortened.add("duplicate assertion evidence");
    out = render(body);
    if (fitsBudget(out)) return out;
  }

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
    for (const st of stageList()) {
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

  // 4. Trim verbose text fields LAST, and never strip `body.error` so Pi keeps root-cause visibility.
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["evidence", "auditReason", "why", "finalReflection"], {
      allowDelete: true,
      minLen: 24,
      label: "long evidence/reflection fields",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["point", "name"], {
      allowDelete: false,
      minLen: 24,
      label: "stage/assertion labels",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  for (let i = 0; i < 200 && !fitsBudget(out); i++) {
    if (!shrinkLongestStageField(["observed", "execObservation"], {
      allowDelete: false,
      minLen: 120,
      label: "observed text",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  for (const limit of [160, 80]) {
    if (fitsBudget(out)) return out;
    if (typeof boundedPayload.error === "string" && typeof body.error === "string") {
      const cappedErr = cap(boundedPayload.error, limit, "error");
      if (cappedErr.length < body.error.length) shortened.add("error text");
      body.error = cappedErr;
    }
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  // 5. Cap per-entry ledger text cleanly before ever dropping ledger entries.
  const compactLedgerText = (keyMax: number, valueMax: number): void => {
    if (!Array.isArray(body.ledger) || body.ledger.length === 0) return;
    let changed = false;
    for (const entry of body.ledger as Array<Record<string, unknown>>) {
      const rec = asRec(entry);
      if (!rec) continue;
      if (typeof rec.key === "string" && rec.key.length > keyMax) {
        rec.key = capText(rec.key, keyMax);
        changed = true;
      }
      if (typeof rec.value === "string" && rec.value.length > valueMax) {
        rec.value = capText(rec.value, valueMax);
        changed = true;
      }
    }
    if (changed) {
      shortened.add("ledger text");
      out = render(body);
    }
  };
  for (const [keyMax, valueMax] of [[64, 160], [48, 96]] as const) {
    if (fitsBudget(out)) return out;
    compactLedgerText(keyMax, valueMax);
  }
  if (fitsBudget(out)) return out;

  // 6. Compact stage detail fields while preserving verdicts, concise observed facts, and frames.
  const compactStageList = stageList();
  if (compactStageList.length) {
    for (const st of compactStageList) {
      const compactStage: Record<string, unknown> = {};
      for (const key of ["stageIndex", "status", "verificationState", "outcome", "verdict", "superseded", "evidenceFrame"]) {
        if (st[key] !== undefined) compactStage[key] = st[key];
      }
      if (typeof st.name === "string" && st.name) compactStage.name = capText(st.name, 80);
      if (typeof st.observed === "string" && st.observed) compactStage.observed = capText(st.observed, 240);
      if (typeof st.execObservation === "string" && st.execObservation) {
        compactStage.execObservation = capText(st.execObservation, 240);
      }
      if (typeof st.finalReflection === "string" && st.finalReflection) {
        compactStage.finalReflection = capText(st.finalReflection, 200);
      }
      if (st.frames !== undefined) compactStage.frames = st.frames;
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
            ...(typeof ar.framePath === "string" && ar.framePath ? { framePath: ar.framePath } : {}),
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
    if (!shrinkLongestStageField(["observed", "execObservation", "finalReflection", "name"], {
      allowDelete: false,
      minLen: 40,
      label: "stage core text",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;

  if (!fitsBudget(out)) compactLedgerText(32, 48);
  if (fitsBudget(out)) return out;

  // 7. Keep as many ledger entries as fit; never zero the array while an entry fits.
  if (Array.isArray(body.ledger) && body.ledger.length > 0) {
    const ledgerArr = body.ledger as Array<Record<string, unknown>>;
    while (!fitsBudget(out) && ledgerArr.length > 1) {
      ledgerArr.pop();
      omissions.add("some ledger entries");
      out = render(body);
    }
    if (!fitsBudget(out) && ledgerArr.length === 1) {
      const last = asRec(ledgerArr[0]);
      if (last) {
        if (typeof last.key === "string" && last.key.length > 24) last.key = capText(last.key, 24);
        if (typeof last.value === "string" && last.value.length > 24) last.value = capText(last.value, 24);
        shortened.add("ledger text");
        out = render(body);
      }
    }
  }
  if (fitsBudget(out)) return out;

  const popStageList = (key: "stages" | "retryStages", label: string): void => {
    if (!Array.isArray(body[key]) || body[key].length === 0) return;
    const arr = body[key] as unknown[];
    while (!fitsBudget(out) && arr.length > 0) {
      arr.pop();
      omissions.add(label);
      if (arr.length === 0) delete body[key];
      out = render(body);
    }
  };
  if (retryPromoted) {
    popStageList("retryStages", "some retry stages");
    if (fitsBudget(out)) return out;
    popStageList("stages", "some stages");
  } else {
    popStageList("stages", "some stages");
    if (fitsBudget(out)) return out;
    popStageList("retryStages", "some retry stages");
  }
  if (fitsBudget(out)) return out;

  if (Array.isArray(body.ledger) && body.ledger.length > 0) {
    delete body.ledger;
    omissions.add("ledger");
    out = render(body);
  }
  if (fitsBudget(out)) return out;
  return truncateUtf8(out, maxBytes);
}
