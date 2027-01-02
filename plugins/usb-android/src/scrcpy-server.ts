import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { OspPluginError, type PluginLogger } from "@anyscreendive/protocol";
import { execa } from "execa";
import pRetry, { AbortError } from "p-retry";
import writeFileAtomic from "write-file-atomic";
import { type PathResolver, findBinaryOnPath, resolveOptionalPath } from "./adb.ts";
import { toErrorMessage } from "./errors.ts";
import { isValidScrcpyJar } from "./scrcpy-utils.ts";

export const DEFAULT_SCRCPY_SERVER_VERSION = "3.3.3";
export const DEFAULT_SCRCPY_SERVER_SHA256 = "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0";

const SCRCPY_CANDIDATE_TIMEOUT_MS = 10_000;
const SCRCPY_TOTAL_TIMEOUT_MS = 25_000;

export interface ScrcpyServerInfo {
  readonly path: string;
  readonly version: string;
}

const downloadInFlight = new Map<string, Promise<ScrcpyServerInfo>>();

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectSystemScrcpyVersion(): Promise<string | null> {
  const bin = await findBinaryOnPath("scrcpy");
  if (!bin) return null;
  const res = await execa(bin, ["--version"], { timeout: 2_000, reject: false, windowsHide: true });
  const match = res.stdout.match(/^scrcpy\s+(\d+\.\d+\.\d+)/m);
  return match?.[1] ?? null;
}

/**
 * Resolves `scrcpy-server` (Apache-2.0) without committing binary jars:
 * 1. `SCRCPY_SERVER_PATH` override
 * 2. `<dataDir>/scrcpy-server-v<version>.jar`
 * 3. Version-matched system `scrcpy` share path (macOS / Linux / Windows)
 * 4. One-time atomic download from `Genymobile/scrcpy` releases (unless disabled)
 */
export async function isTrustedScrcpyJarFile(filePath: string, expectedSha256?: string): Promise<boolean> {
  const st = await stat(filePath).catch(() => null);
  if (!st || !st.isFile()) return false;
  if (process.platform !== "win32") {
    if ((st.mode & 0o022) !== 0) return false;
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) return false;
  }
  const bytes = await readFile(filePath).catch(() => null);
  return bytes !== null && isValidScrcpyJar(bytes, expectedSha256);
}

export function buildScrcpyDownloadCandidates(version: string, mirrorEnv?: string | null): string[] {
  const fileName = `scrcpy-server-v${version}`;
  const out = new Set<string>();
  for (const rawEntry of (mirrorEnv ?? "").split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.includes("{version}")) out.add(entry.replaceAll("{version}", version));
    else if (entry.endsWith(fileName) || entry.endsWith(".jar")) out.add(entry);
    else {
      const base = entry.replace(/\/+$/, "");
      out.add(base.includes("/releases/download") ? `${base}/v${version}/${fileName}` : `${base}/${fileName}`);
    }
  }
  out.add(`https://github.com/Genymobile/scrcpy/releases/download/v${version}/${fileName}`);
  return [...out];
}

export async function resolveScrcpyServer(opts: {
  dataDir: string;
  logger: PluginLogger;
  signal?: AbortSignal;
  scrcpyServerPath?: PathResolver;
}): Promise<ScrcpyServerInfo> {
  const version = process.env.SCRCPY_SERVER_VERSION?.trim() || DEFAULT_SCRCPY_SERVER_VERSION;
  const envSha256 = process.env.SCRCPY_SERVER_SHA256?.trim() || undefined;
  const expectedSha256 = envSha256 ?? (version === DEFAULT_SCRCPY_SERVER_VERSION ? DEFAULT_SCRCPY_SERVER_SHA256 : undefined);
  if (version !== DEFAULT_SCRCPY_SERVER_VERSION && !expectedSha256) {
    throw new OspPluginError({
      status: 500,
      errorCode: "SCRCPY_SERVER_SHA256_REQUIRED",
      message: `SCRCPY_SERVER_SHA256 is required when SCRCPY_SERVER_VERSION is overridden (${version}).`,
    });
  }
  const compatMajor = DEFAULT_SCRCPY_SERVER_VERSION.split(".")[0]!;
  const compatMinor = DEFAULT_SCRCPY_SERVER_VERSION.split(".").slice(0, 2).join(".");
  if (!version.startsWith(`${compatMajor}.`)) {
    throw new OspPluginError({ status: 500, errorCode: "SCRCPY_SERVER_VERSION_MISMATCH", message: `SCRCPY_SERVER_VERSION "${version}" is incompatible with ScrcpyOptions3_3_3 (expected ${compatMinor}.x).` });
  }
  if (!version.startsWith(`${compatMinor}.`)) {
    opts.logger.warn(`SCRCPY_SERVER_VERSION "${version}" differs from ScrcpyOptions3_3_3 (${compatMinor}.x); handshake or framing may fail.`);
  }
  const explicit = (await resolveOptionalPath(opts.scrcpyServerPath)) ?? process.env.SCRCPY_SERVER_PATH?.trim();
  if (explicit) {
    if (!(await fileExists(explicit))) {
      throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_NOT_FOUND", message: `scrcpy-server path does not exist: ${explicit}` });
    }
    const explicitBytes = await readFile(explicit).catch(() => null);
    if (!explicitBytes || !isValidScrcpyJar(explicitBytes, envSha256)) {
      throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_INVALID", message: `scrcpy-server path is not a valid jar: ${explicit}` });
    }
    return { path: explicit, version };
  }

  const cachedPath = path.join(opts.dataDir, `scrcpy-server-v${version}.jar`);
  if (await fileExists(cachedPath)) {
    const cachedBytes = await readFile(cachedPath).catch(() => null);
    if (cachedBytes && isValidScrcpyJar(cachedBytes, expectedSha256)) return { path: cachedPath, version };
    opts.logger.warn(`Removing invalid/corrupted cached scrcpy-server jar: ${cachedPath}`);
    await rm(cachedPath, { force: true }).catch(() => {});
  }

  const installedVersion = await detectSystemScrcpyVersion().catch(() => null);
  if (installedVersion && installedVersion.startsWith(`${version.split(".").slice(0, 2).join(".")}.`)) {
    const shareCandidates: string[] = [];
    if (process.platform === "darwin") {
      shareCandidates.push("/opt/homebrew/share/scrcpy/scrcpy-server", "/usr/local/share/scrcpy/scrcpy-server");
    } else if (process.platform === "win32") {
      const bin = await findBinaryOnPath("scrcpy");
      if (bin) shareCandidates.push(path.join(path.dirname(bin), "scrcpy-server"));
    } else {
      shareCandidates.push("/usr/share/scrcpy/scrcpy-server", "/usr/local/share/scrcpy/scrcpy-server");
    }
    const candidateSha = installedVersion === version ? expectedSha256 : envSha256;
    for (const candidate of shareCandidates) {
      if (!(await fileExists(candidate))) continue;
      if (await isTrustedScrcpyJarFile(candidate, candidateSha)) return { path: candidate, version: installedVersion };
      opts.logger.warn(`Skipping untrusted or invalid system scrcpy-server candidate: ${candidate}`);
    }
  }

  if (process.env.ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD === "0") {
    throw new OspPluginError({ status: 503, errorCode: "SCRCPY_SERVER_NOT_FOUND", message: `scrcpy-server v${version} not found. Set SCRCPY_SERVER_PATH or run: npx @yume-chan/fetch-scrcpy-server ${version}` });
  }

  const existing = downloadInFlight.get(cachedPath);
  if (existing) return existing;

  const task = (async (): Promise<ScrcpyServerInfo> => {
    const candidates = buildScrcpyDownloadCandidates(version, process.env.ANYSCREENDIVE_SCRCPY_MIRROR_URL);
    const hint = `Set SCRCPY_SERVER_PATH, ANYSCREENDIVE_SCRCPY_MIRROR_URL, or HTTPS_PROXY; or run: npx @yume-chan/fetch-scrcpy-server ${version}`;
    const totalSig = AbortSignal.timeout(SCRCPY_TOTAL_TIMEOUT_MS);
    const outerSig = opts.signal ? AbortSignal.any([opts.signal, totalSig]) : totalSig;
    let bytes: Uint8Array | null = null;
    const failures: string[] = [];
    for (const url of candidates) {
      if (outerSig.aborted) break;
      opts.logger.info(`Downloading scrcpy-server v${version} (Apache-2.0) from ${url}`);
      const candSig = AbortSignal.any([outerSig, AbortSignal.timeout(SCRCPY_CANDIDATE_TIMEOUT_MS)]);
      try {
        bytes = await pRetry(
          async () => {
            const response = await fetch(url, { signal: candSig });
            if (!response.ok) {
              const err = new OspPluginError({
                status: 503,
                errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
                message: `HTTP ${response.status}`,
              });
              if (response.status >= 400 && response.status < 500 && response.status !== 429) throw new AbortError(err);
              throw err;
            }
            const payload = new Uint8Array(await response.arrayBuffer());
            if (!isValidScrcpyJar(payload, expectedSha256)) {
              throw new AbortError(
                new OspPluginError({
                  status: 503,
                  errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
                  message: expectedSha256 ? "failed ZIP/SHA-256 verification" : "archive is invalid or unexpectedly small",
                }),
              );
            }
            return payload;
          },
          { retries: 1, minTimeout: 300, maxTimeout: 800, signal: candSig },
        );
        break;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const reason = candSig.aborted ? `timed out after ${Math.round(SCRCPY_CANDIDATE_TIMEOUT_MS / 1000)}s` : toErrorMessage(err);
        failures.push(`${url} (${reason})`);
        opts.logger.warn(`scrcpy-server download attempt failed from ${url}: ${reason}`);
      }
    }
    if (!bytes) {
      const detail = failures.length > 0 ? failures.join("; ") : totalSig.aborted ? `timed out after ${Math.round(SCRCPY_TOTAL_TIMEOUT_MS / 1000)}s` : "no reachable source";
      throw new OspPluginError({
        status: 503,
        errorCode: "SCRCPY_SERVER_DOWNLOAD_FAILED",
        message: `Failed to download scrcpy-server v${version} (${detail}). ${hint}`,
      });
    }
    await mkdir(opts.dataDir, { recursive: true });
    await writeFileAtomic(cachedPath, Buffer.from(bytes), { mode: 0o644 });
    return { path: cachedPath, version };
  })().finally(() => {
    downloadInFlight.delete(cachedPath);
  });

  downloadInFlight.set(cachedPath, task);
  return task;
}
