/** Pure run-card field normalization/derivation helpers shared by live reducer, models, and Pi tools. */

import type { CrossStageLedgerEntry, RunCard, SkydiveRunStatus, StageItem } from "@anyscreendive/protocol";

export type StageVerificationState = NonNullable<StageItem["verificationState"]>;
export type RunFailureKind = NonNullable<RunCard["failureKind"]>;

const VERDICT_MAP: Readonly<Record<string, string>> = {
  pass: "pass",
  passed: "pass",
  fail: "fail",
  failed: "fail",
  timeout: "fail",
  max_steps: "fail",
  error: "fail",
  inconclusive: "inconclusive",
  impossible: "inconclusive",
  skip: "skipped",
  skipped: "skipped",
};

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function normalizeVerdict(raw: unknown): string | null {
  const key = asStr(raw).trim().toLowerCase();
  return key ? (VERDICT_MAP[key] ?? null) : null;
}

const EXECUTION_STAGE_STATUSES = new Set(["timeout", "max_steps", "error", "interrupted", "skipped"]);

/** Preserves execution-stage statuses (`timeout`, `max_steps`, `error`, `interrupted`, `skipped`) for failure classification. */
export function normalizeStageStatus(raw: unknown): string | null {
  const key = asStr(raw).trim().toLowerCase();
  if (!key) return null;
  if (EXECUTION_STAGE_STATUSES.has(key)) return key;
  return normalizeVerdict(key) ?? key;
}

export function isInconclusiveToken(raw: unknown): boolean {
  const key = asStr(raw).trim().toLowerCase();
  return key === "inconclusive" || key === "impossible";
}

const VERIFICATION_STATES = new Set<StageVerificationState>([
  "audited_pass",
  "audited_fail",
  "audited_inconclusive",
  "executed_unverified",
]);

export function parseVerificationState(raw: unknown): StageVerificationState | null {
  const key = asStr(raw).trim().toLowerCase();
  return VERIFICATION_STATES.has(key as StageVerificationState) ? (key as StageVerificationState) : null;
}

/** Derives canonical stage verification state from audit verdict/execution status. */
export function deriveVerificationState(stage: {
  auditPassed?: boolean | null;
  auditVerdict?: string | null;
  stageStatus?: string | null;
}): StageVerificationState {
  const rawVerdict = asStr(stage.auditVerdict).trim();
  const verdict = normalizeVerdict(rawVerdict) ?? (rawVerdict.toLowerCase() || null);
  if (verdict === "pass") return "audited_pass";
  if (verdict === "fail") return "audited_fail";
  if (verdict === "inconclusive" || isInconclusiveToken(stage.auditVerdict)) return "audited_inconclusive";
  if (verdict === "skipped") return "executed_unverified";
  if (stage.auditPassed === true) return "audited_pass";
  if (stage.auditPassed === false) return "audited_fail";
  return "executed_unverified";
}

const FAILURE_KINDS = new Set<RunFailureKind>([
  "assertion_failed",
  "execution_error",
  "timeout",
  "interrupted",
]);

export function parseFailureKind(raw: unknown): RunFailureKind | null {
  const key = asStr(raw).trim().toLowerCase();
  return FAILURE_KINDS.has(key as RunFailureKind) ? (key as RunFailureKind) : null;
}

/** Single source of truth for superseded stages (`isSuperseded` flag or canonical `skipped` status). */
export function isStageSuperseded(stage: {
  isSuperseded?: boolean | null;
  stageStatus?: string | null;
}): boolean {
  if (stage.isSuperseded === true) return true;
  return normalizeStageStatus(stage.stageStatus) === "skipped";
}

/** True only when a stage was explicitly audited as passed (never for `executed_unverified`). */
export function isStageAuditedPass(stage: {
  auditPassed?: boolean | null;
  auditVerdict?: string | null;
  stageStatus?: string | null;
  verificationState?: StageVerificationState | null;
  keyPoints?: readonly { inconclusive?: boolean | null; verdict?: string | null }[] | null;
}): boolean {
  if (isInconclusiveToken(stage.auditVerdict) || isInconclusiveToken(stage.stageStatus)) return false;
  if (stage.keyPoints?.some((kp) => kp.inconclusive || isInconclusiveToken(kp.verdict))) return false;
  const verification = stage.verificationState ?? deriveVerificationState(stage);
  return verification === "audited_pass";
}

/** Derives objective run failure kind when Skydive did not provide an explicit one. */
export function deriveFailureKind(card: {
  status: SkydiveRunStatus;
  errorText?: string | null;
  stages: readonly Pick<StageItem, "isSuperseded" | "stageStatus" | "auditVerdict" | "auditPassed">[];
  failureKind?: RunFailureKind | null;
}): RunFailureKind | null {
  if (card.status === "interrupted") return "interrupted";
  if (card.status !== "failed") return null;
  if (card.failureKind && FAILURE_KINDS.has(card.failureKind)) return card.failureKind;
  const active = card.stages.filter((s) => !isStageSuperseded(s));
  const statuses = active.map((s) => asStr(s.stageStatus).trim().toLowerCase());
  if (statuses.includes("timeout")) return "timeout";
  if (card.errorText && card.errorText.trim()) return "execution_error";
  if (statuses.some((s) => s === "error" || s === "max_steps" || s === "interrupted")) return "execution_error";
  if (active.some((s) => s.auditVerdict === "fail" || s.auditPassed === false)) return "assertion_failed";
  if (statuses.includes("fail")) return "assertion_failed";
  return "execution_error";
}

export function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const value of raw) {
    const text = asStr(value).trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

export function mergeStringLists(base: readonly string[], incoming: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of [...base, ...incoming]) {
    const text = value.trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function ledgerEntryKey(entry: Pick<CrossStageLedgerEntry, "stageIndex" | "key" | "value" | "source">): string {
  return `${entry.stageIndex}\u0000${entry.key}\u0000${entry.value}\u0000${entry.source}`;
}

/** Merges ledger entries without duplicating entries already observed via audit_result/stage_outcome. */
export function mergeCrossStageLedgerEntries(
  base: readonly CrossStageLedgerEntry[],
  incoming: readonly CrossStageLedgerEntry[],
): CrossStageLedgerEntry[] {
  const out = base.map((entry) => ({ ...entry }));
  const indexByKey = new Map(out.map((entry, index) => [ledgerEntryKey(entry), index]));
  for (const entry of incoming) {
    const key = ledgerEntryKey(entry);
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, out.length);
      out.push({ ...entry });
      continue;
    }
    const prev = out[existingIndex]!;
    out[existingIndex] = {
      ...prev,
      ...(entry.framePath ? { framePath: entry.framePath } : {}),
      ...(entry.verified !== undefined ? { verified: entry.verified } : {}),
    };
  }
  return out;
}
