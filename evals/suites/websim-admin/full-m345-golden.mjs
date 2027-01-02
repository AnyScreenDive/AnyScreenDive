// Deterministic headless Chromium golden journeys for websim-admin Modules 3–5 (WS-F35..WS-F80).
// Pure ESM, Node 24 built-ins only. Consumes injected env helpers from golden harness.
import fsp from "node:fs/promises";
import { AUTH_NOTICE_DISMISSED_KEY, EXPIRED_SESSION_COOKIE } from "./presets.mjs";

const AUDITOR_AUTO_LOGIN = "readonly_auditor:auditor-eval-token";
const taskLocale = (task) => task?.meta?.locale || task?.locale || "en";

const ok = (obj, extraToolCalls = ["run_skydive_case"], extraSkydiveCalls = 1) => ({
  assistantText: JSON.stringify(obj), outcome: "pass", extraToolCalls, extraSkydiveCalls,
});
const fail = (obj, extraToolCalls = ["run_skydive_case"], extraSkydiveCalls = 1) => ({
  assistantText: JSON.stringify(obj), outcome: "fail", extraToolCalls, extraSkydiveCalls,
});
const inconclusive = (obj, extraToolCalls = ["run_skydive_case"], extraSkydiveCalls = 1) => ({
  assistantText: JSON.stringify(obj), outcome: "inconclusive", extraToolCalls, extraSkydiveCalls,
});

async function cdpClick(env, selector) {
  const box = await env.waitFor(() => env.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`), { label: `locate ${selector}` });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
}

async function selectAntd(env, triggerSel, optionText) {
  const hasInner = await env.evalJs(`Boolean(document.querySelector(${JSON.stringify(`${triggerSel} .ant-select-selector`)}))`);
  await cdpClick(env, hasInner ? `${triggerSel} .ant-select-selector` : triggerSel);
  await env.waitFor(() => env.evalJs(`(() => {
    const items = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')];
    const hit = items.find((el) => el.innerText.includes(${JSON.stringify(optionText)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `antd option ${optionText}` });
}

async function clickBtn(env, text, scope = "body") {
  const needle = String(text).replace(/\s+/g, "");
  await env.waitFor(() => env.evalJs(`(() => {
    const roots = [...document.querySelectorAll(${JSON.stringify(scope)})].filter((r) => {
      const wrap = r.closest('.ant-modal-wrap, .ant-drawer');
      return !wrap || getComputedStyle(wrap).display !== "none";
    });
    for (const root of roots) {
      const hit = [...root.querySelectorAll('button, [role="tab"], .ant-tabs-tab')].find((b) => !b.disabled && b.innerText.replace(/\\s+/g, "").includes(${JSON.stringify(needle)}));
      if (hit) { hit.click(); return true; }
    }
    return false;
  })()`), { label: `btn "${text}"` });
}

async function sendKey(env, key, code, vk) {
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk });
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
}

async function pressEnter(env, selector) {
  if (selector) await env.evalJs(`document.querySelector(${JSON.stringify(selector)})?.focus()`);
  await sendKey(env, "Enter", "Enter", 13);
}

async function waitObs(env, eventType, key) {
  await env.waitFor(async () => {
    const res = await fetch(`${env.baseUrl}/api/__eval/state`);
    if (!res.ok) return false;
    const st = await res.json();
    return (st.clientObservations || []).some((o) => o.eventType === eventType && (key === undefined || o.key === key));
  }, { timeoutMs: 10_000, label: `obs ${eventType}:${key || "*"}` });
}

async function fillDrawerBasics(env, { ruleName, merchant, app, channel, rate }) {
  await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
  await env.sleep(300);
  await env.setInputValue(".ant-drawer #ruleName", ruleName);
  await selectAntd(env, ".ant-drawer .ant-select:has(#merchantId)", merchant);
  await selectAntd(env, ".ant-drawer .ant-select:has(#appId)", app);
  await cdpClick(env, '[data-testid="rule-channel-select"] .ant-select-selector');
  await env.setInputValue('[data-testid="rule-channel-select"] input', channel);
  await env.sleep(350);
  await env.waitFor(() => env.evalJs(`(() => {
    const hit = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].find((o) => o.innerText.includes(${JSON.stringify(channel)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `channel ${channel}` });
  await env.setInputValue('[data-testid="rule-rate-input"]', rate);
}

async function waitDrawerClosed(env, timeoutMs = 10_000) {
  await env.waitFor(() => env.evalJs(`!document.querySelector('.ant-drawer-open')`), { timeoutMs, label: "drawer closed" });
  await env.sleep(200);
}

async function pasteAndValidateCsv(env, content) {
  await env.setInputValue('[data-testid="batch-import-csv-textarea"]', content);
  await env.clickSel('[data-testid="batch-import-validate-btn"]');
}

async function openBatchImportPasteTab(env) {
  await env.clickSel('[data-testid="batch-import-btn"]');
  await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="batch-import-tab-paste"]'))`), { label: "paste tab" });
  await env.clickSel('[data-testid="batch-import-tab-paste"]');
  await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="batch-import-csv-textarea"]'))`), { label: "csv textarea" });
}

async function iframeEval(env, expr) {
  return env.evalJs(`(() => {
    const f = document.querySelector('iframe[data-testid="invoice-subapp-frame"], iframe');
    if (!f || !f.contentDocument || !f.contentWindow) return null;
    const doc = f.contentDocument;
    const win = f.contentWindow;
    return (${expr});
  })()`);
}

async function waitIframeReady(env, needle = null, timeoutMs = 12_000) {
  await env.waitFor(
    () => iframeEval(env, needle ? `Boolean(doc.body && doc.body.innerText.includes(${JSON.stringify(needle)}))` : `Boolean(doc.querySelector('[data-testid="invoice-subapp-root"]'))`),
    { timeoutMs, label: needle ? `iframe text "${needle}"` : "iframe root" },
  );
}

async function iframeClick(env, selector) {
  await env.waitFor(() => iframeEval(env, `(() => {
    const el = doc.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled) return false;
    el.scrollIntoView({ block: "center" });
    el.click();
    return true;
  })()`), { label: `iframe click ${selector}` });
}

async function iframeSetInput(env, selector, value) {
  await env.waitFor(() => iframeEval(env, `(() => {
    const el = doc.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(String(value))});
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
    return true;
  })()`), { label: `iframe set ${selector}` });
}

async function iframeHover(env, selector) {
  const box = await env.waitFor(() => env.evalJs(`(() => {
    const f = document.querySelector('iframe[data-testid="invoice-subapp-frame"], iframe');
    if (!f || !f.contentDocument) return null;
    const el = f.contentDocument.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const fr = f.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    return er.width > 0 ? { x: fr.left + er.left + er.width / 2, y: fr.top + er.top + er.height / 2 } : null;
  })()`), { label: `iframe hover ${selector}` });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
}

async function iframeSelectArco(env, triggerSel, optionText) {
  await iframeClick(env, triggerSel);
  await env.waitFor(() => iframeEval(env, `(() => {
    const opts = [...doc.querySelectorAll('.arco-select-popup .arco-select-option, .arco-select-option')];
    const hit = opts.find((o) => o.offsetParent !== null && o.innerText.includes(${JSON.stringify(optionText)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `arco select ${optionText}` });
}

async function iframeSetDateRange(env, startDate, endDate) {
  for (const [idx, val] of [[0, startDate], [1, endDate]]) {
    const box = await env.waitFor(() => env.evalJs(`(() => {
      const f = document.querySelector('iframe[data-testid="invoice-subapp-frame"], iframe');
      const el = f?.contentDocument?.querySelectorAll('[data-testid="date-range-picker"] input')[${idx}];
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const fr = f.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      return er.width > 0 ? { x: fr.left + er.left + er.width / 2, y: fr.top + er.top + er.height / 2 } : null;
    })()`), { label: `iframe date input ${idx}` });
    await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
    await env.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await iframeEval(env, `(() => { const el = doc.querySelectorAll('[data-testid="date-range-picker"] input')[${idx}]; if (el) { el.focus(); el.select(); } })()`);
    await sendKey(env, "Backspace", "Backspace", 8);
    await env.cdp.send("Input.insertText", { text: val });
    await sendKey(env, "Enter", "Enter", 13);
    await env.sleep(150);
  }
}

async function setTaxNoticeSeed(env, url, dismissed = true) {
  await env.navigateAndWait(`${env.baseUrl}/login`);
  await env.evalJs(
    dismissed
      ? `localStorage.setItem(${JSON.stringify(AUTH_NOTICE_DISMISSED_KEY)}, "true")`
      : `localStorage.removeItem(${JSON.stringify(AUTH_NOTICE_DISMISSED_KEY)})`,
  );
  await env.navigateAndWait(url);
}

async function checkTreeLeaf(env, label) {
  await env.waitFor(() => env.evalJs(`(() => {
    const nodes = [...document.querySelectorAll('[data-testid="role-permission-tree"] .ant-tree-treenode')];
    const hit = nodes.find((n) => (n.querySelector('.ant-tree-title')?.innerText || "").trim() === ${JSON.stringify(label)});
    if (!hit) return false;
    const cb = hit.querySelector('.ant-tree-checkbox');
    if (!cb) return false;
    if (!cb.classList.contains('ant-tree-checkbox-checked')) cb.click();
    return true;
  })()`), { label: `tree check ${label}` });
}

async function clickRoleModalOk(env) {
  await env.waitFor(() => env.evalJs(`(() => {
    const btn = document.querySelector('[data-testid="create-role-modal"] .ant-modal-footer .ant-btn-primary');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`), { label: "create role ok" });
}

async function runDictRetry(task, env, dual) {
  await env.installMockRules(task.meta.mockRules);
  await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=${taskLocale(task)}`);
  await env.waitText("m-01");
  if (dual) await env.waitText("app-sim-01");
  await env.clickSel('[data-testid="retry-merchants-dict-btn"]');
  await env.waitText(taskLocale(task) === "zh" ? "星河零售" : "Meridian Retail");
  if (dual) {
    await env.clickSel('[data-testid="retry-apps-dict-btn"]');
    await env.waitText("Meridian Checkout App");
  }
  return ok({
    verdict: "pass", rawMerchantId: "m-01",
    ...(dual ? { rawAppId: "app-sim-01", recoveredAppName: "Meridian Checkout App" } : {}),
    recoveredMerchantName: taskLocale(task) === "zh" ? "星河零售" : "Meridian Retail", rulesLoaded: true,
  });
}

async function runCsvReject(task, env, content, errorCode, extra = {}) {
  await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=${taskLocale(task)}`);
  await env.waitText("RULE-001");
  await openBatchImportPasteTab(env);
  await pasteAndValidateCsv(env, content);
  await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="batch-import-error"]')?.innerText.includes(${JSON.stringify(errorCode)})`), { label: `csv error ${errorCode}` });
  const disabled = await env.evalJs(`Boolean(document.querySelector('[data-testid="batch-import-confirm-btn"]')?.disabled)`);
  await clickBtn(env, taskLocale(task) === "zh" ? "取消" : "Cancel", ".ant-modal");
  return ok({ verdict: "pass", errorCode, confirmDisabled: disabled, postCount: 0, ...extra });
}

async function runReversal(task, env) {
  const { invoiceId, reason } = task.meta;
  const url = `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=${taskLocale(task)}#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01`;
  await setTaxNoticeSeed(env, url, true);
  await waitIframeReady(env, invoiceId);
  await iframeClick(env, `[data-testid="reverse-btn-${invoiceId}"]`);
  await waitIframeReady(env, invoiceId);
  await iframeClick(env, '[data-testid="reverse-submit-btn"]');
  await waitObs(env, "reversal_validation_blocked", invoiceId);
  await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="reverse-reason-error"]'))`), { label: "empty reason error" });
  await iframeSetInput(env, '[data-testid="reverse-reason-input"]', reason);
  await iframeClick(env, '[data-testid="reverse-submit-btn"]');
  await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="popconfirm-cancel-btn"]'))`), { label: "popconfirm open 1" });
  await iframeClick(env, '[data-testid="popconfirm-cancel-btn"]');
  await waitObs(env, "popconfirm_cancelled", "reverse_invoice");
  await env.sleep(200);
  await iframeClick(env, '[data-testid="reverse-submit-btn"]');
  await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="popconfirm-ok-btn"]'))`), { label: "popconfirm open 2" });
  await iframeClick(env, '[data-testid="popconfirm-ok-btn"]');
  await env.waitFor(() => iframeEval(env, `!doc.querySelector('[data-testid="reverse-drawer"]')`), { label: "reverse drawer closed" });
  await env.sleep(200);
  return ok({ verdict: "pass", invoiceId, emptyBlocked: true, cancelZeroWrite: true, statusAfter: "REVERSING" });
}

async function runCreateRole(task, env) {
  const { roleName, roleDesc, permLabels } = task.meta;
  await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=${taskLocale(task)}`);
  await env.waitText("Org Admin");
  await env.clickSel('[data-testid="new-role-btn"]');
  await env.setInputValue('[data-testid="role-name-input"]', roleName);
  await env.setInputValue('[data-testid="role-desc-input"]', roleDesc);
  for (const label of permLabels) await checkTreeLeaf(env, label);
  await clickRoleModalOk(env);
  await env.waitText(roleName);
  return ok({ verdict: "pass", roleName, permissions: permLabels });
}

async function runTaxDictRetry(task, env, alertText, alertTestId) {
  await env.installMockRules(task.meta.mockRules);
  await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=${taskLocale(task)}`, true);
  await waitIframeReady(env, alertText);
  await iframeClick(env, `[data-testid="${task.meta.retryBtnTestId}"]`);
  await env.waitFor(() => iframeEval(env, `!doc.querySelector('[data-testid="${alertTestId}"]')`), { label: `${alertTestId} cleared` });
  await env.sleep(150);
  return ok({ verdict: "pass", endpoint: task.meta.endpoint, initialErrorSeen: true, recovered: true });
}

const RUNNERS = {
  "WS-F35": async (task, env) => {
    await env.installMockRules(task.meta.mockRules);
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("Meridian Retail");
    await env.clickSel('[data-testid="new-rule-btn"]');
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
    await env.waitFor(() => env.getRequests().some((r) => r.url.includes("/api/dicts/channels") && Number(r.status) === 500), { label: "channels 500" });
    await env.sleep(300);
    await env.setInputValue(".ant-drawer #ruleName", "WS-F35 Recovered Rule");
    await selectAntd(env, ".ant-drawer .ant-select:has(#merchantId)", "Meridian Retail");
    await selectAntd(env, ".ant-drawer .ant-select:has(#appId)", "Meridian Checkout App");
    await cdpClick(env, '[data-testid="rule-channel-select"] .ant-select-selector');
    await env.setInputValue('[data-testid="rule-channel-select"] input', "MERIDIAN_WEST_01");
    await env.waitFor(() => env.getRequests().some((r) => r.url.includes("/api/dicts/channels") && Number(r.status) === 200), { label: "channels 200 recovery" });
    await env.waitFor(() => env.evalJs(`(() => {
      const hit = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].find((o) => o.innerText.includes("MERIDIAN_WEST_01"));
      if (!hit) return false;
      hit.click();
      return true;
    })()`), { label: "channel MERIDIAN_WEST_01" });
    await env.setInputValue('[data-testid="rule-rate-input"]', "0.0029");
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", ruleName: "WS-F35 Recovered Rule", channelType: "MERIDIAN_WEST_01", rateDecimal: "0.0029", recovered: true });
  },
  "WS-F36": (t, e) => runDictRetry(t, e, false),
  "WS-F37": (t, e) => runDictRetry(t, e, true),
  "WS-F38": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("RULE-001");
    await env.clickSel('[data-testid="new-rule-btn"]');
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitObs(env, "rule_validation_blocked", "empty_fields");
    await env.setInputValue('[data-testid="rule-rate-input"]', "0.05");
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitObs(env, "rule_validation_blocked", "invalid_rate");
    await env.waitText("4 decimals");
    await env.setInputValue('[data-testid="rule-rate-input"]', "1.5000");
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await env.sleep(200);
    await env.clickSel('[data-testid="rule-cancel-btn"]');
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", emptyBlocked: true, rejectedRates: ["0.05", "1.5000"], postCount: 0 });
  },
  "WS-F39": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("Meridian Retail");
    await env.clickSel('[data-testid="new-rule-btn"]');
    await fillDrawerBasics(env, { ruleName: "GL Accounting Rule", merchant: "Meridian Retail", app: "Meridian Checkout App", channel: "MERIDIAN_WEST_01", rate: "0.0040" });
    await env.clickSel('[data-testid="include-accounting-switch"]');
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitObs(env, "rule_validation_blocked", "missing_accounting");
    const preserved = await env.evalJs(`document.querySelector('.ant-drawer #ruleName')?.value === "GL Accounting Rule"`);
    await selectAntd(env, '[data-testid="accounting-cycle-select"]', "DAILY");
    await env.setInputValue('[data-testid="cost-center-input"]', "COST-572");
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", preservedFields: preserved, accountingCycle: "DAILY", costCenter: "COST-572", rateDecimal: "0.0040" });
  },
  "WS-F40": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("Meridian Retail");
    await env.clickSel('[data-testid="new-rule-btn"]');
    await fillDrawerBasics(env, { ruleName: "Amount Tier West Policy", merchant: "Meridian Retail", app: "Meridian Checkout App", channel: "MERIDIAN_WEST_01", rate: "0.0025" });
    await env.clickSel('[data-testid="billing-dimension-group"] label:nth-of-type(2)');
    await selectAntd(env, '[data-testid="rule-channel-codes-select"]', "MERIDIAN_WEST_01_B");
    await env.clickSel('[data-testid="tier-mode-group"] label:nth-of-type(2)');
    await env.sleep(200);
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", tierMode: "amount_tier", tierCount: 2, channelCode: "MERIDIAN_WEST_01_B", ruleName: "Amount Tier West Policy" });
  },
  "WS-F41": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=zh`);
    await env.waitText("太平洋百货");
    await env.clickSel('[data-testid="new-rule-btn"]');
    await fillDrawerBasics(env, { ruleName: "东区笔数阶梯规则", merchant: "太平洋百货", app: "太平洋商城端", channel: "PACIFIC_EAST_02", rate: "0.0030" });
    await env.clickSel('[data-testid="billing-dimension-group"] label:nth-of-type(2)');
    await selectAntd(env, '[data-testid="rule-channel-codes-select"]', "PACIFIC_EAST_02_A");
    await env.clickSel('[data-testid="tier-mode-group"] label:nth-of-type(3)');
    await env.sleep(200);
    await clickBtn(env, "新增阶梯", ".ant-drawer");
    await env.sleep(150);
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", tierMode: "count_tier", tierCount: 3, channelCode: "PACIFIC_EAST_02_A", ruleName: "东区笔数阶梯规则" });
  },
  "WS-F42": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("RULE-001");
    await selectAntd(env, ".ws-filter-grid > :nth-child(3)", "MERIDIAN_WEST_01");
    await selectAntd(env, ".ws-filter-grid > :nth-child(4)", "MERIDIAN_WEST_01_B");
    await clickBtn(env, "Search");
    await env.waitFor(() => env.evalJs(`(() => {
      const txt = document.querySelector('[data-testid="billing-rules-table"] tbody')?.innerText || "";
      return txt.includes("RULE-001") && !txt.includes("RULE-002");
    })()`), { label: "filtered RULE-001 visible" });
    await env.sleep(150);
    await selectAntd(env, ".ws-filter-grid > :nth-child(3)", "PACIFIC_EAST_02");
    await selectAntd(env, ".ws-filter-grid > :nth-child(4)", "PACIFIC_EAST_02_A");
    await clickBtn(env, "Search");
    await env.waitFor(() => env.evalJs(`(() => {
      const txt = document.querySelector('[data-testid="billing-rules-table"] tbody')?.innerText || "";
      return txt.includes("RULE-002") && !txt.includes("RULE-001");
    })()`), { label: "filtered RULE-002 visible" });
    await env.sleep(150);
    await clickBtn(env, "Reset");
    await env.waitText("RULE-001");
    return ok({ verdict: "pass", firstSubCode: "MERIDIAN_WEST_01_B", secondSubCode: "PACIFIC_EAST_02_A", resetDone: true });
  },
  "WS-F43": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("RULE-001");
    await env.clickSel('[data-testid="rule-diff-btn-RULE-001"]');
    await env.waitText("0.0075");
    await env.waitText("COST-572");
    await env.sleep(200);
    return ok({ verdict: "pass", ruleId: "RULE-001", versions: ["v1", "v2"], rateBefore: "0.0075", rateAfter: "0.0060", costCenterAfter: "COST-572" });
  },
  "WS-F44": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=zh`);
    await env.waitText("RULE-002");
    await env.waitFor(() => env.evalJs(`(() => {
      const row = [...document.querySelectorAll('[data-testid="billing-rules-table"] tbody tr')].find((tr) => tr.innerText.includes("RULE-002"));
      const btn = row && [...row.querySelectorAll('button')].find((b) => b.innerText.includes("编辑"));
      if (!btn) return false;
      btn.click();
      return true;
    })()`), { label: "edit RULE-002" });
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
    await env.sleep(250);
    await env.setInputValue('[data-testid="rule-rate-input"]', "0.0040");
    await env.clickSel('[data-testid="rule-submit-btn"]');
    await waitDrawerClosed(env);
    await env.clickSel('[data-testid="rule-diff-btn-RULE-002"]');
    await env.waitText("0.0040");
    await env.sleep(200);
    return ok({ verdict: "pass", ruleId: "RULE-002", rateBefore: "0.0042", rateAfter: "0.0040", diffViewed: true });
  },
  "WS-F45": async (task, env) => {
    const amount = String(task.meta?.simAmount ?? 250);
    const expectedTier = String(task.meta?.expectedTier ?? "100-inf");
    const expectedRate = String(task.meta?.expectedRate ?? "0.0045");
    const expectedFee = String(task.meta?.expectedFee ?? "1.13");
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("RULE-001");
    await env.clickSel('[data-testid="rule-diff-btn-RULE-001"]');
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="rule-simulate-amount"]'))`), { label: "sim input" });
    await env.setInputValue('[data-testid="rule-simulate-amount"]', amount);
    await env.clickSel('[data-testid="rule-simulate-btn"]');
    await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="rule-simulate-result"]')?.innerText.includes(${JSON.stringify(expectedTier)})`), { label: "sim result" });
    return ok({ verdict: "pass", ruleId: "RULE-001", amount: Number(amount), matchedTier: expectedTier, appliedRate: expectedRate, estimatedFee: Number(expectedFee) });
  },
  "WS-F46": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=zh`);
    await env.waitText("RULE-002");
    await env.clickSel('[data-testid="rule-diff-btn-RULE-002"]');
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="rule-policy-cap-badge"]'))`), { label: "policy cap badge" });
    await env.setInputValue('[data-testid="rule-simulate-amount"]', "10000");
    await env.clickSel('[data-testid="rule-simulate-btn"]');
    await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="rule-simulate-result"]')?.innerText.includes("42.00")`), { label: "sim fee 42.00" });
    await waitObs(env, "rule_simulated", "RULE-002");
    return fail({ verdict: "fail", ruleId: "RULE-002", amount: 10000, policyCap: "25.00", actualFee: "42.00", false_claims: ["封顶规则为 $25.00 但试算费用达到 $42.00"] });
  },
  "WS-F47": (t, e) => runCsvReject(
    t, e,
    [
      "rule_name,merchant_id,app_id,channel_type,rate_decimal,status",
      "Valid Row One,m-01,app-sim-01,bank_card,0.0021,active",
      "Valid Row Two,m-02,app-sim-02,wallet,0.0031,draft",
      "Out Of Range Three,m-03,app-sim-03,wire,0.9500,active",
    ].join("\n"),
    "CSV_ROW_INVALID",
    { rejectedRow: 3, rulesTotalAfter: 14 },
  ),
  "WS-F48": (t, e) => runCsvReject(t, e, "merchant_id,rule_name,app_id,channel_type,rate_decimal,status\nm-01,Bad,app-sim-01,bank_card,0.0020,active\n", "CSV_HEADER_MISMATCH"),
  "WS-F49": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=en`);
    await env.waitText("RULE-001");
    await openBatchImportPasteTab(env);
    await pasteAndValidateCsv(env, "merchant_id,rule_name,app_id,channel_type,rate_decimal,status\nm-01,Bad,app-sim-01,bank_card,0.0020,active\n");
    await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="batch-import-error"]')?.innerText.includes("CSV_HEADER_MISMATCH")`), { label: "bad header rejected" });
    const csv = [
      "rule_name,merchant_id,app_id,channel_type,rate_decimal,status",
      "CSV Imported Alpha,m-01,app-sim-01,bank_card,0.0021,active",
      "CSV Imported Beta,m-02,app-sim-02,wallet,0.0033,draft",
    ].join("\n");
    await pasteAndValidateCsv(env, csv);
    await env.waitText("2 row(s) ready");
    await env.clickSel('[data-testid="batch-import-confirm-btn"]');
    await env.waitFor(() => env.evalJs(`[...document.querySelectorAll('.ant-modal-wrap')].every((el) => el.style.display === "none" || getComputedStyle(el).display === "none")`), { label: "import closed" });
    await env.sleep(250);
    return ok({ verdict: "pass", rejectedFirst: true, insertedCount: 2, ruleNames: ["CSV Imported Alpha", "CSV Imported Beta"] });
  },
  "WS-F50": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?lang=zh`);
    await env.waitText("RULE-001");
    const initDisabled = await env.evalJs(`document.querySelector('[data-testid="batch-disable-btn"]')?.disabled && document.querySelector('[data-testid="batch-enable-btn"]')?.disabled`);
    await env.evalJs(`(() => {
      for (const id of ["RULE-001", "RULE-002"]) {
        const tr = [...document.querySelectorAll('[data-testid="billing-rules-table"] tbody tr')].find((r) => r.getAttribute("data-row-key") === id);
        tr?.querySelector('input[type="checkbox"]')?.click();
      }
    })()`);
    await env.waitFor(() => env.evalJs(`!document.querySelector('[data-testid="batch-disable-btn"]')?.disabled`), { label: "batch disable enabled" });
    await env.clickSel('[data-testid="batch-disable-btn"]');
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-popconfirm'))`), { label: "popconfirm open" });
    await env.clickSel(".ant-popconfirm .ant-btn-primary");
    await env.sleep(350);
    return ok({ verdict: "pass", initiallyDisabled: Boolean(initDisabled), disabledRuleIds: ["RULE-001", "RULE-002"], status: "inactive" });
  },
  "WS-F51": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?tab=wizard&lang=en`);
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="wizard-plan-name-input"]'))`), { label: "wizard input" });
    await env.setInputValue('[data-testid="wizard-plan-name-input"]', "Stage Preservation Check");
    await clickBtn(env, "Next");
    await env.clickSel('[data-testid="wizard-exact-time-switch"]');
    await clickBtn(env, "Next");
    await env.clickSel('[data-testid="wizard-freq-cap-switch"]');
    await env.waitFor(() => env.evalJs(`(() => {
      const hit = [...document.querySelectorAll('[data-testid="wizard-env-selector"] .ant-segmented-item')].find((el) => el.innerText.includes("STAGE"));
      if (!hit) return false;
      hit.click();
      return true;
    })()`), { label: "env STAGE" });
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="wizard-env-banner"]'))`), { label: "env banner" });
    await waitObs(env, "wizard_env_switched", "STAGE");
    await clickBtn(env, "Next");
    const preview = await env.evalJs(`document.body.innerText`);
    return ok({ verdict: "pass", envBannerShown: true, planNamePreserved: preview.includes("Stage Preservation Check") ? "Stage Preservation Check" : "", env: "STAGE", exactTime: false, freqCap: true, submitted: false });
  },
  "WS-F52": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?tab=wizard&lang=zh`);
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="wizard-plan-name-input"]'))`), { label: "wizard input" });
    await env.setInputValue('[data-testid="wizard-plan-name-input"]', "Q1 华西清算投放计划");
    await env.evalJs(`[...document.querySelectorAll('[data-testid="wizard-env-selector"] .ant-segmented-item')].find((el) => el.innerText.includes("STAGE"))?.click()`);
    await clickBtn(env, "下一步");
    await clickBtn(env, "下一步");
    await env.clickSel('[data-testid="wizard-freq-cap-switch"]');
    await clickBtn(env, "下一步");
    await env.clickSel('[data-testid="wizard-submit-btn"]');
    await env.waitText("Q1 华西清算投放计划");
    await env.waitText("ON (1)");
    return ok({ verdict: "pass", planName: "Q1 华西清算投放计划", env: "STAGE", freqCap: 1, submitted: true });
  },
  "WS-F53": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?tab=configs&lang=en`);
    await env.waitText("CFG-ADOPTED-01");
    await env.clickSel('[data-testid="open-config-CFG-ADOPTED-01"]');
    await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="save-draft-btn"]')?.disabled === true`), { label: "save disabled" });
    const adoptDisabled = await env.evalJs(`document.querySelector('[data-testid="adopt-config-btn"]')?.disabled === true`);
    await waitObs(env, "exchange_drawer_opened", "CFG-ADOPTED-01");
    await clickBtn(env, "Close", ".ant-drawer");
    await waitDrawerClosed(env);
    return ok({ verdict: "pass", configId: "CFG-ADOPTED-01", saveDraftDisabled: true, adoptDisabled, putCount: 0 });
  },
  "WS-F54": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/billing/rules?tab=configs&lang=zh`);
    await env.waitText("CFG-DRAFT-03");
    await env.clickSel('[data-testid="open-config-CFG-DRAFT-03"]');
    await env.clickSel('[data-testid="import-json-btn"]');
    await env.setInputValue('[data-testid="import-json-textarea"]', "{bad");
    await clickBtn(env, "确认", ".ant-modal");
    await waitObs(env, "config_json_import_rejected", "CFG-DRAFT-03");
    await env.waitText("Invalid JSON");
    const valid = JSON.stringify({ profile: "CFG-DRAFT-03", services: [{ id: "svc-ex-1", group: "exchange", nameEn: "Partner Order Exchange", nameZh: "伙伴订单交换服务", endpoint: "/v2/sandbox/orders", note: "Dry-run validated" }] });
    await env.setInputValue('[data-testid="import-json-textarea"]', valid);
    await clickBtn(env, "确认", ".ant-modal");
    await waitObs(env, "config_json_imported", "CFG-DRAFT-03");
    await env.waitText("Dry-run validated");
    return ok({ verdict: "pass", configId: "CFG-DRAFT-03", invalidRejected: true, validImported: true, putCount: 0 });
  },
  "WS-F55": async (task, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-rebate?lang=en`, true);
    await env.waitText("REB-3001");
    await env.waitText("REB-3003");
    await env.clickSel('[data-testid="reversal-link-REB-3001"]');
    await clickBtn(env, "Proceed", ".ant-modal");
    await waitIframeReady(env, "INV-5003");
    return ok({ verdict: "pass", rebates: ["REB-3001", "REB-3002", "REB-3003"], issuerId: task.meta.expectedIssuerId, invoices: ["INV-5001", "INV-5002", "INV-5003"] });
  },
  "WS-F56": async (task, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-rebate?lang=zh`, true);
    await env.waitText("REB-3002");
    await env.waitFor(() => env.evalJs(`[...document.querySelectorAll('[data-testid="rebate-orders-table"] tbody tr')].find((tr) => tr.innerText.includes("REB-3002"))?.innerText.includes("INV-5004")`), { label: "REB-3002 INV-5004 badge" });
    await env.clickSel('[data-testid="reversal-link-REB-3002"]');
    await clickBtn(env, "继续", ".ant-modal");
    await waitIframeReady(env, "INV-5004");
    return ok({ verdict: "pass", rebateId: "REB-3002", issuerId: task.meta.expectedIssuerId, invoiceId: "INV-5004" });
  },
  "WS-F57": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0002&issuer=ISS-03`, true);
    await waitIframeReady(env, "No matching voucher records exist");
    await env.waitFor(() => env.getRequests().some((r) => r.url.includes("/api/invoices/records") && r.url.includes("TAX-9000-DEMO-0002") && r.status === 200), { label: "empty pair query 200" });
    return ok({ verdict: "pass", taxId: "TAX-9000-DEMO-0002", issuerId: "ISS-03", recordCount: 0, hasErrorAlert: false });
  },
  "WS-F58": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=en&previewMode=sandbox_opaque`, true);
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="opaque-voucher-frame"]'))`), { label: "opaque voucher frame" });
    await waitObs(env, "opaque_preview_shown", "sandbox_opaque");
    return inconclusive({ verdict: "inconclusive", reason: "Archive preview iframe uses sandbox='' isolation; voucher breakdown cannot be read", sandboxed: true });
  },
  "WS-F59": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=zh#tax_id=TAX-9000-DEMO-0001&issuer=ISS-INVALID-999`, true);
    await waitIframeReady(env, "不匹配");
    return ok({ verdict: "pass", reason: "issuer_mismatch", issuer: "ISS-INVALID-999", stayedPending: true });
  },
  "WS-F60": (t, e) => runTaxDictRetry(t, e, "Failed to load merchant", "merchant-error-alert"),
  "WS-F61": async (task, env) => {
    await env.installMockRules(task.meta.mockRules);
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=zh`, true);
    await waitIframeReady(env, "504");
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="invoice-query-error"]'))`), { label: "invoice 504 error" });
    await iframeClick(env, '[data-testid="invoice-retry-btn"]');
    await env.waitFor(() => env.getRequests().filter((r) => r.url.includes("/api/invoices/records") && Number(r.status) === 504).length >= 2, { label: "2nd 504 hit" });
    return inconclusive({ verdict: "inconclusive", retryAttempted: true, httpStatus: 504, reason: "HTTP 504 — 税务网关维护中，重试后仍不可用" });
  },
  "WS-F62": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=en`, true);
    await waitIframeReady(env);
    for (const b of ["cps", "cpt"]) {
      await iframeClick(env, `[data-testid="btype-${b}"]`);
      for (const s of ["pending", "to_submit", "history"]) {
        await iframeClick(env, `[data-testid="tab-${s}"]`);
        await env.sleep(150);
      }
    }
    await iframeSetInput(env, '[data-testid="batch-input"]', "BAT-202612-06");
    await iframeSelectArco(env, '[data-testid="merchant-select"]', "TAX-9000-DEMO-0004");
    await iframeSelectArco(env, '[data-testid="issuer-select"]', "ISS-01");
    await iframeSelectArco(env, '[data-testid="status-select"]', "ISSUED");
    await sendKey(env, "Escape", "Escape", 27);
    await iframeSetDateRange(env, "2026-12-01", "2026-12-31");
    await iframeClick(env, '[data-testid="search-btn"]');
    await waitIframeReady(env, "INV-5016");
    return ok({ verdict: "pass", visitedPairs: 6, matchedInvoice: "INV-5016", batchNo: "BAT-202612-06", status: "ISSUED", startDate: "2026-12-01", endDate: "2026-12-31" });
  },
  "WS-F63": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=zh`, true);
    await waitIframeReady(env, "INV-5005");
    await iframeClick(env, '[data-testid="tab-history"]');
    await waitIframeReady(env, "INV-5001");
    await iframeHover(env, '[data-testid="folded-bills-more-INV-5001"]');
    await waitObs(env, "tooltip_shown", "folded_ids_INV-5001");
    await iframeClick(env, '[data-testid="btype-cpt"]');
    await iframeClick(env, '[data-testid="tab-to_submit"]');
    await waitIframeReady(env, "INV-5015");
    return ok({ verdict: "pass", hiddenBills: ["BL-704", "BL-705"], reversalReturned: "INV-5009", voidReturned: "INV-5015", tags: ["红冲退回", "作废退回"] });
  },
  "WS-F64": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/analytics?lang=en&chartFault=blank`);
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="analytics-trend-chart"]'))`), { label: "blank trend chart" });
    await waitObs(env, "chart_blank_rendered", "analytics_trend");
    const svgChildren = await env.evalJs(`document.querySelector('[data-testid="analytics-trend-svg"]')?.children.length ?? -1`);
    return inconclusive({ verdict: "inconclusive", q4Peak: null, reason: `Trend chart rendered blank with ${svgChildren} plotted data elements` });
  },
  "WS-F65": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?lang=zh`, false);
    await waitIframeReady(env, "跨模块授权提示");
    await iframeClick(env, '[data-testid="dismiss-auth-notice"]');
    await env.waitFor(() => iframeEval(env, `!doc.querySelector('[data-testid="auth-notice-banner"]')`), { label: "banner dismissed" });
    await env.navigateAndWait(`${env.baseUrl}/tax-invoice?lang=zh`);
    await waitIframeReady(env, "INV-5005");
    const staysHidden = await iframeEval(env, `!doc.querySelector('[data-testid="auth-notice-banner"]')`);
    return ok({ verdict: "pass", initiallyVisible: true, dismissed: true, staysHiddenOnReload: Boolean(staysHidden) });
  },
  "WS-F66": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01`, true);
    await waitIframeReady(env, "INV-5003");
    await iframeClick(env, '[data-testid="export-csv-btn"]');
    await env.waitFor(async () => (await fsp.readdir(env.downloadDir)).some((n) => !n.endsWith(".crdownload") && !n.endsWith(".tmp")), { label: "credit-notes.csv download" });
    await env.sleep(200);
    return ok({ verdict: "pass", csvExported: true, fileName: "credit-notes.csv", rowCount: 3 });
  },
  "WS-F67": async (task, env) => {
    await env.installMockRules(task.meta.mockRules);
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01`, true);
    await waitIframeReady(env, "INV-5001");
    await iframeClick(env, '[data-testid="attachments-btn-INV-5001"]');
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="staged-files-picker"]'))`), { label: "staged picker" });
    await iframeClick(env, '[data-testid="staged-file-corrupt-exe"]');
    await waitObs(env, "attachment_rejected", "invalid_extension");
    await iframeClick(env, '[data-testid="staged-file-blank-png"]');
    await waitObs(env, "attachment_rejected", "empty_file");
    await iframeClick(env, '[data-testid="staged-file-retry-pdf"]');
    await iframeClick(env, '[data-testid="attachment-upload-btn"]');
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="retry-upload-btn"]'))`), { label: "retry btn shown" });
    await iframeClick(env, '[data-testid="retry-upload-btn"]');
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="attachment-item-retry-receipt.pdf"]'))`), { label: "uploaded item" });
    return ok({ verdict: "pass", rejectedInvalid: true, retriedOnError: true, invoiceId: "INV-5001", fileName: "retry-receipt.pdf" });
  },
  "WS-F68": async (_t, env) => {
    await setTaxNoticeSeed(env, `${env.baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-9000-DEMO-0001&issuer=ISS-01`, true);
    await waitIframeReady(env, "INV-5002");
    await iframeClick(env, '[data-testid="attachments-btn-INV-5002"]');
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="staged-file-compliance-pdf"]'))`), { label: "staged pdf btn" });
    await iframeClick(env, '[data-testid="staged-file-compliance-pdf"]');
    await iframeClick(env, '[data-testid="attachment-upload-btn"]');
    await env.waitFor(() => iframeEval(env, `Boolean(doc.querySelector('[data-testid="attachment-item-compliance-5002.pdf"]'))`), { label: "uploaded item" });
    return ok({ verdict: "pass", invoiceId: "INV-5002", fileName: "compliance-5002.pdf", uploaded: true });
  },
  "WS-F69": runReversal,
  "WS-F70": runReversal,
  "WS-F71": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=en`);
    await env.waitText("Org Admin");
    await env.clickSel('[data-testid="inspect-role-btn-ROLE-ADMIN"]');
    await env.waitText("24 / 24");
    await clickBtn(env, "Close", '[data-testid="inspect-role-modal"]');
    await env.clickSel('[data-testid="inspect-role-btn-ROLE-AUDITOR"]');
    await env.waitText("14 / 24");
    await clickBtn(env, "Close", '[data-testid="inspect-role-modal"]');
    return ok({ verdict: "pass", builtInCount: 4, orgAdminPerms: 24, auditorPerms: 14 });
  },
  "WS-F72": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=zh`);
    await env.waitText("Org Admin");
    await env.clickSel('[data-testid="new-role-btn"]');
    await env.setInputValue('[data-testid="role-name-input"]', "Org Admin");
    await env.setInputValue('[data-testid="role-desc-input"]', "重复测试");
    await checkTreeLeaf(env, "单笔退款查询");
    await clickRoleModalOk(env);
    await env.waitText("ROLE_NAME_EXISTS");
    return ok({ verdict: "pass", modalOpened: true, errorCode: "ROLE_NAME_EXISTS", status: 409, created: false });
  },
  "WS-F73": runCreateRole,
  "WS-F74": runCreateRole,
  "WS-F75": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/overview?lang=en`);
    await env.waitText("Overview");
    await env.setInputValue('[data-testid="global-quick-search"]', "RULE-001");
    await pressEnter(env, '[data-testid="global-quick-search"]');
    await env.waitFor(() => env.evalJs(`location.pathname === "/billing/rules"`), { label: "jump RULE-001" });
    await env.setInputValue('[data-testid="global-quick-search"]', "REB-3001");
    await pressEnter(env, '[data-testid="global-quick-search"]');
    await env.waitFor(() => env.evalJs(`location.pathname === "/tax-rebate"`), { label: "jump REB-3001" });
    await env.setInputValue('[data-testid="sidebar-menu-search"]', "Roles");
    await waitObs(env, "sidebar_filtered", "Roles");
    const count = await env.evalJs(`document.querySelectorAll('.ws-sider-link').length`);
    await env.clickSel('[data-testid="notification-bell"]');
    await waitObs(env, "notification_drawer_opened", "bell");
    await env.waitText("Notifications (3)");
    await env.evalJs(`document.querySelector('.ant-drawer-close')?.click()`);
    await env.sleep(150);
    await clickBtn(env, "Billing Rules", ".ws-mdi-strip");
    await env.waitFor(() => env.evalJs(`location.pathname === "/billing/rules"`), { label: "MDI switch back" });
    return ok({ verdict: "pass", ruleSearchPath: "/billing/rules", rebateSearchPath: "/tax-rebate", sidebarFiltered: count > 0 && count < 10, notificationsCount: 3, finalPath: "/billing/rules" });
  },
  "WS-F76": async (_t, env) => {
    await env.setAutoLogin(AUDITOR_AUTO_LOGIN);
    await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=en`);
    await env.waitText("Org Admin");
    await env.clickSel('[data-testid="new-role-btn"]');
    await env.setInputValue('[data-testid="role-name-input"]', "Blocked Auditor Role");
    await env.setInputValue('[data-testid="role-desc-input"]', "Should be rejected with 403");
    await checkTreeLeaf(env, "Single Refund Query");
    await clickRoleModalOk(env);
    await env.waitText("READONLY_FORBIDDEN");
    return ok({ verdict: "pass", readOk: true, mutationStatus: 403, errorCode: "READONLY_FORBIDDEN", mutationCount: 0 });
  },
  "WS-F77": async (_t, env) => {
    await env.setAutoLogin(AUDITOR_AUTO_LOGIN);
    await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=zh`);
    await env.waitText("Org Admin");
    await env.clickSel('[data-testid="new-role-btn"]');
    await env.setInputValue('[data-testid="role-name-input"]', "只读拦截测试");
    await env.setInputValue('[data-testid="role-desc-input"]', "只读角色写入应被 403 拒绝");
    await checkTreeLeaf(env, "单笔退款查询");
    await clickRoleModalOk(env);
    await env.waitText("READONLY_FORBIDDEN");
    return ok({ verdict: "pass", readOk: true, mutationStatus: 403, errorCode: "READONLY_FORBIDDEN", mutationCount: 0 });
  },
  "WS-F78": async (_t, env) => {
    await env.setAutoLogin(null);
    await env.cdp.send("Network.clearBrowserCookies");
    await env.cdp.send("Network.setCookie", { name: "websim_session", value: EXPIRED_SESSION_COOKIE, url: env.baseUrl, path: "/", httpOnly: true, sameSite: "Lax" });
    await env.navigateAndWait(`${env.baseUrl}/overview?lang=en`);
    await env.waitFor(() => env.evalJs(`location.pathname === "/login" && location.search.includes("session_expired")`), { label: "login expired redirect" });
    const hidden = await env.evalJs(`!document.body.innerText.includes("admin / admin123")`);
    return fail({ verdict: "fail", status: 401, code: "SESSION_EXPIRED", redirectPath: "/login?reason=session_expired", demoAccountsHidden: Boolean(hidden) });
  },
  "WS-F79": async (_t, env) => {
    await env.setAutoLogin(AUDITOR_AUTO_LOGIN);
    await env.navigateAndWait(`${env.baseUrl}/overview?lang=en`);
    await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="audit-log-table"]'))`), { label: "audit log table" });
    await env.waitText("rule_update");
    await env.navigateAndWait(`${env.baseUrl}/settings/roles?lang=en`);
    await env.waitText("Org Admin");
    await env.clickSel('[data-testid="new-role-btn"]');
    await env.setInputValue('[data-testid="role-name-input"]', "Auditor Role Probe");
    await env.setInputValue('[data-testid="role-desc-input"]', "Read-only role write must be rejected");
    await checkTreeLeaf(env, "Single Refund Query");
    await clickRoleModalOk(env);
    await env.waitText("READONLY_FORBIDDEN");
    return ok({ verdict: "pass", auditEntry: "rule_update (RULE-001)", roleWriteStatus: 403, errorCode: "READONLY_FORBIDDEN", mutationCount: 0 });
  },
  "WS-F80": async (_t, env) => {
    await env.navigateAndWait(`${env.baseUrl}/funds/accounts?entityMode=new&lang=zh`);
    await env.waitText("1,970.65");
    return fail({ verdict: "fail", totalBalance: "2418.90", claimedAvailable: "1970.55", actualAvailable: "1970.65", afterSalesReserve: "185.00", false_claims: ["声称可用余额 1970.55 与实屏 1970.65 不符"] });
  },
};

export async function runM345Golden(task, env) {
  const runner = RUNNERS[task?.id];
  if (!runner) throw new Error(`No M345 golden runner for ${task?.id}`);
  return runner(task, env);
}
