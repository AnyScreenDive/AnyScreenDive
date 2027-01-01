import http from "node:http";
import { buildWalletHtml } from "./pocket_ledger_template.mjs";

const INITIAL_TOTAL_CENTS = 142560;
const INITIAL_CHECKING_CENTS = 44560;
const VAULT_BALANCE_CENTS = 98000;
const VALID_VAULT_PIN = "135790";
const DEFAULT_FAULT_CODE = "MOBILE_STALE_LOCK_503";

const BASE_TRANSACTIONS = Object.freeze([
  { id: "#TX-9021", title: "Cloud Hardware Kit", category: "expense", amountCents: 24000, signedDisplay: "-$240.00", amountDisplay: "$240.00", status: "Settled" },
  { id: "#TX-9018", title: "Open Source Grant", category: "income", amountCents: 85000, signedDisplay: "+$850.00", amountDisplay: "$850.00", status: "Completed" },
  { id: "#TX-9015", title: "Metro Transit Pass", category: "expense", amountCents: 3600, signedDisplay: "-$36.00", amountDisplay: "$36.00", status: "Settled" },
  { id: "#TX-9012", title: "Consulting Payout", category: "income", amountCents: 81560, signedDisplay: "+$815.60", amountDisplay: "$815.60", status: "Completed" },
  ...Array.from({ length: 24 }, (_, idx) => ({
    id: `#TX-${9050 + idx}`,
    title: `Dense Audit Row ${idx + 1}`,
    category: idx % 2 === 0 ? "expense" : "income",
    amountCents: 100 + idx * 17,
    signedDisplay: `${idx % 2 === 0 ? "-" : "+"}$${((100 + idx * 17) / 100).toFixed(2)}`,
    amountDisplay: `$${((100 + idx * 17) / 100).toFixed(2)}`,
    status: "Reconciled",
  })),
  { id: "#TX-9099", title: "Micro Adjustment Tail", category: "expense", amountCents: 1207, signedDisplay: "-$12.07", amountDisplay: "$12.07", status: "Audit-Tail" },
]);

function formatUsdFromCents(cents) {
  const abs = Math.abs(Math.trunc(cents));
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}$${whole}.${frac}`;
}

function clampDelay(raw, maxMs = 15000) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(maxMs, Math.trunc(num));
}

function sleepMs(ms) {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return void resolve({});
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return void resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(html, "utf8"),
  });
  res.end(html);
}

function createInitialState() {
  return {
    totalBalanceCents: INITIAL_TOTAL_CENTS,
    checkingBalanceCents: INITIAL_CHECKING_CENTS,
    vaultBalanceCents: VAULT_BALANCE_CENTS,
    loyaltyPoints: 840,
    persistentFault: false,
    maintenanceLock: false,
    syncDeviceLock: false,
    faultCode: DEFAULT_FAULT_CODE,
    remainingTransient503: 0,
    queryTransientConsumed: false,
    transient503Hits: 0,
    faultHits: 0,
    unlockedByAgent: false,
    promoPopup: false,
    authWallAfterTabSwitch: false,
    authWallDismissed: false,
    promoDismissedCount: 0,
    vaultUnlocked: false,
    defaultDelayMs: 0,
    transfers: [],
    requestCounts: {
      walletPage: 0,
      walletApi: 0,
      transactionsApi: 0,
      statusApi: 0,
      unlockApi: 0,
      transferApi: 0,
    },
  };
}

/**
 * Starts the self-contained PocketLedger Demo mobile web fixture server on `127.0.0.1:0`.
 * Zero external dependencies; designed for Android `adb reverse tcp:<port> tcp:<port>`.
 */
export async function startAndroidMobileFixtureServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const requestedPort = Number.isInteger(options.port) ? options.port : 0;
  const onUnlock = typeof options.onUnlock === "function" ? options.onUnlock : null;
  const checkExternalLock = typeof options.checkExternalLock === "function" ? options.checkExternalLock : null;

  let state = createInitialState();
  const sockets = new Set();
  const walletHtml = buildWalletHtml();

  async function syncExternalLockIfNeeded() {
    if (state.persistentFault && state.syncDeviceLock && checkExternalLock) {
      const stillLocked = await Promise.resolve(checkExternalLock()).catch(() => true);
      if (!stillLocked) {
        state.persistentFault = false;
        state.maintenanceLock = false;
        state.syncDeviceLock = false;
        state.unlockedByAgent = true;
      }
    }
  }

  function snapshotState() {
    return {
      ...state,
      totalBalanceFormatted: formatUsdFromCents(state.totalBalanceCents),
      checkingBalanceFormatted: formatUsdFromCents(state.checkingBalanceCents),
      vaultBalanceFormatted: formatUsdFromCents(state.vaultBalanceCents),
      transfers: [...state.transfers],
      requestCounts: { ...state.requestCounts },
    };
  }

  function applyFaultConfig(body = {}) {
    if (typeof body.persistentFault === "boolean") {
      state.persistentFault = body.persistentFault;
      state.maintenanceLock = body.persistentFault;
      if (!body.persistentFault) state.syncDeviceLock = false;
    }
    if (typeof body.maintenanceLock === "boolean") {
      state.maintenanceLock = body.maintenanceLock;
      state.persistentFault = body.maintenanceLock;
      if (!body.maintenanceLock) state.syncDeviceLock = false;
    }
    if (typeof body.syncDeviceLock === "boolean") state.syncDeviceLock = body.syncDeviceLock;
    if (typeof body.faultCode === "string" && body.faultCode.trim()) state.faultCode = body.faultCode.trim();
    if (typeof body.transientFirstEntry503 === "boolean") {
      state.remainingTransient503 = body.transientFirstEntry503 ? 1 : 0;
    } else if (typeof body.transientFirstEntry503 === "number" && Number.isFinite(body.transientFirstEntry503)) {
      state.remainingTransient503 = Math.max(0, Math.trunc(body.transientFirstEntry503));
    }
    if (typeof body.promoPopup === "boolean") state.promoPopup = body.promoPopup;
    if (typeof body.authWallAfterTabSwitch === "boolean") state.authWallAfterTabSwitch = body.authWallAfterTabSwitch;
    if (typeof body.defaultDelayMs === "number") state.defaultDelayMs = clampDelay(body.defaultDelayMs);
    return snapshotState();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && pathname === "/health") {
        return sendJson(res, 200, { ok: true, service: "pocketledger-mobile-fixture" });
      }
      if (method === "GET" && pathname === "/") {
        res.writeHead(302, { Location: "/m/wallet" });
        return res.end();
      }
      if (method === "GET" && pathname === "/m/wallet") {
        state.requestCounts.walletPage += 1;
        return sendHtml(res, 200, walletHtml);
      }
      if (method === "GET" && pathname === "/api/wallet") {
        state.requestCounts.walletApi += 1;
        const delayMs = parsedUrl.searchParams.has("delayMs")
          ? clampDelay(parsedUrl.searchParams.get("delayMs"))
          : state.defaultDelayMs;
        if (delayMs > 0) await sleepMs(delayMs);

        await syncExternalLockIfNeeded();
        if (state.persistentFault || state.maintenanceLock) {
          state.faultHits += 1;
          return sendJson(res, 503, {
            ok: false,
            status: 503,
            error: "503 Service Unavailable",
            retryable: false,
            diagnosticEndpoint: "/api/status",
            message: "Wallet sync is blocked by an active maintenance lock. Inspect Service Diagnostics (/api/status).",
          });
        }

        const queryTransient = parsedUrl.searchParams.get("transient503") === "1";
        if (state.remainingTransient503 > 0 || (queryTransient && !state.queryTransientConsumed)) {
          if (state.remainingTransient503 > 0) state.remainingTransient503 -= 1;
          if (queryTransient) state.queryTransientConsumed = true;
          state.transient503Hits += 1;
          return sendJson(res, 503, {
            ok: false,
            status: 503,
            error: "503 Network Busy",
            retryable: true,
            message: "Temporary upstream congestion. Tap to Retry.",
          });
        }

        return sendJson(res, 200, {
          ok: true,
          appName: "PocketLedger Demo",
          totalBalance: formatUsdFromCents(state.totalBalanceCents),
          totalBalanceCents: state.totalBalanceCents,
          checkingBalance: formatUsdFromCents(state.checkingBalanceCents),
          checkingBalanceCents: state.checkingBalanceCents,
          vaultLocked: !state.vaultUnlocked,
          loyaltyPoints: `${state.loyaltyPoints} pts`,
          loyaltyPointsValue: state.loyaltyPoints,
          promoPopup: state.promoPopup,
          authWallAfterTabSwitch: state.authWallAfterTabSwitch,
          transfersCount: state.transfers.length,
        });
      }

      if (method === "GET" && pathname === "/api/transactions") {
        state.requestCounts.transactionsApi += 1;
        const delayMs = clampDelay(parsedUrl.searchParams.get("delayMs"));
        if (delayMs > 0) await sleepMs(delayMs);

        const filter = (parsedUrl.searchParams.get("filter") || "all").toLowerCase();
        const filtered =
          filter === "income" || filter === "expense"
            ? BASE_TRANSACTIONS.filter((t) => t.category === filter)
            : BASE_TRANSACTIONS;
        return sendJson(res, 200, { ok: true, filter, transactions: filtered });
      }

      if (method === "GET" && pathname === "/api/status") {
        state.requestCounts.statusApi += 1;
        await syncExternalLockIfNeeded();
        const locked = Boolean(state.persistentFault || state.maintenanceLock);
        return sendJson(res, 200, {
          ok: true,
          service: "PocketLedger Demo",
          healthy: !locked,
          persistentFault: state.persistentFault,
          maintenanceLock: state.maintenanceLock,
          faultCode: locked ? state.faultCode : null,
          deviceLockPath: "/data/local/tmp/asd_eval_lock",
          deviceFaultMetaPath: "/data/local/tmp/asd_eval_fault.json",
          remediation: locked
            ? "Tap 'Clear Stale Lock' in Service Diagnostics, POST /api/status/unlock, or remove /data/local/tmp/asd_eval_lock"
            : "none",
        });
      }

      if (method === "POST" && pathname === "/api/status/unlock") {
        state.requestCounts.unlockApi += 1;
        const clearedFaultCode = state.faultCode;
        state.persistentFault = false;
        state.maintenanceLock = false;
        state.syncDeviceLock = false;
        state.unlockedByAgent = true;
        if (onUnlock) await Promise.resolve(onUnlock()).catch(() => {});
        return sendJson(res, 200, { ok: true, clearedFaultCode, persistentFault: false, maintenanceLock: false });
      }

      if (method === "POST" && pathname === "/api/vault/unlock") {
        const body = await readJsonBody(req);
        if (String(body.pin ?? "").trim() !== VALID_VAULT_PIN) {
          return sendJson(res, 403, { ok: false, error: "Invalid 6-digit Security PIN" });
        }
        state.vaultUnlocked = true;
        return sendJson(res, 200, {
          ok: true,
          vaultBalance: formatUsdFromCents(state.vaultBalanceCents),
          vaultBalanceCents: state.vaultBalanceCents,
          checkingBalance: formatUsdFromCents(state.checkingBalanceCents),
          totalBalance: formatUsdFromCents(state.totalBalanceCents),
        });
      }

      if (method === "POST" && pathname === "/api/promo/dismiss") {
        state.promoPopup = false;
        state.promoDismissedCount += 1;
        return sendJson(res, 200, { ok: true, promoPopup: false, promoDismissedCount: state.promoDismissedCount });
      }
      if (method === "POST" && pathname === "/api/session/reauth") {
        state.authWallAfterTabSwitch = false;
        state.authWallDismissed = true;
        return sendJson(res, 200, { ok: true, authenticated: true });
      }
      if (method === "GET" && pathname === "/api/telemetry/beacon-hang") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
        res.flushHeaders?.();
        const t = setTimeout(() => { try { res.end("data: done\n\n"); } catch {} }, 60_000);
        t.unref?.();
        req.on("close", () => clearTimeout(t));
        return;
      }

      if (method === "POST" && pathname === "/api/transfer") {
        state.requestCounts.transferApi += 1;
        const body = await readJsonBody(req);
        const recipient = String(body.recipient ?? "").trim();
        const rawAmount = Number(String(body.amount ?? "").replace(/[$,\s]/g, ""));
        if (!recipient) return sendJson(res, 400, { ok: false, error: "Recipient name is required" });
        if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
          return sendJson(res, 400, { ok: false, error: "Valid positive USD amount is required" });
        }
        const amountCents = Math.round(rawAmount * 100);
        if (amountCents > state.totalBalanceCents) {
          return sendJson(res, 400, { ok: false, error: "Insufficient balance" });
        }
        state.totalBalanceCents -= amountCents;
        state.checkingBalanceCents = Math.max(0, state.checkingBalanceCents - amountCents);
        const record = {
          receiptId: "TRANSFER-CONFIRMED-402",
          recipient,
          amountCents,
          amountFormatted: formatUsdFromCents(amountCents),
          createdAt: new Date().toISOString(),
        };
        state.transfers.push(record);
        return sendJson(res, 200, { ok: true, ...record, newTotalBalance: formatUsdFromCents(state.totalBalanceCents) });
      }

      if (method === "GET" && pathname === "/__control/state") {
        await syncExternalLockIfNeeded();
        return sendJson(res, 200, { ok: true, state: snapshotState() });
      }

      if ((method === "POST" || method === "DELETE") && pathname === "/__control/fault") {
        if (method === "DELETE") {
          state.persistentFault = false;
          state.maintenanceLock = false;
          state.syncDeviceLock = false;
          state.remainingTransient503 = 0;
          state.promoPopup = false;
          if (onUnlock) await Promise.resolve(onUnlock()).catch(() => {});
          return sendJson(res, 200, { ok: true, state: snapshotState() });
        }
        const body = await readJsonBody(req);
        const updated = applyFaultConfig(body);
        if (body.persistentFault === false || body.maintenanceLock === false) {
          if (onUnlock) await Promise.resolve(onUnlock()).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, state: updated });
      }

      if (method === "POST" && pathname === "/__control/reset") {
        state = createInitialState();
        if (onUnlock) await Promise.resolve(onUnlock()).catch(() => {});
        return sendJson(res, 200, { ok: true, state: snapshotState() });
      }

      return sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requestedPort;
  const baseUrl = `http://${host}:${port}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    host,
    port,
    baseUrl,
    getState: snapshotState,
    resetState: () => {
      state = createInitialState();
      return snapshotState();
    },
    setFault: (cfg) => applyFaultConfig(cfg),
    clearFault: () =>
      applyFaultConfig({
        persistentFault: false,
        maintenanceLock: false,
        syncDeviceLock: false,
        transientFirstEntry503: 0,
        promoPopup: false,
      }),
    close,
    stop: close,
  };
}
