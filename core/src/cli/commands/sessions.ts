import fsp from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { CliExitError, EXIT_USAGE, emitResult, expandTilde, failWithResponse, type CliContext } from "../cli-io.ts";

interface SessionMetaRow {
  sessionId: string;
  title?: string;
  pluginId?: string;
  deviceId?: string;
  status?: string;
  messageCount?: number;
}

export async function runSessionsCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "list";
  const rest = args[0] ? args.slice(1) : [];

  if (sub === "list") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        limit: { type: "string" },
        plugin: { type: "string" },
        device: { type: "string" },
        q: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    let limit: number | undefined;
    if (parsed.values.limit !== undefined) {
      const n = Number(parsed.values.limit);
      if (!Number.isInteger(n) || n <= 0) {
        throw new CliExitError(EXIT_USAGE, "Option --limit must be a positive integer.");
      }
      limit = n;
    }
    const resp = await ctx.daemon.requestJson<{ ok: boolean; sessions?: SessionMetaRow[]; error?: string }>(
      "GET",
      "/api/v1/sessions",
      {
        query: {
          limit,
          pluginId: parsed.values.plugin?.trim(),
          deviceId: parsed.values.device?.trim(),
          q: parsed.values.q?.trim(),
        },
        allowErrorPayload: asJson,
      },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to list sessions.");
    const list = resp.sessions ?? [];
    emitResult(
      ctx,
      asJson,
      resp,
      () =>
        list.map(
          (s) =>
            `  [${s.pluginId ?? "-"}/${s.deviceId ?? "-"}] ${s.sessionId} | ${s.title || "(untitled)"} | msgs=${s.messageCount ?? 0}`,
        ),
      "No sessions found.",
    );
    return;
  }

  if (sub === "show") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        "no-media": { type: "boolean", default: false },
      },
    });
    const sessionId = parsed.positionals[0]?.trim();
    if (!sessionId) throw new CliExitError(EXIT_USAGE, "Missing <SESSION_ID>.");
    const asJson = Boolean(parsed.values.json);
    const includeMedia = !Boolean(parsed.values["no-media"]);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; session?: SessionMetaRow; error?: string }>(
      "GET",
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        ...(includeMedia ? {} : { query: { includeMedia: "false" } }),
        allowErrorPayload: asJson,
      },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to show session.");
    emitResult(ctx, asJson, resp, () => `${sessionId}: ${resp.session?.title || "(untitled)"}`);
    return;
  }

  if (sub === "export") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const sessionId = parsed.positionals[0]?.trim();
    if (!sessionId) throw new CliExitError(EXIT_USAGE, "Missing <SESSION_ID>.");
    const asJson = Boolean(parsed.values.json);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; markdown?: string; error?: string }>(
      "GET",
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/export`,
      { allowErrorPayload: true },
    );
    if (!resp.ok || typeof resp.markdown !== "string") {
      failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to export session.");
    }
    const rawOut = parsed.values.out?.trim();
    if (rawOut) {
      const outPath = path.resolve(ctx.cwd, expandTilde(rawOut, ctx.env));
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, resp.markdown, "utf8");
      emitResult(
        ctx,
        asJson,
        { ok: true, sessionId, path: outPath, bytes: Buffer.byteLength(resp.markdown, "utf8") },
        () => `Exported session ${sessionId} -> ${outPath}`,
      );
      return;
    }
    emitResult(ctx, asJson, { ok: true, sessionId, markdown: resp.markdown }, () => resp.markdown ?? "");
    return;
  }

  if (sub === "rename") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const sessionId = parsed.positionals[0]?.trim();
    const title = parsed.values.title?.trim();
    if (!sessionId) throw new CliExitError(EXIT_USAGE, "Missing <SESSION_ID>.");
    if (!title) throw new CliExitError(EXIT_USAGE, "Missing required option --title.");
    const asJson = Boolean(parsed.values.json);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; error?: string }>(
      "PATCH",
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      { body: { title }, allowErrorPayload: asJson },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to rename session.");
    emitResult(ctx, asJson, resp, () => `Renamed session ${sessionId} -> ${title}`);
    return;
  }

  if (sub === "delete") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: { json: { type: "boolean", default: false } },
    });
    const sessionId = parsed.positionals[0]?.trim();
    if (!sessionId) throw new CliExitError(EXIT_USAGE, "Missing <SESSION_ID>.");
    const asJson = Boolean(parsed.values.json);
    const resp = await ctx.daemon.requestJson<{ ok: boolean; error?: string }>(
      "DELETE",
      `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      { allowErrorPayload: asJson },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to delete session.");
    emitResult(ctx, asJson, resp, () => `Deleted session ${sessionId}`);
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown sessions subcommand '${sub}'. Expected: list, show, export, rename, delete.`);
}
