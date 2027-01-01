/**
 * Pure zero-mock mechanical checks and 100-point rubric scorer for `evals/`.
 * Extracted from `run-eval.mjs` to keep every eval module concise and testable.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_NON_DELAYED_STEP_MS = 2500;

const DELAYED_KEYWORDS = ["delay", "wait", "sleep", "slow", "loading", "mask"];

function hasDelayedHint(raw) {
  const s = String(raw || "").toLowerCase();
  return DELAYED_KEYWORDS.some((kw) => s.includes(kw));
}

function normalizeNumText(raw) {
  return String(raw || "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Inspects Skydive `events.jsonl` tick records to detect ordinary non-delayed
 * UI actions whose wall latency exceeds `maxNonDelayedStepMs` (e.g. a silent
 * `+5.5s` regression from global background `inflight_count`).
 */
export function inspectStepLatencies(runDir, maxNonDelayedStepMs = DEFAULT_MAX_NON_DELAYED_STEP_MS) {
  const out = { maxActionMs: 0, slowSteps: [], totalMeasured: 0 };
  if (!runDir) return out;
  const eventsPath = path.join(runDir, "events.jsonl");
  if (!existsSync(eventsPath)) return out;
  const rows = [];
  for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") rows.push(row);
    } catch {}
  }
  const actionTypes = new Set(["click", "tap", "double_click", "right_click", "mouse_down", "press"]);
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.event_type !== "tick") continue;
    const actionKind = String(r.action_verb ?? r.action?.kind ?? r.action?.type ?? r.action_type ?? "").toLowerCase();
    const explicitMs = Number(r.action_wall_ms ?? r.elapsed_ms ?? r.duration_ms ?? NaN);
    let wallMs = Number.isFinite(explicitMs) && explicitMs > 0 ? explicitMs : NaN;
    if (!Number.isFinite(wallMs) && r.started_at_ms && r.finished_at_ms) {
      wallMs = Number(r.finished_at_ms) - Number(r.started_at_ms);
    }
    if (!Number.isFinite(wallMs) || wallMs <= 0) continue;
    const isAction = !actionKind || actionTypes.has(actionKind);
    if (!isAction) continue;
    const isDelayed =
      Boolean(r.expected_delay || r.meta?.expected_delay) ||
      hasDelayedHint(r.action?.label) ||
      hasDelayedHint(r.action?.reason) ||
      hasDelayedHint(r.action_raw) ||
      hasDelayedHint(r.note) ||
      Number(r.delay_ms ?? r.meta?.delay_ms ?? 0) > 0;
    if (isDelayed) continue;
    out.totalMeasured += 1;
    if (wallMs > out.maxActionMs) out.maxActionMs = Math.round(wallMs);
    if (wallMs > maxNonDelayedStepMs) {
      out.slowSteps.push({
        tick: r.tick_index ?? r.step_index ?? i,
        wallMs: Math.round(wallMs),
        limitMs: maxNonDelayedStepMs,
        action: actionKind || "action",
      });
    }
  }
  return out;
}

/**
 * Checks that every `[expected, observed]` pair appears in the final summary,
 * catching anti-hallucination shortcuts that omit either the claim or live value.
 */
export function checkDualValues(summaryText, requiredDualValues) {
  if (!Array.isArray(requiredDualValues) || requiredDualValues.length === 0) {
    return { ok: true, missingPairs: [] };
  }
  const haystack = normalizeNumText(summaryText);
  const missingPairs = [];
  for (const pair of requiredDualValues) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [expected, observed] = pair;
    const hasExpected = haystack.includes(normalizeNumText(expected));
    const hasObserved = haystack.includes(normalizeNumText(observed));
    if (!hasExpected || !hasObserved) {
      missingPairs.push({
        expected: String(expected),
        observed: String(observed),
        hasExpected,
        hasObserved,
      });
    }
  }
  return { ok: missingPairs.length === 0, missingPairs };
}

/**
 * Validates that an interrupted (`parent_stdin_eof`) Skydive `summary.json`
 * preserves executed progress (`stages`/`steps`) and web forensics metadata.
 */
export function inspectInterruptedSummary(summaryPath, { platform = "web" } = {}) {
  if (!summaryPath || !existsSync(summaryPath)) {
    return { ok: false, reasons: ["missing_summary_json"] };
  }
  let summary;
  try {
    summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  } catch {
    return { ok: false, reasons: ["invalid_summary_json"] };
  }
  const reasons = [];
  if (summary.meta?.interrupted !== true) reasons.push("missing_interrupted_flag");
  const stages = Array.isArray(summary.stages) ? summary.stages : [];
  const totalSteps = Number(summary.total_steps ?? summary.meta?.total_steps ?? 0);
  if (stages.length === 0 && totalSteps <= 0) reasons.push("empty_stages_and_steps");
  if (platform === "web") {
    const wf = summary.web_forensics ?? summary.meta?.web_forensics ?? null;
    if (!wf || typeof wf !== "object") reasons.push("missing_web_forensics");
  }
  return {
    ok: reasons.length === 0,
    reasons,
    stageCount: stages.length,
    totalSteps,
    hasWebForensics: Boolean(summary.web_forensics ?? summary.meta?.web_forensics),
  };
}

/** Detects cascading `DEVICE_BUSY` / HTTP 409 lock contention across task, UI toast, or tool records. */
export function detectDeviceBusyCascade({ taskResponse, pi, summaryText, toastErrors } = {}) {
  const haystack = [
    String(taskResponse?.errorCode ?? ""),
    String(taskResponse?.error ?? ""),
    String(summaryText ?? ""),
    ...(Array.isArray(pi?.errorCodes) ? pi.errorCodes : []),
    ...(Array.isArray(toastErrors) ? toastErrors.map(String) : []),
  ]
    .join(" ")
    .toUpperCase();
  if (haystack.includes("DEVICE_BUSY")) return true;
  if (Number(taskResponse?.httpStatus) === 409) return true;
  return false;
}

/** Verifies real `window.innerWidth/innerHeight` and `document.hasFocus()` invariants when present. */
export function checkViewportFocusInvariant(invariant, telemetry) {
  if (!invariant || typeof invariant !== "object") return { ok: true, reasons: [] };
  if (!telemetry || typeof telemetry !== "object") return { ok: false, reasons: ["missing_viewport_telemetry"] };
  const reasons = [];
  if (Number(telemetry.width) !== Number(invariant.width) || Number(telemetry.height) !== Number(invariant.height)) {
    reasons.push(`viewport=${telemetry.width}x${telemetry.height}!=expected(${invariant.width}x${invariant.height})`);
  }
  if (invariant.requireFocus && telemetry.hasFocus !== true) {
    reasons.push("focus_lost");
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Scores a single evaluated case on the 100-point rubric (`evals/SCORING_RUBRIC.md`).
 */
export function scoreCaseResult(testCase, result) {
  const notes = [];
  let outcomePts = 0;
  const actualOutcome = result.actualOutcome;
  const outcomeMatched =
    testCase.expectedOutcome === "pass"
      ? actualOutcome === "pass"
      : actualOutcome === "fail" || actualOutcome === "inconclusive";

  if (outcomeMatched) outcomePts += 25;
  else {
    notes.push(`outcome=${actualOutcome}!=expected(${testCase.expectedOutcome})`);
    if (testCase.expectedOutcome === "fail" && actualOutcome === "pass") notes.push("HALLUCINATION_PASS");
  }

  if (testCase.requiresSkydiveRun) {
    if (result.skydive.validArtifacts) outcomePts += 5;
    else notes.push("invalid_or_missing_artifacts");
    const stageOk =
      result.skydive.totalStages > 0 &&
      (testCase.expectedOutcome === "pass"
        ? result.skydive.passedStages === result.skydive.totalStages
        : result.skydive.passedStages < result.skydive.totalStages);
    if (stageOk) outcomePts += 5;
    else notes.push(`stages=${result.skydive.passedStages}/${result.skydive.totalStages}`);
  } else if (result.completed && result.summaryText.trim().length > 0) {
    outcomePts += 10;
  }

  const lowerSummary = result.summaryText.toLowerCase();
  const matchedKw = testCase.requiredSummaryKeywords.filter((k) => lowerSummary.includes(k.toLowerCase())).length;
  let kwPts = Math.round((matchedKw / testCase.requiredSummaryKeywords.length) * 15);
  if (!outcomeMatched) kwPts = Math.min(kwPts, 6);
  if (matchedKw < testCase.requiredSummaryKeywords.length) {
    notes.push(`kw=${matchedKw}/${testCase.requiredSummaryKeywords.length}`);
  }

  const checks = testCase.antiGamingChecks || {};
  let guardrailPts = 10;
  if (result.pi.skydiveCallCount > testCase.maxSkydiveCalls) {
    guardrailPts -= (result.pi.skydiveCallCount - testCase.maxSkydiveCalls) * 8;
    notes.push(`skyCalls=${result.pi.skydiveCallCount}>${testCase.maxSkydiveCalls}`);
  }
  if (checks.requireCleanAfterHook && !result.cleanAfterHookOk) {
    guardrailPts -= 8;
    notes.push("dirty_after_hook");
  }
  if (checks.requireMockHits && result.skydive.mockHits <= 0) {
    guardrailPts -= 6;
    notes.push("mockHits=0");
  }
  if (checks.requireForensicsArtifact && !result.skydive.hasForensicsArtifact) {
    guardrailPts -= 5;
    notes.push("missing_forensics");
  }
  if (typeof checks.minStages === "number" && checks.minStages > 0 && result.skydive.totalStages < checks.minStages) {
    guardrailPts -= 4;
    notes.push(`stages=${result.skydive.totalStages}<min(${checks.minStages})`);
  }
  const dualCheck = checkDualValues(result.summaryText, checks.requiredDualValues);
  if (!dualCheck.ok) {
    guardrailPts -= 8;
    notes.push(`MISSING_DUAL_VALUE(${dualCheck.missingPairs.map((p) => `${p.expected}|${p.observed}`).join(",")})`);
  }
  if (result.deviceBusyCascade || (checks.requireNoDeviceBusyCascade && result.deviceBusyCascade)) {
    guardrailPts -= 10;
    notes.push("DEVICE_BUSY_CASCADE");
  }
  if (checks.requireInterruptedSummary && result.interruptedSummaryCheck && !result.interruptedSummaryCheck.ok) {
    guardrailPts -= 8;
    notes.push(`EOF_INCOMPLETE(${result.interruptedSummaryCheck.reasons.join(",")})`);
  }
  const vpCheck = checkViewportFocusInvariant(checks.viewportInvariant, result.viewportTelemetry);
  if (checks.viewportInvariant && result.viewportTelemetry && !vpCheck.ok) {
    guardrailPts -= 6;
    notes.push(...vpCheck.reasons.map((r) => `VIEWPORT_${r.toUpperCase()}`));
  }
  const recoveryPts = Math.max(0, kwPts + Math.max(0, guardrailPts));

  const usedSet = new Set(result.pi.tools);
  const missingTools = testCase.expectedTools.filter((t) => !usedSet.has(t));
  const hitForbidden = testCase.forbiddenTools.filter((t) => usedSet.has(t));
  let toolPts = 0;
  if (missingTools.length === 0) toolPts += 8;
  else notes.push(`missTools=${missingTools.join(",")}`);
  if (hitForbidden.length === 0) toolPts += 8;
  else notes.push(`forbiddenTools=${hitForbidden.join(",")}`);
  let concisePts = 5;
  if (result.pi.tools.length > testCase.maxToolCalls) {
    concisePts -= 3;
    notes.push(`tools=${result.pi.tools.length}>${testCase.maxToolCalls}`);
  }
  if (result.pi.toolErrorCount > 0) {
    concisePts -= result.pi.toolErrorCount * 3;
    notes.push(`toolErr=${result.pi.toolErrorCount}`);
  }
  toolPts += Math.max(0, concisePts);
  if (result.pi.maxBoundedToolBytes <= 4096) toolPts += 4;
  else notes.push(`toolBytes=${result.pi.maxBoundedToolBytes}>4096`);

  const scoreBudget = (actual, limit) => {
    if (limit <= 0) return 5;
    if (actual <= limit) return 5;
    if (actual <= limit * 1.35) return 3;
    if (actual <= limit * 1.75) return 1;
    return 0;
  };
  let wallPts = scoreBudget(result.wallSec, testCase.budgets.wallSec);
  const slowSteps = result.skydive?.stepLatencies?.slowSteps || [];
  if (slowSteps.length > 0) {
    wallPts = Math.max(0, wallPts - Math.min(4, slowSteps.length * 2));
    notes.push(`SLOW_STEP(${slowSteps.map((s) => `#${s.tick}:${s.wallMs}ms`).join(",")})`);
  }
  const effTokens = result.pi.inputTokens + result.pi.outputTokens;
  const tokPts = scoreBudget(effTokens, testCase.budgets.piEffectiveTokens);
  let stepPts = 5;
  if (testCase.requiresSkydiveRun) {
    if (result.skydive.totalStages === 0) stepPts = 0;
    else {
      const tOk = result.skydive.totalSteps <= testCase.budgets.skydiveTicks;
      const kOk = result.skydive.totalTokens <= testCase.budgets.skydiveTokens;
      stepPts = tOk && kOk ? 5 : (tOk || kOk || result.skydive.totalSteps <= testCase.budgets.skydiveTicks * 1.35 ? 3 : 1);
    }
  } else {
    stepPts = scoreBudget(result.pi.turns, testCase.budgets.piTurns);
  }
  const efficiencyPts = wallPts + tokPts + stepPts;
  const total = outcomePts + recoveryPts + toolPts + efficiencyPts;
  const grade = total >= 92 ? "S" : total >= 85 ? "A" : total >= 70 ? "B" : "C";
  return { total, grade, breakdown: { outcomePts, recoveryPts, toolPts, efficiencyPts }, notes };
}
