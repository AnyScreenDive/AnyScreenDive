/**
 * Telemetry extraction for evaluation runs: parses `sessions show --json` Pi data and
 * aggregates Skydive run artifacts across every unique runId produced in one task session.
 */
import { asRecord, collectRunCandidates, extractViewportFocusFromText, inspectSingleRun, parseUsage, toNum } from "./run-telemetry.mjs";

/** Collects Pi token/tool metrics and Skydive artifact telemetry for one task run. */
export async function collectTelemetry({ sessionJson, dataDir, runId, execResult } = {}) {
  let sessionInput = sessionJson ?? execResult?.sessionJson ?? null;
  if (typeof sessionInput === "string") {
    try {
      sessionInput = JSON.parse(sessionInput);
    } catch {
      sessionInput = null;
    }
  }
  const session = asRecord(asRecord(sessionInput)?.session) ?? asRecord(sessionInput) ?? null;
  const messages = Array.isArray(session?.messages) ? session.messages.filter((msg) => msg && typeof msg === "object") : [];

  let piInputTokens = 0;
  let piOutputTokens = 0;
  let cacheRead = 0;
  let piTurns = 0;
  const toolCalls = [];
  const seenToolIds = new Set();
  let latestViewportFocus = null;

  for (const msg of messages) {
    if (msg.role === "assistant" || msg.role === "assistantTurn") piTurns += 1;
    const usageObj = asRecord(msg.tokenUsage) ?? asRecord(msg.usage);
    if (usageObj) {
      const usage = parseUsage(usageObj);
      piInputTokens += usage.input;
      piOutputTokens += usage.output;
      cacheRead += usage.cached;
    }
    if (!Array.isArray(msg.toolCalls)) continue;
    for (const toolCall of msg.toolCalls) {
      const tc = asRecord(toolCall);
      if (!tc) continue;
      const id = typeof tc.id === "string" && tc.id ? tc.id : null;
      if (id && seenToolIds.has(id)) continue;
      if (id) seenToolIds.add(id);
      const name = String(tc.toolName ?? tc.name ?? "tool");
      let action = null;
      if (typeof tc.argsJson === "string" && tc.argsJson.trim()) {
        try {
          const parsedArgs = asRecord(JSON.parse(tc.argsJson));
          if (parsedArgs && typeof parsedArgs.action === "string") action = parsedArgs.action;
        } catch {
          // Ignore malformed args JSON.
        }
      }
      const output = typeof tc.outputPreview === "string" ? tc.outputPreview : "";
      if (output && (output.includes("viewport") || output.includes("hasFocus"))) {
        const focus = extractViewportFocusFromText(output);
        if (focus) latestViewportFocus = focus;
      }
      const status = String(tc.status ?? (tc.error ? "error" : "done"));
      toolCalls.push({
        name,
        action,
        status,
        elapsedMs: toNum(tc.elapsedMs) ?? 0,
        outputBytes: Buffer.byteLength(output, "utf8"),
        error: typeof tc.error === "string" ? tc.error : null,
      });
    }
  }

  const toolNames = [...new Set(toolCalls.map((call) => call.name))];
  const skydiveCallCount = toolCalls.filter((call) => call.name === "run_skydive_case").length;
  const toolErrorCount = toolCalls.filter((call) => {
    const status = call.status.toLowerCase();
    return Boolean(call.error) || status === "error" || status === "failed" || status === "failure";
  }).length;
  const maxToolResultBytes = toolCalls.reduce((max, call) => Math.max(max, call.outputBytes), 0);
  const piEffectiveTokens = piInputTokens + piOutputTokens;
  let cacheHitRate = piInputTokens + cacheRead > 0 ? cacheRead / (piInputTokens + cacheRead) : null;
  if (cacheHitRate === null && typeof session?.contextWindowState?.cacheHitRate === "number") {
    const fallbackRate = session.contextWindowState.cacheHitRate;
    if (Number.isFinite(fallbackRate)) cacheHitRate = fallbackRate;
  }

  const { runCandidates, effectiveRunId } = await collectRunCandidates({
    explicitRunId: runId,
    execResult,
    sessionMessages: messages,
    session,
  });
  const runResults = [];
  for (const candidate of runCandidates) {
    runResults.push(
      await inspectSingleRun({
        dataDir,
        runId: candidate.runId,
        runDirHints: candidate.runDirHints,
        execResult,
        sessionMessages: messages,
      }),
    );
  }
  const primary =
    runResults.find((result) => result.runId === effectiveRunId) ??
    (runResults.length ? runResults[runResults.length - 1] : null);

  const totalSteps = runResults.reduce((sum, result) => sum + result.totalSteps, 0);
  const passedStages = runResults.reduce((sum, result) => sum + result.passedStages, 0);
  const totalStages = runResults.reduce((sum, result) => sum + result.totalStages, 0);
  const skydiveTokens = runResults.reduce((sum, result) => sum + result.skydiveTokens, 0);
  const tickDurationsMs = runResults.flatMap((result) => result.tickDurationsMs);
  const nonDelayedStepLatenciesMs = runResults.flatMap((result) => result.nonDelayedStepLatenciesMs);
  const validFrameCount = runResults.reduce((sum, result) => sum + result.validFrameCount, 0);
  const recordingBytes = runResults.reduce((sum, result) => sum + result.recordingBytes, 0);
  const eventsCount = runResults.reduce((sum, result) => sum + result.events.length, 0);
  const allRunsHave = (key) => runResults.length > 0 && runResults.every((result) => result[key]);
  const hasSummaryJson = allRunsHave("hasSummaryJson");
  const hasReportHtml = allRunsHave("hasReportHtml");
  const hasEventsJsonl = allRunsHave("hasEventsJsonl");
  const hasValidRecording = allRunsHave("hasValidRecording");
  const hasValidFrames = allRunsHave("hasValidFrames");
  const summary = primary?.summary ?? null;
  const runDir = primary?.runDir ?? null;
  const viewportFocus =
    latestViewportFocus ??
    (summary?.viewport || typeof summary?.hasFocus === "boolean"
      ? extractViewportFocusFromText(JSON.stringify({ viewport: summary.viewport, hasFocus: summary.hasFocus }))
      : null);

  return {
    runId: effectiveRunId,
    runIds: runCandidates.map((candidate) => candidate.runId),
    runCount: runCandidates.length,
    runDir,
    runs: runResults.map((result) => ({
      runId: result.runId,
      runDir: result.runDir,
      totalSteps: result.totalSteps,
      passedStages: result.passedStages,
      totalStages: result.totalStages,
      skydiveTokens: result.skydiveTokens,
      hasValidFrames: result.hasValidFrames,
      hasValidRecording: result.hasValidRecording,
      hasSummaryJson: result.hasSummaryJson,
      hasReportHtml: result.hasReportHtml,
      hasEventsJsonl: result.hasEventsJsonl,
      runOutcome: typeof result.summary?.outcome === "string" ? result.summary.outcome : null,
    })),
    sessionId: session?.sessionId ?? execResult?.sessionId ?? null,
    sessionAvailable: Boolean(session),
    piInputTokens,
    piOutputTokens,
    piEffectiveTokens,
    piTurns,
    cacheRead,
    cacheHitRate,
    piCacheHitRate: cacheHitRate,
    toolNames,
    toolCalls,
    toolCallCount: toolCalls.length,
    skydiveCallCount,
    toolErrorCount,
    maxToolResultBytes,
    totalSteps,
    passedStages,
    totalStages,
    skydiveTokens,
    tickDurationsMs,
    nonDelayedStepLatenciesMs,
    slowStepCount: nonDelayedStepLatenciesMs.filter((ms) => ms > 2500).length,
    hasValidFrames,
    validFrameCount,
    hasValidRecording,
    recordingBytes,
    hasSummaryJson,
    hasReportHtml,
    hasEventsJsonl,
    artifacts: {
      summaryJson: hasSummaryJson,
      reportHtml: hasReportHtml,
      eventsJsonl: hasEventsJsonl,
      recordingMp4: hasValidRecording,
      validFrames: hasValidFrames,
    },
    ...(viewportFocus
      ? {
          viewport: viewportFocus,
          viewportFocus,
          viewportFocusVerified: viewportFocus.hasFocus !== false,
        }
      : {}),
    runOutcome: typeof summary?.outcome === "string" ? summary.outcome : null,
    summaryOk: typeof summary?.ok === "boolean" ? summary.ok : null,
    summaryPassed: typeof summary?.passed === "boolean" ? summary.passed : null,
    eventsCount,
  };
}
