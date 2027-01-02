import type { DeviceDTO, PluginId } from "@anyscreendive/protocol";

export function canonicalLiveViewPath(pluginId: string, deviceId: string): string {
  return `/stream/live/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/`;
}

export function sanitizeDeviceLiveView(
  device: DeviceDTO,
  pluginId: PluginId,
  canServeLiveView: boolean,
): DeviceDTO {
  const withPlugin: DeviceDTO = { ...device, pluginId: device.pluginId ?? pluginId };
  if (!withPlugin.liveView) return withPlugin;
  const expected = canonicalLiveViewPath(pluginId, withPlugin.id);
  const rawPath = withPlugin.liveView.path.trim();
  if (!canServeLiveView || (rawPath !== expected && rawPath !== expected.slice(0, -1))) {
    const { liveView: _stripped, ...rest } = withPlugin;
    return rest;
  }
  return {
    ...withPlugin,
    liveView: { ...withPlugin.liveView, path: expected },
  };
}
