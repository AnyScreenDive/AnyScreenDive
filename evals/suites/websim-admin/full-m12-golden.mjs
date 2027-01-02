// Golden headless-Chromium runners for Module 1 (WS-F01..WS-F21)
// and Module 2 (WS-F22..WS-F34). Pure ESM, zero external dependencies.
import fsp from "node:fs/promises";

function renderUrl(raw, baseUrl) {
  return String(raw || "").replaceAll("__WEBSIM__", String(baseUrl || "").replace(/\/+$/, ""));
}

async function cdpClick(env, selector) {
  const box = await env.waitFor(() => env.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`), { label: `locate ${selector}` });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
}

async function selectAntdOption(env, triggerSelector, optionText) {
  const inner = `${triggerSelector} .ant-select-selector`;
  const hasInner = await env.evalJs(`Boolean(document.querySelector(${JSON.stringify(inner)}))`);
  await cdpClick(env, hasInner ? inner : triggerSelector);
  await env.waitFor(() => env.evalJs(`(() => {
    const items = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')];
    const hit = items.find((el) => el.innerText.includes(${JSON.stringify(optionText)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `select option "${optionText}"` });
}

async function closeSelectDropdown(env) {
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await env.sleep(120);
}

async function clickTabByText(env, needle) {
  await env.waitFor(() => env.evalJs(`(() => {
    const hit = [...document.querySelectorAll('.ant-tabs-tab')].find((t) => t.innerText.includes(${JSON.stringify(needle)}));
    if (!hit) return false;
    hit.click();
    return true;
  })()`), { label: `tab "${needle}"` });
}

async function clickButtonIn(env, scopeSelector, textNeedle) {
  await env.waitFor(() => env.evalJs(`(() => {
    const roots = [...document.querySelectorAll(${JSON.stringify(scopeSelector)})].filter((r) => {
      const wrap = r.closest('.ant-modal-wrap, .ant-drawer');
      return !wrap || getComputedStyle(wrap).display !== "none";
    });
    for (const root of roots) {
      const btns = [...root.querySelectorAll('button')];
      const hit = btns.find((b) => !b.disabled && b.innerText.replace(/\\s+/g, "").includes(${JSON.stringify(String(textNeedle).replace(/\s+/g, ""))}));
      if (hit) { hit.click(); return true; }
    }
    return false;
  })()`), { label: `button "${textNeedle}" in ${scopeSelector}` });
}

async function waitObs(env, eventType, key) {
  await env.waitFor(async () => {
    const res = await fetch(`${env.baseUrl}/api/__eval/state`);
    if (!res.ok) return false;
    const state = await res.json();
    return (state.clientObservations || []).some((o) => o.eventType === eventType && (key === undefined || o.key === key));
  }, { timeoutMs: 10_000, label: `obs ${eventType}:${key || "*"}` });
}

async function waitDownloadFile(downloadDir, env) {
  await env.waitFor(async () => {
    const files = await fsp.readdir(downloadDir).catch(() => []);
    return files.some((n) => !n.endsWith(".crdownload") && !n.endsWith(".tmp"));
  }, { timeoutMs: 10_000, label: "downloaded CSV file" });
  await env.sleep(200);
}

async function pressEnter(env) {
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await env.sleep(150);
}

async function setRangePickerInput(env, containerSelector, idx, value) {
  const box = await env.waitFor(() => env.evalJs(`(() => {
    let inputs = document.querySelectorAll(${JSON.stringify(`${containerSelector} input`)});
    if (inputs.length < 2) inputs = document.querySelectorAll('.ant-picker-range input');
    const el = inputs[${idx}];
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  })()`), { label: `range input ${containerSelector}[${idx}]` });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await env.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await env.evalJs(`(() => {
    let inputs = document.querySelectorAll(${JSON.stringify(`${containerSelector} input`)});
    if (inputs.length < 2) inputs = document.querySelectorAll('.ant-picker-range input');
    const el = inputs[${idx}];
    if (el) { el.focus(); el.select(); }
  })()`);
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await env.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await env.cdp.send("Input.insertText", { text: String(value) });
  await pressEnter(env);
}

async function waitModalHidden(env) {
  await env.waitFor(() => env.evalJs(`[...document.querySelectorAll('.ant-modal-wrap')].every((w) => w.style.display === "none" || getComputedStyle(w).display === "none")`), { label: "modal closed" });
  await env.sleep(150);
}

async function setAntdInputNumber(env, selector, value) {
  await env.setInputValue(selector, String(value));
  await env.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (el) el.blur();
  })()`);
  await env.sleep(180);
}

async function scrollCrossBorderRoundTrip(env, tabKey) {
  await env.evalJs(`(() => {
    const c = document.querySelector('[data-testid="cross-border-table"] .ant-table-content') ||
      document.querySelector('[data-testid="cross-border-table"] .ant-table-body');
    if (c) c.scrollLeft = c.scrollWidth;
  })()`);
  await waitObs(env, "table_hscroll_reached_end", tabKey);
  await env.evalJs(`(() => {
    const c = document.querySelector('[data-testid="cross-border-table"] .ant-table-content') ||
      document.querySelector('[data-testid="cross-border-table"] .ant-table-body');
    if (c) c.scrollLeft = 0;
  })()`);
  await waitObs(env, "table_hscroll_returned_left", tabKey);
}

async function fillAndSaveCampaignTrackingZh(env, campaignId, trackingNo, courier) {
  await env.clickSel(`[data-testid="tracking-btn-${campaignId}"]`);
  await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('#trackingNo'))`), { label: "tracking modal input" });
  await env.setInputValue("#trackingNo", trackingNo);
  await env.setInputValue("#courier", courier);
  await clickButtonIn(env, ".ant-modal", "保存");
}

export async function runM12Golden(task, env) {
  const startUrl = renderUrl(task.meta?.startUrl, env.baseUrl);
  const kind = task.meta?.verifyKind || "";
  await env.setAutoLogin(task.meta?.autoLoginValue || "org_admin:admin-eval-token");
  if (Array.isArray(task.meta?.mockRules) && task.meta.mockRules.length > 0 && typeof env.installMockRules === "function") {
    await env.installMockRules(task.meta.mockRules);
  }

  switch (kind) {
    case "m1_daily_draft_isolation": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-20261218-01");
      await selectAntdOption(env, '[data-testid="daily-status-select"]', "Payout Failed");
      await closeSelectDropdown(env);
      await selectAntdOption(env, '[data-testid="entity-selector"]', "Merchant Beta");
      await env.clickSel('[data-testid="daily-reset-btn"]');
      await env.sleep(300);
      await env.waitText("STL-20261218-01");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          draftAutoFetched: false,
          resetPreservedRows: true,
          visibleStatement: "STL-20261218-01",
          visibleFee: "418.25",
        }),
      };
    }

    case "m1_committed_entity_persist": {
      await env.navigateAndWait(startUrl);
      await env.waitText("418.25");
      await selectAntdOption(env, '[data-testid="entity-selector"]', "星河商户B");
      await env.sleep(250);
      const premature = (env.getRequests?.() || []).some((r) => String(r?.url || "").includes("/api/settlement/daily") && String(r?.url || "").includes("shopId=shop_beta"));
      if (premature) throw new Error("Premature GET /api/settlement/daily?shopId=shop_beta before Search");
      await env.clickSel('[data-testid="daily-query-btn"]');
      await env.waitText("842.40");
      await clickTabByText(env, "月账单");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="committed-entity-badge"]')?.innerText.includes("shop_beta")`), { label: "monthly shop_beta badge" });
      await clickTabByText(env, "补贴账单");
      await env.waitText("S-8001");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="committed-entity-badge"]')?.innerText.includes("shop_beta")`), { label: "subsidy shop_beta badge" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          committedEntity: "shop_beta",
          betaFee: "842.40",
          monthlyEntity: "shop_beta",
          subsidyEntity: "shop_beta",
        }),
      };
    }

    case "m1_folded_ids_and_faq": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-20261218-01");
      await env.hoverElement('[data-testid="folded-ids-badge-STL-20261218-01"]');
      await waitObs(env, "tooltip_shown", "folded_ids_STL-20261218-01");
      await env.clickSel('[data-testid="lifecycle-faq-card"] button[aria-label="Next FAQ page"]');
      await env.waitText("2/2");
      await env.clickSel('[data-testid="lifecycle-faq-card"] .ws-faq-item');
      await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('.ant-modal-body'))`), { label: "FAQ modal open" });
      await clickButtonIn(env, ".ant-modal", "Close");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          hiddenOrderIds: ["ORD-8014", "ORD-8015"],
          faqPage: "2/2",
          faqModalOpened: true,
        }),
      };
    }

    case "m1_zero_failed_timeline": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-20261211-00");
      await env.evalJs(`(() => {
        const rows = [...document.querySelectorAll('[data-testid="daily-ledger-table"] tbody tr.ant-table-row')];
        const hit = rows.find((r) => r.innerText.includes("STL-20261211-00"));
        hit?.querySelector('button')?.click();
      })()`);
      await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="settlement-failed-alert"]') && document.querySelectorAll('[data-testid="settlement-5step-timeline"] .ant-steps-item').length === 5)`), { label: "failed alert + 5-step timeline" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          statementNo: "STL-20261211-00",
          status: "payout_failed",
          serviceFee: "0.00",
          timelineSteps: 5,
        }),
      };
    }

    case "m1_negative_adjusted_timeline": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-20261210-NEG");
      await env.evalJs(`(() => {
        const rows = [...document.querySelectorAll('[data-testid="daily-ledger-table"] tbody tr.ant-table-row')];
        const hit = rows.find((r) => r.innerText.includes("STL-20261210-NEG"));
        hit?.querySelector('button')?.click();
      })()`);
      await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="settlement-adjusted-alert"]') && document.querySelectorAll('[data-testid="settlement-5step-timeline"] .ant-steps-item').length === 5)`), { label: "adjusted alert + 5-step timeline" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          statementNo: "STL-20261210-NEG",
          serviceFee: "-98.76",
          orgShare: "-74.07",
          status: "adjusted",
          timelineSteps: 5,
        }),
      };
    }

    case "m1_daily_pagination_sort": {
      await env.navigateAndWait(startUrl);
      await env.waitText("36 items");
      await env.clickSel(".ant-pagination-item-4");
      await env.waitFor(() => env.evalJs(`document.querySelectorAll('[data-testid="daily-ledger-table"] tbody tr.ant-table-row').length === 6`), { label: "page 4 has 6 rows" });
      await env.evalJs(`(() => {
        const ths = [...document.querySelectorAll('[data-testid="daily-ledger-table"] thead th')];
        const feeTh = ths.find((th) => th.innerText.includes("Service Fee"));
        feeTh?.click();
      })()`);
      await env.sleep(300);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          totalItems: 36,
          page4RowCount: 6,
          sortedBy: "serviceFee",
        }),
      };
    }

    case "m1_datetime_precision_hover": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-20261218-01");
      await setRangePickerInput(env, '[data-testid="datetime-range-picker"]', 0, "2026-12-18 00:00:00");
      await setRangePickerInput(env, '[data-testid="datetime-range-picker"]', 1, "2026-12-18 23:59:59");
      await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="active-datetime-chip"]'))`), { label: "active datetime chip" });
      await env.hoverElement('[data-testid="active-datetime-chip"]');
      await waitObs(env, "tooltip_shown", "datetime_range_hover");
      await env.clickSel('[data-testid="daily-query-btn"]');
      await env.waitFor(() => env.evalJs(`document.querySelectorAll('[data-testid="daily-ledger-table"] tbody tr.ant-table-row').length === 1`), { label: "filtered to 1 row" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          startTime: "2026-12-18 00:00:00",
          endTime: "2026-12-18 23:59:59",
          matchedStatement: "STL-20261218-01",
        }),
      };
    }

    case "m1_pending_confirm_and_guard": {
      await env.navigateAndWait(startUrl);
      await env.waitText("STL-2026Q4-01");
      const failedHasConfirm = await env.evalJs(`Boolean(document.querySelector('[data-testid="confirm-settlement-STL-2026Q3-02"]'))`);
      await clickButtonIn(env, '[data-testid="pending-row-STL-2026Q3-02"]', "View Details");
      await env.waitText("payout_check_failed");
      await clickButtonIn(env, ".ant-modal", "Close");
      await waitModalHidden(env);
      await env.clickSel('[data-testid="confirm-settlement-STL-2026Q4-01"]');
      await env.waitText("confirmed");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          confirmedStatement: "STL-2026Q4-01",
          failedStatement: "STL-2026Q3-02",
          failedHasConfirm,
        }),
      };
    }

    case "m1_monthly_cross_year": {
      await env.navigateAndWait(startUrl);
      await env.waitText("2026/12");
      await setRangePickerInput(env, '[data-testid="monthly-range-picker"]', 0, "2025-10");
      await setRangePickerInput(env, '[data-testid="monthly-range-picker"]', 1, "2026-02");
      await env.clickSel('[data-testid="monthly-query-btn"]');
      await env.waitFor(() => env.evalJs(`document.querySelectorAll('[data-testid="monthly-ledger-table"] tbody tr.ant-table-row').length === 5`), { label: "5 cross-year months" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", startMonth: "2025-10", endMonth: "2026-02", rowCount: 5 }),
      };
    }

    case "m1_monthly_detail_export": {
      await env.navigateAndWait(startUrl);
      await env.waitText("3,640.00");
      await env.waitFor(() => env.evalJs(`document.querySelectorAll('[data-testid="monthly-detail-table"] tbody tr.ant-table-row').length === 3`), { label: "3 partner rows" });
      await env.clickSel('[data-testid="monthly-export-btn"]');
      await clickButtonIn(env, ".ant-modal", "导出");
      await waitDownloadFile(env.downloadDir, env);
      await env.evalJs(`(() => {
        const link = [...document.querySelectorAll('.ant-breadcrumb a')].find((a) => a.innerText.includes("月账单"));
        link?.click();
      })()`);
      await env.waitFor(() => env.evalJs(`location.pathname === "/settlement" && location.search.includes("tab=monthly")`), { label: "breadcrumb back" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", month: "2026-11", partnerCount: 3, exported: true, returnedPath: "/settlement" }),
      };
    }

    case "m1_subsidy_partial_pay": {
      await env.navigateAndWait(startUrl);
      await env.waitText("S-8001");
      await env.evalJs(`(() => {
        const row = [...document.querySelectorAll('[data-testid="subsidy-ledger-table"] tbody tr')].find((r) => r.innerText.includes("S-8001"));
        row?.querySelector('input[type="checkbox"]')?.click();
      })()`);
      await env.clickSel('[data-testid="batch-pay-btn"]');
      await env.waitText("310.00");
      await clickButtonIn(env, ".ant-modal", "Confirm");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="kpi-pending-pay"]')?.innerText.includes("282.40")`), { label: "pendingPay 282.40" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", paidBills: ["S-8001"], paidTotal: "310.00", pendingPayAfter: "282.40" }),
      };
    }

    case "m1_subsidy_full_pay": {
      await env.navigateAndWait(startUrl);
      await env.waitText("S-8001");
      await env.clickSel('[data-testid="subsidy-ledger-table"] thead input[type="checkbox"]');
      await env.clickSel('[data-testid="batch-pay-btn"]');
      await env.waitText("592.40");
      await clickButtonIn(env, ".ant-modal", "确认");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="kpi-pending-pay"]')?.innerText.includes("0.00")`), { label: "pendingPay 0.00" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", paidBills: ["S-8001", "S-8003"], paidTotal: "592.40", pendingPayAfter: "0.00" }),
      };
    }

    case "m1_subsidy_single_and_verify_txn": {
      await env.navigateAndWait(startUrl);
      await env.waitText("S-8003");
      await env.evalJs(`(() => {
        const row = [...document.querySelectorAll('[data-testid="subsidy-ledger-table"] tbody tr')].find((r) => r.innerText.includes("S-8003"));
        row?.querySelector('input[type="checkbox"]')?.click();
      })()`);
      await env.clickSel('[data-testid="batch-pay-btn"]');
      await env.waitText("282.40");
      await clickButtonIn(env, ".ant-modal", "Confirm");
      await waitModalHidden(env);
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="kpi-pending-pay"]')?.innerText.includes("310.00")`), { label: "pendingPay 310.00" });
      await selectAntdOption(env, '[data-testid="subsidy-status"]', "Settled");
      await env.waitText("S-8003");
      await env.clickSel('[data-testid="payout-record-btn-S-8003"]');
      await env.waitText("TXN-BATCH-0001");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", paidBills: ["S-8003"], pendingPayAfter: "310.00", txnNo: "TXN-BATCH-0001" }),
      };
    }

    case "m1_subsidy_settled_and_refundable_guard": {
      await env.navigateAndWait(startUrl);
      await env.waitText("S-8001");
      await selectAntdOption(env, '[data-testid="subsidy-status"]', "Settled");
      await env.waitText("S-8002");
      await env.clickSel('[data-testid="payout-record-btn-S-8002"]');
      await env.waitText("TXN-SYN-8002");
      await clickButtonIn(env, ".ant-modal", "Close");
      await waitModalHidden(env);
      await selectAntdOption(env, '[data-testid="subsidy-bill-type"]', "Refundable");
      await env.waitText("R-9101");
      await env.clickSel('[data-testid="refund-record-btn-R-9101"]');
      await env.waitText("REF-SYN-3101");
      await clickButtonIn(env, ".ant-modal", "Close");
      await waitModalHidden(env);
      await selectAntdOption(env, '[data-testid="subsidy-status"]', "Pending");
      await env.waitText("R-9001");
      const refundablePendingHasCheckbox = await env.evalJs(`document.querySelectorAll('[data-testid="subsidy-ledger-table"] input[type="checkbox"]').length > 0`);
      const refundableSettledHasBatchPay = await env.evalJs(`Boolean(document.querySelector('[data-testid="batch-pay-btn"]'))`);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          payoutTxn: "TXN-SYN-8002",
          refundTxn: "REF-SYN-3101",
          refundablePendingHasCheckbox,
          refundableSettledHasBatchPay,
        }),
      };
    }

    case "m1_cross_border_en_wrap": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Off-Site Marketing Refund");
      await waitObs(env, "header_wrap_check", "cross_border_daily");
      await scrollCrossBorderRoundTrip(env, "cross_border_daily");
      await env.clickSel('[data-testid="cross-border-subswitch"] label:nth-of-type(2)');
      await waitObs(env, "header_wrap_check", "cross_border_monthly");
      await scrollCrossBorderRoundTrip(env, "cross_border_monthly");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          leftColumn: "Date",
          rightColumns: ["Affiliate Split Reversal", "Off-Site Marketing Refund"],
          hasCheckboxes: false,
          singleLineHeaders: true,
        }),
      };
    }

    case "m1_campaign_search_and_tracking": {
      await env.navigateAndWait(startUrl);
      await env.waitText("CMP-01");
      await env.setInputValue('[data-testid="campaign-search-input"]', "Beta");
      await env.clickSel('[data-testid="campaign-search-btn"]');
      await env.waitFor(() => env.evalJs(`document.querySelectorAll('[data-testid="campaign-ledger-table"] tbody tr.ant-table-row').length === 1`), { label: "Beta filtered to 1 row" });
      await env.clickSel('[data-testid="campaign-reset-btn"]');
      await env.waitText("CMP-08");
      await env.clickSel('[data-testid="tracking-btn-CMP-01"]');
      await env.setInputValue("#trackingNo", "LOG-2026-9901");
      await env.setInputValue("#courier", "Meridian Express");
      await clickButtonIn(env, ".ant-modal", "Save");
      await waitModalHidden(env);
      await env.sleep(250);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", searchedId: "CMP-02", updatedId: "CMP-01", trackingNo: "LOG-2026-9901", courier: "Meridian Express" }),
      };
    }

    case "m1_voucher_broken_img": {
      await env.navigateAndWait(startUrl);
      await env.waitText("CMP-01");
      await env.clickSel('[data-testid="billing-guide-top-btn"]');
      await waitObs(env, "image_loaded", "voucher_sample");
      const naturalWidth = await env.evalJs(`document.querySelector('img[src="/assets/voucher-sample.png"]')?.naturalWidth ?? 0`);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", voucherBroken: naturalWidth === 0, naturalWidth, httpStatus: 404 }),
      };
    }

    case "m1_campaign_tracking_zh": {
      await env.navigateAndWait(startUrl);
      await env.waitText("CMP-05");
      await fillAndSaveCampaignTrackingZh(env, "CMP-05", "LOG-2026-9905", "Pacific Freight");
      await waitModalHidden(env);
      await env.clickSel('[data-testid="logistics-btn-CMP-05"]');
      await env.waitText("LOG-2026-9905");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", campaignId: "CMP-05", trackingNo: "LOG-2026-9905", courier: "Pacific Freight" }),
      };
    }

    case "m1_campaign_statement_and_tracking": {
      await env.navigateAndWait(startUrl);
      await env.waitText("CMP-04");
      await env.clickSel('[data-testid="statement-btn-CMP-04"]');
      await env.waitText("ACC-DEMO-0039");
      await clickButtonIn(env, ".ant-modal", "Close");
      await waitModalHidden(env);
      await env.clickSel('[data-testid="tracking-btn-CMP-04"]');
      await env.setInputValue("#trackingNo", "LOG-2026-9904");
      await env.setInputValue("#courier", "Summit Parcel");
      await clickButtonIn(env, ".ant-modal", "Save");
      await waitModalHidden(env);
      await env.sleep(250);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          campaignId: "CMP-04",
          statementAmount: "190.00",
          settlementAccount: "ACC-DEMO-0039",
          trackingNo: "LOG-2026-9904",
        }),
      };
    }

    case "m1_analytics_enums_sql": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Dataset & Field Tree");
      await env.clickSel('[data-testid="field-filter-btn-official_region"]');
      await env.waitText("REG_EAST");
      await env.evalJs(`(() => {
        const lbl = [...document.querySelectorAll('.ant-modal label')].find((l) => l.innerText.includes("REG_EAST"));
        lbl?.querySelector('input[type="checkbox"]')?.click();
      })()`);
      await env.clickSel('[data-testid="enum-confirm-btn"]');
      await waitModalHidden(env);
      await env.clickSel('[data-testid="analytics-run-btn"]');
      await env.sleep(250);
      await clickButtonIn(env, "body", "View SQL");
      await env.waitText("SELECT");
      await clickButtonIn(env, ".ant-modal", "Close");
      await waitModalHidden(env);
      await env.clickSel('[data-testid="field-filter-btn-custom_tag"]');
      await env.waitText("TAG_VIP");
      await clickButtonIn(env, ".ant-modal", "Cancel");
      await waitModalHidden(env);
      await env.clickSel('[data-testid="field-filter-btn-empty_field"]');
      await env.waitText("No enum presets configured");
      await env.setInputValue('[data-testid="enum-custom-input"]', "CUSTOM_PRESET_01");
      await env.evalJs(`document.querySelector('[data-testid="enum-custom-input"]')?.focus()`);
      await pressEnter(env);
      await waitObs(env, "enum_custom_tag_added", "empty_field");
      await env.clickSel('[data-testid="enum-confirm-btn"]');
      await waitModalHidden(env);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          officialHasAnalysisType: true,
          customOmitsAnalysisType: true,
          emptyCustomTag: "CUSTOM_PRESET_01",
          sqlViewed: true,
        }),
      };
    }

    case "m1_analytics_500_retry_and_confirm": {
      await env.navigateAndWait(startUrl);
      await env.waitText("官方维度");
      await env.clickSel('[data-testid="field-filter-btn-official_region"]');
      await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="enum-error-alert"]'))`), { label: "enum 500 alert" });
      await env.setInputValue('[data-testid="enum-custom-input"]', "REG_MANUAL");
      await env.evalJs(`document.querySelector('[data-testid="enum-custom-input"]')?.focus()`);
      await pressEnter(env);
      await waitObs(env, "enum_custom_tag_added", "official_region");
      await env.clickSel('[data-testid="retry-enum-btn"]');
      await env.waitText("REG_EAST");
      await env.clickSel('[data-testid="enum-confirm-btn"]');
      await waitModalHidden(env);
      await env.navigateAndWait(`${env.baseUrl}/settlement?tab=daily&lang=zh`);
      await env.waitText("STL-2026Q4-01");
      await env.clickSel('[data-testid="confirm-settlement-STL-2026Q4-01"]');
      await env.waitText("confirmed");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          errorShown: true,
          customTagAdded: "REG_MANUAL",
          recovered: true,
          confirmedStatement: "STL-2026Q4-01",
        }),
      };
    }

    // ==================== MODULE 2: FUNDS ====================
    case "m2_balance_mask_toggle": {
      await env.navigateAndWait(startUrl);
      await env.waitText("418.25");
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("******")`), { label: "masked balance" });
      await waitObs(env, "balance_mask_toggled", "masked");
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("418.25")`), { label: "restored balance" });
      await waitObs(env, "balance_mask_toggled", "visible");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", maskedValue: "******", restoredBalance: "418.25", toggledBothWays: true }),
      };
    }

    case "m2_topup_operating": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Operating Account");
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("******")`), { label: "masked balance" });
      await waitObs(env, "balance_mask_toggled", "masked");
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("418.25")`), { label: "restored balance" });
      await waitObs(env, "balance_mask_toggled", "visible");
      await env.clickSel('[data-testid="topup-btn-operating"]');
      await env.clickSel('[data-testid="toggle-more-banks"]');
      await waitObs(env, "topup_banks_expanded", "operating");
      const apexDisabled = await env.evalJs(`Boolean(document.querySelector('[data-testid="topup-bank-APEX_SETTLE"]')?.disabled)`);
      await env.clickSel('[data-testid="topup-bank-MERIDIAN_CLR"]');
      await setAntdInputNumber(env, '[data-testid="topup-amount-input"]', "250.00");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="topup-confirm-mirror"]')?.innerText.includes("$250.00")`), { label: "mirror $250.00" });
      await env.setInputValue('[data-testid="topup-remark-input"]', "Q1 operating refill");
      await env.clickSel('[data-testid="topup-submit-btn"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("668.25")`), { label: "operating balance 668.25" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          maskToggled: true,
          accountId: "operating",
          apexDisabled,
          bankCode: "MERIDIAN_CLR",
          mirror: "$250.00",
          amount: 250,
          balanceAfter: 668.25,
        }),
      };
    }

    case "m2_topup_reserve_zh": {
      await env.navigateAndWait(startUrl);
      await env.waitText("保证金账户");
      await env.clickSel('[data-testid="topup-btn-reserve"]');
      await env.clickSel('[data-testid="toggle-more-banks"]');
      await waitObs(env, "topup_banks_expanded", "reserve");
      const apexDisabled = await env.evalJs(`Boolean(document.querySelector('[data-testid="topup-bank-APEX_SETTLE"]')?.disabled)`);
      await env.clickSel('[data-testid="topup-bank-PACIFIC_RES"]');
      await setAntdInputNumber(env, '[data-testid="topup-amount-input"]', "180.00");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="topup-confirm-mirror"]')?.innerText.includes("$180.00")`), { label: "mirror $180.00" });
      await env.setInputValue('[data-testid="topup-remark-input"]', "备付金补足");
      await env.clickSel('[data-testid="topup-submit-btn"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-reserve"]')?.innerText.includes("1,140.00")`), { label: "reserve balance 1,140.00" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          accountId: "reserve",
          apexDisabled,
          bankCode: "PACIFIC_RES",
          mirror: "$180.00",
          amount: 180,
          balanceAfter: 1140,
        }),
      };
    }

    case "m2_withdraw_operating_all": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Operating Account");
      await env.clickSel('[data-testid="withdraw-btn-operating"]');
      await env.waitText("Withdraw Rules FAQ");
      await env.evalJs(`(() => {
        const hdr = [...document.querySelectorAll('.ant-modal .ant-collapse-header')].find((el) => el.innerText.includes("Withdraw Rules FAQ"));
        hdr?.click();
      })()`);
      await env.clickSel('[data-testid="withdraw-all-btn"]');
      await clickButtonIn(env, ".ant-modal", "Confirm");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("0.00")`), { label: "operating 0.00" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", accountId: "operating", amount: 418.25, balanceAfter: 0, faqExpanded: true }),
      };
    }

    case "m2_withdraw_reserve_partial": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Reserve Account");
      await env.clickSel('[data-testid="withdraw-btn-reserve"]');
      await setAntdInputNumber(env, '[data-testid="withdraw-amount-input"]', "120.50");
      await clickButtonIn(env, ".ant-modal", "Confirm");
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-reserve"]')?.innerText.includes("839.50")`), { label: "reserve 839.50" });
      await clickTabByText(env, "Withdraw Records");
      await env.waitText("120.50");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          accountId: "reserve",
          balanceBefore: 960.0,
          amount: 120.5,
          balanceAfter: 839.5,
          debitRowVisible: true,
        }),
      };
    }

    case "m2_withdraw_over_balance": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Operating Account");
      await env.clickSel('[data-testid="withdraw-btn-operating"]');
      await setAntdInputNumber(env, '[data-testid="withdraw-amount-input"]', "9999.00");
      await clickButtonIn(env, ".ant-modal", "Confirm");
      await env.waitText("Amount exceeds available balance");
      await clickButtonIn(env, ".ant-modal", "Cancel");
      await waitModalHidden(env);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", blocked: true, reason: "Amount exceeds available balance", writeRequests: 0 }),
      };
    }

    case "m2_legacy_unbound_operating": {
      await env.navigateAndWait(startUrl);
      await env.waitText("Operating Account");
      await env.clickSel('[data-testid="withdraw-btn-operating"]');
      await env.waitText("Unbound Bank Card");
      await waitObs(env, "popconfirm_shown", "unbound_operating");
      await env.clickSel(".ant-popconfirm .ant-btn-primary");
      await env.waitFor(() => env.evalJs(`location.pathname === "/settings/unified-payout-setup"`), { label: "unified setup redirect" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", account: "operating", popconfirmKey: "unbound_operating", finalPath: "/settings/unified-payout-setup" }),
      };
    }

    case "m2_legacy_unbound_escrow_zh": {
      await env.navigateAndWait(startUrl);
      await env.waitText("担保托管账户");
      await env.clickSel('[data-testid="withdraw-btn-escrow"]');
      await env.waitText("未绑卡");
      await waitObs(env, "popconfirm_shown", "unbound_escrow");
      await env.clickSel(".ant-popconfirm .ant-btn-primary");
      await env.waitFor(() => env.evalJs(`location.pathname === "/settings/direct-payout-setup"`), { label: "direct setup redirect" });
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", account: "escrow", popconfirmKey: "unbound_escrow", finalPath: "/settings/direct-payout-setup" }),
      };
    }

    case "m2_profiles_metadata_quicklinks": {
      await env.navigateAndWait(startUrl);
      await env.waitText("ENT-9001");
      const fieldCount = await env.evalJs(`document.querySelectorAll('[data-testid="fund-metadata-grid"] .ws-meta-cell').length`);
      await env.evalJs(`[...document.querySelectorAll('[data-testid="fund-entity-strip"] .ws-entity-card')][1]?.click()`);
      await env.waitText("ENT-9002");
      await env.evalJs(`[...document.querySelectorAll('[data-testid="fund-entity-strip"] .ws-entity-card')][2]?.click()`);
      await env.waitText("ENT-9003");
      await clickButtonIn(env, ".ws-page-card", "Frozen Records");
      await env.sleep(200);
      await clickButtonIn(env, ".ws-page-card", "Payout Holds");
      await env.sleep(250);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          metadataFieldCount: fieldCount,
          legalEntityIds: ["ENT-9001", "ENT-9002", "ENT-9003"],
          jumpedTabs: ["frozen", "holds"],
        }),
      };
    }

    case "m2_funds_slow_skeleton": {
      const navPromise = env.navigateAndWait(startUrl);
      let skeletonObserved = false;
      try {
        await env.waitFor(() => env.evalJs(`Boolean(document.querySelector('[data-testid="fund-account-skeleton"]'))`), { timeoutMs: 2500, label: "skeleton" });
        skeletonObserved = true;
      } catch {
        skeletonObserved = false;
      }
      await navPromise;
      await waitObs(env, "skeleton_shown", "fund_accounts");
      await env.waitText("418.25", 10_000);
      const cardCount = await env.evalJs(`document.querySelectorAll('[data-testid^="fund-card-"]').length`);
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("******")`), { label: "masked balance" });
      await waitObs(env, "balance_mask_toggled", "masked");
      await env.clickSel('[data-testid="toggle-balance-mask"]');
      await env.waitFor(() => env.evalJs(`document.querySelector('[data-testid="fund-balance-operating"]')?.innerText.includes("418.25")`), { label: "restored balance" });
      await waitObs(env, "balance_mask_toggled", "visible");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", skeletonObserved, operatingBalance: "418.25", cardCount, maskToggled: true }),
      };
    }

    case "m2_nested_treasury_ledger_zh": {
      await env.navigateAndWait(startUrl);
      await env.waitText("余额明细");
      await clickTabByText(env, "提现记录");
      await env.sleep(200);
      await clickTabByText(env, "冻结记录");
      await env.sleep(200);
      await clickTabByText(env, "打款挂起");
      await env.sleep(200);
      await clickTabByText(env, "余额明细");
      await env.evalJs(`(() => {
        const seg = [...document.querySelectorAll('[data-testid="treasury-zone3"] .ant-segmented-item')].find((el) => el.innerText.includes("聚合账户"));
        seg?.click();
      })()`);
      await env.sleep(200);
      await env.evalJs(`(() => {
        const seg = [...document.querySelectorAll('[data-testid="treasury-zone3"] .ant-segmented-item')].find((el) => el.innerText.includes("全部"));
        seg?.click();
      })()`);
      await env.sleep(150);
      await env.setInputValue('[data-testid="treasury-zone3"] input[placeholder*="搜索"]', "20261201100000000001");
      await clickButtonIn(env, '[data-testid="treasury-zone3"]', "搜索");
      await env.waitText("20261201100000000001");
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          visitedTabs: ["balance", "withdraw", "frozen", "holds"],
          subAccountTested: "unified",
          foundTxnId: "20261201100000000001",
        }),
      };
    }

    case "m2_reports_pagination_and_gate": {
      await env.navigateAndWait(startUrl);
      await env.waitText("RPT-2026-12");
      const generatingDisabled = await env.evalJs(`Boolean(document.querySelector('[data-testid="download-report-RPT-2026-11"]')?.disabled)`);
      const failedDisabled = await env.evalJs(`Boolean(document.querySelector('[data-testid="download-report-RPT-2026-10"]')?.disabled)`);
      await env.clickSel('[data-testid="treasury-zone3"] .ant-pagination-item-2');
      await env.waitText("RPT-2026-07");
      await env.clickSel('[data-testid="treasury-zone3"] .ant-pagination-item-3');
      await env.waitText("RPT-2026-01");
      await env.clickSel('[data-testid="treasury-zone3"] .ant-pagination-item-1');
      await env.waitText("RPT-2026-12");
      await env.clickSel('[data-testid="download-report-RPT-2026-12"]');
      await waitDownloadFile(env.downloadDir, env);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({
          verdict: "pass",
          readyDownloaded: "RPT-2026-12",
          generatingDisabled,
          failedDisabled,
          totalReports: 12,
        }),
      };
    }

    case "m2_generate_and_download_report_zh": {
      await env.navigateAndWait(startUrl);
      await env.waitText("RPT-2026-12");
      await env.clickSel('[data-testid="generate-report-btn"]');
      await clickButtonIn(env, ".ant-modal", "确认");
      await env.waitText("RPT-2026-13");
      await env.clickSel('[data-testid="download-report-RPT-2026-13"]');
      await waitDownloadFile(env.downloadDir, env);
      return {
        outcome: "pass",
        assistantText: JSON.stringify({ verdict: "pass", generatedReportId: "RPT-2026-13", status: "READY", downloaded: true }),
      };
    }

    default:
      throw new Error(`No golden runner for verifyKind=${kind} (${task.id})`);
  }
}
