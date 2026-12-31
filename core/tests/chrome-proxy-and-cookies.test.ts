import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execa } from "execa";
import { Hono } from "hono";
import { parsePluginId } from "@anyscreendive/protocol";
import { registerChromeSelkiesProxy } from "../src/server/chrome-selkies-proxy.ts";
import { HttpOspPluginAdapter } from "../src/plugins/http-provider-adapter.ts";
import {
  rewriteDevToolsHtml,
  rewriteDevToolsJsonPayload,
  shouldSwallowStopScreencast,
} from "../src/server/chrome-devtools-proxy.ts";
import {
  ProfilePushTicketStore,
  buildProfilePushCommands,
  renderProfilePushPowerShellScript,
  renderProfilePushShellScript,
} from "../src/server/profile-push.ts";
import { computePemFileSha256 } from "../src/server/tls.ts";
import { parseCookiesInputText } from "../src/services/chrome-cookie-profiles.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("DevTools proxy rewrites JSON/HTML URLs to same-origin inspector with ws/wss and intercepts Page.stopScreencast", () => {
  const json = [
    {
      id: "T1",
      webSocketDebuggerUrl: "ws://127.0.0.1:44123/devtools/page/T1",
      devtoolsFrontendUrl: "/devtools/inspector.html?ws=127.0.0.1:44123/devtools/page/T1",
      devtoolsFrontendUrlCompat:
        "https://chrome-devtools-frontend.appspot.com/serve_rev/@abc123/inspector.html?ws=127.0.0.1:44123/devtools/page/T1",
    },
  ];
  const rewritten = rewriteDevToolsJsonPayload(json, "chrome-1", {
    httpProto: "https",
    wsProto: "wss",
    host: "remote.example:19627",
  }) as Array<Record<string, string>>;
  assert.equal(rewritten[0]?.webSocketDebuggerUrl, "wss://remote.example:19627/devtools/chrome/chrome-1/devtools/page/T1");
  assert.equal(
    rewritten[0]?.devtoolsFrontendUrl,
    "/devtools/chrome/chrome-1/devtools/inspector.html?wss=remote.example:19627/devtools/chrome/chrome-1/devtools/page/T1",
  );
  assert.equal(
    rewritten[0]?.devtoolsFrontendUrlCompat,
    "/devtools/chrome/chrome-1/devtools/inspector.html?wss=remote.example:19627/devtools/chrome/chrome-1/devtools/page/T1",
  );
  assert.equal(
    rewriteDevToolsHtml(
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'self\' ws://127.0.0.1:*;"><script src="x?ws=127.0.0.1:44123/devtools/page/T1"></script>',
      "chrome-1",
      { wsProto: "wss", host: "remote.example:19627" },
    ),
    '<meta http-equiv="Content-Security-Policy" content="connect-src \'self\' ws://127.0.0.1:* wss://remote.example:19627;"><script src="x?wss=remote.example:19627/devtools/chrome/chrome-1/devtools/page/T1"></script>',
  );
  assert.deepEqual(shouldSwallowStopScreencast(JSON.stringify({ id: 7, method: "Page.stopScreencast" }), true), {
    swallow: true,
    ack: JSON.stringify({ id: 7, result: {} }),
  });
  assert.deepEqual(shouldSwallowStopScreencast(JSON.stringify({ id: 7, method: "Page.stopScreencast" }), false), {
    swallow: false,
  });
});

test("parseCookiesInputText auto-detects JSON, Copy as cURL, and Netscape cookies.txt", () => {
  const json = parseCookiesInputText(JSON.stringify([{ name: "a", value: "1", domain: ".example.test", secure: true, sameSite: "no_restriction" }]));
  assert.equal(json.format, "json");
  assert.equal(json.cookies[0]?.sameSite, "None");

  const curl = parseCookiesInputText("curl 'https://app.example.test/home' -H 'cookie: sid=xyz; theme=dark'");
  assert.equal(curl.format, "curl");
  assert.equal(curl.cookies.length, 2);
  assert.equal(curl.cookies[0]?.url, "https://app.example.test");

  const netscape = parseCookiesInputText("#HttpOnly_.example.test\tTRUE\t/\tTRUE\t1893456000\ttok\tabc123\n");
  assert.equal(netscape.format, "netscape");
  assert.equal(netscape.cookies[0]?.httpOnly, true);
});

test("ProfilePushTicketStore enforces single-use, TTL expiry, and plugin binding", () => {
  let now = 1_000_000;
  const store = new ProfilePushTicketStore({ ttlMs: 5_000, nowMs: () => now });
  const issued = store.issue("chrome-cdp");
  assert.equal(store.peek(issued.ticketId, "other-plugin"), null);
  assert.ok(store.peek(issued.ticketId, "chrome-cdp"));
  assert.equal(store.getStatus("chrome-cdp", issued.ticketId).state, "pending");

  const consumed = store.consume(issued.ticketId, {
    profiles: [{ id: "imp-1", name: "work.example", source: "imported" }],
    importedCount: 12,
    skippedCount: 1,
    sourceHost: "mac",
  });
  assert.ok(consumed);
  assert.equal(store.peek(issued.ticketId, "chrome-cdp"), null);
  assert.equal(store.getStatus("chrome-cdp", issued.ticketId).state, "completed");

  const exp = store.issue("chrome-cdp");
  now += 6_000;
  assert.equal(store.peek(exp.ticketId, "chrome-cdp"), null);
  assert.equal(store.getStatus("chrome-cdp", exp.ticketId).state, "expired");
});

test("HttpOspPluginAdapter maps listProfiles, importProfiles, and deleteProfile over HTTP", async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url === "/profiles") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          profiles: [{ id: "imp-1", name: "work.example", source: "imported", deletable: true }],
          fieldOptions: { browserPath: [{ value: "/usr/bin/chrome", label: "Chrome" }] },
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/profiles/import") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          profiles: [{ id: "imp-2", name: "studio", source: "imported", deletable: true }],
          importedCount: 3,
          skippedCount: 0,
        }),
      );
      return;
    }
    if (req.method === "PATCH" && req.url === "/profiles/imp-2") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          profile: { id: "imp-2", name: "studio-v2", source: "imported", editable: true, deletable: true },
        }),
      );
      return;
    }
    if (req.method === "DELETE" && req.url === "/profiles/imp-2") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const adapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("remote-chrome"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${port}`,
  });
  try {
    const list = await adapter.listProfiles();
    assert.equal(list.profiles[0]?.name, "work.example");
    assert.equal(list.fieldOptions?.browserPath?.[0]?.value, "/usr/bin/chrome");
    const imp = await adapter.importProfiles([{ name: "studio", cookies: [{ name: "a", value: "1", domain: ".example.test" }] }]);
    assert.equal(imp.importedCount, 3);
    const patched = await adapter.updateProfile("imp-2", { name: "studio-v2", defaultConfig: { viewportWidth: 1440 } });
    assert.equal(patched.profile.name, "studio-v2");
    await adapter.deleteProfile("imp-2");
    assert.deepEqual(seen, ["GET /profiles", "POST /profiles/import", "PATCH /profiles/imp-2", "DELETE /profiles/imp-2"]);
  } finally {
    await adapter.stop();
    server.close();
  }
});

test("profile push.sh packages multiple synthetic dbVersion=24 profiles with PNG avatars and PEM SHA-256", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-prof-push-"));
  const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const fakeCaPem = "-----BEGIN CERTIFICATE-----\nSYNTHETIC_CA_FOR_LOOPBACK_TEST\n-----END CERTIFICATE-----\n";
  const caPemSha256 = computePemFileSha256(fakeCaPem);

  const server = http.createServer((req, res) => {
    if (req.url === "/tls/ca.crt") {
      res.writeHead(200, { "content-type": "application/x-x509-ca-cert" });
      res.end(fakeCaPem);
      return;
    }
    if (req.url === "/api/v1/plugins/chrome-cdp/profiles/push" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => { body += String(d); });
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, importedCount: 2 }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  try {
    const cmds = buildProfilePushCommands({ host: "127.0.0.1", port, protocol: "https", caPemSha256, ticketId: "tok-123" });
    assert.ok(cmds.shell.includes("/profiles/push.sh"));
    assert.ok(cmds.powershell.includes("/profiles/push.ps1"));

    const ps = renderProfilePushPowerShellScript({ host: "127.0.0.1", port, protocol: "https", caPemSha256 });
    assert.ok(ps.includes(caPemSha256));
    assert.ok(ps.includes("X-Profile-Push-Ticket"));
    assert.ok(ps.includes("avatarDataUrl"));

    const sh = renderProfilePushShellScript({ host: "127.0.0.1", port, protocol: "http", caPemSha256: null });
    assert.ok(sh.includes("/api/v1/plugins/chrome-cdp/profiles/push"));
    if (process.platform === "win32") return;
    execFileSync("bash", ["-n"], { input: sh });

    if (process.platform === "darwin") {
      const testPw = "synthetic-test-keychain-pw";
      const key = pbkdf2Sync(Buffer.from(testPw, "utf8"), Buffer.from("saltysalt", "utf8"), 1003, 16, "sha1");
      const expUtc = String((Math.floor(Date.now() / 1000) + 3600 + 11_644_473_600) * 1_000_000);
      const makeProfile = async (dirName: string, hostKey: string, cookieName: string, cookieVal: string) => {
        const pdir = path.join(dir, dirName);
        await fs.mkdir(pdir, { recursive: true });
        await fs.writeFile(path.join(pdir, "Google Profile Picture.png"), TINY_PNG);
        const hostHash = createHash("sha256").update(hostKey, "utf8").digest();
        const plain = Buffer.concat([hostHash, Buffer.from(cookieVal, "utf8")]);
        const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
        const encHex = Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()]).toString("hex");
        const sql = [
          "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);",
          "INSERT INTO meta(key,value) VALUES('version','24');",
          "CREATE TABLE cookies(name TEXT, host_key TEXT, path TEXT, expires_utc INTEGER, has_expires INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT, has_cross_site_ancestor INTEGER, value TEXT, encrypted_value BLOB);",
          `INSERT INTO cookies VALUES('${cookieName}','${hostKey}','/',${expUtc},1,1,1,1,'',0,'',X'${encHex}');`,
        ].join("\n");
        execFileSync("/usr/bin/sqlite3", [path.join(pdir, "Cookies"), sql]);
      };
      await makeProfile("Default", ".work.example", "work_sid", "w-val-24");
      await makeProfile("Profile 1", ".studio.example", "studio_sid", "s-val-24");
      await fs.writeFile(
        path.join(dir, "Local State"),
        JSON.stringify({
          profile: {
            info_cache: {
              Default: { name: "work.example", user_name: "ops@work.example", gaia_picture_file_name: "Google Profile Picture.png" },
              "Profile 1": { name: "studio", user_name: "me@studio.example", gaia_picture_file_name: "Google Profile Picture.png" },
            },
          },
        }),
      );

      const runRes = await execa("bash", ["-s", "--", "ticket-loopback"], {
        input: sh,
        env: { ...process.env, CHROME_USER_DATA_DIR: dir, ASD_TEST_CHROME_PASSWORD: testPw },
        timeout: 15_000,
      });
      assert.equal(runRes.exitCode, 0, runRes.stderr);
      assert.equal(received.length, 1);
      assert.equal(received[0]?.headers["x-profile-push-ticket"], "ticket-loopback");
      const parsed = JSON.parse(received[0]!.body) as {
        profiles: Array<{ name: string; directoryName: string; accountEmail?: string; avatarDataUrl?: string; cookies: Array<{ name: string; value: string }> }>;
      };
      assert.equal(parsed.profiles.length, 2);
      assert.equal(parsed.profiles[0]?.name, "work.example");
      assert.equal(parsed.profiles[0]?.accountEmail, "ops@work.example");
      assert.ok(parsed.profiles[0]?.avatarDataUrl?.startsWith("data:image/png;base64,"));
      assert.equal(parsed.profiles[0]?.cookies[0]?.value, "w-val-24");
      assert.equal(parsed.profiles[1]?.name, "studio");
      assert.equal(parsed.profiles[1]?.cookies[0]?.value, "s-val-24");
    }
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("registerChromeSelkiesProxy rejects encoded traversal (400), oversized bodies (413), and unreachable upstream (502)", async () => {
  const app = new Hono();
  // Pick a closed loopback port for deterministic 502 without mocks.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const closedPort = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));

  registerChromeSelkiesProxy(app, {
    resolveEndpoint: () => ({ host: "127.0.0.1", port: closedPort, basePath: "/stream/selkies/c1" }),
    ensureEndpoint: async () => ({ host: "127.0.0.1", port: closedPort, basePath: "/stream/selkies/c1" }),
  });

  const encTraversal = await app.request("http://localhost/stream/selkies/c1/%2e%2e%2fsecret");
  assert.equal(encTraversal.status, 400);
  const encSlash = await app.request("http://localhost/stream/selkies/c1/a%5cb");
  assert.equal(encSlash.status, 400);
  const badPercent = await app.request("http://localhost/stream/selkies/c1/%E0%A4%A");
  assert.equal(badPercent.status, 400);

  const tooLarge = await app.request("http://localhost/stream/selkies/c1/upload", {
    method: "POST",
    headers: { "content-length": String(9 * 1024 * 1024) },
    body: "x",
  });
  assert.equal(tooLarge.status, 413);

  const unreachable = await app.request("http://localhost/stream/selkies/c1/index.html");
  assert.equal(unreachable.status, 502);

  const prepApp = new Hono();
  registerChromeSelkiesProxy(prepApp, {
    resolveEndpoint: () => null,
    ensureEndpoint: async () => {
      throw Object.assign(new Error("Remote browser runtime is preparing"), { status: 503 });
    },
  });
  const prepRes = await prepApp.request("http://localhost/stream/selkies/c1/");
  assert.equal(prepRes.status, 503);
  assert.equal(prepRes.headers.get("retry-after"), "2");
  const prepBody = (await prepRes.json()) as { preparing?: boolean };
  assert.equal(prepBody.preparing, true);
});
