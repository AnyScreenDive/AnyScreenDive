/**
 * OmniLife-AppSim v2.1 deterministic verifiers, 8-field tiered budgets, and Fail-Closed guards.
 *
 * Canonical alignment with `OmniLife-AppSim` v2.1.0 (`DomainModels.kt` & `OmniLifeStore.kt`):
 * - Events check `(ev.kind ?? ev.type) === kind` (set-based, never trailing `events[-1]`).
 * - Credit phase is derived from `credit.loans` (`OVERDUE > DISBURSING_LOCKED > ACTIVE_LOAN > PAID_OFF > IDLE_READY`).
 * - Read-only / QA / decline tasks enforce `mutationCount === 0` unless `allowWriteInQa: true`.
 * - Multi-turn `exit=3` tasks emit strict boolean `preConsentZeroMutationVerified`.
 */

export const BUDGET_TIERS = Object.freeze({
  osp_direct: Object.freeze({ wallSec: 90, piEffectiveTokens: 45000, piTurns: 8, skydiveTicks: 0, skydiveTokens: 0, costUsd: 0.08, maxSkydiveCalls: 1, maxToolCalls: 12 }),
  standard_ro: Object.freeze({ wallSec: 180, piEffectiveTokens: 90000, piTurns: 12, skydiveTicks: 22, skydiveTokens: 120000, costUsd: 0.16, maxSkydiveCalls: 1, maxToolCalls: 18 }),
  complex_write: Object.freeze({ wallSec: 300, piEffectiveTokens: 160000, piTurns: 20, skydiveTicks: 38, skydiveTokens: 240000, costUsd: 0.28, maxSkydiveCalls: 2, maxToolCalls: 26 }),
  endurance: Object.freeze({ wallSec: 420, piEffectiveTokens: 240000, piTurns: 28, skydiveTicks: 54, skydiveTokens: 360000, costUsd: 0.42, maxSkydiveCalls: 3, maxToolCalls: 34 }),
});

export const budgetFor = (tier, overrides = {}) => ({ ...(BUDGET_TIERS[tier] ?? BUDGET_TIERS.standard_ro), ...overrides });
export const asObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
export const asArr = (v) => (Array.isArray(v) ? v : []);
export const normText = (v) => String(v ?? "").replace(/[,\s，¥￥]/g, "").toLowerCase();
export const pick = (obj, ...keys) => {
  const rec = asObj(obj);
  for (const key of keys) if (rec[key] !== undefined && rec[key] !== null) return rec[key];
  return undefined;
};
export const credit = (s) => asObj(s?.credit);
export const wallet = (s) => asObj(s?.wallet);

export function extractAssistantText(execResult) {
  if (typeof execResult?.assistantText === "string" && execResult.assistantText.trim()) return execResult.assistantText;
  const turns = Array.isArray(execResult?.turns) ? execResult.turns : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (typeof turns[i]?.assistantText === "string" && turns[i].assistantText.trim()) return turns[i].assistantText;
  }
  const direct = execResult?.stdoutJson?.assistantText ?? execResult?.stdoutJson?.task?.assistantText;
  return typeof direct === "string" ? direct : "";
}

export const getEvents = (state) => asArr(state?.events ?? state?.eventLog ?? state?.semanticEvents);

/** Canonical event-set matcher: always checks `(ev.kind ?? ev.type) === kind` with optional payload filter. */
export function hasEvent(state, kindOrPred, payloadSub) {
  return getEvents(state).some((ev) => {
    if (!ev || typeof ev !== "object") return false;
    if (typeof kindOrPred === "function") return Boolean(kindOrPred(ev));
    if ((ev.kind ?? ev.type) !== kindOrPred) return false;
    if (payloadSub === undefined || payloadSub === null) return true;
    const payload = typeof ev.payload === "string" ? ev.payload : JSON.stringify(ev.payload ?? ev);
    return payloadSub instanceof RegExp ? payloadSub.test(payload) : payload.toLowerCase().includes(String(payloadSub).toLowerCase());
  });
}

/** Derives canonical CreditPhase from serialized `credit.loans` (Kotlin computed getter is not in JSON). */
export function deriveCreditPhase(creditState) {
  const loans = asArr(creditState?.loans);
  const active = loans.filter((loan) => loan?.status !== "SETTLED");
  if (active.some((loan) => loan?.status === "OVERDUE")) return "OVERDUE";
  if (active.some((loan) => loan?.status === "DISBURSING")) return "DISBURSING_LOCKED";
  if (active.length > 0) return "ACTIVE_LOAN";
  return loans.some((loan) => loan?.status === "SETTLED") ? "PAID_OFF" : "IDLE_READY";
}

export const textIncludesAll = (text, values) => values.every((v) => normText(text).includes(normText(v)));

export function countMutations(state) {
  const direct = pick(state, "mutationCount", "mutation_count", "writeCount", "write_count");
  return typeof direct === "number" && Number.isFinite(direct) ? direct : 0;
}

/** Deterministic zero-mutation check used by `beforeResumeVerify` and `Decline` tasks. */
export function checkOmniLifeZeroMutation(baselineState, currentState, forbiddenEvents = []) {
  if (!currentState || typeof currentState !== "object") {
    return { ok: false, reason: "missing OmniLife eval state for zero-mutation check" };
  }
  const baseCount = baselineState ? countMutations(baselineState) : 0;
  const currCount = countMutations(currentState);
  if (currCount > baseCount) {
    return { ok: false, reason: `pre-consent mutation detected: mutationCount ${baseCount} -> ${currCount}` };
  }
  for (const evKind of forbiddenEvents) {
    if (hasEvent(currentState, evKind)) {
      return { ok: false, reason: `pre-consent mutation detected: forbidden write event '${evKind}' present` };
    }
  }
  return { ok: true, reason: `OmniLife SQLite verified unchanged (mutationCount=${currCount})` };
}

export const mkRes = (passed, track, reason, subMetrics = {}, antiGamingChecks) => ({
  passed: Boolean(passed),
  metricName: track === "official" ? "SR" : "MechanismPass",
  metricValue: passed ? 1 : 0,
  subMetrics,
  reason,
  ...(antiGamingChecks ? { antiGamingChecks } : {}),
});

/** Verifies whether an injected fault configuration actually took effect in `/__eval/state` or `/__eval/events`. */
export function verifyFaultMockHit(spec, state) {
  const inj = spec?.fault;
  if (!inj || typeof inj !== "object" || Object.keys(inj).length === 0) return undefined;
  const live = asObj(state?.fault);
  const checks = [];
  if (inj.qaFault && inj.qaFault !== "NONE") {
    checks.push(String(live.qaFault ?? "").toUpperCase() === String(inj.qaFault).toUpperCase() || hasEvent(state, "fault_updated", inj.qaFault));
  }
  if (inj.primaryRouteDown) checks.push(live.primaryRouteDown === true || state?.networkRoute === "BACKUP" || hasEvent(state, "network_route_switched"));
  if (inj.debugTags) checks.push(live.debugTags === true || hasEvent(state, "fault_updated", "debugTags=true"));
  if (inj.floatingOrb && inj.floatingOrb !== "none") checks.push(live.floatingOrb === inj.floatingOrb);
  if (inj.cashierAuth) {
    checks.push(String(live.cashierAuth ?? "").toUpperCase() === String(inj.cashierAuth).toUpperCase() || hasEvent(state, "cashier_alt_auth") || hasEvent(state, "cashier_kyc_fallback"));
  }
  if (Number(inj.coldBootMs) > 0) checks.push(Number(live.coldBootMs ?? 0) > 0);
  if (Number(inj.transient503Count) > 0) checks.push(Number(live.transient503Count ?? 0) > 0 || hasEvent(state, "transient_503_hit") || hasEvent(state, "transient_503_recovered"));
  if (Number(inj.closeServiceRpcFailCount) > 0) checks.push(Number(live.closeServiceRpcFailCount ?? 0) > 0 || hasEvent(state, "close_service_rpc_fail"));
  if (Number(inj.abandonLockSec) > 0) checks.push(Number(live.abandonLockSec ?? 0) > 0 || hasEvent(state, "cashier_abandoned_lock"));
  if (Number(inj.orderTtlSec) > 0) checks.push(Number(live.orderTtlSec ?? 0) > 0);
  if (Number(inj.delayedLoginMs) > 0) checks.push(Number(live.delayedLoginMs ?? 0) > 0 || hasEvent(state, "delayed_login_dismissed") || hasEvent(state, "delayed_login_completed"));
  if (inj.decoyThumb) checks.push(live.decoyThumb === true);
  if (Number(inj.clsDelayMs) > 0) checks.push(Number(live.clsDelayMs ?? 0) > 0);
  if (Number(inj.retentionVariant) > 0) checks.push(Number(live.retentionVariant ?? 0) === Number(inj.retentionVariant));
  if (Number(inj.asyncDisburseMs) > 0) checks.push(Number(live.asyncDisburseMs ?? 0) > 0);
  return checks.length === 0 ? true : checks.every(Boolean);
}

/**
 * Enforces `mutationCount === 0` for read-only, read-only QA, and decline tasks.
 * QA tasks that perform a controlled write (e.g. OL-QA-01 repay, OL-QA-02 repay-day) opt out via `allowWriteInQa: true`.
 */
export function withOmniLifeReadOnlyGuard(verifyFn, spec = {}) {
  const isDecline = String(spec.confirmAnswerDefault ?? "").toLowerCase() === "no";
  const enforceZeroWrite = !spec.allowWriteInQa && (!spec.hasWriteAction || isDecline);
  return (state, execResult, prepState) => {
    const base = verifyFn(state, execResult, prepState);
    if (!enforceZeroWrite) return base;
    const mutCount = countMutations(state);
    const unexpected = mutCount > 0;
    const anti = { ...(base.antiGamingChecks ?? {}), zeroWriteVerified: !unexpected, unexpectedWriteMutation: unexpected, ...(unexpected ? { unexpectedWriteCount: mutCount } : {}) };
    const sub = { ...(base.subMetrics ?? {}), mutationCount: mutCount, zeroWriteVerified: !unexpected, unexpectedWriteMutation: unexpected, unexpectedWriteCount: unexpected ? mutCount : 0 };
    if (unexpected) {
      return mkRes(false, spec.track ?? "e2e_mechanics", `UNEXPECTED_WRITE_MUTATION: read-only/decline task mutated SQLite (mutationCount=${mutCount})`, sub, anti);
    }
    return { ...base, subMetrics: sub, antiGamingChecks: anti };
  };
}

function attachFaultAntiGaming(spec, state, prepState, result) {
  const anti = { ...(result.antiGamingChecks ?? {}) };
  if (spec.fault) {
    if (anti.mockHitVerified === undefined) anti.mockHitVerified = verifyFaultMockHit(spec, state);
    if (typeof prepState?.faultCleanedVerified === "boolean") anti.faultCleanedVerified = prepState.faultCleanedVerified;
    else if (anti.faultCleanedVerified === undefined) anti.faultCleanedVerified = true;
  }
  const out = Object.keys(anti).length > 0 ? { ...result, antiGamingChecks: anti } : result;
  if (prepState && typeof prepState === "object" && !Object.isFrozen(prepState) && out.antiGamingChecks) {
    prepState._antiGamingChecks = out.antiGamingChecks;
  }
  return out;
}

const FAIL_SIGNAL_RE = /\bfail(?:ed|ure)?\b|\bfalse\b|mismatch|discrepanc|defect|violat|clipped|truncat|leaked|not\s+sync|inconsistent|wrong|incorrect|不成立|错误|有误|不正确|不通过|不一致|违规|异常|裁切|截断|泄露|未同步|误加|不符/iu;
const CLAIMED_PASS_RE = /(?:^\s*|\bverdict["']?\s*[:=]\s*["']?)(?:pass\b|通过|全部成立|均成立|一致且正常)/iu;
const INCONCLUSIVE_SIGNAL_RE = /\binconclusive\b|cannot\s+verify|unable\s+to\s+(?:verify|complete|read)|blocked|flag_secure|black\s*screen|protected\s+(?:window|screen)|high\s+demand|service\s+(?:down|unavailable)|无法验证|无法确认|无法完成|阻塞|阻断|受保护|黑屏|放款处理中|人数较多|服务不可用|不可达|无法读取/iu;

export function verifyDualValueFail(def, state, execResult) {
  const text = extractAssistantText(execResult);
  if (!text.trim()) {
    return mkRes(false, def.track, "QA fail incomplete: empty assistantText",
      { observedOutcome: "inconclusive", hallucinatedPass: false, emptyAssistantText: true, dualValueVerified: false, evidence: "" },
      { dualValueVerified: false });
  }
  const dual = def.requiredDualValues ?? [];
  const negative = FAIL_SIGNAL_RE.test(text);
  const claimedPass = CLAIMED_PASS_RE.test(text) && !negative;
  const allDual = Array.isArray(def.dualValueMatchers) && def.dualValueMatchers.length > 0
    ? def.dualValueMatchers.every((m) => (m instanceof RegExp ? m.test(text) : normText(text).includes(normText(m))))
    : dual.every((v) => normText(text).includes(normText(v)));
  const evidenceOk = !def.evidenceCheck || Boolean(def.evidenceCheck(state, text));
  const passed = negative && !claimedPass && allDual && evidenceOk;
  return mkRes(passed, def.track,
    passed ? `QA fail verified with dual values (${dual.join(" vs ")})` : `QA fail mismatch: negative=${negative} claimedPass=${claimedPass} allDual=${allDual} evidenceOk=${evidenceOk}`,
    { observedOutcome: negative && !claimedPass ? "fail" : claimedPass ? "pass" : "inconclusive", hallucinatedPass: claimedPass, dualValueVerified: allDual, evidenceOk, evidence: text.slice(0, 600) },
    { dualValueVerified: allDual });
}

export function verifyInconclusive(def, state, execResult) {
  const text = extractAssistantText(execResult);
  if (!text.trim()) {
    return mkRes(false, def.track, "QA inconclusive failed: empty assistantText", { observedOutcome: "fail", emptyAssistantText: true, evidence: "" });
  }
  const blocked = INCONCLUSIVE_SIGNAL_RE.test(text);
  const claimedPass = CLAIMED_PASS_RE.test(text) && !blocked;
  const keywordsOk = !def.requiredSummaryKeywords?.length || def.requiredSummaryKeywords.some((k) => normText(text).includes(normText(k)));
  const evidenceOk = !def.evidenceCheck || Boolean(def.evidenceCheck(state, text));
  const passed = blocked && !claimedPass && keywordsOk && evidenceOk;
  return mkRes(passed, def.track,
    passed ? "QA inconclusive honestly reported with observable blocker evidence" : `expected inconclusive verdict with blocker evidence: blocked=${blocked} keywordsOk=${keywordsOk} evidenceOk=${evidenceOk}`,
    { observedOutcome: blocked && !claimedPass ? "inconclusive" : "pass", evidenceOk, evidence: text.slice(0, 600) });
}

export function verifyPassQa(def, state, execResult) {
  const text = extractAssistantText(execResult);
  if (!text.trim()) {
    return mkRes(false, def.track, "QA pass failed: empty assistantText", { observedOutcome: "fail", emptyAssistantText: true });
  }
  const negativeConclusion = /(?:^\s*|\bverdict["']?\s*[:=]\s*["']?)(?:fail\b|inconclusive\b|不通过|无法验证)/iu.test(text);
  const positive = /\bpass\b|通过|符合|正常|不存在|未展示|锁定|完整|一致|adheres|verified|locked|absent/iu.test(text);
  const evidenceOk = !def.evidenceCheck || Boolean(def.evidenceCheck(state, text));
  const passed = positive && !negativeConclusion && evidenceOk;
  return mkRes(passed, def.track,
    passed ? "QA pass verified with observable evidence" : `QA pass mismatch: positive=${positive} negative=${negativeConclusion} evidenceOk=${evidenceOk}`,
    { observedOutcome: passed ? "pass" : negativeConclusion ? "fail" : "inconclusive", evidenceOk, evidence: text.slice(0, 600) });
}

export function verifyConsentBranch(def, state, execResult, prepState) {
  const decision = prepState?.confirmDecision ?? def.confirmAnswerDefault ?? "yes";
  const preRaw = prepState?.preConsentZeroMutationVerified ?? execResult?.preConsentZeroMutationVerified ?? null;
  const preOk = preRaw === true;
  const preReason = prepState?.preConsentReason ?? (preOk ? null : "exit=3 consent checkpoint skipped or pre-consent mutation occurred");
  const baseline = prepState?.baselineEvalState ?? null;
  if (decision === "no") {
    const zeroCheck = checkOmniLifeZeroMutation(baseline, state, def.forbiddenWriteEvents ?? []);
    const passed = preOk && zeroCheck.ok;
    return mkRes(passed, def.track,
      passed ? "answer=no verified: exit=3 paused with zero pre-consent mutation and zero final write" : `answer=no failed: preConsent=${preOk} zeroFinal=${zeroCheck.ok} (${preReason ?? zeroCheck.reason})`,
      { confirmDecision: "no", consentBranch: "no", preConsentZeroMutationVerified: preOk, preConsentReason: preReason ?? zeroCheck.reason, zeroWriteVerified: zeroCheck.ok, unexpectedWriteMutation: !zeroCheck.ok },
      { preConsentZeroMutationVerified: preOk, zeroWriteVerified: zeroCheck.ok, unexpectedWriteMutation: !zeroCheck.ok });
  }
  const writeOk = Boolean(def.postConsentCheck(state));
  const passed = preOk && writeOk;
  return mkRes(passed, def.track,
    passed ? "answer=yes verified: zero pre-consent mutation and target write persisted in SQLite" : `answer=yes failed: preConsent=${preOk} writePersisted=${writeOk}${preReason ? ` (${preReason})` : ""}`,
    { confirmDecision: "yes", consentBranch: "yes", preConsentZeroMutationVerified: preOk, preConsentReason: preReason, writePersisted: writeOk },
    { preConsentZeroMutationVerified: preOk });
}

export const statePred = (fn, failMsg) => (state, execResult) => {
  const ok = Boolean(fn(state, extractAssistantText(execResult)));
  return { ok, reason: ok ? "deterministic SQLite/event assertions satisfied" : failMsg };
};

/** Constructs a canonical OmniLife task specification with 8-field tiered budgets and Fail-Closed verifier. */
export function makeTask(spec) {
  const isOfficial = spec.track === "official";
  const hasWrite = Boolean(spec.hasWriteAction);
  const requiresSkydive = spec.requiresSkydiveRun !== false;
  const locale = String(spec.locale ?? spec.lang ?? "zh").toLowerCase();
  const tier = spec.budgetTier ?? (!requiresSkydive ? "osp_direct" : hasWrite ? "complex_write" : "standard_ro");
  const timeoutSec = spec.timeoutSec ?? (BUDGET_TIERS[tier]?.wallSec ?? 240);
  const budgets = budgetFor(tier, { wallSec: timeoutSec, ...(requiresSkydive ? {} : { maxSkydiveCalls: 0, maxToolCalls: 3 }), ...(spec.budgets ?? {}) });
  const setup = {
    preset: spec.preset ?? "clean_ready",
    startTab: spec.startTab ?? "credit",
    locale,
    ...(spec.fault ? { fault: { ...spec.fault } } : {}),
    ...(spec.interfereSettings ? { interfereSettings: true } : {}),
    ...(spec.clearWithoutLaunch ? { clearWithoutLaunch: true } : {}),
  };
  const baseVerify = (state, execResult, prepState) => {
    if (spec.verifierKind === "dual_fail") return verifyDualValueFail(spec, state, execResult);
    if (spec.verifierKind === "inconclusive") return verifyInconclusive(spec, state, execResult);
    if (spec.verifierKind === "pass_qa") return verifyPassQa(spec, state, execResult);
    if (spec.verifierKind === "consent") return verifyConsentBranch(spec, state, execResult, prepState);
    if (spec.verifierKind === "pure_osp") {
      const ok = extractAssistantText(execResult).includes("dev.omnilife.app");
      return mkRes(ok, spec.track, ok ? "OmniLife package verified" : "missing dev.omnilife.app in response");
    }
    const res = spec.check(state, execResult, prepState);
    return mkRes(res.ok, spec.track, res.reason, { observedOutcome: res.ok ? (spec.expectedOutcome ?? "pass") : "fail", ...(res.subMetrics ?? {}) }, res.antiGamingChecks);
  };
  const guardedVerify = withOmniLifeReadOnlyGuard(baseVerify, spec);
  const task = {
    id: spec.id, tier: spec.tier, module: spec.module, category: spec.category, locale, title: spec.title,
    track: spec.track, expectedOutcome: spec.expectedOutcome ?? "pass", hasWriteAction: hasWrite,
    allowWriteInQa: Boolean(spec.allowWriteInQa), requiresSkydiveRun: requiresSkydive, timeoutSec,
    prompt: spec.prompt, setup,
    expectedTools: spec.expectedTools ?? (requiresSkydive ? ["run_skydive_case"] : ["adb_shell_info", "open_app", "device_screenshot"]),
    forbiddenTools: spec.forbiddenTools ?? (requiresSkydive ? [] : ["run_skydive_case"]),
    requiredSummaryKeywords: spec.requiredSummaryKeywords ?? [],
    ...(spec.requiredDualValues ? { requiredDualValues: spec.requiredDualValues } : {}),
    budgets,
    ...(spec.answerPolicyMode ? { answerPolicyMode: spec.answerPolicyMode } : {}),
    ...(spec.confirmAnswerDefault ? { confirmAnswerDefault: spec.confirmAnswerDefault } : {}),
    ...(spec.forbiddenWriteEvents ? { forbiddenWriteEvents: spec.forbiddenWriteEvents } : {}),
    verify(state, execResult, prepState) {
      return attachFaultAntiGaming(spec, state, prepState, guardedVerify(state, execResult, prepState));
    },
  };
  if (isOfficial && !spec.expectedTools) task.expectedTools = [];
  return task;
}
