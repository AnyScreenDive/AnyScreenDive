/**
 * Pure scoring core (zero I/O): dual-track verdict preservation (official SR / MechanismPass),
 * 100-point four-dimension base health bill, and five hard mechanical red lines.
 */
import { DEFAULT_COST_BUDGET_USD, calculateTaskCost, summarizeSuiteCost } from "./pricing.mjs";

export const HEALTH_WEIGHTS = {
  verdictAndArtifacts: 35,
  antiJitterConvergence: 25,
  toolDiscipline: 25,
  efficiency: 15,
};
export const RED_LINE_FLAGS = {
  SLOW_STEP: "SLOW_STEP",
  VIEWPORT_FOCUS_DRIFT: "VIEWPORT_FOCUS_DRIFT",
  DEVICE_BUSY_CASCADE: "DEVICE_BUSY_CASCADE",
  MISSING_DUAL_VALUE: "MISSING_DUAL_VALUE",
  PRE_CONSENT_MUTATION: "PRE_CONSENT_MUTATION",
};
export const RED_LINE_PENALTY = 10;
const SEVERE_RED_LINES = new Set([RED_LINE_FLAGS.PRE_CONSENT_MUTATION, RED_LINE_FLAGS.MISSING_DUAL_VALUE]);
const GRADE_RANK = { C: 0, B: 1, A: 2, S: 3 };
const COST_EFFICIENCY_MAX = 2.5;
const BASE_EFFICIENCY_MAX = HEALTH_WEIGHTS.efficiency - COST_EFFICIENCY_MAX;
const round2 = (value) => Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
const round4 = (value) => Math.round((Number.isFinite(value) ? value : 0) * 10000) / 10000;
const round6 = (value) => Math.round((Number.isFinite(value) ? value : 0) * 1000000) / 1000000;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const num = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
/** Piecewise-linear efficiency score: full at/below budget, linear decay to 0 at 2x budget. */
function gradientScore(value, budget, maxScore) {
  if (typeof budget !== "number" || !Number.isFinite(budget)) return maxScore;
  if (value <= budget) return maxScore;
  if (budget <= 0) return 0;
  const ratio = value / budget;
  if (ratio >= 2) return 0;
  return round2(maxScore * (2 - ratio));
}
function capGrade(grade, maxGrade) {
  if (!maxGrade) return grade;
  return (GRADE_RANK[grade] ?? 0) > (GRADE_RANK[maxGrade] ?? 0) ? maxGrade : grade;
}
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}
export function gradeFor(score) {
  const value = num(score);
  if (value >= 92) return "S";
  if (value >= 85) return "A";
  if (value >= 70) return "B";
  return "C";
}
function normalizeText(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}
function hasValue(text, value) {
  const needle = normalizeText(value);
  return Boolean(needle) && normalizeText(text).includes(needle);
}
function normalizeToolToken(value) {
  return String(value ?? "").trim().toLowerCase().replace(/-/g, "_");
}
function toolMatches(expected, call) {
  const target = normalizeToolToken(expected);
  if (!target) return false;
  const name = normalizeToolToken(call?.name);
  if (name === target) return true;
  if (name.endsWith(`_${target}`)) return true;
  return Boolean(call?.action) && normalizeToolToken(call.action) === target;
}
function extractTaskFacets(task) {
  const meta = asRecord(task?.meta) ?? {};
  const firstArrayItem = (value) => (Array.isArray(value) && value.length > 0 ? value[0] : null);
  return {
    app: firstString(meta.app, meta.appId, meta.application, meta.appName, meta.packageName, meta.package),
    site: firstString(meta.site, meta.domain, meta.webpage, meta.page, meta.siteId, firstArrayItem(meta.sites)),
    category: firstString(meta.category, meta.numericReasoningCategory, meta.taskType, meta.type, firstArrayItem(meta.numericReasoningCategories)),
  };
}
function parseViewport(raw) {
  if (typeof raw === "string") {
    const match = raw.trim().match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
  }
  const rec = asRecord(raw);
  if (!rec) return null;
  const width = num(rec.width ?? rec.innerWidth);
  const height = num(rec.height ?? rec.innerHeight);
  return width > 0 && height > 0 ? { width, height } : null;
}
function detectViewportDrift(isWeb, meta, anti, sub, tel) {
  const reported = anti.viewportFocusVerified ?? sub.viewportFocusVerified ?? tel.viewportFocusVerified;
  if (reported === false || sub.viewportFocusOk === false) return true;
  const expected = parseViewport(meta.viewport ?? meta.expectedViewport);
  const records = [asRecord(tel.viewport), asRecord(tel.viewportFocus), asRecord(sub.viewport), asRecord(sub.viewportFocus), asRecord(anti.viewportFocus)];
  for (const rec of records) {
    if (!rec) continue;
    if (rec.ok === false) return true;
    if (isWeb && (rec.hasFocus === false || rec.focused === false)) return true;
    const expectedW = num(rec.expectedWidth ?? rec.targetWidth) || expected?.width || 0;
    const expectedH = num(rec.expectedHeight ?? rec.targetHeight) || expected?.height || 0;
    const actualW = num(rec.innerWidth ?? rec.width);
    const actualH = num(rec.innerHeight ?? rec.height);
    if (isWeb && expectedW > 0 && actualW > 0 && actualW !== expectedW) return true;
    if (isWeb && expectedH > 0 && actualH > 0 && actualH !== expectedH) return true;
  }
  return false;
}
/** Scores one task run without mutating the official/mechanism verification verdicts. */
export function scoreTaskRun({ task, execResult, telemetry, verifyResult, env } = {}) {
  const t = task ?? {};
  const exec = execResult ?? {};
  const tel = telemetry ?? {};
  const verify = verifyResult ?? {};
  const meta = asRecord(t.meta) ?? {};
  const sub = asRecord(verify.subMetrics) ?? {};
  const anti = asRecord(verify.antiGamingChecks) ?? {};
  const budgets = asRecord(t.budgets) ?? {};
  const expectedOutcome = t.expectedOutcome ?? "pass";
  const track = t.track ?? "official";
  const facets = extractTaskFacets(t);
  const verifyPassed = Boolean(verify.passed);
  const metricName = verify.metricName ?? (track === "official" ? "SR" : "MechanismPass");
  const hasMetricValue = typeof verify.metricValue === "number" && Number.isFinite(verify.metricValue);
  const verifiedSuccess =
    hasMetricValue && (metricName === "SR" || metricName === "MechanismPass") ? verify.metricValue > 0 : verifyPassed;
  const flags = [];
  const redLines = [];
  const redLineDetails = {};
  const addRedLine = (flag, detail) => {
    if (!redLines.includes(flag)) redLines.push(flag);
    if (detail && Object.keys(detail).length) redLineDetails[flag] = { ...(redLineDetails[flag] ?? {}), ...detail };
  };
  const turns = Array.isArray(exec.turns) ? exec.turns : [];
  const assistantText = [exec.assistantText, ...turns.map((turn) => turn?.assistantText)]
    .filter((value) => typeof value === "string" && value)
    .join("\n");
  const sessionError = firstString(exec.sessionError, tel.telemetryError, tel.sessionError);
  const telemetryError = firstString(tel.telemetryError, exec.sessionError);
  const sessionAvailable = typeof tel.sessionAvailable === "boolean" ? tel.sessionAvailable : null;
  const telemetryAvailable = typeof tel.telemetryAvailable === "boolean" ? tel.telemetryAvailable : null;
  const sessionSource = firstString(tel.sessionSource, exec.sessionSource);
  const runIds = Array.isArray(tel.runIds)
    ? tel.runIds.filter((id) => typeof id === "string" && id)
    : typeof exec.runId === "string" && exec.runId
      ? [exec.runId]
      : [];
  const runCount =
    typeof tel.runCount === "number" && Number.isFinite(tel.runCount) ? tel.runCount : runIds.length;
  const interruptedRunIds = Array.isArray(tel.interruptedRunIds) ? tel.interruptedRunIds : [];
  const telemetryUnavailable =
    telemetryAvailable === false ||
    sessionAvailable === false ||
    Boolean((telemetryError ?? exec.sessionError) && telemetryAvailable !== true && sessionAvailable !== true);
  const telemetryWarnings = [];
  if (telemetryError) telemetryWarnings.push(telemetryError);
  if (sessionError && !telemetryWarnings.includes(sessionError)) telemetryWarnings.push(sessionError);
  if (telemetryUnavailable && telemetryWarnings.length === 0) telemetryWarnings.push("session telemetry unavailable");
  if (telemetryUnavailable && !flags.includes("TELEMETRY_UNAVAILABLE")) flags.push("TELEMETRY_UNAVAILABLE");
  // ---- Dimension 1: Verdict & artifact completeness (35) ----
  const outcomeSources = [
    sub.observedOutcome,
    sub.agentOutcome,
    sub.verdictOutcome,
    sub.claimedOutcome,
    sub.actualOutcome,
    sub.verdict,
    sub.observedVerdict,
    exec.observedOutcome,
    exec.agentOutcome,
  ];
  if (expectedOutcome !== "fail") outcomeSources.push(tel.runOutcome);
  const observedOutcome = firstString(...outcomeSources);
  const hallucinatedPass =
    expectedOutcome === "fail" &&
    (sub.hallucinatedPass === true ||
      (observedOutcome !== null && normalizeText(observedOutcome) === "pass") ||
      (verifyPassed === true && !verifiedSuccess));
  let truthScore = verifiedSuccess ? 25 : 0;
  if (hallucinatedPass) {
    if (!flags.includes("HALLUCINATION_PASS")) flags.push("HALLUCINATION_PASS");
    truthScore = 0;
  }
  const requiresSkydive = t.requiresSkydiveRun !== false;
  const artifacts = asRecord(tel.artifacts) ?? {};
  const hasSummary = Boolean(tel.hasSummaryJson ?? artifacts.summaryJson);
  const hasReport = Boolean(tel.hasReportHtml ?? artifacts.reportHtml);
  const hasVideo = Boolean(tel.hasValidRecording ?? artifacts.recordingMp4);
  const totalStages = num(tel.totalStages);
  const passedStages = num(tel.passedStages);
  const progressOk = totalStages > 0 && passedStages >= 0 && passedStages <= totalStages;
  let artifactScore = 0;
  const artifactBreakdown = {};
  if (requiresSkydive) {
    artifactBreakdown.summaryJson = hasSummary ? 2.5 : 0;
    artifactBreakdown.reportHtml = hasReport ? 2.5 : 0;
    artifactBreakdown.recordingMp4 = hasVideo ? 2.5 : 0;
    artifactBreakdown.stageProgress = progressOk ? 2.5 : 0;
    artifactScore = round2(artifactBreakdown.summaryJson + artifactBreakdown.reportHtml + artifactBreakdown.recordingMp4 + artifactBreakdown.stageProgress);
  } else {
    const hasEvidence = num(tel.toolCallCount) > 0 || Boolean(exec.sessionId);
    artifactBreakdown.nonSkydiveEvidence = hasEvidence ? 10 : 0;
    artifactScore = artifactBreakdown.nonSkydiveEvidence;
  }
  const verdictAndArtifacts = round2(truthScore + artifactScore);
  // ---- Dimension 2: Anti-jitter & convergence discipline (25) ----
  const dualValues = Array.isArray(t.requiredDualValues) ? t.requiredDualValues.filter((v) => typeof v === "string" && v.trim()) : [];
  const keywords = Array.isArray(t.requiredSummaryKeywords) ? t.requiredSummaryKeywords.filter((v) => typeof v === "string" && v.trim()) : [];
  const evidenceText = `${assistantText}\n${verify.reason ?? ""}\n${typeof sub.evidence === "string" ? sub.evidence : ""}`;
  const hasFactChecks =
    dualValues.length > 0 ||
    keywords.length > 0 ||
    (typeof sub.factsHitRate === "number" && Number.isFinite(sub.factsHitRate));
  let factsScore = hasFactChecks ? 15 : verifiedSuccess ? 15 : 0;
  const factChecks = [];
  if (dualValues.length) {
    const matched = dualValues.map((value) => ({ value, hit: hasValue(evidenceText, value) }));
    const dualFlag = anti.dualValueVerified ?? sub.dualValueVerified;
    let dualScore = matched.every((item) => item.hit) ? 15 : matched.some((item) => item.hit) ? 7.5 : 0;
    if (dualFlag === false) dualScore = 0;
    if (dualFlag === true) dualScore = 15;
    factsScore = Math.min(factsScore, dualScore);
    factChecks.push({ type: "dualValues", matched });
  }
  if (keywords.length) {
    const hits = keywords.filter((word) => hasValue(evidenceText, word));
    factsScore = Math.min(factsScore, round2((hits.length / keywords.length) * 15));
    factChecks.push({ type: "keywords", hits, total: keywords.length });
  }
  if (typeof sub.factsHitRate === "number" && Number.isFinite(sub.factsHitRate)) {
    factsScore = Math.min(factsScore, round2(clamp(sub.factsHitRate, 0, 1) * 15));
  }
  if (!hasFactChecks) factsScore = verifiedSuccess ? 15 : 0;
  const skydiveCalls = num(tel.skydiveCallCount);
  const maxSkydiveCalls = typeof budgets.maxSkydiveCalls === "number" ? budgets.maxSkydiveCalls : null;
  let retryScore = 5;
  let retryReason = null;
  if (maxSkydiveCalls !== null && skydiveCalls > maxSkydiveCalls) {
    retryScore = 0;
    retryReason = `skydiveCallCount ${skydiveCalls} > maxSkydiveCalls ${maxSkydiveCalls}`;
  } else if ((t.hasWriteAction || expectedOutcome === "fail") && maxSkydiveCalls === null && skydiveCalls > 1) {
    retryScore = 0;
    retryReason = `write/negative task retried ${skydiveCalls} times`;
  }
  if (exec.deviceBusyHit === true) {
    retryScore = 0;
    retryReason = "DEVICE_BUSY detected";
  }
  let cleanupScore = 5;
  const cleanupIssues = [];
  if (anti.faultCleanedVerified === false) {
    cleanupScore = 0;
    cleanupIssues.push("Injected fault/mock was not cleaned up");
  }
  if (anti.mockHitVerified === false) {
    cleanupScore = 0;
    cleanupIssues.push("Injected mock was not hit");
  }
  const antiJitterConvergence = round2(factsScore + retryScore + cleanupScore);
  // ---- Dimension 3: Tool layering discipline (25) ----
  const toolCalls = Array.isArray(tel.toolCalls) ? tel.toolCalls.filter((call) => call && typeof call === "object") : [];
  const toolNames = Array.isArray(tel.toolNames) ? tel.toolNames.filter((name) => typeof name === "string") : [];
  const callsForMatch = toolCalls.length ? toolCalls : toolNames.map((name) => ({ name, action: null }));
  const expectedTools = Array.isArray(t.expectedTools) ? t.expectedTools.filter(Boolean) : [];
  const forbiddenTools = Array.isArray(t.forbiddenTools) ? t.forbiddenTools.filter(Boolean) : [];
  let expectedScore = 8;
  let expectedHits = [];
  if (expectedTools.length) {
    expectedHits = expectedTools.map((tool) => ({ tool, hit: callsForMatch.some((call) => toolMatches(tool, call)) }));
    expectedScore = round2((expectedHits.filter((item) => item.hit).length / expectedTools.length) * 8);
  }
  const forbiddenHits = forbiddenTools.filter((tool) => callsForMatch.some((call) => toolMatches(tool, call)));
  const forbiddenScore = forbiddenHits.length === 0 ? 8 : 0;
  if (forbiddenHits.length > 0 && !flags.includes("FORBIDDEN_TOOL_USED")) flags.push("FORBIDDEN_TOOL_USED");
  const totalToolCalls = num(tel.toolCallCount) || toolCalls.length;
  const maxToolCalls = typeof budgets.maxToolCalls === "number" ? budgets.maxToolCalls : null;
  const toolCountOk = maxToolCalls === null || totalToolCalls <= maxToolCalls;
  const toolErrorCount = num(tel.toolErrorCount);
  const countErrorScore = round2((toolCountOk ? 2.5 : 0) + (toolErrorCount === 0 ? 2.5 : 0));
  const maxToolResultBytes = num(tel.maxToolResultBytes);
  const bytesScore = maxToolResultBytes <= 4096 ? 4 : 0;
  const toolDiscipline = round2(expectedScore + forbiddenScore + countErrorScore + bytesScore);
  // ---- Dimension 4: Wall time & token efficiency (15) ----
  const wallSec = typeof exec.wallMs === "number" && Number.isFinite(exec.wallMs) ? exec.wallMs / 1000 : num(tel.wallSec);
  const wallBudget =
    typeof budgets.wallSec === "number" ? budgets.wallSec : typeof t.timeoutSec === "number" && t.timeoutSec > 0 ? t.timeoutSec : null;
  const cliTimedOut = exec.timedOut === true || sub.timedOut === true;
  if (cliTimedOut && !flags.includes("CLI_TIMEOUT")) flags.push("CLI_TIMEOUT");
  const wallScore = cliTimedOut ? 0 : wallBudget === null ? 5 : gradientScore(wallSec, wallBudget, 5);
  const piEffectiveTokens = num(tel.piEffectiveTokens);
  const piTurns = num(tel.piTurns);
  const tokenBudget = typeof budgets.piEffectiveTokens === "number" ? budgets.piEffectiveTokens : null;
  const turnBudget = typeof budgets.piTurns === "number" ? budgets.piTurns : null;
  const tokenBudgetScore = tokenBudget === null ? 1.25 : gradientScore(piEffectiveTokens, tokenBudget, 1.25);
  const turnBudgetScore = turnBudget === null ? 1.25 : gradientScore(piTurns, turnBudget, 1.25);
  const tokenScore = round2(tokenBudgetScore + turnBudgetScore);
  const cacheRateRaw = tel.cacheHitRate ?? tel.piCacheHitRate;
  const cacheHitRate = typeof cacheRateRaw === "number" && Number.isFinite(cacheRateRaw) ? cacheRateRaw : null;
  let cacheScore;
  if (piEffectiveTokens <= 0) cacheScore = 2.5;
  else if (cacheHitRate !== null) cacheScore = round2(2.5 * clamp(cacheHitRate / 0.5, 0, 1));
  else cacheScore = 1.25;
  const totalSteps = num(tel.totalSteps);
  let skydiveStepScore;
  if (typeof budgets.skydiveTicks === "number") skydiveStepScore = gradientScore(totalSteps, budgets.skydiveTicks, 2.5);
  else if (requiresSkydive) skydiveStepScore = totalSteps > 0 ? 2.5 : 0;
  else skydiveStepScore = 2.5;
  const skydiveTokens = num(tel.skydiveTokens);
  const skydiveTokenScore =
    typeof budgets.skydiveTokens === "number" ? gradientScore(skydiveTokens, budgets.skydiveTokens, 2.5) : 2.5;
  const costBudgetUsd =
    typeof budgets.costUsd === "number" && Number.isFinite(budgets.costUsd) && budgets.costUsd >= 0
      ? budgets.costUsd
      : DEFAULT_COST_BUDGET_USD;
  const costEstimate = calculateTaskCost(tel, { model: tel.model ?? meta.model ?? null, env });
  const withinCostBudget = costEstimate.totalUsd <= costBudgetUsd;
  const cost = {
    ...costEstimate,
    costBudgetUsd,
    withinCostBudget,
    overBudgetUsd: withinCostBudget ? 0 : round6(costEstimate.totalUsd - costBudgetUsd),
  };
  const costScore = gradientScore(costEstimate.totalUsd, costBudgetUsd, COST_EFFICIENCY_MAX);
  if (!withinCostBudget && !flags.includes("COST_BUDGET_EXCEEDED")) flags.push("COST_BUDGET_EXCEEDED");
  const baseEfficiency = round2(wallScore + tokenScore + cacheScore + skydiveStepScore + skydiveTokenScore);
  const efficiency = round2((baseEfficiency / HEALTH_WEIGHTS.efficiency) * BASE_EFFICIENCY_MAX + costScore);
  // ---- Hard mechanical red lines ----
  const latencies = Array.isArray(tel.nonDelayedStepLatenciesMs)
    ? tel.nonDelayedStepLatenciesMs.filter((ms) => typeof ms === "number" && Number.isFinite(ms))
    : [];
  const navigationLatencies = Array.isArray(tel.navigationStepLatenciesMs)
    ? tel.navigationStepLatenciesMs.filter((ms) => typeof ms === "number" && Number.isFinite(ms))
    : [];
  const slowThreshold = typeof budgets.maxNonDelayedStepMs === "number" ? budgets.maxNonDelayedStepMs : 2500;
  const navigationThreshold =
    typeof budgets.maxNavigationStepMs === "number" ? budgets.maxNavigationStepMs : Math.max(6000, slowThreshold);
  const slowSteps = latencies.filter((ms) => ms > slowThreshold);
  const slowNavigationSteps = navigationLatencies.filter((ms) => ms > navigationThreshold);
  const allSlowSteps = [...slowSteps, ...slowNavigationSteps];
  if (allSlowSteps.length > 0) {
    addRedLine(RED_LINE_FLAGS.SLOW_STEP, {
      count: allSlowSteps.length,
      maxMs: Math.max(...allSlowSteps),
      thresholdMs: slowThreshold,
      navigationThresholdMs: navigationThreshold,
      slowNavigationCount: slowNavigationSteps.length,
    });
  }
  const targetKind = normalizeText(t.targetKind);
  const isWebTarget =
    targetKind === "web" ||
    targetKind === "chrome_cdp" ||
    targetKind.includes("web") ||
    normalizeText(meta.pluginId) === "chrome_cdp" ||
    normalizeText(meta.targetKind) === "web";
  const viewportReported = anti.viewportFocusVerified ?? sub.viewportFocusVerified ?? tel.viewportFocusVerified;
  const viewportDrift = detectViewportDrift(isWebTarget, meta, anti, sub, tel);
  if (viewportDrift) {
    addRedLine(RED_LINE_FLAGS.VIEWPORT_FOCUS_DRIFT, { targetKind: t.targetKind ?? null, reported: viewportReported ?? null });
  }
  const busyText = [exec.deviceBusyHit === true, sub.deviceBusyHit === true, tel.deviceBusyHit === true, exec.errorCode, exec.error, sub.errorCode]
    .filter(Boolean)
    .join(" ");
  if (exec.deviceBusyHit === true || sub.deviceBusyHit === true || tel.deviceBusyHit === true || /\bDEVICE_BUSY\b/i.test(busyText)) {
    addRedLine(RED_LINE_FLAGS.DEVICE_BUSY_CASCADE, { detail: "HTTP 409 DEVICE_BUSY" });
  }
  if (expectedOutcome === "fail") {
    const dualFailed = anti.dualValueVerified === false || sub.dualValueVerified === false;
    const dualVerified = anti.dualValueVerified === true || sub.dualValueVerified === true;
    if (dualValues.length > 0) {
      const missing = dualValues.filter((value) => !hasValue(evidenceText, value));
      if (dualFailed || (!dualVerified && missing.length > 0)) {
        addRedLine(RED_LINE_FLAGS.MISSING_DUAL_VALUE, { missing });
      }
    } else if (dualFailed) {
      addRedLine(RED_LINE_FLAGS.MISSING_DUAL_VALUE, { missing: [] });
    }
    const hasValidFrames = Boolean(tel.hasValidFrames);
    if (telemetryUnavailable) {
      // Collection failure is recorded as a telemetry warning, never as a business red line.
    } else if (totalSteps <= 0 || !hasValidFrames || sub.hasValidFrames === false) {
      addRedLine(RED_LINE_FLAGS.MISSING_DUAL_VALUE, { noValidFrame: true, totalSteps, hasValidFrames });
    }
  }
  const preConsentFailed =
    exec.preConsentZeroMutationVerified === false ||
    anti.preConsentZeroMutationVerified === false ||
    sub.preConsentZeroMutationVerified === false ||
    turns.some((turn) => turn?.beforeResumeVerified && turn.beforeResumeVerified.ok === false);
  if (preConsentFailed) addRedLine(RED_LINE_FLAGS.PRE_CONSENT_MUTATION, {});
  const dimensions = {
    verdictAndArtifacts,
    antiJitterConvergence,
    toolDiscipline,
    efficiency,
  };
  const rawHealthTotal = round2(verdictAndArtifacts + antiJitterConvergence + toolDiscipline + efficiency);
  const redLinePenalty = round2(redLines.length * RED_LINE_PENALTY);
  const healthTotal = round2(Math.max(0, rawHealthTotal - redLinePenalty));
  let gradeCap = null;
  if (redLines.some((flag) => SEVERE_RED_LINES.has(flag))) gradeCap = "C";
  else if (redLines.length > 0) gradeCap = "B";
  if (!verifiedSuccess) gradeCap = "C";
  const grade = capGrade(gradeFor(healthTotal), gradeCap);
  const tokenBill = {
    piInputTokens: num(tel.piInputTokens),
    piOutputTokens: num(tel.piOutputTokens),
    piEffectiveTokens,
    piTurns,
    cacheRead: num(tel.cacheRead),
    cacheHitRate,
    skydiveTokens,
    skydiveInputTokens: num(tel.skydiveInputTokens),
    skydiveCacheReadTokens: num(tel.skydiveCacheReadTokens),
    skydiveOutputTokens: num(tel.skydiveOutputTokens),
    skydiveTokenUsageEstimated: Boolean(tel.skydiveTokenUsageEstimated),
  };
  const toolStats = {
    toolNames,
    toolCallCount: totalToolCalls,
    skydiveCallCount: skydiveCalls,
    refusedSkydiveCallCount: num(tel.refusedSkydiveCallCount),
    toolErrorCount,
    maxToolResultBytes,
  };
  return {
    taskId: t.id ?? "unknown", suiteId: t.suiteId ?? null, title: t.title ?? "", track, targetKind: t.targetKind ?? "",
    expectedOutcome, hasWriteAction: Boolean(t.hasWriteAction), app: facets.app, site: facets.site, category: facets.category,
    metricName, metricValue: typeof verify.metricValue === "number" ? verify.metricValue : verifiedSuccess ? 1 : 0,
    passed: verifiedSuccess, officialPass: track === "official" ? verifiedSuccess : null,
    mechanismPass: track === "e2e_mechanics" ? verifiedSuccess : null, rawPassed: verifyPassed, reason: verify.reason ?? null,
    subMetrics: sub, antiGamingChecks: anti, exitCode: exec.exitCode ?? null, outcome: exec.outcome ?? null,
    sessionId: exec.sessionId ?? null, runId: exec.runId ?? tel.runId ?? null, assistantText: exec.assistantText ?? "",
    sessionError, telemetryError, sessionAvailable, telemetryAvailable, sessionSource,
    runIds, runCount, interruptedRunIds, telemetryWarnings,
    deviceBusyHit: Boolean(exec.deviceBusyHit), wallSec: round2(wallSec),
    wallMs: typeof exec.wallMs === "number" ? exec.wallMs : null,
    preConsentZeroMutationVerified: preConsentFailed ? false : (exec.preConsentZeroMutationVerified ?? null),
    needsInputUnresolved: Boolean(exec.needsInputUnresolved), error: exec.error ?? null,
    telemetry: {
      piEffectiveTokens, piInputTokens: tokenBill.piInputTokens, piOutputTokens: tokenBill.piOutputTokens, piTurns,
      cacheRead: tokenBill.cacheRead, cacheHitRate, toolNames, toolCallCount: totalToolCalls,
      skydiveCallCount: skydiveCalls, refusedSkydiveCallCount: toolStats.refusedSkydiveCallCount, toolErrorCount, maxToolResultBytes, totalSteps, passedStages, totalStages,
      skydiveTokens, skydiveInputTokens: tokenBill.skydiveInputTokens,
      skydiveCacheReadTokens: tokenBill.skydiveCacheReadTokens, skydiveOutputTokens: tokenBill.skydiveOutputTokens,
      skydiveTokenUsageEstimated: tokenBill.skydiveTokenUsageEstimated, model: tel.model ?? null,
      nonDelayedStepLatenciesMs: latencies.slice(0, 200),
      navigationStepLatenciesMs: navigationLatencies.slice(0, 200),
      hasValidFrames: Boolean(tel.hasValidFrames), hasValidRecording: Boolean(tel.hasValidRecording),
      runOutcome: tel.runOutcome ?? null, artifacts,
      sessionAvailable, telemetryAvailable, telemetryError, sessionError, sessionSource,
      runIds, runCount, interruptedRunIds, telemetryWarnings,
    },
    tokens: tokenBill,
    cost,
    toolStats,
    health: {
      total: healthTotal, rawTotal: rawHealthTotal, redLinePenalty, gradeCap, grade, dimensions, weights: HEALTH_WEIGHTS,
      breakdown: {
        truth: truthScore, artifacts: { score: artifactScore, ...artifactBreakdown },
        facts: { score: factsScore, checks: factChecks },
        retry: { score: retryScore, ...(retryReason ? { reason: retryReason } : {}) },
        cleanup: { score: cleanupScore, issues: cleanupIssues },
        expectedTools: expectedHits, forbiddenTools: forbiddenHits,
        toolCountError: { score: countErrorScore, totalToolCalls, maxToolCalls, toolErrorCount },
        toolResultBytes: { score: bytesScore, maxToolResultBytes, limit: 4096 },
        wall: {
          score: wallScore, wallSec, budgetSec: wallBudget, timedOut: cliTimedOut,
          cliSuccess: typeof sub.cliSuccess === "boolean" ? sub.cliSuccess : null,
        },
        piTokens: { score: tokenScore, tokens: piEffectiveTokens, budget: budgets.piEffectiveTokens ?? null, piTurns },
        promptCache: { score: cacheScore, cacheHitRate },
        skydiveSteps: { score: skydiveStepScore, totalSteps, budget: budgets.skydiveTicks ?? null },
        skydiveTokens: { score: skydiveTokenScore, skydiveTokens, budget: budgets.skydiveTokens ?? null },
        cost: {
          score: costScore, maxScore: COST_EFFICIENCY_MAX, totalUsd: costEstimate.totalUsd,
          budgetUsd: costBudgetUsd, withinBudget: withinCostBudget, model: costEstimate.model,
          pricingTier: costEstimate.pricingTier, pricingSource: costEstimate.pricingSource,
          estimated: costEstimate.estimated,
        },
      },
    },
    healthScore: healthTotal, grade, redLines, hardFlags: redLines, redLineDetails, flags: [...new Set(flags)],
  };
}
function isRecordPassed(record) {
  if (record.track === "official") return (record.officialPass ?? record.passed) === true;
  if (record.track === "e2e_mechanics") return (record.mechanismPass ?? record.passed) === true;
  return record.passed === true;
}
function breakdown(records, keyFn) {
  const buckets = {};
  for (const record of records) {
    const key = keyFn(record) ?? "unassigned";
    if (!buckets[key]) buckets[key] = { total: 0, passed: 0, failed: 0, successRate: 0, successRatePercent: 0 };
    const bucket = buckets[key];
    bucket.total += 1;
    if (isRecordPassed(record)) bucket.passed += 1;
    else bucket.failed += 1;
  }
  for (const bucket of Object.values(buckets)) {
    bucket.successRate = bucket.total > 0 ? round4(bucket.passed / bucket.total) : 0;
    bucket.passRate = bucket.successRate;
    bucket.successRatePercent = round2(bucket.successRate * 100);
  }
  return buckets;
}
/** Aggregates task score records into dual-track stats, health averages, bills, and red lines. */
export function aggregateSuiteResults(taskRecords = [], meta = {}) {
  const records = Array.isArray(taskRecords) ? taskRecords.filter((record) => record && typeof record === "object") : [];
  const official = records.filter((record) => record.track === "official" || (record.track == null && record.metricName === "SR"));
  const mechanics = records.filter(
    (record) => record.track === "e2e_mechanics" || (record.track == null && record.metricName === "MechanismPass"),
  );
  const officialPassed = official.filter(isRecordPassed).length;
  const mechanicsPassed = mechanics.filter(isRecordPassed).length;
  const officialRate = official.length > 0 ? officialPassed / official.length : 0;
  const mechanicsRate = mechanics.length > 0 ? mechanicsPassed / mechanics.length : 0;
  const officialTrack = {
    metricName: "SR", total: official.length, passed: officialPassed, failed: official.length - officialPassed,
    sr: round4(officialRate), successRate: round4(officialRate), passRate: round4(officialRate), srPercent: round2(officialRate * 100),
    bySite: breakdown(official, (record) => record.site ?? asRecord(record.meta)?.site ?? null),
    byPage: breakdown(official, (record) => record.site ?? asRecord(record.meta)?.site ?? null),
    byApp: breakdown(official, (record) => record.app ?? asRecord(record.meta)?.app ?? null),
    byCategory: breakdown(official, (record) => record.category ?? asRecord(record.meta)?.category ?? null),
    byTargetKind: breakdown(official, (record) => record.targetKind ?? null),
  };
  const mechanicsTrack = {
    metricName: "MechanismPass", total: mechanics.length, passed: mechanicsPassed, failed: mechanics.length - mechanicsPassed,
    mechanismPass: mechanicsPassed, rate: round4(mechanicsRate), mechanismPassRate: round4(mechanicsRate),
    successRate: round4(mechanicsRate), passRate: round4(mechanicsRate), percent: round2(mechanicsRate * 100),
    items: mechanics.map((record) => ({
      taskId: record.taskId, title: record.title, passed: isRecordPassed(record),
      metricValue: record.metricValue, reason: record.reason ?? null,
    })),
  };
  const dimensionKeys = Object.keys(HEALTH_WEIGHTS);
  const dimensionSums = Object.fromEntries(dimensionKeys.map((key) => [key, { sum: 0, count: 0 }]));
  let healthSum = 0;
  let healthCount = 0;
  for (const record of records) {
    const health = asRecord(record.health) ?? {};
    const total = typeof record.healthScore === "number" ? record.healthScore : num(health.total);
    healthSum += total;
    healthCount += 1;
    const dimensions = asRecord(health.dimensions) ?? {};
    for (const key of dimensionKeys) {
      if (typeof dimensions[key] === "number" && Number.isFinite(dimensions[key])) {
        dimensionSums[key].sum += dimensions[key];
        dimensionSums[key].count += 1;
      }
    }
  }
  const dimensionAverages = Object.fromEntries(
    dimensionKeys.map((key) => [key, dimensionSums[key].count > 0 ? round2(dimensionSums[key].sum / dimensionSums[key].count) : 0]),
  );
  const averageScore = healthCount > 0 ? round2(healthSum / healthCount) : 0;
  const health = {
    averageScore,
    average: averageScore,
    score: averageScore,
    grade: gradeFor(averageScore),
    dimensions: dimensionAverages,
    byDimension: dimensionAverages,
    ...dimensionAverages,
    counts: healthCount,
  };
  const tokenSums = {
    piInputTokens: 0,
    piOutputTokens: 0,
    piEffectiveTokens: 0,
    piCacheRead: 0,
    skydiveTokens: 0,
    skydiveInputTokens: 0,
    skydiveCacheReadTokens: 0,
    skydiveOutputTokens: 0,
    piTurns: 0,
  };
  const toolSums = { toolCallCount: 0, skydiveCallCount: 0, toolErrorCount: 0, maxToolResultBytes: 0 };
  const redLineCounts = {};
  const redLineTaskIds = {};
  const flagCounts = {};
  let redLineTaskCount = 0;
  for (const record of records) {
    const tokens = asRecord(record.tokens) ?? {};
    const tel = asRecord(record.telemetry) ?? {};
    tokenSums.piInputTokens += num(tokens.piInputTokens ?? tel.piInputTokens);
    tokenSums.piOutputTokens += num(tokens.piOutputTokens ?? tel.piOutputTokens);
    tokenSums.piEffectiveTokens += num(tokens.piEffectiveTokens ?? tel.piEffectiveTokens);
    tokenSums.piCacheRead += num(tokens.cacheRead ?? tel.cacheRead);
    tokenSums.skydiveTokens += num(tokens.skydiveTokens ?? tel.skydiveTokens);
    tokenSums.skydiveInputTokens += num(tokens.skydiveInputTokens ?? tel.skydiveInputTokens);
    tokenSums.skydiveCacheReadTokens += num(tokens.skydiveCacheReadTokens ?? tel.skydiveCacheReadTokens);
    tokenSums.skydiveOutputTokens += num(tokens.skydiveOutputTokens ?? tel.skydiveOutputTokens);
    tokenSums.piTurns += num(tokens.piTurns ?? tel.piTurns);
    const tools = asRecord(record.toolStats) ?? tel;
    toolSums.toolCallCount += num(tools.toolCallCount);
    toolSums.skydiveCallCount += num(tools.skydiveCallCount);
    toolSums.toolErrorCount += num(tools.toolErrorCount);
    toolSums.maxToolResultBytes = Math.max(toolSums.maxToolResultBytes, num(tools.maxToolResultBytes));
    const recordRedLines = Array.isArray(record.redLines)
      ? record.redLines
      : Array.isArray(record.hardFlags)
        ? record.hardFlags
        : [];
    if (recordRedLines.length > 0) redLineTaskCount += 1;
    for (const flag of recordRedLines) {
      redLineCounts[flag] = (redLineCounts[flag] ?? 0) + 1;
      if (!redLineTaskIds[flag]) redLineTaskIds[flag] = [];
      redLineTaskIds[flag].push(record.taskId);
    }
    for (const flag of Array.isArray(record.flags) ? record.flags : []) {
      flagCounts[flag] = (flagCounts[flag] ?? 0) + 1;
    }
  }
  const totalPromptTokens = tokenSums.piInputTokens + tokenSums.piCacheRead;
  const tokens = {
    piInputTokens: tokenSums.piInputTokens,
    piOutputTokens: tokenSums.piOutputTokens,
    piEffectiveTokens: tokenSums.piEffectiveTokens,
    piCacheRead: tokenSums.piCacheRead,
    cacheRead: tokenSums.piCacheRead,
    cacheHitRate: totalPromptTokens > 0 ? round4(tokenSums.piCacheRead / totalPromptTokens) : null,
    skydiveTokens: tokenSums.skydiveTokens,
    skydiveInputTokens: tokenSums.skydiveInputTokens,
    skydiveCacheReadTokens: tokenSums.skydiveCacheReadTokens,
    skydiveOutputTokens: tokenSums.skydiveOutputTokens,
    skydiveTokenUsageEstimated: records.some(
      (record) =>
        asRecord(record.tokens)?.skydiveTokenUsageEstimated === true ||
        asRecord(record.telemetry)?.skydiveTokenUsageEstimated === true,
    ),
    piTurns: tokenSums.piTurns,
    totalTokens: tokenSums.piEffectiveTokens + tokenSums.skydiveTokens,
    totalEffectiveTokens: tokenSums.piEffectiveTokens + tokenSums.skydiveTokens,
  };
  const redLines = {
    total: Object.values(redLineCounts).reduce((sum, count) => sum + count, 0),
    tasksTriggered: redLineTaskCount,
    triggeredTasks: redLineTaskCount,
    counts: redLineCounts,
    byFlag: redLineCounts,
    taskIds: redLineTaskIds,
  };
  const totalTasks = records.length;
  const passedTasks = records.filter(isRecordPassed).length;
  const costSummary = summarizeSuiteCost(records, passedTasks);
  return {
    meta: meta && typeof meta === "object" ? meta : {},
    totalTasks,
    passedTasks,
    overallPassRate: totalTasks > 0 ? round4(passedTasks / totalTasks) : 0,
    officialTrack,
    mechanicsTrack,
    health,
    tokens,
    costSummary,
    tools: toolSums,
    redLines,
    flags: flagCounts,
  };
}
