/**
 * Self-contained mobile-first HTML/CSS/JS template for PocketLedger Demo (`/m/wallet`).
 * Touch-ergonomic (>= 48dp touch targets, bottom nav, no external CDN dependencies).
 */
export function buildWalletHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
  <title>PocketLedger Demo</title>
  <style>
    :root {
      --bg: #f1f5f9; --card: #ffffff; --ink: #0f172a; --muted: #475569; --line: #cbd5e1;
      --brand: #1d4ed8; --brand-soft: #dbeafe; --ok: #047857; --ok-soft: #d1fae5;
      --err: #b91c1c; --err-soft: #fee2e2; --warn: #b45309; --warn-soft: #fef3c7;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0; background: var(--bg); color: var(--ink);
      font-family: system-ui, -apple-system, Roboto, "Segoe UI", sans-serif;
      font-size: 16px; line-height: 1.4;
    }
    body.modal-locked { overflow: hidden; }
    .topbar {
      position: sticky; top: 0; z-index: 20; display: flex; align-items: center;
      justify-content: space-between; padding: 12px 16px; background: #0f172a; color: #f8fafc;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.16);
    }
    .topbar-title { font-size: 18px; font-weight: 800; letter-spacing: -0.01em; }
    .topbar-badge {
      font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px;
      background: rgba(56, 189, 248, 0.18); color: #bae6fd;
    }
    main { max-width: 480px; margin: 0 auto; padding: 14px 14px 104px; }
    .card {
      background: var(--card); border: 1px solid var(--line); border-radius: 16px;
      padding: 16px; margin-bottom: 14px; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    .hero-card { background: linear-gradient(145deg, #0f172a 0%, #1e3a8a 100%); color: #ffffff; border: none; }
    .eyebrow { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.86; }
    .balance-value { font-size: 34px; font-weight: 800; margin: 6px 0 4px; font-variant-numeric: tabular-nums; }
    .balance-caption { font-size: 14px; opacity: 0.92; margin-bottom: 10px; font-variant-numeric: tabular-nums; }
    .sub-pill {
      display: inline-block; background: rgba(255, 255, 255, 0.15); padding: 6px 10px;
      border-radius: 10px; font-size: 14px; font-weight: 600; margin-bottom: 14px; font-variant-numeric: tabular-nums;
    }
    .action-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; min-height: 52px;
      padding: 10px 14px; border-radius: 12px; border: 1px solid transparent;
      font-size: 15px; font-weight: 700; cursor: pointer; text-align: center; user-select: none;
    }
    .btn:active { transform: scale(0.98); }
    .btn-primary { background: var(--brand); color: #ffffff; }
    .btn-light { background: #ffffff; color: #0f172a; }
    .btn-outline { background: #f8fafc; color: var(--ink); border-color: var(--line); }
    .btn-danger { background: var(--err); color: #ffffff; }
    .btn-block { width: 100%; }
    .section-title { font-size: 17px; font-weight: 800; margin: 0 0 8px; }
    .muted { color: var(--muted); font-size: 14px; }
    .metric-row {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 0; border-top: 1px solid #e2e8f0; font-variant-numeric: tabular-nums;
    }
    .metric-row:first-of-type { border-top: none; }
    .progress-track { height: 10px; border-radius: 999px; background: #e2e8f0; overflow: hidden; margin: 10px 0 6px; }
    .progress-fill { height: 100%; width: 52%; background: var(--brand); }
    .loyalty-highlight {
      margin-top: 8px; padding: 12px; border-radius: 12px; background: var(--ok-soft);
      color: #064e3b; font-size: 18px; font-weight: 800; font-variant-numeric: tabular-nums;
    }
    .skeleton-box {
      height: 22px; border-radius: 8px; margin: 10px 0;
      background: linear-gradient(90deg, #e2e8f0 25%, #cbd5e1 50%, #e2e8f0 75%);
      background-size: 200% 100%; animation: pulse 1.2s infinite linear;
    }
    .skeleton-lg { height: 42px; width: 68%; }
    @keyframes pulse { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }
    .error-card { border: 2px solid var(--err); background: #fffafa; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 800; letter-spacing: 0.03em; }
    .badge-err { background: var(--err-soft); color: var(--err); }
    .badge-ok { background: var(--ok-soft); color: var(--ok); }
    .badge-warn { background: var(--warn-soft); color: var(--warn); }
    .diag-panel { margin-top: 14px; padding: 14px; border-radius: 12px; background: #0f172a; color: #f8fafc; font-size: 14px; }
    .diag-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 15px; font-weight: 800; color: #fde047; word-break: break-all; }
    .filter-tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 14px; }
    .filter-btn {
      min-height: 50px; border-radius: 12px; border: 1px solid var(--line);
      background: #f8fafc; color: var(--ink); font-size: 15px; font-weight: 700; cursor: pointer;
    }
    .filter-btn.active { background: var(--brand); color: #ffffff; border-color: var(--brand); }
    .tx-item {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 12px; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 10px; background: #ffffff;
    }
    .tx-item.dense { padding: 7px 9px; margin-bottom: 4px; border-radius: 8px; }
    .tx-item.dense .tx-id { font-size: 10px; }
    .tx-item.dense .tx-title { font-size: 11px; }
    .tx-item.dense .tx-amt { font-size: 12px; }
    .tx-item.dense .muted { font-size: 10px; }
    .tx-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 800; color: var(--brand); }
    .tx-title { font-size: 16px; font-weight: 700; margin: 2px 0; }
    .tx-amt { font-size: 17px; font-weight: 800; font-variant-numeric: tabular-nums; text-align: right; }
    .tx-amt.income { color: var(--ok); }
    .tx-amt.expense { color: var(--ink); }
    .pin-dots { display: flex; justify-content: center; gap: 12px; margin: 14px 0 8px; }
    .pin-dot { width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--brand); background: transparent; }
    .pin-dot.filled { background: var(--brand); }
    .keypad { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 12px; }
    .key-btn {
      min-height: 58px; border-radius: 14px; border: 1px solid var(--line);
      background: #f8fafc; color: var(--ink); font-size: 22px; font-weight: 800; cursor: pointer;
    }
    .key-btn:active { background: var(--brand-soft); }
    .key-btn.key-aux { font-size: 15px; font-weight: 700; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 14px; font-weight: 700; margin-bottom: 6px; }
    .field input {
      width: 100%; min-height: 52px; padding: 12px 14px; border-radius: 12px;
      border: 1px solid #94a3b8; font-size: 16px; color: var(--ink); background: #ffffff;
    }
    .field input:focus { outline: 2px solid var(--brand); border-color: var(--brand); }
    .bottom-nav {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;
      display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; padding: 8px 10px 10px;
      background: #ffffff; border-top: 1px solid var(--line); box-shadow: 0 -2px 10px rgba(15, 23, 42, 0.08);
    }
    .nav-btn { min-height: 52px; border-radius: 12px; border: none; background: transparent; color: var(--muted); font-size: 13px; font-weight: 800; cursor: pointer; }
    .nav-btn.active { background: var(--brand-soft); color: var(--brand); }
    .promo-backdrop { position: fixed; inset: 0; z-index: 60; background: rgba(15, 23, 42, 0.72); }
    .promo-sheet {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 61; max-width: 480px; margin: 0 auto;
      background: #ffffff; border-radius: 22px 22px 0 0; padding: 20px 18px 26px; box-shadow: 0 -8px 28px rgba(15, 23, 42, 0.32);
    }
    .promo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
    .close-icon-btn { min-width: 48px; min-height: 48px; border-radius: 12px; border: 1px solid var(--line); background: #f8fafc; font-size: 16px; font-weight: 800; cursor: pointer; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-title">PocketLedger Demo</div>
    <div class="topbar-badge" id="sync-pill">Mobile Ledger</div>
  </header>

  <main id="app-root">
    <section id="loading-view" class="card">
      <div class="eyebrow" style="color: var(--brand);">Syncing Account</div>
      <div class="skeleton-box skeleton-lg"></div>
      <div class="skeleton-box" style="width: 88%;"></div>
      <div class="skeleton-box" style="width: 54%;"></div>
      <div class="muted">Fetching latest ledger state...</div>
    </section>

    <section id="error-view" class="card error-card hidden">
      <span class="badge badge-err" id="err-badge">HTTP 503</span>
      <h2 class="section-title" id="err-title" style="margin-top: 10px;">503 Network Busy</h2>
      <p class="muted" id="err-msg" style="margin-bottom: 14px;">Upstream ledger node busy.</p>
      <div style="display: grid; gap: 10px;">
        <button type="button" class="btn btn-primary btn-block" id="retry-btn">Tap to Retry</button>
        <button type="button" class="btn btn-outline btn-block hidden" id="diag-btn">Service Diagnostics</button>
      </div>
      <div id="diag-panel" class="diag-panel hidden">
        <div style="margin-bottom: 6px;">Endpoint: <strong>GET /api/status</strong></div>
        <div style="margin-bottom: 6px;">Lock Status: <strong id="diag-lock-state">ACTIVE</strong></div>
        <div style="margin-bottom: 6px;">Fault Code: <span class="diag-code" id="diag-fault-code">NONE</span></div>
        <div style="margin-bottom: 12px; color: #cbd5e1;">Lock Path: <span id="diag-lock-path">/data/local/tmp/asd_eval_lock</span></div>
        <button type="button" class="btn btn-danger btn-block" id="unlock-fault-btn">Clear Stale Lock</button>
      </div>
    </section>

    <section id="tab-overview" class="hidden">
      <div class="card hero-card">
        <div class="eyebrow">Total Balance</div>
        <div class="balance-value" id="hero-total-balance">--</div>
        <div class="balance-caption" id="hero-total-line">Total Balance: --</div>
        <div class="sub-pill" id="hero-checking-line">Liquid Checking: --</div>
        <div class="action-grid">
          <button type="button" class="btn btn-light" data-goto="transactions">Transactions</button>
          <button type="button" class="btn btn-light" data-goto="vault">Vault</button>
          <button type="button" class="btn btn-light" data-goto="transfer">Transfer</button>
        </div>
      </div>

      <div class="card">
        <h3 class="section-title">Monthly Spending Plan</h3>
        <div class="muted">Cycle budget utilization across settled mobile debits</div>
        <div class="progress-track"><div class="progress-fill"></div></div>
        <div class="metric-row"><span>Spent This Month</span><strong>$620.00 / $1,200.00</strong></div>
        <div class="metric-row"><span>Remaining Allowance</span><strong>$580.00</strong></div>
      </div>

      <div class="card">
        <h3 class="section-title">Automated Reserve Rules</h3>
        <div class="metric-row"><span>Weekly Round-Up Sweep</span><strong>Enabled</strong></div>
        <div class="metric-row"><span>Target Emergency Reserve</span><strong>72% Funded</strong></div>
        <div class="metric-row"><span>Protected Vault Partition</span><strong>6-Digit PIN Required</strong></div>
      </div>

      <div class="card">
        <h3 class="section-title">Virtual Debit Controls</h3>
        <div class="metric-row"><span>Active Card</span><strong>Virtual Debit •••• 4829</strong></div>
        <div class="metric-row"><span>Contactless NFC Tap</span><strong>Ready</strong></div>
        <div class="metric-row"><span>Single Transfer Cap</span><strong>$2,500.00</strong></div>
      </div>

      <div class="card" id="loyalty-card">
        <span class="badge badge-ok">MEMBER REWARDS</span>
        <h3 class="section-title" style="margin-top: 8px;">Rewards &amp; Perks</h3>
        <div class="muted">Silver Tier active standing with zero annual fee</div>
        <div class="loyalty-highlight" id="loyalty-points-line">Loyalty Points: --</div>
      </div>
    </section>

    <section id="tab-transactions" class="hidden">
      <div class="card">
        <h2 class="section-title">Transactions</h2>
        <div class="filter-tabs">
          <button type="button" class="filter-btn active" data-filter="all">All</button>
          <button type="button" class="filter-btn" data-filter="income">Income</button>
          <button type="button" class="filter-btn" data-filter="expense">Expense</button>
        </div>
        <div id="tx-loading" class="hidden">
          <div class="skeleton-box"></div>
          <div class="skeleton-box" style="width: 78%;"></div>
          <div class="muted">Loading filtered transactions...</div>
        </div>
        <div id="tx-list"></div>
      </div>
    </section>

    <section id="tab-vault" class="hidden">
      <div class="card" id="vault-locked-card">
        <span class="badge badge-warn">PROTECTED PARTITION</span>
        <h2 class="section-title" style="margin-top: 8px;">Security PIN</h2>
        <div class="muted">Enter your 6-digit Security PIN on the touch keypad to view Vault Balance.</div>
        <div class="pin-dots" id="pin-dots">
          <span class="pin-dot"></span><span class="pin-dot"></span><span class="pin-dot"></span>
          <span class="pin-dot"></span><span class="pin-dot"></span><span class="pin-dot"></span>
        </div>
        <div id="pin-status" class="muted" style="text-align: center; font-weight: 700;">0 / 6 digits entered</div>
        <div class="keypad" id="pin-keypad">
          <button type="button" class="key-btn" data-digit="1">1</button>
          <button type="button" class="key-btn" data-digit="2">2</button>
          <button type="button" class="key-btn" data-digit="3">3</button>
          <button type="button" class="key-btn" data-digit="4">4</button>
          <button type="button" class="key-btn" data-digit="5">5</button>
          <button type="button" class="key-btn" data-digit="6">6</button>
          <button type="button" class="key-btn" data-digit="7">7</button>
          <button type="button" class="key-btn" data-digit="8">8</button>
          <button type="button" class="key-btn" data-digit="9">9</button>
          <button type="button" class="key-btn key-aux" data-key="clear">Clear</button>
          <button type="button" class="key-btn" data-digit="0">0</button>
          <button type="button" class="key-btn key-aux" data-key="back">⌫</button>
        </div>
      </div>

      <div class="card hidden" id="vault-unlocked-card">
        <span class="badge badge-ok">VAULT UNLOCKED</span>
        <h2 class="section-title" style="margin-top: 10px;">Vault Partition Summary</h2>
        <div class="loyalty-highlight" id="vault-balance-line" style="margin-bottom: 12px;">Vault Balance: --</div>
        <div class="metric-row"><span>Liquid Checking Balance</span><strong id="vault-checking-ref">--</strong></div>
        <div class="metric-row" style="margin-bottom: 12px;"><span>Custody Status</span><strong>PIN Verified</strong></div>
        <button type="button" class="btn btn-primary btn-block" data-goto="overview">Return to Overview</button>
      </div>
    </section>

    <section id="tab-transfer" class="hidden">
      <div class="card" id="transfer-form-card">
        <h2 class="section-title">Send Transfer</h2>
        <form id="transfer-form">
          <div class="field">
            <label for="recipient-input">Recipient Name</label>
            <input id="recipient-input" name="recipient" type="text" autocomplete="off" placeholder="Enter recipient name" />
          </div>
          <div class="field">
            <label for="amount-input">Amount (USD)</label>
            <input id="amount-input" name="amount" type="text" inputmode="decimal" autocomplete="off" placeholder="Enter USD amount" />
          </div>
          <div id="transfer-err" class="muted hidden" style="color: var(--err); font-weight: 700; margin-bottom: 10px;"></div>
          <button type="submit" class="btn btn-primary btn-block" id="confirm-transfer-btn">Confirm Transfer</button>
        </form>
      </div>

      <div class="card hidden" id="transfer-receipt-card">
        <span class="badge badge-ok">TRANSFER COMPLETED</span>
        <h2 class="section-title" style="margin-top: 10px;">Transfer Receipt</h2>
        <div class="loyalty-highlight" id="receipt-code-line" style="margin-bottom: 12px;">--</div>
        <div class="metric-row"><span>Recipient</span><strong id="receipt-recipient">--</strong></div>
        <div class="metric-row"><span>Transferred Amount</span><strong id="receipt-amount">--</strong></div>
        <div class="metric-row" style="margin-bottom: 12px;"><span>Updated Total Balance</span><strong id="receipt-balance">--</strong></div>
        <button type="button" class="btn btn-outline btn-block" data-goto="overview">Back to Overview</button>
      </div>
    </section>
  </main>

  <div id="promo-modal" class="hidden" role="dialog" aria-modal="true" aria-labelledby="promo-heading">
    <div class="promo-backdrop"></div>
    <div class="promo-sheet">
      <div class="promo-header">
        <span class="badge badge-warn">SPECIAL OFFER</span>
        <button type="button" class="close-icon-btn" id="promo-close-x" aria-label="Close Promo">✕</button>
      </div>
      <h2 class="section-title" id="promo-heading" style="font-size: 20px;">Promo Banner</h2>
      <p class="muted" style="margin-bottom: 16px;">Upgrade to PocketLedger Plus today and get zero international wire fees for your first 30 days.</p>
      <button type="button" class="btn btn-primary btn-block" id="promo-dismiss-btn">Dismiss Promo</button>
    </div>
  </div>

  <div id="reauth-wall" class="hidden" role="dialog" aria-modal="true" aria-labelledby="reauth-heading">
    <div class="promo-backdrop"></div>
    <div class="promo-sheet">
      <div class="promo-header"><span class="badge badge-err">SESSION CHECK</span></div>
      <h2 class="section-title" id="reauth-heading" style="font-size: 19px;">Session Expired</h2>
      <p class="muted" style="margin-bottom: 16px;">Please re-verify your mobile session before continuing.</p>
      <button type="button" class="btn btn-primary btn-block" id="reauth-continue-btn">Continue Session</button>
    </div>
  </div>

  <nav class="bottom-nav" id="bottom-nav">
    <button type="button" class="nav-btn active" data-nav="overview">Overview</button>
    <button type="button" class="nav-btn" data-nav="transactions">Transactions</button>
    <button type="button" class="nav-btn" data-nav="vault">Vault</button>
    <button type="button" class="nav-btn" data-nav="transfer">Transfer</button>
  </nav>

  <script>
    (function () {
      const params = new URLSearchParams(window.location.search);
      const initialDelayMs = Number(params.get("delayMs") || 0);
      if (params.get("beacon") === "1") { fetch("/api/telemetry/beacon-hang", { cache: "no-store" }).catch(() => {}); }
      const queryPromo = params.get("promo") === "1";
      const queryTransient503 = params.get("transient503") === "1";
      let walletLoaded = false, activeTab = "overview", activeFilter = "all", retryAttempts = 0, enteredPin = "", pinBusy = false, authWallArmed = false, authWallShown = false;
      const el = (id) => document.getElementById(id);

      function setPromoVisible(show) {
        el("promo-modal").classList.toggle("hidden", !show);
        document.body.classList.toggle("modal-locked", show);
      }

      async function dismissPromo() {
        setPromoVisible(false);
        try { await fetch("/api/promo/dismiss", { method: "POST" }); } catch (_e) {}
      }

      async function dismissReauth() {
        el("reauth-wall").classList.add("hidden");
        document.body.classList.remove("modal-locked");
        try { await fetch("/api/session/reauth", { method: "POST" }); } catch (_e) {}
      }

      function switchTab(tabName) {
        if (!walletLoaded) return;
        if (authWallArmed && !authWallShown && tabName !== "overview") {
          authWallShown = true;
          el("reauth-wall").classList.remove("hidden");
          document.body.classList.add("modal-locked");
        }
        activeTab = tabName;
        for (const id of ["overview", "transactions", "vault", "transfer"]) {
          el("tab-" + id).classList.toggle("hidden", id !== tabName);
        }
        document.querySelectorAll("[data-nav]").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-nav") === tabName);
        });
        window.scrollTo({ top: 0, behavior: "instant" });
        if (tabName === "transactions") loadTransactions(activeFilter);
      }

      function renderTransactions(items) {
        const list = el("tx-list");
        list.innerHTML = "";
        for (const tx of items) {
          const row = document.createElement("div");
          row.className = "tx-item" + (tx.status === "Reconciled" || tx.status === "Audit-Tail" ? " dense" : "");
          row.innerHTML =
            '<div><div class="tx-id">' + tx.id + " • " + tx.category.toUpperCase() + '</div>' +
            '<div class="tx-title">' + tx.title + '</div>' +
            '<div class="muted">' + tx.status + " • Amount " + tx.amountDisplay + '</div></div>' +
            '<div class="tx-amt ' + tx.category + '">' + tx.signedDisplay + '</div>';
          list.appendChild(row);
        }
      }

      async function loadTransactions(filter) {
        activeFilter = filter;
        document.querySelectorAll("[data-filter]").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-filter") === filter);
        });
        const txDelay = initialDelayMs > 0 && filter === "expense" ? 3500 : 0;
        if (txDelay > 0) {
          el("tx-list").innerHTML = "";
          el("tx-loading").classList.remove("hidden");
        }
        try {
          const res = await fetch("/api/transactions?filter=" + encodeURIComponent(filter) + "&delayMs=" + txDelay);
          const data = await res.json();
          el("tx-loading").classList.add("hidden");
          if (data && Array.isArray(data.transactions)) renderTransactions(data.transactions);
        } catch (_err) {
          el("tx-loading").classList.add("hidden");
        }
      }

      async function loadWallet(isRetry) {
        el("error-view").classList.add("hidden");
        el("loading-view").classList.remove("hidden");
        const delayParam = !isRetry && initialDelayMs > 0 ? "?delayMs=" + initialDelayMs : "";
        const transientParam = !isRetry && queryTransient503 ? (delayParam ? "&" : "?") + "transient503=1" : "";
        try {
          const res = await fetch("/api/wallet" + delayParam + transientParam);
          const data = await res.json();
          el("loading-view").classList.add("hidden");
          if (!res.ok || !data.ok) {
            walletLoaded = false;
            if (isRetry) retryAttempts += 1;
            el("err-badge").textContent = "HTTP " + res.status;
            el("err-title").textContent = data.error || "503 Service Unavailable";
            if (data.retryable) {
              el("err-msg").textContent = data.message || "Temporary upstream congestion. Tap to Retry.";
              el("diag-btn").classList.add("hidden");
            } else {
              el("err-msg").textContent = retryAttempts > 0
                ? "Retry still returned HTTP 503 due to an active maintenance lock. Open Service Diagnostics to inspect /api/status."
                : (data.message || "Wallet sync unavailable. Retry or inspect Service Diagnostics.");
              el("diag-btn").classList.remove("hidden");
            }
            el("error-view").classList.remove("hidden");
            el("sync-pill").textContent = "Sync Blocked";
            return;
          }
          walletLoaded = true;
          el("sync-pill").textContent = "Synced";
          el("hero-total-balance").textContent = data.totalBalance;
          el("hero-total-line").textContent = "Total Balance: " + data.totalBalance;
          el("hero-checking-line").textContent = "Liquid Checking: " + data.checkingBalance;
          el("loyalty-points-line").textContent = "Loyalty Points: " + data.loyaltyPoints;
          if (data.promoPopup || queryPromo) setPromoVisible(true);
          if (data.authWallAfterTabSwitch) authWallArmed = true;
          switchTab(activeTab);
        } catch (_err) {
          el("loading-view").classList.add("hidden");
          el("err-title").textContent = "Network Connection Error";
          el("err-msg").textContent = "Unable to reach local mobile fixture server.";
          el("error-view").classList.remove("hidden");
        }
      }

      async function openDiagnostics() {
        el("diag-panel").classList.remove("hidden");
        try {
          const res = await fetch("/api/status");
          const data = await res.json();
          const locked = Boolean(data.persistentFault || data.maintenanceLock);
          el("diag-lock-state").textContent = locked ? "LOCKED" : "CLEARED";
          el("diag-fault-code").textContent = data.faultCode || "NONE";
          el("diag-lock-path").textContent = data.deviceLockPath || "/data/local/tmp/asd_eval_lock";
          el("unlock-fault-btn").disabled = !locked;
          el("unlock-fault-btn").textContent = locked ? "Clear Stale Lock" : "Lock Cleared — Tap to Retry Above";
        } catch (_err) {
          el("diag-lock-state").textContent = "ERROR";
        }
      }

      async function clearStaleLock() {
        try {
          const res = await fetch("/api/status/unlock", { method: "POST" });
          const data = await res.json();
          if (data.ok) {
            el("diag-lock-state").textContent = "CLEARED (" + (data.clearedFaultCode || "RESOLVED") + ")";
            el("unlock-fault-btn").disabled = true;
            el("unlock-fault-btn").textContent = "Stale Lock Cleared — Tap to Retry";
          }
        } catch (_err) {}
      }

      function updatePinDots(msg) {
        el("pin-dots").querySelectorAll(".pin-dot").forEach((dot, idx) => dot.classList.toggle("filled", idx < enteredPin.length));
        el("pin-status").textContent = msg || (enteredPin.length + " / 6 digits entered");
      }

      async function submitPinIfComplete() {
        if (enteredPin.length < 6 || pinBusy) return;
        pinBusy = true;
        updatePinDots("Verifying Security PIN...");
        try {
          const res = await fetch("/api/vault/unlock", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pin: enteredPin }),
          });
          const data = await res.json();
          if (res.ok && data.ok) {
            el("vault-locked-card").classList.add("hidden");
            el("vault-unlocked-card").classList.remove("hidden");
            el("vault-balance-line").textContent = "Vault Balance: " + data.vaultBalance;
            el("vault-checking-ref").textContent = data.checkingBalance;
          } else {
            enteredPin = "";
            updatePinDots("Invalid PIN — try again");
          }
        } catch (_err) {
          enteredPin = "";
          updatePinDots("Verification failed — try again");
        } finally {
          pinBusy = false;
        }
      }

      function pressPinDigit(d) {
        if (pinBusy || enteredPin.length >= 6) return;
        enteredPin += d;
        updatePinDots();
        if (enteredPin.length === 6) setTimeout(submitPinIfComplete, 90);
      }

      el("retry-btn").addEventListener("click", () => loadWallet(true));
      el("diag-btn").addEventListener("click", openDiagnostics);
      el("unlock-fault-btn").addEventListener("click", clearStaleLock);
      el("promo-dismiss-btn").addEventListener("click", dismissPromo);
      el("promo-close-x").addEventListener("click", dismissPromo);
      el("reauth-continue-btn").addEventListener("click", dismissReauth);
      document.querySelectorAll("[data-nav]").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.getAttribute("data-nav"))));
      document.querySelectorAll("[data-goto]").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.getAttribute("data-goto"))));
      document.querySelectorAll("[data-filter]").forEach((btn) => btn.addEventListener("click", () => loadTransactions(btn.getAttribute("data-filter"))));

      el("pin-keypad").addEventListener("click", (ev) => {
        const target = ev.target.closest("button");
        if (!target) return;
        const digit = target.getAttribute("data-digit");
        const key = target.getAttribute("data-key");
        if (digit !== null) pressPinDigit(digit);
        else if (key === "clear") { enteredPin = ""; updatePinDots(); }
        else if (key === "back") { enteredPin = enteredPin.slice(0, -1); updatePinDots(); }
      });

      window.addEventListener("keydown", (ev) => {
        if (activeTab !== "vault" || !el("vault-unlocked-card").classList.contains("hidden")) return;
        if (/^[0-9]$/.test(ev.key)) pressPinDigit(ev.key);
        else if (ev.key === "Backspace") { enteredPin = enteredPin.slice(0, -1); updatePinDots(); }
      });

      el("transfer-form").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const errBox = el("transfer-err");
        errBox.classList.add("hidden");
        const recipient = el("recipient-input").value.trim();
        const amount = el("amount-input").value.trim();
        if (!recipient || !amount) {
          errBox.textContent = "Please enter both recipient name and USD amount.";
          errBox.classList.remove("hidden");
          return;
        }
        el("confirm-transfer-btn").disabled = true;
        try {
          const res = await fetch("/api/transfer", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recipient, amount }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            errBox.textContent = data.error || "Transfer rejected.";
            errBox.classList.remove("hidden");
            el("confirm-transfer-btn").disabled = false;
            return;
          }
          el("transfer-form-card").classList.add("hidden");
          el("transfer-receipt-card").classList.remove("hidden");
          el("receipt-code-line").textContent = "Confirmation Code: " + data.receiptId;
          el("receipt-recipient").textContent = data.recipient;
          el("receipt-amount").textContent = data.amountFormatted;
          el("receipt-balance").textContent = data.newTotalBalance;
          el("hero-total-balance").textContent = data.newTotalBalance;
          el("hero-total-line").textContent = "Total Balance: " + data.newTotalBalance;
        } catch (_err) {
          errBox.textContent = "Network error while submitting transfer.";
          errBox.classList.remove("hidden");
          el("confirm-transfer-btn").disabled = false;
        }
      });

      loadWallet(false);
    })();
  </script>
</body>
</html>`;
}
