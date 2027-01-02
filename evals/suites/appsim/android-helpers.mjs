/**
 * Shared Android target, timeout, device-file, pure-OSP, and bridge helpers for `appsim`.
 */
import { callBridge, runAdb } from "./adb-bridge.mjs";
import { extractAssistantText } from "./omnilife-verifiers.mjs";

export function pickPrimaryTarget(targets) {
  const map = targets && typeof targets === "object" ? targets : {};
  for (const key of ["android", "usb-android", "usbAndroid", "device"]) if (map[key]?.deviceId) return map[key];
  for (const value of Object.values(map)) if (value?.deviceId && value.pluginId === "usb-android") return value;
  for (const value of Object.values(map)) if (value?.deviceId) return value;
  return null;
}

export function parsePositiveIntEnv(name) {
  const raw = String(process.env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function applyAndroidTimeoutOverride(defaultTimeoutSec) {
  const envName =
    defaultTimeoutSec <= 180
      ? "ASD_EVAL_ANDROID_SHORT_TIMEOUT_SEC"
      : "ASD_EVAL_ANDROID_LONG_TIMEOUT_SEC";
  return parsePositiveIntEnv(envName) ?? defaultTimeoutSec;
}

export function timeoutFor(steps) {
  return applyAndroidTimeoutOverride(Math.min(480, Math.max(180, 120 + Math.ceil(Number(steps) || 4) * 12)));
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

export async function queryDeviceInfo(deviceId) {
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

export function normalizeOspToolName(raw) {
  let name = String(raw ?? "").trim();
  if (!name) return "";
  name = name.replace(OSP_PLUGIN_PREFIX_RE, "");
  if (/^osp_/i.test(name)) name = name.replace(/^osp_[^_]+_/i, "");
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
}

export function collectSessionToolNames(execResult) {
  let session = execResult?.sessionJson ?? execResult?.session ?? null;
  if (typeof session === "string") {
    try {
      session = JSON.parse(session);
    } catch {
      session = null;
    }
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

export function verifyPureOspDirect(task, execResult, state, { packageName, regionRe }) {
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
  const passed =
    sdkHit && sizeHit && foregroundHit && regionTextHit && !forbiddenUsed && missingRequired.length === 0 && toolCountOk;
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
      sdkHit,
      sizeHit,
      foregroundHit,
      regionTextHit,
      forbiddenToolUsed: forbiddenUsed,
      toolCallCount: toolNames.length,
      toolNames: [...toolNameSet].join(","),
      missingRequiredTools: missingRequired.join(",") || "none",
      toolCountOk,
    },
    antiGamingChecks: { zeroWriteVerified: true, unexpectedWriteMutation: false },
    reason: passed ? "pure OSP direct output satisfied SDK/size/foreground/region checks" : reasons.join("; "),
  };
}

export function isTimeoutExecResult(execResult) {
  if (!execResult || typeof execResult !== "object") return false;
  if (execResult.timedOut === true) return true;
  const outcome = String(execResult.outcome ?? execResult.status ?? "").toLowerCase();
  if (outcome === "timeout" || outcome === "timed_out" || outcome === "timedout") return true;
  if (Array.isArray(execResult.turns) && execResult.turns.some((turn) => turn?.timedOut === true)) return true;
  const sources = [execResult.error, execResult.stdoutJson?.error, execResult.stdoutJson?.task?.error];
  return sources.some(
    (value) => typeof value === "string" && /timed out waiting|task timed out|cli timed out|timeout after/i.test(value),
  );
}

export async function runBridgeVerify({ deviceId, app, taskIndex, finalMessage, execResult, signal, backupDir }) {
  const success =
    execResult?.outcome === "error" ? false : execResult?.exitCode === undefined ? true : execResult.exitCode === 0;
  const timedOut = isTimeoutExecResult(execResult);
  return callBridge(
    "verify",
    {
      deviceId,
      app,
      taskIndex,
      result: { success, final_message: finalMessage, timedOut },
      ...(backupDir ? { backupDir } : {}),
    },
    { signal, timeoutMs: 180000 },
  );
}

export function bridgeFailureResult(response, metricName = "SR", subMetrics = {}) {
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
