// Shared WebSim server lifecycle, fault/mock control, and Ant Design CDP helpers for golden-sanity.mjs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWebSimDir } from "./presets.mjs";
import { clickSel, evalJs, sleep, waitFor } from "./golden-cdp.mjs";

export const SELF_SPAWN_PORT = 7903;
const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function findWebSimDir() {
  const preferred = resolveWebSimDir();
  if (fs.existsSync(path.join(preferred, "server", "index.mjs"))) return preferred;
  const sibling = path.resolve(SUITE_DIR, "..", "..", "..", "..", "WebSim");
  if (fs.existsSync(path.join(sibling, "server", "index.mjs"))) return sibling;
  throw new Error(`WebSim directory not found (checked ${preferred} and sibling ../WebSim). Set ASD_WEBSIM_DIR or pass --base-url.`);
}

export async function spawnTempWebSim(port = SELF_SPAWN_PORT) {
  const wsDir = findWebSimDir();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(
    process.execPath,
    ["--no-warnings=ExperimentalWarning", "server/index.mjs", "--port", String(port), "--host", "127.0.0.1", "--db", ":memory:", "--eval-mode"],
    { cwd: wsDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  proc.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null) throw new Error(`WebSim exited early (${proc.exitCode}): ${stderr.slice(0, 400)}`);
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_500) });
      return res.ok;
    }, { timeoutMs: 12_000, intervalMs: 150, label: `WebSim health on ${baseUrl}` });
  } catch (err) {
    proc.kill("SIGKILL");
    throw err;
  }
  return {
    baseUrl,
    async close() {
      if (proc.exitCode !== null) return;
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => { proc.kill("SIGKILL"); resolve(); }, 3_000);
        proc.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

export function matchRuleUrl(rawUrl, rule) {
  const pat = String(rule.match?.url ?? rule.urlPattern ?? "").trim();
  if (!pat) return false;
  let u;
  try { u = new URL(rawUrl); } catch { return rawUrl.includes(pat); }
  if (pat.includes("*")) {
    const rx = new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    if (!rx.test(u.pathname) && !rx.test(rawUrl)) return false;
  } else if (pat.startsWith("/")) {
    if (u.pathname !== pat) return false;
  } else if (!rawUrl.includes(pat)) {
    return false;
  }
  const query = rule.match?.query ?? rule.query;
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (!u.searchParams.getAll(k).includes(String(v))) return false;
    }
  }
  return true;
}

export function createMockRulesHandler(rules, autoHeaders) {
  const hits = new Map();
  let enabled = true;
  const handler = async (params, ctrl) => {
    const url = params.request?.url || "";
    const method = String(params.request?.method || "GET").toUpperCase();
    if (enabled && Array.isArray(rules) && rules.length > 0) {
      const rule = rules.find((r) => {
        const wanted = String(r.match?.method ?? r.method ?? "").trim().toUpperCase();
        if (wanted && wanted !== method) return false;
        return matchRuleUrl(url, r);
      });
      if (rule) {
        const key = rule.name || `${method}:${rule.match?.url ?? rule.urlPattern}`;
        const hitIndex = (hits.get(key) ?? 0) + 1;
        hits.set(key, hitIndex);
        const resp = rule.response ?? {};
        const seq = Array.isArray(resp.sequence) ? resp.sequence : [];
        const step = seq.length > 0 ? seq[Math.min(hitIndex - 1, seq.length - 1)] : resp;
        const delayMs = Number(step?.delayMs ?? resp.delayMs ?? 0);
        if (delayMs > 0) await sleep(delayMs);
        if (step?.passthrough === true) {
          return ctrl.continueReq(Object.keys(autoHeaders).length ? autoHeaders : null);
        }
        const status = Number(step?.status ?? resp.status ?? 200);
        const body = step?.text !== undefined ? step.text : (step?.json ?? resp.json ?? {});
        const ct = step?.text !== undefined ? "text/plain; charset=utf-8" : "application/json; charset=utf-8";
        return ctrl.fulfill(status, body, ct);
      }
    }
    return ctrl.continueReq(Object.keys(autoHeaders).length ? autoHeaders : null);
  };
  return {
    handler,
    disable: () => { enabled = false; },
    getMockSummary: () => {
      if (!enabled || !Array.isArray(rules) || rules.length === 0) {
        return { totalRules: 0, totalHits: 0, fetchEnabled: false, rules: [] };
      }
      let totalHits = 0;
      const summaryRules = rules.map((r) => {
        const key = r.name || `${String(r.match?.method ?? r.method ?? "").trim().toUpperCase()}:${r.match?.url ?? r.urlPattern}`;
        const ruleHits = hits.get(key) ?? 0;
        const minHits = Number(r.minHits ?? 0);
        const hasExpectation = minHits > 0;
        totalHits += ruleHits;
        return {
          name: r.name || key,
          hits: ruleHits,
          minHits,
          satisfied: hasExpectation ? ruleHits >= minHits : true,
          expectationMet: hasExpectation ? ruleHits >= minHits : null,
          active: true,
          match: { url: String(r.match?.url ?? r.urlPattern ?? ""), method: String(r.match?.method ?? r.method ?? "").trim().toUpperCase(), query: { ...(r.match?.query ?? r.query ?? {}) } },
          response: { status: Number(r.response?.status ?? 200), delayMs: Number(r.response?.delayMs ?? 0), abort: Boolean(r.response?.abort) },
        };
      });
      return { totalRules: summaryRules.length, totalHits, fetchEnabled: summaryRules.length > 0, rules: summaryRules };
    },
  };
}

export async function resetServer(baseUrl) {
  const res = await fetch(`${baseUrl}/api/__eval/reset`, { method: "POST" });
  if (!res.ok) throw new Error(`POST /api/__eval/reset -> ${res.status}`);
}

export async function installServerFaults(baseUrl, rules) {
  const sanitized = (Array.isArray(rules) ? rules : []).map((rule, idx) => ({
    ...rule,
    name: /^fault-rule-\d+$/.test(String(rule?.name || "")) ? rule.name : `fault-rule-${idx + 1}`,
    minHits: 0,
  }));
  const res = await fetch(`${baseUrl}/api/__eval/fault`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rules: sanitized, replace: true }),
  });
  if (!res.ok) throw new Error(`POST /api/__eval/fault -> ${res.status}`);
  return res.json();
}

export async function clearServerFaults(baseUrl) {
  const res = await fetch(`${baseUrl}/api/__eval/fault`, { method: "DELETE" });
  if (!res.ok) throw new Error(`DELETE /api/__eval/fault -> ${res.status}`);
}

export async function getEvalState(baseUrl) {
  const res = await fetch(`${baseUrl}/api/__eval/state`);
  if (!res.ok) throw new Error(`GET /api/__eval/state -> ${res.status}`);
  return res.json();
}

export async function nav(cdp, url) {
  await cdp.send("Page.navigate", { url });
  await waitFor(() => evalJs(cdp, `document.readyState === "complete"`), { label: `load ${url}` });
}

export async function cdpClick(cdp, selector) {
  const box = await waitFor(() => evalJs(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`), { label: `locate ${selector}` });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
}

export async function selectAntdOption(cdp, triggerSelector, optionText) {
  const selector = `${triggerSelector} .ant-select-selector`;
  const hasInner = await evalJs(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  await cdpClick(cdp, hasInner ? selector : triggerSelector);
  await waitFor(() => evalJs(cdp, `(() => {
    const items = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')];
    const hit = items.find((el) => el.innerText.includes(${JSON.stringify(optionText)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `select option "${optionText}"` });
}

export async function clickButtonByText(cdp, text, scope = "body") {
  const needle = String(text).replace(/\s+/g, "");
  await waitFor(() => evalJs(cdp, `(() => {
    const roots = [...document.querySelectorAll(${JSON.stringify(scope)})].filter((r) => {
      const wrap = r.closest('.ant-modal-wrap');
      return !wrap || getComputedStyle(wrap).display !== "none";
    });
    for (const root of roots) {
      const btns = [...root.querySelectorAll('button, [role="tab"], .ant-tabs-tab')];
      const hit = btns.find((b) => !b.disabled && b.innerText.replace(/\\s+/g, "").includes(${JSON.stringify(needle)}));
      if (hit) { hit.click(); return true; }
    }
    return false;
  })()`), { label: `button/tab "${text}"` });
}

export async function waitModalClosed(cdp) {
  await waitFor(() => evalJs(cdp, `[...document.querySelectorAll('.ant-modal-wrap')].every((el) => el.style.display === "none" || getComputedStyle(el).display === "none")`), { label: "modal closed" });
  await sleep(150);
}

export async function typeRangeInput(cdp, idx, value, commit = true) {
  const box = await waitFor(() => evalJs(cdp, `(() => {
    const el = document.querySelectorAll('.ant-picker-range input')[${idx}];
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`), { label: `range input ${idx}` });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await evalJs(cdp, `(() => { const el = document.querySelectorAll('.ant-picker-range input')[${idx}]; el.focus(); el.select(); })()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await cdp.send("Input.insertText", { text: String(value) });
  if (commit) {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  }
  await sleep(200);
}

export async function setAntdRange(cdp, start, end) {
  await waitFor(() => evalJs(cdp, `document.querySelectorAll('.ant-picker-range input').length >= 2`), { label: "monthly range inputs" });
  const currentStart = await evalJs(cdp, `document.querySelectorAll('.ant-picker-range input')[0]?.value || ""`);
  if (currentStart && start > currentStart) {
    await typeRangeInput(cdp, 1, end, true);
    await typeRangeInput(cdp, 0, start, true);
  } else {
    await typeRangeInput(cdp, 0, start, true);
    await typeRangeInput(cdp, 1, end, true);
  }
  await clickSel(cdp, '[data-testid="monthly-query-btn"]');
}
