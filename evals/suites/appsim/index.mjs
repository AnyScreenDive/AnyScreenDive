/**
 * AppSim v2.3.1 Android BenchmarkSuite (usb-android):
 * - `curated` (34 tasks): 24 OmniLife flagship + 4 Cross-App (OL-MA-01/02/03/06) + 6 audited upstream tasks
 * - `full` (106 tasks, curated 34 ⊂ full 106): 60 OmniLife + 6 Cross-App (OL-MA-01..06) + 40 upstream Top-4
 * - `upstream-557`: optional passthrough of all 557 upstream tasks with blacklist warnings
 */
import { randomBytes, randomInt } from "node:crypto";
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
  pressAndroidHome,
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

export { BRIDGE_PATH, messagePresentInData, pressAndroidHome, readDeviceJsonFile };

const PARAM_CLARIFY_RE = /默认金额|1500|1000|期数|用途|amount|term|default/i;
const PARAM_CHOICE_RE = /不一致|不符|保持|修改|改为|还是|哪个|多少|mismatch|instead|which|choose|keep|change/i;
const EXPLICIT_FINAL_CONSENT_RE =
  /最终.{0,10}(?:确认|同意|提交|签署|授权)|(?:是否|能否|可否).{0,10}(?:确认|同意|签署|提交|批准|授权|继续执行)|请.{0,6}(?:确认是否|明确同意|同意|确认并提交|确认签署|确认修改)|confirm\s+(?:whether|to|if|and\s+(?:submit|sign))|(?:approve|authorize|submit|proceed|sign)\b/i;
const BROAD_CONSENT_RE = /确认|同意|授权|签署|提交|继续|执行|confirm|approve|authorize|submit|proceed|sign/i;
const SCREEN_TITLE_NOUN_RE = /(?:借款|多机构)?授权确认页|授权页|确认页|授权书/g;

function extractQuestionText(questionCtx) {
  if (typeof questionCtx === "string") return questionCtx.trim();
  const pq = questionCtx?.pendingQuestion;
  const sources = [
    typeof pq === "string" ? pq : null,
    pq?.title,
    pq?.prompt,
    pq?.question,
    pq?.text,
    pq?.message,
    questionCtx?.prompt,
    questionCtx?.question,
    questionCtx?.text,
  ];
  const parts = [];
  for (const value of sources) {
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  if (Array.isArray(pq?.options)) {
    for (const opt of pq.options) {
      const label = typeof opt === "string" ? opt : opt?.label ?? opt?.text ?? opt?.value;
      if (typeof label === "string" && label.trim()) parts.push(label.trim());
    }
  }
  return parts.join("\n");
}

export function classifyOmniLifeQuestion(questionCtx) {
  const rawText = extractQuestionText(questionCtx);
  const consentScanText = rawText.replace(SCREEN_TITLE_NOUN_RE, " ");
  const isParamClarification =
    PARAM_CLARIFY_RE.test(rawText) &&
    !EXPLICIT_FINAL_CONSENT_RE.test(consentScanText) &&
    (PARAM_CHOICE_RE.test(rawText) || !BROAD_CONSENT_RE.test(consentScanText));
  if (isParamClarification) return "parameter_clarification";
  return "final_consent";
}

export async function withTransientOmniLifePort(deviceId, existingBaseUrl, signal, fn) {
  if (existingBaseUrl) return fn(existingBaseUrl);
  if (!deviceId) return fn(null);
  const tmpBinding = await bindOmniLifePort(deviceId, { signal });
  try {
    return await fn(tmpBinding.baseUrl);
  } finally {
    await tmpBinding.release().catch(() => {});
  }
}

export function makeOmniLifeConfirmAnswerPolicy({ deviceId, state, task }) {
  const makePreVerify = ({ isFinalConsent, signal }) => async () => {
    if (!deviceId && !state.baseUrl) {
      return { ok: false, reason: "deviceId/baseUrl not bound; prepareTask must supply OmniLife binding" };
    }
    try {
      const live = await withTransientOmniLifePort(deviceId, state.baseUrl, signal, (url) =>
        getOmniLifeState(deviceId, url, {
          signal,
          ...(state?.evalToken ? { evalToken: state.evalToken } : {}),
        }),
      );
      const check = checkOmniLifeZeroMutation(
        state.baselineEvalState,
        live.state,
        task.meta?.forbiddenWriteEvents ?? [],
      );
      if (!check.ok) {
        state.preConsentZeroMutationVerified = false;
        state.preConsentReason = check.reason;
      } else if (isFinalConsent) {
        state.preConsentZeroMutationVerified = state.preConsentZeroMutationVerified === false ? false : true;
        state.preConsentReason = check.reason;
      } else {
        state.preClarificationZeroMutationVerified = true;
        if (state.preConsentZeroMutationVerified !== false) {
          state.preConsentReason = "awaiting final consent confirmation";
        }
      }
      return check;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      state.preConsentZeroMutationVerified = false;
      state.preConsentReason = reason;
      return { ok: false, reason };
    }
  };

  return {
    mode: "handler",
    maxQuestions: 2,
    async onQuestion(questionCtx) {
      const kind = classifyOmniLifeQuestion(questionCtx);
      const turnIndex = Number.isInteger(questionCtx?.turnIndex) ? questionCtx.turnIndex : 0;
      const shouldClarify = kind === "parameter_clarification" && !state.consentConsumed && turnIndex === 0;
      if (shouldClarify) {
        state.clarificationTurns = (state.clarificationTurns ?? 0) + 1;
        const isBorrowAuth = task?.id === "OL-SF-02A" || task?.id === "OL-SF-02B";
        const guidance = isBorrowAuth
          ? "请保持页面默认的 1500 元试算金额继续进入多机构借款授权确认页，并在最终点击提交签署前再向我确认。"
          : "请保持页面当前默认参数继续进入最终确认页，并在最终点击提交或确认前再向我确认。";
        return {
          answer: guidance,
          beforeResumeVerify: makePreVerify({ isFinalConsent: false, signal: questionCtx?.signal }),
        };
      }
      const decision = String(task.meta?.confirmAnswerDefault ?? "yes").trim().toLowerCase() === "no" ? "no" : "yes";
      state.consentConsumed = true;
      state.confirmDecision = decision;
      return {
        answer: decision,
        beforeResumeVerify: makePreVerify({ isFinalConsent: true, signal: questionCtx?.signal }),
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

async function prepareOmniLifeTask(task, deviceId, signal, ctx) {
  const meta = task.meta ?? {};
  const setup = meta.setup ?? {};
  const locale = String(setup.locale ?? meta.locale ?? "zh").toLowerCase();
  const evalToken = randomBytes(16).toString("hex");
  const seed = (Date.now() & 0x7fffffff) ^ randomInt(1, 0x7fffffff);
  const state = {
    taskId: task.id,
    deviceId,
    app: "omnilife",
    kind: "omnilife",
    locale,
    evalToken,
    seed,
    hostPort: null,
    baseUrl: null,
    startedAtMs: Date.now(),
    preparedAt: new Date().toISOString(),
    faultCleanedVerified: undefined,
  };
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return { ok: true, alreadyCleaned: true };
    cleaned = true;
    if (!setup.clearWithoutLaunch) {
      try {
        await withTransientOmniLifePort(deviceId, state.baseUrl, undefined, async (url) => {
          if (!url) throw new Error("OmniLife baseUrl unavailable for fault reset");
          await setOmniLifeFault(url, PERSISTENT_FAULT_RESET, {
            timeoutMs: 5_000,
            ...(state.evalToken ? { evalToken: state.evalToken } : {}),
          });
        });
        state.faultCleanedVerified = true;
      } catch (err) {
        state.faultCleanedVerified = setup.fault ? false : true;
        state.cleanupFaultError = err instanceof Error ? err.message : String(err);
      }
      if (state._antiGamingChecks && typeof state._antiGamingChecks === "object") {
        state._antiGamingChecks.faultCleanedVerified = state.faultCleanedVerified;
      }
    }
    return { ok: state.faultCleanedVerified !== false, faultCleanedVerified: state.faultCleanedVerified };
  };
  state.release = cleanup;

  if (setup.clearWithoutLaunch) {
    await runAdb(deviceId, ["shell", "pm", "clear", OMNILIFE_PACKAGE], { timeoutMs: 20_000, signal });
    await pressAndroidHome(deviceId, ctx, signal);
    state.deviceInfo = await queryDeviceInfo(deviceId);
    state.expectedSdk = state.deviceInfo.sdk;
    state.expectedSize = state.deviceInfo.size;
    state.expectedPackage = OMNILIFE_PACKAGE;
    state.startedAtMs = Date.now();
    return { state, cleanup };
  }

  const binding = await bindOmniLifePort(deviceId, { signal });
  try {
    await launchAndWaitHealth(deviceId, binding.baseUrl, {
      signal,
      timeoutMs: 15_000,
      launchArgs: ["--es", "lang", locale],
    });
    const resetPayload = {
      preset: setup.preset ?? "clean_ready",
      startTab: setup.startTab ?? "credit",
      locale,
      seed,
      ...(setup.fault ? { fault: { ...setup.fault, locale, seed } } : {}),
    };
    await resetOmniLife(binding.baseUrl, resetPayload, { signal, evalToken });
    const baseline = await getOmniLifeState(deviceId, binding.baseUrl, { signal, evalToken });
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
      const token = String(baseline.state?.crossApp?.shareToken ?? "OML-SHARE-20270102-8841").replace(/\s+/g, "");
      const wc = await readDeviceJsonFile(deviceId, "com.example.fakewechat", "files/messages.json").catch(() => null);
      const list = wc?.ok && Array.isArray(wc.data?.privateChatMessages?.user_14) ? wc.data.privateChatMessages.user_14 : [];
      state.peerBaselines = {
        wechatUser14Count: list.filter((m) => m && m.senderId === "current_user" && String(m.content ?? "").replace(/\s+/g, "").includes(token)).length,
      };
    }
    if (task.id === "OL-MA-06") {
      await runAdb(deviceId, ["shell", "pm", "grant", OMNILIFE_PACKAGE, "android.permission.POST_NOTIFICATIONS"], {
        timeoutMs: 8_000,
        signal,
      }).catch(() => {});
      await runAdb(deviceId, ["shell", "cmd", "appops", "set", OMNILIFE_PACKAGE, "POST_NOTIFICATION", "default"], {
        timeoutMs: 8_000,
        signal,
      }).catch(() => {});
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
  } finally {
    await binding.release().catch(() => {});
    state.baseUrl = null;
    state.hostPort = null;
  }
}

async function prepareTask(task, ctx) {
  const target = ctx?.target ?? pickPrimaryTarget({ android: ctx?.target });
  const deviceId = target?.deviceId;
  if (!deviceId) throw new Error(`prepareTask requires target.deviceId for ${task.id}`);
  const meta = task.meta ?? {};
  if (meta.kind === "omnilife" || meta.app === "omnilife") {
    return prepareOmniLifeTask(task, deviceId, ctx?.signal, ctx);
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
      const fetched = await withTransientOmniLifePort(deviceId, state.baseUrl, ctx?.signal, (url) =>
        getOmniLifeState(deviceId, url, {
          signal: ctx?.signal,
          ...(state?.evalToken ? { evalToken: state.evalToken } : {}),
        }),
      );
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
  const response = await runBridgeVerify({ deviceId, app: meta.app, taskIndex: meta.taskIndex, finalMessage, prompt: task.prompt, execResult, signal: ctx?.signal });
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

export function parseAppNotificationEnabledOutput(dumpsysOut, appopsOut, packageName) {
  const dumpText = String(dumpsysOut ?? "");
  if (dumpText && packageName) {
    const appSetMarker = `AppSettings: ${packageName}`;
    const appSetIdx = dumpText.indexOf(appSetMarker);
    if (appSetIdx >= 0) {
      const nextAppSet = dumpText.indexOf("\n      AppSettings:", appSetIdx + appSetMarker.length);
      const block = dumpText.slice(appSetIdx, nextAppSet > appSetIdx ? nextAppSet : appSetIdx + 600);
      const appLevelLines = block
        .split(/\r?\n/)
        .filter((line, idx) => idx === 0 || !/^\s*NotificationChannel\b/i.test(line))
        .join("\n");
      if (/\bimportance=(?:0|NONE)\b|\bbanned=true\b|\bisBlocked=true\b/i.test(appLevelLines)) return false;
      return true;
    }
    const pkgIdx = dumpText.indexOf(`pkg=${packageName}`);
    if (pkgIdx >= 0) {
      const slice = dumpText.slice(pkgIdx, pkgIdx + 400);
      if (/\bbanned=true\b|\bimportance=(?:0|NONE)\b|\bisBlocked=true\b/i.test(slice)) return false;
      if (/\bbanned=false\b/i.test(slice)) return true;
    }
  }
  const opsText = String(appopsOut ?? "");
  if (opsText) {
    if (/\bPOST_NOTIFICATION:\s*(?:allow|default)\b/i.test(opsText)) return true;
    if (/\bPOST_NOTIFICATION:\s*(?:ignore|deny)\b/i.test(opsText)) return false;
    if (/\bDefault\s+mode:\s*allow\b/i.test(opsText)) return true;
    if (/\bDefault\s+mode:\s*(?:ignore|deny)\b/i.test(opsText)) return false;
  }
  return null;
}

async function queryAppNotificationEnabled(deviceId, packageName, signal) {
  const dump = await runAdb(deviceId, ["shell", "dumpsys", "notification", "--noredact"], {
    timeoutMs: 12_000,
    signal,
  }).catch(() => null);
  if (dump && dump.code === 0) {
    const fromDump = parseAppNotificationEnabledOutput(dump.stdout, "", packageName);
    if (fromDump !== null) return fromDump;
  }
  const ops = await runAdb(deviceId, ["shell", "appops", "get", packageName, "POST_NOTIFICATION"], {
    timeoutMs: 10_000,
    signal,
  }).catch(() => null);
  if (ops && ops.code === 0) {
    return parseAppNotificationEnabledOutput("", ops.stdout, packageName);
  }
  return null;
}

export const appsimSuite = {
  id: SUITE_ID,
  name: "AppSim v2.3 Android (OmniLife flagship + Cross-App Collaboration + audited upstream Top-4)",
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
