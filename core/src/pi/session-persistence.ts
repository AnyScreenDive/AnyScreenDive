/**
 * Async Pi session persistence: JSONL primary store (tolerating truncated trailing half-lines),
 * atomic `.ui.json` projection via `write-file-atomic`, and linked `chat-media/` cleanup on delete.
 * ZERO Pi SDK imports, ZERO sync fs I/O, ZERO `process.env` access.
 */

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CHAT_MEDIA_URL_PREFIX,
  isSafeChatMediaRelativeUrl,
  PiThinkingLevelSchema,
  SESSION_ID_REGEX,
  toIsoTimestampUtc,
  type AgUiSurface,
  type ChatImageAttachment,
  type ChatToolCallItem,
  type ContextWindowState,
  type FollowUpQueueItem,
  type RunCard,
} from "@anyscreendive/protocol";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { getSharedGlobalSessionIndex, resolveSessionLocation } from "./global-session-index.ts";
import type { AskUserRequest } from "./pure-ask-user.ts";
import { normalizeRunCardAssetUrls } from "../skydive/run-card-urls.ts";

const MEDIA_PREFIX = CHAT_MEDIA_URL_PREFIX.slice(1, -1);
const LOOPBACK_MEDIA_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const PROJ_SUFFIX = ".ui.json";
const THINKING_LEVELS = new Set<string>(PiThinkingLevelSchema.options);
const SESSION_ID_RE = SESSION_ID_REGEX;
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
  readonly toolCalls?: Array<ChatToolCallItem & { stageIndex?: number | null; stageTotal?: number | null; phase?: string | null; precedingText?: string | null; startedAtMs?: number | null; finishedAtMs?: number | null }>;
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

const INLINE_BASE64_DATA_URL_RE = /^data:[^,]*;base64,/i;
export const OMITTED_INLINE_MEDIA_PLACEHOLDER = "[omitted-inline-media]";

function stripInlineDataUrl(value: unknown, replacement: string | null): string | null | undefined {
  if (typeof value !== "string" || !INLINE_BASE64_DATA_URL_RE.test(value.trim())) return undefined;
  return replacement;
}

/**
 * Pure projection trim for `?includeMedia=false`: strips inline base64 `toolCalls[].mediaUrl` and
 * `aguiSurfaces[].items[].imageUrl` while preserving message/toolCall/runCard/tokenUsage structure.
 */
export function stripInlineMediaFromMessages(
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage[] {
  return messages.map((message) => {
    let changed = false;
    let toolCalls = message.toolCalls;
    if (Array.isArray(message.toolCalls)) {
      toolCalls = message.toolCalls.map((tool) => {
        const stripped = stripInlineDataUrl(tool.mediaUrl, null);
        if (stripped === undefined) return tool;
        changed = true;
        return { ...tool, mediaUrl: stripped };
      });
    }
    let aguiSurfaces = message.aguiSurfaces;
    if (Array.isArray(message.aguiSurfaces)) {
      aguiSurfaces = message.aguiSurfaces.map((surface) => {
        const rec = surface as unknown as Record<string, unknown>;
        if (!Array.isArray(rec.items)) return surface;
        let surfaceChanged = false;
        const items = rec.items.map((item) => {
          const itemRec = asRec(item);
          if (!itemRec) return item;
          const stripped = stripInlineDataUrl(itemRec.imageUrl, OMITTED_INLINE_MEDIA_PLACEHOLDER);
          if (stripped === undefined) return item;
          surfaceChanged = true;
          return { ...itemRec, imageUrl: stripped };
        });
        if (!surfaceChanged) return surface;
        changed = true;
        return { ...rec, items } as unknown as AgUiSurface;
      });
    }
    if (!changed) return message;
    return {
      ...message,
      ...(toolCalls ? { toolCalls } : {}),
      ...(aguiSurfaces ? { aguiSurfaces } : {}),
    };
  });
}

/** Normalizes persisted message run cards (terminal flag + run-relative frame URLs) for all replay entry points. */
export function normalizePersistedRunCards(
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage[] {
  let any = false;
  const out = messages.map((message) => {
    let changed = false;
    let runCard = message.runCard;
    if (runCard) {
      runCard = normalizeRunCardAssetUrls(runCard);
      changed = true;
    }
    let toolCalls = message.toolCalls;
    if (Array.isArray(message.toolCalls)) {
      let toolsChanged = false;
      toolCalls = message.toolCalls.map((tool) => {
        if (!tool.runCard) return tool;
        toolsChanged = true;
        return { ...tool, runCard: normalizeRunCardAssetUrls(tool.runCard) };
      });
      if (toolsChanged) changed = true;
    }
    if (!changed) return message;
    any = true;
    return { ...message, ...(runCard !== undefined ? { runCard } : {}), ...(toolCalls ? { toolCalls } : {}) };
  });
  return any ? out : [...messages];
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
  jsonlPath?: string | null;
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
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(sessionDir, `${projection.sessionId}${PROJ_SUFFIX}`);
  const payload: PiSessionUIProjection = {
    ...projection,
    schemaVersion: 2,
    updatedAtMs: projection.updatedAtMs || Date.now(),
  };
  await writeFileAtomic(targetPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  getSharedGlobalSessionIndex(sessionDir).invalidate(projection.sessionId);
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
    if (!rec || rec.sessionId !== sessionId) return null;
    const proj = rec as unknown as PiSessionUIProjection;
    if (Array.isArray(proj.messages)) proj.messages = normalizePersistedRunCards(proj.messages);
    return proj;
  } catch {
    return null;
  }
}

/** Reads the projection for the same session location selected by the global listing. */
export async function readIndexedUiProjection(
  piSessionsDir: string,
  sessionId: string,
): Promise<PiSessionUIProjection | null> {
  const location = await resolveSessionLocation(piSessionsDir, sessionId);
  if (!location) return null;
  try {
    const [root, file] = await Promise.all([realpath(piSessionsDir), realpath(location.projectionPath)]);
    if (!isPathInsideDir(file, root) || path.basename(file) !== `${sessionId}${PROJ_SUFFIX}`) return null;
    if (!(await lstat(location.projectionPath)).isFile()) return null;
    return await readUiProjection(path.dirname(file), sessionId);
  } catch {
    return null;
  }
}

export async function listSessionSummaries(sessionDir: string): Promise<SessionSummaryItem[]> {
  const targetDir = path.resolve(sessionDir);
  const all = await getSharedGlobalSessionIndex(sessionDir).scan();
  return all
    .filter((item) => path.resolve(item.sessionDir) === targetDir)
    .map((item) => ({
      sessionId: item.sessionId,
      title: item.title,
      createdAtMs: item.createdAtMs,
      updatedAtMs: item.updatedAtMs,
      messageCount: item.messageCount,
      modelId: item.modelId,
      thinkingLevel: item.thinkingLevel,
    }))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/**
 * Deletes a session's `.ui.json`, `.jsonl` primary log(s) (including Pi UUID `jsonlPath`),
 * and any linked `chat-media/<sessionId>/` folder.
 */
export async function deleteSessionArtifacts(opts: {
  sessionDir: string;
  mediaRoot: string;
  sessionId: string;
  jsonlPath?: string | null;
}): Promise<{ removedFiles: string[]; removedMediaDir: string | null }> {
  if (!isValidSessionId(opts.sessionId)) {
    throw new Error(`Invalid sessionId: ${opts.sessionId}`);
  }
  const existingProj = await readUiProjection(opts.sessionDir, opts.sessionId);
  const linkedJsonl = opts.jsonlPath ?? existingProj?.jsonlPath ?? null;
  const removedFiles: string[] = [];
  const candidates = [
    path.join(opts.sessionDir, `${opts.sessionId}${PROJ_SUFFIX}`),
    path.join(opts.sessionDir, `${opts.sessionId}.jsonl`),
    ...(linkedJsonl ? [linkedJsonl] : []),
  ];
  for (const file of new Set(candidates)) {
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
      const info = await lstat(sessionMediaDir);
      if (!info.isSymbolicLink() && info.isDirectory()) {
        await rm(sessionMediaDir, { recursive: true, force: true });
        removedMediaDir = sessionMediaDir;
      }
    } catch {
      // ignore missing media folder
    }
  }
  getSharedGlobalSessionIndex(opts.sessionDir).invalidate(opts.sessionId);
  return { removedFiles, removedMediaDir };
}

export interface JsonlEntriesSummary {
  readonly entryCount: number;
  readonly messageCount: number;
  readonly firstUserPrompt: string;
  readonly leafId: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
}

/** Walks a Pi JSONL entry branch from `leafId` back to root, returning root-to-leaf order with cycle protection. */
export function walkEntryBranch(
  entries: ReadonlyArray<Record<string, unknown>>,
  leafId?: string | null,
): Record<string, unknown>[] {
  if (!entries.length) return [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  let cursor: Record<string, unknown> | undefined;
  if (typeof leafId === "string" && leafId) {
    cursor = byId.get(leafId);
    if (!cursor) return [];
  } else {
    cursor = entries.at(-1);
    if (!cursor) return [];
    if (typeof cursor.id !== "string" && typeof cursor.parentId !== "string") {
      return [...entries];
    }
  }
  const chain: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  while (cursor) {
    const id = typeof cursor.id === "string" ? cursor.id : null;
    if (id) {
      if (visited.has(id)) break;
      visited.add(id);
    }
    chain.push(cursor);
    const parentId: string | null =
      typeof cursor.parentId === "string" && cursor.parentId ? cursor.parentId : null;
    cursor = parentId ? byId.get(parentId) : undefined;
  }
  return chain.reverse();
}

function extractEntryText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    const rec = asRec(block);
    if (rec?.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      return rec.text.trim();
    }
  }
  return "";
}

/** Computes a lightweight pure summary across parsed JSONL session entries. */
export function summarizeJsonlEntries(entries: ReadonlyArray<Record<string, unknown>>): JsonlEntriesSummary {
  let messageCount = 0;
  let firstUserPrompt = "";
  let modelId: string | null = null;
  let thinkingLevel: string | null = null;
  let leafId: string | null = null;

  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id) leafId = entry.id;
    const type = entry.type;
    if (type === "model_change") {
      const m = typeof entry.modelId === "string" ? entry.modelId : typeof entry.model === "string" ? entry.model : "";
      if (m.trim()) modelId = m.trim();
    } else if (type === "thinking_level_change") {
      if (typeof entry.thinkingLevel === "string" && entry.thinkingLevel.trim()) {
        thinkingLevel = normalizeThinkingLevel(entry.thinkingLevel, entry.thinkingLevel.trim());
      }
    } else if (type === "message") {
      messageCount += 1;
      const msg = asRec(entry.message);
      if (!firstUserPrompt && msg?.role === "user") {
        firstUserPrompt = extractEntryText(msg.content);
      }
      if (typeof msg?.model === "string" && msg.model.trim()) {
        modelId = msg.model.trim();
      }
    }
  }

  return { entryCount: entries.length, messageCount, firstUserPrompt, leafId, modelId, thinkingLevel };
}

export interface DebouncedProjectionWriterOptions<T> {
  readonly debounceMs?: number;
  readonly write: (value: T) => Promise<unknown>;
  readonly onError?: (err: unknown) => void;
}

/** Coalescing debounced writer backed by a serial `p-queue` (`concurrency: 1`) and `unref()` timer. */
export class DebouncedProjectionWriter<T> {
  private readonly debounceMs: number;
  private readonly writeFn: (value: T) => Promise<unknown>;
  private readonly onError?: (err: unknown) => void;
  private readonly queue = new PQueue({ concurrency: 1 });
  private timer: NodeJS.Timeout | null = null;
  private pending: T | undefined;
  private hasPending = false;
  private disposed = false;

  constructor(opts: DebouncedProjectionWriterOptions<T>) {
    this.debounceMs = Math.max(0, opts.debounceMs ?? 120);
    this.writeFn = opts.write;
    this.onError = opts.onError;
  }

  schedule(value: T): void {
    if (this.disposed) return;
    this.pending = value;
    this.hasPending = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((err) => this.onError?.(err));
    }, this.debounceMs);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.hasPending) {
      await this.queue.onIdle();
      return;
    }
    const value = this.pending as T;
    this.pending = undefined;
    this.hasPending = false;
    await this.queue.add(async () => {
      await this.writeFn(value);
    });
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = undefined;
    this.hasPending = false;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.flush();
  }
}

export interface ChatMediaAssetStoreOptions {
  readonly hashLength?: number;
}

export class ChatMediaAssetStore {
  readonly mediaRoot: string;
  private readonly hashLength: number;

  constructor(mediaRoot: string, opts: ChatMediaAssetStoreOptions = {}) {
    this.mediaRoot = path.resolve(mediaRoot);
    this.hashLength = Math.max(8, Math.min(64, Math.trunc(opts.hashLength ?? 24)));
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
    let relativeUrl = "";
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        if (u.username || u.password) return null;
        const isAllowedOrigin =
          u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK_MEDIA_HOSTS.has(u.hostname.toLowerCase()));
        if (!isAllowedOrigin) return null;
        relativeUrl = decodeURIComponent(u.pathname);
      } catch {
        return null;
      }
    } else if (trimmed.startsWith(CHAT_MEDIA_URL_PREFIX)) {
      relativeUrl = trimmed;
    } else if (trimmed.startsWith(`${MEDIA_PREFIX}/`)) {
      relativeUrl = `/${trimmed}`;
    } else {
      return null;
    }
    if (!isSafeChatMediaRelativeUrl(relativeUrl)) return null;
    const parts = relativeUrl.slice(1).split("/");
    return parts.length === 3 && parts[0] === MEDIA_PREFIX && isSafeSegment(parts[1]!) && isSafeSegment(parts[2]!)
      ? `${MEDIA_PREFIX}/${parts[1]}/${parts[2]}`
      : null;
  }

  sessionDir(sessionId: string): string {
    return path.join(this.mediaRoot, ChatMediaAssetStore.sanitizeSessionComponent(sessionId));
  }

  computeImageAssetRef(
    sessionId: string,
    bytes: Uint8Array,
    mimeType: string,
  ): {
    readonly normMime: string;
    readonly safeSession: string;
    readonly hash: string;
    readonly filename: string;
    readonly relativePath: string;
    readonly url: string;
  } {
    const normMime = ChatMediaAssetStore.normalizedMimeType(mimeType);
    const ext = MIME_EXT[normMime] ?? "jpg";
    const safeSession = ChatMediaAssetStore.sanitizeSessionComponent(sessionId);
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, this.hashLength);
    const filename = `${hash}.${ext}`;
    const relativePath = `${MEDIA_PREFIX}/${safeSession}/${filename}`;
    return { normMime, safeSession, hash, filename, relativePath, url: `${CHAT_MEDIA_URL_PREFIX}${safeSession}/${filename}` };
  }

  async putImage(
    sessionId: string,
    bytes: Uint8Array,
    mimeType: string,
    name = "image",
  ): Promise<ChatImageAttachment> {
    const { normMime, safeSession, hash, filename, relativePath, url } = this.computeImageAssetRef(
      sessionId,
      bytes,
      mimeType,
    );
    const rootInfo = await lstat(this.mediaRoot).catch((err: NodeJS.ErrnoException) =>
      err.code === "ENOENT" ? null : Promise.reject(err),
    );
    if (rootInfo?.isSymbolicLink()) {
      throw new Error("Refusing to write chat media through symlinked mediaRoot");
    }
    await mkdir(this.mediaRoot, { recursive: true, mode: 0o700 });
    const dir = path.join(this.mediaRoot, safeSession);
    const dirInfo = await lstat(dir).catch((err: NodeJS.ErrnoException) =>
      err.code === "ENOENT" ? null : Promise.reject(err),
    );
    if (dirInfo?.isSymbolicLink()) {
      throw new Error("Refusing to write chat media into symlinked session directory");
    }
    if (dirInfo && !dirInfo.isDirectory()) {
      throw new Error("Chat media session path is not a directory");
    }
    if (!dirInfo) {
      await mkdir(dir, { recursive: false, mode: 0o700 }).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
        const raced = await lstat(dir);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new Error("Refusing to write chat media into symlinked session directory");
        }
      });
    }
    const fullPath = path.join(dir, filename);
    const realRoot = await realpath(this.mediaRoot);
    const realDir = await realpath(dir);
    if (!isPathInsideDir(path.join(realDir, filename), realRoot)) {
      throw new Error("Resolved chat media path escapes mediaRoot");
    }
    const targetInfo = await lstat(fullPath).catch((err: NodeJS.ErrnoException) =>
      err.code === "ENOENT" ? null : Promise.reject(err),
    );
    if (targetInfo) {
      if (targetInfo.isSymbolicLink()) {
        throw new Error("Refusing to write chat media to symlink target");
      }
      if (!targetInfo.isFile()) {
        throw new Error("Chat media target path is not a regular file");
      }
    } else {
      try {
        await writeFile(fullPath, bytes, { mode: 0o600, flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const raced = await lstat(fullPath);
        if (raced.isSymbolicLink() || !raced.isFile()) {
          throw new Error("Refusing to write chat media to symlink target");
        }
      }
    }
    return {
      id: randomUUID(),
      name,
      mimeType: normMime,
      assetId: hash,
      relativePath,
      url,
      byteSize: bytes.byteLength,
    };
  }
}

const STRIPPED_BASH_ENV_KEYS = new Set([
  "ANYSCREENDIVE_TOKEN",
  "ANYSCREENDIVE_CORE_TOKEN",
  "ANYSCREENDIVE_OSP_TOKEN",
]);

/** Builds an isolated spawn env record purely from explicit inputs (zero `process.env` reads). */
export function buildIsolatedBashSpawnEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  deviceEnv: Readonly<Record<string, string | undefined>>,
  allowedKeys: readonly string[],
  extraEnv?: Readonly<Record<string, string | undefined>> | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "COMSPEC", "SHELL"]) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) out[key] = val;
  }
  const allowSet = new Set(allowedKeys);
  for (const [key, val] of Object.entries(deviceEnv)) {
    if (allowSet.has(key) && !STRIPPED_BASH_ENV_KEYS.has(key) && typeof val === "string") out[key] = val;
  }
  if (extraEnv) {
    let pathPrefix = "";
    for (const [key, val] of Object.entries(extraEnv)) {
      if (STRIPPED_BASH_ENV_KEYS.has(key) || typeof val !== "string" || val.length === 0) continue;
      if (key === "PATH_PREFIX") { pathPrefix = val; continue; }
      out[key] = val;
    }
    if (out.SKYDIVE_PYTHON) {
      out.PYTHONDONTWRITEBYTECODE = "1";
      out.PYTHONNOUSERSITE = "1";
      out.PYTHONUTF8 = "1";
    }
    if (pathPrefix) {
      const merged = [...new Set([...pathPrefix.split(path.delimiter), ...(out.PATH ?? out.Path ?? "").split(path.delimiter)].map((s) => s.trim()).filter(Boolean))].join(path.delimiter);
      out.PATH = merged;
      if (out.Path !== undefined) out.Path = merged;
    }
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
