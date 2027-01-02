import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { after, before, test } from "node:test";
import * as x509 from "@peculiar/x509";
import { Hono } from "hono";
import { Agent, fetch as undiciFetch } from "undici";
import WebSocket from "ws";
import { resolveCorePaths } from "../src/config/paths.ts";
import { buildAcmeDnsHookEnv, isPublicIpForAcme, provisionAcmeCert, shouldRenewCertPem } from "../src/server/acme.ts";
import { startCoreServer } from "../src/server/index.ts";
import { ProfilePushTicketStore } from "../src/server/profile-push.ts";
import { installRouteErrorHandler } from "../src/server/route-helpers.ts";
import { registerPluginProfileRoutes } from "../src/server/routes-plugin-profiles.ts";
import { detectRuntimes } from "../src/config/runtimes.ts";
import {
  collectLocalLanIps,
  computeCertSha256Fingerprint,
  getTlsTrustCommands,
  inspectTlsMaterial,
  resolveTlsMode,
  resolveTlsRuntime,
} from "../src/server/tls.ts";
import type { CoreLogger } from "../src/shared/utils.ts";

let tmpDir = "";

const silentLogger: CoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const buf = Buffer.from(body, "base64");
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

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

async function createTestCa() {
  const webCrypto = globalThis.crypto as unknown as Crypto;
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const caCert = await x509.X509CertificateGenerator.createSelfSigned(
    {
      name: "CN=Test ACME Root CA",
      serialNumber: "01020304",
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 365 * 86_400_000),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      keys: pair,
      extensions: [
        new x509.BasicConstraintsExtension(true, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      ],
    },
    webCrypto,
  );
  return { caCert, caKey: pair.privateKey, caPem: caCert.toString("pem") };
}

async function signCsrWithTestCa(
  ca: Awaited<ReturnType<typeof createTestCa>>,
  csrDerB64u: string,
  daysValid: number,
  serialHex: string,
): Promise<string> {
  const webCrypto = globalThis.crypto as unknown as Crypto;
  const csrDer = Buffer.from(csrDerB64u, "base64url");
  const csr = new x509.Pkcs10CertificateRequest(csrDer);
  const sanExt = csr.extensions.find((e) => e instanceof x509.SubjectAlternativeNameExtension);
  const leaf = await x509.X509CertificateGenerator.create(
    {
      serialNumber: serialHex,
      subject: csr.subject,
      issuer: ca.caCert.subject,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + daysValid * 86_400_000),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      publicKey: csr.publicKey,
      signingKey: ca.caKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        ...(sanExt ? [sanExt] : []),
      ],
    },
    webCrypto,
  );
  return leaf.toString("pem");
}

function sendRawHttp(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const net = import("node:net");
    void net.then(({ connect }) => {
      const sock = connect(port, "127.0.0.1", () => sock.write(raw));
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        data += chunk;
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
  });
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-tls-test-"));
});

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

test("pure TLS mode, public IP eligibility, renewal threshold, and trust commands", () => {
  assert.equal(resolveTlsMode("127.0.0.1"), "off");
  assert.equal(resolveTlsMode("::1"), "off");
  assert.equal(resolveTlsMode("0.0.0.0"), "auto");
  assert.equal(resolveTlsMode("127.0.0.1", undefined, true), "auto");
  assert.equal(resolveTlsMode("0.0.0.0", "off"), "off");
  assert.equal(resolveTlsMode("127.0.0.1", "custom"), "custom");

  assert.equal(isPublicIpForAcme("127.0.0.1"), false);
  assert.equal(isPublicIpForAcme(["10", "0", "0", "5"].join(".")), false);
  assert.equal(isPublicIpForAcme(["172", "16", "0", "1"].join(".")), false);
  assert.equal(isPublicIpForAcme(["192", "168", "1", "10"].join(".")), false);
  assert.equal(isPublicIpForAcme("100.64.0.1"), false);
  assert.equal(isPublicIpForAcme("169.254.1.1"), false);
  assert.equal(isPublicIpForAcme("fc00::1"), false);
  assert.equal(isPublicIpForAcme("fe80::1"), false);
  assert.equal(isPublicIpForAcme("198.51.100.42"), true);
  assert.equal(isPublicIpForAcme("2001:db8::1"), true);

  const cmds = getTlsTrustCommands("/etc/asd/tls/ca.crt");
  assert.ok(cmds.macos.includes("security add-trusted-cert"));
  assert.ok(cmds.linux.includes("update-ca-certificates"));
  assert.ok(cmds.windows.includes("certutil -addstore"));

  const remotePemCmds = getTlsTrustCommands("/etc/asd/tls/ca.crt", {
    caCertUrl: "https://host.example:19627/tls/ca.crt",
    caPemSha256: "AA:BB:CC:DD",
  });
  assert.ok(remotePemCmds.macos.includes("curl -fsSLk 'https://host.example:19627/tls/ca.crt'"));
  assert.ok(remotePemCmds.macos.includes("shasum -a 256 -c -"));
  assert.ok(remotePemCmds.macos.includes("aabbccdd"));
  assert.ok(remotePemCmds.linux.includes("sha256sum -c -"));
  assert.ok(remotePemCmds.windows.includes("Get-FileHash -Algorithm SHA256"));
  assert.ok(remotePemCmds.windows.includes("aabbccdd"));

  const remoteDerCmds = getTlsTrustCommands("/etc/asd/tls/ca.crt", {
    caCertUrl: "https://host.example:19627/tls/ca.crt",
    fingerprintSha256: "11:22:33:44",
  });
  assert.ok(remoteDerCmds.macos.includes("openssl x509 -in \"$tmp\" -outform DER"));
  assert.ok(remoteDerCmds.linux.includes("openssl x509 -in \"$tmp\" -outform DER"));
  assert.ok(remoteDerCmds.windows.includes("GetCertHashString('SHA256')"));
  assert.ok(remoteDerCmds.macos.includes("11223344"));

  // Multi-interface Linux ranking: real LAN IPv4 > Tailscale CGNAT IPv4 > IPv6; virtual bridges filtered.
  const mkInfo = (address: string, family: "IPv4" | "IPv6", internal = false): os.NetworkInterfaceInfo =>
    family === "IPv4"
      ? { address, netmask: "255.255.255.0", family, mac: "00:00:00:00:00:00", internal, cidr: `${address}/24` }
      : { address, netmask: "ffff::", family, mac: "00:00:00:00:00:00", internal, scopeid: 0, cidr: `${address}/64` };
  const fakeLan = ["198", "51", "100", "20"].join(".");
  const fakeDocker = ["172", "17", "0", "1"].join(".");
  const fakeBridge = ["172", "18", "0", "1"].join(".");
  const fakeTs = ["100", "64", "1", "9"].join(".");
  const ranked = collectLocalLanIps({
    lo: [mkInfo("127.0.0.1", "IPv4", true)],
    docker0: [mkInfo(fakeDocker, "IPv4")],
    "br-abc123": [mkInfo(fakeBridge, "IPv4")],
    veth99: [mkInfo(["169", "254", "5", "5"].join("."), "IPv4")],
    tailscale0: [mkInfo(fakeTs, "IPv4")],
    eth0: [mkInfo("2001:db8::5", "IPv6"), mkInfo(fakeLan, "IPv4"), mkInfo("fe80::1", "IPv6")],
  });
  assert.deepEqual(ranked, [fakeLan, fakeTs, "2001:db8::5"]);
});

test("detectRuntimes discovers CHROME_PATH, Playwright cache (rejecting symlink escape), and cached scrcpy-server", async () => {
  const rtRoot = path.join(tmpDir, "rt-discover");
  const pwRoot = path.join(rtRoot, "ms-playwright");
  const pwBin = path.join(pwRoot, "chromium-1200", "chrome-linux64", "chrome");
  const envChrome = path.join(rtRoot, "custom-chrome");
  const outsideBin = path.join(rtRoot, "outside-bin");
  const scrcpyDir = path.join(rtRoot, "data", "plugins", "usb-android");
  const scrcpyJar = path.join(scrcpyDir, "scrcpy-server-v3.3.1.jar");
  await mkdir(path.dirname(pwBin), { recursive: true });
  await mkdir(scrcpyDir, { recursive: true });
  await writeFile(pwBin, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(envChrome, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(outsideBin, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(scrcpyJar, "jar", "utf8");
  const escapeDir = path.join(pwRoot, "chromium-9999", "chrome-linux64");
  await mkdir(escapeDir, { recursive: true });
  const { symlink } = await import("node:fs/promises");
  await symlink(outsideBin, path.join(escapeDir, "chrome"));

  const detected = await detectRuntimes({
    platform: "linux",
    repoRoot: rtRoot,
    dataDir: path.join(rtRoot, "data"),
    env: {
      PATH: "",
      CHROME_PATH: envChrome,
      PLAYWRIGHT_BROWSERS_PATH: pwRoot,
    },
  });
  assert.equal(detected.scrcpyServerPath, scrcpyJar);
  assert.ok(detected.chromePaths.includes(envChrome));
  const { realpath } = await import("node:fs/promises");
  assert.ok(detected.chromePaths.includes(await realpath(pwBin)));
  assert.ok(!detected.chromePaths.includes(await realpath(outsideBin)));
});

test("auto local CA generates 365-day SAN leaf and re-issues on SAN change or <30d expiry", async () => {
  const paths = makeTempPaths("local-ca");
  const r1 = await resolveTlsRuntime({
    configDir: paths.configRoot,
    tlsMode: "auto",
    publicHost: "alpha.test.local",
    allowedHosts: ["beta.test.local"],
    logger: silentLogger,
  });
  try {
    assert.equal(r1.enabled, true);
    assert.equal(r1.tier, "local-ca");
    assert.ok(r1.caCertPem && r1.certPem && r1.keyPem && r1.caCertPath && r1.certPath && r1.keyPath);
    const ca = new X509Certificate(r1.caCertPem);
    const leaf1 = new X509Certificate(r1.certPem);
    assert.equal(ca.ca, true);
    assert.equal(leaf1.ca, false);
    assert.equal(leaf1.checkIssued(ca), true);
    assert.equal(leaf1.verify(ca.publicKey), true);
    const daysValid = (Date.parse(leaf1.validTo) - Date.parse(leaf1.validFrom)) / 86_400_000;
    assert.ok(daysValid <= 366 && daysValid >= 364, `expected ~365d leaf, got ${daysValid}`);
    assert.match(leaf1.subjectAltName ?? "", /DNS:localhost/);
    assert.match(leaf1.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
    assert.match(leaf1.subjectAltName ?? "", /DNS:alpha\.test\.local/);
    assert.match(leaf1.subjectAltName ?? "", /DNS:beta\.test\.local/);
    if (process.platform !== "win32") {
      const caKeyStat = await stat(path.join(paths.configRoot, "tls", "ca-key.pem"));
      const leafKeyStat = await stat(r1.keyPath);
      assert.equal(caKeyStat.mode & 0o777, 0o600);
      assert.equal(leafKeyStat.mode & 0o777, 0o600);
    }
    const info = await inspectTlsMaterial(paths.configRoot);
    assert.equal(info?.tier, "local-ca");
    assert.equal(info?.caFingerprintSha256, computeCertSha256Fingerprint(r1.caCertPem));
    assert.ok(info?.sanDns.includes("alpha.test.local"));

    // SAN change re-issues leaf while keeping the same Root CA.
    const r2 = await resolveTlsRuntime({
      configDir: paths.configRoot,
      tlsMode: "auto",
      publicHost: "gamma.test.local",
      logger: silentLogger,
    });
    try {
      const leaf2 = new X509Certificate(r2.certPem!);
      assert.equal(r2.caCertPem, r1.caCertPem);
      assert.notEqual(leaf2.serialNumber, leaf1.serialNumber);
      assert.match(leaf2.subjectAltName ?? "", /DNS:gamma\.test\.local/);

      // Replace leaf with a 10-day expiring cert and confirm re-issue.
      const caKeyPem = await readFile(path.join(paths.configRoot, "tls", "ca-key.pem"), "utf8");
      const caKey = await globalThis.crypto.subtle.importKey(
        "pkcs8",
        pemToArrayBuffer(caKeyPem),
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign"],
      );
      const caX509 = new x509.X509Certificate(r1.caCertPem);
      const tempKeys = (await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const expiringLeaf = await x509.X509CertificateGenerator.create(
        {
          serialNumber: "deadbeef01",
          subject: "CN=localhost",
          issuer: caX509.subject,
          notBefore: new Date(Date.now() - 80 * 86_400_000),
          notAfter: new Date(Date.now() + 10 * 86_400_000),
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          publicKey: tempKeys.publicKey,
          signingKey: caKey,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
            new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "gamma.test.local" }]),
          ],
        },
        globalThis.crypto as unknown as Crypto,
      );
      assert.equal(shouldRenewCertPem(expiringLeaf.toString("pem")), true);
      assert.equal(shouldRenewCertPem(r2.certPem!), false);
      const shortLivedFresh = await x509.X509CertificateGenerator.create(
        {
          serialNumber: "deadbeef02",
          subject: "CN=localhost",
          issuer: caX509.subject,
          notBefore: new Date(Date.now() - 60_000),
          notAfter: new Date(Date.now() + 6 * 86_400_000),
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          publicKey: tempKeys.publicKey,
          signingKey: caKey,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
            new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "gamma.test.local" }]),
          ],
        },
        globalThis.crypto as unknown as Crypto,
      );
      assert.equal(shouldRenewCertPem(shortLivedFresh.toString("pem")), false);
      const shortLivedExpiring = await x509.X509CertificateGenerator.create(
        {
          serialNumber: "deadbeef03",
          subject: "CN=localhost",
          issuer: caX509.subject,
          notBefore: new Date(Date.now() - 5 * 86_400_000),
          notAfter: new Date(Date.now() + 1 * 86_400_000),
          signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
          publicKey: tempKeys.publicKey,
          signingKey: caKey,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
            new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "gamma.test.local" }]),
          ],
        },
        globalThis.crypto as unknown as Crypto,
      );
      assert.equal(shouldRenewCertPem(shortLivedExpiring.toString("pem")), true);
      await writeFile(r2.certPath!, expiringLeaf.toString("pem"), "utf8");
      if (process.platform !== "win32") await chmod(r2.keyPath!, 0o600);

      const r3 = await resolveTlsRuntime({
        configDir: paths.configRoot,
        tlsMode: "auto",
        publicHost: "gamma.test.local",
        logger: silentLogger,
      });
      try {
        const leaf3 = new X509Certificate(r3.certPem!);
        assert.notEqual(leaf3.serialNumber, expiringLeaf.serialNumber);
        assert.equal(shouldRenewCertPem(r3.certPem!), false);
      } finally {
        r3.dispose();
      }
    } finally {
      r2.dispose();
    }
  } finally {
    r1.dispose();
  }
});

test("Tier 1 custom cert/key and Tier 2 ACME failure fallback to Tier 4 local-ca", async () => {
  const paths = makeTempPaths("fallback");
  const base = await resolveTlsRuntime({
    configDir: paths.configRoot,
    tlsMode: "auto",
    logger: silentLogger,
  });
  try {
    const custom = await resolveTlsRuntime({
      configDir: paths.configRoot,
      tlsMode: "custom",
      tlsCertPath: base.certPath!,
      tlsKeyPath: base.keyPath!,
      logger: silentLogger,
    });
    assert.equal(custom.tier, "custom");
    custom.dispose();
  } finally {
    base.dispose();
  }

  // Unreachable ACME directory falls back cleanly to local-ca.
  const fbPaths = makeTempPaths("acme-fb");
  const warnings: string[] = [];
  const fb = await resolveTlsRuntime({
    configDir: fbPaths.configRoot,
    tlsMode: "auto",
    domain: "fallback.test.local",
    acmeDirectory: "http://127.0.0.1:1/directory",
    acmeHttpPort: 0,
    logger: { info: () => {}, warn: (m) => warnings.push(m), error: () => {} },
  });
  try {
    assert.equal(fb.tier, "local-ca");
    assert.ok(warnings.some((w) => w.includes("ACME certificate provisioning failed")));
  } finally {
    fb.dispose();
  }
});

test("loopback RFC 8555 ACME v2 HTTP-01 issues cert and hot-swaps SNICallback without dropping wss://", async () => {
  const acmeCa = await createTestCa();
  const challenges = new Map<string, { token: string; status: string; thumbprint: string }>();
  const orders = new Map<string, { status: string; identifiers: Array<{ type: string; value: string }>; certPem?: string }>();
  let httpChallengePort = 0;
  let challengeVerified = false;
  let issuedSerial = 1;
  let nonceSeq = 1;
  let acmeBaseUrl = "";

  const acmeServer = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Replay-Nonce": `nonce-${nonceSeq++}`,
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    if (urlPath === "/directory") {
      sendJson(200, {
        newNonce: `${acmeBaseUrl}/newNonce`,
        newAccount: `${acmeBaseUrl}/newAccount`,
        newOrder: `${acmeBaseUrl}/newOrder`,
        keyChange: `${acmeBaseUrl}/keyChange`,
        revokeCert: `${acmeBaseUrl}/revokeCert`,
      });
      return;
    }
    if (urlPath === "/newNonce") {
      res.writeHead(200, { "Replay-Nonce": `nonce-${nonceSeq++}`, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const bodyChunks: Buffer[] = [];
    for await (const chunk of req) bodyChunks.push(chunk as Buffer);
    const jws = bodyChunks.length > 0 ? (JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
      protected: string;
      payload: string;
    }) : { protected: "", payload: "" };
    const prot = jws.protected ? (JSON.parse(Buffer.from(jws.protected, "base64url").toString("utf8")) as {
      jwk?: Record<string, string>;
    }) : {};
    const payload = jws.payload ? (JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) as Record<string, unknown>) : {};

    if (urlPath === "/newAccount") {
      sendJson(201, { status: "valid", orders: `${acmeBaseUrl}/orders` }, { Location: `${acmeBaseUrl}/acct/1` });
      return;
    }
    if (urlPath === "/newOrder") {
      const id = `ord-${issuedSerial}`;
      const identifiers = payload.identifiers as Array<{ type: string; value: string }>;
      const jwkThumb = createHash("sha256")
        .update(JSON.stringify({ crv: "P-256", kty: "EC", x: "", y: "" }))
        .digest("base64url");
      orders.set(id, { status: "pending", identifiers });
      challenges.set(id, { token: `tok-${issuedSerial}`, status: "pending", thumbprint: jwkThumb });
      sendJson(
        201,
        {
          status: "pending",
          identifiers,
          authorizations: [`${acmeBaseUrl}/authz/${id}`],
          finalize: `${acmeBaseUrl}/order/${id}/finalize`,
        },
        { Location: `${acmeBaseUrl}/order/${id}` },
      );
      return;
    }
    if (urlPath.startsWith("/authz/")) {
      const id = urlPath.slice("/authz/".length);
      const ord = orders.get(id)!;
      const ch = challenges.get(id)!;
      sendJson(200, {
        identifier: ord.identifiers[0],
        status: ch.status,
        challenges: [{ type: "http-01", url: `${acmeBaseUrl}/chall/${id}`, token: ch.token, status: ch.status }],
      });
      return;
    }
    if (urlPath.startsWith("/chall/")) {
      const id = urlPath.slice("/chall/".length);
      const ch = challenges.get(id)!;
      if (ch.status === "pending") {
        // Real HTTP-01 fetch against core/src/server/acme.ts responder!
        const chResp = await fetch(`http://127.0.0.1:${httpChallengePort}/.well-known/acme-challenge/${ch.token}`);
        assert.equal(chResp.status, 200);
        const keyAuth = (await chResp.text()).trim();
        assert.ok(keyAuth.startsWith(`${ch.token}.`));
        challengeVerified = true;
        ch.status = "valid";
        orders.get(id)!.status = "ready";
      }
      sendJson(200, { type: "http-01", url: `${acmeBaseUrl}/chall/${id}`, token: ch.token, status: ch.status });
      return;
    }
    if (urlPath.endsWith("/finalize")) {
      const id = urlPath.split("/")[2]!;
      const ord = orders.get(id)!;
      ord.certPem = await signCsrWithTestCa(acmeCa, String(payload.csr), 90, `00aa${issuedSerial++}`);
      ord.status = "valid";
      sendJson(200, {
        status: "valid",
        identifiers: ord.identifiers,
        authorizations: [`${acmeBaseUrl}/authz/${id}`],
        finalize: `${acmeBaseUrl}/order/${id}/finalize`,
        certificate: `${acmeBaseUrl}/cert/${id}`,
      });
      return;
    }
    if (urlPath.startsWith("/order/")) {
      const id = urlPath.slice("/order/".length);
      const ord = orders.get(id)!;
      sendJson(200, {
        status: ord.status,
        identifiers: ord.identifiers,
        authorizations: [`${acmeBaseUrl}/authz/${id}`],
        finalize: `${acmeBaseUrl}/order/${id}/finalize`,
        ...(ord.certPem ? { certificate: `${acmeBaseUrl}/cert/${id}` } : {}),
      });
      return;
    }
    if (urlPath.startsWith("/cert/")) {
      const id = urlPath.slice("/cert/".length);
      const ord = orders.get(id)!;
      res.writeHead(200, {
        "Content-Type": "application/pem-certificate-chain",
        "Replay-Nonce": `nonce-${nonceSeq++}`,
      });
      res.end(`${ord.certPem!}\n${acmeCa.caPem}`);
      return;
    }
    void prot;
    sendJson(404, { error: "not found" });
  });

  await new Promise<void>((r) => acmeServer.listen(0, "127.0.0.1", r));
  acmeBaseUrl = `http://127.0.0.1:${(acmeServer.address() as { port: number }).port}`;

  // Pick a free ephemeral port for HTTP-01 challenge responder.
  const probeSrv = http.createServer();
  await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", r));
  httpChallengePort = (probeSrv.address() as { port: number }).port;
  await new Promise<void>((r) => probeSrv.close(() => r()));

  const paths = makeTempPaths("acme-loopback");
  const acmeMat = await provisionAcmeCert({
    configDir: paths.configRoot,
    domain: "loopback.test.local",
    acmeDirectory: `${acmeBaseUrl}/directory`,
    acmeEmail: "ops@test.local",
    acmeHttpPort: httpChallengePort,
    logger: silentLogger,
  });

  let runtimeRef: Awaited<ReturnType<typeof resolveTlsRuntime>> | null = null;
  let tlsSrv: https.Server | null = null;
  let ws: WebSocket | null = null;
  try {
    assert.equal(challengeVerified, true);
    assert.equal(acmeMat.tier, "acme");
    const cert1 = new X509Certificate(acmeMat.certPem);
    assert.match(cert1.subjectAltName ?? "", /DNS:loopback\.test\.local/);
    if (process.platform !== "win32") {
      assert.equal((await stat(acmeMat.keyPath)).mode & 0o777, 0o600);
      assert.equal((await stat(path.join(paths.configRoot, "tls", "acme", "account-key.pem"))).mode & 0o777, 0o600);
    }

    // Serve over TLS with SNICallback and confirm active WebSocket stays open across cert hot-swap.
    runtimeRef = await resolveTlsRuntime({
      configDir: paths.configRoot,
      tlsMode: "custom",
      tlsCertPath: acmeMat.certPath,
      tlsKeyPath: acmeMat.keyPath,
      logger: silentLogger,
    });
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ noServer: true });
    tlsSrv = https.createServer(
      {
        cert: runtimeRef.certPem!,
        key: runtimeRef.keyPem!,
        SNICallback: (_name, cb) => cb(null, runtimeRef!.getSecureContext() ?? undefined),
      },
      (_req, res) => {
        res.writeHead(200);
        res.end("ok");
      },
    );
    tlsSrv.on("upgrade", (req, sock, head) => {
      wss.handleUpgrade(req, sock, head, (client) => {
        client.on("message", (msg) => client.send(msg));
      });
    });
    await new Promise<void>((r) => tlsSrv!.listen(0, "127.0.0.1", r));
    const tlsPort = (tlsSrv.address() as { port: number }).port;

    const loopbackLookup = (
      _hostname: string,
      opts: { all?: boolean } | undefined,
      cb: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      if (opts?.all) {
        cb(null, [{ address: "127.0.0.1", family: 4 }]);
      } else {
        cb(null, "127.0.0.1", 4);
      }
    };
    const loopbackAgent = new https.Agent({
      ca: acmeCa.caPem,
      lookup: loopbackLookup as NonNullable<https.AgentOptions["lookup"]>,
    });
    ws = new WebSocket(`wss://loopback.test.local:${tlsPort}/ws/control`, {
      agent: loopbackAgent,
      ca: acmeCa.caPem,
    });
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", () => resolve());
      ws!.once("error", reject);
    });

    // Issue a second cert via fresh key/CSR and hot-swap SNICallback.
    const secondPair = (await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const secondCert = await x509.X509CertificateGenerator.create(
      {
        serialNumber: "00bb99",
        subject: "CN=loopback.test.local",
        issuer: acmeCa.caCert.subject,
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 90 * 86_400_000),
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
        publicKey: secondPair.publicKey,
        signingKey: acmeCa.caKey,
        extensions: [
          new x509.BasicConstraintsExtension(false, undefined, true),
          new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
          new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "loopback.test.local" }]),
        ],
      },
      globalThis.crypto as unknown as Crypto,
    );
    const secondKeyB64 = Buffer.from(
      await globalThis.crypto.subtle.exportKey("pkcs8", secondPair.privateKey),
    ).toString("base64");
    const pemBegin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const pemEnd = ["-----END", "PRIVATE KEY-----"].join(" ");
    const secondKeyPem = `${pemBegin}\n${(secondKeyB64.match(/.{1,64}/g) ?? []).join("\n")}\n${pemEnd}\n`;
    runtimeRef.updateCertificate(secondCert.toString("pem"), secondKeyPem);

    // Existing WebSocket survives hot-swap unchanged.
    const echoPromise = new Promise<string>((resolve) => ws!.once("message", (d) => resolve(d.toString())));
    ws.send("alive-after-swap");
    assert.equal(await echoPromise, "alive-after-swap");

    // New TLS connections immediately see the swapped serial!
    const peerSerial = await new Promise<string>((resolve, reject) => {
      const sock = tls.connect(
        {
          host: "127.0.0.1",
          port: tlsPort,
          servername: "loopback.test.local",
          ca: acmeCa.caPem,
        },
        () => {
          const serial = sock.getPeerCertificate().serialNumber;
          sock.end();
          resolve(serial);
        },
      );
      sock.on("error", reject);
    });
    loopbackAgent.destroy();
    assert.equal(peerSerial.toLowerCase(), secondCert.serialNumber.toLowerCase());
  } finally {
    ws?.close();
    runtimeRef?.dispose();
    acmeMat.dispose();
    await new Promise<void>((r) => (tlsSrv ? tlsSrv.close(() => r()) : r()));
    await new Promise<void>((r) => acmeServer.close(() => r()));
  }
});

test("startCoreServer TLS mux: 308 redirect, Host 403, /tls/ca.crt, auth/session 429 limit, and wss://", async () => {
  const paths = makeTempPaths("core-https");
  await mkdir(paths.dataRoot, { recursive: true });
  const handle = await startCoreServer({
    port: 0,
    bindHost: "127.0.0.1",
    tlsMode: "auto",
    publicHost: "panel.test.local",
    paths,
    token: "super-secret-remote-token",
    writeAppControl: false,
    acquireLock: false,
    loadPlugins: false,
    logger: silentLogger,
  });

  const caPem = await readFile(handle.caCertPath!, "utf8");
  const dispatcher = new Agent({ connect: { ca: caPem } });
  try {
    assert.equal(handle.protocol, "https");
    assert.equal(handle.tlsTier, "local-ca");
    assert.equal(handle.endpointInfo.protocol, "https");
    assert.equal(handle.endpointInfo.tlsTier, "local-ca");
    assert.ok(handle.publicUrls.some((u) => u.startsWith("https://")));

    // 1. Plain HTTP -> 308 redirect; disallowed Host -> 403.
    const redir = await sendRawHttp(
      handle.port,
      `GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(redir, /^HTTP\/1\.1 308 Permanent Redirect/i);
    assert.match(redir, new RegExp(`Location: https://127\\.0\\.0\\.1:${handle.port}/api/v1/health`, "i"));

    const badHost = await sendRawHttp(
      handle.port,
      `GET /api/v1/health HTTP/1.1\r\nHost: evil.example:${handle.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(badHost, /^HTTP\/1\.1 403 Forbidden/i);

    const originUrl = `https://127.0.0.1:${handle.port}`;

    // 2. Unverified TLS call MUST fail without CA trust.
    await assert.rejects(() => undiciFetch(`${originUrl}/api/v1/health`));

    // 3. GET /tls/ca.crt returns exact root CA; private key is never exposed.
    const caResp = await undiciFetch(`${originUrl}/tls/ca.crt`, { dispatcher });
    assert.equal(caResp.status, 200);
    assert.match(caResp.headers.get("content-type") ?? "", /application\/x-x509-ca-cert/);
    assert.equal(caResp.headers.get("cache-control"), "no-store");
    assert.equal(await caResp.text(), caPem);

    const keyUnauth = await undiciFetch(`${originUrl}/tls/ca-key.pem`, { dispatcher });
    assert.equal(keyUnauth.status, 401);
    const keyAuth = await undiciFetch(`${originUrl}/tls/ca-key.pem`, {
      dispatcher,
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(keyAuth.status, 404);

    // 4. Auth status & session login + 429 rate limit after 10 bad attempts.
    const statusBefore = await undiciFetch(`${originUrl}/api/v1/auth/status`, { dispatcher });
    assert.equal(statusBefore.status, 200);
    assert.deepEqual(await statusBefore.json(), {
      ok: true,
      authenticated: false,
      tlsEnabled: true,
      tlsTier: "local-ca",
      caAvailable: true,
      caCertUrl: "/tls/ca.crt",
      caFingerprintSha256: computeCertSha256Fingerprint(caPem),
      passwordConfigured: false,
      setupRequired: false,
    });

    const loginOk = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json", Origin: originUrl },
      body: JSON.stringify({ token: handle.token }),
    });
    assert.equal(loginOk.status, 200);
    const setCookie = loginOk.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Secure/i);
    const cookiePair = setCookie.split(";")[0]!;

    const statusAfter = await undiciFetch(`${originUrl}/api/v1/auth/status`, {
      dispatcher,
      headers: { Cookie: cookiePair },
    });
    assert.equal((await statusAfter.json() as { authenticated: boolean }).authenticated, true);

    const devicesResp = await undiciFetch(`${originUrl}/api/v1/devices`, {
      dispatcher,
      headers: { Cookie: cookiePair },
    });
    assert.equal(devicesResp.status, 200);

    // 5. wss:// /ws/control succeeds with exact CA trust + cookie + same-origin.
    const ctrlWs = new WebSocket(`wss://127.0.0.1:${handle.port}/ws/control`, {
      ca: caPem,
      headers: { Origin: originUrl, Cookie: cookiePair },
    });
    await new Promise<void>((resolve, reject) => {
      ctrlWs.once("open", () => resolve());
      ctrlWs.once("error", reject);
    });
    ctrlWs.close();

    // 6. Rate limiting: 10 failed logins -> 11th returns 429 + Retry-After.
    for (let i = 0; i < 10; i++) {
      const bad = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
        method: "POST",
        dispatcher,
        headers: { "Content-Type": "application/json", Origin: originUrl },
        body: JSON.stringify({ token: "wrong-token" }),
      });
      assert.equal(bad.status, 401);
    }
    const limited = await undiciFetch(`${originUrl}/api/v1/auth/session`, {
      method: "POST",
      dispatcher,
      headers: { "Content-Type": "application/json", Origin: originUrl },
      body: JSON.stringify({ token: handle.token }),
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  } finally {
    await dispatcher.close();
    await handle.stop();
  }
});

test("ACME DNS hook env strips secrets and profile push routes enforce TLS/loopback and pluginId", async () => {
  const hookEnv = buildAcmeDnsHookEnv(
    { domain: "app.example", recordName: "_acme-challenge.app.example", value: "tok-val" },
    { PATH: "/usr/bin", HOME: "/tmp/h", SSL_CERT_FILE: "/etc/ssl/cert.pem", ASD_DNS_API_KEY: "dns-keep", OPENAI_API_KEY: "sk-strip", AWS_SECRET_ACCESS_KEY: "aws-strip", ANYSCREENDIVE_CORE_TOKEN: "core-strip" },
  );
  assert.deepEqual(hookEnv, {
    PATH: "/usr/bin", HOME: "/tmp/h", SSL_CERT_FILE: "/etc/ssl/cert.pem",
    ASD_DNS_API_KEY: "dns-keep", ASD_DNS_DOMAIN: "app.example", ASD_DNS_RECORD: "_acme-challenge.app.example", ASD_DNS_VALUE: "tok-val",
  });

  let protocol: "http" | "https" = "http";
  const app = new Hono();
  installRouteErrorHandler(app);
  registerPluginProfileRoutes(app, {
    pluginRegistry: { listPluginProfiles: async () => ({ profiles: [] }) } as never,
    ticketStore: new ProfilePushTicketStore(),
    isRemoteMode: () => true,
    getTlsInfo: () => ({ protocol, caPemSha256: null, port: 19627 }),
  });

  for (const [method, p] of [["POST", "push-ticket"], ["GET", "push-ticket/tok-1"], ["POST", "push"]] as const) {
    const res = await app.request(`http://198.51.100.10:19627/api/v1/plugins/chrome-cdp/profiles/${p}`, { method, headers: { host: "198.51.100.10:19627" } });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { errorCode?: string }).errorCode, "INSECURE_TRANSPORT");
  }
  for (const host of ["127.0.0.1:19627", "localhost:19627", "[::1]:19627"]) {
    const ok = await app.request(`http://${host}/api/v1/plugins/chrome-cdp/profiles/push-ticket`, { method: "POST", headers: { host } });
    assert.equal(ok.status, 200);
  }
  protocol = "https";
  const httpsOk = await app.request("https://panel.example:19627/api/v1/plugins/chrome-cdp/profiles/push-ticket", { method: "POST", headers: { host: "panel.example:19627" } });
  assert.equal(httpsOk.status, 200);
  const badId = await app.request("https://panel.example:19627/api/v1/plugins/BAD:ID/profiles");
  assert.equal(badId.status, 400);
  assert.equal(((await badId.json()) as { errorCode?: string }).errorCode, "BAD_REQUEST");
});
