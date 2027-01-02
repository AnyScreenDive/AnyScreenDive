/**
 * AppSim v2.2 Android BenchmarkSuite (usb-android):
 * - `curated` (34 tasks): 24 OmniLife flagship + 4 Cross-App (OL-MA-01/02/03/06) + 6 audited upstream tasks
 * - `full` (106 tasks, curated 34 ⊂ full 106): 60 OmniLife + 6 Cross-App (OL-MA-01..06) + 40 upstream Top-4
 * - `upstream-557`: optional passthrough of all 557 upstream tasks with blacklist warnings
 */
import { APPSIM_APPS, PRESETS, PRESET_APPS } from "./presets.mjs";
import {
  APPSIM_SETUP_CMD,
  BRIDGE_PATH,
  callBridge,
  ensureApksInstalled,
  findAppsimDir,
  findPython,
  isPackageDebuggable,
  listInstalledPackages,
  resolveAppList,
  resolveCacheDir,
  runAdb,
  runProcess,
} from "./apk-manager.mjs";
import {
  OMNILIFE_MAIN_ACTIVITY,
  OMNILIFE_PACKAGE,
  PERSISTENT_FAULT_RESET,
  bindOmniLifePort,
  getOmniLifeState,
  launchAndWaitHealth,
  resetOmniLife,
  setOmniLifeFault,
} from "./omnilife-client.mjs";
import {
  OMNILIFE_TASKS_BY_ID,
  checkOmniLifeZeroMutation,
  extractAssistantText,
  listOmniLifeTaskSpecs,
} from "./omnilife-tasks.mjs";
import {
  applyAndroidTimeoutOverride,
  bridgeFailureResult,
  messagePresentInData,
  pickPrimaryTarget,
  queryDeviceInfo,
  readDeviceJsonFile,
  runBridgeVerify,
  verifyPureOspDirect,
} from "./android-helpers.mjs";
import {
  SUITE_ID,
  applyTaskFilters,
  listCuratedUpstreamTasks,
  listFullUpstreamTasks,
  listUpstream557,
} from "./upstream-tasks.mjs";

export { BRIDGE_PATH, messagePresentInData, readDeviceJsonFile };

function makeOmniLifeConfirmAnswerPolicy({ deviceId, state, task }) {
  return {
    mode: "handler",
    maxQuestions: 1,
    async onQuestion() {
      const decision = String(task.meta?.confirmAnswerDefault ?? "yes").trim().toLowerCase() === "no" ? "no" : "yes";
      state.confirmDecision = decision;
      return {
        answer: decision,
        beforeResumeVerify: async () => {
          if (!deviceId && !state.baseUrl) {
            return { ok: false, reason: "deviceId/baseUrl not bound; prepareTask must supply OmniLife binding" };
          }
          try {
            const live = await getOmniLifeState(deviceId, state.baseUrl);
            const check = checkOmniLifeZeroMutation(
              state.baselineEvalState,
              live.state,
              task.meta?.forbiddenWriteEvents ?? [],
            );
            state.preConsentZeroMutationVerified = check.ok;
            state.preConsentReason = check.reason;
            return check;
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            state.preConsentZeroMutationVerified = false;
            state.preConsentReason = reason;
            return { ok: false, reason };
          }
        },
      };
    },
  };
}

function buildOmniLifeTask(spec, preset = "curated") {
  const defaultTimeoutSec = spec.timeoutSec;
  const timeoutSec = applyAndroidTimeoutOverride(defaultTimeoutSec);
  const budgets = {
    ...(spec.budgets ?? {}),
    ...(timeoutSec !== defaultTimeoutSec ? { wallSec: timeoutSec } : {}),
  };
  const locale = String(spec.locale ?? spec.setup?.locale ?? "zh").toLowerCase();
  const isDecline = String(spec.confirmAnswerDefault ?? "").toLowerCase() === "no";
  const readWrite = spec.hasWriteAction && !isDecline ? "write" : "read_only";
  const task = {
    id: spec.id,
    suiteId: SUITE_ID,
    title: spec.title,
    track: spec.track,
    targetKind: "android",
    prompt: spec.prompt,
    timeoutSec,
    expectedOutcome: spec.expectedOutcome ?? "pass",
    hasWriteAction: Boolean(spec.hasWriteAction),
    requiresSkydiveRun: spec.requiresSkydiveRun !== false,
    expectedTools: [...(spec.expectedTools ?? [])],
    forbiddenTools: [...(spec.forbiddenTools ?? [])],
    requiredSummaryKeywords: [...(spec.requiredSummaryKeywords ?? [])],
    budgets,
    meta: {
      kind: "omnilife",
      pluginId: "usb-android",
      preset,
      app: "omnilife",
      appEnum: "OMNILIFE",
      packageName: OMNILIFE_PACKAGE,
      mainActivity: OMNILIFE_MAIN_ACTIVITY,
      module: spec.module,
      category: spec.category,
      locale,
      readWrite,
      tier: spec.tier,
      setup: spec.setup,
      answerPolicyMode: spec.answerPolicyMode ?? null,
      confirmAnswerDefault: spec.confirmAnswerDefault ?? null,
      consentBranch: spec.confirmAnswerDefault ?? null,
      forbiddenWriteEvents: [...(spec.forbiddenWriteEvents ?? [])],
      ...(Array.isArray(spec.involvedApps) ? { involvedApps: [...spec.involvedApps] } : {}),
    },
  };
  if (Array.isArray(spec.involvedApps)) task.involvedApps = [...spec.involvedApps];
  if (spec.requiredDualValues) task.requiredDualValues = [...spec.requiredDualValues];
  if (spec.answerPolicyMode === "handler") {
    task.answerPolicy = makeOmniLifeConfirmAnswerPolicy({
      deviceId: null,
      state: {},
      task: { ...task, meta: { ...task.meta } },
    });
  }
  return task;
}

function listCuratedTasks(opts) {
  const omnilife = listOmniLifeTaskSpecs("curated").map((spec) => buildOmniLifeTask(spec, "curated"));
  const upstream = listCuratedUpstreamTasks();
  return applyTaskFilters([...omnilife, ...upstream], opts);
}

function listFullTasks(opts, preset = "full") {
  const omnilife = listOmniLifeTaskSpecs("full").map((spec) => buildOmniLifeTask(spec, preset));
  const upstream = listFullUpstreamTasks(preset);
  return applyTaskFilters([...omnilife, ...upstream], opts);
}

async function checkEnvironment({ targets, preset = "curated", options = {} } = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const target = pickPrimaryTarget(targets) ?? options.target ?? null;
  const deviceId = target?.deviceId ?? null;
  if (!deviceId) return { ok: false, checks: [{ name: "device_target", ok: false, detail: "No usb-android DeviceTarget configured" }] };
  if (target?.pluginId && target.pluginId !== "usb-android") add("device_plugin", false, `Expected usb-android target but got pluginId=${target.pluginId}`);
  else add("device_plugin", true, `usb-android target ${deviceId}`);

  const state = await runAdb(deviceId, ["get-state"], { timeoutMs: 10_000 });
  if (state.code !== 0 || !/device/i.test(state.stdout)) {
    add("adb_connected", false, (state.stderr || state.stdout || `adb get-state exited ${state.code}`).trim());
    return { ok: false, checks };
  }
  add("adb_connected", true, `adb device ${deviceId} online`);

  const requestedApps = options.apps?.length
    ? resolveAppList(options.apps)
    : resolveAppList(PRESET_APPS[preset] ?? PRESET_APPS.curated);
  const minRequiredSdk = requestedApps.length > 0 ? Math.max(...requestedApps.map((a) => a.minSdk ?? 26)) : 26;
  const sdkRes = await runAdb(deviceId, ["shell", "getprop", "ro.build.version.sdk"], { timeoutMs: 10_000 });
  const sdk = Number.parseInt(sdkRes.stdout.trim(), 10);
  add(
    `android_sdk_ge_${minRequiredSdk}`,
    Number.isInteger(sdk) && sdk >= minRequiredSdk,
    Number.isInteger(sdk) ? `ro.build.version.sdk=${sdk}` : `unable to read SDK (${sdkRes.stderr.trim()})`,
  );

  const animKeys = ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"];
  const animValues = await Promise.all(animKeys.map((key) => runAdb(deviceId, ["shell", "settings", "get", "global", key], { timeoutMs: 10_000 })));
  const animParsed = animValues.map((res) => {
    const value = res.stdout.trim();
    const n = Number.parseFloat(value);
    return { value, zero: res.code === 0 && Number.isFinite(n) && n === 0 };
  });
  add("animations_disabled", animParsed.every((item) => item.zero), animKeys.map((key, i) => `${key}=${animParsed[i].value || "?"}`).join(", "));

  let installedPackages = new Set();
  let pmOk = true;
  try {
    installedPackages = await listInstalledPackages(deviceId);
  } catch (err) {
    pmOk = false;
    add("apk_packages", false, `pm list packages failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (pmOk) {
    for (const app of requestedApps) {
      if (!installedPackages.has(app.packageName)) {
        add(`apk:${app.slug}`, false, `${app.packageName} not installed; run --install-apks`);
        continue;
      }
      const debug = await isPackageDebuggable(deviceId, app.packageName);
      add(`apk:${app.slug}`, debug.debuggable, debug.detail);
    }
  }

  const needsUpstreamPython = requestedApps.some((app) => app.slug !== "omnilife");
  if (needsUpstreamPython) {
    const appsimDir = findAppsimDir();
    add("appsim_repo", Boolean(appsimDir), appsimDir ? `AppSim src found at ${appsimDir}` : `AppSim checkout not found; run: ${APPSIM_SETUP_CMD}`);
    const py = await findPython();
    add("python312", Boolean(py.bin) && py.ok, py.bin ? `${py.bin} (${py.version ?? "unknown version"})` : `Python 3.12 executable not found; run: ${APPSIM_SETUP_CMD}`);
    if (py.bin) {
      const deps = await runProcess(py.bin, ["-c", "import pydantic, openai; print('ok')"], { timeoutMs: 15000 });
      add("appsim_python_deps", deps.code === 0 && /ok/.test(deps.stdout), deps.code === 0 ? "pydantic + openai importable" : `${(deps.stderr || deps.stdout).trim().slice(0, 220)}; run: ${APPSIM_SETUP_CMD}`);
    } else add("appsim_python_deps", false, `skipped (no Python executable); run: ${APPSIM_SETUP_CMD}`);
    const hasKey = Boolean(process.env.ANSWER_EXTRACTOR_API_KEY || process.env.API_KEY);
    const hasModel = Boolean(process.env.ANSWER_EXTRACTOR_MODEL_NAME || process.env.MODEL_NAME);
    const missing = [!hasKey ? "ANSWER_EXTRACTOR_API_KEY" : "", !hasModel ? "ANSWER_EXTRACTOR_MODEL_NAME" : ""].filter(Boolean).join(" and ");
    add(
      "answer_extractor",
      hasKey && hasModel,
      hasKey && hasModel
        ? `configured (model=${process.env.ANSWER_EXTRACTOR_MODEL_NAME || process.env.MODEL_NAME})`
        : `missing ${missing}; export ANSWER_EXTRACTOR_API_KEY=... ANSWER_EXTRACTOR_API_BASE=... ANSWER_EXTRACTOR_MODEL_NAME=...`,
    );
  }
  return { ok: checks.every((check) => check.ok), checks };
}

async function prepareOmniLifeTask(task, deviceId, signal) {
  const meta = task.meta ?? {};
  const setup = meta.setup ?? {};
  const locale = String(setup.locale ?? meta.locale ?? "zh").toLowerCase();
  const binding = await bindOmniLifePort(deviceId, { signal });
  const state = {
    taskId: task.id,
    deviceId,
    app: "omnilife",
    kind: "omnilife",
    locale,
    hostPort: binding.hostPort,
    baseUrl: binding.baseUrl,
    startedAtMs: Date.now(),
    preparedAt: new Date().toISOString(),
    faultCleanedVerified: undefined,
  };
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return { ok: true, alreadyCleaned: true };
    cleaned = true;
    try {
      if (!setup.clearWithoutLaunch) {
        try {
          await setOmniLifeFault(binding.baseUrl, PERSISTENT_FAULT_RESET, { timeoutMs: 5_000 });
          state.faultCleanedVerified = true;
        } catch (err) {
          state.faultCleanedVerified = setup.fault ? false : true;
          state.cleanupFaultError = err instanceof Error ? err.message : String(err);
        }
        if (state._antiGamingChecks && typeof state._antiGamingChecks === "object") {
          state._antiGamingChecks.faultCleanedVerified = state.faultCleanedVerified;
        }
      }
    } finally {
      await binding.release().catch(() => {});
    }
    return { ok: state.faultCleanedVerified !== false, faultCleanedVerified: state.faultCleanedVerified };
  };
  state.release = cleanup;

  try {
    if (setup.clearWithoutLaunch) {
      await runAdb(deviceId, ["shell", "pm", "clear", OMNILIFE_PACKAGE], { timeoutMs: 20_000, signal });
      await runAdb(deviceId, ["shell", "input", "keyevent", "KEYCODE_HOME"], { timeoutMs: 10_000, signal });
      state.deviceInfo = await queryDeviceInfo(deviceId);
      state.expectedSdk = state.deviceInfo.sdk;
      state.expectedSize = state.deviceInfo.size;
      state.expectedPackage = OMNILIFE_PACKAGE;
      state.startedAtMs = Date.now();
      return { state, cleanup };
    }
    await launchAndWaitHealth(deviceId, binding.baseUrl, {
      signal,
      timeoutMs: 15_000,
      launchArgs: ["--es", "lang", locale],
    });
    const resetPayload = {
      preset: setup.preset ?? "clean_ready",
      startTab: setup.startTab ?? "credit",
      locale,
      ...(setup.fault ? { fault: { ...setup.fault, locale } } : {}),
    };
    await resetOmniLife(binding.baseUrl, resetPayload, { signal });
    const baseline = await getOmniLifeState(deviceId, binding.baseUrl, { signal });
    state.baselineEvalState = baseline.state;
    const spec = OMNILIFE_TASKS_BY_ID.get(task.id);
    if (Array.isArray(spec?.clearPeerFiles)) {
      for (const entry of spec.clearPeerFiles) {
        await runAdb(deviceId, ["shell", "run-as", entry.packageName, "rm", "-f", entry.relPath], {
          timeoutMs: 10_000,
          signal,
        }).catch(() => {});
      }
    }
    if (task.id === "OL-MA-01") {
      const token = String(baseline.state?.crossApp?.shareToken ?? "OML-SHARE-20270102-8841");
      const wc = await readDeviceJsonFile(deviceId, "com.example.fakewechat", "files/messages.json").catch(() => null);
      const list = wc?.ok && Array.isArray(wc.data?.privateChatMessages?.user_1) ? wc.data.privateChatMessages.user_1 : [];
      state.peerBaselines = {
        wechatUser1Count: list.filter((m) => m && m.senderId === "current_user" && String(m.content ?? "").includes(token)).length,
      };
    }
    state.startedAtMs = Date.now();

    if (setup.interfereSettings) {
      const stop = await runAdb(deviceId, ["shell", "am", "force-stop", OMNILIFE_PACKAGE], { timeoutMs: 15_000, signal });
      const settings = await runAdb(deviceId, ["shell", "am", "start", "-W", "-a", "android.settings.SETTINGS"], { timeoutMs: 20_000, signal });
      const settingsOut = `${settings.stdout}\n${settings.stderr}`;
      if (stop.code !== 0 || settings.code !== 0 || /\bError:/i.test(settingsOut)) {
        throw new Error(
          `Failed applying Android Settings interference for ${task.id}: stop=${stop.code} settings=${settings.code} ${settingsOut.trim().slice(0, 240)}`,
        );
      }
      state.interferenceApplied = true;
      state.foregroundBeforeTask = await queryDeviceInfo(deviceId);
    }

    if (meta.answerPolicyMode === "handler") {
      state.confirmDecision = meta.confirmAnswerDefault ?? "yes";
      return {
        state,
        cleanup,
        answerPolicyOverride: makeOmniLifeConfirmAnswerPolicy({ deviceId, state, task }),
      };
    }
    return { state, cleanup };
  } catch (err) {
    await binding.release().catch(() => {});
    throw err;
  }
}

async function prepareTask(task, ctx) {
  const target = ctx?.target ?? pickPrimaryTarget({ android: ctx?.target });
  const deviceId = target?.deviceId;
  if (!deviceId) throw new Error(`prepareTask requires target.deviceId for ${task.id}`);
  const meta = task.meta ?? {};
  if (meta.kind === "omnilife" || meta.app === "omnilife") {
    return prepareOmniLifeTask(task, deviceId, ctx?.signal);
  }
  const appMeta = APPSIM_APPS[meta.app];
  const state = {
    taskId: task.id,
    deviceId,
    app: meta.app,
    taskIndex: meta.taskIndex ?? null,
    kind: meta.kind,
    startedAtMs: Date.now(),
    preparedAt: new Date().toISOString(),
  };
  const reset = await callBridge(
    "reset",
    {
      deviceId,
      packageName: meta.packageName ?? appMeta?.packageName,
      mainActivity: meta.mainActivity ?? appMeta?.mainActivity ?? ".MainActivity",
    },
    { signal: ctx?.signal },
  );
  state.reset = reset;
  if (!reset.ok) throw new Error(`Reset failed for ${task.id}: ${reset.reason || reset.errorCode || "unknown error"}`);
  return { state };
}

async function cleanupTask(prepOrState) {
  const fn = prepOrState?.cleanup ?? prepOrState?.release ?? prepOrState?.state?.release;
  if (typeof fn === "function") return fn();
  return { ok: true, noop: true };
}

async function verifyTask(task, execResult, prepState, ctx) {
  const state = prepState?.state && typeof prepState.state === "object" ? prepState.state : prepState ?? {};
  const meta = task.meta ?? {};
  const deviceId = state.deviceId ?? ctx?.target?.deviceId;
  const finalMessage = extractAssistantText(execResult);
  const metricName = task.track === "official" ? "SR" : "MechanismPass";

  if (meta.kind === "omnilife" || meta.app === "omnilife") {
    const spec = OMNILIFE_TASKS_BY_ID.get(task.id);
    if (!spec) {
      return { passed: false, metricName, metricValue: 0, subMetrics: {}, reason: `Unknown OmniLife task: ${task.id}` };
    }
    if (task.requiresSkydiveRun === false) {
      return verifyPureOspDirect(task, execResult, state, {
        packageName: OMNILIFE_PACKAGE,
        regionRe: /万象|钱包|极速借|商城|短视频|缴费|首页|我的|OmniLife|Wallet|QuickLoan/i,
      });
    }
    let evalState = state.evalState ?? null;
    let stateSource = "inline";
    if (!evalState) {
      const fetched = await getOmniLifeState(deviceId, state.baseUrl, { signal: ctx?.signal });
      evalState = fetched.state;
      stateSource = fetched.source;
    }
    let verifyPrepState = state;
    if (!state.peerStates && deviceId && (spec.peerFiles || task.id === "OL-MA-06")) {
      const peerStates = {};
      const peerReadErrors = {};
      for (const [key, ref] of Object.entries(spec.peerFiles ?? {})) {
        const readRes = await readDeviceJsonFile(deviceId, ref.packageName, ref.relPath);
        if (readRes.ok) peerStates[key] = readRes.data ?? null;
        else peerReadErrors[key] = readRes.error || "run-as read failed";
      }
      if (task.id === "OL-MA-06") {
        peerStates.notificationEnabled = await queryAppNotificationEnabled(deviceId, OMNILIFE_PACKAGE, ctx?.signal);
      }
      verifyPrepState = { ...state, peerStates, peerReadErrors };
    }
    const res = spec.verify(evalState, execResult, verifyPrepState);
    return { ...res, subMetrics: { ...(res.subMetrics ?? {}), stateSource } };
  }

  if (!deviceId) {
    return { passed: false, metricName, metricValue: 0, subMetrics: {}, reason: "verifyTask requires deviceId" };
  }
  const response = await runBridgeVerify({ deviceId, app: meta.app, taskIndex: meta.taskIndex, finalMessage, execResult, signal: ctx?.signal });
  if (!response.ok) return bridgeFailureResult(response, metricName, response.subMetrics);
  const passed = response.passed === true;
  return {
    passed,
    metricName,
    metricValue: passed ? 1 : 0,
    subMetrics: { ...(response.subMetrics ?? {}), bridgeOk: true },
    reason: response.reason ?? (passed ? "official verifier passed" : "official verifier failed"),
  };
}

async function installAssets(ctx = {}) {
  const target = ctx.target ?? pickPrimaryTarget(ctx.targets) ?? null;
  const deviceId = target?.deviceId ?? ctx.deviceId ?? null;
  if (!deviceId) return { ok: false, detail: "installAssets requires a usb-android target/deviceId", installed: [] };
  const preset = ctx.preset ?? ctx.options?.preset ?? "curated";
  const appsInput =
    (Array.isArray(ctx.apps) && ctx.apps.length > 0 ? ctx.apps : null) ??
    (Array.isArray(ctx.options?.apps) && ctx.options.apps.length > 0 ? ctx.options.apps : null);
  const apps = appsInput ? resolveAppList(appsInput) : resolveAppList(PRESET_APPS[preset] ?? PRESET_APPS.curated);
  return ensureApksInstalled({
    deviceId,
    apps,
    cacheDir: ctx.cacheDir ?? ctx.options?.cacheDir ?? resolveCacheDir(),
    localApks: ctx.localApks ?? ctx.options?.localApks,
    callDeviceTool: ctx.callDeviceTool ?? ctx.options?.callDeviceTool,
    force: Boolean(ctx.force ?? ctx.options?.force),
    signal: ctx.signal,
  });
}

async function listTasks(opts = {}) {
  const preset = opts.preset ?? "curated";
  if (preset === "curated") return listCuratedTasks(opts);
  if (preset === "full") return listFullTasks(opts, "full");
  if (preset === "upstream-557") return listUpstream557(opts);
  throw new Error(`Unknown AppSim preset '${preset}'. Available: ${Object.keys(PRESETS).join(", ")}`);
}

async function queryAppNotificationEnabled(deviceId, packageName, signal) {
  const ops = await runAdb(deviceId, ["shell", "appops", "get", packageName, "POST_NOTIFICATION"], {
    timeoutMs: 10_000,
    signal,
  }).catch(() => null);
  if (ops && ops.code === 0) {
    if (/\bPOST_NOTIFICATION:\s*allow\b/i.test(ops.stdout)) return true;
    if (/\bPOST_NOTIFICATION:\s*(?:ignore|deny)\b/i.test(ops.stdout)) return false;
  }
  const dump = await runAdb(deviceId, ["shell", "dumpsys", "notification", "--noredact"], {
    timeoutMs: 12_000,
    signal,
  }).catch(() => null);
  if (dump && dump.code === 0) {
    const idx = dump.stdout.indexOf(`pkg=${packageName}`);
    if (idx >= 0) {
      const slice = dump.stdout.slice(idx, idx + 400);
      if (/\bbanned=true\b/i.test(slice)) return false;
      if (/\bbanned=false\b/i.test(slice)) return true;
    }
  }
  return null;
}

export const appsimSuite = {
  id: SUITE_ID,
  name: "AppSim v2.2 Android (OmniLife flagship + Cross-App Collaboration + audited upstream Top-4)",
  defaultPreset: "curated",
  presets: PRESETS,
  checkEnvironment,
  checkAvailability: checkEnvironment,
  installAssets,
  listTasks,
  prepareTask,
  verifyTask,
  cleanupTask,
};

export default appsimSuite;
