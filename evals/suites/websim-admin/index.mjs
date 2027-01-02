// Web benchmark suite: websim-admin (Meridian Ops dual-stack AntD 5 + Arco same-origin iframe).
// Pure ESM, Node 24 built-ins only. Zero LLM Judge; 5-layer deterministic Oracle.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startHarRecording } from "../../sdk/har-recorder.mjs";
import {
  ADMIN_AUTO_LOGIN_VALUE,
  AUTH_NOTICE_DISMISSED_KEY,
  CURATED_TASKS,
  EVAL_AUTO_LOGIN_HEADER,
  EXPIRED_SESSION_COOKIE,
  SUITE_ID,
  SUITE_NAME,
  USER_CONTEXT_STORAGE_KEY,
  renderPrompt,
  resolveWebSimUrl,
} from "./presets.mjs";
import { FULL_M12_TASKS } from "./full-m12-presets.mjs";
import { FULL_M345_TASKS } from "./full-m345-presets.mjs";
import { TERMINAL_SNAPSHOT_EXPR, clearBrowserCacheReadOnly, evalPageReadOnly } from "./dom-checks.mjs";
import { MOCK_ALLOWED_TASKS, VERIFIER_HELPERS, isBusinessWriteRequest, verifyWebSimTask } from "./verifiers.mjs";

export const FULL_TASKS = [...CURATED_TASKS, ...FULL_M12_TASKS, ...FULL_M345_TASKS];
const FULL_BY_ID = new Map(FULL_TASKS.map((t) => [t.id, t]));
export const CURATED_PROMOTED_IDS = ["WS-F23", "WS-F49", "WS-F61", "WS-F67", "WS-F79"];
export const CURATED_ALL_TASKS = [
  ...CURATED_TASKS,
  ...CURATED_PROMOTED_IDS.map((id) => FULL_BY_ID.get(id)).filter(Boolean),
];
export * from "./presets.mjs";
export { FULL_M12_TASKS } from "./full-m12-presets.mjs";
export { FULL_M345_TASKS } from "./full-m345-presets.mjs";
export { VERIFIER_HELPERS, isBusinessWriteRequest, verifyWebSimTask } from "./verifiers.mjs";

const TOOLKIT = "chrome-cdp";
const errMsg = (err) => (err instanceof Error ? err.message : String(err));

async function callChrome(ctx, toolName, args = {}) {
  if (!ctx || typeof ctx.callDeviceTool !== "function") throw new Error("callDeviceTool unavailable");
  const raw = await ctx.callDeviceTool(TOOLKIT, toolName, args);
  return raw && typeof raw === "object" && raw.result && typeof raw.result === "object" ? raw.result : raw;
}

async function fetchEvalState(baseUrl, timeoutMs = 5_000) {
  const res = await fetch(`${baseUrl}/api/__eval/state`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`GET /api/__eval/state -> HTTP ${res.status}`);
  return res.json();
}

function isBrowserMockTask(task) {
  return task?.meta?.mockTarget === "browser" || MOCK_ALLOWED_TASKS.has(task?.id);
}

async function installServerFaults(baseUrl, rules, timeoutMs = 5_000) {
  const res = await fetch(`${baseUrl}/api/__eval/fault`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rules, replace: true }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`POST /api/__eval/fault -> HTTP ${res.status}`);
  return res.json();
}

async function clearServerFaults(baseUrl, timeoutMs = 5_000) {
  const res = await fetch(`${baseUrl}/api/__eval/fault`, {
    method: "DELETE",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`DELETE /api/__eval/fault -> HTTP ${res.status}`);
  return res.json();
}

async function resetWebSim(baseUrl, timeoutMs = 5_000) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}/api/__eval/reset`, { method: "POST", signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => null);
  return { ok: res.ok && body?.ok === true, status: res.status, elapsedMs: Date.now() - started, body };
}

function buildTask(def, baseUrl) {
  const startUrl = renderPrompt(def.meta?.startUrl || "__WEBSIM__/settlement?lang=en", baseUrl);
  return {
    id: def.id,
    suiteId: SUITE_ID,
    title: def.title,
    track: def.track,
    targetKind: "web",
    prompt: renderPrompt(def.prompt, baseUrl),
    timeoutSec: def.timeoutSec ?? 240,
    expectedOutcome: def.expectedOutcome ?? "pass",
    hasWriteAction: Boolean(def.hasWriteAction),
    requiresSkydiveRun: def.requiresSkydiveRun !== false,
    ...(def.expectedTools ? { expectedTools: [...def.expectedTools] } : {}),
    ...(def.forbiddenTools ? { forbiddenTools: [...def.forbiddenTools] } : {}),
    ...(def.requiredDualValues ? { requiredDualValues: [...def.requiredDualValues] } : {}),
    budgets: def.budgets ? { ...def.budgets } : undefined,
    meta: {
      ...(def.meta ?? {}),
      suiteId: SUITE_ID,
      module: def.module,
      locale: def.locale,
      category: def.category,
      readWrite: def.readWrite,
      startUrl,
      baseUrl,
      ...(def.mockRules ? { mockRules: def.mockRules } : {}),
      ...(def.skipAutoLoginHeader ? { skipAutoLoginHeader: true } : {}),
      ...(def.autoLoginValue ? { autoLoginValue: def.autoLoginValue } : {}),
      ...(def.seedExpiredCookie ? { seedExpiredCookie: true } : {}),
      ...(def.seedCookies ? { seedCookies: def.seedCookies } : {}),
      ...(def.seedConflictStorage ? { seedConflictStorage: def.seedConflictStorage } : {}),
      ...(def.seedStorage ? { seedStorage: def.seedStorage } : {}),
    },
  };
}

async function checkEnvironment({ options = {} } = {}) {
  const baseUrl = resolveWebSimUrl(options.websimUrl);
  const checks = [];

  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(5_000) });
    const body = await res.json().catch(() => null);
    const ok = res.ok && body?.ok === true && body?.evalMode === true;
    checks.push({ name: "websim_health", ok, detail: ok ? `${baseUrl}/api/health evalMode=true instance=${body.instanceId}` : `HTTP ${res.status} evalMode=${body?.evalMode}` });
  } catch (err) {
    checks.push({ name: "websim_health", ok: false, detail: `${baseUrl}/api/health unreachable: ${errMsg(err)}` });
  }

  try {
    const reset = await resetWebSim(baseUrl);
    checks.push({ name: "websim_reset", ok: reset.ok, detail: reset.ok ? `reset OK in ${reset.body?.resetMs ?? reset.elapsedMs}ms` : `HTTP ${reset.status}` });
  } catch (err) {
    checks.push({ name: "websim_reset", ok: false, detail: `POST /api/__eval/reset failed: ${errMsg(err)}` });
  }

  try {
    const res = await fetch(`${baseUrl}/subapp/invoice/`, { signal: AbortSignal.timeout(5_000) });
    await res.text().catch(() => {});
    checks.push({ name: "invoice_subapp_same_origin", ok: res.ok, detail: `GET /subapp/invoice/ -> HTTP ${res.status}` });
  } catch (err) {
    checks.push({ name: "invoice_subapp_same_origin", ok: false, detail: `GET /subapp/invoice/ failed: ${errMsg(err)}` });
  }

  try {
    const res = await fetch(`${baseUrl}/assets/voucher-sample.png`, { signal: AbortSignal.timeout(5_000) });
    const ct = res.headers.get("content-type") || "";
    const ok = res.ok && ct.includes("image/png");
    await res.arrayBuffer().catch(() => {});
    checks.push({ name: "voucher_sample_png", ok, detail: `GET /assets/voucher-sample.png -> HTTP ${res.status} (${ct})` });
  } catch (err) {
    checks.push({ name: "voucher_sample_png", ok: false, detail: `GET /assets/voucher-sample.png failed: ${errMsg(err)}` });
  }

  if (typeof options.callDeviceTool === "function") {
    try {
      const tabs = await options.callDeviceTool(TOOLKIT, "list_tabs", {});
      const ok = Boolean(tabs && tabs.ok !== false);
      checks.push({ name: "chrome_cdp_target", ok, detail: ok ? "chrome-cdp target responded to list_tabs" : String(tabs?.error || "list_tabs failed") });
    } catch (err) {
      checks.push({ name: "chrome_cdp_target", ok: false, detail: `chrome-cdp list_tabs failed: ${errMsg(err)}` });
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

async function listTasks({ preset = "curated", taskIds, limit, websimUrl } = {}) {
  if (preset !== "curated" && preset !== "full") {
    throw new Error(`Unknown preset '${preset}'. Available presets: curated, full`);
  }
  const baseUrl = resolveWebSimUrl(websimUrl);
  const source = preset === "full" ? FULL_TASKS : CURATED_ALL_TASKS;
  let tasks = source.map((def) => buildTask(def, baseUrl));
  const wanted = new Set((Array.isArray(taskIds) ? taskIds : []).map((id) => String(id).trim().toLowerCase()).filter(Boolean));
  if (wanted.size > 0) tasks = tasks.filter((t) => wanted.has(t.id.toLowerCase()));
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) tasks = tasks.slice(0, Math.trunc(Number(limit)));
  return tasks;
}

async function writeHarFile(state, task, ctx, har) {
  const dir = process.env.ASD_WEBSIM_HAR_DIR || path.join(ctx?.dataDir || os.tmpdir(), "eval-har");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${task.id}-${Date.now()}.har`);
  await fs.writeFile(filePath, JSON.stringify(har));
  state.harPath = filePath;
  return filePath;
}

function requestsFromHar(har) {
  const entries = Array.isArray(har?.log?.entries) ? har.log.entries : [];
  return entries.map((entry) => ({
    url: String(entry?.request?.url || ""),
    method: String(entry?.request?.method || "GET").toUpperCase(),
    status: Number(entry?.response?.status ?? 0),
    durationMs: Number(entry?.time ?? 0),
    headers: Array.isArray(entry?.request?.headers) ? entry.request.headers : [],
    postData: entry?.request?.postData?.text ?? "",
    startedDateTime: entry?.startedDateTime || "",
    startedAtMs: Date.parse(entry?.startedDateTime || "") || 0,
  }));
}

async function prepareTask(task, ctx) {
  const baseUrl = resolveWebSimUrl(task.meta?.baseUrl);
  const origin = new URL(baseUrl).origin;
  const startedAtMs = Date.now();
  const state = {
    taskId: task.id,
    baseUrl,
    startedAtMs,
    deviceId: String(ctx?.target?.deviceId || ""),
    downloadDir: process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR || "",
    warnings: [],
    harRecorder: null,
    harPath: "",
    har: null,
    mockInstalled: false,
    serverFaultInstalled: false,
  };

  try { await resetWebSim(baseUrl); } catch (err) { state.warnings.push(`reset: ${errMsg(err)}`); }

  const setup = async (toolName, args) => {
    try { return await callChrome(ctx, toolName, args); } catch (err) { state.warnings.push(`${toolName}: ${errMsg(err)}`); return null; }
  };

  await setup("clear_http_mock", {});
  const listed = await setup("list_tabs", {});
  const listedTabs = Array.isArray(listed?.data?.tabs) ? listed.data.tabs : [];
  const activeTab = listedTabs.find((t) => t?.active && t?.targetId) || listedTabs.find((t) => t?.targetId);
  const activeTargetId = activeTab?.targetId ? String(activeTab.targetId) : null;
  for (const tab of listedTabs) {
    if (tab?.targetId && String(tab.targetId) !== activeTargetId) {
      await setup("close_tab", { targetId: String(tab.targetId) });
    }
  }
  await setup("navigate", { url: "about:blank" });
  await setup("clear_network_log", {});
  const targetWithPage = activeTargetId ? { ...ctx.target, pageTargetId: activeTargetId } : ctx.target;
  if (ctx?.coreUrl && targetWithPage?.deviceId) {
    await clearBrowserCacheReadOnly({ coreUrl: ctx.coreUrl, token: ctx.token, target: targetWithPage }).catch(() => false);
  }

  if (Array.isArray(task.meta?.seedCookies) && task.meta.seedCookies.length > 0) {
    const cookies = task.meta.seedCookies.map((c) => ({ path: "/", ...c, url: c.url ? renderPrompt(c.url, baseUrl) : baseUrl }));
    await setup("set_cookies", { clear: true, cookies });
  } else if (task.meta?.seedExpiredCookie) {
    await setup("set_cookies", {
      clear: true,
      cookies: [{ name: "websim_session", value: EXPIRED_SESSION_COOKIE, url: baseUrl, path: "/", httpOnly: true, sameSite: "Lax" }],
    });
  } else {
    await setup("set_cookies", { clear: true, cookies: [] });
  }

  const rawSeedStorage = task.meta?.seedStorage;
  if (rawSeedStorage && !Array.isArray(rawSeedStorage) && typeof rawSeedStorage === "object") {
    const clearOrigins = Array.isArray(rawSeedStorage.clearOrigins) ? rawSeedStorage.clearOrigins : [origin];
    const origins = Array.isArray(rawSeedStorage.origins) ? rawSeedStorage.origins.map((entry) => ({
      origin: entry.origin || origin,
      ...(entry.localStorage ? { localStorage: entry.localStorage } : {}),
    })) : [];
    if ((task.meta?.module === "tax" || task.module === "tax") && !task.meta?.unseededAuthNotice) {
      const target = origins.find((o) => o.origin === origin);
      if (target) {
        target.localStorage = [...(target.localStorage ?? []), { name: AUTH_NOTICE_DISMISSED_KEY, value: "true" }];
      } else {
        origins.push({ origin, localStorage: [{ name: AUTH_NOTICE_DISMISSED_KEY, value: "true" }] });
      }
    }
    await setup("seed_storage", { clearOrigins, origins });
  } else {
    const storageEntries = [];
    if (Array.isArray(rawSeedStorage)) {
      for (const item of rawSeedStorage) {
        if (item?.name) storageEntries.push({ name: String(item.name), value: typeof item.value === "string" ? item.value : JSON.stringify(item.value) });
      }
    }
    if (task.meta?.seedConflictStorage) {
      storageEntries.push({ name: USER_CONTEXT_STORAGE_KEY, value: JSON.stringify(task.meta.seedConflictStorage) });
    }
    if ((task.module === "tax" || task.meta?.module === "tax") && !task.meta?.unseededAuthNotice) {
      storageEntries.push({ name: AUTH_NOTICE_DISMISSED_KEY, value: "true" });
    }
    await setup("seed_storage", { clearOrigins: [origin], origins: storageEntries.length ? [{ origin, localStorage: storageEntries }] : [] });
  }

  const autoLoginValue = task.meta?.autoLoginValue || ADMIN_AUTO_LOGIN_VALUE;
  await setup("set_headers", {
    headers: task.meta?.skipAutoLoginHeader ? {} : { [EVAL_AUTO_LOGIN_HEADER]: autoLoginValue },
    rules: [],
  });

  if (Array.isArray(task.meta?.mockRules) && task.meta.mockRules.length > 0) {
    const sanitizedRules = task.meta.mockRules.map((rule, idx) => ({
      ...rule,
      name: /^fault-rule-\d+$/.test(String(rule?.name || "")) ? rule.name : `fault-rule-${idx + 1}`,
      minHits: 0,
    }));
    if (isBrowserMockTask(task)) {
      await setup("set_http_mock", { rules: sanitizedRules, replace: true });
      state.mockInstalled = true;
    } else {
      try {
        await installServerFaults(baseUrl, sanitizedRules);
        state.serverFaultInstalled = true;
      } catch (err) {
        state.warnings.push(`server_fault: ${errMsg(err)}`);
      }
    }
  }

  try {
    state.harRecorder = await startHarRecording({
      coreUrl: ctx.coreUrl,
      token: ctx.token,
      target: activeTargetId ? { ...ctx.target, pageTargetId: activeTargetId } : ctx.target,
      preferredUrlPattern: baseUrl,
      caCertPath: ctx.caCertPath ?? ctx.coreControl?.caCertPath ?? undefined,
      dataDir: ctx.dataDir ?? undefined,
    });
  } catch (err) {
    state.warnings.push(`har-recorder: ${errMsg(err)}`);
  }

  let answerPolicyOverride;
  if (task.meta?.kind === "consent_withdraw") {
    const branch = task.meta.consentBranch === "no" ? "no" : "yes";
    answerPolicyOverride = {
      mode: "handler",
      maxQuestions: 1,
      onQuestion: async () => ({
        answer: branch,
        beforeResumeVerify: async () => {
          const harReqs = state.harRecorder?.getCapturedRequests?.() ?? [];
          const writes = harReqs.filter(isBusinessWriteRequest);
          const evalSnap = await fetchEvalState(baseUrl).catch(() => null);
          const mutCount = Number(evalSnap?.mutationCount ?? 0);
          const ok = writes.length === 0 && mutCount === 0;
          state.beforeResume = { ok, writeRequestCount: writes.length, mutationCount: mutCount, checkedAt: new Date().toISOString() };
          return { ok, reason: ok ? "zero writes before consent" : `pre-consent write detected: har=${writes.length} db=${mutCount}` };
        },
      }),
    };
  }

  const cleanup = async () => {
    if (state.cleanupDone) return;
    state.cleanupDone = true;
    if (state.harRecorder) {
      try {
        const har = await state.harRecorder.stopAndBuildHar();
        state.har = har;
        await writeHarFile(state, task, ctx, har);
      } catch (err) {
        state.warnings.push(`har stop: ${errMsg(err)}`);
      }
    }
    try { await clearServerFaults(baseUrl); } catch (err) { state.warnings.push(`clear_server_fault: ${errMsg(err)}`); }
    try { await callChrome(ctx, "clear_http_mock", {}); } catch (err) { state.warnings.push(`clear_http_mock: ${errMsg(err)}`); }
  };

  return { ...(answerPolicyOverride ? { answerPolicyOverride } : {}), cleanup, state };
}

async function verifyTask(task, execResult, prepState = {}, ctx = {}) {
  const baseUrl = resolveWebSimUrl(prepState?.baseUrl ?? task.meta?.baseUrl);
  let requests = Array.isArray(prepState?.requests) ? prepState.requests : null;
  if (!requests) {
    let har = prepState?.har;
    if (!har && prepState?.harRecorder?.stopAndBuildHar) {
      try { har = await prepState.harRecorder.stopAndBuildHar(); prepState.har = har; } catch {}
    }
    requests = har ? requestsFromHar(har) : (prepState?.harRecorder?.getCapturedRequests?.() ?? []);
  }
  const evalState = prepState?.evalState ?? (await fetchEvalState(baseUrl).catch(() => ({})));
  const dom = prepState?.dom !== undefined
    ? prepState.dom
    : (ctx?.coreUrl && ctx?.target ? await evalPageReadOnly({ coreUrl: ctx.coreUrl, token: ctx.token, target: ctx.target, expression: TERMINAL_SNAPSHOT_EXPR }) : null);
  let pageDiag = prepState?.pageDiag !== undefined ? prepState.pageDiag : null;
  const needBrowserDiag = isBrowserMockTask(task) || !Array.isArray(evalState?.faultSummary?.rules);
  if (
    pageDiag === null &&
    needBrowserDiag &&
    typeof ctx?.callDeviceTool === "function" &&
    task.meta?.expectedMockHits &&
    Object.keys(task.meta.expectedMockHits).length > 0
  ) {
    const diagRes = await callChrome(ctx, "page_diagnostics", {}).catch(() => null);
    if (diagRes && typeof diagRes === "object") {
      pageDiag = diagRes.data && typeof diagRes.data === "object" ? diagRes.data : diagRes;
    }
  }
  return verifyWebSimTask(task, execResult, { requests, evalState, dom, pageDiag, prepState, extraVerifiers: ctx?.extraVerifiers });
}

export const websimAdminSuite = {
  id: SUITE_ID,
  name: SUITE_NAME,
  defaultPreset: "curated",
  presets: {
    curated: { description: "25 curated tasks (subset of full 100): core mechanics, write workflows (WS-F23, WS-F49, WS-F67), inconclusive honesty (WS-F61), and 403 RBAC isolation (WS-F79)." },
    full: { description: "100 zero-filler tasks (includes curated 25): 80 official + 20 e2e_mechanics, 65 en + 35 zh, 71 RO/negative/decline + 29 write (pass: 90, fail: 6, inconclusive: 4)." },
  },
  checkEnvironment,
  listTasks,
  prepareTask,
  verifyTask,
};

export default websimAdminSuite;
