import {
  CapabilitiesSnapshotSchema,
  type BuildChannel,
  type CapabilitiesSnapshot,
  type HostArch,
  type HostOS,
  type LoadedPluginSummary,
} from "@anyscreendive/protocol";
import { toRuntimeReadiness, type ResolvedRuntimes } from "./runtimes.ts";

export const normalizeHostOS = (p: NodeJS.Platform = process.platform): HostOS =>
  p === "darwin" || p === "win32" || p === "linux" ? p : "linux";

export const normalizeHostArch = (arch: string = process.arch): HostArch =>
  arch === "arm64" ? "arm64" : "x64";

export interface BuildCapabilitiesInput {
  coreVersion: string;
  coreBuild: string;
  channel: BuildChannel;
  pid: number;
  port: number;
  bindHost: string;
  runtimes: ResolvedRuntimes;
  plugins: LoadedPluginSummary[];
  allowedRemotePluginHosts?: string[];
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}

export function buildCapabilitiesSnapshot(input: BuildCapabilitiesInput): CapabilitiesSnapshot {
  const os = normalizeHostOS(input.platform);
  const env = input.env ?? process.env;
  const hasGuiDisplay =
    os === "darwin" || os === "win32" || Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());

  const pluginIds = new Set<string>(input.plugins.map((p) => p.pluginId));
  return CapabilitiesSnapshotSchema.parse({
    schemaVersion: 1,
    coreVersion: input.coreVersion,
    coreBuild: input.coreBuild,
    channel: input.channel,
    os,
    arch: normalizeHostArch(input.arch),
    pid: input.pid,
    port: input.port,
    bindHost: input.bindHost,
    features: {
      usbAndroid: pluginIds.has("usb-android") && input.runtimes.adbPath !== null,
      managedChrome: pluginIds.has("chrome-cdp") && input.runtimes.chromePaths.length > 0,
      vncRemoteDesktop: pluginIds.has("vnc-remote-desktop"),
      hasGuiDisplay,
    },
    runtimes: toRuntimeReadiness(input.runtimes),
    plugins: input.plugins,
    allowedRemotePluginHosts: input.allowedRemotePluginHosts ?? [],
  });
}
