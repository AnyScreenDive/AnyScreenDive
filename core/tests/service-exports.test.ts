import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import * as sqlite from "node:sqlite";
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

test("one-shot image-ops worker exits naturally after workerData response", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "asd-image-ops-worker-"));
  try {
    const dbPath = path.join(tmp, "Cookies");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version','24'); CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER);");
    db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)").run(".example.test", "sid", "ok", Buffer.alloc(0), "/", 0, 1, 1, 0, 1);
    db.close();
    const worker = new Worker(new URL("../src/services/image-ops-worker.ts", import.meta.url), {
      workerData: { op: "read_cookies_sqlite", dbPath },
    });
    const messages: unknown[] = [];
    worker.on("message", (message: unknown) => messages.push(message));
    const [code] = await once(worker, "exit", { signal: AbortSignal.timeout(5_000) });
    assert.equal(code, 0);
    assert.equal(messages.length, 1);
    const result = messages[0] as { ok: boolean; dbVersion?: number; rows?: Array<{ plainValue: string }> };
    assert.equal(result.ok, true);
    assert.equal(result.dbVersion, 24);
    assert.equal(result.rows?.[0]?.plainValue, "ok");
  } finally {
    await rm(tmp, { recursive: true, force: true });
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
