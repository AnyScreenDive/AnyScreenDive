/**
 * Audited upstream AppSim task builders, 8-field tiered budgets, and task filtering helpers.
 */
import {
  APPSIM_APPS,
  APPSIM_APP_ORDER,
  BLACKLIST_A_INDEX,
  CURATED_OFFICIAL_TASKS,
  FULL_TASK_CATALOG,
  UPSTREAM_CLEAN_40_MAP,
  normalizeAppSlug,
} from "./presets.mjs";
import { callBridge } from "./adb-bridge.mjs";
import { timeoutFor } from "./android-helpers.mjs";
import { budgetFor } from "./omnilife-verifiers.mjs";

export const SUITE_ID = "appsim";
export const UPSTREAM_FULL_APP_ORDER = Object.keys(UPSTREAM_CLEAN_40_MAP);

export function officialTaskId(app, taskIndex) {
  return `APP-${String(app).toUpperCase()}-${taskIndex}`;
}

export function lookupCatalog(app, taskIndex) {
  return (FULL_TASK_CATALOG[app] ?? []).find((item) => item.taskIndex === taskIndex) ?? null;
}

const LONG_TRAVERSAL_BUDGET_OVERRIDES = {
  "jd:13": { tier: "endurance", minTimeoutSec: 360, piTurns: 28 },
  "jd:15": { tier: "endurance", minTimeoutSec: 420, maxSkydiveCalls: 2 },
  "tencentmeeting:18": {
    tier: "endurance",
    minTimeoutSec: 480,
    skydiveTicks: 68,
    piTurns: 36,
    piEffectiveTokens: 320000,
    skydiveTokens: 480000,
    costUsd: 0.6,
    maxToolCalls: 44,
  },
};

export function upstreamBudgetFor({ app, taskIndex, humanSteps, hasWriteAction, timeoutSec }) {
  const override = app && taskIndex ? LONG_TRAVERSAL_BUDGET_OVERRIDES[`${app}:${taskIndex}`] : null;
  if (override) {
    const { tier, minTimeoutSec, ...rest } = override;
    return budgetFor(tier, {
      wallSec: Math.max(timeoutSec, minTimeoutSec),
      maxSkydiveCalls: hasWriteAction ? 1 : 3,
      ...rest,
    });
  }
  const tier = Number(humanSteps) >= 14 ? "endurance" : hasWriteAction ? "complex_write" : "standard_ro";
  return budgetFor(tier, {
    wallSec: timeoutSec,
    maxSkydiveCalls: hasWriteAction ? 1 : 2,
  });
}

export function buildOfficialTask(app, taskIndex, { preset, curatedEntry } = {}) {
  const meta = APPSIM_APPS[app];
  const catalog = lookupCatalog(app, taskIndex);
  if (!meta || !catalog) throw new Error(`Unknown AppSim task ${app}#${taskIndex}`);
  const instruction = catalog.instruction;
  const hasWriteAction =
    typeof curatedEntry?.write === "boolean"
      ? curatedEntry.write
      : typeof curatedEntry?.hasWriteAction === "boolean"
        ? curatedEntry.hasWriteAction
        : Boolean(catalog.write);
  const override = LONG_TRAVERSAL_BUDGET_OVERRIDES[`${app}:${taskIndex}`];
  const baseTimeoutSec = timeoutFor(catalog.humanSteps);
  const timeoutSec = override ? Math.max(baseTimeoutSec, override.minTimeoutSec) : baseTimeoutSec;
  const budgets = upstreamBudgetFor({ app, taskIndex, humanSteps: catalog.humanSteps, hasWriteAction, timeoutSec });
  return {
    id: officialTaskId(app, taskIndex),
    suiteId: SUITE_ID,
    title: `${meta.displayName} #${taskIndex}: ${instruction.slice(0, 90)}`,
    track: "official",
    targetKind: "android",
    prompt: instruction,
    timeoutSec,
    expectedOutcome: "pass",
    hasWriteAction,
    requiresSkydiveRun: true,
    expectedTools: [],
    forbiddenTools: [],
    requiredSummaryKeywords: [],
    budgets,
    meta: {
      kind: "official",
      pluginId: "usb-android",
      preset: preset ?? null,
      app,
      module: app,
      locale: "zh",
      readWrite: hasWriteAction ? "write" : "read_only",
      appEnum: meta.appEnum,
      upstreamApp: meta.upstreamApp,
      packageName: meta.packageName,
      mainActivity: meta.mainActivity,
      taskIndex,
      evaluationType: catalog.evaluationType,
      type: catalog.evaluationType,
      category: catalog.numeric.length ? catalog.numeric.join("+") : catalog.evaluationType,
      numericReasoningCategories: catalog.numeric,
      humanSteps: catalog.humanSteps,
      summary: curatedEntry?.summary ?? null,
      expected: curatedEntry?.expected ?? null,
    },
  };
}

export function matchesTaskId(task, wanted) {
  for (const raw of wanted) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    if (id === task.id) return true;
    if (task.meta.kind === "official") {
      const slug = task.meta.app;
      if (
        [
          `${slug}:${task.meta.taskIndex}`,
          `${slug}-${task.meta.taskIndex}`,
          `${slug}#${task.meta.taskIndex}`,
          `${slug} ${task.meta.taskIndex}`,
        ].includes(id)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function applyTaskFilters(tasks, { apps, taskIds, limit } = {}) {
  let out = tasks;
  const rawApps = Array.isArray(apps) ? apps : String(apps ?? "").split(",");
  const appFilter = new Set(
    rawApps
      .flatMap((item) => String(item ?? "").split(","))
      .map((item) => normalizeAppSlug(item))
      .filter(Boolean),
  );
  if (appFilter.size > 0) out = out.filter((task) => appFilter.has(task.meta.app));
  const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : taskIds ? [taskIds] : [];
  if (ids.length > 0) out = out.filter((task) => matchesTaskId(task, ids));
  if (Number.isInteger(limit) && limit > 0) out = out.slice(0, limit);
  return out;
}

export function listCuratedUpstreamTasks() {
  return CURATED_OFFICIAL_TASKS.map((entry) =>
    buildOfficialTask(entry.app, entry.taskIndex, { preset: "curated", curatedEntry: entry }),
  );
}

export function listFullUpstreamTasks(preset = "full") {
  const upstream = [];
  for (const app of UPSTREAM_FULL_APP_ORDER) {
    for (const taskIndex of UPSTREAM_CLEAN_40_MAP[app] ?? []) {
      upstream.push(buildOfficialTask(app, taskIndex, { preset }));
    }
  }
  return upstream;
}

function listLegacyUpstreamFallback(preset = "upstream-557") {
  const out = [];
  for (const app of APPSIM_APP_ORDER) {
    for (const item of FULL_TASK_CATALOG[app] ?? []) {
      out.push(buildOfficialTask(app, item.taskIndex, { preset }));
    }
  }
  return out;
}

export async function listUpstream557(opts) {
  const response = await callBridge("list-tasks", { all: true }, { timeoutMs: 180000 });
  if (!response.ok || !Array.isArray(response.tasks)) {
    return applyTaskFilters(listLegacyUpstreamFallback("upstream-557"), opts).map((task) => ({
      ...task,
      meta: {
        ...task.meta,
        upstream557Unavailable: true,
        blacklistWarning: `upstream-557 passthrough unavailable (${response.reason || response.errorCode}); fell back to local catalog`,
      },
    }));
  }
  const tasks = response.tasks.map((info) => {
    const slug = normalizeAppSlug(info.app) ?? String(info.app).toLowerCase();
    const known = APPSIM_APPS[slug];
    const catalog = lookupCatalog(slug, info.taskIndex);
    const hasWriteAction = typeof catalog?.write === "boolean" ? catalog.write : info.evaluation_type === "state";
    const override = LONG_TRAVERSAL_BUDGET_OVERRIDES[`${slug}:${info.taskIndex}`];
    const baseTimeoutSec = timeoutFor(info.human_steps);
    const timeoutSec = override ? Math.max(baseTimeoutSec, override.minTimeoutSec) : baseTimeoutSec;
    const blacklistKey = `${slug}:${info.taskIndex}`;
    const blacklisted = BLACKLIST_A_INDEX.has(blacklistKey);
    return {
      id: `APP-${String(slug).toUpperCase().replace(/[^A-Z0-9]/g, "_")}-${info.taskIndex}`,
      suiteId: SUITE_ID,
      title: `${info.appEnum ?? slug} #${info.taskIndex}: ${String(info.instruction).slice(0, 90)}`,
      track: "official",
      targetKind: "android",
      prompt: info.instruction,
      timeoutSec,
      expectedOutcome: "pass",
      hasWriteAction,
      requiresSkydiveRun: true,
      expectedTools: [],
      forbiddenTools: [],
      requiredSummaryKeywords: [],
      budgets: upstreamBudgetFor({ app: slug, taskIndex: info.taskIndex, humanSteps: info.human_steps, hasWriteAction, timeoutSec }),
      meta: {
        kind: "official",
        pluginId: "usb-android",
        preset: "upstream-557",
        app: slug,
        module: slug,
        locale: "zh",
        readWrite: hasWriteAction ? "write" : "read_only",
        appEnum: info.appEnum ?? null,
        packageName: info.package_name,
        mainActivity: known?.mainActivity ?? ".MainActivity",
        appKnown: Boolean(known),
        taskIndex: info.taskIndex,
        evaluationType: info.evaluation_type,
        type: info.evaluation_type,
        category: info.numeric_reasoning_categories?.length ? info.numeric_reasoning_categories.join("+") : info.evaluation_type,
        numericReasoningCategories: info.numeric_reasoning_categories ?? [],
        humanSteps: info.human_steps,
        blacklisted,
        blacklistWarning: blacklisted ? `A-class excluded upstream task (${blacklistKey}); do not use for official scoring` : null,
      },
    };
  });
  return applyTaskFilters(tasks, opts);
}
