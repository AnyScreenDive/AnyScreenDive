import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedupeAndNormalizeCookies, importCookiesInBatches, type CdpCookieInput } from "../src/cookie-import.ts";

describe("chrome-cdp cookie dedupe and batch import", () => {
  it("dedupes by scope, path, name, and partitionKey while filtering invalid entries", () => {
    const raw: CdpCookieInput[] = [
      { name: "sid", value: "old", domain: ".Example.COM", path: "/", secure: true },
      { name: "sid", value: "new", domain: ".example.com", path: "/", secure: true, httpOnly: true },
      { name: "sid", value: "part", domain: ".example.com", path: "/", secure: true, partitionKey: { topLevelSite: "https://site.example", hasCrossSiteAncestor: false } },
      { name: "insecure_none", value: "1", url: "http://example.com/", sameSite: "None", secure: false },
      { name: "", value: "bad", domain: ".example.com" },
      { name: "bad_scheme", value: "1", url: "javascript:alert(1)" },
    ];
    const { cookies, skippedCount } = dedupeAndNormalizeCookies(raw);
    assert.equal(skippedCount, 2);
    assert.equal(cookies.length, 3);
    assert.equal(cookies.find((c) => c.name === "sid" && !c.partitionKey)?.value, "new");
    assert.equal(cookies.find((c) => c.name === "sid" && c.partitionKey)?.value, "part");
    assert.equal(cookies.find((c) => c.name === "insecure_none")?.sameSite, undefined);
  });

  it("imports large cookie lists in batches of 500 via Network.setCookies", async () => {
    const batchSizes: number[] = [];
    const fakeClient = {
      Network: {
        async setCookies({ cookies }: { cookies: unknown[] }) {
          batchSizes.push(cookies.length);
        },
        async setCookie() {
          return { success: true };
        },
      },
    };
    const items: CdpCookieInput[] = Array.from({ length: 1_205 }, (_, i) => ({
      name: `c_${i}`,
      value: `v_${i}`,
      domain: ".example.test",
      path: "/",
      secure: true,
    }));
    const res = await importCookiesInBatches(fakeClient as never, items);
    assert.deepEqual(batchSizes, [500, 500, 205]);
    assert.deepEqual(res, { importedCount: 1_205, skippedCount: 0 });
  });
});
