import { parseArgs } from "node:util";
import { PluginRegisterRequestSchema, type LoadedPluginSummary } from "@anyscreendive/protocol";
import { CliExitError, EXIT_USAGE, emitResult, failWithResponse, type CliContext } from "../cli-io.ts";

export async function runPluginsCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "list";
  const rest = args[0] ? args.slice(1) : [];

  if (sub === "list") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: "boolean", default: false } },
    });
    const asJson = Boolean(parsed.values.json);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; plugins?: LoadedPluginSummary[]; error?: string }>(
      "GET",
      "/api/v1/plugins",
      { allowErrorPayload: asJson },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to list plugins.");
    const list = resp.plugins ?? [];
    emitResult(
      ctx,
      asJson,
      resp,
      () => list.map((p) => `  [${p.providerKind}/${p.status}] ${p.pluginId} (${p.name} v${p.version}) devices=${p.deviceCount}`),
      "No plugins loaded.",
    );
    return;
  }

  if (sub === "register") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        id: { type: "string" },
        name: { type: "string" },
        "base-url": { type: "string" },
        token: { type: "string" },
        "token-env": { type: "string" },
        "token-stdin": { type: "boolean", default: false },
        "skills-dir": { type: "string" },
        "ttl-seconds": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    let token = parsed.values.token;
    if (!token && parsed.values["token-env"]) {
      const envName = parsed.values["token-env"].trim();
      token = ctx.env[envName]?.trim() || undefined;
      if (!token) {
        throw new CliExitError(EXIT_USAGE, `Environment variable '${envName}' is unset or empty.`);
      }
    } else if (!token && parsed.values["token-stdin"]) {
      token = (await ctx.readStdin()).trim() || undefined;
      if (!token) {
        throw new CliExitError(EXIT_USAGE, "No token received on stdin.");
      }
    }
    const ttlSeconds = parsed.values["ttl-seconds"] ? Number(parsed.values["ttl-seconds"]) : undefined;
    const candidate = {
      ospVersion: "1",
      id: parsed.values.id?.trim(),
      name: parsed.values.name?.trim(),
      baseUrl: parsed.values["base-url"]?.trim(),
      ...(token ? { token } : {}),
      ...(parsed.values["skills-dir"] ? { skillsDir: parsed.values["skills-dir"] } : {}),
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    };
    const validated = PluginRegisterRequestSchema.safeParse(candidate);
    if (!validated.success) {
      throw new CliExitError(EXIT_USAGE, validated.error.issues[0]?.message ?? "Invalid plugin registration options.");
    }
    const { status, data } = await ctx.daemon.requestJsonWithStatus<{ ok: boolean; error?: string }>(
      "POST",
      "/api/v1/plugins/register",
      { body: validated.data, allowErrorPayload: true },
    );
    if (status === 400 || status === 403) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Plugin registration rejected.", EXIT_USAGE);
    }
    if (status < 200 || status >= 300 || !data.ok) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Failed to register plugin.");
    }
    emitResult(ctx, asJson, data, () => `Registered plugin ${validated.data.id} -> ${validated.data.baseUrl}`);
    return;
  }

  if (sub === "remove") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: { json: { type: "boolean", default: false } },
    });
    const id = parsed.positionals[0]?.trim();
    if (!id) throw new CliExitError(EXIT_USAGE, "Missing <PLUGIN_ID>.");
    const asJson = Boolean(parsed.values.json);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; error?: string }>(
      "DELETE",
      `/api/v1/plugins/${encodeURIComponent(id)}`,
      { allowErrorPayload: asJson },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to remove plugin.");
    emitResult(ctx, asJson, resp, () => `Removed plugin ${id}`);
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown plugins subcommand '${sub}'. Expected: list, register, remove.`);
}
