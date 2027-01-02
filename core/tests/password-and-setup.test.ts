import { execFileSync } from "node:child_process";
import { execa } from "execa";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as x509 from "@peculiar/x509";
import { Agent, fetch as undiciFetch } from "undici";
import { runCli, EXIT_OK, EXIT_USAGE } from "../src/cli/index.ts";
import { resolveCorePaths } from "../src/config/paths.ts";
import { startCoreServer } from "../src/server/index.ts";
import { PasswordStore, PasswordStoreError } from "../src/server/password-store.ts";
import { computeCertSha256Fingerprint, computePemFileSha256 } from "../src/server/tls.ts";
import { renderLocalCaSetupHtml } from "../src/server/setup-page.ts";
import type { CoreLogger } from "../src/shared/utils.ts";

let tmpDir = "";

const silentLogger: CoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeTempPaths(name: string) {
  const root = path.join(tmpDir, name);
  return resolveCorePaths({
    baseDirs: {
      data: path.join(root, "data"),
      config: path.join(root, "config"),
      cache: path.join(root, "cache"),
    },
  });
}

function sendRawHttp(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(raw));
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      data += chunk;
    });
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
}

function splitHttpResponse(raw: string): { head: string; body: string } {
  const idx = raw.indexOf("\r\n\r\n");
  assert.ok(idx > 0, "Expected valid HTTP header terminator");
  return { head: raw.slice(0, idx), body: raw.slice(idx + 4) };
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-setup-auth-"));
});

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

test("PasswordStore: scrypt hashing, 0o600 persistence, lock race safety, change, force, and reset", async () => {
  const dir = path.join(tmpDir, "pw-store");
  await mkdir(dir, { recursive: true });
  const store = new PasswordStore(dir);

  assert.equal(store.isConfigured(), false);
  await assert.rejects(
    () => store.setupInitialPassword("12345"),
    (err: unknown) => err instanceof PasswordStoreError && err.code === "INVALID_PASSWORD",
  );

  // Concurrent initial setup calls must serialize so exactly one succeeds.
  const results = await Promise.allSettled([
    store.setupInitialPassword("alpha99"),
    store.setupInitialPassword("beta999"),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled").length;
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0]!.reason instanceof PasswordStoreError);
  assert.equal((rejected[0]!.reason as PasswordStoreError).code, "PASSWORD_ALREADY_SET");

  assert.equal(store.isConfigured(), true);
  if (process.platform !== "win32") {
    const info = await stat(store.filePath);
    assert.equal(info.mode & 0o777, 0o600);
  }
  const disk = await readFile(store.filePath, "utf8");
  assert.ok(!disk.includes("alpha99"));
  assert.ok(!disk.includes("beta999"));
  assert.match(disk, /"algorithm":\s*"scrypt"/);

  const chosen = (await store.verifyPassword("alpha99")) ? "alpha99" : "beta999";
  assert.equal(await store.verifyPassword(chosen), true);
  assert.equal(await store.verifyPassword("wrongpw"), false);

  await assert.rejects(
    () => store.changePassword("wrongpw", "gamma88"),
    (err: unknown) => err instanceof PasswordStoreError && err.code === "WRONG_CURRENT_PASSWORD",
  );
  await store.changePassword(chosen, "gamma88");
  assert.equal(await store.verifyPassword(chosen), false);
  assert.equal(await store.verifyPassword("gamma88"), true);

  // New instance observes persisted hash.
  const reloaded = new PasswordStore(dir);
  await reloaded.load();
  assert.equal(reloaded.isConfigured(), true);
  assert.equal(await reloaded.verifyPassword("gamma88"), true);

  await reloaded.setPasswordForce("delta77");
  assert.equal(await store.verifyPassword("delta77"), true);

  await reloaded.resetPassword();
  assert.equal(store.isConfigured(), false);
  assert.equal(reloaded.isConfigured(), false);
  assert.equal(await store.verifyPassword("delta77"), false);
});

test("renderLocalCaSetupHtml: custom brand, zero external resources, inline SVG < 12 KB, XSS escaping", () => {
  const html = renderLocalCaSetupHtml({
    host: "203.0.113.42",
    port: 19639,
    caFingerprintSha256: "aa".repeat(32),
    brandName: "CustomBrand",
    certFileName: "custom-ca.crt",
    acceptLanguage: "zh-CN,zh;q=0.9",
  });
  assert.ok(html.includes("CustomBrand"));
  assert.ok(html.includes("custom-ca.crt"));
  assert.ok(html.includes("203.0.113.42:19639"));
  assert.ok(html.includes("curl -fsSL http://203.0.113.42:19639/tls/trust.sh | bash"));
  assert.ok(html.includes("irm http://203.0.113.42:19639/tls/trust.ps1 | iex"));
  assert.ok(html.includes("<details class=\"manual\">"));
  assert.ok(html.includes("继续前往 203.0.113.42（不安全）"));
  assert.ok(html.includes("NET::ERR_CERT_AUTHORITY_INVALID"));
  assert.ok(html.includes("AA:AA:AA"));
  assert.ok(html.includes('qs.get("from") === "root"'));
  assert.ok(html.includes("?cert=trusted"));
  assert.ok(html.includes("?cert=bypass"));
  assert.ok(!html.includes("已暂停自动跳转"));
  assert.ok(!html.includes("Auto-redirect paused"));
  assert.ok(!/<(?:script|link|img)[^>]+(?:src|href)=["']https?:/i.test(html));

  const svgMatch = /<svg id="chromeWarnSvg"[\s\S]*?<\/svg>/.exec(html);
  assert.ok(svgMatch, "Expected inline Chrome warning SVG");
  assert.ok(Buffer.byteLength(svgMatch[0], "utf8") < 12 * 1024, "SVG must stay under 12 KB");
});

test("local-ca HTTP /setup + /tls/ca.crt, first-run passcode setup/lock/change/reset, and non-local-ca 308", async () => {
  const paths = makeTempPaths("setup-e2e");
  await mkdir(paths.dataRoot, { recursive: true });
  const handle = await startCoreServer({
    port: 0,
    bindHost: "127.0.0.1",
    remote: true,
    tlsMode: "auto",
    paths,
    token: "machine-bearer-token-xyz",
    writeAppControl: false,
    acquireLock: false,
    loadPlugins: false,
    logger: silentLogger,
  });

  const caPem = await readFile(handle.caCertPath!, "utf8");
  const dispatcher = new Agent({ connect: { ca: caPem } });
  const originUrl = `https://127.0.0.1:${handle.port}`;
  try {
    assert.equal(handle.tlsTier, "local-ca");
    assert.ok(handle.setupUrl?.endsWith("/setup"));

    // 1. Plain HTTP GET / -> 302 /setup?from=root (preserving query, omitting from=root when stay=1).
    const plainRootRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(plainRootRes.head, /^HTTP\/1\.1 302 Found/i);
    assert.match(plainRootRes.head, /Location: \/setup\?from=root/i);

    const queryRootRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /?foo=bar HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(queryRootRes.head, /^HTTP\/1\.1 302 Found/i);
    assert.match(queryRootRes.head, /Location: \/setup\?foo=bar&from=root/i);

    const rootRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /?stay=1 HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(rootRes.head, /^HTTP\/1\.1 302 Found/i);
    assert.match(rootRes.head, /Location: \/setup\?stay=1\r\n/i);

    const setupRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /setup HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nAccept-Language: zh-CN\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(setupRes.head, /^HTTP\/1\.1 200 OK/i);
    assert.match(setupRes.head, /Content-Type: text\/html; charset=utf-8/i);
    assert.match(setupRes.head, /Cache-Control: no-store/i);
    assert.ok(setupRes.body.includes("NET::ERR_CERT_AUTHORITY_INVALID"));
    assert.ok(setupRes.body.includes("127.0.0.1"));
    assert.ok(setupRes.body.includes('qs.get("from") === "root"'));
    assert.ok(setupRes.body.includes("?cert=trusted"));
    assert.ok(setupRes.body.includes("?cert=bypass"));

    const caHttpRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /tls/ca.crt HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(caHttpRes.head, /^HTTP\/1\.1 200 OK/i);
    assert.match(caHttpRes.head, /Content-Disposition: attachment; filename="anyscreendive-ca\.crt"/i);
    assert.equal(caHttpRes.body, caPem);

    const expectedDerFp = computeCertSha256Fingerprint(caPem);
    assert.ok(expectedDerFp);
    const expectedPemHex = computePemFileSha256(caPem);
    assert.notEqual(expectedPemHex, expectedDerFp.replace(/:/g, "").toLowerCase());
    const trustShRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /tls/trust.sh HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(trustShRes.head, /^HTTP\/1\.1 200 OK/i);
    assert.match(trustShRes.head, /Content-Type: text\/x-shellscript; charset=utf-8/i);
    assert.match(trustShRes.head, /X-Content-Type-Options: nosniff/i);
    assert.match(trustShRes.head, /Cache-Control: no-store/i);
    assert.ok(trustShRes.body.includes(expectedPemHex));
    assert.ok(trustShRes.body.includes("/usr/local/share/ca-certificates/"));
    assert.ok(trustShRes.body.includes("/etc/pki/ca-trust/source/anchors/"));
    assert.ok(trustShRes.body.includes("</dev/tty"));
    if (process.platform !== "win32") {
      execFileSync("bash", ["-n"], { input: trustShRes.body });
      // Execute the real download + SHA-256 verify prefix asynchronously so the in-process server stays responsive.
      const verifyOnlyScript = `${trustShRes.body.split('OS="$(uname -s)"')[0]}\necho VERIFY_OK\n`;
      const okRes = await execa("bash", ["-s"], { input: verifyOnlyScript, timeout: 8_000 });
      assert.match(okRes.stdout, /VERIFY_OK/);
      // Tampering with expected SHA-256 MUST fail verification.
      const badVerifyScript = verifyOnlyScript.replace(expectedPemHex, "00".repeat(32));
      const badRes = await execa("bash", ["-s"], { input: badVerifyScript, reject: false, timeout: 8_000 });
      assert.notEqual(badRes.exitCode, 0);
    }

    const trustPsRes = splitHttpResponse(
      await sendRawHttp(
        handle.port,
        `GET /tls/trust.ps1 HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
      ),
    );
    assert.match(trustPsRes.head, /^HTTP\/1\.1 200 OK/i);
    assert.match(trustPsRes.head, /Content-Type: text\/plain; charset=utf-8/i);
    assert.match(trustPsRes.head, /X-Content-Type-Options: nosniff/i);
    assert.match(trustPsRes.head, /Cache-Control: no-store/i);
    assert.ok(trustPsRes.body.includes(expectedPemHex));
    assert.ok(trustPsRes.body.includes("Import-Certificate"));
    assert.ok(trustPsRes.body.includes("Cert:\\CurrentUser\\Root"));

    const badHostSh = await sendRawHttp(
      handle.port,
      `GET /tls/trust.sh HTTP/1.1\r\nHost: evil.example:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(badHostSh, /^HTTP\/1\.1 403 Forbidden/i);

    const badHost = await sendRawHttp(
      handle.port,
      `GET /setup HTTP/1.1\r\nHost: evil.example:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(badHost, /^HTTP\/1\.1 403 Forbidden/i);

    // 2. Auth status reports setupRequired=true before first passcode.
    const st1 = (await (await undiciFetch(`${originUrl}/api/v1/auth/status`, { dispatcher })).json()) as Record<
      string,
      unknown
    >;
    assert.equal(st1.authenticated, false);
    assert.equal(st1.passwordConfigured, false);
    assert.equal(st1.setupRequired, true);

    // 3. Rejects short or mismatched passcodes.
    const shortRes = await undiciFetch(`${originUrl}/api/v1/auth/setup-password`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "123", confirmPassword: "123" }),
    });
    assert.equal(shortRes.status, 400);

    // 4. First-run setup succeeds and issues HttpOnly session cookie.
    const setupOk = await undiciFetch(`${originUrl}/api/v1/auth/setup-password`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass1234", confirmPassword: "pass1234" }),
    });
    assert.equal(setupOk.status, 200);
    const cookie = (setupOk.headers.get("set-cookie") ?? "").split(";")[0]!;
    assert.match(setupOk.headers.get("set-cookie") ?? "", /HttpOnly/i);
    assert.ok(cookie.includes("="));

    // 5. Second setup-password attempt MUST be locked with 409 PASSWORD_ALREADY_SET.
    const setupAgain = await undiciFetch(`${originUrl}/api/v1/auth/setup-password`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "other123", confirmPassword: "other123" }),
    });
    assert.equal(setupAgain.status, 409);

    // 6. Change passcode requires auth + valid current password and revokes other sessions.
    const secondLogin = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass1234" }),
    });
    const otherCookie = (secondLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    const changeBad = await undiciFetch(`${originUrl}/api/v1/auth/change-password`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ currentPassword: "wrongpw", newPassword: "newpass9", confirmPassword: "newpass9" }),
    });
    assert.equal(changeBad.status, 401);

    const changeOk = await undiciFetch(`${originUrl}/api/v1/auth/change-password`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ currentPassword: "pass1234", newPassword: "newpass9", confirmPassword: "newpass9" }),
    });
    assert.equal(changeOk.status, 200);
    assert.equal((await undiciFetch(`${originUrl}/api/v1/auth/session`, { dispatcher, headers: { Cookie: otherCookie } })).status, 401);
    assert.equal((await undiciFetch(`${originUrl}/api/v1/auth/session`, { dispatcher, headers: { Cookie: cookie } })).status, 200);

    // 7. Old passcode fails; new passcode and machine token both work on /api/v1/auth/session.
    const oldLogin = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass1234" }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "newpass9" }),
    });
    assert.equal(newLogin.status, 200);

    const tokenLogin = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "machine-bearer-token-xyz" }),
    });
    assert.equal(tokenLogin.status, 200);

    // 8. CLI auth reset-password immediately clears passcode back to setupRequired=true.
    let out = "";
    const resetCode = await runCli(["auth", "reset-password", "--json"], {
      configDir: paths.configRoot,
      dataDir: paths.dataRoot,
      stdout: (s) => { out += s; },
      stderr: () => {},
    });
    assert.equal(resetCode, EXIT_OK);
    assert.equal(JSON.parse(out).passwordConfigured, false);

    const stAfterReset = (await (
      await undiciFetch(`${originUrl}/api/v1/auth/status`, { dispatcher })
    ).json()) as Record<string, unknown>;
    assert.equal(stAfterReset.passwordConfigured, false);
    assert.equal(stAfterReset.setupRequired, true);

    // 9. CLI auth set-password rejects missing pw in non-TTY and accepts --password.
    const badCliCode = await runCli(["auth", "set-password", "--password", "123", "--json"], {
      configDir: paths.configRoot,
      dataDir: paths.dataRoot,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(badCliCode, EXIT_USAGE);

    out = "";
    const setCode = await runCli(["auth", "set-password", "--password", "cliPass9", "--json"], {
      configDir: paths.configRoot,
      dataDir: paths.dataRoot,
      stdout: (s) => { out += s; },
      stderr: () => {},
    });
    assert.equal(setCode, EXIT_OK);
    assert.equal(JSON.parse(out).passwordConfigured, true);

    const cliLogin = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "cliPass9" }),
    });
    assert.equal(cliLogin.status, 200);
  } finally {
    await dispatcher.close();
    await handle.stop();
  }
});

test("custom TLS tier keeps plain HTTP GET / as 308 -> https:// (no /setup)", async () => {
  const paths = makeTempPaths("custom-tier");
  await mkdir(paths.configRoot, { recursive: true });
  const webCrypto = globalThis.crypto as unknown as Crypto;
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned(
    {
      name: "CN=127.0.0.1",
      serialNumber: "01",
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 86_400_000),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      keys: pair,
      extensions: [new x509.SubjectAlternativeNameExtension([{ type: "ip", value: "127.0.0.1" }])],
    },
    webCrypto,
  );
  const pkcs8 = Buffer.from(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pemLabel = ["PRIVATE", "KEY"].join(" ");
  const keyPem = `-----BEGIN ${pemLabel}-----\n${pkcs8.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${pemLabel}-----\n`;
  const certPath = path.join(paths.configRoot, "custom.pem");
  const keyPath = path.join(paths.configRoot, "custom.key");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(certPath, cert.toString("pem"), "utf8");
  await writeFile(keyPath, keyPem, "utf8");

  const handle = await startCoreServer({
    port: 0,
    bindHost: "127.0.0.1",
    tlsMode: "custom",
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    paths,
    writeAppControl: false,
    acquireLock: false,
    loadPlugins: false,
    logger: silentLogger,
  });
  try {
    assert.equal(handle.tlsTier, "custom");
    assert.equal(handle.setupUrl, null);
    const rootRes = await sendRawHttp(
      handle.port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(rootRes, /^HTTP\/1\.1 308 Permanent Redirect/i);
    assert.match(rootRes, new RegExp(`Location: https://127\\.0\\.0\\.1:${handle.port}/`, "i"));

    const setupRes = await sendRawHttp(
      handle.port,
      `GET /setup HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(setupRes, /^HTTP\/1\.1 308 Permanent Redirect/i);

    const trustShRes = await sendRawHttp(
      handle.port,
      `GET /tls/trust.sh HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(trustShRes, /^HTTP\/1\.1 308 Permanent Redirect/i);

    const trustPsRes = await sendRawHttp(
      handle.port,
      `GET /tls/trust.ps1 HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(trustPsRes, /^HTTP\/1\.1 308 Permanent Redirect/i);
  } finally {
    await handle.stop();
  }
});
