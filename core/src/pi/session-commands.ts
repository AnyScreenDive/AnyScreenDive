/** Declarative per-session command helpers (ZERO Pi SDK static imports, ZERO `process.env` reads). */

import { getSharedGlobalSessionIndex } from "./global-session-index.ts";
import {
  deleteSessionArtifacts,
  isValidSessionId,
  listSessionSummaries,
  normalizeThinkingLevel,
  readUiProjection,
  writeUiProjectionAtomic,
  type SessionSummaryItem,
} from "./session-persistence.ts";

export type { SessionSummaryItem };

export interface SessionCommandDescriptor {
  readonly type: "list_sessions" | "rename_session" | "delete_session" | "get_session";
  readonly sessionId?: string;
  readonly title?: string;
}

export interface SessionCommandTargets {
  readonly sessionDir: string;
  readonly mediaRoot: string;
  readonly onRemoveActive?: (sessionId: string) => Promise<void> | void;
}

export interface SessionCommandResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly sessions?: SessionSummaryItem[];
  readonly sessionId?: string;
  readonly title?: string;
  readonly removedFiles?: string[];
  readonly removedMediaDir?: string | null;
  readonly thinkingLevel?: string;
}

export async function dispatchSessionCommand(
  cmd: SessionCommandDescriptor,
  targets: SessionCommandTargets,
): Promise<SessionCommandResult> {
  switch (cmd.type) {
    case "list_sessions": {
      const sessions = await listSessionSummaries(targets.sessionDir);
      return { ok: true, sessions };
    }
    case "get_session": {
      if (!cmd.sessionId || !isValidSessionId(cmd.sessionId)) {
        return { ok: false, error: "Invalid sessionId" };
      }
      const proj = await readUiProjection(targets.sessionDir, cmd.sessionId);
      if (!proj) return { ok: false, error: `Session '${cmd.sessionId}' not found` };
      return {
        ok: true,
        sessionId: proj.sessionId,
        title: proj.title,
        thinkingLevel: normalizeThinkingLevel(proj.thinkingLevel),
      };
    }
    case "rename_session": {
      if (!cmd.sessionId || !isValidSessionId(cmd.sessionId)) {
        return { ok: false, error: "Invalid sessionId" };
      }
      const title = cmd.title?.trim() ?? "";
      if (!title) return { ok: false, error: "Title must be non-empty" };
      const proj = await readUiProjection(targets.sessionDir, cmd.sessionId);
      if (!proj) return { ok: false, error: `Session '${cmd.sessionId}' not found` };
      proj.title = title;
      proj.updatedAtMs = Date.now();
      await writeUiProjectionAtomic(targets.sessionDir, proj);
      getSharedGlobalSessionIndex(targets.sessionDir).invalidate(cmd.sessionId);
      return { ok: true, sessionId: cmd.sessionId, title };
    }
    case "delete_session": {
      if (!cmd.sessionId || !isValidSessionId(cmd.sessionId)) {
        return { ok: false, error: "Invalid sessionId" };
      }
      await targets.onRemoveActive?.(cmd.sessionId);
      const removed = await deleteSessionArtifacts({
        sessionDir: targets.sessionDir,
        mediaRoot: targets.mediaRoot,
        sessionId: cmd.sessionId,
      });
      getSharedGlobalSessionIndex(targets.sessionDir).invalidate(cmd.sessionId);
      return { ok: true, sessionId: cmd.sessionId, ...removed };
    }
  }
}
