/**
 * Evaluation report persistence: append/load `details.jsonl` and render `scores.json`
 * plus a human-readable `summary.md`.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { aggregateSuiteResults, gradeFor } from "./scorer.mjs";

export function detailsPath(outDir) {
  return path.join(outDir, "details.jsonl");
}

export function scoresPath(outDir) {
  return path.join(outDir, "scores.json");
}

export function summaryPath(outDir) {
  return path.join(outDir, "summary.md");
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** Appends one task record as a single JSONL line (real-time persistence for --resume). */
export async function appendTaskRecord(outDir, record) {
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.appendFile(detailsPath(outDir), `${JSON.stringify(record)}\n`, "utf8");
}

/** Loads details.jsonl tolerantly; duplicate taskIds keep the latest record. */
export async function loadTaskRecords(outDir) {
  let raw;
  try {
    raw = await fsp.readFile(detailsPath(outDir), "utf8");
  } catch {
    return [];
  }
  const byId = new Map();
  const orphan = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (typeof parsed.taskId === "string" && parsed.taskId) byId.set(parsed.taskId, parsed);
      else orphan.push(parsed);
    } catch {
      // Tolerate a truncated trailing line after an abrupt abort.
    }
  }
  return [...byId.values(), ...orphan];
}

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function pct(rate) {
  const value = Number.isFinite(rate) ? rate : 0;
  return `${(value * 100).toFixed(1)}%`;
}

function fmtUsd(value) {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return `$${n.toFixed(4)}`;
}

function fmtCny(value) {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return `¥${n.toFixed(4)}`;
}

function fmtMoney(usd, cny) {
  return `${fmtUsd(usd)} / ${fmtCny(cny)}`;
}

function formatBucketTable(title, buckets) {
  const entries = Object.entries(buckets ?? {});
  if (entries.length === 0) return [];
  const lines = [`### ${title}`, "", `| ${title} | Passed | Total | SR |`, "| :--- | ---: | ---: | ---: |"];
  for (const [key, bucket] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
    const rec = asRecord(bucket) ?? {};
    lines.push(`| ${escapeCell(key)} | ${rec.passed ?? 0} | ${rec.total ?? 0} | ${pct(rec.successRate)} |`);
  }
  lines.push("");
  return lines;
}

function taskRow(record) {
  const tokens = asRecord(record.tokens) ?? {};
  const tel = asRecord(record.telemetry) ?? {};
  const health = asRecord(record.health) ?? {};
  const cost = asRecord(record.cost) ?? {};
  const verdict = record.passed ? "PASS" : "FAIL";
  const redLines = Array.isArray(record.redLines) && record.redLines.length ? record.redLines.join(", ") : "-";
  const flags = Array.isArray(record.flags) && record.flags.length ? ` [${record.flags.join(", ")}]` : "";
  const title = String(record.title ?? "").length > 64 ? `${String(record.title).slice(0, 61)}...` : String(record.title ?? "");
  const cache = typeof tokens.cacheHitRate === "number" ? `${(tokens.cacheHitRate * 100).toFixed(1)}%` : "-";
  const costCell = typeof cost.totalUsd === "number" ? fmtMoney(cost.totalUsd, cost.totalCny) : "-";
  return (
    `| ${escapeCell(record.taskId)} | ${escapeCell(title)} | ${escapeCell(record.track)} | ${verdict}${flags} | ` +
    `${record.healthScore ?? health.total ?? 0} | ${record.grade ?? gradeFor(record.healthScore)} | ${escapeCell(redLines)} | ` +
    `${tokens.piEffectiveTokens ?? tel.piEffectiveTokens ?? 0} | ${cache} | ${tel.totalSteps ?? 0} | ` +
    `${tokens.skydiveTokens ?? tel.skydiveTokens ?? 0} | ${costCell} |`
  );
}

function buildSummary(aggregate, records, meta) {
  const official = asRecord(aggregate.officialTrack) ?? {};
  const mechanics = asRecord(aggregate.mechanicsTrack) ?? {};
  const health = asRecord(aggregate.health) ?? {};
  const tokens = asRecord(aggregate.tokens) ?? {};
  const cost = asRecord(aggregate.costSummary) ?? {};
  const redLinesAgg = asRecord(aggregate.redLines) ?? {};
  const flags = asRecord(aggregate.flags) ?? {};
  const dimensions = asRecord(health.dimensions) ?? {};
  const lines = [];
  lines.push(`# Evaluation Summary: ${escapeCell(meta.suiteName ?? meta.suiteId ?? "unknown")}`, "");
  lines.push(`- Suite: \`${escapeCell(meta.suiteId ?? "-")}\``);
  lines.push(`- Preset: \`${escapeCell(meta.preset ?? "-")}\``);
  if (meta.startedAt) lines.push(`- Started: ${escapeCell(meta.startedAt)}`);
  if (meta.finishedAt) lines.push(`- Finished: ${escapeCell(meta.finishedAt)}`);
  lines.push(`- Tasks: ${aggregate.totalTasks ?? records.length} (passed ${aggregate.passedTasks ?? 0})`);
  lines.push(
    `- Cost: ${fmtMoney(cost.totalUsd, cost.totalCny)} (Pi ${fmtUsd(cost.piUsd)} / Skydive ${fmtUsd(cost.skydiveUsd)})`,
  );
  lines.push(
    `- Cost per pass: ${
      typeof cost.costPerPassUsd === "number" ? fmtMoney(cost.costPerPassUsd, cost.costPerPassCny) : "-"
    }`,
  );
  const telemetryWarned = records.filter(
    (record) =>
      record.telemetryAvailable === false ||
      record.sessionAvailable === false ||
      (Array.isArray(record.telemetryWarnings) && record.telemetryWarnings.length > 0),
  );
  if (telemetryWarned.length > 0) {
    lines.push(
      `- Telemetry warnings: ${telemetryWarned.length} task(s): ${telemetryWarned
        .map((record) => record.taskId)
        .join(", ")}`,
    );
  }
  lines.push("");

  lines.push("## Official Track (SR)", "");
  lines.push(
    `- **SR**: ${official.passed ?? 0}/${official.total ?? 0} (${pct(official.successRate ?? official.sr)})`,
    "",
  );
  lines.push(...formatBucketTable("Site", official.bySite));
  lines.push(...formatBucketTable("App", official.byApp));
  lines.push(...formatBucketTable("Category", official.byCategory));

  lines.push("## E2E Mechanics Track (MechanismPass)", "");
  lines.push(
    `- **MechanismPass**: ${mechanics.passed ?? 0}/${mechanics.total ?? 0} (${pct(mechanics.rate ?? mechanics.successRate)})`,
    "",
  );
  const items = Array.isArray(mechanics.items) ? mechanics.items : [];
  if (items.length > 0) {
    lines.push("| Case | Result | Reason |", "| :--- | :---: | :--- |");
    for (const item of items) {
      const rec = asRecord(item) ?? {};
      lines.push(`| ${escapeCell(rec.taskId)} | ${rec.passed ? "PASS" : "FAIL"} | ${escapeCell(rec.reason ?? "-")} |`);
    }
    lines.push("");
  }

  lines.push("## Base Health (100-point)", "");
  lines.push(`- **Average**: ${health.averageScore ?? 0}/100 · Grade **${health.grade ?? "C"}**`, "");
  lines.push("| Dimension | Average | Weight |", "| :--- | ---: | ---: |");
  lines.push(`| Verdict & Artifacts | ${dimensions.verdictAndArtifacts ?? 0} | 35 |`);
  lines.push(`| Anti-Jitter & Convergence | ${dimensions.antiJitterConvergence ?? 0} | 25 |`);
  lines.push(`| Tool Layering | ${dimensions.toolDiscipline ?? 0} | 25 |`);
  lines.push(`| Wall-time & Token Efficiency | ${dimensions.efficiency ?? 0} | 15 |`, "");

  lines.push("## Token & Cache Bill", "");
  lines.push("| Metric | Value |", "| :--- | ---: |");
  lines.push(`| Pi input tokens | ${tokens.piInputTokens ?? 0} |`);
  lines.push(`| Pi output tokens | ${tokens.piOutputTokens ?? 0} |`);
  lines.push(`| Pi effective tokens | ${tokens.piEffectiveTokens ?? 0} |`);
  lines.push(`| Pi turns | ${tokens.piTurns ?? 0} |`);
  lines.push(`| Prompt cache reads | ${tokens.cacheRead ?? 0} |`);
  lines.push(`| Prompt cache hit rate | ${typeof tokens.cacheHitRate === "number" ? pct(tokens.cacheHitRate) : "-"} |`);
  lines.push(`| Skydive tokens | ${tokens.skydiveTokens ?? 0} |`);
  lines.push(`| Skydive input (uncached) tokens | ${tokens.skydiveInputTokens ?? 0} |`);
  lines.push(`| Skydive cache-read tokens | ${tokens.skydiveCacheReadTokens ?? 0} |`);
  lines.push(`| Skydive output tokens | ${tokens.skydiveOutputTokens ?? 0} |`);
  lines.push(`| Total effective tokens | ${tokens.totalTokens ?? 0} |`, "");

  lines.push("## Cost Assessment", "");
  lines.push("| Metric | Value |", "| :--- | ---: |");
  lines.push(`| Total cost | ${fmtMoney(cost.totalUsd, cost.totalCny)} |`);
  lines.push(`| Pi cost | ${fmtUsd(cost.piUsd)} (${pct(cost.piShare)}) |`);
  lines.push(`| Skydive cost | ${fmtUsd(cost.skydiveUsd)} (${pct(cost.skydiveShare)}) |`);
  lines.push(`| Average cost per task | ${fmtMoney(cost.avgPerTaskUsd, cost.avgPerTaskCny)} |`);
  lines.push(
    `| Cost per effective pass | ${
      typeof cost.costPerPassUsd === "number" ? fmtMoney(cost.costPerPassUsd, cost.costPerPassCny) : "-"
    } |`,
  );
  const overBudgetIds = Array.isArray(cost.overBudgetTaskIds) ? cost.overBudgetTaskIds : [];
  lines.push(
    `| Over-budget tasks | ${cost.overBudgetCount ?? 0}${overBudgetIds.length ? ` (${escapeCell(overBudgetIds.join(", "))})` : ""} |`,
  );
  const extrapolation = asRecord(cost.extrapolation) ?? {};
  const curated18 = asRecord(extrapolation.curated18) ?? {};
  const full100 = asRecord(extrapolation.full100) ?? {};
  lines.push(`| Estimated cost (18-task curated) | ${fmtMoney(curated18.totalUsd, curated18.totalCny)} |`);
  lines.push(`| Estimated cost (100-task full) | ${fmtMoney(full100.totalUsd, full100.totalCny)} |`);
  if (typeof cost.estimatedTaskCount === "number" && cost.estimatedTaskCount > 0) {
    lines.push(`| Tasks with estimated token split | ${cost.estimatedTaskCount} |`);
  }
  lines.push("");

  lines.push("## Hard Mechanical Red Lines", "");
  const counts = asRecord(redLinesAgg.counts) ?? {};
  const entries = Object.entries(counts);
  if (entries.length === 0) {
    lines.push("- None triggered.", "");
  } else {
    lines.push("| Flag | Count | Tasks |", "| :--- | ---: | :--- |");
    const taskIds = asRecord(redLinesAgg.taskIds) ?? {};
    for (const [flag, count] of entries.sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${escapeCell(flag)} | ${count} | ${escapeCell((taskIds[flag] ?? []).join(", "))} |`);
    }
    lines.push("");
  }
  const flagEntries = Object.entries(flags);
  if (flagEntries.length > 0) {
    lines.push(`- Soft flags: ${flagEntries.map(([flag, count]) => `${flag}×${count}`).join(", ")}`, "");
  }

  lines.push("## Per-Task Results", "");
  lines.push(
    "| Task | Title | Track | Verdict | Health | Grade | Red Lines | Pi Tokens | Cache | Steps | Skydive Tokens | Cost($/¥) |",
    "| :--- | :--- | :--- | :--- | ---: | :---: | :--- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const record of records) lines.push(taskRow(record));
  lines.push("");
  return lines.join("\n");
}

function compactTaskRow(record) {
  const tokens = asRecord(record.tokens) ?? {};
  const tel = asRecord(record.telemetry) ?? {};
  const health = asRecord(record.health) ?? {};
  return {
    taskId: record.taskId,
    title: record.title,
    track: record.track,
    targetKind: record.targetKind,
    app: record.app ?? null,
    site: record.site ?? null,
    category: record.category ?? null,
    passed: record.passed,
    metricName: record.metricName,
    metricValue: record.metricValue,
    reason: record.reason ?? null,
    healthScore: record.healthScore ?? health.total ?? 0,
    grade: record.grade ?? health.grade ?? "C",
    dimensions: asRecord(health.dimensions) ?? {},
    redLines: Array.isArray(record.redLines) ? record.redLines : [],
    flags: Array.isArray(record.flags) ? record.flags : [],
    tokens,
    cost: record.cost ?? null,
    toolStats: asRecord(record.toolStats) ?? {},
    totalSteps: tel.totalSteps ?? 0,
    sessionId: record.sessionId ?? null,
    runId: record.runId ?? null,
    runIds: Array.isArray(record.runIds) ? record.runIds : [],
    sessionAvailable: record.sessionAvailable ?? null,
    telemetryAvailable: record.telemetryAvailable ?? null,
    telemetryWarnings: Array.isArray(record.telemetryWarnings) ? record.telemetryWarnings : [],
    exitCode: record.exitCode ?? null,
    outcome: record.outcome ?? null,
    deviceBusyHit: Boolean(record.deviceBusyHit),
  };
}

/**
 * Writes `scores.json` and `summary.md`. Accepts either `{ outDir, records, aggregate, meta }`
 * or positional `(outDir, records, aggregate?, meta?)`.
 */
export async function writeReports(input, recordsArg, aggregateArg, metaArg) {
  const opts =
    typeof input === "string"
      ? { outDir: input, records: recordsArg ?? [], aggregate: aggregateArg, meta: metaArg ?? {} }
      : (input ?? {});
  const outDir = path.resolve(String(opts.outDir ?? "."));
  const records = Array.isArray(opts.records) ? opts.records : [];
  const meta = asRecord(opts.meta) ?? {};
  const aggregate = asRecord(opts.aggregate) ?? aggregateSuiteResults(records, meta);
  const generatedAt = new Date().toISOString();
  const scores = {
    ...aggregate,
    generatedAt,
    tasks: records.map(compactTaskRow),
  };
  const summary = buildSummary(aggregate, records, meta);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(scoresPath(outDir), `${JSON.stringify(scores, null, 2)}\n`, "utf8");
  await fsp.writeFile(summaryPath(outDir), `${summary}`, "utf8");
  return {
    scoresPath: scoresPath(outDir),
    summaryPath: summaryPath(outDir),
    detailsPath: detailsPath(outDir),
    scores,
    summary,
  };
}
