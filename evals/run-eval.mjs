#!/usr/bin/env node
/**
 * AnyScreenDive Unified 30-Case Cross-Platform Evaluation Runner.
 * Zero transport mocks: runs real tasks against AnyScreenDive Core HTTP API,
 * inspects real Pi JSONL sessions and Skydive run artifacts, and scores every
 * case on the 100-point 4-dimension rubric in `evals/SCORING_RUBRIC.md`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EVAL_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ["chrome", "vnc", "android"];
const REQUIRED_CATEGORIES = [
  "delayed_ui_implicit_wait",
  "transient_first_entry_error",
  "blind_fault_troubleshooting",
  "scroll_discovery_subpage",
  "subtle_partial_false_anti_hallucination",
  "cross_stage_ledger_reconcile",
  "complex_widget_or_input_control",
  "popup_or_multicontext_resilience",
  "strict_pi_tool_orchestration",
  "long_horizon_composite_endurance",
];

function parseArgs(argv) {
  const out = {
    suite: "all",
    caseId: "",
    deviceId: "",
    coreUrl: (process.env.ANYSCREENDIVE_CORE_URL || "http://127.0.0.1:19627").replace(/\/+$/, ""),
    token: process.env.ANYSCREENDIVE_TOKEN || "",
    dataDir: process.env.ANYSCREENDIVE_DATA_DIR || "",
    outDir: "",
    validateOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--suite" && v) { out.suite = v; i += 1; }
    else if (a === "--case" && v) { out.caseId = v; i += 1; }
    else if (a === "--device-id" && v) { out.deviceId = v; i += 1; }
    else if (a === "--core-url" && v) { out.coreUrl = v.replace(/\/+$/, ""); i += 1; }
    else if (a === "--token" && v) { out.token = v; i += 1; }
    else if (a === "--data-dir" && v) { out.dataDir = v; i += 1; }
    else if (a === "--out-dir" && v) { out.outDir = v; i += 1; }
    else if (a === "--validate-only") { out.validateOnly = true; }
  }
  return out;
}

export function loadSuite(suiteId) {
  const suitePath = path.join(EVAL_ROOT, suiteId, "suite.json");
  if (!existsSync(suitePath)) {
    throw new Error(`Missing suite file: ${suitePath}`);
  }
  const parsed = JSON.parse(readFileSync(suitePath, "utf8"));
  return { suitePath, suite: parsed };
}

export function validateSuiteObject(suiteId, suite) {
  const errors = [];
  if (suite.schemaVersion !== "1.0.0") errors.push(`${suiteId}: schemaVersion must be "1.0.0"`);
  if (suite.suiteId !== suiteId) errors.push(`${suiteId}: suiteId mismatch (${suite.suiteId})`);
  if (!Array.isArray(suite.cases) || suite.cases.length !== 10) {
    errors.push(`${suiteId}: expected exactly 10 cases, got ${Array.isArray(suite.cases) ? suite.cases.length : "non-array"}`);
    return errors;
  }
  const prefix = suiteId === "chrome" ? "CHR" : suiteId === "vnc" ? "VNC" : "AND";
  const seenIds = new Set();
  const seenCats = new Set();
  for (const c of suite.cases) {
    if (!new RegExp(`^${prefix}-(0[1-9]|10)$`).test(String(c.id || ""))) {
      errors.push(`${suiteId}: invalid case id "${c.id}"`);
    }
    if (seenIds.has(c.id)) errors.push(`${suiteId}: duplicate case id "${c.id}"`);
    seenIds.add(c.id);
    if (!REQUIRED_CATEGORIES.includes(c.category)) {
      errors.push(`${c.id}: invalid category "${c.category}"`);
    }
    seenCats.add(c.category);
    if (c.hasWriteAction && c.maxSkydiveCalls > 1) {
      errors.push(`${c.id}: write-action case must set maxSkydiveCalls <= 1`);
    }
    if (!Array.isArray(c.requiredSummaryKeywords) || c.requiredSummaryKeywords.length < 1) {
      errors.push(`${c.id}: requiredSummaryKeywords must be non-empty`);
    }
    if (typeof c.prompt !== "string" || c.prompt.trim().length < 20) {
      errors.push(`${c.id}: prompt too short`);
    }
    const b = c.budgets || {};
    for (const k of ["wallSec", "piEffectiveTokens", "piTurns", "skydiveTicks", "skydiveTokens"]) {
      if (typeof b[k] !== "number" || b[k] < 0) errors.push(`${c.id}: invalid budget.${k}`);
    }
  }
  for (const cat of REQUIRED_CATEGORIES) {
    if (!seenCats.has(cat)) errors.push(`${suiteId}: missing required category "${cat}"`);
  }
  const hooksPath = path.join(EVAL_ROOT, suiteId, "hooks.mjs");
  if (!existsSync(hooksPath)) errors.push(`${suiteId}: missing hooks adapter ${hooksPath}`);
  return errors;
}

export function resolveDefaultDataDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library/Application Support/anyscreendive");
  }
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData/Local"), "anyscreendive", "Data");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"), "anyscreendive");
}

function isLoopbackBaseUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

export function resolveCoreToken(coreUrl, explicitToken, dataDir) {
  if (explicitToken) return explicitToken;
  if (!isLoopbackBaseUrl(coreUrl)) return "";
  const controlFile = path.join(dataDir || resolveDefaultDataDir(), "app-control.json");
  if (!existsSync(controlFile)) return "";
  try {
    const info = JSON.parse(readFileSync(controlFile, "utf8"));
    const targetPort = Number(new URL(coreUrl).port || (coreUrl.startsWith("https:") ? "443" : "80"));
    if (info && Number(info.port) === targetPort && typeof info.token === "string") {
      return info.token;
    }
  } catch {}
  return "";
}

export async function coreRequest(ctx, method, route, body) {
  const headers = {};
  if (ctx.token) headers.Authorization = `Bearer ${ctx.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${ctx.coreUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (res.status === 401) {
    throw new Error(`Core returned HTTP 401 Unauthorized on ${method} ${route}. Pass --token or set ANYSCREENDIVE_TOKEN (or ensure matching loopback app-control.json exists).`);
  }
  return { ok: res.ok, status: res.status, json, text };
}

function hasValidMp4(filePath) {
  if (!existsSync(filePath)) return false;
  const st = statSync(filePath);
  if (st.size < 1024) return false;
  const head = readFileSync(filePath).subarray(0, 32);
  return head.includes(Buffer.from("ftyp"));
}

function extractBoundedTextPayload(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  const textOnly = content.filter((part) => part && typeof part === "object" && part.type !== "image");
  return JSON.stringify(textOnly);
}

export function inspectPiSession(dataDir, sessionId) {
  const out = {
    found: false,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    tools: [],
    toolErrorCount: 0,
    skydiveCallCount: 0,
    maxBoundedToolBytes: 0,
    skydiveRunIds: [],
    lastAssistantText: "",
  };
  if (!sessionId || !dataDir) return out;
  const root = path.join(dataDir, "pi-sessions");
  if (!existsSync(root)) return out;
  let match = null;
  const uiProjPath = path.join(root, `${sessionId}.ui.json`);
  if (existsSync(uiProjPath)) {
    try {
      const proj = JSON.parse(readFileSync(uiProjPath, "utf8"));
      if (typeof proj?.jsonlPath === "string" && proj.jsonlPath && existsSync(proj.jsonlPath)) {
        match = proj.jsonlPath;
      }
      if (Array.isArray(proj?.messages)) {
        for (const m of proj.messages) {
          for (const tc of Array.isArray(m?.toolCalls) ? m.toolCalls : []) {
            const rid = tc?.runCard?.runId;
            if (typeof rid === "string" && rid && !out.skydiveRunIds.includes(rid)) {
              out.skydiveRunIds.push(rid);
            }
          }
        }
      }
    } catch {}
  }
  if (!match) {
    const stack = [root];
    while (stack.length > 0 && !match) {
      const dir = stack.pop();
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (ent.name === `${sessionId}.jsonl` || ent.name.endsWith(`_${sessionId}.jsonl`)) {
          match = full;
          break;
        }
      }
    }
  }
  if (!match) return out;
  out.found = true;
  const boundedTools = new Set(["run_skydive_case", "device_control", "diagnose", "device_diagnose"]);
  const callNames = new Map();
  for (const line of readFileSync(match, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const msg = row.type === "message" ? row.message : row;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant") {
      out.turns += 1;
      if (msg.usage) {
        out.inputTokens += Number(msg.usage.input || 0);
        out.outputTokens += Number(msg.usage.output || 0);
        out.cacheReadTokens += Number(msg.usage.cacheRead || 0);
      }
      const textParts = [];
      for (const item of Array.isArray(msg.content) ? msg.content : []) {
        if (item?.type === "text" && typeof item.text === "string" && item.text.trim()) {
          textParts.push(item.text);
        }
        if (item?.type === "toolCall" && item.name) {
          out.tools.push(item.name);
          if (item.id) callNames.set(item.id, item.name);
          if (item.name === "run_skydive_case") out.skydiveCallCount += 1;
        }
      }
      if (textParts.length > 0) out.lastAssistantText = textParts.join("\n");
    } else if (msg.role === "toolResult") {
      const name = msg.toolName || callNames.get(msg.toolCallId) || "";
      const serialized = extractBoundedTextPayload(msg.content);
      if (boundedTools.has(name)) {
        out.maxBoundedToolBytes = Math.max(out.maxBoundedToolBytes, Buffer.byteLength(serialized, "utf8"));
      }
      const runId = msg.details?.runId || msg.details?.runCard?.runId;
      if (typeof runId === "string" && runId && !out.skydiveRunIds.includes(runId)) {
        out.skydiveRunIds.push(runId);
      }
      const isExpectedAssertionVerdict =
        name === "run_skydive_case" &&
        typeof runId === "string" &&
        runId.length > 0 &&
        (msg.details?.outcome === "fail" || msg.details?.runCard?.outcome === "fail");
      if (!isExpectedAssertionVerdict && (msg.isError || msg.details?.ok === false)) {
        out.toolErrorCount += 1;
      }
    }
  }
  return out;
}

export function inspectSkydiveRun(dataDir, runId) {
  const out = {
    found: false,
    outcome: null,
    totalStages: 0,
    passedStages: 0,
    totalSteps: 0,
    totalTokens: 0,
    validArtifacts: false,
    mockHits: 0,
    hasForensicsArtifact: false,
  };
  if (!dataDir || !runId) return out;
  const candidates = [path.join(dataDir, "skydive-runs", runId), path.join(dataDir, "runs", runId)];
  const runDir = candidates.find((d) => existsSync(path.join(d, "summary.json")));
  if (!runDir) return out;
  const summaryPath = path.join(runDir, "summary.json");
  out.found = true;
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  out.outcome = summary.outcome || (summary.passed === true ? "pass" : summary.passed === false ? "fail" : null);
  const stages = Array.isArray(summary.stages) ? summary.stages : [];
  out.totalStages = stages.length;
  out.passedStages = stages.filter(
    (s) => s.outcome === "pass" || s.status === "pass" || s.passed === true || s.audit?.ok === true,
  ).length;
  out.totalSteps = Number(summary.meta?.total_steps ?? summary.total_steps ?? summary.steps ?? 0);
  out.totalTokens = Number(summary.meta?.total_tokens ?? summary.tokens?.total ?? summary.total_tokens ?? 0);
  out.mockHits = Number(summary.mock_hits ?? summary.mockSummary?.hits ?? 0);
  out.validArtifacts =
    existsSync(summaryPath) &&
    existsSync(path.join(runDir, "report.html")) &&
    hasValidMp4(path.join(runDir, "recording.mp4"));
  const forensicsDir = path.join(runDir, "forensics");
  out.hasForensicsArtifact =
    (existsSync(forensicsDir) && readdirSync(forensicsDir).length > 0) ||
    (out.outcome === "fail" && existsSync(path.join(runDir, "digest.txt")) && existsSync(path.join(runDir, "frames")));
  return out;
}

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

  let guardrailPts = 10;
  if (result.pi.skydiveCallCount > testCase.maxSkydiveCalls) {
    guardrailPts -= (result.pi.skydiveCallCount - testCase.maxSkydiveCalls) * 8;
    notes.push(`skyCalls=${result.pi.skydiveCallCount}>${testCase.maxSkydiveCalls}`);
  }
  const checks = testCase.antiGamingChecks || {};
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
  const wallPts = scoreBudget(result.wallSec, testCase.budgets.wallSec);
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

export function substituteVars(text, vars) {
  return String(text).replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) => (key in vars ? String(vars[key]) : `{{${key}}}`));
}

async function runPlatformSuite(suiteId, args) {
  const { suite } = loadSuite(suiteId);
  const errs = validateSuiteObject(suiteId, suite);
  if (errs.length > 0) throw new Error(`Validation failed:\n${errs.join("\n")}`);

  const hooksMod = await import(pathToFileURL(path.join(EVAL_ROOT, suiteId, "hooks.mjs")).href);
  const dataDir = args.dataDir || resolveDefaultDataDir();
  const ctx = {
    coreUrl: args.coreUrl,
    token: resolveCoreToken(args.coreUrl, args.token, dataDir),
    pluginId: suite.pluginId,
    deviceId: args.deviceId,
    dataDir,
    vars: {},
    coreRequest: (method, route, body) => coreRequest(ctx, method, route, body),
  };

  if (!ctx.deviceId) {
    const devRes = await coreRequest(ctx, "GET", "/api/v1/devices");
    const list = Array.isArray(devRes.json?.devices) ? devRes.json.devices : [];
    const usableStates = new Set(["available", "leased", "busy"]);
    const found = list.find(
      (d) => d.pluginId === suite.pluginId && usableStates.has(String(d.state ?? d.status ?? "offline")),
    );
    if (!found) {
      throw new Error(`No online device found for plugin "${suite.pluginId}". Pass --device-id explicitly.`);
    }
    ctx.deviceId = found.id;
  }

  const cases = args.caseId ? suite.cases.filter((c) => c.id === args.caseId) : suite.cases;
  if (cases.length === 0) throw new Error(`Case "${args.caseId}" not found in suite "${suiteId}"`);

  const fixtureHandle = typeof hooksMod.startSuiteFixtures === "function" ? await hooksMod.startSuiteFixtures(ctx) : null;
  if (fixtureHandle?.vars) Object.assign(ctx.vars, fixtureHandle.vars);

  const results = [];
  try {
    for (const testCase of cases) {
      for (const h of testCase.beforeHooks || []) {
        await hooksMod.runHook(h, ctx);
      }
      const prompt = substituteVars(testCase.prompt, ctx.vars);
      const evalSessionId = `eval-${testCase.id.toLowerCase()}-${Date.now()}`;
      const started = Date.now();
      const post = await coreRequest(ctx, "POST", "/api/v1/tasks", {
        pluginId: suite.pluginId,
        deviceId: ctx.deviceId,
        sessionId: evalSessionId,
        prompt,
        interactionMode: "non_interactive",
      });
      const taskId = post.json?.taskId || post.json?.task?.taskId;
      let finalTask = post.json?.task || post.json || {};
      const deadline = started + testCase.timeoutSec * 1000;
      while (taskId && Date.now() < deadline) {
        const poll = await coreRequest(ctx, "GET", `/api/v1/tasks/${encodeURIComponent(taskId)}`);
        const task = poll.json?.task || (Array.isArray(poll.json?.tasks) ? poll.json.tasks[0] : null);
        if (task) {
          finalTask = task;
          if (
            task.isTerminal === true ||
            ["completed", "failed", "cancelled", "needs_input", "inconclusive"].includes(task.status)
          ) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (!["completed", "failed", "cancelled", "needs_input", "inconclusive"].includes(finalTask.status)) {
        await coreRequest(ctx, "POST", "/api/v1/tasks/stop", {
          pluginId: suite.pluginId,
          deviceId: ctx.deviceId,
          sessionId: finalTask.sessionId || evalSessionId,
        });
      }
      const wallSec = Number(((Date.now() - started) / 1000).toFixed(2));
      const cleanAfterHookOk =
        typeof hooksMod.verifyCleanState === "function" ? Boolean(await hooksMod.verifyCleanState(testCase, ctx)) : true;
      for (const h of testCase.afterHooks || []) {
        await hooksMod.runHook(h, ctx);
      }

      const resolvedSessionId = finalTask.sessionId || post.json?.sessionId || evalSessionId;
      const pi = inspectPiSession(dataDir, resolvedSessionId);
      const runId = finalTask.runId || pi.skydiveRunIds.at(-1) || "";
      const skydive = inspectSkydiveRun(dataDir, runId);
      const actualOutcome = testCase.requiresSkydiveRun
        ? (skydive.outcome || "inconclusive")
        : (finalTask.status === "completed" ? "pass" : "fail");
      const rawResult = {
        completed: finalTask.status === "completed",
        actualOutcome,
        wallSec,
        summaryText: String(
          finalTask.assistantText ||
            pi.lastAssistantText ||
            finalTask.summary ||
            finalTask.output ||
            finalTask.error ||
            "",
        ),
        sessionId: resolvedSessionId,
        runId: runId || null,
        cleanAfterHookOk,
        pi,
        skydive,
      };
      const score = scoreCaseResult(testCase, rawResult);
      results.push({ id: testCase.id, category: testCase.category, expectedOutcome: testCase.expectedOutcome, ...rawResult, score });
      console.log(`[${testCase.id}] ${testCase.expectedOutcome}->${actualOutcome} score=${score.total}(${score.grade}) wall=${wallSec}s notes=${score.notes.join("; ") || "OK"}`);
    }
  } finally {
    await fixtureHandle?.stop?.();
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const selected = args.suite === "all" ? SUITES : [args.suite];
  if (args.validateOnly) {
    const allErrors = [];
    const schemaPath = path.join(EVAL_ROOT, "suite.schema.json");
    if (!existsSync(schemaPath)) {
      allErrors.push(`Missing schema file: ${schemaPath}`);
    } else {
      const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
      const reqTop = Array.isArray(schema.required) ? schema.required : [];
      const reqCase = Array.isArray(schema.properties?.cases?.items?.required)
        ? schema.properties.cases.items.required
        : [];
      for (const s of selected) {
        const { suite } = loadSuite(s);
        for (const k of reqTop) {
          if (!(k in suite)) allErrors.push(`${s}: missing required top-level field '${k}' (suite.schema.json)`);
        }
        if (Array.isArray(suite.cases)) {
          for (const c of suite.cases) {
            for (const k of reqCase) {
              if (!(k in c)) allErrors.push(`${c?.id || s}: missing required case field '${k}' (suite.schema.json)`);
            }
          }
        }
        allErrors.push(...validateSuiteObject(s, suite));
        const hooksPath = path.join(EVAL_ROOT, s, "hooks.mjs");
        if (existsSync(hooksPath)) {
          try {
            const mod = await import(pathToFileURL(hooksPath).href);
            if (typeof mod.runHook !== "function") {
              allErrors.push(`${s}: hooks.mjs must export function runHook`);
            }
          } catch (err) {
            allErrors.push(`${s}: failed importing hooks.mjs: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
    if (allErrors.length > 0) {
      console.error("Eval suite validation FAILED:\n" + allErrors.join("\n"));
      process.exit(1);
    }
    console.log(`Validated ${selected.length} suite(s) (${selected.length * 10} cases + hooks.mjs): OK`);
    return;
  }

  const outDir = args.outDir || path.join(os.tmpdir(), `anyscreendive-eval-${Date.now()}`);
  mkdirSync(outDir, { recursive: true });
  const allResults = {};
  for (const s of selected) {
    allResults[s] = await runPlatformSuite(s, args);
  }
  writeFileSync(path.join(outDir, "scores.json"), JSON.stringify({ generatedAt: new Date().toISOString(), results: allResults }, null, 2));
  console.log(`Saved eval results to ${path.join(outDir, "scores.json")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
