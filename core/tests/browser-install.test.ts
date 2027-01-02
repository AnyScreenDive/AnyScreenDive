import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  PLAYWRIGHT_MIRROR_CANDIDATES,
  parseMissingSharedLibs,
  probeMirrorReachability,
  rankMirrorsByThroughput,
  resolveMirrorOverrideOrProbe,
  resolveSiblingNpxCommand,
  type MirrorProbeResult,
} from "../src/cli/commands/browser.ts";

describe("browser install mirror selection", () => {
  it("resolves sibling npx next to node execPath or falls back to bare npx", () => {
    const resolved = resolveSiblingNpxCommand(process.platform, process.execPath);
    assert.ok(resolved.npxCmd.length > 0);
    const missing = resolveSiblingNpxCommand("linux", "/nonexistent-node-dir/bin/node");
    assert.deepEqual(missing, { npxCmd: "npx", binDir: null });
  });

  it("parses, deduplicates, and sorts missing shared libraries from ldd output", () => {
    const sample = [
      "\tlinux-vdso.so.1 (0x00007fff12345000)",
      "\tlibnspr4.so => not found",
      "\tlibnss3.so => /lib/x86_64-linux-gnu/libnss3.so (0x00007f00)",
      "\tlibgbm.so.1 => not found",
      "\tlibnspr4.so => not found",
      "\tlibatk-1.0.so.0 => not found",
    ].join("\n");
    assert.deepEqual(parseMissingSharedLibs(sample), ["libatk-1.0.so.0", "libgbm.so.1", "libnspr4.so"]);
    assert.deepEqual(parseMissingSharedLibs("\tlinux-vdso.so.1 (0x0)\n"), []);
  });

  it("ranks healthy mirrors by descending throughput and breaks ties by lower latency", () => {
    const ranked = rankMirrorsByThroughput([
      { url: "https://a.example", ok: true, status: 206, bytes: 1000, elapsedMs: 500, bytesPerSec: 200_000 },
      { url: "https://dead.example", ok: false, status: 0, bytes: 0, elapsedMs: 4000, bytesPerSec: 0 },
      { url: "https://b.example", ok: true, status: 206, bytes: 1000, elapsedMs: 250, bytesPerSec: 550_000 },
      { url: "https://c.example", ok: true, status: 206, bytes: 1000, elapsedMs: 180, bytesPerSec: 550_000 },
    ]);
    assert.deepEqual(
      ranked.map((r) => r.url),
      ["https://c.example", "https://b.example", "https://a.example"],
    );
  });

  it("honors explicit env override without probing candidates", async () => {
    let probed = 0;
    const sel = await resolveMirrorOverrideOrProbe({
      label: "Playwright CDN",
      envValue: "https://custom-mirror.example/pw///",
      envHint: "PLAYWRIGHT_DOWNLOAD_HOST",
      candidates: PLAYWRIGHT_MIRROR_CANDIDATES,
      probe: async (url) => {
        probed += 1;
        return { url, ok: true, status: 206, bytes: 1024, elapsedMs: 100, bytesPerSec: 10_240 };
      },
    });
    assert.equal(sel.fromEnv, true);
    assert.equal(sel.selected, "https://custom-mirror.example/pw");
    assert.equal(probed, 0);
  });

  it("selects fastest probed mirror and throws clear error when all mirrors fail", async () => {
    const sel = await resolveMirrorOverrideOrProbe({
      label: "Playwright CDN",
      envHint: "PLAYWRIGHT_DOWNLOAD_HOST",
      candidates: PLAYWRIGHT_MIRROR_CANDIDATES,
      probe: async (url): Promise<MirrorProbeResult> => {
        const bps = url.includes("npmmirror") ? 550_000 : url.includes("azureedge") ? 477_000 : 208_000;
        return { url, ok: true, status: 206, bytes: 262_144, elapsedMs: 500, bytesPerSec: bps };
      },
    });
    assert.equal(sel.fromEnv, false);
    assert.equal(sel.selected, "https://npmmirror.com/mirrors/playwright");

    await assert.rejects(
      () =>
        resolveMirrorOverrideOrProbe({
          label: "Playwright CDN",
          envHint: "PLAYWRIGHT_DOWNLOAD_HOST",
          candidates: PLAYWRIGHT_MIRROR_CANDIDATES,
          probe: async (url) => ({ url, ok: false, status: 0, bytes: 0, elapsedMs: 4500, bytesPerSec: 0 }),
        }),
      /No reachable Playwright CDN mirror found.*PLAYWRIGHT_DOWNLOAD_HOST/,
    );
  });

  it("falls back to default mirror when fallbackOnProbeFailure is enabled and probes CDN reachability across HTTP codes", async () => {
    const fallbackSel = await resolveMirrorOverrideOrProbe({
      label: "Playwright CDN",
      envHint: "PLAYWRIGHT_DOWNLOAD_HOST",
      candidates: PLAYWRIGHT_MIRROR_CANDIDATES,
      probe: async (url) => ({ url, ok: false, status: 0, bytes: 0, elapsedMs: 100, bytesPerSec: 0 }),
      fallbackOnProbeFailure: true,
    });
    assert.equal(fallbackSel.selected, "https://cdn.playwright.dev");
    assert.equal(fallbackSel.fromEnv, false);
    assert.equal(fallbackSel.usedFallback, true);
    assert.deepEqual(fallbackSel.probes, []);

    const server = http.createServer((req, res) => {
      if (req.url === "/edge-400/") {
        res.statusCode = 400;
        res.end();
        return;
      }
      if (req.url === "/head-405/") {
        if (req.method === "HEAD") {
          res.statusCode = 405;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.end("ok");
        return;
      }
      res.statusCode = req.url === "/rate-429/" ? 429 : 502;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const base = `http://127.0.0.1:${port}`;
      const edge400 = await probeMirrorReachability(`${base}/edge-400`);
      assert.equal(edge400.ok, true);
      assert.equal(edge400.status, 400);
      assert.ok(edge400.bytesPerSec > 0);

      const head405 = await probeMirrorReachability(`${base}/head-405`);
      assert.equal(head405.ok, true);
      assert.equal(head405.status, 200);

      const rate429 = await probeMirrorReachability(`${base}/rate-429`);
      assert.equal(rate429.ok, false);
      assert.equal(rate429.status, 429);

      const bad502 = await probeMirrorReachability(`${base}/bad-502`);
      assert.equal(bad502.ok, false);
      assert.equal(bad502.status, 502);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
