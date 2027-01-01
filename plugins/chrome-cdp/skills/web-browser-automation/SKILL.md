---
name: web-browser-automation
description: Automate managed Chrome/Chromium/Edge instances through the AnyScreenDive chrome-cdp OSP v1 plugin using normalized viewport input, multi-tab generation tracking, HTTP mocking, cookie/header injection, DOM element location, and page diagnostics.
---

# Web Browser Automation (`chrome-cdp`)

Operate a managed browser instance exposed via Open Screen Protocol (OSP v1). Each instance runs with its own isolated profile under the plugin's private data directory and streams live JPEG frames over `/ws/stream/chrome-cdp/<deviceId>`.

## Core Rules

1. **Default to `run_skydive_case` for multi-step UI work**: Call `run_skydive_case` **once** for any multi-step UI interaction, form operation, scrolling discovery, verification, or assertion (pass `hasWriteAction: true` on write actions, and never blindly retry). Even after running a single deterministic setup, diagnostic, or cleanup tool (`clear_http_mock`, `set_cookies`, `navigate`, etc.), delegate any subsequent multi-step UI interaction or visual verification to `run_skydive_case` rather than looping with `device_control`. Use direct `device_control`/`osp_*`/`chrome-cdp` tools only when the user explicitly forbids `run_skydive_case` or for single-step deterministic diagnostics, setup (`set_cookies`, `set_headers`, `set_http_mock`, `clear_network_log`), cleanup, or screenshots.
   - Do **not** use `bash` to inspect `runDirectoryPath`, `digest.txt`, `summary.json`, or screenshots on disk (if an extra frame is needed on a failed/inconclusive stage, use the `read` tool directly).
   - For read-only verification tasks, do **not** inject `"Do not modify anything"` into `run_skydive_case` prompts when transient error screens, retry buttons, or blocking popups may need to be clicked or dismissed.
2. **Use normalized viewport interactions**: Click, hover, drag, and scroll with normalized coordinates `x, y in [0, 1]`. Positive `deltaY` scrolls downward.
3. **Respect `generation`**: Multi-tab switches, new tabs, and foreground popups increment `generation` and emit `{"type":"generation","generation":N,"currentUrl":"..."}`. Pass `expectedGeneration` on input calls to prevent stale clicks from landing on the wrong tab (`409 STALE_TARGET_GENERATION`).
4. **Diagnose before retrying**: When a page looks blank or slow, call `page_diagnostics` before reloading. It separates active slow network requests from real JavaScript errors and HTTP 4xx/5xx failures.
5. **Target tiny controls accurately**: Use `locate_elements` (by visible text/label/attribute via `text`/`query`, optional HTML `tag` filter such as `tag: "select"`, or pixel `x`/`y` + `radius`) to retrieve exact DOM bounding centers and objective control state (`checked`/`selected`/`selectedText`/`value` for the element or its associated input, including `label[for]` targets; password/hidden values are omitted). Use `get_page_text` for bounded visible text plus a compact, bounded `controls` summary of standard HTML/ARIA form-control state (including `<select>` `selectedText` and up to 25 bounded `options` with `optionsTruncated` when clipped) on `offset: 0` by default; set `includeControls` to `false` to omit controls or `true` to include them on later pages. `text` + `controls` always stay within the requested `maxChars` budget.

## Available Tools (`toolkitId: "chrome-cdp"`)

| Tool | Purpose | Safety |
| --- | --- | --- |
| `navigate` | Navigate the active tab to a URL (`reload: true` always reloads the current page via `Page.reload`, ignoring stale/empty `url`). Setup tool bound to `target_url`. | Navigation (non-write), Idempotent |
| `list_tabs` | List open debuggable browser tabs and which `targetId` is active. | Read-only, Idempotent |
| `switch_tab` | Activate and rebind the screencast/CDP session to a tab by `targetId` (increments `generation`). | Write, Idempotent |
| `back` / `forward` | Traverse browser history via CDP `Page.getNavigationHistory` + `Page.navigateToHistoryEntry` (platform-independent). `system_key` `back` / `forward` map to the same primitive. | Navigation (non-write), Idempotent |
| `http_count` | Count captured HTTP responses in the 2,000-entry ring buffer matching `urlPattern`, `method`, `status`, or `minCount`. | Read-only, Idempotent |
| `locate_elements` | Find visible DOM elements by `text`/`query` (visible text/label/attribute, not CSS selector), optional `tag` filter, or near `(x, y)` within `radius` pixels; include standard HTML/ARIA `checked`/`selected`/`selectedText`/`value` state (password/hidden values excluded). | Read-only, Idempotent |
| `get_page_text` | Read bounded raw visible text of the page body or a CSS selector subtree via `selector`, `offset`, and `maxChars` (max 16000), plus compact bounded form-control state (`controls`, select `options`/`selectedText`; `includeControls` defaults to true only on `offset: 0`) within the `maxChars` budget. | Read-only, Idempotent |
| `page_diagnostics` | Inspect `readyState`, active URL, body text length, inflight/HTTP errors, console errors/warnings, and failed requests. | Read-only, Idempotent |
| `eval_console_errors` | Return recent console errors, warnings, asserts, and uncaught exceptions. | Read-only, Idempotent |
| `set_http_mock` | Install `Fetch.enable` HTTP mock rules (`match.url/method/query/body`, `response.status/json/text/sequence/headers/delayMs/abort`). | Write, Idempotent |
| `clear_http_mock` | Clear all active HTTP mock rules. | Write, Idempotent |
| `clear_network_log` | Clear captured HTTP responses, console errors/warnings, failed requests, and inflight tracking (also auto-cleared on `about:blank`). | Write, Idempotent |
| `set_cookies` | Inject cookies into the browser via CDP with expired/invalid partitioning and per-cookie fallback. | Write, Idempotent |
| `seed_storage` | Clear origin web storage and seed `localStorage` entries before future document loads via CDP. | Write, Idempotent |
| `set_headers` | Apply global or URL-pattern-scoped extra HTTP request headers via `Fetch.enable`. | Write, Idempotent |

## Workflow Tips

- Configure `set_cookies`, `seed_storage`, `set_headers`, and `set_http_mock` before calling `navigate` so the initial document request observes them.
- Verify mock expectations with `http_count` (`mocked: true` or `urlPattern` + `minCount`).
- Prefer `list_tabs` + `switch_tab` over opening duplicate browser instances.
