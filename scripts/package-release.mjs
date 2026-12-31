#!/usr/bin/env node
/**
 * Builds a self-contained, zero-devDependencies release tarball for AnyScreenDive
 * (`anyscreendive-<version>-<platform>-<arch>.tar.gz`) and optionally smoke-tests it
 * in a clean temporary directory.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const { values } = parseArgs({
  options: {
    version: { type: "string" },
    "out-dir": { type: "string", default: "release-dist" },
    platform: { type: "string", default: process.platform },
    arch: { type: "string", default: process.arch },
    smoke: { type: "boolean", default: false },
  },
  strict: true,
});

const rawVersion = values.version?.trim();
if (!rawVersion || !/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(rawVersion)) {
  console.error("ERROR: --version <vX.Y.Z> is required.");
  process.exit(2);
}
const version = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
const platform = values.platform.trim();
const arch = values.arch.trim();
if (platform !== "darwin" && platform !== "linux") {
  console.error(`ERROR: Unsupported --platform '${platform}' (expected darwin or linux).`);
  process.exit(2);
}
if (arch !== "arm64" && arch !== "x64") {
  console.error(`ERROR: Unsupported --arch '${arch}' (expected arm64 or x64).`);
  process.exit(2);
}

const outDir = path.resolve(REPO_ROOT, values["out-dir"]);
fs.mkdirSync(outDir, { recursive: true });

const bundleName = `anyscreendive-${version}-${platform}-${arch}`;
const archivePath = path.join(outDir, `${bundleName}.tar.gz`);
const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), "asd-pkg-"));
const stageRoot = path.join(stageParent, bundleName);

const NPM_PACKAGES = [
  "packages/protocol",
  "plugins/chrome-cdp",
  "plugins/usb-android",
  "plugins/vnc-remote-desktop",
  "core",
];

function copyPath(relPath, filter) {
  const src = path.join(REPO_ROOT, relPath);
  const dst = path.join(stageRoot, relPath);
  assert.ok(fs.existsSync(src), `Missing required release input: ${relPath}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, ...(filter ? { filter } : {}) });
}

function isSkydiveRuntimePath(srcPath) {
  const base = path.basename(srcPath);
  if (base === ".venv" || base === "__pycache__" || base === ".pytest_cache" || base === ".ruff_cache") return false;
  if (base.endsWith(".pyc") || base.endsWith(".pyo")) return false;
  const rel = path.relative(path.join(REPO_ROOT, "skydive"), srcPath);
  if (!rel) return true;
  const top = rel.split(path.sep)[0];
  if (top === "tests" || top === "cases") return false;
  return true;
}

function installProdDeps(relPkg) {
  const pkgDir = path.join(stageRoot, relPkg);
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  console.log(`==> Installing production dependencies: ${relPkg}`);
  execFileSync(npmCmd, ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: pkgDir,
    stdio: "inherit",
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  fs.rmSync(path.join(pkgDir, "package-lock.json"), { force: true });
}

async function runSmokeTest() {
  const smokeParent = fs.mkdtempSync(path.join(os.tmpdir(), "asd-release-smoke-"));
  const smokeData = path.join(smokeParent, "data");
  const smokeConfig = path.join(smokeParent, "config");
  const prevData = process.env.ANYSCREENDIVE_DATA_DIR;
  const prevConfig = process.env.ANYSCREENDIVE_CONFIG_DIR;
  const prevAdb = process.env.ADB_SERVER_SOCKET;
  const startedAt = Date.now();
  try {
    console.log(`==> Smoke-testing extracted tarball: ${path.basename(archivePath)}`);
    execFileSync("tar", ["-xzf", archivePath, "-C", smokeParent], { stdio: "inherit" });
    const appDir = path.join(smokeParent, bundleName);

    const cliPath = path.join(appDir, "core/dist/cli.mjs");
    execFileSync(process.execPath, [cliPath, "--version"], { stdio: "inherit" });
    execFileSync(process.execPath, [cliPath, "--help"], { stdio: "ignore" });

    process.env.ANYSCREENDIVE_DATA_DIR = smokeData;
    process.env.ANYSCREENDIVE_CONFIG_DIR = smokeConfig;
    process.env.ADB_SERVER_SOCKET = "tcp:127.0.0.1:1";

    const { startCoreServer } = await import(pathToFileURL(path.join(appDir, "core/dist/core.mjs")).href);
    const handle = await startCoreServer({
      port: 0,
      bindHost: "127.0.0.1",
      tlsMode: "off",
      writeAppControl: false,
      acquireLock: false,
      loadPlugins: true,
    });
    try {
      const homeRes = await fetch(`${handle.baseUrl}/`);
      assert.equal(homeRes.status, 200, "Homepage should return HTTP 200");
      const html = await homeRes.text();
      const assets = [...html.matchAll(/(?:src|href)="(\.?\/[^"]+\.(?:js|css)(?:\?[^"]*)?)"/gi)];
      assert.ok(assets.length > 0, "Homepage should reference built JS/CSS assets");
      for (const m of assets) {
        const assetUrl = new URL(m[1], `${handle.baseUrl}/`);
        const assetRes = await fetch(assetUrl);
        assert.equal(assetRes.status, 200, `Asset ${assetUrl.pathname} should return 200`);
      }

      const healthRes = await fetch(`${handle.baseUrl}/api/v1/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);

      const pluginsRes = await fetch(`${handle.baseUrl}/api/v1/plugins`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(pluginsRes.status, 200);
      const pluginsBody = await pluginsRes.json();
      const ids = new Set((pluginsBody.plugins ?? []).map((p) => p.pluginId ?? p.id));
      for (const expected of ["chrome-cdp", "usb-android", "vnc-remote-desktop"]) {
        assert.ok(ids.has(expected), `Expected built-in plugin '${expected}' to load; got ${[...ids].join(", ")}`);
      }
      console.log(`[ok] Smoke test passed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (plugins=${[...ids].sort().join(",")})`);
    } finally {
      await handle.stop();
    }
  } finally {
    if (prevData === undefined) delete process.env.ANYSCREENDIVE_DATA_DIR;
    else process.env.ANYSCREENDIVE_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ANYSCREENDIVE_CONFIG_DIR;
    else process.env.ANYSCREENDIVE_CONFIG_DIR = prevConfig;
    if (prevAdb === undefined) delete process.env.ADB_SERVER_SOCKET;
    else process.env.ADB_SERVER_SOCKET = prevAdb;
    fs.rmSync(smokeParent, { recursive: true, force: true });
  }
}

try {
  fs.mkdirSync(stageRoot, { recursive: true });
  for (const rootFile of ["package.json", "LICENSE", "THIRD_PARTY_LICENSES.md", "README.md", "README.zh-CN.md"]) {
    copyPath(rootFile);
  }
  for (const pkg of NPM_PACKAGES) {
    copyPath(`${pkg}/package.json`);
    copyPath(`${pkg}/package-lock.json`);
    copyPath(`${pkg}/dist`);
    if (pkg.startsWith("plugins/")) {
      const manifestRel = `${pkg}/anyscreendive-plugin.json`;
      if (fs.existsSync(path.join(REPO_ROOT, manifestRel))) copyPath(manifestRel);
      const skillsRel = `${pkg}/skills`;
      if (fs.existsSync(path.join(REPO_ROOT, skillsRel))) copyPath(skillsRel);
    }
  }
  copyPath("web/workbench/dist");
  copyPath("skydive/pyproject.toml");
  copyPath("skydive/skydive_ext", isSkydiveRuntimePath);
  copyPath("skydive/upstream", isSkydiveRuntimePath);
  copyPath("skills");
  for (const sh of ["scripts/setup.sh", "scripts/setup-linux.sh", "scripts/install.sh"]) {
    copyPath(sh);
    fs.chmodSync(path.join(stageRoot, sh), 0o755);
  }

  for (const pkg of NPM_PACKAGES) {
    installProdDeps(pkg);
  }

  fs.rmSync(archivePath, { force: true });
  console.log(`==> Packing ${archivePath}`);
  execFileSync("tar", ["-czf", archivePath, "-C", stageParent, bundleName], { stdio: "inherit" });
  const sizeMB = (fs.statSync(archivePath).size / 1_048_576).toFixed(1);
  console.log(`[ok] Created ${archivePath} (${sizeMB} MB)`);

  if (values.smoke) {
    await runSmokeTest();
  }
} finally {
  fs.rmSync(stageParent, { recursive: true, force: true });
}
