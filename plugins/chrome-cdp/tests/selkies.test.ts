import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SELKIES_VERSION,
  SELKIES_WHEELS,
  extractSelkiesWheel,
  getSelkiesRuntimeStatus,
  parsePyPiWheelUrl,
  resolveSelkiesWheelSpec,
} from "../src/selkies-runtime.ts";
import {
  SelkiesFramePump,
  buildSelkiesBasePath,
  buildSelkiesEnv,
  buildSelkiesLaunchArgs,
  resolveSelkiesXdgRuntimeDir,
} from "../src/selkies-session.ts";

describe("Selkies runtime helpers and Wayland launch config", () => {
  it("parses matching PyPI wheel URLs by arch and rejects mismatched SHA-256", async () => {
    const html = `
      <a href="https://files.example.org/selkies-${SELKIES_VERSION}-cp312-cp312-manylinux_2_17_x86_64.whl#sha256=aaa">x64</a>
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

  it("builds loopback-only Wayland Selkies args and keeps XDG_RUNTIME_DIR socket path under SUN_LEN", () => {
    const basePath = buildSelkiesBasePath("chrome-123");
    assert.equal(basePath, "/stream/selkies/chrome-123");
    const args = buildSelkiesLaunchArgs({ port: 43210, basePath, width: 1920, height: 1080 });
    assert.ok(args.includes("--wayland"));
    assert.ok(args.includes("--wm=false"));
    assert.ok(args.includes("--addr=127.0.0.1"));
    assert.ok(args.includes("--port=43210"));
    assert.ok(args.includes("--subfolder=/stream/selkies/chrome-123"));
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

    const env = buildSelkiesEnv("/tmp/asd-sk-test", {});
    assert.equal(env.XDG_RUNTIME_DIR, "/tmp/asd-sk-test");
    assert.equal(env.XCURSOR_THEME, "Adwaita");
    assert.equal(env.XCURSOR_SIZE, "48");

    const shortDir = resolveSelkiesXdgRuntimeDir("/tmp/c1", "c1");
    assert.equal(shortDir, "/tmp/c1/.selkies-xdg");

    const deepDir = "/home/very-long-username/anyscreendive-remote/data/plugins/chrome-cdp/instances/chrome-8c059bfa/user-data";
    const safeDir = resolveSelkiesXdgRuntimeDir(deepDir, "chrome-8c059bfa");
    assert.ok(Buffer.byteLength(path.join(safeDir, "wayland-1"), "utf8") <= 100);
  });

  it("SelkiesFramePump stays idle until started, emits session + frames, coalesces triggerNow, and stops cleanly", async () => {
    let sessions = 0;
    let captures = 0;
    const frames: Array<{ width: number; height: number }> = [];
    const pump = new SelkiesFramePump({
      intervalMs: 80,
      onSession: () => { sessions += 1; },
      onFrame: (_buf, dims) => frames.push(dims),
      capture: async () => {
        captures += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { buf: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), width: 1920, height: 1080 };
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
  });
});
