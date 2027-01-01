import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdbClient } from "../src/adb.ts";

describe("AdbClient forward cleanup concurrency", () => {
  it("cleanupStaleForwards preserves concurrently tracked forwards using real subprocess execution", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "asd-adb-fwd-"));
    const forwardsFile = path.join(dir, "active-forwards.json");
    const fakeAdb = path.join(dir, "fake-adb.sh");
    await writeFile(forwardsFile, JSON.stringify({ forwards: [{ serial: "dev-old", port: 27100 }] }), "utf8");
    await writeFile(fakeAdb, "#!/bin/sh\nsleep 0.08\nexit 0\n", { encoding: "utf8", mode: 0o755 });
    const adb = new AdbClient(dir, { adbPath: fakeAdb });
    try {
      const cleanupPromise = adb.cleanupStaleForwards();
      await new Promise((r) => setTimeout(r, 20));
      await adb.trackForward("dev-new", 27200);
      await cleanupPromise;

      const persisted = JSON.parse(await readFile(forwardsFile, "utf8")) as {
        forwards: Array<{ serial: string; port: number }>;
      };
      assert.ok(
        persisted.forwards.some((f) => f.serial === "dev-new" && f.port === 27200),
        `Expected concurrently tracked forward dev-new:27200 to survive cleanup, got ${JSON.stringify(persisted)}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
