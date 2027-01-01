/** Pure helpers extracting Skydive run metadata from Pi task events/projections and task snapshots. */

export interface TaskRunRef {
  readonly runId: string;
  readonly runDirectoryPath?: string | null;
  readonly hasVideo?: boolean;
}

export interface TaskRunMetadataTarget {
  runId?: string | null;
  runIds?: string[];
  reportPath?: string | null;
  videoPath?: string | null;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function runRefFromCard(raw: unknown): TaskRunRef | null {
  const card = asRec(raw);
  if (!card) return null;
  const runId = typeof card.runId === "string" ? card.runId.trim() : "";
  if (!runId) return null;
  return {
    runId,
    runDirectoryPath: typeof card.runDirectoryPath === "string" ? card.runDirectoryPath.trim() || null : null,
    hasVideo: card.hasVideo === true,
  };
}

export function extractRunRefFromTaskEvent(ev: Record<string, unknown>): TaskRunRef | null {
  const direct = runRefFromCard(ev.runCard);
  if (direct) return direct;
  const agui = asRec(ev.event);
  if (!agui) return null;
  return runRefFromCard(agui.runCard) ?? runRefFromCard(asRec(agui.details)?.runCard);
}

export function collectRunRefsFromProjection(proj: { messages?: readonly unknown[] } | null | undefined): TaskRunRef[] {
  const refs: TaskRunRef[] = [];
  const seen = new Set<string>();
  const push = (ref: TaskRunRef | null) => {
    if (!ref || seen.has(ref.runId)) return;
    seen.add(ref.runId);
    refs.push(ref);
  };
  for (const rawMessage of proj?.messages ?? []) {
    const message = asRec(rawMessage);
    if (!message) continue;
    push(runRefFromCard(message.runCard));
    if (Array.isArray(message.toolCalls)) {
      for (const tool of message.toolCalls) push(runRefFromCard(asRec(tool)?.runCard));
    }
  }
  return refs;
}

export function applyRunRefToTaskRecord(target: TaskRunMetadataTarget, ref: TaskRunRef | null | undefined): void {
  if (!ref) return;
  const runId = ref.runId.trim();
  if (!runId) return;
  target.runId = runId;
  const runIds = (target.runIds ??= []);
  if (!runIds.includes(runId)) runIds.push(runId);
  const runDir = ref.runDirectoryPath?.trim().replace(/\/+$/, "");
  if (runDir) {
    target.reportPath = `${runDir}/report.html`;
    target.videoPath = ref.hasVideo ? `${runDir}/recording.mp4` : null;
  }
}

export function deriveRunIdFromReportPath(reportPath: string | null): string | null {
  if (typeof reportPath !== "string" || !reportPath.trim()) return null;
  const normalized = reportPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  return parts.length >= 2 ? parts[parts.length - 2] || null : null;
}
