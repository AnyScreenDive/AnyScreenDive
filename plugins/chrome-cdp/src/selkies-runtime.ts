import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, createWriteStream, existsSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execa } from "execa";
import { isPidAlive } from "./process-safety.ts";

export const SELKIES_VERSION = "2.3.2";
export const SELKIES_INSTALL_COOLDOWN_MS = 60_000;
export const MAX_SELKIES_WHEEL_BYTES = 256 * 1024 * 1024;
export const INVALID_SELKIES_BIN_ERROR = "Configured ANYSCREENDIVE_SELKIES_BIN is missing or not executable";

export interface SelkiesWheelSpec {
  readonly arch: "x64" | "arm64";
  readonly filenameTag: string;
  readonly sha256: string;
}

export const SELKIES_WHEELS: Readonly<Record<"x64" | "arm64", SelkiesWheelSpec>> = {
  x64: {
    arch: "x64",
    filenameTag: "manylinux_2_17_x86_64",
    sha256: "58dbd798a36d83e8ffeb5902ef590e82ec3c1bdba43768294439b0654a3e4182",
  },
  arm64: {
    arch: "arm64",
    filenameTag: "manylinux_2_28_aarch64",
    sha256: "d9efac094bddd48b9f9006419a2a7e0d0f2c64a630cf7fcfede45b6070d9bdb9",
  },
};

export interface SelkiesLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error?(msg: string): void;
}

const DEFAULT_PYPI_INDICES = [
  "https://pypi.org/simple/selkies/",
  "https://mirrors.ustc.edu.cn/pypi/simple/selkies/",
  "https://pypi.tuna.tsinghua.edu.cn/simple/selkies/",
] as const;

export type SelkiesRuntimeState = "ready" | "preparing" | "unavailable" | "disabled";

const inflightInstalls = new Map<string, Promise<string>>();
const lastInstallErrors = new Map<string, { readonly error: string; readonly atMs: number }>();

export function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeSelkiesError(raw: string): string {
  let msg = raw.replace(/\s+/g, " ").trim();
  const urls: string[] = [];
  // Keep only scheme://host for URLs (strip userinfo, path, query, fragment).
  msg = msg.replace(/\b(https?:\/\/)([^\s"'<>/?#]+)([^\s"'<>]*)/gi, (_m, scheme: string, authority: string) => {
    const at = authority.lastIndexOf("@");
    const idx = urls.push(`${scheme}${at >= 0 ? authority.slice(at + 1) : authority}`) - 1;
    return `\u0000URL${idx}\u0000`;
  });
  // Strip Windows and POSIX absolute filesystem paths.
  msg = msg.replace(/[A-Za-z]:\\[^\s"'(),;]+/g, "[path]");
  msg = msg.replace(/(^|[\s"'=(:,])\/[^\s"'(),;]+/g, "$1[path]");
  msg = msg.replace(/\bstderr[:=].*$/i, "[stderr omitted]");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: internal placeholder sentinel
  msg = msg.replace(/\u0000URL(\d+)\u0000/g, (_m, i: string) => urls[Number(i)] ?? "[url]");
  if (msg.length > 240) msg = `${msg.slice(0, 237)}...`;
  return msg || "Selkies runtime unavailable";
}

export function getSelkiesRuntimeStatus(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly state: SelkiesRuntimeState; readonly error?: string } {
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return { state: "disabled" };
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    return isExecutableFile(override, platform)
      ? { state: "ready" }
      : { state: "unavailable", error: INVALID_SELKIES_BIN_ERROR };
  }
  if (resolveCachedOrEnvSelkiesBinary(dataDir, env, platform)) return { state: "ready" };
  const cacheDir = getSelkiesCacheDir(dataDir);
  if (inflightInstalls.has(cacheDir)) return { state: "preparing" };
  const err = lastInstallErrors.get(cacheDir);
  if (err) return { state: "unavailable", error: err.error };
  return { state: "unavailable" };
}

export function getSelkiesCacheDir(dataDir: string): string {
  return path.join(dataDir, "runtimes", `selkies-${SELKIES_VERSION}`);
}

export function getSelkiesCachedBinaryPath(dataDir: string): string {
  return path.join(getSelkiesCacheDir(dataDir), "bin", "selkies");
}

export function isSelkiesDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ANYSCREENDIVE_CHROME_STREAM_BACKEND?.trim().toLowerCase() === "screencast";
}

export function resolveSelkiesWheelSpec(arch: string = process.arch): SelkiesWheelSpec | null {
  if (arch === "x64") return SELKIES_WHEELS.x64;
  if (arch === "arm64") return SELKIES_WHEELS.arm64;
  return null;
}

export function resolveCachedOrEnvSelkiesBinary(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return null;
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    return isExecutableFile(override, platform) ? override : null;
  }
  const binPath = getSelkiesCachedBinaryPath(dataDir);
  if (isExecutableFile(binPath, platform)) return binPath;
  const flatPath = path.join(getSelkiesCacheDir(dataDir), "selkies");
  return isExecutableFile(flatPath, platform) ? flatPath : null;
}

export function parsePyPiWheelUrl(html: string, indexUrl: string, spec: SelkiesWheelSpec): string | null {
  const re = /href=["']([^"']+)["']/gi;
  const expectedSha = spec.sha256.toLowerCase();
  let fallback: string | null = null;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    const fullHref = match[1]!;
    const hashIdx = fullHref.indexOf("#");
    const rawHref = hashIdx >= 0 ? fullHref.slice(0, hashIdx) : fullHref;
    const fragment = hashIdx >= 0 ? fullHref.slice(hashIdx + 1) : "";
    if (
      !rawHref.includes(`selkies-${SELKIES_VERSION}-`) ||
      !rawHref.includes(spec.filenameTag) ||
      !rawHref.endsWith(".whl")
    ) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(rawHref, indexUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
    const shaMatch = /(?:^|&)sha256=([0-9a-f]{64})(?:&|$)/i.exec(fragment);
    if (shaMatch && shaMatch[1]!.toLowerCase() === expectedSha) {
      return resolved.toString();
    }
    if (fallback === null) fallback = resolved.toString();
  }
  return fallback;
}

export async function sweepStaleSelkiesTemps(dataDir: string): Promise<void> {
  const runtimesDir = path.join(dataDir, "runtimes");
  const entries = await fs.readdir(runtimesDir, { withFileTypes: true }).catch(() => []);
  const re = /^selkies-.*\.(?:tmp|download|old)-(\d+)-\d+/;
  for (const entry of entries) {
    const m = re.exec(entry.name);
    if (!m) continue;
    const ownerPid = Number(m[1]);
    if (ownerPid === process.pid || isPidAlive(ownerPid)) continue;
    await fs.rm(path.join(runtimesDir, entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest("hex");
}

async function chmodTreeFiles(dirPath: string): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await chmodTreeFiles(full);
    } else if (entry.isFile()) {
      await fs.chmod(full, 0o755).catch(() => {});
    }
  }
}

async function extractZip(wheelPath: string, outDir: string): Promise<void> {
  const hasUnzip = await execa("which", ["unzip"], { reject: false, timeout: 2_000 }).then(
    (r) => r.exitCode === 0,
    () => false,
  );
  if (hasUnzip) {
    const res = await execa("unzip", ["-q", "-o", wheelPath, "-d", outDir], { reject: false, timeout: 60_000 });
    if (res.exitCode === 0) return;
  }
  const pyRes = await execa(
    "python3",
    ["-c", "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", wheelPath, outDir],
    { reject: false, timeout: 60_000 },
  );
  if (pyRes.exitCode !== 0) {
    throw new Error(`Failed to extract Selkies wheel (need unzip or python3): ${pyRes.stderr || pyRes.stdout}`);
  }
}

export async function extractSelkiesWheel(
  wheelPath: string,
  targetDir: string,
  expectedSha256?: string,
): Promise<string> {
  if (expectedSha256) {
    const actual = await computeFileSha256(wheelPath);
    if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`Selkies wheel SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`);
    }
  }
  const parent = path.dirname(targetDir);
  await fs.mkdir(parent, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const stageDir = `${targetDir}.tmp-${stamp}`;
  const unpackDir = `${stageDir}-unpack`;
  const backupDir = `${targetDir}.old-${stamp}`;
  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.rm(unpackDir, { recursive: true, force: true });
  try {
    await fs.mkdir(unpackDir, { recursive: true });
    await extractZip(wheelPath, unpackDir);
    const dataRoot = path.join(unpackDir, `selkies-${SELKIES_VERSION}.data`);
    const scriptSrc = path.join(dataRoot, "scripts", "selkies");
    if (!existsSync(scriptSrc)) {
      throw new Error("Selkies wheel missing expected binary");
    }
    await fs.mkdir(path.join(stageDir, "bin"), { recursive: true });
    await fs.rename(scriptSrc, path.join(stageDir, "bin", "selkies"));
    await fs.chmod(path.join(stageDir, "bin", "selkies"), 0o755);
    for (const sub of ["lib", "libexec", "share"] as const) {
      const src = path.join(dataRoot, "data", sub);
      if (existsSync(src)) {
        await fs.rename(src, path.join(stageDir, sub));
      }
    }
    const libexecDir = path.join(stageDir, "libexec", "selkies");
    if (existsSync(libexecDir)) await chmodTreeFiles(libexecDir);

    const targetBin = path.join(targetDir, "bin", "selkies");
    if (isExecutableFile(targetBin, process.platform)) return targetBin;

    let movedOld = false;
    if (existsSync(targetDir)) {
      await fs.rename(targetDir, backupDir);
      movedOld = true;
    }
    try {
      await fs.rename(stageDir, targetDir);
    } catch (err) {
      if (movedOld && !existsSync(targetDir)) {
        await fs.rename(backupDir, targetDir).catch(() => {});
      }
      throw err;
    } finally {
      if (movedOld) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    return targetBin;
  } finally {
    await fs.rm(unpackDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

function buildIndexCandidates(env: NodeJS.ProcessEnv): string[] {
  const custom = env.ANYSCREENDIVE_PYPI_INDEX_URL?.trim();
  if (!custom) return [...DEFAULT_PYPI_INDICES];
  const normalized = custom.endsWith("/selkies/")
    ? custom
    : `${custom.replace(/\/+$/, "")}/selkies/`;
  return [normalized, ...DEFAULT_PYPI_INDICES];
}

function createByteCapTransform(maxBytes: number): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.byteLength;
      if (received > maxBytes) {
        cb(new Error(`Selkies wheel exceeded ${maxBytes} byte limit`));
        return;
      }
      cb(null, chunk);
    },
  });
}

async function downloadWheel(
  spec: SelkiesWheelSpec,
  destPath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  maxBytes: number = MAX_SELKIES_WHEEL_BYTES,
): Promise<void> {
  const errors: string[] = [];
  for (const indexUrl of buildIndexCandidates(env)) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Selkies download aborted");
    }
    try {
      const indexRes = await fetch(indexUrl, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6_000)]) : AbortSignal.timeout(6_000),
      });
      if (!indexRes.ok) {
        await indexRes.body?.cancel().catch(() => {});
        errors.push(`${indexUrl}: HTTP ${indexRes.status}`);
        continue;
      }
      const wheelUrl = parsePyPiWheelUrl(await indexRes.text(), indexUrl, spec);
      if (!wheelUrl) {
        errors.push(`${indexUrl}: matching ${spec.filenameTag} wheel not found`);
        continue;
      }
      const dlRes = await fetch(wheelUrl, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
      });
      if (!dlRes.ok || !dlRes.body) {
        await dlRes.body?.cancel().catch(() => {});
        errors.push(`${wheelUrl}: HTTP ${dlRes.status}`);
        continue;
      }
      const contentLength = Number(dlRes.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await dlRes.body.cancel().catch(() => {});
        errors.push(`${wheelUrl}: wheel size ${contentLength} exceeds ${maxBytes} byte limit`);
        continue;
      }
      const out = createWriteStream(destPath);
      await pipeline(
        Readable.fromWeb(dlRes.body as Parameters<typeof Readable.fromWeb>[0]),
        createByteCapTransform(maxBytes),
        out,
      );
      return;
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push(`${indexUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Unable to download selkies==${SELKIES_VERSION} (${spec.filenameTag}): ${errors.join("; ")}`);
}

export async function ensureSelkiesBinary(opts: {
  readonly dataDir: string;
  readonly logger?: SelkiesLogger;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly signal?: AbortSignal;
}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return null;
  const override = env.ANYSCREENDIVE_SELKIES_BIN?.trim();
  if (override) {
    if (isExecutableFile(override, platform)) return override;
    const log = opts.logger?.error ?? opts.logger?.warn;
    log?.call(opts.logger, INVALID_SELKIES_BIN_ERROR);
    return null;
  }
  const existing = resolveCachedOrEnvSelkiesBinary(opts.dataDir, env, platform);
  if (existing) return existing;
  const spec = resolveSelkiesWheelSpec(opts.arch ?? process.arch);
  if (!spec) {
    opts.logger?.warn(`Selkies ${SELKIES_VERSION} has no prebuilt wheel for arch=${opts.arch ?? process.arch}`);
    return null;
  }
  const cacheDir = getSelkiesCacheDir(opts.dataDir);
  const inflight = inflightInstalls.get(cacheDir);
  if (inflight) return inflight;
  const prevErr = lastInstallErrors.get(cacheDir);
  if (prevErr && Date.now() - prevErr.atMs < SELKIES_INSTALL_COOLDOWN_MS) {
    throw new Error(prevErr.error);
  }

  const task = (async () => {
    const tmpWheel = `${cacheDir}.download-${process.pid}-${Date.now()}.whl`;
    lastInstallErrors.delete(cacheDir);
    try {
      await sweepStaleSelkiesTemps(opts.dataDir);
      opts.logger?.info(`Downloading Selkies ${SELKIES_VERSION} (${spec.filenameTag})...`);
      await fs.mkdir(path.dirname(cacheDir), { recursive: true });
      await downloadWheel(spec, tmpWheel, env, opts.signal);
      const binPath = await extractSelkiesWheel(tmpWheel, cacheDir, spec.sha256);
      lastInstallErrors.delete(cacheDir);
      opts.logger?.info(`Installed Selkies ${SELKIES_VERSION} runtime`);
      return binPath;
    } catch (err) {
      const sanitized = sanitizeSelkiesError(err instanceof Error ? err.message : String(err));
      lastInstallErrors.set(cacheDir, { error: sanitized, atMs: Date.now() });
      throw new Error(sanitized);
    } finally {
      await fs.rm(tmpWheel, { force: true }).catch(() => {});
      inflightInstalls.delete(cacheDir);
    }
  })();
  inflightInstalls.set(cacheDir, task);
  return task;
}
