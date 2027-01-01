import { OspPluginError, type DeviceInputEvent } from "@anyscreendive/protocol";
import type { ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { toConcreteErrorMessage } from "./errors.ts";

export const ANDROID_INPUT_ERROR_CODES = {
  UNSUPPORTED_KEY: "UNSUPPORTED_KEY",
  INPUT_FAILED: "INPUT_FAILED",
  CLIPBOARD_UNAVAILABLE: "CLIPBOARD_UNAVAILABLE",
  DEVICE_OFFLINE: "DEVICE_OFFLINE",
} as const;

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
    const packet = serializer.setClipboard(params);
    return Array.isArray(packet) ? packet[0] : packet;
  } catch (err) {
    throw new OspPluginError({
      status: 503,
      errorCode: ANDROID_INPUT_ERROR_CODES.CLIPBOARD_UNAVAILABLE,
      message: `Failed to write clipboard content for ${source} input on Android device ${serial}: ${toConcreteErrorMessage(err)}`,
    });
  }
}
