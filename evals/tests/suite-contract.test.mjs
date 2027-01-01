import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  webarenaShoppingAdminSuite,
  CURATED_OFFICIAL_IDS,
  EXCLUDED_BROKEN_IDS,
  EXCLUDED_CROSS_SITE_IDS,
  FULL_READONLY_100_IDS,
  FULL_SAFE_SINGLE_SITE_IDS,
} from "../suites/webarena-shopping-admin/index.mjs";
import { appsimSuite } from "../suites/appsim/index.mjs";
import {
  APPSIM_APPS,
  APPSIM_APP_ORDER,
  CURATED_E2E_MECHANICS_CASES,
  CURATED_OFFICIAL_TASKS,
  EXCLUDED_BLACKLIST_A,
  FULL_CLEAN_100_MAP,
} from "../suites/appsim/presets.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EVALS_DIR = path.join(REPO_ROOT, "evals");
const RUN_SCRIPT = path.join(EVALS_DIR, "run.mjs");

test("webarena-shopping-admin suite preserves curated, full and mutation task contracts", async () => {
  const curated = await webarenaShoppingAdminSuite.listTasks({ preset: "curated" });
  assert.equal(curated.length, 18);
  const curatedOfficial = curated.filter((task) => task.track === "official");
  const curatedMechanics = curated.filter((task) => task.track === "e2e_mechanics");
  assert.equal(curatedOfficial.length, 12);
  assert.equal(curatedMechanics.length, 6);
  assert.equal(new Set(curated.map((task) => task.id)).size, 18);
  assert.deepEqual(
    curatedOfficial.map((task) => Number(task.id)).sort((a, b) => a - b),
    [...CURATED_OFFICIAL_IDS].sort((a, b) => a - b),
  );
  assert.ok(curatedMechanics.every((task) => task.id.startsWith("WA-E2E-")));
  assert.ok(curatedMechanics.every((task) => typeof task.expectedOutcome === "string"));

  const full = await webarenaShoppingAdminSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.deepEqual(
    full.map((task) => Number(task.id)),
    FULL_READONLY_100_IDS,
  );
  assert.ok(full.every((task) => task.track === "official"));
  assert.ok(full.every((task) => task.hasWriteAction === false));
  assert.ok(full.every((task) => task.requiresSkydiveRun === true));
  const mutationOnlyIds = FULL_SAFE_SINGLE_SITE_IDS.filter(
    (id) => !FULL_READONLY_100_IDS.includes(id),
  );
  assert.ok(full.every((task) => !mutationOnlyIds.includes(Number(task.id))));

  const fullMut = await webarenaShoppingAdminSuite.listTasks({
    preset: "full",
    includeMutations: true,
  });
  assert.equal(fullMut.length, 174);
  assert.deepEqual(
    fullMut.map((task) => Number(task.id)),
    FULL_SAFE_SINGLE_SITE_IDS,
  );
  assert.ok(fullMut.some((task) => task.hasWriteAction === true));

  const excluded = new Set([...EXCLUDED_BROKEN_IDS, ...EXCLUDED_CROSS_SITE_IDS]);
  for (const tasks of [curated, full, fullMut]) {
    assert.equal(
      tasks.filter((task) => excluded.has(Number(task.id))).length,
      0,
      "excluded task id leaked into preset",
    );
  }
});

test("appsim suite exposes curated/full contracts and pinned APK release metadata", async () => {
  const blacklist = new Set(EXCLUDED_BLACKLIST_A.map((entry) => `${entry.app}:${entry.taskIndex}`));
  const curated = await appsimSuite.listTasks({ preset: "curated" });
  assert.equal(curated.length, 18);
  const curatedOfficial = curated.filter((task) => task.track === "official");
  const curatedMechanics = curated.filter((task) => task.track === "e2e_mechanics");
  assert.equal(curatedOfficial.length, 12);
  assert.equal(curatedMechanics.length, 6);
  assert.equal(new Set(curated.map((task) => task.id)).size, 18);
  const coreApps = ["wechat", "ctrip", "jd", "eleme"];
  const officialApps = new Set(curatedOfficial.map((task) => task.meta.app));
  assert.deepEqual([...officialApps].sort(), [...coreApps].sort());
  assert.ok(curatedOfficial.every((task) => coreApps.includes(task.meta.app)));
  assert.ok(curatedMechanics.every((task) => coreApps.includes(task.meta.app)));
  assert.equal(
    curatedOfficial.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length,
    0,
  );
  assert.equal(CURATED_OFFICIAL_TASKS.length, 12);
  assert.equal(CURATED_E2E_MECHANICS_CASES.length, 6);

  const full = await appsimSuite.listTasks({ preset: "full" });
  assert.equal(full.length, 100);
  assert.ok(full.every((task) => task.track === "official"));
  assert.equal(new Set(full.map((task) => task.id)).size, 100);
  const fullApps = [...new Set(full.map((task) => task.meta.app))];
  assert.equal(fullApps.length, 9);
  assert.deepEqual([...fullApps].sort(), [...APPSIM_APP_ORDER].sort());
  const expectedCounts = Object.fromEntries(
    APPSIM_APP_ORDER.map((app) => [app, (FULL_CLEAN_100_MAP[app] ?? []).length]),
  );
  for (const app of APPSIM_APP_ORDER) {
    const tasks = full.filter((task) => task.meta.app === app);
    assert.equal(tasks.length, expectedCounts[app]);
    assert.deepEqual(
      tasks.map((task) => task.meta.taskIndex),
      FULL_CLEAN_100_MAP[app],
    );
  }
  assert.equal(full.filter((task) => blacklist.has(`${task.meta.app}:${task.meta.taskIndex}`)).length, 0);

  assert.deepEqual(Object.keys(APPSIM_APPS).sort(), [...APPSIM_APP_ORDER].sort());
  for (const app of APPSIM_APP_ORDER) {
    const meta = APPSIM_APPS[app];
    assert.match(
      meta.downloadUrl,
      /^https:\/\/github\.com\/Acrab-Agentic-Labs\/[A-Za-z0-9._-]+\/releases\/download\/[^/]+\/[^/]+$/,
    );
    assert.equal(new URL(meta.downloadUrl).protocol, "https:");
    assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  }
});

test("evals/run.mjs --list and both suite dry-runs emit valid JSON contracts", async () => {
  const listRun = await execFileAsync(process.execPath, [RUN_SCRIPT, "--list"], {
    cwd: REPO_ROOT,
    maxBuffer: 2_000_000,
  });
  const listed = JSON.parse(listRun.stdout);
  assert.ok(Array.isArray(listed.suites));
  assert.equal(listed.suites.length, 2);
  const byId = new Map(listed.suites.map((suite) => [suite.id, suite]));
  for (const id of ["webarena-shopping-admin", "appsim"]) {
    const suite = byId.get(id);
    assert.ok(suite);
    assert.equal(suite.available, true);
    assert.deepEqual(Object.keys(suite.presets).sort().includes("curated"), true);
    assert.deepEqual(Object.keys(suite.presets).sort().includes("full"), true);
    assert.equal(suite.capabilities.prepareTask, true);
  }
  assert.equal(byId.get("webarena-shopping-admin").targetKind, "web");
  assert.equal(byId.get("appsim").targetKind, "android");

  for (const [suiteId, expectedTotal] of [
    ["webarena-shopping-admin", 18],
    ["appsim", 18],
  ]) {
    const run = await execFileAsync(
      process.execPath,
      [RUN_SCRIPT, "--suite", suiteId, "--preset", "curated", "--dry-run"],
      { cwd: REPO_ROOT, maxBuffer: 2_000_000 },
    );
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.suiteId, suiteId);
    assert.equal(plan.preset, "curated");
    assert.equal(plan.total, expectedTotal);
    assert.equal(plan.tasks.length, expectedTotal);
    assert.ok(plan.tasks.every((task) => typeof task.id === "string" && task.id.length > 0));
    assert.ok(plan.tasks.every((task) => task.track === "official" || task.track === "e2e_mechanics"));
  }
});

test("evals source contains zero legacy scratch-path hardcoding", async () => {
  const needle = ["/tmp", "eval-explore"].join("-");
  async function walk(dir, files = []) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__" || entry.name === "node_modules") continue;
        await walk(full, files);
      } else if (/\.(?:mjs|js|ts|py)$/.test(entry.name)) {
        files.push(full);
      }
    }
    return files;
  }
  const files = [
    RUN_SCRIPT,
    ...(await walk(path.join(EVALS_DIR, "sdk"))),
    ...(await walk(path.join(EVALS_DIR, "suites"))),
  ];
  const offenders = [];
  for (const file of files) {
    const content = await fsp.readFile(file, "utf8");
    if (content.includes(needle)) offenders.push(path.relative(REPO_ROOT, file));
  }
  assert.deepEqual(offenders, []);
});
