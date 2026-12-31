import { OspPluginError, toJsonSchema } from "@anyscreendive/protocol";
import { z } from "zod";
import { normalizeBrowserUrl } from "./browser-discovery.ts";
import type { ChromeCdpSession } from "./cdp-session.ts";
import {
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
  "configure set_cookies, set_headers, and set_http_mock before calling navigate.";

export const CHROME_CDP_SPLITTER_HINTS = [
  "Prefer the navigate setup tool when a URL is explicitly specified.",
  "Use locate_elements when targeting small or densely packed DOM controls.",
  "Use http_count or page_diagnostics for HTTP/network/console verification.",
  "Use set_http_mock, set_cookies, or set_headers before navigate when test prerequisites specify them.",
] as const;

const EmptyArgs = z.object({});

const NavigateArgs = z.object({
  url: z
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
    ),
  reload: z.boolean().default(false),
});

const SwitchTabArgs = z.object({
  targetId: z.string().trim().min(1),
});

const HttpCountArgs = z.object({
  urlPattern: z.string().optional(),
  url_pattern: z.string().optional(),
  method: z.string().optional(),
  status: z.number().int().optional(),
  mocked: z.boolean().optional(),
  minCount: z.number().int().min(0).optional(),
  min_count: z.number().int().min(0).optional(),
});

const LocateArgs = z.object({
  text: z.string().optional(),
  query: z.string().optional(),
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

const SetCookiesArgs = z.object({
  cookies: z.array(CookieInputSchema),
});

const SetHeadersArgs = z.object({
  headers: z.record(z.string(), z.string()).default({}),
  rules: z.array(HeaderRuleSchema).default([]),
});

export interface ChromeToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly readOnly: boolean;
  readonly idempotent: boolean;
  readonly isSetupTool?: boolean;
  readonly metaArgBindings?: Record<string, string>;
}

export const CHROME_TOOL_SPECS: readonly ChromeToolDefinition[] = [
  {
    name: "navigate",
    description: "Navigate the active browser tab to a URL (reload=true forces reload).",
    params: toJsonSchema(NavigateArgs),
    timeoutMs: 30_000,
    readOnly: false,
    idempotent: true,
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
  },
  {
    name: "switch_tab",
    description: "Activate and switch screencast/CDP focus to a tab by targetId (increments generation).",
    params: toJsonSchema(SwitchTabArgs),
    timeoutMs: 15_000,
    readOnly: false,
    idempotent: true,
  },
  {
    name: "http_count",
    description: "Count captured HTTP responses matching urlPattern, method, status, or mocked flag.",
    params: toJsonSchema(HttpCountArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
  },
  {
    name: "locate_elements",
    description: "Locate visible DOM elements by visible text or near viewport coordinates (x, y); accepts normalized [0,1], frame pixels, or CSS pixels via coordSpace.",
    params: toJsonSchema(LocateArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
  },
  {
    name: "page_diagnostics",
    description: "Return DOM readiness, inflight network requests, HTTP errors, console errors, and mock hit summary.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
  },
  {
    name: "eval_console_errors",
    description: "Return recent browser console errors, warnings, asserts, and uncaught exceptions.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: true,
    idempotent: true,
  },
  {
    name: "set_http_mock",
    description: "Install Fetch.enable HTTP mock rules for matching requests.",
    params: toJsonSchema(SetMockArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
  },
  {
    name: "clear_http_mock",
    description: "Clear all active Fetch.enable HTTP mock rules.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
  },
  {
    name: "clear_network_log",
    description: "Clear captured HTTP responses, console errors, failed requests, and inflight tracking.",
    params: toJsonSchema(EmptyArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
  },
  {
    name: "set_cookies",
    description: "Inject cookies into the browser session via CDP with expired/invalid filtering.",
    params: toJsonSchema(SetCookiesArgs),
    timeoutMs: 15_000,
    readOnly: false,
    idempotent: true,
  },
  {
    name: "set_headers",
    description: "Apply global and/or URL-pattern-scoped extra HTTP request headers via Fetch.enable.",
    params: toJsonSchema(SetHeadersArgs),
    timeoutMs: 10_000,
    readOnly: false,
    idempotent: true,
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
  "set_http_mock",
  "clear_http_mock",
  "clear_network_log",
  "set_cookies",
  "set_headers",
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
        const parsed = NavigateArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "navigate requires url", error: "INVALID_ARGS", fatal: false };
        const res = await session.navigate(parsed.data.url, parsed.data.reload, signal);
        if (!res.committed) {
          return {
            ok: false,
            summary: res.error ?? `Navigation to ${res.pendingUrl ?? parsed.data.url} did not commit`,
            data: { url: res.url, pendingUrl: res.pendingUrl, committed: false, generation: session.currentGeneration },
            error: res.error ?? "NAVIGATION_TIMEOUT",
            fatal: false,
          };
        }
        return {
          ok: true,
          summary: `Navigated to ${res.url}`,
          data: { url: res.url, committed: true, generation: session.currentGeneration },
          error: null,
          fatal: false,
        };
      }
      case "list_tabs": {
        const tabs = await session.listTabs();
        return {
          ok: true,
          summary: `${tabs.length} open tab(s)`,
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
        });
        const ok = matched.length >= minCount;
        return {
          ok,
          summary: `${matched.length} matching HTTP response(s)${ok ? "" : `, expected at least ${minCount}`}`,
          data: { count: matched.length, minCount, urlPattern, method, records: matched.slice(-20) },
          error: ok ? null : "HTTP_COUNT_BELOW_MINIMUM",
          fatal: false,
        };
      }
      case "locate_elements": {
        const parsed = LocateArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid locate_elements args", error: "INVALID_ARGS", fatal: false };
        const text = (parsed.data.text ?? parsed.data.query ?? "").trim();
        const hasXY = parsed.data.x !== undefined && parsed.data.y !== undefined;
        if (!text && !hasXY) {
          return { ok: false, summary: "locate_elements requires text or x/y", error: "MISSING_QUERY", fatal: false };
        }
        const elements = await session.locateElements({
          text,
          x: parsed.data.x,
          y: parsed.data.y,
          radius: parsed.data.radius,
          limit: parsed.data.limit,
          coordSpace: parsed.data.coordSpace,
          screenSize,
        });
        return {
          ok: true,
          summary: `Found ${elements.length} visible element(s)`,
          data: { count: elements.length, elements },
          error: null,
          fatal: false,
        };
      }
      case "page_diagnostics": {
        const diag = await session.diagnosePageHealth();
        return {
          ok: true,
          summary: `Page status: ${String(diag.status)} (${String(diag.url)})`,
          data: diag,
          error: null,
          fatal: false,
        };
      }
      case "eval_console_errors": {
        const errors = session.network.consoleErrors.slice(-20);
        return {
          ok: true,
          summary: `${errors.length} console error(s)`,
          data: { count: errors.length, errors },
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
        return { ok: true, summary: "Cleared network log, console errors, and failed requests", data: { cleared: true }, error: null, fatal: false };
      }
      case "set_cookies": {
        const parsed = SetCookiesArgs.safeParse(rawArgs);
        if (!parsed.success) return { ok: false, summary: "Invalid set_cookies args", error: "INVALID_ARGS", fatal: false };
        const res = await session.setCookies(parsed.data.cookies);
        return {
          ok: true,
          summary: `Applied ${res.applied} cookie(s)`,
          data: res,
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
      default:
        return { ok: false, summary: `Unknown tool: ${toolName}`, error: "UNKNOWN_TOOL", fatal: false };
    }
  } catch (err) {
    return {
      ok: false,
      summary: `${toolName} failed: ${err instanceof Error ? err.message : String(err)}`,
      error: "TOOL_ERROR",
      fatal: false,
    };
  }
}
