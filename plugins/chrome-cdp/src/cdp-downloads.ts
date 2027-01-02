import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Client as CdpClient } from "chrome-remote-interface";
import { withCdpTimeout } from "./process-safety.ts";

export const MAX_DOWNLOAD_RECORDS = 20;
export const MAX_DIAGNOSTIC_DOWNLOADS = 5;
const MAX_SUGGESTED_FILENAME_CHARS = 120;

export type DownloadState = "inProgress" | "completed" | "canceled";

export interface DownloadRecord {
  readonly guid: string;
  readonly suggestedFilename: string;
  readonly url: string;
  readonly state: DownloadState;
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly savedPath?: string;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
}

export interface DownloadDiagnosticSummary {
  readonly suggestedFilename: string;
  readonly state: DownloadState;
  readonly receivedBytes: number;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "chrome";
}

function capText(value: unknown, max: number): string {
  const s = typeof value === "string" ? value.trim() : "";
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function normalizeDownloadState(value: unknown): DownloadState {
  if (value === "completed" || value === "canceled") return value;
  return "inProgress";
}

function toSafeByteCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

export function resolveDownloadDirTarget(deviceId: string, envDir?: string): { dir: string; owned: boolean } {
  const override = (envDir ?? process.env.ANYSCREENDIVE_CHROME_DOWNLOAD_DIR ?? "").trim();
  if (override) {
    const root = path.resolve(override);
    const seg = sanitizeSegment(deviceId);
    const dir = path.basename(root) === seg ? root : path.join(root, seg);
    return { dir, owned: false };
  }
  const suffix = crypto.randomBytes(6).toString("hex");
  return {
    dir: path.join(os.tmpdir(), "anyscreendive-downloads", `${sanitizeSegment(deviceId)}-${suffix}`),
    owned: true,
  };
}

export class CdpDownloadManager {
  private readonly deviceId: string;
  private readonly records: DownloadRecord[] = [];
  private dir: string | null = null;
  private owned = false;
  private ensurePromise: Promise<string> | null = null;

  constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  get downloadDir(): string | null {
    return this.dir;
  }

  get count(): number {
    return this.records.length;
  }

  async ensureDir(): Promise<string> {
    if (this.dir) return this.dir;
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = (async () => {
      const target = resolveDownloadDirTarget(this.deviceId);
      await fs.mkdir(target.dir, { recursive: true, mode: 0o700 });
      if (target.owned && process.platform !== "win32") {
        await fs.chmod(target.dir, 0o700).catch(() => {});
      }
      this.dir = target.dir;
      this.owned = target.owned;
      return target.dir;
    })().finally(() => {
      this.ensurePromise = null;
    });
    return this.ensurePromise;
  }

  async applyToClient(client: CdpClient): Promise<void> {
    const downloadPath = await this.ensureDir();
    const sendSetDownloadBehavior = () =>
      (client as unknown as { send(method: string, params: Record<string, unknown>): Promise<unknown> }).send(
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath, eventsEnabled: true },
      );
    await withCdpTimeout(sendSetDownloadBehavior(), 2_500, "Browser.setDownloadBehavior").catch(() => {});
  }

  recordWillBegin(params: Record<string, unknown>, nowMs = Date.now()): void {
    const guid = typeof params.guid === "string" ? params.guid.trim() : "";
    if (!guid) return;
    const suggestedFilename = typeof params.suggestedFilename === "string" ? params.suggestedFilename.trim() : "";
    const url = typeof params.url === "string" ? params.url.trim() : "";
    const safeGuid = path.basename(guid);
    const savedPath = this.dir && safeGuid && safeGuid !== "." && safeGuid !== ".."
      ? path.join(this.dir, safeGuid)
      : undefined;
    const idx = this.records.findIndex((r) => r.guid === guid);
    if (idx >= 0) {
      const prev = this.records[idx]!;
      this.records[idx] = {
        ...prev,
        suggestedFilename: suggestedFilename || prev.suggestedFilename,
        url: url || prev.url,
        savedPath: prev.savedPath ?? savedPath,
        updatedAtMs: nowMs,
      };
      return;
    }
    this.pushBounded({
      guid,
      suggestedFilename,
      url,
      state: "inProgress",
      receivedBytes: 0,
      totalBytes: 0,
      ...(savedPath ? { savedPath } : {}),
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
    });
  }

  recordProgress(params: Record<string, unknown>, nowMs = Date.now()): void {
    const guid = typeof params.guid === "string" ? params.guid.trim() : "";
    if (!guid) return;
    const state = normalizeDownloadState(params.state);
    const receivedBytes = toSafeByteCount(params.receivedBytes);
    const totalBytes = toSafeByteCount(params.totalBytes);
    const eventFilePath = typeof params.filePath === "string" && params.filePath.trim() ? params.filePath.trim() : undefined;
    const safeGuid = path.basename(guid);
    const fallbackPath = this.dir && safeGuid && safeGuid !== "." && safeGuid !== ".."
      ? path.join(this.dir, safeGuid)
      : undefined;
    const idx = this.records.findIndex((r) => r.guid === guid);
    if (idx >= 0) {
      const prev = this.records[idx]!;
      this.records[idx] = {
        ...prev,
        state,
        receivedBytes,
        totalBytes: totalBytes || prev.totalBytes,
        savedPath: eventFilePath ?? prev.savedPath ?? fallbackPath,
        updatedAtMs: nowMs,
      };
      return;
    }
    this.pushBounded({
      guid,
      suggestedFilename: "",
      url: "",
      state,
      receivedBytes,
      totalBytes,
      ...(eventFilePath || fallbackPath ? { savedPath: eventFilePath ?? fallbackPath } : {}),
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
    });
  }

  getRecords(): readonly DownloadRecord[] {
    return [...this.records];
  }

  getDiagnosticSummary(limit = MAX_DIAGNOSTIC_DOWNLOADS): DownloadDiagnosticSummary[] {
    const safeLimit = Math.max(0, Math.trunc(limit));
    if (safeLimit === 0) return [];
    return this.records.slice(-safeLimit).map((r) => ({
      suggestedFilename: capText(r.suggestedFilename, MAX_SUGGESTED_FILENAME_CHARS),
      state: r.state,
      receivedBytes: r.receivedBytes,
    }));
  }

  clear(): void {
    this.records.length = 0;
  }

  async cleanup(): Promise<void> {
    if (this.ensurePromise) {
      await this.ensurePromise.catch(() => {});
    }
    const dirToRemove = this.owned ? this.dir : null;
    this.dir = null;
    this.owned = false;
    this.records.length = 0;
    if (dirToRemove) {
      await fs.rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
    }
  }

  private pushBounded(entry: DownloadRecord): void {
    this.records.push(entry);
    if (this.records.length > MAX_DOWNLOAD_RECORDS) {
      this.records.splice(0, this.records.length - MAX_DOWNLOAD_RECORDS);
    }
  }
}
