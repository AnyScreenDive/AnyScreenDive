import type { DeviceDTO, DeviceId, PluginId } from "@anyscreendive/protocol";

export interface SkydiveOspTargetDescriptor {
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly apiBaseUrl: string;
  readonly wsStreamUrl: string;
  readonly screenshotUrl: string;
  readonly frameMode: "stream" | "screenshot";
  readonly primaryCodec: "h264" | "jpeg" | "dirty-rect";
}

/**
 * Builds the loopback OSP v1 target descriptor consumed by Python `OspDeviceBackend`.
 * `dirty-rect` devices are directed to `GET /screenshot` rather than raw tile streaming.
 */
export function buildOspBridgeTarget(
  coreBaseUrl: string,
  device: DeviceDTO,
  pluginId: PluginId,
): SkydiveOspTargetDescriptor {
  const base = coreBaseUrl.replace(/\/+$/, "");
  const encodedPlugin = encodeURIComponent(pluginId);
  const encodedDevice = encodeURIComponent(device.id);
  const devicePath = `/api/v1/devices/${encodedPlugin}/${encodedDevice}`;
  const wsBase = base.replace(/^http/i, "ws");
  const primaryCodec = device.capabilities.codecs[0] ?? "jpeg";

  return {
    pluginId,
    deviceId: device.id,
    apiBaseUrl: `${base}${devicePath}`,
    wsStreamUrl: `${wsBase}/ws/stream/${encodedPlugin}/${encodedDevice}`,
    screenshotUrl: `${base}${devicePath}/screenshot`,
    frameMode: primaryCodec === "dirty-rect" ? "screenshot" : "stream",
    primaryCodec,
  };
}
