---
name: web-browser-automation
description: Automate managed Chrome/Chromium/Edge instances through the AnyScreenDive chrome-cdp OSP v1 plugin using normalized viewport input, multi-tab generation tracking, HTTP mocking, cookie/header injection, DOM element location, and page diagnostics.
---

# Web Browser Automation (`chrome-cdp`)

Operate a managed browser instance exposed via Open Screen Protocol (OSP v1). Each instance runs with its own isolated profile under the plugin's private data directory and streams live JPEG frames over `/ws/stream/chrome-cdp/<deviceId>`.

## Core Rules

1. **Normalized viewport interactions**: Click, hover, drag, and scroll with normalized coordinates `x, y in [0, 1]`. Positive `deltaY` scrolls downward.
2. **Respect `generation`**: Multi-tab switches, new tabs, and foreground popups increment `generation` and emit `{"type":"generation","generation":N,"currentUrl":"..."}`. Pass `expectedGeneration` on input calls to avoid stale clicks (`409 STALE_TARGET_GENERATION`).
3. **Diagnose before retrying**: When a page looks blank or slow, call `page_diagnostics` before reloading. It reports active slow requests, JS errors, HTTP 4xx/5xx failures, and recent auto-handled JS dialogs (`dialogs`).
4. **Target tiny controls accurately**: Call `locate_elements` (by visible text/label/attribute via `text`/`query`, optional HTML `tag` filter, or coordinates `x`/`y` + `coordSpace`) to get CSS `(cx, cy)`, normalized `(nx, ny)` in `0..1`, frame `(fx, fy)`, objective state (`checked`/`selected`/`selectedText`/`value`), and bounded `<select>` `options`/`optionsTruncated`. Call `get_page_text` for bounded visible text plus prioritized, bounded form-control facts (`includeControls` defaults to `true` only on `offset: 0`).

## Available Tools (`toolkitId: "chrome-cdp"`)

| Tool | Purpose | Safety |
| --- | --- | --- |
| `navigate` | Navigate active tab (`reload: true` reloads via `Page.reload`, ignoring stale/empty `url`). Setup tool bound to `target_url`. | Navigation (non-write), Idempotent |
| `list_tabs` | List open debuggable browser tabs and active `targetId`. | Read-only, Idempotent |
| `switch_tab` | Activate and rebind CDP/screencast focus to `targetId` (increments `generation`). | Navigation (non-write), Idempotent |
| `new_tab` | Open and activate a new tab with an optional URL. | Navigation (non-write) |
| `close_tab` | Close `targetId` and activate a surviving tab. | Navigation (non-write), Idempotent |
| `back` / `forward` | Traverse browser history via CDP navigation history. Use `forward` tool for forward navigation (`system_key` has `back`, not `forward`). | Navigation (non-write) |
| `resize_viewport` | Resize the active browser viewport. | Navigation (non-write), Idempotent |
| `reconnect` | Reattach CDP to the active browser tab. | Navigation (non-write) |
| `http_count` | Count captured HTTP responses matching `urlPattern`, `method`, `status`, `mocked`, or `minCount`. | Read-only, Idempotent |
| `locate_elements` | Find visible DOM elements by `text`/`query`, optional `tag`, or `(x, y)` + `coordSpace`; returns `(cx, cy)`, `(nx, ny)`, `(fx, fy)`, state, and bounded `<select>` `options`. | Read-only, Idempotent |
| `get_page_text` | Read bounded visible text (`selector`, `offset`, `maxChars`, max 16000) plus prioritized form-control facts (labeled/non-toggle controls first; repetitive unlabeled toggles capped). | Read-only, Idempotent |
| `page_diagnostics` | Inspect `readyState`, URL, body length, inflight/HTTP errors, console errors/warnings, recent auto-handled JS `dialogs`, and mock hits. | Read-only, Idempotent |
| `eval_console_errors` | Return recent console errors, warnings, asserts, and uncaught exceptions. | Read-only, Idempotent |
| `set_http_mock` | Install `Fetch.enable` HTTP mock rules. | Write, Idempotent |
| `clear_http_mock` | Clear all active HTTP mock rules. | Write, Idempotent |
| `clear_network_log` | Clear captured HTTP responses, console errors/warnings, failed requests, dialogs, and inflight tracking. | Non-write (log reset), Idempotent |
| `set_cookies` | Inject cookies via CDP with expired/invalid filtering (`clear: true` clears first). | Write, Idempotent |
| `seed_storage` | Clear origin web storage and seed `localStorage` for future navigations. | Write, Idempotent |
| `set_headers` | Apply global or URL-pattern-scoped extra HTTP request headers via `Fetch.enable`. | Write, Idempotent |

## Workflow Tips

- Configure `set_cookies`, `seed_storage`, `set_headers`, and `set_http_mock` before `navigate` so the initial request observes them.
- Verify mock expectations with `http_count` (`mocked: true` or `urlPattern` + `minCount`).
- Prefer `list_tabs` + `switch_tab` over opening duplicate browser instances.
