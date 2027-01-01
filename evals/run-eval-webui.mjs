#!/usr/bin/env node
/**
 * AnyScreenDive Live WebUI Evaluation Driver (`evals/run-eval-webui.mjs`).
 *
 * Drives the 30-case evaluation suites directly through the real AnyScreenDive
 * WebUI in Chromium (bootstrap auth -> device stage -> live chat composer ->
 * live mid-stream monitoring -> RunCard/AG-UI/reload verification), capturing
 * mid-run and final screenshots plus real browser UX, performance, and
 * stability metrics (FPS, CLS, Long Tasks, JS Heap, TTFT, console/network errors).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  captureViewportTelemetry,
  coreRequest,
  DEFAULT_MAX_NON_DELAYED_STEP_MS,
  detectDeviceBusyCascade,
  inspectPiSession,
  inspectSkydiveRun,
  loadSuite,
  resolveCoreToken,
  resolveDefaultDataDir,
  scoreCaseResult,
  substituteVars,
  validateSuiteObject,
} from "./run-eval.mjs";

const EVAL_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SUITES = ["chrome", "vnc", "android"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = {
    suite: "chrome",
    cases: "",
    deviceId: "",
    coreUrl: (process.env.ANYSCREENDIVE_CORE_URL || "http://127.0.0.1:19627").replace(/\/+$/, ""),
    token: process.env.ANYSCREENDIVE_TOKEN || "",
    dataDir: process.env.ANYSCREENDIVE_DATA_DIR || "",
    outDir: "",
    headed: false,
    checkReload: true,
    lang: "en",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--suite" && v) { out.suite = v; i += 1; }
    else if (a === "--cases" && v) { out.cases = v; i += 1; }
    else if (a === "--case" && v) { out.cases = v; i += 1; }
    else if (a === "--device-id" && v) { out.deviceId = v; i += 1; }
    else if (a === "--core-url" && v) { out.coreUrl = v.replace(/\/+$/, ""); i += 1; }
    else if (a === "--token" && v) { out.token = v; i += 1; }
    else if (a === "--data-dir" && v) { out.dataDir = v; i += 1; }
    else if (a === "--out-dir" && v) { out.outDir = v; i += 1; }
    else if (a === "--lang" && v) { out.lang = v; i += 1; }
    else if (a === "--headed") { out.headed = true; }
    else if (a === "--no-reload-check") { out.checkReload = false; }
  }
  return out;
}

async function loadPlaywright() {
  const explicit = process.env.PLAYWRIGHT_MODULE_PATH?.trim();
  if (explicit && existsSync(explicit)) {
    const req = createRequire(explicit.endsWith(".json") ? explicit : path.join(explicit, "package.json"));
    return req(explicit.endsWith(".json") ? path.dirname(explicit) : explicit);
  }
  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      return await import(pkg);
    } catch {}
  }
  throw new Error(
    "Playwright is required for WebUI evaluation. Install `playwright` or set PLAYWRIGHT_MODULE_PATH.",
  );
}

async function launchBrowser(pw, headed) {
  const chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error("Playwright chromium export not found");
  const chromeBin = process.env.CHROME_EXECUTABLE_PATH?.trim();
  const opts = { headless: !headed };
  if (chromeBin && existsSync(chromeBin)) {
    return chromium.launch({ ...opts, executablePath: chromeBin });
  }
  try {
    return await chromium.launch({ ...opts, channel: "chrome" });
  } catch {
    return chromium.launch(opts);
  }
}

async function createBootstrapUrl(ctx, redirectTo) {
  const res = await coreRequest(ctx, "POST", "/api/v1/auth/ticket", { redirectTo });
  if (!res.ok || !res.json?.bootstrapPath) {
    throw new Error(`Bootstrap ticket failed (${res.status}): ${res.text}`);
  }
  return `${ctx.coreUrl}${res.json.bootstrapPath}`;
}

async function installPerfObservers(page) {
  await page.addInitScript(() => {
    window.__ASD_EVAL_PERF__ = {
      cls: 0,
      longTasks: 0,
      maxLongTaskMs: 0,
      totalLongTaskMs: 0,
    };
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) window.__ASD_EVAL_PERF__.cls += entry.value || 0;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const d = Number(entry.duration || 0);
          window.__ASD_EVAL_PERF__.longTasks += 1;
          window.__ASD_EVAL_PERF__.totalLongTaskMs += d;
          if (d > window.__ASD_EVAL_PERF__.maxLongTaskMs) {
            window.__ASD_EVAL_PERF__.maxLongTaskMs = d;
          }
        }
      }).observe({ type: "longtask", buffered: true });
    } catch {}
  });
}

async function resetPerfCounters(page) {
  await page.evaluate(() => {
    window.__ASD_EVAL_PERF__ = { cls: 0, longTasks: 0, maxLongTaskMs: 0, totalLongTaskMs: 0 };
  });
}

async function sampleUiSnapshot(page) {
  return page.evaluate(() => {
    const blocks = Array.from(
      document.querySelectorAll(".msg-user-wrap, .assistant-turn, .msg-assistant-wrap, .user-prompt-card"),
    );
    const top = blocks.filter((el) => !blocks.some((other) => other !== el && other.contains(el)));
    const turns = top.map((el) => {
      const cls = String(el.className || "");
      const isUser = cls.includes("msg-user") || cls.includes("user-prompt") || Boolean(el.querySelector(".user-prompt-card"));
      const bodyEl = !isUser
        ? el.querySelector(".ed-prose, .markdown-body, .assistant-markdown, .msg-body")
        : null;
      return {
        kind: isUser ? "user" : "assistant",
        text: ((bodyEl || el).innerText || "").replace(/\s+/g, " ").trim(),
        hasRunCard: Boolean(el.querySelector(".run-card")),
        hasProcessCapsule: Boolean(el.querySelector(".process-capsule")),
        hasThinking: Boolean(el.querySelector(".thinking-drawer, .process-thinking-text")),
        hasAgUi: Boolean(el.querySelector(".agui-kv-row, .agui-callout, .agui-surface")),
      };
    });
    const stopBtn = document.querySelector(
      'button[aria-label*="Stop" i], button[aria-label*="停止"], button.composer-stop-btn, button[title*="Stop" i]',
    );
    const sendBtn = document.querySelector(
      'button[aria-label*="Send" i], button[aria-label*="发送"], button.composer-send-btn',
    );
    const textarea = document.querySelector("textarea");
    const runCards = Array.from(document.querySelectorAll(".run-card"));
    const videos = runCards.map((rc) => {
      const v = rc.querySelector("video");
      return v
        ? {
            readyState: v.readyState,
            duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
            src: v.currentSrc || v.getAttribute("src") || "",
          }
        : null;
    });
    const stagePill = Array.from(document.querySelectorAll("span, div"))
      .map((el) => (el.childElementCount === 0 ? (el.textContent || "").trim() : ""))
      .find((t) => /\b\d+\s*fps\b/i.test(t) || /^\d+x\d+\s*·/.test(t));
    const fpsMatch = stagePill?.match(/(\d+)\s*fps/i);
    const canvas = document.querySelector("canvas");
    const toastErrors = Array.from(document.querySelectorAll('[role="alert"], .wb-toast-error'))
      .map((el) => (el.textContent || "").trim())
      .filter(Boolean);
    const perf = window.__ASD_EVAL_PERF__ || { cls: 0, longTasks: 0, maxLongTaskMs: 0, totalLongTaskMs: 0 };
    const mem = performance.memory
      ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1))
      : null;
    const isRunning = Boolean(stopBtn && stopBtn.offsetParent !== null) ||
      Boolean(document.querySelector(".process-capsule.is-running, .dive-hud"));
    return {
      turnCount: turns.length,
      order: turns.map((t) => t.kind),
      lastAssistantText: turns.filter((t) => t.kind === "assistant").at(-1)?.text || "",
      hasRunCard: runCards.length > 0,
      runCardVideos: videos.filter(Boolean),
      hasReportBtn: Boolean(
        document.querySelector('.run-card a[href*="report.html"], .run-card button[data-action="report"]') ||
          Array.from(document.querySelectorAll(".run-card button, .run-card a")).some((b) =>
            /report|回放报告|查看报告/i.test(b.textContent || ""),
          ),
      ),
      hasThinking: turns.some((t) => t.hasThinking),
      hasAgUi: turns.some((t) => t.hasAgUi),
      isRunning,
      sendDisabled: Boolean(sendBtn?.disabled),
      composerValueLen: textarea ? textarea.value.length : -1,
      stageFps: fpsMatch ? Number(fpsMatch[1]) : null,
      stagePill: stagePill || null,
      canvasWidth: canvas?.width || 0,
      canvasHeight: canvas?.height || 0,
      domNodes: document.getElementsByTagName("*").length,
      jsHeapMB: mem,
      toastErrors,
      perf: {
        cls: Number(perf.cls.toFixed(4)),
        longTasks: perf.longTasks,
        maxLongTaskMs: Number(perf.maxLongTaskMs.toFixed(1)),
        totalLongTaskMs: Number(perf.totalLongTaskMs.toFixed(1)),
      },
    };
  });
}

async function resolveLatestSessionId(ctx, pluginId, deviceId, previousIds) {
  const res = await coreRequest(
    ctx,
    "GET",
    `/api/v1/sessions?pluginId=${encodeURIComponent(pluginId)}&deviceId=${encodeURIComponent(deviceId)}`,
  );
  const list = Array.isArray(res.json?.sessions) ? res.json.sessions : [];
  const fresh = list.find((s) => s.sessionId && !previousIds.has(s.sessionId));
  return fresh?.sessionId || list[0]?.sessionId || null;
}

async function clickNewSession(page) {
  const btn = page.locator(
    '[data-testid="new-session-btn"], button[aria-label="New session"], button[aria-label="新对话"], button[aria-label="新建会话"], button[aria-label*="New" i]',
  ).first();
  if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await btn.click();
    await sleep(400);
    return true;
  }
  return false;
}

async function submitPromptThroughUi(page, prompt) {
  const textarea = page.locator("textarea").first();
  await textarea.waitFor({ state: "visible", timeout: 15_000 });
  await textarea.click();
  await textarea.fill(prompt);
  await sleep(150);
  const sendBtn = page.locator(
    'button[aria-label*="Send" i], button[aria-label*="发送"], button.composer-send-btn',
  ).first();
  if (await sendBtn.isVisible().catch(() => false)) {
    await sendBtn.click();
  } else {
    await textarea.press("Enter");
  }
}

async function stopTurnThroughUi(page) {
  const stopBtn = page.locator(
    'button[aria-label*="Stop" i], button[aria-label*="停止"], button.composer-stop-btn',
  ).first();
  if (await stopBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await stopBtn.click();
    await sleep(800);
    return true;
  }
  return false;
}

function isOrderValid(order) {
  for (let i = 1; i < order.length; i += 1) {
    if (order[i] === "user" && order[i - 1] === "user") return false;
  }
  return order.length === 0 || order[0] === "user";
}

async function runWebUiSuite(suiteId, args) {
  const { suite } = loadSuite(suiteId);
  const errs = validateSuiteObject(suiteId, suite);
  if (errs.length > 0) throw new Error(`Validation failed:\n${errs.join("\n")}`);

  const hooksMod = await import(pathToFileURL(path.join(EVAL_ROOT, suiteId, "hooks.mjs")).href);
  const dataDir = args.dataDir || resolveDefaultDataDir();
  const outDir = args.outDir || path.join(os.tmpdir(), `anyscreendive-webui-eval-${suiteId}-${Date.now()}`);
  mkdirSync(outDir, { recursive: true });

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
    const usable = new Set(["available", "leased", "busy"]);
    const found = list.find(
      (d) => d.pluginId === suite.pluginId && usable.has(String(d.state ?? d.status ?? "offline")),
    );
    if (!found) {
      throw new Error(`No online device for plugin "${suite.pluginId}". Add it in WebUI or pass --device-id.`);
    }
    ctx.deviceId = found.id;
  }

  const filterSet = args.cases
    ? new Set(args.cases.split(",").map((s) => s.trim()).filter(Boolean))
    : null;
  const cases = filterSet ? suite.cases.filter((c) => filterSet.has(c.id)) : suite.cases;
  if (cases.length === 0) throw new Error(`No cases matched filter "${args.cases}" in "${suiteId}"`);

  const fixtureHandle =
    typeof hooksMod.startSuiteFixtures === "function" ? await hooksMod.startSuiteFixtures(ctx) : null;
  if (fixtureHandle?.vars) Object.assign(ctx.vars, fixtureHandle.vars);

  const pw = await loadPlaywright();
  const browser = await launchBrowser(pw, args.headed);
  const results = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      locale: args.lang,
    });
    const page = await context.newPage();
    await page.addInitScript((lang) => {
      try {
        localStorage.setItem("anyscreendive.lang", lang);
      } catch {}
      if (document.documentElement) {
        document.documentElement.lang = lang;
      }
    }, args.lang);
    await installPerfObservers(page);

    let caseConsoleErrors = [];
    let casePageErrors = [];
    let caseFailedReqs = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") caseConsoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      casePageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && !res.url().includes("/__control/")) {
        caseFailedReqs.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    const deviceHash = `/#/devices/${encodeURIComponent(suite.pluginId)}/${encodeURIComponent(ctx.deviceId)}`;
    const bootUrl = await createBootstrapUrl(ctx, deviceHash);
    await page.goto(bootUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForSelector("textarea", { timeout: 20_000 });
    await sleep(1200);
    await page.screenshot({ path: path.join(outDir, `00-${suiteId}-stage-ready.png`) });

    for (const testCase of cases) {
      caseConsoleErrors = [];
      casePageErrors = [];
      caseFailedReqs = [];
      await resetPerfCounters(page);

      const beforeSessionsRes = await coreRequest(
        ctx,
        "GET",
        `/api/v1/sessions?pluginId=${encodeURIComponent(suite.pluginId)}&deviceId=${encodeURIComponent(ctx.deviceId)}`,
      );
      const prevSessionIds = new Set(
        (Array.isArray(beforeSessionsRes.json?.sessions) ? beforeSessionsRes.json.sessions : [])
          .map((s) => s.sessionId)
          .filter(Boolean),
      );

      for (const h of testCase.beforeHooks || []) {
        await hooksMod.runHook(h, ctx);
      }

      await clickNewSession(page);
      const prompt = substituteVars(testCase.prompt, ctx.vars);
      const started = Date.now();
      await submitPromptThroughUi(page, prompt);

      let ttftMs = null;
      let midstreamCaptured = false;
      let peakDomNodes = 0;
      let peakHeapMB = 0;
      const fpsSamples = [];
      let sawRunning = false;
      let idleStreak = 0;
      let lastSnap = null;
      const deadline = started + testCase.timeoutSec * 1000;

      while (Date.now() < deadline) {
        await sleep(1500);
        const snap = await sampleUiSnapshot(page);
        lastSnap = snap;
        peakDomNodes = Math.max(peakDomNodes, snap.domNodes);
        if (snap.jsHeapMB !== null) peakHeapMB = Math.max(peakHeapMB, snap.jsHeapMB);
        if (snap.stageFps !== null) fpsSamples.push(snap.stageFps);

        if (ttftMs === null && (snap.hasThinking || snap.hasRunCard || snap.lastAssistantText.length > 0)) {
          ttftMs = Date.now() - started;
        }
        if (snap.isRunning) {
          sawRunning = true;
          idleStreak = 0;
          if (!midstreamCaptured && Date.now() - started >= 4500) {
            await page.screenshot({ path: path.join(outDir, `${testCase.id}-midstream.png`) });
            midstreamCaptured = true;
          }
        } else if (sawRunning || snap.lastAssistantText.length > 0 || snap.hasRunCard) {
          idleStreak += 1;
          if (idleStreak >= 2) break;
        }
      }

      const timedOut = Date.now() >= deadline && lastSnap?.isRunning;
      if (timedOut) {
        await stopTurnThroughUi(page);
      }
      const wallSec = Number(((Date.now() - started) / 1000).toFixed(2));
      const completedSnap = await sampleUiSnapshot(page);
      await page.screenshot({ path: path.join(outDir, `${testCase.id}-completed.png`) });

      let reloadIntact = true;
      let reloadSnap = null;
      if (args.checkReload && !timedOut) {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
        await page.waitForSelector("textarea", { timeout: 15_000 });
        await sleep(1400);
        reloadSnap = await sampleUiSnapshot(page);
        await page.screenshot({ path: path.join(outDir, `${testCase.id}-after-reload.png`) });
        reloadIntact =
          isOrderValid(reloadSnap.order) &&
          reloadSnap.turnCount >= completedSnap.turnCount &&
          (!completedSnap.hasRunCard || reloadSnap.hasRunCard) &&
          (!completedSnap.hasAgUi || reloadSnap.hasAgUi);
      }

      const viewportTelemetry = await captureViewportTelemetry(ctx, testCase);
      const cleanAfterHookOk =
        typeof hooksMod.verifyCleanState === "function"
          ? Boolean(await hooksMod.verifyCleanState(testCase, ctx))
          : true;
      for (const h of testCase.afterHooks || []) {
        await hooksMod.runHook(h, ctx);
      }

      const sessionId = await resolveLatestSessionId(ctx, suite.pluginId, ctx.deviceId, prevSessionIds);
      const pi = inspectPiSession(dataDir, sessionId);
      const runId = pi.skydiveRunIds.at(-1) || "";
      const maxStepMs = testCase.antiGamingChecks?.maxNonDelayedStepMs ?? DEFAULT_MAX_NON_DELAYED_STEP_MS;
      const skydive = inspectSkydiveRun(dataDir, runId, maxStepMs);
      const completed = !timedOut && (completedSnap.lastAssistantText.length > 0 || pi.turns > 0);
      const actualOutcome = testCase.requiresSkydiveRun
        ? (skydive.outcome || "inconclusive")
        : (completed ? "pass" : "fail");
      const summaryText = String(pi.lastAssistantText || completedSnap.lastAssistantText || "");
      const deviceBusyCascade = detectDeviceBusyCascade({
        pi,
        summaryText,
        toastErrors: completedSnap.toastErrors,
      });

      const rawResult = {
        completed,
        actualOutcome,
        wallSec,
        summaryText,
        sessionId,
        runId: runId || null,
        cleanAfterHookOk,
        deviceBusyCascade,
        ...(viewportTelemetry ? { viewportTelemetry } : {}),
        pi,
        skydive,
      };
      const score = scoreCaseResult(testCase, rawResult);
      const uxPerf = {
        ttftMs,
        orderValid: isOrderValid(completedSnap.order),
        reloadIntact,
        consoleErrors: caseConsoleErrors,
        pageErrors: casePageErrors,
        failedResponses: caseFailedReqs,
        toastErrors: completedSnap.toastErrors,
        cls: completedSnap.perf.cls,
        longTasks: completedSnap.perf.longTasks,
        maxLongTaskMs: completedSnap.perf.maxLongTaskMs,
        peakDomNodes,
        peakHeapMB,
        avgStageFps:
          fpsSamples.length > 0
            ? Number((fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length).toFixed(1))
            : null,
        stageCanvas: `${completedSnap.canvasWidth}x${completedSnap.canvasHeight}`,
        runCardVideos: completedSnap.runCardVideos,
        hasReportBtn: completedSnap.hasReportBtn,
        screenshots: {
          midstream: midstreamCaptured ? path.join(outDir, `${testCase.id}-midstream.png`) : null,
          completed: path.join(outDir, `${testCase.id}-completed.png`),
          afterReload: args.checkReload && !timedOut ? path.join(outDir, `${testCase.id}-after-reload.png`) : null,
        },
      };

      const entry = {
        id: testCase.id,
        category: testCase.category,
        expectedOutcome: testCase.expectedOutcome,
        ...rawResult,
        score,
        uxPerf,
      };
      results.push(entry);
      console.log(
        `[WebUI ${testCase.id}] ${testCase.expectedOutcome}->${actualOutcome} score=${score.total}(${score.grade}) ` +
          `wall=${wallSec}s ttft=${ttftMs ?? "-"}ms fps=${uxPerf.avgStageFps ?? "-"} cls=${uxPerf.cls} ` +
          `longTasks=${uxPerf.longTasks}(max ${uxPerf.maxLongTaskMs}ms) err=${caseConsoleErrors.length}/${casePageErrors.length}/${caseFailedReqs.length} ` +
          `reload=${reloadIntact} notes=${score.notes.join("; ") || "OK"}`,
      );
      if (casePageErrors.length > 0 || caseConsoleErrors.length > 0 || caseFailedReqs.length > 0) {
        console.log(
          `  [errors ${testCase.id}] page=${JSON.stringify(casePageErrors)} console=${JSON.stringify(caseConsoleErrors)} http=${JSON.stringify(caseFailedReqs)}`,
        );
      }
    }
    await context.close();
  } finally {
    await browser.close().catch(() => {});
    await fixtureHandle?.stop?.();
  }

  const avgScore =
    results.length > 0
      ? Number((results.reduce((acc, r) => acc + r.score.total, 0) / results.length).toFixed(2))
      : 0;
  const summary = {
    suiteId,
    lang: args.lang,
    generatedAt: new Date().toISOString(),
    deviceId: ctx.deviceId,
    caseCount: results.length,
    avgScore,
    totalConsoleErrors: results.reduce((a, r) => a + r.uxPerf.consoleErrors.length, 0),
    totalPageErrors: results.reduce((a, r) => a + r.uxPerf.pageErrors.length, 0),
    totalFailedResponses: results.reduce((a, r) => a + r.uxPerf.failedResponses.length, 0),
    results,
  };
  writeFileSync(path.join(outDir, "webui-eval-report.json"), JSON.stringify(summary, null, 2));
  console.log(`Saved WebUI eval report: ${path.join(outDir, "webui-eval-report.json")} (avgScore=${avgScore})`);
  return summary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const selected = args.suite === "all" ? SUITES : [args.suite];
  for (const s of selected) {
    await runWebUiSuite(s, args);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
