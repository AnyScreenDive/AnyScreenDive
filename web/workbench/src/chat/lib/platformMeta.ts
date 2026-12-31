import type { PlatformKind, SwiftChatState } from "../types.ts";
import { chatPick } from "./chatI18n.ts";

export function inferPlatformHint(opts: {
  platform?: string | null;
  deviceKind?: "mobile" | "browser" | string | null;
  serial?: string | null;
}): PlatformKind | null {
  if (typeof opts.serial === "string" && opts.serial.trim().toLowerCase().startsWith("browser:"))
    return "web";
  const r = typeof opts.platform === "string" ? opts.platform.trim().toLowerCase() : "";
  if (r === "web" || r === "browser" || r === "chrome" || r === "cdp") return "web";
  if (r === "desktop" || r === "vnc" || r === "rdp" || r === "remote-desktop" || r === "linux" || r === "macos" || r === "windows") return "desktop";
  if (r === "ios" || r === "iphone" || r === "ipad") return "ios";
  if (r === "harmony" || r === "harmonyos" || r === "ohos" || r === "hmos") return "harmony";
  if (r === "android") return "android";
  return opts.deviceKind === "browser" ? "web" : opts.deviceKind === "desktop" ? "desktop" : null;
}

export const normalizePlatform = (
  state: Pick<SwiftChatState, "platform" | "deviceKind"> & {
    serial?: string | null;
    fallbackPlatform?: PlatformKind | null;
  },
): PlatformKind => inferPlatformHint(state) ?? state.fallbackPlatform ?? "android";

export function platformDisplayName(platform: PlatformKind): string {
  switch (platform) {
    case "web": return chatPick("Web Browser", "Web 浏览器");
    case "desktop": return chatPick("Remote Desktop", "远程桌面");
    case "ios": return chatPick("iOS Device", "iOS 设备");
    case "harmony": return chatPick("HarmonyOS Device", "HarmonyOS 设备");
    case "android":
    default:
      return chatPick("Android Device", "Android 设备");
  }
}
