import { parseArgs } from "node:util";
import { parseDeviceId, parsePluginId, type DeviceDTO } from "@anyscreendive/protocol";
import { CliExitError, EXIT_ERROR, EXIT_USAGE, emitResult, failWithResponse, type CliContext } from "../cli-io.ts";

interface DevicesResponse {
  ok: boolean;
  devices?: Array<DeviceDTO & { pluginId?: string; stale?: boolean }>;
  error?: string;
}

function parsePlugin(raw: string | undefined): string {
  if (!raw?.trim()) throw new CliExitError(EXIT_USAGE, "Missing required option --plugin <PLUGIN_ID>");
  try {
    return parsePluginId(raw.trim());
  } catch (err) {
    throw new CliExitError(EXIT_USAGE, err instanceof Error ? err.message : `Invalid --plugin '${raw}'`);
  }
}

function parseDevice(raw: string | undefined): string {
  if (!raw?.trim()) throw new CliExitError(EXIT_USAGE, "Missing required option --device <DEVICE_ID>");
  try {
    return parseDeviceId(raw.trim());
  } catch (err) {
    throw new CliExitError(EXIT_USAGE, err instanceof Error ? err.message : `Invalid --device '${raw}'`);
  }
}

export async function runDevicesCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "list";
  const rest = args[0] ? args.slice(1) : [];

  if (sub === "list") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        plugin: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const pluginFilter = parsed.values.plugin?.trim();
    const resp = await ctx.daemon.requestJson<DevicesResponse>("GET", "/api/v1/devices", {
      query: pluginFilter ? { pluginId: pluginFilter } : undefined,
      allowErrorPayload: asJson,
    });
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to list devices.");
    const list = resp.devices ?? [];
    emitResult(
      ctx,
      asJson,
      resp,
      () =>
        list.map(
          (d) =>
            `  [${d.pluginId ?? "-"}/${d.state}] ${d.id} | ${d.name} (${d.platform})${d.stale ? " [stale]" : ""}`,
        ),
      "No devices found.",
    );
    return;
  }

  if (sub === "add") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        plugin: { type: "string" },
        "config-json": { type: "string" },
        "config-file": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const pluginId = parsePlugin(parsed.values.plugin);
    let rawConfig = parsed.values["config-json"];
    const configFile = parsed.values["config-file"]?.trim();
    if (!rawConfig?.trim() && configFile) {
      rawConfig = configFile === "-" ? await ctx.readStdin() : await ctx.readFile(configFile);
    }
    if (!rawConfig?.trim()) {
      throw new CliExitError(EXIT_USAGE, "Missing required option --config-json '<JSON>' or --config-file <PATH|->");
    }
    let config: unknown;
    try {
      config = JSON.parse(rawConfig);
    } catch {
      throw new CliExitError(EXIT_USAGE, "Invalid JSON passed to --config-json");
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new CliExitError(EXIT_USAGE, "--config-json must be a JSON object");
    }

    const { status, data } = await ctx.daemon.requestJsonWithStatus<{
      ok: boolean;
      device?: DeviceDTO;
      error?: string;
      errorCode?: string;
    }>("POST", `/api/v1/devices/${encodeURIComponent(pluginId)}`, {
      body: config,
      allowErrorPayload: true,
    });
    if (status === 400) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Invalid device configuration.", EXIT_USAGE);
    }
    if (status < 200 || status >= 300 || !data.ok) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Failed to add device.", EXIT_ERROR);
    }
    emitResult(ctx, asJson, data, () => `Added device ${pluginId}/${data.device?.id ?? "unknown"}`);
    return;
  }

  if (sub === "remove") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        plugin: { type: "string" },
        device: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const pluginId = parsePlugin(parsed.values.plugin);
    const deviceId = parseDevice(parsed.values.device);
    const { status, data } = await ctx.daemon.requestJsonWithStatus<{ ok: boolean; error?: string }>(
      "DELETE",
      `/api/v1/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}`,
      { allowErrorPayload: true },
    );
    if (status < 200 || status >= 300 || !data.ok) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Failed to remove device.");
    }
    emitResult(ctx, asJson, data, () => `Removed device ${pluginId}/${deviceId}`);
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown devices subcommand '${sub}'. Expected: list, add, remove.`);
}
