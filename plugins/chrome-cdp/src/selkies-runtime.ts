import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execa } from "execa";

export const SELKIES_VERSION = "2.3.2";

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
}

const DEFAULT_PYPI_INDICES = [
  "https://pypi.org/simple/selkies/",
  "https://mirrors.ustc.edu.cn/pypi/simple/selkies/",
  "https://pypi.tuna.tsinghua.edu.cn/simple/selkies/",
] as const;

export type SelkiesRuntimeState = "ready" | "preparing" | "unavailable" | "disabled";

const inflightInstalls = new Map<string, Promise<string>>();
const lastInstallErrors = new Map<string, string>();

export function getSelkiesRuntimeStatus(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly state: SelkiesRuntimeState; readonly error?: string } {
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return { state: "disabled" };
  if (resolveCachedOrEnvSelkiesBinary(dataDir, env, platform)) return { state: "ready" };
  const cacheDir = getSelkiesCacheDir(dataDir);
  if (inflightInstalls.has(cacheDir)) return { state: "preparing" };
  const err = lastInstallErrors.get(cacheDir);
  if (err) return { state: "unavailable", error: err };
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
  if (override && existsSync(override)) return override;
  const binPath = getSelkiesCachedBinaryPath(dataDir);
  if (existsSync(binPath)) return binPath;
  const flatPath = path.join(getSelkiesCacheDir(dataDir), "selkies");
  return existsSync(flatPath) ? flatPath : null;
}

export function parsePyPiWheelUrl(html: string, indexUrl: string, spec: SelkiesWheelSpec): string | null {
  const re = /href=["']([^"']+)["']/gi;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    const rawHref = match[1]!.split("#")[0]!;
    if (
      rawHref.includes(`selkies-${SELKIES_VERSION}-`) &&
      rawHref.includes(spec.filenameTag) &&
      rawHref.endsWith(".whl")
    ) {
      try {
        return new URL(rawHref, indexUrl).toString();
      } catch {
        continue;
      }
    }
  }
  return null;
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
  const stageDir = `${targetDir}.tmp-${process.pid}-${Date.now()}`;
  const unpackDir = `${stageDir}-unpack`;
  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.rm(unpackDir, { recursive: true, force: true });
  try {
    await fs.mkdir(unpackDir, { recursive: true });
    await extractZip(wheelPath, unpackDir);
    const dataRoot = path.join(unpackDir, `selkies-${SELKIES_VERSION}.data`);
    const scriptSrc = path.join(dataRoot, "scripts", "selkies");
    if (!existsSync(scriptSrc)) {
      throw new Error(`Selkies wheel missing expected binary at ${scriptSrc}`);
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

    if (existsSync(path.join(targetDir, "bin", "selkies"))) {
      return path.join(targetDir, "bin", "selkies");
    }
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.rename(stageDir, targetDir);
    return path.join(targetDir, "bin", "selkies");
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

async function downloadWheel(spec: SelkiesWheelSpec, destPath: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const errors: string[] = [];
  for (const indexUrl of buildIndexCandidates(env)) {
    try {
      const indexRes = await fetch(indexUrl, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6_000)]) : AbortSignal.timeout(6_000),
      });
      if (!indexRes.ok) {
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
        errors.push(`${wheelUrl}: HTTP ${dlRes.status}`);
        continue;
      }
      const out = createWriteStream(destPath);
      await pipeline(Readable.fromWeb(dlRes.body as Parameters<typeof Readable.fromWeb>[0]), out);
      return;
    } catch (err) {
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
  const existing = resolveCachedOrEnvSelkiesBinary(opts.dataDir, env, platform);
  if (existing) return existing;
  if (platform !== "linux" || isSelkiesDisabledByEnv(env)) return null;
  const spec = resolveSelkiesWheelSpec(opts.arch ?? process.arch);
  if (!spec) {
    opts.logger?.warn(`Selkies ${SELKIES_VERSION} has no prebuilt wheel for arch=${opts.arch ?? process.arch}`);
    return null;
  }
  const cacheDir = getSelkiesCacheDir(opts.dataDir);
  const inflight = inflightInstalls.get(cacheDir);
  if (inflight) return inflight;

  const task = (async () => {
    const tmpWheel = `${cacheDir}.download-${process.pid}-${Date.now()}.whl`;
    lastInstallErrors.delete(cacheDir);
    try {
      opts.logger?.info(`Downloading Selkies ${SELKIES_VERSION} (${spec.filenameTag}) into ${cacheDir}...`);
      await fs.mkdir(path.dirname(cacheDir), { recursive: true });
      await downloadWheel(spec, tmpWheel, env, opts.signal);
      const binPath = await extractSelkiesWheel(tmpWheel, cacheDir, spec.sha256);
      lastInstallErrors.delete(cacheDir);
      opts.logger?.info(`Installed Selkies ${SELKIES_VERSION} runtime at ${binPath}`);
      return binPath;
    } catch (err) {
      lastInstallErrors.set(cacheDir, err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      await fs.rm(tmpWheel, { force: true }).catch(() => {});
      inflightInstalls.delete(cacheDir);
    }
  })();
  inflightInstalls.set(cacheDir, task);
  return task;
}
