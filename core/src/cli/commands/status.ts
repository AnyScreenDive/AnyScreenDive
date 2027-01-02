import { parseArgs } from "node:util";
import { emitResult, type CliContext } from "../cli-io.ts";

export async function runStatusCommand(args: string[], ctx: CliContext): Promise<void> {
  const parsed = parseArgs({
    args,
    strict: true,
    options: { json: { type: "boolean", default: false } },
  });
  const asJson = Boolean(parsed.values.json);
  const discovered = await ctx.daemon.discoverRunningCore();
  if (!discovered) {
    const payload = {
      ok: true,
      running: false,
      channel: ctx.channel,
      dataDir: ctx.dataDir,
      coreVersion: null,
      pid: null,
      port: null,
      activeTasks: 0,
      pluginCount: 0,
      deviceCount: 0,
    };
    emitResult(ctx, asJson, payload, () => "Core daemon: not running");
    return;
  }

  const { endpoint, health } = discovered;
  const devicesResp = await ctx.daemon
    .requestJson<{ ok: boolean; devices?: unknown[] }>("GET", "/api/v1/devices", { autoLaunch: false })
    .catch(() => ({ ok: false, devices: [] as unknown[] }));
  const pluginsResp = await ctx.daemon
    .requestJson<{ ok: boolean; plugins?: unknown[] }>("GET", "/api/v1/plugins", { autoLaunch: false })
    .catch(() => ({ ok: false, plugins: [] as unknown[] }));

  const payload = {
    ok: true,
    running: true,
    channel: health.channel,
    dataDir: ctx.dataDir,
    coreVersion: health.coreVersion,
    versionMatch: discovered.versionMatch,
    pid: endpoint.pid,
    port: endpoint.port,
    activeTasks: health.activeTasks,
    pluginCount: Array.isArray(pluginsResp.plugins) ? pluginsResp.plugins.length : 0,
    deviceCount: Array.isArray(devicesResp.devices) ? devicesResp.devices.length : 0,
  };
  emitResult(ctx, asJson, payload, () => [
    `Core daemon: running (pid=${endpoint.pid}, port=${endpoint.port}, v${health.coreVersion})`,
    `  channel=${health.channel} activeTasks=${health.activeTasks} plugins=${payload.pluginCount} devices=${payload.deviceCount}`,
  ]);
}
