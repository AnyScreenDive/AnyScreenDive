/**
 * Telemetry extraction for evaluation runs: parses `sessions show --json` Pi data and
 * Skydive run artifacts (`summary.json`, `events.jsonl`, `report.html`, `recording.mp4`).
 */
import fsp from "node:fs/promises";
import path from "node:path";

const NON_DEVICE_VERBS = new Set(["wait", "wait_for", "sleep", "delay", "reflect", "say", "noop", "escalate", "done"]);

function toNum(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toNonNegInt(value) {
  const n = toNum(value);
  return n === null ? 0 : Math.max(0, Math.round(n));
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function parseJsonl(raw) {
  const out = [];
  for (const line of String(raw ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {
      // Tolerate partial/truncated trailing lines after crashes.
    }
  }
  return out;
}

function parseUsage(raw) {
  const obj = asRecord(raw);
  if (!obj) return { input: 0, output: 0, cached: 0, total: 0 };
  const input = toNum(obj.input ?? obj.inputTokens ?? obj.input_tokens ?? obj.prompt_tokens) ?? 0;
  const output = toNum(obj.output ?? obj.outputTokens ?? obj.output_tokens ?? obj.completion_tokens) ?? 0;
  const cached =
    toNum(obj.cached ?? obj.cacheRead ?? obj.cache_read ?? obj.cache_read_input_tokens ?? obj.cached_tokens) ?? 0;
  const total = toNum(obj.total ?? obj.totalTokens ?? obj.total_tokens) ?? 0;
  return {
    input: Math.max(0, input),
    output: Math.max(0, output),
    cached: Math.max(0, cached),
    total: Math.max(0, total),
  };
}

function effectiveUsageTokens(usage) {
  const sum = usage.input + usage.output;
  return sum > 0 ? sum : usage.total;
}

async function statSafe(filePath) {
  try {
    return await fsp.stat(filePath);
  } catch {
    return null;
  }
}

function isDelayedTick(event) {
  const meta = asRecord(event.meta) ?? {};
  const verb = String(event.action_verb ?? event.actionVerb ?? "").trim().toLowerCase();
  if (NON_DEVICE_VERBS.has(verb)) return true;
  if (meta.mode === "S2") return true;
  if (meta.delayed === true || meta.isDelayed === true || meta.is_delayed === true || meta.delayed_step === true) return true;
  const explicitDelay = toNum(meta.injectedDelayMs ?? meta.injected_delay_ms ?? meta.delay_ms ?? meta.delayMs);
  return explicitDelay !== null && explicitDelay > 0;
}

function extractRunIdFromExec(execResult, sessionMessages) {
  const payload = execResult ?? {};
  const direct = payload.runId ?? payload.stdoutJson?.runId ?? payload.stdoutJson?.task?.runId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const paths = [
    payload.reportPath,
    payload.videoPath,
    payload.runDirectoryPath,
    payload.stdoutJson?.reportPath,
    payload.stdoutJson?.task?.reportPath,
    ...sessionMessages.map((msg) => asRecord(msg?.runCard)?.runDirectoryPath).filter(Boolean),
  ];
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const parts = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
    if (parts.length >= 2 && /\.(?:html?|mp4)$/i.test(parts[parts.length - 1])) {
      if (parts[parts.length - 1] !== "recording.mp4") return parts[parts.length - 2] || null;
      continue;
    }
    const last = parts[parts.length - 1];
    if (last && !last.includes(".")) return last;
  }
  for (const msg of sessionMessages) {
    const runCard = asRecord(msg?.runCard);
    if (runCard && typeof runCard.runId === "string" && runCard.runId.trim()) return runCard.runId.trim();
  }
  return null;
}

async function findRunDir({ dataDir, runId, execResult, sessionMessages }) {
  const candidates = [];
  const push = (value) => {
    if (typeof value === "string" && value.trim() && !candidates.includes(value)) candidates.push(value);
  };
  if (execResult?.runDirectoryPath) push(execResult.runDirectoryPath);
  if (execResult?.reportPath) push(path.dirname(execResult.reportPath));
  for (const msg of sessionMessages) {
    const rc = asRecord(msg?.runCard);
    if (rc?.runDirectoryPath) push(rc.runDirectoryPath);
  }
  if (dataDir && runId) {
    push(path.join(dataDir, "runs", runId));
    push(path.join(dataDir, "skydive-runs", runId));
  }
  for (const candidate of candidates) {
    const st = await statSafe(candidate);
    if (st && st.isDirectory()) return candidate;
  }
  return null;
}

async function countValidFrames(runDir, framePaths, events) {
  let valid = 0;
  if (runDir) {
    const framesDir = path.join(runDir, "frames");
    try {
      const entries = await fsp.readdir(framesDir, { withFileTypes: true });
      for (const entry of entries.slice(0, 400)) {
        if (!entry.isFile() || !/\.(?:jpe?g|png|webp)$/i.test(entry.name)) continue;
        const st = await statSafe(path.join(framesDir, entry.name));
        if (st && st.isFile() && st.size > 0) valid += 1;
      }
    } catch {
      // Frames directory may not exist when recording failed early.
    }
  }
  const explicitPaths = new Set(framePaths);
  for (const event of events) {
    for (const key of ["frame_path", "framePath"]) {
      if (typeof event[key] === "string" && event[key].trim()) explicitPaths.add(event[key].trim());
    }
  }
  if (runDir) {
    for (const rel of explicitPaths) {
      const st = await statSafe(path.resolve(runDir, rel));
      if (st && st.isFile() && st.size > 0) valid += 1;
    }
  }
  return valid;
}

async function inspectRecording(runDir) {
  if (!runDir) return { exists: false, valid: false, size: 0 };
  const file = path.join(runDir, "recording.mp4");
  const st = await statSafe(file);
  if (!st || !st.isFile()) return { exists: false, valid: false, size: 0 };
  if (st.size <= 1024) return { exists: true, valid: false, size: st.size };
  try {
    const handle = await fsp.open(file, "r");
    try {
      const buffer = Buffer.alloc(12);
      await handle.read(buffer, 0, 12, 0);
      const valid = buffer.subarray(4, 8).toString("ascii") === "ftyp";
      return { exists: true, valid, size: st.size };
    } finally {
      await handle.close();
    }
  } catch {
    return { exists: true, valid: false, size: st.size };
  }
}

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

  for (const msg of messages) {
    if (msg.role === "assistant") piTurns += 1;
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

  const effectiveRunId = runId ?? extractRunIdFromExec(execResult, messages);
  const runDir = await findRunDir({ dataDir, runId: effectiveRunId, execResult, sessionMessages: messages });

  let summary = null;
  let events = [];
  let hasSummaryJson = false;
  let hasReportHtml = false;
  let hasEventsJsonl = false;
  let recording = { exists: false, valid: false, size: 0 };
  if (runDir) {
    try {
      const raw = await fsp.readFile(path.join(runDir, "summary.json"), "utf8");
      hasSummaryJson = true;
      summary = asRecord(JSON.parse(raw));
    } catch {
      summary = null;
    }
    try {
      const raw = await fsp.readFile(path.join(runDir, "events.jsonl"), "utf8");
      hasEventsJsonl = true;
      events = parseJsonl(raw);
    } catch {
      events = [];
    }
    const reportStat = await statSafe(path.join(runDir, "report.html"));
    hasReportHtml = Boolean(reportStat && reportStat.isFile() && reportStat.size > 0);
    recording = await inspectRecording(runDir);
  }

  const tickEvents = events.filter((event) => event.event_type === "tick" || event.type === "tick");
  const tickDurationsMs = [];
  const nonDelayedStepLatenciesMs = [];
  const framePaths = [];
  for (const tick of tickEvents) {
    const elapsed = toNum(tick.elapsed_ms ?? tick.elapsedMs ?? tick.duration_ms ?? tick.durationMs);
    if (elapsed !== null && elapsed > 0) {
      tickDurationsMs.push(elapsed);
      if (!isDelayedTick(tick)) nonDelayedStepLatenciesMs.push(elapsed);
    }
    if (typeof tick.frame_path === "string" && tick.frame_path.trim()) framePaths.push(tick.frame_path.trim());
  }

  let totalSteps = toNum(summary?.total_steps ?? summary?.totalSteps) ?? 0;
  if (!totalSteps && tickEvents.length > 0) totalSteps = tickEvents.length;
  if (!totalSteps && Array.isArray(summary?.stages)) {
    totalSteps = summary.stages.reduce((sum, stage) => sum + (toNum(asRecord(stage)?.steps) ?? 0), 0);
  }
  const passedStages = toNum(summary?.passed_stages ?? summary?.passedStages) ?? 0;
  const totalStages = toNum(summary?.total_stages ?? summary?.totalStages) ?? 0;

  let skydiveTokens = 0;
  const summaryUsage = asRecord(summary?.meta)?.token_usage ?? asRecord(summary?.meta)?.tokenUsage ?? summary?.token_usage ?? summary?.tokenUsage ?? summary?.usage ?? asRecord(summary?.meta)?.usage;
  if (summaryUsage) skydiveTokens += effectiveUsageTokens(parseUsage(summaryUsage));
  if (!skydiveTokens) {
    for (const tick of tickEvents) {
      const meta = asRecord(tick.meta) ?? {};
      const usage = asRecord(meta.usage) ?? asRecord(meta.token_usage) ?? asRecord(tick.usage);
      if (usage) skydiveTokens += effectiveUsageTokens(parseUsage(usage));
    }
  }

  const validFrameCount = await countValidFrames(runDir, framePaths, events);
  const hasValidFrames = validFrameCount > 0;

  return {
    runId: effectiveRunId,
    runDir,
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
    hasValidRecording: recording.valid,
    recordingBytes: recording.size,
    hasSummaryJson,
    hasReportHtml,
    hasEventsJsonl,
    artifacts: {
      summaryJson: hasSummaryJson,
      reportHtml: hasReportHtml,
      eventsJsonl: hasEventsJsonl,
      recordingMp4: recording.valid,
      validFrames: hasValidFrames,
    },
    runOutcome: typeof summary?.outcome === "string" ? summary.outcome : null,
    summaryOk: typeof summary?.ok === "boolean" ? summary.ok : null,
    summaryPassed: typeof summary?.passed === "boolean" ? summary.passed : null,
    eventsCount: events.length,
  };
}
