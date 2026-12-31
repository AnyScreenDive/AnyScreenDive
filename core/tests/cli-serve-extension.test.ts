import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EXIT_OK, resolveRuntimeIdentity, runCli } from "../src/extension.ts";

test("CLI serve starts Core with the supplied extension hooks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-cli-extension-"));
  const identity = resolveRuntimeIdentity({
    appName: "fixture",
    env: {
      ANYSCREENDIVE_DATA_DIR: path.join(root, "data"),
      ANYSCREENDIVE_CONFIG_DIR: path.join(root, "config"),
    },
  });
  let pluginsRegistered = false;
  let onStartup!: (endpoint: { urls: string[]; token: string }) => void;
  const startup = new Promise<{ urls: string[]; token: string }>((resolve) => { onStartup = resolve; });
  const serve = runCli(["serve", "--host", "127.0.0.1", "--port", "0", "--tls", "off", "--json", "--print-token"], {
    identity,
    stdout: (chunk) => onStartup(JSON.parse(chunk)),
    extHooks: {
      registerPlugins() {
        pluginsRegistered = true;
      },
      registerRoutes(app) {
        app.get("/api/v1/fixture", (c) => c.json({ pluginsRegistered }));
      },
    },
  });
  try {
    const endpoint = await Promise.race([
      startup,
      serve.then((code) => { throw new Error(`serve exited before startup (${code})`); }),
    ]);
    const url = new URL("/api/v1/fixture", endpoint.urls[0]);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: AbortSignal.timeout(3_000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { pluginsRegistered: true });
  } finally {
    process.emit("SIGTERM", "SIGTERM");
    try {
      assert.equal(await serve, EXIT_OK);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
