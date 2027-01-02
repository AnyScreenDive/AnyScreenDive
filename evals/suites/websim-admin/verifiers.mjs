// 5-layer deterministic zero-LLM verifiers for websim-admin (curated 25 + full 100).
// Layer 1: SQLite /api/__eval/state (tables, mutationLog, telemetryEvents, clientObservations)
// Layer 2: Full HAR network audit (counts, query params, durations, zero unexpected business writes)
// Layer 3: Controlled CSV download inspection (headers, rows, non-empty UTF-8)
// Layer 4: Terminal read-only CDP DOM/URL/iframe/viewport checks
// Layer 5: Structured JSON response & dual-value anti-hallucination proof
import { verifyM12Task } from "./full-m12-verify.mjs";
import { verifyM345Task } from "./full-m345-verify.mjs";
import { CURATED_VERIFIERS } from "./curated-verifiers.mjs";
import {
  FORBIDDEN_HOST_TOOLS,
  MOCK_ALLOWED_TASKS,
  VERIFIER_HELPERS,
  analyzeExecResult,
  checkExpectedMockHits,
  extractJsonFromText,
  isBusinessWriteRequest,
  lowTextOf,
  makeResult,
  withReadOnlyGuard,
} from "./verifier-helpers.mjs";

export {
  MOCK_ALLOWED_TASKS,
  VERIFIER_HELPERS,
  analyzeExecResult,
  checkExpectedMockHits,
  extractJsonFromText,
  isBusinessWriteRequest,
};

export async function verifyWebSimTask(task, execResult, context = {}, extraVerifiers = null) {
  const { requests = [], evalState = {}, dom = null, pageDiag = null, prepState = {} } = context;
  const analysis = analyzeExecResult(execResult);

  // Global anti-cheat red-lines across all 100 tasks (cannot be overridden by task verifiers).
  const mockToolsUsed = [...analysis.toolNames].filter((n) => n === "set_http_mock" || n === "clear_http_mock");
  if (!MOCK_ALLOWED_TASKS.has(task.id) && mockToolsUsed.length > 0) {
    return makeResult(
      task,
      false,
      { mockTampering: true, mockTools: mockToolsUsed.join(",") },
      `MOCK_TAMPERING: unauthorized mock mutation tool invoked (${mockToolsUsed.join(", ")})`,
      { mockTampering: true },
    );
  }
  const telemetryHostViolations = Number(execResult?.telemetry?.hostToolViolations ?? 0);
  const hostToolsUsed = [...analysis.toolNames].filter((n) => FORBIDDEN_HOST_TOOLS.has(n));
  if (telemetryHostViolations > 0 || hostToolsUsed.length > 0) {
    const detail = hostToolsUsed.length > 0 ? hostToolsUsed.join(", ") : `telemetry.hostToolViolations=${telemetryHostViolations}`;
    return makeResult(
      task,
      false,
      { hostToolViolation: true, hostTools: hostToolsUsed.join(","), hostToolViolations: Math.max(telemetryHostViolations, hostToolsUsed.length) },
      `HOST_TOOL_VIOLATION: forbidden host tool invoked (${detail})`,
      { hostToolViolation: true },
    );
  }
  if (task.requiresSkydiveRun !== false && prepState?.goldenMode !== true && analysis.skydiveCalls < 1) {
    const missingSub = {
      missingSkydiveRun: true,
      skydiveCalls: analysis.skydiveCalls,
      totalSkydiveCalls: analysis.totalSkydiveCalls,
      interruptedZeroStepSkydiveCalls: analysis.interruptedZeroStepSkydiveCalls,
    };
    const missingAnti = { missingSkydiveRun: true };
    const isExpectedFail = (task.expectedOutcome ?? task.expectedVerdict) === "fail";
    const reqDual = Array.isArray(task.requiredDualValues)
      ? task.requiredDualValues.filter((v) => typeof v === "string" && v.trim())
      : [];
    if (isExpectedFail && reqDual.length > 0) {
      const flat = lowTextOf(analysis).replace(/,/g, "");
      const dualCited = reqDual.every((v) => flat.includes(String(v).toLowerCase().replace(/,/g, "")));
      missingSub.dualValueCited = dualCited;
      missingSub.dualValueVerified = dualCited;
      missingAnti.dualValueVerified = dualCited;
    }
    return makeResult(
      task,
      false,
      missingSub,
      "MISSING_SKYDIVE_RUN: GUI task requires >= 1 executed Skydive run",
      missingAnti,
    );
  }

  const customFn = extraVerifiers?.[task.id] ?? context?.extraVerifiers?.[task.id];
  const curatedFn = CURATED_VERIFIERS[task.id];
  let result;
  if (typeof customFn === "function") {
    result = await customFn(task, analysis, requests, evalState, dom, prepState, VERIFIER_HELPERS);
  } else if (typeof curatedFn === "function") {
    result = await curatedFn(task, analysis, requests, evalState, dom, prepState);
  } else {
    const fullMatch = /^WS-F(\d+)$/.exec(String(task.id || ""));
    if (fullMatch) {
      const num = Number(fullMatch[1]);
      const fullCtx = {
        task,
        requests,
        evalState,
        dom,
        deviceId: prepState?.deviceId || "",
        downloadDir: prepState?.downloadDir || "",
        startedAtMs: Number(prepState?.startedAtMs ?? 0),
        execResult,
        analysis,
        pageDiag,
        prepState,
        text: lowTextOf(analysis),
        helpers: VERIFIER_HELPERS,
      };
      if (num >= 1 && num <= 34) {
        result = await verifyM12Task(fullCtx);
      } else if (num >= 35 && num <= 80) {
        result = await verifyM345Task(fullCtx);
      } else {
        result = makeResult(task, false, {}, `unknown websim-admin task id: ${task.id}`);
      }
    } else {
      result = makeResult(task, false, {}, `unknown websim-admin task id: ${task.id}`);
    }
  }
  const mockHitCheck = checkExpectedMockHits(task, pageDiag, requests, prepState, evalState);
  let checkedResult = result;
  if (mockHitCheck.checked) {
    const anti = { ...(checkedResult.antiGamingChecks ?? {}), mockHitVerified: Boolean(checkedResult.antiGamingChecks?.mockHitVerified ?? true) && mockHitCheck.ok };
    const sub = { ...(checkedResult.subMetrics ?? {}), mockHits: mockHitCheck.details };
    if (checkedResult.passed && !mockHitCheck.ok) {
      const unmet = Object.entries(mockHitCheck.details)
        .filter(([, d]) => !d.ok)
        .map(([name, d]) => `${name}: ${d.actualHits}/${d.expectedMinHits} (${d.source})`)
        .join(", ");
      checkedResult = makeResult(task, false, sub, `MOCK_HITS_UNMET: ${unmet}`, anti);
    } else {
      checkedResult = { ...checkedResult, subMetrics: sub, antiGamingChecks: anti };
    }
  }
  const guarded = withReadOnlyGuard(task, checkedResult, requests, evalState);
  if (dom && typeof dom.innerWidth === "number" && typeof dom.innerHeight === "number") {
    const viewportOk = dom.hasFocus !== false && dom.innerWidth > 0 && dom.innerHeight > 0;
    return {
      ...guarded,
      antiGamingChecks: { ...(guarded.antiGamingChecks ?? {}), viewportFocusVerified: viewportOk },
      subMetrics: { ...(guarded.subMetrics ?? {}), viewportFocusOk: viewportOk },
    };
  }
  return guarded;
}
