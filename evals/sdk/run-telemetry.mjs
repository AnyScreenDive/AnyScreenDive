/**
 * Skydive run discovery and per-run artifact inspection for telemetry collection.
 * Handles multiple `run_skydive_case` runIds across a single Pi session and JSONL.
 */
import fsp from "node:fs/promises";
import path from "node:path";

const NON_DEVICE_VERBS = new Set(["wait", "wait_for", "sleep", "delay", "reflect", "say", "noop", "escalate", "done"]);

export function toNum(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function parseJsonl(raw) {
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

export function parseUsage(raw) {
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

export function effectiveUsageTokens(usage) {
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

function extractRunIdFromPath(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  if (/\.(?:html?|mp4)$/i.test(last)) return parts.length >= 2 ? parts[parts.length - 2] || null : null;
  if (last.includes(".")) return null;
  return last;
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
    const runId = extractRunIdFromPath(raw);
    if (runId) return runId;
  }
  for (const msg of sessionMessages) {
    const runCard = asRecord(msg?.runCard);
    if (runCard && typeof runCard.runId === "string" && runCard.runId.trim()) return runCard.runId.trim();
  }
  return null;
}

function addRunCandidate(map, rawRunId, rawDirHint) {
  let runId = typeof rawRunId === "string" && rawRunId.trim() ? rawRunId.trim() : null;
  const dirHint = typeof rawDirHint === "string" && rawDirHint.trim() ? rawDirHint.trim() : null;
  if (!runId && dirHint) runId = extractRunIdFromPath(dirHint);
  if (!runId) return;
  let entry = map.get(runId);
  if (!entry) {
    entry = { runId, runDirHints: [] };
    map.set(runId, entry);
  }
  if (dirHint && !entry.runDirHints.includes(dirHint)) entry.runDirHints.push(dirHint);
}

function scanRunText(map, text) {
  if (typeof text !== "string" || !text.trim()) return;
  const trimmed = text.trim();
  const tryObject = (value) => {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") scanRunNode(map, parsed, 0, new Set());
    } catch {
      // Ignore non-JSON text.
    }
  };
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length < 400_000) tryObject(trimmed);
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) tryObject(candidate);
  }
  const header = /Skydive run\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*:/i.exec(trimmed);
  if (header) addRunCandidate(map, header[1], null);
  const runIds = [...trimmed.matchAll(/"runId"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  const dirs = [...trimmed.matchAll(/"runDirectoryPath"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  const count = Math.max(runIds.length, dirs.length);
  for (let i = 0; i < count; i += 1) addRunCandidate(map, runIds[i] ?? null, dirs[i] ?? null);
}

function scanRunNode(map, node, depth = 0, seen = new Set()) {
  if (node === null || node === undefined || depth > 8) return;
  if (typeof node === "string") {
    if (node.length <= 400_000 && (node.includes('"runId"') || node.includes("Skydive run ") || node.includes('"runDirectoryPath"'))) {
      scanRunText(map, node);
    }
    return;
  }
  if (typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) scanRunNode(map, item, depth + 1, seen);
    return;
  }
  const runCard = asRecord(node.runCard);
  if (runCard) addRunCandidate(map, runCard.runId ?? runCard.run_id, runCard.runDirectoryPath ?? runCard.run_directory_path);
  const runId = node.runId ?? node.run_id;
  const dirPath = node.runDirectoryPath ?? node.run_directory_path ?? node.reportPath ?? node.videoPath;
  if (typeof runId === "string" || typeof dirPath === "string") addRunCandidate(map, runId, dirPath);
  for (const [key, value] of Object.entries(node)) {
    if (key === "prompt") continue;
    if (value && (typeof value === "object" || (typeof value === "string" && value.length <= 400_000))) {
      scanRunNode(map, value, depth + 1, seen);
    }
  }
}

function normalizeDirHint(hint) {
  if (typeof hint !== "string" || !hint.trim()) return null;
  const clean = hint.trim();
  if (/\.(?:html?|mp4|json|jsonl)$/i.test(clean)) return path.dirname(clean);
  return clean;
}

async function findRunDir({ dataDir, runId, runDirHints = [], execResult, sessionMessages = [] }) {
  const candidates = [];
  const push = (value) => {
    if (typeof value === "string" && value.trim() && !candidates.includes(value)) candidates.push(value);
  };
  for (const hint of runDirHints) {
    const dir = normalizeDirHint(hint);
    if (dir) push(dir);
  }
  if (execResult) {
    const execPaths = [
      execResult.runDirectoryPath,
      execResult.reportPath,
      execResult.videoPath,
      execResult.stdoutJson?.runDirectoryPath,
      execResult.stdoutJson?.reportPath,
      execResult.stdoutJson?.task?.runDirectoryPath,
      execResult.stdoutJson?.task?.reportPath,
    ];
    for (const value of execPaths) {
      const dir = normalizeDirHint(value);
      if (!dir) continue;
      if (!runId || path.basename(dir) === runId || dir.includes(`/${runId}`)) push(dir);
    }
  }
  for (const msg of sessionMessages) {
    const cards = [
      asRecord(msg?.runCard),
      ...(Array.isArray(msg?.toolCalls) ? msg.toolCalls.map((tc) => asRecord(tc?.runCard)) : []),
    ];
    for (const card of cards) {
      if (!card) continue;
      if (runId && typeof card.runId === "string" && card.runId.trim() && card.runId.trim() !== runId) continue;
      const dir = normalizeDirHint(card.runDirectoryPath);
      if (dir) push(dir);
    }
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

export function extractViewportFocusFromText(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const trimmed = text.trim();
  const parsedObjects = [];
  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") parsedObjects.push(parsed);
    } catch {
      // Ignore non-JSON text.
    }
  };
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) tryParse(trimmed);
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate.startsWith("{") && candidate.endsWith("}")) tryParse(candidate);
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) tryParse(trimmed.slice(first, last + 1));
  for (const obj of parsedObjects) {
    const candidates = [obj, asRecord(obj.data), asRecord(obj.result), asRecord(obj.payload)].filter(Boolean);
    for (const candidate of candidates) {
      const viewport = asRecord(candidate.viewport);
      const hasFocus =
        typeof candidate.hasFocus === "boolean"
          ? candidate.hasFocus
          : typeof candidate.focused === "boolean"
            ? candidate.focused
            : undefined;
      const width = toNum(viewport?.width ?? viewport?.innerWidth ?? candidate.width ?? candidate.innerWidth);
      const height = toNum(viewport?.height ?? viewport?.innerHeight ?? candidate.height ?? candidate.innerHeight);
      if ((width !== null && width > 0) || (height !== null && height > 0) || hasFocus !== undefined) {
        return {
          ...(width !== null && width > 0 ? { innerWidth: width } : {}),
          ...(height !== null && height > 0 ? { innerHeight: height } : {}),
          ...(hasFocus !== undefined ? { hasFocus } : {}),
        };
      }
    }
  }
  return null;
}

async function readSessionJsonlEntries(session, execResult) {
  const candidate =
    (typeof session?.jsonlPath === "string" && session.jsonlPath.trim()) ||
    (typeof execResult?.sessionJsonlPath === "string" && execResult.sessionJsonlPath.trim()) ||
    null;
  if (!candidate) return [];
  let raw;
  try {
    raw = await fsp.readFile(candidate, "utf8");
  } catch {
    return [];
  }
  const entries = parseJsonl(raw);
  if (entries.length > 0) return entries;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? [parsed] : [];
  } catch {
    return [];
  }
}

export async function collectRunCandidates({ explicitRunId, execResult, sessionMessages, session }) {
  const normalizedExplicit = typeof explicitRunId === "string" && explicitRunId.trim() ? explicitRunId.trim() : null;
  const execRunId = extractRunIdFromExec(execResult, sessionMessages);
  const map = new Map();
  if (normalizedExplicit) addRunCandidate(map, normalizedExplicit, execResult?.runDirectoryPath ?? null);
  scanRunNode(map, execResult ?? null);
  scanRunNode(map, sessionMessages);
  const entries = await readSessionJsonlEntries(session, execResult);
  if (entries.length > 0) scanRunNode(map, entries);
  const runCandidates = [...map.values()];
  const effectiveRunId =
    normalizedExplicit ?? execRunId ?? (runCandidates.length ? runCandidates[runCandidates.length - 1].runId : null);
  return { runCandidates, effectiveRunId };
}

export async function inspectSingleRun({ dataDir, runId, runDirHints, execResult, sessionMessages }) {
  const runDir = await findRunDir({ dataDir, runId, runDirHints, execResult, sessionMessages });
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
  const summaryUsage =
    asRecord(summary?.meta)?.token_usage ??
    asRecord(summary?.meta)?.tokenUsage ??
    summary?.token_usage ??
    summary?.tokenUsage ??
    summary?.usage ??
    asRecord(summary?.meta)?.usage;
  if (summaryUsage) skydiveTokens += effectiveUsageTokens(parseUsage(summaryUsage));
  if (!skydiveTokens) {
    for (const tick of tickEvents) {
      const meta = asRecord(tick.meta) ?? {};
      const usage = asRecord(meta.usage) ?? asRecord(meta.token_usage) ?? asRecord(tick.usage);
      if (usage) skydiveTokens += effectiveUsageTokens(parseUsage(usage));
    }
  }
  const validFrameCount = await countValidFrames(runDir, framePaths, events);
  return {
    runId,
    runDir,
    summary,
    events,
    tickDurationsMs,
    nonDelayedStepLatenciesMs,
    totalSteps,
    passedStages,
    totalStages,
    skydiveTokens,
    validFrameCount,
    hasValidFrames: validFrameCount > 0,
    hasSummaryJson,
    hasReportHtml,
    hasEventsJsonl,
    recording,
    hasValidRecording: recording.valid,
    recordingBytes: recording.size,
  };
}
