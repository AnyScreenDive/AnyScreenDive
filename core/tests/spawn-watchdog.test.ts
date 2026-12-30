import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PARENT_WATCHDOG_ENV } from "@anyscreendive/protocol";
import { detectWakeJump, isIgnoredNetworkInterface } from "../src/server/host-events.ts";

test("child subprocess exits cleanly within 5s on stdin EOF when watchdog env is set", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-watchdog-"));
  const marker = path.join(dir, "exited.txt");
  const script = [
    `const fs = require("node:fs");`,
    `if (process.env.${PARENT_WATCHDOG_ENV} === "1") {`,
    `  process.stdin.resume();`,
    `  process.stdin.once("end", () => { fs.writeFileSync(${JSON.stringify(marker)}, "eof-exit"); process.exit(0); });`,
    `}`,
    `setInterval(() => {}, 1000);`,
  ].join("\n");

  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["pipe", "ignore", "ignore"],
    env: { ...process.env, [PARENT_WATCHDOG_ENV]: "1" },
  });
  try {
    const startMs = Date.now();
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Child did not exit within 5s after stdin EOF"));
      }, 5_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
    assert.ok(Date.now() - startMs < 5_000);
    assert.equal(await readFile(marker, "utf8"), "eof-exit");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectWakeJump and NIC blacklist filter accurately", () => {
  assert.equal(detectWakeJump({ wallDeltaMs: 10_000, monoDeltaMs: 2_000, pollIntervalMs: 2_000, platform: "darwin" }), 8_000);
  assert.equal(detectWakeJump({ wallDeltaMs: 4_000, monoDeltaMs: 2_000, pollIntervalMs: 2_000, platform: "linux" }), null);
  assert.equal(detectWakeJump({ wallDeltaMs: 10_000, monoDeltaMs: 10_000, pollIntervalMs: 2_000, platform: "win32" }), 8_000);

  for (const ignored of ["lo0", "awdl0", "llw0", "bridge0", "docker0", "veth123", "br-abc", "virbr0", "vmnet8"]) {
    assert.equal(isIgnoredNetworkInterface(ignored), true, `${ignored} should be ignored`);
  }
  assert.equal(isIgnoredNetworkInterface("en0"), false);
});
