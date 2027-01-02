/**
 * Telemetry extraction for evaluation runs: parses `sessions show --json` Pi data and
 * aggregates Skydive run artifacts across every unique runId produced in one task session.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import {
  asRecord,
  collectRunCandidates,
  extractViewportFocusFromText,
  inspectSingleRun,
  isBudgetRefusedSkydiveCall,
  parseJsonl,
  parseUsage,
  resolveSessionJsonlPath,
  toNum,
} from "./run-telemetry.mjs";
import { sanitizeModelName } from "./pricing.mjs";

function extractRawContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    const part = asRecord(item);
    if (part && typeof part.text === "string" && part.text) parts.push(part.text);
  }
  return parts.join("\n");
}

function buildSessionFromRawJsonl(entries, { sessionId, jsonlPath }) {
  let model = null;
  for (const entry of entries) {
    if (model) break;
    if (entry?.type === "model_change") {
      model = sanitizeModelName(entry.modelId ?? entry.model);
    } else if (entry?.type === "message") {
      const msg = asRecord(entry.message);
      model = sanitizeModelName(msg?.model);
    }
  }
  const toolResults = new Map();
  for (const entry of entries) {
    if (entry?.type !== "message") continue;
    const msg = asRecord(entry.message);
    if (!msg || msg.role !== "toolResult") continue;
    const id = typeof msg.toolCallId === "string" ? msg.toolCallId : null;
    if (id) toolResults.set(id, msg);
  }
  const messages = [];
  for (const entry of entries) {
    if (entry?.type !== "message") continue;
    const msg = asRecord(entry.message);
    if (!msg || msg.role !== "assistant") continue;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const toolCalls = [];
    for (const item of content) {
      const part = asRecord(item);
      if (!part || part.type !== "toolCall") continue;
      const id = typeof part.id === "string" ? part.id : null;
      const result = id ? toolResults.get(id) : null;
      const details = asRecord(result?.details) ?? {};
      const runCard = asRecord(details.runCard) ?? null;
      const resultText = extractRawContentText(result?.content);
      const outputPreview = resultText || (Object.keys(details).length ? JSON.stringify(details) : "");
      toolCalls.push({
        id,
        toolName: String(part.name ?? "tool"),
        argsJson: part.arguments !== undefined ? JSON.stringify(part.arguments) : null,
        status: result?.isError ? "error" : result ? "done" : "unknown",
        elapsedMs: toNum(result?.durationMs) ?? 0,
        outputPreview,
        error: result?.isError ? resultText || "tool error" : null,
        ...(typeof details.errorCode === "string" ? { errorCode: details.errorCode } : {}),
        ...(runCard ? { runCard } : {}),
        ...(typeof details.runId === "string" ? { runId: details.runId } : {}),
        ...(typeof details.runDirectoryPath === "string" ? { runDirectoryPath: details.runDirectoryPath } : {}),
      });
    }
    messages.push({ role: "assistant", tokenUsage: asRecord(msg.usage) ?? null, toolCalls });
  }
  if (messages.length === 0) return null;
  return { sessionId: sessionId ?? null, jsonlPath: jsonlPath ?? null, model, messages, rawJsonlFallback: true };
}

async function readUiSessionFallback(dataDir, sessionId) {
  if (!dataDir || !sessionId) return null;
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(dataDir, "pi-sessions", `${sessionId}.ui.json`), "utf8"));
    return asRecord(asRecord(parsed)?.session) ?? asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

function sessionActivityScore(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  let toolCalls = 0;
  let tokens = 0;
  for (const msg of messages) {
    const rec = asRecord(msg);
    if (!rec) continue;
    if (Array.isArray(rec.toolCalls)) toolCalls += rec.toolCalls.length;
    const usageObj = asRecord(rec.tokenUsage) ?? asRecord(rec.usage);
    if (usageObj) {
      const usage = parseUsage(usageObj);
      tokens += usage.input + usage.output + usage.cached;
    }
  }
  return { toolCalls, tokens, messages: messages.length };
}

function isRicherSession(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const next = sessionActivityScore(candidate);
  const prev = sessionActivityScore(current);
  if (next.toolCalls !== prev.toolCalls) return next.toolCalls > prev.toolCalls;
  if (next.tokens !== prev.tokens) return next.tokens > prev.tokens;
  return next.messages > prev.messages;
}

/** Collects Pi token/tool metrics and Skydive artifact telemetry for one task run. */
export async function collectTelemetry({ sessionJson, dataDir, runId, execResult, sessionError, sessionId, sessionSource } = {}) {
  let sessionInput = sessionJson ?? execResult?.sessionJson ?? null;
  if (typeof sessionInput === "string") {
    try {
      sessionInput = JSON.parse(sessionInput);
    } catch {
      sessionInput = null;
    }
  }
  let session = asRecord(asRecord(sessionInput)?.session) ?? asRecord(sessionInput) ?? null;
  const resolvedSessionId = session?.sessionId ?? sessionId ?? execResult?.sessionId ?? null;
  const providedSessionError =
    typeof sessionError === "string" && sessionError.trim()
      ? sessionError.trim()
      : typeof execResult?.sessionError === "string" && execResult.sessionError.trim()
        ? execResult.sessionError.trim()
        : null;
  let effectiveSource =
    (typeof sessionSource === "string" && sessionSource.trim() ? sessionSource.trim() : null) ??
    (typeof execResult?.sessionSource === "string" && execResult.sessionSource.trim() ? execResult.sessionSource.trim() : null) ??
    (session ? "session-json" : null);
  const isTimedOut =
    execResult?.timedOut === true ||
    ["timeout", "timed_out", "timedout"].includes(String(execResult?.outcome ?? execResult?.status ?? "").toLowerCase()) ||
    /timed out waiting|task timed out|cli timed out|timeout after/i.test(String(execResult?.error ?? ""));
  const initialActivity = session ? sessionActivityScore(session) : { toolCalls: 0, tokens: 0, messages: 0 };
  const shouldRecoverFromDisk =
    Boolean(dataDir && resolvedSessionId) &&
    (!session || isTimedOut || (initialActivity.toolCalls === 0 && initialActivity.tokens === 0));
  if (shouldRecoverFromDisk) {
    const uiSession = await readUiSessionFallback(dataDir, resolvedSessionId);
    if (isRicherSession(uiSession, session)) {
      session = uiSession;
      effectiveSource = "ui-json-fallback";
    }
    const jsonlPath = await resolveSessionJsonlPath({ session: null, execResult, dataDir, sessionId: resolvedSessionId });
    if (jsonlPath) {
      try {
        const entries = parseJsonl(await fsp.readFile(jsonlPath, "utf8"));
        const rawSession = buildSessionFromRawJsonl(entries, { sessionId: resolvedSessionId, jsonlPath });
        if (isRicherSession(rawSession, session)) {
          session = rawSession;
          effectiveSource = "raw-jsonl-fallback";
        }
      } catch {
        // Raw JSONL fallback is best-effort.
      }
    }
  }
  const messages = Array.isArray(session?.messages) ? session.messages.filter((msg) => msg && typeof msg === "object") : [];
  const sessionModelCandidates = [
    session?.modelId,
    session?.model,
    session?.providerModel,
    ...messages.flatMap((msg) => [msg.model, asRecord(msg.tokenUsage)?.model]),
  ];
  let sessionModel = null;
  for (const candidate of sessionModelCandidates) {
    const clean = sanitizeModelName(candidate);
    if (clean) {
      sessionModel = clean;
      break;
    }
  }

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
      const error = typeof tc.error === "string" ? tc.error : null;
      const refused = isBudgetRefusedSkydiveCall(tc, { outputPreview: output, error });
      toolCalls.push({
        name,
        action,
        status,
        elapsedMs: toNum(tc.elapsedMs) ?? 0,
        outputBytes: Buffer.byteLength(output, "utf8"),
        error,
        ...(refused ? { errorCode: "INSUFFICIENT_TASK_BUDGET", refused: true } : {}),
      });
    }
  }

  const toolNames = [...new Set(toolCalls.map((call) => call.name))];
  const refusedSkydiveCallCount = toolCalls.filter((call) => call.name === "run_skydive_case" && call.refused === true).length;
  const skydiveCallCount = toolCalls.filter((call) => call.name === "run_skydive_case" && call.refused !== true).length;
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
    dataDir,
    sessionId: resolvedSessionId,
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
  const explicitRunId = typeof runId === "string" && runId.trim() ? runId.trim() : null;
  const nonInterruptedResults = runResults.filter((result) => !result.interrupted);
  const preferredRunId = explicitRunId ?? effectiveRunId;
  const primary =
    (preferredRunId
      ? runResults.find((result) => result.runId === preferredRunId && (explicitRunId || !result.interrupted))
      : null) ??
    (nonInterruptedResults.length ? nonInterruptedResults[nonInterruptedResults.length - 1] : null) ??
    (preferredRunId ? runResults.find((result) => result.runId === preferredRunId) : null) ??
    (runResults.length ? runResults[runResults.length - 1] : null);

  const totalSteps = runResults.reduce((sum, result) => sum + result.totalSteps, 0);
  const passedStages = runResults.reduce((sum, result) => sum + result.passedStages, 0);
  const totalStages = runResults.reduce((sum, result) => sum + result.totalStages, 0);
  const skydiveTokens = runResults.reduce((sum, result) => sum + result.skydiveTokens, 0);
  const skydiveInputTokens = runResults.reduce((sum, result) => sum + (result.skydiveInputTokens ?? 0), 0);
  const skydiveCacheReadTokens = runResults.reduce((sum, result) => sum + (result.skydiveCacheReadTokens ?? 0), 0);
  const skydiveOutputTokens = runResults.reduce((sum, result) => sum + (result.skydiveOutputTokens ?? 0), 0);
  const skydiveTokenUsageEstimated = runResults.some((result) => result.skydiveTokenUsageEstimated === true);
  const skydiveModel = primary?.model ?? runResults.find((result) => result.model)?.model ?? null;
  const model = sessionModel ?? skydiveModel;
  const tickDurationsMs = runResults.flatMap((result) => result.tickDurationsMs);
  const nonDelayedStepLatenciesMs = runResults.flatMap((result) => result.nonDelayedStepLatenciesMs);
  const navigationStepLatenciesMs = runResults.flatMap((result) => result.navigationStepLatenciesMs ?? []);
  const validFrameCount = runResults.reduce((sum, result) => sum + result.validFrameCount, 0);
  const recordingBytes = runResults.reduce((sum, result) => sum + result.recordingBytes, 0);
  const eventsCount = runResults.reduce((sum, result) => sum + result.events.length, 0);
  const allRunsHave = (key) => runResults.length > 0 && runResults.every((result) => result[key]);
  const hasSummaryJson = allRunsHave("hasSummaryJson");
  const hasReportHtml = allRunsHave("hasReportHtml");
  const hasEventsJsonl = allRunsHave("hasEventsJsonl");
  const hasValidRecording = allRunsHave("hasValidRecording");
  const hasAnyValidFrames = runResults.some((result) => result.hasValidFrames);
  const allNonInterruptedHaveValidFrames =
    nonInterruptedResults.length > 0 && nonInterruptedResults.every((result) => result.hasValidFrames);
  const hasValidFrames = hasAnyValidFrames || allNonInterruptedHaveValidFrames;
  const interruptedRunIds = runResults.filter((result) => result.interrupted).map((result) => result.runId);
  const summary = primary?.summary ?? null;
  const runDir = primary?.runDir ?? null;
  const viewportFocus =
    latestViewportFocus ??
    (summary?.viewport || typeof summary?.hasFocus === "boolean"
      ? extractViewportFocusFromText(JSON.stringify({ viewport: summary.viewport, hasFocus: summary.hasFocus }))
      : null);
  const telemetryAvailable = Boolean(session) || runResults.length > 0;
  const telemetryError =
    providedSessionError ??
    (session ? null : runResults.length > 0 ? "session JSON unavailable; only Skydive run telemetry recovered" : "session JSON unavailable");

  return {
    runId: primary?.runId ?? effectiveRunId,
    runIds: runCandidates.map((candidate) => candidate.runId),
    runCount: runCandidates.length,
    runDir,
    runs: runResults.map((result) => ({
      runId: result.runId,
      runDir: result.runDir,
      model: result.model ?? null,
      totalSteps: result.totalSteps,
      passedStages: result.passedStages,
      totalStages: result.totalStages,
      skydiveTokens: result.skydiveTokens,
      skydiveInputTokens: result.skydiveInputTokens ?? 0,
      skydiveCacheReadTokens: result.skydiveCacheReadTokens ?? 0,
      skydiveOutputTokens: result.skydiveOutputTokens ?? 0,
      skydiveTokenUsageEstimated: Boolean(result.skydiveTokenUsageEstimated),
      hasValidFrames: result.hasValidFrames,
      validFrameCount: result.validFrameCount,
      interrupted: Boolean(result.interrupted),
      hasValidRecording: result.hasValidRecording,
      hasSummaryJson: result.hasSummaryJson,
      hasReportHtml: result.hasReportHtml,
      hasEventsJsonl: result.hasEventsJsonl,
      runOutcome: typeof result.summary?.outcome === "string" ? result.summary.outcome : null,
    })),
    sessionId: session?.sessionId ?? resolvedSessionId,
    sessionAvailable: Boolean(session),
    sessionSource: effectiveSource,
    model,
    piModel: sessionModel,
    skydiveModel,
    telemetryAvailable,
    telemetryError,
    sessionError: providedSessionError,
    interruptedRunIds,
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
    refusedSkydiveCallCount,
    toolErrorCount,
    maxToolResultBytes,
    totalSteps,
    passedStages,
    totalStages,
    skydiveTokens,
    skydiveInputTokens,
    skydiveCacheReadTokens,
    skydiveOutputTokens,
    skydiveTokenUsageEstimated,
    tickDurationsMs,
    nonDelayedStepLatenciesMs,
    navigationStepLatenciesMs,
    slowStepCount: nonDelayedStepLatenciesMs.filter((ms) => ms > 2500).length,
    hasValidFrames,
    hasAnyValidFrames,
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
