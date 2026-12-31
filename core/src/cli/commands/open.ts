import { parseArgs } from "node:util";
import { emitResult, type CliContext } from "../cli-io.ts";

export async function runOpenCommand(args: string[], ctx: CliContext): Promise<void> {
  const parsed = parseArgs({
    args,
    strict: true,
    options: {
      plugin: { type: "string" },
      device: { type: "string" },
      "print-url": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const asJson = Boolean(parsed.values.json);
  const printOnly = Boolean(parsed.values["print-url"]);
  const pluginId = parsed.values.plugin?.trim();
  const deviceId = parsed.values.device?.trim();
  const redirectTo =
    pluginId && deviceId
      ? `/#/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`
      : "/";

  const bootstrap = await ctx.daemon.createBootstrapUrl(redirectTo);
  const headlessFallback =
    !printOnly &&
    ctx.platform === "linux" &&
    !ctx.env.DISPLAY?.trim() &&
    !ctx.env.WAYLAND_DISPLAY?.trim();

  if (printOnly || headlessFallback) {
    emitResult(
      ctx,
      asJson,
      {
        ok: true,
        launched: false,
        ...(headlessFallback ? { headlessFallback: true } : {}),
        port: bootstrap.port,
        url: bootstrap.url,
      },
      () =>
        headlessFallback
          ? `Headless Linux detected (no DISPLAY/WAYLAND_DISPLAY). Open this URL in a client browser:\n${bootstrap.url}`
          : bootstrap.url,
    );
    return;
  }

  const launch = await ctx.launchChromeApp({
    dataDir: ctx.dataDir,
    bootstrapUrl: bootstrap.url,
    platform: ctx.platform,
    env: ctx.env,
    className: ctx.appName,
  });

  emitResult(
    ctx,
    asJson,
    {
      ok: true,
      launched: launch.launched,
      port: bootstrap.port,
      browserBin: launch.browserBin,
      profileDir: launch.profileDir,
      url: bootstrap.url,
    },
    () =>
      launch.launched
        ? `Opened ${ctx.appName} workbench via ${launch.browserBin}`
        : `Core ready at ${bootstrap.url} (no Chrome/Edge binary found to launch app window).`,
  );
}
