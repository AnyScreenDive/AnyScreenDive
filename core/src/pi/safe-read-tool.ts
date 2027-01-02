/**
 * Host-tool sandbox primitives (`full` | `artifacts-only` | `none`) and a strictly
 * allowlisted `read` tool backed by canonical path checks and `O_NOFOLLOW` opens.
 * ZERO `process.env` reads.
 */

import { constants } from "node:fs";
import { access as fsAccess, lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { HostToolsMode } from "@anyscreendive/protocol";
import { isContainedFile } from "../services/path-containment.ts";
import type { PiRuntime, ReadOperations } from "./pi-chunk.ts";

export const HOST_TOOLS_MODE_RANK: Readonly<Record<HostToolsMode, number>> = Object.freeze({
  none: 0,
  "artifacts-only": 1,
  full: 2,
});

export class HostToolsModeMismatchError extends Error {
  readonly status = 409 as const;
  readonly errorCode = "HOST_TOOLS_MODE_MISMATCH" as const;
  readonly code = "HOST_TOOLS_MODE_MISMATCH" as const;

  constructor(sessionId: string, existingMode: HostToolsMode, requestedMode: HostToolsMode) {
    super(
      `Session '${sessionId}' uses hostToolsMode='${existingMode}' and cannot be reused for stricter hostToolsMode='${requestedMode}'.`,
    );
    this.name = "HostToolsModeMismatchError";
  }
}

export function assertHostToolsModeCompatible(
  sessionId: string,
  existingMode: HostToolsMode,
  requestedMode: HostToolsMode,
): void {
  if (HOST_TOOLS_MODE_RANK[existingMode] > HOST_TOOLS_MODE_RANK[requestedMode]) {
    throw new HostToolsModeMismatchError(sessionId, existingMode, requestedMode);
  }
}

export interface ArtifactsReadAllowlist {
  readonly cwd: string;
  readonly allowedFiles: ReadonlyArray<string>;
  readonly allowedDirs: () => Iterable<string>;
}

const IMAGE_HEADER_BYTES = 12;
const OPEN_READ_FLAGS = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

function makeFsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeSandboxDeniedError(rawPath: string, detail?: string): NodeJS.ErrnoException {
  const suffix = detail ? ` (${detail})` : "";
  return makeFsError("EACCES", `EACCES: read blocked by hostToolsMode=artifacts-only sandbox: ${rawPath}${suffix}`);
}

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((seg) => seg === "..");
}

function relativeChildSegments(rootDir: string, candidate: string): string[] | null {
  const rel = path.relative(rootDir, candidate);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const segs = rel.split(path.sep).filter(Boolean);
  return segs.length > 0 && segs.every((seg) => seg !== "." && seg !== "..") ? segs : null;
}

function detectImageMimeFromHeader(header: Buffer): string | null {
  if (header.byteLength >= 8) {
    if (
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47 &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (header.byteLength >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  if (header.byteLength >= 6) {
    const ascii6 = header.subarray(0, 6).toString("ascii");
    if (ascii6 === "GIF87a" || ascii6 === "GIF89a") return "image/gif";
  }
  if (header.byteLength >= 12) {
    if (header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
      return "image/webp";
    }
  }
  if (header.byteLength >= 2 && header[0] === 0x42 && header[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

type ResolveOutcome =
  | { readonly kind: "ok"; readonly canonicalPath: string }
  | { readonly kind: "missing"; readonly targetPath: string }
  | { readonly kind: "denied"; readonly reason: string };

async function resolveAgainstAllowedFiles(
  absCandidate: string,
  allowedFiles: ReadonlyArray<string>,
): Promise<string | null> {
  for (const rawAllowed of allowedFiles) {
    if (!rawAllowed || rawAllowed.includes("\0")) continue;
    const resolvedAllowed = path.resolve(rawAllowed);
    const realAllowed = await realpath(resolvedAllowed).catch(() => null);
    if (!realAllowed) continue;
    if (absCandidate !== resolvedAllowed && absCandidate !== realAllowed) continue;
    const lst = await lstat(absCandidate).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
    const realCandidate = await realpath(absCandidate).catch(() => null);
    if (realCandidate === realAllowed) return realAllowed;
  }
  return null;
}

async function resolveAgainstAllowedDirs(absCandidate: string, allowedDirs: Iterable<string>): Promise<ResolveOutcome> {
  for (const rawDir of allowedDirs) {
    if (!rawDir || rawDir.includes("\0")) continue;
    const resolvedDir = path.resolve(rawDir);
    const realDir = await realpath(resolvedDir).catch(() => null);
    if (!realDir) continue;
    const lexicalSegs =
      relativeChildSegments(resolvedDir, absCandidate) ?? relativeChildSegments(realDir, absCandidate);
    if (!lexicalSegs) continue;

    let current = realDir;
    let missing = false;
    for (const seg of lexicalSegs) {
      current = path.join(current, seg);
      const lst = await lstat(current).catch((err) => (isMissingFsError(err) ? null : Promise.reject(err)));
      if (!lst) {
        missing = true;
        break;
      }
      if (lst.isSymbolicLink()) {
        return { kind: "denied", reason: `symlink segment forbidden: ${seg}` };
      }
    }
    if (missing) return { kind: "missing", targetPath: current };
    const st = await stat(current).catch(() => null);
    if (!st) return { kind: "missing", targetPath: current };
    if (!st.isFile()) return { kind: "denied", reason: "target is not a regular file" };
    if (!(await isContainedFile(realDir, current))) {
      return { kind: "denied", reason: "resolved path escapes allowed directory" };
    }
    return { kind: "ok", canonicalPath: await realpath(current) };
  }
  return { kind: "denied", reason: "path outside session allowlist" };
}

async function resolveArtifactReadTarget(rawPath: string, allowlist: ArtifactsReadAllowlist): Promise<ResolveOutcome> {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { kind: "denied", reason: "invalid path" };
  }
  const trimmed = rawPath.trim();
  if (hasParentTraversal(trimmed)) {
    return { kind: "denied", reason: "path traversal forbidden" };
  }
  const absCandidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(allowlist.cwd, trimmed);
  const exactFile = await resolveAgainstAllowedFiles(absCandidate, allowlist.allowedFiles);
  if (exactFile) return { kind: "ok", canonicalPath: exactFile };
  return resolveAgainstAllowedDirs(absCandidate, allowlist.allowedDirs());
}

/** Returns true only when `rawPath` resolves without traversal or symlinks to an allowlisted regular file. */
export async function isPathAllowedForArtifactsRead(
  rawPath: string,
  allowlist: ArtifactsReadAllowlist,
): Promise<boolean> {
  try {
    return (await resolveArtifactReadTarget(rawPath, allowlist)).kind === "ok";
  } catch {
    return false;
  }
}

async function assertAllowedReadPath(rawPath: string, allowlist: ArtifactsReadAllowlist): Promise<string> {
  const outcome = await resolveArtifactReadTarget(rawPath, allowlist);
  if (outcome.kind === "ok") return outcome.canonicalPath;
  if (outcome.kind === "missing") {
    throw makeFsError("ENOENT", `ENOENT: no such file: ${rawPath}`);
  }
  throw makeSandboxDeniedError(rawPath, outcome.reason);
}

async function readRegularFileNoFollow(canonicalPath: string): Promise<Buffer> {
  const handle = await open(canonicalPath, OPEN_READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw makeSandboxDeniedError(canonicalPath, "target is not a regular file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function detectImageMimeTypeNoFollow(canonicalPath: string): Promise<string | null> {
  const handle = await open(canonicalPath, OPEN_READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const header = Buffer.alloc(IMAGE_HEADER_BYTES);
    const { bytesRead } = await handle.read(header, 0, IMAGE_HEADER_BYTES, 0);
    return detectImageMimeFromHeader(header.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** Builds a sandboxed Pi `read` tool definition restricted strictly to session skills and run/media artifacts. */
export function createSafeReadTool(runtime: PiRuntime, allowlist: ArtifactsReadAllowlist) {
  const operations: ReadOperations = {
    access: async (absolutePath) => {
      const canonical = await assertAllowedReadPath(absolutePath, allowlist);
      await fsAccess(canonical, constants.R_OK);
    },
    readFile: async (absolutePath) => {
      const canonical = await assertAllowedReadPath(absolutePath, allowlist);
      return readRegularFileNoFollow(canonical);
    },
    detectImageMimeType: async (absolutePath) => {
      const canonical = await assertAllowedReadPath(absolutePath, allowlist);
      return detectImageMimeTypeNoFollow(canonical);
    },
  };
  return runtime.createReadToolDefinition(allowlist.cwd, { operations });
}
