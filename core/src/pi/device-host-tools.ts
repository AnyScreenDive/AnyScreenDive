import { OSP_TIMEOUTS_MS, RunCardSchema, toJsonSchema, type GenerationId, type ToolCallResponse } from "@anyscreendive/protocol";
import { z } from "zod";
import type { CorePiExtensionHooks } from "../server/extension-types.ts";
import { cropImageInWorker } from "../services/image-ops-client.ts";
import { formatOspPluginErrorReply, type HostToolDefinition, type HostToolsContext } from "./host-tools-bridge.ts";
import { truncateForTextBlock } from "./pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "./pure-write-action.ts";

export const BROWSER_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  open_url: ["navigate", "open_url"],
  open_app: ["open_app"],
  stop_app: ["stop_app"],
  list_tabs: ["list_tabs"],
  new_tab: ["new_tab"],
  switch_tab: ["switch_tab"],
  close_tab: ["close_tab"],
  back: ["back"],
  forward: ["forward"],
  resize_viewport: ["resize_viewport"],
  reconnect: ["reconnect"],
};

export interface DispatchedDeviceToolMeta {
  readonly toolkitId: string;
  readonly toolName: string;
  readonly readOnly: boolean;
  readonly idempotent: boolean;
  readonly timeoutMs: number;
}

export async function dispatchDeviceToolWithMeta(
  ctx: HostToolsContext,
  names: readonly string[],
  args: Record<string, unknown>,
  signal?: AbortSignal,
  generation = ctx.getGeneration?.() as number | undefined,
): Promise<{ response: ToolCallResponse; meta: DispatchedDeviceToolMeta }> {
  const { port, deviceId } = ctx;
  const toolkits = await port.listTools(deviceId, { signal });
  for (const name of names) {
    for (const toolkit of toolkits) {
      const spec = toolkit.tools.find((tool) => tool.name === name);
      if (!spec) continue;
      const writeAction = resolveToolWriteAction(spec);
      const gen =
        typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0
          ? (generation as GenerationId)
          : undefined;
      let response: ToolCallResponse;
      try {
        response = await ctx.toolDispatcher.dispatch({
          port,
          deviceId,
          toolkitId: toolkit.toolkitId,
          toolName: name,
          spec,
          req: { args, ...(gen !== undefined ? { generation: gen, expectedGeneration: gen } : {}) },
          signal,
        });
      } catch (err) {
        if (writeAction && isOutcomeUnknownError(err)) ctx.onWriteActionLatched?.(name);
        throw err;
      }
      if (writeAction && didToolWriteAction(response)) ctx.onWriteActionLatched?.(name);
      return {
        response,
        meta: {
          toolkitId: toolkit.toolkitId,
          toolName: spec.name,
          readOnly: spec.readOnly === true,
          idempotent: spec.idempotent === true,
          timeoutMs: ctx.toolDispatcher.resolveTimeoutMs(spec),
        },
      };
    }
  }
  return {
    response: { ok: false, summary: "Device does not expose the requested tool", error: "UNKNOWN_TOOL", fatal: false },
    meta: {
      toolkitId: ctx.pluginId,
      toolName: names[0] ?? "unknown",
      readOnly: false,
      idempotent: false,
      timeoutMs: OSP_TIMEOUTS_MS.TOOL_DEFAULT,
    },
  };
}

export async function dispatchDeviceTool(
  ctx: HostToolsContext,
  names: readonly string[],
  args: Record<string, unknown>,
  signal?: AbortSignal,
  generation = ctx.getGeneration?.() as number | undefined,
): Promise<ToolCallResponse> {
  return (await dispatchDeviceToolWithMeta(ctx, names, args, signal, generation)).response;
}

const screenshotSchema = z.object({
  crop: z
    .object({
      x: z.number().int().nonnegative(),
      y: z.number().int().nonnegative(),
      w: z.number().int().positive(),
      h: z.number().int().positive(),
    })
    .optional(),
});
const diagnoseSchema = z.object({
  scope: z.enum(["summary", "dom", "full"]).optional(),
  forceRefresh: z.boolean().optional(),
});
const reviewSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/).optional(),
  verdict: z.enum(["confirm_pass", "override_pass", "confirm_fail", "confirm_inconclusive"]),
  summary: z.string().trim().min(1).max(8_000),
  stageUpdates: z
    .array(
      z.object({
        stageIndex: z.number().int().positive(),
        verdict: z.enum(["confirm_pass", "override_pass", "confirm_fail", "confirm_inconclusive"]).optional(),
        disposition: z.enum(["confirm_pass", "override_pass", "confirm_fail", "confirm_inconclusive"]).optional(),
        finalPassed: z.boolean().optional(),
        reason: z.string().optional(),
        observed: z.string().optional(),
        assertionUpdates: z.array(z.record(z.unknown())).optional(),
      }),
    )
    .max(100)
    .optional(),
});

function reply(details: Record<string, unknown>) {
  const isError = details.ok === false;
  let text: string;
  if (isError && (details.errorCode !== undefined || details.outcomeUnknown !== undefined)) {
    const code = typeof details.errorCode === "string" ? details.errorCode : String(details.error ?? "ERROR");
    const unknown = Boolean(details.outcomeUnknown);
    const msg = typeof details.error === "string" ? details.error : code;
    text = truncateForTextBlock(`[errorCode=${code} outcomeUnknown=${unknown}] ${msg}`, 4096);
  } else {
    text = truncateForTextBlock(JSON.stringify(details), 4096);
  }
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

export function createDeviceHostTools(ctx: HostToolsContext, extension?: CorePiExtensionHooks): HostToolDefinition[] {
  return [
    {
      name: "device_screenshot",
      label: "Device Screenshot",
      description: "Capture the active device, optionally cropping in screenshot pixels.",
      parameters: toJsonSchema(screenshotSchema),
      execute: async (_callId, params, signal) => {
        const parsed = screenshotSchema.safeParse(params);
        if (!parsed.success) return reply({ ok: false, error: "INVALID_CROP" });
        let shot: Awaited<ReturnType<HostToolsContext["port"]["screenshot"]>>;
        try {
          shot = await ctx.port.screenshot(ctx.deviceId, { signal });
        } catch (err) {
          const ospReply = formatOspPluginErrorReply(err);
          if (ospReply) return ospReply;
          throw err;
        }
        if (!shot.ok) return reply({ ok: false, error: "SCREENSHOT_FAILED" });
        const crop = parsed.data.crop;
        const image = crop ? await cropImageInWorker({ inputBytes: Buffer.from(shot.dataBase64, "base64"), crop }) : null;
        if (image?.ok === false) return reply({ ok: false, error: image.error });
        const { width, height, mimeType } = image ?? shot;
        const bytes = image ? image.data : Buffer.from(shot.dataBase64, "base64");
        const data = image ? Buffer.from(image.data).toString("base64") : shot.dataBase64;
        const mediaUrl = ctx.persistImage
          ? await ctx.persistImage(bytes, mimeType, "screenshot").catch(() => null)
          : null;
        return {
          content: [{ type: "text", text: `Captured ${width}x${height} ${mimeType}` }, { type: "image", mimeType, data }],
          details: {
            ok: true,
            width,
            height,
            mimeType,
            generation: shot.generation,
            ...(mediaUrl ? { mediaUrl } : {}),
            ...(image ? { appliedCrop: image.appliedCrop } : {}),
          },
        };
      },
    },
    {
      name: "device_diagnose",
      label: "Device Diagnostics",
      description: "Inspect the active device and its page or platform diagnostics.",
      parameters: toJsonSchema(diagnoseSchema),
      execute: async (_callId, params, signal) => {
        const parsed = diagnoseSchema.safeParse(params);
        if (!parsed.success) return reply({ ok: false, error: "INVALID_ARGS" });
        try {
          const override = await extension?.diagnoseDevice?.(parsed.data, ctx, signal);
          if (override) return reply(override);
          const result = await ctx.diagnoseDevice?.(parsed.data, signal);
          if (result) return reply(result);
          const devices = await ctx.port.listDevices({ signal });
          const device = devices.find((item) => item.id === ctx.deviceId);
          return reply({ ok: Boolean(device), deviceId: ctx.deviceId, pluginId: ctx.pluginId, device });
        } catch (err) {
          const ospReply = formatOspPluginErrorReply(err);
          if (ospReply) return ospReply;
          throw err;
        }
      },
    },
    {
      name: "record_run_review",
      label: "Record Run Review",
      description: "Persist a review verdict and supporting evidence for a completed Skydive run.",
      parameters: toJsonSchema(reviewSchema),
      execute: async (callId, params, signal) => {
        const parsed = reviewSchema.safeParse(params);
        if (!parsed.success) return reply({ ok: false, error: "INVALID_ARGS" });
        if (!ctx.recordRunReview) return reply({ ok: false, error: "REVIEW_UNAVAILABLE" });
        const { stageUpdates, ...input } = parsed.data;
        const result = await ctx.recordRunReview(
          {
            ...input,
            stages: stageUpdates?.map(({ stageIndex, finalPassed, verdict, disposition, ...rest }) => ({
              ...rest,
              stage_index: stageIndex,
              final_passed: finalPassed,
              disposition: disposition ?? verdict,
            })),
          },
          signal,
        );
        const { card: rawCard, pi_review: rawPiReview, ...rest } = result;
        const card = RunCardSchema.safeParse(rawCard);
        if (card.success) ctx.onRunCard?.(callId, card.data);
        const compactReview =
          rawPiReview && typeof rawPiReview === "object" && !Array.isArray(rawPiReview)
            ? (() => {
                const { stages: _stages, retries: _retries, ...summaryFields } = rawPiReview as Record<string, unknown>;
                return summaryFields;
              })()
            : undefined;
        return reply({ ...rest, ...(compactReview ? { pi_review: compactReview } : {}) });
      },
    },
  ];
}
