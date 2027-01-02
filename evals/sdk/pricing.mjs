/**
 * Pure model pricing and cost calculation for evaluation telemetry (USD / CNY).
 * Zero external dependencies and zero network I/O. The built-in table covers common
 * public model families (USD per 1M tokens: input / cacheRead / output) and can be
 * overridden with ASD_EVAL_PRICE_* environment variables.
 */
export const DEFAULT_USD_TO_CNY = 7.25;
export const DEFAULT_COST_BUDGET_USD = 0.05;
export const SUITE_EXTRAPOLATION_PRESETS = {
  "websim-admin": { curatedCount: 25, fullCount: 100 },
  appsim: { curatedCount: 34, fullCount: 106 },
};
const DEFAULT_EXTRAPOLATION_PRESET = { curatedCount: 25, fullCount: 100 };
const FALLBACK_SKYDIVE_OUTPUT_RATIO = 0.1;
const roundTo = (value, digits) => {
  const n = Number.isFinite(value) ? value : 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
};
const round6 = (value) => roundTo(value, 6);
const round4 = (value) => roundTo(value, 4);
const num = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const nonNeg = (value) => Math.max(0, num(value));
const asRecord = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : null);

function parseEnvNumber(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Strips provider/deployment prefixes so only the standard public model name remains. */
export function sanitizeModelName(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;
  const slash = text.lastIndexOf("/");
  if (slash >= 0) text = text.slice(slash + 1).trim();
  text = text.replace(/[?#].*$/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return text || null;
}

const PRICING_TABLE = [
  {
    id: "deepseek",
    pattern: /^deepseek/i,
    tiers: {
      offpeak: { input: 0.15, cacheRead: 0.003, output: 0.6 },
      peak: { input: 0.3, cacheRead: 0.006, output: 1.2 },
    },
  },
  { id: "gpt-4.1-mini", pattern: /^gpt-4\.1-mini/i, flat: { input: 0.4, cacheRead: 0.1, output: 1.6 } },
  { id: "gpt-4.1-nano", pattern: /^gpt-4\.1-nano/i, flat: { input: 0.1, cacheRead: 0.025, output: 0.4 } },
  { id: "gpt-4.1", pattern: /^gpt-4\.1/i, flat: { input: 2.0, cacheRead: 0.5, output: 8.0 } },
  { id: "gpt-4o-mini", pattern: /^gpt-4o-mini/i, flat: { input: 0.15, cacheRead: 0.075, output: 0.6 } },
  { id: "gpt-4o", pattern: /^gpt-4o/i, flat: { input: 2.5, cacheRead: 1.25, output: 10.0 } },
  { id: "claude-sonnet", pattern: /^claude-(?:.*sonnet)/i, flat: { input: 3.0, cacheRead: 0.3, output: 15.0 } },
  { id: "gemini-2.5-flash", pattern: /^gemini-2\.5-flash/i, flat: { input: 0.3, cacheRead: 0.075, output: 2.5 } },
  { id: "gemini-2.5-pro", pattern: /^gemini-2\.5-pro/i, flat: { input: 1.25, cacheRead: 0.31, output: 10.0 } },
  { id: "gemini-2.5", pattern: /^gemini-2\.5/i, flat: { input: 0.3, cacheRead: 0.075, output: 2.5 } },
  { id: "qwen", pattern: /^qwen/i, flat: { input: 0.4, cacheRead: 0.08, output: 1.2 } },
];
const FALLBACK_PRICING = { id: "fallback", flat: { input: 0.15, cacheRead: 0.003, output: 0.6 } };

/** Resolves per-1M-token USD pricing for a model plus env overrides and CNY rate. */
export function resolveModelPricing(model, env = process.env) {
  const envObj = asRecord(env) ?? {};
  const normalizedModel = sanitizeModelName(model);
  const tierRaw = String(envObj.ASD_EVAL_PRICE_TIER ?? "").trim().toLowerCase();
  const pricingTier = tierRaw === "peak" ? "peak" : "offpeak";
  const entry =
    (normalizedModel ? PRICING_TABLE.find((item) => item.pattern.test(normalizedModel)) : null) ?? FALLBACK_PRICING;
  const base = entry.tiers?.[pricingTier] ?? entry.tiers?.offpeak ?? entry.flat;
  const per1mUsd = { input: base.input, cacheRead: base.cacheRead, output: base.output };
  const inputOverride = parseEnvNumber(envObj.ASD_EVAL_PRICE_INPUT_PER_1M);
  const cacheOverride = parseEnvNumber(envObj.ASD_EVAL_PRICE_CACHE_READ_PER_1M);
  const outputOverride = parseEnvNumber(envObj.ASD_EVAL_PRICE_OUTPUT_PER_1M);
  let overridden = false;
  if (inputOverride !== null) {
    per1mUsd.input = inputOverride;
    overridden = true;
  }
  if (cacheOverride !== null) {
    per1mUsd.cacheRead = cacheOverride;
    overridden = true;
  }
  if (outputOverride !== null) {
    per1mUsd.output = outputOverride;
    overridden = true;
  }
  const rate = parseEnvNumber(envObj.ASD_EVAL_USD_TO_CNY);
  const currencyRateCny = rate !== null && rate > 0 ? rate : DEFAULT_USD_TO_CNY;
  const pricingSource = overridden ? "env-override" : entry === FALLBACK_PRICING ? "fallback" : `builtin:${entry.id}`;
  return {
    model: normalizedModel,
    pricingTier,
    pricingSource,
    currencyRateCny,
    per1mUsd: { ...per1mUsd },
  };
}

function resolveSkydiveTokens(tel) {
  const hasInput = typeof tel.skydiveInputTokens === "number" && Number.isFinite(tel.skydiveInputTokens);
  const hasCache = typeof tel.skydiveCacheReadTokens === "number" && Number.isFinite(tel.skydiveCacheReadTokens);
  const hasOutput = typeof tel.skydiveOutputTokens === "number" && Number.isFinite(tel.skydiveOutputTokens);
  const totalEffective = nonNeg(tel.skydiveTokens);
  let input = hasInput ? nonNeg(tel.skydiveInputTokens) : null;
  let output = hasOutput ? nonNeg(tel.skydiveOutputTokens) : null;
  const cacheRead = hasCache ? nonNeg(tel.skydiveCacheReadTokens) : 0;
  let estimated = tel.skydiveTokenUsageEstimated === true;
  if (input !== null && output !== null) {
    return { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output, estimated };
  }
  if (totalEffective <= 0) {
    return { inputTokens: input ?? 0, cacheReadTokens: cacheRead, outputTokens: output ?? 0, estimated };
  }
  estimated = true;
  if (input !== null) {
    output = Math.max(0, totalEffective - input);
  } else if (output !== null) {
    input = Math.max(0, totalEffective - output);
  } else {
    output = Math.round(totalEffective * FALLBACK_SKYDIVE_OUTPUT_RATIO);
    input = Math.max(0, totalEffective - output);
  }
  return { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output, estimated };
}

/** Calculates Pi + Skydive USD/CNY cost for one task telemetry record. */
export function calculateTaskCost(telemetry, opts = {}) {
  const tel = asRecord(telemetry) ?? {};
  const env = opts.env ?? process.env;
  const pricing = resolveModelPricing(opts.model ?? tel.model ?? tel.piModel ?? tel.skydiveModel ?? null, env);
  const piInput = nonNeg(tel.piInputTokens);
  const piCacheRead = nonNeg(tel.cacheRead ?? tel.piCacheRead ?? 0);
  const piOutput = nonNeg(tel.piOutputTokens);
  const sky = resolveSkydiveTokens(tel);
  const p = pricing.per1mUsd;
  const usdFor = (input, cacheRead, output) => (input * p.input + cacheRead * p.cacheRead + output * p.output) / 1_000_000;
  const piInputUsd = usdFor(piInput, 0, 0);
  const piCacheUsd = usdFor(0, piCacheRead, 0);
  const piOutputUsd = usdFor(0, 0, piOutput);
  const piRaw = piInputUsd + piCacheUsd + piOutputUsd;
  const skyInputUsd = usdFor(sky.inputTokens, 0, 0);
  const skyCacheUsd = usdFor(0, sky.cacheReadTokens, 0);
  const skyOutputUsd = usdFor(0, 0, sky.outputTokens);
  const skyRaw = skyInputUsd + skyCacheUsd + skyOutputUsd;
  const totalRaw = piRaw + skyRaw;
  const rate = pricing.currencyRateCny;
  return {
    model: pricing.model,
    pricingTier: pricing.pricingTier,
    pricingSource: pricing.pricingSource,
    currencyRateCny: rate,
    piUsd: round6(piRaw),
    skydiveUsd: round6(skyRaw),
    totalUsd: round6(totalRaw),
    totalCny: round4(totalRaw * rate),
    estimated: sky.estimated,
    breakdown: {
      pricing: {
        inputPer1MUsd: p.input,
        cacheReadPer1MUsd: p.cacheRead,
        outputPer1MUsd: p.output,
      },
      pi: {
        inputTokens: piInput,
        cacheReadTokens: piCacheRead,
        outputTokens: piOutput,
        inputUsd: round6(piInputUsd),
        cacheReadUsd: round6(piCacheUsd),
        outputUsd: round6(piOutputUsd),
        totalUsd: round6(piRaw),
      },
      skydive: {
        inputTokens: sky.inputTokens,
        cacheReadTokens: sky.cacheReadTokens,
        outputTokens: sky.outputTokens,
        inputUsd: round6(skyInputUsd),
        cacheReadUsd: round6(skyCacheUsd),
        outputUsd: round6(skyOutputUsd),
        totalUsd: round6(skyRaw),
        estimated: sky.estimated,
      },
    },
  };
}

function resolveExtrapolationCounts(records, opts = {}) {
  const posInt = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
  const explicitSuiteId = typeof opts.suiteId === "string" && opts.suiteId.trim() ? opts.suiteId.trim() : null;
  let inferredSuiteId = explicitSuiteId;
  if (!inferredSuiteId) {
    for (const record of records) {
      const id = typeof record?.suiteId === "string" ? record.suiteId.trim() : "";
      if (id && id in SUITE_EXTRAPOLATION_PRESETS) {
        inferredSuiteId = id;
        break;
      }
      if (!inferredSuiteId && id) inferredSuiteId = id;
    }
  }
  const preset =
    (inferredSuiteId && SUITE_EXTRAPOLATION_PRESETS[inferredSuiteId]) || DEFAULT_EXTRAPOLATION_PRESET;
  return {
    curatedCount: posInt(opts.curatedCount) ?? preset.curatedCount,
    fullCount: posInt(opts.fullCount) ?? preset.fullCount,
  };
}

function isExtrapolationOpts(value) {
  const rec = asRecord(value);
  return Boolean(
    rec &&
      ("curatedCount" in rec || "fullCount" in rec || "suiteId" in rec || "env" in rec),
  );
}

/**
 * Aggregates per-task cost records into suite totals, pass cost, and dynamic suite-aware extrapolations.
 * Accepts legacy `(records, passedTasks, env)` or `(records, passedTasks, env, opts)` / `(records, passedTasks, opts)`
 * where `opts` may include `{ curatedCount, fullCount, suiteId, env }`.
 */
export function summarizeSuiteCost(records = [], passedTasks = 0, envOrOpts = process.env, opts = undefined) {
  const list = Array.isArray(records) ? records.filter((record) => record && typeof record === "object") : [];
  const resolvedOpts = isExtrapolationOpts(envOrOpts) ? envOrOpts : (asRecord(opts) ?? {});
  const env = isExtrapolationOpts(envOrOpts) ? (resolvedOpts.env ?? process.env) : (envOrOpts ?? process.env);
  let piUsd = 0;
  let skydiveUsd = 0;
  let totalUsd = 0;
  let totalCny = 0;
  let estimatedTasks = 0;
  const overBudgetTaskIds = [];
  for (const record of list) {
    const existing = asRecord(record.cost);
    const cost =
      existing && typeof existing.totalUsd === "number"
        ? existing
        : calculateTaskCost(asRecord(record.telemetry) ?? asRecord(record.tokens) ?? {}, {
            model: asRecord(record.telemetry)?.model ?? record.model ?? null,
            env,
          });
    piUsd += nonNeg(cost.piUsd);
    skydiveUsd += nonNeg(cost.skydiveUsd);
    totalUsd += nonNeg(cost.totalUsd);
    totalCny += nonNeg(cost.totalCny);
    if (cost.estimated === true) estimatedTasks += 1;
    const overBudget =
      cost.withinCostBudget === false ||
      (Array.isArray(record.flags) && record.flags.includes("COST_BUDGET_EXCEEDED"));
    if (overBudget) overBudgetTaskIds.push(record.taskId ?? "unknown");
  }
  const taskCount = list.length;
  const passed = typeof passedTasks === "number" && Number.isFinite(passedTasks) ? passedTasks : 0;
  const avgUsd = taskCount > 0 ? totalUsd / taskCount : 0;
  const avgCny = taskCount > 0 ? totalCny / taskCount : 0;
  const extrapolate = (tasks) => ({ tasks, totalUsd: round6(avgUsd * tasks), totalCny: round4(avgCny * tasks) });
  const { curatedCount, fullCount } = resolveExtrapolationCounts(list, resolvedOpts);
  const curated = extrapolate(curatedCount);
  const full = extrapolate(fullCount);
  const curatedKey = `curated${curatedCount}`;
  const fullKey = `full${fullCount}`;
  return {
    totalUsd: round6(totalUsd),
    totalCny: round4(totalCny),
    piUsd: round6(piUsd),
    skydiveUsd: round6(skydiveUsd),
    piShare: totalUsd > 0 ? round4(piUsd / totalUsd) : 0,
    skydiveShare: totalUsd > 0 ? round4(skydiveUsd / totalUsd) : 0,
    taskCount,
    avgPerTaskUsd: round6(avgUsd),
    avgPerTaskCny: round4(avgCny),
    passedTasks: passed,
    costPerPassUsd: passed > 0 ? round6(totalUsd / passed) : null,
    costPerPassCny: passed > 0 ? round4(totalCny / passed) : null,
    overBudgetCount: overBudgetTaskIds.length,
    overBudgetTaskIds,
    estimatedTaskCount: estimatedTasks,
    extrapolation: {
      curated,
      full,
      [curatedKey]: curated,
      [fullKey]: full,
      // Backward-compatible legacy aliases for older callers and type definitions.
      ...(curatedKey !== "curated18" ? { curated18: extrapolate(18) } : {}),
      ...(fullKey !== "full100" ? { full100: extrapolate(100) } : {}),
    },
  };
}
