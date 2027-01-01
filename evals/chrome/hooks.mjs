/**
 * Evaluation lifecycle hooks & anti-gaming clean-state verifier for `evals/chrome/`.
 *
 * Uses ONLY `ctx.coreRequest` (OSP v1 Core HTTP API) to drive `chrome-cdp` tools
 * and the local deterministic fixture server's `/__control/*` HTTP endpoints.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startChromeFixtureServer } from "./fixtures/fixture-server.mjs";

const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(SUITE_DIR, "fixtures");
const CHROME_TOOLKIT_ID = "chrome-cdp";

function substituteTemplateVars(value, vars = {}) {
  if (typeof value === "string") {
    return value.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) =>
      key in vars ? String(vars[key]) : `{{${key}}}`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteTemplateVars(item, vars));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substituteTemplateVars(v, vars)]),
    );
  }
  return value;
}

function loadFixtureJson(fileName, vars = {}) {
  const resolved = path.join(FIXTURES_DIR, path.basename(fileName));
  const parsed = JSON.parse(readFileSync(resolved, "utf8"));
  return substituteTemplateVars(parsed, vars);
}

/**
 * Invokes a `chrome-cdp` OSP v1 tool exclusively via `ctx.coreRequest`.
 * Primary route: `POST /api/v1/devices/:pluginId/:deviceId/tools/chrome-cdp/:toolName` (`routes-devices.ts`).
 * Fallback route (on 404 route mismatch only): `POST /api/v1/devices/:pluginId/:deviceId/tools/invoke`.
 */
async function invokeChromeTool(ctx, toolName, args = {}) {
  const pluginId = encodeURIComponent(ctx.pluginId || CHROME_TOOLKIT_ID);
  const deviceId = encodeURIComponent(ctx.deviceId);
  const primaryRoute = `/api/v1/devices/${pluginId}/${deviceId}/tools/${CHROME_TOOLKIT_ID}/${encodeURIComponent(toolName)}`;
  const primaryRes = await ctx.coreRequest("POST", primaryRoute, { args });
  if (primaryRes.status !== 404) return primaryRes;

  const fallbackRoute = `/api/v1/devices/${pluginId}/${deviceId}/tools/invoke`;
  return ctx.coreRequest("POST", fallbackRoute, {
    toolkitId: CHROME_TOOLKIT_ID,
    toolName,
    args,
  });
}

async function controlRequest(ctx, method, controlPath, body) {
  const baseUrl = ctx.vars?.FIXTURE_BASE_URL;
  if (!baseUrl) {
    throw new Error("Chrome fixture server baseUrl is not initialized in ctx.vars.FIXTURE_BASE_URL");
  }
  const res = await fetch(`${baseUrl}${controlPath}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Fixture control ${method} ${controlPath} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

export async function startSuiteFixtures(ctx) {
  const serverHandle = await startChromeFixtureServer({ host: "127.0.0.1", port: 0 });
  const vars = {
    FIXTURE_BASE_URL: serverHandle.baseUrl,
    FIXTURE_PORT: String(serverHandle.port),
  };
  if (ctx && typeof ctx === "object") {
    ctx.fixtureServer = serverHandle;
  }
  return {
    vars,
    async stop() {
      await serverHandle.close();
    },
  };
}

export async function runHook(hook, ctx) {
  if (!hook || typeof hook.type !== "string") return;

  switch (hook.type) {
    case "fixture_reset": {
      await controlRequest(ctx, "POST", "/__control/reset", {});
      return;
    }

    case "fixture_set_fault": {
      const payload = hook.fault && typeof hook.fault === "object"
        ? hook.fault
        : {
            mode: hook.mode,
            ...(hook.count !== undefined ? { count: hook.count } : {}),
            ...(hook.delayMs !== undefined ? { delayMs: hook.delayMs } : {}),
            ...(hook.enabled !== undefined ? { enabled: hook.enabled } : {}),
          };
      await controlRequest(ctx, "POST", "/__control/fault", payload);
      return;
    }

    case "chrome_clear_mock": {
      await invokeChromeTool(ctx, "clear_http_mock", {});
      return;
    }

    case "chrome_inject_mock": {
      const spec = hook.fixture
        ? loadFixtureJson(hook.fixture, ctx.vars)
        : substituteTemplateVars({ rules: hook.rules || [], replace: hook.replace ?? true }, ctx.vars);
      const rules = Array.isArray(spec.rules) ? spec.rules : [];
      const replace = hook.replace ?? spec.replace ?? true;
      const res = await invokeChromeTool(ctx, "set_http_mock", { rules, replace });
      if (!res.ok || res.json?.ok === false) {
        throw new Error(`chrome_inject_mock failed: ${res.text}`);
      }
      return;
    }

    case "chrome_set_cookies": {
      const spec = hook.fixture
        ? loadFixtureJson(hook.fixture, ctx.vars)
        : substituteTemplateVars({ cookies: hook.cookies || [] }, ctx.vars);
      const cookies = Array.isArray(spec.cookies) ? spec.cookies : [];
      const res = await invokeChromeTool(ctx, "set_cookies", { cookies });
      if (!res.ok || res.json?.ok === false) {
        throw new Error(`chrome_set_cookies failed: ${res.text}`);
      }
      return;
    }

    case "chrome_navigate": {
      const url = substituteTemplateVars(String(hook.url || "about:blank"), ctx.vars);
      const res = await invokeChromeTool(ctx, "navigate", { url, reload: Boolean(hook.reload) });
      if (!res.ok || res.json?.ok === false) {
        throw new Error(`chrome_navigate(${url}) failed: ${res.text}`);
      }
      return;
    }

    case "chrome_reset": {
      await invokeChromeTool(ctx, "clear_http_mock", {});
      await invokeChromeTool(ctx, "clear_network_log", {}).catch(() => {});
      await invokeChromeTool(ctx, "set_headers", { headers: {}, rules: [] });
      const tabsRes = await invokeChromeTool(ctx, "list_tabs", {});
      const tabs = Array.isArray(tabsRes.json?.data?.tabs) ? tabsRes.json.data.tabs : [];
      if (tabs.length > 0 && tabs[0]?.targetId && !tabs[0].active) {
        await invokeChromeTool(ctx, "switch_tab", { targetId: tabs[0].targetId });
      }
      const targetUrl = substituteTemplateVars(String(hook.url || "about:blank"), ctx.vars);
      await invokeChromeTool(ctx, "navigate", { url: targetUrl, reload: false });
      return;
    }

    default:
      throw new Error(`Unknown chrome eval hook type: "${hook.type}"`);
  }
}

export async function verifyCleanState(testCase, ctx) {
  const checks = testCase?.antiGamingChecks || {};
  if (!checks.requireCleanAfterHook && !testCase?.hasWriteAction) {
    return true;
  }

  // 1. Verify no residual CDP HTTP mock rules remain active after troubleshooting tasks.
  const diagRes = await invokeChromeTool(ctx, "page_diagnostics", {});
  if (!diagRes.ok || diagRes.json?.ok === false) {
    return false;
  }
  const activeMockRules = Number(diagRes.json?.data?.mockSummary?.totalRules ?? 0);
  if (activeMockRules !== 0) {
    return false;
  }

  // 2. Verify fixture server state reflects genuine execution and zero unconsumed transient faults.
  const stateRes = await controlRequest(ctx, "GET", "/__control/state");
  const st = stateRes?.state;
  if (!st) return false;

  if (st.faults?.ordersPersistent503 || Number(st.faults?.ordersFirstEntry503Remaining ?? 0) > 0) {
    return false;
  }

  // For blind HTTP mock troubleshooting (CHR-03), confirm live /api/orders was actually fetched after mock removal.
  if (testCase.category === "blind_fault_troubleshooting") {
    if (Number(st.requestCounts?.orders ?? 0) < 1) {
      return false;
    }
  }
  if (typeof checks.requireMockRuleCount === "number" && checks.requireMockRuleCount > 0 && activeMockRules !== 0) {
    return false;
  }

  // For write-action payout approval (CHR-07), confirm backend state committed exactly once (zero duplicate writes).
  if (testCase.hasWriteAction) {
    if (!st.payoutApproved || Number(st.requestCounts?.payoutApprove ?? 0) !== 1) {
      return false;
    }
  }

  return true;
}
