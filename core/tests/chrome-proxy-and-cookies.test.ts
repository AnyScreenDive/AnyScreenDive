import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execa } from "execa";
import { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";
import { APP_CONTROL_TOKEN_HEADER, OSP_FEATURES, parseDeviceId, parsePluginId } from "@anyscreendive/protocol";
import { DeviceStreamHub } from "../src/media/stream-hub.ts";
import {
  createLiveViewWsUpgradeHandler,
  injectHtmlHeadSnippet,
  registerLiveViewProxy,
  toSafeWsCloseCode,
  validateLoopbackUpstreamOrigin,
} from "../src/server/live-view-proxy.ts";
import { HttpOspPluginAdapter, sanitizeDeviceLiveView } from "../src/plugins/http-provider-adapter.ts";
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

test("ProfilePushTicketStore enforces single-use, TTL expiry, and plugin binding", async () => {
  const store = new ProfilePushTicketStore();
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

  const shortStore = new ProfilePushTicketStore({ ttlMs: 30 });
  const exp = shortStore.issue("chrome-cdp");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(shortStore.peek(exp.ticketId, "chrome-cdp"), null);
  assert.equal(shortStore.getStatus("chrome-cdp", exp.ticketId).state, "expired");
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
    if (req.method === "GET" && req.url === "/devices/c1/live-view?ensure=1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          state: "ready",
          upstreamOrigin: "http://127.0.0.1:43210",
          basePath: "/stream/live/remote-chrome/c1",
        }),
      );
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
    const lv = await adapter.resolveLiveView(parseDeviceId("c1"), { ensureStarted: true });
    assert.equal(lv?.state, "ready");
    assert.equal(lv?.upstreamOrigin, "http://127.0.0.1:43210");
    assert.deepEqual(seen, [
      "GET /profiles",
      "POST /profiles/import",
      "PATCH /profiles/imp-2",
      "DELETE /profiles/imp-2",
      "GET /devices/c1/live-view?ensure=1",
    ]);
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

test("registerLiveViewProxy rejects encoded traversal (400), non-loopback SSRF (502), oversized bodies (413), and unreachable upstream (502)", async () => {
  assert.equal(validateLoopbackUpstreamOrigin("http://127.0.0.1:8080")?.origin, "http://127.0.0.1:8080");
  assert.equal(validateLoopbackUpstreamOrigin("http://[::1]:8080")?.origin, "http://[::1]:8080");
  assert.equal(validateLoopbackUpstreamOrigin("http://169.254.169.254:80"), null);
  assert.equal(validateLoopbackUpstreamOrigin("http://127.0.0.1"), null);
  assert.equal(validateLoopbackUpstreamOrigin("ftp://127.0.0.1:8080"), null);

  const app = new Hono();
  // Pick a closed loopback port for deterministic 502 without mocks.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const closedPort = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));

  registerLiveViewProxy(app, {
    resolveLiveView: async () => ({
      state: "ready",
      upstreamOrigin: `http://127.0.0.1:${closedPort}`,
      basePath: "/stream/live/chrome-cdp/c1",
    }),
  });

  const encTraversal = await app.request("http://localhost/stream/live/chrome-cdp/c1/%2e%2e%2fsecret");
  assert.equal(encTraversal.status, 400);
  const encSlash = await app.request("http://localhost/stream/live/chrome-cdp/c1/a%5cb");
  assert.equal(encSlash.status, 400);
  const badPercent = await app.request("http://localhost/stream/live/chrome-cdp/c1/%E0%A4%A");
  assert.equal(badPercent.status, 400);

  const tooLarge = await app.request("http://localhost/stream/live/chrome-cdp/c1/upload", {
    method: "POST",
    headers: { "content-length": String(9 * 1024 * 1024) },
    body: "x",
  });
  assert.equal(tooLarge.status, 413);

  const unreachable = await app.request("http://localhost/stream/live/chrome-cdp/c1/index.html");
  assert.equal(unreachable.status, 502);

  const ssrfApp = new Hono();
  registerLiveViewProxy(ssrfApp, {
    resolveLiveView: async () => ({
      state: "ready",
      upstreamOrigin: "http://198.51.100.10:8080",
      basePath: "/stream/live/chrome-cdp/c1",
    }),
  });
  const ssrfRes = await ssrfApp.request("http://localhost/stream/live/chrome-cdp/c1/");
  assert.equal(ssrfRes.status, 502);

  const prepApp = new Hono();
  registerLiveViewProxy(prepApp, {
    resolveLiveView: async () => ({ state: "preparing" }),
  });
  const prepRes = await prepApp.request("http://localhost/stream/live/chrome-cdp/c1/");
  assert.equal(prepRes.status, 503);
  assert.equal(prepRes.headers.get("retry-after"), "2");
  assert.equal(prepRes.headers.get("cache-control"), "no-store");
  const prepBody = (await prepRes.json()) as { preparing?: boolean };
  assert.equal(prepBody.preparing, true);

  const bare503App = new Hono();
  registerLiveViewProxy(bare503App, {
    resolveLiveView: async () => {
      throw Object.assign(new Error("internal stack secret /tmp/leak"), { status: 503 });
    },
  });
  const bare503Res = await bare503App.request("http://localhost/stream/live/chrome-cdp/c1/");
  assert.equal(bare503Res.status, 503);
  assert.equal(bare503Res.headers.get("cache-control"), "no-store");
  const bare503Body = (await bare503Res.json()) as { preparing?: boolean; error?: string };
  assert.equal(bare503Body.preparing, undefined);
  assert.equal(bare503Body.error?.includes("/tmp/leak"), false);
});

test("registerLiveViewProxy strips tokens and Set-Cookie, injects injectHeadHtml into HTML, sets no-store, and hardens encoded paths", async () => {
  assert.equal(injectHtmlHeadSnippet("<html><HEAD lang=\"en\"><title>x</title></HEAD></html>", "<script>1</script>"), "<html><HEAD lang=\"en\"><script>1</script><title>x</title></HEAD></html>");
  let seenUrl = "";
  let seenHeaders: http.IncomingHttpHeaders = {};
  const upstream = http.createServer((req, res) => {
    seenUrl = req.url ?? "";
    seenHeaders = req.headers;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "upstream_sid=evil; Path=/",
    });
    res.end("<!doctype html><html><head><title>live</title></head><body>ok</body></html>");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const port = (upstream.address() as { port: number }).port;
  try {
    const app = new Hono();
    registerLiveViewProxy(app, {
      compatTokenHeader: "x-custom-app-token",
      resolveLiveView: async () => ({
        state: "ready",
        upstreamOrigin: `http://127.0.0.1:${port}`,
        basePath: "/stream/live/chrome-cdp/chrome-1",
        injectHeadHtml: "<script>window.__OSP_BRIDGE__=1;</script>",
      }),
    });

    for (const bad of ["%252e%252e%252f", "%255cfoo", "%2500", "a%2fb"]) {
      const badRes = await app.request(`http://localhost/stream/live/chrome-cdp/chrome-1/${bad}`);
      assert.equal(badRes.status, 400, `expected 400 for ${bad}`);
      assert.equal(badRes.headers.get("cache-control"), "no-store");
    }

    const okRes = await app.request("http://localhost/stream/live/chrome-cdp/%63hrome-1/assets/app.html?v=1", {
      headers: {
        [APP_CONTROL_TOKEN_HEADER]: "super-secret",
        "X-Custom-App-Token": "compat-secret",
        "X-Safe-Header": "keep-me",
      },
    });
    assert.equal(okRes.status, 200);
    assert.equal(seenUrl, "/stream/live/chrome-cdp/chrome-1/assets/app.html?v=1");
    assert.equal(seenHeaders[APP_CONTROL_TOKEN_HEADER.toLowerCase()], undefined);
    assert.equal(seenHeaders["x-custom-app-token"], undefined);
    assert.equal(seenHeaders["x-safe-header"], "keep-me");
    assert.equal(okRes.headers.get("set-cookie"), null);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.equal(
      await okRes.text(),
      "<!doctype html><html><head><script>window.__OSP_BRIDGE__=1;</script><title>live</title></head><body>ok</body></html>",
    );
  } finally {
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test("createLiveViewWsUpgradeHandler handles preparing 503, pending overflow (1009), and invalid close codes", async () => {
  assert.equal(toSafeWsCloseCode(1004), 1011);
  assert.equal(toSafeWsCloseCode(1005), 1011);
  assert.equal(toSafeWsCloseCode(1006), 1011);
  assert.equal(toSafeWsCloseCode(1015), 1011);
  assert.equal(toSafeWsCloseCode(999), 1011);
  assert.equal(toSafeWsCloseCode(5000), 1011);
  assert.equal(toSafeWsCloseCode(1000), 1000);
  assert.equal(toSafeWsCloseCode(1009), 1009);

  // 1) preparing -> 503 + Retry-After: 2 + Cache-Control: no-store
  const prepServer = http.createServer();
  const prepUpgrade = createLiveViewWsUpgradeHandler({
    resolveLiveView: async () => ({ state: "preparing" }),
  });
  prepServer.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    prepUpgrade(req, socket, head, pathname);
  });
  await new Promise<void>((r) => prepServer.listen(0, "127.0.0.1", () => r()));
  const prepPort = (prepServer.address() as { port: number }).port;
  try {
    const rawRes = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(prepPort, "127.0.0.1", () => {
        sock.write(
          "GET /stream/live/chrome-cdp/c1/websockets HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let out = "";
      sock.on("data", (d) => { out += d.toString("utf8"); });
      sock.on("end", () => resolve(out));
      sock.on("error", reject);
    });
    assert.match(rawRes, /^HTTP\/1\.1 503 Service Unavailable\r\n/i);
    assert.match(rawRes, /Retry-After:\s*2/i);
    assert.match(rawRes, /Cache-Control:\s*no-store/i);
  } finally {
    await new Promise<void>((r) => prepServer.close(() => r()));
  }

  // 2) pending overflow -> closes client socket with 1009
  const stalledSockets = new Set<net.Socket>();
  const stalledUpstream = net.createServer((sock) => {
    stalledSockets.add(sock);
    sock.on("close", () => stalledSockets.delete(sock));
    // Hold TCP open without completing WS handshake so upstreamWs stays CONNECTING.
  });
  await new Promise<void>((r) => stalledUpstream.listen(0, "127.0.0.1", () => r()));
  const stalledPort = (stalledUpstream.address() as { port: number }).port;
  const overflowServer = http.createServer();
  const overflowUpgrade = createLiveViewWsUpgradeHandler({
    resolveLiveView: async () => ({
      state: "ready",
      upstreamOrigin: `http://127.0.0.1:${stalledPort}`,
      basePath: "/stream/live/chrome-cdp/c1",
    }),
  });
  overflowServer.on("upgrade", (req, socket, head) => {
    overflowUpgrade(req, socket, head, new URL(req.url ?? "/", "http://127.0.0.1").pathname);
  });
  await new Promise<void>((r) => overflowServer.listen(0, "127.0.0.1", () => r()));
  const overflowPort = (overflowServer.address() as { port: number }).port;
  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${overflowPort}/stream/live/chrome-cdp/c1/websockets`);
      const timer = setTimeout(() => reject(new Error("Timed out waiting for 1009 close")), 5_000);
      client.on("open", () => {
        for (let i = 0; i < 260; i += 1) {
          if (client.readyState === WebSocket.OPEN) client.send("m");
        }
      });
      client.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      client.on("error", () => {});
    });
    assert.equal(closeCode, 1009);
  } finally {
    for (const s of stalledSockets) s.destroy();
    await new Promise<void>((r) => overflowServer.close(() => r()));
    await new Promise<void>((r) => stalledUpstream.close(() => r()));
  }

  // 3) invalid upstream close code 1015 frame -> client socket closes cleanly as 1011
  const rawCloseUpstream = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\r\n\r\n")) return;
      const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/i.exec(buf);
      if (!keyMatch) return;
      const accept = createHash("sha1")
        .update(`${keyMatch[1]!.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // Unmasked server close frame with reserved code 1015 (0x03f7).
      setTimeout(() => sock.write(Buffer.from([0x88, 0x02, 0x03, 0xf7])), 20);
    });
  });
  await new Promise<void>((r) => rawCloseUpstream.listen(0, "127.0.0.1", () => r()));
  const rawClosePort = (rawCloseUpstream.address() as { port: number }).port;
  const closeProxyServer = http.createServer();
  const closeUpgrade = createLiveViewWsUpgradeHandler({
    resolveLiveView: async () => ({
      state: "ready",
      upstreamOrigin: `http://127.0.0.1:${rawClosePort}`,
      basePath: "/stream/live/chrome-cdp/c1",
    }),
  });
  closeProxyServer.on("upgrade", (req, socket, head) => {
    closeUpgrade(req, socket, head, new URL(req.url ?? "/", "http://127.0.0.1").pathname);
  });
  await new Promise<void>((r) => closeProxyServer.listen(0, "127.0.0.1", () => r()));
  const closeProxyPort = (closeProxyServer.address() as { port: number }).port;
  try {
    const closeCode = await new Promise<number>((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${closeProxyPort}/stream/live/chrome-cdp/c1/websockets`);
      const timer = setTimeout(() => reject(new Error("Timed out waiting for close after upstream 1015")), 5_000);
      client.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      client.on("error", () => {});
    });
    assert.equal(closeCode, 1011);
  } finally {
    await new Promise<void>((r) => closeProxyServer.close(() => r()));
    await new Promise<void>((r) => rawCloseUpstream.close(() => r()));
  }
});

test("DeviceStreamHub reports orthogonal hasMediaViewers and hasControlViewers demand on dual attach/detach", async () => {
  const demands: Array<Record<string, unknown>> = [];
  const fakeDriver = {
    pluginId: parsePluginId("chrome-cdp"),
    providerKind: "in-process" as const,
    async openStream() {
      return {
        async handleInput() {},
        async handleControl(msg: Record<string, unknown>) {
          demands.push(msg);
        },
        async requestKeyframe() {},
        async close() {},
      };
    },
  };
  const hub = new DeviceStreamHub({
    getPlugin: () => fakeDriver as never,
    hasFeature: (_pid: string, f: string) => f === OSP_FEATURES.LIVE_VIEW,
  } as never);
  const noopViewer = { bufferedAmount: 0, sendBinary() {}, sendJson() {}, close() {} };
  const detachControl = await hub.attachViewer(parsePluginId("chrome-cdp"), parseDeviceId("d1"), noopViewer, { mode: "control" });
  const detachMedia = await hub.attachViewer(parsePluginId("chrome-cdp"), parseDeviceId("d1"), noopViewer, { mode: "media" });
  await detachMedia();
  await detachControl();
  await hub.dispose();

  assert.deepEqual(
    demands.map((d) => ({ mode: d.mode, media: d.hasMediaViewers, control: d.hasControlViewers })),
    [
      { mode: "control", media: false, control: true },
      { mode: "media", media: true, control: true },
      { mode: "control", media: false, control: true },
      { mode: "control", media: false, control: false },
    ],
  );
});

test("live-view proxy enforces isPluginAllowed & redirect bounds, adapter strips unservable liveView & rejects 3xx, and WS reconnect replays stream mode", async () => {
  // 1. sanitizeDeviceLiveView strips non-loopback or non-canonical paths and normalizes canonical path.
  const baseDevice = {
    id: parseDeviceId("d1"),
    pluginId: parsePluginId("remote-chrome"),
    name: "Remote Browser",
    platform: "web",
    state: "available" as const,
    capabilities: { platform: "web", codecs: ["jpeg" as const], inputs: ["mouse" as const], nativeWidth: 1920, nativeHeight: 1080 },
  };
  assert.equal(
    sanitizeDeviceLiveView(
      { ...baseDevice, liveView: { path: "/stream/live/remote-chrome/d1/", state: "ready" } },
      parsePluginId("remote-chrome"),
      false,
    ).liveView,
    undefined,
  );
  assert.equal(
    sanitizeDeviceLiveView(
      { ...baseDevice, liveView: { path: "/stream/selkies/d1/", state: "ready" } },
      parsePluginId("remote-chrome"),
      true,
    ).liveView,
    undefined,
  );
  assert.equal(
    sanitizeDeviceLiveView(
      { ...baseDevice, liveView: { path: "/stream/live/remote-chrome/d1", state: "ready" } },
      parsePluginId("remote-chrome"),
      true,
    ).liveView?.path,
    "/stream/live/remote-chrome/d1/",
  );

  // 2. Non-loopback HttpOspPluginAdapter strips device.liveView from listDevices; loopback adapter rejects 302 redirect on resolveLiveView.
  let redirectFollowed = false;
  const providerServer = http.createServer((req, res) => {
    if (req.url === "/devices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          devices: [
            {
              ...baseDevice,
              liveView: { path: "/stream/live/remote-chrome/d1/", state: "ready" },
            },
            {
              ...baseDevice,
              id: "d2",
              liveView: { path: "https://evil.example/frame", state: "ready" },
            },
          ],
        }),
      );
      return;
    }
    if (req.url?.startsWith("/devices/d1/live-view")) {
      res.writeHead(302, { Location: "/redirect-target" });
      res.end();
      return;
    }
    if (req.url === "/redirect-target") {
      redirectFollowed = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "ready", upstreamOrigin: "http://127.0.0.1:9999" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const providerWss = new WebSocketServer({ server: providerServer, path: "/devices/d1/stream" });
  const receivedPerConn: string[][] = [];
  providerWss.on("connection", (ws) => {
    const bucket: string[] = [];
    receivedPerConn.push(bucket);
    ws.on("message", (raw) => bucket.push(raw.toString()));
  });
  await new Promise<void>((r) => providerServer.listen(0, "127.0.0.1", r));
  const providerPort = (providerServer.address() as { port: number }).port;

  const loopbackAdapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("remote-chrome"),
    providerKind: "http-provider",
    baseUrl: `http://127.0.0.1:${providerPort}`,
  });
  const remoteAdapter = new HttpOspPluginAdapter({
    pluginId: parsePluginId("remote-chrome"),
    providerKind: "http-provider",
    baseUrl: "http://198.51.100.10:19999",
  });
  assert.equal(await remoteAdapter.resolveLiveView(parseDeviceId("d1")), null);

  try {
    const listed = await loopbackAdapter.listDevices();
    assert.equal(listed[0]?.liveView?.path, "/stream/live/remote-chrome/d1/");
    assert.equal(listed[1]?.liveView, undefined);

    await assert.rejects(() => loopbackAdapter.resolveLiveView(parseDeviceId("d1"), { ensureStarted: true }), /redirect/i);
    assert.equal(redirectFollowed, false);

    // 3. Upstream WS reconnect replays latest set_stream_mode demand automatically.
    const streamSession = await loopbackAdapter.openStream(parseDeviceId("d1"), {
      sendBinary() {},
      sendJson() {},
      close() {},
    });
    await streamSession.handleControl!({
      type: "set_stream_mode",
      mode: "media",
      hasMediaViewers: true,
      hasControlViewers: true,
    });
    const waitMsg = async (connIdx: number) => {
      const deadline = Date.now() + 4_000;
      while ((receivedPerConn[connIdx]?.length ?? 0) === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
    };
    await waitMsg(0);
    assert.equal(JSON.parse(receivedPerConn[0]![0]!).hasMediaViewers, true);
    assert.equal(JSON.parse(receivedPerConn[0]![0]!).hasControlViewers, true);

    // Drop first upstream socket to trigger adapter reconnect.
    for (const client of providerWss.clients) client.close(1012, "restart");
    await waitMsg(1);
    const replayed = JSON.parse(receivedPerConn[1]![0]!);
    assert.equal(replayed.type, "set_stream_mode");
    assert.equal(replayed.hasMediaViewers, true);
    assert.equal(replayed.hasControlViewers, true);
    await streamSession.close();
  } finally {
    await remoteAdapter.stop();
    await loopbackAdapter.stop();
    await new Promise<void>((r) => providerWss.close(() => providerServer.close(() => r())));
  }

  // 4. Live-view proxy enforces isPluginAllowed and blocks off-origin 302 redirects while rewriting in-scope redirects.
  const redirUpstream = http.createServer((req, res) => {
    if (req.url === "/stream/live/chrome-cdp/c1/evil") {
      res.writeHead(302, { Location: "https://evil.example/phish" });
      res.end();
      return;
    }
    if (req.url === "/stream/live/chrome-cdp/c1/local") {
      res.writeHead(302, { Location: "/stream/live/chrome-cdp/c1/app/index.html?ok=1" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((r) => redirUpstream.listen(0, "127.0.0.1", r));
  const redirPort = (redirUpstream.address() as { port: number }).port;
  try {
    let resolverCalls = 0;
    const app = new Hono();
    registerLiveViewProxy(app, {
      isPluginAllowed: (pid) => pid === "chrome-cdp",
      resolveLiveView: async () => {
        resolverCalls += 1;
        return {
          state: "ready",
          upstreamOrigin: `http://127.0.0.1:${redirPort}`,
          basePath: "/stream/live/chrome-cdp/c1",
        };
      },
    });
    const denied = await app.request("http://localhost/stream/live/untrusted-plugin/c1/");
    assert.equal(denied.status, 404);
    assert.equal(resolverCalls, 0);

    const evilRedir = await app.request("http://localhost/stream/live/chrome-cdp/c1/evil");
    assert.equal(evilRedir.status, 502);

    const safeRedir = await app.request("http://localhost/stream/live/chrome-cdp/c1/local");
    assert.equal(safeRedir.status, 302);
    assert.equal(safeRedir.headers.get("location"), "/stream/live/chrome-cdp/c1/app/index.html?ok=1");
    assert.equal(safeRedir.headers.get("content-security-policy"), "frame-ancestors 'self'");
  } finally {
    await new Promise<void>((r) => redirUpstream.close(() => r()));
  }
});
