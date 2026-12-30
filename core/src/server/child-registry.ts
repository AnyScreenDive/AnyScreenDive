import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import PQueue from "p-queue";
import treeKill from "tree-kill";
import writeFileAtomic from "write-file-atomic";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";

export interface TrackedProcessEntry {
  readonly kind: string;
  readonly pid: number;
  readonly pgid?: number;
  readonly startToken: string;
  readonly cmdHash: string;
  readonly registeredAt: string;
}

export interface TrackedAdbForwardEntry {
  readonly kind: "adb-forward";
  readonly serial: string;
  readonly port: number;
  readonly registeredAt: string;
}

export type TrackedChildEntry = TrackedProcessEntry | TrackedAdbForwardEntry;

export interface SpawnShardFile {
  readonly ownerPid: number;
  readonly ownerStartToken: string;
  readonly updatedAt: string;
  readonly entries: TrackedChildEntry[];
}

export type ProcessProbeResult =
  | { readonly status: "dead" }
  | { readonly status: "alive"; readonly startToken: string }
  | { readonly status: "unknown" };

export interface ReconcileReport {
  readonly shardsInspected: number;
  readonly shardsRemoved: number;
  readonly processesTerminated: number;
  readonly adbForwardsRemoved: number;
  readonly chromeSkipped: number;
  readonly unknownSkipped: number;
}

const SHARD_FILE_RE = /^(\d+)-([A-Za-z0-9._-]+)\.json$/;

export function computeCommandHash(command: string): string {
  return createHash("sha256").update(command, "utf8").digest("hex").slice(0, 16);
}

export function sanitizeStartToken(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "unknown";
}

function isPidAliveSignal0(pid: number): "alive" | "dead" | "unknown" {
  if (!Number.isInteger(pid) || pid <= 1) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

export async function probeProcessStartToken(pid: number): Promise<ProcessProbeResult> {
  const signalCheck = isPidAliveSignal0(pid);
  if (signalCheck === "dead") return { status: "dead" };
  if (signalCheck === "unknown") return { status: "unknown" };

  try {
    if (process.platform === "win32") {
      const cmd = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o")`;
      const res = await execa("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        reject: false,
        timeout: 5_000,
      });
      if (res.exitCode !== 0) return { status: "unknown" };
      const out = res.stdout.trim();
      if (!out) return isPidAliveSignal0(pid) === "dead" ? { status: "dead" } : { status: "unknown" };
      return { status: "alive", startToken: sanitizeStartToken(out) };
    }
    const res = await execa("ps", ["-p", String(pid), "-o", "lstart="], {
      reject: false,
      timeout: 3_000,
      env: { ...process.env, LC_ALL: "C" },
    });
    if (res.exitCode !== 0) {
      return isPidAliveSignal0(pid) === "dead" ? { status: "dead" } : { status: "unknown" };
    }
    const out = res.stdout.trim();
    if (!out) return isPidAliveSignal0(pid) === "dead" ? { status: "dead" } : { status: "unknown" };
    return { status: "alive", startToken: sanitizeStartToken(out) };
  } catch {
    return { status: "unknown" };
  }
}

export function isProcessEntry(entry: TrackedChildEntry): entry is TrackedProcessEntry {
  return entry.kind !== "adb-forward" && "pid" in entry;
}

function isAdbForwardEntry(entry: TrackedChildEntry): entry is TrackedAdbForwardEntry {
  return entry.kind === "adb-forward" && "serial" in entry && "port" in entry;
}

function treeKillAsync(pid: number, signal: NodeJS.Signals): Promise<void> {
  return new Promise((resolve) => {
    treeKill(pid, signal, () => resolve());
  });
}

async function terminateVerifiedProcess(entry: TrackedProcessEntry): Promise<boolean> {
  const sendSig = async (sig: NodeJS.Signals) => {
    if (process.platform !== "win32" && entry.pgid && entry.pgid > 1 && entry.pgid !== process.pid) {
      try {
        process.kill(-entry.pgid, sig);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    await treeKillAsync(entry.pid, sig);
  };

  await sendSig("SIGTERM");
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const check = await probeProcessStartToken(entry.pid);
    if (check.status === "dead" || (check.status === "alive" && check.startToken !== entry.startToken)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const stillSame = await probeProcessStartToken(entry.pid);
  if (stillSame.status === "alive" && stillSame.startToken === entry.startToken) {
    await sendSig("SIGKILL");
  }
  return true;
}

function parseShardFile(raw: string): SpawnShardFile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SpawnShardFile>;
    if (
      typeof parsed.ownerPid !== "number" ||
      !Number.isInteger(parsed.ownerPid) ||
      typeof parsed.ownerStartToken !== "string" ||
      !Array.isArray(parsed.entries)
    ) {
      return null;
    }
    return {
      ownerPid: parsed.ownerPid,
      ownerStartToken: parsed.ownerStartToken,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : toIsoTimestampUtc(Date.now()),
      entries: parsed.entries.filter((e): e is TrackedChildEntry => Boolean(e && typeof e === "object" && "kind" in e)),
    };
  } catch {
    return null;
  }
}

export class ChildRegistry implements AsyncDisposable {
  readonly spawnedDir: string;
  readonly ownerPid: number = process.pid;
  private ownerStartToken = "";
  private shardPath = "";
  private readonly entries: TrackedChildEntry[] = [];
  private readonly writeQueue = new PQueue({ concurrency: 1 });
  private initialized = false;

  constructor(dataDir: string) {
    this.spawnedDir = path.join(dataDir, "spawned");
  }

  getOwnerStartToken(): string {
    return this.ownerStartToken;
  }

  getShardPath(): string {
    return this.shardPath;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.spawnedDir, { recursive: true });
    const probed = await probeProcessStartToken(this.ownerPid);
    this.ownerStartToken =
      probed.status === "alive"
        ? probed.startToken
        : `boot-${Date.now()}-${randomUUID().slice(0, 8)}`;
    this.shardPath = path.join(this.spawnedDir, `${this.ownerPid}-${this.ownerStartToken}.json`);
    this.initialized = true;
    await this.persistLocked();
  }

  private async ensureInit(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  private async persistLocked(): Promise<void> {
    const payload: SpawnShardFile = {
      ownerPid: this.ownerPid,
      ownerStartToken: this.ownerStartToken,
      updatedAt: toIsoTimestampUtc(Date.now()),
      entries: [...this.entries],
    };
    await writeFileAtomic(this.shardPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      ...(process.platform !== "win32" ? { mode: 0o600 } : {}),
    });
  }

  async registerProcess(input: {
    readonly pid: number;
    readonly pgid?: number;
    readonly kind: string;
    readonly command: string;
    readonly startToken?: string;
  }): Promise<TrackedProcessEntry> {
    await this.ensureInit();
    const probed = input.startToken ? null : await probeProcessStartToken(input.pid);
    const startToken =
      input.startToken ??
      (probed?.status === "alive" ? probed.startToken : "unknown");
    const entry: TrackedProcessEntry = {
      kind: input.kind,
      pid: input.pid,
      ...(input.pgid !== undefined ? { pgid: input.pgid } : {}),
      startToken,
      cmdHash: computeCommandHash(input.command),
      registeredAt: toIsoTimestampUtc(Date.now()),
    };
    await this.writeQueue.add(async () => {
      const idx = this.entries.findIndex((e) => isProcessEntry(e) && e.pid === input.pid);
      if (idx >= 0) this.entries[idx] = entry;
      else this.entries.push(entry);
      await this.persistLocked();
    });
    return entry;
  }

  async unregisterProcess(pid: number): Promise<void> {
    await this.ensureInit();
    await this.writeQueue.add(async () => {
      const idx = this.entries.findIndex((e) => isProcessEntry(e) && e.pid === pid);
      if (idx < 0) return;
      this.entries.splice(idx, 1);
      await this.persistLocked();
    });
  }

  async registerAdbForward(serial: string, port: number): Promise<TrackedAdbForwardEntry> {
    await this.ensureInit();
    const entry: TrackedAdbForwardEntry = {
      kind: "adb-forward",
      serial,
      port,
      registeredAt: toIsoTimestampUtc(Date.now()),
    };
    await this.writeQueue.add(async () => {
      const idx = this.entries.findIndex(
        (e) => isAdbForwardEntry(e) && e.serial === serial && e.port === port,
      );
      if (idx >= 0) this.entries[idx] = entry;
      else this.entries.push(entry);
      await this.persistLocked();
    });
    return entry;
  }

  async unregisterAdbForward(serial: string, port: number): Promise<void> {
    await this.ensureInit();
    await this.writeQueue.add(async () => {
      const idx = this.entries.findIndex(
        (e) => isAdbForwardEntry(e) && e.serial === serial && e.port === port,
      );
      if (idx < 0) return;
      this.entries.splice(idx, 1);
      await this.persistLocked();
    });
  }

  async reconcileOrphans(opts: { readonly adbBin?: string } = {}): Promise<ReconcileReport> {
    await this.ensureInit();
    const report: {
      shardsInspected: number;
      shardsRemoved: number;
      processesTerminated: number;
      adbForwardsRemoved: number;
      chromeSkipped: number;
      unknownSkipped: number;
    } = {
      shardsInspected: 0,
      shardsRemoved: 0,
      processesTerminated: 0,
      adbForwardsRemoved: 0,
      chromeSkipped: 0,
      unknownSkipped: 0,
    };

    const files = await readdir(this.spawnedDir).catch(() => [] as string[]);
    const adbBin = opts.adbBin ?? "adb";

    for (const file of files) {
      const match = SHARD_FILE_RE.exec(file);
      if (!match) continue;
      const fullPath = path.join(this.spawnedDir, file);
      if (path.resolve(fullPath) === path.resolve(this.shardPath)) continue;

      report.shardsInspected += 1;
      const raw = await readFile(fullPath, "utf8").catch(() => null);
      if (!raw) continue;
      const shard = parseShardFile(raw);
      if (!shard) {
        report.unknownSkipped += 1;
        continue;
      }

      const ownerProbe = await probeProcessStartToken(shard.ownerPid);
      if (ownerProbe.status === "unknown") {
        report.unknownSkipped += 1;
        continue;
      }
      if (ownerProbe.status === "alive" && ownerProbe.startToken === shard.ownerStartToken) {
        continue;
      }

      let keepShard = false;
      for (const entry of shard.entries) {
        if (isAdbForwardEntry(entry)) {
          const res = await execa(adbBin, ["-s", entry.serial, "forward", "--remove", `tcp:${entry.port}`], {
            reject: false,
            timeout: 5_000,
          }).catch(() => null);
          if (res && res.exitCode === 0) report.adbForwardsRemoved += 1;
          continue;
        }
        if (!isProcessEntry(entry)) continue;
        if (entry.kind === "chrome") {
          report.chromeSkipped += 1;
          continue;
        }
        if (entry.startToken === "unknown") {
          report.unknownSkipped += 1;
          keepShard = true;
          continue;
        }
        const childProbe = await probeProcessStartToken(entry.pid);
        if (childProbe.status === "dead") continue;
        if (childProbe.status === "unknown") {
          report.unknownSkipped += 1;
          keepShard = true;
          continue;
        }
        if (childProbe.startToken !== entry.startToken) continue;
        if (await terminateVerifiedProcess(entry)) {
          report.processesTerminated += 1;
        }
      }

      if (!keepShard) {
        await rm(fullPath, { force: true }).catch(() => {});
        report.shardsRemoved += 1;
      }
    }
    return report;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.initialized || !this.shardPath) return;
    await this.writeQueue.onIdle();
    await rm(this.shardPath, { force: true }).catch(() => {});
    this.initialized = false;
  }
}
