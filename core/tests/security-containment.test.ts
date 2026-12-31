import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { parsePluginId, SessionIdSchema } from "@anyscreendive/protocol";
import { resolveSessionSkills } from "../src/pi/session-skills.ts";
import { AuthCookieManager } from "../src/server/auth-cookie.ts";
import { ChromeCookieImporter } from "../src/services/chrome-cookies.ts";
import { extractSkillZipSafe } from "../src/services/skills/skill-worker.ts";

function makeZipWithSymlinkAttr(name: string): Uint8Array {
  // Build a minimal valid single-file ZIP with Unix symlink mode (0o120777 << 16) in central dir external attrs.
  const zip = zipSync({ [name]: Buffer.from("/etc/passwd", "utf8") });
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let i = 0; i + 46 <= zip.byteLength; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) {
      view.setUint32(i + 38, (0o120777 << 16) >>> 0, true);
      break;
    }
  }
  return zip;
}

test("extractSkillZipSafe rejects symlink entries, traversal entries, and symlinked target parents", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-sec-zip-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "asd-sec-out-"));
  try {
    const symlinkZip = makeZipWithSymlinkAttr("skill/link");
    const symRes = await extractSkillZipSafe({ zipBytes: symlinkZip, destDir: path.join(root, "a") });
    assert.equal(symRes.ok, false);
    if (!symRes.ok) assert.match(symRes.error, /symlink/i);

    const traversalZip = zipSync({ "../escape.txt": Buffer.from("nope", "utf8") });
    const travRes = await extractSkillZipSafe({ zipBytes: traversalZip, destDir: path.join(root, "b") });
    assert.equal(travRes.ok, false);

    const dest = path.join(root, "c");
    await symlink(outside, path.join(root, "c-link"));
    const normalZip = zipSync({ "sub/SKILL.md": Buffer.from("# ok", "utf8") });
    const linkParent = path.join(root, "d");
    const subDest = path.join(dest, "sub");
    const okPrep = await extractSkillZipSafe({ zipBytes: zipSync({ "keep.txt": Buffer.from("k") }), destDir: dest });
    assert.equal(okPrep.ok, true);
    await symlink(outside, subDest);
    const escRes = await extractSkillZipSafe({ zipBytes: normalZip, destDir: dest });
    assert.equal(escRes.ok, false);
    await writeFile(path.join(outside, "marker.txt"), "safe", "utf8");
    const linkDestRes = await extractSkillZipSafe({ zipBytes: normalZip, destDir: linkParent });
    assert.equal(linkDestRes.ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("SessionIdSchema and resolveSessionSkills block traversal and enforce inline-dir containment", async () => {
  for (const bad of ["", "../escape", "a/b", "a\\b", ".hidden", "sess..1", "bad id"]) {
    assert.equal(SessionIdSchema.safeParse(bad).success, false, `expected '${bad}' to be rejected`);
  }
  for (const good of ["sess-123_abc.def", "s1", "task-001"]) {
    assert.equal(SessionIdSchema.safeParse(good).success, true, `expected '${good}' to be accepted`);
  }

  const sessionDir = await mkdtemp(path.join(os.tmpdir(), "asd-sec-skill-"));
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), "asd-sec-data-"));
  try {
    const fakeRuntime = { loadSkillsFromDir: () => ({ skills: [] }) };
    await assert.rejects(
      () =>
        resolveSessionSkills({
          runtime: fakeRuntime as never,
          sessionDir,
          dataRoot,
          sessionId: "../../../escape",
          pluginId: parsePluginId("chrome-cdp"),
          bundle: {
            pluginId: parsePluginId("chrome-cdp"),
            skills: [{ name: "demo", markdown: "# demo" }],
          },
        }),
      /escapes/i,
    );
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("AuthCookieManager rejects cross-port Host and Origin bypasses", () => {
  const mgr = new AuthCookieManager({ token: "secret-token", bindHost: "127.0.0.1", port: 19627 });
  const cookie = mgr.createSessionForBearer().setCookieHeader.split(";")[0]!;

  assert.equal(mgr.verifyHttpHeaders({ host: "127.0.0.1:19627", origin: "http://127.0.0.1:19627", cookie }).ok, true);
  assert.equal(mgr.verifyHttpHeaders({ host: "127.0.0.1:19999", cookie }).status, 403);
  assert.equal(mgr.verifyHttpHeaders({ host: "127.0.0.1:19627", origin: "http://127.0.0.1:19999", cookie }).status, 403);
  assert.equal(mgr.verifyHttpHeaders({ host: "127.0.0.1:19627", origin: "http://localhost:8080", cookie }).status, 403);
  assert.equal(mgr.verifyHttpHeaders({ host: "127.0.0.1:19627", origin: "null", cookie }).status, 403);
});

test("ChromeCookieImporter rejects profileDirectory traversal attempts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-sec-chrome-"));
  try {
    const importer = new ChromeCookieImporter({ platform: "darwin" });
    for (const bad of ["../Default", "Default/Sub", "..\\Default", "/etc", ".."]) {
      const res = await importer.extractCookies({ chromeUserDataRoot: root, profileDirectory: bad });
      assert.equal(res.error?.code, "COOKIES_DB_NOT_FOUND", `expected '${bad}' to be rejected`);
      assert.equal(res.cookies.length, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
