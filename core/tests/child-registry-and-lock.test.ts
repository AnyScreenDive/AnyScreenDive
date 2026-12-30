import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveCorePaths } from "../src/config/paths.ts";
import { ChildRegistry, probeProcessStartToken } from "../src/server/child-registry.ts";
import { startCoreServer } from "../src/server/index.ts";
import { acquireCoreLock } from "../src/server/instance-lock.ts";

test("core.lock prevents concurrent holders and reclaims dead owner locks", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-lock-"));
  const lockPath = path.join(dir, "core.lock");
  try {
    const first = await acquireCoreLock(lockPath);
    assert.equal(first.ok, true);
    if (!first.ok) return;

    const second = await acquireCoreLock(lockPath, { waitTimeoutMs: 100 });
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.reason, "held");

    await first.handle.release();

    // Write a dead PID lock and confirm automatic reclamation.
    await writeFile(lockPath, JSON.stringify({ pid: 999_999, startToken: "dead-owner", startedAt: "2026-01-01T00:00:00Z" }));
    const reclaimed = await acquireCoreLock(lockPath);
    assert.equal(reclaimed.ok, true);
    if (reclaimed.ok) await reclaimed.handle.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ChildRegistry tracks shard with 0o600 and reaps only verified dead-owner orphans", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-child-"));
  const registry = new ChildRegistry(dir);
  const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const unverified = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await registry.init();
    assert.ok(orphan.pid && unverified.pid);
    if (process.platform !== "win32") {
      const mode = (await stat(registry.getShardPath())).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const orphanProbe = await probeProcessStartToken(orphan.pid);
    assert.equal(orphanProbe.status, "alive");
    if (orphanProbe.status !== "alive") return;

    const deadShardPath = path.join(registry.spawnedDir, "999998-dead_token.json");
    await writeFile(
      deadShardPath,
      JSON.stringify({
        ownerPid: 999998,
        ownerStartToken: "dead_token",
        updatedAt: "2026-01-01T00:00:00Z",
        entries: [
          {
            kind: "spawn-provider",
            pid: orphan.pid,
            startToken: orphanProbe.startToken,
            cmdHash: "abc123",
            registeredAt: "2026-01-01T00:00:00Z",
          },
          {
            kind: "spawn-provider",
            pid: unverified.pid,
            startToken: "unknown",
            cmdHash: "def456",
            registeredAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    );

    const report = await registry.reconcileOrphans();
    assert.equal(report.processesTerminated, 1);
    assert.equal(report.unknownSkipped, 1);

    // Unverified PID MUST still be alive (never kill unverified PIDs!).
    const unverifiedCheck = await probeProcessStartToken(unverified.pid);
    assert.equal(unverifiedCheck.status, "alive");

    const deadShardStillKept = await readFile(deadShardPath, "utf8");
    assert.ok(deadShardStillKept.includes("unknown"));
  } finally {
    orphan.kill("SIGKILL");
    unverified.kill("SIGKILL");
    await registry[Symbol.asyncDispose]();
    await rm(dir, { recursive: true, force: true });
  }
});

test("startCoreServer hands over live core.lock gracefully on same dataDir", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-handover-"));
  const dataDir = path.join(dir, "data");
  const cfgDir = path.join(dir, "cfg");
  const first = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "-e",
      [
        `import { resolveCorePaths } from "./src/config/paths.ts";`,
        `import { runStandaloneDaemon } from "./src/server/index.ts";`,
        `const paths = resolveCorePaths({ baseDirs: { data: ${JSON.stringify(dataDir)}, config: ${JSON.stringify(cfgDir)}, cache: ${JSON.stringify(path.join(dir, "cache"))} } });`,
        `await runStandaloneDaemon({ port: 0, paths, loadPlugins: false, acquireLock: true, writeAppControl: true });`,
      ].join("\n"),
    ],
    { cwd: path.resolve(import.meta.dirname, ".."), stdio: "ignore" },
  );

  let second: Awaited<ReturnType<typeof startCoreServer>> | null = null;
  try {
    const ctrlPath = path.join(dataDir, "app-control.json");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const ok = await readFile(ctrlPath, "utf8").then(() => true, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const firstExited = new Promise<number | null>((resolve) => first.once("exit", (c) => resolve(c)));
    const paths = resolveCorePaths({
      baseDirs: { data: dataDir, config: cfgDir, cache: path.join(dir, "cache") },
    });
    second = await startCoreServer({ port: 0, paths, loadPlugins: false, acquireLock: true, writeAppControl: true });
    assert.equal(await firstExited, 0);
    const lockRaw = JSON.parse(await readFile(paths.coreLockFile, "utf8")) as { pid: number };
    assert.equal(lockRaw.pid, process.pid);
  } finally {
    first.kill("SIGKILL");
    await second?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
