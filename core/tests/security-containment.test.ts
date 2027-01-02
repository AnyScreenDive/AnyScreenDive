import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as sqlite from "node:sqlite";
import test from "node:test";
import { zipSync } from "fflate";
import { isSafeChatMediaRelativeUrl, parsePluginId, SessionIdSchema } from "@anyscreendive/protocol";
import { ChatMediaAssetStore } from "../src/pi/session-persistence.ts";
import { resolveSessionSkills } from "../src/pi/session-skills.ts";
import { AuthCookieManager, sanitizeRedirectTarget } from "../src/server/auth-cookie.ts";
import { ProfilePushTicketStore, renderProfilePushPowerShellScript } from "../src/server/profile-push.ts";
import { isLinkLocalOrMetadataIp } from "../src/shared/utils.ts";
import { bufferWsUntilReady } from "../src/server/ws-hub.ts";
import { ChromeCookieImporter, extractSkillZipSafe, isBusyRetryError } from "@anyscreendive/core/services";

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
    const nowSec = Math.floor(Date.now() / 1000);
    const db = new sqlite.DatabaseSync(path.join(profDir, "Cookies"));
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version','24'); CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER);");
    const ins = db.prepare("INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)");
    ins.run("example.com", "alive", "1", Buffer.alloc(0), "/", (nowSec + 3600 + 11_644_473_600) * 1_000_000, 1, 1, 1, 1);
    ins.run("example.com", "expired", "0", Buffer.alloc(0), "/", (nowSec - 3600 + 11_644_473_600) * 1_000_000, 1, 1, 1, 1);
    db.close();
    const out = await new ChromeCookieImporter().extractCookies({ chromeUserDataRoot: root, profileDirectory: "Default" });
    assert.equal(out.error, null);
    assert.deepEqual(out.cookies.map((c) => c.name), ["alive"]);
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

test("isLinkLocalOrMetadataIp blocks IPv6 hex-mapped, metadata, and unspecified hosts; push tickets claim atomically", () => {
  for (const h of [
    new URL("http://[::ffff:169.254.169.254]/").hostname,
    "::ffff:a9fe:a9fe",
    "fd00:ec2::254",
    "100.100.100.200",
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:0",
    "[fe80::1%25eth0]",
  ]) {
    assert.equal(isLinkLocalOrMetadataIp(h), true, `expected ${h} blocked`);
  }
  assert.equal(isLinkLocalOrMetadataIp("127.0.0.1"), false);
  assert.equal(isLinkLocalOrMetadataIp("api.openai.com"), false);
  const store = new ProfilePushTicketStore();
  const { ticketId } = store.issue("chrome-cdp");
  assert.ok(store.claim(ticketId, "chrome-cdp"));
  assert.equal(store.claim(ticketId, "chrome-cdp"), null);
  assert.equal(store.peek(ticketId, "chrome-cdp"), null);
  assert.ok(store.consume(ticketId, { profiles: [], importedCount: 0, skippedCount: 0, sourceHost: "h" }));
  const ps = renderProfilePushPowerShellScript({ host: "a'b.local", port: 443, protocol: "https", caPemSha256: "a".repeat(64) });
  assert.ok(ps.includes("a''b.local"));
});

test("ChatMediaAssetStore accepts https/[::1] protocol URLs and rejects symlink writes via lstat", async () => {
  assert.equal(ChatMediaAssetStore.extractRelativeChatMediaPath("https://remote.example:8443/chat-media/s1/a.png"), "chat-media/s1/a.png");
  assert.equal(ChatMediaAssetStore.extractRelativeChatMediaPath("https://[::1]:19627/chat-media/s1/a.webp"), "chat-media/s1/a.webp");
  assert.equal(ChatMediaAssetStore.extractRelativeChatMediaPath("http://[::1]:19627/chat-media/s1/a.jpg"), "chat-media/s1/a.jpg");
  for (const bad of ["http://evil.example/chat-media/s1/a.png", "https://[::1]/chat-media/s1/%2e%2e/x.png", "/chat-media/s1/a.svg", "/chat-media/s1/sub/a.png"]) {
    assert.equal(ChatMediaAssetStore.extractRelativeChatMediaPath(bad), null, `expected rejected: ${bad}`);
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-sec-media-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "asd-sec-media-out-"));
  try {
    const store = new ChatMediaAssetStore(root);
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const okAsset = await store.putImage("sess-ok", bytes, "image/png");
    assert.equal(isSafeChatMediaRelativeUrl(okAsset.url ?? ""), true);
    await symlink(outside, path.join(root, "sess-dir-link"));
    await assert.rejects(() => store.putImage("sess-dir-link", bytes, "image/png"), /symlink/i);
    const ref = store.computeImageAssetRef("sess-file-link", bytes, "image/png");
    await mkdir(path.join(root, ref.safeSession), { recursive: true });
    await symlink(path.join(outside, "victim.png"), path.join(root, ref.safeSession, ref.filename));
    await assert.rejects(() => store.putImage("sess-file-link", bytes, "image/png"), /symlink/i);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
