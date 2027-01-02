/**
 * Pi Harness host tool builders: `run_skydive_case`, `device_control`, `ask_user`,
 * `render_ui`, and bridged OSP v1 plugin tools (respecting per-tool `timeoutMs`,
 * `readOnly`, and `idempotent`). ZERO `process.env` reads.
 */

import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import {
  AskUserRequestSchema,
  DeviceInputEventSchema,
  resolveAppDescriptor,
  toJsonSchema,
  type AppPlatform,
  type GenerationId,
  type HostToolsMode,
} from "@anyscreendive/protocol";
import { z } from "zod";
import type { CorePiExtensionHooks } from "../server/extension-types.ts";
import { isContainedFile } from "../services/path-containment.ts";
import { computeTaskRemainingSec, resolveEffectiveSkydiveMaxWallSec } from "../skydive/budget.ts";
import { deriveVerificationState, type SkydiveRunCardState } from "../skydive/live-reducer.ts";
import { readExecutedWriteFacts } from "../skydive/run-review.ts";
import type { SkydiveRunResult } from "../skydive/runner.ts";
import { BROWSER_ACTIONS, createDeviceHostTools, dispatchDeviceToolWithMeta } from "./device-host-tools.ts";
import {
  buildPiStageSummaries,
  createBridgedOspPluginTools,
  formatOspPluginErrorReply,
  makeTextReply,
  normalizeToolParametersSchema,
  resolveSkydivePrompt,
  slicePrefixSafe,
  toLocalFramePath,
  wrapWithPiDefineTool,
  type HostToolDefinition,
  type HostToolsContext,
  type SessionDeviceTarget,
} from "./host-tools-bridge.ts";
import type { PiRuntime } from "./pi-chunk.ts";
import { executeRenderUiParams } from "./pure-agui.ts";
import { NEEDS_INPUT_TOOL_TEXT, normalizeAskUserRequest, normalizeAskUserResponse } from "./pure-ask-user.ts";
import { formatBridgedToolResultContent, formatSkydiveResultSummary, truncateForTextBlock } from "./pure-output-trim.ts";
import {
  buildRetrySummaryFields,
  deriveRunVerificationState,
  projectSkydiveRetrySummaryPayload,
  summarizePiStageCounts,
} from "./pure-skydive-summary.ts";

export {
  createBridgedOspPluginTools,
  normalizeToolParametersSchema,
  resolveSkydivePrompt,
  wrapWithPiDefineTool,
  type HostToolDefinition,
  type HostToolsContext,
  type SessionDeviceTarget,
};

const RunId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const OptionalRunId = z.preprocess(
  (v) => (typeof v === "string" ? (v.trim() || undefined) : v),
  RunId.optional(),
);
const HeaderLine = z.string().regex(/^[^:\r\n]+:[^\r\n]*$/);

export const RunSkydiveCaseParamsSchema = z
  .object({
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
    retryOfRunId: OptionalRunId.describe("Prior run ID to retry (keep original assertions; do not expand them)."),
    retryStageIndices: z.array(z.number().int().positive()).optional(),
    retryReason: z.string().optional(),
    appendToRunId: OptionalRunId.describe("Continue an existing run in the same turn across an external tool call."),
    segmentLabel: z.string().optional(),
    completedSetupTools: z.array(z.string().trim().min(1)).optional().describe("Setup tool names already completed or intentionally skipped."),
    targetPackage: z.string().trim().optional().describe("Optional target package identifier (empty string for whole-device sessions)."),
    targetApp: z.string().trim().optional().describe("Optional target app ID, alias, or package resolved via appCatalog."),
    involvedApps: z.array(z.string().trim().min(1)).optional().describe("Optional app IDs, aliases, or packages involved in a multi-app workflow."),
    preOpenApp: z.boolean().optional().describe("Whether to pre-open targetPackage before starting the run."),
    appMode: z.string().trim().min(1).optional().describe("Optional execution mode."),
  })
  .refine((input) => !(input.retryOfRunId && input.appendToRunId), "Choose retry or continuation");

export const DeviceControlParamsSchema = z
  .object({
    action: z.string().trim().min(1).describe("Operation to perform."),
    url: z.string().optional(),
    targetId: z.string().optional(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    events: z.array(DeviceInputEventSchema).min(1).optional().describe("OSP v1 DeviceInputEvent list when action=input."),
    expectedGeneration: z.number().optional().describe("Optional generation guard to prevent stale clicks."),
  })
  .passthrough();

export const AskUserParamsSchema = AskUserRequestSchema.omit({ requestId: true });

export const RenderUiParamsSchema = z.object({
  mode: z.enum(["upsert", "remove"]).optional(),
  id: z.string().optional(),
  surface: z.record(z.unknown()).optional(),
  surfaces: z.array(z.record(z.unknown())).optional(),
});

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

function toAppPlatform(raw: string): AppPlatform {
  const p = raw.trim().toLowerCase();
  if (p === "web" || p === "browser") return "web";
  if (p === "ios") return "ios";
  if (p === "harmony" || p === "harmonyos") return "harmony";
  if (p === "desktop" || p === "linux" || p === "darwin" || p === "macos" || p === "win32" || p === "windows" || p === "vnc") {
    return "desktop";
  }
  return "android";
}

function resolveAppArgs(
  args: Record<string, unknown>,
  ctx: Pick<HostToolsContext, "appCatalog" | "platform">,
): Record<string, unknown> {
  const rawQuery =
    typeof args.packageName === "string" && args.packageName.trim()
      ? args.packageName
      : typeof args.package === "string" && args.package.trim()
        ? args.package
        : typeof args.appId === "string" && args.appId.trim()
          ? args.appId
          : typeof args.app === "string" && args.app.trim()
            ? args.app
            : null;
  if (!rawQuery) return args;
  const { app: _app, appId: _appId, package: _pkg, ...rest } = args;
  const resolved = resolveAppDescriptor(ctx.appCatalog, rawQuery, toAppPlatform(ctx.platform));
  return { ...rest, packageName: resolved.packageName };
}

function formatBoundedToolText(text: string, details: Record<string, unknown>): string {
  const truncated = truncateForTextBlock(text, 4096);
  if (details.ok === false && (details.errorCode !== undefined || details.outcomeUnknown !== undefined)) {
    const tag = `[errorCode=${String(details.errorCode ?? "ERROR")} outcomeUnknown=${Boolean(details.outcomeUnknown)}]`;
    if (!truncated.includes("[errorCode=")) {
      return truncateForTextBlock(`${tag} ${truncated}`, 4096);
    }
  }
  return truncated;
}

export function createHostTools(
  ctx: HostToolsContext,
  runtime?: PiRuntime,
  extension?: CorePiExtensionHooks,
): HostToolDefinition[] {
  const extraActions = extension?.extraDeviceControlActions?.(ctx) ?? [];
  const exposedTools = ctx.toolkits ? new Set(ctx.toolkits.flatMap((tk) => tk.tools.map((t) => t.name))) : null;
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
        return makeTextReply(
          `Invalid arguments for run_skydive_case: ${issues.map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ")}`,
          { ok: false, errorCode: "INVALID_ARGS", error: "INVALID_ARGS", issues },
        );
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
      const hostToolsMode: HostToolsMode = ctx.hostToolsMode ?? "full";
      if (hostToolsMode !== "full") {
        const blockedArgs = [
          ...(cookiesFile ? ["cookiesFile"] : []),
          ...(headersFile ? ["headersFile"] : []),
          ...(httpMockFiles && httpMockFiles.length > 0 ? ["httpMockFiles"] : []),
        ];
        if (blockedArgs.length > 0) {
          const message = `Sandbox denied: run_skydive_case argument(s) ${blockedArgs.join(", ")} are disabled under hostToolsMode=${hostToolsMode}.`;
          return makeTextReply(message, {
            ok: false,
            errorCode: "SANDBOX_DENIED",
            error: message,
            hostToolsMode,
            blockedArgs,
          });
        }
      }
      const defaults = ctx.getDefaultSkydiveConfig();
      let prompt = resolveSkydivePrompt(
        { prompt: rawPrompt, goal, useOriginalUserPrompt },
        ctx.getOriginalUserPrompt?.(),
      );
      if (!prompt && runOptions.retryOfRunId) {
        const retryDir = path.resolve(defaults.runsDir, runOptions.retryOfRunId);
        const goalPath = path.join(retryDir, "goal.txt");
        if (
          (await lstat(retryDir).catch(() => null))?.isDirectory() &&
          (await lstat(goalPath).catch(() => null))?.isFile() &&
          (await isContainedFile(retryDir, goalPath))
        ) {
          const savedGoal = (await readFile(goalPath, "utf8").catch(() => "")).trim();
          if (savedGoal) prompt = savedGoal;
        }
      }
      if (!prompt) {
        return makeTextReply("run_skydive_case requires a goal or prompt", { ok: false, error: "MISSING_PROMPT" });
      }
      const headerMap = Array.isArray(headers)
        ? Object.fromEntries(
            headers.map((line) => {
              const sep = line.indexOf(":");
              return [line.slice(0, sep).trim(), line.slice(sep + 1).trim()];
            }),
          )
        : headers;
      const rawGen = ctx.getGeneration?.();
      const liveGen = typeof rawGen === "number" && rawGen >= 1 ? (Math.trunc(rawGen) as GenerationId) : undefined;
      const targetGeneration = defaults.targetGeneration ?? liveGen;
      const mergedHeaders =
        defaults.headers || headerMap ? { ...(defaults.headers ?? {}), ...(headerMap ?? {}) } : undefined;
      const taskDeadlineMs = ctx.getTaskDeadlineMs?.() ?? null;
      const taskTimeoutSec = ctx.getTaskTimeoutSec?.() ?? null;
      const budget = resolveEffectiveSkydiveMaxWallSec({
        requestedMaxWallSec: maxWallSec,
        deadlineMs: taskDeadlineMs,
        piOrchestrated: true,
        taskTimeoutSec,
      });
      if (taskDeadlineMs !== null && !budget.sufficient) {
        ctx.onSkydiveBudgetRefused?.();
        const taskRemainingSec = Math.round(Math.max(0, budget.remainingSec ?? 0) * 10) / 10;
        const minRequiredSec = budget.minRequiredSec;
        const message = `Insufficient remaining task budget (${taskRemainingSec}s remaining, minimum ${minRequiredSec}s required to start a Skydive run).`;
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
        if (force || lastCardPushAt === 0 || elapsed >= CARD_PUSH_INTERVAL_MS) send();
        else if (!cardTimer) {
          cardTimer = setTimeout(send, Math.max(10, CARD_PUSH_INTERVAL_MS - elapsed));
          cardTimer.unref?.();
        }
      };
      const appPlatform = toAppPlatform(ctx.platform);
      const {
        targetPackage: rawTargetPackage,
        targetApp: rawTargetApp,
        involvedApps: rawInvolvedApps,
        preOpenApp,
        ...restRunOptions
      } = runOptions;
      const resolvedTargetPackage =
        rawTargetPackage !== undefined
          ? rawTargetPackage === ""
            ? ""
            : resolveAppDescriptor(ctx.appCatalog, rawTargetPackage, appPlatform).packageName
          : rawTargetApp?.trim()
            ? resolveAppDescriptor(ctx.appCatalog, rawTargetApp, appPlatform).packageName
            : undefined;
      const resolvedInvolvedApps = rawInvolvedApps?.length
        ? [
            ...new Set(
              rawInvolvedApps
                .map((item) => resolveAppDescriptor(ctx.appCatalog, item, appPlatform).packageName)
                .filter(Boolean),
            ),
          ]
        : undefined;
      const resolvedRunOptions = {
        ...restRunOptions,
        ...(resolvedTargetPackage !== undefined ? { targetPackage: resolvedTargetPackage } : {}),
        ...(rawTargetApp !== undefined ? { targetApp: rawTargetApp } : {}),
        ...(resolvedInvolvedApps?.length ? { involvedApps: resolvedInvolvedApps } : {}),
        ...(preOpenApp !== undefined ? { preOpenApp } : {}),
      };
      let result: SkydiveRunResult;
      try {
        result = await ctx.runSkydive(
          {
            ...defaults,
            ...resolvedRunOptions,
            prompt,
            ...(targetGeneration !== undefined ? { targetGeneration } : {}),
            ...(effectiveMaxWallSec !== undefined ? { maxWallSec: effectiveMaxWallSec } : {}),
            ...(taskDeadlineMs !== null ? { deadlineMs: taskDeadlineMs } : {}),
            piOrchestrated: true,
            ...(taskTimeoutSec !== null ? { taskTimeoutSec } : {}),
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
        ctx.onSkydiveCompleted?.({
          remainingSec: computeTaskRemainingSec(ctx.getTaskDeadlineMs?.() ?? taskDeadlineMs),
          taskTimeoutSec: ctx.getTaskTimeoutSec?.() ?? taskTimeoutSec,
        });
      }
      if (result.hasWriteAction) {
        const attempted = result.card?.attemptedWriteTools?.length
          ? result.card.attemptedWriteTools
          : (result.attemptedWriteTools ?? []);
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
      const { verifiedStages, executedUnverifiedStages, stagesPassed, totalStages } = summarizePiStageCounts(
        stages,
        result.stagesPassed,
        result.totalStages,
      );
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
      const failedStages = stages
        .filter((stage) =>
          ["fail", "failed", "error", "impossible", "inconclusive", "max_steps", "timeout", "interrupted"].includes(
            String(stage.outcome ?? stage.status ?? ""),
          ),
        )
        .slice(0, 8);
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
        mock_summary: item.mockSummary
          ? {
              total_rules: item.mockSummary.total_rules ?? item.mockSummary.totalRules,
              total_hits: item.mockSummary.total_hits ?? item.mockSummary.totalHits,
              unmet_rules: Array.isArray(item.mockSummary.unmet_rules) ? item.mockSummary.unmet_rules.length : undefined,
            }
          : undefined,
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
            includeFrames: true,
            includeAssertions: totalStages === 0,
            frameLimit: 4,
            evidenceLimit: 300,
            observedLimit: 400,
            nameLimit: 120,
          })
        : [];
      const retryDir = retry?.retryRunDirectoryPath?.trim() || "";
      const retryFields = retry
        ? buildRetrySummaryFields(
            retry,
            retryStages,
            retryDir
              ? { summaryJsonPath: path.resolve(retryDir, "summary.json"), framesDir: path.join(retryDir, "frames") }
              : {},
          )
        : null;
      const effectiveHasWriteAction = result.hasWriteAction || result.card?.hasWriteAction === true;
      const writeFacts = runDir && effectiveHasWriteAction ? await readExecutedWriteFacts(runDir).catch(() => null) : null;
      const runVerificationState = deriveRunVerificationState(result.outcome, stages, executedUnverifiedStages);
      const summaryJsonPath = runDir ? path.resolve(runDir, "summary.json") : undefined;
      const summaryPayload = projectSkydiveRetrySummaryPayload({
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
        ...(stages.length ? { stages } : {}),
        ...(failedStages.length ? { failedStages } : {}),
        ...(reviewStages.length ? { reviewStages } : {}),
        ...(forensics?.length ? { forensics } : {}),
        ...(ledger ? { ledger } : {}),
      });
      const summary = formatSkydiveResultSummary(summaryPayload);
      return makeTextReply(summary, {
        ok: Boolean(summaryPayload.ok),
        runId: result.runId,
        ...(typeof summaryPayload.parentRunId === "string" ? { parentRunId: summaryPayload.parentRunId } : {}),
        status: summaryPayload.status,
        outcome: summaryPayload.outcome,
        verificationState: summaryPayload.verificationState,
        ...(typeof summaryPayload.failureKind === "string" ? { failureKind: summaryPayload.failureKind } : {}),
        hasWriteAction: effectiveHasWriteAction,
        ...(attemptedWriteTools ? { attemptedWriteTools } : {}),
        ...(writeFacts?.frames.length ? { writeActionFrames: writeFacts.frames } : {}),
        ...(typeof summaryPayload.totalWallSec === "number" ? { totalWallSec: summaryPayload.totalWallSec } : {}),
        ...(effectiveMaxWallSec !== undefined ? { effectiveMaxWallSec } : {}),
        ...(taskRemainingSec !== null ? { taskRemainingSec: Math.round(taskRemainingSec * 10) / 10 } : {}),
        ...(typeof summaryPayload.summaryJsonPath === "string" ? { summaryJsonPath: summaryPayload.summaryJsonPath } : {}),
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
        let shot: Awaited<ReturnType<HostToolsContext["port"]["screenshot"]>>;
        try {
          shot = await ctx.port.screenshot(ctx.deviceId, { signal });
        } catch (err) {
          const ospReply = formatOspPluginErrorReply(err);
          if (ospReply) return ospReply;
          throw err;
        }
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
        const { action, expectedGeneration, ...rawArgs } = parsed.data;
        const args = action === "open_app" || action === "stop_app" ? resolveAppArgs(rawArgs, ctx) : rawArgs;
        let dispatched: Awaited<ReturnType<typeof dispatchDeviceToolWithMeta>>;
        try {
          dispatched = await dispatchDeviceToolWithMeta(ctx, BROWSER_ACTIONS[action]!, args, signal, expectedGeneration);
        } catch (err) {
          const ospReply = formatOspPluginErrorReply(err);
          if (ospReply) return ospReply;
          throw err;
        }
        const { response, meta } = dispatched;
        if (!response.ok && response.error === "UNKNOWN_TOOL" && action === "back") {
          const expectedGen =
            expectedGeneration !== undefined ? (Math.trunc(expectedGeneration) as GenerationId) : ctx.getGeneration?.();
          try {
            const resp = await ctx.port.sendInput(ctx.deviceId, [{ type: "system_key", key: "back" }], expectedGen, { signal });
            return makeTextReply(formatBoundedToolText(JSON.stringify(resp), { ...resp }), { ...resp });
          } catch (err) {
            const ospReply = formatOspPluginErrorReply(err);
            if (ospReply) return ospReply;
            throw err;
          }
        }
        const formatted = formatBridgedToolResultContent(response, meta);
        const mergedDetails = { ...(response.data ?? {}), ...formatted.details };
        const boundedContent = formatted.content.map((part) =>
          part.type === "text" ? { ...part, text: formatBoundedToolText(part.text, mergedDetails) } : part,
        );
        return {
          content: boundedContent,
          details: mergedDetails,
          ...(formatted.isError || mergedDetails.ok === false ? { isError: true } : {}),
        };
      }
      if (!parsed.success || parsed.data.action !== "input" || !parsed.data.events?.length) {
        const message = !parsed.success ? (parsed.error.issues[0]?.message ?? "bad input") : "events required when action=input";
        return makeTextReply(`Invalid events: ${message}`, { ok: false, errorCode: "BAD_REQUEST" });
      }
      const expectedGen =
        parsed.data.expectedGeneration !== undefined
          ? (Math.trunc(parsed.data.expectedGeneration) as GenerationId)
          : ctx.getGeneration?.();
      try {
        const resp = await ctx.port.sendInput(ctx.deviceId, parsed.data.events, expectedGen, { signal });
        return makeTextReply(formatBoundedToolText(JSON.stringify(resp), { ...resp }), { ...resp });
      } catch (err) {
        const ospReply = formatOspPluginErrorReply(err);
        if (ospReply) return ospReply;
        throw err;
      }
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
      const effects = ctx.askUserState.dispatch({ type: "request", request: normalized.request, sessionId: ctx.sessionId });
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
    description:
      "Render declarative AG-UI surfaces (`metric_grid`, `key_value_table`, `screenshot_gallery`, `callout`, `action_chips`).",
    parameters: toJsonSchema(RenderUiParamsSchema),
    execute: async (_callId, params) =>
      executeRenderUiParams(params, { emitSurface: ctx.emitSurface, hasActiveRunCard: ctx.hasActiveRunCard }),
  };

  return [runSkydiveTool, deviceControlTool, askUserTool, renderUiTool, ...createDeviceHostTools(ctx, extension)].map((t) =>
    wrapWithPiDefineTool(runtime, t),
  );
}
