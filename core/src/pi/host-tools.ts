/**
 * Pi Harness host tool builders: `run_skydive_case`, `device_control`, `ask_user`,
 * `render_ui`, and bridged OSP v1 plugin tools (respecting per-tool `timeoutMs`,
 * `readOnly`, and `idempotent`). ZERO `process.env` reads.
 */

import {
  DeviceInputEventSchema,
  type DeviceId,
  type GenerationId,
  type PluginId,
  type ToolkitSpec,
  type ToolSpec,
} from "@anyscreendive/protocol";
import { z } from "zod";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../plugins/types.ts";
import type { SkydiveRunRequest, SkydiveRunResult } from "../skydive/runner.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { executeRenderUiParams, type AgUiSurface } from "./pure-agui.ts";
import {
  NEEDS_INPUT_TOOL_TEXT,
  normalizeAskUserRequest,
  normalizeAskUserResponse,
  type AskUserRequest,
  type AskUserRuntimeState,
} from "./pure-ask-user.ts";
import { formatSkydiveResultSummary, truncateUtf8 } from "./pure-output-trim.ts";

export interface HostToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: unknown;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
  ) => Promise<{ content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> }>;
}

export interface HostToolsContext {
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly port: DeviceDriverPort;
  readonly toolDispatcher: ToolDispatcher;
  readonly askUserState: AskUserRuntimeState;
  readonly runSkydive: (
    input: Omit<SkydiveRunRequest, "pluginId" | "deviceId" | "platform" | "signal" | "onProgress">,
    signal?: AbortSignal,
    onProgress?: (text: string, stageIndex?: number | null, stageTotal?: number | null, phase?: string) => void,
  ) => Promise<SkydiveRunResult>;
  readonly getDefaultSkydiveConfig: () => Pick<
    SkydiveRunRequest,
    "runsDir" | "ospBaseUrl" | "ospToken" | "llm" | "repoRoot" | "pythonPath" | "baseEnv"
  >;
  readonly promptAskUser?: (request: AskUserRequest, signal?: AbortSignal) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  readonly emitNeedsInput?: (payload: {
    type: "needs_input";
    status: "needs_input";
    exitCode: 3;
    requestId: string;
    sessionId: string;
    pendingQuestion: AskUserRequest;
  }) => void;
  readonly emitSurface: (surface: AgUiSurface, mode: "upsert" | "remove") => void;
  readonly hasActiveRunCard?: () => boolean;
  readonly onWriteActionLatched?: () => void;
  readonly getGeneration?: () => GenerationId | undefined;
}

function makeTextReply(text: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details };
}

function wrapWithPiDefineTool(runtime: PiRuntime | undefined, def: HostToolDefinition): HostToolDefinition {
  if (!runtime?.defineTool) return def;
  return runtime.defineTool(def as unknown as Parameters<PiRuntime["defineTool"]>[0]) as unknown as HostToolDefinition;
}

export function createHostTools(ctx: HostToolsContext, runtime?: PiRuntime): HostToolDefinition[] {
  const runSkydiveTool: HostToolDefinition = {
    name: "run_skydive_case",
    label: "Run Skydive Case",
    description:
      "Execute a multi-step visual UI automation and independent verification run via Skydive. Returns pass, fail, or inconclusive verdict plus recorded evidence path.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Goal and verification assertions to execute on the device." },
        maxWallSec: { type: "number", description: "Optional wall-clock timeout in seconds (default 600)." },
        maxSteps: { type: "number", description: "Optional max step count (default 25)." },
        hasWriteAction: { type: "boolean", description: "True if this task mutates external or device state." },
        noSidecarAudit: { type: "boolean", description: "Disable asynchronous sidecar audit." },
      },
      required: ["prompt"],
    },
    execute: async (callId, params, signal, onUpdate) => {
      const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
      if (!prompt) return makeTextReply("run_skydive_case requires a non-empty prompt", { ok: false, error: "MISSING_PROMPT" });
      const defaults = ctx.getDefaultSkydiveConfig();
      const result = await ctx.runSkydive(
        {
          ...defaults,
          prompt,
          targetGeneration: ctx.getGeneration?.(),
          maxWallSec: typeof params.maxWallSec === "number" ? params.maxWallSec : undefined,
          maxSteps: typeof params.maxSteps === "number" ? params.maxSteps : undefined,
          hasWriteAction: Boolean(params.hasWriteAction),
          noSidecarAudit: Boolean(params.noSidecarAudit),
        },
        signal,
        (text, stageIndex, stageTotal, phase) => {
          onUpdate?.({
            content: [{ type: "text", text }],
            details: { callId, text, stageIndex: stageIndex ?? undefined, stageTotal: stageTotal ?? undefined, phase },
          });
        },
      );
      if (result.hasWriteAction) ctx.onWriteActionLatched?.();
      const summary = formatSkydiveResultSummary({
        ok: result.ok,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        runId: result.runId,
        status: result.status,
        outcome: result.outcome,
        inconclusiveCount: result.inconclusiveCount,
        hasWriteAction: result.hasWriteAction,
        stagesPassed: result.stagesPassed,
        totalStages: result.totalStages,
        wallSec: result.wallSec,
        runDirectoryPath: result.runDirectoryPath,
        hasVideo: result.hasVideo,
        error: result.error,
      });
      return makeTextReply(summary, {
        ok: result.ok,
        runId: result.runId,
        status: result.status,
        outcome: result.outcome,
        hasWriteAction: result.hasWriteAction,
        runCard: result.card,
      });
    },
  };

  const deviceControlTool: HostToolDefinition = {
    name: "device_control",
    label: "Device Control",
    description:
      "Send normalized OSP v1 input events (`pointer`, `scroll`, `text`, `key`, `system_key`, `clipboard`) or capture a `screenshot` from the active device.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["input", "screenshot"], description: "Operation to perform." },
        events: {
          type: "array",
          items: { type: "object" },
          description: "OSP v1 DeviceInputEvent list when action=input.",
        },
        expectedGeneration: { type: "number", description: "Optional generation guard to prevent stale clicks." },
      },
      required: ["action"],
    },
    execute: async (_callId, params, signal) => {
      if (params.action === "screenshot") {
        const shot = await ctx.port.screenshot(ctx.deviceId, { signal });
        return {
          content: [
            { type: "text", text: `Captured ${shot.width}x${shot.height} ${shot.mimeType}` },
            { type: "image", data: shot.dataBase64, mimeType: shot.mimeType },
          ],
          details: {
            ok: true,
            width: shot.width,
            height: shot.height,
            mimeType: shot.mimeType,
            generation: shot.generation,
            meta: shot.meta,
          },
        };
      }
      const parsed = z.array(DeviceInputEventSchema).min(1).safeParse(params.events);
      if (!parsed.success) {
        return makeTextReply(`Invalid events: ${parsed.error.issues[0]?.message ?? "bad input"}`, {
          ok: false,
          errorCode: "BAD_REQUEST",
        });
      }
      const expectedGen =
        typeof params.expectedGeneration === "number"
          ? (Math.trunc(params.expectedGeneration) as GenerationId)
          : ctx.getGeneration?.();
      const resp = await ctx.port.sendInput(ctx.deviceId, parsed.data, expectedGen, { signal });
      return makeTextReply(JSON.stringify(resp), { ...resp });
    },
  };

  const askUserTool: HostToolDefinition = {
    name: "ask_user",
    label: "Ask User",
    description:
      "Request missing credentials, parameters, or decisions from the caller. In interactive mode shows an inline card; in non_interactive mode terminates the turn with exit code 3 (`needs_input`).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        prompt: { type: "string" },
        kind: { type: "string", enum: ["single_select", "multi_select", "text", "form"] },
        options: { type: "array", items: { type: "object" } },
        fields: { type: "array", items: { type: "object" } },
        allowSkip: { type: "boolean" },
      },
      required: ["title", "prompt", "kind"],
    },
    execute: async (_callId, params, signal) => {
      const normalized = normalizeAskUserRequest(params);
      if (!normalized.ok) {
        return makeTextReply(`ask_user error: ${normalized.error}`, { ok: false, error: normalized.error });
      }
      const effects = ctx.askUserState.dispatch({
        type: "request",
        request: normalized.request,
        sessionId: ctx.sessionId,
      });
      const needsInput = effects.find((e) => e.type === "emit_needs_input");
      if (needsInput) {
        ctx.emitNeedsInput?.(needsInput.payload);
        return makeTextReply(NEEDS_INPUT_TOOL_TEXT, {
          ok: false,
          status: "needs_input",
          exitCode: 3,
          sessionId: ctx.sessionId,
          pendingQuestion: normalized.request,
        });
      }
      if (!ctx.promptAskUser) {
        return makeTextReply("ask_user unavailable: no interactive handler attached", {
          ok: false,
          error: "NO_INTERACTIVE_HANDLER",
        });
      }
      const rawReply = await ctx.promptAskUser(normalized.request, signal);
      const reply = normalizeAskUserResponse(normalized.request.requestId, rawReply);
      ctx.askUserState.dispatch({ type: "respond", response: reply.response });
      return makeTextReply(JSON.stringify(reply.response), {
        ok: reply.ok,
        response: reply.response,
        ...(reply.error ? { error: reply.error } : {}),
      });
    },
  };

  const renderUiTool: HostToolDefinition = {
    name: "render_ui",
    label: "Render UI",
    description: "Render declarative AG-UI surfaces (`metric_grid`, `key_value_table`, `screenshot_gallery`, `callout`, `action_chips`).",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["upsert", "remove"] },
        id: { type: "string" },
        surface: { type: "object" },
        surfaces: { type: "array" },
      },
    },
    execute: async (_callId, params) =>
      executeRenderUiParams(params, {
        emitSurface: ctx.emitSurface,
        hasActiveRunCard: ctx.hasActiveRunCard,
      }),
  };

  return [runSkydiveTool, deviceControlTool, askUserTool, renderUiTool].map((t) =>
    wrapWithPiDefineTool(runtime, t),
  );
}

/**
 * Bridges OSP v1 plugin toolkits into Pi tools preserving per-tool `timeoutMs`, `readOnly`, and `idempotent`.
 * Any invocation of a tool where `readOnly !== true` triggers `onWriteActionLatched`.
 */
export function createBridgedOspPluginTools(
  toolkits: readonly ToolkitSpec[],
  ctx: Pick<HostToolsContext, "deviceId" | "port" | "toolDispatcher" | "onWriteActionLatched" | "getGeneration">,
  runtime?: PiRuntime,
): HostToolDefinition[] {
  const defs: HostToolDefinition[] = [];
  for (const toolkit of toolkits) {
    for (const spec of toolkit.tools) {
      defs.push(buildSingleBridgedTool(toolkit.toolkitId, spec, ctx, runtime));
    }
  }
  return defs;
}

function parseShorthandParamSchema(raw: string): { schema: Record<string, unknown>; required: boolean } {
  const trimmed = raw.trim();
  const optional = trimmed.endsWith("?");
  const base = optional ? trimmed.slice(0, -1).trim() : trimmed;
  const lower = base.toLowerCase();
  if (base.endsWith("[]")) {
    const elem = base.slice(0, -2).trim().toLowerCase();
    const itemType =
      elem === "string" || elem === "boolean" || elem === "number" || elem === "integer"
        ? elem
        : "object";
    return { schema: { type: "array", items: { type: itemType }, description: trimmed }, required: !optional };
  }
  if (lower.startsWith("array<")) {
    return { schema: { type: "array", items: { type: "object" }, description: trimmed }, required: !optional };
  }
  if (lower.startsWith("record<") || lower === "object" || lower === "json" || lower.startsWith("{")) {
    return { schema: { type: "object", description: trimmed }, required: !optional };
  }
  if (lower === "boolean" || lower === "bool") {
    return { schema: { type: "boolean" }, required: !optional };
  }
  if (lower === "number" || lower === "float") {
    return { schema: { type: "number" }, required: !optional };
  }
  if (lower === "integer" || lower === "int") {
    return { schema: { type: "integer" }, required: !optional };
  }
  return { schema: { type: "string", description: trimmed }, required: !optional };
}

/** Normalizes plugin `ToolSpec.params` shorthand strings (e.g. `"boolean?"`, `"Cookie[]"`) into valid JSON Schema. */
export function normalizeToolParametersSchema(
  rawParams: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, value] of Object.entries(rawParams ?? {})) {
    if (typeof value === "string") {
      const parsed = parseShorthandParamSchema(value);
      properties[key] = parsed.schema;
      if (parsed.required) required.push(key);
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const obj = { ...(value as Record<string, unknown>) };
      if (obj.type === "array" && !obj.items) obj.items = { type: "object" };
      properties[key] = obj;
    } else {
      properties[key] = { type: "string" };
    }
  }
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
  };
}

function buildSingleBridgedTool(
  toolkitId: string,
  spec: ToolSpec,
  ctx: Pick<HostToolsContext, "deviceId" | "port" | "toolDispatcher" | "onWriteActionLatched" | "getGeneration">,
  runtime?: PiRuntime,
): HostToolDefinition {
  const safeName = `osp_${toolkitId}_${spec.name}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
  const readOnly = spec.readOnly === true;
  const idempotent = spec.idempotent === true;
  const timeoutMs = spec.timeoutMs ?? 30_000;
  const metaSuffix = ` [timeoutMs=${timeoutMs}, readOnly=${readOnly}, idempotent=${idempotent}]`;

  return wrapWithPiDefineTool(runtime, {
    name: safeName,
    label: `${toolkitId}.${spec.name}`,
    description: `${spec.description}${metaSuffix}`,
    parameters: normalizeToolParametersSchema(spec.params),
    execute: async (_callId, params, signal) => {
      if (!readOnly) ctx.onWriteActionLatched?.();
      const response = await ctx.toolDispatcher.dispatch({
        port: ctx.port,
        deviceId: ctx.deviceId,
        toolkitId,
        toolName: spec.name,
        spec: { timeoutMs, readOnly, idempotent },
        req: {
          args: params ?? {},
          generation: ctx.getGeneration?.(),
        },
        signal,
      });
      const text = truncateUtf8(
        response.summary || JSON.stringify(response),
      );
      return makeTextReply(text, {
        ok: response.ok,
        toolkitId,
        toolName: spec.name,
        readOnly,
        idempotent,
        timeoutMs,
        ...(response.data ? { data: response.data } : {}),
        ...(response.error ? { error: response.error } : {}),
      });
    },
  });
}
