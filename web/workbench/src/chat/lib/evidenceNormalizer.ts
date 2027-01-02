import {
  mapArr, num, omitNull, reuseByKey, reuseEqualSubtree, str, val,
} from "./structuralShare.ts";
import { normalizeRunCardAssetUrls } from "./runCardAssets.ts";
import { collapseAppTransitions } from "./toolSummaryFormatters.ts";
import type {
  SwiftCrossStageLedgerEntry, SwiftRoiCropItem, SwiftRunCard, SwiftStageItem,
} from "../types.ts";

type StageWithSnake = SwiftStageItem & { roi_crops?: unknown };

const DEFAULT_STATUS_LABELS: Readonly<Record<string, string>> = {
  compiling: "Planning",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  inconclusive: "Inconclusive",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

export function normalizeRoiCrops(
  raw: unknown,
  prev?: SwiftRoiCropItem[] | null,
): SwiftRoiCropItem[] | undefined {
  const seen = new Set<string>();
  const next = mapArr<SwiftRoiCropItem>(raw, (e) => {
    const cropPath = str(e.cropPath) ?? str(e.crop_path);
    if (!cropPath || seen.has(cropPath)) return null;
    seen.add(cropPath);
    const rb = e.boxNorm ?? e.box_norm;
    const si = num(e.stageIndex) ?? num(e.stage_index);
    const boxNorm = Array.isArray(rb) && rb.length === 4 && rb.every((v) => num(v) !== null)
      ? (rb as number[]).map((v) => Math.min(1, Math.max(0, v)))
      : [];
    const extra = omitNull({
      framePath: str(e.framePath) ?? str(e.frame_path),
      frameUrl: str(e.frameUrl) ?? str(e.frame_url),
      cropUrl: str(e.cropUrl) ?? str(e.crop_url),
      stageIndex: si && si > 0 ? Math.trunc(si) : null,
    });
    return {
      cropPath,
      boxNorm,
      scale: (num(e.scale) ?? 0) > 0 ? (e.scale as number) : 1.0,
      purpose: str(e.purpose) ?? "",
      ...extra,
    } as SwiftRoiCropItem;
  });
  return next.length ? reuseByKey(next, prev, (c) => c.cropPath) : undefined;
}

export function normalizeCrossStageLedger(
  raw: unknown,
  prev?: SwiftCrossStageLedgerEntry[] | null,
): SwiftCrossStageLedgerEntry[] | undefined {
  const seen = new Set<string>();
  const next = mapArr<SwiftCrossStageLedgerEntry>(raw, (e) => {
    const key = str(e.key);
    const value = val(e.value);
    if (!key || !value) return null;
    const rs = num(e.stageIndex) ?? num(e.stage_index);
    const stageIndex = rs !== null && rs >= 0 ? Math.trunc(rs) : 0;
    const source = str(e.source)?.toLowerCase() || "model_visual";
    const id = `${stageIndex}|${key}|${value}|${source}`;
    if (seen.has(id)) return null;
    seen.add(id);
    const extra = omitNull({
      framePath: str(e.framePath) ?? str(e.frame_path),
      frameUrl: str(e.frameUrl) ?? str(e.frame_url),
    });
    return { key, value, stageIndex, source, ...extra } as SwiftCrossStageLedgerEntry;
  });
  return next.length
    ? reuseByKey(next, prev, (x) => `${x.stageIndex}|${x.key}|${x.value}|${x.source}`)
    : undefined;
}

export function normalizeRunCard(
  raw: SwiftRunCard | null | undefined,
  prev?: SwiftRunCard | null,
): SwiftRunCard | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as SwiftRunCard & {
    roi_crops?: unknown;
    cross_stage_ledger?: unknown;
    is_terminal?: unknown;
    app_transitions?: unknown;
  };
  const rawCrops = o.roiCrops ?? o.roi_crops;
  const rawLedger = o.crossStageLedger ?? o.cross_stage_ledger;
  const appTransitions = collapseAppTransitions(o.appTransitions ?? o.app_transitions);
  const hasStageCrops = Array.isArray(o.stages) && o.stages.some((s) =>
    Boolean((s as StageWithSnake)?.roiCrops ?? (s as StageWithSnake)?.roi_crops),
  );
  const status = typeof o.status === "string" ? o.status.trim().toLowerCase() : "";
  const isTerminal = typeof o.isTerminal === "boolean"
    ? o.isTerminal
    : typeof o.is_terminal === "boolean"
      ? o.is_terminal
      : status !== "running" && status !== "compiling";
  const rawStatusLabel = str(o.statusLabel);
  const statusLabel = rawStatusLabel ?? DEFAULT_STATUS_LABELS[status] ?? (status || null);
  const stages = hasStageCrops && Array.isArray(o.stages)
    ? reuseByKey(o.stages.map((st) => {
        const r = st as StageWithSnake;
        const rc = r.roiCrops ?? r.roi_crops;
        if (rc === undefined) return st;
        const { roi_crops: _a, roiCrops: _b, ...rest } = r;
        return { ...rest, ...omitNull({ roiCrops: normalizeRoiCrops(rc) }) } as SwiftStageItem;
      }), prev?.stages, (s) => String(s.index))
    : o.stages;
  const {
    roi_crops: _a,
    cross_stage_ledger: _b,
    roiCrops: _c,
    crossStageLedger: _d,
    is_terminal: _e,
    app_transitions: _f,
    appTransitions: _g,
    ...rest
  } = o;
  const extra = omitNull({
    roiCrops: normalizeRoiCrops(rawCrops, prev?.roiCrops),
    crossStageLedger: normalizeCrossStageLedger(rawLedger, prev?.crossStageLedger),
    ...(appTransitions ? { appTransitions } : {}),
    ...(statusLabel ? { statusLabel } : {}),
  });
  const base = { ...rest, isTerminal, stages, ...extra } as SwiftRunCard;
  return reuseEqualSubtree(normalizeRunCardAssetUrls(base), prev);
}
