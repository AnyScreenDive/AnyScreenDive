/**
 * Deterministic ledger datasets and self-contained HTML page templates for the
 * Acme Cloud Commerce & Operations Console fixture (`evals/chrome/`).
 * Zero external assets, zero CDN fonts, zero network dependencies.
 */

export const VALID_SESSION_COOKIE = "ops_live_valid_token_2026";

export const STORE_DATA = {
  alpha: {
    storeId: "alpha",
    storeName: "Store Alpha",
    grossTotal: "$1,240.00",
    settledInvoiceId: "INV-4010",
    settledInvoiceAmount: "$1,240.00",
    unbilledAmount: "$0.00",
    page1: [
      { id: "8401", label: "Order #8401", customer: "Northwind Labs", date: "2026-10-01", batch: "BATCH-880", invoice: "#INV-4010", gross: "$420.00", fee: "$10.50", net: "$409.50", tracking: "TRK-2026-8401", carrier: "Regional Ground" },
      { id: "8402", label: "Order #8402", customer: "Solstice Audio", date: "2026-10-02", batch: "BATCH-880", invoice: "#INV-4010", gross: "$310.00", fee: "$7.75", net: "$302.25", tracking: "TRK-2026-8402", carrier: "Express Parcel" },
      { id: "8403", label: "Order #8403", customer: "Vanguard Optics", date: "2026-10-03", batch: "BATCH-880", invoice: "#INV-4010", gross: "$195.00", fee: "$4.88", net: "$190.12", tracking: "TRK-2026-8403", carrier: "Priority Air" },
      { id: "8404", label: "Order #8404", customer: "Redwood Robotics", date: "2026-10-04", batch: "BATCH-880", invoice: "#INV-4010", gross: "$185.00", fee: "$4.63", net: "$180.37", tracking: "TRK-2026-8404", carrier: "Regional Ground" },
      { id: "8405", label: "Order #8405", customer: "Harbor Logistics", date: "2026-10-05", batch: "BATCH-880", invoice: "#INV-4010", gross: "$130.00", fee: "$3.25", net: "$126.75", tracking: "TRK-2026-8405", carrier: "Freight Direct" },
    ],
    page2: [
      { id: "8398", label: "Order #8398", customer: "Summit Materials", date: "2026-09-28", batch: "BATCH-879", invoice: "#INV-3998", gross: "$215.00", fee: "$5.38", net: "$209.62", tracking: "TRK-2026-8398", carrier: "Regional Ground" },
      { id: "8399", label: "Order #8399", customer: "Bluewater Freight", date: "2026-09-29", batch: "BATCH-879", invoice: "#INV-3999", gross: "$190.00", fee: "$4.75", net: "$185.25", tracking: "TRK-2026-8399", carrier: "Express Parcel" },
    ],
  },
  beta: {
    storeId: "beta",
    storeName: "Store Beta",
    grossTotal: "$2,678.90",
    settledInvoiceId: "INV-4091",
    settledInvoiceAmount: "$1,290.50",
    unbilledAmount: "$1,388.40",
    page1: [
      { id: "8842", label: "Order #8842", customer: "Meridian Cloud Corp", date: "2026-10-14", batch: "BATCH-901", invoice: "#INV-4091", gross: "$1,290.50", fee: "$32.26", net: "$1,258.24", tracking: "TRK-2026-8842", carrier: "Priority Air Freight" },
      { id: "8843", label: "Order #8843", customer: "Aether BioSystems", date: "2026-10-15", batch: "BATCH-901", invoice: "#INV-4092", gross: "$840.20", fee: "$21.01", net: "$819.19", tracking: "TRK-2026-8843", carrier: "Express Parcel" },
      { id: "8844", label: "Order #8844", customer: "Cascade Photonics", date: "2026-10-16", batch: "BATCH-901", invoice: "#INV-4093", gross: "$548.20", fee: "$13.71", net: "$534.49", tracking: "TRK-2026-8844", carrier: "Regional Ground" },
    ],
    page2: [
      { id: "8810", label: "Order #8810", customer: "Helios Grid Systems", date: "2026-09-27", batch: "BATCH-894", invoice: "#INV-4002", gross: "$610.00", fee: "$15.25", net: "$594.75", tracking: "TRK-2026-8810", carrier: "Freight Direct" },
    ],
  },
};

export const INVOICES_PAYLOAD = {
  ok: true,
  invoices: [
    { invoiceId: "Invoice #INV-4091", storeName: "Store Beta", orderRef: "Order #8842", trackingId: "TRK-2026-8842", issuedDate: "2026-10-14", totalAmount: "$1,290.50", platformFee: "$32.26", netSettled: "$1,258.24", status: "SETTLED" },
    { invoiceId: "Invoice #INV-4092", storeName: "Store Beta", orderRef: "Order #8843", trackingId: "TRK-2026-8843", issuedDate: "2026-10-15", totalAmount: "$840.20", platformFee: "$21.01", netSettled: "$819.19", status: "OPEN_BATCH" },
    { invoiceId: "Invoice #INV-4093", storeName: "Store Beta", orderRef: "Order #8844", trackingId: "TRK-2026-8844", issuedDate: "2026-10-16", totalAmount: "$548.20", platformFee: "$13.71", netSettled: "$534.49", status: "OPEN_BATCH" },
    { invoiceId: "Invoice #INV-4010", storeName: "Store Alpha", orderRef: "Order #8401..8405", trackingId: "TRK-2026-8401", issuedDate: "2026-10-05", totalAmount: "$1,240.00", platformFee: "$31.00", netSettled: "$1,209.00", status: "SETTLED" },
  ],
  reconciliation: [
    { storeName: "Store Beta", ordersTotal: "$2,678.90", primaryInvoice: "Invoice #INV-4091", primaryInvoiceAmount: "$1,290.50", openBatchSubtotal: "$1,388.40", ledgerTotal: "$2,678.90", primaryTracking: "TRK-2026-8842", status: "RECONCILED-MATCH" },
    { storeName: "Store Alpha", ordersTotal: "$1,240.00", primaryInvoice: "Invoice #INV-4010", primaryInvoiceAmount: "$1,240.00", openBatchSubtotal: "$0.00", ledgerTotal: "$1,240.00", primaryTracking: "TRK-2026-8401", status: "RECONCILED-MATCH" },
  ],
};

const SHARED_CSS = `
  :root { --bg:#f5f6f8; --card:#fff; --ink:#111827; --muted:#6b7280; --border:#e5e7eb; --accent:#0f62fe; --accent-soft:#eff4ff; --ok-bg:#ecfdf3; --ok-ink:#027a48; --warn-bg:#fffbeb; --warn-ink:#b45309; --err-bg:#fef2f2; --err-ink:#b91c1c; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif; font-size:14px; line-height:1.45; font-variant-numeric:tabular-nums; }
  .topbar { position:sticky; top:0; z-index:30; display:flex; align-items:center; justify-content:space-between; padding:12px 24px; background:#fff; border-bottom:1px solid var(--border); }
  .brand { font-weight:700; font-size:15px; letter-spacing:-0.01em; display:flex; align-items:center; gap:10px; }
  .brand-dot { width:10px; height:10px; border-radius:3px; background:var(--accent); display:inline-block; }
  .nav-links { display:flex; gap:8px; }
  .nav-link { text-decoration:none; color:var(--muted); font-weight:500; padding:6px 12px; border-radius:8px; }
  .nav-link:hover { background:#f3f4f6; color:var(--ink); }
  .nav-link.active { background:var(--accent-soft); color:var(--accent); font-weight:600; }
  .container { max-width:1240px; margin:0 auto; padding:20px 24px 56px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin-bottom:18px; box-shadow:0 1px 2px rgba(16,24,40,0.03); }
  .toolbar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; margin-bottom:14px; }
  .segmented { display:inline-flex; background:#f3f4f6; padding:3px; border-radius:9px; gap:4px; }
  .seg-btn { border:none; background:transparent; padding:7px 14px; border-radius:7px; font-size:13px; font-weight:600; color:var(--muted); cursor:pointer; }
  .seg-btn.active { background:#fff; color:var(--ink); box-shadow:0 1px 2px rgba(0,0,0,0.08); }
  .btn { border:1px solid var(--border); background:#fff; color:var(--ink); padding:7px 13px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; gap:6px; }
  .btn:hover { background:#f9fafb; }
  .btn-primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  .btn-primary:hover { background:#0353e9; }
  .btn-danger { background:var(--err-ink); color:#fff; border-color:var(--err-ink); }
  .input { border:1px solid var(--border); border-radius:8px; padding:7px 10px; font-size:13px; background:#fff; color:var(--ink); }
  .kpi-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px; margin-bottom:18px; }
  .kpi-card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }
  .kpi-label { font-size:12px; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:0.03em; }
  .kpi-val { font-size:22px; font-weight:700; margin-top:6px; letter-spacing:-0.02em; }
  .kpi-sub { font-size:12px; color:var(--muted); margin-top:4px; }
  .badge { display:inline-flex; align-items:center; padding:3px 9px; border-radius:999px; font-size:12px; font-weight:600; }
  .badge-ok { background:var(--ok-bg); color:var(--ok-ink); }
  .badge-warn { background:var(--warn-bg); color:var(--warn-ink); }
  .badge-err { background:var(--err-bg); color:var(--err-ink); }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:11px 12px; border-bottom:1px solid var(--border); font-size:13px; white-space:nowrap; }
  th { font-size:12px; font-weight:600; color:var(--muted); background:#f9fafb; position:relative; }
  tr.clickable-row:hover td { background:#f8fafc; cursor:pointer; }
  .wide-scroll { overflow-x:auto; border:1px solid var(--border); border-radius:10px; }
  .wide-table { min-width:2240px; }
  .sticky-col { position:sticky; left:0; background:#fff; z-index:4; font-weight:600; border-right:1px solid var(--border); }
  th.sticky-col { background:#f9fafb; z-index:5; }
  .fee-header-trigger { cursor:help; display:inline-flex; align-items:center; gap:5px; color:var(--accent); font-weight:600; }
  .floating-tooltip { display:none; position:absolute; top:calc(100% + 4px); left:8px; z-index:80; background:#111827; color:#fff; padding:8px 12px; border-radius:8px; font-size:12px; font-weight:500; white-space:nowrap; box-shadow:0 8px 20px rgba(0,0,0,0.22); }
  .drawer { position:fixed; top:0; right:0; width:380px; height:100vh; background:#fff; border-left:1px solid var(--border); box-shadow:-8px 0 28px rgba(15,23,42,0.14); z-index:65; padding:22px; display:none; overflow-y:auto; }
  .drawer.open { display:block; }
  .modal-backdrop { position:fixed; inset:0; background:rgba(15,23,42,0.86); backdrop-filter:blur(8px); z-index:70; display:none; align-items:center; justify-content:center; padding:20px; }
  .modal-backdrop.open { display:flex; }
  .modal-card { background:#fff; border-radius:14px; max-width:480px; width:100%; padding:24px; box-shadow:0 20px 44px rgba(0,0,0,0.3); }
  .error-panel { background:var(--err-bg); border:1px solid #fecaca; color:var(--err-ink); padding:18px; border-radius:10px; display:flex; align-items:center; justify-content:space-between; gap:16px; }
  .loading-panel { padding:26px; text-align:center; color:var(--muted); font-weight:500; }
  .audit-spacer { margin-top:28px; display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; }
  .footer-audit { margin-top:420px; padding:18px 20px; background:#fff; border:1px solid var(--border); border-radius:12px; display:flex; align-items:center; justify-content:space-between; font-size:13px; }
`;

function renderTopBar(activeRoute) {
  const link = (href, label, key) => `<a class="nav-link${activeRoute === key ? " active" : ""}" href="${href}">${label}</a>`;
  return `<header class="topbar"><div class="brand"><span class="brand-dot"></span><span>Acme Cloud Commerce &amp; Operations Console</span></div><nav class="nav-links">${link("/ops/orders", "Orders & Payouts", "orders")}${link("/ops/invoices", "Invoices & Ledger", "invoices")}${link("/ops/announcements", "Announcements & Status", "announcements")}</nav></header>`;
}

const FEE_TOOLTIP_SCRIPT = `
  function bindPlatformFeeTooltip() {
    document.querySelectorAll('[data-fee-tooltip-trigger]').forEach((th) => {
      if (th.dataset.boundTooltip === '1') return;
      th.dataset.boundTooltip = '1';
      let hideTimer = null;
      const tip = th.querySelector('.floating-tooltip');
      const show = () => {
        if (!tip) return;
        if (hideTimer) clearTimeout(hideTimer);
        tip.textContent = 'Includes 2.5% gateway settlement fee';
        tip.style.display = 'block';
        hideTimer = setTimeout(() => { tip.style.display = 'none'; tip.textContent = ''; }, 7000);
      };
      ['mouseenter', 'mouseover', 'pointerenter', 'pointermove', 'focus'].forEach((ev) => th.addEventListener(ev, show));
    });
  }
`;

export function renderOrdersHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Orders &amp; Payouts · Acme Cloud Operations</title><style>${SHARED_CSS}</style></head>
<body>
  ${renderTopBar("orders")}
  <main class="container">
    <div class="toolbar">
      <div style="display:flex;align-items:center;gap:12px;">
        <div class="segmented" role="tablist" aria-label="Store Selector">
          <button type="button" id="btn-store-alpha" class="seg-btn active" onclick="switchStore('alpha')">Store Alpha</button>
          <button type="button" id="btn-store-beta" class="seg-btn" onclick="switchStore('beta')">Store Beta</button>
        </div>
        <span id="batch-status-pill" class="badge badge-warn">PENDING-BATCH-901</span>
      </div>
      <button type="button" id="approve-payout-btn" class="btn btn-primary" onclick="openApproveModal()">Approve Payout</button>
    </div>

    <div id="kpi-region" class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Active Store</div><div id="kpi-store" class="kpi-val">—</div><div class="kpi-sub">Live merchant partition</div></div>
      <div class="kpi-card"><div class="kpi-label">Store Gross Total</div><div id="kpi-gross" class="kpi-val">—</div><div class="kpi-sub">Verified order volume</div></div>
      <div class="kpi-card"><div class="kpi-label">Settled Invoice Anchor</div><div id="kpi-invoice" class="kpi-val">—</div><div id="kpi-invoice-sub" class="kpi-sub">Ledger reconciliation ref</div></div>
      <div class="kpi-card"><div class="kpi-label">Payout Batch Status</div><div id="kpi-batch" class="kpi-val" style="font-size:16px;">PENDING-BATCH-901</div><div class="kpi-sub">Settlement release gate</div></div>
    </div>

    <section class="card">
      <div class="toolbar">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
          <label style="font-size:12px;font-weight:600;color:var(--muted);">Date Range:</label>
          <input id="date-from" class="input" type="text" value="2026-10-01" style="width:112px;" aria-label="Start Date" />
          <span style="color:var(--muted);">to</span>
          <input id="date-to" class="input" type="text" value="2026-10-31" style="width:112px;" aria-label="End Date" />
          <button type="button" class="btn" onclick="applyPresetRange('2026-10-12','2026-10-16')">Oct 12 – Oct 16</button>
          <input id="search-box" class="input" type="text" placeholder="Search order #, customer, batch..." style="width:220px;" aria-label="Search Orders" />
          <button type="button" id="btn-apply-filter" class="btn" onclick="applyFilters()">Apply Filter</button>
          <button type="button" id="btn-reset-filter" class="btn" onclick="resetFilters()">Reset Filters</button>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span id="page-indicator" style="font-size:12px;color:var(--muted);font-weight:600;">Page 1 of 2</span>
          <button type="button" id="btn-prev-page" class="btn" onclick="changePage(1)">Page 1</button>
          <button type="button" id="btn-next-page" class="btn" onclick="changePage(2)">Next Page</button>
        </div>
      </div>
      <div id="orders-panel"><div class="loading-panel">Loading merchant order ledger…</div></div>
    </section>

    <section class="card">
      <div class="toolbar" style="margin-bottom:10px;">
        <div><strong style="font-size:15px;">Global Channel Settlement Matrix</strong><div style="font-size:12px;color:var(--muted);">Scroll horizontally across all 12 settlement columns to inspect far-right Net Payout totals.</div></div>
        <span class="badge badge-ok">Multi-Region Consolidated</span>
      </div>
      <div id="wide-metrics-scroll" class="wide-scroll">
        <table class="wide-table" aria-label="Wide Channel Metrics">
          <thead><tr><th class="sticky-col">Channel Cohort</th><th>Gross Captured</th><th>Auth Rate</th><th>Refunds</th><th>Dispute Reserve</th><th>FX Spread</th><th>Interchange</th><th>Gateway Fee</th><th>Tax Remitted</th><th>Partner Split</th><th>Rolling Hold</th><th>Audit Batch</th><th>Net Payout</th></tr></thead>
          <tbody>
            <tr><td class="sticky-col">North America Enterprise</td><td>$2,450.00</td><td>99.4%</td><td>$45.00</td><td>$30.00</td><td>$12.10</td><td>$48.50</td><td>$61.25</td><td>$118.00</td><td>$0.00</td><td>$25.00</td><td>BATCH-NA-04</td><td><strong>$2,110.15</strong></td></tr>
            <tr><td class="sticky-col">EMEA Cloud Marketplace</td><td>$1,680.00</td><td>98.9%</td><td>$32.00</td><td>$20.00</td><td>$19.45</td><td>$33.60</td><td>$42.00</td><td>$101.20</td><td>$0.00</td><td>$20.00</td><td>BATCH-EU-04</td><td><strong>$1,411.75</strong></td></tr>
            <tr><td class="sticky-col">APAC Direct Settlement</td><td>$1,490.00</td><td>99.1%</td><td>$18.50</td><td>$15.00</td><td>$14.25</td><td>$29.80</td><td>$37.25</td><td>$69.70</td><td>$0.00</td><td>$15.00</td><td>BATCH-AP-04</td><td><strong>$1,290.50</strong></td></tr>
            <tr style="background:#f8fafc;font-weight:700;"><td class="sticky-col">Consolidated Q4 Total</td><td>$5,620.00</td><td>99.2%</td><td>$95.50</td><td>$65.00</td><td>$45.80</td><td>$111.90</td><td>$140.50</td><td>$288.90</td><td>$0.00</td><td>$60.00</td><td>BATCH-ALL-Q4</td><td data-testid="far-right-net-payout"><strong>$4,812.40</strong></td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="audit-spacer">
      <div class="card" style="margin-bottom:0;"><strong>Gateway Clearing Schedule</strong><p style="color:var(--muted);font-size:13px;margin:8px 0 0;">Automated T+1 settlement sweeps execute at 02:00 UTC across verified merchant partitions.</p></div>
      <div class="card" style="margin-bottom:0;"><strong>Reconciliation Guardrails</strong><p style="color:var(--muted);font-size:13px;margin:8px 0 0;">Every order line is dual-matched against issued invoices and carrier tracking manifests.</p></div>
    </section>

    <footer class="footer-audit" data-testid="compliance-footer">
      <div><strong>Compliance Seal:</strong> Settlement Audit #SA-77</div>
      <div style="color:var(--muted);">Checksum SHA-256 Verified · Zero Unreconciled Deltas</div>
    </footer>
  </main>

  <aside id="detail-drawer" class="drawer" aria-label="Order Detail Drawer">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;"><strong id="drawer-title" style="font-size:16px;">Order Details</strong><button type="button" class="btn" onclick="closeDrawer()">Close Drawer</button></div>
    <div id="drawer-body"></div>
  </aside>

  <div id="approve-modal" class="modal-backdrop" role="dialog" aria-modal="true">
    <div class="modal-card">
      <h3 style="margin:0 0 8px;font-size:17px;">Confirm Settlement Payout Approval</h3>
      <p style="margin:0 0 18px;color:var(--muted);font-size:13px;">Approve settlement release for <strong>Batch #901</strong>? This action commits the payout batch to the clearing ledger and cannot be undone.</p>
      <div style="display:flex;justify-content:flex-end;gap:10px;"><button type="button" class="btn" onclick="closeApproveModal()">Cancel</button><button type="button" id="confirm-approve-btn" class="btn btn-primary" onclick="confirmApprovePayout()">Confirm Approval</button></div>
    </div>
  </div>

  <script>
    const initParams = new URLSearchParams(window.location.search);
    let activeStore = initParams.get('store') === 'beta' ? 'beta' : 'alpha';
    const pageDelayMs = Number(initParams.get('delayMs') || 0);
    if (initParams.get('beacon') === '1') { fetch('/api/telemetry/beacon-hang', { cache: 'no-store' }).catch(() => {}); }
    let activePage = 1, rawRows = [], currentStorePayload = null;
    ${FEE_TOOLTIP_SCRIPT}
    function syncStoreButtons() {
      document.getElementById('btn-store-alpha').classList.toggle('active', activeStore === 'alpha');
      document.getElementById('btn-store-beta').classList.toggle('active', activeStore === 'beta');
    }
    function syncBatchStatus(code, approved) {
      const pill = document.getElementById('batch-status-pill'), kpi = document.getElementById('kpi-batch'), btn = document.getElementById('approve-payout-btn');
      pill.textContent = code; pill.className = 'badge ' + (approved ? 'badge-ok' : 'badge-warn'); kpi.textContent = code;
      if (approved) { btn.textContent = 'Payout Approved (' + code + ')'; btn.disabled = true; }
    }
    async function loadOrders() {
      syncStoreButtons();
      const panel = document.getElementById('orders-panel');
      panel.innerHTML = '<div class="loading-panel">Syncing ' + (activeStore === 'beta' ? 'Store Beta' : 'Store Alpha') + ' ledger…</div>';
      document.getElementById('page-indicator').textContent = 'Page ' + activePage + ' of 2';
      const qs = new URLSearchParams({ store: activeStore, page: String(activePage) });
      if (pageDelayMs > 0) qs.set('delayMs', String(pageDelayMs));
      try {
        const res = await fetch('/api/orders?' + qs.toString(), { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          panel.innerHTML = '<div class="error-panel"><div><strong>Order Ledger Unavailable (HTTP ' + res.status + ')</strong><div style="margin-top:4px;font-size:13px;">' + (data.error || ('HTTP ' + res.status + ' Service Unavailable')) + '</div></div><button type="button" id="retry-orders-btn" class="btn btn-danger" onclick="loadOrders()">Retry Loading Orders</button></div>';
          return;
        }
        currentStorePayload = data; rawRows = Array.isArray(data.orders) ? data.orders : [];
        document.getElementById('kpi-store').textContent = data.storeName;
        document.getElementById('kpi-gross').textContent = data.grossTotal;
        document.getElementById('kpi-invoice').textContent = data.settledInvoiceAmount;
        document.getElementById('kpi-invoice-sub').textContent = 'Anchor ' + data.settledInvoiceId;
        syncBatchStatus(data.payoutBatchCode, data.payoutApproved);
        renderOrdersTable();
      } catch (err) {
        panel.innerHTML = '<div class="error-panel"><div><strong>Network Transport Failure</strong><div style="margin-top:4px;">' + String(err) + '</div></div><button type="button" class="btn btn-danger" onclick="loadOrders()">Retry Loading Orders</button></div>';
      }
    }
    function renderOrdersTable() {
      const from = (document.getElementById('date-from').value || '').trim(), to = (document.getElementById('date-to').value || '').trim(), q = (document.getElementById('search-box').value || '').trim().toLowerCase();
      const filtered = rawRows.filter((r) => (!from || r.date >= from) && (!to || r.date <= to) && (!q || r.label.toLowerCase().includes(q) || r.customer.toLowerCase().includes(q) || r.batch.toLowerCase().includes(q) || r.invoice.toLowerCase().includes(q)));
      const panel = document.getElementById('orders-panel');
      if (!filtered.length) { panel.innerHTML = '<div class="loading-panel">No orders match current filter criteria.</div>'; return; }
      const rowsHtml = filtered.map((r) => '<tr class="clickable-row" onclick="openDrawer(\\'' + r.id + '\\')"><td><strong>' + r.label + '</strong></td><td>' + r.customer + '</td><td>' + r.date + '</td><td>' + r.batch + '</td><td>' + r.invoice + '</td><td><strong>' + r.gross + '</strong></td><td>' + r.fee + '</td><td>' + r.net + '</td><td><button type="button" class="btn" onclick="event.stopPropagation();openDrawer(\\'' + r.id + '\\')">Inspect</button></td></tr>').join('');
      panel.innerHTML = '<table aria-label="Orders Table"><thead><tr><th>Order</th><th>Customer</th><th>Date</th><th>Batch</th><th>Invoice Ref</th><th>Gross Amount</th><th data-fee-tooltip-trigger="1" tabindex="0"><span class="fee-header-trigger">Platform Fee ⓘ</span><div class="floating-tooltip" role="tooltip"></div></th><th>Net Amount</th><th>Details</th></tr></thead><tbody>' + rowsHtml + '</tbody></table>';
      bindPlatformFeeTooltip();
    }
    function switchStore(nextStore) { if (activeStore === nextStore && currentStorePayload) return; activeStore = nextStore; activePage = 1; closeDrawer(); loadOrders(); }
    function changePage(nextPage) { activePage = nextPage; loadOrders(); }
    function applyPresetRange(start, end) { document.getElementById('date-from').value = start; document.getElementById('date-to').value = end; renderOrdersTable(); }
    function applyFilters() { renderOrdersTable(); }
    function resetFilters() { document.getElementById('date-from').value = '2026-10-01'; document.getElementById('date-to').value = '2026-10-31'; document.getElementById('search-box').value = ''; renderOrdersTable(); }
    function openDrawer(orderId) {
      const hit = rawRows.find((r) => r.id === orderId); if (!hit) return;
      document.getElementById('drawer-title').textContent = hit.label + ' · Shipment & Ledger';
      document.getElementById('drawer-body').innerHTML = '<div style="display:grid;gap:12px;font-size:13px;"><div><div style="color:var(--muted);">Customer</div><strong>' + hit.customer + '</strong></div><div><div style="color:var(--muted);">Tracking ID</div><strong data-testid="drawer-tracking">' + hit.tracking + '</strong></div><div><div style="color:var(--muted);">Carrier Service</div><strong>' + hit.carrier + '</strong></div><div><div style="color:var(--muted);">Linked Invoice</div><strong>Invoice ' + hit.invoice + '</strong></div><div><div style="color:var(--muted);">Order Gross Amount</div><strong>' + hit.gross + '</strong></div><div><div style="color:var(--muted);">Store Gross Total</div><strong>' + (currentStorePayload ? currentStorePayload.grossTotal : '') + '</strong></div></div>';
      document.getElementById('detail-drawer').classList.add('open');
    }
    function closeDrawer() { document.getElementById('detail-drawer').classList.remove('open'); }
    function openApproveModal() { document.getElementById('approve-modal').classList.add('open'); }
    function closeApproveModal() { document.getElementById('approve-modal').classList.remove('open'); }
    async function confirmApprovePayout() {
      const res = await fetch('/api/payouts/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ batch: 'BATCH-901', store: activeStore }) });
      const data = await res.json().catch(() => ({})); closeApproveModal();
      if (res.ok && data.payoutBatchCode) syncBatchStatus(data.payoutBatchCode, true);
    }
    loadOrders();
  </script>
</body></html>`;
}

export function renderInvoicesHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Invoices &amp; Ledger · Acme Cloud Operations</title><style>${SHARED_CSS}</style></head>
<body>
  ${renderTopBar("invoices")}
  <main class="container">
    <div class="toolbar">
      <div class="segmented" role="tablist" aria-label="Invoice Views">
        <button type="button" id="tab-invoices" class="seg-btn active" onclick="showTab('invoices')">Issued Invoices</button>
        <button type="button" id="tab-reconcile" class="seg-btn" onclick="showTab('reconcile')">Store Reconciliation Ledger</button>
      </div>
      <span class="badge badge-ok">Fiscal Ledger 2026-Q4</span>
    </div>
    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">Anchor Invoice (Beta)</div><div class="kpi-val">Invoice #INV-4091</div><div class="kpi-sub">Billed Total $1,290.50</div></div>
      <div class="kpi-card"><div class="kpi-label">Store Beta Ledger Total</div><div class="kpi-val">$2,678.90</div><div class="kpi-sub">$1,290.50 settled + $1,388.40 open</div></div>
      <div class="kpi-card"><div class="kpi-label">Store Alpha Ledger Total</div><div class="kpi-val">$1,240.00</div><div class="kpi-sub">Invoice #INV-4010</div></div>
      <div class="kpi-card"><div class="kpi-label">Reconciliation Variance</div><div class="kpi-val">$0.00</div><div class="kpi-sub">RECONCILED-MATCH</div></div>
    </div>
    <section id="view-invoices" class="card"><div id="invoices-table-box"><div class="loading-panel">Loading invoice ledger…</div></div></section>
    <section id="view-reconcile" class="card" style="display:none;"><div id="reconcile-table-box"><div class="loading-panel">Loading store reconciliation…</div></div></section>
  </main>
  <script>
    ${FEE_TOOLTIP_SCRIPT}
    function showTab(tab) {
      document.getElementById('tab-invoices').classList.toggle('active', tab === 'invoices');
      document.getElementById('tab-reconcile').classList.toggle('active', tab === 'reconcile');
      document.getElementById('view-invoices').style.display = tab === 'invoices' ? 'block' : 'none';
      document.getElementById('view-reconcile').style.display = tab === 'reconcile' ? 'block' : 'none';
    }
    async function loadInvoices() {
      const res = await fetch('/api/invoices', { cache: 'no-store' });
      const data = await res.json();
      const invRows = (data.invoices || []).map((inv) => '<tr><td><strong>' + inv.invoiceId + '</strong></td><td>' + inv.storeName + '</td><td>' + inv.orderRef + '</td><td><strong>' + inv.trackingId + '</strong></td><td><strong>' + inv.totalAmount + '</strong></td><td>' + inv.platformFee + '</td><td>' + inv.netSettled + '</td><td><span class="badge badge-ok">' + inv.status + '</span></td></tr>').join('');
      document.getElementById('invoices-table-box').innerHTML = '<table aria-label="Issued Invoices Table"><thead><tr><th>Invoice</th><th>Store</th><th>Order Reference</th><th>Tracking ID</th><th>Invoice Total</th><th id="platform-fee-header" data-fee-tooltip-trigger="1" tabindex="0"><span class="fee-header-trigger">Platform Fee ⓘ</span><div class="floating-tooltip" role="tooltip"></div></th><th>Net Settled</th><th>Status</th></tr></thead><tbody>' + invRows + '</tbody></table>';
      const recRows = (data.reconciliation || []).map((r) => '<tr><td><strong>' + r.storeName + '</strong></td><td><strong>' + r.ordersTotal + '</strong></td><td>' + r.primaryInvoice + ' (' + r.primaryInvoiceAmount + ')</td><td>' + r.openBatchSubtotal + '</td><td><strong>' + r.ledgerTotal + '</strong></td><td>' + r.primaryTracking + '</td><td><span class="badge badge-ok">' + r.status + '</span></td></tr>').join('');
      document.getElementById('reconcile-table-box').innerHTML = '<table aria-label="Store Reconciliation Table"><thead><tr><th>Store</th><th>Orders Gross Total</th><th>Anchor Settled Invoice</th><th>Open Unbilled Batch</th><th>Reconciled Total</th><th>Primary Tracking</th><th>Audit Verdict</th></tr></thead><tbody>' + recRows + '</tbody></table>';
      bindPlatformFeeTooltip();
    }
    loadInvoices();
  </script>
</body></html>`;
}

export function renderAnnouncementsHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Announcements &amp; Regional Status · Acme Cloud Operations</title><style>${SHARED_CSS}</style></head>
<body>
  ${renderTopBar("announcements")}
  <main class="container">
    <div class="toolbar">
      <div><strong style="font-size:16px;">Global Edge &amp; Settlement Availability</strong><div style="font-size:12px;color:var(--muted);">Real-time regional health and operator session status.</div></div>
      <div style="display:flex;align-items:center;gap:10px;"><span id="auth-session-pill" class="badge badge-warn">Checking Operator Session…</span><a class="btn" href="/ops/maintenance-details" target="_blank" rel="noopener">Open Maintenance Details (New Tab)</a></div>
    </div>
    <div id="announcements-content" class="card"><div class="loading-panel">Unread operational notice requires acknowledgment before viewing regional telemetry.</div></div>
  </main>
  <div id="promo-blocking-modal" class="modal-backdrop open" role="dialog" aria-modal="true" aria-label="Scheduled Gateway Maintenance Modal">
    <div class="modal-card">
      <span class="badge badge-warn" style="margin-bottom:10px;">Mandatory Operational Notice</span>
      <h3 style="margin:0 0 8px;font-size:18px;">Q4 Settlement Gateway Upgrade Window</h3>
      <p style="margin:0 0 18px;color:var(--muted);font-size:13px;">Automated regional failover verification (Window <strong>MW-204</strong>) is scheduled for Sunday 03:00 UTC with zero merchant downtime. Please review the maintenance brief or dismiss this notice to inspect live regional KPIs.</p>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;"><a id="modal-new-tab-link" class="btn" href="/ops/maintenance-details" target="_blank" rel="noopener">Open Maintenance Brief (New Tab)</a><button type="button" id="dismiss-modal-btn" class="btn btn-primary" onclick="dismissNotice()">Dismiss Notice</button></div>
    </div>
  </div>
  <script>
    let cachedAnnouncements = null;
    async function checkAuthSession() {
      const pill = document.getElementById('auth-session-pill');
      try {
        const res = await fetch('/api/me', { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.authenticated) { pill.textContent = 'Session: Verified (' + data.operator + ')'; pill.className = 'badge badge-ok'; }
        else { pill.textContent = 'Session: Expired / Guest (HTTP ' + res.status + ')'; pill.className = 'badge badge-err'; }
      } catch { pill.textContent = 'Session: Unreachable'; pill.className = 'badge badge-err'; }
    }
    async function prefetchAnnouncements() { const res = await fetch('/api/announcements', { cache: 'no-store' }); cachedAnnouncements = await res.json().catch(() => ({})); }
    async function dismissNotice() {
      document.getElementById('promo-blocking-modal').classList.remove('open');
      if (!cachedAnnouncements) await prefetchAnnouncements();
      const d = cachedAnnouncements || {};
      document.getElementById('announcements-content').innerHTML =
        '<div class="kpi-grid" style="margin-bottom:14px;">' +
          '<div class="kpi-card"><div class="kpi-label">Regional Footprint</div><div class="kpi-val" data-testid="kpi-active-regions">Active Regions: ' + (d.activeRegions ?? 14) + '</div><div class="kpi-sub">All edge clusters nominal</div></div>' +
          '<div class="kpi-card"><div class="kpi-label">Settlement Availability</div><div class="kpi-val">' + (d.sla ?? '99.98%') + '</div><div class="kpi-sub">Rolling 30-day SLA</div></div>' +
          '<div class="kpi-card"><div class="kpi-label">Clearing Latency</div><div class="kpi-val">' + (d.p95Latency ?? '142 ms') + '</div><div class="kpi-sub">Global p95 round-trip</div></div>' +
          '<div class="kpi-card"><div class="kpi-label">Release Train</div><div class="kpi-val">' + (d.releaseTrain ?? '2026.10-LTS') + '</div><div class="kpi-sub">Window MW-204 Ready</div></div>' +
        '</div><div style="font-size:13px;color:var(--muted);">Bulletin: ' + (d.bannerTitle || 'All 14 active settlement regions passed automated quorum checks.') + '</div>';
    }
    checkAuthSession(); prefetchAnnouncements();
  </script>
</body></html>`;
}

export function renderMaintenanceDetailsHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Maintenance Brief MW-204 · Acme Cloud Operations</title><style>${SHARED_CSS}</style></head>
<body>
  ${renderTopBar("announcements")}
  <main class="container"><section class="card"><span class="badge badge-ok">Change Reference MW-204</span><h2 style="margin:10px 0 8px;">Regional Failover Brief · Window MW-204</h2><p style="color:var(--muted);">Zero-downtime quorum rotation across 14 active edge regions. Return to the Announcements &amp; Status tab and dismiss the notice to inspect live regional KPIs.</p></section></main>
</body></html>`;
}
