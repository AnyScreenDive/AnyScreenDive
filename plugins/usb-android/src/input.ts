import { OspPluginError, type DeviceInputEvent } from "@anyscreendive/protocol";
import type { ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { toConcreteErrorMessage } from "./errors.ts";
import { isPngBuffer } from "./framing.ts";

export const ANDROID_INPUT_ERROR_CODES = {
  UNSUPPORTED_KEY: "UNSUPPORTED_KEY",
  INPUT_FAILED: "INPUT_FAILED",
  CLIPBOARD_UNAVAILABLE: "CLIPBOARD_UNAVAILABLE",
  DEVICE_OFFLINE: "DEVICE_OFFLINE",
} as const;

export const ANDROID_SCREENSHOT_ERROR_CODES = {
  SCREEN_CAPTURE_EMPTY: "SCREEN_CAPTURE_EMPTY",
  SCREEN_CAPTURE_INVALID_IMAGE: "SCREEN_CAPTURE_INVALID_IMAGE",
  SCREEN_CAPTURE_FAILED: "SCREEN_CAPTURE_FAILED",
} as const;

export function classifyScreencapOutput(
  serial: string,
  res: { readonly exitCode: number; readonly stdout: Uint8Array; readonly stderr: string },
): OspPluginError | null {
  const stderr = res.stderr.replace(/\s+/g, " ").trim().slice(0, 320);
  if (res.exitCode !== 0) {
    return new OspPluginError({
      status: 500,
      errorCode: ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_FAILED,
      message: stderr
        ? `screencap failed (exit ${res.exitCode}) for ${serial}: ${stderr}`
        : `screencap failed (exit ${res.exitCode}) for ${serial}`,
    });
  }
  if (res.stdout.byteLength === 0) {
    return new OspPluginError({
      status: 422,
      errorCode: ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_EMPTY,
      message:
        `screencap returned empty image output for ${serial} ` +
        `(the active window may block screen capture, e.g. FLAG_SECURE)${stderr ? `: ${stderr}` : ""}`,
    });
  }
  if (!isPngBuffer(res.stdout)) {
    const preview = Buffer.from(res.stdout.subarray(0, 120)).toString("utf8").replace(/\s+/g, " ").trim();
    return new OspPluginError({
      status: 502,
      errorCode: ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_INVALID_IMAGE,
      message: `screencap returned invalid PNG data for ${serial}${preview ? `: ${preview}` : ""}`,
    });
  }
  return null;
}

export function deviceOfflineError(serial: string, message: string): OspPluginError {
  return new OspPluginError({
    status: 503,
    errorCode: ANDROID_INPUT_ERROR_CODES.DEVICE_OFFLINE,
    message: message.trim() || `Android device ${serial} is offline`,
  });
}

export function unsupportedKeyError(serial: string, key: string, modifiers?: readonly string[]): OspPluginError {
  const mods = modifiers && modifiers.length > 0 ? ` with modifiers [${modifiers.join(", ")}]` : "";
  return new OspPluginError({
    status: 400,
    errorCode: ANDROID_INPUT_ERROR_CODES.UNSUPPORTED_KEY,
    message:
      `Unsupported key "${key}"${mods} on Android device ${serial}; supported named keys include ` +
      "ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Tab, Enter, Backspace, Delete, Escape, Home, End, PageUp, PageDown, " +
      "select_all, copy, paste, cut, and single printable ASCII characters",
  });
}

export function unsupportedSystemKeyError(serial: string, key: string): OspPluginError {
  return new OspPluginError({
    status: 400,
    errorCode: ANDROID_INPUT_ERROR_CODES.UNSUPPORTED_KEY,
    message:
      `Unsupported system_key "${key}" on Android device ${serial}; ` +
      "supported system keys are home, back, enter, escape, backspace, app_switch",
  });
}

export function inputDispatchError(serial: string, eventType: DeviceInputEvent["type"], err: unknown): OspPluginError {
  if (err instanceof OspPluginError) return err;
  return new OspPluginError({
    status: 500,
    errorCode: ANDROID_INPUT_ERROR_CODES.INPUT_FAILED,
    message: `Failed to dispatch ${eventType} input on Android device ${serial}: ${toConcreteErrorMessage(err)}`,
  });
}

export function serializeClipboardPacket(
  serial: string,
  serializer: ScrcpyControlMessageSerializer,
  params: { sequence: bigint; paste: boolean; content: string },
  source: "text" | "clipboard",
): Uint8Array {
  try {
    // Always pass 0n to @yume-chan/scrcpy so its internal AckClipboardHandler never leaks resolvers;
    // patch the big-endian uint64 sequence header ourselves when tracking acks on controlSocket.
    const packet = serializer.setClipboard({ ...params, sequence: 0n });
    const raw = Array.isArray(packet) ? packet[0] : packet;
    if (params.sequence !== 0n) {
      const out = raw.slice();
      new DataView(out.buffer, out.byteOffset, out.byteLength).setBigUint64(1, params.sequence, false);
      return out;
    }
    return raw;
  } catch (err) {
    throw new OspPluginError({
      status: 503,
      errorCode: ANDROID_INPUT_ERROR_CODES.CLIPBOARD_UNAVAILABLE,
      message: `Failed to write clipboard content for ${source} input on Android device ${serial}: ${toConcreteErrorMessage(err)}`,
    });
  }
}
