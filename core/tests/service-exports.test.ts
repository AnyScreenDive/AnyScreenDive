import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { extractZipInWorker } from "@anyscreendive/core/services";
import { zipSync } from "fflate";

test("public services can be imported inside an independent worker", async () => {
  const services = import.meta.resolve("@anyscreendive/core/services");
  const worker = new Worker(
    `
      const { parentPort } = require("node:worker_threads");
      import(${JSON.stringify(services)}).then((services) => parentPort.postMessage(
        [
          "fetchWithRetry", "StorageBreakdownService", "ChromeCookieImporter",
          "runImageOpsWorker", "handleImageOpsRequest", "extractZipInWorker",
          "InstalledSkillStore", "extractSkillZipSafe",
        ].map((name) => typeof services[name]),
      ));
    `,
    { eval: true, workerData: { fixture: true } },
  );
  try {
    const messages: unknown[] = [];
    worker.on("message", (message: unknown) => messages.push(message));
    const [code] = await once(worker, "exit", { signal: AbortSignal.timeout(5_000) });
    assert.equal(code, 0);
    assert.deepEqual(messages, [Array<string>(8).fill("function")]);
  } finally {
    await worker.terminate();
  }
});

test("public extractZipInWorker extracts a skill archive", async () => {
  const dest = await mkdtemp(path.join(os.tmpdir(), "asd-service-exports-"));
  try {
    const markdown = "# Fixture skill\n";
    const result = await extractZipInWorker(zipSync({ "SKILL.md": Buffer.from(markdown) }), dest);
    assert.equal(result.entryCount, 1);
    assert.equal(await readFile(path.join(dest, "SKILL.md"), "utf8"), markdown);
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});
