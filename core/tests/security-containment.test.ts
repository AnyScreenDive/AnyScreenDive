import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { parsePluginId, SessionIdSchema } from "@anyscreendive/protocol";
import { resolveSessionSkills } from "../src/pi/session-skills.ts";
import { AuthCookieManager, sanitizeRedirectTarget } from "../src/server/auth-cookie.ts";
import { bufferWsUntilReady } from "../src/server/ws-hub.ts";
import { ChromeCookieImporter, isBusyRetryError } from "../src/services/chrome-cookies.ts";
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

test("isBusyRetryError handles both p-retry v6 error and v9 { error } shapes", () => {
  const busyErr = Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "EBUSY" });
  const fatalErr = new Error("ENOENT: no such file");
  const errWithNestedProp = Object.assign(new Error("database is busy"), { error: "unrelated" });

  // v6 shape: direct Error / error-like object
  assert.equal(isBusyRetryError(busyErr), true);
  assert.equal(isBusyRetryError({ errcode: 5 }), true);
  assert.equal(isBusyRetryError(errWithNestedProp), true);
  assert.equal(isBusyRetryError(fatalErr), false);

  // v9 shape: RetryContext { error, attemptNumber, retriesLeft }
  assert.equal(isBusyRetryError({ error: busyErr, attemptNumber: 1, retriesLeft: 2 }), true);
  assert.equal(isBusyRetryError({ error: { code: "EACCES" }, attemptNumber: 1, retriesLeft: 2 }), true);
  assert.equal(isBusyRetryError({ error: fatalErr, attemptNumber: 1, retriesLeft: 2 }), false);
  assert.equal(isBusyRetryError(null), false);
});

test("AuthCookieManager options, sanitizeRedirectTarget, ChromeCookieImporter hooks, and bufferWsUntilReady", async () => {
  let clockMs = 1_000_000;
  const mgr = new AuthCookieManager({
    token: "tok-xyz",
    bindHost: "127.0.0.1",
    port: 19627,
    cookieName: "custom_sid",
    tokenHeader: "X-Custom-Token",
    now: () => clockMs,
    allowPortlessLoopbackHost: true,
    ticketTtlMs: 5_000,
  });
  assert.equal(mgr.token, "tok-xyz");
  assert.equal(mgr.isAllowedHost("localhost"), true);
  assert.equal(mgr.isAllowedHost("127.0.0.1:19999"), false);
  const { setCookieHeader } = mgr.createSessionForBearer();
  assert.ok(setCookieHeader.startsWith("custom_sid="));
  assert.equal(mgr.validateSessionCookie(setCookieHeader.split(";")[0]!), true);
  const ticket = mgr.issueBootstrapTicket("/devices");
  clockMs += 6_000;
  assert.equal(mgr.consumeBootstrapTicket(ticket.ticket), null);
  assert.equal(sanitizeRedirectTarget("/ok?a=1"), "/ok?a=1");
  assert.equal(sanitizeRedirectTarget("//evil.example"), "/");
  assert.equal(sanitizeRedirectTarget("/a\\b"), "/");

  const root = await mkdtemp(path.join(os.tmpdir(), "asd-cookie-hooks-"));
  try {
    const profDir = path.join(root, "Default");
    await mkdir(profDir, { recursive: true });
    await writeFile(path.join(profDir, "Cookies"), "placeholder");
    const importer = new ChromeCookieImporter({
      nowUnix: () => 1_700_000_000,
      snapshotReader: async () => ({
        ok: true,
        dbVersion: 24,
        rows: [
          {
            hostKey: "example.com",
            name: "alive",
            plainValue: "1",
            encryptedValue: new Uint8Array(0),
            path: "/",
            expiresUtc: (1_700_000_100 + 11_644_473_600) * 1_000_000,
            isSecure: true,
            isHttpOnly: true,
            hasExpires: true,
            sameSiteRaw: 1,
            topFrameSiteKey: "",
            hasCrossSiteAncestor: false,
          },
          {
            hostKey: "example.com",
            name: "expired",
            plainValue: "0",
            encryptedValue: new Uint8Array(0),
            path: "/",
            expiresUtc: (1_699_999_900 + 11_644_473_600) * 1_000_000,
            isSecure: true,
            isHttpOnly: true,
            hasExpires: true,
            sameSiteRaw: 1,
            topFrameSiteKey: "",
            hasCrossSiteAncestor: false,
          },
        ],
      }),
    });
    const out = await importer.extractCookies({ chromeUserDataRoot: root, profileDirectory: "Default" });
    assert.equal(out.error, null);
    assert.equal(out.cookies.length, 1);
    assert.equal(out.cookies[0]?.name, "alive");
    assert.equal(out.skippedExpired, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  const emitter = new EventEmitter();
  const buf = bufferWsUntilReady(emitter, { maxMessages: 2 });
  emitter.emit("message", "one", false);
  emitter.emit("message", "two", false);
  assert.equal(buf.size, 2);
  const seen: string[] = [];
  buf.flush((data) => seen.push(String(data)));
  emitter.emit("message", "three", false);
  assert.deepEqual(seen, ["one", "two", "three"]);

  let overflowed = false;
  const emitter2 = new EventEmitter();
  const buf2 = bufferWsUntilReady(emitter2, { maxMessages: 1, onOverflow: () => { overflowed = true; } });
  emitter2.emit("message", "a", false);
  emitter2.emit("message", "b", false);
  assert.equal(overflowed, true);
  assert.equal(buf2.size, 0);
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
