import { chmod, mkdir, readFile, rm, access } from "node:fs/promises";
import path from "node:path";
import writeFileAtomic from "write-file-atomic";

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const BUSY_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const BUSY_RETRY_RE = /database is (?:locked|busy)|ebusy|sharing violation|used by another process/i;

/** Unwraps `p-retry` v6 (`err`) and v9 (`{ error }`) arguments into the underlying thrown value. */
export function unwrapRetryError(errOrContext: unknown): unknown {
  return errOrContext &&
    typeof errOrContext === "object" &&
    !(errOrContext instanceof Error) &&
    "error" in errOrContext
    ? (errOrContext as { error: unknown }).error
    : errOrContext;
}

/** Returns true for transient SQLite/file-lock busy errors in both `p-retry` v6 and v9 shapes. */
export function isBusyRetryError(errOrContext: unknown): boolean {
  const err = unwrapRetryError(errOrContext);
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  return (
    (typeof e.code === "string" && BUSY_RETRY_CODES.has(e.code.toUpperCase())) ||
    e.errcode === 5 ||
    e.errcode === 6 ||
    BUSY_RETRY_RE.test(`${String(e.errstr ?? "")} ${String(e.message ?? "")}`)
  );
}

export const fileExists = (targetPath: string): Promise<boolean> =>
  access(targetPath).then(
    () => true,
    () => false,
  );

export async function readJsonFile<T = unknown>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
  mode = 0o600,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode,
  });
  if (process.platform !== "win32") {
    await chmod(filePath, mode).catch(() => {});
  }
}

export async function writeTextAtomic(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(filePath, content, { encoding: "utf8", mode });
  if (process.platform !== "win32") {
    await chmod(filePath, mode).catch(() => {});
  }
}

export async function removeWithRetry(
  targetPath: string,
  delays: readonly number[] = [0, 80, 200, 400],
): Promise<boolean> {
  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
      });
    }
    try {
      await rm(targetPath, { recursive: true, force: true });
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code !== "EBUSY" && code !== "EPERM") return false;
    }
  }
  return false;
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHostname(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

export function formatLoopbackHost(bindHost?: string | null): string {
  const raw = !bindHost || bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost.trim();
  return raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
}

export function isLinkLocalOrMetadataIp(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%", 1)[0] ?? "";
  if (!host) return false;
  if (host === "metadata.google.internal" || host === "metadata.goog") return true;
  if (host === "0.0.0.0" || host === "100.100.100.200" || host.startsWith("169.254.")) return true;
  if (host === "::" || /^(?:0+:)+0+$/.test(host)) return true;
  if (host === "fd00:ec2::254" || /^fd00:0*ec2:(?:0+:){1,5}0*254$/.test(host)) return true;
  const v4MappedDotted = /^(?:::ffff:|(?:0+:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (v4MappedDotted) return isLinkLocalOrMetadataIp(v4MappedDotted[1]!);
  const v4MappedHex = /^(?:::ffff:|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (v4MappedHex) {
    const hi = Number.parseInt(v4MappedHex[1]!, 16);
    const lo = Number.parseInt(v4MappedHex[2]!, 16);
    return isLinkLocalOrMetadataIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  if (/^fe[89ab][0-9a-f]{0,2}:/i.test(host)) return true;
  return false;
}

export function stripUrlUserinfo(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.username && !parsed.password) return rawUrl;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/, rawUrl.endsWith("/") ? "/" : "");
  } catch {
    return rawUrl.replace(/\/\/[^/@\s]+@/, "//");
  }
}

export function normalizeNoProxyForNode(existing?: string): string {
  const items = new Set(
    (existing ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  items.add("127.0.0.1");
  items.add("localhost");
  items.add("::1");
  return [...items].join(",");
}

export function sanitizeNoProxyForPython(existing?: string): string {
  const items = new Set<string>();
  for (const raw of (existing ?? "").split(",")) {
    const token = raw.trim();
    if (!token) continue;
    items.add(token === "::1" ? "[::1]" : token);
  }
  items.add("127.0.0.1");
  items.add("localhost");
  items.add("[::1]");
  return [...items].join(",");
}

const FORBIDDEN_IMPORT_DIRS_POSIX = new Set([
  "/",
  "/users",
  "/home",
  "/etc",
  "/var",
  "/tmp",
  "/usr",
  "/bin",
  "/sbin",
  "/opt",
  "/root",
  "/system",
  "/library",
  "/private",
  "/private/tmp",
  "/private/var",
]);

export function isDisallowedImportDir(canonicalPath: string): boolean {
  const norm = canonicalPath.replace(/[/\\]+$/, "").toLowerCase() || "/";
  if (FORBIDDEN_IMPORT_DIRS_POSIX.has(norm)) return true;
  if (/^[a-z]:$/.test(norm)) return true;
  if (/^[a-z]:\\(?:windows|program files(?: \(x86\))?|users|temp)$/.test(norm)) return true;
  return false;
}

export function abortableDelay(
  ms: number,
  signal?: AbortSignal,
  opts?: { unref?: boolean },
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (opts?.unref === true) {
      timer.unref?.();
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface CoreLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export function createConsoleLogger(scope: string): CoreLogger {
  return {
    info: (msg) => { process.stdout.write(`[${scope}] ${msg}\n`); },
    warn: (msg) => { process.stderr.write(`[${scope}] ${msg}\n`); },
    error: (msg) => { process.stderr.write(`[${scope}] ${msg}\n`); },
  };
}
