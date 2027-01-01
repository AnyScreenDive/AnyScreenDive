import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { recordSkydiveReview, assertWriteRetryAllowed } from "../src/skydive/run-review.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pythonPath = path.join(repoRoot, "skydive", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const hasPython = await access(pythonPath).then(() => true, () => false);

test("Skydive writes the review and reloads the updated run card", { skip: !hasPython }, async () => {
  const runsDir = await mkdtemp(path.join(os.tmpdir(), "asd-review-"));
  try {
    const dir = path.join(runsDir, "run-fixture");
    await mkdir(dir);
    const summaryPath = path.join(dir, "summary.json");
    await writeFile(summaryPath, JSON.stringify({
      run_id: "run-fixture", platform: "web", case_name: "Fixture", ok: false, outcome: "fail",
      has_write_action: true, total_stages: 1, stages: [{ stage_index: 1, goal: "Check fixture", status: "fail" }],
    }));
    await assert.rejects(assertWriteRetryAllowed(runsDir, "run-fixture"));
    await assertWriteRetryAllowed(runsDir, "run-fixture", true);
    const result = await recordSkydiveReview({
      runsDir, repoRoot, pythonPath,
      input: {
        runId: "run-fixture", verdict: "override_pass", summary: "Fixture verified",
        stages: [{ stage_index: 1, final_passed: true, disposition: "override_pass" }],
      },
    });
    assert.equal(result.outcome, "pass");
    assert.equal((result.card as { status: string }).status, "passed");
    assert.equal(JSON.parse(await readFile(summaryPath, "utf8")).outcome, "pass");
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});
