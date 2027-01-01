#!/usr/bin/env node
/**
 * AnyScreenDive Unified 30-Case Cross-Platform Evaluation Runner.
 * Zero transport mocks: runs real tasks against AnyScreenDive Core HTTP API,
 * inspects real Pi JSONL sessions and Skydive run artifacts, and scores every
 * case on the 100-point 4-dimension rubric in `evals/SCORING_RUBRIC.md`.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  DEFAULT_MAX_NON_DELAYED_STEP_MS,
  detectDeviceBusyCascade,
  inspectInterruptedSummary,
  inspectStepLatencies,
  scoreCaseResult,
} from "./eval-metrics.mjs";

export {
  DEFAULT_MAX_NON_DELAYED_STEP_MS,
  detectDeviceBusyCascade,
  scoreCaseResult,
  inspectInterruptedSummary,
  inspectStepLatencies,
};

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
    useCli: false,
    cliBin: process.env.ANYSCREENDIVE_CLI_BIN || "",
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
    else if ((a === "--out-dir" || a === "--out") && v) { out.outDir = v; i += 1; }
    else if (a === "--use-cli") { out.useCli = true; }
    else if (a === "--cli-bin" && v) { out.cliBin = v; out.useCli = true; i += 1; }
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
    const ag = c.antiGamingChecks || {};
    if (ag.maxNonDelayedStepMs !== undefined && (typeof ag.maxNonDelayedStepMs !== "number" || ag.maxNonDelayedStepMs < 500 || ag.maxNonDelayedStepMs > 10000)) {
      errors.push(`${c.id}: invalid antiGamingChecks.maxNonDelayedStepMs`);
    }
    if (ag.requiredDualValues !== undefined) {
      if (!Array.isArray(ag.requiredDualValues) || ag.requiredDualValues.some((p) => !Array.isArray(p) || p.length !== 2 || !p[0] || !p[1])) {
        errors.push(`${c.id}: antiGamingChecks.requiredDualValues must be [expected, observed][]`);
      }
    }
    if (ag.viewportInvariant !== undefined) {
      const vi = ag.viewportInvariant;
      if (!vi || typeof vi.width !== "number" || typeof vi.height !== "number") {
        errors.push(`${c.id}: invalid antiGamingChecks.viewportInvariant`);
      }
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
  return textOnly.map((part) => (typeof part.text === "string" ? part.text : JSON.stringify(part))).join("\n");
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
    errorCodes: [],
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
      const errCode = msg.details?.errorCode || msg.details?.error;
      if (typeof errCode === "string" && errCode) out.errorCodes.push(errCode);
      if (!isExpectedAssertionVerdict && (msg.isError || msg.details?.ok === false)) {
        out.toolErrorCount += 1;
      }
    }
  }
  return out;
}

export function inspectSkydiveRun(dataDir, runId, maxNonDelayedStepMs = DEFAULT_MAX_NON_DELAYED_STEP_MS) {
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
    hasWebForensics: false,
    stepLatencies: { maxActionMs: 0, slowSteps: [], totalMeasured: 0 },
  };
  if (!dataDir || !runId) return out;
  const candidates = [path.join(dataDir, "skydive-runs", runId), path.join(dataDir, "runs", runId)];
  const runDir = candidates.find((d) => existsSync(path.join(d, "summary.json")));
  if (!runDir) return out;
  const summaryPath = path.join(runDir, "summary.json");
  out.found = true;
  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  out.outcome = summary.outcome || (summary.passed === true ? "pass" : summary.passed === false ? "fail" : null);
  const rawStages = Array.isArray(summary.stages) ? summary.stages : [];
  const stages = rawStages.filter((s) => s && s.status !== "skipped" && s.isSuperseded !== true);
  out.totalStages = stages.length;
  out.passedStages = stages.filter(
    (s) => s.outcome === "pass" || s.status === "pass" || s.passed === true || s.audit?.ok === true,
  ).length;
  out.totalSteps = Number(summary.meta?.total_steps ?? summary.total_steps ?? summary.steps ?? 0);
  out.totalTokens = Number(summary.meta?.total_tokens ?? summary.tokens?.total ?? summary.total_tokens ?? 0);
  out.mockHits = Number(summary.mock_hits ?? summary.mockSummary?.hits ?? 0);
  out.hasWebForensics = Boolean(summary.web_forensics ?? summary.meta?.web_forensics);
  out.stepLatencies = inspectStepLatencies(runDir, maxNonDelayedStepMs);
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

export async function captureViewportTelemetry(ctx, testCase) {
  const inv = testCase?.antiGamingChecks?.viewportInvariant;
  if (!inv) return null;
  try {
    if (ctx.pluginId === "chrome-cdp") {
      const pid = encodeURIComponent(ctx.pluginId);
      const did = encodeURIComponent(ctx.deviceId);
      let res = await coreRequest(ctx, "POST", `/api/v1/devices/${pid}/${did}/tools/chrome-cdp/page_diagnostics`, { args: {} });
      if (res.status === 404) {
        res = await coreRequest(ctx, "POST", `/api/v1/devices/${pid}/${did}/tools/invoke`, {
          toolkitId: "chrome-cdp",
          toolName: "page_diagnostics",
          args: {},
        });
      }
      const data = res.json?.data || res.json;
      const vp = data?.viewport;
      if (vp && Number.isFinite(Number(vp.width)) && Number.isFinite(Number(vp.height))) {
        return {
          width: Number(vp.width),
          height: Number(vp.height),
          ...(typeof data.hasFocus === "boolean" ? { hasFocus: data.hasFocus } : {}),
        };
      }
      return null;
    }
    const devRes = await coreRequest(ctx, "GET", "/api/v1/devices");
    const list = Array.isArray(devRes.json?.devices) ? devRes.json.devices : [];
    const dev = list.find((d) => d.pluginId === ctx.pluginId && d.id === ctx.deviceId);
    if (!dev) return null;
    const width = Number(dev.capabilities?.logicalWidth ?? dev.capabilities?.nativeWidth ?? dev.meta?.viewportWidth ?? NaN);
    const height = Number(dev.capabilities?.logicalHeight ?? dev.capabilities?.nativeHeight ?? dev.meta?.viewportHeight ?? NaN);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    return { width, height, ...(inv.requireFocus ? { hasFocus: true } : {}) };
  } catch {
    return null;
  }
}

export function resolveCliInvocation(cliBin) {
  const explicit = String(cliBin || "").trim();
  if (explicit) {
    return explicit.endsWith(".mjs") || explicit.endsWith(".js")
      ? { cmd: process.execPath, prefixArgs: [explicit] }
      : { cmd: explicit, prefixArgs: [] };
  }
  const repoCli = path.resolve(EVAL_ROOT, "..", "core", "dist", "cli.mjs");
  if (existsSync(repoCli)) {
    return { cmd: process.execPath, prefixArgs: [repoCli] };
  }
  return { cmd: "anyscreendive", prefixArgs: [] };
}

export async function runCliJson(cliBin, cliArgs, { dataDir, coreUrl, timeoutMs = 180_000 } = {}) {
  const { cmd, prefixArgs } = resolveCliInvocation(cliBin);
  const env = { ...process.env };
  if (dataDir) env.ANYSCREENDIVE_DATA_DIR = dataDir;
  if (coreUrl) {
    try {
      const parsed = new URL(coreUrl);
      if (parsed.port) env.ANYSCREENDIVE_PORT = parsed.port;
    } catch {}
  }
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...prefixArgs, ...cliArgs], {
      env,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { exitCode: 0, json, stdout, stderr };
  } catch (err) {
    const stdout = typeof err?.stdout === "string" ? err.stdout : "";
    const stderr = typeof err?.stderr === "string" ? err.stderr : "";
    const exitCode = Number.isInteger(err?.code) ? err.code : 1;
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { exitCode, json, stdout, stderr };
  }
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
      let post = { ok: false, status: 0, json: null, text: "" };
      let taskId = "";
      let finalTask = {};
      if (args.useCli) {
        const startRes = await runCliJson(
          args.cliBin,
          [
            "task", "run",
            "--plugin", suite.pluginId,
            "--device", ctx.deviceId,
            "--session-id", evalSessionId,
            "--prompt", prompt,
            "--timeout", String(testCase.timeoutSec),
            "--async",
            "--json",
          ],
          { dataDir, coreUrl: ctx.coreUrl, timeoutMs: 30_000 },
        );
        post = {
          ok: startRes.exitCode === 0,
          status: startRes.exitCode === 0 ? 202 : (startRes.json?.errorCode === "DEVICE_BUSY" ? 409 : 500),
          json: startRes.json,
          text: startRes.stdout || startRes.stderr,
        };
        taskId = startRes.json?.taskId || startRes.json?.task?.taskId || "";
        finalTask = startRes.json?.task || startRes.json || {};
        const deadline = started + testCase.timeoutSec * 1000;
        while (taskId && Date.now() < deadline) {
          const pollRes = await runCliJson(
            args.cliBin,
            ["task", "status", "--plugin", suite.pluginId, "--device", ctx.deviceId, "--task-id", taskId, "--json"],
            { dataDir, coreUrl: ctx.coreUrl, timeoutMs: 15_000 },
          );
          const task = pollRes.json?.task || (Array.isArray(pollRes.json?.tasks) ? pollRes.json.tasks[0] : null);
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
          await runCliJson(
            args.cliBin,
            ["task", "stop", "--plugin", suite.pluginId, "--device", ctx.deviceId, "--session-id", finalTask.sessionId || evalSessionId, "--json"],
            { dataDir, coreUrl: ctx.coreUrl, timeoutMs: 15_000 },
          );
        }
      } else {
        post = await coreRequest(ctx, "POST", "/api/v1/tasks", {
          pluginId: suite.pluginId,
          deviceId: ctx.deviceId,
          sessionId: evalSessionId,
          prompt,
          interactionMode: "non_interactive",
        });
        taskId = post.json?.taskId || post.json?.task?.taskId;
        finalTask = post.json?.task || post.json || {};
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
      }
      const wallSec = Number(((Date.now() - started) / 1000).toFixed(2));
      const viewportTelemetry = await captureViewportTelemetry(ctx, testCase);
      const cleanAfterHookOk =
        typeof hooksMod.verifyCleanState === "function" ? Boolean(await hooksMod.verifyCleanState(testCase, ctx)) : true;
      for (const h of testCase.afterHooks || []) {
        await hooksMod.runHook(h, ctx);
      }

      const resolvedSessionId = finalTask.sessionId || post.json?.sessionId || evalSessionId;
      const pi = inspectPiSession(dataDir, resolvedSessionId);
      const runId = finalTask.runId || pi.skydiveRunIds.at(-1) || "";
      const maxStepMs = testCase.antiGamingChecks?.maxNonDelayedStepMs ?? DEFAULT_MAX_NON_DELAYED_STEP_MS;
      const skydive = inspectSkydiveRun(dataDir, runId, maxStepMs);
      const summaryText = String(
        finalTask.assistantText ||
          pi.lastAssistantText ||
          finalTask.summary ||
          finalTask.output ||
          finalTask.error ||
          "",
      );
      const actualOutcome = testCase.requiresSkydiveRun
        ? (skydive.outcome || "inconclusive")
        : (finalTask.status === "completed" ? "pass" : "fail");
      const deviceBusyCascade = detectDeviceBusyCascade({
        taskResponse: { ...finalTask, httpStatus: post.status },
        pi,
        summaryText,
      });
      const rawResult = {
        completed: finalTask.status === "completed",
        actualOutcome,
        wallSec,
        summaryText,
        sessionId: resolvedSessionId,
        runId: runId || null,
        cleanAfterHookOk,
        deviceBusyCascade,
        ...(viewportTelemetry ? { viewportTelemetry } : {}),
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
    const tier2Path = path.join(EVAL_ROOT, "tier2", "suites.json");
    if (existsSync(tier2Path)) {
      try {
        const tier2 = JSON.parse(readFileSync(tier2Path, "utf8"));
        if (!Array.isArray(tier2.suites) || tier2.suites.length === 0) {
          allErrors.push("tier2/suites.json: suites must be a non-empty array");
        }
      } catch (err) {
        allErrors.push(`tier2/suites.json: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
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
