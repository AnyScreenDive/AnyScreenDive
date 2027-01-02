import { parseArgs } from "node:util";
import {
  HostToolsModeSchema,
  parseDeviceId,
  parsePluginId,
  resolveAppDescriptor,
  type AskUserRequest,
  type HostToolsMode,
} from "@anyscreendive/protocol";
import {
  CliExitError,
  EXIT_ERROR,
  EXIT_NEEDS_INPUT,
  EXIT_OK,
  EXIT_USAGE,
  emitResult,
  failWithResponse,
  writeErr,
  type CliContext,
  type CliExitCode,
} from "../cli-io.ts";
import { abortableDelay, errorMessage } from "../../shared/utils.ts";
import { isTransientTransportError } from "../daemon-client.ts";

const MAX_CONSECUTIVE_POLL_FAILURES = 5;
export const TASK_POLL_BUFFER_SEC = 10;

interface TaskSnapshotPayload {
  ok?: boolean;
  taskId: string;
  pluginId: string;
  deviceId: string;
  status: string;
  outcome?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  runIds?: string[];
  pendingQuestion?: AskUserRequest | null;
  hasWriteAction?: boolean;
  error?: string | null;
  errorCode?: string | null;
  reportPath?: string | null;
  videoPath?: string | null;
  assistantText?: string | null;
  isTerminal?: boolean;
  inconclusiveCount?: number;
  stagesPassed?: number;
  totalStages?: number;
  wallSec?: number;
}

export function exitCodeForTaskResult(snap: Pick<TaskSnapshotPayload, "status" | "outcome" | "ok">): CliExitCode {
  if (snap.status === "needs_input") return EXIT_NEEDS_INPUT;
  if (snap.status === "inconclusive" || snap.outcome === "inconclusive") return EXIT_ERROR;
  if (snap.outcome === "pass") return EXIT_OK;
  return snap.ok === true && snap.status === "completed" ? EXIT_OK : EXIT_ERROR;
}

function parseTarget(
  pluginRaw: string | undefined,
  deviceRaw: string | undefined,
): { pluginId?: string; deviceId: string } {
  if (!deviceRaw?.trim()) throw new CliExitError(EXIT_USAGE, "Missing required option --device <DEVICE_ID>");
  try {
    const deviceId = parseDeviceId(deviceRaw.trim());
    const pluginId = pluginRaw?.trim() ? parsePluginId(pluginRaw.trim()) : undefined;
    return { ...(pluginId ? { pluginId } : {}), deviceId };
  } catch (err) {
    throw new CliExitError(EXIT_USAGE, err instanceof Error ? err.message : "Invalid --plugin or --device");
  }
}

async function readTextOption(
  filePath: string | undefined,
  inline: string | undefined,
  ctx: Pick<CliContext, "readFile" | "readStdin">,
): Promise<string | undefined> {
  if (filePath?.trim()) {
    const raw = filePath.trim() === "-" ? await ctx.readStdin() : await ctx.readFile(filePath.trim());
    return raw.trim() || undefined;
  }
  return inline?.trim() || undefined;
}

function formatTaskSummary(snap: TaskSnapshotPayload): string {
  const lines = [
    `[${snap.pluginId}/${snap.deviceId}] task=${snap.taskId} status=${snap.status}${snap.outcome ? ` outcome=${snap.outcome}` : ""}`,
  ];
  if (snap.sessionId) lines.push(`  session: ${snap.sessionId}`);
  if (snap.hasWriteAction) lines.push("  hasWriteAction: true");
  if (snap.pendingQuestion) {
    lines.push(`  needs_input: ${snap.pendingQuestion.title} — ${snap.pendingQuestion.prompt}`);
  }
  if (snap.error) lines.push(`  error: ${snap.error}`);
  if (snap.assistantText) lines.push(`  reply: ${snap.assistantText}`);
  if (snap.reportPath) lines.push(`  report: ${snap.reportPath}`);
  if (snap.videoPath) lines.push(`  video: ${snap.videoPath}`);
  return lines.join("\n");
}

function normalizeNeedsInputPayload(snap: TaskSnapshotPayload): Record<string, unknown> {
  return {
    ...snap,
    ok: false,
    status: "needs_input",
    sessionId: snap.sessionId ?? null,
    pendingQuestion: snap.pendingQuestion ?? null,
  };
}

export async function runTaskCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "";
  const rest = args.slice(1);

  if (sub === "run") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        plugin: { type: "string" },
        device: { type: "string" },
        prompt: { type: "string" },
        "prompt-file": { type: "string" },
        url: { type: "string" },
        app: { type: "string" },
        "session-id": { type: "string" },
        "host-tools": { type: "string" },
        answer: { type: "string" },
        "answer-file": { type: "string" },
        timeout: { type: "string" },
        async: { type: "boolean", default: false },
        "new-session": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const { pluginId, deviceId } = parseTarget(parsed.values.plugin, parsed.values.device);
    const timeoutRaw = parsed.values.timeout;
    const timeoutSec = timeoutRaw ? Number(timeoutRaw) : 900;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new CliExitError(EXIT_USAGE, `Invalid --timeout '${timeoutRaw}'`);
    }
    const hostToolsRaw = parsed.values["host-tools"];
    let hostToolsMode: HostToolsMode | undefined;
    if (hostToolsRaw !== undefined) {
      const check = HostToolsModeSchema.safeParse(hostToolsRaw.trim());
      if (!check.success) {
        throw new CliExitError(EXIT_USAGE, `Invalid --host-tools '${hostToolsRaw}'. Expected: full, artifacts-only, none.`);
      }
      hostToolsMode = check.data;
    }

    const answer = await readTextOption(parsed.values["answer-file"], parsed.values.answer, ctx);
    const urlOpt = parsed.values.url?.trim();
    const appOpt = parsed.values.app?.trim();
    const resolvedApp = appOpt
      ? resolveAppDescriptor(ctx.extHooks?.appCatalog, appOpt, "android")
      : null;
    const rawPrompt =
      (await readTextOption(parsed.values["prompt-file"], parsed.values.prompt, ctx)) ??
      (answer !== undefined ? "" : parsed.positionals.join(" ").trim());
    const promptParts: string[] = [];
    if (rawPrompt) promptParts.push(rawPrompt);
    if (resolvedApp?.packageName && !rawPrompt.includes(resolvedApp.packageName)) {
      promptParts.push(rawPrompt ? `Target app: ${resolvedApp.packageName}` : `Open app ${resolvedApp.packageName}`);
    }
    if (urlOpt && !rawPrompt.includes(urlOpt)) {
      promptParts.push(promptParts.length ? `URL: ${urlOpt}` : `Open ${urlOpt}`);
    }
    const prompt = promptParts.join("\n");
    if (!prompt && answer === undefined) {
      throw new CliExitError(EXIT_USAGE, "Provide --prompt, --prompt-file, or --session-id with --answer.");
    }

    const { status, data } = await ctx.daemon.requestJsonWithStatus<{
      ok: boolean;
      task?: TaskSnapshotPayload;
      error?: string;
      errorCode?: string;
    }>("POST", "/api/v1/tasks", {
      body: {
        pluginId,
        deviceId,
        prompt: prompt || undefined,
        sessionId: parsed.values["session-id"]?.trim() || undefined,
        answer,
        newSession: Boolean(parsed.values["new-session"]),
        force: Boolean(parsed.values.force),
        timeoutSec,
        interactionMode: "non_interactive",
        ...(hostToolsMode ? { hostToolsMode } : {}),
      },
      allowErrorPayload: true,
    });

    if (status < 200 || status >= 300 || !data.ok || !data.task) {
      failWithResponse(ctx, asJson, data as unknown as Record<string, unknown>, "Failed to start task.");
    }

    let snap = data.task;
    if (parsed.values.async || snap.isTerminal || snap.status === "needs_input") {
      const code = parsed.values.async ? EXIT_OK : exitCodeForTaskResult(snap);
      const out = snap.status === "needs_input" ? normalizeNeedsInputPayload(snap) : { ok: code === EXIT_OK, ...snap };
      emitResult(ctx, asJson, out, () => formatTaskSummary(snap));
      if (code !== EXIT_OK) throw new CliExitError(code, "");
      return;
    }

    const taskId = snap.taskId;
    const deadline = Date.now() + (timeoutSec + TASK_POLL_BUFFER_SEC) * 1_000;
    let finished = false;
    let consecutivePollFailures = 0;
    const recordTransientPollFailure = async (detail: string): Promise<void> => {
      if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        throw new CliExitError(
          EXIT_ERROR,
          `Lost task status for task ${taskId} after repeated transient poll failures: ${detail}`,
        );
      }
      consecutivePollFailures += 1;
      if (!asJson) {
        writeErr(
          ctx,
          `[task ${taskId}] transient poll failure (${consecutivePollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES}): ${detail}`,
        );
      }
      await abortableDelay(Math.min(2_000, 250 * consecutivePollFailures));
    };

    while (Date.now() < deadline) {
      await abortableDelay(800);
      let poll: { status: number; data: { ok: boolean; task?: TaskSnapshotPayload; error?: string } };
      try {
        poll = await ctx.daemon.requestJsonWithStatus<{
          ok: boolean;
          task?: TaskSnapshotPayload;
          error?: string;
        }>("GET", `/api/v1/tasks/${encodeURIComponent(taskId)}`, { allowErrorPayload: true });
      } catch (err) {
        if (!(err instanceof CliExitError) && isTransientTransportError(err)) {
          await recordTransientPollFailure(errorMessage(err));
          continue;
        }
        throw err;
      }
      if (poll.status >= 500) {
        const detail =
          typeof poll.data.error === "string" && poll.data.error.trim()
            ? poll.data.error.trim()
            : `Core HTTP ${poll.status}`;
        await recordTransientPollFailure(detail);
        continue;
      }
      consecutivePollFailures = 0;
      const pollData = poll.data;
      if (!pollData.ok || !pollData.task) {
        failWithResponse(ctx, asJson, pollData as unknown as Record<string, unknown>, "Lost task status.");
      }
      snap = pollData.task;
      if (!asJson) {
        writeErr(ctx, `[task ${snap.taskId}] status=${snap.status}`);
      }
      if (snap.isTerminal || snap.status === "needs_input" || snap.status === "completed" || snap.status === "failed" || snap.status === "inconclusive" || snap.status === "cancelled") {
        finished = true;
        break;
      }
    }

    if (!finished && !snap.isTerminal && snap.status !== "needs_input") {
      try {
        await ctx.daemon.requestJsonWithStatus("POST", "/api/v1/tasks/stop", {
          body: {
            pluginId: snap.pluginId,
            deviceId: snap.deviceId,
            ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
          },
          allowErrorPayload: true,
        });
      } catch {
        // Best-effort stop; still try to read the flushed task snapshot below.
      }
      try {
        const flushed = await ctx.daemon.requestJsonWithStatus<{ ok: boolean; task?: TaskSnapshotPayload }>(
          "GET",
          `/api/v1/tasks/${encodeURIComponent(taskId)}`,
          { allowErrorPayload: true },
        );
        if (flushed.data.ok && flushed.data.task) snap = flushed.data.task;
      } catch {
        // Retain last polled snapshot when fetch fails.
      }
      if (snap.isTerminal || snap.status === "needs_input" || snap.status === "completed" || snap.status === "failed" || snap.status === "inconclusive" || snap.status === "cancelled") {
        finished = true;
      }
    }

    if (!finished && !snap.isTerminal && snap.status !== "needs_input") {
      const timeoutMsg = `Timed out waiting ${timeoutSec}s for task ${snap.taskId} (last status=${snap.status}).`;
      failWithResponse(ctx, asJson, { ...snap, error: timeoutMsg, errorCode: "TASK_POLL_TIMEOUT" }, timeoutMsg);
    }

    const code = exitCodeForTaskResult(snap);
    const out = snap.status === "needs_input" ? normalizeNeedsInputPayload(snap) : { ok: code === EXIT_OK, ...snap };
    emitResult(ctx, asJson, out, () => formatTaskSummary(snap));
    if (code !== EXIT_OK) throw new CliExitError(code, "");
    return;
  }

  if (sub === "status") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        plugin: { type: "string" },
        device: { type: "string" },
        "task-id": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const query: Record<string, string | undefined> = {
      pluginId: parsed.values.plugin?.trim(),
      deviceId: parsed.values.device?.trim(),
      taskId: parsed.values["task-id"]?.trim(),
    };
    const resp = await ctx.daemon.requestJson<{ ok: boolean; tasks?: TaskSnapshotPayload[]; error?: string }>(
      "GET",
      "/api/v1/tasks",
      { query, allowErrorPayload: asJson },
    );
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to query tasks.");
    const tasks = resp.tasks ?? [];
    emitResult(ctx, asJson, resp, () => tasks.map(formatTaskSummary), "No tasks found.");
    return;
  }

  if (sub === "stop") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: {
        plugin: { type: "string" },
        device: { type: "string" },
        "session-id": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const asJson = Boolean(parsed.values.json);
    const sessionId = parsed.values["session-id"]?.trim() || undefined;
    if (!parsed.values.device?.trim() && !sessionId) {
      throw new CliExitError(EXIT_USAGE, "Missing required option --device <DEVICE_ID> or --session-id <SESSION_ID>");
    }
    const target = parsed.values.device?.trim()
      ? parseTarget(parsed.values.plugin, parsed.values.device)
      : { pluginId: parsed.values.plugin?.trim() ? parsePluginId(parsed.values.plugin.trim()) : undefined, deviceId: undefined };
    const resp = await ctx.daemon.requestJson<{
      ok: boolean;
      pluginId?: string | null;
      deviceId?: string | null;
      wasRunning?: boolean;
      error?: string;
    }>("POST", "/api/v1/tasks/stop", {
      body: {
        ...(target.pluginId ? { pluginId: target.pluginId } : {}),
        ...(target.deviceId ? { deviceId: target.deviceId } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
      allowErrorPayload: asJson,
    });
    if (!resp.ok) failWithResponse(ctx, asJson, resp as unknown as Record<string, unknown>, "Failed to stop task.");
    const targetLabel = `${resp.pluginId ?? target.pluginId ?? "resolved"}/${resp.deviceId ?? target.deviceId ?? sessionId ?? "unknown"}`;
    emitResult(
      ctx,
      asJson,
      resp,
      () => (resp.wasRunning ? `Stopped active task on ${targetLabel}` : `No active task on ${targetLabel}`),
    );
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown task subcommand '${sub}'. Expected: run, status, stop.`);
}
