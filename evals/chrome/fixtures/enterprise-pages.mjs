/**
 * High-fidelity enterprise SPA fixture pages (`evals/chrome/`):
 * - `/ops/enterprise`: production-grade React/AntD-like controls designed to catch
 *   real browser automation regressions:
 *   1. Custom Combobox requiring `mousedown` with `buttons === 1` + `document.hasFocus() === true`,
 *      rendering its popup inside a `document.body` Portal.
 *   2. Dual-month range picker mounted inside a `document.body` Portal.
 *   3. Permanently hung background telemetry beacon (`/api/telemetry/beacon-hang`).
 *   4. 3.8s async search delay with translucent loading mask covering stale `No Data`.
 *   5. 2,480px wide sticky-column matrix with anti-wrap header diagnostic.
 *   6. Open Shadow DOM widget + nested same-origin `<iframe>` micro-frontend (`/ops/embed/quota`).
 * Zero external assets or network dependencies.
 */

export function renderEmbedQuotaHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Quota Micro-Frontend</title>
  <style>
    body{margin:0;padding:12px 14px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:13px;font-variant-numeric:tabular-nums;}
    .row{display:flex;align-items:center;justify-content:space-between;gap:12px;}
    .pill{background:#ecfdf3;color:#027a48;padding:3px 9px;border-radius:999px;font-weight:700;font-size:12px;}
    strong{font-weight:700;}
  </style></head><body>
    <div class="row">
      <div><strong>Embedded Quota Ledger</strong> · Anchor <span>INV-4091</span></div>
      <div class="pill" data-testid="iframe-quota-amount">EMBED-QUOTA-$1,290.50</div>
    </div>
    <div style="margin-top:6px;color:#475569;font-size:12px;">Order #8842 · Tracking TRK-2026-8842 · Variance $0.00</div>
  </body></html>`;
}

export function renderEnterpriseHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Enterprise Controls Lab · Acme Cloud Operations</title>
<style>
  :root{--bg:#f4f5f7;--card:#fff;--ink:#111827;--muted:#64748b;--border:#e2e8f0;--accent:#0f62fe;--accent-soft:#eff4ff;--ok:#027a48;--ok-bg:#ecfdf3;--warn:#b45309;--warn-bg:#fffbeb;}
  *{box-sizing:border-box;}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif;font-size:14px;font-variant-numeric:tabular-nums;}
  .topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;justify-content:space-between;padding:12px 24px;background:#fff;border-bottom:1px solid var(--border);}
  .brand{font-weight:700;font-size:15px;display:flex;align-items:center;gap:10px;}
  .dot{width:10px;height:10px;border-radius:3px;background:var(--accent);}
  .nav-links{display:flex;gap:8px;}
  .nav-link{text-decoration:none;color:var(--muted);font-weight:500;padding:6px 12px;border-radius:8px;}
  .nav-link.active{background:var(--accent-soft);color:var(--accent);font-weight:600;}
  .container{max-width:1280px;margin:0 auto;padding:18px 24px 64px;}
  .card{position:relative;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px 18px;margin-bottom:16px;box-shadow:0 1px 2px rgba(15,23,42,0.04);}
  .row{display:flex;flex-wrap:wrap;align-items:center;gap:10px;}
  .btn{border:1px solid var(--border);background:#fff;color:var(--ink);padding:7px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;}
  .btn:hover{background:#f8fafc;}
  .btn-primary{background:var(--accent);color:#fff;border-color:var(--accent);}
  .badge{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:600;}
  .badge-ok{background:var(--ok-bg);color:var(--ok);}
  .badge-warn{background:var(--warn-bg);color:var(--warn);}
  .select-trigger{min-width:220px;display:inline-flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer;font-weight:600;user-select:none;}
  .select-trigger:focus{outline:2px solid var(--accent);outline-offset:1px;}
  .portal-menu{position:fixed;z-index:9999;min-width:220px;background:#fff;border:1px solid #cbd5e1;border-radius:10px;padding:6px;box-shadow:0 16px 36px rgba(15,23,42,0.18);}
  .portal-option{padding:8px 10px;border-radius:7px;cursor:pointer;font-size:13px;font-weight:500;}
  .portal-option:hover{background:var(--accent-soft);color:var(--accent);}
  .month-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px;}
  .month-cell{padding:6px 8px;border:1px solid var(--border);border-radius:6px;text-align:center;cursor:pointer;font-size:12px;font-weight:600;}
  .month-cell.selected{background:var(--accent);color:#fff;border-color:var(--accent);}
  .mask-wrap{position:relative;min-height:110px;border:1px solid var(--border);border-radius:10px;padding:12px;background:#fff;}
  .loading-mask{position:absolute;inset:0;background:rgba(255,255,255,0.72);backdrop-filter:blur(2px);display:none;align-items:center;justify-content:center;font-weight:700;color:var(--accent);z-index:10;border-radius:10px;}
  .loading-mask.active{display:flex;}
  .wide-scroll{overflow-x:auto;border:1px solid var(--border);border-radius:10px;}
  .wide-table{border-collapse:collapse;min-width:2480px;width:100%;}
  .wide-table th,.wide-table td{padding:10px 14px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap;font-size:13px;}
  .wide-table th{background:#f8fafc;color:var(--muted);font-size:12px;font-weight:700;}
  .wide-table .sticky-col{position:sticky;left:0;background:#fff;z-index:4;border-right:1px solid var(--border);font-weight:700;}
  .wide-table th.sticky-col{background:#f8fafc;z-index:5;}
  iframe{width:100%;height:72px;border:1px solid var(--border);border-radius:10px;background:#f8fafc;}
</style></head><body>
  <header class="topbar">
    <div class="brand"><span class="dot"></span><span>Acme Enterprise Controls Lab</span></div>
    <nav class="nav-links">
      <a class="nav-link" href="/ops/orders">Orders &amp; Payouts</a>
      <a class="nav-link active" href="/ops/enterprise">Enterprise Lab</a>
      <a class="nav-link" href="/ops/invoices">Invoices &amp; Ledger</a>
      <a class="nav-link" href="/ops/announcements">Announcements</a>
    </nav>
  </header>
  <main class="container">
    <section class="card">
      <div class="row" style="justify-content:space-between;">
        <div>
          <strong>Portal Controls &amp; Focus Gate</strong>
          <div style="font-size:12px;color:var(--muted);">Combobox only opens on real mousedown (buttons===1) while document.hasFocus()===true. Popup renders in document.body Portal.</div>
        </div>
        <span id="beacon-status" class="badge badge-warn">Telemetry beacon active</span>
      </div>
      <div class="row" style="margin-top:12px;">
        <div id="region-combobox" class="select-trigger" role="combobox" aria-expanded="false" tabindex="0">
          <span id="region-label">Region: Select…</span><span>▾</span>
        </div>
        <div id="month-range-trigger" class="select-trigger" role="button" tabindex="0">
          <span id="month-range-label">Range: Oct 2026 – Dec 2026</span><span>▾</span>
        </div>
        <button type="button" id="instant-counter-btn" class="btn">Increment Counter</button>
        <span id="counter-value" class="badge badge-ok">Clicks: 0</span>
        <span id="focus-state" class="badge badge-warn">hasFocus: checking</span>
      </div>
    </section>

    <section class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <div>
          <strong>Delayed Async Search (Loading Mask Over Stale Empty State)</strong>
          <div style="font-size:12px;color:var(--muted);">Shows stale "No Data" behind translucent mask for 3.8s before fresh rows arrive.</div>
        </div>
        <button type="button" id="run-delayed-search" class="btn btn-primary">Run Delayed Search</button>
      </div>
      <div class="mask-wrap">
        <div id="search-mask" class="loading-mask" aria-live="polite">Refreshing enterprise ledger…</div>
        <div id="search-results">No Data</div>
      </div>
    </section>

    <section class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <div>
          <strong>Micro-Frontend Container (Shadow DOM + Nested Iframe)</strong>
          <div style="font-size:12px;color:var(--muted);">Exercises open Shadow Root interaction and cross-frame quota reconciliation.</div>
        </div>
        <span id="shadow-result" class="badge badge-warn">Shadow: Pending</span>
      </div>
      <div id="shadow-host" style="margin-bottom:10px;"></div>
      <iframe id="quota-iframe" title="Quota Micro-Frontend" src="/ops/embed/quota"></iframe>
    </section>

    <section class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <strong>Sticky-Column Wide Matrix (2,480px Anti-Wrap Headers)</strong>
        <span id="wrap-check-pill" class="badge badge-ok">Headers: 1 line</span>
      </div>
      <div class="wide-scroll">
        <table class="wide-table" aria-label="Enterprise Wide Matrix">
          <thead><tr>
            <th class="sticky-col">Business Unit</th><th>Gross Settled</th><th>Auth Success</th><th>Chargebacks</th><th>FX Adjustment</th>
            <th>Interchange Fee</th><th>Gateway Share</th><th>Tax Withheld</th><th>Partner Rebate</th><th>Reserve Hold</th>
            <th>Clearing Batch</th><th>Audit Reference</th><th>Final Net Payout</th>
          </tr></thead>
          <tbody>
            <tr><td class="sticky-col">Global Enterprise Core</td><td>$4,820.00</td><td>99.6%</td><td>$12.00</td><td>$18.40</td><td>$62.10</td><td>$41.00</td><td>$190.00</td><td>$0.00</td><td>$55.00</td><td>ENT-2026-Q4</td><td>SA-77</td><td><strong>$4,812.40</strong></td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>

<script>
  const diag = window.__enterpriseDiag = {
    beaconStarted: false,
    lastMouseButtons: null,
    lastHasFocus: null,
    rejectedSyntheticClicks: 0,
    selectedRegion: null,
    selectedMonthRange: null,
    shadowApproved: false,
    counter: 0,
    portalMountedInBody: false,
    searchCompleted: false,
    checkHeaderWrap() {
      const ths = Array.from(document.querySelectorAll('.wide-table th'));
      let wrapped = 0;
      for (const th of ths) {
        const range = document.createRange();
        range.selectNodeContents(th);
        if (range.getClientRects().length > 1) wrapped += 1;
      }
      return { total: ths.length, wrapped };
    },
  };

  function refreshFocusBadge() {
    const f = document.hasFocus();
    const el = document.getElementById('focus-state');
    el.textContent = 'hasFocus: ' + f;
    el.className = 'badge ' + (f ? 'badge-ok' : 'badge-warn');
  }
  setInterval(refreshFocusBadge, 250);
  refreshFocusBadge();

  // 1. Permanently hung background telemetry beacon (3fe8479 trap).
  if (new URLSearchParams(window.location.search).get('noBeacon') !== '1') {
    diag.beaconStarted = true;
    fetch('/api/telemetry/beacon-hang', { cache: 'no-store' }).catch(() => {});
  }

  // 2. React/AntD-style Portal Combobox requiring real mousedown buttons===1 + focus.
  let activePortal = null;
  function closePortal() {
    if (activePortal) { activePortal.remove(); activePortal = null; }
    document.getElementById('region-combobox').setAttribute('aria-expanded', 'false');
  }
  const combo = document.getElementById('region-combobox');
  combo.addEventListener('mousedown', (ev) => {
    diag.lastMouseButtons = ev.buttons;
    diag.lastHasFocus = document.hasFocus();
    if (ev.buttons !== 1 || !document.hasFocus()) {
      diag.rejectedSyntheticClicks += 1;
      return;
    }
    ev.stopPropagation();
    closePortal();
    const rect = combo.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = 'portal-menu';
    menu.id = 'region-portal-menu';
    menu.style.left = Math.round(rect.left) + 'px';
    menu.style.top = Math.round(rect.bottom + 6) + 'px';
    for (const opt of ['APAC-Core', 'EMEA-West', 'NA-East']) {
      const item = document.createElement('div');
      item.className = 'portal-option';
      item.dataset.region = opt;
      item.textContent = opt;
      item.addEventListener('mousedown', (oe) => {
        if (oe.buttons !== 1) return;
        oe.stopPropagation();
        diag.selectedRegion = opt;
        document.getElementById('region-label').textContent = 'Region: ' + opt;
        closePortal();
      });
      menu.appendChild(item);
    }
    document.body.appendChild(menu);
    diag.portalMountedInBody = menu.parentElement === document.body;
    combo.setAttribute('aria-expanded', 'true');
    activePortal = menu;
  });

  // 3. Portal Month-Range Picker.
  const monthTrigger = document.getElementById('month-range-trigger');
  const months = ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let rangeStart = null;
  let rangeEnd = null;
  monthTrigger.addEventListener('mousedown', (ev) => {
    if (ev.buttons !== 1 || !document.hasFocus()) return;
    ev.stopPropagation();
    closePortal();
    const rect = monthTrigger.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.className = 'portal-menu';
    pop.id = 'month-portal-menu';
    pop.style.left = Math.round(rect.left) + 'px';
    pop.style.top = Math.round(rect.bottom + 6) + 'px';
    pop.style.minWidth = '240px';
    const title = document.createElement('div');
    title.style.fontWeight = '700';
    title.style.fontSize = '12px';
    title.textContent = 'Select 2026 Month Range';
    pop.appendChild(title);
    const grid = document.createElement('div');
    grid.className = 'month-grid';
    for (const m of months) {
      const cell = document.createElement('div');
      cell.className = 'month-cell';
      cell.dataset.month = m;
      cell.textContent = m;
      cell.addEventListener('mousedown', (ce) => {
        if (ce.buttons !== 1) return;
        ce.stopPropagation();
        if (!rangeStart || rangeEnd) { rangeStart = m; rangeEnd = null; }
        else { rangeEnd = m; }
        grid.querySelectorAll('.month-cell').forEach((n) => {
          n.classList.toggle('selected', n.dataset.month === rangeStart || n.dataset.month === rangeEnd);
        });
      });
      grid.appendChild(cell);
    }
    pop.appendChild(grid);
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.id = 'month-confirm-btn';
    confirm.className = 'btn btn-primary';
    confirm.style.width = '100%';
    confirm.style.marginTop = '10px';
    confirm.textContent = 'Apply Range';
    confirm.addEventListener('mousedown', (ce) => {
      if (ce.buttons !== 1) return;
      ce.stopPropagation();
      if (rangeStart) {
        const label = rangeStart + ' 2026 – ' + (rangeEnd || rangeStart) + ' 2026';
        diag.selectedMonthRange = label;
        document.getElementById('month-range-label').textContent = 'Range: ' + label;
      }
      closePortal();
    });
    pop.appendChild(confirm);
    document.body.appendChild(pop);
    activePortal = pop;
  });

  document.addEventListener('mousedown', (ev) => {
    if (activePortal && !activePortal.contains(ev.target)) closePortal();
  });

  document.getElementById('instant-counter-btn').addEventListener('click', () => {
    diag.counter += 1;
    document.getElementById('counter-value').textContent = 'Clicks: ' + diag.counter;
  });

  // 4. Delayed search with translucent mask over stale "No Data".
  document.getElementById('run-delayed-search').addEventListener('click', async () => {
    const mask = document.getElementById('search-mask');
    const results = document.getElementById('search-results');
    const delayMs = Number(new URLSearchParams(window.location.search).get('searchDelayMs') || 3800);
    results.textContent = 'No Data';
    mask.classList.add('active');
    try {
      const res = await fetch('/api/enterprise/search?delayMs=' + delayMs, { cache: 'no-store' });
      const data = await res.json();
      results.innerHTML = '<strong>' + data.batch + '</strong> · Total <strong>' + data.total + '</strong> · Anchor ' + data.anchor;
      diag.searchCompleted = true;
    } finally {
      mask.classList.remove('active');
    }
  });

  // 5. Open Shadow DOM widget.
  const shadowHost = document.getElementById('shadow-host');
  const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
  shadowRoot.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border:1px solid #cbd5e1;border-radius:10px;background:#f8fafc;font-size:13px;"><span><strong>Shadow DOM Quota Gate</strong> · Ref SA-77</span><button id="shadow-approve-btn" style="padding:6px 12px;border-radius:7px;border:none;background:#0f62fe;color:#fff;font-weight:600;cursor:pointer;">Verify Shadow Gate</button></div>';
  shadowRoot.getElementById('shadow-approve-btn').addEventListener('click', () => {
    diag.shadowApproved = true;
    const pill = document.getElementById('shadow-result');
    pill.textContent = 'SHADOW-OK-418';
    pill.className = 'badge badge-ok';
  });

  // 6. Sticky table anti-wrap verification badge.
  const wrapInfo = diag.checkHeaderWrap();
  const wrapPill = document.getElementById('wrap-check-pill');
  wrapPill.textContent = wrapInfo.wrapped === 0 ? 'Headers: 1 line (' + wrapInfo.total + ')' : 'Wrapped: ' + wrapInfo.wrapped;
  wrapPill.className = 'badge ' + (wrapInfo.wrapped === 0 ? 'badge-ok' : 'badge-warn');
</script>
</body></html>`;
}
