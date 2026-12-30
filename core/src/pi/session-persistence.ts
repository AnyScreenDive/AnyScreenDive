/**
 * Async Pi session persistence: JSONL primary store (tolerating truncated trailing half-lines),
 * atomic `.ui.json` projection via `write-file-atomic`, and linked `chat-media/` cleanup on delete.
 * ZERO Pi SDK imports, ZERO sync fs I/O, ZERO `process.env` access.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  PiThinkingLevelSchema,
  toIsoTimestampUtc,
  type AgUiSurface,
  type ChatImageAttachment,
  type ChatToolCallItem,
  type ContextWindowState,
  type FollowUpQueueItem,
  type RunCard,
} from "@anyscreendive/protocol";
import writeFileAtomic from "write-file-atomic";
import type { AskUserRequest } from "./pure-ask-user.ts";

const MEDIA_PREFIX = "chat-media";
const PROJ_SUFFIX = ".ui.json";
const THINKING_LEVELS = new Set<string>(PiThinkingLevelSchema.options);
const SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MIME_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
};

export interface SessionSummaryItem {
  readonly sessionId: string;
  readonly title: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly messageCount: number;
  readonly modelId: string;
  readonly thinkingLevel: string;
}

export interface PersistedChatMessage {
  readonly id?: string;
  readonly role: string;
  readonly text?: string;
  readonly createdAt: string;
  readonly createdAtMs?: number;
  readonly toolCalls?: Array<ChatToolCallItem & { stageIndex?: number | null; stageTotal?: number | null; phase?: string | null }>;
  readonly aguiSurfaces?: AgUiSurface[];
  readonly runCard?: RunCard | null;
  readonly images?: ChatImageAttachment[];
  readonly [key: string]: unknown;
}

/** Pure upsert/remove reducer for persisted `aguiSurfaces` on a message. */
export function applyAgUiSurfaceUpdate(
  existing: readonly AgUiSurface[] | undefined,
  surface: AgUiSurface,
  mode: "upsert" | "remove" = "upsert",
): AgUiSurface[] {
  const list = existing ? [...existing] : [];
  const idx = list.findIndex((item) => item.id === surface.id);
  if (mode === "remove") {
    if (idx >= 0) list.splice(idx, 1);
    return list;
  }
  if (idx >= 0) list[idx] = surface;
  else list.push(surface);
  return list;
}

export interface PiSessionUIProjection {
  schemaVersion: number;
  sessionId: string;
  deviceKey: string;
  pluginId?: string;
  deviceId?: string;
  platform?: string;
  deviceLabel?: string;
  title?: string;
  messages: PersistedChatMessage[];
  lastOriginalUserPrompt: string;
  modelId: string | null;
  thinkingLevel: string | null;
  pendingQuestion: AskUserRequest | null;
  followUpQueue: FollowUpQueueItem[];
  contextWindowState: ContextWindowState | null;
  updatedAtMs: number;
}

export interface JsonlParseResult {
  readonly entries: Record<string, unknown>[];
  readonly skippedMalformedLines: number;
  readonly hadTruncatedTail: boolean;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isSafeSegment(seg: string): boolean {
  return Boolean(seg && seg !== "." && seg !== ".." && !/[\\/\0]/.test(seg));
}

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId) && !sessionId.includes("..");
}

export function isPathInsideDir(target: string, dir: string): boolean {
  if (!target || !dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function normalizeThinkingLevel(raw: unknown, fallback = "high"): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return THINKING_LEVELS.has(key) ? key : fallback;
}

/** Parses JSONL text while tolerating malformed entries and truncated trailing half-lines after crashes. */
export function parseJsonlTolerant(raw: string): JsonlParseResult {
  const entries: Record<string, unknown>[] = [];
  let skippedMalformedLines = 0;
  let hadTruncatedTail = false;
  const normalized = raw.replace(/\r\n/g, "\n");
  const endsWithNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      const parsed = asRec(JSON.parse(line));
      if (parsed) entries.push(parsed);
      else skippedMalformedLines += 1;
    } catch {
      if (i === lines.length - 1 && !endsWithNewline) {
        hadTruncatedTail = true;
      } else {
        skippedMalformedLines += 1;
      }
    }
  }
  return { entries, skippedMalformedLines, hadTruncatedTail };
}

export async function readJsonlFileTolerant(filePath: string): Promise<JsonlParseResult> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parseJsonlTolerant(raw);
  } catch {
    return { entries: [], skippedMalformedLines: 0, hadTruncatedTail: false };
  }
}

export async function writeUiProjectionAtomic(
  sessionDir: string,
  projection: PiSessionUIProjection,
): Promise<string> {
  if (!isValidSessionId(projection.sessionId)) {
    throw new Error(`Invalid sessionId: ${projection.sessionId}`);
  }
  await mkdir(sessionDir, { recursive: true });
  const targetPath = path.join(sessionDir, `${projection.sessionId}${PROJ_SUFFIX}`);
  const payload: PiSessionUIProjection = {
    ...projection,
    schemaVersion: 2,
    updatedAtMs: projection.updatedAtMs || Date.now(),
  };
  await writeFileAtomic(targetPath, JSON.stringify(payload, null, 2), { encoding: "utf8" });
  return targetPath;
}

export async function readUiProjection(
  sessionDir: string,
  sessionId: string,
): Promise<PiSessionUIProjection | null> {
  if (!isValidSessionId(sessionId)) return null;
  const targetPath = path.join(sessionDir, `${sessionId}${PROJ_SUFFIX}`);
  try {
    const raw = await readFile(targetPath, "utf8");
    const rec = asRec(JSON.parse(raw));
    if (!rec || typeof rec.sessionId !== "string") return null;
    return rec as unknown as PiSessionUIProjection;
  } catch {
    return null;
  }
}

export async function listSessionSummaries(sessionDir: string): Promise<SessionSummaryItem[]> {
  let names: string[];
  try {
    names = await readdir(sessionDir);
  } catch {
    return [];
  }
  const summaries: SessionSummaryItem[] = [];
  for (const name of names) {
    if (!name.endsWith(PROJ_SUFFIX)) continue;
    const sessionId = name.slice(0, -PROJ_SUFFIX.length);
    if (!isValidSessionId(sessionId)) continue;
    const proj = await readUiProjection(sessionDir, sessionId);
    if (!proj) continue;
    const firstUser = proj.messages.find((m) => m.role === "user" && typeof m.text === "string" && m.text.trim());
    const title = (proj.title || (typeof firstUser?.text === "string" ? firstUser.text : "") || sessionId).trim().slice(0, 80);
    const createdAtMs =
      proj.messages[0]?.createdAtMs ??
      (proj.messages[0]?.createdAt ? Date.parse(proj.messages[0].createdAt) : proj.updatedAtMs);
    summaries.push({
      sessionId,
      title,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : proj.updatedAtMs,
      updatedAtMs: proj.updatedAtMs,
      messageCount: proj.messages.length,
      modelId: proj.modelId ?? "",
      thinkingLevel: proj.thinkingLevel ?? "high",
    });
  }
  return summaries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/**
 * Deletes a session's `.ui.json`, `.jsonl` primary log(s), and any linked `chat-media/<sessionId>/` folder.
 */
export async function deleteSessionArtifacts(opts: {
  sessionDir: string;
  mediaRoot: string;
  sessionId: string;
}): Promise<{ removedFiles: string[]; removedMediaDir: string | null }> {
  if (!isValidSessionId(opts.sessionId)) {
    throw new Error(`Invalid sessionId: ${opts.sessionId}`);
  }
  const removedFiles: string[] = [];
  const candidates = [
    path.join(opts.sessionDir, `${opts.sessionId}${PROJ_SUFFIX}`),
    path.join(opts.sessionDir, `${opts.sessionId}.jsonl`),
  ];
  for (const file of candidates) {
    if (!isPathInsideDir(file, opts.sessionDir)) continue;
    try {
      await unlink(file);
      removedFiles.push(file);
    } catch {
      // ignore missing file
    }
  }
  let names: string[] = [];
  try {
    names = await readdir(opts.sessionDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl") || !name.includes(`_${opts.sessionId}.jsonl`)) continue;
    const file = path.join(opts.sessionDir, name);
    if (!isPathInsideDir(file, opts.sessionDir)) continue;
    try {
      await unlink(file);
      removedFiles.push(file);
    } catch {
      // ignore missing file
    }
  }

  let removedMediaDir: string | null = null;
  const mediaStore = new ChatMediaAssetStore(opts.mediaRoot);
  const sessionMediaDir = mediaStore.sessionDir(opts.sessionId);
  if (isPathInsideDir(sessionMediaDir, mediaStore.mediaRoot)) {
    try {
      const info = await stat(sessionMediaDir);
      if (info.isDirectory()) {
        await rm(sessionMediaDir, { recursive: true, force: true });
        removedMediaDir = sessionMediaDir;
      }
    } catch {
      // ignore missing media folder
    }
  }
  return { removedFiles, removedMediaDir };
}

export class ChatMediaAssetStore {
  readonly mediaRoot: string;

  constructor(mediaRoot: string) {
    this.mediaRoot = path.resolve(mediaRoot);
  }

  static sanitizeSessionComponent(raw: string): string {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+|\.+$/g, "");
    return !cleaned || cleaned === "." || cleaned === ".." ? "default" : cleaned;
  }

  static normalizedMimeType(raw: string): string {
    const base = raw.trim().toLowerCase().split(";", 1)[0] || "";
    return base === "image/jpg" ? "image/jpeg" : base || "image/jpeg";
  }

  static extractRelativeChatMediaPath(raw: string | null | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    let candidate = "";
    if (trimmed.startsWith("http://127.0.0.1:") || trimmed.startsWith("http://localhost:")) {
      try {
        const u = new URL(trimmed);
        if (!u.pathname.startsWith(`/${MEDIA_PREFIX}/`)) return null;
        candidate = decodeURIComponent(u.pathname.slice(1));
      } catch {
        return null;
      }
    } else if (trimmed.startsWith(`/${MEDIA_PREFIX}/`)) {
      candidate = trimmed.slice(1);
    } else if (trimmed.startsWith(`${MEDIA_PREFIX}/`)) {
      candidate = trimmed;
    } else {
      return null;
    }
    const parts = candidate.split("/");
    return parts.length === 3 && parts[0] === MEDIA_PREFIX && isSafeSegment(parts[1]!) && isSafeSegment(parts[2]!)
      ? `${MEDIA_PREFIX}/${parts[1]}/${parts[2]}`
      : null;
  }

  sessionDir(sessionId: string): string {
    return path.join(this.mediaRoot, ChatMediaAssetStore.sanitizeSessionComponent(sessionId));
  }

  async putImage(
    sessionId: string,
    bytes: Uint8Array,
    mimeType: string,
    name = "image",
  ): Promise<ChatImageAttachment> {
    const normMime = ChatMediaAssetStore.normalizedMimeType(mimeType);
    const ext = MIME_EXT[normMime] ?? "jpg";
    const safeSession = ChatMediaAssetStore.sanitizeSessionComponent(sessionId);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
    const filename = `${hash}.${ext}`;
    const dir = path.join(this.mediaRoot, safeSession);
    await mkdir(dir, { recursive: true });
    const fullPath = path.join(dir, filename);
    const realRoot = await realpath(this.mediaRoot).catch(() => this.mediaRoot);
    const realDir = await realpath(dir).catch(() => dir);
    if (!isPathInsideDir(path.join(realDir, filename), realRoot)) {
      throw new Error("Resolved chat media path escapes mediaRoot");
    }
    try {
      await stat(fullPath);
    } catch {
      await writeFile(fullPath, bytes);
    }
    const relativePath = `${MEDIA_PREFIX}/${safeSession}/${filename}`;
    return {
      id: randomUUID(),
      name,
      mimeType: normMime,
      assetId: hash,
      relativePath,
      url: `/${relativePath}`,
      byteSize: bytes.byteLength,
    };
  }
}

/** Builds an isolated spawn env record purely from explicit inputs (zero `process.env` reads). */
export function buildIsolatedBashSpawnEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  deviceEnv: Readonly<Record<string, string | undefined>>,
  allowedKeys: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "COMSPEC", "SHELL"]) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) out[key] = val;
  }
  const allowSet = new Set(allowedKeys);
  for (const [key, val] of Object.entries(deviceEnv)) {
    if (allowSet.has(key) && typeof val === "string") out[key] = val;
  }
  return out;
}

export function createPersistedMessage(
  role: string,
  fields: Omit<PersistedChatMessage, "role" | "createdAt">,
  atMs = Date.now(),
): PersistedChatMessage {
  return {
    ...fields,
    role,
    createdAt: toIsoTimestampUtc(atMs),
    createdAtMs: atMs,
  };
}
