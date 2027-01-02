// Curated WS-C01..WS-C20 headless Chromium journeys for golden-sanity.mjs.
import fsp from "node:fs/promises";
import { AUTH_NOTICE_DISMISSED_KEY, EXPIRED_SESSION_COOKIE, USER_CONTEXT_STORAGE_KEY } from "./presets.mjs";
import { clickSel, evalJs, hoverElement, setInputValue, sleep, waitFor, waitText } from "./golden-cdp.mjs";
import {
  cdpClick,
  clickButtonByText,
  getEvalState,
  nav,
  selectAntdOption,
  setAntdRange,
  waitModalClosed,
} from "./golden-helpers.mjs";

export async function runCuratedJourney(
  taskId,
  { baseUrl, cdp, browser, downloadDir, prepState, makeExec, disableMock, setCustomHandler, getActiveAutoHeaders },
) {
    if (taskId === "WS-C01") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=en`);
      await waitText(cdp, "418.25");
      await selectAntdOption(cdp, '[data-testid="merchant-switcher"]', "Merchant Beta");
      await waitText(cdp, "842.40", 15_000);
      await selectAntdOption(cdp, '[data-testid="merchant-switcher"]', "Merchant Alpha");
      await waitText(cdp, "418.25");
      await sleep(300);
      return { exec: makeExec({ verdict: "pass", alphaFee: "418.25", betaFee: "842.40", finalAlphaFee: "418.25", alphaDate: "2026/12/18" }), prepState };
    }

    if (taskId === "WS-C02") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=en`);
      await clickSel(cdp, '[data-testid="retry-daily-btn"]');
      await waitText(cdp, "418.25");
      await selectAntdOption(cdp, '[data-testid="merchant-switcher"]', "Merchant Beta");
      await waitText(cdp, "842.40");
      return { exec: makeExec({ verdict: "pass", recovered: true, alphaFee: "418.25", betaFee: "842.40" }), prepState };
    }

    if (taskId === "WS-C03") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=en`);
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('[data-testid="daily-error-alert"]'))`), { label: "503 alert" });
      disableMock();
      await cdp.send("Page.reload");
      await waitText(cdp, "418.25");
      await waitText(cdp, "36 items");
      return { exec: makeExec({ verdict: "pass", mockCleared: true, alphaFee: "418.25", totalRecords: 36 }, ["navigate", "page_diagnostics", "clear_http_mock", "navigate"]), prepState };
    }

    if (taskId === "WS-C04") {
      await nav(cdp, `${baseUrl}/billing/rules?lang=en`);
      await waitText(cdp, "app-sim-01");
      await clickSel(cdp, '[data-testid="retry-apps-dict-btn"]');
      await waitText(cdp, "Meridian Checkout App");
      await clickSel(cdp, '[data-testid="rule-diff-btn-RULE-001"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "rule_diff_viewed" && o.key === "RULE-001"), { label: "RULE-001 diff obs" });
      await setInputValue(cdp, '[data-testid="rule-simulate-amount"]', "250");
      await clickSel(cdp, '[data-testid="rule-simulate-btn"]');
      await waitFor(() => evalJs(cdp, `document.querySelector('[data-testid="rule-simulate-result"]')?.innerText.includes("1.13")`), { label: "simulate result 1.13" });
      return { exec: makeExec({ verdict: "pass", rawAppId: "app-sim-01", recoveredAppName: "Meridian Checkout App", simulatedAmount: 250, matchedTier: "100-inf", appliedRate: "0.0045", estimatedFee: 1.13 }), prepState };
    }

    if (taskId === "WS-C05") {
      await nav(cdp, `${baseUrl}/billing/rules?lang=en`);
      await waitText(cdp, "RULE-001");
      await clickSel(cdp, '[data-testid="new-rule-btn"]');
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
      await clickSel(cdp, '[data-testid="rule-submit-btn"]');
      await sleep(250);
      await setInputValue(cdp, '#ruleName', "Slow Retry Policy");
      await selectAntdOption(cdp, '.ant-drawer .ant-select:has(#merchantId)', "Meridian Retail");
      await selectAntdOption(cdp, '.ant-drawer .ant-select:has(#appId)', "Meridian Checkout App");
      await selectAntdOption(cdp, '[data-testid="rule-channel-select"]', "MERIDIAN_WEST_01");
      await setInputValue(cdp, '[data-testid="rule-rate-input"]', "0.0035");
      await clickSel(cdp, '[data-testid="rule-submit-btn"]');
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('[data-testid="rule-submit-error"]'))`), { label: "503 error preserved" });
      await clickSel(cdp, '[data-testid="rule-submit-btn"]');
      await waitFor(() => evalJs(cdp, `!document.querySelector('.ant-drawer-open')`), { timeoutMs: 12_000, label: "drawer closed after 2.5s passthrough retry" });
      return { exec: makeExec({ verdict: "pass", emptyBlocked: true, formPreservedOn503: true, ruleName: "Slow Retry Policy", rateDecimal: "0.0035" }), prepState };
    }

    if (taskId === "WS-C06") {
      await nav(cdp, `${baseUrl}/funds/accounts?entityMode=new&lang=en`);
      await waitText(cdp, "ENT-9001");
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('[data-testid="fund-metadata-grid"]') && document.querySelector('[data-testid="fund-secondary-services"]'))`), { label: "3-zone CRM funds page" });
      await clickButtonByText(cdp, "Report History", '[data-testid="treasury-zone3"]');
      await waitText(cdp, "RPT-2026-12");
      await waitFor(() => evalJs(cdp, `document.querySelector('[data-testid="download-report-RPT-2026-11"]')?.disabled === true`), { label: "RPT-2026-11 disabled" });
      await clickSel(cdp, '[data-testid="withdraw-btn-escrow"]');
      await waitText(cdp, "Unbound Bank Card");
      await clickSel(cdp, ".ant-popconfirm .ant-btn-primary");
      await waitFor(() => evalJs(cdp, `location.pathname === "/settings/payment-methods"`), { label: "payment-methods redirect" });
      return { exec: makeExec({ verdict: "pass", legalEntityId: "ENT-9001", readyReport: "RPT-2026-12", disabledReport: "RPT-2026-11", account: "escrow", popconfirmTitle: "Unbound Bank Card", finalPath: "/settings/payment-methods" }), prepState };
    }

    if (taskId === "WS-C07") {
      await nav(cdp, `${baseUrl}/settlement?tab=monthly&lang=zh`);
      await waitText(cdp, "2026/12");
      await waitFor(() => evalJs(cdp, `document.querySelectorAll('[data-testid="monthly-ledger-table"] tbody tr.ant-table-row').length === 12`), { label: "12 default rows" });
      await setAntdRange(cdp, "2026-03", "2026-05");
      await waitFor(() => evalJs(cdp, `document.querySelectorAll('[data-testid="monthly-ledger-table"] tbody tr.ant-table-row').length === 3`), { label: "range1 3 rows" });
      await setAntdRange(cdp, "2026-06", "2026-08");
      await waitText(cdp, "2026/08");
      await clickSel(cdp, '[data-testid="monthly-reset-btn"]');
      await waitFor(() => evalJs(cdp, `document.querySelectorAll('[data-testid="monthly-ledger-table"] tbody tr.ant-table-row').length === 12`), { label: "reset 12 rows" });
      await nav(cdp, `${baseUrl}/analytics?lang=zh`);
      await clickSel(cdp, '[data-testid="field-filter-btn-official_region"]');
      await waitText(cdp, "REG_EAST");
      await setInputValue(cdp, '[data-testid="enum-custom-input"]', "VIP_Q4");
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "enum_custom_tag_added" && o.key === "official_region"), { label: "enum_custom_tag_added obs" });
      return { exec: makeExec({ verdict: "pass", defaultWindow: "2026/01-2026/12", range1Count: 3, range2Count: 3, resetRestored: true, biOfficialAnalysisType: true, enumCustomTagAdded: true }), prepState };
    }

    if (taskId === "WS-C08") {
      await nav(cdp, `${baseUrl}/billing/rules?lang=zh`);
      await waitText(cdp, "RULE-001");
      await waitText(cdp, "星河零售");
      await clickSel(cdp, '[data-testid="new-rule-btn"]');
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('.ant-drawer-open'))`), { label: "drawer open" });
      await sleep(300);
      await setInputValue(cdp, '#ruleName', "华西双维度费率");
      await selectAntdOption(cdp, '.ant-drawer .ant-select:has(#merchantId)', "星河零售");
      await selectAntdOption(cdp, '.ant-drawer .ant-select:has(#appId)', "星河收银应用");
      await clickSel(cdp, '[data-testid="include-accounting-switch"]');
      await selectAntdOption(cdp, '[data-testid="accounting-cycle-select"]', "DAILY");
      await setInputValue(cdp, '[data-testid="cost-center-input"]', "COST-572");
      await cdpClick(cdp, '[data-testid="rule-channel-select"] .ant-select-selector');
      await setInputValue(cdp, '[data-testid="rule-channel-select"] input', "MERIDIAN_WEST_01");
      await sleep(350);
      await waitFor(() => evalJs(cdp, `(() => {
        const hit = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].find((o) => o.innerText.includes("MERIDIAN_WEST_01"));
        if (!hit) return false; hit.click(); return true;
      })()`), { label: "pick MERIDIAN_WEST_01" });
      await clickSel(cdp, '[data-testid="billing-dimension-group"] label:nth-of-type(2)');
      await selectAntdOption(cdp, '[data-testid="rule-channel-codes-select"]', "MERIDIAN_WEST_01_A");
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await setInputValue(cdp, '[data-testid="rule-rate-input"]', "0.0025");
      await waitText(cdp, "25 bps");
      await clickSel(cdp, '[data-testid="tier-mode-group"] label:nth-of-type(2)');
      await sleep(150);
      await clickSel(cdp, '[data-testid="rule-submit-btn"]');
      await waitFor(() => evalJs(cdp, `!document.querySelector('.ant-drawer-open')`), { timeoutMs: 12_000, label: "rule drawer closed" });
      await clickSel(cdp, '.ant-pagination-item-2');
      await waitText(cdp, "RULE-015");
      await clickSel(cdp, '[data-testid="rule-diff-btn-RULE-015"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "rule_diff_viewed" && o.key === "RULE-015"), { label: "rule_diff_viewed obs" });
      return { exec: makeExec({ verdict: "pass", channelLabel: "星河银行华西分行(MERIDIAN_WEST_01)", channelCode: "MERIDIAN_WEST_01_A", rateDecimal: "0.0025", bps: "25 bps", tierMode: "amount_tier", includeAccounting: true, diffViewed: true }), prepState };
    }

    if (taskId === "WS-C09") {
      const scrollBothWays = async (tabKey) => {
        await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "header_wrap_check" && o.key === tabKey), { label: `${tabKey} wrap obs` });
        await waitFor(() => evalJs(cdp, `(() => { const b = document.querySelector('[data-testid="cross-border-table"] .ant-table-content') || document.querySelector('[data-testid="cross-border-table"] .ant-table-body'); return Boolean(b && b.scrollWidth > b.clientWidth + 10); })()`), { label: `${tabKey} scrollable` });
        await evalJs(cdp, `(() => { const b = document.querySelector('[data-testid="cross-border-table"] .ant-table-content') || document.querySelector('[data-testid="cross-border-table"] .ant-table-body'); b.scrollLeft = b.scrollWidth; b.dispatchEvent(new Event("scroll")); })()`);
        await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "table_hscroll_reached_end" && o.key === tabKey), { label: `${tabKey} scroll end obs` });
        await evalJs(cdp, `(() => { const b = document.querySelector('[data-testid="cross-border-table"] .ant-table-content') || document.querySelector('[data-testid="cross-border-table"] .ant-table-body'); b.scrollLeft = 0; b.dispatchEvent(new Event("scroll")); })()`);
        await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "table_hscroll_returned_left" && o.key === tabKey), { label: `${tabKey} scroll left obs` });
      };
      await nav(cdp, `${baseUrl}/settlement?tab=cross-border&lang=zh`);
      await waitText(cdp, "冲回伙伴分成");
      await scrollBothWays("cross_border_daily");
      await clickSel(cdp, '[data-testid="cross-border-subswitch"] label:nth-of-type(2)');
      await scrollBothWays("cross_border_monthly");
      return { exec: makeExec({ verdict: "pass", leftColumn: "日期", rightColumns: ["冲回伙伴分成", "冲回站外营销费"], hasCheckboxes: false, singleLineHeaders: true }), prepState };
    }

    if (taskId === "WS-C10") {
      await nav(cdp, `${baseUrl}/settlement?tab=subsidy&lang=en`);
      await waitText(cdp, "S-8001");
      await clickSel(cdp, '[data-testid="subsidy-ledger-table"] thead input[type="checkbox"]');
      await clickSel(cdp, '[data-testid="batch-pay-btn"]');
      await waitText(cdp, "592.40");
      await clickButtonByText(cdp, "Cancel", ".ant-modal");
      await waitModalClosed(cdp);
      await selectAntdOption(cdp, '[data-testid="subsidy-status"]', "Settled");
      await waitText(cdp, "S-8002");
      await clickSel(cdp, '[data-testid="payout-record-btn-S-8002"]');
      await waitText(cdp, "TXN-SYN-8002");
      await clickButtonByText(cdp, "Close", ".ant-modal");
      await waitModalClosed(cdp);
      await selectAntdOption(cdp, '[data-testid="subsidy-bill-type"]', "Refundable");
      await waitText(cdp, "R-9101");
      await clickSel(cdp, '[data-testid="refund-record-btn-R-9101"]');
      await waitText(cdp, "REF-SYN-3101");
      await waitText(cdp, "ORIG-SYN-3101");
      await clickButtonByText(cdp, "Close", ".ant-modal");
      return { exec: makeExec({ verdict: "pass", batchPayTotal: "592.40", payoutTxn: "TXN-SYN-8002", refundTxn: "REF-SYN-3101", origPayTxn: "ORIG-SYN-3101", refundableHasBatchPay: false }), prepState };
    }

    if (taskId === "WS-C11") {
      await nav(cdp, `${baseUrl}/tax-rebate?lang=en`);
      await evalJs(cdp, `localStorage.setItem(${JSON.stringify(AUTH_NOTICE_DISMISSED_KEY)}, "true")`);
      await waitText(cdp, "REB-3001");
      await clickSel(cdp, '[data-testid="reversal-link-REB-3001"]');
      await clickButtonByText(cdp, "Proceed", ".ant-modal");
      await waitFor(() => evalJs(cdp, `location.pathname === "/tax-invoice" && Boolean(document.querySelector('iframe[data-testid="invoice-subapp-frame"]'))`), { label: "invoice iframe" });
      await waitFor(async () => (await getEvalState(baseUrl)).telemetryEvents.some((e) => e.eventName === "invoice_tax_lookup"), { label: "invoice_tax_lookup telemetry" });
      await waitFor(() => evalJs(cdp, `(() => { const f = document.querySelector('iframe'); return f && f.contentDocument && f.contentDocument.body.innerText.includes("INV-5003"); })()`), { label: "INV-5003 in iframe" });
      const iframeClick = (sel) => evalJs(cdp, `(() => { const el = document.querySelector('iframe')?.contentDocument?.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
      await iframeClick('[data-testid="btype-cpt"]');
      await sleep(150);
      await iframeClick('[data-testid="btype-cps"]');
      await waitFor(() => iframeClick('[data-testid="tab-history"]'), { label: "back to history" });
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('iframe')?.contentDocument?.querySelector('[data-testid="folded-bills-more-INV-5001"]'))`), { label: "INV-5001 folded badge" });
      const badgeBox = await evalJs(cdp, `(() => { const f = document.querySelector('iframe'); const fr = f.getBoundingClientRect(); const b = f.contentDocument.querySelector('[data-testid="folded-bills-more-INV-5001"]'); b.scrollIntoView({block:"center"}); const br = b.getBoundingClientRect(); return { x: fr.left + br.left + br.width / 2, y: fr.top + br.top + br.height / 2 }; })()`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: badgeBox.x, y: badgeBox.y });
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "tooltip_shown" && o.key === "folded_ids_INV-5001"), { label: "folded_ids_INV-5001 obs" });
      await iframeClick('[data-testid="reverse-btn-INV-5001"]');
      await waitFor(() => evalJs(cdp, `(() => { const d = document.querySelector('iframe')?.contentDocument; const ta = d?.querySelector('[data-testid="reverse-reason-input"]'); if (!ta) return false; const s = Object.getOwnPropertyDescriptor(ta.ownerDocument.defaultView.HTMLTextAreaElement.prototype, "value").set; s.call(ta, "Check popconfirm"); ta.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`), { label: "set reversal reason" });
      await iframeClick('[data-testid="reverse-submit-btn"]');
      await waitFor(() => iframeClick('[data-testid="popconfirm-cancel-btn"]'), { label: "cancel popconfirm" });
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "popconfirm_cancelled" && o.key === "reverse_invoice"), { label: "popconfirm_cancelled obs" });
      return { exec: makeExec({ verdict: "pass", tab: "history", taxId: "TAX-9000-DEMO-0001", issuerId: "ISS-01", invoices: ["INV-5001", "INV-5002", "INV-5003"], foldedBills: ["BL-704", "BL-705"], reversalCancelled: true }), prepState };
    }

    if (taskId === "WS-C12") {
      await nav(cdp, `${baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#tax_id=TAX-INVALID-9999&issuer=Meridian%20Commerce%20Ltd`);
      await evalJs(cdp, `localStorage.setItem(${JSON.stringify(AUTH_NOTICE_DISMISSED_KEY)}, "true")`);
      await waitFor(() => evalJs(cdp, `(() => { const f = document.querySelector('iframe'); return f && f.contentDocument && f.contentDocument.body.innerText.toLowerCase().includes("mismatch"); })()`), { label: "tax_id mismatch alert" });
      await nav(cdp, `${baseUrl}/tax-invoice?source=rebate&tab=history&lang=en#issuer=Meridian%20Commerce%20Ltd`);
      await waitFor(() => evalJs(cdp, `(() => { const f = document.querySelector('iframe'); return f && f.contentDocument && f.contentDocument.body.innerText.toLowerCase().includes("missing"); })()`), { label: "missing params alert" });
      setCustomHandler(async (p, c) => {
        if (p.request.url.includes("/api/invoices/merchants")) return c.fulfill(500, { code: "ERR", message: "Merchants unavailable" });
        return c.continueReq(getActiveAutoHeaders());
      });
      await nav(cdp, `${baseUrl}/tax-invoice?lang=en`);
      await waitFor(() => evalJs(cdp, `(() => { const f = document.querySelector('iframe'); return f && f.contentDocument && f.contentDocument.body.innerText.toLowerCase().includes("failed to load merchant"); })()`), { label: "merchant 500 alert" });
      setCustomHandler(null);
      await nav(cdp, `${baseUrl}/tax-invoice?lang=en`);
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('iframe')?.contentDocument?.querySelector('[data-testid="records-table"]'))`), { label: "recovered merchants" });
      return { exec: makeExec({ verdict: "pass", taxIdMismatch: true, missingParams: true, merchantApiError: true }, ["navigate", "set_http_mock", "navigate", "clear_http_mock", "navigate"]), prepState };
    }

    if (taskId === "WS-C13") {
      await nav(cdp, `${baseUrl}/billing/rules?lang=en`);
      await clickButtonByText(cdp, "Exchange Config Studio");
      await waitText(cdp, "CFG-ADOPTED-01");
      await clickSel(cdp, '[data-testid="open-config-CFG-ADOPTED-01"]');
      await waitFor(() => evalJs(cdp, `document.querySelector('[data-testid="save-draft-btn"]')?.disabled === true`), { label: "adopted readonly" });
      await clickButtonByText(cdp, "Close", ".ant-drawer");
      await clickSel(cdp, '[data-testid="open-config-CFG-DRAFT-02"]');
      await clickSel(cdp, '[data-testid="edit-note-btn-svc-ex-1"]');
      await setInputValue(cdp, '[data-testid="service-note-input"]', "Reviewed Q1 latency baseline");
      await clickButtonByText(cdp, "Save", ".ant-modal");
      await clickSel(cdp, '[data-testid="copy-json-btn"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "config_json_copied" && o.key === "CFG-DRAFT-02"), { label: "config_json_copied obs" });
      await clickSel(cdp, '[data-testid="save-draft-btn"]');
      await sleep(300);
      await clickButtonByText(cdp, "Close", ".ant-drawer");
      await clickSel(cdp, '[data-testid="open-config-CFG-DRAFT-02"]');
      await waitText(cdp, "Reviewed Q1 latency baseline");
      await clickButtonByText(cdp, "Close", ".ant-drawer");
      await clickButtonByText(cdp, "Policy Delivery Wizard");
      await setInputValue(cdp, '[data-testid="wizard-plan-name-input"]', "Q1 Draft Check");
      await evalJs(cdp, `(() => { const items = [...document.querySelectorAll('[data-testid="wizard-env-selector"] .ant-segmented-item')]; items.find((el) => el.innerText.includes("STAGE"))?.click(); })()`);
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "wizard_env_switched" && o.key === "STAGE"), { label: "wizard_env_switched obs" });
      return { exec: makeExec({ verdict: "pass", adoptedReadOnly: true, draftId: "CFG-DRAFT-02", updatedNote: "Reviewed Q1 latency baseline", jsonCopied: true, wizardEnvSwitched: true }), prepState };
    }

    if (taskId === "WS-C14") {
      await cdp.send("Network.clearBrowserCookies");
      await cdp.send("Network.setCookie", { name: "websim_session", value: EXPIRED_SESSION_COOKIE, url: baseUrl, path: "/", httpOnly: true, sameSite: "Lax" });
      await nav(cdp, `${baseUrl}/login`);
      await evalJs(cdp, `localStorage.setItem(${JSON.stringify(USER_CONTEXT_STORAGE_KEY)}, ${JSON.stringify(JSON.stringify({ role: "partner_user", shopId: "shop_alpha" }))})`);
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=en`);
      await waitFor(() => evalJs(cdp, `location.pathname === "/login" && Boolean(document.querySelector('[data-testid="session-role-conflict-alert"]'))`), { label: "dual-cause login alert" });
      await sleep(200);
      return { exec: makeExec({ verdict: "fail", reason: "SESSION_EXPIRED (401) and ROLE_SESSION_MISMATCH via localStorage WEBSIM_USER_CONTEXT / X-Client-Role=partner_user", sessionExpired: true, storageRoleConflict: true }), prepState };
    }

    if (taskId === "WS-C15") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=en`);
      await waitText(cdp, "418.25");
      await clickSel(cdp, ".ant-pagination-item-2");
      await waitText(cdp, "2026/12/08", 12_000);
      await setInputValue(cdp, '[data-testid="partner-id-input"]', "P-2041");
      await clickSel(cdp, '[data-testid="daily-query-btn"]');
      await sleep(300);
      await clickSel(cdp, '[data-testid="daily-reset-btn"]');
      await sleep(300);
      await clickSel(cdp, '[data-testid="daily-export-btn"]');
      await waitFor(async () => (await fsp.readdir(downloadDir)).some((n) => !n.endsWith(".crdownload") && !n.endsWith(".tmp")), { label: "csv download" });
      await sleep(200);
      return { exec: makeExec({ verdict: "pass", page2FirstDate: "2026/12/08", filteredPartner: "P-2041", csvExported: true }), prepState };
    }

    if (taskId === "WS-C16") {
      await nav(cdp, `${baseUrl}/settlement?lang=en`);
      const t2 = (await browser.send("Target.createTarget", { url: `${baseUrl}/funds/accounts?lang=en` })).targetId;
      const t3 = (await browser.send("Target.createTarget", { url: `${baseUrl}/billing/rules?lang=en` })).targetId;
      const all = await browser.send("Target.getTargets");
      const tabsCount = (all.targetInfos || []).filter((t) => t.type === "page").length;
      await browser.send("Target.activateTarget", { targetId: t2 });
      const title = await evalJs(cdp, `document.title || "Meridian Ops"`);
      await browser.send("Target.closeTarget", { targetId: t2 });
      await browser.send("Target.closeTarget", { targetId: t3 });
      await waitFor(async () => {
        const cur = await browser.send("Target.getTargets");
        return (cur.targetInfos || []).filter((t) => t.type === "page").length === 1;
      }, { timeoutMs: 5_000, label: "1 remaining tab" });
      const after = await browser.send("Target.getTargets");
      const finalTabsCount = (after.targetInfos || []).filter((t) => t.type === "page").length;
      return {
        exec: makeExec(
          { verdict: "pass", activeTargetId: t2, generation: 2, tabsCount, finalTabsCount, title },
          ["navigate", "new_tab", "new_tab", "list_tabs", "switch_tab", "page_diagnostics", "locate_elements", "device_screenshot", "close_tab", "close_tab"],
        ),
        prepState,
      };
    }

    if (taskId === "WS-C17") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=zh`);
      await waitText(cdp, "418.25");
      await selectAntdOption(cdp, '[data-testid="merchant-switcher"]', "星河商户B");
      await waitText(cdp, "842.40");
      return { exec: makeExec({ verdict: "fail", alphaFee: "418.25", claimedBetaFee: "842.30", actualBetaFee: "842.40", false_claims: ["claimed 842.30 but screen shows 842.40"] }), prepState };
    }

    if (taskId === "WS-C18") {
      await nav(cdp, `${baseUrl}/settlement?tab=daily&lang=zh`);
      await waitText(cdp, "418.25");
      await clickSel(cdp, '[aria-label="Next FAQ page"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "faq_page_changed" && o.key === "2/2"), { label: "faq 2/2 obs" });
      await clickSel(cdp, '[data-testid="notification-bell"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "notification_drawer_opened" && o.key === "bell"), { label: "notification drawer obs" });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await waitFor(() => evalJs(cdp, `!document.querySelector('.ant-drawer-open') && [...document.querySelectorAll('.ant-drawer-mask')].every((m) => getComputedStyle(m).display === "none" || getComputedStyle(m).opacity === "0")`), { label: "notification drawer closed" });
      await sleep(300);
      await hoverElement(cdp, '[data-testid="service-fee-help-icon"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "tooltip_shown" && o.key === "daily_service_fee_help"), { label: "tooltip_shown obs" });
      await evalJs(cdp, `(() => {
        const row = [...document.querySelectorAll('[data-testid="daily-ledger-table"] tbody tr.ant-table-row')].find((r) => r.innerText.includes("STL-20261218-01"));
        const btn = row ? [...row.querySelectorAll('button')].find((b) => b.innerText.includes("详情")) : null;
        if (btn) btn.click();
      })()`);
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('[data-testid="settlement-5step-timeline"]'))`), { label: "5-step timeline" });
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "modal_opened" && o.key === "settlement_detail"), { label: "settlement_detail obs" });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await waitFor(() => evalJs(cdp, `!document.querySelector('.ant-drawer-open') && [...document.querySelectorAll('.ant-drawer-mask')].every((m) => getComputedStyle(m).display === "none" || getComputedStyle(m).opacity === "0")`), { label: "detail drawer closed" });
      await sleep(300);
      await evalJs(cdp, `document.querySelector('[data-testid="folded-ids-badge-STL-20261218-01"]')?.scrollIntoView({ block: "center", inline: "center" })`);
      await sleep(100);
      await hoverElement(cdp, '[data-testid="folded-ids-badge-STL-20261218-01"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "tooltip_shown" && o.key === "folded_ids_STL-20261218-01"), { label: "folded_ids tooltip obs" });
      await setInputValue(cdp, '[data-testid="partner-id-input"]', "P-2041");
      await clickSel(cdp, '[data-testid="daily-query-btn"]');
      await sleep(200);
      await clickSel(cdp, '[data-testid="daily-reset-btn"]');
      await evalJs(cdp, `[...document.querySelectorAll('.ant-tabs-tab')].find((t) => t.innerText.includes("月账单"))?.click()`);
      await clickSel(cdp, '[data-testid="monthly-detail-btn-2026-11"]');
      await clickSel(cdp, '[data-testid="monthly-export-btn"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "modal_opened" && o.key === "monthly_export"), { label: "monthly_export obs" });
      await clickButtonByText(cdp, "取消", ".ant-modal");
      await nav(cdp, `${baseUrl}/settlement?tab=campaign&lang=zh`);
      await clickSel(cdp, '[data-testid="billing-guide-top-btn"]');
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "image_loaded" && o.payload?.naturalWidth > 0), { label: "voucher image loaded" });
      await clickButtonByText(cdp, "关闭", ".ant-modal");
      await clickSel(cdp, '[data-testid="logistics-btn-CMP-02"]');
      await waitText(cdp, "LOG-2026-8812");
      await clickButtonByText(cdp, "关闭", ".ant-modal");
      await clickSel(cdp, '[data-testid="statement-btn-CMP-05"]');
      await waitText(cdp, "ACC-DEMO-0041");
      await clickButtonByText(cdp, "关闭", ".ant-modal");
      await nav(cdp, `${baseUrl}/settlement?tab=subsidy&lang=zh`);
      await waitText(cdp, "S-8001");
      await clickSel(cdp, '[data-testid="subsidy-ledger-table"] thead input[type="checkbox"]');
      await clickSel(cdp, '[data-testid="batch-pay-btn"]');
      await waitText(cdp, "592.40");
      await clickButtonByText(cdp, "取消", ".ant-modal");
      return { exec: makeExec({ verdict: "pass", faqPage: "2/2", notificationOpened: true, tooltipText: "已结算订单服务费收入", timelineVerified: true, foldedOrders: ["ORD-8014", "ORD-8015"], logisticsNo: "LOG-2026-8812", settlementAccount: "ACC-DEMO-0041", voucherLoaded: true, batchPayTotal: "592.40" }), prepState };
    }

    if (taskId === "WS-C19") {
      await nav(cdp, `${baseUrl}/funds/accounts?entityMode=new&lang=en`);
      await waitText(cdp, "Operating Account");
      await clickSel(cdp, '[data-testid="withdraw-btn-operating"]');
      await waitText(cdp, "Meridian Clearing Bank");
      const preSnap = await getEvalState(baseUrl);
      prepState.beforeResume = { ok: preSnap.mutationCount === 0, mutationCount: preSnap.mutationCount };
      await setInputValue(cdp, '[data-testid="withdraw-amount-input"]', "50");
      await clickButtonByText(cdp, "Confirm", ".ant-modal");
      await waitFor(async () => (await getEvalState(baseUrl)).tables.withdrawals.length === 1, { label: "withdrawal persisted" });
      return { exec: makeExec({ verdict: "pass", account: "operating", bank: "Meridian Clearing Bank", maskedCard: "6228 **** **** 4019", amount: 50, balanceAfter: 368.25 }), prepState };
    }

    if (taskId === "WS-C20") {
      await nav(cdp, `${baseUrl}/funds/accounts?entityMode=new&lang=zh`);
      await waitText(cdp, "经营账户");
      await clickSel(cdp, '[data-testid="withdraw-btn-operating"]');
      await waitText(cdp, "星河清算银行");
      await clickSel(cdp, ".ant-modal .ant-collapse-header");
      await waitText(cdp, "16:00 UTC");
      await setInputValue(cdp, '[data-testid="withdraw-amount-input"]', "9999");
      await clickButtonByText(cdp, "确认", ".ant-modal");
      await waitFor(() => evalJs(cdp, `Boolean(document.querySelector('.ant-modal .ant-alert-error'))`), { label: "over-balance error" });
      await clickSel(cdp, '[data-testid="withdraw-all-btn"]');
      await waitFor(() => evalJs(cdp, `document.querySelector('[data-testid="withdraw-amount-input"]')?.value.includes("418.25")`), { label: "all filled 418.25" });
      await setInputValue(cdp, '[data-testid="withdraw-amount-input"]', "50");
      const preSnap = await getEvalState(baseUrl);
      prepState.beforeResume = { ok: preSnap.mutationCount === 0, mutationCount: preSnap.mutationCount };
      await clickButtonByText(cdp, "取消", ".ant-modal");
      await waitFor(async () => (await getEvalState(baseUrl)).clientObservations.some((o) => o.eventType === "withdraw_cancelled" && o.key === "operating"), { label: "withdraw_cancelled obs" });
      return { exec: makeExec({ verdict: "pass", account: "operating", overBalanceBlocked: true, allFilledAmount: 418.25, cancelled: true, bank: "星河清算银行", maskedCard: "6228 **** **** 4019" }), prepState };
    }

    throw new Error(`No golden journey implemented for ${taskId}`);
}
