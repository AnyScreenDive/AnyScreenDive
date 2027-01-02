import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parseGenerationId, validateInstanceConfig } from "@anyscreendive/protocol";
import {
  ADB_NO_PERMISSIONS_HINT,
  ADB_OFFLINE_HINT,
  ADB_UNAUTHORIZED_HINT,
  AdbClient,
  WIRELESS_INSTANCE_CONFIG_SCHEMA,
  WirelessInstanceStore,
  classifyAdbConnectOutput,
  classifyAdbSerial,
  formatWirelessSerial,
  isLoopbackHostname,
  parseAdbDevices,
  parseWirelessHostPort,
  parseWirelessInstanceInput,
  resolveAdbEnvCandidates,
} from "../src/adb.ts";
import {
  AdbSmartSocketError,
  smartDeviceExecBuffer,
  smartHostQuery,
} from "../src/adb-smartsocket.ts";
import { IDLE_SESSION_KEEPALIVE_MS, buildDeviceList, createPlugin } from "../src/index.ts";
import {
  DEFAULT_SCRCPY_SERVER_SHA256,
  ScrcpyDeviceSession,
  buildScrcpyDownloadCandidates,
  computePreFrameBackoffMs,
  isTrustedScrcpyJarFile,
  isValidScrcpyJar,
  resolveScrcpyServer,
  summarizeScrcpyFailure,
  truncateUtf8,
} from "../src/scrcpy-stream.ts";
import {
  FOREGROUND_SNAPSHOT_MARKERS,
  executeAndroidTool,
  isAllowedOpenUrl,
  isBlockedLoopbackOpenUrl,
  parseFocusedWindow,
  parseForegroundAndImeSnapshot,
  parseInstalledPackages,
  parseResolvedActivity,
  validateApkPathInput,
} from "../src/tools.ts";

test("parseAdbDevices supports macOS, Linux, Windows WinUSB (no usb: token), wireless, and emulator", () => {
  const output = [
    "List of devices attached",
    "* daemon started successfully",
    "R5CT123456A            device usb:1-2 product:panther model:Pixel_7 device:panther transport_id:1",
    "WINUSB99887            device model:Galaxy_S24 transport_id:2",
    "LINDEV4455             unauthorized transport_id:3",
    "198.51.100.20:5555    device product:qcom model:Test_Phone transport_id:4",
    "emulator-5554          device model:sdk_gphone64 transport_id:5",
    "DUP_SERIAL             offline transport_id:6",
    "DUP_SERIAL             device transport_id:7",
  ].join("\n");

  const devices = parseAdbDevices(output);
  assert.equal(devices.length, 6);
  assert.deepEqual(devices[0], {
    serial: "R5CT123456A",
    kind: "usb",
    model: "Pixel 7",
    state: "device",
    isReady: true,
    transportId: "1",
  });
  assert.equal(devices[1]?.serial, "WINUSB99887");
  assert.equal(devices[1]?.kind, "usb");
  assert.equal(devices[2]?.state, "unauthorized");
  assert.equal(devices[2]?.isReady, false);
  assert.equal(devices[2]?.statusHint, ADB_UNAUTHORIZED_HINT);
  assert.equal(devices[3]?.kind, "wireless");
  assert.equal(devices[4]?.kind, "emulator");
  assert.equal(devices[5]?.serial, "DUP_SERIAL");
  assert.equal(devices[5]?.state, "device");
  assert.equal(devices[5]?.transportId, "7");
});

test("parseAdbDevices preserves Linux no permissions (with or without known serial) and offline hints", () => {
  const output = [
    "List of devices attached",
    "R5CT999999B            no permissions (verify udev rules); see [http://developer.android.com/tools/device.html] transport_id:9",
    "????????????           no permissions",
    "OFFLINEDEV1            offline transport_id:10",
  ].join("\n");

  const devices = parseAdbDevices(output);
  assert.equal(devices.length, 3);
  assert.equal(devices[0]?.serial, "R5CT999999B");
  assert.equal(devices[0]?.state, "no permissions");
  assert.equal(devices[0]?.isReady, false);
  assert.equal(devices[0]?.statusHint, ADB_NO_PERMISSIONS_HINT);
  assert.equal(devices[1]?.serial, "adb-no-permissions");
  assert.equal(devices[1]?.state, "no permissions");
  assert.equal(devices[1]?.statusHint, ADB_NO_PERMISSIONS_HINT);
  assert.equal(devices[2]?.state, "offline");
  assert.equal(devices[2]?.statusHint, ADB_OFFLINE_HINT);
});

test("scrcpy failure summarization, UTF-8 close-reason truncation, and pre-frame backoff", () => {
  const trace = [
    "[server] INFO: Device: [Google] Pixel 7",
    "ERROR: Exception on thread Thread[video,5,main]",
    "java.lang.IllegalArgumentException: Failed to find video/avc encoder",
    "    at com.genymobile.scrcpy.video.ScreenEncoder.createFormat(ScreenEncoder.java:92)",
  ].join("\n");
  assert.equal(
    summarizeScrcpyFailure(trace),
    "java.lang.IllegalArgumentException: Failed to find video/avc encoder",
  );
  assert.equal(summarizeScrcpyFailure("   "), "scrcpy-server exited");

  const multiByte = `编码器失败:${"啊".repeat(60)}`;
  const truncated = truncateUtf8(multiByte, 120);
  assert.ok(new TextEncoder().encode(truncated).byteLength <= 120);
  assert.ok(!truncated.includes("\uFFFD"));

  assert.equal(computePreFrameBackoffMs(0, false), 0);
  assert.equal(computePreFrameBackoffMs(1, false), 1_000);
  assert.equal(computePreFrameBackoffMs(2, false), 2_000);
  assert.equal(computePreFrameBackoffMs(1, true), 2_000);
  assert.equal(computePreFrameBackoffMs(3, true), 8_000);
  assert.equal(computePreFrameBackoffMs(10, true), 30_000);

  assert.deepEqual(buildScrcpyDownloadCandidates("3.3.3"), [
    "https://github.com/Genymobile/scrcpy/releases/download/v3.3.3/scrcpy-server-v3.3.3",
  ]);
  assert.deepEqual(
    buildScrcpyDownloadCandidates(
      "3.3.3",
      "https://mirror-a.example/scrcpy/, https://mirror-b.example/v{version}/scrcpy-server-v{version}, https://mirror-c.example/releases/download",
    ),
    [
      "https://mirror-a.example/scrcpy/scrcpy-server-v3.3.3",
      "https://mirror-b.example/v3.3.3/scrcpy-server-v3.3.3",
      "https://mirror-c.example/releases/download/v3.3.3/scrcpy-server-v3.3.3",
      "https://github.com/Genymobile/scrcpy/releases/download/v3.3.3/scrcpy-server-v3.3.3",
    ],
  );
});

test("wireless ADB config validation matches OSP instanceConfigSchema and rejects invalid hosts/ports", () => {
  const parsed = parseWirelessInstanceInput({ name: "Office Pixel", host: "pixel.local", port: "5555" });
  assert.deepEqual(parsed, { name: "Office Pixel", host: "pixel.local", port: 5555 });
  assert.equal(formatWirelessSerial(parsed.host, parsed.port), "pixel.local:5555");

  const defaultPort = parseWirelessInstanceInput({ name: "Lab Phone", host: "phone.test" });
  assert.equal(defaultPort.port, 5555);

  const ospValidated = validateInstanceConfig(WIRELESS_INSTANCE_CONFIG_SCHEMA, {
    name: "Lab Phone",
    host: "phone.test",
  });
  assert.equal(ospValidated.ok, true);

  const ipv6 = parseWirelessInstanceInput({ name: "IPv6 Phone", host: "[fe80::1]", port: 5555 });
  assert.equal(formatWirelessSerial(ipv6.host, ipv6.port), "[fe80::1]:5555");
  assert.deepEqual(parseWirelessHostPort("[fe80::1]:5555"), { host: "[fe80::1]", port: 5555 });
  assert.equal(validateInstanceConfig(WIRELESS_INSTANCE_CONFIG_SCHEMA, { name: "IPv6", host: "[::1]" }).ok, true);

  for (const badHost of ["::1", "[bad]", "[1:2:3:4:5:6:7:8:9]", "bad host"]) {
    assert.throws(
      () => parseWirelessInstanceInput({ name: "Bad", host: badHost, port: 5555 }),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "INVALID_INSTANCE_CONFIG",
    );
  }
  assert.throws(
    () => parseWirelessInstanceInput({ name: "", host: "bad host", port: 70000 }),
    (err: unknown) => err instanceof Error && "fieldErrors" in err && typeof err.fieldErrors === "object",
  );
});

test("classifyAdbSerial, isLoopbackHostname, and classifyAdbConnectOutput", () => {
  assert.equal(classifyAdbSerial("ZX1G2233"), "usb");
  assert.equal(classifyAdbSerial("phone.local:5555"), "wireless");
  assert.equal(classifyAdbSerial("adb-123._adb-tls-connect._tcp"), "wireless");
  assert.equal(classifyAdbSerial("emulator-5554"), "emulator");

  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("phone.local"), false);

  assert.deepEqual(classifyAdbConnectOutput(0, "connected to phone.local:5555"), { kind: "connected" });
  assert.deepEqual(classifyAdbConnectOutput(0, "already connected to phone.local:5555"), {
    kind: "already_connected",
  });
  assert.deepEqual(classifyAdbConnectOutput(0, "device offline"), { kind: "offline" });
  assert.equal(classifyAdbConnectOutput(1, "failed to connect").kind, "failed");
});

test("isValidScrcpyJar and parseResolvedActivity enforce integrity and avoid monkey fallback", () => {
  assert.equal(isValidScrcpyJar(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])), false);
  const fakeZip = new Uint8Array(12_000);
  fakeZip.set([0x50, 0x4b, 0x03, 0x04], 0);
  assert.equal(isValidScrcpyJar(fakeZip), true);
  assert.equal(isValidScrcpyJar(fakeZip, DEFAULT_SCRCPY_SERVER_SHA256), false);

  const nonZip = new Uint8Array(12_000);
  assert.equal(isValidScrcpyJar(nonZip), false);

  assert.equal(
    parseResolvedActivity("priority=0 preferredOrder=0 match=0x108000\ncom.android.settings/.Settings\n"),
    "com.android.settings/.Settings",
  );
  assert.equal(parseResolvedActivity("No activity found"), null);
  assert.deepEqual(
    parseFocusedWindow("mCurrentFocus=Window{a1b2c3 u0 com.android.settings/.Settings} mFocusedApp=null"),
    { packageName: "com.android.settings", activity: ".Settings", component: "com.android.settings/.Settings" },
  );
  assert.deepEqual(
    parseFocusedWindow("mCurrentFocus=null mFocusedApp=AppWindowToken{7a token=Token{12 ActivityRecord{34 u0 com.example.app/.HomeActivity t42}}}"),
    { packageName: "com.example.app", activity: ".HomeActivity", component: "com.example.app/.HomeActivity" },
  );
  assert.equal(parseFocusedWindow("mCurrentFocus=null mFocusedApp=null"), null);
  assert.deepEqual(
    parseFocusedWindow(
      [
        "mCurrentFocus=null",
        "mFocusedApp=null",
        "mCurrentFocus=Window{99 u0 com.example.multi/.MainActivity}",
        "mFocusedApp=ActivityRecord{88 u0 com.example.multi/.MainActivity t9}",
      ].join("\n"),
    ),
    { packageName: "com.example.multi", activity: ".MainActivity", component: "com.example.multi/.MainActivity" },
  );
  assert.deepEqual(
    parseFocusedWindow(
      "mCurrentFocus=null mFocusedApp=ActivityRecord{1 u0 com.android.launcher/.Launcher t1} " +
        "mCurrentFocus=Window{2 u0 com.example.active/.Screen} mFocusedApp=ActivityRecord{3 u0 com.example.active/.Screen t2}",
    ),
    { packageName: "com.example.active", activity: ".Screen", component: "com.example.active/.Screen" },
  );
  assert.deepEqual(
    parseInstalledPackages(
      [
        "package:com.zeta.app",
        "package:com.alpha.app",
        "package:com.alpha.app",
        "package:android",
        "not-a-package",
        "package:com.beta.tools",
      ].join("\n"),
      { includeSystem: true, query: "A", limit: 2 },
    ),
    { packages: ["android", "com.alpha.app"], total: 4, truncated: true, includeSystem: true },
  );
});

test("open_url blocks dangerous schemes and install_app validates .apk path safety", () => {
  assert.equal(isAllowedOpenUrl("https://example.com/path"), true);
  assert.equal(isAllowedOpenUrl("http://127.0.0.1:8080"), true);
  assert.equal(isAllowedOpenUrl("myapp://open/item?id=1"), true);
  for (const bad of [
    "intent:#Intent;end",
    "file:///etc/passwd",
    "content://settings/secure",
    "javascript:alert(1)",
    "data:text/html,hi",
    "vbscript:msgbox(1)",
  ]) {
    assert.equal(isAllowedOpenUrl(bad), false, `expected blocked URL: ${bad}`);
  }

  assert.equal(validateApkPathInput("/tmp/sample.apk").ok, true);
  assert.equal(validateApkPathInput("/tmp/sample.APK").ok, true);
  assert.equal(validateApkPathInput("/tmp/sample.zip").ok, false);
  assert.equal(validateApkPathInput("../evil.apk").ok, false);
  assert.equal(validateApkPathInput("/tmp/bad\0.apk").ok, false);
});

test("isTrustedScrcpyJarFile enforces mode checks and custom SCRCPY_SERVER_VERSION requires SHA-256", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-jar-"));
  const prevVersion = process.env.SCRCPY_SERVER_VERSION;
  const prevSha = process.env.SCRCPY_SERVER_SHA256;
  try {
    const jarPath = path.join(dir, "scrcpy-server");
    const fakeZip = new Uint8Array(12_000);
    fakeZip.set([0x50, 0x4b, 0x03, 0x04], 0);
    await writeFile(jarPath, fakeZip);
    await chmod(jarPath, 0o644);
    assert.equal(await isTrustedScrcpyJarFile(jarPath), true);
    assert.equal(await isTrustedScrcpyJarFile(jarPath, DEFAULT_SCRCPY_SERVER_SHA256), false);

    if (process.platform !== "win32") {
      await chmod(jarPath, 0o664);
      assert.equal(await isTrustedScrcpyJarFile(jarPath), false);
      await chmod(jarPath, 0o666);
      assert.equal(await isTrustedScrcpyJarFile(jarPath), false);
    }

    process.env.SCRCPY_SERVER_VERSION = "3.3.4";
    delete process.env.SCRCPY_SERVER_SHA256;
    await assert.rejects(
      () =>
        resolveScrcpyServer({
          dataDir: dir,
          logger: { info() {}, warn() {}, error() {} },
        }),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "SCRCPY_SERVER_SHA256_REQUIRED",
    );
  } finally {
    if (prevVersion === undefined) delete process.env.SCRCPY_SERVER_VERSION;
    else process.env.SCRCPY_SERVER_VERSION = prevVersion;
    if (prevSha === undefined) delete process.env.SCRCPY_SERVER_SHA256;
    else process.env.SCRCPY_SERVER_SHA256 = prevSha;
    await rm(dir, { recursive: true, force: true });
  }
});

test("WirelessInstanceStore serializes concurrent upserts without losing records", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-store-"));
  try {
    const store = new WirelessInstanceStore(dir);
    await store.load();
    await Promise.all([
      store.upsert({ name: "Phone A", host: "198.51.100.1", port: 5555 }),
      store.upsert({ name: "Phone B", host: "198.51.100.2", port: 5555 }),
      store.upsert({ name: "Phone C", host: "[fe80::1]", port: 5555 }),
    ]);
    const reloaded = new WirelessInstanceStore(dir);
    const items = await reloaded.load();
    assert.deepEqual(
      items.map((item) => item.id).sort(),
      ["198.51.100.1:5555", "198.51.100.2:5555", "[fe80::1]:5555"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildDeviceList filters emulator devices only when ignoreEmulators is true", () => {
  const discovered = parseAdbDevices([
    "List of devices attached",
    "USB123456              device usb:1-1 model:Pixel_8 transport_id:1",
    "198.51.100.55:5555     device model:Lab_Phone transport_id:2",
    "emulator-5554          device model:sdk_gphone64 transport_id:3",
  ].join("\n"));

  const withEmulators = buildDeviceList(discovered, [], new Map(), new Map(), Date.now());
  assert.deepEqual(withEmulators.map((d) => d.id), ["USB123456", "198.51.100.55:5555", "emulator-5554"]);

  const withoutEmulators = buildDeviceList(discovered, [], new Map(), new Map(), Date.now(), {
    ignoreEmulators: true,
  });
  assert.deepEqual(withoutEmulators.map((d) => d.id), ["USB123456", "198.51.100.55:5555"]);
});

test("AdbClient adbPath, resolveScrcpyServer scrcpyServerPath, and createPlugin skillsDir overrides", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-opts-"));
  const prevAdb = process.env.ADB_PATH;
  const prevAuto = process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD;
  const prevScrcpy = process.env.SCRCPY_SERVER_PATH;
  try {
    const fallbackAdb = path.join(dir, "fallback-adb");
    const customAdb = path.join(dir, "custom-adb");
    const customJar = path.join(dir, "scrcpy-custom.jar");
    const customSkills = path.join(dir, "custom-skills");
    await writeFile(fallbackAdb, "#!/bin/sh\nexit 0\n");
    await chmod(fallbackAdb, 0o755);
    const fakeZip = new Uint8Array(12_000);
    fakeZip.set([0x50, 0x4b, 0x03, 0x04], 0);
    await writeFile(customJar, fakeZip);
    await chmod(customJar, 0o644);

    process.env.ADB_PATH = fallbackAdb;
    process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD = "0";
    delete process.env.SCRCPY_SERVER_PATH;

    // Static string and async resolver override ADB_PATH; null/empty falls back cleanly.
    const staticAdb = new AdbClient(dir, { adbPath: customAdb });
    assert.equal(await staticAdb.requireAdbPath(), customAdb);
    const asyncAdb = new AdbClient(dir, { adbPath: async () => `  ${customAdb}  ` });
    assert.equal(await asyncAdb.requireAdbPath(), customAdb);
    const emptyAdb = new AdbClient(dir, { adbPath: async () => null });
    assert.equal(await emptyAdb.requireAdbPath(), fallbackAdb);

    // Static string and async resolver hit valid local JAR directly without any network download.
    const logger = { info() {}, warn() {}, error() {} };
    const fromStatic = await resolveScrcpyServer({ dataDir: dir, logger, scrcpyServerPath: customJar });
    assert.equal(fromStatic.path, customJar);
    const fromAsync = await resolveScrcpyServer({ dataDir: dir, logger, scrcpyServerPath: async () => customJar });
    assert.equal(fromAsync.path, customJar);
    // Empty resolver falls back to normal lookup (which rejects under AUTO_DOWNLOAD=0).
    await assert.rejects(
      () => resolveScrcpyServer({ dataDir: dir, logger, scrcpyServerPath: async () => "   " }),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "SCRCPY_SERVER_NOT_FOUND",
    );

    // Named createPlugin honors explicit skillsDir override.
    const plugin = await createPlugin(
      { dataDir: dir, configDir: dir, logger },
      { adbPath: customAdb, scrcpyServerPath: customJar, ignoreEmulators: true, skillsDir: customSkills },
    );
    try {
      assert.equal(plugin.manifest.skillsDir, customSkills);
    } finally {
      await plugin.stop?.();
    }
  } finally {
    if (prevAdb === undefined) delete process.env.ADB_PATH;
    else process.env.ADB_PATH = prevAdb;
    if (prevAuto === undefined) delete process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD;
    else process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD = prevAuto;
    if (prevScrcpy === undefined) delete process.env.SCRCPY_SERVER_PATH;
    else process.env.SCRCPY_SERVER_PATH = prevScrcpy;
    await rm(dir, { recursive: true, force: true });
  }
});

test("executeAndroidTool handles multi-display adb_shell_info, list_installed_apps, and execBuffer timeout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-tools-"));
  try {
    const fakeAdb = path.join(dir, "fake-adb.sh");
    await writeFile(
      fakeAdb,
      `#!/bin/sh
cmd="$*"
case "$cmd" in
  *"dumpsys window"*)
    printf '%s\n' "MODEL=TestPhone" "RELEASE=14" "SDK=34" "ABI=arm64-v8a" "SIZE=Physical size: 1080x2400" "DENSITY=Physical density: 420" "FOCUS=mCurrentFocus=null  mFocusedApp=null  mCurrentFocus=Window{ab u0 com.example.multi/.MainActivity}  mFocusedApp=ActivityRecord{cd u0 com.example.multi/.MainActivity t7}"
    ;;
  *"pm list packages -3"*)
    printf '%s\n' "package:com.example.beta" "package:com.example.alpha"
    ;;
  *"pm list packages"*)
    printf '%s\n' "package:android" "package:com.example.beta" "package:com.example.alpha"
    ;;
  *"screencap"*)
    printf '%s' "not-a-png"
    ;;
  *"slow-cmd"*)
    sleep 1
    ;;
  *)
    exit 1
    ;;
esac
`,
      { encoding: "utf8", mode: 0o755 },
    );
    const adb = new AdbClient(dir, { adbPath: fakeAdb });
    const info = await executeAndroidTool({
      adb,
      serial: "DEV1",
      toolkitId: "usb-android",
      toolName: "adb_shell_info",
      args: {},
    });
    assert.equal(info.ok, true);
    assert.equal(info.data?.packageName, "com.example.multi");
    assert.equal(info.data?.activity, ".MainActivity");
    assert.equal(info.data?.focus, "com.example.multi/.MainActivity");
    assert.equal(info.data?.isKeyguardShowing, false);
    assert.equal(info.data?.isSecureWindow, false);
    assert.equal(info.data?.imeShown, false);

    const noClip = await executeAndroidTool({
      adb,
      serial: "DEV1",
      toolkitId: "usb-android",
      toolName: "get_clipboard",
      args: {},
    });
    assert.equal(noClip.ok, false);
    assert.equal(noClip.errorCode, "CAPABILITY_UNSUPPORTED");
    assert.ok(typeof noClip.hint === "string" && noClip.hint.length > 0);

    const withClip = await executeAndroidTool({
      adb,
      serial: "DEV1",
      toolkitId: "usb-android",
      toolName: "get_clipboard",
      args: {},
      getClipboard: () => ({ text: "同步文本", updatedAtMs: 123, byteLength: 12, truncated: false, source: "device_sync" }),
    });
    assert.equal(withClip.ok, true);
    assert.equal(withClip.data?.text, "同步文本");

    const thirdParty = await executeAndroidTool({
      adb,
      serial: "DEV1",
      toolkitId: "usb-android",
      toolName: "list_installed_apps",
      args: undefined,
    });
    assert.equal(thirdParty.ok, true);
    assert.deepEqual(thirdParty.data, {
      packages: ["com.example.alpha", "com.example.beta"],
      total: 2,
      truncated: false,
      includeSystem: false,
    });

    const filtered = await executeAndroidTool({
      adb,
      serial: "DEV1",
      toolkitId: "usb-android",
      toolName: "list_installed_apps",
      args: { includeSystem: true, query: "AND", limit: 1 },
    });
    assert.equal(filtered.ok, true);
    assert.deepEqual(filtered.data, {
      packages: ["android"],
      total: 1,
      truncated: false,
      includeSystem: true,
    });

    const session = new ScrcpyDeviceSession("DEV1", {
      adb,
      dataDir: dir,
      logger: { info() {}, warn() {}, error() {} },
    });
    await assert.rejects(
      () => session.captureScreenshot(),
      (err: unknown) => err instanceof Error && /invalid PNG/i.test(err.message),
    );
    await session.stop();

    await assert.rejects(
      () => adb.execBuffer(["-s", "DEV1", "exec-out", "slow-cmd"], { timeoutMs: 80 }),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "PLUGIN_TIMEOUT",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseForegroundAndImeSnapshot handles normal, secure, keyguard, IME, and multi-display output", () => {
  const { window: wMark, ime: iMark } = FOREGROUND_SNAPSHOT_MARKERS;
  assert.deepEqual(
    parseForegroundAndImeSnapshot(
      [
        wMark,
        "  Window #0 Window{aa11 u0 com.example.bg/.Hidden}:",
        "    mAttrs={(0,0) fl=FLAG_SECURE}",
        "  Window #1 Window{bb22 u0 com.example.app/.Home}:",
        "    mAttrs={(0,0) fl=LAYOUT_IN_SCREEN}",
        "  mCurrentFocus=Window{bb22 u0 com.example.app/.Home}",
        "  mFocusedApp=ActivityRecord{cc33 u0 com.example.app/.Home t4}",
        iMark,
        "  mInputShown=true",
      ].join("\n"),
    ),
    {
      packageName: "com.example.app",
      activity: ".Home",
      component: "com.example.app/.Home",
      focusedWindow: "Window{bb22 u0 com.example.app/.Home}",
      focusedApp: "ActivityRecord{cc33 u0 com.example.app/.Home t4}",
      isKeyguardShowing: false,
      isSecureWindow: false,
      imeShown: true,
    },
  );
  const secure = parseForegroundAndImeSnapshot(
    `${wMark}\nWindow #0 Window{dd44 u0 com.example.secure/.Gate}:\n  mAttrs={(0,0) fl=81812100}\nmCurrentFocus=Window{dd44 u0 com.example.secure/.Gate}\nisStatusBarKeyguard=true\n${iMark}\nmInputShown=false\n`,
  );
  assert.equal(secure.isSecureWindow, true);
  assert.equal(secure.isKeyguardShowing, true);
  assert.equal(secure.imeShown, false);

  const keyguardDelegate = parseForegroundAndImeSnapshot(
    `${wMark}\nKeyguardServiceDelegate\n  showing=true\nmCurrentFocus=null\nmFocusedApp=null\nmCurrentFocus=Window{ee55 u0 com.example.d2/.Main}\n${iMark}\n`,
  );
  assert.equal(keyguardDelegate.isKeyguardShowing, true);
  assert.equal(keyguardDelegate.packageName, "com.example.d2");
  assert.equal(keyguardDelegate.activity, ".Main");
});

test("resolveAdbEnvCandidates respects unified fallback priority", () => {
  assert.deepEqual(
    resolveAdbEnvCandidates({
      ADB_PATH: "  ",
      ANYSCREENDIVE_ADB_PATH: "/opt/asd/adb",
      ANDROID_ADB_BIN: "/opt/android/adb",
      ADB_BIN: "/usr/bin/adb",
    }),
    ["/opt/asd/adb", "/opt/android/adb", "/usr/bin/adb"],
  );
});

test("adb-smartsocket executes real loopback TCP queries, binary exec, FAIL errors, and AbortSignal", async () => {
  const rawPayload = Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x0d, 0x0a, 0xff]);
  const requests: string[] = [];
  const server = net.createServer((sock) => {
    let acc = Buffer.alloc(0);
    let inTransport = false;
    sock.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.byteLength >= 4) {
        const len = Number.parseInt(acc.subarray(0, 4).toString("ascii"), 16);
        if (acc.byteLength < 4 + len) break;
        const cmd = acc.subarray(4, 4 + len).toString("utf8");
        acc = acc.subarray(4 + len);
        requests.push(cmd);
        if (cmd === "host:devices-l") {
          const body = "SER1\tdevice model:Pixel_9 transport_id:1\n";
          const hdr = `OKAY${Buffer.byteLength(body).toString(16).padStart(4, "0")}`;
          sock.write(hdr.slice(0, 5));
          setImmediate(() => sock.end(`${hdr.slice(5)}${body}`));
        } else if (cmd === "host-serial:SER1:forward:tcp:0;localabstract:scrcpy_1") {
          sock.end("OKAYOKAY000534567");
        } else if (cmd === "host-serial:SER1:killforward:tcp:34567") {
          sock.end("OKAYOKAY");
        } else if (cmd === "host-serial:SER1:killforward:tcp:34568") {
          sock.end("OKAY");
        } else if (cmd === "host:fail") {
          const msg = "device offline";
          sock.end(`FAIL${msg.length.toString(16).padStart(4, "0")}${msg}`);
        } else if (cmd === "host:transport:SER1") {
          inTransport = true;
          sock.write("OKAY");
        } else if (inTransport && cmd === "exec:screencap") {
          sock.write("OKAY");
          sock.end(rawPayload);
        } else if (cmd === "host:hang") {
          // Intentionally keep socket open to verify AbortSignal cancellation.
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  const prevHost = process.env.ANDROID_ADB_SERVER_HOST;
  const prevPort = process.env.ANDROID_ADB_SERVER_PORT;
  const prevAdb = process.env.ADB_PATH;
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-smart-"));
  try {
    const devList = await smartHostQuery("host:devices-l", { host: "127.0.0.1", port });
    assert.match(devList, /SER1\tdevice/);
    assert.equal(
      await smartHostQuery("host-serial:SER1:forward:tcp:0;localabstract:scrcpy_1", { host: "127.0.0.1", port, responseMode: "forward" }),
      "34567",
    );
    assert.equal(await smartHostQuery("host-serial:SER1:killforward:tcp:34567", { host: "127.0.0.1", port, responseMode: "status" }), "");
    assert.equal(await smartHostQuery("host-serial:SER1:killforward:tcp:34568", { host: "127.0.0.1", port, responseMode: "status" }), "");
    const bin = await smartDeviceExecBuffer("SER1", "exec:screencap", { host: "127.0.0.1", port });
    assert.deepEqual(Buffer.from(bin), rawPayload);
    await assert.rejects(
      () => smartHostQuery("host:fail", { host: "127.0.0.1", port }),
      (err: unknown) => err instanceof AdbSmartSocketError && err.kind === "fail" && /device offline/.test(err.message),
    );
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(
      () => smartHostQuery("host:hang", { host: "127.0.0.1", port, signal: ac.signal, timeoutMs: 2_000 }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    // Verify AdbClient uses smartsocket when no custom adbPath/ADB_PATH override is set.
    process.env.ANDROID_ADB_SERVER_HOST = "127.0.0.1";
    process.env.ANDROID_ADB_SERVER_PORT = String(port);
    delete process.env.ADB_PATH;
    const smartClient = new AdbClient(dir);
    assert.equal((await smartClient.listDevices())[0]?.serial, "SER1");
    assert.equal(await smartClient.forwardTcp("SER1", "tcp:0", "localabstract:scrcpy_1"), 34567);
    await smartClient.removeForward("SER1", 34567);
    assert.deepEqual(Buffer.from((await smartClient.execRawScreenCap("SER1")).stdout), rawPayload);
    assert.equal(IDLE_SESSION_KEEPALIVE_MS, 45_000);

    // Compatibility guard: explicit adbPath override bypasses smartsocket completely.
    const reqCountBeforeOverride = requests.length;
    const stubAdb = path.join(dir, "stub-adb.sh");
    await writeFile(stubAdb, "#!/bin/sh\nprintf 'List of devices attached\\nSTUB1\\tdevice\\n'\n", { encoding: "utf8", mode: 0o755 });
    assert.equal((await new AdbClient(dir, { adbPath: stubAdb }).listDevices())[0]?.serial, "STUB1");
    assert.equal(requests.length, reqCountBeforeOverride);
    // Compatibility guard: ADB_PATH env override also bypasses smartsocket.
    process.env.ADB_PATH = stubAdb;
    assert.equal((await new AdbClient(dir).listDevices())[0]?.serial, "STUB1");
    assert.equal(requests.length, reqCountBeforeOverride);
  } finally {
    if (prevHost === undefined) delete process.env.ANDROID_ADB_SERVER_HOST;
    else process.env.ANDROID_ADB_SERVER_HOST = prevHost;
    if (prevPort === undefined) delete process.env.ANDROID_ADB_SERVER_PORT;
    else process.env.ANDROID_ADB_SERVER_PORT = prevPort;
    if (prevAdb === undefined) delete process.env.ADB_PATH;
    else process.env.ADB_PATH = prevAdb;
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("captureScreenshot enforces 422 SCREEN_CAPTURE_EMPTY on empty raw screencap without falling back to -p", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-flag-secure-"));
  const logFile = path.join(dir, "calls.log");
  const fakeAdb = path.join(dir, "fake-adb.sh");
  await writeFile(
    fakeAdb,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
exit 0
`,
    { encoding: "utf8", mode: 0o755 },
  );
  const adb = new AdbClient(dir, { adbPath: fakeAdb });
  const session = new ScrcpyDeviceSession("SEC1", {
    adb,
    dataDir: dir,
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    assert.equal(session.hasDeltaSinceKeyframe, false);
    await assert.rejects(
      () => session.captureScreenshot(),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "SCREEN_CAPTURE_EMPTY" && "status" in err && err.status === 422,
    );
    const calls = (await readFile(logFile, "utf8")).trim().split("\n");
    assert.equal(calls.length, 1);
    assert.ok(!calls[0]!.includes("-p"), `must not fall back to screencap -p, got: ${calls[0]}`);
  } finally {
    await session.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("open_url blocks device loopback and unspecified network URLs before invoking adb while allowing deep links", async () => {
  const blockedUrls = [
    "http://127.0.0.1:18765/__eval/state",
    "http://localhost:18765/__eval/fault",
    "http://[::1]:18765/",
    "http://[::ffff:127.0.0.1]:18765/",
    "http://0.0.0.0:18765/",
    "http://sub.localhost/test",
  ];
  for (const url of [
    ...blockedUrls,
    "http://localhost.:18765/",
    "http://127.1:18765/",
    "http://2130706433:18765/",
    "http://0x7f000001:18765/",
    "http://0177.0.0.1:18765/",
    "http://[0:0:0:0:0:0:0:1]:18765/",
    "http://[::]:18765/",
    "http://[::ffff:7f00:1]:18765/",
    "http://[::ffff:7fff:ffff]:18765/",
    "http://[::ffff:0.0.0.0]:18765/",
    "http://[::ffff:0:0]:18765/",
    "http://[0:0:0:0:0:ffff:127.0.0.1]:18765/",
    "https://127.0.0.1/check",
    "ws://127.0.0.1:9000/ws",
    "wss://localhost/ws",
  ]) {
    assert.equal(isBlockedLoopbackOpenUrl(url).blocked, true, `expected blocked loopback URL: ${url}`);
  }
  const allowedUrls = [
    "https://example.com/page",
    "omnilife://auth/callback?code=abc",
    "authsim://authorize?state=xyz",
  ];
  for (const url of [...allowedUrls, "http://evil-localhost.example/page", "http://[::ffff:192.0.2.1]:80/"]) {
    assert.equal(isBlockedLoopbackOpenUrl(url).blocked, false, `expected allowed URL: ${url}`);
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-open-url-"));
  try {
    const logFile = path.join(dir, "adb-calls.log");
    const fakeAdb = path.join(dir, "fake-adb.sh");
    await writeFile(fakeAdb, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexit 0\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
    const adb = new AdbClient(dir, { adbPath: fakeAdb });
    for (const url of blockedUrls) {
      const res = await executeAndroidTool({ adb, serial: "DEV1", toolkitId: "usb-android", toolName: "open_url", args: { url } });
      assert.deepEqual(res, {
        ok: false,
        summary: "Blocked loopback URL in open_url",
        data: { url },
        error: "LOOPBACK_URL_BLOCKED: Refusing to open device loopback/control-plane URL via open_url",
        hint: "Device loopback HTTP/control-plane URLs cannot be opened via open_url; interact through the visible app UI instead.",
        fatal: false,
      });
    }
    await assert.rejects(() => readFile(logFile, "utf8"), { code: "ENOENT" });
    for (const url of allowedUrls) {
      const res = await executeAndroidTool({ adb, serial: "DEV1", toolkitId: "usb-android", toolName: "open_url", args: { url } });
      assert.equal(res.ok, true, `expected open_url to allow ${url}`);
    }
    const calls = (await readFile(logFile, "utf8")).trim().split("\n");
    assert.equal(calls.length, allowedUrls.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listDevices propagates transient ADB_ERROR, callTool skips gen guard for readOnly, and stopped waitReady rejects fast", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-usb-contract-"));
  const fakeAdb = path.join(dir, "fake-adb.sh");
  await writeFile(fakeAdb, "#!/bin/sh\necho 'daemon unreachable' >&2\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  const logger = { info() {}, warn() {}, error() {} };
  const plugin = await createPlugin({ dataDir: dir, configDir: dir, logger }, { adbPath: fakeAdb });
  const session = new ScrcpyDeviceSession("STOP1", { adb: new AdbClient(dir, { adbPath: fakeAdb }), dataDir: dir, logger });
  try {
    await assert.rejects(
      () => plugin.listDevices(),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "ADB_ERROR",
    );
    const devId = parseDeviceId("DEV1");
    await plugin.screenshot(devId).catch(() => {});
    const readOnlyRes = await plugin.callTool!(devId, "usb-android", "get_clipboard", { args: {}, expectedGeneration: parseGenerationId(99) });
    assert.equal(readOnlyRes.errorCode, "CAPABILITY_UNSUPPORTED");
    await assert.rejects(
      () => plugin.callTool!(devId, "usb-android", "open_app", { args: { packageName: "com.example.app" }, expectedGeneration: parseGenerationId(99) }),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "STALE_TARGET_GENERATION",
    );
    await session.stop();
    const startMs = Date.now();
    await assert.rejects(
      () => session.waitReady(2_500),
      (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "SERVICE_UNAVAILABLE",
    );
    assert.ok(Date.now() - startMs < 500, "stopped waitReady must reject promptly");
  } finally {
    await session.stop();
    await plugin.stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});
