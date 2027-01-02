/** Pure live progress and three-state verdict (`pass` / `fail` / `inconclusive`) reducer for Skydive runs. */

import type { RunOutcome, SetupStep, SkydiveRunStatus } from "@anyscreendive/protocol";
import {
  applyAuditPayload,
  applySkydiveSummarySnapshot,
  asRec,
  asStr,
  createEmptyStage,
  ensureStage,
  extractVisualCueFromTickEvent,
  finiteInt,
  finiteNum,
  parseExecObservation,
  parseFinalReflection,
  parseLedger,
  parseRoiCrops,
  parseTokenUsage,
  recountStages,
  settledFramePathFromCheckpoints,
  STATUS_LABELS,
  type SkydiveProgressUpdate,
  type SkydiveReduceContext,
  type SkydiveRunCardState,
  type SkydiveStageState,
  type SkydiveVisualCue,
} from "./live-reducer-parsers.ts";
import {
  collectRawStageFrames,
  deriveFailureKind,
  deriveVerificationState,
  isInconclusiveToken,
  isStageAuditedPass,
  isStageSuperseded,
  mergeCrossStageLedgerEntries,
  mergeStringLists,
  normalizeStageStatus,
  normalizeVerdict,
  parseFailureKind,
  parseStringList,
  parseVerificationState,
  sampleRepresentativeItems,
  type RunFailureKind,
  type StageVerificationState,
} from "./run-card-fields.ts";

export {
  applySkydiveSummarySnapshot,
  collectRawStageFrames,
  createEmptyStage,
  deriveFailureKind,
  deriveVerificationState,
  extractVisualCueFromTickEvent,
  isInconclusiveToken,
  isStageAuditedPass,
  isStageSuperseded,
  mergeCrossStageLedgerEntries,
  mergeStringLists,
  normalizeStageStatus,
  normalizeVerdict,
  parseFailureKind,
  parseStringList,
  parseVerificationState,
  sampleRepresentativeItems,
  type RunFailureKind,
  type SkydiveProgressUpdate,
  type SkydiveReduceContext,
  type SkydiveRunCardState,
  type SkydiveStageState,
  type SkydiveVisualCue,
  type StageVerificationState,
};

export function isRunStatusTerminal(status: SkydiveRunStatus): boolean {
  return status !== "compiling" && status !== "running";
}

export function runStatusLabel(status: SkydiveRunStatus): string {
  return STATUS_LABELS[status];
}

export function runStatusOutcome(status: SkydiveRunStatus): RunOutcome | null {
  if (!isRunStatusTerminal(status)) return null;
  if (status === "passed") return "pass";
  if (status === "inconclusive") return "inconclusive";
  return "fail";
}

export function isStageInconclusive(
  stage: Pick<SkydiveStageState, "auditVerdict" | "stageStatus" | "keyPoints">,
): boolean {
  if (isInconclusiveToken(stage.auditVerdict) || isInconclusiveToken(stage.stageStatus)) return true;
  return Boolean(stage.keyPoints?.some((kp) => kp.inconclusive || isInconclusiveToken(kp.verdict)));
}

export function countInconclusiveStages(
  card: Pick<SkydiveRunCardState, "stages" | "reportedInconclusiveCount">,
): number {
  const stageCount = card.stages.filter((s) => !isStageSuperseded(s) && isStageInconclusive(s)).length;
  return Math.max(stageCount, card.reportedInconclusiveCount ?? 0);
}

/**
 * Resolves the strict three-state run status (`passed` | `failed` | `inconclusive`).
 * Any inconclusive signal always yields `inconclusive` (never silently upgraded to `passed`).
 */
export function resolveRunStatus(input: {
  ok?: boolean | null;
  rawOutcome?: unknown;
  reportedInconclusiveCount?: number | null;
  stages?: readonly SkydiveStageState[];
  fatalError?: string | null;
}): SkydiveRunStatus {
  const stages = (input.stages ?? []).filter((s) => !isStageSuperseded(s));
  const rawOutcome = normalizeVerdict(input.rawOutcome);
  const hasInconclusive =
    rawOutcome === "inconclusive" ||
    (input.reportedInconclusiveCount ?? 0) > 0 ||
    stages.some((s) => isStageInconclusive(s));

  if (input.fatalError && !hasInconclusive) return "failed";
  if (rawOutcome === "fail") return "failed";
  if (stages.some((s) => s.auditPassed === false && !isStageInconclusive(s))) return "failed";
  if (hasInconclusive) return "inconclusive";
  if (input.ok === false) return "failed";
  if (rawOutcome === "pass" || input.ok === true) return "passed";
  return stages.length > 0 && stages.every((s) => s.auditPassed === true) ? "passed" : "failed";
}

export function createInitialRunCard(opts: {
  runId: string;
  title: string;
  runDirectoryPath: string;
  startedAtMs?: number;
  hasWriteAction?: boolean;
}): SkydiveRunCardState {
  return {
    runId: opts.runId,
    title: opts.title,
    status: "compiling",
    statusLabel: STATUS_LABELS.compiling,
    outcome: null,
    isTerminal: false,
    failureKind: null,
    hasWriteAction: Boolean(opts.hasWriteAction),
    attemptedWriteTools: [],
    errorText: null,
    stagesPassed: 0,
    totalStages: 0,
    reportURLString: null,
    videoURLString: null,
    posterURLString: null,
    runDirectoryPath: opts.runDirectoryPath,
    hasReportFile: false,
    totalTimelineSec: null,
    totalWallSec: null,
    stages: [],
    ticks: [],
    setupSteps: [],
    roiCrops: [],
    crossStageLedger: [],
    reportedInconclusiveCount: null,
    inconclusiveCount: null,
    startedAtMs: opts.startedAtMs ?? Date.now(),
    tokenUsage: null,
    wallSec: null,
    hasVideo: false,
  };
}

function emitVisualCueFromAction(ev: Record<string, unknown>, ctx?: SkydiveReduceContext): void {
  if (!ctx?.onVisualCue) return;
  const cue = extractVisualCueFromTickEvent(ev, ctx.getStreamDimensions?.());
  if (cue) ctx.onVisualCue(cue);
}

function emitProgress(
  ctx: SkydiveReduceContext | undefined,
  event: Record<string, unknown>,
  update: SkydiveProgressUpdate,
): void {
  if (!ctx?.onProgress) return;
  const text = ctx.formatProgressText ? ctx.formatProgressText(update.phase, update.text, event) : update.text;
  ctx.onProgress({ ...update, text });
}

function statusLabelSafe(status: SkydiveRunStatus): string {
  return STATUS_LABELS[status] ?? status;
}

/**
 * Applies a single raw Skydive `events.jsonl` record to a run card state object.
 * Mutates `card` in place for zero-allocation streaming tail ingestion, or pair with `reduceSkydiveEvent` for pure usage.
 */
export function applySkydiveEvent(
  card: SkydiveRunCardState,
  event: Record<string, unknown>,
  ctx?: SkydiveReduceContext,
): SkydiveRunCardState {
  const kind = asStr(event.event_type ?? event.type).trim().toLowerCase();
  if (event.has_write_action === true || event.hasWriteAction === true) card.hasWriteAction = true;
  const eventMeta = asRec(event.meta);
  const attemptedTools = parseStringList(
    event.attempted_write_tools ??
      event.attemptedWriteTools ??
      eventMeta?.attempted_write_tools ??
      eventMeta?.attemptedWriteTools,
  );
  if (attemptedTools.length) {
    card.attemptedWriteTools = mergeStringLists(card.attemptedWriteTools ?? [], attemptedTools);
  }
  const eventTotalWallSec = finiteNum(
    event.total_wall_sec ?? event.totalWallSec ?? eventMeta?.total_wall_sec ?? eventMeta?.totalWallSec,
  );
  if (eventTotalWallSec !== null) card.totalWallSec = eventTotalWallSec;
  const eventFailureKind = parseFailureKind(
    event.failure_kind ?? event.failureKind ?? eventMeta?.failure_kind ?? eventMeta?.failureKind,
  );
  if (eventFailureKind !== null) card.failureKind = eventFailureKind;

  switch (kind) {
    case "run_start": {
      card.status = "running";
      card.isTerminal = false;
      card.outcome = null;
      card.errorText = null;
      card.failureKind = null;
      card.wallSec = null;
      card.totalWallSec = null;
      card.statusLabel = STATUS_LABELS.running;
      for (const st of card.stages) {
        if (!isStageSuperseded(st)) {
          st.errorText = null;
          st.tStartSec = null;
          st.ckptTimeSec = null;
          st.tEndSec = null;
        }
      }
      emitProgress(ctx, event, { text: "Run started", phase: "running" });
      break;
    }
    case "run_plan": {
      const stages = Array.isArray(event.stages) ? event.stages : [];
      card.errorText = null;
      card.failureKind = null;
      card.outcome = null;
      card.wallSec = null;
      card.totalWallSec = null;
      if (stages.length > 0) {
        const hadPriorStages = card.stages.length > 0;
        const maxPrevReplan = card.stages.reduce(
          (max, s) => (typeof s.supersededByReplan === "number" && s.supersededByReplan > max ? s.supersededByReplan : max),
          0,
        );
        const replanRound =
          finiteInt(event.replan_index ?? event.replanIndex ?? event.revision ?? event.plan_revision) ??
          maxPrevReplan + 1;
        const nextStages = stages.flatMap((raw, i) => {
          const rec = asRec(raw) ?? {};
          const idx = finiteInt(rec.index ?? rec.stage_index ?? rec.stageIndex) ?? i + 1;
          if (idx <= 0) return [];
          const st = createEmptyStage(
            idx,
            asStr(rec.act ?? rec.action ?? rec.goal ?? rec.title).trim(),
            asStr(rec.mode).trim() || "s1",
          );
          st.assertText = asStr(rec.assert_text ?? rec.assert ?? rec.assertText).trim() || null;
          const explicitSuperseded = finiteInt(rec.superseded_by_replan ?? rec.supersededByReplan);
          if (rec.superseded === true || rec.isSuperseded === true || explicitSuperseded !== null) {
            st.isSuperseded = true;
            st.supersededByReplan = explicitSuperseded ?? Math.max(1, replanRound);
            st.stageStatus = "skipped";
          }
          return [st];
        });
        if (hadPriorStages) {
          const incomingIndices = new Set(nextStages.map((s) => s.index));
          const supersededPrior = card.stages
            .filter((s) => !incomingIndices.has(s.index))
            .map((s) => ({
              ...s,
              isSuperseded: true,
              supersededByReplan:
                typeof s.supersededByReplan === "number" && s.supersededByReplan > 0
                  ? s.supersededByReplan
                  : Math.max(1, replanRound),
              stageStatus: s.stageStatus ?? "skipped",
              errorText: null,
              tStartSec: null,
              ckptTimeSec: null,
              tEndSec: null,
            }));
          card.stages = [...supersededPrior, ...nextStages].sort((a, b) => a.index - b.index);
        } else {
          card.stages = nextStages;
        }
        card.totalStages = nextStages.filter((s) => !isStageSuperseded(s)).length;
        recountStages(card);
      } else {
        for (const st of card.stages) {
          st.errorText = null;
          st.tStartSec = null;
          st.ckptTimeSec = null;
          st.tEndSec = null;
        }
      }
      card.status = "running";
      card.isTerminal = false;
      card.statusLabel = STATUS_LABELS.running;
      emitProgress(ctx, event, {
        text: `Planned ${card.totalStages} stage(s)`,
        stageTotal: card.totalStages,
        phase: "running",
      });
      break;
    }
    case "setup_start": {
      const id = asStr(event.step_id ?? event.id).trim() || `setup-${card.setupSteps.length + 1}`;
      const tool = asStr(event.tool ?? event.name).trim() || "setup";
      const label = asStr(event.label ?? tool).trim();
      card.setupSteps.push({ id, tool, label, status: "running", detail: asStr(event.detail).trim() || null });
      emitProgress(ctx, event, { text: `Setup: ${label}`, phase: "setup" });
      break;
    }
    case "setup_done": {
      const id = asStr(event.step_id ?? event.id).trim();
      const tool = asStr(event.tool ?? event.name).trim();
      const step = card.setupSteps.find((s) => (id && s.id === id) || (tool && s.tool === tool && s.status === "running"));
      const nextStatus: SetupStep["status"] =
        event.ok === false ? "error" : event.skipped === true ? "skipped" : "done";
      if (step) {
        step.status = nextStatus;
        if (event.detail) step.detail = asStr(event.detail).trim();
      }
      break;
    }
    case "action_cue": {
      card.hasLiveActionCues = true;
      emitVisualCueFromAction(event, ctx);
      break;
    }
    case "checkpoint": {
      const idx = finiteInt(event.stage_index ?? event.stage) ?? 0;
      const label = asStr(event.label).trim().toLowerCase();
      const fp = asStr(event.frame_path ?? event.framePath).trim();
      if (idx > 0 && fp && (label.includes("settled") || label.includes("final"))) {
        const st = ensureStage(card, idx);
        st.frameRelativePath = fp;
        st.evidenceFrame = fp;
      }
      break;
    }
    case "tick":
    case "action": {
      const stageIdx = finiteInt(event.stage_index ?? event.stage) ?? 1;
      const tickNum = finiteInt(event.tick_index ?? event.tick) ?? card.ticks.length + 1;
      const verb = asStr(event.action_verb ?? event.verb ?? asRec(event.action)?.verb ?? "act").trim();
      const summary = asStr(event.summary ?? event.action_summary ?? event.action_raw ?? verb).trim();
      const durationMs = finiteNum(event.elapsed_ms ?? event.duration_ms ?? event.durationMs) ?? 0;
      card.ticks.push({
        id: `t-${stageIdx}-${tickNum}`,
        tick: tickNum,
        stage: stageIdx,
        mode: asStr(event.mode).trim() || "s1",
        verb,
        actionSummary: summary,
        reasonNote: asStr(event.reason ?? event.thought).trim() || null,
        durationMs: Math.max(0, Math.round(durationMs)),
        isSkip: Boolean(event.is_skip),
        frameRelativePath: asStr(event.frame_path ?? event.frameRelativePath).trim() || null,
      });
      if (card.ticks.length > 300) card.ticks.splice(0, card.ticks.length - 300);
      if (!card.hasLiveActionCues) emitVisualCueFromAction(event, ctx);
      emitProgress(ctx, event, { text: summary, stageIndex: stageIdx, stageTotal: card.totalStages || null, phase: "acting" });
      break;
    }
    case "tool": {
      const name = asStr(event.tool_name ?? event.tool ?? event.name).trim();
      const writeFlag =
        typeof event.write_action === "boolean"
          ? event.write_action
          : typeof event.writeAction === "boolean"
            ? event.writeAction
            : undefined;
      const isWrite = writeFlag !== undefined ? writeFlag : event.read_only === false || event.readOnly === false;
      if (isWrite) {
        card.hasWriteAction = true;
        if (name && event.ok !== false) {
          card.attemptedWriteTools = mergeStringLists(card.attemptedWriteTools ?? [], [name]);
        }
      }
      if (name) {
        emitProgress(ctx, event, { text: `Tool: ${name}`, stageIndex: finiteInt(event.stage_index) ?? null, phase: "tool" });
      }
      break;
    }
    case "stage_outcome": {
      const idx = finiteInt(event.stage_index ?? event.index) ?? 1;
      if (idx <= 0) break;
      const st = ensureStage(card, idx);
      st.execDone = true;
      if (!st.act && (event.goal || event.stage_name)) st.act = asStr(event.goal ?? event.stage_name).trim();
      const rawStatus = normalizeStageStatus(event.status ?? event.stage_status);
      st.stageStatus = rawStatus;
      if (rawStatus === "skipped") st.isSuperseded = true;
      if (event.superseded === true || event.isSuperseded === true) st.isSuperseded = true;
      const supersededByReplan = finiteInt(event.superseded_by_replan ?? event.supersededByReplan);
      if (supersededByReplan !== null) {
        st.supersededByReplan = supersededByReplan;
        st.isSuperseded = true;
      }
      const segmentIndex = finiteInt(event.segment_index ?? event.segmentIndex);
      if (segmentIndex !== null) st.segmentIndex = segmentIndex;
      const segmentLabel = asStr(event.segment_label ?? event.segmentLabel).trim();
      if (segmentLabel) st.segmentLabel = segmentLabel;
      const execObservation = parseExecObservation(event);
      if (execObservation) st.execObservation = execObservation;
      const finalReflection = parseFinalReflection(event);
      if (finalReflection) st.finalReflection = finalReflection;
      if (event.error) st.errorText = asStr(event.error).trim();
      if (event.frame_path) {
        st.frameRelativePath = asStr(event.frame_path).trim();
        st.evidenceFrame = st.frameRelativePath;
      } else if (!st.frameRelativePath) {
        const ckptFrame = settledFramePathFromCheckpoints(event.checkpoints);
        if (ckptFrame) {
          st.frameRelativePath = ckptFrame;
          st.evidenceFrame = ckptFrame;
        }
      }
      const evidenceFrame = asStr(event.evidenceFrame ?? event.evidence_frame).trim();
      if (evidenceFrame) st.evidenceFrame = evidenceFrame;
      const stageFrames = collectRawStageFrames(event);
      if (stageFrames.length) st.framePaths = stageFrames;
      const nestedAudit = asRec(event.audit);
      if (nestedAudit) applyAuditPayload(card, st, nestedAudit, idx);
      const topObserved = asStr(event.audit_observed ?? event.auditObserved ?? event.observed).trim();
      if (topObserved) st.auditObserved = topObserved;
      if (Array.isArray(event.roi_crops)) {
        const crops = parseRoiCrops(event.roi_crops, idx);
        st.roiCrops = crops;
        card.roiCrops.push(...crops);
      }
      if (Array.isArray(event.ledger_entries)) {
        card.crossStageLedger = mergeCrossStageLedgerEntries(card.crossStageLedger, parseLedger(event.ledger_entries));
      }
      st.verificationState =
        parseVerificationState(event.verification_state ?? event.verificationState) ?? deriveVerificationState(st);
      recountStages(card);
      break;
    }
    case "audit_result": {
      const idx = finiteInt(event.stage_index ?? event.index) ?? 1;
      if (idx <= 0) break;
      const st = ensureStage(card, idx);
      applyAuditPayload(card, st, event, idx);
      st.verificationState =
        parseVerificationState(event.verification_state ?? event.verificationState) ?? deriveVerificationState(st);
      recountStages(card);
      emitProgress(ctx, event, {
        text: `Stage ${idx} audit: ${st.auditVerdict ?? (st.auditPassed ? "pass" : "fail")}`,
        stageIndex: idx,
        stageTotal: card.totalStages || null,
        phase: "audit",
      });
      break;
    }
    case "run_summary":
    case "run_done": {
      const wall = finiteNum(event.wall_sec ?? event.wallSec);
      const wallMs = finiteNum(event.wall_ms);
      if (wall !== null) card.wallSec = wall;
      else if (wallMs !== null) card.wallSec = wallMs / 1000;
      const inc = finiteInt(event.inconclusive_count ?? event.inconclusiveCount);
      if (inc !== null) card.reportedInconclusiveCount = Math.max(card.reportedInconclusiveCount ?? 0, inc);
      const meta = asRec(event.meta);
      const usage = parseTokenUsage(event.token_usage ?? event.tokenUsage ?? meta?.token_usage ?? meta?.tokenUsage);
      if (usage) card.tokenUsage = usage;
      if (Array.isArray(event.roi_crops)) card.roiCrops.push(...parseRoiCrops(event.roi_crops));
      if (Array.isArray(event.cross_stage_ledger)) {
        card.crossStageLedger = mergeCrossStageLedgerEntries(
          card.crossStageLedger,
          parseLedger(event.cross_stage_ledger),
        );
      }
      if (Array.isArray(event.stages)) {
        applySkydiveSummarySnapshot(card, {
          stages: event.stages,
          ...(event.total_wall_sec !== undefined ? { total_wall_sec: event.total_wall_sec } : {}),
          ...(event.failure_kind !== undefined ? { failure_kind: event.failure_kind } : {}),
          ...(event.attempted_write_tools !== undefined ? { attempted_write_tools: event.attempted_write_tools } : {}),
        });
      }
      const errText = asStr(event.error ?? meta?.fatal_error ?? meta?.error).trim();
      if (errText) card.errorText = errText;
      if (typeof event.has_video === "boolean") card.hasVideo = event.has_video;
      else if (typeof event.recording_path === "string" && event.recording_path.trim()) card.hasVideo = true;
      const totalStagesEv = finiteInt(event.total_stages);
      const passedStagesEv = finiteInt(event.passed_stages ?? event.stages_passed);
      recountStages(card);
      if (totalStagesEv !== null && totalStagesEv >= 0) card.totalStages = totalStagesEv;
      if (passedStagesEv !== null && passedStagesEv >= 0) {
        const capped = card.totalStages > 0 ? Math.min(passedStagesEv, card.totalStages) : passedStagesEv;
        // Raw `passed_stages` must never inflate audited passes into executed_unverified stages.
        card.stagesPassed = card.stages.length > 0 ? Math.min(capped, card.stagesPassed) : capped;
      }
      const customStatus = ctx?.resolveOutcome?.(card, event);
      const status =
        customStatus ??
        resolveRunStatus({
          ok: typeof event.ok === "boolean" ? event.ok : undefined,
          rawOutcome: event.outcome ?? event.status,
          reportedInconclusiveCount: card.reportedInconclusiveCount,
          stages: card.stages,
          fatalError: card.errorText,
        });
      card.status = status;
      card.outcome = runStatusOutcome(status);
      card.isTerminal = isRunStatusTerminal(status);
      card.statusLabel = statusLabelSafe(status);
      card.inconclusiveCount = countInconclusiveStages(card);
      const explicitFailureKind = parseFailureKind(
        event.failure_kind ?? event.failureKind ?? meta?.failure_kind ?? meta?.failureKind,
      );
      card.failureKind =
        status === "passed" || status === "inconclusive"
          ? null
          : deriveFailureKind({
              status,
              errorText: card.errorText ?? null,
              stages: card.stages,
              failureKind: explicitFailureKind ?? card.failureKind ?? null,
            });
      for (const stage of card.stages) {
        if (!stage.execDone) {
          if (stage.verificationState === "executed_unverified") stage.verificationState = undefined;
          continue;
        }
        if (!stage.verificationState) stage.verificationState = deriveVerificationState(stage);
      }
      card.hasReportFile = true;
      const label = ctx?.formatStatusLabel ? ctx.formatStatusLabel(status) : statusLabelSafe(status);
      emitProgress(ctx, event, { text: `Run ${label}`, phase: "done" });
      break;
    }
    default:
      ctx?.onCustomEvent?.(card, kind, event);
      break;
  }

  return card;
}

/** Pure immutable wrapper returning a new card snapshot. */
export function reduceSkydiveEvent(
  card: SkydiveRunCardState,
  event: Record<string, unknown>,
  ctx?: SkydiveReduceContext,
): SkydiveRunCardState {
  const clone: SkydiveRunCardState = {
    ...card,
    stages: card.stages.map((s) => ({
      ...s,
      framePaths: [...(s.framePaths ?? [])],
      subActions: [...(s.subActions ?? [])],
      keyPoints: [...(s.keyPoints ?? [])],
      roiCrops: [...(s.roiCrops ?? [])],
    })),
    ticks: [...card.ticks],
    setupSteps: card.setupSteps.map((st) => ({ ...st })),
    roiCrops: [...card.roiCrops],
    crossStageLedger: card.crossStageLedger.map((entry) => ({ ...entry })),
    attemptedWriteTools: [...(card.attemptedWriteTools ?? [])],
  };
  return applySkydiveEvent(clone, event, ctx);
}
