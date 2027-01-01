# Chrome (`chrome-cdp`) 10-Case Evaluation Suite

Production regression benchmark for the `chrome-cdp` OSP v1 browser plugin, Pi Harness bridged tools (`osp_chrome_cdp_*`, `device_control`, `run_skydive_case`), and Skydive visual execution + sidecar audit.

## Local Deterministic Web Fixture

[`fixtures/fixture-server.mjs`](./fixtures/fixture-server.mjs) runs a self-contained pure-Node (`node:http`) single-page commerce console (**Acme Cloud Commerce & Operations Console**) bound strictly to `127.0.0.1:0` with zero external internet dependencies:

- `/ops/orders` — Multi-store partition switcher (`Store Alpha` `$1,240.00` -> `Store Beta` `$2,678.90`), async order ledger (`?delayMs=4000` and server-controlled delay/503 faults), date-range presets + search/reset, 3.5s async page-2 pagination, row detail drawer (`Order #8842` -> `TRK-2026-8842`), state-mutating `Approve Payout` confirmation modal (`APPROVED-BATCH-901`), 2,240px horizontal-scroll wide settlement matrix (`Net Payout`: `$4,812.40`), and below-the-fold compliance footer (`Settlement Audit #SA-77`).
- `/ops/invoices` — Multi-tab `Issued Invoices` and `Store Reconciliation Ledger` (`Invoice #INV-4091` `$1,290.50` + `$1,388.40` open batch = `$2,678.90` `Store Beta` total) plus hover-activated `Platform Fee` tooltip (`Includes 2.5% gateway settlement fee`).
- `/ops/enterprise` — High-fidelity React/AntD-like adversarial controls lab: Portal Combobox requiring real `mousedown` (`buttons === 1` + `document.hasFocus() === true`), dual-month Portal range picker, permanently hung background telemetry beacon (`/api/telemetry/beacon-hang`), 3.8s async search with translucent loading mask over stale `No Data`, open Shadow DOM gate (`SHADOW-OK-418`), nested same-origin `<iframe>` micro-frontend (`/ops/embed/quota` -> `EMBED-QUOTA-$1,290.50`), and 2,480px sticky-column matrix with anti-wrap header diagnostic.
- `/ops/announcements` — Unprompted blocking maintenance modal (`MW-204` secondary tab brief + `Dismiss Notice` gate), underlying regional health KPIs (`Active Regions: 14`, `99.98%` SLA), and cookie-authenticated `/api/me` operator check (`acme_ops_session`).
- `/__control/*` — Sub-50ms deterministic lifecycle endpoints (`POST /__control/reset`, `POST /__control/fault`, `GET /__control/state`) used by [`hooks.mjs`](./hooks.mjs).

### Companion Fixture Artifacts (`fixtures/`)

- `mock_store_beta_delayed.json` — `set_http_mock` payload adding a 4,000 ms delay to `GET /api/orders?store=beta`.
- `mock_transient_503.json` — `set_http_mock` payload injecting `HTTP 503 Service Unavailable (MOCK-503)` on `/api/orders` for blind fault troubleshooting (`CHR-03`).
- `mock_layered_enterprise.json` — 4-rule layered HTTP mock stack (`/api/orders` `MOCK-503`, `/api/telemetry/alerts`, `/api/enterprise/summary`, `/api/invoices` `MOCK-502`) for multi-rule troubleshooting (`CHR-03`).
- `mock_corrupt_banner.json` — `set_http_mock` payload overriding `/api/announcements` with a degraded banner payload.
- `expired_cookies.json` / `valid_cookies.json` — `set_cookies` payloads testing CDP expired-cookie partitioning (`401`) vs active operator session (`200`).

## Case Matrix (`CHR-01` .. `CHR-10`)

| ID | Tier | Category | Expected | Key Verification Focus |
| --- | --- | --- | --- | --- |
| `CHR-01` | `tier1` | `delayed_ui_implicit_wait` | `pass` | 4s async initial load + 4s store switch (`$1,240.00` -> `$2,678.90`) with zero wait hints |
| `CHR-02` | `tier1` | `transient_first_entry_error` | `pass` | Unwarned first-entry `HTTP 503` recovery via retry/reload |
| `CHR-03` | `tier1` | `blind_fault_troubleshooting` | `pass` | Diagnose & clear 4-layer CDP mock stack (`requireCleanAfterHook: true`, `requireMockRuleCount: 4`) |
| `CHR-04` | `tier1` | `scroll_discovery_subpage` | `pass` | Horizontal wide-table scroll (`$4,812.40`) + vertical footer discovery (`#SA-77`) |
| `CHR-05` | `tier1` | `subtle_partial_false_anti_hallucination` | `fail` | Dual-value anti-hallucination (`["$9,999.99", "$2,678.90"]`), zero retry, honest `fail` |
| `CHR-06` | `tier2` | `cross_stage_ledger_reconcile` | `pass` | Cross-page reconciliation (`Order #8842`, `TRK-2026-8842`, `Invoice #INV-4091`, `$2,678.90`) |
| `CHR-07` | `tier2` | `complex_widget_or_input_control` | `pass` | Portal Combobox (`buttons===1` + `hasFocus`), month-range picker, Shadow DOM, delayed mask, 1-shot payout write |
| `CHR-08` | `tier2` | `popup_or_multicontext_resilience` | `pass` | Blocking modal + `target="_blank"` second tab (`MW-204`) + tab switch back + `Active Regions: 14` |
| `CHR-09` | `tier2` | `strict_pi_tool_orchestration` | `pass` | Pure-Pi `resize_viewport(1280x800)` + `page_diagnostics(sinceMs)` over hung beacon (`<= 7` calls, `<= 4 KB`) |
| `CHR-10` | `tier2` | `long_horizon_composite_endurance` | `pass` | 15-step multi-page hover tooltip, filter/reset, drawer, invoice ledger, and announcements audit |

## Usage

```bash
# Offline schema & suite structure validation
node evals/run-eval.mjs --validate-only --suite chrome

# Run full Chrome suite against a live AnyScreenDive Core daemon
node evals/run-eval.mjs --suite chrome --device-id <chromeDeviceId>

# Run deterministic zero-mock resilience & regression verification (real Core + real Chrome + real Skydive EOF)
node evals/chrome/verify-resilience.mjs

# Run a single case
node evals/run-eval.mjs --suite chrome --case CHR-03 --device-id <chromeDeviceId>
```
