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

const DISPLAYABLE_PATH_KEYS = new Set<string>(["path", "filePath", "file_path"]);
const CONDITIONAL_HOST_PATH_KEY_SUFFIX_RE = /(?:Path|Dir|File|_path|_dir|_file)$/;
const PUBLIC_ARTIFACT_URL_PREFIXES = ["/api/v1/reports/", "/runs/", "/chat-media/"] as const;
const SAFE_WEB_OR_INLINE_URL_RE = /^(?:https?:\/\/|data:|blob:)/i;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAY_CONTAIN_HOST_PATH_RE = /[\\/~]|Dir|Path|Files?|_dir|_path|_files?|[Ff][Ii][Ll][Ee]:/;
const ALWAYS_STRIP_KEYS_ALT = [...ALWAYS_STRIP_HOST_PATH_KEYS].join("|");
const EMBEDDED_STRIP_KV_RE = new RegExp(
  `(,\\s*)?"(?:${ALWAYS_STRIP_KEYS_ALT})"\\s*:\\s*(?:"(?:\\\\.|[^"\\\\])*"?|\\[(?:[^\\]]*\\]?)?|null)(\\s*,)?`,
  "g",
);
const PATH_STOP_CLASS = String.raw`\s"'` + "`" + String.raw`<>()[\]{}，。；：！？,`;
const HOST_PREFIX_GUARD = String.raw`(?:(?<![A-Za-z0-9._~-])|(?<=\\[nrt]))`;
const HOST_PATH_TOKEN_RE = new RegExp(
  [
    // Match HTTP(S) URLs first so paths inside URLs stay untouched.
    `(https?:\\/\\/[^${PATH_STOP_CLASS}]+)`,
    `(?<![A-Za-z0-9_])(file:\\/\\/[^${PATH_STOP_CLASS}]+)`,
    `(?<![A-Za-z0-9_])([A-Za-z]:[\\\\/][^${PATH_STOP_CLASS}]+)`,
    `${HOST_PREFIX_GUARD}(~[\\\\/][^${PATH_STOP_CLASS}]+)`,
    `${HOST_PREFIX_GUARD}(\\/(?:(?:[^${PATH_STOP_CLASS}]+\\/)?skydive-runs\\/run-[A-Za-z0-9._-]+(?:\\/[^${PATH_STOP_CLASS}]*)?|[^${PATH_STOP_CLASS}]+\\/skills\\/[^${PATH_STOP_CLASS}]+|(?:data\\d*|home|Users|root|tmp|var|opt|srv|mnt|Volumes|private|etc|usr)\\/[^${PATH_STOP_CLASS}]+))`,
  ].join("|"),
  "g",
);

function normalizeHostPathForFold(rawToken: string): { core: string; trail: string } {
  const trailMatch = /(\.+)$/.exec(rawToken);
  const trail = trailMatch?.[1] ?? "";
  const trimmed = trail ? rawToken.slice(0, -trail.length) : rawToken;
  const core = trimmed.replace(/^file:\/\//i, "").replace(/\\+/g, "/").replace(/\/+$/, "");
  return { core, trail };
}

function foldReadableHostPath(rawToken: string): string | null {
  const { core, trail } = normalizeHostPathForFold(rawToken);
  const runMatch = /\/skydive-runs\/(run-[A-Za-z0-9._-]+(?:\/.*)?)$/.exec(core);
  if (runMatch?.[1]) return `skydive-runs/${runMatch[1]}${trail}`;
  const skillMatch = /\/skills\/([A-Za-z0-9._-]+(?:\/.*)?)$/.exec(core);
  if (skillMatch?.[1]) return `.../skills/${skillMatch[1]}${trail}`;
  return null;
}

function foldHostPathToken(rawToken: string): string {
  const readable = foldReadableHostPath(rawToken);
  if (readable) return readable;
  const { core, trail } = normalizeHostPathForFold(rawToken);
  if (/^\/?(?:[A-Za-z]:)?\/?$/.test(core)) return rawToken;
  const parts = core.split("/").filter(Boolean);
  const base = parts[parts.length - 1];
  return base ? `.../${base}${trail}` : rawToken;
}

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

/** Pure sanitizer for embedded JSON strings, truncated previews, and free-text host paths. */
export function sanitizePublicString(raw: string, seen: WeakSet<object> = new WeakSet<object>()): string {
  if (!raw || !MAY_CONTAIN_HOST_PATH_RE.test(raw)) return raw;
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") {
        return JSON.stringify(sanitizeNode(parsed, seen, true));
      }
    } catch {
      // Fall through to truncated JSON and free-text scrubbing.
    }
  }
  let removedKv = false;
  let stripped = raw.replace(
    EMBEDDED_STRIP_KV_RE,
    (_match, leadingComma: string | undefined, trailingComma: string | undefined) => {
      removedKv = true;
      return leadingComma && trailingComma ? "," : "";
    },
  );
  if (removedKv) {
    stripped = stripped
      .replace(/\{\s*,\s*/g, "{")
      .replace(/\[\s*,\s*/g, "[")
      .replace(/,\s*([}\]]|$)/g, "$1");
  }
  return stripped.replace(HOST_PATH_TOKEN_RE, (match, httpUrl: string | undefined) =>
    httpUrl ? httpUrl : foldHostPathToken(match),
  );
}

function sanitizeNode(value: unknown, seen: WeakSet<object>, insideJsonString = false): unknown {
  if (typeof value === "string") {
    return sanitizePublicString(value, seen);
  }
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
      return value.map((item) => sanitizeNode(item, seen, insideJsonString));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value)) {
      if (ALWAYS_STRIP_HOST_PATH_KEYS.has(key)) continue;
      if (isConditionalHostPathKey(key)) {
        if (typeof entryVal === "string") {
          if (isHostFilesystemPath(entryVal)) {
            if (DISPLAYABLE_PATH_KEYS.has(key)) {
              const folded = foldReadableHostPath(entryVal);
              if (folded) out[key] = folded;
              else if (insideJsonString) out[key] = foldHostPathToken(entryVal);
            }
            continue;
          }
          out[key] = sanitizePublicString(entryVal, seen);
          continue;
        }
        if (Array.isArray(entryVal)) {
          const filtered: unknown[] = [];
          for (const item of entryVal) {
            if (typeof item === "string") {
              if (!isHostFilesystemPath(item)) filtered.push(sanitizePublicString(item, seen));
            } else {
              const sanitizedItem = sanitizeNode(item, seen, insideJsonString);
              if (sanitizedItem !== undefined) filtered.push(sanitizedItem);
            }
          }
          out[key] = filtered;
          continue;
        }
      }
      const nextVal = sanitizeNode(entryVal, seen, insideJsonString);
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
