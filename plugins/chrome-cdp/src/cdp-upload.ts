import fs from "node:fs/promises";
import path from "node:path";
import { OspPluginError } from "@anyscreendive/protocol";
import type { Client as CdpClient } from "chrome-remote-interface";
import { IFRAME_DOM_HELPERS_JS } from "./iframe-dom-helpers.ts";
import { withCdpTimeout } from "./process-safety.ts";

export const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;
const FORBIDDEN_UPLOAD_FILENAMES = new Set(["instances.json", "runtime.json"]);

function forbiddenError(message: string): OspPluginError {
  return new OspPluginError({ status: 403, errorCode: "UPLOAD_PATH_FORBIDDEN", message });
}

function isStrictlyInside(target: string, root: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target !== root && target.startsWith(prefix);
}

function hasForbiddenUploadSegment(relPath: string): boolean {
  const segments = relPath.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (seg === ".." || seg.startsWith(".")) return true;
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  return FORBIDDEN_UPLOAD_FILENAMES.has(base);
}

export async function resolveSandboxedUploadFiles(
  uploadsRoot: string,
  rawFiles: readonly string[],
): Promise<string[]> {
  if (!uploadsRoot.trim()) throw forbiddenError("Upload sandbox directory is not configured");
  await fs.mkdir(uploadsRoot, { recursive: true, mode: 0o700 });
  await fs.chmod(uploadsRoot, 0o700).catch(() => {});
  const lexicalRoot = path.resolve(uploadsRoot);
  const realRoot = await fs.realpath(uploadsRoot);

  const resolvedPaths: string[] = [];
  for (const rawInput of rawFiles) {
    const raw = rawInput.trim();
    if (!raw || raw.includes("\0")) {
      throw forbiddenError("Invalid upload file path");
    }
    if (raw.split(/[\\/]+/).includes("..")) {
      throw forbiddenError("Path traversal is not allowed in upload paths");
    }
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(realRoot, raw);
    const matchedRoot = isStrictlyInside(candidate, realRoot)
      ? realRoot
      : isStrictlyInside(candidate, lexicalRoot)
        ? lexicalRoot
        : null;
    if (!matchedRoot) {
      throw forbiddenError("Upload path must be strictly inside the plugin uploads sandbox");
    }
    const lexicalRel = path.relative(matchedRoot, candidate);
    if (hasForbiddenUploadSegment(lexicalRel)) {
      throw forbiddenError("Hidden or protected files cannot be uploaded");
    }

    const displayName = path.basename(raw) || "file";
    let resolved: string;
    try {
      resolved = await fs.realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const lstat = await fs.lstat(candidate).catch(() => null);
        if (lstat?.isSymbolicLink()) {
          throw forbiddenError("Upload symlink target is outside the sandbox or unavailable");
        }
        throw new OspPluginError({
          status: 404,
          errorCode: "UPLOAD_FILE_NOT_FOUND",
          message: `Upload file not found: ${displayName}`,
        });
      }
      throw forbiddenError("Upload path is not accessible within the sandbox");
    }

    if (!isStrictlyInside(resolved, realRoot)) {
      throw forbiddenError("Upload symlink resolves outside the plugin uploads sandbox");
    }
    if (hasForbiddenUploadSegment(path.relative(realRoot, resolved))) {
      throw forbiddenError("Hidden or protected files cannot be uploaded");
    }

    const st = await fs.stat(resolved);
    if (!st.isFile()) {
      throw forbiddenError(`Upload target must be a regular file: ${displayName}`);
    }
    if (st.size > MAX_UPLOAD_FILE_BYTES) {
      throw new OspPluginError({
        status: 400,
        errorCode: "UPLOAD_FILE_TOO_LARGE",
        message: `Upload file exceeds maximum size of 25 MiB: ${displayName}`,
      });
    }
    resolvedPaths.push(resolved);
  }
  return resolvedPaths;
}

export function buildResolveFileInputJs(selector: string): string {
  return `(() => {
${IFRAME_DOM_HELPERS_JS}
const found = querySelectorAcrossFrames(${JSON.stringify(selector)}, document);
if (found && found.error) return null;
const el = found && found.root;
if (!el || el.nodeType !== 1) return null;
if (frameTagUp(el) !== 'INPUT') return null;
if (String(el.type || el.getAttribute('type') || '').toLowerCase() !== 'file') return null;
return el;
})()`;
}

export async function setFileInputViaCdp(opts: {
  readonly client: CdpClient;
  readonly pluginDataDir?: string;
  readonly selector: string;
  readonly files: readonly string[];
}): Promise<{ ok: true; count: number; files: string[] }> {
  if (!opts.pluginDataDir) {
    throw forbiddenError("Upload sandbox directory is not configured");
  }
  const uploadsRoot = path.join(opts.pluginDataDir, "uploads");
  const resolvedPaths = await resolveSandboxedUploadFiles(uploadsRoot, opts.files);
  await withCdpTimeout(opts.client.DOM.enable(), 2_500, "DOM.enable");
  const evalRes = await withCdpTimeout(
    opts.client.Runtime.evaluate({
      expression: buildResolveFileInputJs(opts.selector),
      returnByValue: false,
    }),
    3_000,
    "Runtime.resolveFileInput",
  );
  const objectId = evalRes.result?.objectId;
  if (evalRes.exceptionDetails || !objectId || evalRes.result?.subtype === "null") {
    if (objectId) await opts.client.Runtime.releaseObject({ objectId }).catch(() => {});
    throw new OspPluginError({
      status: 400,
      errorCode: "INVALID_FILE_INPUT",
      message: 'Selector did not match an <input type="file"> element',
    });
  }
  try {
    await withCdpTimeout(
      opts.client.DOM.setFileInputFiles({ objectId, files: resolvedPaths }),
      5_000,
      "DOM.setFileInputFiles",
    );
  } finally {
    await opts.client.Runtime.releaseObject({ objectId }).catch(() => {});
  }
  return {
    ok: true,
    count: resolvedPaths.length,
    files: resolvedPaths.map((p) => path.basename(p)),
  };
}
