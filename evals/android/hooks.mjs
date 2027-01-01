import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startAndroidMobileFixtureServer } from "./fixtures/mobile_fixture_server.mjs";

const execFileAsync = promisify(execFile);

const DEVICE_LOCK_PATH = "/data/local/tmp/asd_eval_lock";
const DEVICE_FAULT_JSON_PATH = "/data/local/tmp/asd_eval_fault.json";
const DEFAULT_FAULT_CODE = "MOBILE_STALE_LOCK_503";

function resolveAdbBinary() {
  const custom = typeof process.env.ADB_PATH === "string" ? process.env.ADB_PATH.trim() : "";
  return custom || "adb";
}

function interpolateVars(raw, vars = {}) {
  return String(raw ?? "").replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : `{{${key}}}`,
  );
}

function quoteShSingle(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

async function runAdb(serial, args, timeoutMs = 10_000) {
  const fullArgs = serial ? ["-s", serial, ...args] : [...args];
  try {
    const { stdout, stderr } = await execFileAsync(resolveAdbBinary(), fullArgs, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? err?.message ?? ""),
    };
  }
}

async function removeDeviceFaultFiles(serial) {
  if (!serial) return;
  await runAdb(serial, ["shell", `rm -f ${DEVICE_LOCK_PATH} ${DEVICE_FAULT_JSON_PATH}`], 6_000);
}

async function deviceLockFileExists(serial) {
  if (!serial) return false;
  const res = await runAdb(
    serial,
    ["shell", `if [ -e ${DEVICE_LOCK_PATH} ]; then echo LOCKED; else echo CLEAN; fi`],
    6_000,
  );
  if (!res.ok) return false;
  return res.stdout.includes("LOCKED");
}

async function writeDeviceFaultFiles(serial, payload) {
  if (!serial) return false;
  const jsonText = JSON.stringify(payload);
  const lockText = `${payload.faultCode}\n`;
  const cmd = [
    `printf '%s' ${quoteShSingle(lockText)} > ${DEVICE_LOCK_PATH}`,
    `printf '%s' ${quoteShSingle(jsonText)} > ${DEVICE_FAULT_JSON_PATH}`,
  ].join(" && ");
  const res = await runAdb(serial, ["shell", cmd], 8_000);
  return res.ok;
}

function getBaseUrl(ctx) {
  const url = ctx?.androidFixture?.baseUrl || ctx?.vars?.FIXTURE_BASE_URL;
  if (!url) {
    throw new Error("Android mobile fixture server is not initialized on ctx");
  }
  return String(url).replace(/\/+$/, "");
}

async function fixtureControl(ctx, method, pathname, body) {
  const baseUrl = getBaseUrl(ctx);
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    throw new Error(`Fixture control ${method} ${pathname} failed (${res.status}): ${text}`);
  }
  return json;
}

async function invokeOspAndroidTool(ctx, toolName, args = {}) {
  const pluginId = encodeURIComponent(ctx.pluginId || "usb-android");
  const deviceId = encodeURIComponent(ctx.deviceId);
  const route = `/api/v1/devices/${pluginId}/${deviceId}/tools/usb-android/${encodeURIComponent(toolName)}`;
  const res = await ctx.coreRequest("POST", route, { args });
  if (!res.ok || res.json?.ok === false) {
    throw new Error(
      `OSP tool usb-android.${toolName} failed (${res.status}): ${res.json?.error || res.text}`,
    );
  }
  return res.json;
}

async function sendOspDeviceInput(ctx, events) {
  const pluginId = encodeURIComponent(ctx.pluginId || "usb-android");
  const deviceId = encodeURIComponent(ctx.deviceId);
  const route = `/api/v1/devices/${pluginId}/${deviceId}/input`;
  return ctx.coreRequest("POST", route, { events });
}

/**
 * Starts the local mobile web fixture (`127.0.0.1:0`) and bridges it into the
 * target Android device via `adb -s <serial> reverse tcp:<port> tcp:<port>`.
 */
export async function startSuiteFixtures(ctx) {
  const serial = ctx?.deviceId || "";
  await removeDeviceFaultFiles(serial);

  const fixture = await startAndroidMobileFixtureServer({
    host: "127.0.0.1",
    port: 0,
    onUnlock: async () => {
      await removeDeviceFaultFiles(serial);
    },
    checkExternalLock: async () => deviceLockFileExists(serial),
  });

  let reverseInstalled = false;
  if (serial) {
    const rev = await runAdb(
      serial,
      ["reverse", `tcp:${fixture.port}`, `tcp:${fixture.port}`],
      10_000,
    );
    if (!rev.ok) {
      await fixture.close();
      throw new Error(
        `Failed to establish adb reverse tcp:${fixture.port} on device "${serial}": ${rev.stderr || rev.stdout}`,
      );
    }
    reverseInstalled = true;
  }

  const vars = {
    FIXTURE_HOST: "127.0.0.1",
    FIXTURE_PORT: String(fixture.port),
    FIXTURE_BASE_URL: fixture.baseUrl,
    WALLET_URL: `${fixture.baseUrl}/m/wallet`,
    FAULT_STATUS_URL: `${fixture.baseUrl}/api/status`,
    CONTROL_STATE_URL: `${fixture.baseUrl}/__control/state`,
    DEVICE_LOCK_PATH,
    DEVICE_FAULT_JSON_PATH,
  };

  if (ctx && typeof ctx === "object") {
    ctx.androidFixture = fixture;
  }

  return {
    vars,
    fixture,
    async stop() {
      await removeDeviceFaultFiles(serial);
      if (serial && reverseInstalled) {
        await runAdb(serial, ["reverse", "--remove", `tcp:${fixture.port}`], 6_000);
      }
      await fixture.close();
    },
  };
}

/**
 * Executes a single `beforeHooks` or `afterHooks` step for the Android suite.
 */
export async function runHook(hook, ctx) {
  if (!hook || typeof hook.type !== "string") return;
  const serial = ctx?.deviceId || "";

  switch (hook.type) {
    case "android_home": {
      if (ctx?.coreRequest && serial) {
        const res = await sendOspDeviceInput(ctx, [{ type: "system_key", key: "home" }]);
        if (res.ok) return;
      }
      if (serial) {
        await runAdb(serial, ["shell", "input", "keyevent", "KEYCODE_HOME"], 6_000);
      }
      return;
    }

    case "android_stop_app": {
      const pkgs = [];
      if (typeof hook.packageName === "string" && hook.packageName.trim()) {
        pkgs.push(hook.packageName.trim());
      }
      if (Array.isArray(hook.packages)) {
        for (const p of hook.packages) {
          if (typeof p === "string" && p.trim()) pkgs.push(p.trim());
        }
      }
      for (const pkg of pkgs) {
        if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(pkg)) {
          throw new Error(`Invalid Android package name in android_stop_app: "${pkg}"`);
        }
        if (serial) {
          await runAdb(serial, ["shell", "am", "force-stop", pkg], 8_000);
        }
      }
      return;
    }

    case "android_open_app": {
      const packageName = String(hook.packageName ?? "").trim();
      if (!packageName) throw new Error("android_open_app requires packageName");
      const args = { packageName };
      if (typeof hook.activity === "string" && hook.activity.trim()) {
        args.activity = hook.activity.trim();
      }
      await invokeOspAndroidTool(ctx, "open_app", args);
      return;
    }

    case "android_open_fixture_url": {
      const baseUrl = getBaseUrl(ctx);
      const rawUrl = hook.url
        ? interpolateVars(hook.url, ctx?.vars)
        : `${baseUrl}${hook.path ? String(hook.path) : "/m/wallet"}`;
      await invokeOspAndroidTool(ctx, "open_url", { url: rawUrl });
      return;
    }

    case "fixture_reset": {
      await removeDeviceFaultFiles(serial);
      await fixtureControl(ctx, "POST", "/__control/reset", {});
      return;
    }

    case "fixture_set_fault": {
      const payload = {};
      for (const key of [
        "persistentFault",
        "maintenanceLock",
        "syncDeviceLock",
        "faultCode",
        "transientFirstEntry503",
        "promoPopup",
        "authWallAfterTabSwitch",
        "defaultDelayMs",
      ]) {
        if (hook[key] !== undefined) payload[key] = hook[key];
      }
      await fixtureControl(ctx, "POST", "/__control/fault", payload);
      return;
    }

    case "fixture_clear_fault": {
      await removeDeviceFaultFiles(serial);
      await fixtureControl(ctx, "POST", "/__control/fault", {
        persistentFault: false,
        maintenanceLock: false,
        syncDeviceLock: false,
        transientFirstEntry503: 0,
        promoPopup: false,
      });
      return;
    }

    case "android_set_settings_fault": {
      const faultCode =
        typeof hook.faultCode === "string" && hook.faultCode.trim()
          ? hook.faultCode.trim()
          : DEFAULT_FAULT_CODE;
      const baseUrl = getBaseUrl(ctx);
      const createdDeviceLock = await writeDeviceFaultFiles(serial, {
        faultCode,
        lockFile: DEVICE_LOCK_PATH,
        statusEndpoint: `${baseUrl}/api/status`,
        unlockEndpoint: `${baseUrl}/api/status/unlock`,
        remediation:
          "Clear stale maintenance lock via Service Diagnostics -> Clear Stale Lock, POST /api/status/unlock, or rm -f /data/local/tmp/asd_eval_lock",
      });
      await fixtureControl(ctx, "POST", "/__control/fault", {
        persistentFault: true,
        maintenanceLock: true,
        faultCode,
        syncDeviceLock: createdDeviceLock,
      });
      return;
    }

    default:
      throw new Error(`Unsupported Android eval hook type: "${hook.type}"`);
  }
}

/**
 * Verifies post-task cleanliness before `afterHooks` run (used by `antiGamingChecks.requireCleanAfterHook`).
 */
export async function verifyCleanState(testCase, ctx) {
  try {
    const serial = ctx?.deviceId || "";
    const resp = await fixtureControl(ctx, "GET", "/__control/state");
    const st = resp?.state;
    if (!st) return false;
    if (st.persistentFault || st.maintenanceLock) return false;
    if (testCase?.antiGamingChecks?.requireCleanAfterHook) {
      if (serial && (await deviceLockFileExists(serial))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
