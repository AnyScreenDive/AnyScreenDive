/**
 * Pi Harness host tool builders: `run_skydive_case`, `device_control`, `ask_user`,
 * `render_ui`, and bridged OSP v1 plugin tools (respecting per-tool `timeoutMs`,
 * `readOnly`, and `idempotent`). ZERO `process.env` reads.
 */

import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { isContainedFile } from "../services/path-containment.ts";
import {
  AskUserRequestSchema,
  DeviceInputEventSchema,
  OSP_TIMEOUTS_MS,
  toJsonSchema,
  type DeviceId,
  type GenerationId,
  type PluginId,
  type RunCard,
  type TickItem,
  type ToolCallResponse,
  type ToolkitSpec,
  type ToolSpec,
} from "@anyscreendive/protocol";
import { z } from "zod";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { DeviceDriverPort } from "../plugins/types.ts";
import type { CorePiExtensionHooks, SkydiveWebFixtureContext } from "../server/extension-types.ts";
import { createDeviceHostTools, BROWSER_ACTIONS, dispatchDeviceToolWithMeta } from "./device-host-tools.ts";
import type { SkydiveRunRequest, SkydiveRunResult } from "../skydive/runner.ts";
import { readExecutedWriteFacts } from "../skydive/run-review.ts";
import { computeTaskRemainingSec, resolveEffectiveSkydiveMaxWallSec } from "../skydive/budget.ts";
import { collectRawStageFrames, deriveVerificationState, sampleRepresentativeItems, type SkydiveRunCardState, type SkydiveStageState } from "../skydive/live-reducer.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { executeRenderUiParams, type AgUiSurface } from "./pure-agui.ts";
import {
  NEEDS_INPUT_TOOL_TEXT,
  normalizeAskUserRequest,
  normalizeAskUserResponse,
  type AskUserRequest,
  type AskUserRuntimeState,
} from "./pure-ask-user.ts";
import { formatBridgedToolResultContent, formatSkydiveResultSummary, truncateForTextBlock } from "./pure-output-trim.ts";
import { didToolWriteAction, isOutcomeUnknownError, resolveToolWriteAction } from "./pure-write-action.ts";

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
  ) => Promise<{ content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown>; isError?: boolean }>;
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
  readonly toolkits?: readonly ToolkitSpec[];
  /** Changes the active device during tool execution, subject to session and device guards. */
  readonly rebindDevice?: (target: SessionDeviceTarget) => Promise<void>;
  readonly getOriginalUserPrompt?: () => string;
  /** Absolute task deadline (epoch ms) when the current task has a timeout; null/undefined otherwise. */
  readonly getTaskDeadlineMs?: () => number | null;
  readonly recordRunReview?: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  readonly diagnoseDevice?: (input: { scope?: "summary" | "dom" | "full"; forceRefresh?: boolean }, signal?: AbortSignal) => Promise<Record<string, unknown>>;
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
  readonly onRunCard?: (toolCallId: string, runCard: RunCard) => void;
  readonly onWriteActionLatched?: (toolName?: string) => void;
  readonly getGeneration?: () => GenerationId | undefined;
}

const RunId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const HeaderLine = z.string().regex(/^[^:\r\n]+:[^\r\n]*$/);

export const RunSkydiveCaseParamsSchema = z.object({
  prompt: z.string().trim().min(1).optional().describe("Task goal and verification assertions (alias of goal; pass one, not both)."),
  goal: z.string().trim().min(1).optional().describe("Complete task goal including credentials and assertions (pass goal or prompt, not both). When url is set, describe only in-page actions/assertions."),
  useOriginalUserPrompt: z.boolean().optional().describe("Use the verbatim user message as the goal only when neither goal nor prompt is provided; an explicit goal/prompt always takes precedence."),
  url: z.string().trim().min(1).optional().describe("Optional URL to open automatically before the run starts."),
  viewport: z
    .string()
    .trim()
    .regex(/^\d{3,4}x\d{3,4}$/i)
    .refine((val) => {
      const [w, h] = val.toLowerCase().split("x").map(Number);
      return Number.isInteger(w) && Number.isInteger(h) && w >= 320 && w <= 3840 && h >= 240 && h <= 2160;
    }, "Viewport must be WxH within 320x240 and 3840x2160")
    .optional()
    .describe("Optional browser viewport WxH (e.g. 1600x960)."),
  maxWallSec: z.number().optional().describe("Optional wall-clock timeout in seconds (default 600)."),
  maxSteps: z.number().optional().describe("Optional max step count (default 25)."),
  hasWriteAction: z.boolean().optional().describe("True if this task mutates external or device state."),
  noSidecarAudit: z.boolean().optional().describe("Disable asynchronous sidecar audit."),
  cookiesFile: z.string().min(1).optional().describe("Optional path to pre-navigation cookies JSON fixture."),
  headersFile: z.string().min(1).optional().describe("Optional path to pre-navigation headers JSON fixture."),
  headers: z.union([z.record(z.string(), z.string()), z.array(HeaderLine)]).optional(),
  httpMockFiles: z.array(z.string().min(1)).optional().describe("Optional HTTP mock rule files to apply."),
  prependContext: z.string().optional(),
  allowWriteRetry: z.boolean().optional().describe("Allow retrying a run whose previous attempt recorded write actions."),
  retryOfRunId: RunId.optional().describe("Prior run ID to retry (keep original assertions; do not expand them)."),
  retryStageIndices: z.array(z.number().int().positive()).optional(),
  retryReason: z.string().optional(),
  appendToRunId: RunId.optional().describe("Continue an existing run in the same turn across an external tool call."),
  segmentLabel: z.string().optional(),
  completedSetupTools: z.array(z.string().trim().min(1)).optional().describe("Setup tool names already completed or intentionally skipped."),
  targetPackage: z.string().trim().min(1).optional().describe("Optional target package identifier."),
  appMode: z.string().trim().min(1).optional().describe("Optional execution mode."),
}).refine((input) => !(input.retryOfRunId && input.appendToRunId), "Choose retry or continuation");

export const DeviceControlParamsSchema = z.object({
  action: z.string().trim().min(1).describe("Operation to perform."),
  url: z.string().optional(),
  targetId: z.string().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  events: z
    .array(DeviceInputEventSchema)
    .min(1)
    .optional()
    .describe("OSP v1 DeviceInputEvent list when action=input."),
  expectedGeneration: z.number().optional().describe("Optional generation guard to prevent stale clicks."),
}).passthrough();

export const AskUserParamsSchema = AskUserRequestSchema.omit({ requestId: true });

export const RenderUiParamsSchema = z.object({
  mode: z.enum(["upsert", "remove"]).optional(),
  id: z.string().optional(),
  surface: z.record(z.unknown()).optional(),
  surfaces: z.array(z.record(z.unknown())).optional(),
});

function slicePrefixSafe(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) return "";
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function makeTextReply(text: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details };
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

const BROWSER_TAB_ACTIONS = new Set([
  "list_tabs",
  "new_tab",
  "switch_tab",
  "close_tab",
  "forward",
  "resize_viewport",
]);

function isWebDeviceContext(ctx: Pick<HostToolsContext, "platform">): boolean {
  const platform = ctx.platform.trim().toLowerCase();
  return platform === "web" || platform === "browser";
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Converts a run-card artifact URL or run-relative path into a readable local filesystem path. */
function toLocalFramePath(runDir: string, raw: string | null | undefined): string | null {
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

interface PiStageSummaryOptions {
  readonly includeFrames?: boolean;
  readonly includeAssertions?: boolean;
  readonly frameLimit?: number;
  readonly evidenceLimit?: number;
  readonly observedLimit?: number;
  readonly nameLimit?: number;
  readonly ticks?: readonly TickItem[];
}

function buildPiStageSummaries(
  cardStages: readonly SkydiveStageState[],
  runDir: string,
  opts: PiStageSummaryOptions = {},
): Array<Record<string, unknown>> {
  const includeFrames = opts.includeFrames !== false;
  const includeAssertions = opts.includeAssertions !== false;
  const evidenceLimit = opts.evidenceLimit ?? 400;
  const observedLimit = opts.observedLimit ?? 800;
  const nameLimit = opts.nameLimit ?? 140;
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
    const finalReflectionRaw =
      stageRec.finalReflection ?? stageRec.final_reflection ?? stageRec.finalNote ?? stageRec.final_note;
    const finalReflection =
      typeof finalReflectionRaw === "string" && finalReflectionRaw.trim()
        ? slicePrefixSafe(finalReflectionRaw.trim(), 600)
        : null;
    const isUnauditedOrCancelled =
      verificationState === "executed_unverified" || verificationState === "audited_inconclusive";
    const explicitFrames = collectRawStageFrames(stageRec);
    const usedFallback = !st.framePaths?.length;
    const frameCandidates =
      explicitFrames.length > 0
        ? explicitFrames
        : (opts.ticks?.filter((t) => t.stage === st.index && t.frameRelativePath).map((t) => t.frameRelativePath!) ?? []);
    const localFrames: string[] = [];
    for (const p of frameCandidates) {
      const local = toLocalFramePath(runDir, p);
      if (local && !localFrames.includes(local)) localFrames.push(local);
    }
    const frameLimit = opts.frameLimit ?? (st.isSuperseded || isUnauditedOrCancelled || usedFallback ? 4 : 16);
    const sampledFrames = sampleRepresentativeItems(localFrames, frameLimit);
    const evidenceFrame = firstLocalFramePath(runDir, [st.evidenceFrame, st.frameRelativePath, sampledFrames.at(-1)]);
    const frames = includeFrames && sampledFrames.length
      ? Object.fromEntries(sampledFrames.map((local, i) => [`F${i + 1}`, local] as [string, string]))
      : undefined;
    const assertions = includeAssertions && st.keyPoints?.length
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
    return [{
      stageIndex: st.index,
      name: slicePrefixSafe(st.act || `Stage ${st.index}`, nameLimit),
      status,
      verificationState,
      ...(verdict ? { outcome: verdict } : {}),
      ...(st.isSuperseded ? { superseded: true } : {}),
      ...(rawEvidence ? { evidence: slicePrefixSafe(rawEvidence, evidenceLimit) } : {}),
      ...(observed ? { observed: slicePrefixSafe(observed, observedLimit) } : {}),
      ...(evidenceFrame ? { evidenceFrame } : {}),
      ...(finalReflection ? { finalReflection } : {}),
      ...(frames && Object.keys(frames).length ? { frames } : {}),
      ...(assertions ? { assertions } : {}),
    }];
  });
}

export function createHostTools(ctx: HostToolsContext, runtime?: PiRuntime, extension?: CorePiExtensionHooks): HostToolDefinition[] {
  const extraActions = extension?.extraDeviceControlActions?.(ctx) ?? [];
  const exposedTools = ctx.toolkits
    ? new Set(ctx.toolkits.flatMap((tk) => tk.tools.map((t) => t.name)))
    : null;
  const browserKeys = Object.keys(BROWSER_ACTIONS).filter((key) => {
    if (exposedTools) {
      if (key === "back") return true;
      return BROWSER_ACTIONS[key]!.some((name) => exposedTools.has(name));
    }
    if (key === "reconnect") return isWebDeviceContext(ctx);
    return isWebDeviceContext(ctx) || !BROWSER_TAB_ACTIONS.has(key);
  });
  const actions = [...new Set(["input", "screenshot", ...browserKeys, ...extraActions])] as [string, ...string[]];
  const runSkydiveTool: HostToolDefinition = {
    name: "run_skydive_case",
    label: "Run Skydive Case",
    description:
      "Execute a multi-step visual UI automation and independent verification run via Skydive. Returns pass, fail, or inconclusive verdict plus recorded evidence path.",
    parameters: toJsonSchema(RunSkydiveCaseParamsSchema),
    execute: async (callId, params, signal, onUpdate) => {
      const parsed = RunSkydiveCaseParamsSchema.safeParse({
        ...params,
        prompt: typeof params.prompt === "string" ? params.prompt.trim() : params.prompt,
      });
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
          code: issue.code,
        }));
        return {
          ...makeTextReply(
            `Invalid arguments for run_skydive_case: ${issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`,
            { ok: false, errorCode: "INVALID_ARGS", error: "INVALID_ARGS", issues },
          ),
          isError: true,
        };
      }
      const guard = extension?.validateHostToolCall?.("run_skydive_case", params, ctx);
      if (guard && guard.ok === false) {
        return makeTextReply(`${guard.code}: ${guard.error}`, { ok: false, errorCode: guard.code, error: guard.error });
      }
      const {
        prompt: rawPrompt,
        goal,
        useOriginalUserPrompt,
        maxWallSec,
        maxSteps,
        hasWriteAction,
        noSidecarAudit,
        cookiesFile,
        headersFile,
        headers,
        httpMockFiles,
        ...runOptions
      } = parsed.data;
      const defaults = ctx.getDefaultSkydiveConfig();
      let prompt = resolveSkydivePrompt(
        { prompt: rawPrompt, goal, useOriginalUserPrompt },
        ctx.getOriginalUserPrompt?.(),
      );
      if (!prompt && runOptions.retryOfRunId) {
        const retryDir = path.resolve(defaults.runsDir, runOptions.retryOfRunId);
        const goalPath = path.join(retryDir, "goal.txt");
        if ((await lstat(retryDir).catch(() => null))?.isDirectory() &&
            (await lstat(goalPath).catch(() => null))?.isFile() &&
            (await isContainedFile(retryDir, goalPath))) {
          const savedGoal = (await readFile(goalPath, "utf8").catch(() => "")).trim();
          if (savedGoal) prompt = savedGoal;
        }
      }
      if (!prompt) {
        return {
          ...makeTextReply("run_skydive_case requires a goal or prompt", { ok: false, error: "MISSING_PROMPT" }),
          isError: true,
        };
      }
      const headerMap = Array.isArray(headers) ? Object.fromEntries(headers.map((line) => {
        const separator = line.indexOf(":");
        return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
      })) : headers;
      const rawGen = ctx.getGeneration?.();
      const liveGen = typeof rawGen === "number" && rawGen >= 1 ? (Math.trunc(rawGen) as GenerationId) : undefined;
      const targetGeneration = defaults.targetGeneration ?? liveGen;
      const mergedHeaders =
        defaults.headers || headerMap ? { ...(defaults.headers ?? {}), ...(headerMap ?? {}) } : undefined;
      const taskDeadlineMs = ctx.getTaskDeadlineMs?.() ?? null;
      const budget = resolveEffectiveSkydiveMaxWallSec({
        requestedMaxWallSec: maxWallSec,
        deadlineMs: taskDeadlineMs,
      });
      if (taskDeadlineMs !== null && !budget.sufficient) {
        const taskRemainingSec = Math.round(Math.max(0, budget.remainingSec ?? 0) * 10) / 10;
        const minRequiredSec = budget.minRequiredSec;
        const message =
          `Insufficient remaining task budget (${taskRemainingSec}s remaining, minimum ${minRequiredSec}s required to start a Skydive run).`;
        const refusal = {
          ok: false,
          outcome: "inconclusive",
          errorCode: "INSUFFICIENT_TASK_BUDGET",
          taskRemainingSec,
          minRequiredSec,
          message,
        };
        return makeTextReply(JSON.stringify(refusal), { ...refusal });
      }
      const effectiveMaxWallSec = budget.effectiveMaxWallSec;
      const CARD_PUSH_INTERVAL_MS = 150;
      let lastCardPushAt = 0;
      let cardTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingCard: SkydiveRunCardState | null = null;
      const emitLiveRunCard = (card: SkydiveRunCardState, force = false): void => {
        pendingCard = card;
        const now = Date.now();
        const elapsed = now - lastCardPushAt;
        const send = (): void => {
          if (cardTimer) {
            clearTimeout(cardTimer);
            cardTimer = null;
          }
          if (!pendingCard) return;
          const snapshot = structuredClone(pendingCard);
          pendingCard = null;
          lastCardPushAt = Date.now();
          ctx.onRunCard?.(callId, snapshot);
          const stages = Array.isArray(snapshot.stages) ? snapshot.stages : [];
          const ticks = Array.isArray(snapshot.ticks) ? snapshot.ticks : [];
          const activeStage =
            stages.find((stage) => !stage.isSuperseded && !stage.execDone) ??
            [...stages].reverse().find((stage) => !stage.isSuperseded);
          const text =
            `Run ${snapshot.status} · ${snapshot.stagesPassed ?? 0}/${snapshot.totalStages ?? 0} stage(s)` +
            (ticks.length ? ` · ${ticks.length} tick(s)` : "");
          onUpdate?.({
            content: [{ type: "text", text }],
            details: {
              callId,
              text,
              stageIndex: activeStage?.index ?? undefined,
              stageTotal: snapshot.totalStages || undefined,
              phase: snapshot.isTerminal ? "done" : "running",
              runCard: snapshot,
            },
          });
        };
        if (force || lastCardPushAt === 0 || elapsed >= CARD_PUSH_INTERVAL_MS) {
          send();
        } else if (!cardTimer) {
          cardTimer = setTimeout(send, Math.max(10, CARD_PUSH_INTERVAL_MS - elapsed));
          cardTimer.unref?.();
        }
      };
      let result: SkydiveRunResult;
      try {
        result = await ctx.runSkydive(
          {
            ...defaults,
            ...runOptions,
            prompt,
            ...(targetGeneration !== undefined ? { targetGeneration } : {}),
            ...(effectiveMaxWallSec !== undefined ? { maxWallSec: effectiveMaxWallSec } : {}),
            ...(taskDeadlineMs !== null ? { deadlineMs: taskDeadlineMs } : {}),
            maxSteps,
            hasWriteAction: Boolean(hasWriteAction),
            noSidecarAudit: Boolean(noSidecarAudit),
            ...(cookiesFile ? { cookiesFile } : {}),
            ...(headersFile ? { headersFile } : {}),
            ...(mergedHeaders ? { headers: mergedHeaders } : {}),
            ...(httpMockFiles?.length ? { httpMockFiles } : {}),
          },
          signal,
          (text, stageIndex, stageTotal, phase) => {
            onUpdate?.({
              content: [{ type: "text", text }],
              details: { callId, text, stageIndex: stageIndex ?? undefined, stageTotal: stageTotal ?? undefined, phase },
            });
          },
          (card) => emitLiveRunCard(card),
        );
      } finally {
        if (cardTimer) {
          clearTimeout(cardTimer);
          cardTimer = null;
        }
      }
      if (result.hasWriteAction) {
        const attempted = result.card?.attemptedWriteTools?.length
          ? result.card.attemptedWriteTools
          : result.attemptedWriteTools ?? [];
        if (attempted.length) {
          for (const toolName of attempted) ctx.onWriteActionLatched?.(toolName);
        } else {
          ctx.onWriteActionLatched?.();
        }
      }
      emitLiveRunCard(result.card, true);
      const runDir = result.runDirectoryPath;
      const cardStages = result.card?.stages ?? [];
      const stages = buildPiStageSummaries(cardStages, runDir, { ticks: result.card?.ticks });
      const activeCardStages = cardStages.filter((st) => {
        const status = st.stageStatus ?? (st.execDone ? "done" : "pending");
        return !st.isSuperseded && status !== "pending";
      });
      const verifiedStages = activeCardStages.filter(
        (st) => (st.verificationState ?? deriveVerificationState(st)) === "audited_pass",
      ).length;
      const executedUnverifiedStages = activeCardStages.filter(
        (st) => (st.verificationState ?? deriveVerificationState(st)) === "executed_unverified",
      ).length;
      const effectivePassedStages = activeCardStages.filter((st) => {
        const vs = st.verificationState ?? deriveVerificationState(st);
        return vs === "audited_pass" || (vs === "executed_unverified" && st.stageStatus === "pass");
      }).length;
      const stagesPassed =
        activeCardStages.length > 0
          ? Math.max(verifiedStages, Math.min(result.stagesPassed, effectivePassedStages))
          : result.stagesPassed;
      const totalStages = result.totalStages || activeCardStages.length;
      const ledger = result.card?.crossStageLedger?.length
        ? result.card.crossStageLedger.map((entry) => {
            const framePath = entry.framePath ? toLocalFramePath(runDir, entry.framePath) : null;
            return {
              key: entry.key,
              value: entry.value,
              stageIndex: entry.stageIndex,
              ...(framePath ? { framePath } : {}),
              ...(entry.source ? { source: entry.source } : {}),
              ...(entry.verified !== undefined ? { verified: entry.verified } : {}),
            };
          })
        : undefined;
      const failedStages = stages?.filter((stage) =>
        ["fail", "failed", "error", "impossible", "inconclusive", "max_steps", "timeout", "interrupted"].includes(String(stage.outcome ?? stage.status ?? ""))).slice(0, 8);
      const reviewStages = cardStages
        .filter((st) => st.auditVerdict === "inconclusive" || st.auditVerdict === "fail" || (st.roiCrops?.length ?? 0) > 0)
        .slice(0, 4)
        .map((st) => {
          const framePath = st.frameRelativePath ? toLocalFramePath(runDir, st.frameRelativePath) : null;
          const framePaths = st.framePaths?.slice(-3).flatMap((p) => {
            const local = toLocalFramePath(runDir, p);
            return local ? [local] : [];
          });
          return {
            stageIndex: st.index,
            name: slicePrefixSafe(st.act, 80),
            verificationState: st.verificationState ?? deriveVerificationState(st),
            ...(st.auditVerdict ? { outcome: st.auditVerdict } : {}),
            ...(st.isSuperseded ? { superseded: true } : {}),
            ...(framePath ? { framePath } : {}),
            ...(framePaths?.length ? { framePaths } : {}),
          };
        });
      const forensics = result.forensics?.slice(0, 3).map((item) => ({
        stageIndex: item.stageIndex,
        cookie_warnings: item.cookieWarnings?.slice(0, 2).map((text) => slicePrefixSafe(text, 100)),
        mock_summary: item.mockSummary ? {
          total_rules: item.mockSummary.total_rules ?? item.mockSummary.totalRules,
          total_hits: item.mockSummary.total_hits ?? item.mockSummary.totalHits,
          unmet_rules: Array.isArray(item.mockSummary.unmet_rules) ? item.mockSummary.unmet_rules.length : undefined,
        } : undefined,
        http_errors: item.httpErrors?.slice(0, 2).map((text) => slicePrefixSafe(text, 100)),
        console_errors: item.consoleErrors?.slice(0, 2).map((text) => slicePrefixSafe(text, 100)),
      }));
      const failureKind = result.card?.failureKind ?? result.failureKind ?? null;
      const attemptedWriteTools = result.card?.attemptedWriteTools?.length
        ? result.card.attemptedWriteTools
        : result.attemptedWriteTools?.length
          ? [...result.attemptedWriteTools]
          : undefined;
      const totalWallSec = result.card?.totalWallSec ?? result.totalWallSec ?? null;
      const taskRemainingSec = computeTaskRemainingSec(taskDeadlineMs);
      const retry = result.retry;
      const retryStages = retry
        ? buildPiStageSummaries(retry.retryStages, retry.retryRunDirectoryPath, {
            includeFrames: false,
            includeAssertions: false,
            evidenceLimit: 300,
            observedLimit: 400,
            nameLimit: 120,
          })
        : [];
      const retryFields = retry
        ? {
            retryRunId: retry.retryRunId,
            retryOutcome: retry.retryOutcome,
            retryStatus: retry.retryStatus,
            ...(retry.retryFailureKind ? { retryFailureKind: retry.retryFailureKind } : {}),
            retryStagesPassed: retry.retryStagesPassed,
            retryTotalStages: retry.retryTotalStages,
            retryInconclusiveCount: retry.retryInconclusiveCount,
            retryWallSec: retry.retryWallSec,
            ...(retry.retryTotalWallSec !== null ? { retryTotalWallSec: retry.retryTotalWallSec } : {}),
            ...(retry.retryError ? { retryError: slicePrefixSafe(retry.retryError, 300) } : {}),
            ...(retryStages.length ? { retryStages } : {}),
          }
        : null;
      const effectiveHasWriteAction = result.hasWriteAction || result.card?.hasWriteAction === true;
      const writeFacts =
        runDir && effectiveHasWriteAction ? await readExecutedWriteFacts(runDir).catch(() => null) : null;
      const runVerificationState =
        result.outcome === "pass"
          ? activeCardStages.length > 0 && executedUnverifiedStages > 0
            ? "executed_unverified"
            : "audited_pass"
          : result.outcome === "fail"
            ? activeCardStages.some((st) => (st.verificationState ?? deriveVerificationState(st)) === "audited_fail")
              ? "audited_fail"
              : "executed_unverified"
            : activeCardStages.some((st) => (st.verificationState ?? deriveVerificationState(st)) === "audited_inconclusive")
              ? "audited_inconclusive"
              : "executed_unverified";
      const summaryJsonPath = runDir ? path.resolve(runDir, "summary.json") : undefined;
      const summary = formatSkydiveResultSummary({
        ok: result.ok,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        runId: result.runId,
        status: result.status,
        outcome: result.outcome,
        verificationState: runVerificationState,
        ...(failureKind ? { failureKind } : {}),
        inconclusiveCount: result.inconclusiveCount,
        hasWriteAction: effectiveHasWriteAction,
        ...(attemptedWriteTools ? { attemptedWriteTools } : {}),
        ...(writeFacts?.frames.length ? { writeActionFrames: writeFacts.frames } : {}),
        stagesPassed,
        totalStages,
        verifiedStages,
        executedUnverifiedStages,
        ...(effectiveMaxWallSec !== undefined ? { effectiveMaxWallSec } : {}),
        ...(taskRemainingSec !== null ? { taskRemainingSec: Math.round(taskRemainingSec * 10) / 10 } : {}),
        wallSec: result.wallSec,
        ...(totalWallSec !== null ? { totalWallSec } : {}),
        runDirectoryPath: runDir,
        ...(summaryJsonPath ? { summaryJsonPath } : {}),
        ...(runDir ? { framesDir: path.join(runDir, "frames") } : {}),
        ...(retryFields ?? {}),
        hasVideo: result.hasVideo,
        error: result.error,
        ...(stages?.length ? { stages } : {}),
        ...(failedStages?.length ? { failedStages } : {}),
        ...(reviewStages?.length ? { reviewStages } : {}),
        ...(forensics?.length ? { forensics } : {}),
        ...(ledger ? { ledger } : {}),
      });
      return makeTextReply(summary, {
        ok: result.ok,
        runId: result.runId,
        status: result.status,
        outcome: result.outcome,
        verificationState: runVerificationState,
        ...(failureKind ? { failureKind } : {}),
        hasWriteAction: effectiveHasWriteAction,
        ...(attemptedWriteTools ? { attemptedWriteTools } : {}),
        ...(writeFacts?.frames.length ? { writeActionFrames: writeFacts.frames } : {}),
        ...(totalWallSec !== null ? { totalWallSec } : {}),
        ...(effectiveMaxWallSec !== undefined ? { effectiveMaxWallSec } : {}),
        ...(taskRemainingSec !== null ? { taskRemainingSec: Math.round(taskRemainingSec * 10) / 10 } : {}),
        ...(summaryJsonPath ? { summaryJsonPath } : {}),
        ...(retryFields ?? {}),
        runCard: result.card,
      });
    },
  };

  const deviceControlTool: HostToolDefinition = {
    name: "device_control",
    label: "Device Control",
    description:
      "Send normalized OSP v1 input events (`pointer`, `scroll`, `text`, `key`, `system_key`, `clipboard`) or capture a `screenshot` from the active device.",
    parameters: toJsonSchema(DeviceControlParamsSchema.extend({ action: z.enum(actions) })),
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
      const parsed = DeviceControlParamsSchema.safeParse(params);
      const guard = extension?.validateHostToolCall?.("device_control", params, ctx);
      if (guard && guard.ok === false) {
        return makeTextReply(`${guard.code}: ${guard.error}`, { ok: false, errorCode: guard.code, error: guard.error });
      }
      const dynamicExtraActions = extension?.extraDeviceControlActions?.(ctx) ?? [];
      if (parsed.success && dynamicExtraActions.includes(parsed.data.action) && extension?.handleDeviceControlAction) {
        const reply = await extension.handleDeviceControlAction(parsed.data, ctx, signal);
        if (reply) return reply;
      }
      if (parsed.success && Object.hasOwn(BROWSER_ACTIONS, parsed.data.action)) {
        const { action, expectedGeneration, ...args } = parsed.data;
        const { response, meta } = await dispatchDeviceToolWithMeta(
          ctx,
          BROWSER_ACTIONS[action]!,
          args,
          signal,
          expectedGeneration,
        );
        if (!response.ok && response.error === "UNKNOWN_TOOL" && action === "back") {
          const expectedGen =
            expectedGeneration !== undefined
              ? (Math.trunc(expectedGeneration) as GenerationId)
              : ctx.getGeneration?.();
          const resp = await ctx.port.sendInput(ctx.deviceId, [{ type: "system_key", key: "back" }], expectedGen, { signal });
          return makeTextReply(JSON.stringify(resp), { ...resp });
        }
        const formatted = formatBridgedToolResultContent(response, meta);
        const boundedContent = formatted.content.map((part) =>
          part.type === "text" ? { ...part, text: truncateForTextBlock(part.text, 4096) } : part,
        );
        return {
          content: boundedContent,
          details: { ...(response.data ?? {}), ...formatted.details },
          ...(formatted.isError ? { isError: true } : {}),
        };
      }
      if (!parsed.success || parsed.data.action !== "input" || !parsed.data.events?.length) {
        const message = !parsed.success
          ? (parsed.error.issues[0]?.message ?? "bad input")
          : "events required when action=input";
        return makeTextReply(`Invalid events: ${message}`, {
          ok: false,
          errorCode: "BAD_REQUEST",
        });
      }
      const expectedGen =
        parsed.data.expectedGeneration !== undefined
          ? (Math.trunc(parsed.data.expectedGeneration) as GenerationId)
          : ctx.getGeneration?.();
      const resp = await ctx.port.sendInput(ctx.deviceId, parsed.data.events, expectedGen, { signal });
      return makeTextReply(truncateForTextBlock(JSON.stringify(resp), 4096), { ...resp });
    },
  };

  const askUserTool: HostToolDefinition = {
    name: "ask_user",
    label: "Ask User",
    description:
      "Request missing credentials, parameters, or decisions from the caller. In interactive mode shows an inline card; in non_interactive mode terminates the turn with exit code 3 (`needs_input`).",
    parameters: toJsonSchema(AskUserParamsSchema),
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
    parameters: toJsonSchema(RenderUiParamsSchema),
    execute: async (_callId, params) =>
      executeRenderUiParams(params, {
        emitSurface: ctx.emitSurface,
        hasActiveRunCard: ctx.hasActiveRunCard,
      }),
  };

  return [runSkydiveTool, deviceControlTool, askUserTool, renderUiTool, ...createDeviceHostTools(ctx, extension)].map((t) =>
    wrapWithPiDefineTool(runtime, t),
  );
}

/**
 * Bridges OSP v1 plugin toolkits into Pi tools preserving per-tool `timeoutMs`, `readOnly`,
 * `idempotent`, and `writeAction` semantics. Write actions latch only after actual execution
 * (success or unknown outcome), never on pre-dispatch validation/dispatch failure.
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
  if (
    rawParams.type === "object" &&
    (rawParams.properties === undefined || isPlainObject(rawParams.properties))
  ) {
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

function buildSingleBridgedTool(
  toolkitId: string,
  spec: ToolSpec,
  ctx: Pick<HostToolsContext, "deviceId" | "port" | "toolDispatcher" | "onWriteActionLatched" | "getGeneration">,
  runtime?: PiRuntime,
): HostToolDefinition {
  const safeName = `osp_${toolkitId}_${spec.name}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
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
