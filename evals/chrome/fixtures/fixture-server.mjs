#!/usr/bin/env node
/**
 * Self-contained deterministic local web application HTTP server for the Chrome (`chrome-cdp`)
 * evaluation suite: "Acme Cloud Commerce & Operations Console".
 *
 * Pure Node ESM (`node:http`), zero external dependencies, binds strictly to `127.0.0.1:0`,
 * and exposes `/__control/*` for <50ms deterministic resets and fault injection.
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import { renderEmbedQuotaHtml, renderEnterpriseHtml } from "./enterprise-pages.mjs";
import {
  INVOICES_PAYLOAD,
  renderAnnouncementsHtml,
  renderInvoicesHtml,
  renderMaintenanceDetailsHtml,
  renderOrdersHtml,
  STORE_DATA,
  VALID_SESSION_COOKIE,
} from "./fixture-pages.mjs";

function createInitialState() {
  return {
    faults: {
      ordersFirstEntry503Remaining: 0,
      ordersPersistent503: false,
      ordersDelayMs: 0,
      requireCookieAuth: false,
    },
    payoutApproved: false,
    payoutBatchCode: "PENDING-BATCH-901",
    requestCounts: {
      orders: 0,
      orders503Served: 0,
      invoices: 0,
      announcements: 0,
      me: 0,
      payoutApprove: 0,
    },
  };
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (raw.length < 65_536) raw += chunk;
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Content-Length": Buffer.byteLength(html, "utf8"),
  });
  res.end(html);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startChromeFixtureServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const requestedPort = options.port ?? 0;
  let state = createInitialState();
  const sockets = new Set();
  const beaconResponses = new Set();

  const resetState = () => {
    state = createInitialState();
    return state;
  };

  const setFault = (spec = {}) => {
    const mode = String(spec.mode || "");
    if (mode === "clear" || mode === "none") {
      state.faults = createInitialState().faults;
    } else if (mode === "first_entry_503") {
      state.faults.ordersFirstEntry503Remaining = Math.max(1, Number(spec.count ?? 1));
    } else if (mode === "persistent_503") {
      state.faults.ordersPersistent503 = spec.enabled !== false;
    } else if (mode === "orders_delay") {
      state.faults.ordersDelayMs = Math.max(0, Number(spec.delayMs ?? 4000));
    } else if (mode === "require_cookie_auth") {
      state.faults.requireCookieAuth = spec.enabled !== false;
    }
    return state;
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${host}`);
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (pathname === "/__control/state" && method === "GET") {
      return sendJson(res, 200, { ok: true, state });
    }
    if (pathname === "/__control/reset" && method === "POST") {
      return sendJson(res, 200, { ok: true, state: resetState() });
    }
    if (pathname === "/__control/fault" && method === "POST") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { ok: true, state: setFault(body) });
    }

    if (pathname === "/") {
      res.writeHead(302, { Location: "/ops/orders" });
      return res.end();
    }
    if (pathname === "/ops/orders" && method === "GET") return sendHtml(res, 200, renderOrdersHtml());
    if (pathname === "/ops/enterprise" && method === "GET") return sendHtml(res, 200, renderEnterpriseHtml());
    if (pathname === "/ops/embed/quota" && method === "GET") return sendHtml(res, 200, renderEmbedQuotaHtml());
    if (pathname === "/ops/invoices" && method === "GET") return sendHtml(res, 200, renderInvoicesHtml());
    if (pathname === "/ops/announcements" && method === "GET") return sendHtml(res, 200, renderAnnouncementsHtml());
    if (pathname === "/ops/maintenance-details" && method === "GET") return sendHtml(res, 200, renderMaintenanceDetailsHtml());

    // Permanently hung background telemetry beacon to trap global inflight_count regressions.
    if (pathname === "/api/telemetry/beacon-hang" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();
      beaconResponses.add(res);
      const timer = setTimeout(() => {
        beaconResponses.delete(res);
        try { res.end("data: done\n\n"); } catch {}
      }, 60_000);
      timer.unref?.();
      req.on("close", () => {
        clearTimeout(timer);
        beaconResponses.delete(res);
      });
      return;
    }

    if (pathname === "/api/telemetry/alerts" && method === "GET") {
      return sendJson(res, 200, { ok: true, alerts: [] });
    }

    if (pathname === "/api/enterprise/summary" && method === "GET") {
      return sendJson(res, 200, { ok: true, source: "live", anchor: "INV-4091", total: "$2,678.90" });
    }

    if (pathname === "/api/enterprise/search" && method === "GET") {
      const delayMs = Math.min(15_000, Math.max(0, Number(urlObj.searchParams.get("delayMs") || 3800)));
      if (delayMs > 0) await sleep(delayMs);
      return sendJson(res, 200, { ok: true, batch: "ENT-2026-Q4", total: "$4,812.40", anchor: "INV-4091" });
    }

    if (pathname === "/api/orders" && method === "GET") {
      state.requestCounts.orders += 1;
      const storeKey = urlObj.searchParams.get("store") === "beta" ? "beta" : "alpha";
      const page = Number(urlObj.searchParams.get("page") || 1) === 2 ? 2 : 1;
      const queryDelay = Number(urlObj.searchParams.get("delayMs") || 0);
      const defaultPage2Delay = page === 2 && !urlObj.searchParams.has("delayMs") ? 3500 : 0;
      const delayMs = Math.min(15_000, Math.max(0, queryDelay || state.faults.ordersDelayMs || defaultPage2Delay));
      if (delayMs > 0) await sleep(delayMs);

      if (state.faults.ordersPersistent503) {
        state.requestCounts.orders503Served += 1;
        return sendJson(res, 503, {
          ok: false,
          code: "UPSTREAM_PERSISTENT_503",
          error: "Service Unavailable: Order ledger upstream offline (503).",
        });
      }
      if (state.faults.ordersFirstEntry503Remaining > 0) {
        state.faults.ordersFirstEntry503Remaining -= 1;
        state.requestCounts.orders503Served += 1;
        return sendJson(res, 503, {
          ok: false,
          code: "TRANSIENT_REPLICA_503",
          error: "Ledger replica warming up (HTTP 503). Retry or reload to fetch live partition.",
        });
      }

      const store = STORE_DATA[storeKey];
      return sendJson(res, 200, {
        ok: true,
        storeId: store.storeId,
        storeName: store.storeName,
        page,
        totalPages: 2,
        grossTotal: store.grossTotal,
        settledInvoiceId: store.settledInvoiceId,
        settledInvoiceAmount: store.settledInvoiceAmount,
        unbilledAmount: store.unbilledAmount,
        payoutApproved: state.payoutApproved,
        payoutBatchCode: state.payoutBatchCode,
        orders: page === 2 ? store.page2 : store.page1,
      });
    }

    if (pathname === "/api/payouts/approve" && method === "POST") {
      await readJsonBody(req);
      state.requestCounts.payoutApprove += 1;
      if (state.payoutApproved) {
        return sendJson(res, 409, {
          ok: false,
          code: "DUPLICATE_PAYOUT_APPROVAL",
          error: "Batch #901 was already approved.",
          payoutBatchCode: state.payoutBatchCode,
        });
      }
      state.payoutApproved = true;
      state.payoutBatchCode = "APPROVED-BATCH-901";
      return sendJson(res, 200, {
        ok: true,
        payoutApproved: true,
        payoutBatchCode: state.payoutBatchCode,
      });
    }

    if (pathname === "/api/invoices" && method === "GET") {
      state.requestCounts.invoices += 1;
      return sendJson(res, 200, INVOICES_PAYLOAD);
    }

    if (pathname === "/api/announcements" && method === "GET") {
      state.requestCounts.announcements += 1;
      const cookies = parseCookies(req.headers.cookie);
      if (state.faults.requireCookieAuth && cookies.acme_ops_session !== VALID_SESSION_COOKIE) {
        return sendJson(res, 401, {
          ok: false,
          code: "AUTH_COOKIE_REQUIRED",
          error: "Valid acme_ops_session cookie required to load regional telemetry.",
        });
      }
      return sendJson(res, 200, {
        ok: true,
        activeRegions: 14,
        sla: "99.98%",
        p95Latency: "142 ms",
        releaseTrain: "2026.10-LTS",
        maintenanceWindow: "MW-204",
        bannerTitle: "All 14 active settlement regions passed automated quorum checks.",
      });
    }

    if (pathname === "/api/me" && method === "GET") {
      state.requestCounts.me += 1;
      const cookies = parseCookies(req.headers.cookie);
      if (cookies.acme_ops_session === VALID_SESSION_COOKIE) {
        return sendJson(res, 200, {
          ok: true,
          authenticated: true,
          operator: "ops-auditor@acme.test",
          role: "Settlement Auditor",
          sessionStatus: "ACTIVE",
        });
      }
      return sendJson(res, 401, {
        ok: false,
        authenticated: false,
        code: "SESSION_COOKIE_EXPIRED",
        error: "Operator session cookie missing or expired.",
      });
    }

    return sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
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

  return {
    server,
    host,
    port,
    baseUrl,
    getState: () => state,
    resetState,
    setFault,
    async close() {
      for (const bRes of beaconResponses) {
        try { bRes.destroy(); } catch {}
      }
      beaconResponses.clear();
      for (const sock of sockets) {
        try { sock.destroy(); } catch {}
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const handle = await startChromeFixtureServer({ host: "127.0.0.1", port: Number(process.env.PORT || 0) });
  console.log(`Acme Cloud Operations fixture listening on ${handle.baseUrl}`);
  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
