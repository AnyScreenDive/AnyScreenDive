import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  hasExactSelkiesSubfolderArg,
  stripSensitiveEnv,
} from "../src/process-safety.ts";
import {
  INVALID_SELKIES_BIN_ERROR,
  SELKIES_VERSION,
  SELKIES_WHEELS,
  ensureSelkiesBinary,
  extractSelkiesWheel,
  getSelkiesRuntimeStatus,
  parsePyPiWheelUrl,
  resolveCachedOrEnvSelkiesBinary,
  resolveSelkiesWheelSpec,
  sanitizeSelkiesError,
  sweepStaleSelkiesTemps,
} from "../src/selkies-runtime.ts";
import {
  SelkiesFramePump,
  buildSelkiesBasePath,
  buildSelkiesBridgeHeadScript,
  buildSelkiesEnv,
  buildSelkiesLaunchArgs,
  resolveSelkiesXdgRuntimeDir,
  runSelkiesResize,
  runSelkiesResizeWithRetry,
} from "../src/selkies-session.ts";

describe("Selkies runtime helpers and Wayland launch config", () => {
  it("prefers #sha256 match, enforces http/https scheme, and rejects mismatched SHA-256", async () => {
    const html = `
      <a href="ftp://files.example.org/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_17_x86_64.whl#sha256=${SELKIES_WHEELS.x64.sha256}">bad-scheme</a>
      <a href="https://files.example.org/selkies-${SELKIES_VERSION}-cp311-cp311-manylinux_2_17_x86_64.whl#sha256=aaa">wrong-abi</a>
      <a href="https://files.example.org/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_17_x86_64.whl#sha256=${SELKIES_WHEELS.x64.sha256}">exact-x64</a>
      <a href="../../packages/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_28_aarch64.whl#sha256=bbb">arm64</a>
    `;
    const x64Url = parsePyPiWheelUrl(html, "https://pypi.org/simple/selkies/", SELKIES_WHEELS.x64);
    assert.equal(x64Url, `https://files.example.org/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_17_x86_64.whl`);
    const armUrl = parsePyPiWheelUrl(html, "https://pypi.org/simple/selkies/", SELKIES_WHEELS.arm64);
    assert.equal(armUrl, `https://pypi.org/packages/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_28_aarch64.whl`);
    assert.equal(resolveSelkiesWheelSpec("riscv64"), null);
    assert.equal(getSelkiesRuntimeStatus("/tmp/asd-no-selkies", { ANYSCREENDIVE_CHROME_STREAM_BACKEND: "screencast" }, "linux").state, "disabled");
    assert.equal(getSelkiesRuntimeStatus("/tmp/asd-no-selkies", {}, "darwin").state, "disabled");

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-selkies-test-"));
    try {
      const dummy = path.join(tmp, "bad.whl");
      await fs.writeFile(dummy, "not-a-wheel");
      await assert.rejects(
        () => extractSelkiesWheel(dummy, path.join(tmp, "out"), "0".repeat(64)),
        /SHA-256 mismatch/,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when ANYSCREENDIVE_SELKIES_BIN is missing or non-executable", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-selkies-bin-"));
    try {
      const missing = path.join(tmp, "missing-selkies");
      const missingEnv = { ANYSCREENDIVE_SELKIES_BIN: missing };
      assert.equal(resolveCachedOrEnvSelkiesBinary(tmp, missingEnv, "linux"), null);
      const missingStatus = getSelkiesRuntimeStatus(tmp, missingEnv, "linux");
      assert.equal(missingStatus.state, "unavailable");
      assert.equal(missingStatus.error, INVALID_SELKIES_BIN_ERROR);
      assert.equal(await ensureSelkiesBinary({ dataDir: tmp, env: missingEnv, platform: "linux", arch: "x64" }), null);

      const nonExec = path.join(tmp, "non-exec-selkies");
      await fs.writeFile(nonExec, "#!/bin/sh\n", { mode: 0o644 });
      const nonExecEnv = { ANYSCREENDIVE_SELKIES_BIN: nonExec };
      assert.equal(resolveCachedOrEnvSelkiesBinary(tmp, nonExecEnv, "linux"), null);
      assert.equal(getSelkiesRuntimeStatus(tmp, nonExecEnv, "linux").state, "unavailable");
      assert.equal(await ensureSelkiesBinary({ dataDir: tmp, env: nonExecEnv, platform: "linux", arch: "x64" }), null);

      await fs.chmod(nonExec, 0o755);
      assert.equal(resolveCachedOrEnvSelkiesBinary(tmp, nonExecEnv, "linux"), nonExec);
      assert.equal(getSelkiesRuntimeStatus(tmp, nonExecEnv, "linux").state, "ready");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces install failure cooldown and sanitizes exposed liveViewError", async () => {
    assert.equal(
      sanitizeSelkiesError("Failed at https://user:secret@mirror.example.org/simple/selkies/?token=xyz#h for /home/alice/.cache/foo.whl stderr: Traceback line"),
      "Failed at https://mirror.example.org for [path] [stderr omitted]",
    );

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-selkies-cooldown-"));
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      if (req.url === "/selkies/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<a href="/selkies-${SELKIES_VERSION}-cp312-cp312-${SELKIES_WHEELS.x64.filenameTag}.whl#sha256=${SELKIES_WHEELS.x64.sha256}">bad</a>`);
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("corrupt-wheel");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const env = { ANYSCREENDIVE_PYPI_INDEX_URL: `http://127.0.0.1:${addr.port}` };
    try {
      await assert.rejects(
        () => ensureSelkiesBinary({ dataDir: tmp, env, platform: "linux", arch: "x64" }),
        /SHA-256 mismatch/,
      );
      const hitsAfterFirst = hits;
      assert.ok(hitsAfterFirst >= 2);
      const status = getSelkiesRuntimeStatus(tmp, env, "linux");
      assert.equal(status.state, "unavailable");
      assert.ok(status.error && !status.error.includes(tmp));

      // Second call within 60s cooldown must fail immediately without re-hitting index.
      await assert.rejects(
        () => ensureSelkiesBinary({ dataDir: tmp, env, platform: "linux", arch: "x64" }),
        /SHA-256 mismatch/,
      );
      assert.equal(hits, hitsAfterFirst);

      // Stale temp sweep removes dead-PID staging artifacts only.
      const runtimesDir = path.join(tmp, "runtimes");
      const deadTmp = path.join(runtimesDir, `selkies-${SELKIES_VERSION}.tmp-999999-1`);
      const liveTmp = path.join(runtimesDir, `selkies-${SELKIES_VERSION}.tmp-${process.pid}-1`);
      await fs.mkdir(deadTmp, { recursive: true });
      await fs.mkdir(liveTmp, { recursive: true });
      await sweepStaleSelkiesTemps(tmp);
      await assert.rejects(() => fs.stat(deadTmp));
      assert.ok((await fs.stat(liveTmp)).isDirectory());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("handles runSelkiesResize None result, retries across transient failures, matches exact subfolder, and strips secrets", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-selkies-resize-"));
    try {
      const counterFile = path.join(tmp, "count");
      const fakeBin = path.join(tmp, "fake-selkies");
      await fs.writeFile(
        fakeBin,
        `#!/usr/bin/env node
const fs = require("node:fs");
const f = ${JSON.stringify(counterFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
fs.writeFileSync(f, String(n + 1));
if (n < 2) { process.stdout.write("None\\n"); process.exit(0); }
process.stdout.write("(1440, 900)\\n");
`,
        { mode: 0o755 },
      );
      assert.equal(await runSelkiesResize(fakeBin, tmp, "wayland-1", 1440, 900), false);
      const ok = await runSelkiesResizeWithRetry(
        () => runSelkiesResize(fakeBin, tmp, "wayland-1", 1440, 900),
        { retryWindowMs: 2_000, backoffMs: 25 },
      );
      assert.equal(ok, true);
      assert.equal(Number(await fs.readFile(counterFile, "utf8")), 3);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }

    assert.equal(hasExactSelkiesSubfolderArg("selkies --subfolder=/stream/live/chrome-cdp/chrome-1 --port=8080", "chrome-1"), true);
    assert.equal(hasExactSelkiesSubfolderArg("selkies --subfolder=/stream/live/chrome-cdp/chrome-10 --port=8080", "chrome-1"), false);
    assert.equal(hasExactSelkiesSubfolderArg("selkies --subfolder=/stream/live/chrome-cdp/chrome-1", "chrome-1"), true);
    assert.equal(hasExactSelkiesSubfolderArg("selkies --subfolder=/stream/selkies/chrome-1 --port=8080", "chrome-1"), false);
    assert.equal(
      hasExactSelkiesSubfolderArg("selkies --subfolder=/stream/selkies/chrome-1 --port=8080", "chrome-1", { allowLegacy: true }),
      true,
    );

    const cleanEnv = stripSensitiveEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DISPLAY: ":0",
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: "localhost,127.0.0.1",
      ANYSCREENDIVE_ADMIN_TOKEN: "secret",
      OPENAI_API_KEY: "sk-secret",
      MY_APP_SECRET: "s",
    });
    assert.equal(cleanEnv.PATH, "/usr/bin");
    assert.equal(cleanEnv.HOME, "/home/u");
    assert.equal(cleanEnv.LANG, "en_US.UTF-8");
    assert.equal(cleanEnv.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(cleanEnv.DISPLAY, ":0");
    assert.equal(cleanEnv.HTTPS_PROXY, "http://proxy:8080");
    assert.equal(cleanEnv.NO_PROXY, "localhost,127.0.0.1");
    assert.equal(cleanEnv.ANYSCREENDIVE_ADMIN_TOKEN, undefined);
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
    assert.equal(cleanEnv.MY_APP_SECRET, undefined);
  });

  it("builds loopback-only Wayland Selkies args and keeps XDG_RUNTIME_DIR socket path under SUN_LEN", () => {
    const basePath = buildSelkiesBasePath("chrome-123");
    assert.equal(basePath, "/stream/live/chrome-cdp/chrome-123");
    const args = buildSelkiesLaunchArgs({ port: 43210, basePath, width: 1920, height: 1080 });
    assert.ok(args.includes("--wayland"));
    assert.ok(args.includes("--wm=false"));
    assert.ok(args.includes("--addr=127.0.0.1"));
    assert.ok(args.includes("--port=43210"));
    assert.ok(args.includes("--subfolder=/stream/live/chrome-cdp/chrome-123"));
    assert.ok(args.includes("--enable-basic-auth=false"));
    assert.ok(args.includes("--ui-show-sidebar=false"));
    assert.ok(args.includes("--use-css-scaling=true"));
    assert.ok(args.includes("--enable-resize=true"));
    assert.ok(
      !args.some((a) => a.startsWith("--manual-resolution=") || a.startsWith("--manual-width=") || a.startsWith("--manual-height=")),
    );
    assert.ok(args.includes("--scaling-dpi=96"));
    assert.ok(args.includes("--cursor-size=48"));
    assert.ok(args.includes("--video-lossless-still=true"));
    assert.ok(args.includes("--video-fullcolor=true"));

    const env = buildSelkiesEnv("/tmp/asd-sk-test", { PATH: "/usr/bin", ANYSCREENDIVE_TOKEN: "drop-me" });
    assert.equal(env.XDG_RUNTIME_DIR, "/tmp/asd-sk-test");
    assert.equal(env.XCURSOR_THEME, "Adwaita");
    assert.equal(env.XCURSOR_SIZE, "48");
    assert.equal(env.ANYSCREENDIVE_TOKEN, undefined);

    const shortDir = resolveSelkiesXdgRuntimeDir("/tmp/c1", "c1");
    assert.equal(shortDir, "/tmp/c1/.selkies-xdg");

    const bridge = buildSelkiesBridgeHeadScript(1441, 901);
    assert.ok(bridge.startsWith("<script>"));
    assert.ok(bridge.includes("var w=1442,h=902;"));
    assert.ok(bridge.includes("osp:live-view-resize"));
    assert.ok(bridge.includes("setManualResolution"));

    const deepDir = "/home/very-long-username/anyscreendive-remote/data/plugins/chrome-cdp/instances/chrome-8c059bfa/user-data";
    const safeDir = resolveSelkiesXdgRuntimeDir(deepDir, "chrome-8c059bfa");
    assert.ok(Buffer.byteLength(path.join(safeDir, "wayland-1"), "utf8") <= 107);
  });

  it("SelkiesFramePump stays idle until started, emits session + frames, coalesces triggerNow, and stops cleanly", async () => {
    let sessions = 0;
    let captures = 0;
    const frames: Array<{ width: number; height: number; generation?: number }> = [];
    const pump = new SelkiesFramePump({
      intervalMs: 80,
      onSession: () => { sessions += 1; },
      onFrame: (_buf, dims) => frames.push(dims),
      capture: async () => {
        captures += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { buf: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), width: 1920, height: 1080, generation: 2 };
      },
    });
    pump.triggerNow();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sessions, 0);
    assert.equal(captures, 0);

    pump.start();
    pump.triggerNow();
    pump.triggerNow();
    await new Promise((r) => setTimeout(r, 150));
    const countBeforeStop = captures;
    pump.stop();
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(sessions, 1);
    assert.ok(countBeforeStop >= 2, `Expected >=2 captures, got ${countBeforeStop}`);
    assert.equal(captures, countBeforeStop);
    assert.equal(frames[0]?.width, 1920);
    assert.equal(frames[0]?.height, 1080);
    assert.equal(frames[0]?.generation, 2);
  });
});
