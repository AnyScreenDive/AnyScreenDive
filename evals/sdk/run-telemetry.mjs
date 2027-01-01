/**
 * Skydive run discovery and per-run artifact inspection for telemetry collection.
 * Handles multiple `run_skydive_case` runIds across a single Pi session and JSONL.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { sanitizeModelName } from "./pricing.mjs";

const NON_DEVICE_VERBS = new Set(["wait", "wait_for", "sleep", "delay", "reflect", "say", "noop", "escalate", "done"]);
const NAVIGATION_ACTIONS = new Set(["navigate", "reload", "open_url", "goto", "refresh"]);
const CLICK_LIKE_VERBS = new Set(["click", "press", "double_click", "long_press", "right_click", "tap"]);
const FALLBACK_SKYDIVE_OUTPUT_RATIO = 0.1;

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

/**
 * Parses raw OpenAI/Anthropic/ASD token usage into uncached input, cache reads, and output.
 * `prompt_tokens`-style fields include cached tokens and are converted to uncached input.
 */
export function parseUsageBreakdown(raw) {
  const obj = asRecord(raw);
  if (!obj) {
    return { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, hasInput: false, hasOutput: false, hasCache: false, totalTokens: 0 };
  }
  const promptDetails = asRecord(obj.prompt_tokens_details) ?? {};
  const inputDetails = asRecord(obj.input_tokens_details) ?? {};
  const cachedRaw =
    obj.cached ??
    obj.cacheRead ??
    obj.cache_read ??
    obj.cache_read_input_tokens ??
    obj.cached_tokens ??
    promptDetails.cached_tokens ??
    inputDetails.cached_tokens;
  const cacheReadTokens = Math.max(0, toNum(cachedRaw) ?? 0);
  const explicitInput = toNum(obj.input ?? obj.inputTokens ?? obj.input_tokens);
  const promptTokens = toNum(obj.prompt_tokens);
  const outputRaw = toNum(obj.output ?? obj.outputTokens ?? obj.output_tokens ?? obj.completion_tokens);
  const totalTokens = Math.max(0, toNum(obj.total ?? obj.totalTokens ?? obj.total_tokens) ?? 0);
  let inputTokens = 0;
  let hasInput = false;
  if (explicitInput !== null) {
    inputTokens = Math.max(0, explicitInput);
    hasInput = true;
  } else if (promptTokens !== null) {
    inputTokens = Math.max(0, promptTokens - cacheReadTokens);
    hasInput = true;
  }
  const hasOutput = outputRaw !== null;
  return {
    inputTokens,
    cacheReadTokens,
    outputTokens: Math.max(0, outputRaw ?? 0),
    hasInput,
    hasOutput,
    hasCache: cachedRaw !== undefined && cachedRaw !== null && String(cachedRaw).trim() !== "",
    totalTokens,
  };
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

function flagTrue(value) {
  return value === true || value === "true";
}

function actionVerbOf(event) {
  const meta = asRecord(event.meta) ?? {};
  const actionArgs = asRecord(event.action_args ?? event.actionArgs) ?? {};
  const direct = String(event.action_verb ?? event.actionVerb ?? actionArgs.verb ?? meta.action ?? "").trim().toLowerCase();
  if (direct) return direct;
  const raw = String(event.action_raw ?? event.actionRaw ?? "").trim().toLowerCase();
  return raw ? raw.split(/\s+/)[0] : "";
}

function actionNameOf(event) {
  const meta = asRecord(event.meta) ?? {};
  const actionArgs = asRecord(event.action_args ?? event.actionArgs) ?? {};
  return String(
    actionArgs.name ?? actionArgs.tool ?? actionArgs.tool_name ?? actionArgs.action ?? meta.action ?? meta.tool ?? meta.tool_name ?? "",
  ).trim().toLowerCase();
}

function firstUrl(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function extractUrlState(event) {
  const ev = asRecord(event) ?? {};
  const meta = asRecord(ev.meta) ?? {};
  const data = asRecord(ev.data) ?? {};
  const before = firstUrl(
    ev.before_url, ev.beforeUrl, ev.from_url, ev.fromUrl, ev.url_before, ev.urlBefore,
    meta.before_url, meta.beforeUrl, meta.from_url, meta.url_before, data.before_url, data.beforeUrl,
  );
  const after = firstUrl(
    ev.after_url, ev.afterUrl, ev.to_url, ev.toUrl, ev.url_after, ev.urlAfter,
    meta.after_url, meta.afterUrl, meta.to_url, meta.url_after, data.after_url, data.afterUrl,
  );
  const current = firstUrl(
    ev.url, ev.page_url, ev.pageUrl, ev.current_url, ev.currentUrl,
    meta.url, meta.page_url, meta.pageUrl, meta.current_url, meta.currentUrl,
    data.url, data.page_url, data.current_url,
  );
  const visitedRaw = ev.visited_urls ?? ev.visitedUrls ?? meta.visited_urls ?? meta.visitedUrls ?? data.visited_urls ?? data.visitedUrls;
  const visited = Array.isArray(visitedRaw)
    ? visitedRaw.filter((url) => typeof url === "string" && url.trim()).map((url) => url.trim())
    : [];
  const navMeta = [
    meta.navigation, meta.navigated, meta.is_navigation, meta.isNavigation,
    meta.navigation_commit, meta.navigationCommit, meta.page_navigation,
    meta.url_changed, meta.urlChanged, meta.committed_navigation, meta.nav_commit,
    ev.navigation, ev.navigated, ev.navigation_commit, ev.navigationCommit,
    ev.url_changed, ev.urlChanged, data.navigated, data.url_changed,
  ].some(flagTrue);
  return { before, after, current, visited, navMeta };
}

function urlFromState(state) {
  if (!state) return null;
  if (state.after) return state.after;
  if (state.current) return state.current;
  if (state.visited.length) return state.visited[state.visited.length - 1];
  if (state.before) return state.before;
  return null;
}

function isNavigationTick(event) {
  const meta = asRecord(event.meta) ?? {};
  const actionArgs = asRecord(event.action_args ?? event.actionArgs) ?? {};
  const name = String(
    actionArgs.name ?? actionArgs.tool ?? actionArgs.tool_name ?? actionArgs.action ?? meta.action ?? meta.tool ?? meta.tool_name ?? "",
  ).trim().toLowerCase();
  if (NAVIGATION_ACTIONS.has(name)) return true;
  const verb = String(event.action_verb ?? event.actionVerb ?? "").trim().toLowerCase();
  if (NAVIGATION_ACTIONS.has(verb)) return true;
  const raw = String(event.action_raw ?? event.actionRaw ?? "").toLowerCase();
  if (/\b(?:navigate|reload|open_url|goto|refresh)\b/.test(raw)) return true;
  if (meta.reload === true || meta.is_navigation === true || meta.isNavigation === true) return true;
  return extractUrlState(event).navMeta;
}

function extractStageUrlTransitions(events, summary) {
  const observed = new Map();
  const record = (stageIndex, state) => {
    if (stageIndex === null || !Number.isFinite(stageIndex)) return;
    const entry = observed.get(stageIndex) ?? { urls: [], settledUrl: null };
    const urls = [];
    if (state.visited.length) urls.push(...state.visited);
    else if (state.before && state.after) urls.push(state.before, state.after);
    else {
      const url = urlFromState(state);
      if (url) urls.push(url);
    }
    for (const url of urls) {
      if (url && entry.urls[entry.urls.length - 1] !== url) entry.urls.push(url);
    }
    const settled = state.after ?? state.current ?? (state.visited.length ? state.visited[state.visited.length - 1] : null);
    if (settled) entry.settledUrl = settled;
    observed.set(stageIndex, entry);
  };
  for (const event of events) {
    const ev = asRecord(event);
    if (!ev) continue;
    const type = String(ev.event_type ?? ev.type ?? "");
    const state = extractUrlState(ev);
    if (type !== "checkpoint" && !state.visited.length && !state.current && !state.after && !state.before) continue;
    record(toNum(ev.stage_index ?? ev.stageIndex), state);
  }
  const stages = Array.isArray(asRecord(summary)?.stages) ? summary.stages : [];
  for (const stage of stages) {
    const rec = asRecord(stage);
    if (!rec) continue;
    const stageIndex = toNum(rec.stage_index ?? rec.stageIndex ?? rec.index);
    if (observed.has(stageIndex) && observed.get(stageIndex).urls.length > 0) continue;
    for (const cp of Array.isArray(rec.checkpoints) ? rec.checkpoints : []) {
      const cpRec = asRecord(cp);
      if (!cpRec) continue;
      const state = extractUrlState(cpRec);
      if (state.visited.length || state.current || state.after || state.before) record(stageIndex, state);
    }
  }
  const result = new Map();
  let previousSettled = null;
  for (const [stageIndex, entry] of [...observed.entries()].sort((a, b) => a[0] - b[0])) {
    const distinct = entry.urls.filter((url, index) => index === 0 || url !== entry.urls[index - 1]);
    let changed = distinct.length > 1;
    if (!changed && previousSettled && entry.settledUrl && previousSettled !== entry.settledUrl) changed = true;
    result.set(stageIndex, {
      changed,
      transitions: Math.max(0, distinct.length - 1),
      urls: distinct,
      settledUrl: entry.settledUrl,
    });
    if (entry.settledUrl) previousSettled = entry.settledUrl;
    else if (distinct.length) previousSettled = distinct[distinct.length - 1];
  }
  return result;
}

/**
 * Classifies ticks that trigger page navigation. Besides explicit navigation verbs,
 * click/press ticks are navigation when adjacent tick/event URL fields change or when
 * event metadata marks a navigation commit. Legacy runs without per-tick URLs fall back
 * to stage-level `visited_urls` transitions (last N click candidates in that stage).
 */
function classifyNavigationTicks(tickEvents, events, summary) {
  const tickSet = new Set(tickEvents);
  const stageTransitions = extractStageUrlTransitions(events, summary);
  const eventStates = events.map((event) => ({ event, state: extractUrlState(event) }));
  const tickInfos = [];
  let lastUrl = null;
  for (let i = 0; i < eventStates.length; i += 1) {
    const { event, state } = eventStates[i];
    if (!tickSet.has(event)) {
      const observed = urlFromState(state);
      if (observed) lastUrl = observed;
      continue;
    }
    const stageIndex = toNum(event.stage_index ?? event.stageIndex);
    const before = state.before ?? lastUrl;
    let after = state.after ?? state.current ?? (state.visited.length ? state.visited[state.visited.length - 1] : null);
    let lookaheadUsed = false;
    if (!after) {
      for (let j = i + 1; j < eventStates.length; j += 1) {
        const next = eventStates[j];
        if (tickSet.has(next.event)) break;
        const nextType = String(next.event.event_type ?? next.event.type ?? "");
        if (nextType !== "action_effect" && nextType !== "action_result") break;
        const nextStage = toNum(next.event.stage_index ?? next.event.stageIndex);
        if (stageIndex !== null && nextStage !== null && nextStage !== stageIndex) break;
        const candidate = urlFromState(next.state);
        if (candidate) {
          after = candidate;
          lookaheadUsed = true;
          break;
        }
      }
    }
    const explicitUrl = Boolean(state.before || state.after || state.current || state.visited.length || state.navMeta || lookaheadUsed);
    const verb = actionVerbOf(event);
    const clickLike = CLICK_LIKE_VERBS.has(verb) || CLICK_LIKE_VERBS.has(actionNameOf(event));
    const observedOwn = urlFromState(state);
    if (observedOwn) lastUrl = observedOwn;
    tickInfos.push({
      tick: event,
      stageIndex,
      clickLike,
      urlChanged: Boolean(before && after && before !== after),
      navMeta: state.navMeta,
      explicitUrl,
    });
  }
  const explicitByStage = new Set();
  const candidatesByStage = new Map();
  for (const info of tickInfos) {
    if (info.stageIndex === null) continue;
    if (info.explicitUrl) explicitByStage.add(info.stageIndex);
    if (!info.clickLike) continue;
    const list = candidatesByStage.get(info.stageIndex) ?? [];
    list.push(info);
    candidatesByStage.set(info.stageIndex, list);
  }
  const fallbackNav = new Set();
  for (const [stageIndex, candidates] of candidatesByStage.entries()) {
    if (explicitByStage.has(stageIndex)) continue;
    const stageInfo = stageTransitions.get(stageIndex);
    if (!stageInfo?.changed || candidates.length === 0) continue;
    const count = Math.min(candidates.length, Math.max(1, stageInfo.transitions || 1));
    for (const candidate of candidates.slice(candidates.length - count)) fallbackNav.add(candidate.tick);
  }
  const navTicks = new Set();
  for (const info of tickInfos) {
    if (info.navMeta) navTicks.add(info.tick);
    else if (info.clickLike && (info.urlChanged || fallbackNav.has(info.tick))) navTicks.add(info.tick);
  }
  return navTicks;
}

function extractRunModel(summary, events) {
  const summaryRec = asRecord(summary) ?? {};
  const summaryMeta = asRecord(summaryRec.meta) ?? {};
  const candidates = [summaryRec.model, summaryMeta.model, summaryMeta.audit_model];
  for (const event of events) {
    const ev = asRecord(event) ?? {};
    const meta = asRecord(ev.meta) ?? {};
    const usage = asRecord(meta.usage) ?? {};
    const audit = asRecord(ev.audit) ?? {};
    const auditMeta = asRecord(audit.meta) ?? {};
    candidates.push(ev.model, meta.model, meta.audit_model, usage.model, auditMeta.audit_model, asRecord(auditMeta.usage)?.model);
  }
  for (const candidate of candidates) {
    const clean = sanitizeModelName(candidate);
    if (clean) return clean;
  }
  return null;
}

export function isBudgetRefusedSkydiveCall(toolCall, { details, outputPreview, error } = {}) {
  const tc = asRecord(toolCall) ?? {};
  const name = String(tc.toolName ?? tc.name ?? "").trim();
  if (name !== "run_skydive_case") return false;
  if (asRecord(tc.runCard) || (typeof tc.runId === "string" && tc.runId.trim())) return false;
  const det = asRecord(details ?? tc.details);
  if (det && (asRecord(det.runCard) || (typeof det.runId === "string" && det.runId.trim()))) return false;
  if (det?.errorCode === "INSUFFICIENT_TASK_BUDGET") return true;
  if (tc.errorCode === "INSUFFICIENT_TASK_BUDGET") return true;
  for (const raw of [outputPreview, tc.outputPreview, error, tc.error]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes("INSUFFICIENT_TASK_BUDGET")) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      if (parsed?.errorCode === "INSUFFICIENT_TASK_BUDGET" && !parsed.runId && !parsed.runCard) return true;
    } catch {
      // Ignore non-JSON preview text.
    }
  }
  return false;
}

export function isInterruptedSummary(summary) {
  const record = asRecord(summary);
  if (!record) return false;
  const meta = asRecord(record.meta) ?? {};
  if (meta.interrupted === true || meta.interrupted === "true") return true;
  if (record.interrupted === true) return true;
  if (String(record.failure_kind ?? "").toLowerCase() === "interrupted") return true;
  if (String(meta.failure_kind ?? "").toLowerCase() === "interrupted") return true;
  const fatal = String(meta.fatal_error ?? meta.fatalError ?? record.fatal_error ?? "").toLowerCase();
  return fatal === "parent_stdin_eof" || fatal.includes("interrupt") || fatal.includes("abort");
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
  if (!runDir) return 0;
  const seen = new Set();
  let valid = 0;
  const consider = async (absPath) => {
    if (!absPath) return;
    const resolved = path.resolve(absPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const st = await statSafe(resolved);
    if (st && st.isFile() && st.size > 0) valid += 1;
  };
  const framesDir = path.join(runDir, "frames");
  try {
    const entries = await fsp.readdir(framesDir, { withFileTypes: true });
    for (const entry of entries.slice(0, 400)) {
      if (!entry.isFile() || !/\.(?:jpe?g|png|webp)$/i.test(entry.name)) continue;
      await consider(path.join(framesDir, entry.name));
    }
  } catch {
    // Frames directory may not exist when recording failed early.
  }
  const explicitPaths = new Set(framePaths);
  for (const event of events) {
    for (const key of ["frame_path", "framePath"]) {
      if (typeof event[key] === "string" && event[key].trim()) explicitPaths.add(event[key].trim());
    }
  }
  for (const rel of explicitPaths) {
    await consider(path.resolve(runDir, rel));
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

export async function resolveSessionJsonlPath({ session, execResult, dataDir, sessionId }) {
  const direct =
    (typeof session?.jsonlPath === "string" && session.jsonlPath.trim()) ||
    (typeof execResult?.sessionJsonlPath === "string" && execResult.sessionJsonlPath.trim()) ||
    null;
  if (direct) return direct;
  const sid = sessionId ?? session?.sessionId ?? execResult?.sessionId ?? null;
  if (!dataDir || !sid) return null;
  const refPath = path.join(dataDir, "pi-sessions", `${sid}.jsonl.ref`);
  try {
    const raw = (await fsp.readFile(refPath, "utf8")).trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
      if (parsed && typeof parsed === "object" && typeof parsed.jsonlPath === "string" && parsed.jsonlPath.trim()) {
        return parsed.jsonlPath.trim();
      }
    } catch {
      // `.jsonl.ref` commonly stores a single plain path line.
    }
    return raw.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

async function readSessionJsonlEntries(session, execResult, { dataDir, sessionId } = {}) {
  const candidate = await resolveSessionJsonlPath({ session, execResult, dataDir, sessionId });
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

export async function collectRunCandidates({ explicitRunId, execResult, sessionMessages, session, dataDir, sessionId }) {
  const normalizedExplicit = typeof explicitRunId === "string" && explicitRunId.trim() ? explicitRunId.trim() : null;
  const execRunId = extractRunIdFromExec(execResult, sessionMessages);
  const map = new Map();
  if (normalizedExplicit) addRunCandidate(map, normalizedExplicit, execResult?.runDirectoryPath ?? null);
  const explicitList = Array.isArray(execResult?.runIds) ? execResult.runIds : [];
  for (const item of explicitList) {
    if (typeof item === "string" && item.trim()) addRunCandidate(map, item.trim(), execResult?.runDirectoryPath ?? null);
  }
  if (typeof execResult?.runId === "string" && execResult.runId.trim()) {
    addRunCandidate(map, execResult.runId.trim(), execResult?.runDirectoryPath ?? null);
  }
  scanRunNode(map, execResult ?? null);
  scanRunNode(map, sessionMessages);
  const entries = await readSessionJsonlEntries(session, execResult, { dataDir, sessionId });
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
  const navTicks = classifyNavigationTicks(tickEvents, events, summary);
  const tickDurationsMs = [];
  const nonDelayedStepLatenciesMs = [];
  const navigationStepLatenciesMs = [];
  const framePaths = [];
  for (const tick of tickEvents) {
    const elapsed = toNum(tick.elapsed_ms ?? tick.elapsedMs ?? tick.duration_ms ?? tick.durationMs);
    if (elapsed !== null && elapsed > 0) {
      tickDurationsMs.push(elapsed);
      if (!isDelayedTick(tick)) {
        if (navTicks.has(tick) || isNavigationTick(tick)) navigationStepLatenciesMs.push(elapsed);
        else nonDelayedStepLatenciesMs.push(elapsed);
      }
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
  let skydiveInputTokens = 0;
  let skydiveCacheReadTokens = 0;
  let skydiveOutputTokens = 0;
  let skydiveTokenUsageEstimated = false;
  const summaryUsage =
    asRecord(summary?.meta)?.token_usage ??
    asRecord(summary?.meta)?.tokenUsage ??
    summary?.token_usage ??
    summary?.tokenUsage ??
    summary?.usage ??
    asRecord(summary?.meta)?.usage;
  const summaryBreakdown = summaryUsage ? parseUsageBreakdown(summaryUsage) : null;
  const summaryEffective = summaryUsage ? effectiveUsageTokens(parseUsage(summaryUsage)) : 0;
  const hasSummaryBreakdown = Boolean(
    summaryUsage &&
      (summaryBreakdown.hasInput ||
        summaryBreakdown.hasOutput ||
        summaryBreakdown.totalTokens > 0 ||
        summaryEffective > 0),
  );
  if (hasSummaryBreakdown) {
    let input = summaryBreakdown.hasInput ? summaryBreakdown.inputTokens : 0;
    let output = summaryBreakdown.hasOutput ? summaryBreakdown.outputTokens : 0;
    let estimated = false;
    const totalEffective = summaryEffective > 0 ? summaryEffective : summaryBreakdown.totalTokens;
    if (!summaryBreakdown.hasInput || !summaryBreakdown.hasOutput) {
      if (summaryBreakdown.hasInput) output = Math.max(0, totalEffective - input);
      else if (summaryBreakdown.hasOutput) input = Math.max(0, totalEffective - output);
      else {
        output = Math.round(totalEffective * FALLBACK_SKYDIVE_OUTPUT_RATIO);
        input = Math.max(0, totalEffective - output);
      }
      estimated = totalEffective > 0;
    }
    skydiveInputTokens = input;
    skydiveCacheReadTokens = summaryBreakdown.cacheReadTokens;
    skydiveOutputTokens = output;
    skydiveTokens = input + output > 0 ? input + output : totalEffective;
    skydiveTokenUsageEstimated = estimated;
  }
  if (!skydiveTokens) {
    let input = 0;
    let cache = 0;
    let output = 0;
    let found = false;
    for (const event of events) {
      const ev = asRecord(event);
      if (!ev) continue;
      const type = String(ev.event_type ?? ev.type ?? "");
      const meta = asRecord(ev.meta) ?? {};
      let usage = null;
      if (type === "tick") usage = asRecord(meta.usage) ?? asRecord(meta.token_usage) ?? asRecord(ev.usage);
      else if (type === "audit_result") {
        usage = asRecord(asRecord(meta.usage)?.usage) ?? asRecord(meta.usage) ?? asRecord(ev.usage);
      } else if (type === "reflection" || type === "reflection_result") {
        usage = asRecord(meta.usage) ?? asRecord(ev.usage);
      }
      if (!usage) continue;
      const breakdown = parseUsageBreakdown(usage);
      if (!breakdown.hasInput && !breakdown.hasOutput) continue;
      input += breakdown.inputTokens;
      cache += breakdown.cacheReadTokens;
      output += breakdown.outputTokens;
      found = true;
    }
    if (found) {
      skydiveInputTokens = input;
      skydiveCacheReadTokens = cache;
      skydiveOutputTokens = output;
      skydiveTokens = input + output;
      skydiveTokenUsageEstimated = true;
    }
  }
  const model = extractRunModel(summary, events);
  const validFrameCount = await countValidFrames(runDir, framePaths, events);
  const interrupted = isInterruptedSummary(summary);
  return {
    runId,
    runDir,
    summary,
    events,
    model,
    interrupted,
    tickDurationsMs,
    nonDelayedStepLatenciesMs,
    navigationStepLatenciesMs,
    totalSteps,
    passedStages,
    totalStages,
    skydiveTokens,
    skydiveInputTokens,
    skydiveCacheReadTokens,
    skydiveOutputTokens,
    skydiveTokenUsageEstimated,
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
