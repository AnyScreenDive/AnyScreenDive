/**
 * Shared Pi host-tool types, OSP v1 tool-bridging helpers, error formatting,
 * and Skydive stage-summary projection utilities. ZERO `process.env` reads.
 */

import path from "node:path";
import {
  OSP_TIMEOUTS_MS,
  OspPluginError,
  type AppDescriptor,
  type DeviceId,
  type GenerationId,
  type HostToolsMode,
  type PluginId,
  type RunCard,
  type TickItem,
  type ToolCallResponse,
  type ToolkitSpec,
  type ToolSpec,
} from "@anyscreendive/protocol";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../plugins/types.ts";
import type { SkydiveWebFixtureContext } from "../server/extension-types.ts";
import {
  collectRawStageFrames,
  deriveVerificationState,
  sampleRepresentativeItems,
  type SkydiveRunCardState,
  type SkydiveStageState,
} from "../skydive/live-reducer.ts";
import type { SkydiveRunRequest, SkydiveRunResult } from "../skydive/runner.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import type { AgUiSurface } from "./pure-agui.ts";
import type { AskUserRequest, AskUserRuntimeState } from "./pure-ask-user.ts";
import { formatBridgedToolResultContent, truncateForTextBlock } from "./pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "./pure-write-action.ts";

export type HostToolReply = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
};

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
  ) => Promise<HostToolReply>;
}

export interface SessionDeviceTarget {
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform?: string;
}

export interface HostToolsContext {
  readonly sessionId: string;
  readonly pluginId: PluginId;
  readonly deviceId: DeviceId;
  readonly platform: string;
  readonly port: DeviceDriverPort;
  readonly hostToolsMode?: HostToolsMode;
  readonly toolkits?: readonly ToolkitSpec[];
  readonly appCatalog?: readonly AppDescriptor[];
  /** Changes the active device during tool execution, subject to session and device guards. */
  readonly rebindDevice?: (target: SessionDeviceTarget) => Promise<void>;
  readonly getOriginalUserPrompt?: () => string;
  /** Absolute task deadline (epoch ms) when the current task has a timeout; null/undefined otherwise. */
  readonly getTaskDeadlineMs?: () => number | null;
  /** Original task timeout in seconds when known, for stable Pi summary headroom calculation. */
  readonly getTaskTimeoutSec?: () => number | null;
  readonly persistImage?: (bytes: Uint8Array, mimeType: string, name?: string) => Promise<string | null>;
  readonly recordRunReview?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  readonly diagnoseDevice?: (
    input: { scope?: "summary" | "dom" | "full"; forceRefresh?: boolean },
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;
  readonly toolDispatcher: ToolDispatcher;
  readonly askUserState: AskUserRuntimeState;
  readonly runSkydive: (
    input: Omit<SkydiveRunRequest, "pluginId" | "deviceId" | "platform" | "signal" | "onProgress">,
    signal?: AbortSignal,
    onProgress?: (text: string, stageIndex?: number | null, stageTotal?: number | null, phase?: string) => void,
    onCardUpdate?: (card: SkydiveRunCardState) => void,
  ) => Promise<SkydiveRunResult>;
  readonly getDefaultSkydiveConfig: () => Pick<
    SkydiveRunRequest,
    "runsDir" | "ospBaseUrl" | "ospToken" | "llm" | "repoRoot" | "pythonPath" | "baseEnv"
  > &
    SkydiveWebFixtureContext;
  readonly promptAskUser?: (
    request: AskUserRequest,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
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
  readonly onRunCard?: (toolCallId: string, runCard: RunCard) => void;
  readonly onWriteActionLatched?: (toolName?: string) => void;
  readonly onSkydiveBudgetRefused?: () => void;
  readonly onSkydiveCompleted?: (info: { readonly remainingSec: number | null; readonly taskTimeoutSec: number | null }) => void;
  readonly getGeneration?: () => GenerationId | undefined;
}

export function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

/** Builds a text tool reply and always sets `isError: true` when `details.ok === false`. */
export function makeTextReply(text: string, details: Record<string, unknown>): HostToolReply {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(details.ok === false ? { isError: true } : {}),
  };
}

/** Converts an `OspPluginError` into a clean error reply preserving `[errorCode=... outcomeUnknown=...]`. */
export function formatOspPluginErrorReply(err: unknown): HostToolReply | null {
  if (!(err instanceof OspPluginError)) return null;
  const outcomeUnknown = Boolean(err.outcomeUnknown);
  const errorCode = err.errorCode;
  const message = err.message || errorCode;
  const text = truncateForTextBlock(`[errorCode=${errorCode} outcomeUnknown=${outcomeUnknown}] ${message}`, 4096);
  return {
    content: [{ type: "text", text }],
    details: {
      ok: false,
      errorCode,
      error: message,
      outcomeUnknown,
      ...(typeof err.status === "number" ? { status: err.status } : {}),
    },
    isError: true,
  };
}

export function resolveSkydivePrompt(
  input: { readonly prompt?: string; readonly goal?: string; readonly useOriginalUserPrompt?: boolean },
  originalUserPrompt?: string,
): string {
  const rawPrompt = input.prompt?.trim() ?? "";
  const goal = input.goal?.trim() ?? "";
  if (rawPrompt || goal) {
    if (rawPrompt && goal) {
      const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
      const np = norm(rawPrompt);
      const ng = norm(goal);
      if (np.includes(ng)) return rawPrompt;
      if (ng.includes(np)) return goal;
      return `${goal}\n\n${rawPrompt}`;
    }
    return rawPrompt || goal;
  }
  if (input.useOriginalUserPrompt) {
    const orig = originalUserPrompt?.trim();
    if (orig) return orig;
  }
  return "";
}

export function wrapWithPiDefineTool(runtime: PiRuntime | undefined, def: HostToolDefinition): HostToolDefinition {
  if (!runtime?.defineTool) return def;
  return runtime.defineTool(def as unknown as Parameters<PiRuntime["defineTool"]>[0]) as unknown as HostToolDefinition;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Converts a run-card artifact URL or run-relative path into a readable local filesystem path. */
export function toLocalFramePath(runDir: string, raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const root = runDir.trim() ? path.resolve(runDir) : "";
  const artifact = /^\/api\/v1\/reports\/[^/]+\/artifacts\/(.+)$/.exec(trimmed.split(/[?#]/)[0] ?? "");
  if (artifact && root) {
    try {
      const rel = artifact[1]!.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment)).join("/");
      const resolved = path.resolve(root, rel);
      return isPathInside(root, resolved) ? resolved : null;
    } catch {
      return null;
    }
  }
  if (/^(?:https?:)?\/\//i.test(trimmed) || /^(?:data|blob):/i.test(trimmed)) return null;
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  if (!root) return trimmed;
  const resolved = path.resolve(root, trimmed.replace(/\\/g, "/"));
  return isPathInside(root, resolved) ? resolved : null;
}

function firstLocalFramePath(runDir: string, candidates: readonly (string | null | undefined)[]): string | null {
  for (const raw of candidates) {
    const local = toLocalFramePath(runDir, raw);
    if (local) return local;
  }
  return null;
}

export interface PiStageSummaryOptions {
  readonly includeFrames?: boolean;
  readonly includeAssertions?: boolean;
  readonly frameLimit?: number;
  readonly evidenceLimit?: number;
  readonly observedLimit?: number;
  readonly nameLimit?: number;
  readonly ticks?: readonly TickItem[];
}

function cappedStr(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? slicePrefixSafe(value.trim(), max) : null;
}

export function buildPiStageSummaries(
  cardStages: readonly SkydiveStageState[],
  runDir: string,
  opts: PiStageSummaryOptions = {},
): Array<Record<string, unknown>> {
  const includeFrames = opts.includeFrames !== false;
  const includeAssertions = opts.includeAssertions !== false;
  const evidenceLimit = opts.evidenceLimit ?? 400;
  const observedLimit = opts.observedLimit ?? 800;
  const nameLimit = opts.nameLimit ?? 140;
  const frameLimit = opts.frameLimit ?? 4;
  return cardStages.flatMap((st) => {
    const status = st.stageStatus ?? (st.execDone ? "done" : "pending");
    if (status === "pending") return [];
    const rawVerdict =
      st.auditVerdict ?? (st.auditPassed === true ? "pass" : st.auditPassed === false ? "fail" : st.stageStatus ?? null);
    const verificationState = st.verificationState ?? deriveVerificationState(st);
    const verdict =
      verificationState === "executed_unverified" && (rawVerdict === "pass" || rawVerdict === "done")
        ? "executed_unverified"
        : rawVerdict;
    const rawEvidence = st.auditReason ?? st.errorText ?? st.keyPoints?.[0]?.observed ?? st.keyPoints?.[0]?.evidence;
    const observed = st.auditObserved ?? st.keyPoints?.find((kp) => kp.observed)?.observed ?? null;
    const stageRec = st as unknown as Record<string, unknown>;
    const execObservation = cappedStr(st.execObservation ?? stageRec.exec_observation, 600);
    const finalReflection = cappedStr(
      stageRec.finalReflection ?? stageRec.final_reflection ?? stageRec.finalNote ?? stageRec.final_note,
      600,
    );
    const explicitFrames = collectRawStageFrames(stageRec);
    const frameCandidates =
      explicitFrames.length > 0
        ? explicitFrames
        : (opts.ticks?.filter((t) => t.stage === st.index && t.frameRelativePath).map((t) => t.frameRelativePath!) ?? []);
    const localFrames: string[] = [];
    for (const p of frameCandidates) {
      const local = toLocalFramePath(runDir, p);
      if (local && !localFrames.includes(local)) localFrames.push(local);
    }
    const sampledFrames = sampleRepresentativeItems(localFrames, frameLimit);
    const evidenceFrame = firstLocalFramePath(runDir, [st.evidenceFrame, st.frameRelativePath, sampledFrames.at(-1)]);
    const frames =
      includeFrames && sampledFrames.length
        ? Object.fromEntries(sampledFrames.map((local, i) => [`F${i + 1}`, local] as [string, string]))
        : undefined;
    const assertions =
      includeAssertions && st.keyPoints?.length
        ? st.keyPoints.map((kp) => {
            const framePath = kp.framePath ? toLocalFramePath(runDir, kp.framePath) : null;
            return {
              point: kp.point,
              ok: kp.ok,
              ...(kp.verdict ? { verdict: kp.verdict } : {}),
              ...(kp.inconclusive ? { inconclusive: true } : {}),
              ...(kp.observed || kp.evidence ? { evidence: slicePrefixSafe(kp.observed || kp.evidence, 220) } : {}),
              ...(kp.observed ? { observed: slicePrefixSafe(kp.observed, 600) } : {}),
              ...(framePath ? { framePath } : {}),
            };
          })
        : undefined;
    return [
      {
        stageIndex: st.index,
        name: slicePrefixSafe(st.act || `Stage ${st.index}`, nameLimit),
        status,
        verificationState,
        ...(verdict ? { outcome: verdict, verdict } : {}),
        ...(st.isSuperseded ? { superseded: true } : {}),
        ...(rawEvidence ? { evidence: slicePrefixSafe(rawEvidence, evidenceLimit) } : {}),
        ...(observed ? { observed: slicePrefixSafe(observed, observedLimit) } : {}),
        ...(execObservation ? { execObservation } : {}),
        ...(evidenceFrame ? { evidenceFrame } : {}),
        ...(finalReflection ? { finalReflection } : {}),
        ...(frames && Object.keys(frames).length ? { frames } : {}),
        ...(assertions ? { assertions } : {}),
      },
    ];
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PRIMITIVE_PARAM_TYPES = new Set(["string", "number", "integer", "boolean"]);

function normalizePropertySchema(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && PRIMITIVE_PARAM_TYPES.has(value.trim().toLowerCase())) {
    return { type: value.trim().toLowerCase() };
  }
  if (!isPlainObject(value)) return { type: "string" };
  const obj = { ...value };
  if (obj.type === "array" && !obj.items) obj.items = { type: "object" };
  return obj;
}

/**
 * Passes through standard JSON Schema object definitions from OSP v1 plugins
 * (e.g. derived via `toJsonSchema(zodSchema)`) and wraps flat property-schema maps.
 */
export function normalizeToolParametersSchema(
  rawParams: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!rawParams) return { type: "object", properties: {} };
  if (rawParams.type === "object" && (rawParams.properties === undefined || isPlainObject(rawParams.properties))) {
    const out: Record<string, unknown> = { ...rawParams, type: "object" };
    const properties: Record<string, unknown> = {};
    if (isPlainObject(rawParams.properties)) {
      for (const [key, value] of Object.entries(rawParams.properties)) {
        properties[key] = normalizePropertySchema(value);
      }
    }
    out.properties = properties;
    return out;
  }
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawParams)) {
    properties[key] = normalizePropertySchema(value);
  }
  return { type: "object", properties };
}

/**
 * Bridges OSP v1 plugin toolkits into Pi tools preserving per-tool `timeoutMs`, `readOnly`,
 * `idempotent`, and `writeAction` semantics. Write actions latch only after actual execution.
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

export function toBridgedOspToolName(toolkitId: string, toolName: string): string {
  return `osp_${toolkitId}_${toolName}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
}

function buildSingleBridgedTool(
  toolkitId: string,
  spec: ToolSpec,
  ctx: Pick<HostToolsContext, "deviceId" | "port" | "toolDispatcher" | "onWriteActionLatched" | "getGeneration">,
  runtime?: PiRuntime,
): HostToolDefinition {
  const safeName = toBridgedOspToolName(toolkitId, spec.name);
  const readOnly = spec.readOnly === true;
  const idempotent = spec.idempotent === true;
  const writeAction = resolveToolWriteAction(spec);
  const rawTimeoutMs = spec.timeoutMs ?? OSP_TIMEOUTS_MS.TOOL_DEFAULT;
  const timeoutMs = Math.min(
    OSP_TIMEOUTS_MS.TOOL_MAX,
    Math.max(1, Number.isFinite(rawTimeoutMs) ? Math.trunc(rawTimeoutMs) : OSP_TIMEOUTS_MS.TOOL_DEFAULT),
  );
  const metaSuffix = ` [timeoutMs=${timeoutMs}, readOnly=${readOnly}, idempotent=${idempotent}]`;

  return wrapWithPiDefineTool(runtime, {
    name: safeName,
    label: `${toolkitId}.${spec.name}`,
    description: `${spec.description}${metaSuffix}`,
    parameters: normalizeToolParametersSchema(spec.params),
    execute: async (callId, params, signal, onUpdate) => {
      const rawGen = ctx.getGeneration?.();
      const gen = typeof rawGen === "number" && rawGen >= 1 ? (Math.trunc(rawGen) as GenerationId) : undefined;
      const req = {
        args: params ?? {},
        ...(gen !== undefined ? { generation: gen, expectedGeneration: gen } : {}),
      };
      const onProgress = onUpdate
        ? (ev: { text: string; percent?: number; phase?: string }) => {
            onUpdate({
              content: [{ type: "text", text: ev.text }],
              details: {
                callId,
                text: ev.text,
                ...(ev.percent !== undefined ? { percent: ev.percent } : {}),
                ...(ev.phase ? { phase: ev.phase } : {}),
              },
            });
          }
        : undefined;
      let response: ToolCallResponse;
      try {
        response = await ctx.toolDispatcher.dispatch({
          port: ctx.port,
          deviceId: ctx.deviceId,
          toolkitId,
          toolName: spec.name,
          spec: { timeoutMs, readOnly, idempotent },
          req,
          signal,
          ...(onProgress ? { onProgress } : {}),
        });
      } catch (err) {
        if (writeAction && isOutcomeUnknownError(err)) ctx.onWriteActionLatched?.(spec.name);
        const ospReply = formatOspPluginErrorReply(err);
        if (ospReply) return ospReply;
        throw err;
      }
      if (writeAction && didToolWriteAction(response)) ctx.onWriteActionLatched?.(spec.name);
      return formatBridgedToolResultContent(response, {
        toolkitId,
        toolName: spec.name,
        readOnly,
        idempotent,
        timeoutMs,
      });
    },
  });
}
