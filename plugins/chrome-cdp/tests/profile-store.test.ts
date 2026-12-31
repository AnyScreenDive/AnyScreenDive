import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BUILTIN_BLANK_PROFILE_ID,
  BrowserProfileStore,
  discoverHostChromeInstanceProfiles,
  formatUniqueBrowserName,
  readAvatarDataUrl,
} from "../src/profile-store.ts";

// Minimal valid 1x1 PNG (68 bytes).
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

describe("BrowserProfileStore and host discovery", () => {
  it("persists imported profiles with 0o600 cookies.json, idempotently upserts, and deletes cleanly", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-prof-store-"));
    try {
      const store = new BrowserProfileStore(path.join(tmp, "profiles"));
      const first = await store.importProfiles([
        {
          name: "work.example",
          directoryName: "Default",
          accountEmail: "dev@work.example",
          avatarDataUrl: TINY_PNG_DATA_URL,
          sourceHost: "mac-studio.local",
          cookies: [
            { name: "sid", value: "v1", domain: ".work.example", secure: true, httpOnly: true },
            { name: "", value: "bad", domain: ".work.example" },
          ],
        },
        {
          name: "studio",
          directoryName: "Profile 1",
          sourceHost: "mac-studio.local",
          cookies: [{ name: "pref", value: "dark", url: "https://studio.example/" }],
        },
      ]);
      assert.equal(first.ok, true);
      assert.equal(first.profiles.length, 2);
      assert.equal(first.importedCount, 2);
      assert.equal(first.skippedCount, 1);

      const workId = first.profiles[0]!.id;
      if (process.platform !== "win32") {
        const stat = await fs.stat(path.join(tmp, "profiles", workId, "cookies.json"));
        assert.equal(stat.mode & 0o777, 0o600);
      }

      // Idempotent overwrite by (sourceHost, directoryName) — no duplicates.
      const second = await store.importProfiles([
        {
          name: "work.example",
          directoryName: "Default",
          sourceHost: "MAC-STUDIO.LOCAL",
          cookies: [{ name: "sid", value: "v2", domain: ".work.example", secure: true, httpOnly: true }],
        },
      ]);
      assert.equal(second.profiles[0]!.id, workId);
      assert.equal(second.profiles[0]!.avatarDataUrl, TINY_PNG_DATA_URL);
      const listed = await store.listProfiles();
      assert.equal(listed.profiles.filter((p) => p.source === "imported").length, 2);
      const reloaded = await store.readImportedCookies(workId);
      assert.equal(reloaded[0]?.value, "v2");

      await assert.rejects(() => store.deleteProfile("host:Default"), /cannot be deleted/);
      await assert.rejects(() => store.deleteProfile(BUILTIN_BLANK_PROFILE_ID), /cannot be deleted/);
      await store.deleteProfile(workId);
      const afterDel = await store.listProfiles();
      assert.equal(afterDel.profiles.filter((p) => p.source === "imported").length, 1);
      assert.equal(afterDel.profiles.at(-1)?.id, BUILTIN_BLANK_PROFILE_ID);
      assert.equal(afterDel.profiles.at(-1)?.source, "builtin");
      assert.equal(afterDel.profiles.at(-1)?.editable, true);
      assert.equal(afterDel.profiles.at(-1)?.deletable, false);
      assert.ok(afterDel.profileConfigSchema?.properties.initialUrl);

      // Update builtin:blank and verify override persistence across reload
      const updatedBlank = await store.updateProfile(BUILTIN_BLANK_PROFILE_ID, {
        name: "Clean 1440p",
        defaultConfig: { initialUrl: "https://example.test/start", viewportWidth: 1440, viewportHeight: 900 },
      });
      assert.equal(updatedBlank.profile.name, "Clean 1440p");
      assert.equal(updatedBlank.profile.defaultConfig?.viewportWidth, 1440);
      const reloadedStore = new BrowserProfileStore(path.join(tmp, "profiles"));
      const blankAfterReload = (await reloadedStore.listProfiles()).profiles.at(-1);
      assert.equal(blankAfterReload?.name, "Clean 1440p");
      assert.equal(blankAfterReload?.defaultConfig?.initialUrl, "https://example.test/start");
      assert.equal(blankAfterReload?.defaultConfig?.viewportWidth, 1440);

      // Update imported profile name + defaultConfig
      const studioId = afterDel.profiles.find((p) => p.source === "imported")!.id;
      const updatedStudio = await reloadedStore.updateProfile(studioId, {
        name: "Studio Renamed",
        defaultConfig: { initialUrl: "https://studio.example/home", viewportWidth: 1280 },
      });
      assert.equal(updatedStudio.profile.name, "Studio Renamed");
      assert.equal(updatedStudio.profile.defaultConfig?.viewportWidth, 1280);
      await assert.rejects(
        () => reloadedStore.updateProfile(studioId, { name: "   " }),
        /Profile name cannot be empty/,
      );
      await assert.rejects(
        () => reloadedStore.updateProfile(BUILTIN_BLANK_PROFILE_ID, { name: "" }),
        /Profile name cannot be empty/,
      );
      await assert.rejects(
        () => reloadedStore.updateProfile(studioId, { defaultConfig: { browserPath: "/nonexistent/evil-bin" } }),
        /not found|not allowed/i,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("discovers host Chrome profiles and PNG avatars from Local State without touching Keychain", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "asd-host-prof-"));
    try {
      const defDir = path.join(tmp, "Default");
      const p1Dir = path.join(tmp, "Profile 1");
      await fs.mkdir(defDir, { recursive: true });
      await fs.mkdir(p1Dir, { recursive: true });
      await fs.writeFile(path.join(defDir, "Cookies"), "stub");
      await fs.writeFile(path.join(defDir, "Google Profile Picture.png"), TINY_PNG);
      await fs.writeFile(path.join(p1Dir, "Cookies"), "stub");
      await fs.writeFile(path.join(p1Dir, "bad.png"), Buffer.from("not-a-png-file-at-all"));
      await fs.writeFile(
        path.join(tmp, "Local State"),
        JSON.stringify({
          profile: {
            info_cache: {
              Default: { name: "work.example", user_name: "a@work.example", gaia_picture_file_name: "Google Profile Picture.png" },
              "Profile 1": { name: "Person 1", gaia_name: "Personal", gaia_picture_file_name: "bad.png" },
            },
          },
        }),
      );

      assert.equal(await readAvatarDataUrl(path.join(p1Dir, "bad.png")), undefined);
      const host = await discoverHostChromeInstanceProfiles({ userDataDirs: [tmp], hostLabel: "test-host" });
      assert.equal(host.length, 2);
      assert.equal(host[0]?.id, "host:Default");
      assert.equal(host[0]?.name, "work.example");
      assert.equal(host[0]?.source, "host");
      assert.equal(host[0]?.deletable, false);
      assert.equal(host[0]?.avatarDataUrl, TINY_PNG_DATA_URL);
      assert.equal(host[1]?.name, "Personal");
      assert.equal(host[1]?.avatarDataUrl, undefined);

      assert.equal(formatUniqueBrowserName("work.example", []), "Chrome · work.example");
      assert.equal(formatUniqueBrowserName("work.example", ["Chrome · work.example"]), "Chrome · work.example #2");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
