/** Pure Skydive run-summary formatting with observation-preserving budget trimming. */

import { asRec, capText, nonEmpty, posInt, truncateUtf8 } from "./pure-text-bytes.ts";

export const MAX_SKYDIVE_SUMMARY_BYTES = 12_000;
const MAX_LEDGER_SUMMARY_ENTRIES = 256;
const MAX_LEDGER_KEY_CHARS = 80;
const MAX_LEDGER_VALUE_CHARS = 256;
export const SKYDIVE_SUMMARY_NOTE =
  "Verdicts, observed evidence, frames, and ledger are above and in the RunCard; use read (not bash) on extra frames or summary.json.";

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

export function formatSkydiveResultSummary(
  payload: Record<string, unknown>,
  opts?: SkydiveSummaryOptions,
): string {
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
  const header = `Skydive run ${String(payload.runId ?? "")}: ${status} (outcome=${outcome}, stages=${passed}/${total}${stageDetail}${writeDetail})`;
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
      ? `full observations remain in ${summaryJsonPath} (read directly, not bash).`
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
    ...(summaryJsonPath ? { summaryJsonPath } : {}),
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

  // 2. Remove duplicate assertion evidence (already present verbatim in assertion observed).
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

  // 3. Shrink verbose prose first: stage evidence/why and duplicate stage reflections.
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
    if (!shrinkLongestStageField(["observed"], {
      allowDelete: false,
      minLen: 120,
      label: "observed text",
    })) break;
    out = render(body);
  }
  if (fitsBudget(out)) return out;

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

  // 4. Trim older non-evidence frames before touching the ledger; keep evidence/ledger paths.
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
      for (const key of ["stageIndex", "status", "verificationState", "outcome", "superseded", "evidenceFrame"]) {
        if (st[key] !== undefined) compactStage[key] = st[key];
      }
      if (typeof st.name === "string" && st.name) compactStage.name = capText(st.name, 80);
      if (typeof st.observed === "string" && st.observed) compactStage.observed = capText(st.observed, 240);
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
    if (!shrinkLongestStageField(["observed", "finalReflection", "name"], {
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

  if (Array.isArray(body.retryStages) && body.retryStages.length > 0) {
    const retryArr = body.retryStages as unknown[];
    while (!fitsBudget(out) && retryArr.length > 0) {
      retryArr.pop();
      omissions.add("some retry stages");
      if (retryArr.length === 0) delete body.retryStages;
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
  return truncateUtf8(out, maxBytes);
}
