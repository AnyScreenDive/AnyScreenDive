import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PLAYWRIGHT_MIRROR_CANDIDATES,
  parseMissingSharedLibs,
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
});
