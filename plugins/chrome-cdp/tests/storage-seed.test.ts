import assert from "node:assert/strict";
import vm from "node:vm";
import { describe, it } from "node:test";
import {
  buildStorageSeedScript,
  normalizeStorageOrigin,
  normalizeStorageSeed,
} from "../src/storage-seed.ts";

describe("storage seed normalization and script", () => {
  it("normalizes origins, deduplicates entries, and ignores invalid origins", () => {
    assert.equal(normalizeStorageOrigin(" HTTPS://App.Example.Test/path "), "https://app.example.test");
    assert.equal(normalizeStorageOrigin("file:///etc/passwd"), null);
    assert.equal(normalizeStorageOrigin("not-a-url"), null);
    const seed = normalizeStorageSeed(
      [
        {
          origin: "https://app.example.test/",
          localStorage: [
            { name: "token", value: "first" },
            { name: "token", value: "second" },
            { name: " ", value: "skip" },
          ],
        },
        { origin: "ftp://bad.example.test", localStorage: [{ name: "x", value: "1" }] },
      ],
      ["https://app.example.test/dashboard", "https://other.example.test"],
    );
    assert.deepEqual(seed.origins, [
      { origin: "https://app.example.test", localStorage: [{ name: "token", value: "second" }] },
    ]);
    assert.deepEqual(seed.clearOrigins, [
      "https://app.example.test",
      "https://other.example.test",
    ]);
    assert.equal(seed.entriesCount, 1);
    assert.equal(seed.skippedOrigins, 1);
  });

  it("seeds matching origin on first load and preserves later app updates", () => {
    const seed = normalizeStorageSeed([
      {
        origin: "https://app.example.test",
        localStorage: [
          { name: "token", value: "seed" },
          { name: "profile", value: '{"name":"测试"}' },
        ],
      },
    ]);
    const script = buildStorageSeedScript(seed, "test");
    assert.ok(script);
    const storage = new Map<string, string>();
    const session = new Map<string, string>();
    const context = {
      location: { origin: "https://app.example.test" },
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
      sessionStorage: {
        getItem: (key: string) => session.get(key) ?? null,
        setItem: (key: string, value: string) => session.set(key, value),
        clear: () => session.clear(),
      },
    };
    vm.runInNewContext(script, context);
    assert.equal(storage.get("token"), "seed");
    assert.equal(storage.get("profile"), '{"name":"测试"}');
    storage.set("token", "updated");
    vm.runInNewContext(script, context);
    assert.equal(storage.get("token"), "updated");
    session.set("stale-session", "old");
    const nextScript = buildStorageSeedScript(seed, "next");
    assert.ok(nextScript);
    vm.runInNewContext(nextScript, context);
    assert.equal(session.get("stale-session"), undefined);
    assert.equal(storage.get("token"), "seed");
    const clearOnly = buildStorageSeedScript(normalizeStorageSeed([], ["https://app.example.test"]), "clear");
    assert.ok(clearOnly);
    session.set("stale-session", "old");
    vm.runInNewContext(clearOnly, context);
    assert.equal(session.get("stale-session"), undefined);
  });
});
