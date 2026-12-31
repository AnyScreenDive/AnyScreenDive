import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { toIsoTimestampUtc } from "@anyscreendive/protocol";
import { probeProcessStartToken } from "./child-registry.ts";

export interface CoreLockMetadata {
  readonly pid: number;
  readonly startToken: string;
  readonly startedAt: string;
}

export interface CoreLockHandle extends AsyncDisposable {
  readonly lockPath: string;
  readonly metadata: CoreLockMetadata;
  isStillOwned(): Promise<boolean>;
  release(): Promise<void>;
}

export type AcquireCoreLockResult =
  | { readonly ok: true; readonly handle: CoreLockHandle }
  | { readonly ok: false; readonly reason: "held" | "unknown_owner"; readonly owner?: CoreLockMetadata };

const MALFORMED_STALE_MS = 5_000;

function isLoopbackPortAlive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (alive: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(250, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function isUnknownTokenOwnerStale(lockPath: string, ownerPid: number): Promise<boolean> {
  const controlPath = path.join(path.dirname(lockPath), "app-control.json");
  try {
    const raw = await readFile(controlPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown };
    if (
      parsed.pid === ownerPid &&
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      parsed.port <= 65535
    ) {
      if (await isLoopbackPortAlive(parsed.port)) return false;
      const lockStat = await stat(lockPath).catch(() => null);
      return lockStat !== null && Date.now() - lockStat.mtimeMs >= MALFORMED_STALE_MS;
    }
  } catch {
    // Missing or malformed app-control.json: stay conservative.
  }
  return false;
}

async function readLockMetadata(
  lockPath: string,
): Promise<{ status: "valid"; meta: CoreLockMetadata } | { status: "missing" } | { status: "malformed"; ageMs: number }> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    const info = await stat(lockPath).catch(() => null);
    return info ? { status: "malformed", ageMs: Math.max(0, Date.now() - info.mtimeMs) } : { status: "missing" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CoreLockMetadata>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 1 &&
      typeof parsed.startToken === "string" &&
      parsed.startToken.length > 0
    ) {
      return {
        status: "valid",
        meta: {
          pid: parsed.pid,
          startToken: parsed.startToken,
          startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : toIsoTimestampUtc(Date.now()),
        },
      };
    }
  } catch {
    // Fall through to age check.
  }
  const info = await stat(lockPath).catch(() => null);
  return info ? { status: "malformed", ageMs: Math.max(0, Date.now() - info.mtimeMs) } : { status: "missing" };
}

async function tryCreateLock(lockPath: string, startToken: string): Promise<CoreLockHandle | null> {
  const metadata: CoreLockMetadata = {
    pid: process.pid,
    startToken,
    startedAt: toIsoTimestampUtc(Date.now()),
  };
  let fh;
  try {
    fh = await open(lockPath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
  try {
    await fh.writeFile(`${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(lockPath, { force: true }).catch(() => {});
    throw err;
  }
  await fh.close();

  let released = false;
  const isStillOwned = async (): Promise<boolean> => {
    const cur = await readLockMetadata(lockPath);
    return (
      cur.status === "valid" &&
      cur.meta.pid === metadata.pid &&
      cur.meta.startToken === metadata.startToken
    );
  };
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (await isStillOwned()) {
      await rm(lockPath, { force: true }).catch(() => {});
    }
  };
  return {
    lockPath,
    metadata,
    isStillOwned,
    release,
    [Symbol.asyncDispose]: release,
  };
}

export async function acquireCoreLock(
  lockPath: string,
  opts: { readonly waitTimeoutMs?: number; readonly pollIntervalMs?: number } = {},
): Promise<AcquireCoreLockResult> {
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const probedSelf = await probeProcessStartToken(process.pid);
  const selfToken = probedSelf.status === "alive" ? probedSelf.startToken : "unknown";
  const waitTimeoutMs = Math.max(0, opts.waitTimeoutMs ?? 0);
  const pollIntervalMs = Math.max(25, opts.pollIntervalMs ?? 50);
  const deadline = Date.now() + waitTimeoutMs;

  while (true) {
    const created = await tryCreateLock(lockPath, selfToken);
    if (created) return { ok: true, handle: created };

    const cur = await readLockMetadata(lockPath);
    if (cur.status === "missing") continue;
    if (cur.status === "malformed") {
      if (cur.ageMs >= MALFORMED_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) return { ok: false, reason: "unknown_owner" };
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    const ownerProbe = await probeProcessStartToken(cur.meta.pid);
    if (ownerProbe.status === "dead") {
      await rm(lockPath, { force: true }).catch(() => {});
      continue;
    }
    if (ownerProbe.status === "unknown") {
      if (Date.now() >= deadline) return { ok: false, reason: "unknown_owner", owner: cur.meta };
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }
    if (ownerProbe.startToken !== cur.meta.startToken && cur.meta.startToken !== "unknown") {
      // PID was reused after the previous Core died.
      await rm(lockPath, { force: true }).catch(() => {});
      continue;
    }
    if (cur.meta.startToken === "unknown" && (await isUnknownTokenOwnerStale(lockPath, cur.meta.pid))) {
      await rm(lockPath, { force: true }).catch(() => {});
      continue;
    }

    if (Date.now() >= deadline) return { ok: false, reason: "held", owner: cur.meta };
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}
