/**
 * Cross-device Pi session index with incremental `(mtimeMs, size)` cache.
 * ZERO Pi SDK imports, ZERO sync fs I/O, ZERO `process.env` reads.
 */

import type { Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import type { PlatformKind } from "@anyscreendive/protocol";
import { fileExists, readJsonFile } from "../shared/utils.ts";
import {
  isPathInsideDir,
  isValidSessionId,
  normalizeThinkingLevel,
  readJsonlFileTolerant,
  type PiSessionUIProjection,
  type SessionSummaryItem,
} from "./session-persistence.ts";

export const GLOBAL_SESSIONS_SUBDIR = "_global";
export const globalSessionsDir = (piSessionsRoot: string): string =>
  path.join(piSessionsRoot, GLOBAL_SESSIONS_SUBDIR);

export interface GlobalSessionSummaryItem extends SessionSummaryItem {
  readonly pluginId?: string;
  readonly deviceId: string;
  readonly platform: PlatformKind;
  readonly deviceLabel: string;
  readonly sessionDir: string;
  readonly jsonlPath: string | null;
  readonly projectionPath: string;
  readonly hasProjection: boolean;
  readonly lastOutcome: string | null;
  readonly meta?: Record<string, unknown>;
}

export interface SessionMetaExtractInput {
  readonly proj: PiSessionUIProjection | null;
  readonly jsonlHeader: Record<string, unknown> | null;
  readonly jsonlPath: string | null;
  readonly subdirName: string;
  readonly sessionId: string;
}

export type ExtractedSessionMeta = Partial<
  Pick<
    GlobalSessionSummaryItem,
    "pluginId" | "deviceId" | "platform" | "deviceLabel" | "title" | "modelId" | "thinkingLevel" | "lastOutcome" | "meta"
  >
>;

export interface GlobalSessionIndexOptions {
  readonly extractMeta?: (input: SessionMetaExtractInput) => ExtractedSessionMeta | null | undefined;
  readonly matchFilter?: (item: GlobalSessionSummaryItem, opts: GlobalSessionListOptions) => boolean;
}

export interface ResolvedSessionLocation {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly jsonlPath: string | null;
  readonly projectionPath: string;
  readonly pluginId?: string;
  readonly deviceId: string;
  readonly platform: PlatformKind;
  readonly deviceLabel: string;
}

export interface GlobalSessionListOptions {
  readonly defaultModelId?: string;
  readonly defaultThinkingLevel?: string;
  readonly platform?: string;
  readonly pluginId?: string;
  readonly deviceId?: string;
  readonly q?: string;
  readonly matchFilter?: (item: GlobalSessionSummaryItem) => boolean;
}

interface StatEntry {
  readonly dir: string;
  readonly subdirName: string;
  readonly name: string;
  readonly fullPath: string;
  readonly isJsonl: boolean;
  readonly mtimeMs: number;
  readonly size: number;
}

interface GroupCandidate {
  readonly dir: string;
  readonly subdirName: string;
  readonly sessionId: string;
  jsonl: StatEntry | null;
  proj: StatEntry | null;
}

interface CachedEntry {
  readonly dir: string;
  readonly jsonlPath: string | null;
  readonly boundJsonlPath: string | null;
  readonly jsonlMtimeMs: number;
  readonly jsonlSize: number;
  readonly projPath: string;
  readonly projMtimeMs: number;
  readonly projSize: number;
  readonly summary: GlobalSessionSummaryItem;
}

const PROJ_SUFFIX = ".ui.json";
const TS_JSONL_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_(.+)\.jsonl$/i;
const DEFAULT_HEADER_SCAN_BYTES = 64 * 1024;
const ASK_USER_REPLY_TITLE_RE = /^(?:user answered\s*:|用户回复\s*[：:])/i;

export function isAskUserReplyText(text: string | null | undefined): boolean {
  return typeof text === "string" && ASK_USER_REPLY_TITLE_RE.test(text.trim());
}

/** Reads and parses only the first non-empty JSONL line within a bounded byte window. */
export async function scanJsonlHeader(
  filePath: string,
  maxBytes = DEFAULT_HEADER_SCAN_BYTES,
): Promise<Record<string, unknown> | null> {
  const limit = Math.max(256, Math.trunc(maxBytes));
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(limit);
    const { bytesRead } = await handle.read(buf, 0, limit, 0);
    if (bytesRead <= 0) return null;
    const text = buf.subarray(0, bytesRead).toString("utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parsed: unknown = JSON.parse(line);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function extractJsonlSessionId(fileName: string): string | null {
  const match = TS_JSONL_RE.exec(fileName);
  if (match?.[1] && isValidSessionId(match[1])) return match[1];
  const base = path.basename(fileName, ".jsonl");
  return isValidSessionId(base) ? base : null;
}

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        const text = (block as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) return text;
      }
    }
  }
  return "";
}

function extractLastOutcome(proj: PiSessionUIProjection | null): string | null {
  const msgs = proj?.messages;
  if (!Array.isArray(msgs)) return null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    const outcome =
      msg?.runCard?.outcome ??
      msg?.toolCalls?.findLast((tc) => tc.runCard?.outcome)?.runCard?.outcome ??
      null;
    if (outcome) return outcome;
  }
  return null;
}

export class GlobalSessionIndex {
  readonly piSessionsRoot: string;
  private readonly opts: GlobalSessionIndexOptions;
  private readonly cache = new Map<string, CachedEntry>();
  private readonly bySessionId = new Map<string, GlobalSessionSummaryItem>();
  private readonly dirtyKeys = new Set<string>();
  private hasScanned = false;
  private generation = 0;
  private scanInFlight: Promise<GlobalSessionSummaryItem[]> | null = null;

  constructor(piSessionsRoot: string, opts: GlobalSessionIndexOptions = {}) {
    this.piSessionsRoot = path.resolve(piSessionsRoot);
    this.opts = opts;
  }

  invalidate(sessionId?: string): void {
    this.generation += 1;
    this.scanInFlight = null;
    if (sessionId) {
      this.bySessionId.delete(sessionId);
      for (const key of this.cache.keys()) {
        if (key.endsWith(`\0${sessionId}`)) {
          this.cache.delete(key);
          this.dirtyKeys.add(key);
        }
      }
    } else {
      this.cache.clear();
      this.bySessionId.clear();
      this.dirtyKeys.clear();
      this.hasScanned = false;
    }
  }

  private async listTargetDirs(): Promise<Array<{ dir: string; subdirName: string }>> {
    const out: Array<{ dir: string; subdirName: string }> = [{ dir: this.piSessionsRoot, subdirName: "" }];
    let entries: Dirent[];
    try {
      entries = await readdir(this.piSessionsRoot, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith("_inline-skills")) continue;
      out.push({ dir: path.join(this.piSessionsRoot, ent.name), subdirName: ent.name });
    }
    return out;
  }

  private async buildSummary(cand: GroupCandidate): Promise<CachedEntry | null> {
    const projPath = cand.proj?.fullPath ?? path.join(cand.dir, `${cand.sessionId}${PROJ_SUFFIX}`);
    const proj = cand.proj ? await readJsonFile<PiSessionUIProjection>(projPath) : null;
    const jsonlRes = cand.jsonl && !proj ? await readJsonlFileTolerant(cand.jsonl.fullPath) : null;
    const jsonlHeader =
      this.opts.extractMeta && cand.jsonl
        ? (jsonlRes ? (jsonlRes.entries[0] ?? null) : await scanJsonlHeader(cand.jsonl.fullPath))
        : null;
    const extracted = this.opts.extractMeta?.({
      proj,
      jsonlHeader,
      jsonlPath: cand.jsonl?.fullPath ?? null,
      subdirName: cand.subdirName,
      sessionId: cand.sessionId,
    });

    const firstUser = proj?.messages?.find((m) => m.role === "user" && typeof m.text === "string" && m.text.trim());
    const firstRealUser = proj?.messages?.find(
      (m) => m.role === "user" && typeof m.text === "string" && m.text.trim() && !isAskUserReplyText(m.text),
    );
    const jsonlMsgs = jsonlRes?.entries.filter((e) => e.type === "message") ?? [];
    const fallbackTitle =
      jsonlMsgs.map((e) => extractMessageText(e.message)).find((t) => t.trim() && !isAskUserReplyText(t)) ||
      extractMessageText(jsonlMsgs[0]?.message);
    const extractedTitle = typeof extracted?.title === "string" ? extracted.title.trim() : "";
    const projTitle = typeof proj?.title === "string" ? proj.title.trim() : "";
    const realUserTitle = typeof firstRealUser?.text === "string" ? firstRealUser.text.trim() : "";
    const anyUserTitle = typeof firstUser?.text === "string" ? firstUser.text.trim() : "";
    const pickNonAsk = (val: string) => (val && !isAskUserReplyText(val) ? val : "");
    const title = (
      pickNonAsk(extractedTitle) ||
      pickNonAsk(projTitle) ||
      realUserTitle ||
      pickNonAsk(fallbackTitle) ||
      extractedTitle ||
      projTitle ||
      anyUserTitle ||
      fallbackTitle ||
      cand.sessionId
    )
      .trim()
      .slice(0, 80);

    const updatedAtMs = Math.max(cand.proj?.mtimeMs ?? 0, cand.jsonl?.mtimeMs ?? 0, proj?.updatedAtMs ?? 0);
    const createdAtMs = proj?.messages?.[0]?.createdAtMs ?? updatedAtMs;
    const pluginId = extracted?.pluginId ?? proj?.pluginId;
    const deviceId = extracted?.deviceId || proj?.deviceId || cand.subdirName || "unknown";
    const platform: PlatformKind = extracted?.platform || (proj?.platform as PlatformKind | undefined) || "desktop";
    const deviceLabel = extracted?.deviceLabel || proj?.deviceLabel || deviceId;

    const summary: GlobalSessionSummaryItem = {
      sessionId: cand.sessionId,
      title,
      createdAtMs,
      updatedAtMs,
      messageCount: proj?.messages?.length ?? jsonlRes?.entries.length ?? 0,
      modelId: extracted?.modelId ?? proj?.modelId ?? "",
      thinkingLevel: extracted?.thinkingLevel ?? proj?.thinkingLevel ?? "high",
      ...(pluginId ? { pluginId } : {}),
      deviceId,
      platform,
      deviceLabel,
      sessionDir: cand.dir,
      jsonlPath: cand.jsonl?.fullPath ?? null,
      projectionPath: projPath,
      hasProjection: cand.proj !== null,
      lastOutcome: extracted?.lastOutcome !== undefined ? extracted.lastOutcome : extractLastOutcome(proj),
      ...(extracted?.meta ? { meta: extracted.meta } : {}),
    };
    return {
      dir: cand.dir,
      jsonlPath: cand.jsonl?.fullPath ?? null,
      boundJsonlPath: typeof proj?.jsonlPath === "string" && proj.jsonlPath.trim() ? proj.jsonlPath.trim() : null,
      jsonlMtimeMs: cand.jsonl?.mtimeMs ?? -1,
      jsonlSize: cand.jsonl?.size ?? -1,
      projPath,
      projMtimeMs: cand.proj?.mtimeMs ?? -1,
      projSize: cand.proj?.size ?? -1,
      summary,
    };
  }

  scan(): Promise<GlobalSessionSummaryItem[]> {
    if (!this.scanInFlight) {
      const scan = this.scanDirectories().finally(() => {
        if (this.scanInFlight === scan) this.scanInFlight = null;
      });
      this.scanInFlight = scan;
    }
    return this.scanInFlight;
  }

  private async scanDirectories(): Promise<GlobalSessionSummaryItem[]> {
    const gen = ++this.generation;
    const dirtySnapshot = new Set(this.dirtyKeys);
    const dirs = await this.listTargetDirs();
    const groups = new Map<string, GroupCandidate>();
    const projEntries: Array<{ targetDir: string; subdirName: string; sessionId: string; entry: StatEntry }> = [];
    const jsonlEntries: StatEntry[] = [];

    for (const target of dirs) {
      let names: string[];
      try {
        names = await readdir(target.dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const isProj = name.endsWith(PROJ_SUFFIX);
        const isJsonl = name.endsWith(".jsonl");
        if (!isProj && !isJsonl) continue;
        const fullPath = path.join(target.dir, name);
        const info = await lstat(fullPath).catch(() => null);
        if (!info?.isFile()) continue;
        const statEntry: StatEntry = {
          dir: target.dir,
          subdirName: target.subdirName,
          name,
          fullPath,
          isJsonl,
          mtimeMs: info.mtimeMs,
          size: info.size,
        };
        if (isProj) {
          const sessionId = name.slice(0, -PROJ_SUFFIX.length);
          if (!isValidSessionId(sessionId)) continue;
          projEntries.push({ targetDir: target.dir, subdirName: target.subdirName, sessionId, entry: statEntry });
        } else {
          jsonlEntries.push(statEntry);
        }
      }
    }

    // First pass: register `.ui.json` projections and collect bound `jsonlPath` mappings
    // (canonical path + per-dir basename) so Pi UUID `.jsonl` files merge into their owning `sess-*` entry.
    const byJsonlResolved = new Map<string, string>();
    const byJsonlBase = new Map<string, string>();
    const byJsonlAnyBase = new Map<string, string>();
    for (const item of projEntries) {
      const key = `${item.targetDir}\0${item.sessionId}`;
      groups.set(key, {
        dir: item.targetDir,
        subdirName: item.subdirName,
        sessionId: item.sessionId,
        jsonl: null,
        proj: item.entry,
      });
      const cached = this.cache.get(key);
      let boundJsonlPath: string | null;
      if (
        cached &&
        cached.projPath === item.entry.fullPath &&
        cached.projMtimeMs === item.entry.mtimeMs &&
        cached.projSize === item.entry.size
      ) {
        boundJsonlPath = cached.boundJsonlPath;
      } else {
        const proj = await readJsonFile<PiSessionUIProjection>(item.entry.fullPath);
        boundJsonlPath =
          typeof proj?.jsonlPath === "string" && proj.jsonlPath.trim() ? proj.jsonlPath.trim() : null;
      }
      if (boundJsonlPath) {
        byJsonlResolved.set(path.resolve(boundJsonlPath), key);
        const base = path.basename(boundJsonlPath);
        byJsonlBase.set(`${item.targetDir}\0${base}`, key);
        if (!byJsonlAnyBase.has(base)) byJsonlAnyBase.set(base, key);
      }
    }

    // Second pass: merge `.jsonl` entries into their owning projection group when bound.
    for (const statEntry of jsonlEntries) {
      const boundKey =
        byJsonlResolved.get(path.resolve(statEntry.fullPath)) ??
        byJsonlBase.get(`${statEntry.dir}\0${statEntry.name}`) ??
        byJsonlAnyBase.get(statEntry.name);
      let group: GroupCandidate | undefined;
      if (boundKey) {
        group = groups.get(boundKey);
      } else {
        const sessionId = extractJsonlSessionId(statEntry.name);
        if (!sessionId || !isValidSessionId(sessionId)) continue;
        const key = `${statEntry.dir}\0${sessionId}`;
        group = groups.get(key);
        if (!group) {
          group = { dir: statEntry.dir, subdirName: statEntry.subdirName, sessionId, jsonl: null, proj: null };
          groups.set(key, group);
        }
      }
      if (group && (!group.jsonl || group.jsonl.mtimeMs <= statEntry.mtimeMs)) {
        group.jsonl = statEntry;
      }
    }

    const seenKeys = new Set<string>();
    const results: GlobalSessionSummaryItem[] = [];
    for (const [key, cand] of groups.entries()) {
      const cached = this.cache.get(key);
      const projPath = cand.proj?.fullPath ?? path.join(cand.dir, `${cand.sessionId}${PROJ_SUFFIX}`);
      if (
        cached &&
        cached.jsonlPath === (cand.jsonl?.fullPath ?? null) &&
        cached.jsonlMtimeMs === (cand.jsonl?.mtimeMs ?? -1) &&
        cached.jsonlSize === (cand.jsonl?.size ?? -1) &&
        cached.projPath === projPath &&
        cached.projMtimeMs === (cand.proj?.mtimeMs ?? -1) &&
        cached.projSize === (cand.proj?.size ?? -1)
      ) {
        seenKeys.add(key);
        results.push(cached.summary);
        continue;
      }
      const built = await this.buildSummary(cand);
      if (!built) continue;
      seenKeys.add(key);
      if (gen === this.generation && (!this.dirtyKeys.has(key) || dirtySnapshot.has(key))) {
        this.cache.set(key, built);
        this.dirtyKeys.delete(key);
      }
      results.push(built.summary);
    }

    const deduped = new Map<string, GlobalSessionSummaryItem>();
    for (const item of results) {
      const prev = deduped.get(item.sessionId);
      if (!prev || item.updatedAtMs > prev.updatedAtMs) deduped.set(item.sessionId, item);
    }
    if (gen === this.generation) {
      for (const key of this.cache.keys()) if (!seenKeys.has(key)) this.cache.delete(key);
      this.bySessionId.clear();
      for (const [id, item] of deduped.entries()) this.bySessionId.set(id, item);
      this.hasScanned = true;
    }
    return [...deduped.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.sessionId.localeCompare(a.sessionId));
  }

  async listAll(opts: GlobalSessionListOptions = {}): Promise<GlobalSessionSummaryItem[]> {
    const raw = await this.scan();
    const defModel = opts.defaultModelId ?? "";
    const defThink = normalizeThinkingLevel(opts.defaultThinkingLevel ?? "high", "high");
    const q = opts.q?.trim().toLowerCase() ?? "";
    return raw
      .filter((s) => {
        if (opts.platform && s.platform !== opts.platform) return false;
        if (opts.pluginId && s.pluginId !== opts.pluginId) return false;
        if (opts.deviceId && s.deviceId !== opts.deviceId) return false;
        if (q && !`${s.title}\n${s.deviceLabel}\n${s.deviceId}\n${s.sessionId}\n${s.platform}`.toLowerCase().includes(q)) {
          return false;
        }
        if (this.opts.matchFilter && !this.opts.matchFilter(s, opts)) return false;
        if (opts.matchFilter && !opts.matchFilter(s)) return false;
        return true;
      })
      .map((s) => ({
        ...s,
        modelId: s.modelId || defModel,
        thinkingLevel: normalizeThinkingLevel(s.thinkingLevel || defThink, defThink),
      }));
  }

  async resolveLocation(sessionId: string): Promise<ResolvedSessionLocation | null> {
    if (!isValidSessionId(sessionId)) return null;
    let hit = this.hasScanned ? (this.bySessionId.get(sessionId) ?? null) : null;
    if (!hit || (hit.jsonlPath && !(await fileExists(hit.jsonlPath)))) {
      await this.scan();
      hit = this.bySessionId.get(sessionId) ?? null;
    }
    if (!hit) return null;
    if (!isPathInsideDir(hit.projectionPath, this.piSessionsRoot) && path.dirname(hit.projectionPath) !== this.piSessionsRoot) {
      return null;
    }
    return {
      sessionId: hit.sessionId,
      sessionDir: hit.sessionDir,
      jsonlPath: hit.jsonlPath,
      projectionPath: hit.projectionPath,
      ...(hit.pluginId ? { pluginId: hit.pluginId } : {}),
      deviceId: hit.deviceId,
      platform: hit.platform,
      deviceLabel: hit.deviceLabel,
    };
  }
}

const sharedIndexes = new Map<string, GlobalSessionIndex>();

export function getSharedGlobalSessionIndex(piSessionsRoot: string): GlobalSessionIndex {
  const key = path.resolve(piSessionsRoot);
  let idx = sharedIndexes.get(key);
  if (!idx) {
    idx = new GlobalSessionIndex(key);
    sharedIndexes.set(key, idx);
  }
  return idx;
}

export function resolveSessionLocation(
  piSessionsRoot: string,
  sessionId: string,
): Promise<ResolvedSessionLocation | null> {
  if (!piSessionsRoot || !isValidSessionId(sessionId)) return Promise.resolve(null);
  return getSharedGlobalSessionIndex(piSessionsRoot).resolveLocation(sessionId);
}
