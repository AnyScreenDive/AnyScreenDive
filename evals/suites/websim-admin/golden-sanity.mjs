#!/usr/bin/env node
// Deterministic non-LLM Golden Sanity Gate for websim-admin (curated 25 + 6 negative anti-gaming checks).
// Drives real headless Chromium against a live WebSim server and invokes the real websimAdminSuite.verifyTask().
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { websimAdminSuite } from "./index.mjs";
import { MOCK_ALLOWED_TASKS } from "./verifiers.mjs";
import { runM12Golden } from "./full-m12-golden.mjs";
import { runM345Golden } from "./full-m345-golden.mjs";
import { ADMIN_AUTO_LOGIN_VALUE, EVAL_AUTO_LOGIN_HEADER } from "./presets.mjs";
import { TERMINAL_SNAPSHOT_EXPR } from "./dom-checks.mjs";
import {
  attachNetworkRecorder,
  clearBrowserCache,
  clickSel,
  evalJs,
  hoverElement,
  installFetchInterceptor,
  launchHeadlessChrome,
  setInputValue,
  sleep,
  waitFor,
  waitText,
} from "./golden-cdp.mjs";
import {
  SELF_SPAWN_PORT,
  clearServerFaults,
  createMockRulesHandler,
  getEvalState,
  installServerFaults,
  nav,
  resetServer,
  spawnTempWebSim,
} from "./golden-helpers.mjs";
import { runCuratedJourney } from "./golden-curated-journeys.mjs";
import { runMultiPortIsolationCheck, runNegativeChecks } from "./golden-negative-checks.mjs";

function parseArgs(argv) {
  const getFlag = (name) => {
    const idx = argv.indexOf(name);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const explicitUrl = getFlag("--base-url") || process.env.WEBSIM_ADMIN_URL || null;
  const taskArg = getFlag("--task");
  const taskIds = taskArg ? taskArg.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  return {
    preset: getFlag("--preset") || "curated",
    baseUrl: explicitUrl ? explicitUrl.replace(/\/+$/, "") : null,
    taskIds,
  };
}

async function runGoldenJourney(task, { baseUrl, cdp, browser, downloadDir, net }) {
  const taskId = task.id;
  const isBrowserMock = task.meta?.mockTarget === "browser" || MOCK_ALLOWED_TASKS.has(taskId);
  let activeAutoHeaders = task.meta?.skipAutoLoginHeader ? {} : { [EVAL_AUTO_LOGIN_HEADER]: task.meta?.autoLoginValue || ADMIN_AUTO_LOGIN_VALUE };
  const initialRules = Array.isArray(task.meta?.mockRules) ? task.meta.mockRules : [];
  let activeRules = isBrowserMock ? initialRules : [];
  let serverFaultInstalled = false;
  if (!isBrowserMock && initialRules.length > 0) {
    await installServerFaults(baseUrl, initialRules);
    serverFaultInstalled = true;
  }
  let mockCtrl = createMockRulesHandler(activeRules, activeAutoHeaders);
  let customHandler = null;
  const detachFetch = await installFetchInterceptor(cdp, async (params, ctrl) => {
    if (customHandler) return customHandler(params, ctrl);
    return mockCtrl.handler(params, ctrl);
  });

  const makeExec = (obj, toolNames = ["run_skydive_case"]) => ({
    assistantText: JSON.stringify(obj),
    toolCalls: toolNames.map((name, i) => ({ id: `${taskId}-${i}`, name })),
  });
  const prepState = {
    baseUrl,
    startedAtMs: Date.now(),
    downloadDir,
    goldenMode: true,
    mockInstalled: isBrowserMock && initialRules.length > 0,
    serverFaultInstalled,
  };

  try {
    const fullMatch = /^WS-F(\d+)$/.exec(taskId);
    if (fullMatch) {
      const num = Number(fullMatch[1]);
      const env = {
        cdp,
        browser,
        baseUrl,
        downloadDir,
        getRequests: () => net.getRequests(),
        clearRequests: () => net.clear(),
        setAutoLogin: async (val) => {
          activeAutoHeaders = val ? { [EVAL_AUTO_LOGIN_HEADER]: String(val) } : {};
          mockCtrl = createMockRulesHandler(activeRules, activeAutoHeaders);
        },
        installMockRules: async (arg) => {
          if (typeof arg === "function") {
            customHandler = arg;
          } else {
            customHandler = null;
            const list = Array.isArray(arg) ? arg : [];
            if (isBrowserMock) {
              activeRules = list;
              mockCtrl = createMockRulesHandler(activeRules, activeAutoHeaders);
              prepState.mockInstalled = list.length > 0;
            } else {
              activeRules = [];
              mockCtrl = createMockRulesHandler([], activeAutoHeaders);
              if (list.length > 0) {
                await installServerFaults(baseUrl, list);
                prepState.serverFaultInstalled = true;
              } else {
                await clearServerFaults(baseUrl);
                prepState.serverFaultInstalled = false;
              }
            }
          }
        },
        navigateAndWait: (url) => nav(cdp, url),
        setInputValue: (sel, val) => setInputValue(cdp, sel, val),
        clickSel: (sel) => clickSel(cdp, sel),
        hoverElement: (sel) => hoverElement(cdp, sel),
        waitText: (needle, ms) => waitText(cdp, needle, ms),
        waitFor,
        evalJs: (expr, awaitPromise) => evalJs(cdp, expr, awaitPromise),
        sleep,
      };
      const out = num <= 34 ? await runM12Golden(task, env) : await runM345Golden(task, env);
      const toolNames = Array.isArray(out.extraToolCalls)
        ? out.extraToolCalls
        : (out.extraSkydiveCalls === 0 ? [] : ["run_skydive_case"]);
      return {
        exec: {
          assistantText: String(out.assistantText || ""),
          outcome: out.outcome || "pass",
          toolCalls: toolNames.map((name, i) => ({ id: `${taskId}-${i}`, name })),
        },
        prepState,
      };
    }
    return await runCuratedJourney(taskId, {
      baseUrl,
      cdp,
      browser,
      downloadDir,
      prepState,
      makeExec,
      disableMock: () => mockCtrl.disable(),
      setCustomHandler: (fn) => { customHandler = fn; },
      getActiveAutoHeaders: () => activeAutoHeaders,
    });
  } finally {
    const browserMockSummary = mockCtrl.getMockSummary();
    if (prepState.serverFaultInstalled) {
      if (browserMockSummary.totalRules !== 0) {
        throw new Error(`Expected browser page_diagnostics.mockSummary.totalRules === 0 on server-fault task ${taskId}, got ${browserMockSummary.totalRules}`);
      }
      prepState.pageDiag = { mockSummary: browserMockSummary };
    } else if (task.meta?.expectedMockHits && !customHandler) {
      prepState.pageDiag = { mockSummary: browserMockSummary };
    }
    await detachFetch();
  }
}

async function main() {
  const { preset, baseUrl: requestedUrl, taskIds } = parseArgs(process.argv.slice(2));
  let tempServer = null;
  const baseUrl = requestedUrl || (tempServer = await spawnTempWebSim(SELF_SPAWN_PORT)).baseUrl;
  process.env.WEBSIM_ADMIN_URL = baseUrl;
  const goldenResults = [];
  let negResults = [];

  try {
    const allTasks = await websimAdminSuite.listTasks({ preset });
    const tasksById = new Map(allTasks.map((t) => [t.id, t]));
    const wanted = new Set(taskIds);
    const tasks = wanted.size > 0 ? allTasks.filter((t) => wanted.has(t.id.toLowerCase())) : allTasks;
    const downloadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "websim-golden-dl-"));
    const chrome = await launchHeadlessChrome({ downloadDir });

    try {
      const { cdp } = await chrome.newPage();
      const net = attachNetworkRecorder(cdp);
      for (const task of tasks) {
        await resetServer(baseUrl);
        net.clear();
        await cdp.send("Network.clearBrowserCookies");
        await clearBrowserCache(cdp);
        await evalJs(cdp, `try { localStorage.clear(); sessionStorage.clear(); } catch {}`);
        await fsp.rm(downloadDir, { recursive: true, force: true });
        await fsp.mkdir(downloadDir, { recursive: true });
        const started = Date.now();
        try {
          const { exec, prepState } = await runGoldenJourney(task, { baseUrl, cdp, browser: chrome.browser, downloadDir, net });
          prepState.requests = net.getRequests();
          prepState.evalState = await getEvalState(baseUrl);
          prepState.dom = await evalJs(cdp, TERMINAL_SNAPSHOT_EXPR);
          const verify = await websimAdminSuite.verifyTask(task, exec, prepState, {});
          goldenResults.push({ id: task.id, passed: verify.passed, ms: Date.now() - started, reason: verify.reason });
          console.log(`[golden] ${task.id} ${verify.passed ? "PASS" : "FAIL"} (${Date.now() - started}ms) — ${verify.reason}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          goldenResults.push({ id: task.id, passed: false, ms: Date.now() - started, reason: msg });
          console.log(`[golden] ${task.id} ERROR (${Date.now() - started}ms) — ${msg}`);
        }
      }
      net.detach();
      await cdp.close();
    } finally {
      await chrome.close();
      await fsp.rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }

    negResults = await runNegativeChecks(tasksById);
    if (preset === "full") negResults.push(await runMultiPortIsolationCheck());
    for (const n of negResults) console.log(`[negative] ${n.name} ${n.ok ? "PASS" : "FAIL"} — ${n.detail}`);
  } finally {
    if (tempServer) await tempServer.close();
  }

  const gPassed = goldenResults.filter((r) => r.passed).length;
  const nPassed = negResults.filter((r) => r.ok).length;
  console.log(`\nSummary: Golden ${gPassed}/${goldenResults.length}, Negative & Isolation ${nPassed}/${negResults.length}`);
  if (gPassed !== goldenResults.length || nPassed !== negResults.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`GOLDEN SANITY FATAL: ${err.message}`);
  process.exit(1);
});
