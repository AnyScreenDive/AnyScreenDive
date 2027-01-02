import {
  OspPluginError,
  toJsonSchema,
  type ToolDiagnosticRole,
  type ToolWebFixtureRole,
} from "@anyscreendive/protocol";
import { z } from "zod";
import { normalizeBrowserUrl } from "./browser-discovery.ts";
import type { ChromeCdpSession } from "./cdp-session.ts";
import { DEFAULT_PAGE_TEXT_MAX_CHARS, MAX_PAGE_TEXT_CHARS } from "./dom-helpers.ts";
import {
  capString,
  CookieInputSchema,
  HeaderRuleSchema,
  HttpMockRuleSchema,
  type HeaderRule,
} from "./web-network.ts";

export const CHROME_CDP_TOOLKIT_ID = "chrome-cdp";

export const CHROME_CDP_PROMPT_INSTRUCTIONS =
  "Desktop Web browser rules: interact with normalized coordinates (0..1); hover tooltips/menus via pointer hover; " +
  "when a page looks blank or slow, call page_diagnostics before reloading; " +
  "when targeting small, dense, or ambiguous DOM controls, call locate_elements(text=...) or locate_elements(x, y, coordSpace='normalized'|'frame'|'css') — " +
  "it returns CSS pixel (cx, cy), normalized (nx, ny) for pointer clicks, and frame pixel (fx, fy); " +
  "configure set_cookies, seed_storage, set_headers, and set_http_mock before calling navigate.";

export const CHROME_CDP_SPLITTER_HINTS = [
  "Prefer the navigate setup tool when a URL is explicitly specified.",
  "Use locate_elements when targeting small or densely packed DOM controls.",
  "Use http_count or page_diagnostics for HTTP/network/console verification.",
  "Use set_http_mock, set_cookies, seed_storage, or set_headers before navigate when test prerequisites specify them.",
] as const;

const EmptyArgs = z.object({});

const NavigateUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (val) => {
      try {
        const normalized = normalizeBrowserUrl(val);
        return normalized === "about:blank" || /^https?:\/\//i.test(normalized);
      } catch {
        return false;
      }
    },
    { message: "Only http://, https://, and about:blank URLs are allowed" },
  );

const NavigateArgs = z.object({
  url: NavigateUrlSchema.optional(),
  reload: z.boolean().default(false),
});

const SwitchTabArgs = z.object({
  targetId: z.string().trim().min(1),
});
const NewTabArgs = NavigateArgs.pick({ url: true }).partial();
const ResizeViewportArgs = z.object({
  width: z.number().int().min(320).max(3840),
  height: z.number().int().min(240).max(2160),
});

function compactSummary(prefix: string, entries: readonly string[]): string {
  const text = [prefix, ...entries].join(" | ");
  return text.length <= 400 ? text : `${text.slice(0, 399).trimEnd()}…`;
}

const excerpt = (value: string, max: number) => value.replace(/\s+/g, " ").trim().slice(0, max);

const HttpCountArgs = z.object({
  urlPattern: z.string().optional(),
  url_pattern: z.string().optional(),
  method: z.string().optional(),
  status: z.number().int().optional(),
  mocked: z.boolean().optional(),
  query: z.record(z.string(), z.string()).optional(),
  minCount: z.number().int().min(0).optional(),
  min_count: z.number().int().min(0).optional(),
});

const LocateArgs = z.object({
  text: z.string().optional().describe("Visible text, label, or attribute value to match (not a CSS selector)."),
  query: z.string().optional().describe("Alias for text: matches visible text, labels, aria-label/title/placeholder, or input value (not a CSS selector)."),
  tag: z.string().trim().min(1).optional().describe("Optional HTML tag filter, e.g. 'select', 'input', or 'button'."),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  radius: z.number().finite().positive().default(200),
  limit: z.number().int().min(1).max(32).default(16),
  coordSpace: z.enum(["css", "frame", "normalized"]).optional(),
});

const SetMockArgs = z.object({
  rules: z.array(HttpMockRuleSchema),
  replace: z.boolean().default(true),
});

const GetPageTextArgs = z.object({
  selector: z.string().trim().min(1).optional(),
  offset: z.number().int().min(0).default(0),
  maxChars: z.number().int().min(1).max(MAX_PAGE_TEXT_CHARS).default(DEFAULT_PAGE_TEXT_MAX_CHARS),
  includeControls: z.boolean().optional().describe("Include compact bounded form-control facts (defaults to true only when offset is 0; pass true to include on later pages or false to omit)."),
});

const SetCookiesArgs = z.object({
  cookies: z.array(CookieInputSchema),
  clear: z.boolean().default(false),
});

const SetHeadersArgs = z.object({
  headers: z.record(z.string(), z.string()).default({}),
  rules: z.array(HeaderRuleSchema).default([]),
});

const SetFileInputArgs = z.object({
  selector: z.string().min(1).max(400),
  files: z.array(z.string().min(1).max(512)).min(1).max(10),
});

const StorageSeedEntryArgs = z.object({
  name: z.string().trim().min(1),
  value: z.string().default(""),
});

const StorageSeedOriginArgs = z.object({
  origin: z.string().trim().min(1),
  localStorage: z.array(StorageSeedEntryArgs).default([]),
});

const SeedStorageArgs = z.object({
  origins: z.array(StorageSeedOriginArgs).default([]),
  clearOrigins: z.array(z.string().trim().min(1)).default([]),
});

export interface ChromeToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly readOnly: boolean;
  readonly idempotent: boolean;
  readonly writeAction: boolean;
  readonly isSetupTool?: boolean;
  readonly metaArgBindings?: Record<string, string>;
  readonly acceptsScreenSize?: boolean;
  readonly diagnosticRole?: ToolDiagnosticRole;
  readonly webFixtureRole?: ToolWebFixtureRole;
}

export const CHROME_TOOL_SPECS: readonly ChromeToolDefinition[] = [
  {
    name: "navigate",
    description: "Navigate the active browser tab to a URL. When reload=true, always reloads the current page via Page.reload (url is optional and ignored for navigation).",
    params: toJsonSchema(NavigateArgs),
    timeoutMs: 30_000,
    readOnly: false,
    idempotent: true,
    writeAction: false,
    isSetupTool: true,
    metaArgBindings: { url: "target_url" },
  },
  {
    name: "list_tabs",
    description: "List open debuggable browser tabs and identify the active targetId.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "switch_tab",
    description: "Activate and switch screencast/CDP focus to a tab by targetId (increments generation).",
    params: toJsonSchema(SwitchTabArgs),
    timeoutMs: 15_000,
    readOnly: false,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "http_count",
    description: "Count captured HTTP responses matching urlPattern, method, status, mocked flag, or query parameter subset.",
    params: toJsonSchema(HttpCountArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
  },
  ...([
    ["new_tab", "Open and activate a new browser tab with an optional URL.", NewTabArgs, false, 30_000],
    ["close_tab", "Close a tab by targetId and activate a surviving tab.", SwitchTabArgs, true, 15_000],
    ["back", "Navigate to the previous browser history entry.", EmptyArgs, false, 15_000],
    ["forward", "Navigate to the next browser history entry.", EmptyArgs, false, 15_000],
    ["resize_viewport", "Resize the active browser viewport.", ResizeViewportArgs, true, 15_000],
    ["reconnect", "Reattach CDP to the active browser tab.", EmptyArgs, false, 15_000],
  ] as const).map(([name, description, schema, idempotent, timeoutMs]) => ({
    name, description, params: toJsonSchema(schema), timeoutMs, readOnly: false, idempotent, writeAction: false,
  })),
  {
    name: "locate_elements",
    description: "Locate visible DOM elements by visible text/label/attribute value (text/query; not CSS selectors), optional HTML tag filter (tag, e.g. 'select', 'input', 'button'), or near viewport coordinates (x, y); accepts normalized [0,1], frame pixels, or CSS pixels via coordSpace. Returns CSS pixels (cx, cy), normalized viewport coordinates (nx, ny in 0..1) for pointer events, frame pixels (fx, fy), and standard HTML/ARIA checked, selected, selectedText, value, and bounded select options/optionsTruncated (password/hidden values excluded).",
    params: toJsonSchema(LocateArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
    acceptsScreenSize: true,
    diagnosticRole: "dom_locate",
  },
  {
    name: "get_page_text",
    description: "Return a bounded read-only text snapshot slice of the current page body or a CSS selector subtree (offset/maxChars pagination, max 16000 chars), plus compact bounded standard form-control state facts (value/checked/selected/selectedText, bounded select options, password/hidden values excluded) on offset 0 by default (override via includeControls); labeled/non-toggle controls are prioritized ahead of repetitive unlabeled toggles and stay within an independent controls share of maxChars.",
    params: toJsonSchema(GetPageTextArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "page_diagnostics",
    description: "Return DOM readiness, inflight network requests, HTTP errors, console errors/warnings, recent auto-handled JS dialogs, recent downloads summary, and mock hit summary.",
    params: toJsonSchema(z.object({ sinceMs: z.number().finite().nonnegative().optional() })),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "eval_console_errors",
    description: "Return recent browser console errors, warnings, asserts, and uncaught exceptions separated by level.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "set_http_mock",
    description: "Install Fetch.enable HTTP mock rules for matching requests.",
    params: toJsonSchema(SetMockArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
    writeAction: true,
    webFixtureRole: "http_mock",
  },
  {
    name: "clear_http_mock",
    description: "Clear all active Fetch.enable HTTP mock rules.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
    writeAction: true,
  },
  {
    name: "clear_network_log",
    description: "Clear captured HTTP responses, console errors/warnings, failed requests, and inflight tracking.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
    writeAction: false,
  },
  {
    name: "set_cookies",
    description: "Inject cookies into the browser session via CDP with expired/invalid filtering (clear=true replaces existing cookies first).",
    params: toJsonSchema(SetCookiesArgs),
    timeoutMs: 15_000,
    readOnly: false,
    idempotent: true,
    writeAction: true,
    webFixtureRole: "cookies",
  },
  {
    name: "seed_storage",
    description: "Clear origin web storage and seed localStorage entries for future navigations via CDP.",
    params: toJsonSchema(SeedStorageArgs),
    timeoutMs: 20_000,
    readOnly: false,
    idempotent: true,
    writeAction: true,
    webFixtureRole: "storage",
  },
  {
    name: "set_headers",
    description: "Apply global and/or URL-pattern-scoped extra HTTP request headers via Fetch.enable.",
    params: toJsonSchema(SetHeadersArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
    writeAction: true,
    webFixtureRole: "headers",
  },
  {
    name: "set_file_input",
    description: "Set files on an <input type=\"file\"> element (top document or same-origin iframe) using files strictly confined inside the plugin uploads sandbox directory.",
    params: toJsonSchema(SetFileInputArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: false,
    writeAction: true,
  },
];

export interface ChromeToolExecutionResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly data?: Record<string, unknown>;
  readonly error: string | null;
  readonly fatal?: boolean;
}

export function getChromeToolkitManifest() {
  return {
    toolkitId: CHROME_CDP_TOOLKIT_ID,
    promptInstructions: CHROME_CDP_PROMPT_INSTRUCTIONS,
    splitterHints: [...CHROME_CDP_SPLITTER_HINTS],
    tools: [...CHROME_TOOL_SPECS],
  };
}

const STATEFUL_TOOLS = new Set([
  "navigate",
  "switch_tab",
  "new_tab", "close_tab", "back", "history_back", "forward", "history_forward", "resize_viewport", "reconnect",
  "set_http_mock",
  "clear_http_mock",
  "clear_network_log",
  "set_cookies",
  "seed_storage",
  "set_headers",
  "set_file_input",
]);

export async function executeChromeTool(
  session: ChromeCdpSession,
  toolName: string,
  rawArgs: Record<string, unknown>,
  signal?: AbortSignal,
  expectedGeneration?: number,
  screenSize?: { readonly width: number; readonly height: number },
): Promise<ChromeToolExecutionResult> {
  if (signal?.aborted) {
    return { ok: false, summary: `${toolName} aborted`, error: "TOOL_ABORTED", fatal: false };
  }
  if (
    expectedGeneration !== undefined &&
    expectedGeneration >= 1 &&
    STATEFUL_TOOLS.has(toolName) &&
    expectedGeneration !== session.currentGeneration
  ) {
    throw new OspPluginError({
      status: 409,
      errorCode: "STALE_TARGET_GENERATION",
      message: `Expected generation ${expectedGeneration}, active is ${session.currentGeneration}`,
      generation: session.currentGeneration,
    });
  }
  try {
    switch (toolName) {
      case "navigate": {
        const args = { ...rawArgs };
        if (typeof args.url === "string" && args.url.trim() === "") delete args.url;
        const parsed = NavigateArgs.safeParse(args);
        if (!parsed.success || (!parsed.data.url && !parsed.data.reload)) {
          return { ok: false, summary: "navigate requires url or reload=true", error: "INVALID_ARGS", fatal: false };
        }
        const reload = parsed.data.reload;
        const requestedUrl = reload ? session.url : (parsed.data.url ?? session.url);
        const res = await session.navigate(parsed.data.url ?? "", reload, signal);
        if (!res.committed) {
          return {
            ok: false,
            summary: res.error ?? `Navigation to ${res.pendingUrl ?? requestedUrl} did not commit`,
            data: { url: res.url, pendingUrl: res.pendingUrl, committed: false, generation: session.currentGeneration },
            error: res.error ?? "NAVIGATION_TIMEOUT",
            fatal: false,
          };
        }
        return {
          ok: true,
          summary: reload ? `Reloaded ${res.url}` : `Navigated to ${res.url}`,
          data: { url: res.url, committed: true, generation: session.currentGeneration },
          error: null,
          fatal: false,
        };
      }
      case "list_tabs": {
        const tabs = (await session.listTabs()).toSorted((a, b) => Number(b.active) - Number(a.active));
        return {
          ok: true,
          summary: compactSummary(`${tabs.length} open tab(s)`, tabs.map((tab) =>
            `${tab.active ? "[active] " : ""}${tab.targetId} ${excerpt(tab.title, 40)} ${excerpt(tab.url, 65)}`)),
          data: { tabs, committedUrl: session.url, activeTargetId: session.activeTargetId, generation: session.currentGeneration },
          error: null,
          fatal: false,
        };
      }
      case "switch_tab": {
        const parsed = SwitchTabArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "switch_tab requires targetId", error: "INVALID_ARGS", fatal: false };
        const res = await session.switchTab(parsed.data.targetId);
        return {
          ok: true,
          summary: `Switched to tab ${res.targetId} (generation ${res.generation})`,
          data: res,
          error: null,
          fatal: false,
        };
      }
      case "http_count": {
        const parsed = HttpCountArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid http_count args", error: "INVALID_ARGS", fatal: false };
        const urlPattern = parsed.data.urlPattern ?? parsed.data.url_pattern ?? "";
        const method = (parsed.data.method ?? "").toUpperCase();
        const minCount = parsed.data.minCount ?? parsed.data.min_count ?? 0;
        const matched = session.network.networkLog.query({
          urlPattern,
          method,
          status: parsed.data.status,
          mocked: parsed.data.mocked,
          query: parsed.data.query,
        });
        const ok = matched.length >= minCount;
        const records: typeof matched = [];
        let approxBytes = 256 + urlPattern.length + method.length + JSON.stringify(parsed.data.query ?? {}).length;
        for (let i = matched.length - 1; i >= 0 && records.length < 20; i -= 1) {
          const rec = { ...matched[i]!, url: capString(matched[i]!.url, 200) };
          const size = JSON.stringify(rec).length + 1;
          if (records.length > 0 && approxBytes + size > 3_800) break;
          records.push(rec);
          approxBytes += size;
        }
        records.reverse();
        return {
          ok,
          summary: `${matched.length} matching HTTP response(s)${ok ? "" : `, expected at least ${minCount}`}`,
          data: { count: matched.length, minCount, urlPattern, method, ...(parsed.data.query ? { query: parsed.data.query } : {}), records },
          error: ok ? null : "HTTP_COUNT_BELOW_MINIMUM",
          fatal: false,
        };
      }
      case "new_tab": {
        const parsed = NewTabArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid new_tab URL", error: "INVALID_ARGS", fatal: false };
        const data = await session.newTab(parsed.data.url, signal);
        return { ok: data.committed, summary: `Opened tab ${data.targetId} (${data.currentUrl})`, data, error: data.committed ? null : "NAVIGATION_TIMEOUT", fatal: false };
      }
      case "close_tab": {
        const parsed = SwitchTabArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "close_tab requires targetId", error: "INVALID_ARGS", fatal: false };
        return { ok: true, summary: `Closed tab ${parsed.data.targetId}`, data: await session.closeTab(parsed.data.targetId), error: null, fatal: false };
      }
      case "back":
      case "history_back":
      case "forward":
      case "history_forward": {
        const offset = toolName === "back" || toolName === "history_back" ? -1 : 1;
        const data = await session.traverseHistory(offset, signal);
        return { ok: data.committed, summary: data.committed ? `Navigated to ${data.currentUrl}` : "History navigation did not commit", data, error: data.committed ? null : "HISTORY_NAVIGATION_FAILED", fatal: false };
      }
      case "resize_viewport": {
        const parsed = ResizeViewportArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid viewport dimensions", error: "INVALID_ARGS", fatal: false };
        await session.resize(parsed.data.width, parsed.data.height);
        const data = { width: session.width, height: session.height, generation: session.currentGeneration };
        return { ok: true, summary: `Resized viewport to ${data.width}x${data.height}`, data, error: null, fatal: false };
      }
      case "reconnect": {
        const data = await session.reconnect();
        return { ok: true, summary: `Reattached to tab ${data.activeTargetId}`, data, error: null, fatal: false };
      }
      case "locate_elements": {
        const parsed = LocateArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid locate_elements args", error: "INVALID_ARGS", fatal: false };
        const text = (parsed.data.text ?? parsed.data.query ?? "").trim();
        const tag = (parsed.data.tag ?? "").trim();
        const hasXY = parsed.data.x !== undefined && parsed.data.y !== undefined;
        if (!text && !tag && !hasXY) {
          return { ok: false, summary: "locate_elements requires text, tag, or x/y", error: "MISSING_QUERY", fatal: false };
        }
        const elements = await session.locateElements({
          text,
          tag,
          x: parsed.data.x,
          y: parsed.data.y,
          radius: parsed.data.radius,
          limit: parsed.data.limit,
          coordSpace: parsed.data.coordSpace,
          screenSize,
        });
        return {
          ok: true,
          summary: compactSummary(`Found ${elements.length} visible element(s)`, elements.map((el) => {
            const state = [
              typeof el.value === "string" && el.value.trim() ? `value="${excerpt(el.value, 40)}"` : "",
              typeof el.selectedText === "string" && el.selectedText.trim() ? `selected="${excerpt(el.selectedText, 40)}"` : "",
            ].filter(Boolean).join(" ");
            return `${el.tag} "${excerpt(el.text ?? "", 60)}" @(${Math.round(el.fx)},${Math.round(el.fy)})${state ? ` ${state}` : ""}`;
          })),
          data: { count: elements.length, elements },
          error: null,
          fatal: false,
        };
      }
      case "page_diagnostics": {
        const sinceMs = typeof rawArgs.sinceMs === "number" && Number.isFinite(rawArgs.sinceMs) ? rawArgs.sinceMs : undefined;
        const diag = await session.diagnosePageHealth(sinceMs);
        return {
          ok: true,
          summary: `Page status: ${String(diag.status)} (${String(diag.url)})`,
          data: diag,
          error: null,
          fatal: false,
        };
      }
      case "get_page_text": {
        const parsed = GetPageTextArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid get_page_text args", error: "INVALID_ARGS", fatal: false };
        const includeControls = parsed.data.includeControls ?? parsed.data.offset === 0;
        const res = await session.getPageText({
          selector: parsed.data.selector,
          offset: parsed.data.offset,
          maxChars: parsed.data.maxChars,
          includeControls,
        });
        if ("error" in res) {
          return {
            ok: false,
            summary: res.error === "INVALID_SELECTOR" ? `Invalid CSS selector: ${res.selector}` : `Selector not found: ${res.selector}`,
            data: { ...res },
            error: res.error,
            fatal: false,
          };
        }
        return {
          ok: true,
          summary: `${res.text.length} char(s) (offset ${res.offset}/${res.totalChars}${res.truncated ? `, nextOffset ${res.nextOffset}` : ""})${res.controls?.length ? `, ${res.controls.length} control(s)` : ""}`,
          data: { ...res },
          error: null,
          fatal: false,
        };
      }
      case "eval_console_errors": {
        const errors = session.network.consoleErrors.slice(-20);
        const warnings = session.network.consoleWarnings.slice(-20);
        return {
          ok: true,
          summary: `${errors.length} console error(s), ${warnings.length} console warning(s)`,
          data: { count: errors.length, errors, warningsCount: warnings.length, warnings },
          error: null,
          fatal: false,
        };
      }
      case "set_http_mock": {
        const parsed = SetMockArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid set_http_mock args", error: "INVALID_ARGS", fatal: false };
        const summary = await session.setHttpMocks(parsed.data.rules, parsed.data.replace);
        return {
          ok: true,
          summary: `Configured ${summary.totalRules} HTTP mock rule(s)`,
          data: summary,
          error: null,
          fatal: false,
        };
      }
      case "clear_http_mock": {
        await session.clearHttpMocks();
        return { ok: true, summary: "Cleared all HTTP mock rules", data: { totalRules: 0 }, error: null, fatal: false };
      }
      case "clear_network_log": {
        session.clearNetworkLog();
        return { ok: true, summary: "Cleared network log, console errors/warnings, and failed requests", data: { cleared: true }, error: null, fatal: false };
      }
      case "set_cookies": {
        const parsed = SetCookiesArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid set_cookies args", error: "INVALID_ARGS", fatal: false };
        const res = await session.setCookies(parsed.data.cookies, parsed.data.clear);
        return {
          ok: true,
          summary: `${parsed.data.clear ? "Cleared browser cookies and applied" : "Applied"} ${res.applied} cookie(s)`,
          data: { ...res, cleared: parsed.data.clear },
          error: null,
          fatal: false,
        };
      }
      case "seed_storage": {
        const parsed = SeedStorageArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid seed_storage args", error: "INVALID_ARGS", fatal: false };
        const res = await session.seedStorage(parsed.data.origins, parsed.data.clearOrigins);
        return {
          ok: true,
          summary: `Cleared storage for ${res.clearOrigins.length} origin(s), seeded ${res.entriesCount} key(s) across ${res.origins.length} origin(s)`,
          data: { ...res },
          error: null,
          fatal: false,
        };
      }
      case "set_headers": {
        const parsed = SetHeadersArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid set_headers args", error: "INVALID_ARGS", fatal: false };
        const rules: HeaderRule[] = parsed.data.rules.map((r) => ({
          matchPatterns: Array.isArray(r.match) ? r.match : [r.match],
          headers: r.headers,
        }));
        const res = await session.setHeaders(parsed.data.headers, rules);
        return {
          ok: true,
          summary: `Configured headers (${res.fetchPatterns} fetch pattern(s))`,
          data: res,
          error: null,
          fatal: false,
        };
      }
      case "set_file_input": {
        const parsed = SetFileInputArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid set_file_input args", error: "INVALID_ARGS", fatal: false };
        const res = await session.setFileInput(parsed.data.selector, parsed.data.files);
        return {
          ok: true,
          summary: compactSummary(`Set ${res.count} file(s)`, res.files),
          data: { ...res },
          error: null,
          fatal: false,
        };
      }
      default:
        return { ok: false, summary: `Unknown tool: ${toolName}`, error: "UNKNOWN_TOOL", fatal: false };
    }
  } catch (err) {
    if (err instanceof OspPluginError) throw err;
    return {
      ok: false,
      summary: `${toolName} failed: ${err instanceof Error ? err.message : String(err)}`,
      error: "TOOL_ERROR",
      fatal: false,
    };
  }
}
