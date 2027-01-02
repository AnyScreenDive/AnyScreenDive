const GENERIC_SESSION_ID_RE = /^(?:sess-[0-9a-f-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const LEADING_URL_RE = /^(?:https?:\/\/\S+[\s,:;|\-—–、]*)+/i;
const LEADING_LIST_PREFIX_RE = /^(?:#{1,6}\s+|[-*•]\s+|\d+[.)]\s+)/;
const FIRST_SENTENCE_RE = /^(.{6,}?[。！？!?]|.{6,}?\.)(?=\s|$|[\u4e00-\u9fffA-Z])/;
const MAX_SESSION_TITLE_LEN = 48;

function summarizeBareUrlTitle(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const seg = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
    const combined = seg ? `${parsed.hostname}/${seg}` : parsed.hostname;
    return combined || rawUrl;
  } catch {
    return rawUrl;
  }
}

function truncateAtBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const slice = text.slice(0, maxLen);
  const punctIdx = Math.max(
    slice.lastIndexOf("，"),
    slice.lastIndexOf("、"),
    slice.lastIndexOf("；"),
    slice.lastIndexOf(","),
    slice.lastIndexOf(";"),
    slice.lastIndexOf(":"),
    slice.lastIndexOf("："),
  );
  if (punctIdx >= Math.floor(maxLen * 0.55)) {
    return `${slice.slice(0, punctIdx).trim()}…`;
  }
  const spaceIdx = slice.lastIndexOf(" ");
  if (spaceIdx >= Math.floor(maxLen * 0.5)) {
    return `${slice.slice(0, spaceIdx).trim()}…`;
  }
  return `${slice.trim()}…`;
}

export function formatSessionTitle(rawTitle: string | undefined, sessionId: string, fallback: string): string {
  const trimmed = rawTitle?.trim() ?? "";
  if (!trimmed || trimmed === sessionId || GENERIC_SESSION_ID_RE.test(trimmed)) return fallback;
  const collapsed = trimmed.replace(/\s+/g, " ").trim();
  const withoutLeadUrl = collapsed.replace(LEADING_URL_RE, "").trim();
  let candidate = withoutLeadUrl || summarizeBareUrlTitle(collapsed.split(" ")[0] ?? collapsed);
  candidate = candidate.replace(LEADING_LIST_PREFIX_RE, "").trim();
  if (!candidate) return fallback;
  const sentence = FIRST_SENTENCE_RE.exec(candidate)?.[1]?.trim();
  if (sentence && sentence.length >= 6) candidate = sentence;
  candidate = candidate.replace(/[,;:，；：\-—–]+$/, "").trim();
  return truncateAtBoundary(candidate, MAX_SESSION_TITLE_LEN);
}

export interface SessionPickCandidate {
  readonly sessionId: string;
  readonly status?: string;
  readonly isRunning?: boolean;
  readonly updatedAtMs?: number;
  readonly updatedAt?: string;
}

export function pickInitialDeviceSessionId(sessions: readonly SessionPickCandidate[]): string | null {
  if (sessions.length === 0) return null;
  let bestActive: SessionPickCandidate | null = null;
  let bestActiveUpdated = -1;
  for (const s of sessions) {
    const status = typeof s.status === "string" ? s.status.trim().toLowerCase() : "";
    const isActive = Boolean(s.isRunning) || status === "running" || status === "streaming" || status === "needs_input";
    if (!isActive || !s.sessionId) continue;
    const ts =
      typeof s.updatedAtMs === "number" && Number.isFinite(s.updatedAtMs)
        ? s.updatedAtMs
        : typeof s.updatedAt === "string"
          ? Date.parse(s.updatedAt) || 0
          : 0;
    if (!bestActive || ts >= bestActiveUpdated) {
      bestActive = s;
      bestActiveUpdated = ts;
    }
  }
  return bestActive?.sessionId ?? sessions[0]?.sessionId ?? null;
}
