/** Pure recursive host-filesystem-path sanitizer for public HTTP and WebSocket DTO boundaries. */

const ALWAYS_STRIP_HOST_PATH_KEYS = new Set<string>([
  "runDir",
  "run_dir",
  "runDirectoryPath",
  "run_directory_path",
  "retryRunDirectoryPath",
  "retry_run_directory_path",
  "retryRunDir",
  "retry_run_dir",
  "segmentRunDirectoryPath",
  "segment_run_directory_path",
  "segmentRunDir",
  "segment_run_dir",
  "framesDir",
  "frames_dir",
  "summaryPath",
  "summary_path",
  "summaryJsonPath",
  "summary_json_path",
  "digestPath",
  "digest_path",
  "goalFile",
  "goal_file",
  "cookiesFile",
  "cookies_file",
  "headersFile",
  "headers_file",
  "httpMockFiles",
  "http_mock_files",
]);

const CONDITIONAL_HOST_PATH_KEYS = new Set<string>([
  "reportPath",
  "report_path",
  "videoPath",
  "video_path",
  "retryVideoPath",
  "retry_video_path",
  "recordingPath",
  "recording_path",
  "framePath",
  "frame_path",
  "frameRelativePath",
  "frame_relative_path",
  "cropPath",
  "crop_path",
  "posterPath",
  "poster_path",
  "evidenceFrame",
  "evidence_frame",
  "framePaths",
  "frame_paths",
  "evidenceFrames",
  "evidence_frames",
  "evidenceFrameURLs",
  "evidence_frame_urls",
  "reportURLString",
  "videoURLString",
  "retryVideoURLString",
  "posterURLString",
  "frameURLString",
  "frameUrl",
  "cropUrl",
  "mediaUrl",
  "imageUrl",
  "localPath",
  "local_path",
  "filePath",
  "file_path",
  "outputDir",
  "output_dir",
  "workDir",
  "work_dir",
  "cwd",
  "path",
]);

const CONDITIONAL_HOST_PATH_KEY_SUFFIX_RE = /(?:Path|Dir|File|_path|_dir|_file)$/;
const PUBLIC_ARTIFACT_URL_PREFIXES = ["/api/v1/reports/", "/runs/", "/chat-media/"] as const;
const SAFE_WEB_OR_INLINE_URL_RE = /^(?:https?:\/\/|data:|blob:)/i;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isConditionalHostPathKey(key: string): boolean {
  return CONDITIONAL_HOST_PATH_KEYS.has(key) || CONDITIONAL_HOST_PATH_KEY_SUFFIX_RE.test(key);
}

/** Returns true for Core-hosted public artifact/media relative URLs without traversal. */
export function isSafePublicArtifactUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("\0") || TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return false;
  }
  return PUBLIC_ARTIFACT_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** Returns true when a path-valued field holds a host filesystem path or traversal escape. */
export function isHostFilesystemPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^file:/i.test(trimmed)) return true;
  if (SAFE_WEB_OR_INLINE_URL_RE.test(trimmed)) return false;
  if (isSafePublicArtifactUrl(trimmed)) return false;
  if (trimmed.includes("\0") || TRAVERSAL_SEGMENT_RE.test(trimmed)) return true;
  if (trimmed.startsWith("/") || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return true;
  if (WINDOWS_ABS_PATH_RE.test(trimmed) || trimmed.startsWith("\\\\")) return true;
  return false;
}

function sanitizeNode(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeNode(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value)) {
      if (ALWAYS_STRIP_HOST_PATH_KEYS.has(key)) continue;
      if (isConditionalHostPathKey(key)) {
        if (typeof entryVal === "string") {
          if (isHostFilesystemPath(entryVal)) continue;
          out[key] = entryVal;
          continue;
        }
        if (Array.isArray(entryVal)) {
          const filtered: unknown[] = [];
          for (const item of entryVal) {
            if (typeof item === "string") {
              if (!isHostFilesystemPath(item)) filtered.push(item);
            } else {
              const sanitizedItem = sanitizeNode(item, seen);
              if (sanitizedItem !== undefined) filtered.push(sanitizedItem);
            }
          }
          out[key] = filtered;
          continue;
        }
      }
      const nextVal = sanitizeNode(entryVal, seen);
      if (nextVal !== undefined) out[key] = nextVal;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Pure deep-cloning sanitizer stripping host filesystem path keys/values across arbitrary DTO trees. */
export function stripHostPathsDeep<T>(value: T): T {
  return sanitizeNode(value, new WeakSet<object>()) as T;
}

/** Canonical entry point for sanitizing any public HTTP or WebSocket DTO copy before serialization. */
export function sanitizePublicDto<T>(value: T): T {
  return stripHostPathsDeep(value);
}

function encodeSafeRelativePath(rawRel: string): string | null {
  const clean = rawRel.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.includes("\0") || TRAVERSAL_SEGMENT_RE.test(clean)) return null;
  const segments = clean.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0 || segments.some((seg) => seg === "..")) return null;
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

function buildReportArtifactUrl(runId: string, encodedRel: string): string {
  return `/api/v1/reports/${encodeURIComponent(runId)}/artifacts/${encodedRel}`;
}

/**
 * Converts a task's internal `reportPath` / `videoPath` into a safe public artifact URL (or null).
 * Preserves existing safe relative/public URLs and never leaks host filesystem paths.
 */
export function sanitizeTaskArtifactPath(
  rawPath: string | null | undefined,
  runId: string | null | undefined,
  fallbackRelativePath?: string,
): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (isSafePublicArtifactUrl(trimmed) || /^https?:\/\//i.test(trimmed)) return trimmed;

  const cleanRunId = typeof runId === "string" && SAFE_RUN_ID_RE.test(runId.trim()) && !runId.includes("..")
    ? runId.trim()
    : null;

  if (!isHostFilesystemPath(trimmed)) {
    const encodedRel = encodeSafeRelativePath(trimmed);
    if (!encodedRel) return null;
    return cleanRunId ? buildReportArtifactUrl(cleanRunId, encodedRel) : trimmed;
  }

  if (!cleanRunId) return null;
  const normalized = trimmed.replace(/^file:\/\//i, "").replace(/\\/g, "/").replace(/\/+$/, "");
  const marker = `/${cleanRunId}/`;
  const markerIdx = normalized.lastIndexOf(marker);
  if (markerIdx >= 0) {
    const encodedRel = encodeSafeRelativePath(normalized.slice(markerIdx + marker.length));
    if (encodedRel) return buildReportArtifactUrl(cleanRunId, encodedRel);
  }
  if (fallbackRelativePath) {
    const encodedFallback = encodeSafeRelativePath(fallbackRelativePath);
    if (encodedFallback) return buildReportArtifactUrl(cleanRunId, encodedFallback);
  }
  return null;
}
