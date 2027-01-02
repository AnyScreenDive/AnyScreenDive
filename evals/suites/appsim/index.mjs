/**
 * AppSim v2 Android BenchmarkSuite (usb-android):
 * - `curated` (24 tasks): 18 OmniLife flagship tasks + 6 audited upstream AppSim tasks
 * - `full` (100 tasks): 60 OmniLife flagship tasks + 40 audited upstream Top-4 tasks
 * - `upstream-557`: optional passthrough of all 557 upstream tasks with blacklist warnings
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPSIM_APPS,
  APPSIM_APP_ORDER,
  BLACKLIST_A_INDEX,
  CURATED_OFFICIAL_TASKS,
  FULL_TASK_CATALOG,
  PRESETS,
  PRESET_APPS,
  UPSTREAM_CLEAN_40_MAP,
  normalizeAppSlug,
} from "./presets.mjs";
import {
  APPSIM_SETUP_CMD,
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
  applyOmniLifeFault,
  bindOmniLifePort,
  getOmniLifeState,
  launchAndWaitHealth,
  resetOmniLife,
} from "./omnilife-client.mjs";
import {
  OMNILIFE_TASKS_BY_ID,
  checkOmniLifeZeroMutation,
  extractAssistantText,
  listOmniLifeTaskSpecs,
} from "./omnilife-tasks.mjs";

const SUITE_ID = "appsim";
const BRIDGE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "verify_bridge.py");
const UPSTREAM_FULL_APP_ORDER = Object.keys(UPSTREAM_CLEAN_40_MAP);

function pickPrimaryTarget(targets) {
  const map = targets && typeof targets === "object" ? targets : {};
  for (const key of ["android", "usb-android", "usbAndroid", "device"]) if (map[key]?.deviceId) return map[key];
  for (const value of Object.values(map)) if (value?.deviceId && value.pluginId === "usb-android") return value;
  for (const value of Object.values(map)) if (value?.deviceId) return value;
  return null;
}

function officialTaskId(app, taskIndex) {
  return `APP-${String(app).toUpperCase()}-${taskIndex}`;
}

function lookupCatalog(app, taskIndex) {
  return (FULL_TASK_CATALOG[app] ?? []).find((item) => item.taskIndex === taskIndex) ?? null;
}

function parsePositiveIntEnv(name) {
  const raw = String(process.env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function applyAndroidTimeoutOverride(defaultTimeoutSec) {
  const envName =
    defaultTimeoutSec <= 180
      ? "ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC"
      : "ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC";
  return parsePositiveIntEnv(envName) ?? defaultTimeoutSec;
}

function timeoutFor(steps) {
  return applyAndroidTimeoutOverride(Math.min(480, Math.max(180, 120 + Math.ceil(Number(steps) || 4) * 12)));
}

function buildOfficialTask(app, taskIndex, { preset, curatedEntry } = {}) {
  const meta = APPSIM_APPS[app];
  const catalog = lookupCatalog(app, taskIndex);
  if (!meta || !catalog) throw new Error(`Unknown AppSim task ${app}#${taskIndex}`);
  const instruction = catalog.instruction;
  const hasWriteAction =
    curatedEntry?.hasWriteAction ??
    (catalog.evaluationType === "state" && /发|添加|下单|搜索|播放|关注|发送|预订|邀请/.test(instruction));
  return {
    id: officialTaskId(app, taskIndex),
    suiteId: SUITE_ID,
    title: `${meta.displayName} #${taskIndex}: ${instruction.slice(0, 90)}`,
    track: "official",
    targetKind: "android",
    prompt: instruction,
    timeoutSec: timeoutFor(catalog.humanSteps),
    expectedOutcome: "pass",
    hasWriteAction,
    requiresSkydiveRun: true,
    expectedTools: [],
    forbiddenTools: [],
    requiredSummaryKeywords: [],
    budgets: { maxSkydiveCalls: hasWriteAction ? 1 : 2 },
    meta: {
      kind: "official",
      pluginId: "usb-android",
      preset: preset ?? null,
      app,
      appEnum: meta.appEnum,
      upstreamApp: meta.upstreamApp,
      packageName: meta.packageName,
      mainActivity: meta.mainActivity,
      taskIndex,
      evaluationType: catalog.evaluationType,
      type: catalog.evaluationType,
      category: catalog.numeric.length ? catalog.numeric.join("+") : catalog.evaluationType,
      numericReasoningCategories: catalog.numeric,
      humanSteps: catalog.humanSteps,
      summary: curatedEntry?.summary ?? null,
      expected: curatedEntry?.expected ?? null,
    },
  };
}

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
    ...(timeoutSec !== defaultTimeoutSec && spec.budgets && "wallSec" in spec.budgets ? { wallSec: timeoutSec } : {}),
  };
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
      locale: spec.setup?.lang ?? "zh",
      tier: spec.tier,
      setup: spec.setup,
      answerPolicyMode: spec.answerPolicyMode ?? null,
      confirmAnswerDefault: spec.confirmAnswerDefault ?? null,
      consentBranch: spec.confirmAnswerDefault ?? null,
      forbiddenWriteEvents: [...(spec.forbiddenWriteEvents ?? [])],
    },
  };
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

function matchesTaskId(task, wanted) {
  for (const raw of wanted) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    if (id === task.id) return true;
    if (task.meta.kind === "official") {
      const slug = task.meta.app;
      if (
        [
          `${slug}:${task.meta.taskIndex}`,
          `${slug}-${task.meta.taskIndex}`,
          `${slug}#${task.meta.taskIndex}`,
          `${slug} ${task.meta.taskIndex}`,
        ].includes(id)
      ) {
        return true;
      }
    }
  }
  return false;
}

function applyTaskFilters(tasks, { apps, taskIds, limit } = {}) {
  let out = tasks;
  const rawApps = Array.isArray(apps) ? apps : String(apps ?? "").split(",");
  const appFilter = new Set(
    rawApps
      .flatMap((item) => String(item ?? "").split(","))
      .map((item) => normalizeAppSlug(item))
      .filter(Boolean),
  );
  if (appFilter.size > 0) out = out.filter((task) => appFilter.has(task.meta.app));
  const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : taskIds ? [taskIds] : [];
  if (ids.length > 0) out = out.filter((task) => matchesTaskId(task, ids));
  if (Number.isInteger(limit) && limit > 0) out = out.slice(0, limit);
  return out;
}

function listCuratedTasks(opts) {
  const omnilife = listOmniLifeTaskSpecs("curated").map((spec) => buildOmniLifeTask(spec, "curated"));
  const upstream = CURATED_OFFICIAL_TASKS.map((entry) =>
    buildOfficialTask(entry.app, entry.taskIndex, { preset: "curated", curatedEntry: entry }),
  );
  return applyTaskFilters([...omnilife, ...upstream], opts);
}

function listFullTasks(opts, preset = "full") {
  const omnilife = listOmniLifeTaskSpecs("full").map((spec) => buildOmniLifeTask(spec, preset));
  const upstream = [];
  for (const app of UPSTREAM_FULL_APP_ORDER) {
    for (const taskIndex of UPSTREAM_CLEAN_40_MAP[app] ?? []) {
      upstream.push(buildOfficialTask(app, taskIndex, { preset }));
    }
  }
  return applyTaskFilters([...omnilife, ...upstream], opts);
}

function listLegacyUpstreamFallback(preset = "upstream-557") {
  const out = [];
  for (const app of APPSIM_APP_ORDER) {
    for (const item of FULL_TASK_CATALOG[app] ?? []) {
      out.push(buildOfficialTask(app, item.taskIndex, { preset }));
    }
  }
  return out;
}

async function listUpstream557(opts) {
  const response = await callBridge("list-tasks", { all: true }, { timeoutMs: 180000 });
  if (!response.ok || !Array.isArray(response.tasks)) {
    return applyTaskFilters(listLegacyUpstreamFallback("upstream-557"), opts).map((task) => ({
      ...task,
      meta: {
        ...task.meta,
        upstream557Unavailable: true,
        blacklistWarning: `upstream-557 passthrough unavailable (${response.reason || response.errorCode}); fell back to local catalog`,
      },
    }));
  }
  const tasks = response.tasks.map((info) => {
    const slug = normalizeAppSlug(info.app) ?? String(info.app).toLowerCase();
    const known = APPSIM_APPS[slug];
    const blacklistKey = `${slug}:${info.taskIndex}`;
    const blacklisted = BLACKLIST_A_INDEX.has(blacklistKey);
    return {
      id: `APP-${String(slug).toUpperCase().replace(/[^A-Z0-9]/g, "_")}-${info.taskIndex}`,
      suiteId: SUITE_ID,
      title: `${info.appEnum ?? slug} #${info.taskIndex}: ${String(info.instruction).slice(0, 90)}`,
      track: "official",
      targetKind: "android",
      prompt: info.instruction,
      timeoutSec: timeoutFor(info.human_steps),
      expectedOutcome: "pass",
      hasWriteAction: info.evaluation_type === "state",
      requiresSkydiveRun: true,
      expectedTools: [],
      forbiddenTools: [],
      requiredSummaryKeywords: [],
      budgets: { maxSkydiveCalls: 2 },
      meta: {
        kind: "official",
        pluginId: "usb-android",
        preset: "upstream-557",
        app: slug,
        appEnum: info.appEnum ?? null,
        packageName: info.package_name,
        mainActivity: known?.mainActivity ?? ".MainActivity",
        appKnown: Boolean(known),
        taskIndex: info.taskIndex,
        evaluationType: info.evaluation_type,
        type: info.evaluation_type,
        category: info.numeric_reasoning_categories?.length ? info.numeric_reasoning_categories.join("+") : info.evaluation_type,
        numericReasoningCategories: info.numeric_reasoning_categories ?? [],
        humanSteps: info.human_steps,
        blacklisted,
        blacklistWarning: blacklisted ? `A-class excluded upstream task (${blacklistKey}); do not use for official scoring` : null,
      },
    };
  });
  return applyTaskFilters(tasks, opts);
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

export async function readDeviceJsonFile(deviceId, packageName, relPath) {
  const res = await runAdb(deviceId, ["exec-out", "run-as", packageName, "cat", relPath], { timeoutMs: 15000 });
  const detail = `${res.stderr}\n${res.stdout}`;
  const missing = /No such file or directory/i.test(detail) || /^\s*cat:\s.*(?:No such file|not found)/im.test(detail);
  if (res.code !== 0 || !res.stdout.trim()) {
    if (missing) return { ok: true, data: null, missing: true };
    return { ok: false, error: (res.stderr || res.stdout || `adb cat exited ${res.code}`).trim() };
  }
  try {
    return { ok: true, data: JSON.parse(res.stdout) };
  } catch (err) {
    if (missing || /^\s*cat:\s/m.test(res.stdout)) return { ok: true, data: null, missing: true };
    return { ok: false, error: `invalid JSON from ${relPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function resolveMessageItems(data, message) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  const receiverId = message.receiverId ?? message.groupId ?? message.chatRoomId;
  if (!receiverId) return [];
  const chatType = typeof message.chatType === "string" ? message.chatType.toLowerCase() : "";
  const maps =
    chatType === "group"
      ? [data.groupChatMessages, data.privateChatMessages]
      : [data.privateChatMessages, data.groupChatMessages];
  for (const map of maps) {
    if (map && Array.isArray(map[receiverId])) return map[receiverId];
  }
  return [];
}

export function messagePresentInData(data, message) {
  if (!message || typeof message !== "object") return false;
  const receiverId = message.receiverId ?? message.groupId ?? message.chatRoomId;
  if (!receiverId) return false;
  const items = resolveMessageItems(data, message);
  return items.some((item) => {
    if (!item || item.senderId !== message.senderId || item.content !== message.content) return false;
    const targetId = item.chatRoomId ?? item.receiverId;
    return !targetId || targetId === receiverId;
  });
}

async function queryDeviceInfo(deviceId) {
  const [sdk, size, focus] = await Promise.all([
    runAdb(deviceId, ["shell", "getprop", "ro.build.version.sdk"], { timeoutMs: 10000 }),
    runAdb(deviceId, ["shell", "wm", "size"], { timeoutMs: 10000 }),
    runAdb(deviceId, ["shell", "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2"], { timeoutMs: 10000 }),
  ]);
  const sizeMatch = size.stdout.match(/(\d{2,5})x(\d{2,5})/);
  return {
    sdk: sdk.stdout.trim(),
    size: sizeMatch ? `${sizeMatch[1]}x${sizeMatch[2]}` : size.stdout.trim().split(/\s+/).pop() || "",
    width: sizeMatch?.[1] ?? null,
    height: sizeMatch?.[2] ?? null,
    focus: focus.stdout.trim(),
  };
}

const OSP_PLUGIN_PREFIX_RE = /^(?:osp_)?(?:usb_android|android|chrome_cdp|chrome|vnc_remote_desktop|vnc|web)_/i;
function normalizeOspToolName(raw) {
  let name = String(raw ?? "").trim();
  if (!name) return "";
  name = name.replace(OSP_PLUGIN_PREFIX_RE, "");
  if (/^osp_/i.test(name)) name = name.replace(/^osp_[^_]+_/i, "");
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

function collectSessionToolNames(execResult) {
  let session = execResult?.sessionJson ?? execResult?.session ?? null;
  if (typeof session === "string") {
    try { session = JSON.parse(session); } catch { session = null; }
  }
  const root = session?.session ?? session;
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  const names = [];
  const seenIds = new Set();
  for (const msg of messages) {
    for (const call of Array.isArray(msg?.toolCalls) ? msg.toolCalls : []) {
      const name = normalizeOspToolName(call?.toolName ?? call?.tool_name ?? call?.name);
      if (!name) continue;
      const id = call?.id ?? call?.toolCallId;
      if (typeof id === "string" && id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      names.push(name);
    }
  }
  return names;
}

function verifyPureOspDirect(task, execResult, state, { packageName, regionRe }) {
  const finalMessage = extractAssistantText(execResult);
  const sdk = String(state.expectedSdk ?? "");
  const size = String(state.expectedSize ?? "");
  const width = String(state.deviceInfo?.width ?? "");
  const height = String(state.deviceInfo?.height ?? "");
  const sdkHit = Boolean(sdk) && finalMessage.includes(sdk);
  const sizeHit =
    (Boolean(size) && finalMessage.toLowerCase().includes(size.toLowerCase())) ||
    (Boolean(width) && Boolean(height) && finalMessage.includes(width) && finalMessage.includes(height));
  const foregroundHit = finalMessage.includes(packageName) && /MainActivity|\//i.test(finalMessage);
  const regionTextHit = regionRe.test(finalMessage);
  const toolNames = collectSessionToolNames(execResult);
  const toolNameSet = new Set(toolNames);
  const requiredTools = ["adb_shell_info", "open_app", "device_screenshot"];
  const missingRequired = requiredTools.filter((name) => !toolNameSet.has(name));
  const forbiddenUsed = toolNameSet.has("run_skydive_case");
  const toolCountOk = toolNames.length > 0 && toolNames.length <= 3;
  const passed = sdkHit && sizeHit && foregroundHit && regionTextHit && !forbiddenUsed && missingRequired.length === 0 && toolCountOk;
  const reasons = [];
  if (!sdkHit) reasons.push("SDK version missing");
  if (!sizeHit) reasons.push("screen size missing");
  if (!foregroundHit) reasons.push("foreground package/activity missing");
  if (!regionTextHit) reasons.push("cropped region text missing");
  if (forbiddenUsed) reasons.push("forbidden run_skydive_case used");
  if (missingRequired.length > 0) reasons.push(`required OSP tools missing: ${missingRequired.join(", ")}`);
  if (!toolCountOk) reasons.push(`tool call count ${toolNames.length} outside 1..3`);
  return {
    passed,
    metricName: task.track === "official" ? "SR" : "MechanismPass",
    metricValue: passed ? 1 : 0,
    subMetrics: {
      sdkHit, sizeHit, foregroundHit, regionTextHit, forbiddenToolUsed: forbiddenUsed,
      toolCallCount: toolNames.length, toolNames: [...toolNameSet].join(","),
      missingRequiredTools: missingRequired.join(",") || "none", toolCountOk,
    },
    reason: passed ? "pure OSP direct output satisfied SDK/size/foreground/region checks" : reasons.join("; "),
  };
}

async function prepareOmniLifeTask(task, deviceId, signal) {
  const meta = task.meta ?? {};
  const setup = meta.setup ?? {};
  const binding = await bindOmniLifePort(deviceId, { signal });
  const state = {
    taskId: task.id,
    deviceId,
    app: "omnilife",
    kind: "omnilife",
    hostPort: binding.hostPort,
    baseUrl: binding.baseUrl,
    release: binding.release,
    preparedAt: new Date().toISOString(),
  };
  try {
    if (setup.clearWithoutLaunch) {
      await runAdb(deviceId, ["shell", "pm", "clear", OMNILIFE_PACKAGE], { timeoutMs: 20_000, signal });
      await runAdb(deviceId, ["shell", "input", "keyevent", "KEYCODE_HOME"], { timeoutMs: 10_000, signal });
      state.deviceInfo = await queryDeviceInfo(deviceId);
      state.expectedSdk = state.deviceInfo.sdk;
      state.expectedSize = state.deviceInfo.size;
      state.expectedPackage = OMNILIFE_PACKAGE;
      return { state, cleanup: binding.release };
    }
    await launchAndWaitHealth(deviceId, binding.baseUrl, { signal, timeoutMs: 15_000 });
    await resetOmniLife(
      binding.baseUrl,
      { preset: setup.preset ?? "clean_ready", startTab: setup.startTab ?? "credit", lang: setup.lang ?? "zh" },
      { signal },
    );
    if (setup.fault) {
      await applyOmniLifeFault(binding.baseUrl, setup.fault, { signal });
    }
    const baseline = await getOmniLifeState(deviceId, binding.baseUrl, { signal });
    state.baselineEvalState = baseline.state;
    if (setup.interfereSettings) {
      const stop = await runAdb(deviceId, ["shell", "am", "force-stop", OMNILIFE_PACKAGE], { timeoutMs: 15_000, signal });
      const settings = await runAdb(deviceId, ["shell", "am", "start", "-W", "-a", "android.settings.SETTINGS"], { timeoutMs: 20_000, signal });
      state.interferenceApplied = stop.code === 0 && settings.code === 0 && !/Error:/i.test(`${settings.stdout}\n${settings.stderr}`);
      state.foregroundBeforeTask = await queryDeviceInfo(deviceId);
    }
    if (meta.answerPolicyMode === "handler") {
      state.confirmDecision = meta.confirmAnswerDefault ?? "yes";
      return {
        state,
        cleanup: binding.release,
        answerPolicyOverride: makeOmniLifeConfirmAnswerPolicy({ deviceId, state, task }),
      };
    }
    return { state, cleanup: binding.release };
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

function isTimeoutExecResult(execResult) {
  if (!execResult || typeof execResult !== "object") return false;
  if (execResult.timedOut === true) return true;
  const outcome = String(execResult.outcome ?? execResult.status ?? "").toLowerCase();
  if (outcome === "timeout" || outcome === "timed_out" || outcome === "timedout") return true;
  if (Array.isArray(execResult.turns) && execResult.turns.some((turn) => turn?.timedOut === true)) return true;
  const sources = [execResult.error, execResult.stdoutJson?.error, execResult.stdoutJson?.task?.error];
  return sources.some((value) => typeof value === "string" && /timed out waiting|task timed out|cli timed out|timeout after/i.test(value));
}

async function runBridgeVerify({ deviceId, app, taskIndex, finalMessage, execResult, signal, backupDir }) {
  const success = execResult?.outcome === "error" ? false : execResult?.exitCode === undefined ? true : execResult.exitCode === 0;
  const timedOut = isTimeoutExecResult(execResult);
  return callBridge(
    "verify",
    { deviceId, app, taskIndex, result: { success, final_message: finalMessage, timedOut }, ...(backupDir ? { backupDir } : {}) },
    { signal, timeoutMs: 180000 },
  );
}

function bridgeFailureResult(response, metricName = "SR", subMetrics = {}) {
  const code = response?.errorCode || response?.error?.code || "BRIDGE_ERROR";
  const reason = response?.reason || response?.error?.message || response?.error || code;
  return {
    passed: false,
    metricName,
    metricValue: 0,
    subMetrics: { ...subMetrics, bridgeOk: false, errorCode: String(code) },
    reason: `${code}: ${reason}`,
  };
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
        regionRe: /万象|钱包|极速借|商城|短视频|缴费|首页|我的|OmniLife/i,
      });
    }
    let evalState = state.evalState ?? null;
    let stateSource = "inline";
    if (!evalState) {
      const fetched = await getOmniLifeState(deviceId, state.baseUrl, { signal: ctx?.signal });
      evalState = fetched.state;
      stateSource = fetched.source;
    }
    const res = spec.verify(evalState, execResult, state);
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

export const appsimSuite = {
  id: SUITE_ID,
  name: "AppSim v2 Android (OmniLife flagship + audited upstream Top-4)",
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

export { BRIDGE_PATH };
export default appsimSuite;
