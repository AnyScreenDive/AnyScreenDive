import { normalizeRunRelativePath } from "./models.ts";

export interface SkydiveForensicsSummary {
  readonly stageIndex: number;
  readonly path: string | null;
  readonly targetId?: string | null;
  readonly targetGeneration?: number | null;
  readonly capturedAt?: string | null;
  readonly platform?: string | null;
  readonly currentUrl?: string | null;
  readonly cookieWarnings?: readonly string[];
  readonly mockSummary?: Record<string, unknown> | null;
  readonly consoleErrors?: readonly string[];
  readonly httpErrors?: readonly string[];
  readonly supplementStatus?: string | null;
  readonly supplementReason?: string | null;
}

function asRec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function nonNegInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

function firstArray(...cands: unknown[]): unknown[] {
  for (const c of cands) {
    if (Array.isArray(c)) return c;
  }
  return [];
}

const strList = (raw: unknown, max = 20): string[] =>
  Array.isArray(raw)
    ? raw
        .map((v) => (typeof v === "string" ? v.trim() : v ? JSON.stringify(v) : ""))
        .filter(Boolean)
        .slice(0, max)
    : [];

export function parseForensicsSummary(
  raw: unknown,
  fallbackStage: number,
  runDir: string,
  fallbackPath?: string | null,
): SkydiveForensicsSummary | null {
  const o = asRec(raw) ?? {};
  const rel = normalizeRunRelativePath(asStr(o.path) ?? fallbackPath, runDir);
  if (!Object.keys(o).length && !rel) return null;
  const stageIndex = nonNegInt(o.stage_index ?? o.stageIndex) ?? Math.max(0, fallbackStage);
  const cookieWarnings = strList(o.cookie_warnings ?? o.cookieWarnings, 12);
  const consoleErrors = strList(o.console_errors ?? o.consoleErrors, 20);
  const httpErrors = strList(o.http_errors ?? o.httpErrors, 20);
  const mockRaw = asRec(o.mock_summary ?? o.mockSummary);
  return {
    stageIndex,
    path: rel,
    ...(asStr(o.target_id ?? o.targetId) ? { targetId: asStr(o.target_id ?? o.targetId) } : {}),
    ...(nonNegInt(o.target_generation ?? o.targetGeneration) !== null
      ? { targetGeneration: nonNegInt(o.target_generation ?? o.targetGeneration) }
      : {}),
    ...(asStr(o.captured_at ?? o.capturedAt) ? { capturedAt: asStr(o.captured_at ?? o.capturedAt) } : {}),
    ...(asStr(o.platform) ? { platform: asStr(o.platform) } : {}),
    ...(asStr(o.current_url ?? o.currentUrl) ? { currentUrl: asStr(o.current_url ?? o.currentUrl) } : {}),
    ...(cookieWarnings.length ? { cookieWarnings } : {}),
    ...(mockRaw && Object.keys(mockRaw).length ? { mockSummary: mockRaw } : {}),
    ...(consoleErrors.length ? { consoleErrors } : {}),
    ...(httpErrors.length ? { httpErrors } : {}),
    ...(asStr(o.supplement_status ?? o.supplementStatus)
      ? { supplementStatus: asStr(o.supplement_status ?? o.supplementStatus) }
      : {}),
    ...(asStr(o.supplement_reason ?? o.supplementReason)
      ? { supplementReason: asStr(o.supplement_reason ?? o.supplementReason) }
      : {}),
  };
}

export function extractRunForensics(obj: Record<string, unknown>, runDir: string): SkydiveForensicsSummary[] {
  const meta = asRec(obj.meta) ?? {};
  const list = firstArray(obj.forensics, meta.forensics);
  if (list.length) {
    return list
      .map((item) => parseForensicsSummary(item, 0, runDir))
      .filter((f): f is SkydiveForensicsSummary => Boolean(f));
  }
  const single = parseForensicsSummary(
    obj.forensics_summary ?? meta.forensics_summary,
    0,
    runDir,
    asStr(obj.forensics_path ?? meta.forensics_path),
  );
  return single ? [single] : [];
}
